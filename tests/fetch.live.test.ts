// Live check of the fetch layer against RDF Portal. Opt-in: TOGOBRIDGE_LIVE=1 npm test
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpClient } from '../src/fetch/http.js';
import { runSparqlStep } from '../src/fetch/sparql.js';
import { DEFAULT_ALLOWED_ENDPOINTS } from '../src/settings.js';
import type { Bundle } from '../src/recipes/types.js';

const live = process.env['TOGOBRIDGE_LIVE'] === '1';

describe.skipIf(!live)('fetch layer (live)', () => {
  it('runs uniprot_go_terms over its test items', { timeout: 180_000 }, async () => {
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const recipe = bundle.recipes.find((r) => r.id === 'uniprot_go_terms')!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runSparqlStep({ recipe, stepIndex: 0, items: recipe.test_items, storeRoot: root, client });
    expect(res.state).toBe('done');
    for (const it of recipe.test_items) expect(res.results.get(it)?.length ?? 0).toBeGreaterThan(0);
    expect(res.unmatched_rows).toBe(0);
  });
});

describe.skipIf(!live)('TogoID and HGNC (live)', () => {
  it('resolves gene symbols: TogoID for approved, HGNC for previous and alias symbols', { timeout: 120_000 }, async () => {
    const { resolveGeneSymbolOp, convertOp } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const op = resolveGeneSymbolOp();
    const res = await runOperation({ op, steps: planSteps(op, {}), items: ['EGFR', 'ERBB', 'p53'], storeRoot: root, client });
    expect(res.state).toBe('done');
    expect(res.results.get('EGFR')?.[0]?.['id']).toBe('HGNC:3236');
    expect(res.results.get('ERBB')?.[0]).toMatchObject({ id: 'HGNC:3236', symbol: 'EGFR' });
    expect(res.results.get('p53')?.[0]).toMatchObject({ id: 'HGNC:11998', symbol: 'TP53' });

    const conv = convertOp('hgnc_id', 'uniprot')!;
    const r2 = await runOperation({ op: conv, steps: planSteps(conv, {}), items: ['HGNC:3236'], storeRoot: root, client });
    expect(r2.results.get('HGNC:3236')?.map((x) => x['id'])).toContain('P00533');

    // Bare CIDs, no leading '/' (togoid-config#414, fixed 2026-12-02).
    const pc = convertOp('chembl', 'pubchem_cid')!;
    const r3 = await runOperation({ op: pc, steps: planSteps(pc, {}), items: ['CHEMBL25'], storeRoot: root, client });
    expect(r3.results.get('CHEMBL25')?.map((x) => x['id'])).toEqual(['2244']);
  });
});

describe.skipIf(!live)('compound names (live, ChEMBL on RDF Portal)', () => {
  it('resolves names exactly and case-insensitively; keeps every match', { timeout: 120_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('resolve:compound_name', 'compound_name', bundle)!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const items = ['Gleevec', 'gleevec', '5-FU', 'Acetylsalicylic acid', 'notacompoundxyz'];
    const res = await runOperation({ op, steps: planSteps(op, {}), items, storeRoot: root, client });
    expect(res.state).toBe('done');
    const ids = (n: string) => (res.results.get(n) ?? []).map((r) => r['chembl_id']).sort();
    expect(ids('Gleevec')).toEqual(['CHEMBL1642', 'CHEMBL941']);
    expect(ids('gleevec')).toEqual(ids('Gleevec'));
    expect(ids('5-FU')).toContain('CHEMBL185');
    expect(ids('Acetylsalicylic acid')).toContain('CHEMBL25');
    expect(ids('notacompoundxyz')).toEqual([]);
  });
});

describe.skipIf(!live)('IC50 against a target (live, ChEMBL on RDF Portal)', () => {
  it('runs chembl_ic50_by_target for ADRB2 with the target as a parameter', { timeout: 120_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const { aggregateRows } = await import('../src/join/aggregate.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('recipe:chembl_ic50_by_target', 'chembl', bundle)!;
    if (op.output.mode !== 'aggregate') throw new Error('aggregate');
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    // Atenolol and propranolol (ADRB2 ligands), and caffeine.
    const res = await runOperation({ op, steps: planSteps(op, { target: 'CHEMBL210' }), items: ['CHEMBL24', 'CHEMBL27', 'CHEMBL113'], storeRoot: root, client });
    expect(res.state).toBe('done');
    const rec = aggregateRows({ output: op.output }, res.results.get('CHEMBL24')!);
    expect(rec['n']).toBeGreaterThan(0);
    expect(rec['ic50_nM_median']).toBeGreaterThan(0);
    expect(res.results.size).toBe(3);
  });
});

describe.skipIf(!live)('variants (live, TogoVar SPARQL and REST)', () => {
  it('runs togovar_jp_frequency_clinical: ClinVar significance and Japanese frequencies', { timeout: 120_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const { aggregateRows } = await import('../src/join/aggregate.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('recipe:togovar_jp_frequency_clinical', 'grch38_variant', bundle)!;
    if (op.output.mode !== 'aggregate') throw new Error('aggregate');
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    // GJB2 c.235delC (deletion, VCF form), the same in another notation, and
    // an ALDH2 intron variant with frequencies but no ClinVar record.
    const items = ['13-20189346-AG-A', 'chr13:20189346:AG>A', '12-111766887-A-T'];
    const res = await runOperation({ op, steps: planSteps(op, {}), items, storeRoot: root, client });
    // On failure, say how each batch ended (the TogoVar endpoint sits behind Cloudflare).
    expect(res.state, JSON.stringify(res.steps.flatMap((s) => s.batches).map((b) => [b.status, b.error_kind, b.http_status, b.attempts]))).toBe('done');
    const del = aggregateRows({ output: op.output }, res.results.get('chr13:20189346:AG>A')!);
    expect(String(del['clinvar_significance'])).toMatch(/athogenic/);
    expect(del['tommo_af']).toBeGreaterThan(0);
    expect(del['dbsnp']).toBe('rs80338943');
    const intron = aggregateRows({ output: op.output }, res.results.get('12-111766887-A-T')!);
    expect(intron['n']).toBe(0);
    // Its one row comes from the REST step (gnomAD exomes only, 2026-12-02).
    expect(res.results.get('12-111766887-A-T')).toHaveLength(1);
    expect(res.results.get('12-111766887-A-T')![0]!['gnomad_exomes_af']).toBeDefined();
  });
});

describe.skipIf(!live)('rsIDs (live, TogoVar SPARQL)', () => {
  it('resolves rsIDs to GRCh38 variants, both alleles of a multi-allelic site', { timeout: 120_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const { applyTransform } = await import('../src/join/aggregate.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('resolve:rsid', 'dbsnp', bundle)!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runOperation({ op, steps: planSteps(op, {}), items: ['RS80338943', 'rs334'], storeRoot: root, client });
    expect(res.state, JSON.stringify(res.steps.flatMap((s) => s.batches).map((b) => [b.status, b.error_kind, b.http_status, b.attempts]))).toBe('done');
    const v = (it: string) => [...new Set(res.results.get(it)!.map((r) => applyTransform('hco_variant', r['variant']!)))].sort();
    expect(v('RS80338943')).toEqual(['13-20189346-AG-A']);
    expect(v('rs334')).toEqual(['11-5227002-T-A', '11-5227002-T-G']);
  });
});

describe.skipIf(!live)('Reactome pathways (live, RDF Portal)', () => {
  it('runs uniprot_reactome_pathways: direct pathways keyed on stId', { timeout: 180_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('recipe:uniprot_reactome_pathways', 'uniprot', bundle)!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runOperation({ op, steps: planSteps(op, {}), items: ['O75116', 'P04637'], storeRoot: root, client });
    expect(res.state, JSON.stringify(res.steps.flatMap((s) => s.batches).map((b) => [b.status, b.error_kind, b.http_status, b.attempts]))).toBe('done');
    // ROCK2: 11 pathways that hold its reactions directly (TogoMCP v2.36.0, 2026-12-03).
    const rock2 = new Set(res.results.get('O75116')!.map((r) => r['stId']));
    expect(rock2.size).toBe(11);
    expect(rock2).toContain('R-HSA-5627117');
    expect(rock2).not.toContain('R-HSA-162582'); // the top-level "Signal Transduction" ancestor
    expect(res.results.get('P04637')!.length).toBeGreaterThan(0);
  });
});

describe.skipIf(!live)('ClinVar P/LP variants of a gene (live, TogoVar REST)', () => {
  it('counts BRCA2\'s P/LP variants and fetches only those with a frequency; ALDH2 has rs671 with Japanese frequencies', { timeout: 300_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const { GENE_TOTAL_FIELD } = await import('../src/fetch/togovar.js');
    const op = findOperation('function:togovar_gene_clinical', 'hgnc_id', { recipes: [] } as unknown as Bundle)!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runOperation({ op, steps: planSteps(op, {}), items: ['HGNC:1101', 'HGNC:404'], storeRoot: root, client });
    expect(res.state, JSON.stringify(res.steps.flatMap((s) => s.batches).map((b) => [b.status, b.error_kind, b.http_status, b.attempts]))).toBe('done');
    // BRCA2 on 2026-12-22: 5,661 ClinVar P/LP variants, 264 with a Japanese or gnomAD frequency.
    const brca2 = res.results.get('HGNC:1101')!;
    expect(Number(brca2[0]![GENE_TOTAL_FIELD])).toBeGreaterThan(5000);
    const variants = brca2.slice(1);
    expect(variants.length).toBeGreaterThan(200);
    expect(variants.length).toBeLessThan(1000);
    expect(variants.every((r) => r['jp_n_panels'] !== undefined || r['gnomad_genomes_af'] !== undefined)).toBe(true);
    expect(variants.some((r) => r['capped'])).toBe(false);
    expect(variants.filter((r) => r['tommo_af']).length).toBeGreaterThan(50);
    const rs671 = res.results.get('HGNC:404')!.find((r) => r['variant'] === '12-111803962-G-A')!;
    expect(rs671['clinvar_significance']).toContain('P');
    expect(Number(rs671['jp_n_panels'])).toBeGreaterThanOrEqual(5);
    expect(Number(rs671['jp_min_gnomad_ratio'])).toBeGreaterThan(10);
  });
});

describe.skipIf(!live)('BLAST hits (live, DDBJ on RDF Portal and TogoID)', () => {
  const subjects = (f: string) =>
    readFileSync(join('examples', 'blast_hits', f), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.split('\t')[1]!);

  it('runs insdc_entry over all 100 blastn hits in batches; the RefSeq self-hit is not sent', { timeout: 180_000 }, async () => {
    const { findOperation } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const { partitionItems } = await import('../src/recipes/bind.js');
    const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
    const op = findOperation('recipe:insdc_entry', 'nucleotide_accession', bundle)!;
    const { ok, rejected } = partitionItems(subjects('4C1ZDRK0016-Alignment.txt'), op.input.pattern);
    expect(rejected).toEqual(['NC_001781.1']);
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const res = await runOperation({ op, steps: planSteps(op, {}), items: ok, storeRoot: root, client });
    expect(res.state).toBe('done');
    expect(res.steps[0]!.batches.map((b) => b.items.length)).toEqual([25, 25, 25, 24]);
    const found = ok.filter((it) => (res.results.get(it)?.length ?? 0) > 0);
    // 98 or 99 of 99 on 2026-12-16 (PQ591399.1 missing in one run, present later).
    expect(found.length).toBeGreaterThanOrEqual(95);
    expect(res.results.get('KU316102.1')?.[0]?.['organism']).toMatch(/respiratory syncytial virus/i);
  });

  it('converts protein accessions to UniProt by form; versions are accepted', { timeout: 120_000 }, async () => {
    const { convertOp } = await import('../src/ops/registry.js');
    const { planSteps, runOperation } = await import('../src/ops/execute.js');
    const op = convertOp('protein_accession', 'uniprot')!;
    const root = mkdtempSync(join(tmpdir(), 'togobridge-live-'));
    const client = new HttpClient({ allowedHosts: DEFAULT_ALLOWED_ENDPOINTS });
    const items = ['NP_049621.1', 'YP_010100662.1', 'WP_229511141.1'];
    const res = await runOperation({ op, steps: planSteps(op, {}), items, storeRoot: root, client });
    expect(res.results.get('NP_049621.1')?.map((x) => x['id'])).toEqual(['P09176']);
    expect(res.results.get('YP_010100662.1')?.map((x) => x['id'])).toEqual(['A0A3T0IM76']);
    expect(res.results.get('WP_229511141.1')).toEqual([]);

    const pdb = convertOp('uniprot', 'pdb')!;
    const r2 = await runOperation({ op: pdb, steps: planSteps(pdb, {}), items: ['P09176'], storeRoot: root, client });
    expect(r2.results.get('P09176')?.map((x) => x['id'])).toContain('8YO3');
  });
});
