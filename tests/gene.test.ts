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
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { GENE_VARIANT_CAP, geneVariantRow, geneVariantsQuery } from '../src/fetch/togovar.js';
import { findOperation, GENE_CLINICAL_OP } from '../src/ops/registry.js';
import { withoutPlanIds } from './leak.js';
import type { Bundle } from '../src/recipes/types.js';

describe('gene query and rows', () => {
  it('asks for ClinVar P/LP variants of one gene, by integer offset or by key', () => {
    expect(geneVariantsQuery('HGNC:1101', 2000)).toEqual({
      limit: 1000,
      offset: 2000,
      query: {
        and: [
          { gene: { relation: 'eq', terms: [1101] } },
          { significance: { relation: 'eq', source: ['clinvar'], terms: ['pathogenic', 'likely_pathogenic'] } },
        ],
      },
    });
    expect((geneVariantsQuery('HGNC:1101', ['13', 5, 'A', 'G'], 1) as { offset: unknown; limit: number }).offset).toEqual(['13', 5, 'A', 'G']);
    expect(() => geneVariantsQuery('BRCA2', 0)).toThrow();
  });

  it('keeps the variant, ClinVar codes and IDs, consequence, Japanese panels and gnomAD; drops the rest', () => {
    const row = geneVariantRow({
      chromosome: '13',
      position: 32315668,
      reference: 'G',
      alternate: 'A',
      external_links: { dbsnp: [{ title: 'rs2072249096' }], clinvar: [{ title: 'VCV000940200' }] },
      significance: [
        { source: 'clinvar', interpretations: ['LP'] },
        { source: 'clinvar', interpretations: ['P', 'LP'] },
        { source: 'mgend', interpretations: ['US'] },
      ],
      most_severe_consequence: 'SO_0001575',
      frequencies: [
        { source: 'tommo', af: 0.002, ac: 1, an: 500, filter: ['PASS'] },
        { source: 'jogo', af: 0.5 },
        { source: 'gnomad_genomes', af: 0.0001 },
        { source: 'gnomad_exomes', af: 0.0002 },
      ],
    });
    expect(row).toEqual({
      variant: '13-32315668-G-A',
      rs: 'rs2072249096',
      clinvar: 'VCV000940200',
      clinvar_significance: 'LP; P',
      most_severe_consequence: 'SO_0001575',
      tommo_af: '0.002',
      gnomad_genomes_af: '0.0001',
      jp_n_panels: '1',
      jp_min_af: '0.002',
      jp_max_af: '0.002',
      jp_min_gnomad_ratio: '20',
      jp_max_gnomad_ratio: '20',
    });
  });

  it('is offered for HGNC ID columns only', () => {
    const op = findOperation(GENE_CLINICAL_OP, 'hgnc_id', { recipes: [] } as unknown as Bundle)!;
    expect(op.input.kind).toBe('hgnc_id');
    expect(op.output.mode).toBe('counts');
  });
});

// ---------------------------------------------------------------- end to end (fake TogoVar)

// HGNC number → number of P/LP variants. 1101 exceeds the cap.
const N_VARIANTS: Record<number, number> = { 1101: GENE_VARIANT_CAP + 500, 1100: 3, 5: 0 };

interface Body {
  limit: number;
  offset: number | [string, number, string, string];
  query: { and: [{ gene: { terms: number[] } }, unknown] };
}

function fakeRow(gene: number, i: number) {
  // Every 4th variant has Japanese frequencies; every 2nd has gnomAD.
  return {
    chromosome: '13',
    position: 1000 + i,
    reference: 'A',
    alternate: 'G',
    external_links: { clinvar: [{ title: `VCV${gene}${i}` }] },
    significance: [{ source: 'clinvar', interpretations: ['P'] }],
    frequencies: [
      ...(i % 4 === 0 ? [{ source: 'tommo', af: 0.01 }, { source: 'bbj1k', af: 0.02 }] : []),
      ...(i % 2 === 0 ? [{ source: 'gnomad_genomes', af: 0.001 }] : []),
    ],
  };
}

let server: Server;
const bodies: Body[] = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-gene-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-gene-data-'));

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const b = JSON.parse(body) as Body;
      bodies.push(b);
      const gene = b.query.and[0].gene.terms[0]!;
      const n = N_VARIANTS[gene] ?? 0;
      const start = typeof b.offset === 'number' ? b.offset : b.offset[1] - 1000 + 1;
      const rows = [];
      for (let i = start; i < Math.min(n, start + b.limit); i++) rows.push(fakeRow(gene, i));
      res.end(JSON.stringify({ scroll: {}, data: rows }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `togovar_api=http://127.0.0.1:${port}/api/search/variant`;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  writeFileSync(join(data, 'genes.csv'), ['gene,score', 'HGNC:1101,1', 'HGNC:1100,2', 'HGNC:5,3', 'HGNC:1100,4', 'BRCA2,5'].join('\n') + '\n');
  await openTable(join(data, 'genes.csv'));
  const m = (await readManifest('genes'))!;
  for (const c of m.columns) {
    if (c.name === 'gene') {
      c.role = 'identifier';
      c.kind = 'hgnc_id';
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
  for (const v of ['HGNC:1101', 'HGNC:1100', 'HGNC:5', 'BRCA2', 'VCV', '13-10', '0.01', '0.02']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('gene list → ClinVar P/LP variants with frequencies (counts in the table, variants in the export)', () => {
  it('is listed for HGNC ID columns', async () => {
    const c = await connect();
    const r = await call(c, 'list_recipes', { kind: 'hgnc_id' });
    expect(r.text).toContain(GENE_CLINICAL_OP);
    expect(r.text).toContain('Advanced Search');
  });

  it('pages each gene, stops at the cap and asks one more row to know it was cut', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'genes', column: 'gene', step: GENE_CLINICAL_OP, execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('送る項目 3件');
    const of = (g: number) => bodies.filter((b) => b.query.and[0].gene.terms[0] === g);
    // 10 pages of 1000, then one key-offset probe with limit 1.
    expect(of(1101).map((b) => b.offset)).toEqual([...Array.from({ length: 10 }, (_, i) => i * 1000), ['13', 1000 + GENE_VARIANT_CAP - 1, 'A', 'G']]);
    expect(of(1101).at(-1)!.limit).toBe(1);
    expect(of(1100)).toHaveLength(1);
    expect(of(5)).toHaveLength(1);
  });

  it('summarizes with totals only', async () => {
    const c = await connect();
    const r = await call(c, 'summarize', { table: 'genes' });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    // 10,000 + 3 variants; Japanese frequencies on every 4th (2,500 + 1), gnomAD on every 2nd (5,000 + 2); one gene cut.
    expect(r.text).toContain('件数の合計（結果のあった 2件）: plp_n 10003、plp_with_jp_af 2501、plp_with_gnomad_af 5002、plp_capped 1');
  });

  it('exports counts per row of the table and every variant in the 変異 sheet', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'genes' });
    assertNoValues(r.text);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const sheet = (name: string) => {
      const rows: unknown[][] = [];
      wb.getWorksheet(name)!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
      return rows;
    };
    const res = sheet('結果');
    const h = res[0] as string[];
    const col = (n: string) => h.indexOf(n);
    expect(res).toHaveLength(6); // row count of the table unchanged
    const row = (score: number) => res.find((x) => x[col('score')] === score)!;
    expect([row(1)[col('plp_n')], row(1)[col('plp_with_jp_af')], row(1)[col('plp_with_gnomad_af')], row(1)[col('plp_capped')]]).toEqual([10000, 2500, 5000, 1]);
    expect([row(2)[col('plp_n')], row(2)[col('plp_with_jp_af')], row(2)[col('plp_capped')]]).toEqual([3, 1, 0]);
    expect(row(3)[col('plp_status')]).toBe('なし');
    expect(row(5)[col('plp_status')]).toBe('形式不一致');

    const v = sheet('変異');
    const vh = v[0] as string[];
    const vc = (n: string) => vh.indexOf(n);
    expect(v).toHaveLength(1 + 10_003); // header + variants; the duplicated gene once
    const first = v.find((x) => x[vc('値')] === 'HGNC:1100')!;
    expect(first[vc('grch38_variant')]).toBe('13-1000-A-G');
    expect([first[vc('tommo_af')], first[vc('bbj1k_af')], first[vc('jp_n_panels')], first[vc('jp_max_af')], first[vc('jp_max_gnomad_ratio')]]).toEqual([0.01, 0.02, 2, 0.02, 20]);
    const capped = v.slice(1).filter((x) => x[vc('上限で打ち切り')]);
    expect(capped).toHaveLength(1);
    expect(capped[0]![vc('値')]).toBe('HGNC:1101');
    expect(capped[0]![vc('grch38_variant')]).toBe(`13-${1000 + GENE_VARIANT_CAP - 1}-A-G`);
  });
});
