/**
 * Batched, cached fetching for one step of an operation (docs/specs.md §8,
 * CLAUDE.md hard rule 9). The step-specific part is a StepFetcher (SPARQL,
 * TogoID, HGNC REST); this module does the rest:
 *
 * 1. cache hits are taken from the store and not sent;
 * 2. the rest is split into batches of the fetcher's batch size and sent
 *    with bounded concurrency; each batch is reported to `onBatch` as soon
 *    as it finishes (the plan executor writes the send log from it);
 * 3. after the network work, completed items are written to the cache in
 *    one store write (hard rule 11);
 * 4. a batch that failed in a way a smaller request may not (`splittable`)
 *    is sent again in two halves, down to MIN_SPLIT_ITEMS items and at
 *    most MAX_SPLIT_DEPTH times in a row;
 * 5. batches that failed or were not started before the deadline leave
 *    their items pending, and the step is `partial` (or `failed`).
 *
 * Items must already be distinct and valid for the step (the caller
 * partitions them with the operation's input pattern).
 */

import { cacheLookup, cacheStore, type CacheEntry, type Row } from './cache.js';
import { FetchError, type FetchErrorKind } from './http.js';

export type StepState = 'done' | 'partial' | 'failed';

export interface FetchedBatch {
  /** Rows per item; every item of the batch is present (possibly with []). */
  byItem: Map<string, Row[]>;
  /** Rows that could not be mapped back to an item of the batch (dropped). */
  unmatched: number;
  http_status: number;
  attempts: number;
  n_rows: number;
}

export interface StepFetcher {
  endpoint: string;
  cacheKey: string;
  /** sha256 of what is sent per batch apart from the items (query, route). */
  querySha256: string;
  batchSize: number;
  fetch(items: string[], timeoutMs: number | undefined): Promise<FetchedBatch>;
}

export interface BatchRecord {
  index: number;
  items: string[];
  status: 'ok' | 'failed' | 'skipped';
  /**
   * The batch failed in a way that a smaller request may not (`splittable`), and
   * its items were sent again in two halves (the batches `split_into`); its
   * items are pending only if those are.
   */
  split_into?: [number, number];
  endpoint: string;
  query_sha256: string;
  http_status?: number;
  attempts: number;
  n_rows: number;
  error_kind?: FetchErrorKind;
  started_at?: string;
  finished_at?: string;
}

export interface BatchedInput {
  fetcher: StepFetcher;
  items: readonly string[];
  storeRoot: string;
  concurrency?: number;
  /** Absolute deadline (ms, by `now`); batches not started by then stay pending. */
  deadline?: number;
  useCache?: boolean;
  onBatch?: (rec: BatchRecord) => void | Promise<void>;
  now?: () => number;
}

export interface BatchedResult {
  state: StepState;
  endpoint: string;
  cache_key: string;
  cached: string[];
  fetched: string[];
  pending: string[];
  batches: BatchRecord[];
  /** Rows per resolved item (cached or fetched); items without rows map to []. */
  results: Map<string, Row[]>;
  unmatched_rows: number;
}

/** A failed batch is split in two and sent again down to this many items (plan V3). */
export const MIN_SPLIT_ITEMS = 5;
/** …and at most this many times in a row (a batch of 200 down to 25), so a broken endpoint is not flooded. */
export const MAX_SPLIT_DEPTH = 3;

/**
 * Failures that may come from the size of a request: a redirect (RDF Portal
 * has answered with a 302 to its 502 error page), 413, 414, and a 502 left
 * after the HTTP client's retries. Not 500/503/504 (query errors, load), a
 * timeout (the time is spent; the batch stays pending for a retry), a parse
 * error or a refusal.
 */
export function splittable(e: FetchError): boolean {
  if (e.kind === 'redirect') return true;
  return e.kind === 'http' && (e.status === 413 || e.status === 414 || e.status === 502);
}

export async function runBatched(input: BatchedInput): Promise<BatchedResult> {
  const { fetcher } = input;
  const now = input.now ?? Date.now;
  const deadline = input.deadline ?? Infinity;
  const endpoint = fetcher.endpoint;

  const results = new Map<string, Row[]>();
  const cached = input.useCache === false ? new Map<string, Row[]>() : await cacheLookup(input.storeRoot, fetcher.cacheKey, endpoint, input.items);
  for (const [it, rows] of cached) results.set(it, rows);
  const toSend = input.items.filter((it) => !cached.has(it));

  const size = Math.max(1, fetcher.batchSize);
  const batches: string[][] = [];
  for (let i = 0; i < toSend.length; i += size) batches.push(toSend.slice(i, i + size));

  const records: BatchRecord[] = [];
  /** How many splits led to each batch. */
  const depth: number[] = batches.map(() => 0);
  const fresh: CacheEntry[] = [];
  let unmatched = 0;
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const items = batches[index];
      if (!items) return;
      const base = { index, items, endpoint, query_sha256: fetcher.querySha256 };
      let rec: BatchRecord;
      const remaining = deadline - now();
      if (remaining <= 0) {
        rec = { ...base, status: 'skipped', attempts: 0, n_rows: 0 };
      } else {
        const started_at = new Date().toISOString();
        try {
          const res = await fetcher.fetch(items, Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : undefined);
          unmatched += res.unmatched;
          for (const it of items) {
            const rows = res.byItem.get(it) ?? [];
            results.set(it, rows);
            fresh.push({ item: it, rows });
          }
          rec = { ...base, status: 'ok', http_status: res.http_status, attempts: res.attempts, n_rows: res.n_rows, started_at, finished_at: new Date().toISOString() };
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
          const d = depth[index] ?? 0;
          if (splittable(e) && items.length >= 2 * MIN_SPLIT_ITEMS && d < MAX_SPLIT_DEPTH) {
            const half = Math.ceil(items.length / 2);
            const a = batches.push(items.slice(0, half)) - 1;
            const b = batches.push(items.slice(half)) - 1;
            depth[a] = depth[b] = d + 1;
            rec.split_into = [a, b];
          }
        }
      }
      records[index] = rec;
      await input.onBatch?.(rec);
    }
  };

  const n = Math.max(1, Math.min(input.concurrency ?? 2, batches.length));
  await Promise.all(Array.from({ length: n }, worker));

  if (input.useCache !== false) await cacheStore(input.storeRoot, fetcher.cacheKey, endpoint, fresh);

  const fetched = fresh.map((e) => e.item);
  const pending = records.filter((r) => r.status !== 'ok' && !r.split_into).flatMap((r) => r.items);
  const resolved = cached.size + fetched.length;
  const state: StepState = pending.length === 0 ? 'done' : resolved > 0 ? 'partial' : 'failed';
  return { state, endpoint, cache_key: fetcher.cacheKey, cached: [...cached.keys()], fetched, pending, batches: records, results, unmatched_rows: unmatched };
}
