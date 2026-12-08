/**
 * Run an operation's steps over items (src/ops/types.ts). Step 0 gets every
 * item. In `fallback` mode step i > 0 gets only the items for which steps
 * 0..i-1 returned no rows (HGNC REST after TogoID), and an item's rows are
 * those of the first step that returned any. In `all` mode (a recipe with a
 * SPARQL step and a REST step) every step gets every item, and an item's
 * rows are all steps' rows, each tagged with its step (STEP_FIELD). The join
 * (src/join/join.ts) merges cached step results with the same rule
 * (`mergeSteps`).
 */

import { createHash } from 'node:crypto';

import { runBatched, type BatchRecord, type BatchedResult, type StepFetcher, type StepState } from '../fetch/batch.js';
import { cacheKey, type Row } from '../fetch/cache.js';
import { hgncFetcher } from '../fetch/hgnc.js';
import type { HttpClient } from '../fetch/http.js';
import { paramQuery, sparqlFetcher } from '../fetch/sparql.js';
import { togoidFetcher } from '../fetch/togoid.js';
import { togovarFetcher, togovarGeneFetcher } from '../fetch/togovar.js';
import { STEP_FIELD } from '../join/aggregate.js';
import type { Operation, OpStep, StepMode } from './types.js';

/** What a plan records per step (the confirmed destination and form). */
export interface PlanStep {
  type: OpStep['type'];
  endpoint: string;
  cache_key: string;
  batch_size: number;
  /** sha256 of what is sent apart from the items. */
  query_sha256: string;
  /** SPARQL with parameters bound (sparql steps). */
  query_template?: string;
  /** TogoID route (togoid steps). */
  route?: [string, string];
  /** Short Japanese description for the view. */
  label_ja: string;
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export function planSteps(op: Operation, params: Readonly<Record<string, string>>): PlanStep[] {
  return op.steps.map((s, i) => {
    switch (s.type) {
      case 'sparql': {
        const template = paramQuery(op.params, s, params);
        return {
          type: 'sparql',
          endpoint: s.endpoint,
          cache_key: cacheKey(op.id, op.version, s.query_sha256, params),
          batch_size: Math.max(1, s.batch_size),
          query_sha256: s.query_sha256,
          query_template: template,
          label_ja: `SPARQL（${s.database}、TogoMCP の例 ${s.example}）`,
        };
      }
      case 'togoid': {
        const q = sha(`togoid:${s.route.join(',')}`);
        return {
          type: 'togoid',
          endpoint: s.endpoint,
          cache_key: cacheKey(op.id, op.version, q, { step: String(i) }),
          batch_size: s.batch_size,
          query_sha256: q,
          route: s.route,
          label_ja: `TogoID で変換（${s.route[0]} → ${s.route[1]}）`,
        };
      }
      case 'hgnc_symbol': {
        const q = sha('hgnc:fetch:prev_symbol,alias_symbol');
        return {
          type: 'hgnc_symbol',
          endpoint: s.endpoint,
          cache_key: cacheKey(op.id, op.version, q, { step: String(i) }),
          batch_size: 1,
          query_sha256: q,
          label_ja: i > 0 ? '前の段で変換できなかった記号だけを HGNC に問い合わせ（以前の記号、別名）' : 'HGNC に問い合わせ（以前の記号、別名）',
        };
      }
      case 'togovar_frequency': {
        const q = sha('togovar:search/variant:frequencies');
        return {
          type: 'togovar_frequency',
          endpoint: s.endpoint,
          cache_key: cacheKey(op.id, op.version, q, { step: String(i) }),
          batch_size: s.batch_size,
          query_sha256: q,
          label_ja: 'TogoVar API で集団ごとのアレル頻度を取得（すべての変異）',
        };
      }
      case 'togovar_gene': {
        const q = sha(`togovar:search/variant:gene,clinvar=pathogenic,likely_pathogenic:cap=${s.cap}`);
        return {
          type: 'togovar_gene',
          endpoint: s.endpoint,
          cache_key: cacheKey(op.id, op.version, q, { step: String(i) }),
          batch_size: 1,
          query_sha256: q,
          label_ja: `TogoVar API で遺伝子ごとに ClinVar の病原性変異と頻度を取得（1遺伝子ずつ、${s.cap.toLocaleString('en-US')}変異まで）`,
        };
      }
    }
  });
}

export function makeFetcher(op: Operation, i: number, ps: PlanStep, client: HttpClient): StepFetcher {
  const s = op.steps[i];
  if (!s || s.type !== ps.type) throw new Error(`operation ${op.id}: step ${i} does not match the plan`);
  switch (s.type) {
    case 'sparql':
      return sparqlFetcher({ client, endpoint: ps.endpoint, step: s, template: ps.query_template ?? s.query, inputPattern: op.input.pattern, cacheKey: ps.cache_key });
    case 'togoid':
      return togoidFetcher(client, { ...s, endpoint: ps.endpoint }, ps.cache_key);
    case 'hgnc_symbol':
      return hgncFetcher(client, { ...s, endpoint: ps.endpoint }, ps.cache_key);
    case 'togovar_frequency':
      return togovarFetcher(client, { endpoint: ps.endpoint, batch_size: ps.batch_size }, ps.cache_key);
    case 'togovar_gene':
      return togovarGeneFetcher(client, { endpoint: ps.endpoint, cap: s.cap }, ps.cache_key);
  }
}

/** Rows of an item from per-step results; undefined while it is pending. */
export function mergeSteps(perStep: ReadonlyArray<ReadonlyMap<string, Row[]>>, item: string, mode: StepMode = 'fallback'): Row[] | undefined {
  if (mode === 'all') {
    const out: Row[] = [];
    for (const [i, m] of perStep.entries()) {
      const rows = m.get(item);
      if (rows === undefined) return undefined;
      for (const r of rows) out.push(i === 0 ? r : { ...r, [STEP_FIELD]: String(i) });
    }
    return out;
  }
  for (const m of perStep) {
    const rows = m.get(item);
    if (rows === undefined) return undefined; // not fetched at this step yet
    if (rows.length > 0) return rows;
  }
  return [];
}

export interface OpRunInput {
  op: Operation;
  steps: readonly PlanStep[];
  /** Distinct items that match the operation's input pattern. */
  items: readonly string[];
  storeRoot: string;
  client: HttpClient;
  deadline?: number;
  now?: () => number;
  onBatch?: (stepIndex: number, rec: BatchRecord) => void | Promise<void>;
}

export interface OpRunResult {
  state: StepState;
  steps: BatchedResult[];
  results: Map<string, Row[]>;
  pending: string[];
  unmatched_rows: number;
}

export async function runOperation(input: OpRunInput): Promise<OpRunResult> {
  const perStep: Array<Map<string, Row[]>> = [];
  const stepResults: BatchedResult[] = [];
  let items = [...input.items];
  for (let i = 0; i < input.steps.length; i++) {
    const ps = input.steps[i]!;
    const res = await runBatched({
      fetcher: makeFetcher(input.op, i, ps, input.client),
      items,
      storeRoot: input.storeRoot,
      ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.onBatch ? { onBatch: (r: BatchRecord) => input.onBatch!(i, r) } : {}),
    });
    stepResults.push(res);
    perStep.push(res.results);
    // Fallback: the next step gets the items this step answered with no rows.
    if (input.op.step_mode !== 'all') items = items.filter((it) => res.results.get(it)?.length === 0);
  }
  const results = new Map<string, Row[]>();
  const pending: string[] = [];
  for (const it of input.items) {
    const rows = mergeSteps(perStep, it, input.op.step_mode);
    if (rows === undefined) pending.push(it);
    else results.set(it, rows);
  }
  const state: StepState = pending.length === 0 ? 'done' : results.size > 0 ? 'partial' : 'failed';
  return { state, steps: stepResults, results, pending, unmatched_rows: stepResults.reduce((a, r) => a + r.unmatched_rows, 0) };
}
