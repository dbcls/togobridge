/**
 * TogoVar allele frequencies (docs/specs.md §5.4, the REST step
 * `togovar_frequency` of recipe `togovar_jp_frequency_clinical`).
 * Frequencies are not in TogoVar SPARQL (MIE `togovar` gotcha
 * `no_frequencies`), so this fixed operation asks the TogoVar REST API:
 *
 *   POST {endpoint}?stat=0   Accept: application/json (else 501)
 *   {"limit": 1000, "query": {"or": [{"variant": {chromosome, position,
 *     reference, alternate}}, …]}}
 *
 * one exact-variant clause per item (VCF position and alleles, as in the
 * variant IRI; checked 2026-12-02: the deletion 1-17023993-CCA-C matches as
 * written). `or` needs at least two clauses, so a single item is sent bare.
 * 100 variants took 1.0 s and returned one row each (171 KB).
 *
 * A result row becomes one Row per item with, for every frequency panel
 * (`source`, dots replaced by `_`), `<panel>_af`, `<panel>_ac`, `<panel>_an`
 * and `<panel>_filter`, plus `rs` (dbSNP IDs) and `tgv_id`. Items are matched
 * in the normal form of `normalizeItem('grch38_variant', …)`.
 */

import { createHash } from 'node:crypto';

import { normalizeItem, parseVariant } from '../recipes/bind.js';
import type { StepFetcher } from './batch.js';
import type { Row } from './cache.js';
import { FetchError, type HttpClient } from './http.js';

export const TOGOVAR_API = 'https://grch38.togovar.org/api/search/variant';

/** Fields a togovar_frequency row can carry (recipe output vars are checked against this). */
export const TOGOVAR_FIELD_RE = /^(?:[a-z0-9_]+_(?:af|ac|an|filter)|rs|tgv_id)$/;

/** Upper bound of one request: the API's `limit` maximum. */
export const TOGOVAR_MAX_BATCH = 1000;

const panel = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]/g, '_');

interface ApiRow {
  id?: unknown;
  chromosome?: unknown;
  position?: unknown;
  reference?: unknown;
  alternate?: unknown;
  external_links?: { dbsnp?: Array<{ title?: unknown }> };
  frequencies?: Array<Record<string, unknown>>;
}

/** One Row from a TogoVar search row. */
export function frequencyRow(r: ApiRow): Row {
  const row: Row = {};
  if (typeof r.id === 'string') row['tgv_id'] = r.id;
  const rs = (r.external_links?.dbsnp ?? []).map((e) => e.title).filter((t): t is string => typeof t === 'string');
  if (rs.length) row['rs'] = [...new Set(rs)].sort().join('; ');
  for (const f of r.frequencies ?? []) {
    if (typeof f['source'] !== 'string') continue;
    const p = panel(f['source']);
    for (const k of ['af', 'ac', 'an'] as const) {
      const v = f[k];
      if (typeof v === 'number' && Number.isFinite(v)) row[`${p}_${k}`] = String(v);
    }
    const filter = f['filter'];
    if (Array.isArray(filter)) row[`${p}_filter`] = filter.filter((x) => typeof x === 'string').join(',');
    else if (typeof filter === 'string') row[`${p}_filter`] = filter;
  }
  return row;
}

/** The request body for a batch of normalized items. */
export function frequencyQuery(items: readonly string[]): unknown {
  const clauses = items.map((it) => {
    const v = parseVariant(it);
    if (!v) throw new FetchError('refused', 'item is not a GRCh38 variant');
    return { variant: { chromosome: v.chr, position: Number(v.pos), reference: v.ref, alternate: v.alt } };
  });
  return { limit: TOGOVAR_MAX_BATCH, query: clauses.length === 1 ? clauses[0] : { or: clauses } };
}

export interface TogovarStepInput {
  endpoint: string;
  batch_size: number;
}

export function togovarFetcher(client: HttpClient, step: TogovarStepInput, cacheKey: string): StepFetcher {
  return {
    endpoint: step.endpoint,
    cacheKey,
    querySha256: createHash('sha256').update('togovar:search/variant:frequencies', 'utf8').digest('hex'),
    batchSize: Math.min(step.batch_size, TOGOVAR_MAX_BATCH),
    async fetch(items, timeoutMs) {
      const owners = new Map<string, string[]>();
      for (const it of items) {
        const k = normalizeItem('grch38_variant', it);
        owners.set(k, [...(owners.get(k) ?? []), it]);
      }
      const res = await client.json(`${step.endpoint}?stat=0`, {
        method: 'POST',
        body: frequencyQuery([...owners.keys()]),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const data = (res.data as { data?: unknown }).data;
      if (!Array.isArray(data)) throw new FetchError('parse', 'no data in TogoVar response', res.status, res.attempts);
      const byItem = new Map<string, Row[]>(items.map((it) => [it, []]));
      let unmatched = 0;
      for (const r of data as ApiRow[]) {
        const key = normalizeItem('grch38_variant', `${String(r.chromosome)}-${String(r.position)}-${String(r.reference)}-${String(r.alternate)}`);
        const its = owners.get(key);
        if (!its) {
          unmatched++;
          continue;
        }
        const row = frequencyRow(r);
        for (const it of its) if (byItem.get(it)!.length === 0) byItem.get(it)!.push(row);
      }
      return { byItem, unmatched, http_status: res.status, attempts: res.attempts, n_rows: data.length };
    },
  };
}
