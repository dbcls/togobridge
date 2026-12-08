import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { registerAllTools } from '../src/tools/index.js';
import { openTable } from '../src/table/open.js';
import { readManifest, writeManifest } from '../src/table/manifest.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { withoutPlanIds } from './leak.js';
import { aggColumns, aggregateRows, STEP_FIELD, type HasOutput } from '../src/join/aggregate.js';
import { BindError, bindItems, bindValues, fullMatch, GRCH38_VARIANT_PATTERN, normalizeItem, parseVariant, valuesItems } from '../src/recipes/bind.js';
import { resolveRecipe, RecipeError, type MieSource } from '../src/recipes/build.js';
import { frequencyQuery, frequencyRow, JAPANESE_PANELS, TOGOVAR_API } from '../src/fetch/togovar.js';
import { mergeSteps } from '../src/ops/execute.js';
import { findOperation } from '../src/ops/registry.js';
import type { Bundle, RecipeSource } from '../src/recipes/types.js';

const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
const recipe = bundle.recipes.find((r) => r.id === 'togovar_jp_frequency_clinical')!;

describe('GRCh38 variants as items', () => {
  it('normalizes the common notations to the hco local ID', () => {
    const n = (s: string) => normalizeItem('grch38_variant', s);
    expect(n('12-111803962-G-A')).toBe('12/GRCh38#111803962-G-A');
    expect(n('chr12:111803962:G>A')).toBe('12/GRCh38#111803962-G-A');
    expect(n('Chr12_111803962_g_a')).toBe('12/GRCh38#111803962-G-A');
    expect(n('13:20189346:AG/A')).toBe('13/GRCh38#20189346-AG-A');
    expect(n('chrM-73-A-G')).toBe('MT/GRCh38#73-A-G');
    expect(n('x-100-A-G')).toBe('X/GRCh38#100-A-G');
    expect(n('12/GRCh38#111803962-G-A')).toBe('12/GRCh38#111803962-G-A');
    expect(parseVariant('rs671')).toBeUndefined();
  });

  it('the recipe pattern accepts those forms and refuses other notations', () => {
    expect(recipe.input.pattern).toBe(GRCH38_VARIANT_PATTERN);
    for (const ok of ['12-111803962-G-A', 'chr12:111803962:G>A', '13_20189346_AG_A', 'chrX-100-A-G', '12/GRCh38#111803962-G-A']) {
      expect(fullMatch(GRCH38_VARIANT_PATTERN, ok)).toBe(true);
      expect(parseVariant(ok)).toBeDefined();
    }
    // rsID, HGVS, '-' for an empty allele, position 0, chromosome 23, a quote.
    for (const bad of ['rs671', '12:g.111803962G>A', '13-20189347-G--', '12-0-G-A', '23-100-A-G', '12-1-G-A"', 'NC_000012.12:111803962']) {
      expect(fullMatch(GRCH38_VARIANT_PATTERN, bad)).toBe(false);
    }
  });

  it("keeps a '#' inside an IRI when reading VALUES items (it is not a comment)", () => {
    const q = 'SELECT ?v WHERE {\n  VALUES ?v { <http://identifiers.org/hco/12/GRCh38#111803962-G-A> # rs671\n  }\n}';
    expect(valuesItems(q, 'v')).toEqual(['<http://identifiers.org/hco/12/GRCh38#111803962-G-A>']);
  });

  it('never writes an item that would leave its term, whatever the pattern allows', () => {
    const q = 'SELECT ?v WHERE { VALUES ?v { <http://x/1> } }';
    expect(() => bindValues(q, 'v', '<http://x/{item}>', ['13:1:C>T'], '.+')).toThrow(BindError);
    expect(() => bindValues(q, 'v', '<http://x/{item}>', ['a b'], '.+')).toThrow(BindError);
    expect(() => bindValues(q, 'v', '"{item}"', ['a"b'], '.+')).toThrow(BindError);
    expect(bindValues(q, 'v', '<http://identifiers.org/hco/{item}>', ['13/GRCh38#1-C-T'], '.+')).toContain('<http://identifiers.org/hco/13/GRCh38#1-C-T>');
  });

    it('binds a batch as variant IRIs, one per distinct variant', () => {
    const s = recipe.steps[0]!;
    if (s.type !== 'sparql') throw new Error('expected sparql');
    const q = bindItems(s.query, s.bind, ['chr13:20189346:AG>A', '13-20189346-AG-A', '12-111803962-G-A'], recipe.input.pattern);
    expect(valuesItems(q, 'variant')).toEqual(['<http://identifiers.org/hco/13/GRCh38#20189346-AG-A>', '<http://identifiers.org/hco/12/GRCh38#111803962-G-A>']);
    expect(q).toContain('GRAPH <http://togovar.org/clinvar>');
  });
});

describe('togovar_frequency request and rows', () => {
  it('sends one exact-variant clause per item; a single item is not wrapped in or', () => {
    expect(frequencyQuery(['12/GRCh38#111803962-G-A'])).toEqual({
      limit: 1000,
      query: { variant: { chromosome: '12', position: 111803962, reference: 'G', alternate: 'A' } },
    });
    const q = frequencyQuery(['12/GRCh38#111803962-G-A', '13/GRCh38#20189346-AG-A']) as { query: { or: unknown[] } };
    expect(q.query.or).toHaveLength(2);
    expect(q.query.or[1]).toEqual({ variant: { chromosome: '13', position: 20189346, reference: 'AG', alternate: 'A' } });
  });

  it('flattens frequencies per panel, with dbSNP IDs', () => {
    const row = frequencyRow({
      id: 'tgv47264307',
      external_links: { dbsnp: [{ title: 'rs671' }] },
      frequencies: [
        { source: 'tommo', af: 0.193059, ac: 1, an: 2, filter: ['PASS'] },
        { source: 'jga_wgs.jgad000758', af: 0.247 },
        { source: 'gnomad_genomes', af: 'x' },
      ],
    });
    expect(row).toEqual({
      tgv_id: 'tgv47264307',
      rs: 'rs671',
      tommo_af: '0.193059',
      tommo_ac: '1',
      tommo_an: '2',
      tommo_filter: 'PASS',
      jga_wgs_jgad000758_af: '0.247',
      // jga_wgs* is not a Japanese panel here (it repeats BBJ); no gnomAD → no ratio.
      jp_n_panels: '1',
      jp_min_af: '0.193059',
      jp_max_af: '0.193059',
    });
  });

  it('summarizes the Japanese panels (not JoGo, not jga_wgs*) against gnomAD genomes, without a threshold', () => {
    // rs671 as returned on 2026-12-07.
    const row = frequencyRow({
      frequencies: [
        { source: 'gem_j_wga', af: 0.236 },
        { source: 'gnomad_genomes', af: 0.00783971 },
        { source: 'jga_snp', af: 0.24602 },
        { source: 'jga_wes', af: 0.208 },
        { source: 'jga_wgs.jgad000758', af: 0.247 },
        { source: 'bbj1k', af: 0.247 },
        { source: 'jga_wgs.jgad000868', af: 0.317 },
        { source: 'bbj2k', af: 0.317 },
        { source: 'jga_wgs', af: 0.2907 },
        { source: 'jogo', af: 0.0731 },
        { source: 'ncbn', af: 0.207922 },
        { source: 'tommo', af: 0.193059 },
      ],
    });
    expect(JAPANESE_PANELS).not.toContain('jogo');
    expect([row['jp_n_panels'], row['jp_min_af'], row['jp_max_af']]).toEqual(['7', '0.193059', '0.317']);
    expect([row['jp_min_gnomad_ratio'], row['jp_max_gnomad_ratio']]).toEqual(['24.63', '40.44']);
    // gnomAD frequency 0 or missing: no ratio; no Japanese panel: no summary.
    expect(frequencyRow({ frequencies: [{ source: 'tommo', af: 0.01 }, { source: 'gnomad_genomes', af: 0 }] })).not.toHaveProperty('jp_min_gnomad_ratio');
    expect(frequencyRow({ frequencies: [{ source: 'jogo', af: 0.01 }, { source: 'gnomad_genomes', af: 0.001 }] })).toEqual({ jogo_af: '0.01', gnomad_genomes_af: '0.001' });
  });
});

describe('a recipe with a SPARQL step and a REST step', () => {
  it('is in the bundle with both steps; the REST step goes to the TogoVar API', () => {
    expect(recipe.steps.map((s) => s.type)).toEqual(['sparql', 'rest']);
    expect(recipe.steps[1]).toEqual({ type: 'rest', operation: 'togovar_frequency', endpoint: TOGOVAR_API, batch_size: 100 });
    const op = findOperation('recipe:togovar_jp_frequency_clinical', 'grch38_variant', bundle)!;
    expect(op.step_mode).toBe('all');
    expect(op.steps.map((s) => s.type)).toEqual(['sparql', 'togovar_frequency']);
  });

  it('merges every step for an item, tagging later steps; pending if any step is', () => {
    const s0 = new Map([['a', [{ x: '1' }]], ['b', []]]);
    const s1 = new Map([['a', [{ f: '0.1' }]], ['b', [{ f: '0.2' }]]]);
    expect(mergeSteps([s0, s1], 'a', 'all')).toEqual([{ x: '1' }, { f: '0.1', [STEP_FIELD]: '1' }]);
    expect(mergeSteps([s0, s1], 'b', 'all')).toEqual([{ f: '0.2', [STEP_FIELD]: '1' }]);
    expect(mergeSteps([s0, new Map()], 'a', 'all')).toBeUndefined();
    // The fallback rule is unchanged.
    expect(mergeSteps([s0, s1], 'b')).toEqual([{ f: '0.2' }]);
  });

  it('aggregates step 0 as declared and takes a later step from its row, as numbers where typed', () => {
    const r: HasOutput = {
      output: {
        aggregate: 'list',
        columns: [
          { var: 'sig', name: 'sig', transform: 'none' },
          { var: 'tommo_af', name: 'tommo_af', transform: 'none', step: 1, type: 'number' },
          { var: 'rs', name: 'dbsnp', transform: 'none', step: 1 },
        ],
      },
    };
    expect(aggColumns(r)).toEqual([
      { name: 'n', type: 'number' },
      { name: 'sig', type: 'text' },
      { name: 'tommo_af', type: 'number' },
      { name: 'dbsnp', type: 'text' },
    ]);
    const rows = [{ sig: 'Pathogenic' }, { sig: 'Benign' }, { tommo_af: '0.0074', rs: 'rs80338943', [STEP_FIELD]: '1' }];
    expect(aggregateRows(r, rows)).toEqual({ n: 2, sig: 'Benign; Pathogenic', tommo_af: 0.0074, dbsnp: 'rs80338943' });
    expect(aggregateRows(r, [{ rs: 'rs1', [STEP_FIELD]: '1' }])).toEqual({ n: 0, sig: null, tommo_af: null, dbsnp: 'rs1' });
  });
});

describe('build checks for REST steps and step columns', () => {
  const EX = 'PREFIX x: <http://x/>\nSELECT ?v ?s WHERE {\n  <http://identifiers.org/hco/1/GRCh38#100-A-G> x:p ?s .\n}';
  const src: MieSource = {
    mie: new Map([['togovar', `examples:\n  - id: ex\n    sparql: |\n${EX.split('\n').map((l) => `      ${l}`).join('\n')}\n    verified: {row_count: 1}\n`]]),
    byDb: new Map([['togovar', 'https://example.org/sparql']]),
    byName: new Map(),
  };
  const base = (): RecipeSource => ({
    recipe_spec: 1,
    id: 'tv_test',
    version: 1,
    title_ja: 't',
    input: { kind: 'grch38_variant', pattern: GRCH38_VARIANT_PATTERN },
    steps: [
      {
        type: 'sparql',
        source: { database: 'togovar', example: 'ex' },
        bind: {
          variable: 'v',
          anchor: '<http://identifiers.org/hco/1/GRCh38#100-A-G>',
          normalize: 'grch38_variant',
          term: '<http://identifiers.org/hco/{item}>',
          key_regex: 'http://identifiers\\.org/hco/(?<item>[0-9XYMT]+/GRCh38#[0-9]+-[ACGTN]+-[ACGTN]+)',
        },
      },
      { type: 'rest', operation: 'togovar_frequency' },
    ],
    output: {
      aggregate: 'list',
      columns: [
        { var: 's', name: 's' },
        { var: 'tommo_af', name: 'tommo_af', step: 1, type: 'number' },
      ],
    },
    test_items: ['1-100-A-G'],
  });

  it('builds: the anchor round-trips through the hco local ID; REST step defaults', () => {
    const r = resolveRecipe(base(), src);
    expect(r.steps[1]).toEqual({ type: 'rest', operation: 'togovar_frequency', endpoint: TOGOVAR_API, batch_size: 100 });
    expect(r.output.columns[1]).toEqual({ var: 'tommo_af', name: 'tommo_af', transform: 'none', step: 1, type: 'number' });
    const s = r.steps[0]!;
    if (s.type !== 'sparql') throw new Error('expected sparql');
    expect(s.query).toContain('VALUES ?v { <http://identifiers.org/hco/1/GRCh38#100-A-G> }');
  });

  it('refuses a REST field it does not have, a number column of step 0, a step without columns, a missing step, a bad batch', () => {
    const bad = (f: (r: RecipeSource) => void) => {
      const r = base();
      f(r);
      return () => resolveRecipe(r, src);
    };
    expect(bad((r) => (r.output.columns[1]!.var = 'frequency'))).toThrow(RecipeError);
    expect(bad((r) => (r.output.columns[0]!.type = 'number'))).toThrow(/later step/);
    expect(bad((r) => r.output.columns.splice(1, 1))).toThrow(/no output column/);
    expect(bad((r) => (r.output.columns[1]!.step = 2))).toThrow(/no step 2/);
    expect(bad((r) => ((r.steps[1] as { batch_size?: number }).batch_size = 5000))).toThrow(/batch_size/);
    expect(bad((r) => (r.input.kind = 'uniprot'))).toThrow(/grch38_variant/);
    expect(bad((r) => r.steps.reverse())).toThrow(/first step/);
  });
});

// ---------------------------------------------------------------- end to end (fake TogoVar)

// hco local ID → ClinVar rows [significance, gene] and REST frequencies
const CLINVAR: Record<string, Array<[string, string]>> = {
  '12/GRCh38#111803962-G-A': [['drug response', '217']],
  '13/GRCh38#20189346-AG-A': [
    ['Pathogenic', '2706'],
    ['Pathogenic', '2707'],
  ],
};
const FREQ: Record<string, { tommo?: number; gnomad_genomes?: number; rs?: string }> = {
  '12/GRCh38#111803962-G-A': { tommo: 0.193059, gnomad_genomes: 0.00784, rs: 'rs671' },
  '13/GRCh38#20189346-AG-A': { tommo: 0.007439, rs: 'rs80338943' },
  '1/GRCh38#55051215-G-GA': { tommo: 0.0123 },
};

let server: Server;
const sparqlQueries: string[] = [];
const restBodies: Array<{ limit: number; query: Record<string, unknown> }> = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-togovar-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-togovar-data-'));

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.startsWith('/api/search/variant')) {
        if (req.headers['accept'] !== 'application/json') {
          res.statusCode = 501;
          res.end('{}');
          return;
        }
        const b = JSON.parse(body) as { limit: number; query: Record<string, unknown> };
        restBodies.push(b);
        const clauses = ('or' in b.query ? b.query['or'] : [b.query]) as Array<{ variant: { chromosome: string; position: number; reference: string; alternate: string } }>;
        const rows = clauses.flatMap(({ variant: v }) => {
          const f = FREQ[`${v.chromosome}/GRCh38#${v.position}-${v.reference}-${v.alternate}`];
          if (!f) return [];
          return [
            {
              chromosome: v.chromosome,
              position: v.position,
              reference: v.reference,
              alternate: v.alternate,
              external_links: f.rs ? { dbsnp: [{ title: f.rs }] } : {},
              frequencies: [
                ...(f.tommo !== undefined ? [{ source: 'tommo', af: f.tommo }] : []),
                ...(f.gnomad_genomes !== undefined ? [{ source: 'gnomad_genomes', af: f.gnomad_genomes }] : []),
              ],
            },
          ];
        });
        res.end(JSON.stringify({ scroll: {}, data: rows }));
        return;
      }
      const q = new URLSearchParams(body).get('query') ?? '';
      sparqlQueries.push(q);
      const vars = [...(/VALUES \?variant \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/<http:\/\/identifiers\.org\/hco\/([^>]+)>/g)].map((m) => m[1]!);
      const bindings = vars.flatMap((v) =>
        (CLINVAR[v] ?? []).map(([sig, gene]) => ({
          variant: { type: 'uri', value: `http://identifiers.org/hco/${v}` },
          significance: { type: 'literal', value: sig },
          gene: { type: 'uri', value: `http://ncbi.nlm.nih.gov/gene/${gene}` },
          reviewStatus: { type: 'literal', value: 'reviewed by expert panel' },
          variationId: { type: 'literal', value: '18390' },
        })),
      );
      res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `togovar=http://127.0.0.1:${port}/sparql,togovar_api=http://127.0.0.1:${port}/api/search/variant`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  writeFileSync(
    join(data, 'vars.csv'),
    ['variant,score', '12-111803962-G-A,1', 'chr13:20189346:AG>A,2', '13_20189346_AG_A,3', '1-55051215-G-GA,4', '2-1000-A-T,5', 'rs671,6'].join('\n') + '\n',
  );
  await openTable(join(data, 'vars.csv'));
  const m = (await readManifest('vars'))!;
  for (const c of m.columns) {
    if (c.name === 'variant') {
      c.role = 'identifier';
      c.kind = 'grch38_variant';
    } else c.role = 'measurement';
  }
  m.confirmed = true;
  await writeManifest(m);
});

afterAll(async () => {
  delete process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'];
  await new Promise<void>((r) => server.close(() => r()));
});

async function connect(): Promise<Client> {
  const s = new McpServer({ name: 't', version: '0' });
  registerAllTools(s);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const c = new Client({ name: 't', version: '0' });
  await c.connect(b);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
  return { text: r.content.map((x) => x.text ?? '').join('\n'), isError: r.isError === true };
}

function assertNoValues(text: string): void {
  for (const v of ['111803962', '20189346', '55051215', 'rs671', 'rs80338943', 'Pathogenic', 'drug response', '0.19', 'GRCh38#']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('variants → ClinVar significance (SPARQL) and frequencies (REST)', () => {
  it('plans both destinations and counts the batches of both steps', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'vars', column: 'variant', step: 'recipe:togovar_jp_frequency_clinical' });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    // 5 values match (one rsID does not); one batch per step.
    expect(r.text).toContain('送る項目 5件（2回に分けて送信）、形式が合わず送らない 1件');
    expect(sparqlQueries).toHaveLength(0);
  });

  it('sends every variant to both steps, once per distinct variant', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'vars', column: 'variant', step: 'recipe:togovar_jp_frequency_clinical', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(sparqlQueries).toHaveLength(1);
    expect(restBodies).toHaveLength(1);
    // Two spellings of one deletion are sent once.
    expect(valuesItems(sparqlQueries[0]!, 'variant')).toHaveLength(4);
    expect((restBodies[0]!.query['or'] as unknown[]).length).toBe(4);
    // ALDH2 and GJB2 (ClinVar), the insertion (frequency only); 2-1000-A-T has neither.
    expect(r.text).toContain('結果あり 4件');
    expect(r.text).toContain('結果なし 1件');
  });

  it('exports significance, frequencies as numbers, and the status of each row', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'vars' });
    assertNoValues(r.text);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const rows: unknown[][] = [];
    wb.getWorksheet('結果')!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
    const h = rows[0] as string[];
    const col = (n: string) => h.indexOf(n);
    const row = (v: string) => rows.find((x) => x[0] === v)!;
    expect(row('12-111803962-G-A')[col('clinvar_significance')]).toBe('drug response');
    expect(row('12-111803962-G-A')[col('tommo_af')]).toBe(0.193059);
    expect(row('12-111803962-G-A')[col('gnomad_genomes_af')]).toBe(0.00784);
    expect(row('12-111803962-G-A')[col('dbsnp')]).toBe('rs671');
    for (const v of ['chr13:20189346:AG>A', '13_20189346_AG_A']) {
      expect(row(v)[col('clinvar_ncbigene')]).toBe('2706; 2707');
      expect(row(v)[col('togovar_jp_frequency_clinical_n')]).toBe(2);
      expect(row(v)[col('tommo_af')]).toBe(0.007439);
    }
    // Frequency only: found, no ClinVar record.
    expect(row('1-55051215-G-GA')[col('togovar_jp_frequency_clinical_status')]).toBe('あり');
    expect(row('1-55051215-G-GA')[col('togovar_jp_frequency_clinical_n')]).toBe(0);
    expect(row('1-55051215-G-GA')[col('tommo_af')]).toBe(0.0123);
    expect(row('2-1000-A-T')[col('togovar_jp_frequency_clinical_status')]).toBe('なし');
    expect(row('rs671')[col('togovar_jp_frequency_clinical_status')]).toBe('形式不一致');
    expect(rows).toHaveLength(7);
  });
});
