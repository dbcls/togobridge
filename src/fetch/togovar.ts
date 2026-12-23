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
 *
 * Japanese-panel summary (specs §5.4, decided 2026-12-07 with DBCLS): over
 * JAPANESE_PANELS with an allele frequency, `jp_n_panels`, `jp_min_af` and
 * `jp_max_af`, and `jp_min_gnomad_ratio` / `jp_max_gnomad_ratio` (each over
 * gnomAD genomes overall; absent when gnomAD has no frequency or 0). No
 * threshold and no "common in Japan" call: the researcher judges.
 */

import { createHash } from 'node:crypto';

import { normalizeItem, parseVariant } from '../recipes/bind.js';
import type { StepFetcher } from './batch.js';
import type { Row } from './cache.js';
import { FetchError, type HttpClient } from './http.js';

export const TOGOVAR_API = 'https://grch38.togovar.org/api/search/variant';
/** Same endpoint; a separate name for the gene operation's default. */
export const TOGOVAR_GENE_API = TOGOVAR_API;

/** Fields a togovar_frequency row can carry (recipe output vars are checked against this). */
export const TOGOVAR_FIELD_RE = /^(?:[a-z0-9_]+_(?:af|ac|an|filter)|rs|tgv_id|jp_n_panels|jp_(?:min|max)_gnomad_ratio)$/;

/**
 * Panels counted as Japanese: JGA (WES, SNP array), ToMMo, BBJ, GEM-J, NCBN;
 * not JoGo. `bbj1k` / `bbj2k` carry the same numbers as `jga_wgs.jgad000758`
 * / `jgad000868` (rs671 and GJB2, 2026-12-07), so no `jga_wgs*` panel is
 * used. `ncbn` is the whole NCBN panel: its `ncbn.jpn` subset is a search
 * filter only and is not in result rows.
 */
export const JAPANESE_PANELS = ['tommo', 'gem_j_wga', 'jga_wes', 'jga_snp', 'bbj1k', 'bbj2k', 'ncbn'] as const;

/** The overseas panel the Japanese frequencies are compared with. */
export const OVERSEAS_PANEL = 'gnomad_genomes';

const ratio = (a: number, b: number) => String(Number((a / b).toPrecision(4)));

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
  const jp = JAPANESE_PANELS.map((p) => row[`${p}_af`]).filter((v): v is string => v !== undefined).map(Number);
  if (jp.length) {
    const min = Math.min(...jp);
    const max = Math.max(...jp);
    row['jp_n_panels'] = String(jp.length);
    row['jp_min_af'] = String(min);
    row['jp_max_af'] = String(max);
    const g = Number(row[`${OVERSEAS_PANEL}_af`]);
    if (row[`${OVERSEAS_PANEL}_af`] !== undefined && g > 0) {
      row['jp_min_gnomad_ratio'] = ratio(min, g);
      row['jp_max_gnomad_ratio'] = ratio(max, g);
    }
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

// ---------------------------------------------------------------- variants of a gene

/**
 * ClinVar P/LP variants of a gene (docs/specs.md §5.4, gene list of
 * example 3). One item is one HGNC ID (`HGNC:1101`). Two kinds of request
 * (decided 2026-12-22; measured that day: BRCA2 5,661 P/LP variants, 264
 * of them with a frequency; BRCA1 4,172 and 173):
 *
 * 1. The P/LP total, counted by the API without rows (`?stat=1`,
 *    `limit: 0`; `statistics.filtered`):
 *
 *      {"limit": 0, "query": {"and": [
 *        {"gene": {"relation": "eq", "terms": [1101]}},
 *        {"significance": {"relation": "eq", "source": ["clinvar"],
 *                          "terms": ["pathogenic", "likely_pathogenic"]}}]}}
 *
 * 2. Only the P/LP variants with a frequency in a Japanese panel or in
 *    gnomAD genomes (the comparison example 3 is for), page by page:
 *
 *      {"limit": 1000, "offset": n, "query": {"and": [ gene, significance,
 *        {"or": [{"frequency": {"dataset": {"name": "tommo"},
 *                 "frequency": {"gte": 0}, "filtered": false}}, …]}]}}
 *
 *    `gte: 0` keeps a variant a panel lists with frequency 0 (looked at,
 *    not seen: BRCA2 264 against 255 with `gt: 0`); `filtered: false`
 *    keeps variants that fail a panel's quality filter (the API's default,
 *    stated; 249 with `true`). The row's `_filter` fields are not kept.
 *
 * Integer offsets go up to GENE_VARIANT_CAP (the API allows offset + limit
 * ≤ 10,000). Rows come in position order and there is no other sort, so a
 * cap cuts one end of the gene: after GENE_VARIANT_CAP rows one more row is
 * asked for with the key form of `offset` (the last row's [chromosome,
 * position, reference, alternate]), and if there is one the last kept row
 * carries `capped`. With the frequency condition no real gene comes near
 * the cap; it stays as a guard.
 *
 * The fetcher returns, per gene with P/LP variants, one summary row
 * `{gene_total}` (not a variant: GENE_TOTAL_FIELD) and then one Row per
 * variant: `variant` (chr-pos-ref-alt), `rs`, `clinvar` (VCV IDs),
 * `clinvar_significance` (ClinVar codes, e.g. P; LP),
 * `most_severe_consequence` (SO accession), the Japanese panels' and gnomAD
 * genomes' `_af` and the Japanese summary of frequencyRow (other panels and
 * the ac/an/filter fields are not kept). A gene without P/LP variants gets
 * no rows.
 */

export const GENE_VARIANT_CAP = 10_000;
export const GENE_PAGE = 1000;
export const HGNC_ITEM_PATTERN = 'HGNC:[0-9]{1,6}';
export const GENE_QUERY_SIGNIFICANCE = ['pathogenic', 'likely_pathogenic'] as const;
/** Field of the one summary row per gene: the number of P/LP variants (all, with a frequency or not). */
export const GENE_TOTAL_FIELD = 'gene_total';
/** Panels a fetched variant must have a frequency in (any of them). */
export const GENE_FREQUENCY_PANELS = [...JAPANESE_PANELS, OVERSEAS_PANEL] as const;

const KEEP_FIELDS = new Set<string>([
  ...JAPANESE_PANELS.map((p) => `${p}_af`),
  `${OVERSEAS_PANEL}_af`,
  'jp_n_panels',
  'jp_min_af',
  'jp_max_af',
  'jp_min_gnomad_ratio',
  'jp_max_gnomad_ratio',
  'rs',
]);

interface GeneApiRow extends ApiRow {
  external_links?: { dbsnp?: Array<{ title?: unknown }>; clinvar?: Array<{ title?: unknown }> };
  significance?: Array<{ source?: unknown; interpretations?: unknown }>;
  most_severe_consequence?: unknown;
}

function hgncNumber(hgnc: string): number {
  const m = /^HGNC:([0-9]{1,6})$/.exec(hgnc);
  if (!m) throw new FetchError('refused', 'item is not an HGNC ID');
  return Number(m[1]);
}

const genePlp = (hgnc: string) => [
  { gene: { relation: 'eq', terms: [hgncNumber(hgnc)] } },
  { significance: { relation: 'eq', source: ['clinvar'], terms: [...GENE_QUERY_SIGNIFICANCE] } },
];

/** A frequency (0 included) in any of GENE_FREQUENCY_PANELS, quality filter or not. */
export const GENE_FREQUENCY_CLAUSE = {
  or: GENE_FREQUENCY_PANELS.map((name) => ({ frequency: { dataset: { name }, frequency: { gte: 0 }, filtered: false } })),
};

/** What a plan records as the gene step's query form (its sha256 is the plan's and cache key's). */
export function geneQueryForm(cap: number): string {
  return `togovar:search/variant:gene,clinvar=${GENE_QUERY_SIGNIFICANCE.join(',')}:total;with ${JSON.stringify(GENE_FREQUENCY_CLAUSE)}:cap=${cap}`;
}

/** The request body counting a gene's P/LP variants (send with `?stat=1`). */
export function geneTotalQuery(hgnc: string): unknown {
  return { limit: 0, query: { and: genePlp(hgnc) } };
}

/** The request body for one page of a gene's P/LP variants with a frequency. */
export function geneVariantsQuery(hgnc: string, offset: number | [string, number, string, string], limit = GENE_PAGE): unknown {
  return { limit, offset, query: { and: [...genePlp(hgnc), GENE_FREQUENCY_CLAUSE] } };
}

const titles = (xs: Array<{ title?: unknown }> | undefined) => [...new Set((xs ?? []).map((e) => e.title).filter((t): t is string => typeof t === 'string'))].sort();

/** One Row for a variant of a gene query. */
export function geneVariantRow(r: GeneApiRow): Row {
  const row: Row = {};
  row['variant'] = `${String(r.chromosome)}-${String(r.position)}-${String(r.reference)}-${String(r.alternate)}`;
  for (const [k, v] of Object.entries(frequencyRow(r))) if (KEEP_FIELDS.has(k)) row[k] = v;
  const vcv = titles(r.external_links?.clinvar);
  if (vcv.length) row['clinvar'] = vcv.join('; ');
  const codes = new Set<string>();
  for (const s of r.significance ?? []) {
    if (s.source !== 'clinvar' || !Array.isArray(s.interpretations)) continue;
    for (const c of s.interpretations) if (typeof c === 'string') codes.add(c);
  }
  if (codes.size) row['clinvar_significance'] = [...codes].sort().join('; ');
  if (typeof r.most_severe_consequence === 'string') row['most_severe_consequence'] = r.most_severe_consequence;
  return row;
}

export interface TogovarGeneStepInput {
  endpoint: string;
  cap?: number;
}

export function togovarGeneFetcher(client: HttpClient, step: TogovarGeneStepInput, cacheKey: string): StepFetcher {
  const cap = step.cap ?? GENE_VARIANT_CAP;
  const page = Math.min(GENE_PAGE, cap);
  return {
    endpoint: step.endpoint,
    cacheKey,
    querySha256: createHash('sha256').update(geneQueryForm(cap), 'utf8').digest('hex'),
    batchSize: 1,
    async fetch(items, timeoutMs) {
      const byItem = new Map<string, Row[]>();
      let attempts = 0;
      let status = 200;
      let nRows = 0;
      const call = async (body: unknown, stat: 0 | 1) => {
        const res = await client.json(`${step.endpoint}?stat=${stat}`, { method: 'POST', body, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
        attempts += res.attempts;
        status = res.status;
        return { status: res.status, data: res.data as { data?: unknown; statistics?: { filtered?: unknown } } };
      };
      const post = async (body: unknown) => {
        const res = await call(body, 0);
        if (!Array.isArray(res.data.data)) throw new FetchError('parse', 'no data in TogoVar response', res.status, attempts);
        return res.data.data as GeneApiRow[];
      };
      const total = async (hgnc: string) => {
        const res = await call(geneTotalQuery(hgnc), 1);
        const n = res.data.statistics?.filtered;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new FetchError('parse', 'no count in TogoVar response', res.status, attempts);
        return n;
      };
      for (const hgnc of items) {
        const n = await total(hgnc);
        if (n === 0) {
          byItem.set(hgnc, []);
          continue;
        }
        const raw: GeneApiRow[] = [];
        for (let offset = 0; offset < cap; offset += page) {
          const data = await post(geneVariantsQuery(hgnc, offset, Math.min(page, cap - offset)));
          raw.push(...data);
          if (data.length < Math.min(page, cap - offset)) break;
        }
        const rows = raw.map(geneVariantRow);
        const last = raw[raw.length - 1];
        if (raw.length >= cap && last) {
          const key: [string, number, string, string] = [String(last.chromosome), Number(last.position), String(last.reference), String(last.alternate)];
          if ((await post(geneVariantsQuery(hgnc, key, 1))).length > 0) rows[rows.length - 1]!['capped'] = '1';
        }
        nRows += rows.length;
        byItem.set(hgnc, [{ [GENE_TOTAL_FIELD]: String(n) }, ...rows]);
      }
      return { byItem, unmatched: 0, http_status: status, attempts, n_rows: nRows };
    },
  };
}
