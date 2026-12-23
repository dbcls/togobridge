/**
 * The result table: the user's table with each executed plan's results
 * joined on its source column (docs/specs.md §9). Built on demand inside
 * one store call as the temp table `_result` and never stored, so it always
 * reflects the current cache and plans and leaves no derived copy of the
 * user's data behind.
 *
 * Plans are applied in the order they were created, so a plan can use a
 * column that an earlier plan added (a conversion's new identifier column,
 * e.g. gene symbol → HGNC ID → UniProt → GO terms).
 *
 * - aggregate operations (recipes) add one row per item: the row count is
 *   unchanged;
 * - counts operations (the gene list of example 3) add one row per item
 *   with counts of its result rows: the row count is unchanged, and the
 *   result rows go to the export only;
 * - expand operations (conversions, resolutions) add one row per distinct
 *   result (1:N preserved, prototype record_conversion); an item without a
 *   result keeps its row with empty new columns.
 *
 * Each plan adds `<short>_n`, its output columns and `<short>_status`, one
 * of ITEM_STATUS. Names that clash with existing columns get a numeric
 * suffix.
 */

import { withRead, type Connection } from '../db/store.js';
import { CACHE_TABLE, type Row } from '../fetch/cache.js';
import { MATCH_AMBIGUOUS } from '../fetch/hgnc.js';
import { mergeSteps, stepPatterns } from '../ops/execute.js';
import { operationById } from '../ops/registry.js';
import type { Operation } from '../ops/types.js';
import type { Plan } from '../plan/plan.js';
import { fullMatch } from '../recipes/bind.js';
import type { Bundle } from '../recipes/types.js';
import { isMissing, type ColumnKind } from '../table/classify.js';
import { quoteIdent } from '../table/ingest.js';
import { getStoreDir } from '../workspace.js';
import { aggColumns, aggregateRows, applyTransform, type AggValue } from './aggregate.js';

export const RESULT_TABLE = '_result';

export const ITEM_STATUS = {
  found: 'あり',
  none: 'なし',
  ambiguous: 'あいまい',
  pending: '未取得',
  rejected: '形式不一致',
  empty: '空欄',
} as const;
export type ItemStatus = (typeof ITEM_STATUS)[keyof typeof ITEM_STATUS];

export interface JoinedPlan {
  plan: Plan;
  op: Operation;
  /** Index k of the temp table `_agg_k` holding this plan's per-item rows. */
  k: number;
  n_column: string;
  status_column: string;
  columns: Array<{ agg: string; name: string; type: 'text' | 'number' }>;
}

export interface DerivedColumn {
  /** Column name in the result. */
  name: string;
  kind: ColumnKind;
  plan_id: string;
  /** The column it was derived from (in the table or itself derived). */
  from: string;
}

export interface ResultInfo {
  table: string;
  n_rows: number;
  /** Columns of the user's table. */
  base_columns: string[];
  joined: JoinedPlan[];
  /** New identifier columns added by conversions and resolutions. */
  derived: DerivedColumn[];
  /** Plans for this table that could not be joined. */
  skipped: Array<{ plan_id: string; reason: string }>;
}

function sq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The latest executed plan per (operation, column, parameters) on a table, oldest first. */
export function selectPlans(plans: readonly Plan[], table: string): Plan[] {
  const latest = new Map<string, Plan>();
  for (const p of plans) {
    if (p.source.table !== table || !p.result) continue;
    if (!['done', 'partial', 'failed'].includes(p.state)) continue;
    const k = JSON.stringify([p.op.id, p.source.column, Object.entries(p.params).sort()]);
    const prev = latest.get(k);
    if (!prev || prev.created_at < p.created_at) latest.set(k, p);
  }
  return [...latest.values()].sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
}

function tableExists(con: Connection, name: string): boolean {
  const r = con.query(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = ${sq(name)}`);
  return Number(r.toArray()[0]?.toJSON()['n'] ?? 0) > 0;
}

export function cachedRows(con: Connection, cacheKey: string, endpoint: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  if (!tableExists(con, CACHE_TABLE)) return out;
  const r = con.query(`SELECT item, rows_json FROM ${CACHE_TABLE} WHERE cache_key = ${sq(cacheKey)} AND endpoint = ${sq(endpoint)}`);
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

function columnsOf(con: Connection, table: string): string[] {
  return con
    .query(`SELECT column_name FROM information_schema.columns WHERE table_name = ${sq(table)} ORDER BY ordinal_position`)
    .toArray()
    .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['column_name']));
}

/** Output columns an operation adds (count column first). */
function opColumns(op: Operation): Array<{ agg: string; type: 'text' | 'number' }> {
  if (op.output.mode === 'aggregate') {
    return aggColumns({ output: op.output }).map((c) => ({ agg: c.name, type: c.type }));
  }
  if (op.output.mode === 'counts') {
    const t = op.output.total;
    return [...(t ? [{ agg: t.name, type: 'number' as const }] : []), { agg: 'n', type: 'number' }, ...op.output.columns.map((c) => ({ agg: c.name, type: 'number' as const }))];
  }
  return [{ agg: 'n', type: 'number' }, ...op.output.columns.map((c) => ({ agg: c.name, type: 'text' as const })), { agg: 'candidates', type: 'text' as const }];
}

/** Per-item output rows (`seq` orders the rows of one item). */
function itemRows(op: Operation, rows: Row[]): { status: ItemStatus; recs: Array<Record<string, AggValue>> } {
  if (op.output.mode === 'aggregate') {
    const rec = aggregateRows({ output: op.output }, rows);
    return { status: rows.length > 0 ? ITEM_STATUS.found : ITEM_STATUS.none, recs: [rec] };
  }
  if (op.output.mode === 'counts') {
    const t = op.output.total;
    const detail = t ? rows.filter((r) => r[t.var] === undefined) : rows;
    const rec: Record<string, AggValue> = { n: detail.length };
    for (const c of op.output.columns) rec[c.name] = detail.filter((r) => (r[c.var] ?? '') !== '').length;
    let total = 0;
    if (t) {
      for (const r of rows) if (r[t.var] !== undefined) total += Number(r[t.var]) || 0;
      rec[t.name] = total;
    }
    return { status: detail.length > 0 || total > 0 ? ITEM_STATUS.found : ITEM_STATUS.none, recs: [rec] };
  }
  const cols = op.output.columns;
  if (rows.some((r) => r['match'] === MATCH_AMBIGUOUS)) {
    const cands = [...new Set(rows.map((r) => (r['symbol'] ? `${r['symbol']} (${r['id']})` : (r['id'] ?? ''))))].sort().join('; ');
    return { status: ITEM_STATUS.ambiguous, recs: [{ n: 0, candidates: cands }] };
  }
  const distinct = new Map<string, Record<string, AggValue>>();
  for (const r of rows) {
    const rec: Record<string, AggValue> = {};
    for (const c of cols) rec[c.name] = r[c.var] === undefined ? null : applyTransform(c.transform, r[c.var]!);
    distinct.set(JSON.stringify(cols.map((c) => rec[c.name])), rec);
  }
  const recs = [...distinct.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => ({ ...r, n: distinct.size }));
  return recs.length > 0 ? { status: ITEM_STATUS.found, recs } : { status: ITEM_STATUS.none, recs: [{ n: 0 }] };
}

const INSERT_CHUNK = 500;

/** Build `_result` in this connection (temp tables only; nothing is stored). */
export function buildResult(con: Connection, table: string, plans: readonly Plan[], bundle: Bundle): ResultInfo {
  const base = columnsOf(con, table);
  if (base.length === 0) throw new Error(`table ${table} not found`);
  const taken = new Set(base);
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; taken.has(n); i++) n = `${name}_${i}`;
    taken.add(n);
    return n;
  };

  const joined: JoinedPlan[] = [];
  const derived: DerivedColumn[] = [];
  const skipped: ResultInfo['skipped'] = [];
  const present = new Set(base);

  // _r0: the table with its row order.
  con.query(`CREATE OR REPLACE TEMP TABLE _r0 AS SELECT t.*, t.rowid AS _ord FROM ${quoteIdent(table)} t`);
  let cur = '_r0';

  for (const plan of selectPlans(plans, table)) {
    const op = operationById(plan.op.id, bundle);
    if (!op || op.version !== plan.op.version) {
      skipped.push({ plan_id: plan.id, reason: '手順が更新されたため結合しませんでした' });
      continue;
    }
    if (!present.has(plan.source.column)) {
      skipped.push({ plan_id: plan.id, reason: '元の列が見つかりません' });
      continue;
    }
    const k = joined.length;
    const agg = `_agg_${k}`;
    const cols = opColumns(op);
    const jp: JoinedPlan = {
      plan,
      op,
      k,
      n_column: unique(`${op.short}_n`),
      status_column: '',
      columns: [],
    };
    jp.columns = cols.map((c) => ({ agg: c.agg, name: c.agg === 'n' ? jp.n_column : unique(c.agg), type: c.type }));
    jp.status_column = unique(`${op.short}_status`);

    const col = quoteIdent(plan.source.column);
    const values = con
      .query(`SELECT DISTINCT trim(CAST(${col} AS VARCHAR)) AS v FROM ${cur} WHERE ${col} IS NOT NULL`)
      .toArray()
      .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['v']));
    const perStep = plan.steps.map((s) => cachedRows(con, s.cache_key, s.endpoint));
    const colDefs = jp.columns.map((c, i) => `c${i} ${c.type === 'number' ? 'DOUBLE' : 'VARCHAR'}`).join(', ');
    con.query(`CREATE OR REPLACE TEMP TABLE ${agg} (k VARCHAR, seq INTEGER, status VARCHAR, ${colDefs})`);
    const tuples: string[] = [];
    for (const v of values) {
      let status: ItemStatus;
      let recs: Array<Record<string, AggValue>> = [{}];
      if (v.length === 0 || isMissing(v)) status = ITEM_STATUS.empty;
      else if (!fullMatch(op.input.pattern, v)) status = ITEM_STATUS.rejected;
      else {
        const rows = mergeSteps(perStep, v, op.step_mode, stepPatterns(plan.steps));
        if (rows === undefined) status = ITEM_STATUS.pending;
        else ({ status, recs } = itemRows(op, rows));
      }
      recs.forEach((rec, seq) => {
        tuples.push(`(${sq(v)}, ${seq}, ${sq(status)}, ${jp.columns.map((c) => sqlValue(rec[c.agg] ?? null, c.type)).join(', ')})`);
      });
    }
    for (let i = 0; i < tuples.length; i += INSERT_CHUNK) {
      con.query(`INSERT INTO ${agg} VALUES ${tuples.slice(i, i + INSERT_CHUNK).join(',\n')}`);
    }
    const next = `_r${k + 1}`;
    const sel = jp.columns.map((c, i) => `a.c${i} AS ${quoteIdent(c.name)}`).join(', ');
    con.query(
      `CREATE OR REPLACE TEMP TABLE ${next} AS
       SELECT r.* EXCLUDE (_ord), ${sel}, COALESCE(a.status, ${sq(ITEM_STATUS.empty)}) AS ${quoteIdent(jp.status_column)},
              row_number() OVER (ORDER BY r._ord, a.seq NULLS FIRST) AS _ord
       FROM ${cur} r LEFT JOIN ${agg} a ON trim(CAST(r.${col} AS VARCHAR)) = a.k`,
    );
    cur = next;
    for (const c of jp.columns) present.add(c.name);
    present.add(jp.n_column);
    present.add(jp.status_column);
    if (op.output.mode === 'expand') {
      const idCol = jp.columns.find((c) => c.agg === (op.output as { columns: Array<{ name: string }> }).columns[0]!.name)!;
      derived.push({ name: idCol.name, kind: op.output.kind, plan_id: plan.id, from: plan.source.column });
    }
    joined.push(jp);
  }

  con.query(`CREATE OR REPLACE TEMP TABLE ${RESULT_TABLE} AS SELECT * EXCLUDE (_ord) FROM ${cur} ORDER BY _ord`);
  const n = Number(con.query(`SELECT COUNT(*) AS n FROM ${RESULT_TABLE}`).toArray()[0]?.toJSON()['n'] ?? 0);
  return { table, n_rows: n, base_columns: base, joined, derived, skipped };
}

/**
 * Distinct non-missing values of a column, trimmed, in first-seen order.
 * The column may be one of the table's, or one that an executed plan added
 * (then the result table is built to read it).
 */
export async function sourceValues(table: string, column: string, plans: readonly Plan[], bundle: Bundle): Promise<string[]> {
  return withRead(await getStoreDir(), (con) => {
    let from = quoteIdent(table);
    if (!columnsOf(con, table).includes(column)) {
      const info = buildResult(con, table, plans, bundle);
      if (!info.derived.some((d) => d.name === column)) throw new Error(`column ${column} not found`);
      from = RESULT_TABLE;
    }
    const c = quoteIdent(column);
    const r = con.query(
      `SELECT v FROM (SELECT trim(CAST(${c} AS VARCHAR)) AS v, MIN(rowid) AS r FROM ${from} WHERE ${c} IS NOT NULL GROUP BY 1) ORDER BY r`,
    );
    return r
      .toArray()
      .map((x: { toJSON(): Record<string, unknown> }) => String(x.toJSON()['v']))
      .filter((v: string) => v.length > 0 && !isMissing(v));
  });
}

/** Derived identifier columns of a table (for plan_fetch and list_work). */
export async function derivedColumns(table: string, plans: readonly Plan[], bundle: Bundle): Promise<DerivedColumn[]> {
  return withRead(await getStoreDir(), (con) => (columnsOf(con, table).length === 0 ? [] : buildResult(con, table, plans, bundle).derived));
}
