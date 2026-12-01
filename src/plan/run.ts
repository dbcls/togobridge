/**
 * Execute a confirmed plan (docs/specs.md §6). Called by the app-only
 * `run_plan` tool, or by `plan_fetch(execute=true)` when the
 * `confirm_before_send` setting is off.
 *
 * - Sends to the endpoint recorded in the plan (what the user saw), never
 *   to one recomputed from current settings; the destination must still be
 *   in `allowed_endpoints`.
 * - Refuses if the recipe in the bundle changed since the plan was built.
 * - Every batch and every cache hit is written to the send log as it
 *   happens; the item list leaves the plan file when the run ends.
 */

import { HttpClient } from '../fetch/http.js';
import { runSparqlStep, type StepRunResult } from '../fetch/sparql.js';
import { findRecipe, loadBundle } from '../recipes/loader.js';
import { loadSettings } from '../settings.js';
import { getStoreDir } from '../workspace.js';
import { VERSION } from '../version.js';
import { acquireRunLock, distinctValues, itemsSha256, readPlan, writePlan, PlanError, type Plan } from './plan.js';
import { appendSendLog } from './sendlog.js';
import { partitionItems } from '../recipes/bind.js';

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
    const recipe = findRecipe(bundle, plan.recipe.id);
    if (!recipe || recipe.sha256 !== plan.recipe.sha256) {
      throw new PlanError('計画を作ったあとにレシピが更新されました。plan_fetch で計画を作り直してください。');
    }

    let items = plan.items;
    if (!items) {
      const { ok } = partitionItems(await distinctValues(plan.source.table, plan.source.column), recipe.input.pattern);
      if (itemsSha256(ok) !== plan.items_sha256) {
        throw new PlanError('表の内容が計画のときと一致しません。plan_fetch で計画を作り直してください。');
      }
      items = ok;
    }

    const settings = loadSettings();
    const client = opts.client ?? new HttpClient({ allowedHosts: settings.allowedEndpoints, userAgent: `TogoBridge/${VERSION}` });
    const step = recipe.steps[0];
    if (step?.type !== 'sparql') throw new PlanError('このレシピはまだ実行できません。');

    plan.state = 'running';
    plan.approved_at ??= new Date().toISOString();
    await writePlan(plan);

    const rec = { id: recipe.id, version: recipe.version, sha256: recipe.sha256 };
    const common = { plan_id: plan.id, endpoint: plan.endpoint, recipe: rec, togomcp_ref: plan.togomcp_ref, query_sha256: plan.query_sha256 };
    await appendSendLog({ type: 'run', event: 'start', ...common, query_template: plan.query_template });

    let res: StepRunResult;
    try {
      res = await runSparqlStep({
        recipe,
        stepIndex: 0,
        items,
        params: plan.params,
        storeRoot: await getStoreDir(),
        client,
        endpointOverrides: { [step.database]: plan.endpoint },
        deadlineMs: opts.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS,
        onBatch: (b) =>
          appendSendLog({
            type: 'batch',
            ...common,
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
      await appendSendLog({ type: 'run', event: 'end', ...common, state: 'failed' });
      throw e;
    }

    if (res.cached.length > 0) {
      await appendSendLog({ type: 'cache_hit', plan_id: plan.id, endpoint: plan.endpoint, sent: false, n_items: res.cached.length, items: res.cached });
    }

    let withRows = 0;
    let nRows = 0;
    for (const rows of res.results.values()) {
      if (rows.length > 0) withRows++;
      nRows += rows.length;
    }
    plan.result = {
      n_cached: res.cached.length,
      n_fetched: res.fetched.length,
      n_pending: res.pending.length,
      n_with_rows: withRows,
      n_rows: nRows,
      n_batches_sent: res.batches.filter((b) => b.status === 'ok').length,
      n_batches_failed: res.batches.filter((b) => b.status !== 'ok').length,
      n_batches_empty: res.batches.filter((b) => b.status === 'ok' && b.n_rows === 0).length,
      unmatched_rows: res.unmatched_rows,
      finished_at: new Date().toISOString(),
    };
    plan.state = res.state;
    if (res.state === 'failed') {
      const refused = res.batches.some((b) => b.error_kind === 'refused');
      plan.error = refused ? '送信先が設定（allowed_endpoints）で許可されていません。' : '送信先から結果を得られませんでした（時間切れまたは通信エラー）。';
    } else delete plan.error;
    // The item list leaves the plan file once it has been executed (§6.6).
    delete plan.items;
    delete plan.rejected;
    await writePlan(plan);
    await appendSendLog({ type: 'run', event: 'end', ...common, state: plan.state, counts: { ...plan.result } });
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
    return await discardLocked(id);
  } finally {
    release();
  }
}

async function discardLocked(id: string): Promise<Plan> {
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
    recipe: { id: plan.recipe.id, version: plan.recipe.version, sha256: plan.recipe.sha256 },
    endpoint: plan.endpoint,
    source: plan.source,
    n_items: plan.counts.n_items,
    n_rejected: plan.counts.n_rejected,
  });
  return plan;
}
