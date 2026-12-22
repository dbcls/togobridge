/**
 * Operations: what a plan runs (docs/specs.md §5.3, §5.4). A recipe from
 * the bundle, an ID conversion (TogoID) and a name resolution are all
 * operations, so they share planning, batching, the cache, the send log,
 * the join and the export. Recipes come from recipes/bundle.json; the
 * others are functions defined in src/ops/registry.ts (仕様書2.1.2: they
 * are not recipes).
 */

import type { Aggregate, BundleSparqlStep, OutputColumn, OutputUnit } from '../recipes/types.js';
import type { ColumnKind } from '../table/classify.js';

export type OpKind = 'recipe' | 'convert' | 'resolve' | 'function';
export type StepMode = 'fallback' | 'all';

export interface TogoidStep {
  type: 'togoid';
  endpoint: string;
  /** TogoID dataset names, source → target. */
  route: [string, string];
  /** Full-match pattern of a converted ID as written in the output. */
  target_pattern: string;
  /** How a TogoID result value is written (e.g. 3236 → HGNC:3236). */
  target_prefix: string;
  batch_size: number;
  /**
   * Only items that full-match this pattern go to this step (one route per
   * accession form, e.g. RefSeq or INSDC protein → UniProt); the others are
   * answered "no rows" by it without being sent.
   */
  pattern?: string;
  /** Short name of the items this step takes (status text, view). */
  label_ja?: string;
}

export interface HgncStep {
  type: 'hgnc_symbol';
  /** Base URL of HGNC REST `fetch` (…/fetch). */
  endpoint: string;
  batch_size: 1;
}

/** TogoVar REST frequencies for GRCh38 variants (src/fetch/togovar.ts). */
export interface TogovarStep {
  type: 'togovar_frequency';
  endpoint: string;
  batch_size: number;
}

/** TogoVar REST: ClinVar P/LP variants of a gene, paged up to `cap` (src/fetch/togovar.ts). */
export interface TogovarGeneStep {
  type: 'togovar_gene';
  endpoint: string;
  batch_size: 1;
  cap: number;
}

export type OpStep = (BundleSparqlStep & { type: 'sparql' }) | TogoidStep | HgncStep | TogovarStep | TogovarGeneStep;

/** One output column: the result-row field it comes from (and, for recipes, its step). */
export type OutColumn = OutputColumn;

export type OpOutput =
  | { mode: 'aggregate'; aggregate: Aggregate; unit?: OutputUnit; columns: OutColumn[] }
  /**
   * One output row per distinct result (1:N preserved). The first column is
   * the new identifier, of `kind`, and can be the source of a later plan.
   */
  | { mode: 'expand'; kind: ColumnKind; columns: OutColumn[] }
  /**
   * One output row per item (row count unchanged) with counts only: `n` is
   * the number of result rows, and each column counts the rows whose `var`
   * is not empty. The result rows themselves go to the export (sheet
   * DETAIL_SHEET), with `detail` columns (src/export/export.ts).
   * With `total`, a row carrying `total.var` is not a result row but the
   * item's summary: its value (a count the source reported) becomes column
   * `total.name`, placed before `n`; such rows are not counted in `n` or
   * the other columns and are not exported as detail.
   */
  | { mode: 'counts'; total?: OutColumn; columns: OutColumn[]; detail: OutColumn[] };

export interface Operation {
  kind: OpKind;
  /** recipe id, `convert:<source kind>:<target kind>` or `resolve:gene_symbol`. */
  id: string;
  /** Prefix of the result columns (`<short>_n`, `<short>_status`). */
  short: string;
  version: number;
  /** sha256 of the definition (recipes: the bundle's recipe sha256). */
  sha256: string;
  title_ja: string;
  summary_ja: string;
  input: { kind: ColumnKind; pattern: string };
  params: Array<{ name: string; label_ja: string; pattern: string; default?: string }>;
  /**
   * Steps run in order. Step 0 gets every item. With `step_mode` `fallback`
   * (the default; functions) a later step gets only the items for which all
   * earlier steps returned no rows; with `all` (recipes with several steps)
   * every step gets every item and the output columns say which step they
   * read.
   */
  steps: OpStep[];
  step_mode?: StepMode;
  output: OpOutput;
  /** TogoMCP ref the recipe's query came from (recipes only). */
  togomcp_ref?: string;
}
