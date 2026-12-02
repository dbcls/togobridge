/**
 * Operations: what a plan runs (docs/specs.md §5.3, §5.4). A recipe from
 * the bundle, an ID conversion (TogoID) and a name resolution are all
 * operations, so they share planning, batching, the cache, the send log,
 * the join and the export. Recipes come from recipes/bundle.json; the
 * others are functions defined in src/ops/registry.ts (仕様書2.1.2: they
 * are not recipes).
 */

import type { Aggregate, BundleSparqlStep, OutputUnit, Transform } from '../recipes/types.js';
import type { ColumnKind } from '../table/classify.js';

export type OpKind = 'recipe' | 'convert' | 'resolve';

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
}

export interface HgncStep {
  type: 'hgnc_symbol';
  /** Base URL of HGNC REST `fetch` (…/fetch). */
  endpoint: string;
  batch_size: 1;
}

export type OpStep = (BundleSparqlStep & { type: 'sparql' }) | TogoidStep | HgncStep;

/** One output column: the result-row field it comes from. */
export interface OutColumn {
  var: string;
  name: string;
  transform: Transform;
}

export type OpOutput =
  | { mode: 'aggregate'; aggregate: Aggregate; unit?: OutputUnit; columns: OutColumn[] }
  /**
   * One output row per distinct result (1:N preserved). The first column is
   * the new identifier, of `kind`, and can be the source of a later plan.
   */
  | { mode: 'expand'; kind: ColumnKind; columns: OutColumn[] };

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
   * Steps run in order. Step 0 gets every item; a later step gets only the
   * items for which all earlier steps returned no rows (fallback).
   */
  steps: OpStep[];
  output: OpOutput;
  /** TogoMCP ref the recipe's query came from (recipes only). */
  togomcp_ref?: string;
}
