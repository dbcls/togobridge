/**
 * Read a user's CSV/TSV/XLSX file into a DuckDB table (docs/specs.md §4.1).
 *
 * - The original file is only read (CLAUDE.md hard rule 8).
 * - Every column is stored as VARCHAR; roles and types come from the
 *   manifest, not from DuckDB's guesses.
 * - Non-UTF-8 text (Shift_JIS from Japanese Excel, for example) and XLSX
 *   are converted to a UTF-8 CSV in ${WORKSPACE}/tmp/ first; that copy is
 *   removed before returning.
 * - Paths reach DuckDB through globSafePath (Windows paths, brackets).
 * - The write goes through src/db/store.ts (several processes, §6.5).
 */

import { randomBytes } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';

import ExcelJS from 'exceljs';

import { globSafePath, withWrite, type Connection } from '../db/store.js';
import { getStoreDir, getTmpDir } from '../workspace.js';
import { BlastError, looksLikeBlast, parseBlast, type BlastProgram } from './blast.js';

export class IngestError extends Error {}

export type TableFormat = 'csv' | 'tsv' | 'xlsx' | 'blast';

/** What the BLAST header said (src/table/blast.ts). Counts and names only. */
export interface BlastInfo {
  program: BlastProgram;
  database?: string;
  n_queries: number;
  /** Sum of the `# N hits found` lines (null when absent). */
  n_expected: number | null;
  /** The query column was added from the `# Query:` lines. */
  query_column_added: boolean;
}

export interface IngestResult {
  table: string;
  format: TableFormat;
  blast?: BlastInfo;
  sheet?: string;
  /** Other non-empty sheets, for the model to offer (names only). */
  other_sheets?: string[];
  encoding?: string;
  n_rows: number;
  columns: string[];
  /** Up to SAMPLE_ROWS values per column, for classification only. */
  sample: Record<string, Array<string | null>>;
}

const SAMPLE_ROWS = 2000;
const MAX_FILE_BYTES = 200 * 1024 * 1024;

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export function tableNameFor(fileName: string, taken: ReadonlySet<string>): string {
  let base = basename(fileName, extname(fileName))
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
  if (base.length === 0) base = 'table';
  if (/^[0-9]/.test(base)) base = `t_${base}`;
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
  return name;
}

function excelValueToString(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString().replace(/T00:00:00\.000Z$/, '');
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return excelValueToString((v as { result?: ExcelJS.CellValue }).result ?? null);
    if ('text' in v) return String((v as { text: unknown }).text);
    if ('error' in v) return '';
  }
  return String(v);
}

function csvField(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

async function xlsxToCsv(path: string, sheet: string | undefined, out: string): Promise<{ sheet: string; others: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const nonEmpty = wb.worksheets.filter((ws) => ws.actualRowCount > 0);
  if (nonEmpty.length === 0) throw new IngestError('Excel ファイルに値のあるシートがありません。');
  const ws = sheet === undefined ? nonEmpty[0] : nonEmpty.find((w) => w.name === sheet);
  if (!ws) throw new IngestError(`シート「${sheet}」が見つかりません。`);
  const width = ws.actualColumnCount;
  const lines: string[] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    for (let c = 1; c <= width; c++) cells.push(csvField(excelValueToString(row.getCell(c).value)));
    lines.push(cells.join(','));
  });
  await writeFile(out, lines.join('\n') + '\n', 'utf8');
  return { sheet: ws.name, others: nonEmpty.filter((w) => w !== ws).map((w) => w.name) };
}

/** Returns null when the bytes are valid UTF-8 without BOM (read in place). */
function decodeIfNeeded(buf: Buffer): { text: string; encoding: string } | null {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return hasBom ? { text: text.replace(/^﻿/, ''), encoding: 'utf-8 (BOM)' } : null;
  } catch {
    return { text: new TextDecoder('shift_jis').decode(buf), encoding: 'shift_jis' };
  }
}

function existingTables(con: Connection): Set<string> {
  const rows = con.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'main'`).toArray();
  return new Set(rows.map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['table_name'])));
}

export async function ingestFile(path: string, opts: { sheet?: string } = {}): Promise<IngestResult> {
  if (!isAbsolute(path)) throw new IngestError('ファイルは絶対パスで指定してください。');
  let size: number;
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new IngestError('指定されたパスはファイルではありません。');
    size = st.size;
  } catch (e) {
    if (e instanceof IngestError) throw e;
    throw new IngestError('ファイルが見つからないか、読めません。');
  }
  if (size > MAX_FILE_BYTES) throw new IngestError('ファイルが大きすぎます（200 MB まで）。');

  const ext = extname(path).toLowerCase();
  let format: TableFormat | null =
    ext === '.csv' ? 'csv' : ext === '.tsv' || ext === '.tab' ? 'tsv' : ext === '.xlsx' ? 'xlsx' : null;
  // A BLAST hit table (Web BLAST names it <RID>-Alignment.txt) is read by its header, not its extension.
  let text: string | undefined;
  let textEncoding: string | undefined;
  if (format !== 'xlsx' && ext !== '.xls') {
    const buf = await readFile(path);
    const decoded = decodeIfNeeded(buf);
    text = decoded?.text ?? buf.toString('utf8');
    textEncoding = decoded?.encoding;
    if (looksLikeBlast(text)) format = 'blast';
  }
  if (!format) {
    throw new IngestError(
      ext === '.xls'
        ? '古い Excel 形式（.xls）は読めません。Excel で .xlsx として保存し直してください。'
        : '読めるのは .csv、.tsv、.xlsx のファイルと、BLAST のヒット表（Hit table (text)、-outfmt 7）です。',
    );
  }

  const tmpDir = await getTmpDir();
  const tmp = join(tmpDir, `in-${process.pid}-${randomBytes(4).toString('hex')}.csv`);
  let readPath = path;
  let sheet: string | undefined;
  let others: string[] | undefined;
  let encoding: string | undefined;
  let blast: BlastInfo | undefined;
  try {
    if (format === 'xlsx') {
      const r = await xlsxToCsv(path, opts.sheet, tmp);
      sheet = r.sheet;
      others = r.others;
      readPath = tmp;
    } else if (format === 'blast') {
      let b;
      try {
        b = parseBlast(text!);
      } catch (e) {
        if (e instanceof BlastError) throw new IngestError(`BLAST のヒット表として読めませんでした: ${e.message}`);
        throw e;
      }
      if (b.rows.length === 0) throw new IngestError('BLAST のヒット表にヒットの行がありません。');
      const lines = [b.fields, ...b.rows].map((r) => r.map(csvField).join(','));
      await writeFile(tmp, lines.join('\n') + '\n', 'utf8');
      readPath = tmp;
      encoding = textEncoding;
      blast = { program: b.program, ...(b.database ? { database: b.database } : {}), n_queries: b.n_queries, n_expected: b.n_expected, query_column_added: b.query_column_added };
    } else if (textEncoding !== undefined) {
      await writeFile(tmp, text!, 'utf8');
      encoding = textEncoding;
      readPath = tmp;
    }
    const delim = format === 'tsv' ? '\t' : ',';
    const fileName = basename(path);

    return await withWrite(await getStoreDir(), (con) => {
      const table = tableNameFor(fileName, existingTables(con));
      con.query(
        `CREATE TABLE ${quoteIdent(table)} AS SELECT * FROM read_csv(${sqlString(globSafePath(readPath))}, ` +
          `header = true, all_varchar = true, delim = ${sqlString(delim)}, quote = '"', ` +
          `null_padding = true, ignore_errors = false)`,
      );
      const cols = con
        .query(
          `SELECT column_name FROM information_schema.columns WHERE table_name = ${sqlString(table)} ORDER BY ordinal_position`,
        )
        .toArray()
        .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['column_name']));
      const n = Number(con.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).toArray()[0].toJSON()['n']);
      const rows = con
        .query(`SELECT * FROM ${quoteIdent(table)} LIMIT ${SAMPLE_ROWS}`)
        .toArray()
        .map((r: { toJSON(): Record<string, unknown> }) => r.toJSON());
      const sample: Record<string, Array<string | null>> = {};
      for (const c of cols) sample[c] = rows.map((r: Record<string, unknown>) => (r[c] === null || r[c] === undefined ? null : String(r[c])));
      const result: IngestResult = { table, format, n_rows: n, columns: cols, sample };
      if (sheet !== undefined) result.sheet = sheet;
      if (others && others.length > 0) result.other_sheets = others;
      if (encoding !== undefined) result.encoding = encoding;
      if (blast) result.blast = blast;
      return result;
    });
  } catch (e) {
    if (e instanceof IngestError) throw e;
    const msg = (e as Error).message ?? String(e);
    console.error('[TogoBridge] ingest failed:', msg);
    if (/CSV Error|Invalid Input Error|sniff/i.test(msg)) {
      throw new IngestError('ファイルを表として読み込めませんでした（区切り文字や引用符の不整合の可能性があります）。');
    }
    throw new IngestError('ファイルの読み込み中にエラーが起きました（ファイルの内容ではなく TogoBridge 側の問題です。詳細はログにあります）。');
  } finally {
    await rm(tmp, { force: true });
  }
}
