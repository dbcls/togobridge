/**
 * The operations a plan can run (src/ops/types.ts):
 *
 *   recipe:<id>                 a recipe from recipes/bundle.json
 *   convert:<target kind>       ID → ID through TogoID, 1:N preserved
 *                               (gene IDs among themselves; ChEMBL ↔ PubChem)
 *   resolve:gene_symbol         gene symbol → HGNC ID: TogoID for approved
 *                               symbols, then HGNC REST (previous symbol,
 *                               then alias) for the symbols TogoID missed;
 *                               ambiguous aliases are listed, not guessed
 *   function:togovar_gene_clinical
 *                               HGNC ID → counts of the gene's ClinVar P/LP
 *                               variants with Japanese and gnomAD frequencies
 *                               (TogoVar REST); variants go to the export
 *   resolve:<id>                a resolution in the bundle (`use: resolve`),
 *                               e.g. resolve:compound_name (ChEMBL, MIE
 *                               example chembl/molecule_name_resolve); it is
 *                               built and checked like a recipe
 *
 * Routes were checked against the TogoID API on 2026-12-01: every pair of
 * uniprot, ensembl_gene, hgnc, ncbigene converts directly; hgnc_symbol
 * converts only to hgnc; chembl_compound ↔ pubchem_compound.
 *
 * Endpoints can be overridden with `endpoint_overrides` keys `togoid`,
 * `hgnc` and `togovar_api` (local mirrors, tests), like SPARQL databases.
 */

import { createHash } from 'node:crypto';

import { GENE_FREQUENCY_CLAUSE, GENE_TOTAL_FIELD, GENE_VARIANT_CAP, HGNC_ITEM_PATTERN, JAPANESE_PANELS, OVERSEAS_PANEL, TOGOVAR_GENE_API } from '../fetch/togovar.js';
import type { Bundle, BundleRecipe } from '../recipes/types.js';
import type { ColumnKind } from '../table/classify.js';
import { shapeOf } from '../table/idkind.js';
import type { Operation, OpStep } from './types.js';

export const TOGOID_ENDPOINT = 'https://api.togoid.dbcls.jp/convert';
export const HGNC_ENDPOINT = 'https://rest.genenames.org/fetch';

const UNIPROT = '[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2}';

interface TogoidKind {
  dataset: string;
  /** Items sent: full-match pattern. */
  pattern: string;
  /** Output: pattern of a converted value (after the prefix) and the prefix added. */
  out: string;
  prefix: string;
  /** Result column name for a conversion to this kind. */
  column: string;
}

export const TOGOID_KINDS: Partial<Record<ColumnKind, TogoidKind>> = {
  uniprot: { dataset: 'uniprot', pattern: `(?:${UNIPROT})(?:-[0-9]+)?`, out: `(?:${UNIPROT})(?:-[0-9]+)?`, prefix: '', column: 'uniprot' },
  ensembl_gene: { dataset: 'ensembl_gene', pattern: 'ENS[A-Z]*G[0-9]{11}(?:\\.[0-9]+)?', out: 'ENS[A-Z]*G[0-9]{11}(?:\\.[0-9]+)?', prefix: '', column: 'ensembl_gene' },
  hgnc_id: { dataset: 'hgnc', pattern: 'HGNC:[0-9]{1,6}', out: '[0-9]{1,6}', prefix: 'HGNC:', column: 'hgnc_id' },
  ncbigene: { dataset: 'ncbigene', pattern: '[0-9]{1,10}', out: '[0-9]{1,10}', prefix: '', column: 'ncbigene' },
  chembl: { dataset: 'chembl_compound', pattern: 'CHEMBL[0-9]+', out: 'CHEMBL[0-9]+', prefix: '', column: 'chembl_id' },
  pubchem_cid: { dataset: 'pubchem_compound', pattern: '[0-9]{1,12}', out: '[0-9]{1,12}', prefix: '', column: 'pubchem_cid' },
  // Entry IDs only: a chain (8YO3_C) is not a PDB ID here (src/table/idkind.ts).
  pdb: { dataset: 'pdb', pattern: '[0-9][A-Za-z0-9]{3}', out: '[0-9][A-Za-z0-9]{3}', prefix: '', column: 'pdb' },
};

const GENE_KINDS: ColumnKind[] = ['uniprot', 'ensembl_gene', 'hgnc_id', 'ncbigene'];
const COMPOUND_KINDS: ColumnKind[] = ['chembl', 'pubchem_cid'];
const STRUCTURE_KINDS: ColumnKind[] = ['uniprot', 'pdb'];

/**
 * Protein accessions of a BLAST hit table (specs §5.7) → UniProt: one
 * TogoID route per accession form, each step sending only items of its
 * form. Other forms (INSDC proteins with seven digits, PDB chains) have no
 * route and are never sent. Version suffixes are sent as written: TogoID
 * drops them itself (YP_010100662.1 → A0A3T0IM76, 2026-12-16).
 */
const PROTEIN_ROUTES: Array<{ dataset: string; shape: 'refseq_protein' | 'insdc_protein' }> = [
  { dataset: 'refseq_protein', shape: 'refseq_protein' },
  { dataset: 'insdc_cds', shape: 'insdc_protein' },
];

export function conversionTargets(source: ColumnKind): ColumnKind[] {
  if (source === 'protein_accession') return ['uniprot'];
  const out: ColumnKind[] = [];
  for (const group of [GENE_KINDS, COMPOUND_KINDS, STRUCTURE_KINDS]) {
    if (group.includes(source)) for (const k of group) if (k !== source && !out.includes(k)) out.push(k);
  }
  return out;
}

function proteinToUniprotOp(overrides: Overrides): Operation {
  const t = TOGOID_KINDS.uniprot!;
  const steps: OpStep[] = PROTEIN_ROUTES.map((r) => {
    const shape = shapeOf(r.shape);
    return {
      type: 'togoid',
      endpoint: overrides['togoid'] ?? TOGOID_ENDPOINT,
      route: [r.dataset, t.dataset],
      target_pattern: t.out,
      target_prefix: t.prefix,
      batch_size: 500,
      pattern: shape.pattern,
      label_ja: shape.label_ja,
    };
  });
  const def = { v: 1, source: 'protein_accession', target: 'uniprot', routes: steps.map((s) => (s.type === 'togoid' ? [s.route, s.pattern] : null)), out: t.out };
  return {
    kind: 'convert',
    id: 'convert:protein_accession:uniprot',
    short: 'convert_uniprot',
    version: 1,
    sha256: sha(def),
    title_ja: 'タンパク質のアクセッションから UniProt へ（TogoID）',
    summary_ja:
      'RefSeq（NP_、YP_、WP_ など）と INSDC（3文字＋5桁）のタンパク質のアクセッションを、形式ごとに TogoID で UniProt に変換します。ほかの形式（3文字＋7桁の INSDC、PDB の鎖など）は送りません。1つの ID が複数に対応する場合は、行を増やしてすべて残します。',
    input: { kind: 'protein_accession', pattern: steps.map((s) => `(?:${(s as { pattern: string }).pattern})`).join('|') },
    params: [],
    steps,
    output: { mode: 'expand', kind: 'uniprot', columns: [{ var: 'id', name: t.column, transform: 'none' }] },
  };
}

/** Gene symbols as written in tables: a letter, then letters, digits, '.', '-', '_' (at most 30). */
export const GENE_SYMBOL_PATTERN = '[A-Za-z][A-Za-z0-9._-]{0,29}';

const sha = (o: unknown) => createHash('sha256').update(JSON.stringify(o), 'utf8').digest('hex');

type Overrides = Readonly<Record<string, string>>;

export function convertOp(source: ColumnKind, target: ColumnKind, overrides: Overrides = {}): Operation | undefined {
  if (source === 'protein_accession') return target === 'uniprot' ? proteinToUniprotOp(overrides) : undefined;
  const s = TOGOID_KINDS[source];
  const t = TOGOID_KINDS[target];
  if (!s || !t || !conversionTargets(source).includes(target)) return undefined;
  const step: OpStep = {
    type: 'togoid',
    endpoint: overrides['togoid'] ?? TOGOID_ENDPOINT,
    route: [s.dataset, t.dataset],
    target_pattern: t.out,
    target_prefix: t.prefix,
    batch_size: 500,
  };
  const def = { v: 1, source, target, route: step.route, out: t.out, prefix: t.prefix };
  return {
    kind: 'convert',
    id: `convert:${source}:${target}`,
    short: `convert_${target}`,
    version: 1,
    sha256: sha(def),
    title_ja: `ID の変換（TogoID）`,
    summary_ja: '識別子を別のデータベースの識別子に変換します。1つの ID が複数に対応する場合は、行を増やしてすべて残します。',
    input: { kind: source, pattern: s.pattern },
    params: [],
    steps: [step],
    output: { mode: 'expand', kind: target, columns: [{ var: 'id', name: t.column, transform: 'none' }] },
  };
}

export function resolveGeneSymbolOp(overrides: Overrides = {}): Operation {
  const steps: OpStep[] = [
    {
      type: 'togoid',
      endpoint: overrides['togoid'] ?? TOGOID_ENDPOINT,
      route: ['hgnc_symbol', 'hgnc'],
      target_pattern: '[0-9]{1,6}',
      target_prefix: 'HGNC:',
      batch_size: 500,
    },
    { type: 'hgnc_symbol', endpoint: overrides['hgnc'] ?? HGNC_ENDPOINT, batch_size: 1 },
  ];
  const def = { v: 1, steps: steps.map((s) => ({ ...s, endpoint: undefined })) };
  return {
    kind: 'resolve',
    id: 'resolve:gene_symbol',
    short: 'resolve_gene',
    version: 1,
    sha256: sha(def),
    title_ja: '遺伝子記号から HGNC ID へ（TogoID、HGNC）',
    summary_ja:
      '承認済みの遺伝子記号は TogoID で HGNC ID に変換します。変換できなかった記号だけを HGNC に問い合わせ、以前の記号、別名の順に調べます。別名が複数の遺伝子に当たる場合は推測せず「あいまい」とします。',
    input: { kind: 'gene_symbol', pattern: GENE_SYMBOL_PATTERN },
    params: [],
    steps,
    output: {
      mode: 'expand',
      kind: 'hgnc_id',
      columns: [
        { var: 'id', name: 'hgnc_id', transform: 'none' },
        { var: 'symbol', name: 'hgnc_symbol', transform: 'none' },
        { var: 'match', name: 'hgnc_match', transform: 'none' },
      ],
    },
  };
}

export const GENE_CLINICAL_OP = 'function:togovar_gene_clinical';

const col = (v: string, name = v) => ({ var: v, name, transform: 'none' as const });

/** specs §5.4: a gene list in example 3. No threshold and no "common in Japan" call. */
export function geneClinicalOp(overrides: Overrides = {}): Operation {
  const step: OpStep = { type: 'togovar_gene', endpoint: overrides['togovar_api'] ?? TOGOVAR_GENE_API, batch_size: 1, cap: GENE_VARIANT_CAP };
  const detail = [
    col('variant', 'grch38_variant'),
    col('rs', 'dbsnp'),
    col('clinvar', 'clinvar_vcv'),
    col('clinvar_significance'),
    col('most_severe_consequence'),
    ...JAPANESE_PANELS.map((p) => col(`${p}_af`)),
    col('jp_n_panels'),
    col('jp_min_af'),
    col('jp_max_af'),
    col(`${OVERSEAS_PANEL}_af`),
    col('jp_min_gnomad_ratio'),
    col('jp_max_gnomad_ratio'),
  ];
  const def = { v: 2, cap: step.cap, panels: JAPANESE_PANELS, overseas: OVERSEAS_PANEL, with_frequency: GENE_FREQUENCY_CLAUSE, detail: detail.map((d) => d.var) };
  return {
    kind: 'function',
    id: GENE_CLINICAL_OP,
    short: 'plp',
    version: 2,
    sha256: sha(def),
    title_ja: '遺伝子の病原性変異と日本人集団の頻度（TogoVar）',
    summary_ja:
      `遺伝子（HGNC ID）ごとに、ClinVar で病原性（pathogenic / likely pathogenic）とされた変異の数を TogoVar で数え、そのうち日本人集団または gnomAD の頻度がある変異を、頻度を付けて取ります。` +
      `表には遺伝子ごとの件数だけを入れ、変異ごとの頻度は書き出しファイルの「変異」シートに出します。「日本人で多い」といった判定はしません。1遺伝子 ${GENE_VARIANT_CAP.toLocaleString('en-US')}変異まで。`,
    input: { kind: 'hgnc_id', pattern: HGNC_ITEM_PATTERN },
    params: [],
    steps: [step],
    output: {
      mode: 'counts',
      total: col(GENE_TOTAL_FIELD, 'plp_total'),
      columns: [col('jp_n_panels', 'plp_with_jp_af'), col(`${OVERSEAS_PANEL}_af`, 'plp_with_gnomad_af'), col('capped', 'plp_capped')],
      detail,
    },
  };
}

export function recipeOp(bundle: Bundle, r: BundleRecipe, overrides: Overrides = {}): Operation {
  const resolve = r.use === 'resolve';
  return {
    kind: resolve ? 'resolve' : 'recipe',
    id: resolve ? `resolve:${r.id}` : r.id,
    short: resolve ? `resolve_${r.id.split('_')[0]}` : r.id,
    version: r.version,
    sha256: r.sha256,
    title_ja: r.title_ja,
    summary_ja: r.summary_ja,
    input: r.input,
    params: r.params,
    steps: r.steps.map((s): OpStep => {
      if (s.type === 'rest') return { type: 'togovar_frequency', endpoint: overrides['togovar_api'] ?? s.endpoint, batch_size: s.batch_size };
      return { ...s, endpoint: overrides[s.database] ?? s.endpoint };
    }),
    ...(r.steps.length > 1 ? { step_mode: 'all' as const } : {}),
    output:
      'expand' in r.output
        ? { mode: 'expand', kind: r.output.expand, columns: r.output.columns }
        : { mode: 'aggregate', aggregate: r.output.aggregate, ...(r.output.unit ? { unit: r.output.unit } : {}), columns: r.output.columns },
    togomcp_ref: bundle.togomcp_ref,
  };
}

export function recipeRunnable(r: BundleRecipe): boolean {
  return r.steps.length > 0 && r.steps.every((s) => s.type === 'sparql' || (s.type === 'rest' && s.operation === 'togovar_frequency'));
}

/** A runnable bundle entry by operation id: `resolve:<id>` for resolutions, the bare id for recipes. */
function bundleOp(id: string, bundle: Bundle, overrides: Overrides = {}): Operation | undefined {
  const resolve = id.startsWith('resolve:');
  const rid = resolve ? id.slice('resolve:'.length) : id;
  const r = bundle.recipes.find((x) => x.id === rid && (x.use === 'resolve') === resolve);
  return r && recipeRunnable(r) ? recipeOp(bundle, r, overrides) : undefined;
}

/** Resolutions in the bundle (for list_recipes). */
export function bundleResolutions(bundle: Bundle): BundleRecipe[] {
  return bundle.recipes.filter((r) => r.use === 'resolve' && recipeRunnable(r));
}

/**
 * The operation for a plan_fetch `step`:
 *   recipe:<id> | <id>            a recipe
 *   convert:<target kind>         conversion from the column's kind
 *   resolve:gene_symbol | resolve:<id>
 */
export function findOperation(step: string, sourceKind: ColumnKind | undefined, bundle: Bundle, overrides: Overrides = {}): Operation | undefined {
  if (step.startsWith('convert:')) {
    const target = step.slice('convert:'.length) as ColumnKind;
    return sourceKind ? convertOp(sourceKind, target, overrides) : undefined;
  }
  if (step === 'resolve:gene_symbol') return resolveGeneSymbolOp(overrides);
  if (step === GENE_CLINICAL_OP) return geneClinicalOp(overrides);
  if (step.startsWith('resolve:')) return bundleOp(step, bundle, overrides);
  return bundleOp(step.startsWith('recipe:') ? step.slice('recipe:'.length) : step, bundle, overrides);
}

/** The operation a stored plan ran, rebuilt from its id (endpoints as recorded in the plan). */
export function operationById(id: string, bundle: Bundle): Operation | undefined {
  const m = /^convert:([a-z_]+):([a-z_]+)$/.exec(id);
  if (m) return convertOp(m[1] as ColumnKind, m[2] as ColumnKind);
  if (id === 'resolve:gene_symbol') return resolveGeneSymbolOp();
  if (id === GENE_CLINICAL_OP) return geneClinicalOp();
  return bundleOp(id, bundle);
}
