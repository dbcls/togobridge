// uniprot_reactome_pathways (specs §5.3): a VALUES block of typed literals,
// keyed on the stable stId; end to end against a fake Reactome endpoint.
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
import { bindItems, valuesItems } from '../src/recipes/bind.js';
import { resolveRecipe, RecipeError, type MieSource } from '../src/recipes/build.js';
import type { Bundle, RecipeSource } from '../src/recipes/types.js';

const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
const recipe = bundle.recipes.find((r) => r.id === 'uniprot_reactome_pathways')!;
const step = recipe.steps[0]!;
if (step.type !== 'sparql') throw new Error('expected a SPARQL step');

// ---------------------------------------------------------------- build

describe('typed and tagged literals in an example VALUES block', () => {
  const ex = (values: string) => `PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT DISTINCT ?acc ?name
WHERE {
  VALUES ?acc { ${values} }
  ?x <http://example.org/acc> ?acc ; <http://example.org/name> ?name .
}`;
  const src = (values: string): MieSource => ({
    mie: new Map([['db', `examples:\n  - id: ex\n    sparql: |\n${ex(values).split('\n').map((l) => `      ${l}`).join('\n')}\n    verified: {row_count: 1}\n`]]),
    byDb: new Map([['db', 'https://example.org/sparql']]),
    byName: new Map(),
  });
  const source = (term: string): RecipeSource => ({
    recipe_spec: 1,
    id: 'lit',
    version: 1,
    title_ja: 't',
    input: { kind: 'uniprot', pattern: '[A-Z0-9]{6}' },
    steps: [{ type: 'sparql', source: { database: 'db', example: 'ex' }, bind: { variable: 'acc', term, key_regex: '(?<item>[A-Z0-9]+)' } }],
    output: { aggregate: 'list', columns: [{ var: 'name', name: 'name' }] },
    test_items: ['P04637'],
  });

  it('maps "X"^^xsd:string and "X"@en back to X, and round-trips the term', () => {
    expect(() => resolveRecipe(source('"{item}"^^xsd:string'), src('"O75116"^^xsd:string'))).not.toThrow();
    expect(() => resolveRecipe(source('"{item}"@en'), src('"O75116"@en'))).not.toThrow();
    expect(() => resolveRecipe(source('"{item}"'), src('"O75116"'))).not.toThrow();
  });

  it('refuses a term whose datatype differs from the example', () => {
    expect(() => resolveRecipe(source('"{item}"'), src('"O75116"^^xsd:string'))).toThrow(RecipeError);
  });
});

describe('uniprot_reactome_pathways in the bundle', () => {
  it('uses protein_pathway_list as published and binds typed literals', () => {
    expect([step.database, step.example]).toEqual(['reactome', 'protein_pathway_list']);
    expect(step.endpoint).toBe('https://rdfportal.org/ebi/sparql');
    // Direct pathways only: the example has no '+' after pathwayComponent.
    expect(step.query).toMatch(/bp:pathwayComponent \?reaction/);
    const q = bindItems(step.query, step.bind, ['P04637', 'O75116'], recipe.input.pattern);
    expect(valuesItems(q, 'targetAcc')).toEqual(['"P04637"^^xsd:string', '"O75116"^^xsd:string']);
    expect(() => bindItems(step.query, step.bind, ['P04637-2'], recipe.input.pattern)).toThrow();
  });

  it('keys pathways on the stable stId, not the per-release BioPAX IRI', () => {
    if (!('aggregate' in recipe.output)) throw new Error('aggregate');
    expect(recipe.output.columns.map((c) => [c.var, c.name])).toEqual([
      ['stId', 'reactome_id'],
      ['pathwayName', 'reactome_pathway'],
    ]);
    expect(step.batch_size).toBe(50);
  });
});

// ---------------------------------------------------------------- end to end (fake Reactome)

const PATHWAYS: Record<string, Array<[string, string]>> = {
  O75116: [
    ['R-HSA-5627117', 'RHO GTPases Activate ROCKs'],
    ['R-HSA-8980692', 'RHOA GTPase cycle'],
  ],
  P04637: [['R-HSA-69541', 'Stabilization of p53']],
};

let server: Server;
const queries: string[] = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-reactome-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-reactome-data-'));

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const q = new URLSearchParams(body).get('query') ?? '';
      queries.push(q);
      const accs = [...(/VALUES \?targetAcc \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/"([A-Z0-9]+)"\^\^xsd:string/g)].map((m) => m[1]!);
      let n = 0;
      const bindings = accs.flatMap((a) =>
        (PATHWAYS[a] ?? []).map(([stId, name]) => ({
          targetAcc: { type: 'literal', datatype: 'http://www.w3.org/2001/XMLSchema#string', value: a },
          stId: { type: 'literal', value: stId },
          pathway: { type: 'uri', value: `http://www.reactome.org/biopax/98/48887#Pathway${++n}` },
          pathwayName: { type: 'literal', value: name },
        })),
      );
      res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `reactome=http://127.0.0.1:${port}/sparql`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  writeFileSync(join(data, 'prot.csv'), ['acc,score', 'O75116,1.5', 'P04637,2.0', 'Q99999,0.3', 'O75116,1.1'].join('\n') + '\n');
  await openTable(join(data, 'prot.csv'));
  const m = (await readManifest('prot'))!;
  for (const c of m.columns) {
    if (c.name === 'acc') {
      c.role = 'identifier';
      c.kind = 'uniprot';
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
  for (const v of ['O75116', 'P04637', 'Q99999', 'R-HSA', 'GTPase', 'p53', 'biopax']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('UniProt IDs → Reactome pathways', () => {
  it('sends the distinct accessions in one batch and reports counts only', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'prot', column: 'acc', step: 'recipe:uniprot_reactome_pathways', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(queries).toHaveLength(1);
    expect(valuesItems(queries[0]!, 'targetAcc').sort()).toEqual(['"O75116"^^xsd:string', '"P04637"^^xsd:string', '"Q99999"^^xsd:string']);
    expect(r.text).toContain('結果あり 2件');
    expect(r.text).toContain('結果なし 1件');
  });

  it('exports stable IDs and names per row; a protein without pathways is なし', async () => {
    const c = await connect();
    const sum = await call(c, 'summarize', { table: 'prot' });
    expect(sum.isError).toBe(false);
    assertNoValues(sum.text);

    const r = await call(c, 'export', { table: 'prot' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const rows: unknown[][] = [];
    wb.getWorksheet('結果')!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
    const h = rows[0] as string[];
    const col = (n: string) => h.indexOf(n);
    const rock2 = rows.filter((x) => x[0] === 'O75116');
    expect(rock2).toHaveLength(2); // both table rows kept
    expect(String(rock2[0]![col('reactome_id')])).toContain('R-HSA-5627117');
    expect(String(rock2[0]![col('reactome_id')])).toContain('R-HSA-8980692');
    expect(String(rock2[0]![col('reactome_pathway')])).toContain('RHOA GTPase cycle');
    expect(rock2[0]![col('uniprot_reactome_pathways_n')]).toBe(2);
    expect(h.some((x) => /biopax|pathway$/.test(x) && x !== 'reactome_pathway')).toBe(false);
    expect(rows.find((x) => x[0] === 'Q99999')![col('uniprot_reactome_pathways_status')]).toBe('なし');
  });
});
