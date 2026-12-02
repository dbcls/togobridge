/**
 * Per-item aggregation of recipe results (docs/specs.md §9; replaces the
 * prototype's record_enrichment aggregation). Deterministic, in TypeScript:
 * the result rows come from the cache as JSON, and the output is one record
 * per item, so the user's table keeps its row count when joined.
 *
 *   list             distinct output tuples, sorted; each output column is
 *                    the tuples' values joined with "; " in the same order
 *                    (so the i-th GO id and the i-th label belong together);
 *                    plus n = number of distinct tuples.
 *   numeric_summary  the first output column parsed as a number: n, median,
 *                    q25, q75 (linear interpolation, like DuckDB's
 *                    quantile_cont); the other output columns as distinct
 *                    sorted lists (units, for example). With `unit`, only
 *                    rows in that unit count (n and the statistics), and
 *                    `<first>_n_other_units` counts numeric rows in other
 *                    units (left out, never converted).
 *   first            the first row (in result order).
 *
 * The aggregate reads the rows of step 0. In a recipe with several steps
 * (src/ops/execute.ts, `all` mode) rows of step i > 0 carry STEP_FIELD, and
 * a column with `step: i` takes the first such row (a REST step returns at
 * most one row per item); `type: number` makes it a number. `n` counts
 * step 0 only.
 */

import type { Aggregate, OutputColumns, OutputUnit, Transform } from '../recipes/types.js';
import type { Row } from '../fetch/cache.js';

export type AggValue = string | number | null;

export interface AggColumn {
  /** Output column name (before any de-duplication against the table). */
  name: string;
  type: 'text' | 'number';
}

export const LIST_SEP = '; ';

/** Row field that says which step a row came from (absent means step 0). */
export const STEP_FIELD = '_step';

const stepOf = (r: Row) => Number(r[STEP_FIELD] ?? 0);

export function applyTransform(t: Transform, v: string): string {
  switch (t) {
    case 'none':
      return v;
    case 'local_name': {
      const i = Math.max(v.lastIndexOf('/'), v.lastIndexOf('#'));
      return i >= 0 ? v.slice(i + 1) : v;
    }
    case 'obo_curie': {
      const m = /^http:\/\/purl\.obolibrary\.org\/obo\/([A-Za-z]+)_(.+)$/.exec(v);
      return m ? `${m[1]}:${m[2]}` : v;
    }
    case 'hco_variant': {
      const m = /^http:\/\/identifiers\.org\/hco\/([0-9]{1,2}|X|Y|MT)\/GRCh38#([0-9]+)-([ACGTN]+)-([ACGTN]+)$/.exec(v);
      return m ? `${m[1]}-${m[2]}-${m[3]}-${m[4]}` : v;
    }
  }
}

/** Columns that aggregation adds for a recipe (count first). */
/** Only the recipe's output section is used (operations pass theirs). */
export interface HasOutput {
  output: { aggregate: Aggregate; unit?: OutputUnit; columns: OutputColumns };
}

export function aggColumns(recipe: HasOutput): AggColumn[] {
  const cols = recipe.output.columns.filter((c) => !c.step);
  const later = recipe.output.columns
    .filter((c) => c.step)
    .map((c) => ({ name: c.name, type: c.type === 'number' ? ('number' as const) : ('text' as const) }));
  const agg: Aggregate = recipe.output.aggregate;
  if (agg === 'numeric_summary') {
    const [first, ...rest] = cols;
    if (!first) return [{ name: 'n', type: 'number' }, ...later];
    return [
      { name: 'n', type: 'number' },
      { name: `${first.name}_median`, type: 'number' },
      { name: `${first.name}_q25`, type: 'number' },
      { name: `${first.name}_q75`, type: 'number' },
      ...(recipe.output.unit ? [{ name: `${first.name}_n_other_units`, type: 'number' as const }] : []),
      ...rest.map((c) => ({ name: c.name, type: 'text' as const })),
      ...later,
    ];
  }
  return [{ name: 'n', type: 'number' }, ...cols.map((c) => ({ name: c.name, type: 'text' as const })), ...later];
}

export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return a + (b - a) * (pos - lo);
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function distinctSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((v) => v.length > 0).sort(cmp);
}

/** One record (column name → value) for an item's result rows. */
export function aggregateRows(recipe: HasOutput, allRows: readonly Row[]): Record<string, AggValue> {
  const out = aggregateStep0(recipe, allRows.filter((r) => stepOf(r) === 0));
  for (const c of recipe.output.columns) {
    if (!c.step) continue;
    const r = allRows.find((x) => stepOf(x) === c.step);
    const v = r?.[c.var];
    const t = v === undefined || v === '' ? null : applyTransform(c.transform, v);
    out[c.name] = c.type === 'number' ? (t !== null && t.trim() !== '' && Number.isFinite(Number(t)) ? Number(t) : null) : t;
  }
  return out;
}

function aggregateStep0(recipe: HasOutput, rows: readonly Row[]): Record<string, AggValue> {
  const cols = recipe.output.columns.filter((c) => !c.step);
  const cell = (r: Row, i: number) => {
    const c = cols[i]!;
    const v = r[c.var];
    return v === undefined ? '' : applyTransform(c.transform, v);
  };
  const out: Record<string, AggValue> = {};
  switch (recipe.output.aggregate) {
    case 'list': {
      const tuples = new Map<string, string[]>();
      for (const r of rows) {
        const t = cols.map((_, i) => cell(r, i));
        tuples.set(JSON.stringify(t), t);
      }
      const sorted = [...tuples.keys()].sort(cmp).map((k) => tuples.get(k)!);
      out['n'] = sorted.length;
      cols.forEach((c, i) => (out[c.name] = sorted.length ? sorted.map((t) => t[i]).join(LIST_SEP) : null));
      return out;
    }
    case 'numeric_summary': {
      const first = cols[0];
      const unit = recipe.output.unit;
      // An empty string is not a number here (Number('') would be 0).
      const num = (r: Row) => (first && cell(r, 0).trim() !== '' ? Number(cell(r, 0)) : NaN);
      const numeric = rows.filter((r) => Number.isFinite(num(r)));
      const inUnit = unit ? numeric.filter((r) => r[unit.var] === unit.value) : numeric;
      const nums = inUnit.map(num).sort((a, b) => a - b);
      out['n'] = nums.length;
      if (first) {
        out[`${first.name}_median`] = quantile(nums, 0.5);
        out[`${first.name}_q25`] = quantile(nums, 0.25);
        out[`${first.name}_q75`] = quantile(nums, 0.75);
        if (unit) out[`${first.name}_n_other_units`] = numeric.length - inUnit.length;
      }
      cols.slice(1).forEach((c, j) => {
        const vals = distinctSorted(rows.map((r) => cell(r, j + 1)));
        out[c.name] = vals.length ? vals.join(LIST_SEP) : null;
      });
      return out;
    }
    case 'first': {
      const r = rows[0];
      out['n'] = rows.length;
      cols.forEach((c, i) => (out[c.name] = r ? cell(r, i) || null : null));
      return out;
    }
  }
}
