/**
 * open_table core: ingest, classify, write the manifest, and produce the
 * model-facing summary (names, roles, counts and ratios only).
 */

import { basename } from 'node:path';

import { loadSettings } from '../settings.js';
import { classifyColumn, KIND_LABEL_JA, ROLE_LABEL_JA } from './classify.js';
import { ingestFile, type IngestResult } from './ingest.js';
import { writeManifest, type ColumnEntry, type Manifest } from './manifest.js';

export function buildManifest(path: string, r: IngestResult, excluded: readonly string[]): Manifest {
  const columns: ColumnEntry[] = r.columns.map((name) => {
    const c = classifyColumn(name, r.sample[name] ?? []);
    const e: ColumnEntry = {
      name,
      role: c.role,
      confidence: c.confidence,
      evidence: c.evidence,
      n_nonmissing: c.n_nonmissing,
      n_distinct: c.n_distinct,
      excluded: excluded.includes(name),
    };
    if (c.kind) e.kind = c.kind;
    if (c.samples.length > 0) e.samples = c.samples;
    return e;
  });
  const source: Manifest['source'] = { path, file_name: basename(path), format: r.format };
  if (r.sheet !== undefined) source.sheet = r.sheet;
  if (r.encoding !== undefined) source.encoding = r.encoding;
  return { table: r.table, source, n_rows: r.n_rows, created_at: new Date().toISOString(), confirmed: false, columns };
}

export async function openTable(path: string, sheet?: string): Promise<{ manifest: Manifest; other_sheets?: string[] }> {
  const r = await ingestFile(path, sheet === undefined ? {} : { sheet });
  const manifest = buildManifest(path, r, loadSettings().excludedColumns);
  await writeManifest(manifest);
  return r.other_sheets ? { manifest, other_sheets: r.other_sheets } : { manifest };
}

const MAX_COLS_LISTED = 25;
const MAX_NAME = 40;

function short(s: string): string {
  return s.length > MAX_NAME ? `${s.slice(0, MAX_NAME - 1)}…` : s;
}

export function columnLine(c: ColumnEntry, withEvidence: boolean): string {
  const kind = c.kind ? `（${KIND_LABEL_JA[c.kind]}）` : '';
  const ex = c.excluded ? '［設定により送信しない］' : '';
  const ev = withEvidence ? `: ${c.evidence}` : '';
  return `- ${short(c.name)}: ${ROLE_LABEL_JA[c.role]}${kind}${ex}${ev}`;
}

/** Model-facing summary. Kept well under the 2 KB result cap. */
export function summarizeOpen(m: Manifest, otherSheets?: string[]): string {
  const where = m.source.sheet ? `${m.source.file_name} のシート「${short(m.source.sheet)}」` : m.source.file_name;
  const head = `${where} を表 ${m.table} として読み込みました（${m.n_rows}行 × ${m.columns.length}列）。列の役割を自動で判定しました（未確定）:`;
  const tail = [
    '利用者が確認画面で役割を確定するまで、外部には何も送りません。送れるのは、確定した識別子と名称の列だけです。',
  ];
  if (otherSheets && otherSheets.length > 0) {
    tail.unshift(`ほかに値のあるシートが${otherSheets.length}枚あります。別のシートを使うときは sheet を指定して読み直してください。`);
  }
  for (const withEvidence of [true, false]) {
    const listed = m.columns.slice(0, MAX_COLS_LISTED).map((c) => columnLine(c, withEvidence));
    if (m.columns.length > MAX_COLS_LISTED) {
      const rest = m.columns.slice(MAX_COLS_LISTED);
      const byRole = new Map<string, number>();
      for (const c of rest) byRole.set(ROLE_LABEL_JA[c.role], (byRole.get(ROLE_LABEL_JA[c.role]) ?? 0) + 1);
      listed.push(`- ほか${rest.length}列（${[...byRole].map(([r, n]) => `${r}${n}`).join('、')}）`);
    }
    const text = [head, ...listed, ...tail].join('\n');
    if (Buffer.byteLength(text, 'utf8') <= 1900) return text;
  }
  return `${head}\n（列が多いため一覧は確認画面で見てください）\n${tail.join('\n')}`;
}
