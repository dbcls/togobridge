/**
 * NCBI BLAST hit tables (docs/specs.md §5.7): Web BLAST "Download → Hit
 * table (text)" and command-line `-outfmt 7`. Tab-separated rows after a
 * `#` comment block per query:
 *
 *   # blastn                        (command line: # BLASTN 2.15.0+)
 *   # Query: NC_001781.1 Human orthopneumovirus …
 *   # Database: core_nt
 *   # Fields: query acc.ver, subject acc.ver, % identity, …
 *   # 100 hits found
 *   <rows>
 *
 * Deterministic, no guessing (specs §4.2):
 * - column names come from the `# Fields:` line (split on ", "), however
 *   many columns the user chose in the download menu; every query block of
 *   a file must have the same fields;
 * - a file may hold several queries; if the fields have no query column,
 *   the query of each block (first word of `# Query:`) is added as one;
 * - the `# N hits found` lines are a checksum against the rows read (a
 *   truncated download is a real failure mode);
 * - a comma-separated variant of the same layout is accepted.
 *
 * A headerless `-outfmt 6` file has no field names and is not recognized
 * (it would need the user to name every column).
 */

export class BlastError extends Error {}

export const BLAST_PROGRAMS = ['blastn', 'blastp', 'blastx', 'tblastn', 'tblastx', 'megablast', 'dc-megablast', 'psiblast', 'rpsblast', 'deltablast'] as const;
export type BlastProgram = (typeof BLAST_PROGRAMS)[number];

export interface BlastTable {
  program: BlastProgram;
  database?: string;
  /** Column names, as in the `# Fields:` line (plus QUERY_COLUMN when added). */
  fields: string[];
  rows: string[][];
  n_queries: number;
  /** Sum of the `# N hits found` lines; null when the file has none. */
  n_expected: number | null;
  /** True when QUERY_COLUMN was added from the `# Query:` lines. */
  query_column_added: boolean;
}

export const QUERY_COLUMN = 'query';

const PROGRAM_RE = new RegExp(`^#\\s*(${BLAST_PROGRAMS.join('|')})\\b`, 'i');

/** Kind of sequence in the subject (database) and query column, by program. */
export function sequenceTypes(p: BlastProgram): { query: 'nucleotide' | 'protein'; subject: 'nucleotide' | 'protein' } {
  switch (p) {
    case 'blastp':
    case 'psiblast':
    case 'deltablast':
    case 'rpsblast':
      return { query: 'protein', subject: 'protein' };
    case 'blastx':
      return { query: 'nucleotide', subject: 'protein' };
    case 'tblastn':
      return { query: 'protein', subject: 'nucleotide' };
    default:
      return { query: 'nucleotide', subject: 'nucleotide' };
  }
}

/** True if the text starts like a BLAST hit table with a comment header. */
export function looksLikeBlast(text: string): boolean {
  const first = text.replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  return PROGRAM_RE.test(first.trim());
}

/** Field labels known to be identifiers of the query or the subject. */
export const QUERY_ID_FIELDS = new Set(['query acc.ver', 'query acc.', 'query id', 'query gi', 'query seqid', QUERY_COLUMN]);
export const SUBJECT_ID_FIELDS = new Set(['subject acc.ver', 'subject acc.', 'subject id']);
/** Field labels that are numbers about an alignment (measurements, never sent). */
export const MEASUREMENT_FIELDS = new Set([
  '% identity',
  'alignment length',
  'mismatches',
  'gap opens',
  'gaps',
  'q. start',
  'q. end',
  's. start',
  's. end',
  'evalue',
  'bit score',
  'score',
  '% positives',
  'identical',
  'positives',
  'query length',
  'subject length',
  '% query coverage per subject',
  '% query coverage per hsp',
  '% query coverage per uniq subject',
  'query frame',
  'sbjct frame',
  'subject frame',
]);

export function parseBlast(text: string): BlastTable {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  let program: BlastProgram | undefined;
  let database: string | undefined;
  let fields: string[] | undefined;
  let blockFields: string[] | undefined;
  let query = '';
  let nQueries = 0;
  let expected: number | null = null;
  let delimiter: '\t' | ',' | undefined;
  const raw: Array<{ query: string; cells: string[] }> = [];

  for (const [i, line] of lines.entries()) {
    const t = line.trim();
    if (t.length === 0) continue;
    if (t.startsWith('#')) {
      const body = t.replace(/^#\s*/, '');
      const prog = PROGRAM_RE.exec(t);
      if (prog && !/^\w+\s*:/.test(body)) {
        const p = prog[1]!.toLowerCase() as BlastProgram;
        if (program && program !== p) throw new BlastError('1つのファイルに複数の BLAST プログラムの結果があります。');
        program = p;
        blockFields = undefined; // a new block (command line repeats the program line per query)
        continue;
      }
      let m: RegExpExecArray | null;
      if ((m = /^Query:\s*(\S*)/i.exec(body))) {
        query = m[1] ?? '';
        nQueries++;
        blockFields = undefined;
      } else if ((m = /^Database:\s*(.*)$/i.exec(body))) {
        database ??= m[1]!.trim();
      } else if ((m = /^Fields:\s*(.*)$/i.exec(body))) {
        const f = m[1]!.split(/,\s*/).map((x) => x.trim());
        if (f.some((x) => x.length === 0)) throw new BlastError('「# Fields:」の行に空の列名があります。');
        if (fields && JSON.stringify(fields) !== JSON.stringify(f)) throw new BlastError('照会配列ごとに列（# Fields:）が異なります。同じ形式で書き出したファイルにしてください。');
        fields = f;
        blockFields = f;
      } else if ((m = /^([0-9]+)\s+hits?\s+found/i.exec(body))) {
        expected = (expected ?? 0) + Number(m[1]);
      }
      continue;
    }
    if (!program) throw new BlastError('BLAST のヒット表の先頭（# blastn など）が見つかりません。');
    if (!blockFields) throw new BlastError(`${i + 1}行目: 列名（# Fields:）より前にデータ行があります。`);
    delimiter ??= line.includes('\t') ? '\t' : ',';
    const cells = line.split(delimiter).map((c) => c.trim());
    if (cells.length !== blockFields.length) {
      throw new BlastError(`${i + 1}行目: 列の数（${cells.length}）が「# Fields:」の列の数（${blockFields.length}）と合いません。`);
    }
    raw.push({ query, cells });
  }
  if (!program) throw new BlastError('BLAST のヒット表の先頭（# blastn など）が見つかりません。');
  if (!fields) throw new BlastError('列名の行（# Fields:）がありません。');

  const hasQuery = fields.some((f) => QUERY_ID_FIELDS.has(f.toLowerCase()));
  const addQuery = !hasQuery && nQueries > 0;
  if (addQuery && fields.includes(QUERY_COLUMN)) throw new BlastError(`列名「${QUERY_COLUMN}」が重複します。`);
  if (new Set(fields).size !== fields.length) throw new BlastError('「# Fields:」に同じ列名が2回あります。');
  return {
    program,
    ...(database ? { database } : {}),
    fields: addQuery ? [QUERY_COLUMN, ...fields] : fields,
    rows: raw.map((r) => (addQuery ? [r.query, ...r.cells] : r.cells)),
    n_queries: nQueries,
    n_expected: expected,
    query_column_added: addQuery,
  };
}
