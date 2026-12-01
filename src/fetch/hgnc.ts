/**
 * Gene symbols that TogoID did not convert: HGNC REST (docs/specs.md §5.4,
 * decision 2026-11-26). Per symbol `GET {endpoint}/prev_symbol/{s}`, then
 * `GET {endpoint}/alias_symbol/{s}` if that finds nothing, with
 * `Accept: application/json`. The rate limit (10 per second) is the HTTP
 * client's host policy for rest.genenames.org.
 *
 * Rows: one record → [{id, symbol, match: 以前の記号 | 別名}]; several
 * records → one row per candidate with match あいまい (the join lists them
 * and does not pick one); none → [].
 */

import { createHash } from 'node:crypto';

import type { HgncStep } from '../ops/types.js';
import type { StepFetcher } from './batch.js';
import type { Row } from './cache.js';
import { FetchError, type HttpClient } from './http.js';

export const MATCH_PREV = '以前の記号（HGNC）';
export const MATCH_ALIAS = '別名（HGNC）';
export const MATCH_AMBIGUOUS = 'あいまい';

interface Doc {
  hgnc_id?: unknown;
  symbol?: unknown;
}

export function hgncFetcher(client: HttpClient, step: HgncStep, cacheKey: string): StepFetcher {
  const base = step.endpoint.replace(/\/+$/, '');
  const get = async (field: string, symbol: string, timeoutMs: number | undefined) => {
    const r = await client.json(`${base}/${field}/${encodeURIComponent(symbol)}`, timeoutMs !== undefined ? { timeoutMs } : {});
    const docs = (r.data as { response?: { docs?: unknown } }).response?.docs;
    if (!Array.isArray(docs)) throw new FetchError('parse', 'no response.docs in HGNC response', r.status, r.attempts);
    const ok = (docs as Doc[]).filter((d) => typeof d.hgnc_id === 'string' && typeof d.symbol === 'string') as Array<{ hgnc_id: string; symbol: string }>;
    return { docs: ok, status: r.status, attempts: r.attempts };
  };
  return {
    endpoint: step.endpoint,
    cacheKey,
    querySha256: createHash('sha256').update('hgnc:fetch:prev_symbol,alias_symbol', 'utf8').digest('hex'),
    batchSize: 1,
    async fetch(items, timeoutMs) {
      const byItem = new Map<string, Row[]>();
      let attempts = 0;
      let status = 200;
      let nRows = 0;
      for (const s of items) {
        let r = await get('prev_symbol', s, timeoutMs);
        attempts += r.attempts;
        let match = MATCH_PREV;
        if (r.docs.length === 0) {
          r = await get('alias_symbol', s, timeoutMs);
          attempts += r.attempts;
          match = MATCH_ALIAS;
        }
        status = r.status;
        nRows += r.docs.length;
        const ambiguous = r.docs.length > 1;
        byItem.set(
          s,
          r.docs.map((d) => ({ id: d.hgnc_id, symbol: d.symbol, match: ambiguous ? MATCH_AMBIGUOUS : match })),
        );
      }
      return { byItem, unmatched: 0, http_status: status, attempts, n_rows: nRows };
    },
  };
}
