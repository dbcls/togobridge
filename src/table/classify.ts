// Adapted from togobench v0.1.0 (MIT): src/tools/probe.ts (classifyColumn)
/**
 * Deterministic column-role inference (docs/specs.md §4.2). No LLM.
 *
 * Input: a column name and the column's sampled cell values (strings).
 * Output: a role, an id/name kind, a confidence, and an evidence string
 * made of counts and ratios only. The evidence goes to the model, so it
 * must never contain a cell value (CLAUDE.md hard rule 1); sample values
 * are returned separately for the column view and never for measurement
 * columns.
 */

export type ColumnRole = 'identifier' | 'name' | 'measurement' | 'categorical' | 'opaque' | 'unknown';
export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';

/** What an identifier or name column holds (docs/specs.md §1.1 examples). */
export type ColumnKind =
  | 'uniprot'
  | 'chembl'
  | 'ensembl_gene'
  | 'hgnc_id'
  | 'ncbigene'
  | 'pubchem_cid'
  | 'dbsnp'
  | 'grch38_variant'
  | 'gene_symbol'
  | 'compound_name'
  | 'nucleotide_accession'
  | 'protein_accession'
  | 'pdb';

export interface Classification {
  role: ColumnRole;
  kind?: ColumnKind;
  confidence: Confidence;
  /** Counts and ratios only. Safe to show to the model. */
  evidence: string;
  n_nonmissing: number;
  n_distinct: number;
  /** Up to 5 distinct values, for the column view only; empty for measurements. */
  samples: string[];
}

/** INSDC or RefSeq nucleotide accession with its version (src/table/idkind.ts). */
export const NUCLEOTIDE_ACCESSION = '(?:[A-Z][0-9]{5}|[A-Z]{2}[0-9]{6}|[A-Z]{2}[0-9]{8}|[A-Z]{4,6}[0-9]{8,10}|(?:AC|N[CGTWMR]|X[MR])_[0-9]{6,9}|NZ_[A-Z]{0,4}[0-9]{6,9})\\.[0-9]+';
/** RefSeq or INSDC protein accession with its version (src/table/idkind.ts). */
export const PROTEIN_ACCESSION = '(?:[ANXYWZ]P_[0-9]{6,9}|[A-Z]{3}[0-9]{5}(?:[0-9]{2})?)\\.[0-9]+';

const MISSING = new Set(['', 'na', 'n/a', 'nan', 'null', 'none', '-', '--', 'n.d.', 'nd', 'not determined', '#n/a']);

const ID_PATTERNS: Array<{ kind: ColumnKind; regex: RegExp }> = [
  { kind: 'uniprot', regex: /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})(?:-\d+)?$/ },
  { kind: 'chembl', regex: /^CHEMBL\d+$/i },
  { kind: 'ensembl_gene', regex: /^ENS[A-Z]*G\d{11}(?:\.\d+)?$/ },
  { kind: 'hgnc_id', regex: /^HGNC:\d+$/i },
  { kind: 'dbsnp', regex: /^rs\d+$/i },
  { kind: 'grch38_variant', regex: /^(?:chr)?(?:[1-9]|1\d|2[0-2]|X|Y|MT?)[-:_]\d+[-:_][ACGTN]+[-:_>][ACGTN]+$/i },
  // Sequence accessions only with their version (.1): unversioned, a
  // one-letter INSDC accession (P12345) cannot be told from UniProt.
  { kind: 'nucleotide_accession', regex: new RegExp(`^(?:${NUCLEOTIDE_ACCESSION})$`) },
  { kind: 'protein_accession', regex: new RegExp(`^(?:${PROTEIN_ACCESSION})$`) },
];

/** Integer-only identifiers are accepted only with a column-name hint. */
const NUMERIC_ID_HINTS: Array<{ kind: ColumnKind; hint: RegExp }> = [
  { kind: 'ncbigene', hint: /(entrez|ncbi[\s_.-]*gene|gene[\s_.-]*id)/i },
  { kind: 'pubchem_cid', hint: /(pubchem|(^|[\s_.-])cid($|[\s_.-]))/i },
];

const NAME_HINTS: Array<{ kind: ColumnKind; hint: RegExp }> = [
  { kind: 'gene_symbol', hint: /(^|[\s_.-])(gene|genes|symbol|gene[\s_.-]*symbol|遺伝子)($|[\s_.-])|遺伝子/i },
  { kind: 'compound_name', hint: /(compound|drug|chemical|molecule|inhibitor|ligand|化合物|薬剤)/i },
];

/** Integer columns that number replicates, plates, wells or batches are categories, not measurements. */
const CATEGORICAL_HINT =
  /(^|[\s_.-])(replicate|replicates|rep|plate|well|batch|lane|group|cohort)($|[\s_.-])|反復|プレート|バッチ|ウェル|群/i;

const MEASUREMENT_HINT =
  /(ic50|ec50|gi50|ki|kd|fold|log2|logfc|(^|[\s_.-])fc($|[\s_.-])|p[\s_.-]*val|padj|q[\s_.-]*val|fdr|conc|activity|inhibition|percent|pct|%|score|expression|tpm|fpkm|rpkm|count|ratio|value|測定|濃度|阻害)/i;

const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const CENSORED = /^(?:[<>≤≥]|<=|>=)\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER = /^\d{1,12}$/;
/** Human gene symbols: letters, digits, '-', '.', at most 20 chars, starts with a letter. */
const SYMBOL_LIKE = /^[A-Za-z][A-Za-z0-9.-]{0,19}$/;

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

function distinctSamples(values: string[], n: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= n) break;
  }
  return out;
}

export function isMissing(v: string): boolean {
  return MISSING.has(v.trim().toLowerCase());
}

export function classifyColumn(name: string, raw: ReadonlyArray<string | null | undefined>): Classification {
  const values: string[] = [];
  let missing = 0;
  for (const r of raw) {
    if (r === null || r === undefined || isMissing(r)) {
      missing++;
      continue;
    }
    values.push(r.trim());
  }
  const n = values.length;
  if (n === 0) {
    return { role: 'unknown', confidence: 'LOW', evidence: `すべて空欄（${missing}件）`, n_nonmissing: 0, n_distinct: 0, samples: [] };
  }
  const distinct = new Set(values).size;
  const samples = distinctSamples(values, 5);
  const base = { n_nonmissing: n, n_distinct: distinct };
  const missNote = missing > 0 ? `、空欄・欠測${missing}件` : '';

  // 1. Known identifier patterns.
  let best: { kind: ColumnKind; ratio: number } | null = null;
  for (const { kind, regex } of ID_PATTERNS) {
    let hit = 0;
    for (const v of values) if (regex.test(v)) hit++;
    const ratio = hit / n;
    if (!best || ratio > best.ratio) best = { kind, ratio };
  }
  if (best && best.ratio >= 0.8) {
    return {
      ...base,
      role: 'identifier',
      kind: best.kind,
      confidence: best.ratio >= 0.95 ? 'HIGH' : 'MEDIUM',
      evidence: `${pct(best.ratio)}が ${best.kind} の形式に一致（${n}件、異なる値${distinct}件${missNote}）`,
      samples,
    };
  }

  // 2. Numbers, including censored values such as "<10".
  let numeric = 0;
  let censored = 0;
  let integers = 0;
  for (const v of values) {
    if (NUMERIC.test(v) && Number.isFinite(Number(v))) {
      numeric++;
      if (INTEGER.test(v)) integers++;
    } else if (CENSORED.test(v)) {
      censored++;
    }
  }
  const numRatio = (numeric + censored) / n;

  // 2a. Integer-only columns with an identifier name hint.
  if (integers === n) {
    for (const { kind, hint } of NUMERIC_ID_HINTS) {
      if (hint.test(name)) {
        return {
          ...base,
          role: 'identifier',
          kind,
          confidence: 'MEDIUM',
          evidence: `すべて整数で、列名が ${kind} を示す（${n}件、異なる値${distinct}件${missNote}）`,
          samples,
        };
      }
    }
  }

  // 2b. Integer-only columns named as replicate, plate, well or batch numbers.
  if (integers === n && CATEGORICAL_HINT.test(name) && !MEASUREMENT_HINT.test(name)) {
    return {
      ...base,
      role: 'categorical',
      confidence: 'MEDIUM',
      evidence: `すべて整数で、列名が反復・プレートなどの番号を示す（異なる値${distinct}件、${n}件中${missNote}）`,
      samples,
    };
  }

  if (numRatio >= 0.8) {
    const cens = censored > 0 ? `、うち不等号つき${censored}件` : '';
    const hinted = MEASUREMENT_HINT.test(name);
    return {
      ...base,
      role: 'measurement',
      confidence: numRatio >= 0.95 || hinted ? 'HIGH' : 'MEDIUM',
      evidence: `${pct(numRatio)}が数値${cens}（${n}件${missNote}）${hinted ? '、列名も測定値を示す' : ''}`,
      samples: [],
    };
  }

  // 3. Names to resolve (gene symbols, compound names), by column-name hint.
  for (const { kind, hint } of NAME_HINTS) {
    if (!hint.test(name)) continue;
    if (kind === 'gene_symbol') {
      let sym = 0;
      for (const v of values) if (SYMBOL_LIKE.test(v)) sym++;
      if (sym / n >= 0.8) {
        return {
          ...base,
          role: 'name',
          kind,
          confidence: sym / n >= 0.95 ? 'HIGH' : 'MEDIUM',
          evidence: `列名が遺伝子記号を示し、${pct(sym / n)}が記号の形（${n}件、異なる値${distinct}件${missNote}）`,
          samples,
        };
      }
    } else {
      return {
        ...base,
        role: 'name',
        kind,
        confidence: 'MEDIUM',
        evidence: `列名が化合物名を示す（${n}件、異なる値${distinct}件${missNote}）`,
        samples,
      };
    }
  }

  // 4. Categorical: few distinct values.
  const dRatio = distinct / n;
  if (dRatio <= 0.5 && distinct <= 50) {
    return {
      ...base,
      role: 'categorical',
      confidence: distinct <= 8 ? 'HIGH' : 'MEDIUM',
      evidence: `異なる値${distinct}件（${n}件中${missNote}）`,
      samples,
    };
  }

  return {
    ...base,
    role: 'opaque',
    confidence: 'LOW',
    evidence: `判定できず（${n}件、異なる値${distinct}件${missNote}）`,
    samples,
  };
}

export const ROLE_LABEL_JA: Record<ColumnRole, string> = {
  identifier: '識別子',
  name: '名称',
  measurement: '測定値',
  categorical: '分類',
  opaque: 'その他',
  unknown: '不明',
};

export const KIND_LABEL_JA: Record<ColumnKind, string> = {
  uniprot: 'UniProt',
  chembl: 'ChEMBL',
  ensembl_gene: 'Ensembl 遺伝子',
  hgnc_id: 'HGNC ID',
  ncbigene: 'NCBI Gene',
  pubchem_cid: 'PubChem CID',
  dbsnp: 'dbSNP',
  grch38_variant: '変異（GRCh38）',
  gene_symbol: '遺伝子記号',
  compound_name: '化合物名',
  nucleotide_accession: '塩基配列のアクセッション',
  protein_accession: 'タンパク質のアクセッション',
  pdb: 'PDB ID',
};
