/**
 * Recipe types (docs/recipe_spec.md). The source form is hand-written YAML in
 * recipes/*.yaml; the bundle form is generated into recipes/bundle.json and is
 * the only form the server reads at run time.
 */

import type { ColumnKind } from '../table/classify.js';

export const RECIPE_SPEC = 1;
export const BUNDLE_SPEC = 1;

/**
 * How a result value is written: as is, the IRI's last segment, an OBO IRI
 * as a CURIE (GO:0005515), or a TogoVar variant IRI as chr-pos-ref-alt
 * (http://identifiers.org/hco/12/GRCh38#111803962-G-A → 12-111803962-G-A).
 */
export type Transform = 'none' | 'local_name' | 'obo_curie' | 'hco_variant';
export const TRANSFORMS: readonly Transform[] = ['none', 'local_name', 'obo_curie', 'hco_variant'];
export type Aggregate = 'list' | 'numeric_summary' | 'first';
export type RestOperation = 'togovar_frequency';
export type QueryEdit = 'drop_limit';
/**
 * How items enter the query: `values` replaces the items of one
 * `VALUES ?var {…}` block; `bif_or` also rewrites the one
 * `bif:contains "'a' OR 'b'"` text prefilter (Virtuoso) to the same items.
 */
export type BindKind = 'values' | 'bif_or';
/**
 * Items are sent and matched in this form; the table keeps its own spelling.
 * `grch38_variant`: `chr12:111803962:G>A`, `12-111803962-G-A` and the like
 * become the hco local ID `12/GRCh38#111803962-G-A` (VCF position and
 * alleles, as in TogoVar's variant IRIs).
 */
export type BindNormalize = 'lowercase' | 'grch38_variant';
/** `recipe`: adds attribute columns. `resolve`: a name resolution (specs §5.4), one row per match. */
export type RecipeUse = 'recipe' | 'resolve';

export interface RecipeBind {
  /** Variable that carries the input items (`VALUES ?variable { … }`). */
  variable: string;
  /**
   * A fixed term in the MIE example (e.g. `uniprot:P01308`) that the build
   * replaces with `?variable` plus a `VALUES` block. Omit when the example
   * already anchors the variable in `VALUES`.
   */
  anchor?: string;
  /** How one item is written into VALUES; must contain `{item}`. */
  term: string;
  /** Full-match regex with a named group `item`: result value → input item. */
  key_regex: string;
  kind?: BindKind;
  normalize?: BindNormalize;
  /**
   * The example neither fixes nor lists the variable (e.g. ?molecule in a
   * per-target query): the build adds an empty `VALUES ?variable {}` block,
   * which narrows the example to the batch.
   */
  introduce?: boolean;
}

/** What the run-time binder needs (bundle form). */
export interface StepBind {
  variable: string;
  term: string;
  key_regex: string;
  kind?: BindKind;
  normalize?: BindNormalize;
  introduce?: boolean;
}

export interface RecipeParam {
  name: string;
  label_ja: string;
  pattern: string;
  default?: string;
  bind: { variable: string; term: string };
}

export interface SourceSparqlStep {
  type: 'sparql';
  source: { database: string; example: string };
  bind: RecipeBind;
  edits?: QueryEdit[];
  batch_size?: number;
}

export interface SourceRestStep {
  type: 'rest';
  operation: RestOperation;
  batch_size?: number;
}

/** A REST step (bundle form): a fixed operation implemented in src/fetch/. */
export interface BundleRestStep {
  type: 'rest';
  operation: RestOperation;
  endpoint: string;
  batch_size: number;
}

/**
 * One output column. `step` (default 0) is the step whose rows it reads; a
 * column of a later step takes that step's first row (a REST step returns at
 * most one row per item), and `type: number` writes it as a number.
 */
export interface OutputColumn {
  var: string;
  name: string;
  transform: Transform;
  step?: number;
  type?: 'number';
}

export interface RecipeSource {
  recipe_spec: number;
  id: string;
  /** Default `recipe`. */
  use?: RecipeUse;
  version: number;
  title_ja: string;
  summary_ja?: string;
  input: { kind: ColumnKind; pattern: string };
  params?: RecipeParam[];
  steps: Array<SourceSparqlStep | SourceRestStep>;
  /** `aggregate` for recipes; `expand` (the kind of the first column, a new identifier) for resolutions. */
  output: {
    aggregate?: Aggregate;
    expand?: ColumnKind;
    unit?: OutputUnit;
    columns: Array<{ var: string; name: string; transform?: Transform; step?: number; type?: 'number' }>;
  };
  test_items: string[];
}

export interface BundleSparqlStep {
  type: 'sparql';
  database: string;
  example: string;
  endpoint: string;
  /** The example's SPARQL exactly as published, and its sha256 (drift detection). */
  example_sha256: string;
  /** The example's checkable `verified:` keys; the drift job compares the transformed query with them. */
  example_verified: Record<string, number>;
  /** The batch query TogoBridge runs (after transforms), and its sha256. */
  query: string;
  query_sha256: string;
  /**
   * With `introduce`: the example as published (prefixes added), which the
   * drift job runs against `example_verified` instead of `query`.
   */
  check_query?: string;
  bind: StepBind;
  params: Array<{ name: string; variable: string; term: string }>;
  batch_size: number;
}

export type OutputColumns = OutputColumn[];

/**
 * numeric_summary only: statistics use only the rows whose `var` equals
 * `value` (e.g. nM); numeric rows in other units are counted, never mixed in.
 */
export interface OutputUnit {
  var: string;
  value: string;
}

export interface BundleRecipe {
  id: string;
  /** Present only for resolutions (absent means a recipe). */
  use?: 'resolve';
  version: number;
  title_ja: string;
  summary_ja: string;
  input: { kind: ColumnKind; pattern: string };
  params: Array<{ name: string; label_ja: string; pattern: string; default?: string }>;
  steps: Array<BundleSparqlStep | BundleRestStep>;
  output: { aggregate: Aggregate; unit?: OutputUnit; columns: OutputColumns } | { expand: ColumnKind; columns: OutputColumns };
  test_items: string[];
  sha256: string;
}

export interface Bundle {
  bundle_spec: number;
  /** TogoMCP git ref the MIE files were read from. */
  togomcp_ref: string;
  recipes: BundleRecipe[];
}
