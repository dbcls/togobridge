// BLAST hit tables (example 4 candidate, docs/specs.md §5.7): parser, roles
// from field labels, identifier forms, routes by form, reasons in the
// export, and no accession in any model-visible text.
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

import { parseBlast, BlastError, looksLikeBlast } from '../src/table/blast.js';
import { accessionKind, countKinds } from '../src/table/idkind.js';
import { classifyColumn, KIND_LABEL_JA } from '../src/table/classify.js';
import { openTable, summarizeOpen } from '../src/table/open.js';
import { NO_FILE_READING_JA } from '../src/tools/messages.js';
import { readManifest, sendableColumns, writeManifest } from '../src/table/manifest.js';
import { sourceKey } from '../src/fetch/togoid.js';
import { convertOp, conversionTargets } from '../src/ops/registry.js';
import { readSendLog } from '../src/plan/sendlog.js';
import { registerAllTools } from '../src/tools/index.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { withoutPlanIds } from './leak.js';

const EX = join(import.meta.dirname, '..', 'examples', 'blast_hits');
const BLASTN = join(EX, '4C1ZDRK0016-Alignment.txt');
const BLASTP = join(EX, '4C217A5G016-Alignment.txt');

const subjects = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => l.split('\t')[1]!);

// ---------------------------------------------------------------- parser

describe('parseBlast', () => {
  it('reads the Web BLAST hit tables (text) as they arrive', () => {
    const n = parseBlast(readFileSync(BLASTN, 'utf8'));
    expect(n.program).toBe('blastn');
    expect(n.database).toBe('core_nt');
    expect(n.fields).toEqual(['query acc.ver', 'subject acc.ver', '% identity', 'alignment length', 'mismatches', 'gap opens', 'q. start', 'q. end', 's. start', 's. end', 'evalue', 'bit score']);
    expect(n.rows).toHaveLength(100);
    expect(n.n_queries).toBe(1);
    expect(n.n_expected).toBe(100);
    expect(n.query_column_added).toBe(false);

    const p = parseBlast(readFileSync(BLASTP, 'utf8'));
    expect(p.program).toBe('blastp');
    expect(p.fields).toHaveLength(13);
    expect(p.fields.at(-1)).toBe('% positives');
    expect(p.rows).toHaveLength(100);
    expect(p.rows[0]![1]).toBe('8YO3_C');
  });

  it('reads several queries (command-line -outfmt 7) and adds the query when the fields lack it', () => {
    const text = [
      '# BLASTN 2.15.0+',
      '# Query: seqA local sample',
      '# Database: nt',
      '# Fields: subject acc.ver, % identity, evalue',
      '# 2 hits found',
      'KU316102.1\t99.1\t0.0',
      'OQ848548.1\t98.0\t1e-50',
      '# BLASTN 2.15.0+',
      '# Query: seqB',
      '# Database: nt',
      '# 0 hits found',
      '# BLASTN 2.15.0+',
      '# Query: seqC',
      '# Database: nt',
      '# Fields: subject acc.ver, % identity, evalue',
      '# 1 hits found',
      'MG642043.1\t97.0\t2e-10',
      '# BLAST processed 3 queries',
    ].join('\n');
    expect(looksLikeBlast(text)).toBe(true);
    const b = parseBlast(text);
    expect(b.program).toBe('blastn');
    expect(b.n_queries).toBe(3);
    expect(b.n_expected).toBe(3);
    expect(b.query_column_added).toBe(true);
    expect(b.fields[0]).toBe('query');
    expect(b.rows.map((r) => [r[0], r[1]])).toEqual([
      ['seqA', 'KU316102.1'],
      ['seqA', 'OQ848548.1'],
      ['seqC', 'MG642043.1'],
    ]);
  });

  it('reads the comma-separated variant', () => {
    const text = readFileSync(BLASTN, 'utf8').replace(/\t/g, ',');
    const b = parseBlast(text);
    expect(b.rows).toHaveLength(100);
    expect(b.rows[1]![1]).toBe('OQ848548.1');
  });

  it('refuses what it cannot read without guessing', () => {
    expect(looksLikeBlast('query,subject\nA,B\n')).toBe(false);
    expect(() => parseBlast('# blastn\nKU316102.1\t99\n')).toThrow(BlastError);
    expect(() => parseBlast('# blastn\n# Fields: subject acc.ver, evalue\nKU316102.1\t1\t2\n')).toThrow(/列の数/);
    expect(() =>
      parseBlast('# blastn\n# Query: a\n# Fields: subject acc.ver, evalue\nX12345.1\t1\n# Query: b\n# Fields: subject acc.ver, bit score\nX12345.1\t1\n'),
    ).toThrow(/異なります/);
    expect(() => parseBlast('# blastn\n# blastp\n# Fields: subject acc.ver\nX12345.1\n')).toThrow(/複数/);
  });
});

// ---------------------------------------------------------------- forms

describe('identifier forms', () => {
  it('counts the sample files by form (fixture)', () => {
    const k = (path: string) => Object.fromEntries(countKinds(subjects(path)).map((x) => [x.kind, x.n]));
    // blastn: every hit is an INSDC record except the self-hit, a RefSeq genome.
    expect(k(BLASTN)).toEqual({ insdc_nucleotide: 99, refseq_nucleotide: 1 });
    // blastp: RefSeq YP_ 24, WP_ 12, NP_ 6; one PDB chain; INSDC proteins in both forms.
    expect(k(BLASTP)).toEqual({ pdb_chain: 1, refseq_protein: 42, insdc_protein: 41, insdc_protein_7: 16 });
    const rs = subjects(BLASTP).filter((x) => accessionKind(x) === 'refseq_protein');
    expect(['YP_', 'WP_', 'NP_'].map((p) => rs.filter((x) => x.startsWith(p)).length)).toEqual([24, 12, 6]);
  });

  it('resolves overlapping shapes in order', () => {
    expect(accessionKind('8YO3_C')).toBe('pdb_chain');
    expect(accessionKind('NC_001781.1')).toBe('refseq_nucleotide');
    expect(accessionKind('NZ_CP012345.1')).toBe('refseq_nucleotide');
    expect(accessionKind('YP_010100662.1')).toBe('refseq_protein');
    expect(accessionKind('WPK35270.1')).toBe('insdc_protein');
    expect(accessionKind('ELF3490101.1')).toBe('insdc_protein_7');
    expect(accessionKind('P12345')).toBe('uniprot'); // unversioned one-letter: UniProt
    expect(accessionKind('P12345.1')).toBe('insdc_nucleotide');
    expect(accessionKind('KU316102.1')).toBe('insdc_nucleotide');
    expect(accessionKind('KU316102')).toBe('insdc_nucleotide_unversioned');
    expect(accessionKind('seq_1')).toBe('unknown');
  });

  it('classifies accession columns only with versions', () => {
    expect(classifyColumn('acc', subjects(BLASTN)).kind).toBe('nucleotide_accession');
    expect(classifyColumn('acc', subjects(BLASTP)).kind).toBe('protein_accession');
    // Unversioned one-letter accessions stay UniProt.
    expect(classifyColumn('acc', ['P01308', 'P69905', 'Q9Y2K2']).kind).toBe('uniprot');
  });

  it('maps TogoID source forms of accessions back to items', () => {
    expect(sourceKey('refseq_protein', 'YP_010100662.1')).toBe('YP_010100662');
    expect(sourceKey('insdc_cds', 'WPK35270.1')).toBe('WPK35270');
    expect(sourceKey('pdb', '8yo3')).toBe('8YO3');
  });

  it('routes protein accessions by form; UniProt converts to PDB', () => {
    expect(conversionTargets('protein_accession')).toEqual(['uniprot']);
    expect(conversionTargets('uniprot')).toContain('pdb');
    const op = convertOp('protein_accession', 'uniprot')!;
    expect(op.steps.map((s) => (s.type === 'togoid' ? s.route[0] : s.type))).toEqual(['refseq_protein', 'insdc_cds']);
    expect(convertOp('protein_accession', 'pdb')).toBeUndefined();
  });

  it('lists every column kind in the column view', () => {
    const html = readFileSync(join(import.meta.dirname, '..', 'src', 'ui', 'columns.html'), 'utf8');
    for (const k of Object.keys(KIND_LABEL_JA)) expect(html).toContain(`['${k}', '${KIND_LABEL_JA[k as keyof typeof KIND_LABEL_JA]}']`);
  });
});

// ---------------------------------------------------------------- end to end

const ws = mkdtempSync(join(tmpdir(), 'togobridge-blast-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-blast-data-'));

/** UniProt accession for the i-th RefSeq hit (fake TogoID); WP_ hits have none, as on the live service. */
const fakeUniprot = (i: number) => `A0Z${String(i).padStart(2, '0')}1Z${String(i).padStart(2, '0')}1`;
const RS = subjects(BLASTP).filter((x) => accessionKind(x) === 'refseq_protein').map((x) => x.replace(/\.\d+$/, ''));
const INSDC_P = subjects(BLASTP).filter((x) => accessionKind(x) === 'insdc_protein').map((x) => x.replace(/\.\d+$/, ''));
const TOGOID: Record<string, Record<string, string[]>> = {
  'refseq_protein,uniprot': Object.fromEntries(RS.flatMap((x, i) => (x.startsWith('WP_') ? [] : [[x, [x === 'NP_049621' ? 'P09176' : fakeUniprot(i)]]]))),
  'insdc_cds,uniprot': { [INSDC_P[0]!]: ['Q9ZZZ1'] },
  'uniprot,pdb': { P09176: ['8YO3', '8YO4'] },
};
const MISSING_IN_DDBJ = new Set(['PQ591399.1']);

let server: Server;
let port = 0;
const hits = { togoid: [] as Array<{ route: string; ids: string[] }>, ddbj: [] as string[][] };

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
        hits.togoid.push({ route, ids });
        const results: string[][] = [];
        for (const id of ids) {
          const key = id.replace(/\.\d+$/, ''); // TogoID drops versions and echoes the bare form
          for (const t of TOGOID[route]?.[key] ?? []) results.push([key, t]);
        }
        res.end(JSON.stringify({ ids, results, route: route.split(',') }));
        return;
      }
      if (url.startsWith('/ddbj')) {
        const q = new URLSearchParams(body).get('query') ?? '';
        const ids = [...(/VALUES \?entry \{([^}]*)\}/.exec(q)?.[1] ?? '').matchAll(/insdc\/([A-Z0-9_.]+)>/g)].map((x) => x[1]!);
        hits.ddbj.push(ids);
        const bindings = ids
          .filter((id) => !MISSING_IN_DDBJ.has(id))
          .map((id) => ({
            entry: { type: 'uri', value: `http://identifiers.org/insdc/${id}` },
            id: { type: 'literal', value: id },
            organism: { type: 'literal', value: 'zqorg virus' },
            definition: { type: 'literal', value: `zqdef strain of ${id}` },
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
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = [`togoid=http://127.0.0.1:${port}/togoid/convert`, `ddbj=http://127.0.0.1:${port}/ddbj`].join(',');
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
  delete process.env['TOGOBRIDGE_EXCLUDED_COLUMNS'];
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

/** Every accession of both files, the fake UniProt and PDB IDs and the fake DDBJ text. */
const SECRETS = [
  ...new Set([...subjects(BLASTN), ...subjects(BLASTP), ...subjects(BLASTP).map((x) => x.replace(/\.\d+$/, ''))]),
  ...Object.values(TOGOID).flatMap((m) => Object.values(m).flat()),
  'zqorg',
  'zqdef',
];

function assertNoValues(text: string): void {
  const t = withoutPlanIds(text);
  for (const v of SECRETS) expect(t, v).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

async function confirm(table: string): Promise<void> {
  const m = (await readManifest(table))!;
  m.confirmed = true;
  await writeManifest(m);
}

const rowsOf = (sheet: ExcelJS.Worksheet) => {
  const out: unknown[][] = [];
  sheet.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
  return out;
};

describe('open_table on BLAST hit tables', () => {
  it('assigns roles from the field labels and excludes the query column by default', async () => {
    const c = await connect();
    const r = await call(c, 'open_table', { path: BLASTN });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('BLAST（blastn）のヒット表');
    expect(r.text).toContain('100行 × 12列');
    expect(r.text).toContain('［既定で送信しない］');

    const m = (await readManifest('t_4c1zdrk0016_alignment'))!;
    expect(m.source.format).toBe('blast');
    expect(m.source.blast).toMatchObject({ program: 'blastn', n_queries: 1, n_expected: 100 });
    const col = (n: string) => m.columns.find((x) => x.name === n)!;
    expect(col('subject acc.ver')).toMatchObject({ role: 'identifier', kind: 'nucleotide_accession', confidence: 'HIGH', excluded: false });
    expect(col('subject acc.ver').evidence).toContain('100%');
    expect(col('query acc.ver')).toMatchObject({ role: 'identifier', kind: 'nucleotide_accession', excluded: true });
    expect(col('query acc.ver').excluded_reason).toContain('照会配列');
    for (const n of ['% identity', 'alignment length', 'mismatches', 'gap opens', 'q. start', 'q. end', 's. start', 's. end', 'evalue', 'bit score']) {
      expect(col(n).role, n).toBe('measurement');
      expect(col(n).samples, n).toBeUndefined();
    }
    await confirm(m.table);
    expect(sendableColumns((await readManifest(m.table))!).map((x) => x.name)).toEqual(['subject acc.ver']);
    const q = await call(c, 'plan_fetch', { table: m.table, column: 'query acc.ver', step: 'recipe:insdc_entry' });
    expect(q.isError).toBe(true);
  });

  it('warns when the rows do not add up to the hits the header announced', async () => {
    const cut = readFileSync(BLASTP, 'utf8').split('\n').slice(0, 60).join('\n');
    const path = join(data, 'cut-Alignment.txt');
    writeFileSync(path, cut);
    const { manifest } = await openTable(path);
    expect(manifest.n_rows).toBe(53);
    const text = summarizeOpen(manifest);
    expect(text).toContain('ヒットは100件ですが、読めた行は53行');
    expect(text).toContain(NO_FILE_READING_JA);
    assertNoValues(text);
  });

  it('lets the user include the query column from the view', async () => {
    const c = await connect();
    await call(c, 'open_table', { path: BLASTP });
    const t = 't_4c217a5g016_alignment';
    const m = (await readManifest(t))!;
    const r = await call(c, 'set_column_roles', {
      table: t,
      columns: m.columns.map((x) => ({ name: x.name, role: x.role, ...(x.kind ? { kind: x.kind } : {}), excluded: x.name === 'query acc.ver' ? false : x.excluded })),
    });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    const after = (await readManifest(t))!;
    const qc = after.columns.find((x) => x.name === 'query acc.ver')!;
    expect(qc.excluded).toBe(false);
    expect(qc.excluded_reason).toBeUndefined();
    // Back to the default for the rest of the tests.
    qc.excluded = true;
    await writeManifest(after);
  });
});

describe('4A: nucleotide hits → DDBJ entries', () => {
  it('sends INSDC records only, in batches of 25, and never the RefSeq self-hit', async () => {
    hits.ddbj.length = 0;
    const c = await connect();
    const t = 't_4c1zdrk0016_alignment';
    const r = await call(c, 'plan_fetch', { table: t, column: 'subject acc.ver', step: 'recipe:insdc_entry', execute: true });
    expect(r.isError, r.text).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('送る項目 99件、形式が合わず送らない 1件（RefSeq 塩基配列 1）');
    expect(r.text).toContain('結果あり 98件');
    expect(hits.ddbj.map((b) => b.length)).toEqual([25, 25, 25, 24]);
    expect(hits.ddbj.flat()).not.toContain('NC_001781.1');

    const s = await call(c, 'summarize', { table: t });
    assertNoValues(s.text);
    expect(s.text).toContain('結果あり 98行');
  });

  it('exports each unresolved hit with its reason', async () => {
    const c = await connect();
    const r = await call(c, 'export', { table: 't_4c1zdrk0016_alignment' });
    assertNoValues(r.text);
    expect(r.text).toContain(NO_FILE_READING_JA);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const un = rowsOf(wb.getWorksheet('未解決')!);
    expect(un[0]).toEqual(['手順', '列', '値', '状態', '理由', '行数', '候補（あいまいな場合）', '計画']);
    const by = (v: string) => un.find((x) => x[2] === v)!;
    expect(by('NC_001781.1')[3]).toBe('形式不一致');
    expect(by('NC_001781.1')[4]).toContain('RefSeq の塩基配列は INSDC のエントリではない');
    expect(by('PQ591399.1')[3]).toBe('なし');
    expect(by('PQ591399.1')[4]).toContain('INSDC 塩基配列');
    const res = rowsOf(wb.getWorksheet('結果')!);
    const h = res[0] as string[];
    expect(h).toContain('insdc_organism');
    expect(h).toContain('insdc_definition');
    expect(res[2]![h.indexOf('insdc_definition')]).toBe('zqdef strain of OQ848548.1');
  });
});

describe('4B: protein hits → UniProt by form → PDB', () => {
  const t = 't_4c217a5g016_alignment';

  it('sends each form only to its own TogoID route; other forms are never sent', async () => {
    await confirm(t);
    hits.togoid.length = 0;
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: t, column: 'subject acc.ver', step: 'convert:uniprot', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('項目の形式ごとに送り先の経路を分けます: RefSeq タンパク質、INSDC タンパク質');
    expect(r.text).toContain('送る項目 83件、形式が合わず送らない 17件（PDB の鎖 1、INSDC タンパク質（3文字＋7桁） 16）');
    expect(r.text).toContain('形式ごとの結果あり: RefSeq タンパク質 30/42件、INSDC タンパク質 1/41件');
    expect(r.text).toContain('新しい列 uniprot（UniProt）');

    const byRoute = (route: string) => hits.togoid.filter((h) => h.route === route).flatMap((h) => h.ids);
    expect(byRoute('refseq_protein,uniprot').every((x) => accessionKind(x) === 'refseq_protein')).toBe(true);
    expect(byRoute('refseq_protein,uniprot')).toHaveLength(42);
    expect(byRoute('insdc_cds,uniprot').every((x) => accessionKind(x) === 'insdc_protein')).toBe(true);
    expect(byRoute('insdc_cds,uniprot')).toHaveLength(41);
    const sent = hits.togoid.flatMap((h) => h.ids);
    expect(sent).not.toContain('8YO3_C');
    expect(sent.some((x) => accessionKind(x) === 'insdc_protein_7')).toBe(false);
  });

  it('chains UniProt → PDB from the new column', async () => {
    const c = await connect();
    const r = await call(c, 'plan_fetch', { table: t, column: 'uniprot', step: 'convert:pdb', execute: true });
    expect(r.isError).toBe(false);
    assertNoValues(r.text);
    expect(r.text).toContain('結果あり 1件');
    expect(r.text).toContain('新しい列 pdb（PDB ID）');
  });

  it('explains every unresolved hit, by form, in the export', async () => {
    const c = await connect();
    const s = await call(c, 'summarize', { table: t });
    assertNoValues(s.text);
    const r = await call(c, 'export', { table: t });
    assertNoValues(r.text);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(/書き出しました: (.+\.xlsx)/.exec(r.text)![1]!);
    const un = rowsOf(wb.getWorksheet('未解決')!).filter((x) => x[0] === 'convert:protein_accession:uniprot');
    const by = (v: string) => un.find((x) => x[2] === v)!;
    expect(by('8YO3_C')[4]).toContain('PDB の鎖は送りません');
    expect(by('ELF3490101.1')[4]).toContain('3文字＋7桁');
    expect(by('WP_229511141.1')[3]).toBe('なし');
    expect(by('WP_229511141.1')[4]).toContain('RefSeq タンパク質');
    // 100 hits: 31 resolved, 52 without a UniProt entry, 17 never sent.
    expect(un.length).toBe(52 + 17);
    const res = rowsOf(wb.getWorksheet('結果')!);
    const h = res[0] as string[];
    // P09176 has two PDB entries: its row is kept twice (1:N preserved), so 101 rows.
    expect(res.length - 1).toBe(101);
    expect(res.filter((x) => x[h.indexOf('uniprot')] === 'P09176').map((x) => x[h.indexOf('pdb')])).toEqual(['8YO3', '8YO4']);
    const sent = rowsOf(wb.getWorksheet('送信記録')!).filter((x) => x[1] === '分割送信');
    expect(sent.some((x) => String(x[9]).includes('8YO3_C'))).toBe(false);
  });

  it('logs the query column as never sent', async () => {
    const log = await readSendLog();
    const items = log.flatMap((x) => (x.type === 'batch' ? x.items : []));
    // The query accession (NP_049621.1) is also a subject hit, so it is sent as a subject;
    // the query of the blastn file (NC_001781.1) is never sent at all.
    expect(items).not.toContain('NC_001781.1');
  });
});
