/**
 * What kind of sequence identifier a single value is (BLAST hit tables,
 * docs/specs.md §5.7). One ordered table, first match wins, because the
 * shapes overlap: `8YO3_C` must be a PDB chain before anything else, and a
 * bare `P12345` is UniProt while `P12345.1` is an INSDC record.
 *
 * Deterministic and local: deciding the kind never sends anything (a
 * per-value TogoID `identify` call would disclose every accession before
 * the user confirmed the column). Used to explain, per value, why a hit
 * was not sent or not resolved (the export's 未解決 sheet) and to count
 * the hits of a column by kind.
 *
 * Patterns follow TogoID's dataset patterns (api.togoid.dbcls.jp/config/
 * dataset, checked 2026-12-16): `refseq_protein` `[ANXYWZ]P_\d+`,
 * `insdc_cds` `[A-Z]{3}\d{5}` (no seven-digit form).
 */

export type AccessionKind =
  | 'pdb_chain'
  | 'refseq_protein'
  | 'refseq_nucleotide'
  | 'insdc_protein'
  | 'insdc_protein_7'
  | 'uniprot'
  | 'insdc_nucleotide'
  | 'insdc_nucleotide_unversioned'
  | 'unknown';

export interface AccessionShape {
  kind: AccessionKind;
  /** Full-match pattern (JS syntax, no anchors). */
  pattern: string;
  label_ja: string;
  /** Why such a value gets no attributes, when that is known in advance. */
  note_ja?: string;
}

const V = '(?:\\.[0-9]+)?';
const INSDC_NUC = '(?:[A-Z][0-9]{5}|[A-Z]{2}[0-9]{6}|[A-Z]{2}[0-9]{8}|[A-Z]{4,6}[0-9]{8,10})';

export const ACCESSION_SHAPES: readonly AccessionShape[] = [
  {
    kind: 'pdb_chain',
    pattern: '[0-9][A-Za-z0-9]{3}_[A-Za-z0-9]{1,4}',
    label_ja: 'PDB の鎖',
    note_ja: 'PDB の鎖は送りません（鎖を落として PDB から UniProt に変換すると、別の鎖のタンパク質になることがあるため）',
  },
  { kind: 'refseq_protein', pattern: `[ANXYWZ]P_[0-9]{6,9}${V}`, label_ja: 'RefSeq タンパク質' },
  {
    kind: 'refseq_nucleotide',
    pattern: `(?:(?:AC|N[CGTWMR]|X[MR])_[0-9]{6,9}|NZ_[A-Z]{0,4}[0-9]{6,9})${V}`,
    label_ja: 'RefSeq 塩基配列',
    note_ja: 'RefSeq の塩基配列は INSDC のエントリではないため、DDBJ にはありません',
  },
  { kind: 'insdc_protein', pattern: `[A-Z]{3}[0-9]{5}${V}`, label_ja: 'INSDC タンパク質' },
  {
    kind: 'insdc_protein_7',
    pattern: `[A-Z]{3}[0-9]{7}${V}`,
    label_ja: 'INSDC タンパク質（3文字＋7桁）',
    note_ja: 'この形式（3文字＋7桁）の INSDC タンパク質には TogoID の変換経路がありません',
  },
  { kind: 'uniprot', pattern: '(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})(?:-[0-9]+)?', label_ja: 'UniProt' },
  { kind: 'insdc_nucleotide', pattern: `${INSDC_NUC}\\.[0-9]+`, label_ja: 'INSDC 塩基配列' },
  {
    kind: 'insdc_nucleotide_unversioned',
    pattern: INSDC_NUC,
    label_ja: 'INSDC 塩基配列（版なし）',
    note_ja: '版（.1 など）がないため送っていません（DDBJ のエントリは版つきのアクセッションでしか引けません）',
  },
];

const UNKNOWN: AccessionShape = { kind: 'unknown', pattern: '', label_ja: '形式不明', note_ja: '知られた識別子の形式に当てはまりません' };

const COMPILED = ACCESSION_SHAPES.map((s) => ({ s, re: new RegExp(`^(?:${s.pattern})$`) }));

export function accessionShape(value: string): AccessionShape {
  const v = value.trim();
  return COMPILED.find((c) => c.re.test(v))?.s ?? UNKNOWN;
}

export function accessionKind(value: string): AccessionKind {
  return accessionShape(value).kind;
}

export function shapeOf(kind: AccessionKind): AccessionShape {
  return ACCESSION_SHAPES.find((s) => s.kind === kind) ?? UNKNOWN;
}

/** Counts of values by kind, in table order (only kinds that occur). */
export function countKinds(values: readonly string[]): Array<{ kind: AccessionKind; label_ja: string; n: number }> {
  const n = new Map<AccessionKind, number>();
  for (const v of values) {
    const k = accessionKind(v);
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return [...ACCESSION_SHAPES, UNKNOWN].filter((s) => n.has(s.kind)).map((s) => ({ kind: s.kind, label_ja: s.label_ja, n: n.get(s.kind)! }));
}
