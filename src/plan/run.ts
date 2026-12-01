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
import { acquireRunLock, itemsSha256, listPlans, readPlan, writePlan, PlanError, type Plan } from './plan.js';
import { appendSendLog } from './sendlog.js';

export const DEFAULT_RUN_DEADLINE_MS = 10 * 60_000;

export interface RunOptions {
  /** For tests: a client with injected fetch/sleep. */
  client?: HttpClient;
  deadlineMs?: number;
}

const RUNNABLE = new Set(['planned', 'partial', 'failed']);

export async function executePlan(id: string, opts: RunOptions = {}): Promise<Plan> {
  const first = await readPlan(id);
  if (!first) throw new PlanError('指定の計画が見つかりません。');
  if (!RUNNABLE.has(first.state)) throw new PlanError(`この計画は実行できません（状態: ${first.state}）。`);
  const release = await acquireRunLock(id);
  if (!release) throw new PlanError('この計画はすでに実行中です。');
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

    let res: OpRunResult;
    try {
      res = await runOperation({
        op,
        steps: plan.steps,
        items,
        storeRoot: await getStoreDir(),
        client,
        deadline: Date.now() + (opts.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS),
        onBatch: (stepIndex, b) =>
          appendSendLog({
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
          }),
      });
    } catch (e) {
      plan.state = 'failed';
      plan.error = '実行中に予期しないエラーが起きました。';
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
      n_batches_failed: batches.filter((b) => b.status !== 'ok').length,
      n_batches_empty: batches.filter((b) => b.status === 'ok' && b.n_rows === 0).length,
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
    await writePlan(plan);
    await appendSendLog({ type: 'run', event: 'end', plan_id: plan.id, op: opRef, state: plan.state, counts: { ...plan.result } });
    return plan;
  } finally {
    release();
  }
}

/** Discard a plan that has not run: its item list is deleted. */
export async function discardPlan(id: string): Promise<Plan> {
  const release = await acquireRunLock(id);
  if (!release) throw new PlanError('この計画は実行中のため取り消せません。');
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
    release();
  }
}
