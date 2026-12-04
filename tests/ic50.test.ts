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
import { aggColumns, aggregateRows, type HasOutput } from '../src/join/aggregate.js';
import { bindItems, valuesItems } from '../src/recipes/bind.js';
import { introduceValues, resolveRecipe, RecipeError, type MieSource } from '../src/recipes/build.js';
import { paramQuery } from '../src/fetch/sparql.js';
import type { Bundle, RecipeSource } from '../src/recipes/types.js';

const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
const recipe = bundle.recipes.find((r) => r.id === 'chembl_ic50_by_target')!;
const step = recipe.steps[0]!;
if (step.type !== 'sparql') throw new Error('expected a SPARQL step');

// ---------------------------------------------------------------- units

describe('numeric_summary with a unit', () => {
  const out: HasOutput = {
    output: {
      aggregate: 'numeric_summary',
      unit: { var: 'u', value: 'nM' },
      columns: [
        { var: 'v', name: 'ic50_nM', transform: 'none' },
        { var: 'label', name: 'label', transform: 'none' },
      ],
    },
  };

  it('adds a count of values in other units', () => {
    expect(aggColumns(out).map((c) => c.name)).toEqual(['n', 'ic50_nM_median', 'ic50_nM_q25', 'ic50_nM_q75', 'ic50_nM_n_other_units', 'label']);
  });

  it('uses only values in the unit; others are counted, not converted; a missing value is not 0', () => {
    const rec = aggregateRows(out, [
      { v: '10', u: 'nM', label: 'X' },
      { v: '30', u: 'nM', label: 'X' },
      { v: '20', u: 'nM', label: 'X' },
      { v: '0.5', u: 'ug.mL-1', label: 'X' },
      { label: 'X' }, // an IC50 record without a value ("inactive")
      { v: '', u: 'nM', label: 'X' },
    ]);
    expect(rec).toEqual({ n: 3, ic50_nM_median: 20, ic50_nM_q25: 15, ic50_nM_q75: 25, ic50_nM_n_other_units: 1, label: 'X' });
  });

  it('only other units: no statistics, the count says why', () => {
    expect(aggregateRows(out, [{ v: '1', u: 'uM' }])).toMatchObject({ n: 0, ic50_nM_median: null, ic50_nM_n_other_units: 1 });
  });
});

describe('introduce: a VALUES block for a variable the example leaves open', () => {
  const EX = `PREFIX cco: <http://rdf.ebi.ac.uk/terms/chembl#>
SELECT ?moleculeLabel ?value ?units
WHERE {
  VALUES ?target { <http://rdf.ebi.ac.uk/resource/chembl/target/CHEMBL210> }
  ?activity cco:hasMolecule ?molecule ; cco:hasAssay/cco:hasTarget ?target .
  ?molecule rdfs:label ?moleculeLabel .
  OPTIONAL { ?activity cco:standardValue ?value }
  OPTIONAL { ?activity cco:standardUnits ?units }
}
LIMIT 50`;

  it('adds an empty VALUES block and selects the variable', () => {
    const q = introduceValues(EX, 'molecule');
    expect(q).toContain('SELECT ?molecule ?moleculeLabel');
    expect(valuesItems(q, 'molecule')).toEqual([]);
    expect(valuesItems(q, 'target')).toHaveLength(1);
  });

  it('refuses a variable that is absent (a longer name does not count), already listed, or an aggregate', () => {
    expect(() => introduceValues(EX.replace(/\?molecule /g, '?m '), 'molecule')).toThrow(RecipeError);
    expect(() => introduceValues(EX, 'target')).toThrow(/already has a VALUES/);
    expect(() => introduceValues(`${EX.replace('LIMIT 50', '')} GROUP BY ?units`, 'molecule')).toThrow(/aggregate/);
  });

  const src: MieSource = {
    mie: new Map([['chembl', `examples:\n  - id: ex\n    sparql: |\n${EX.split('\n').map((l) => `      ${l}`).join('\n')}\n    verified: {min_rows: 50}\n`]]),
    byDb: new Map([['chembl', 'https://example.org/sparql']]),
    byName: new Map(),
  };
  const source = (over: Partial<RecipeSource> = {}): RecipeSource => ({
    recipe_spec: 1,
    id: 'ic50',
    version: 1,
    title_ja: 't',
    input: { kind: 'chembl', pattern: 'CHEMBL[0-9]{1,9}' },
    params: [{ name: 'target', label_ja: '標的', pattern: 'CHEMBL[0-9]{1,9}', bind: { variable: 'target', term: '<http://rdf.ebi.ac.uk/resource/chembl/target/{item}>' } }],
    steps: [
      {
        type: 'sparql',
        source: { database: 'chembl', example: 'ex' },
        bind: { variable: 'molecule', introduce: true, term: '<http://rdf.ebi.ac.uk/resource/chembl/molecule/{item}>', key_regex: 'http://rdf\\.ebi\\.ac\\.uk/resource/chembl/molecule/(?<item>CHEMBL[0-9]+)' },
        edits: ['drop_limit'],
      },
    ],
    output: { aggregate: 'numeric_summary', unit: { var: 'units', value: 'nM' }, columns: [{ var: 'value', name: 'ic50_nM' }] },
    test_items: ['CHEMBL24'],
    ...over,
  });

  it('keeps the published example as the drift check query', () => {
    const r = resolveRecipe(source(), src);
    const s = r.steps[0]!;
    if (s.type !== 'sparql') throw new Error('sparql');
    expect(s.check_query).toContain('LIMIT 50');
    expect(s.check_query).not.toContain('VALUES ?molecule');
    expect(s.query).not.toMatch(/LIMIT/);
    expect(s.bind.introduce).toBe(true);
    expect(r.output).toMatchObject({ aggregate: 'numeric_summary', unit: { var: 'units', value: 'nM' } });
  });

  it('refuses a key_regex that does not give the test items back, and a unit that is not selected or not on numeric_summary', () => {
    const bad = source();
    const s0 = bad.steps[0]!;
    if (s0.type !== 'sparql') throw new Error('sparql');
    s0.bind.key_regex = 'http://other/(?<item>CHEMBL[0-9]+)';
    expect(() => resolveRecipe(bad, src)).toThrow(/test items/);
    expect(() => resolveRecipe(source({ output: { aggregate: 'numeric_summary', unit: { var: 'nope', value: 'nM' }, columns: [{ var: 'value', name: 'v' }] } }), src)).toThrow(/\?nope/);
    expect(() => resolveRecipe(source({ output: { aggregate: 'list', unit: { var: 'units', value: 'nM' }, columns: [{ var: 'value', name: 'v' }] } }), src)).toThrow(/output.unit/);
  });
});

describe('chembl_ic50_by_target in the bundle', () => {
  it('binds the target parameter and the molecules', () => {
    const t = paramQuery(recipe.params, step, { target: 'CHEMBL203' });
    const q = bindItems(t, step.bind, ['CHEMBL25', 'CHEMBL941'], recipe.input.pattern);
    expect(valuesItems(q, 'target')).toEqual(['<http://rdf.ebi.ac.uk/resource/chembl/target/CHEMBL203>']);
    expect(valuesItems(q, 'molecule')).toEqual(['<http://rdf.ebi.ac.uk/resource/chembl/molecule/CHEMBL25>', '<http://rdf.ebi.ac.uk/resource/chembl/molecule/CHEMBL941>']);
    expect(q).not.toMatch(/LIMIT/);
    expect(() => paramQuery(recipe.params, step, {})).toThrow(/required/);
    expect(() => paramQuery(recipe.params, step, { target: 'CHEMBL203> } ?s ?p ?o { <x' })).toThrow();
  });
});

// ---------------------------------------------------------------- end to end (fake ChEMBL)

// molecule → [value, units] measured against CHEMBL203
const ACT: Record<string, Array<[string | null, string | null]>> = {
  CHEMBL25: [
    ['100', 'nM'],
    ['300', 'nM'],
    ['200', 'nM'],
    ['0.1', 'ug.mL-1'],
  ],
  CHEMBL941: [[null, null]], // a record without a value
  CHEMBL1642: [['5', 'nM']],
};

let server: Server;
const queries: string[] = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-ic50-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-ic50-data-'));

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const q = new URLSearchParams(body).get('query') ?? '';
      queries.push(q);
      const target = /VALUES \?target \{ <[^>]*\/(CHEMBL\d+)> \}/.exec(q)?.[1];
      const mols = [...(/VALUES \?molecule \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/molecule\/(CHEMBL\d+)>/g)].map((m) => m[1]!);
      const bindings =
        target !== 'CHEMBL203'
          ? []
          : mols.flatMap((m) =>
              (ACT[m] ?? []).map(([v, u]) => ({
                molecule: { type: 'uri', value: `http://rdf.ebi.ac.uk/resource/chembl/molecule/${m}` },
                moleculeLabel: { type: 'literal', value: `label-${m}` },
                ...(v !== null ? { value: { type: 'literal', value: v } } : {}),
                ...(u !== null ? { units: { type: 'literal', value: u } } : {}),
              })),
            );
      res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `chembl=http://127.0.0.1:${port}/sparql`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  writeFileSync(join(data, 'hits.csv'), ['cid,my_ic50', 'CHEMBL25,190', 'CHEMBL941,50', 'CHEMBL1642,80', 'CHEMBL999,12', 'CHEMBL25,210'].join('\n') + '\n');
  await openTable(join(data, 'hits.csv'));
  const m = (await readManifest('hits'))!;
  for (const c of m.columns) {
    if (c.name === 'cid') {
      c.role = 'identifier';
      c.kind = 'chembl';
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
  // Quartiles of the user's own column are statistics the model may see.
  for (const v of ['CHEMBL25', 'CHEMBL941', 'CHEMBL1642', 'CHEMBL999', 'label-']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('ChEMBL IDs → IC50 against a chosen target', () => {
  it('needs the target parameter', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'hits', column: 'cid', step: 'recipe:chembl_ic50_by_target' });
    expect(r.isError).toBe(true);
    expect(queries).toHaveLength(0);
  });

  it('fetches in one batch with the target bound, and summarises nM values only', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'hits', column: 'cid', step: 'recipe:chembl_ic50_by_target', params: { target: 'CHEMBL203' }, execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(queries).toHaveLength(1);
    expect(r.text).toContain('結果あり 3件');
    expect(r.text).toContain('結果なし 1件');

    const sum = await call(c, 'summarize', { table: 'hits', compare: { column: 'my_ic50', recipe: 'chembl_ic50_by_target' } });
    expect(sum.isError).toBe(false);
    assertNoValues(sum.text);
    // CHEMBL1642: 80 vs 5 nM is 16-fold; the CHEMBL25 rows are within 10-fold of 200 nM.
    expect(sum.text).toMatch(/10倍以上[^\n]*1/);
    expect(sum.text).toContain('10倍以上の差');
    expect((await readManifest('hits'))?.compare).toEqual({ column: 'my_ic50', recipe: 'chembl_ic50_by_target' });
  });

  it('exports the statistics and the count in other units', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'hits' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const rows: unknown[][] = [];
    wb.getWorksheet('結果')!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
    const h = rows[0] as string[];
    const col = (n: string) => h.indexOf(n);
    const row = (id: string) => rows.find((x) => x[0] === id)!;
    expect(row('CHEMBL25')[col('ic50_nM_median')]).toBe(200);
    expect(row('CHEMBL25')[col('ic50_nM_n_other_units')]).toBe(1);
    expect(row('CHEMBL25')[col('chembl_ic50_by_target_n')]).toBe(3);
    expect(row('CHEMBL941')[col('chembl_ic50_by_target_n')]).toBe(0);
    expect(row('CHEMBL941')[col('ic50_nM_median')]).toBeUndefined();
    expect(row('CHEMBL999')[col('chembl_ic50_by_target_status')]).toBe('なし');

    // The comparison asked of summarize marks its rows in the file (never in model text).
    assertNoValues(r.text);
    expect(row('CHEMBL1642')[col('文献値との比')]).toBe(16);
    expect(row('CHEMBL1642')[col('10倍以上の差')]).toBe('はい');
    expect(row('CHEMBL25')[col('文献値との比')]).toBe(0.95);
    expect(row('CHEMBL25')[col('10倍以上の差')]).toBeUndefined();
    expect(row('CHEMBL941')[col('文献値との比')]).toBeUndefined(); // no literature value
    expect(row('CHEMBL999')[col('10倍以上の差')]).toBeUndefined();
    expect(rows.filter((x) => x[col('10倍以上の差')] === 'はい')).toHaveLength(1);
    const prov: unknown[][] = [];
    wb.getWorksheet('処理の来歴')!.eachRow((x) => prov.push((x.values as unknown[]).slice(1)));
    const line = prov.find((x) => x[0] === '比較')!;
    expect(String(line[1])).toContain('my_ic50');
    expect(line[3]).toBe(1);
  });
});
