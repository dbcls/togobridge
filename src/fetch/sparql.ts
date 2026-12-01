/**
 * SPARQL steps (docs/specs.md §8): a StepFetcher that binds a batch of
 * items into the recipe query's VALUES block, POSTs it, and maps result
 * rows back to items with the recipe's key_regex. `runSparqlStep` runs one
 * step of a bundle recipe over many items (rejecting items that do not
 * match the input pattern) through src/fetch/batch.ts.
 *
 * This module does not decide whether sending is allowed: the caller runs
 * it only for an approved plan (specs §6).
 */

import { createHash } from 'node:crypto';

import { bindItems, bindValues, normalizeItem, partitionItems } from '../recipes/bind.js';
import type { BundleRecipe, BundleSparqlStep } from '../recipes/types.js';
import { runBatched, type BatchRecord, type BatchedResult, type StepFetcher, type StepState } from './batch.js';
import { cacheKey, type Row } from './cache.js';
import type { HttpClient } from './http.js';

export type { BatchRecord, StepState };

export class StepError extends Error {}

export function sparqlStep(recipe: BundleRecipe, stepIndex: number): BundleSparqlStep {
  const s = recipe.steps[stepIndex];
  if (!s || s.type !== 'sparql') throw new StepError(`recipe ${recipe.id} has no SPARQL step ${stepIndex}`);
  return s;
}

type ParamDecl = { name: string; pattern: string; default?: string };

/** The step's query with its parameters bound (items still at the example's anchor). */
export function paramQuery(decls: readonly ParamDecl[], step: Pick<BundleSparqlStep, 'query' | 'params'>, params: Readonly<Record<string, string>>): string {
  let q = step.query;
  for (const p of step.params) {
    const def = decls.find((d) => d.name === p.name);
    if (!def) throw new StepError(`parameter ${p.name} is not declared`);
    const value = params[p.name] ?? def.default;
    if (value === undefined) throw new StepError(`parameter ${p.name} is required`);
    q = bindValues(q, p.variable, p.term, [value], def.pattern);
  }
  return q;
}

/**
 * Group rows by the input item their key variable names. With
 * `bind.normalize`, a key belongs to every item of the batch with that
 * normal form ("Aspirin" and "aspirin" both get the rows of "aspirin").
 */
export function rowsByItem(rows: readonly Row[], step: Pick<BundleSparqlStep, 'bind'>, batch: readonly string[]): { byItem: Map<string, Row[]>; unmatched: number } {
  const key = new RegExp(`^(?:${step.bind.key_regex})$`, 'u');
  const owners = new Map<string, string[]>();
  for (const it of batch) {
    const k = normalizeItem(step.bind.normalize, it);
    owners.set(k, [...(owners.get(k) ?? []), it]);
  }
  const byItem = new Map<string, Row[]>(batch.map((it) => [it, []]));
  let unmatched = 0;
  for (const r of rows) {
    const item = key.exec(r[step.bind.variable] ?? '')?.groups?.['item'];
    const its = item !== undefined ? owners.get(item) : undefined;
    if (its) for (const it of its) byItem.get(it)!.push(r);
    else unmatched++;
  }
  return { byItem, unmatched };
}

export interface SparqlFetcherInput {
  client: HttpClient;
  endpoint: string;
  step: Pick<BundleSparqlStep, 'query_sha256' | 'bind' | 'batch_size'>;
  /** Query with parameters bound. */
  template: string;
  inputPattern: string;
  cacheKey: string;
}

export function sparqlFetcher(i: SparqlFetcherInput): StepFetcher {
  return {
    endpoint: i.endpoint,
    cacheKey: i.cacheKey,
    querySha256: createHash('sha256').update(i.template, 'utf8').digest('hex'),
    batchSize: i.step.batch_size,
    async fetch(items, timeoutMs) {
      const q = bindItems(i.template, i.step.bind, items, i.inputPattern);
      const res = await i.client.sparqlSelect(i.endpoint, q, timeoutMs);
      const g = rowsByItem(res.rows, i.step, items);
      return { byItem: g.byItem, unmatched: g.unmatched, http_status: res.status, attempts: res.attempts, n_rows: res.rows.length };
    },
  };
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
  concurrency?: number;
  /** Wall-clock budget for the whole step; batches not started by then stay pending. */
  deadlineMs?: number;
  useCache?: boolean;
  onBatch?: (rec: BatchRecord) => void | Promise<void>;
  now?: () => number;
}

export interface StepRunResult extends BatchedResult {
  n_items: number;
  rejected: string[];
}

export async function runSparqlStep(input: StepRunInput): Promise<StepRunResult> {
  const { recipe } = input;
  const now = input.now ?? Date.now;
  const step = sparqlStep(recipe, input.stepIndex);
  const params = input.params ?? {};
  const endpoint = input.endpointOverrides?.[step.database] ?? step.endpoint;
  const deadline = input.deadlineMs !== undefined ? now() + input.deadlineMs : Infinity;
  const distinct = [...new Set(input.items)];
  const { ok, rejected } = partitionItems(distinct, recipe.input.pattern);
  const fetcher = sparqlFetcher({
    client: input.client,
    endpoint,
    step,
    template: paramQuery(recipe.params, step, params),
    inputPattern: recipe.input.pattern,
    cacheKey: cacheKey(recipe.id, recipe.version, step.query_sha256, params),
  });
  const res = await runBatched({
    fetcher,
    items: ok,
    storeRoot: input.storeRoot,
    deadline,
    now,
    ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
    ...(input.useCache !== undefined ? { useCache: input.useCache } : {}),
    ...(input.onBatch ? { onBatch: input.onBatch } : {}),
  });
  return { ...res, n_items: distinct.length, rejected };
}
