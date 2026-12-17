import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { registerAllTools } from '../src/tools/index.js';
import { openTable } from '../src/table/open.js';
import { readManifest, writeManifest } from '../src/table/manifest.js';
import { readPlan } from '../src/plan/plan.js';
import { readSendLog } from '../src/plan/sendlog.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { withoutPlanIds } from './leak.js';

const ws = mkdtempSync(join(tmpdir(), 'togobridge-plan-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-plan-data-'));

// UniProt-shaped markers (Q1ZQ00..Q1ZQ29) that must never reach model text.
const ITEMS = Array.from({ length: 30 }, (_, i) => `Q1ZQ${String(i).padStart(2, '0')}`);
const MARKERS = ['Q1ZQ', 'zqmark'];

let server: Server;
let hits = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits++;
      const q = new URLSearchParams(body).get('query') ?? '';
      const block = /VALUES \?protein \{([^}]*)\}/.exec(q)?.[1] ?? '';
      const ids = [...block.matchAll(/uniprot\/([A-Z0-9]+)>/g)].map((m) => m[1]!);
      const bindings = ids
        .filter((id) => id !== 'Q1ZQ00') // no GO terms for this one
        .map((id) => ({
          protein: { type: 'uri', value: `http://purl.uniprot.org/uniprot/${id}` },
          goTerm: { type: 'uri', value: 'http://purl.obolibrary.org/obo/GO_0005515' },
          label: { type: 'literal', value: 'protein binding' },
        }));
      res.setHeader('Content-Type', 'application/sparql-results+json');
      const send = () => res.end(JSON.stringify({ head: { vars: ['protein', 'goTerm', 'label'] }, results: { bindings } }));
      if (req.url?.includes('slow')) setTimeout(send, 400);
      else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
  process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `uniprot=http://127.0.0.1:${port}/sparql`;
  delete process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'];

  const lines = ['protein,expr,note'];
  ITEMS.forEach((id, i) => lines.push(`${id},${(i * 1.5).toFixed(2)},zqmark-${i}`));
  lines.push('zqmark-bad-id,1.0,zqmark-x'); // does not match the UniProt pattern
  lines.push(`${ITEMS[1]},2.0,zqmark-dup`); // duplicate value
  writeFileSync(join(data, 'deg.csv'), lines.join('\n') + '\n');
  await openTable(join(data, 'deg.csv'));
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function connect(): Promise<Client> {
  const s = new McpServer({ name: 'togobridge-test', version: '0' });
  registerAllTools(s);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.connect(a);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(b);
  return c;
}

type Result = { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; r: Result }> {
  const r = (await c.callTool({ name, arguments: args })) as Result;
  return { text: r.content.map((x) => x.text ?? '').join('\n'), r };
}

function assertNoValues(text: string): void {
  for (const m of MARKERS) expect(withoutPlanIds(text)).not.toContain(m);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

async function confirm(): Promise<void> {
  const m = (await readManifest('deg'))!;
  for (const c of m.columns) {
    if (c.name === 'protein') {
      c.role = 'identifier';
      c.kind = 'uniprot';
    }
  }
  m.confirmed = true;
  await writeManifest(m);
}

describe('plans', () => {
  it('refuses columns that are not confirmed or of the wrong kind', async () => {
    const c = await connect();
    let r = await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' });
    expect(r.r.isError).toBe(true);
    expect(r.text).toContain('未確定');
    await confirm();
    r = await call(c, 'plan_fetch', { table: 'deg', column: 'note', step: 'recipe:uniprot_go_terms' });
    expect(r.r.isError).toBe(true);
    assertNoValues(r.text);
  });

  it('lists recipes without values', async () => {
    const c = await connect();
    const r = await call(c, 'list_recipes', { kind: 'uniprot' });
    expect(r.text).toContain('uniprot_go_terms');
  });

  it('plans without sending, shows the items only to the view, runs from the view, and logs', async () => {
    hits = 0;
    const c = await connect();
    const planned = await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' });
    expect(planned.r.isError).toBeFalsy();
    assertNoValues(planned.text);
    // The leak checks' plan-ID pattern matches the IDs the server issues.
    expect(planned.text).toMatch(/送信計画 p\d/);
    expect(withoutPlanIds(planned.text)).not.toMatch(/送信計画 p\d/);
    expect(planned.text).toContain('送る項目 30件');
    expect(planned.text).toContain('送らない 1件');
    expect(hits).toBe(0);
    const id = String(planned.r.structuredContent?.['plan_id']);

    // execute=true is ignored while confirmation is on.
    const ex = await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms', execute: true });
    expect(ex.text).toContain('execute は使えません');
    expect(hits).toBe(0);

    // The view (app-only tool) sees the full list.
    const view = JSON.parse((await call(c, 'get_plan', { plan_id: id })).text);
    expect(view.plan.items).toEqual(ITEMS);
    expect(view.plan.rejected).toEqual(['zqmark-bad-id']);

    const run = await call(c, 'run_plan', { plan_id: id });
    expect(run.r.isError).toBeFalsy();
    assertNoValues(run.text);
    expect(run.text).toContain('完了');
    expect(run.text).toContain('結果あり 29件');
    expect(run.text).toContain('結果なし 1件');
    expect(hits).toBe(1); // 30 items, batch_size 200

    const status = await call(c, 'get_plan_status', { plan_id: id });
    assertNoValues(status.text);

    // Item lists leave the plan file once executed.
    const p = (await readPlan(id))!;
    expect(p.items).toBeUndefined();
    expect(p.rejected).toBeUndefined();
    expect(readFileSync(join(ws, 'plans', `${id}.json`), 'utf8')).not.toContain('Q1ZQ');

    // The send log holds what was sent, and the model-visible texts.
    const log = await readSendLog();
    const batches = log.filter((x) => x.type === 'batch' && x.plan_id === id);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ sent: true, n_items: 30, http_status: 200 });
    const texts = log.filter((x) => x.type === 'model_text').map((x) => (x as { text: string }).text);
    expect(texts).toContain(run.text);
    expect(texts).toContain(planned.text);

    // Running again is refused.
    const again = await call(c, 'run_plan', { plan_id: id });
    expect(again.r.isError).toBe(true);

    const work = await call(c, 'list_work', {});
    expect(work.text).toContain(id);
    assertNoValues(work.text);
  });

  it('reuses cached results in a new plan and logs them as not sent', async () => {
    hits = 0;
    const c = await connect();
    const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    const run = await call(c, 'run_plan', { plan_id: id });
    expect(run.text).toContain('以前の結果を再利用 30件');
    expect(hits).toBe(0);
    const hit = (await readSendLog()).find((x) => x.type === 'cache_hit' && x.plan_id === id);
    expect(hit).toMatchObject({ sent: false, n_items: 30 });
  });

  it('tells the model about other plans still waiting on the table', async () => {
    const c = await connect();
    const planId = async () => String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    const a = await planId();
    const b = await planId();
    const before = await call(c, 'get_plan_status', { plan_id: a });
    const n = Number(/計画がほかに ([0-9]+)件/.exec(before.text)?.[1]);
    expect(n).toBeGreaterThanOrEqual(1);
    assertNoValues(before.text);
    await call(c, 'discard_plan', { plan_id: b });
    const after = await call(c, 'get_plan_status', { plan_id: a });
    expect(after.text.includes('計画がほかに') ? Number(/計画がほかに ([0-9]+)件/.exec(after.text)?.[1]) : 0).toBe(n - 1);
    await call(c, 'discard_plan', { plan_id: a });
  });

  it('discards a plan without sending', async () => {
    const c = await connect();
    const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    const d = await call(c, 'discard_plan', { plan_id: id });
    assertNoValues(d.text);
    expect((await readPlan(id))?.items).toBeUndefined();
    expect((await call(c, 'run_plan', { plan_id: id })).r.isError).toBe(true);
  });

  it('runs a plan in another process than the one that built it', { timeout: 60_000 }, async () => {
    // Another endpoint path, so nothing is cached and the child has to send.
    const port = (server.address() as AddressInfo).port;
    process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `uniprot=http://127.0.0.1:${port}/sparql2`;
    hits = 0;
    const c = await connect();
    const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/helpers/run-plan.ts', id], { env: process.env });
    const child = JSON.parse(stdout) as { state: string; pid: number };
    expect(child.state).toBe('done');
    expect(child.pid).not.toBe(process.pid);
    expect(hits).toBe(1);
    const status = await call(c, 'get_plan_status', { plan_id: id });
    expect(status.text).toContain('完了');
    expect(status.text).toContain('結果あり 29件');
  });

  it('refuses to run when the recipe changed after planning', async () => {
    const c = await connect();
    const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    const b = JSON.parse(readFileSync('recipes/bundle.json', 'utf8'));
    b.recipes.find((r: { id: string }) => r.id === 'uniprot_go_terms').sha256 = '0'.repeat(64);
    const alt = join(data, 'bundle.json');
    writeFileSync(alt, JSON.stringify(b));
    process.env['TOGOBRIDGE_RECIPE_BUNDLE'] = alt;
    try {
      const r = await call(c, 'run_plan', { plan_id: id });
      expect(r.r.isError).toBe(true);
      expect(r.text).toContain('更新されました');
    } finally {
      delete process.env['TOGOBRIDGE_RECIPE_BUNDLE'];
    }
  });

  it('runs at once with execute=true only when confirmation is off', async () => {
    process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
    try {
      const c = await connect();
      const r = await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms', execute: true });
      expect(r.text).toContain('そのまま実行しました');
      assertNoValues(r.text);
      const p = (await readPlan(String(r.r.structuredContent?.['plan_id'])))!;
      expect(p.state).toBe('done');
    } finally {
      delete process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'];
    }
  });

  it('marks a plan failed when the endpoint is no longer allowed, without connecting', async () => {
    hits = 0;
    const c = await connect();
    const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
    process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = 'rdfportal.org';
    try {
      // Point the plan at an endpoint path with nothing cached, so the run has to send.
      const p0 = (await readPlan(id))!;
      p0.steps[0]!.endpoint = p0.steps[0]!.endpoint.replace(/\/sparql2?$/, '/sparql3');
      writeFileSync(join(ws, 'plans', `${id}.json`), JSON.stringify(p0));
      const r = await call(c, 'run_plan', { plan_id: id });
      expect(r.text).toContain('失敗');
      expect(r.text).toContain('allowed_endpoints');
      expect(hits).toBe(0);
    } finally {
      process.env['TOGOBRIDGE_ALLOWED_ENDPOINTS'] = '127.0.0.1';
    }
  });

  it('goes on in the background when a run takes longer than the wait, and the view follows it', async () => {
    const port = (server.address() as AddressInfo).port;
    const before = process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'];
    process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `uniprot=http://127.0.0.1:${port}/slow`;
    process.env['TOGOBRIDGE_RUN_WAIT_MS'] = '50';
    try {
      hits = 0;
      const c = await connect();
      const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
      const run = await call(c, 'run_plan', { plan_id: id });
      expect(run.r.isError).toBeFalsy();
      assertNoValues(run.text);
      expect(run.text).toContain('実行中');
      expect(run.text).toContain('バックグラウンド');
      // The model is asked to wait for the user, not to poll (in a chat with a shell it ran `sleep` and polled).
      expect(run.text).toContain('利用者がそれを知らせるまで待ってください');
      expect(run.text).not.toMatch(/秒以上あけて/);
      expect((await readPlan(id))?.state).toBe('running');

      // A second click (or another process) cannot start it again.
      const again = await call(c, 'run_plan', { plan_id: id });
      expect(again.r.isError).toBe(true);
      expect(again.text).toContain('実行中');
      const status = await call(c, 'get_plan_status', { plan_id: id });
      assertNoValues(status.text);
      expect(status.text).toContain('実行中');
      // Views opened by get_plan_status know it, to stay small and not report the end.
      expect(status.r.structuredContent).toMatchObject({ plan_id: id, view: 'status' });

      // The view polls get_plan until the run ends.
      let plan: { state: string; progress?: unknown; items?: unknown } | undefined;
      for (let i = 0; i < 50; i++) {
        plan = JSON.parse((await call(c, 'get_plan', { plan_id: id })).text).plan;
        if (plan?.state !== 'running') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(plan?.state).toBe('done');
      expect(plan?.progress).toBeUndefined();
      expect(plan?.items).toBeUndefined();
      expect(hits).toBe(1);
      const end = await call(c, 'get_plan_status', { plan_id: id });
      assertNoValues(end.text);
      expect(end.text).toContain('完了');
      expect(end.text).toContain('結果あり 29件');
    } finally {
      process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = before;
      delete process.env['TOGOBRIDGE_RUN_WAIT_MS'];
    }
  });

  it('turns a run whose process is gone into partial, and sends it again', async () => {
    const port = (server.address() as AddressInfo).port;
    const before = process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'];
    process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = `uniprot=http://127.0.0.1:${port}/sparql4`;
    try {
      hits = 0;
      const c = await connect();
      const id = String((await call(c, 'plan_fetch', { table: 'deg', column: 'protein', step: 'recipe:uniprot_go_terms' })).r.structuredContent?.['plan_id']);
      const file = join(ws, 'plans', `${id}.json`);
      const p0 = JSON.parse(readFileSync(file, 'utf8'));
      p0.state = 'running';
      p0.progress = { batches_done: 0 };
      writeFileSync(file, JSON.stringify(p0));

      // A fresh lock: its process is alive, so the plan stays running.
      const lock = `${file}.lock`;
      writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString() }));
      expect((await call(c, 'get_plan_status', { plan_id: id })).text).toContain('実行中');
      expect((await call(c, 'run_plan', { plan_id: id })).r.isError).toBe(true);

      // Not touched for 10 minutes: the process is gone.
      const old = new Date(Date.now() - 10 * 60_000);
      utimesSync(lock, old, old);
      const status = await call(c, 'get_plan_status', { plan_id: id });
      assertNoValues(status.text);
      expect(status.text).toContain('一部未取得');
      expect(status.text).toContain('途中で止まりました');
      const log = await readSendLog();
      expect(log.find((x) => x.type === 'run' && x.plan_id === id && x.event === 'end')).toMatchObject({ state: 'partial', interrupted: true });

      const work = await call(c, 'list_work', {});
      assertNoValues(work.text);

      const run = await call(c, 'run_plan', { plan_id: id });
      expect(run.r.isError).toBeFalsy();
      expect(run.text).toContain('完了');
      expect(hits).toBe(1);
    } finally {
      process.env['TOGOBRIDGE_ENDPOINT_OVERRIDES'] = before;
    }
  });
});
