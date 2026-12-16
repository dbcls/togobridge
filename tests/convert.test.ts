import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
import { readSendLog } from '../src/plan/sendlog.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { withoutPlanIds } from './leak.js';
import { HttpClient } from '../src/fetch/http.js';
import { sourceKey, togoidFetcher } from '../src/fetch/togoid.js';
import { mergeSteps } from '../src/ops/execute.js';
import { convertOp, findOperation } from '../src/ops/registry.js';

// ---------------------------------------------------------------- fake TogoID, HGNC, SPARQL

const TOGOID: Record<string, Record<string, string[]>> = {
  'hgnc_symbol,hgnc': { EGFR: ['3236'], TP53: ['11998'] },
  'hgnc,uniprot': { '3236': ['P00533'], '11998': ['P04637', 'Q53GA5'] }, // TP53 → 2 entries (1:N)
  // CHEMBL941: the malformed '/…' target TogoID served until togoid-config#414 (fixed 2026-12-02).
  'chembl_compound,pubchem_compound': { CHEMBL25: ['2244'], CHEMBL941: ['/5291'] },
};
const PREV: Record<string, Array<[string, string]>> = { ERBB: [['HGNC:3236', 'EGFR']] };
const ALIAS: Record<string, Array<[string, string]>> = {
  P53: [['HGNC:11998', 'TP53']],
  CAP: [
    ['HGNC:20040', 'CAP1'],
    ['HGNC:14565', 'SORBS1'],
  ],
};

let server: Server;
let port = 0;
const hits = { togoid: [] as string[][], hgnc: [] as string[], sparql: 0 };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const url = req.url ?? '';
      if (url.startsWith('/togoid/convert')) {
        const f = new URLSearchParams(body);
        const ids = (f.get('ids') ?? '').split(',');
        const route = f.get('route') ?? '';
        hits.togoid.push(ids);
        const table = TOGOID[route] ?? {};
        const results: string[][] = [];
        for (const id of ids) {
          const key = route.startsWith('hgnc_symbol') ? id.toUpperCase() : id.replace(/^HGNC:/, '');
          const echo = route.startsWith('hgnc,') ? `HGNC:${key}` : key; // TogoID echoes its own form
          for (const t of table[key] ?? []) results.push([echo, t]);
        }
        res.end(JSON.stringify({ ids, results, route: route.split(',') }));
        return;
      }
      const m = /^\/hgnc\/(prev_symbol|alias_symbol)\/(.+)$/.exec(url);
      if (m) {
        const sym = decodeURIComponent(m[2]!);
        hits.hgnc.push(`${m[1]}:${sym}`);
        const docs = ((m[1] === 'prev_symbol' ? PREV : ALIAS)[sym.toUpperCase()] ?? []).map(([hgnc_id, symbol]) => ({ hgnc_id, symbol }));
        res.end(JSON.stringify({ responseHeader: { status: 0 }, response: { numFound: docs.length, docs } }));
        return;
      }
      if (url.startsWith('/sparql')) {
        hits.sparql++;
        const q = new URLSearchParams(body).get('query') ?? '';
        const ids = [...(/VALUES \?protein \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/uniprot\/([A-Z0-9]+)>/g)].map((x) => x[1]!);
        const bindings = ids.map((id) => ({
          protein: { type: 'uri', value: `http://purl.uniprot.org/uniprot/${id}` },
          goTerm: { type: 'uri', value: 'http://purl.obolibrary.org/obo/GO_0005515' },
          label: { type: 'literal', value: `go-of-${id}` },
        }));
        res.end(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

// ---------------------------------------------------------------- units

describe('TogoID details', () => {
  it('maps TogoID source forms back to items', () => {
    expect(sourceKey('hgnc', 'HGNC:3236')).toBe('3236');
    expect(sourceKey('hgnc_symbol', 'egfr')).toBe('EGFR');
    expect(sourceKey('ensembl_gene', 'ENSG00000146648.17')).toBe('ENSG00000146648');
    expect(sourceKey('pubchem_compound', 'CID2244')).toBe('2244');
  });

  it('prefixes HGNC IDs, keeps 1:N, and counts a malformed target as unmatched', async () => {
    const client = new HttpClient({ allowedHosts: ['127.0.0.1'] });
    const op = convertOp('hgnc_id', 'uniprot', { togoid: `http://127.0.0.1:${port}/togoid/convert` })!;
    const step = op.steps[0]!;
    if (step.type !== 'togoid') throw new Error('expected a TogoID step');
    const r = await togoidFetcher(client, step, 'k').fetch(['HGNC:11998', 'HGNC:3236', 'HGNC:1'], undefined);
    expect(r.byItem.get('HGNC:11998')).toEqual([{ id: 'P04637' }, { id: 'Q53GA5' }]);
    expect(r.byItem.get('HGNC:1')).toEqual([]);

    const back = convertOp('uniprot', 'hgnc_id')!;
    expect(back.output).toMatchObject({ mode: 'expand', kind: 'hgnc_id' });
    const pc = convertOp('chembl', 'pubchem_cid', { togoid: `http://127.0.0.1:${port}/togoid/convert` })!;
    const ps = pc.steps[0]!;
    if (ps.type !== 'togoid') throw new Error('expected a TogoID step');
    const r2 = await togoidFetcher(client, ps, 'k').fetch(['CHEMBL25', 'CHEMBL941'], undefined);
    expect(r2.byItem.get('CHEMBL25')).toEqual([{ id: '2244' }]);
    // Not repaired: it fails the PubChem CID pattern and is counted.
    expect(r2.byItem.get('CHEMBL941')).toEqual([]);
    expect(r2.unmatched).toBe(1);
  });

  it('offers only supported conversions', () => {
    const bundle = { bundle_spec: 1, togomcp_ref: 'x', recipes: [] };
    expect(findOperation('convert:uniprot', 'gene_symbol', bundle)).toBeUndefined();
    expect(findOperation('convert:chembl', 'uniprot', bundle)).toBeUndefined();
    expect(findOperation('convert:uniprot', 'ncbigene', bundle)?.id).toBe('convert:ncbigene:uniprot');
    expect(findOperation('resolve:gene_symbol', 'gene_symbol', bundle)?.steps.map((s) => s.type)).toEqual(['togoid', 'hgnc_symbol']);
  });

  it('merges fallback steps: first step with rows wins; missing means pending', () => {
    const s0 = new Map([['A', [{ id: '1' }]], ['B', []], ['C', []]]);
    const s1 = new Map([['B', [{ id: '2' }]], ['C', []]]);
    expect(mergeSteps([s0, s1], 'A')).toEqual([{ id: '1' }]);
    expect(mergeSteps([s0, s1], 'B')).toEqual([{ id: '2' }]);
    expect(mergeSteps([s0, s1], 'C')).toEqual([]);
    expect(mergeSteps([s0, new Map()], 'B')).toBeUndefined();
    expect(mergeSteps([s0], 'D')).toBeUndefined();
  });
});

// ---------------------------------------------------------------- end to end

const ws = mkdtempSync(join(tmpdir(), 'togobridge-conv-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-conv-data-'));
const SYMBOLS = ['EGFR', 'TP53', 'egfr', 'ERBB', 'p53', 'CAP', 'NOTAGENE', 'bad symbol!', 'NA', 'EGFR'];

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
  for (const v of ['ERBB', 'NOTAGENE', 'CAP1', 'SORBS1', 'HGNC:', 'P00533', 'P04637', 'go-of', 'zqfc']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

const rowsOf = (ws: ExcelJS.Worksheet) => {
  const out: unknown[][] = [];
  ws.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
  return out;
};

describe('gene symbol → HGNC ID → UniProt → GO terms', () => {
  beforeAll(async () => {
    process.env['TOGOBRIDGE_WORKSPACE'] = ws;
    process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
    process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = [
      `togoid=http://127.0.0.1:${port}/togoid/convert`,
      `hgnc=http://127.0.0.1:${port}/hgnc`,
      `uniprot=http://127.0.0.1:${port}/sparql`,
    ].join(',');
    process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
    delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
    const lines = ['gene,log2fc'];
    SYMBOLS.forEach((s, i) => lines.push(`${s},zqfc${i}`));
    writeFileSync(join(data, 'deg.csv'), lines.join('\n') + '\n');
    await openTable(join(data, 'deg.csv'));
    const m = (await readManifest('deg'))!;
    for (const c of m.columns) {
      if (c.name === 'gene') {
        c.role = 'name';
        c.kind = 'gene_symbol';
      } else c.role = 'measurement';
    }
    m.confirmed = true;
    await writeManifest(m);
  });

  afterAll(() => {
    delete process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'];
  });

  it('resolves symbols: TogoID first, HGNC only for what TogoID missed', async () => {
    hits.togoid.length = 0;
    hits.hgnc.length = 0;
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'deg', column: 'gene', step: 'resolve:gene_symbol', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    // EGFR, TP53, egfr via TogoID; ERBB (previous), p53 (alias) via HGNC; CAP ambiguous; NOTAGENE none.
    expect(r.text).toContain('結果あり 5件');
    expect(r.text).toContain('あいまい（候補が複数、推測しません）1件');
    expect(r.text).toContain('結果なし 1件');
    expect(r.text).toContain('1段目 3/7件、2段目 3/4件');
    expect(r.text).toContain('新しい列 hgnc_id（HGNC ID）');
    // NOTAGENE's one-symbol HGNC request returns nothing: that is "not found", not a suspicious empty batch.
    expect(r.text).not.toContain('結果が1行もなかった');

    expect(hits.togoid).toHaveLength(1);
    expect(hits.togoid[0]!.sort()).toEqual(['CAP', 'EGFR', 'ERBB', 'NOTAGENE', 'TP53', 'egfr', 'p53'].sort());
    expect(hits.hgnc.sort()).toEqual(
      ['prev_symbol:ERBB', 'prev_symbol:p53', 'prev_symbol:CAP', 'prev_symbol:NOTAGENE', 'alias_symbol:p53', 'alias_symbol:CAP', 'alias_symbol:NOTAGENE'].sort(),
    );
  });

  it('refuses a derived column that is not an identifier', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'deg', column: 'hgnc_symbol', step: 'convert:uniprot' });
    expect(r.isError).toBe(true);
    const lr = await call(c, 'list_recipes', { kind: 'hgnc_id' });
    expect(lr.text).toContain('convert:uniprot');
  });

  it('chains: HGNC ID → UniProt (1:N) → GO terms, from the derived columns', async () => {
    const c = await connect();
    const conv = await call(c, 'plan_fetch', { table: 'deg', column: 'hgnc_id', step: 'convert:uniprot', execute: true });
    expect(conv.isError).toBe(false);
    assertNoValues(conv.text);
    expect(conv.text).toContain('結果あり 2件');
    expect(conv.text).toContain('新しい列 uniprot（UniProt）');
    expect(hits.togoid.at(-1)!.sort()).toEqual(['HGNC:11998', 'HGNC:3236']);

    const go = await call(c, 'plan_fetch', { table: 'deg', column: 'uniprot', step: 'recipe:uniprot_go_terms', execute: true });
    expect(go.isError).toBe(false);
    assertNoValues(go.text);
    expect(go.text).toContain('結果あり 3件');

    const sum = await call(c, 'summarize', { table: 'deg' });
    assertNoValues(sum.text);
    expect(sum.text).toContain('あいまい 1');
  });

  it('exports the expanded table in the original order with statuses and candidates', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'deg' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const res = rowsOf(wb.getWorksheet('結果')!);
    const h = res[0] as string[];
    const col = (name: string) => h.indexOf(name);
    expect(h.slice(0, 2)).toEqual(['gene', 'log2fc']);
    for (const n of ['hgnc_id', 'hgnc_symbol', 'hgnc_match', 'resolve_gene_status', 'uniprot', 'convert_uniprot_status', 'go_label', 'uniprot_go_terms_status']) {
      expect(col(n)).toBeGreaterThanOrEqual(0);
    }
    const body = res.slice(1);
    // TP53 and p53 each expand to two UniProt rows: 10 + 2 rows, in the original order.
    expect(body.map((x) => x[0])).toEqual(['EGFR', 'TP53', 'TP53', 'egfr', 'ERBB', 'p53', 'p53', 'CAP', 'NOTAGENE', 'bad symbol!', 'NA', 'EGFR']);
    const row = (g: string) => body.find((x) => x[0] === g)!;
    expect(row('ERBB')[col('hgnc_id')]).toBe('HGNC:3236');
    expect(row('ERBB')[col('hgnc_symbol')]).toBe('EGFR');
    expect(row('ERBB')[col('hgnc_match')]).toBe('以前の記号（HGNC）');
    expect(row('ERBB')[col('uniprot')]).toBe('P00533');
    expect(row('ERBB')[col('go_label')]).toBe('go-of-P00533');
    expect(row('egfr')[col('hgnc_match')]).toBe('承認記号（大文字小文字の違いを補正、TogoID）');
    expect(row('p53')[col('hgnc_match')]).toBe('別名（HGNC）');
    expect(body.filter((x) => x[0] === 'TP53').map((x) => x[col('uniprot')])).toEqual(['P04637', 'Q53GA5']);
    expect(row('CAP')[col('resolve_gene_status')]).toBe('あいまい');
    expect(row('CAP')[col('hgnc_id')]).toBeUndefined();
    expect(row('NOTAGENE')[col('resolve_gene_status')]).toBe('なし');
    expect(row('bad symbol!')[col('resolve_gene_status')]).toBe('形式不一致');
    expect(row('NA')[col('resolve_gene_status')]).toBe('空欄');

    const un = rowsOf(wb.getWorksheet('未解決')!);
    const cap = un.find((x) => x[2] === 'CAP')!;
    expect(cap[3]).toBe('あいまい');
    expect(cap[4]).toBe('候補が複数あり、推測していません');
    expect(cap[6]).toBe('CAP1 (HGNC:20040); SORBS1 (HGNC:14565)');

    const sent = rowsOf(wb.getWorksheet('送信記録')!).filter((x) => x[1] === '分割送信');
    expect(sent.some((x) => String(x[3]).includes('/hgnc') && String(x[9]).includes('ERBB'))).toBe(true);
    expect(sent.some((x) => String(x[3]).includes('/hgnc') && String(x[9]) === 'EGFR')).toBe(false);
  });

  it('logs HGNC requests one symbol per batch, only for symbols TogoID missed', async () => {
    const log = await readSendLog();
    const hg = log.filter((x) => x.type === 'batch' && x.endpoint.includes('/hgnc')) as Array<{ items: string[]; step_index: number }>;
    expect(hg.map((x) => x.items).flat().sort()).toEqual(['CAP', 'ERBB', 'NOTAGENE', 'p53']);
    expect(hg.every((x) => x.items.length === 1 && x.step_index === 1)).toBe(true);
  });
});
