/**
 * Recipe types (docs/recipe_spec.md). The source form is hand-written YAML in
 * recipes/*.yaml; the bundle form is generated into recipes/bundle.json and is
 * the only form the server reads at run time.
 */

import type { ColumnKind } from '../table/classify.js';

export const RECIPE_SPEC = 1;
export const BUNDLE_SPEC = 1;

export type Transform = 'none' | 'local_name' | 'obo_curie';
export type Aggregate = 'list' | 'numeric_summary' | 'first';
export type RestOperation = 'togovar_frequency';
export type QueryEdit = 'drop_limit';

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
}

export interface RecipeSource {
  recipe_spec: number;
  id: string;
  version: number;
  title_ja: string;
  summary_ja?: string;
  input: { kind: ColumnKind; pattern: string };
  params?: RecipeParam[];
  steps: Array<SourceSparqlStep | SourceRestStep>;
  output: { aggregate: Aggregate; columns: Array<{ var: string; name: string; transform?: Transform }> };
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
  bind: { variable: string; term: string; key_regex: string };
  params: Array<{ name: string; variable: string; term: string }>;
  batch_size: number;
}

export interface BundleRecipe {
  id: string;
  version: number;
  title_ja: string;
  summary_ja: string;
  input: { kind: ColumnKind; pattern: string };
  params: Array<{ name: string; label_ja: string; pattern: string; default?: string }>;
  steps: Array<BundleSparqlStep | { type: 'rest'; operation: RestOperation }>;
  output: { aggregate: Aggregate; columns: Array<{ var: string; name: string; transform: Transform }> };
  test_items: string[];
  sha256: string;
}

export interface Bundle {
  bundle_spec: number;
  /** TogoMCP git ref the MIE files were read from. */
  togomcp_ref: string;
  recipes: BundleRecipe[];
}
