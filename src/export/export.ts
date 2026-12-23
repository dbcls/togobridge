/**
 * Export a table with its joined results (docs/specs.md §2 step 7, §6.4).
 *
 * xlsx sheets:
 *   結果        the user's table with the joined columns (measurement
 *               columns written as numbers where they parse)
 *   未解決      per plan, each distinct value without a result, with its
 *               status, the reason (by form for sequence accessions) and
 *               number of rows
 *   変異        counts operations only (gene list of example 3): one row per
 *               result row (variant) of each value, with the operation's
 *               detail columns (numbers where they parse)
 *   送信記録    send-log records of this table's plans: what was sent where,
 *               and what was answered from the cache without sending
 *   処理の来歴  source file, column roles, and per plan the recipe (id,
 *               version, sha256), TogoMCP ref, query sha256, endpoint,
 *               parameters, state and counts
 * csv: the 結果 sheet only, UTF-8 with BOM (for Excel).
 *
 * Files go to ${WORKSPACE}/exports/. The original file is never touched.
 */

import { randomBytes } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import ExcelJS from 'exceljs';

import { withRead } from '../db/store.js';
import { foldExprs, FOLD_FLAG, SummarizeError } from '../audit/summarize.js';
import { buildResult, cachedRows, ITEM_STATUS, RESULT_TABLE, type ResultInfo } from '../join/join.js';
import { mergeSteps, stepPatterns } from '../ops/execute.js';
import type { Operation } from '../ops/types.js';
import { accessionShape } from '../table/idkind.js';
import { listPlans, type Plan } from '../plan/plan.js';
import { readSendLog, type LoggedRecord } from '../plan/sendlog.js';
import { loadBundle } from '../recipes/loader.js';
import { ROLE_LABEL_JA, KIND_LABEL_JA } from '../table/classify.js';
import { quoteIdent } from '../table/ingest.js';
import { readManifest, type Manifest } from '../table/manifest.js';
import { VERSION } from '../version.js';
import { getExportsDir, getStoreDir } from '../workspace.js';

export type ExportFormat = 'xlsx' | 'csv';

export interface ExportResult {
  path: string;
  format: ExportFormat;
  sheets: Array<{ name: string; rows: number }>;
}

export class ExportError extends Error {}

/** Excel's cell limit is 32,767 characters. */
const CELL_MAX = 32_000;

type Cell = string | number | null;

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  return String(v);
}

/** Split a long list over several cells' worth of rows. */
function chunkItems(items: readonly string[]): string[] {
  const out: string[] = [];
  let cur = '';
  for (const it of items) {
    const add = cur.length === 0 ? it : `; ${it}`;
    if (cur.length + add.length > CELL_MAX) {
      out.push(cur);
      cur = it;
    } else cur += add;
  }
  if (cur.length > 0 || out.length === 0) out.push(cur);
  return out;
}

/** Columns added to 結果 when summarize compared a column with literature values (manifest.compare). */
export const FOLD_RATIO_COLUMN = '文献値との比';
export const FOLD_FLAG_COLUMN = `${FOLD_FLAG}倍以上の差`;

export const DETAIL_SHEET = '変異';
/** Excel allows 1,048,576 rows per sheet. */
const DETAIL_MAX_ROWS = 1_000_000;

interface Collected {
  info: ResultInfo;
  columns: string[];
  rows: Cell[][];
  unresolved: Cell[][];
  /** DETAIL_SHEET: header and rows (empty when no counts operation is joined). */
  detail: { header: string[]; rows: Cell[][] };
  /** The comparison marked in 結果, or why it could not be. */
  compare?: { column: string; recipe: string; median_column?: string; n_flagged?: number; skipped?: string };
}

async function collect(table: string, manifest: Manifest | null, plans: Plan[]): Promise<Collected> {
  const bundle = loadBundle();
  const measurement = new Set((manifest?.columns ?? []).filter((c) => c.role === 'measurement').map((c) => c.name));
  return withRead(await getStoreDir(), (con) => {
    const info = buildResult(con, table, plans, bundle);
    let select = `SELECT * FROM ${RESULT_TABLE}`;
    let compare: Collected['compare'];
    if (manifest?.compare) {
      const { column, recipe } = manifest.compare;
      try {
        const f = foldExprs(info, column, recipe);
        const taken = new Set(info.base_columns.concat(info.joined.flatMap((j) => [j.n_column, j.status_column, ...j.columns.map((c) => c.name)])));
        const name = (n: string) => {
          let x = n;
          for (let i = 2; taken.has(x); i++) x = `${n}_${i}`;
          taken.add(x);
          return x;
        };
        select = `SELECT *, round(${f.ratio}, 4) AS ${quoteIdent(name(FOLD_RATIO_COLUMN))}, CASE WHEN ${f.flagged} THEN 'はい' END AS ${quoteIdent(name(FOLD_FLAG_COLUMN))} FROM ${RESULT_TABLE}`;
        const n = con.query(`SELECT COUNT(*) FILTER (WHERE ${f.flagged}) AS n FROM ${RESULT_TABLE}`).toArray()[0]?.toJSON()['n'];
        compare = { column, recipe, median_column: f.median_column, n_flagged: Number(n ?? 0) };
      } catch (e) {
        if (!(e instanceof SummarizeError)) throw e;
        compare = { column, recipe, skipped: e.message };
      }
    }
    const res = con.query(select);
    const columns = res.schema.fields.map((f: { name: string }) => f.name);
    const rows = res.toArray().map((r: { toJSON(): Record<string, unknown> }) => {
      const o = r.toJSON();
      return columns.map((c: string) => {
        const v = toCell(o[c]);
        if (typeof v === 'string' && measurement.has(c)) {
          const x = Number(v.trim().replace(/,/g, ''));
          return v.trim().length > 0 && Number.isFinite(x) ? x : v;
        }
        return v;
      });
    });
    const unresolved: Cell[][] = [];
    for (const jp of info.joined) {
      const col = quoteIdent(jp.plan.source.column);
      const ci = jp.columns.findIndex((c) => c.agg === 'candidates');
      const cand = ci >= 0 ? `any_value(a.c${ci})` : 'NULL';
      const r = con.query(
        `SELECT a.k AS v, a.status AS s, ${cand} AS cand, COUNT(*) AS n
         FROM _agg_${jp.k} a JOIN ${RESULT_TABLE} r ON trim(CAST(r.${col} AS VARCHAR)) = a.k
         WHERE a.status <> '${ITEM_STATUS.found}' GROUP BY 1, 2 ORDER BY 2, 1`,
      );
      for (const x of r.toArray()) {
        const o = x.toJSON() as { v: string; s: string; cand: string | null; n: unknown };
        unresolved.push([jp.op.id, jp.plan.source.column, o.v, o.s, unresolvedReason(jp.op, o.s, o.v), Number(o.n), o.cand ?? null, jp.plan.id]);
      }
    }
    const detail = detailRows(con, info);
    return { info, columns, rows, unresolved, detail, ...(compare ? { compare } : {}) };
  });
}

/** Accession columns: their unresolved values are explained by form (src/table/idkind.ts). */
const ACCESSION_INPUT = new Set(['nucleotide_accession', 'protein_accession']);

/**
 * The 理由 of an unresolved value: fixed text by status and, for sequence
 * accessions, by the value's form (e.g. a RefSeq nucleotide record is not
 * an INSDC entry, so DDBJ cannot have it). The export is the user's file;
 * nothing here reaches the model.
 */
export function unresolvedReason(op: Operation, status: string, value: string): string {
  const shape = ACCESSION_INPUT.has(op.input.kind) ? accessionShape(value) : undefined;
  const form = shape ? `（形式: ${shape.label_ja}）` : '';
  switch (status) {
    case ITEM_STATUS.rejected:
      return shape?.note_ja ?? `この手順の入力（${KIND_LABEL_JA[op.input.kind]}）の形式に合わないため、送っていません${form}`;
    case ITEM_STATUS.none:
      return `送信先に該当する記録がありませんでした${form}`;
    case ITEM_STATUS.pending:
      return '送信できなかったか、時間切れで結果を得られていません（再送信できます）';
    case ITEM_STATUS.ambiguous:
      return '候補が複数あり、推測していません';
    case ITEM_STATUS.empty:
      return '値が空欄です';
    default:
      return '';
  }
}

function detailRows(con: Parameters<typeof cachedRows>[0], info: ResultInfo): Collected['detail'] {
  const plans = info.joined.filter((jp) => jp.op.output.mode === 'counts');
  const first = plans[0]?.op.output;
  if (!first || first.mode !== 'counts') return { header: [], rows: [] };
  // One header for the sheet: the first counts operation's detail columns (there is one such operation).
  const header = ['計画', '列', '値', ...first.detail.map((d) => d.name), '上限で打ち切り'];
  const rows: Cell[][] = [];
  const num = (v: string | undefined): Cell => {
    if (v === undefined || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : v;
  };
  for (const jp of plans) {
    const out = jp.op.output;
    if (out.mode !== 'counts') continue;
    const perStep = jp.plan.steps.map((s) => cachedRows(con, s.cache_key, s.endpoint));
    const keys = con
      .query(`SELECT k FROM _agg_${jp.k} WHERE status = '${ITEM_STATUS.found}' AND seq = 0 ORDER BY k`)
      .toArray()
      .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['k']));
    for (const k of keys) {
      for (const r of mergeSteps(perStep, k, jp.op.step_mode, stepPatterns(jp.plan.steps)) ?? []) {
        if (out.total && r[out.total.var] !== undefined) continue; // the item's summary, not a detail row
        if (rows.length >= DETAIL_MAX_ROWS) {
          rows.push([jp.plan.id, null, null, `Excel の行数の上限のため、ここで打ち切りました（${DETAIL_MAX_ROWS.toLocaleString('en-US')}行）`]);
          return { header, rows };
        }
        const numeric = (name: string, v: string | undefined): Cell => (/_af$|_ratio$|^jp_n_panels$/.test(name) ? num(v) : (v ?? null));
        rows.push([jp.plan.id, jp.plan.source.column, k, ...out.detail.map((d) => numeric(d.name, r[d.var])), r['capped'] ? 'はい（位置の順に先頭から）' : null]);
      }
    }
  }
  return { header, rows };
}

function sendLogRows(log: readonly LoggedRecord[], planIds: ReadonlySet<string>): Cell[][] {
  const out: Cell[][] = [];
  for (const r of log) {
    if (r.type === 'model_text' || !planIds.has(r.plan_id)) continue;
    switch (r.type) {
      case 'plan':
        out.push([r.at, r.event === 'created' ? '計画作成' : '取り消し', r.plan_id, r.endpoints.join('; '), `${r.op.id} 版${r.op.version}`, null, null, '送信なし', r.n_items, null, null, null]);
        break;
      case 'run':
        out.push([r.at, r.event === 'start' ? '実行開始' : `実行終了（${r.state ?? ''}）`, r.plan_id, (r.steps ?? []).map((s) => s.endpoint).join('; ') || null, `${r.op.id} 版${r.op.version}`, null, null, null, null, null, null, null]);
        break;
      case 'batch': {
        const sent = r.sent ? '送信' : '送信なし';
        chunkItems(r.items).forEach((items, i) => {
          const status = r.split_into ? `${r.status}（半分に分けて再送: ${r.split_into.map((x) => `${r.step_index + 1}-${x + 1}`).join('、')}）` : r.status;
          out.push([r.at, '分割送信', r.plan_id, r.endpoint, `${r.op.id} 版${r.op.version}`, `${r.step_index + 1}-${r.batch_index + 1}`, status, sent, i === 0 ? r.n_items : null, items, i === 0 ? (r.http_status ?? null) : null, i === 0 ? r.n_rows : null]);
        });
        break;
      }
      case 'cache_hit':
        chunkItems(r.items).forEach((items, i) => {
          out.push([r.at, '以前の結果を再利用', r.plan_id, r.endpoint, null, null, null, '送信なし', i === 0 ? r.n_items : null, items, null, null]);
        });
        break;
    }
  }
  return out;
}

function provenanceRows(table: string, manifest: Manifest | null, info: ResultInfo, plans: readonly Plan[], compare: Collected['compare']): Cell[][] {
  const out: Cell[][] = [
    ['TogoBridge', VERSION],
    ['書き出し', new Date().toISOString()],
    ['表', table],
  ];
  if (manifest) {
    out.push(['元のファイル', manifest.source.file_name], ['形式', manifest.source.format]);
    if (manifest.source.sheet) out.push(['シート', manifest.source.sheet]);
    out.push(['行数', manifest.n_rows], ['列の役割の確定', manifest.confirmed ? (manifest.confirmed_at ?? '確定') : '未確定'], []);
    out.push(['列', '役割', '種類', '送信しない']);
    for (const c of manifest.columns) out.push([c.name, ROLE_LABEL_JA[c.role], c.kind ? KIND_LABEL_JA[c.kind] : null, c.excluded ? 'はい' : null]);
  }
  const joined = new Set(info.joined.map((j) => j.plan.id));
  out.push([], ['計画', '手順', '版', '手順 sha256', 'TogoMCP', 'query sha256', '送信先', 'パラメータ', '列', '状態', '結合', '作成', '承認', '終了', '項目', '形式不一致', '再利用', '取得', '未取得', '結果あり']);
  for (const p of plans) {
    const r = p.result;
    out.push([
      p.id, p.op.id, p.op.version, p.op.sha256, p.togomcp_ref ?? null, p.steps.map((s) => s.query_sha256).join('; '), p.steps.map((s) => s.endpoint).join('; '),
      Object.entries(p.params).map(([k, v]) => `${k}=${v}`).join('; ') || null,
      p.source.column, p.state, joined.has(p.id) ? 'はい' : null, p.created_at, p.approved_at ?? null, r?.finished_at ?? null,
      p.counts.n_items, p.counts.n_rejected, r?.n_cached ?? null, r?.n_fetched ?? null, r?.n_pending ?? null, r?.n_with_rows ?? null,
    ]);
  }
  for (const s of info.skipped) out.push([s.plan_id, s.reason]);
  if (compare) {
    out.push([]);
    out.push(
      compare.skipped
        ? ['比較', `列 ${compare.column} と ${compare.recipe}: 行えませんでした（${compare.skipped}）`]
        : ['比較', `「${FOLD_RATIO_COLUMN}」= 列 ${compare.column} ÷ 列 ${compare.median_column}（${compare.recipe} の文献値の中央値、単位が同じ前提）。「${FOLD_FLAG_COLUMN}」は比が ${FOLD_FLAG} 以上または 1/${FOLD_FLAG} 以下の行`, '該当行', compare.n_flagged ?? 0],
    );
  }
  return out;
}

function addSheet(wb: ExcelJS.Workbook, name: string, header: string[] | null, rows: Cell[][]): void {
  const ws = wb.addWorksheet(name);
  if (header) {
    ws.addRow(header).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  for (const r of rows) ws.addRow(r);
}

function csvCell(v: Cell): string {
  if (v === null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function exportTable(table: string, format: ExportFormat): Promise<ExportResult> {
  const manifest = await readManifest(table);
  const plans = (await listPlans()).filter((p) => p.source.table === table);
  let c: Collected;
  try {
    c = await collect(table, manifest, plans);
  } catch (e) {
    if (/not found/.test((e as Error).message)) throw new ExportError(`表 ${table} は見つかりません。`);
    throw e;
  }
  const dir = await getExportsDir();
  const path = join(dir, `${table}-${stamp()}.${format}`);
  const tmp = `${path}.tmp.${randomBytes(4).toString('hex')}`;

  if (format === 'csv') {
    const lines = [c.columns.map(csvCell).join(','), ...c.rows.map((r) => r.map(csvCell).join(','))];
    await writeFile(tmp, `﻿${lines.join('\r\n')}\r\n`, 'utf8');
    await rename(tmp, path);
    return { path, format, sheets: [{ name: '結果', rows: c.rows.length }] };
  }

  const log = await readSendLog();
  const sent = sendLogRows(log, new Set(plans.map((p) => p.id)));
  const prov = provenanceRows(table, manifest, c.info, plans, c.compare);
  const wb = new ExcelJS.Workbook();
  wb.creator = `TogoBridge ${VERSION}`;
  addSheet(wb, '結果', c.columns, c.rows);
  addSheet(wb, '未解決', ['手順', '列', '値', '状態', '理由', '行数', '候補（あいまいな場合）', '計画'], c.unresolved);
  if (c.detail.header.length > 0) addSheet(wb, DETAIL_SHEET, c.detail.header, c.detail.rows);
  addSheet(wb, '送信記録', ['時刻', '種類', '計画', '送信先', '手順', '段-分割', '結果', '送信', '項目数', '項目', 'HTTP', '取得行数'], sent);
  addSheet(wb, '処理の来歴', null, prov);
  await wb.xlsx.writeFile(tmp);
  await rename(tmp, path);
  return {
    path,
    format,
    sheets: [
      { name: '結果', rows: c.rows.length },
      { name: '未解決', rows: c.unresolved.length },
      ...(c.detail.header.length > 0 ? [{ name: DETAIL_SHEET, rows: c.detail.rows.length }] : []),
      { name: '送信記録', rows: sent.length },
      { name: '処理の来歴', rows: prov.length },
    ],
  };
}
