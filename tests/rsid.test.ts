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
import { applyTransform } from '../src/join/aggregate.js';
import { bindItems, fullMatch, GRCH38_VARIANT_PATTERN, valuesItems } from '../src/recipes/bind.js';
import { resolveRecipe, RecipeError, type MieSource } from '../src/recipes/build.js';
import { findOperation } from '../src/ops/registry.js';
import type { Bundle, RecipeSource, Transform } from '../src/recipes/types.js';

const bundle = JSON.parse(readFileSync('recipes/bundle.json', 'utf8')) as Bundle;
const entry = bundle.recipes.find((r) => r.id === 'rsid')!;

describe('rsID → variant resolution', () => {
  it('writes a variant IRI as chr-pos-ref-alt, which the TogoVar recipe accepts', () => {
    const v = applyTransform('hco_variant', 'http://identifiers.org/hco/13/GRCh38#20189346-AG-A');
    expect(v).toBe('13-20189346-AG-A');
    expect(fullMatch(GRCH38_VARIANT_PATTERN, v)).toBe(true);
    expect(applyTransform('hco_variant', 'http://identifiers.org/hco/X/GRCh38#100-A-G')).toBe('X-100-A-G');
    // Anything else is left as it is.
    expect(applyTransform('hco_variant', 'http://example.org/x')).toBe('http://example.org/x');
  });

  it('is a resolution in the bundle: resolve:rsid, from dbSNP IDs to a new variant column', () => {
    expect(entry.use).toBe('resolve');
    const op = findOperation('resolve:rsid', 'dbsnp', bundle)!;
    expect(op.kind).toBe('resolve');
    expect(op.short).toBe('resolve_rsid');
    expect(op.output).toMatchObject({ mode: 'expand', kind: 'grch38_variant' });
    expect(findOperation('recipe:rsid', 'dbsnp', bundle)).toBeUndefined();
  });

  it('binds rsIDs in lower case, once each, as dbSNP IRIs', () => {
    const s = entry.steps[0]!;
    if (s.type !== 'sparql') throw new Error('expected sparql');
    const q = bindItems(s.query, s.bind, ['RS671', 'rs671', 'rs334'], entry.input.pattern);
    expect(valuesItems(q, 'rs')).toEqual(['<http://identifiers.org/dbsnp/rs671>', '<http://identifiers.org/dbsnp/rs334>']);
    for (const bad of ['671', 'rs', 'rs0', 'rs671a', 'ss12345']) expect(fullMatch(entry.input.pattern, bad)).toBe(false);
  });

  it('refuses an unknown transform at build time', () => {
    const src: MieSource = {
      mie: new Map([['db', 'examples:\n  - id: ex\n    sparql: |\n      SELECT ?s WHERE { VALUES ?s { <http://x/a> } }\n    verified: {row_count: 1}\n']]),
      byDb: new Map([['db', 'https://example.org/sparql']]),
      byName: new Map(),
    };
    const r: RecipeSource = {
      recipe_spec: 1,
      id: 'tr_test',
      version: 1,
      title_ja: 't',
      input: { kind: 'uniprot', pattern: '[a-z]+' },
      steps: [{ type: 'sparql', source: { database: 'db', example: 'ex' }, bind: { variable: 's', term: '<http://x/{item}>', key_regex: 'http://x/(?<item>[a-z]+)' } }],
      output: { aggregate: 'list', columns: [{ var: 's', name: 's', transform: 'hco_varaint' as Transform }] },
      test_items: ['a'],
    };
    expect(() => resolveRecipe(r, src)).toThrow(RecipeError);
    r.output.columns[0]!.transform = 'hco_variant';
    expect(resolveRecipe(r, src).output.columns[0]!.transform).toBe('hco_variant');
  });
});

// ---------------------------------------------------------------- end to end: rsIDs → variants → TogoVar recipe

// dbSNP ID → [hco local ID, most severe consequence]
const RS: Record<string, Array<[string, string]>> = {
  rs671: [['12/GRCh38#111803962-G-A', 'missense_variant']],
  rs334: [
    ['11/GRCh38#5227002-T-A', 'missense_variant'],
    ['11/GRCh38#5227002-T-G', 'missense_variant'],
  ],
};
const CLINVAR: Record<string, string> = { '12/GRCh38#111803962-G-A': 'drug response', '11/GRCh38#5227002-T-A': 'Pathogenic' };
const TOMMO: Record<string, number> = { '12/GRCh38#111803962-G-A': 0.193059 };

let server: Server;
const sent: string[] = [];
const ws = mkdtempSync(join(tmpdir(), 'togobridge-rsid-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-rsid-data-'));

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      sent.push(body);
      if (req.url?.startsWith('/api/search/variant')) {
        const b = JSON.parse(body) as { query: Record<string, unknown> };
        const clauses = ('or' in b.query ? b.query['or'] : [b.query]) as Array<{ variant: { chromosome: string; position: number; reference: string; alternate: string } }>;
        const rows = clauses
          .map(({ variant: v }) => ({ v, af: TOMMO[`${v.chromosome}/GRCh38#${v.position}-${v.reference}-${v.alternate}`] }))
          .filter((x) => x.af !== undefined)
          .map(({ v, af }) => ({ chromosome: v.chromosome, position: v.position, reference: v.reference, alternate: v.alternate, frequencies: [{ source: 'tommo', af }] }));
        res.end(JSON.stringify({ data: rows }));
        return;
      }
      const q = new URLSearchParams(body).get('query') ?? '';
      let bindings: unknown[];
      if (/VALUES \?rs /.test(q)) {
        const rs = [...(/VALUES \?rs \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/dbsnp\/(rs\d+)>/g)].map((m) => m[1]!);
        bindings = rs.flatMap((r) =>
          (RS[r] ?? []).map(([v, so]) => ({
            rs: { type: 'uri', value: `http://identifiers.org/dbsnp/${r}` },
            variant: { type: 'uri', value: `http://identifiers.org/hco/${v}` },
            soLabel: { type: 'literal', value: so },
          })),
        );
      } else {
        const vs = [...(/VALUES \?variant \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/hco\/([^>]+)>/g)].map((m) => m[1]!);
        bindings = vs
          .filter((v) => CLINVAR[v])
          .map((v) => ({ variant: { type: 'uri', value: `http://identifiers.org/hco/${v}` }, significance: { type: 'literal', value: CLINVAR[v]! } }));
      }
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
  writeFileSync(join(data, 'snps.csv'), ['snp,p_value', 'rs671,1e-8', 'RS334,2e-5', 'rs999999999,0.3', 'chr1:100:A:G,0.5'].join('\n') + '\n');
  await openTable(join(data, 'snps.csv'));
  const m = (await readManifest('snps'))!;
  for (const c of m.columns) {
    if (c.name === 'snp') {
      c.role = 'identifier';
      c.kind = 'dbsnp';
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
  for (const v of ['rs671', 'rs334', 'RS334', '111803962', '5227002', 'missense', 'Pathogenic', 'GRCh38#']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('rsIDs → variants → ClinVar and frequencies', () => {
  it('resolves rsIDs into a new variant column, keeping both alleles of a multi-allelic site', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'snps', column: 'snp', step: 'resolve:rsid', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('新しい列 grch38_variant');
    expect(r.text).toContain('結果あり 2件');
    expect(r.text).toContain('結果なし 1件');
  });

  it('runs the TogoVar recipe on the new column', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: 'snps', column: 'grch38_variant', step: 'recipe:togovar_jp_frequency_clinical', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    // Three variants (rs671, two alleles of rs334) to both steps.
    const sparql = sent.map((b) => new URLSearchParams(b).get('query') ?? '').filter((q) => /VALUES \?variant /.test(q));
    expect(sparql).toHaveLength(1);
    expect(valuesItems(sparql[0]!, 'variant')).toHaveLength(3);
  });

  it('exports one row per variant, with the rsID row kept for an unknown rsID', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 'snps' });
    assertNoValues(r.text);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const rows: unknown[][] = [];
    wb.getWorksheet('結果')!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
    const h = rows[0] as string[];
    const col = (n: string) => h.indexOf(n);
    const of = (snp: string) => rows.filter((x) => x[0] === snp);
    expect(of('rs671').map((x) => [x[col('grch38_variant')], x[col('most_severe_consequence')], x[col('clinvar_significance')], x[col('tommo_af')]])).toEqual([
      ['12-111803962-G-A', 'missense_variant', 'drug response', 0.193059],
    ]);
    expect(of('RS334').map((x) => [x[col('grch38_variant')], x[col('clinvar_significance')]])).toEqual([
      ['11-5227002-T-A', 'Pathogenic'],
      ['11-5227002-T-G', undefined],
    ]);
    expect(of('rs999999999')).toHaveLength(1);
    expect(of('rs999999999')[0]![col('resolve_rsid_status')]).toBe('なし');
    expect(of('chr1:100:A:G')[0]![col('resolve_rsid_status')]).toBe('形式不一致');
  });
});
