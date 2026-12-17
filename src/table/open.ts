/**
 * open_table core: ingest, classify, write the manifest, and produce the
 * model-facing summary (names, roles, counts and ratios only).
 */

import { basename } from 'node:path';

import { loadSettings } from '../settings.js';
import { MEASUREMENT_FIELDS, QUERY_ID_FIELDS, sequenceTypes, SUBJECT_ID_FIELDS } from './blast.js';
import { classifyColumn, isMissing, KIND_LABEL_JA, NUCLEOTIDE_ACCESSION, PROTEIN_ACCESSION, ROLE_LABEL_JA, type Classification, type ColumnKind } from './classify.js';
import { ingestFile, type BlastInfo, type IngestResult } from './ingest.js';
import { NO_FILE_READING_JA } from '../tools/messages.js';
import { resolveTablePath } from '../workspace.js';
import { writeManifest, type ColumnEntry, type Manifest } from './manifest.js';

/** Why a BLAST query column is not sent unless the user includes it (specs §5.7). */
export const BLAST_QUERY_EXCLUDED_JA =
  '照会配列の ID は既定で送りません（未公開の配列では手元の名前のことがあり、どのレシピにも使わないため）。';

const SEQ_KIND: Record<'nucleotide' | 'protein', { kind: ColumnKind; pattern: string }> = {
  nucleotide: { kind: 'nucleotide_accession', pattern: NUCLEOTIDE_ACCESSION },
  protein: { kind: 'protein_accession', pattern: PROTEIN_ACCESSION },
};

/**
 * Roles of a BLAST hit table's columns from their field labels, not from
 * their values (src/table/blast.ts): the subject accession is the
 * identifier, the query accession an identifier excluded by default, and
 * the alignment numbers are measurements. Other labels are classified as
 * in any table.
 */
function blastClassification(name: string, c: Classification, values: ReadonlyArray<string | null>, b: BlastInfo): { c: Classification; excluded_reason?: string } {
  const label = name.toLowerCase();
  const types = sequenceTypes(b.program);
  const which = SUBJECT_ID_FIELDS.has(label) ? 'subject' : QUERY_ID_FIELDS.has(label) ? 'query' : null;
  if (which) {
    const { kind, pattern } = SEQ_KIND[types[which]];
    const re = new RegExp(`^(?:${pattern})$`);
    const vs = values.filter((v): v is string => v !== null && !isMissing(v)).map((v) => v.trim());
    const hit = vs.filter((v) => re.test(v)).length;
    const pct = vs.length === 0 ? 0 : Math.round((100 * hit) / vs.length);
    const what = which === 'subject' ? 'ヒットした配列の ID' : '照会配列の ID';
    const cls: Classification = {
      ...c,
      role: 'identifier',
      kind,
      confidence: 'HIGH',
      evidence: `BLAST（${b.program}）の列「${label}」: ${what}。${pct}%が${KIND_LABEL_JA[kind]}の形式（${vs.length}件、異なる値${c.n_distinct}件）`,
    };
    return which === 'query' ? { c: cls, excluded_reason: BLAST_QUERY_EXCLUDED_JA } : { c: cls };
  }
  if (MEASUREMENT_FIELDS.has(label)) {
    return { c: { ...c, role: 'measurement', confidence: 'HIGH', evidence: `BLAST の数値の列（${c.evidence}）`, samples: [] } };
  }
  return { c };
}

export function buildManifest(path: string, r: IngestResult, excluded: readonly string[]): Manifest {
  const columns: ColumnEntry[] = r.columns.map((name) => {
    const values = r.sample[name] ?? [];
    let c = classifyColumn(name, values);
    let reason: string | undefined;
    if (r.blast) ({ c, excluded_reason: reason } = blastClassification(name, c, values, r.blast));
    const bySetting = excluded.includes(name);
    const e: ColumnEntry = {
      name,
      role: c.role,
      confidence: c.confidence,
      evidence: c.evidence,
      n_nonmissing: c.n_nonmissing,
      n_distinct: c.n_distinct,
      excluded: bySetting || reason !== undefined,
    };
    if (!bySetting && reason !== undefined) e.excluded_reason = reason;
    if (c.kind) e.kind = c.kind;
    if (c.samples.length > 0) e.samples = c.samples;
    return e;
  });
  const source: Manifest['source'] = { path, file_name: basename(path), format: r.format };
  if (r.sheet !== undefined) source.sheet = r.sheet;
  if (r.encoding !== undefined) source.encoding = r.encoding;
  if (r.blast) source.blast = r.blast;
  return { table: r.table, source, n_rows: r.n_rows, created_at: new Date().toISOString(), confirmed: false, columns };
}

export async function openTable(given: string, sheet?: string): Promise<{ manifest: Manifest; other_sheets?: string[] }> {
  const path = await resolveTablePath(given);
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
  const ex = c.excluded ? (c.excluded_reason ? '［既定で送信しない］' : '［設定により送信しない］') : '';
  const ev = withEvidence ? `: ${c.evidence}` : '';
  return `- ${short(c.name)}: ${ROLE_LABEL_JA[c.role]}${kind}${ex}${ev}`;
}

/** Model-facing summary. Kept well under the 2 KB result cap. */
export function summarizeOpen(m: Manifest, otherSheets?: string[]): string {
  const where = m.source.sheet ? `${m.source.file_name} のシート「${short(m.source.sheet)}」` : m.source.file_name;
  const b = m.source.blast;
  const what = b ? `BLAST（${b.program}）のヒット表として、照会配列${b.n_queries}件分を` : '';
  const head = `${where} を${what}表 ${m.table} として読み込みました（${m.n_rows}行 × ${m.columns.length}列）。列の役割を${b ? '列名から' : '自動で'}判定しました（未確定）:`;
  const tail = [
    '利用者が確認画面で役割を確定するまで、外部には何も送りません。送れるのは、確定した識別子と名称の列だけです。',
    NO_FILE_READING_JA,
  ];
  if (b?.n_expected !== null && b?.n_expected !== undefined && b.n_expected !== m.n_rows) {
    tail.unshift(`注意: ファイルの見出しではヒットは${b.n_expected}件ですが、読めた行は${m.n_rows}行です（ダウンロードが途中で切れた可能性があります）。`);
  }
  if (m.columns.some((c) => c.excluded_reason)) tail.push(BLAST_QUERY_EXCLUDED_JA);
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
