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
import { aggregateRows, applyTransform, quantile } from '../src/join/aggregate.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import type { Bundle, BundleRecipe } from '../src/recipes/types.js';
import type { ColumnKind } from '../src/table/classify.js';

// ---------------------------------------------------------------- aggregation

function fakeRecipe(aggregate: BundleRecipe['output']['aggregate'], columns: BundleRecipe['output']['columns']): BundleRecipe {
  return {
    id: 'r',
    version: 1,
    title_ja: 't',
    summary_ja: 's',
    input: { kind: 'uniprot', pattern: '.+' },
    params: [],
    steps: [],
    output: { aggregate, columns },
    test_items: [],
    sha256: '0',
  };
}

describe('aggregation', () => {
  it('transforms IRIs', () => {
    expect(applyTransform('obo_curie', 'http://purl.obolibrary.org/obo/GO_0005515')).toBe('GO:0005515');
    expect(applyTransform('local_name', 'http://rdf.ebi.ac.uk/resource/chembl/molecule/CHEMBL25')).toBe('CHEMBL25');
    expect(applyTransform('local_name', 'http://x/y#z')).toBe('z');
  });

  it('lists distinct tuples sorted, keeping columns aligned', () => {
    const r = fakeRecipe('list', [
      { var: 'go', name: 'go_id', transform: 'obo_curie' },
      { var: 'label', name: 'go_label', transform: 'none' },
    ]);
    const rows = [
      { go: 'http://purl.obolibrary.org/obo/GO_0000002', label: 'b' },
      { go: 'http://purl.obolibrary.org/obo/GO_0000001', label: 'a' },
      { go: 'http://purl.obolibrary.org/obo/GO_0000002', label: 'b' },
    ];
    expect(aggregateRows(r, rows)).toEqual({ n: 2, go_id: 'GO:0000001; GO:0000002', go_label: 'a; b' });
    expect(aggregateRows(r, [])).toEqual({ n: 0, go_id: null, go_label: null });
  });

  it('summarises numbers like quantile_cont', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    const r = fakeRecipe('numeric_summary', [
      { var: 'v', name: 'ic50', transform: 'none' },
      { var: 'u', name: 'units', transform: 'none' },
    ]);
    const out = aggregateRows(r, [
      { v: '10', u: 'nM' },
      { v: '30', u: 'nM' },
      { v: 'n/a', u: 'uM' },
      { v: '20', u: 'nM' },
    ]);
    expect(out).toEqual({ n: 3, ic50_median: 20, ic50_q25: 15, ic50_q75: 25, units: 'nM; uM' });
  });

  it('takes the first row', () => {
    const r = fakeRecipe('first', [{ var: 'x', name: 'x', transform: 'none' }]);
    expect(aggregateRows(r, [{ x: 'a' }, { x: 'b' }])).toEqual({ n: 2, x: 'a' });
  });
});

// ---------------------------------------------------------------- end to end

const ws = mkdtempSync(join(tmpdir(), 'togobridge-join-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-join-data-'));
let server: Server;

// ChEMBL-like literature values per molecule (fake recipe below).
const LIT: Record<string, number[]> = {
  CHEMBL101: [90, 100, 110, 120, 130, 140],
  CHEMBL102: [10, 12, 14],
  CHEMBL104: [1],
};

const ACT_RECIPE: BundleRecipe = {
  id: 'fake_ic50',
  version: 1,
  title_ja: '偽の IC50',
  summary_ja: 'テスト用',
  input: { kind: 'chembl', pattern: 'CHEMBL[0-9]+' },
  params: [],
  steps: [
    {
      type: 'sparql',
      database: 'chembl',
      example: 'ex',
      endpoint: 'https://rdfportal.org/ebi/sparql',
      example_sha256: '0'.repeat(64),
      example_verified: {},
      query: 'SELECT ?molecule ?value ?units WHERE {\n  VALUES ?molecule { <http://rdf.ebi.ac.uk/resource/chembl/molecule/CHEMBL25> }\n  ?molecule <http://x/v> ?value ; <http://x/u> ?units .\n}\n',
      query_sha256: 'a'.repeat(64),
      bind: { variable: 'molecule', term: '<http://rdf.ebi.ac.uk/resource/chembl/molecule/{item}>', key_regex: 'http://rdf\\.ebi\\.ac\\.uk/resource/chembl/molecule/(?<item>CHEMBL[0-9]+)' },
      params: [],
      batch_size: 50,
    },
  ],
  output: {
    aggregate: 'numeric_summary',
    columns: [
      { var: 'value', name: 'lit_ic50', transform: 'none' },
      { var: 'units', name: 'lit_units', transform: 'none' },
    ],
  },
  test_items: [],
  sha256: 'b'.repeat(64),
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const q = new URLSearchParams(body).get('query') ?? '';
      let bindings: unknown[] = [];
      const prot = /VALUES \?protein \{([^}]*)\}/.exec(q)?.[1];
      const mol = /VALUES \?molecule \{([^}]*)\}/.exec(q)?.[1];
      if (prot) {
        const ids = [...prot.matchAll(/uniprot\/([A-Z0-9]+)>/g)].map((m) => m[1]!);
        bindings = ids
          .filter((id) => id !== 'Q1ZQ00')
          .flatMap((id) =>
            ['0005515', '0005737'].map((go) => ({
              protein: { type: 'uri', value: `http://purl.uniprot.org/uniprot/${id}` },
              goTerm: { type: 'uri', value: `http://purl.obolibrary.org/obo/GO_${go}` },
              label: { type: 'literal', value: `zqlabel-${go}` },
            })),
          );
      } else if (mol) {
        const ids = [...mol.matchAll(/molecule\/(CHEMBL[0-9]+)>/g)].map((m) => m[1]!);
        bindings = ids.flatMap((id) =>
          (LIT[id] ?? []).map((v) => ({
            molecule: { type: 'uri', value: `http://rdf.ebi.ac.uk/resource/chembl/molecule/${id}` },
            value: { type: 'literal', value: String(v) },
            units: { type: 'literal', value: 'nM' },
          })),
        );
      }
      res.setHeader('Content-Type', 'application/sparql-results+json');
      res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
  bundle.recipes.push(ACT_RECIPE);
  writeFileSync(join(data, 'bundle.json'), JSON.stringify(bundle));

  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_RECIPE_BUNDLE'] = join(data, 'bundle.json');
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `uniprot=http://127.0.0.1:${port}/sparql,chembl=http://127.0.0.1:${port}/sparql`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
});

afterAll(() => {
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  delete process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'];
  return new Promise<void>((r) => server.close(() => r()));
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

async function confirm(table: string, idColumn: string, kind: ColumnKind, measurement: string[]): Promise<void> {
  const m = (await readManifest(table))!;
  for (const c of m.columns) {
    if (c.name === idColumn) {
      c.role = 'identifier';
      c.kind = kind;
    } else if (measurement.includes(c.name)) c.role = 'measurement';
    else c.role = 'opaque';
  }
  m.confirmed = true;
  await writeManifest(m);
}

const sheetRows = (ws: ExcelJS.Worksheet) => {
  const out: unknown[][] = [];
  ws.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
  return out;
};

describe('join, summarize, export (list recipe)', () => {
  const MIN_MAX = ['98765.25', '0.0012345']; // the column's min and max must never be shown

  beforeAll(async () => {
    const lines = ['protein,log2fc,note'];
    for (let i = 0; i < 12; i++) lines.push(`Q1ZQ${String(i).padStart(2, '0')},${(1 + i / 10).toFixed(2)},zqmark-${i}`);
    lines.push(`Q1ZQ01,98765.25,zqmark-dup`); // duplicate key; the max
    lines.push(`zqmark-bad,0.0012345,zqmark-x`); // rejected; the min
    lines.push(`NA,1.5,zqmark-na`); // missing
    writeFileSync(join(data, 'deg.csv'), lines.join('\n') + '\n');
    await openTable(join(data, 'deg.csv'));
    await confirm('deg', 'protein', 'uniprot', ['log2fc']);
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms', execute: true });
    expect(r.text).toContain('そのまま実行しました');
  });

  it('summarize returns counts and robust statistics only', async () => {
    const c = await connect();
    const r = await call(c, 'summarize', { table: 'deg' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('表 deg: 15行');
    expect(r.text).toContain('結果あり 12行');
    expect(r.text).toContain('なし 1');
    expect(r.text).toContain('形式不一致 1');
    expect(r.text).toContain('空欄 1');
    expect(r.text).toContain('外れ値 2件'); // the planted max and min
    for (const m of ['Q1ZQ', 'zqmark', 'zqlabel', 'GO:', ...MIN_MAX]) expect(r.text).not.toContain(m);
    expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
  });

  it('judges outliers on a log scale when values span orders of magnitude (p-values)', async () => {
    // 40 adjusted p-values from 1e-12 to 0.5, log-uniform: on the linear scale the
    // upper tail would be flagged; on log10 none is an outlier.
    const lines = ['protein,padj'];
    for (let i = 0; i < 40; i++) lines.push(`Q1ZP${String(i).padStart(2, '0')},${(10 ** (-12 + (i * 11.7) / 39)).toPrecision(3)}`);
    writeFileSync(join(data, 'pv.csv'), lines.join('\n') + '\n');
    await openTable(join(data, 'pv.csv'));
    await confirm('pv', 'protein', 'uniprot', ['padj']);
    const r = await call(await connect(), 'summarize', { table: 'pv' });
    expect(r.text).toContain('外れ値 0件（値の幅が大きいため対数で判定）');
  });

  it('exports xlsx with result, unresolved, send log and provenance sheets', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'deg' });
    expect(r.isError).toBe(false);
    for (const m of ['Q1ZQ', 'zqmark', 'zqlabel']) expect(r.text).not.toContain(m);
    const path = /書き出しました: (.+\.xlsx)/.exec(r.text)![1]!;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    expect(wb.worksheets.map((s) => s.name)).toEqual(['結果', '未解決', '送信記録', '処理の来歴']);

    const res = sheetRows(wb.getWorksheet('結果')!);
    const header = res[0] as string[];
    expect(header).toEqual(['protein', 'log2fc', 'note', 'uniprot_go_terms_n', 'go_id', 'go_label', 'uniprot_go_terms_status']);
    expect(res).toHaveLength(16); // header + 15 rows, duplicates kept
    const byKey = (k: string) => res.filter((x) => x[0] === k);
    expect(byKey('Q1ZQ01')).toHaveLength(2);
    expect(byKey('Q1ZQ05')[0]).toEqual(['Q1ZQ05', 1.5, 'zqmark-5', 2, 'GO:0005515; GO:0005737', 'zqlabel-0005515; zqlabel-0005737', 'あり']);
    expect(byKey('Q1ZQ00')[0]?.[6]).toBe('なし');
    expect(byKey('zqmark-bad')[0]?.[6]).toBe('形式不一致');
    expect(byKey('NA')[0]?.[6]).toBe('空欄');
    expect(res.map((x) => x[0])).toEqual(['protein', ...Array.from({ length: 12 }, (_, i) => `Q1ZQ${String(i).padStart(2, '0')}`), 'Q1ZQ01', 'zqmark-bad', 'NA']);

    const un = sheetRows(wb.getWorksheet('未解決')!);
    expect(un.slice(1).map((x) => [x[2], x[3]])).toEqual(
      expect.arrayContaining([
        ['Q1ZQ00', 'なし'],
        ['zqmark-bad', '形式不一致'],
        ['NA', '空欄'],
      ]),
    );
    const sent = sheetRows(wb.getWorksheet('送信記録')!);
    const batch = sent.find((x) => x[1] === '分割送信')!;
    expect(batch[7]).toBe('送信');
    expect(String(batch[9])).toContain('Q1ZQ11');
    expect(String(batch[9])).not.toContain('zqmark-bad');
    const prov = sheetRows(wb.getWorksheet('処理の来歴')!).map((x) => x.join('\t')).join('\n');
    expect(prov).toContain('uniprot_go_terms');
    expect(prov).toContain(readFileSync('recipes/TOGOMCP_REF', 'utf8').trim());
  });

  it('exports csv with a BOM', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'deg', format: 'csv' });
    const path = /書き出しました: (.+\.csv)/.exec(r.text)![1]!;
    const text = readFileSync(path, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.trim().split('\r\n')).toHaveLength(16);
  });

  it('list_work does not list internal tables', async () => {
    const c = await connect();
    const r = await call(c, 'list_work', {});
    expect(r.text).not.toContain('_fetch_cache');
    expect(r.text).toMatch(/^TogoBridge \d+\.\d+\.\d+/);
  });
});

describe('numeric summary, low support and the 10-fold check (example 1)', () => {
  beforeAll(async () => {
    const lines = [
      'chembl_id,ic50_nM',
      'CHEMBL101,100', // literature median 115: not flagged
      'CHEMBL102,5000', // literature median 12 (n=3, low support): flagged
      'CHEMBL102,4000', // flagged
      'CHEMBL103,50', // no literature values
      'CHEMBL104,1', // n=1, low support, not flagged
      'CHEMBL105,', // no user value
      'zqmark,10', // rejected
    ];
    writeFileSync(join(data, 'screen.csv'), lines.join('\n') + '\n');
    await openTable(join(data, 'screen.csv'));
    await confirm('screen', 'chembl_id', 'chembl', ['ic50_nM']);
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'screen', column: 'chembl_id', step: 'recipe:fake_ic50', execute: true });
    expect(r.text).toContain('そのまま実行しました');
  });

  it('counts low-support items and rows ≥10× from the literature median', async () => {
    const c = await connect();
    const r = await call(c, 'summarize', { table: 'screen', compare: { column: 'ic50_nM', recipe: 'fake_ic50' } });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('比べた 4行のうち 10倍以上離れた行 2行');
    expect(r.text).toContain('利用者の値なし 1行');
    expect(r.text).toContain('文献値なし 2行');
    expect(r.text).toContain('5件未満の値 2件');
    for (const m of ['CHEMBL', 'zqmark', '5000', '4000']) expect(r.text).not.toContain(m);
  });

  it('refuses a comparison with a list recipe or an unknown column', async () => {
    const c = await connect();
    expect((await call(c, 'summarize', { table: 'screen', compare: { column: 'nope', recipe: 'fake_ic50' } })).isError).toBe(true);
    expect((await call(c, 'summarize', { table: 'deg', compare: { column: 'log2fc', step: 'recipe:uniprot_go_terms' } })).isError).toBe(true);
  });

  it('exports the literature summary columns as numbers', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'screen' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const res = sheetRows(wb.getWorksheet('結果')!);
    // summarize compared ic50_nM with fake_ic50 above, so the rows are marked.
    expect(res[0]).toEqual(['chembl_id', 'ic50_nM', 'fake_ic50_n', 'lit_ic50_median', 'lit_ic50_q25', 'lit_ic50_q75', 'lit_units', 'fake_ic50_status', '文献値との比', '10倍以上の差']);
    expect(res[1]).toEqual(['CHEMBL101', 100, 6, 115, 102.5, 127.5, 'nM', 'あり', 0.8696]);
    expect(res.filter((x) => x[9] === 'はい').map((x) => x[0])).toEqual(['CHEMBL102', 'CHEMBL102']);
    // A failed comparison (unknown column) did not replace the saved one.
    expect(r.text).not.toContain('CHEMBL');
  });
});

describe('summary text budget', async () => {
  const { formatSummary } = await import('../src/audit/summarize.js');
  it('stays under the cap with many plans and columns', () => {
    const report = {
      table: 't',
      n_rows: 5000,
      measurements: Array.from({ length: 40 }, (_, i) => ({
        column: `measurement_column_with_a_rather_long_name_${i}`,
        n_numeric: 5000, n_non_numeric: 0, n_missing: 0, median: 1.23, q25: 0.5, q75: 2.5, n_outliers: 12, outlier_scale: 'linear',
      })),
      plans: Array.from({ length: 20 }, (_, i) => ({
        plan_id: `p20261201-000000-${String(i).padStart(6, '0')}`, recipe_id: `recipe_with_long_id_${i}`, column: 'protein', state: 'partial',
        rows: { あり: 10, なし: 2, 未取得: 3 }, values: { あり: 8, 未取得: 3 }, n_rows_with_value: 15, n_values: 11,
        row_rate: 0.66, n_low_support: 4, n_batches_empty: 1, unmatched_rows: 2,
      })),
      skipped: [],
    };
    const text = formatSummary(report);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
    expect(text).toContain('省略');
    expect(text).toContain('export で書き出した');
  });
});
