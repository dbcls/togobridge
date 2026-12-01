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
 *                    sorted lists (units, for example).
 *   first            the first row (in result order).
 */

import type { Aggregate, OutputColumns, Transform } from '../recipes/types.js';
import type { Row } from '../fetch/cache.js';

export type AggValue = string | number | null;

export interface AggColumn {
  /** Output column name (before any de-duplication against the table). */
  name: string;
  type: 'text' | 'number';
}

export const LIST_SEP = '; ';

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
  }
}

/** Columns that aggregation adds for a recipe (count first). */
/** Only the recipe's output section is used (operations pass theirs). */
export interface HasOutput {
  output: { aggregate: Aggregate; columns: OutputColumns };
}

export function aggColumns(recipe: HasOutput): AggColumn[] {
  const cols = recipe.output.columns;
  const agg: Aggregate = recipe.output.aggregate;
  if (agg === 'numeric_summary') {
    const [first, ...rest] = cols;
    if (!first) return [{ name: 'n', type: 'number' }];
    return [
      { name: 'n', type: 'number' },
      { name: `${first.name}_median`, type: 'number' },
      { name: `${first.name}_q25`, type: 'number' },
      { name: `${first.name}_q75`, type: 'number' },
      ...rest.map((c) => ({ name: c.name, type: 'text' as const })),
    ];
  }
  return [{ name: 'n', type: 'number' }, ...cols.map((c) => ({ name: c.name, type: 'text' as const }))];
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
export function aggregateRows(recipe: HasOutput, rows: readonly Row[]): Record<string, AggValue> {
  const cols = recipe.output.columns;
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
      const nums = rows
        .map((r) => (first ? Number(cell(r, 0)) : NaN))
        .filter((x) => Number.isFinite(x))
        .sort((a, b) => a - b);
      out['n'] = nums.length;
      if (first) {
        out[`${first.name}_median`] = quantile(nums, 0.5);
        out[`${first.name}_q25`] = quantile(nums, 0.25);
        out[`${first.name}_q75`] = quantile(nums, 0.75);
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
