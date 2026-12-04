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
import { BindError, bifItems, bindItems, fullMatch, valuesItems } from '../src/recipes/bind.js';
import { resolveRecipe, RecipeError, type MieSource } from '../src/recipes/build.js';
import type { Bundle, RecipeSource } from '../src/recipes/types.js';
import { rowsByItem } from '../src/fetch/sparql.js';
import { findOperation, operationById } from '../src/ops/registry.js';

const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
const entry = bundle.recipes.find((r) => r.id === 'compound_name')!;
const step = entry.steps[0]!;
if (step.type !== 'sparql') throw new Error('expected a SPARQL step');
const PATTERN = entry.input.pattern;

// ---------------------------------------------------------------- units

describe('compound names: pattern and bif_or binder', () => {
  it.each(['Gleevec', 'imatinib mesylate', '5-FU', 'ara-C', '(+)-catechin', 'N,N-dimethylformamide', '[18F]FDG', 'vit. C', 'AZT'])('accepts %j', (n) => {
    expect(fullMatch(PATTERN, n)).toBe(true);
  });

  it.each(["it's", 'a"b', '5', '5-F', 'β-carotene', 'aspirin*', ' aspirin', '', 'x'.repeat(101), 'a\\b'])('rejects %j (never sent)', (n) => {
    expect(fullMatch(PATTERN, n)).toBe(false);
  });

  it('fills VALUES and the text prefilter with the same lower-cased, distinct items', () => {
    const q = bindItems(step.query, step.bind, ['Aspirin', 'aspirin', 'Gleevec'], PATTERN);
    expect(valuesItems(q, 'brand')).toEqual(['"aspirin"', '"gleevec"']);
    expect(bifItems(q)).toEqual(['aspirin', 'gleevec']);
    expect(q).toContain(`bif:contains "'aspirin' OR 'gleevec'"`);
    // The rest of the published example is unchanged.
    expect(q.replace(/VALUES \?brand \{[^}]*\}/, '').replace(/bif:contains "[^"]*"/, '')).toBe(
      step.query.replace(/VALUES \?brand \{[^}]*\}/, '').replace(/bif:contains "[^"]*"/, ''),
    );
  });

  it.each(["it's", 'a" } ?s ?p ?o { "b', "x' OR 'y"])('refuses an item that could change the query: %j', (n) => {
    expect(() => bindItems(step.query, step.bind, [n], PATTERN)).toThrow(BindError);
  });

  it('maps a lower-cased key back to every spelling in the batch', () => {
    const rows = [
      { brand: 'aspirin', chembl_id: 'CHEMBL25' },
      { brand: 'other', chembl_id: 'CHEMBL1' },
    ];
    const r = rowsByItem(rows, step, ['Aspirin', 'aspirin', 'Gleevec']);
    expect(r.byItem.get('Aspirin')).toEqual([rows[0]]);
    expect(r.byItem.get('aspirin')).toEqual([rows[0]]);
    expect(r.byItem.get('Gleevec')).toEqual([]);
    expect(r.unmatched).toBe(1);
  });

  it('is offered as resolve:compound_name, not as a recipe', () => {
    const op = findOperation('resolve:compound_name', 'compound_name', bundle)!;
    expect(op).toMatchObject({ kind: 'resolve', id: 'resolve:compound_name', short: 'resolve_compound', togomcp_ref: bundle.togomcp_ref });
    expect(op.output).toMatchObject({ mode: 'expand', kind: 'chembl' });
    expect(findOperation('recipe:compound_name', 'compound_name', bundle)).toBeUndefined();
    expect(findOperation('compound_name', 'compound_name', bundle)).toBeUndefined();
    expect(operationById('resolve:compound_name', bundle)?.sha256).toBe(entry.sha256);
    expect(operationById('compound_name', bundle)).toBeUndefined();
  });
});

describe('build: bif_or and resolutions', () => {
  const EX = `PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
SELECT DISTINCT ?id
WHERE {
  VALUES ?brand { "rituxan" "humira" }
  ?m skos:altLabel ?alt .
  ?alt bif:contains "'rituxan' OR 'humira'" .
  FILTER(LCASE(STR(?alt)) = ?brand)
  ?m <http://ex/id> ?id .
}`;
  const src = (sparql: string): MieSource => ({
    mie: new Map([['chembl', `examples:\n  - id: ex\n    sparql: |\n${sparql.split('\n').map((l) => `      ${l}`).join('\n')}\n    verified: {row_count: 2}\n`]]),
    byDb: new Map([['chembl', 'https://example.org/sparql']]),
    byName: new Map(),
  });
  const recipe = (over: Partial<RecipeSource> = {}): RecipeSource => ({
    recipe_spec: 1,
    id: 'names',
    use: 'resolve',
    version: 1,
    title_ja: 't',
    input: { kind: 'compound_name', pattern: PATTERN },
    steps: [{ type: 'sparql', source: { database: 'chembl', example: 'ex' }, bind: { variable: 'brand', kind: 'bif_or', normalize: 'lowercase', term: '"{item}"', key_regex: '(?<item>.+)' } }],
    output: { expand: 'chembl', columns: [{ var: 'id', name: 'chembl_id' }] },
    test_items: ['Rituxan'],
    ...over,
  });

  it('selects the key, keeps the example, and records the bind kind', () => {
    const r = resolveRecipe(recipe(), src(EX));
    const s = r.steps[0]!;
    if (s.type !== 'sparql') throw new Error('sparql');
    expect(r.use).toBe('resolve');
    expect(r.output).toEqual({ expand: 'chembl', columns: [{ var: 'id', name: 'chembl_id', transform: 'none' }] });
    expect(s.query).toContain('SELECT DISTINCT ?brand ?id');
    expect(s.bind).toMatchObject({ kind: 'bif_or', normalize: 'lowercase' });
  });

  it('refuses a prefilter that does not name the VALUES items', () => {
    expect(() => resolveRecipe(recipe(), src(EX.replace(`'humira'`, `'humira' OR 'keytruda'`)))).toThrow(RecipeError);
    expect(() => resolveRecipe(recipe(), src(EX.replace(`?alt bif:contains "'rituxan' OR 'humira'" .`, '')))).toThrow(/bif:contains/);
  });

  it('refuses an example whose items are not in normal form', () => {
    expect(() => resolveRecipe(recipe(), src(EX.replace(/rituxan/g, 'Rituxan')))).toThrow(/normal form/);
  });

  it('a resolution needs output.expand; a recipe needs output.aggregate', () => {
    expect(() => resolveRecipe(recipe({ output: { aggregate: 'list', columns: [{ var: 'id', name: 'x' }] } }), src(EX))).toThrow(RecipeError);
    expect(() => resolveRecipe(recipe({ use: 'recipe' }), src(EX))).toThrow(RecipeError);
  });
});

// ---------------------------------------------------------------- end to end (fake ChEMBL SPARQL and TogoID)

const CHEMBL: Record<string, Array<[string, string, string]>> = {
  aspirin: [
    ['CHEMBL25', 'ASPIRIN', 'SmallMolecule'],
    ['CHEMBL5282669', 'CHEMBL5282669', 'UnknownSubstance'],
  ],
  gleevec: [
    ['CHEMBL941', 'IMATINIB', 'SmallMolecule'],
    ['CHEMBL1642', 'IMATINIB MESYLATE', 'SmallMolecule'],
  ],
};
const PUBCHEM: Record<string, string[]> = { CHEMBL25: ['2244'], CHEMBL941: ['5291'] };

let server: Server;
let port = 0;
const queries: string[] = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-cpd-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-cpd-data-'));
const NAMES = ['Aspirin', 'Gleevec', 'aspirin', 'NOTACOMPOUND', "it's", 'NA'];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const url = req.url ?? '';
      if (url.startsWith('/chembl')) {
        const q = new URLSearchParams(body).get('query') ?? '';
        queries.push(q);
        const values = [...(/VALUES \?brand \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
        // The prefilter must name the same items, else the real endpoint finds nothing.
        if (JSON.stringify(bifItems(q)) !== JSON.stringify(values)) {
          res.statusCode = 400;
          res.end('{}');
          return;
        }
        const bindings = values.flatMap((b) =>
          (CHEMBL[b] ?? []).map(([id, name, type]) => ({
            brand: { type: 'literal', value: b },
            chembl_id: { type: 'literal', value: id },
            name: { type: 'literal', value: name },
            substance_type: { type: 'uri', value: `http://rdf.ebi.ac.uk/terms/chembl#${type}` },
          })),
        );
        res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
        return;
      }
      if (url.startsWith('/togoid/convert')) {
        const ids = (new URLSearchParams(body).get('ids') ?? '').split(',');
        res.end(JSON.stringify({ results: ids.flatMap((id) => (PUBCHEM[id] ?? []).map((t) => [id, t])) }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;

  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `chembl=http://127.0.0.1:${port}/chembl,togoid=http://127.0.0.1:${port}/togoid/convert`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  const lines = ['compound,inhibition'];
  NAMES.forEach((n, i) => lines.push(`"${n}",${(i + 1) * 7}.5`));
  writeFileSync(join(data, 'screen.csv'), lines.join('\n') + '\n');
  await openTable(join(data, 'screen.csv'));
  const m = (await readManifest('screen'))!;
  for (const c of m.columns) {
    if (c.name === 'compound') {
      c.role = 'name';
      c.kind = 'compound_name';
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
  for (const v of ['spirin', 'leevec', 'NOTACOMPOUND', "it's", 'CHEMBL25', 'CHEMBL941', 'IMATINIB', '2244']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

const rowsOf = (sheet: ExcelJS.Worksheet) => {
  const out: unknown[][] = [];
  sheet.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
  return out;
};

describe('compound name → ChEMBL ID → PubChem CID', () => {
  it('lists the resolution for compound-name columns', async () => {
    const c = await connect();
    const r = await call(c, 'list_recipes', { kind: 'compound_name' });
    expect(r.text).toContain('resolve:compound_name');
    expect(r.text).not.toContain('recipe:compound_name');
    expect(r.text).toContain('大文字小文字は区別しない');
    expect((await call(c, 'list_recipes', { kind: 'uniprot' })).text).not.toContain('compound_name');
  });

  it('resolves names in one batch, lower-cased, with only well-formed names sent', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'screen', column: 'compound', step: 'resolve:compound_name', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('結果あり 3件');
    expect(r.text).toContain('結果なし 1件');
    expect(r.text).toContain('新しい列 chembl_id');
    expect(queries).toHaveLength(1);
    expect(valuesItems(queries[0]!, 'brand')).toEqual(['"aspirin"', '"gleevec"', '"notacompound"']);
    expect(queries[0]).not.toContain("it's");
  });

  it('chains from the new chembl_id column to PubChem, and exports every match', async () => {
    const c = await connect();
    const conv = await call(c, 'plan_fetch', { table: 'screen', column: 'chembl_id', step: 'convert:pubchem_cid', execute: true });
    expect(conv.isError).toBe(false);
    assertNoValues(conv.text);

    const sum = await call(c, 'summarize', { table: 'screen' });
    expect(sum.isError).toBe(false);
    assertNoValues(sum.text);

    const r = await call(c, 'export', { table: 'screen' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const res = rowsOf(wb.getWorksheet('結果')!);
    const h = res[0] as string[];
    const col = (name: string) => h.indexOf(name);
    const body = res.slice(1);
    // Aspirin, aspirin and Gleevec each match two ChEMBL entries: 6 + 3 rows, original order kept.
    expect(body.map((x) => x[0])).toEqual(['Aspirin', 'Aspirin', 'Gleevec', 'Gleevec', 'aspirin', 'aspirin', 'NOTACOMPOUND', "it's", 'NA']);
    const of = (n: string) => body.filter((x) => x[0] === n);
    expect(of('Aspirin').map((x) => [x[col('chembl_id')], x[col('chembl_type')]])).toEqual([
      ['CHEMBL25', 'SmallMolecule'],
      ['CHEMBL5282669', 'UnknownSubstance'],
    ]);
    expect(of('Gleevec').map((x) => x[col('chembl_name')])).toEqual(['IMATINIB MESYLATE', 'IMATINIB']); // sorted by ChEMBL ID
    expect(of('Aspirin').map((x) => x[col('pubchem_cid')])).toEqual(['2244', undefined]);
    expect(of('NOTACOMPOUND')[0]![col('resolve_compound_status')]).toBe('なし');
    expect(of("it's")[0]![col('resolve_compound_status')]).toBe('形式不一致');
    expect(of('NA')[0]![col('resolve_compound_status')]).toBe('空欄');
  });
});
