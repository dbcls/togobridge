/**
 * The result table: the user's table with each executed plan's per-item
 * aggregate joined on the source column (docs/specs.md §9). Built on
 * demand inside one store call as the temp table `_result` and never
 * stored, so it always reflects the current cache and plans and leaves no
 * derived copy of the user's data behind. Row count and row order are those
 * of the user's table (LEFT JOIN on a one-row-per-item aggregate).
 *
 * Each joined plan adds `<recipe>_n`, the recipe's output columns and
 * `<recipe>_status`, one of ITEM_STATUS. Names that clash with existing
 * columns get a numeric suffix.
 */

import type { Connection } from '../db/store.js';
import { CACHE_TABLE, type Row } from '../fetch/cache.js';
import type { Plan } from '../plan/plan.js';
import { fullMatch } from '../recipes/bind.js';
import type { Bundle, BundleRecipe } from '../recipes/types.js';
import { isMissing } from '../table/classify.js';
import { quoteIdent } from '../table/ingest.js';
import { aggColumns, aggregateRows, type AggValue } from './aggregate.js';

export const RESULT_TABLE = '_result';

export const ITEM_STATUS = {
  found: 'あり',
  none: 'なし',
  pending: '未取得',
  rejected: '形式不一致',
  empty: '空欄',
} as const;
export type ItemStatus = (typeof ITEM_STATUS)[keyof typeof ITEM_STATUS];

export interface JoinedPlan {
  plan: Plan;
  recipe: BundleRecipe;
  /** Count column name in the result. */
  n_column: string;
  status_column: string;
  /** Aggregate column (as named by aggColumns) → result column name. */
  columns: Array<{ agg: string; name: string; type: 'text' | 'number' }>;
}

export interface ResultInfo {
  table: string;
  n_rows: number;
  /** Columns of the user's table. */
  base_columns: string[];
  joined: JoinedPlan[];
  /** Plans for this table that could not be joined (recipe gone or changed version). */
  skipped: Array<{ plan_id: string; reason: string }>;
}

function sq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The latest executed plan per (recipe, column, parameters) on a table, oldest first. */
export function selectPlans(plans: readonly Plan[], table: string): Plan[] {
  const latest = new Map<string, Plan>();
  for (const p of plans) {
    if (p.source.table !== table || !p.result) continue;
    if (!['done', 'partial', 'failed'].includes(p.state)) continue;
    const k = JSON.stringify([p.recipe.id, p.source.column, Object.entries(p.params).sort()]);
    const prev = latest.get(k);
    if (!prev || prev.created_at < p.created_at) latest.set(k, p);
  }
  return [...latest.values()].sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
}

function tableExists(con: Connection, name: string): boolean {
  const r = con.query(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = ${sq(name)}`);
  return Number(r.toArray()[0]?.toJSON()['n'] ?? 0) > 0;
}

function cachedRows(con: Connection, plan: Plan): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  if (!tableExists(con, CACHE_TABLE)) return out;
  const r = con.query(`SELECT item, rows_json FROM ${CACHE_TABLE} WHERE cache_key = ${sq(plan.cache_key)} AND endpoint = ${sq(plan.endpoint)}`);
  for (const rec of r.toArray()) {
    const o = rec.toJSON() as { item: string; rows_json: string };
    out.set(o.item, JSON.parse(o.rows_json) as Row[]);
  }
  return out;
}

function sqlValue(v: AggValue, type: 'text' | 'number'): string {
  if (v === null) return 'NULL';
  if (type === 'number') return Number.isFinite(v as number) ? String(v) : 'NULL';
  return sq(String(v));
}

const INSERT_CHUNK = 500;

/** Build `_result` in this connection (a temp table; nothing is stored). */
export function buildResult(con: Connection, table: string, plans: readonly Plan[], bundle: Bundle): ResultInfo {
  const base = con
    .query(`SELECT column_name FROM information_schema.columns WHERE table_name = ${sq(table)} ORDER BY ordinal_position`)
    .toArray()
    .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['column_name']));
  if (base.length === 0) throw new Error(`table ${table} not found`);
  const taken = new Set(base);
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; taken.has(n); i++) n = `${name}_${i}`;
    taken.add(n);
    return n;
  };

  const joined: JoinedPlan[] = [];
  const skipped: ResultInfo['skipped'] = [];
  const selects: string[] = [];
  const joins: string[] = [];

  selectPlans(plans, table).forEach((plan) => {
    const recipe = bundle.recipes.find((r) => r.id === plan.recipe.id);
    if (!recipe || recipe.version !== plan.recipe.version) {
      skipped.push({ plan_id: plan.id, reason: 'レシピが更新されたため結合しませんでした' });
      return;
    }
    if (!base.includes(plan.source.column)) {
      skipped.push({ plan_id: plan.id, reason: '元の列が見つかりません' });
      return;
    }
    const k = joined.length;
    const agg = `_agg_${k}`;
    const aggCols = aggColumns(recipe);
    const jp: JoinedPlan = {
      plan,
      recipe,
      n_column: '',
      status_column: '',
      columns: aggCols.map((c) => ({ agg: c.name, name: c.name === 'n' ? '' : unique(c.name), type: c.type })),
    };
    jp.n_column = unique(`${recipe.id}_n`);
    jp.status_column = unique(`${recipe.id}_status`);
    const nCol = jp.columns.find((c) => c.agg === 'n')!;
    nCol.name = jp.n_column;

    // One aggregate row per distinct value of the source column.
    const col = quoteIdent(plan.source.column);
    const values = con
      .query(`SELECT DISTINCT trim(${col}) AS v FROM ${quoteIdent(table)} WHERE ${col} IS NOT NULL`)
      .toArray()
      .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['v']));
    const cache = cachedRows(con, plan);
    const colDefs = jp.columns.map((c, i) => `c${i} ${c.type === 'number' ? 'DOUBLE' : 'VARCHAR'}`).join(', ');
    con.query(`CREATE TEMP TABLE ${agg} (k VARCHAR, status VARCHAR, ${colDefs})`);
    const tuples: string[] = [];
    for (const v of values) {
      let status: ItemStatus;
      let rec: Record<string, AggValue> = {};
      if (v.length === 0 || isMissing(v)) status = ITEM_STATUS.empty;
      else if (!fullMatch(recipe.input.pattern, v)) status = ITEM_STATUS.rejected;
      else {
        const rows = cache.get(v);
        if (rows === undefined) status = ITEM_STATUS.pending;
        else {
          status = rows.length > 0 ? ITEM_STATUS.found : ITEM_STATUS.none;
          rec = aggregateRows(recipe, rows);
        }
      }
      tuples.push(`(${sq(v)}, ${sq(status)}, ${jp.columns.map((c) => sqlValue(rec[c.agg] ?? null, c.type)).join(', ')})`);
    }
    for (let i = 0; i < tuples.length; i += INSERT_CHUNK) {
      con.query(`INSERT INTO ${agg} VALUES ${tuples.slice(i, i + INSERT_CHUNK).join(',\n')}`);
    }
    const a = `a${k}`;
    joins.push(`LEFT JOIN ${agg} ${a} ON trim(t.${col}) = ${a}.k`);
    jp.columns.forEach((c, i) => selects.push(`${a}.c${i} AS ${quoteIdent(c.name)}`));
    selects.push(`COALESCE(${a}.status, ${sq(ITEM_STATUS.empty)}) AS ${quoteIdent(jp.status_column)}`);
    joined.push(jp);
  });

  const extra = selects.length ? `, ${selects.join(', ')}` : '';
  con.query(
    `CREATE OR REPLACE TEMP TABLE ${RESULT_TABLE} AS SELECT t.*${extra} FROM ${quoteIdent(table)} t ${joins.join(' ')} ORDER BY t.rowid`,
  );
  const n = Number(con.query(`SELECT COUNT(*) AS n FROM ${RESULT_TABLE}`).toArray()[0]?.toJSON()['n'] ?? 0);
  return { table, n_rows: n, base_columns: base, joined, skipped };
}
