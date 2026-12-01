/**
 * Run one SPARQL step of a recipe over many items (docs/specs.md §8,
 * CLAUDE.md hard rule 9: batches, not loops).
 *
 * 1. Distinct items; those not matching the recipe's input pattern are
 *    rejected (never sent; reported as unresolved by the caller).
 * 2. Cache hits are taken from the store and not sent.
 * 3. The rest is split into batches of the step's batch_size and sent with
 *    bounded concurrency through HttpClient. Each batch is reported to
 *    `onBatch` as soon as it finishes (the plan executor writes the send
 *    log from it).
 * 4. After the network work, completed items are written to the cache in
 *    one store write. Batches that failed or were not started before the
 *    deadline leave their items pending, and the step is `partial`.
 *
 * This module does not decide whether sending is allowed: the caller runs
 * it only for an approved plan (specs §6).
 */

import { bindValues, partitionItems } from '../recipes/bind.js';
import type { BundleRecipe, BundleSparqlStep } from '../recipes/types.js';
import { cacheKey, cacheLookup, cacheStore, type CacheEntry, type Row } from './cache.js';
import { FetchError, type FetchErrorKind, type HttpClient } from './http.js';

export type StepState = 'done' | 'partial' | 'failed';

export interface BatchRecord {
  index: number;
  items: string[];
  status: 'ok' | 'failed' | 'skipped';
  endpoint: string;
  query_sha256: string;
  http_status?: number;
  attempts: number;
  n_rows: number;
  error_kind?: FetchErrorKind;
  started_at?: string;
  finished_at?: string;
}

export interface StepRunInput {
  recipe: BundleRecipe;
  stepIndex: number;
  items: readonly string[];
  params?: Readonly<Record<string, string>>;
  /** Store root (workspace `db/`), for the cache. */
  storeRoot: string;
  client: HttpClient;
  /** database key → endpoint URL (settings `endpoint_overrides`). */
  endpointOverrides?: Readonly<Record<string, string>>;
  /** Batches in flight at once (default 2; the client also limits per host). */
  concurrency?: number;
  /** Wall-clock budget for the whole step; batches not started by then stay pending. */
  deadlineMs?: number;
  useCache?: boolean;
  onBatch?: (rec: BatchRecord) => void | Promise<void>;
  /** Clock, for tests. */
  now?: () => number;
}

export interface StepRunResult {
  state: StepState;
  endpoint: string;
  cache_key: string;
  n_items: number;
  rejected: string[];
  cached: string[];
  fetched: string[];
  pending: string[];
  batches: BatchRecord[];
  /** Result rows per resolved item (cached or fetched); items without rows map to []. */
  results: Map<string, Row[]>;
  /** Rows whose key variable did not map back to an item of their batch (dropped). */
  unmatched_rows: number;
}

export class StepError extends Error {}

export function sparqlStep(recipe: BundleRecipe, stepIndex: number): BundleSparqlStep {
  const s = recipe.steps[stepIndex];
  if (!s || s.type !== 'sparql') throw new StepError(`recipe ${recipe.id} has no SPARQL step ${stepIndex}`);
  return s;
}

/** The step's query with its parameters bound (items still at the example's anchor). */
export function paramQuery(recipe: BundleRecipe, step: BundleSparqlStep, params: Readonly<Record<string, string>>): string {
  let q = step.query;
  for (const p of step.params) {
    const def = recipe.params.find((d) => d.name === p.name);
    if (!def) throw new StepError(`parameter ${p.name} is not declared`);
    const value = params[p.name] ?? def.default;
    if (value === undefined) throw new StepError(`parameter ${p.name} is required`);
    q = bindValues(q, p.variable, p.term, [value], def.pattern);
  }
  return q;
}

/** Group rows by the input item their key variable names. */
export function rowsByItem(rows: readonly Row[], step: BundleSparqlStep, batch: readonly string[]): { byItem: Map<string, Row[]>; unmatched: number } {
  const key = new RegExp(`^(?:${step.bind.key_regex})$`, 'u');
  const inBatch = new Set(batch);
  const byItem = new Map<string, Row[]>(batch.map((it) => [it, []]));
  let unmatched = 0;
  for (const r of rows) {
    const item = key.exec(r[step.bind.variable] ?? '')?.groups?.['item'];
    if (item !== undefined && inBatch.has(item)) byItem.get(item)!.push(r);
    else unmatched++;
  }
  return { byItem, unmatched };
}

export async function runSparqlStep(input: StepRunInput): Promise<StepRunResult> {
  const { recipe, client } = input;
  const now = input.now ?? Date.now;
  const step = sparqlStep(recipe, input.stepIndex);
  const params = input.params ?? {};
  const endpoint = input.endpointOverrides?.[step.database] ?? step.endpoint;
  const key = cacheKey(recipe.id, recipe.version, step.query_sha256, params);
  const template = paramQuery(recipe, step, params);
  const deadline = input.deadlineMs !== undefined ? now() + input.deadlineMs : Infinity;

  const distinct = [...new Set(input.items)];
  const { ok, rejected } = partitionItems(distinct, recipe.input.pattern);

  const results = new Map<string, Row[]>();
  const cached = input.useCache === false ? new Map<string, Row[]>() : await cacheLookup(input.storeRoot, key, endpoint, ok);
  for (const [it, rows] of cached) results.set(it, rows);
  const toSend = ok.filter((it) => !cached.has(it));

  const size = Math.max(1, step.batch_size);
  const batches: string[][] = [];
  for (let i = 0; i < toSend.length; i += size) batches.push(toSend.slice(i, i + size));

  const records: BatchRecord[] = new Array(batches.length);
  const fresh: CacheEntry[] = [];
  let unmatched = 0;
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const items = batches[index];
      if (!items) return;
      const base = { index, items, endpoint, query_sha256: step.query_sha256 };
      let rec: BatchRecord;
      const remaining = deadline - now();
      if (remaining <= 0) {
        rec = { ...base, status: 'skipped', attempts: 0, n_rows: 0 };
      } else {
        const started_at = new Date().toISOString();
        try {
          const q = bindValues(template, step.bind.variable, step.bind.term, items, recipe.input.pattern);
          const res = await client.sparqlSelect(endpoint, q, Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : undefined);
          const g = rowsByItem(res.rows, step, items);
          unmatched += g.unmatched;
          for (const [it, rows] of g.byItem) {
            results.set(it, rows);
            fresh.push({ item: it, rows });
          }
          rec = { ...base, status: 'ok', http_status: res.status, attempts: res.attempts, n_rows: res.rows.length, started_at, finished_at: new Date().toISOString() };
        } catch (e) {
          if (!(e instanceof FetchError)) throw e;
          rec = {
            ...base,
            status: 'failed',
            attempts: e.attempts,
            n_rows: 0,
            error_kind: e.kind,
            ...(e.status !== undefined ? { http_status: e.status } : {}),
            started_at,
            finished_at: new Date().toISOString(),
          };
        }
      }
      records[index] = rec;
      await input.onBatch?.(rec);
    }
  };

  const n = Math.max(1, Math.min(input.concurrency ?? 2, batches.length));
  await Promise.all(Array.from({ length: n }, worker));

  if (input.useCache !== false) await cacheStore(input.storeRoot, key, endpoint, fresh);

  const fetched = fresh.map((e) => e.item);
  const pending = records.filter((r) => r.status !== 'ok').flatMap((r) => r.items);
  const resolved = cached.size + fetched.length;
  const state: StepState = pending.length === 0 ? 'done' : resolved > 0 ? 'partial' : 'failed';
  return {
    state,
    endpoint,
    cache_key: key,
    n_items: distinct.length,
    rejected,
    cached: [...cached.keys()],
    fetched,
    pending,
    batches: records,
    results,
    unmatched_rows: unmatched,
  };
}
