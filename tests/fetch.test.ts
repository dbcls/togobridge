import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { FetchError, HttpClient, checkDestination, hostAllowed } from '../src/fetch/http.js';
import { cacheKey, cacheLookup, cacheStore } from '../src/fetch/cache.js';
import { runSparqlStep, type BatchRecord } from '../src/fetch/sparql.js';
import type { BundleRecipe } from '../src/recipes/types.js';

// ---------------------------------------------------------------- fake server

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>;
let handler: Handler = (_q, _b, res) => res.end('{}');
let server: Server;
let base = '';
let inFlight = 0;
let maxInFlight = 0;
let hits = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      hits++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await handler(req, body, res);
      } finally {
        inFlight--;
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

function reset(h: Handler): void {
  handler = h;
  hits = 0;
  inFlight = 0;
  maxInFlight = 0;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleeps: number[] = [];
function client(extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}): HttpClient {
  sleeps.length = 0;
  return new HttpClient({
    allowedHosts: ['127.0.0.1'],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
}

// ---------------------------------------------------------------- http.ts

describe('destinations', () => {
  it('allows listed hosts and their subdomains only', () => {
    expect(hostAllowed('rdfportal.org', ['rdfportal.org'])).toBe(true);
    expect(hostAllowed('www.rdfportal.org', ['rdfportal.org'])).toBe(true);
    expect(hostAllowed('evilrdfportal.org', ['rdfportal.org'])).toBe(false);
    expect(hostAllowed('rdfportal.org.evil.com', ['rdfportal.org'])).toBe(false);
  });

  it('refuses unlisted hosts, plain HTTP off loopback, and credentials', () => {
    const allowed = ['rdfportal.org', '127.0.0.1'];
    expect(() => checkDestination('https://example.com/sparql', allowed)).toThrow(FetchError);
    expect(() => checkDestination('http://rdfportal.org/sib/sparql', allowed)).toThrow(/protocol/);
    expect(() => checkDestination('https://u:p@rdfportal.org/sib/sparql', allowed)).toThrow(/credentials/);
    expect(() => checkDestination('ftp://rdfportal.org/x', allowed)).toThrow(FetchError);
    expect(checkDestination('https://rdfportal.org/sib/sparql', allowed).hostname).toBe('rdfportal.org');
    expect(checkDestination('http://127.0.0.1:1234/sparql', allowed).port).toBe('1234');
  });

  it('never opens a connection to a refused host', async () => {
    reset((_q, _b, res) => res.end('{}'));
    const c = new HttpClient({ allowedHosts: ['rdfportal.org'] });
    await expect(c.json(`${base}/x`)).rejects.toMatchObject({ kind: 'refused' });
    expect(hits).toBe(0);
  });
});

describe('retries', () => {
  it('retries 503 and 429 with backoff, honouring Retry-After', async () => {
    let n = 0;
    reset((_q, _b, res) => {
      n++;
      if (n === 1) {
        res.statusCode = 503;
        res.end('busy');
      } else if (n === 2) {
        res.statusCode = 429;
        res.setHeader('Retry-After', '3');
        res.end('slow down');
      } else res.end('{"ok":true}');
    });
    const r = await client({ baseDelayMs: 100 }).json(`${base}/x`);
    expect(r.data).toEqual({ ok: true });
    expect(r.attempts).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(50);
    expect(sleeps[0]).toBeLessThanOrEqual(100);
    expect(sleeps[1]).toBe(3000);
  });

  it('gives up after maxRetries', async () => {
    reset((_q, _b, res) => {
      res.statusCode = 502;
      res.end();
    });
    await expect(client({ maxRetries: 2 }).json(`${base}/x`)).rejects.toMatchObject({ kind: 'http', status: 502, attempts: 3 });
    expect(hits).toBe(3);
  });

  it('does not retry other 4xx', async () => {
    reset((_q, _b, res) => {
      res.statusCode = 400;
      res.end('bad query');
    });
    await expect(client().json(`${base}/x`)).rejects.toMatchObject({ kind: 'http', status: 400, attempts: 1 });
    expect(hits).toBe(1);
  });

  it('times out without retrying by default', async () => {
    reset(async (_q, _b, res) => {
      await wait(300);
      res.end('{}');
    });
    await expect(client({ timeoutMs: 50 }).json(`${base}/x`)).rejects.toMatchObject({ kind: 'timeout', attempts: 1 });
    expect(hits).toBe(1);
  });

  it('refuses to follow redirects', async () => {
    reset((_q, _b, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'https://example.com/');
      res.end();
    });
    await expect(client().json(`${base}/x`)).rejects.toBeInstanceOf(FetchError);
  });
});

describe('concurrency', () => {
  it('keeps at most `concurrency` requests in flight per host', async () => {
    reset(async (_q, _b, res) => {
      await wait(30);
      res.end('{}');
    });
    const c = client({ concurrency: 2 });
    await Promise.all(Array.from({ length: 7 }, () => c.json(`${base}/x`)));
    expect(hits).toBe(7);
    expect(maxInFlight).toBe(2);
  });

  it('spaces request starts for hosts with a minimum interval', async () => {
    reset((_q, _b, res) => res.end('{}'));
    const c = client({ hostPolicies: { '127.0.0.1': { concurrency: 5, minIntervalMs: 100 } } });
    await Promise.all(Array.from({ length: 4 }, () => c.json(`${base}/x`)));
    // Three of the four starts had to wait for their slot.
    expect(sleeps.filter((s) => s > 0)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------- cache.ts

describe('cache', () => {
  it('round-trips awkward values through the snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'togobridge-cache-'));
    const rows = [{ a: 'x,"y"\nz', b: '日本語 ラベル' }, { a: "it's" }];
    await cacheStore(root, 'k', 'https://e/sparql', [
      { item: 'I1', rows },
      { item: 'I2', rows: [] },
    ]);
    const got = await cacheLookup(root, 'k', 'https://e/sparql', ['I1', 'I2', 'I3']);
    expect(got.get('I1')).toEqual(rows);
    expect(got.get('I2')).toEqual([]);
    expect(got.has('I3')).toBe(false);
    expect((await cacheLookup(root, 'other', 'https://e/sparql', ['I1'])).size).toBe(0);
  });

  it('keys on recipe version, query and parameters', () => {
    const k = cacheKey('r', 1, 'a'.repeat(64), { t: 'X' });
    expect(cacheKey('r', 2, 'a'.repeat(64), { t: 'X' })).not.toBe(k);
    expect(cacheKey('r', 1, 'b'.repeat(64), { t: 'X' })).not.toBe(k);
    expect(cacheKey('r', 1, 'a'.repeat(64), { t: 'Y' })).not.toBe(k);
  });
});

// ---------------------------------------------------------------- sparql.ts

function recipe(endpoint: string, batchSize: number): BundleRecipe {
  return {
    id: 'fake_labels',
    version: 1,
    title_ja: 't',
    summary_ja: 's',
    input: { kind: 'uniprot', pattern: 'P[0-9]{5}' },
    params: [],
    steps: [
      {
        type: 'sparql',
        database: 'fake',
        example: 'ex',
        endpoint,
        example_sha256: '0'.repeat(64),
        example_verified: {},
        query: 'SELECT ?protein ?label WHERE {\n  VALUES ?protein { <http://x/P00001> }\n  ?protein <http://x/label> ?label .\n}\n',
        query_sha256: 'f'.repeat(64),
        bind: { variable: 'protein', term: '<http://x/{item}>', key_regex: 'http://x/(?<item>P[0-9]{5})' },
        params: [],
        batch_size: batchSize,
      },
    ],
    output: { aggregate: 'list', columns: [{ var: 'label', name: 'label', transform: 'none' }] },
    test_items: [],
    sha256: '0'.repeat(64),
  };
}

/** A SPARQL endpoint: two labels per item, none for P00000; fails on P99999. */
const sparqlHandler: Handler = (_q, body, res) => {
  const query = new URLSearchParams(body).get('query') ?? '';
  const items = [...(/VALUES \?protein \{([^}]*)\}/.exec(query)?.[1] ?? '').matchAll(/<http:\/\/x\/(P\d{5})>/g)].map((m) => m[1]!);
  if (items.includes('P99999')) {
    res.statusCode = 500;
    res.end('boom');
    return;
  }
  const bindings = items
    .filter((it) => it !== 'P00000')
    .flatMap((it) => [1, 2].map((k) => ({ protein: { type: 'uri', value: `http://x/${it}` }, label: { type: 'literal', value: `${it}-L${k}` } })));
  res.setHeader('Content-Type', 'application/sparql-results+json');
  res.end(JSON.stringify({ head: { vars: ['protein', 'label'] }, results: { bindings } }));
};

describe('runSparqlStep', () => {
  it('rejects bad items, batches the rest, caches results, and skips the cache hits next time', async () => {
    reset(sparqlHandler);
    const root = mkdtempSync(join(tmpdir(), 'togobridge-step-'));
    const r = recipe(`${base}/sparql`, 2);
    const logged: BatchRecord[] = [];
    const items = ['P00001', 'P00002', 'P00002', 'P00003', 'P00000', 'not-an-id', 'P1 } ?s ?p ?o {'];
    const res = await runSparqlStep({ recipe: r, stepIndex: 0, items, storeRoot: root, client: client(), onBatch: (b) => void logged.push(b) });
    expect(res.state).toBe('done');
    expect(res.n_items).toBe(6);
    expect(res.rejected).toEqual(['not-an-id', 'P1 } ?s ?p ?o {']);
    expect(res.batches.map((b) => b.items)).toEqual([['P00001', 'P00002'], ['P00003', 'P00000']]);
    expect(logged).toHaveLength(2);
    expect(hits).toBe(2);
    expect(res.results.get('P00001')?.map((x) => x['label'])).toEqual(['P00001-L1', 'P00001-L2']);
    expect(res.results.get('P00000')).toEqual([]);
    expect(res.unmatched_rows).toBe(0);

    hits = 0;
    const again = await runSparqlStep({ recipe: r, stepIndex: 0, items: ['P00001', 'P00000', 'P00004'], storeRoot: root, client: client() });
    expect(again.cached.sort()).toEqual(['P00000', 'P00001']);
    expect(again.fetched).toEqual(['P00004']);
    expect(hits).toBe(1);
  });

  it('keeps completed batches and leaves failed ones pending (partial), then finishes on re-run', async () => {
    reset(sparqlHandler);
    const root = mkdtempSync(join(tmpdir(), 'togobridge-step-'));
    const r = recipe(`${base}/sparql`, 2);
    const res = await runSparqlStep({
      recipe: r,
      stepIndex: 0,
      items: ['P00001', 'P00002', 'P99999', 'P00003'],
      storeRoot: root,
      client: client({ maxRetries: 1 }),
    });
    expect(res.state).toBe('partial');
    expect(res.fetched).toEqual(['P00001', 'P00002']);
    expect(res.pending).toEqual(['P99999', 'P00003']);
    expect(res.batches[1]).toMatchObject({ status: 'failed', error_kind: 'http', http_status: 500, attempts: 2 });

    hits = 0;
    const again = await runSparqlStep({ recipe: r, stepIndex: 0, items: ['P00001', 'P00002', 'P00003'], storeRoot: root, client: client() });
    expect(again.state).toBe('done');
    expect(again.cached.sort()).toEqual(['P00001', 'P00002']);
    expect(hits).toBe(1);
  });

  it('is failed when nothing could be fetched', async () => {
    reset(sparqlHandler);
    const root = mkdtempSync(join(tmpdir(), 'togobridge-step-'));
    const res = await runSparqlStep({ recipe: recipe(`${base}/sparql`, 5), stepIndex: 0, items: ['P99999'], storeRoot: root, client: client({ maxRetries: 0 }) });
    expect(res.state).toBe('failed');
    expect(res.pending).toEqual(['P99999']);
  });

  it('leaves batches not started before the deadline pending', async () => {
    // A fake clock that advances 10 s per answered request, so the outcome
    // does not depend on machine speed (CI: WASM start-up alone can take
    // longer than a short real deadline). Real per-batch timeouts stay >= 5 s.
    let clock = 0;
    reset(async (q, b, res) => {
      clock += 10_000;
      await sparqlHandler(q, b, res);
    });
    const root = mkdtempSync(join(tmpdir(), 'togobridge-step-'));
    const items = Array.from({ length: 6 }, (_, i) => `P0000${i + 1}`);
    const res = await runSparqlStep({
      recipe: recipe(`${base}/sparql`, 1),
      stepIndex: 0,
      items,
      storeRoot: root,
      client: client(),
      concurrency: 1,
      deadlineMs: 15_000,
      now: () => clock,
    });
    // Batches start at t=0 and t=10 s; the third would start at t=20 s > 15 s.
    expect(res.state).toBe('partial');
    expect(res.batches.map((b) => b.status)).toEqual(['ok', 'ok', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(res.fetched).toEqual(['P00001', 'P00002']);
    expect(res.pending).toEqual(['P00003', 'P00004', 'P00005', 'P00006']);
    expect((await cacheLookup(root, res.cache_key, res.endpoint, items)).size).toBe(2);
  });

  it('refuses an endpoint override outside allowed_endpoints without sending', async () => {
    reset(sparqlHandler);
    const root = mkdtempSync(join(tmpdir(), 'togobridge-step-'));
    const res = await runSparqlStep({
      recipe: recipe(`${base}/sparql`, 5),
      stepIndex: 0,
      items: ['P00001'],
      storeRoot: root,
      client: client(),
      endpointOverrides: { fake: 'https://example.com/sparql' },
    });
    expect(res.state).toBe('failed');
    expect(res.batches[0]).toMatchObject({ status: 'failed', error_kind: 'refused' });
    expect(hits).toBe(0);
  });
});

// ---------------------------------------------------------------- size failures (plan V3)

describe('size failures', () => {
  /** Answers like sparqlHandler, but redirects (302) or fails (502) requests with more than `max` items. */
  const sized = (max: number, how: 302 | 502): Handler => async (q, b, res) => {
    const n = (new URLSearchParams(b).get('query') ?? '').match(/<http:\/\/x\/P\d{5}>/g)?.length ?? 0;
    if (n > max) {
      res.statusCode = how;
      if (how === 302) res.setHeader('Location', 'https://dbcls.rois.ac.jp/error/502.html');
      res.end();
      return;
    }
    await sparqlHandler(q, b, res);
  };

  it('does not follow or retry a redirect', async () => {
    reset((_q, _b, res) => {
      res.statusCode = 302;
      res.setHeader('Location', 'https://dbcls.rois.ac.jp/error/502.html');
      res.end();
    });
    await expect(client().json(`${base}/x`)).rejects.toMatchObject({ kind: 'redirect', attempts: 1 });
    expect(hits).toBe(1);
  });

  it('splits a redirected batch in halves until it goes through', async () => {
    reset(sized(12, 302));
    const root = mkdtempSync(join(tmpdir(), 'togobridge-split-'));
    const items = Array.from({ length: 40 }, (_, i) => `P${String(i + 1).padStart(5, '0')}`);
    const res = await runSparqlStep({ recipe: recipe(`${base}/sparql`, 40), stepIndex: 0, items, storeRoot: root, client: client(), concurrency: 1 });
    expect(res.state).toBe('done');
    expect(res.pending).toEqual([]);
    expect(res.fetched.sort()).toEqual([...items].sort());
    // 40 → 20 + 20 → 10 + 10 + 10 + 10.
    expect(res.batches.map((b) => [b.items.length, b.status])).toEqual([
      [40, 'failed'],
      [20, 'failed'],
      [20, 'failed'],
      [10, 'ok'],
      [10, 'ok'],
      [10, 'ok'],
      [10, 'ok'],
    ]);
    expect(res.batches[0]).toMatchObject({ error_kind: 'redirect', split_into: [1, 2] });
  });

  it('does not split on 500 (a query error, not a size)', async () => {
    reset((_q, _b, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    const root = mkdtempSync(join(tmpdir(), 'togobridge-split-'));
    const items = Array.from({ length: 40 }, (_, i) => `P${String(i + 1).padStart(5, '0')}`);
    const res = await runSparqlStep({ recipe: recipe(`${base}/sparql`, 40), stepIndex: 0, items, storeRoot: root, client: client({ maxRetries: 0 }), concurrency: 1 });
    expect(res.batches).toHaveLength(1);
    expect(res.pending).toHaveLength(40);
  });

  it('splits at most three times in a row', async () => {
    reset(sized(0, 302));
    const root = mkdtempSync(join(tmpdir(), 'togobridge-split-'));
    const items = Array.from({ length: 80 }, (_, i) => `P${String(i + 1).padStart(5, '0')}`);
    const res = await runSparqlStep({ recipe: recipe(`${base}/sparql`, 80), stepIndex: 0, items, storeRoot: root, client: client(), concurrency: 1 });
    // 80 → 40 ×2 → 20 ×4 → 10 ×8, which are not split again.
    expect(res.batches).toHaveLength(1 + 2 + 4 + 8);
    expect(res.batches.slice(-8).every((b) => b.items.length === 10 && !b.split_into)).toBe(true);
    expect(res.state).toBe('failed');
  });

  it('splits after 502 retries, and leaves a batch below the floor pending', async () => {
    reset(sized(3, 502));
    const root = mkdtempSync(join(tmpdir(), 'togobridge-split-'));
    const items = Array.from({ length: 12 }, (_, i) => `P${String(i + 1).padStart(5, '0')}`);
    const res = await runSparqlStep({ recipe: recipe(`${base}/sparql`, 12), stepIndex: 0, items, storeRoot: root, client: client({ maxRetries: 1 }), concurrency: 1 });
    // 12 → 6 + 6; 6 items are below twice the floor (5), so they stay pending.
    expect(res.batches.map((b) => [b.items.length, b.status, b.split_into ?? null])).toEqual([
      [12, 'failed', [1, 2]],
      [6, 'failed', null],
      [6, 'failed', null],
    ]);
    expect(res.state).toBe('failed');
    expect(res.pending.sort()).toEqual([...items].sort());
  });
});
