/**
 * TogoID conversion (docs/specs.md §5.4 "ID → ID"): POST
 * `ids=a,b,c&route=src,dst&report=pair&format=json` to the convert API.
 * One item may map to several targets (1:N); all are kept.
 *
 * TogoID echoes the source in its own normal form (checked 2026-12-01):
 * `HGNC:3236` and `3236` both come back as `HGNC:3236`; gene symbols match
 * case-insensitively and come back in upper case; Ensembl versions are
 * dropped, and so are the versions of RefSeq and INSDC protein accessions
 * (`YP_010100662.1` comes back as `YP_010100662`); PubChem `2244` comes
 * back as `CID2244`. Results are mapped to
 * items through `sourceKey()`. A target value is accepted only if it
 * full-matches the step's target pattern after removing a leading `/`
 * (ChEMBL → PubChem returns `/2244`); anything else is counted as unmatched.
 */

import { createHash } from 'node:crypto';

import type { TogoidStep } from '../ops/types.js';
import type { StepFetcher } from './batch.js';
import type { Row } from './cache.js';
import { FetchError, type HttpClient } from './http.js';

/** The key TogoID uses for a source value of a dataset. */
export function sourceKey(dataset: string, v: string): string {
  const s = v.trim();
  switch (dataset) {
    case 'hgnc':
      return s.replace(/^hgnc:/i, '');
    case 'hgnc_symbol':
      return s.toUpperCase();
    case 'ensembl_gene':
      return s.replace(/\.\d+$/, '');
    case 'pubchem_compound':
      return s.replace(/^CID/i, '');
    // Sequence accessions come back without their version (2026-12-16).
    case 'refseq_protein':
    case 'insdc_cds':
    case 'insdc':
      return s.replace(/\.\d+$/, '');
    case 'pdb':
      return s.toUpperCase();
    default:
      return s;
  }
}

export const MATCH_TOGOID = '承認記号（TogoID）';
export const MATCH_TOGOID_CASE = '承認記号（大文字小文字の違いを補正、TogoID）';

export function togoidFetcher(client: HttpClient, step: TogoidStep, cacheKey: string): StepFetcher {
  const [src, dst] = step.route;
  const target = new RegExp(`^(?:${step.target_pattern})$`, 'u');
  return {
    endpoint: step.endpoint,
    cacheKey,
    querySha256: createHash('sha256').update(`togoid:${src},${dst}`, 'utf8').digest('hex'),
    batchSize: step.batch_size,
    async fetch(items, timeoutMs) {
      const body = new URLSearchParams({ ids: items.join(','), route: `${src},${dst}`, report: 'pair', format: 'json' }).toString();
      const res = await client.request({
        method: 'POST',
        url: step.endpoint,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      let pairs: unknown;
      try {
        pairs = (JSON.parse(res.body) as { results?: unknown }).results;
      } catch {
        throw new FetchError('parse', 'response is not JSON', res.status, res.attempts);
      }
      if (!Array.isArray(pairs)) throw new FetchError('parse', 'no results in TogoID response', res.status, res.attempts);

      const byKey = new Map<string, string[]>();
      for (const it of items) {
        const k = sourceKey(src, it);
        byKey.set(k, [...(byKey.get(k) ?? []), it]);
      }
      const byItem = new Map<string, Row[]>(items.map((it) => [it, []]));
      const seen = new Set<string>();
      let unmatched = 0;
      for (const p of pairs) {
        if (!Array.isArray(p) || typeof p[0] !== 'string' || typeof p[1] !== 'string') {
          unmatched++;
          continue;
        }
        const owners = byKey.get(sourceKey(src, p[0]));
        const value = p[1].trim();
        if (!owners || !target.test(value)) {
          unmatched++;
          continue;
        }
        const id = `${step.target_prefix}${value}`;
        for (const it of owners) {
          if (seen.has(`${it}\t${id}`)) continue;
          seen.add(`${it}\t${id}`);
          const row: Row = { id };
          if (src === 'hgnc_symbol') {
            row['symbol'] = p[0];
            row['match'] = p[0] === it.trim() ? MATCH_TOGOID : MATCH_TOGOID_CASE;
          }
          byItem.get(it)!.push(row);
        }
      }
      return { byItem, unmatched, http_status: res.status, attempts: res.attempts, n_rows: pairs.length };
    },
  };
}
