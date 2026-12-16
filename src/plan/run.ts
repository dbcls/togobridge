/**
 * Execute a confirmed plan (docs/specs.md §6). Called by the app-only
 * `run_plan` tool, or by `plan_fetch(execute=true)` when the
 * `confirm_before_send` setting is off.
 *
 * - Sends to the endpoints recorded in the plan (what the user saw), never
 *   to ones recomputed from current settings; each must still be in
 *   `allowed_endpoints`.
 * - Refuses if the operation (recipe, conversion) changed since the plan
 *   was built.
 * - Every batch and every cache hit is written to the send log as it
 *   happens; the item list leaves the plan file when the run ends.
 */

import { HttpClient } from '../fetch/http.js';
import { MATCH_AMBIGUOUS } from '../fetch/hgnc.js';
import { sourceValues } from '../join/join.js';
import { runOperation, type OpRunResult } from '../ops/execute.js';
import { operationById } from '../ops/registry.js';
import { partitionItems } from '../recipes/bind.js';
import { loadBundle } from '../recipes/loader.js';
import { loadSettings } from '../settings.js';
import { VERSION } from '../version.js';
import { getStoreDir } from '../workspace.js';
import { acquireRunLock, itemsSha256, listPlans, readPlan, writePlan, PlanError, RUN_LOCK_HEARTBEAT_MS, type Plan, type RunLock } from './plan.js';
import type { Operation } from '../ops/types.js';
import { appendSendLog } from './sendlog.js';

export const DEFAULT_RUN_DEADLINE_MS = 10 * 60_000;

/**
 * How long `startPlan` waits for a run before returning while it goes on
 * in the background. Below any host's tool-call timeout (the MCP SDK
 * client gives up after 60 s; docs/measurements.md). Tests lower it with
 * TOGOBRIDGE_RUN_WAIT_MS.
 */
export const DEFAULT_RUN_WAIT_MS = 20_000;

/** Write the plan's progress at most this often while it runs. */
const PROGRESS_WRITE_MS = 2_000;

export interface RunOptions {
  /** For tests: a client with injected fetch/sleep. */
  client?: HttpClient;
  deadlineMs?: number;
}

const RUNNABLE = new Set(['planned', 'partial', 'failed']);

function runWaitMs(): number {
  const v = Number(process.env['TOGOBRIDGE_RUN_WAIT_MS']);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_RUN_WAIT_MS;
}

/**
 * Check a plan and mark it running, holding its run lock. Returns the rest
 * of the run, which releases the lock when it ends; on a refusal the lock
 * is released here.
 */
async function beginRun(id: string, opts: RunOptions): Promise<() => Promise<Plan>> {
  const first = await reconcilePlan(id);
  if (!first) throw new PlanError('指定の計画が見つかりません。');
  if (first.state === 'running') throw new PlanError('この計画はすでに実行中です。');
  if (!RUNNABLE.has(first.state)) throw new PlanError(`この計画は実行できません（状態: ${first.state}）。`);
  const lock = await acquireRunLock(id);
  if (!lock) throw new PlanError('この計画はすでに実行中です。');
  let handedOver = false;
  try {
    // Re-read under the lock: another process may have run it meanwhile.
    const plan = await readPlan(id);
    if (!plan || !RUNNABLE.has(plan.state)) throw new PlanError('この計画は実行できません（状態が変わりました）。');

    const bundle = loadBundle();
    const op = operationById(plan.op.id, bundle);
    if (!op || op.sha256 !== plan.op.sha256) {
      throw new PlanError('計画を作ったあとに手順（レシピや変換）が更新されました。plan_fetch で計画を作り直してください。');
    }

    let items = plan.items;
    if (!items) {
      const values = await sourceValues(plan.source.table, plan.source.column, await listPlans(), bundle);
      const { ok } = partitionItems(values, op.input.pattern);
      if (itemsSha256(ok) !== plan.items_sha256) {
        throw new PlanError('表の内容が計画のときと一致しません。plan_fetch で計画を作り直してください。');
      }
      items = ok;
    }

    const settings = loadSettings();
    const client = opts.client ?? new HttpClient({ allowedHosts: settings.allowedEndpoints, userAgent: `TogoBridge/${VERSION}` });

    plan.state = 'running';
    plan.approved_at ??= new Date().toISOString();
    plan.progress = { batches_done: 0 };
    delete plan.error;
    await writePlan(plan);

    const opRef = { id: plan.op.id, version: plan.op.version, sha256: plan.op.sha256 };
    const ref = plan.togomcp_ref ? { togomcp_ref: plan.togomcp_ref } : {};
    await appendSendLog({
      type: 'run',
      event: 'start',
      plan_id: plan.id,
      op: opRef,
      ...ref,
      steps: plan.steps.map((s) => ({
        endpoint: s.endpoint,
        query_sha256: s.query_sha256,
        ...(s.query_template ? { query_template: s.query_template } : {}),
        ...(s.route ? { route: s.route } : {}),
      })),
    });

    handedOver = true;
    return () => finishRun(plan, op, items, client, opts, lock, opRef, ref);
  } finally {
    if (!handedOver) lock.release();
  }
}

async function finishRun(
  plan: Plan,
  op: Operation,
  items: string[],
  client: HttpClient,
  opts: RunOptions,
  lock: RunLock,
  opRef: { id: string; version: number; sha256: string },
  ref: { togomcp_ref?: string },
): Promise<Plan> {
  const heartbeat = setInterval(() => lock.touch(), RUN_LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    let lastWrite = Date.now();
    let res: OpRunResult;
    try {
      res = await runOperation({
        op,
        steps: plan.steps,
        items,
        storeRoot: await getStoreDir(),
        client,
        deadline: Date.now() + (opts.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS),
        onBatch: async (stepIndex, b) => {
          lock.touch();
          await appendSendLog({
            type: 'batch',
            plan_id: plan.id,
            op: opRef,
            ...ref,
            step_index: stepIndex,
            endpoint: b.endpoint,
            query_sha256: b.query_sha256,
            batch_index: b.index,
            status: b.status,
            sent: b.status !== 'skipped' && b.error_kind !== 'refused',
            n_items: b.items.length,
            items: b.items,
            attempts: b.attempts,
            n_rows: b.n_rows,
            ...(b.http_status !== undefined ? { http_status: b.http_status } : {}),
            ...(b.error_kind !== undefined ? { error_kind: b.error_kind } : {}),
            ...(b.split_into ? { split_into: b.split_into } : {}),
          });
          plan.progress = { batches_done: (plan.progress?.batches_done ?? 0) + 1 };
          if (Date.now() - lastWrite >= PROGRESS_WRITE_MS) {
            lastWrite = Date.now();
            await writePlan(plan);
          }
        },
      });
    } catch (e) {
      plan.state = 'failed';
      plan.error = '実行中に予期しないエラーが起きました。';
      delete plan.progress;
      await writePlan(plan);
      await appendSendLog({ type: 'run', event: 'end', plan_id: plan.id, op: opRef, state: 'failed' });
      throw e;
    }

    for (const [i, s] of res.steps.entries()) {
      if (s.cached.length > 0) {
        await appendSendLog({ type: 'cache_hit', plan_id: plan.id, step_index: i, endpoint: s.endpoint, sent: false, n_items: s.cached.length, items: s.cached });
      }
    }

    let withRows = 0;
    let ambiguous = 0;
    let nRows = 0;
    for (const rows of res.results.values()) {
      if (rows.some((r) => r['match'] === MATCH_AMBIGUOUS)) ambiguous++;
      else if (rows.length > 0) withRows++;
      nRows += rows.length;
    }
    const batches = res.steps.flatMap((s) => s.batches);
    plan.result = {
      n_cached: res.steps[0]?.cached.length ?? 0,
      n_fetched: res.steps[0]?.fetched.length ?? 0,
      n_pending: res.pending.length,
      n_with_rows: withRows,
      n_ambiguous: ambiguous,
      n_rows: nRows,
      n_batches_sent: batches.filter((b) => b.status === 'ok').length,
      // A batch that was split and sent again in halves is not a failure left over.
      n_batches_failed: batches.filter((b) => b.status !== 'ok' && !b.split_into).length,
      // A one-item request with no answer is that item's "not found" (an HGNC
      // lookup); only a multi-item batch with nothing at all is suspicious.
      n_batches_empty: batches.filter((b) => b.status === 'ok' && b.n_rows === 0 && b.items.length > 1).length,
      unmatched_rows: res.unmatched_rows,
      per_step: res.steps.map((s) => ({
        n_items: s.cached.length + s.fetched.length + s.pending.length,
        n_with_rows: [...s.results.values()].filter((r) => r.length > 0).length,
      })),
      finished_at: new Date().toISOString(),
    };
    plan.state = res.state;
    if (res.state === 'failed') {
      const refused = batches.some((b) => b.error_kind === 'refused');
      plan.error = refused ? '送信先が設定（allowed_endpoints）で許可されていません。' : '送信先から結果を得られませんでした（時間切れまたは通信エラー）。';
    } else delete plan.error;
    // The item list leaves the plan file once it has been executed (§6.6).
    delete plan.items;
    delete plan.rejected;
    delete plan.progress;
    await writePlan(plan);
    await appendSendLog({ type: 'run', event: 'end', plan_id: plan.id, op: opRef, state: plan.state, counts: { ...plan.result } });
    return plan;
  } finally {
    clearInterval(heartbeat);
    lock.release();
  }
}

/** Run a plan to the end (tests, scripts). */
export async function executePlan(id: string, opts: RunOptions = {}): Promise<Plan> {
  const finish = await beginRun(id, opts);
  return finish();
}

/**
 * Start a plan and wait for it at most `waitMs` (default
 * DEFAULT_RUN_WAIT_MS). A run that takes longer goes on in this process in
 * the background; the returned plan is then `running`, and the view and
 * `get_plan_status` follow it from the plan file. Refusals are thrown
 * before anything is sent.
 */
export async function startPlan(id: string, opts: RunOptions & { waitMs?: number } = {}): Promise<{ plan: Plan; finished: boolean }> {
  const finish = await beginRun(id, opts);
  const run = finish();
  // A background run has no caller left to report to; its plan says failed.
  run.catch((e: unknown) => console.error(`[TogoBridge] background run of ${id} failed:`, e));
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), opts.waitMs ?? runWaitMs());
  });
  try {
    const done = await Promise.race([run, waited]);
    if (done) return { plan: done, finished: true };
  } finally {
    clearTimeout(timer);
  }
  const plan = await readPlan(id);
  if (!plan) throw new PlanError('指定の計画が見つかりません。');
  return { plan, finished: false };
}

/**
 * Read a plan; a plan left `running` by a process that is gone (its run
 * lock is missing or stale) becomes `partial`, so that the user can send
 * it again. Only steps that finished before it stopped are in the cache
 * (a step writes its cache rows at its end, specs §8); the rest is sent
 * again.
 */
export async function reconcilePlan(id: string): Promise<Plan | null> {
  const plan = await readPlan(id);
  if (!plan || plan.state !== 'running') return plan;
  const lock = await acquireRunLock(id);
  if (!lock) return plan; // its process is alive
  try {
    const p = await readPlan(id);
    if (!p || p.state !== 'running') return p;
    p.state = 'partial';
    p.error = '送信が途中で止まりました（TogoBridge が終了したなど）。';
    delete p.progress;
    await writePlan(p);
    await appendSendLog({ type: 'run', event: 'end', plan_id: p.id, op: { id: p.op.id, version: p.op.version, sha256: p.op.sha256 }, state: 'partial', interrupted: true });
    return p;
  } finally {
    lock.release();
  }
}

/** Discard a plan that has not run: its item list is deleted. */
export async function discardPlan(id: string): Promise<Plan> {
  const lock = await acquireRunLock(id);
  if (!lock) throw new PlanError('この計画は実行中のため取り消せません。');
  try {
    const plan = await readPlan(id);
    if (!plan) throw new PlanError('指定の計画が見つかりません。');
    if (plan.state !== 'planned') throw new PlanError(`この計画は取り消せません（状態: ${plan.state}）。`);
    plan.state = 'discarded';
    delete plan.items;
    delete plan.rejected;
    await writePlan(plan);
    await appendSendLog({
      type: 'plan',
      event: 'discarded',
      plan_id: plan.id,
      op: { id: plan.op.id, version: plan.op.version, sha256: plan.op.sha256 },
      endpoints: plan.steps.map((s) => s.endpoint),
      source: plan.source,
      n_items: plan.counts.n_items,
      n_rejected: plan.counts.n_rejected,
    });
    return plan;
  } finally {
    lock.release();
  }
}
