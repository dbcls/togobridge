import { describe, expect, it } from 'vitest';
import { classifyColumn } from '../src/table/classify.js';

const rep = (vals: string[], n = 20) => Array.from({ length: n }, (_, i) => vals[i % vals.length]!);

describe('classifyColumn', () => {
  it('recognises UniProt and ChEMBL identifiers', () => {
    expect(classifyColumn('protein', rep(['P00533', 'P04637', 'Q9Y2K2-5', 'O75116']))).toMatchObject({ role: 'identifier', kind: 'uniprot' });
    expect(classifyColumn('id', rep(['CHEMBL941', 'CHEMBL553']))).toMatchObject({ role: 'identifier', kind: 'chembl' });
  });

  it('treats censored and missing values as measurements and keeps no samples', () => {
    const c = classifyColumn('IC50_nM', ['12.5', '<10', '>1000', 'n.d.', '220', '33', 'NA', '1.2e3']);
    expect(c.role).toBe('measurement');
    expect(c.samples).toEqual([]);
    expect(c.evidence).toContain('不等号つき2件');
  });

  it('needs a column-name hint for integer identifiers', () => {
    expect(classifyColumn('Entrez Gene ID', rep(['1956', '7157', '5594']))).toMatchObject({ role: 'identifier', kind: 'ncbigene' });
    expect(classifyColumn('PubChem CID', rep(['2244', '3672']))).toMatchObject({ role: 'identifier', kind: 'pubchem_cid' });
    expect(classifyColumn('dose', rep(['1', '2', '3'])).role).toBe('measurement');
  });

  it('treats integer replicate, plate, well and batch numbers as categories', () => {
    for (const name of ['replicate', 'Rep', 'plate_id', 'Plate No', 'well', 'batch', '反復']) {
      expect(classifyColumn(name, rep(['1', '2', '3'])).role, name).toBe('categorical');
    }
    // Not integers, or named as a measurement: still measurements.
    expect(classifyColumn('replicate', rep(['1.5', '2.25'])).role).toBe('measurement');
    expect(classifyColumn('plate_count', rep(['1', '2', '3'])).role).toBe('measurement');
  });

  it('recognises gene symbols and compound names by column name', () => {
    expect(classifyColumn('gene_symbol', rep(['EGFR', 'TP53', 'C9orf72', 'HLA-A']))).toMatchObject({ role: 'name', kind: 'gene_symbol' });
    expect(classifyColumn('Compound name', rep(['imatinib', 'gefitinib mesylate']))).toMatchObject({ role: 'name', kind: 'compound_name' });
  });

  it('recognises variants', () => {
    expect(classifyColumn('variant', rep(['rs671', 'rs1801133']))).toMatchObject({ role: 'identifier', kind: 'dbsnp' });
    expect(classifyColumn('variant', rep(['12-111803962-G-A', 'chr7:117480132:C:T']))).toMatchObject({ role: 'identifier', kind: 'grch38_variant' });
  });

  it('never puts a cell value into the evidence', () => {
    const vals = ['ZQX-SECRET-1', 'ZQX-SECRET-2', 'ZQX-SECRET-3', 'plate A'];
    for (const name of ['compound', 'label', 'plate', 'gene']) {
      const c = classifyColumn(name, rep(vals));
      for (const v of vals) expect(c.evidence).not.toContain(v);
    }
  });
});
