// Reworked from togobench v0.1.0 (MIT): src/tools/summarize.ts, src/audit.ts
/**
 * Audit of a table and its joined results (docs/specs.md §9). Returns a
 * report of counts, rates and robust statistics only (CLAUDE.md hard rule
 * 1): no keys, no names, and no min/max (a min or max is one measured
 * value). Statistics need at least MIN_N_FOR_STATS values.
 *
 * - per measurement column: values, non-numeric, missing; median and
 *   quartiles; number of Tukey outliers (1.5 IQR)
 * - per joined plan: rows and distinct values by status, resolution rate,
 *   low-support items (numeric_summary: n below the threshold), batches
 *   that returned no rows (possible silent failure), pending items; for a
 *   counts operation (gene list), the counts summed over its distinct values
 * - optional fold check (example 1): rows where the user's value and the
 *   literature median differ by FOLD_FLAG or more
 */

import type { Connection } from '../db/store.js';
import { ITEM_STATUS, RESULT_TABLE, type JoinedPlan, type ResultInfo } from '../join/join.js';
import type { Manifest } from '../table/manifest.js';
import { quoteIdent } from '../table/ingest.js';

export const MIN_N_FOR_STATS = 5;
export const FOLD_FLAG = 10;
export const DEFAULT_LOW_SUPPORT = 5;

export interface MeasurementSummary {
  column: string;
  n_numeric: number;
  n_non_numeric: number;
  n_missing: number;
  median: number | null;
  q25: number | null;
  q75: number | null;
  n_outliers: number | null;
  /** Scale of the Tukey fences: log10 when all values are positive and span three or more orders of magnitude (p-values, IC50). */
  outlier_scale: 'linear' | 'log10' | null;
}

export interface PlanSummary {
  plan_id: string;
  recipe_id: string;
  column: string;
  state: string;
  rows: Record<string, number>;
  values: Record<string, number>;
  n_rows_with_value: number;
  n_values: number;
  /** Rows with results / rows with a value. */
  row_rate: number | null;
  n_low_support: number | null;
  n_batches_empty: number;
  unmatched_rows: number;
  /** Counts operations: each count column summed over the distinct values with results. */
  totals?: Array<{ column: string; total: number }>;
}

export interface FoldCheck {
  column: string;
  recipe_id: string;
  n_compared: number;
  n_flagged: number;
  n_missing_user: number;
  n_missing_literature: number;
}

export interface SummaryReport {
  table: string;
  n_rows: number;
  measurements: MeasurementSummary[];
  plans: PlanSummary[];
  skipped: ResultInfo['skipped'];
  fold?: FoldCheck;
}

export class SummarizeError extends Error {}

function one(con: Connection, sql: string): Record<string, unknown> {
  return (con.query(sql).toArray()[0]?.toJSON() ?? {}) as Record<string, unknown>;
}

/** Numeric value of a VARCHAR cell; NULL when missing or not a number. */
function numExpr(col: string): string {
  return `TRY_CAST(replace(trim(${quoteIdent(col)}), ',', '') AS DOUBLE)`;
}

export function measurementSummary(con: Connection, table: string, column: string, isMissing: (v: string) => boolean): MeasurementSummary {
  const c = quoteIdent(column);
  const values = con
    .query(`SELECT trim(${c}) AS v, ${numExpr(column)} AS x FROM ${quoteIdent(table)}`)
    .toArray()
    .map((r: { toJSON(): Record<string, unknown> }) => r.toJSON() as { v: string | null; x: number | null });
  let missing = 0;
  let nonNumeric = 0;
  const xs: number[] = [];
  for (const { v, x } of values) {
    if (v === null || v.length === 0 || isMissing(v)) missing++;
    else if (x === null || !Number.isFinite(x)) nonNumeric++;
    else xs.push(x);
  }
  const s: MeasurementSummary = { column, n_numeric: xs.length, n_non_numeric: nonNumeric, n_missing: missing, median: null, q25: null, q75: null, n_outliers: null, outlier_scale: null };
  if (xs.length >= MIN_N_FOR_STATS) {
    xs.sort((a, b) => a - b);
    const quantile = (a: number[], p: number) => {
      const pos = (a.length - 1) * p;
      const lo = Math.floor(pos);
      return a[lo]! + (a[Math.ceil(pos)]! - a[lo]!) * (pos - lo);
    };
    const q = (p: number) => quantile(xs, p);
    s.q25 = q(0.25);
    s.median = q(0.5);
    s.q75 = q(0.75);
    // Tukey fences (1.5 IQR). On values spanning orders of magnitude the linear
    // fences flag most of the upper tail, so judge those on log10.
    const log = xs[0]! > 0 && xs[xs.length - 1]! / xs[0]! >= 1000;
    const ys = log ? xs.map((x) => Math.log10(x)) : xs;
    const lo = quantile(ys, 0.25);
    const hi = quantile(ys, 0.75);
    const iqr = hi - lo;
    s.n_outliers = ys.filter((y) => y < lo - 1.5 * iqr || y > hi + 1.5 * iqr).length;
    s.outlier_scale = log ? 'log10' : 'linear';
  }
  return s;
}

function planSummary(con: Connection, jp: JoinedPlan, lowSupport: number): PlanSummary {
  const st = quoteIdent(jp.status_column);
  const rows: Record<string, number> = {};
  for (const r of con.query(`SELECT ${st} AS s, COUNT(*) AS n FROM ${RESULT_TABLE} GROUP BY 1`).toArray()) {
    const o = r.toJSON() as { s: string; n: unknown };
    rows[o.s] = Number(o.n);
  }
  const values: Record<string, number> = {};
  for (const r of con.query(`SELECT status AS s, COUNT(DISTINCT k) AS n FROM _agg_${jp.k} GROUP BY 1`).toArray()) {
    const o = r.toJSON() as { s: string; n: unknown };
    values[o.s] = Number(o.n);
  }
  const withValue = Object.entries(rows).filter(([s]) => s !== ITEM_STATUS.empty).reduce((a, [, n]) => a + n, 0);
  const nValues = Object.entries(values).filter(([s]) => s !== ITEM_STATUS.empty).reduce((a, [, n]) => a + n, 0);
  let low: number | null = null;
  if (jp.op.output.mode === 'aggregate' && jp.op.output.aggregate === 'numeric_summary') {
    const nCol = jp.columns.findIndex((c) => c.agg === 'n');
    low = Number(one(con, `SELECT COUNT(DISTINCT k) AS n FROM _agg_${jp.k} WHERE status = '${ITEM_STATUS.found}' AND c${nCol} < ${lowSupport}`)['n'] ?? 0);
  }
  let totals: PlanSummary['totals'];
  if (jp.op.output.mode === 'counts') {
    const sums = jp.columns.map((_, i) => `COALESCE(SUM(c${i}), 0) AS s${i}`).join(', ');
    const r = one(con, `SELECT ${sums} FROM _agg_${jp.k} WHERE status = '${ITEM_STATUS.found}' AND seq = 0`);
    totals = jp.columns.map((c, i) => ({ column: c.name, total: Number(r[`s${i}`] ?? 0) }));
  }
  return {
    ...(totals ? { totals } : {}),
    plan_id: jp.plan.id,
    recipe_id: jp.op.id,
    column: jp.plan.source.column,
    state: jp.plan.state,
    rows,
    values,
    n_rows_with_value: withValue,
    n_values: nValues,
    row_rate: withValue === 0 ? null : (rows[ITEM_STATUS.found] ?? 0) / withValue,
    n_low_support: low,
    n_batches_empty: jp.plan.result?.n_batches_empty ?? 0,
    unmatched_rows: jp.plan.result?.unmatched_rows ?? 0,
  };
}

/**
 * SQL for comparing the user's column with a recipe's median in
 * RESULT_TABLE: `ratio` is user / literature (NULL unless both are
 * positive numbers); `flagged` is true when they are FOLD_FLAG-fold apart
 * or more, either way.
 */
export function foldExprs(info: ResultInfo, column: string, recipeId: string): { u: string; l: string; median_column: string; ratio: string; flagged: string } {
  if (!info.base_columns.includes(column)) throw new SummarizeError(`列 ${column} は表にありません。`);
  const jp = [...info.joined].reverse().find((j) => j.op.id === recipeId);
  if (!jp) throw new SummarizeError(`表に結合済みのレシピ ${recipeId} の結果がありません。`);
  if (!(jp.op.output.mode === 'aggregate' && jp.op.output.aggregate === 'numeric_summary')) throw new SummarizeError(`レシピ ${recipeId} は数値の要約ではないため比べられません。`);
  const med = jp.columns.find((c) => c.agg.endsWith('_median'));
  if (!med) throw new SummarizeError(`レシピ ${recipeId} に中央値の列がありません。`);
  const u = numExpr(column);
  const l = quoteIdent(med.name);
  return {
    u,
    l,
    median_column: med.name,
    ratio: `CASE WHEN ${u} > 0 AND ${l} > 0 THEN ${u} / ${l} END`,
    flagged: `coalesce(${u} > 0 AND ${l} > 0 AND greatest(${u} / ${l}, ${l} / ${u}) >= ${FOLD_FLAG}, false)`,
  };
}

function foldCheck(con: Connection, info: ResultInfo, column: string, recipeId: string): FoldCheck {
  const { u, l, flagged } = foldExprs(info, column, recipeId);
  const r = one(
    con,
    `SELECT
       COUNT(*) FILTER (WHERE ${u} > 0 AND ${l} > 0) AS compared,
       COUNT(*) FILTER (WHERE ${flagged}) AS flagged,
       COUNT(*) FILTER (WHERE NOT coalesce(${u} > 0, false)) AS no_user,
       COUNT(*) FILTER (WHERE coalesce(${u} > 0, false) AND NOT coalesce(${l} > 0, false)) AS no_lit
     FROM ${RESULT_TABLE}`,
  );
  return {
    column,
    recipe_id: recipeId,
    n_compared: Number(r['compared'] ?? 0),
    n_flagged: Number(r['flagged'] ?? 0),
    n_missing_user: Number(r['no_user'] ?? 0),
    n_missing_literature: Number(r['no_lit'] ?? 0),
  };
}

export interface SummarizeOptions {
  lowSupport?: number;
  compare?: { column: string; recipe: string };
}

/** Requires `_result` built by buildResult() in the same connection. */
export function summarizeResult(con: Connection, info: ResultInfo, manifest: Manifest | null, isMissing: (v: string) => boolean, opts: SummarizeOptions = {}): SummaryReport {
  const measurementCols = (manifest?.columns ?? []).filter((c) => c.role === 'measurement' && info.base_columns.includes(c.name)).map((c) => c.name);
  const report: SummaryReport = {
    table: info.table,
    n_rows: info.n_rows,
    measurements: measurementCols.map((c) => measurementSummary(con, info.table, c, isMissing)),
    plans: info.joined.map((jp) => planSummary(con, jp, opts.lowSupport ?? DEFAULT_LOW_SUPPORT)),
    skipped: info.skipped,
  };
  if (opts.compare) report.fold = foldCheck(con, info, opts.compare.column, opts.compare.recipe);
  return report;
}

// ---------------------------------------------------------------- text

/** Text budget, below the 2 KB result cap (tools/result.ts) with room for a tail line. */
const BUDGET_BYTES = 1800;

function fmt(x: number | null): string {
  if (x === null) return '—';
  if (x === 0) return '0';
  const a = Math.abs(x);
  return a >= 1e5 || a < 1e-3 ? x.toExponential(2) : String(Number(x.toPrecision(3)));
}

function pct(n: number, d: number): string {
  return d === 0 ? '—' : `${((100 * n) / d).toFixed(1)}%`;
}

function short(s: string): string {
  return s.length > 40 ? `${s.slice(0, 39)}…` : s;
}

/** Sections in priority order; whole sections are dropped once the budget is spent. */
export function formatSummary(r: SummaryReport, lowSupport = DEFAULT_LOW_SUPPORT): string {
  const sections: string[][] = [[`表 ${r.table}: ${r.n_rows}行`]];
  if (r.fold) {
    const f = r.fold;
    sections.push([
      `比較（列 ${short(f.column)} と ${f.recipe_id} の文献値の中央値、単位が同じ前提）: 比べた ${f.n_compared}行のうち ${FOLD_FLAG}倍以上離れた行 ${f.n_flagged}行（${pct(f.n_flagged, f.n_compared)}）、利用者の値なし ${f.n_missing_user}行、文献値なし ${f.n_missing_literature}行`,
    ]);
  }
  if (r.plans.length === 0) sections.push(['結合済みの取得結果はありません。']);
  for (const p of r.plans) {
    const v = (s: string) => p.values[s] ?? 0;
    const w = (s: string) => p.rows[s] ?? 0;
    const L = [
      `取得結果 ${p.recipe_id}（列 ${short(p.column)}、計画 ${p.plan_id}）: 結果あり ${w(ITEM_STATUS.found)}行（値のある行の ${pct(w(ITEM_STATUS.found), p.n_rows_with_value)}）、なし ${w(ITEM_STATUS.none)}、${w(ITEM_STATUS.ambiguous) > 0 ? `あいまい ${w(ITEM_STATUS.ambiguous)}、` : ''}未取得 ${w(ITEM_STATUS.pending)}、形式不一致 ${w(ITEM_STATUS.rejected)}、空欄 ${w(ITEM_STATUS.empty)}；異なる値 ${p.n_values}件中 結果あり ${v(ITEM_STATUS.found)}件`,
    ];
    if (p.totals) L.push(`- 件数の合計（結果のあった ${v(ITEM_STATUS.found)}件）: ${p.totals.map((t) => `${short(t.column)} ${t.total}`).join('、')}`);
    if (p.n_low_support !== null && p.n_low_support > 0) L.push(`- 注意: 文献の測定が${lowSupport}件未満の値 ${p.n_low_support}件（比較の信頼性が低い）`);
    if (p.n_batches_empty > 0) L.push(`- 注意: 結果が1行もなかった送信 ${p.n_batches_empty}回（問い合わせが合っていない可能性）`);
    if (p.unmatched_rows > 0) L.push(`- 注意: 項目に対応づけられず除いた行 ${p.unmatched_rows}行`);
    if (v(ITEM_STATUS.pending) > 0) L.push('- 未取得の値は get_plan_status で計画を開くと再送信できます');
    sections.push(L);
  }
  for (const sk of r.skipped) sections.push([`計画 ${sk.plan_id}: ${sk.reason}`]);
  for (const m of r.measurements) {
    let s = `測定値 ${short(m.column)}: 数値 ${m.n_numeric}、数値でない ${m.n_non_numeric}、空欄 ${m.n_missing}`;
    s += m.median !== null ? `；中央値 ${fmt(m.median)}（四分位 ${fmt(m.q25)}〜${fmt(m.q75)}）、外れ値 ${m.n_outliers}件${m.outlier_scale === 'log10' ? '（値の幅が大きいため対数で判定）' : ''}` : `；${MIN_N_FOR_STATS}件未満のため統計なし`;
    sections.push([s]);
  }
  const tail = '個々の値と該当する行は、export で書き出したファイルで確認できます。';
  const out: string[] = [];
  let bytes = Buffer.byteLength(tail, 'utf8');
  for (let i = 0; i < sections.length; i++) {
    const text = sections[i]!.join('\n');
    const b = Buffer.byteLength(text, 'utf8') + 1;
    if (bytes + b > BUDGET_BYTES) {
      out.push(`（ほか${sections.length - i}項目は省略）`);
      break;
    }
    out.push(text);
    bytes += b;
  }
  out.push(tail);
  return out.join('\n');
}
