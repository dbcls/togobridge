// Measure model context use and time against table size (handoff §4.7,
// docs/measurements.md). Runs the tool chain of examples 1 and 2 in process,
// through an in-memory MCP client, against the live endpoints.
//
//   npm run build
//   node scripts/measure/run.mjs [--example compound,deg] [--sizes 100,500,1000,5000] [--out file.jsonl]
//
// Each (example, size) runs in its own child process (peak RSS per run) with
// a fresh workspace and two passes over the same rows:
//   cold: empty cache, every item is sent;
//   warm: a renamed copy of the table in the same workspace; every item comes
//         from the cache, so the time is TogoBridge's own work.
// Per tool call it records the text the model sees (bytes, characters), the
// structuredContent, the time, and from the send log the requests sent.
// Confirmation is off (execute=true); pending batches are re-sent with the
// app-only run_plan, as the confirmation view would.
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
};

// ---------------------------------------------------------------- tables

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sample(list, n, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

const lines = (f) => readFileSync(join(here, 'data', f), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));

/**
 * Example 1: a screen with two replicates per compound. Distinct names =
 * rows / 2; 5 % of them are internal codes that resolve to nothing.
 */
function compoundTable(n) {
  const rand = rng(1);
  const k = Math.ceil(n / 2);
  const codes = Math.round(k * 0.05);
  const names = [...sample(lines('approved_drugs.txt'), k - codes, rand).map((s) => s.toLowerCase()), ...Array.from({ length: codes }, (_, i) => `TGB-cmpd-${String(i + 1).padStart(4, '0')}`)];
  const out = ['compound_name,plate_id,replicate,ic50_nM_experimental'];
  for (let i = 0; out.length <= n; i++) {
    const name = names[i % k];
    const q = /[",]/.test(name) ? `"${name.replace(/"/g, '""')}"` : name;
    out.push(`${q},${'ABCD'[i % 4]},${1 + Math.floor(i / k)},${Math.round(10 ** (rand() * 4) * 10) / 10}`);
  }
  return { csv: out.join('\n') + '\n', distinct: k };
}

/** Example 2: a DEG list, one row per gene, gene symbols only. */
function degTable(n) {
  const rand = rng(2);
  const genes = sample(lines('uniprot_human.tsv').slice(1).map((l) => l.split('\t')[1]), n, rand);
  const out = ['gene_symbol,log2_fold_change,adj_p_value'];
  for (const g of genes) out.push(`${g},${((rand() - 0.5) * 8).toFixed(2)},${(10 ** (-rand() * 10)).toExponential(1)}`);
  return { csv: out.join('\n') + '\n', distinct: new Set(genes).size };
}

const EXAMPLES = {
  compound: {
    table: compoundTable,
    roles: [
      { name: 'compound_name', role: 'name', kind: 'compound_name' },
      { name: 'plate_id', role: 'categorical' },
      { name: 'replicate', role: 'categorical' },
      { name: 'ic50_nM_experimental', role: 'measurement' },
    ],
    chain: (t) => [
      ['list_recipes', { kind: 'compound_name' }],
      ['plan_fetch', { table: t, column: 'compound_name', step: 'resolve:compound_name', execute: true }],
      ['list_recipes', { kind: 'chembl' }],
      ['plan_fetch', { table: t, column: 'chembl_id', step: 'recipe:chembl_ic50_by_target', params: { target: 'CHEMBL203' }, execute: true }],
      ['summarize', { table: t, compare: { column: 'ic50_nM_experimental', recipe: 'chembl_ic50_by_target' } }],
      ['export', { table: t }],
    ],
  },
  deg: {
    table: degTable,
    roles: [
      { name: 'gene_symbol', role: 'name', kind: 'gene_symbol' },
      { name: 'log2_fold_change', role: 'measurement' },
      { name: 'adj_p_value', role: 'measurement' },
    ],
    chain: (t) => [
      ['list_recipes', { kind: 'gene_symbol' }],
      ['plan_fetch', { table: t, column: 'gene_symbol', step: 'resolve:gene_symbol', execute: true }],
      ['plan_fetch', { table: t, column: 'hgnc_id', step: 'convert:uniprot', execute: true }],
      ['list_recipes', { kind: 'uniprot' }],
      ['plan_fetch', { table: t, column: 'uniprot', step: 'recipe:uniprot_go_terms', execute: true }],
      ['plan_fetch', { table: t, column: 'uniprot', step: 'recipe:uniprot_reactome_pathways', execute: true }],
      ['summarize', { table: t }],
      ['export', { table: t }],
    ],
  },
};

// ---------------------------------------------------------------- child: one run

async function child(example, size) {
  const ex = EXAMPLES[example];
  const ws = mkdtempSync(join(tmpdir(), `togobridge-measure-${example}-${size}-`));
  const data = mkdtempSync(join(tmpdir(), 'togobridge-measure-data-'));
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_CONFIRM_BEFORE_SEND'] = 'false';
  for (const k of ['TOGOBRIDGE_ENDPOINT_OVERRIDES', 'TOGOBRIDGE_ALLOWED_ENDPOINTS', 'TOGOBRIDGE_RECIPE_BUNDLE']) delete process.env[k];

  const { csv, distinct } = ex.table(size);
  const file1 = join(data, `${example}.csv`);
  writeFileSync(file1, csv);
  const file2 = join(data, `${example}_warm.csv`);
  copyFileSync(file1, file2);

  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { registerAllTools } = await import(join(root, 'dist/tools/index.js'));

  const server = new McpServer({ name: 'measure', version: '0' });
  registerAllTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'measure', version: '0' });
  await client.connect(b);

  // Tool descriptions the model holds in context for the whole conversation.
  const tools = (await client.listTools()).tools;
  const modelTools = tools.filter((t) => !(t._meta?.ui?.visibility ?? []).length || t._meta.ui.visibility.includes('model'));
  const toolDefBytes = Buffer.byteLength(JSON.stringify(modelTools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))), 'utf8');

  const logFile = join(ws, 'sendlog', 'sendlog.jsonl');
  let logOffset = 0;
  const newLog = () => {
    if (!existsSync(logFile)) return [];
    const all = readFileSync(logFile, 'utf8');
    const fresh = all.slice(logOffset);
    logOffset = all.length;
    return fresh.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  const calls = [];
  async function call(pass, tool, args, visibility = 'model') {
    const t0 = performance.now();
    // The SDK client gives up after 60 s by default (-32001); a long run (Reactome,
    // 500+ genes) would then end here, not in TogoBridge. Allow the server's own
    // run deadline (10 min) and record the time; see docs/measurements.md.
    const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 20 * 60_000 });
    const ms = Math.round(performance.now() - t0);
    const text = r.content.map((c) => c.text ?? '').join('\n');
    const log = newLog();
    const sent = log.filter((x) => x.type === 'batch' && x.sent);
    const byHost = {};
    for (const s of sent) {
      const h = new URL(s.endpoint).host;
      byHost[h] = (byHost[h] ?? 0) + 1;
    }
    const rec = {
      pass,
      tool,
      step: args.step,
      visibility,
      ms,
      is_error: r.isError === true,
      text_bytes: Buffer.byteLength(text, 'utf8'),
      text_chars: [...text].length,
      structured_bytes: r.structuredContent ? Buffer.byteLength(JSON.stringify(r.structuredContent), 'utf8') : 0,
      requests: sent.length,
      requests_by_host: byHost,
      failed_batches: log.filter((x) => x.type === 'batch' && x.status === 'failed').length,
      skipped_batches: log.filter((x) => x.type === 'batch' && x.status === 'skipped').length,
      items_sent: sent.reduce((n, s) => n + s.n_items, 0),
      items_cached: log.filter((x) => x.type === 'cache_hit').reduce((n, s) => n + s.n_items, 0),
      // The model-visible text itself (counts and fixed phrases only, hard rule 1),
      // with this machine's temp folder masked; the byte counts above are as measured.
      text: text.split(tmpdir()).join('<tmp>'),
    };
    calls.push(rec);
    console.error(`  ${pass} ${tool}${args.step ? ` ${args.step}` : ''}: ${ms} ms, ${rec.text_bytes} B, ${rec.requests} req${rec.is_error ? ' ERROR' : ''}${rec.failed_batches ? ` ${rec.failed_batches} failed` : ''}`);
    if (rec.is_error) console.error(text);
    return { r, text };
  }

  async function pass(name, file) {
    const t0 = performance.now();
    const o = await call(name, 'open_table', { path: file });
    const table = o.r.structuredContent?.table;
    await call(name, 'set_column_roles', { table, columns: ex.roles }, 'model (via view)');
    for (const [tool, args] of ex.chain(table)) {
      const { r, text } = await call(name, tool, args);
      // Pending batches (deadline, failures): re-send as the view's 未取得の分を再送信 does.
      for (let i = 0; i < 3 && tool === 'plan_fetch' && /未取得 [1-9]/.test(text) && r.structuredContent?.plan_id; i++) {
        const again = await call(name, 'run_plan', { plan_id: r.structuredContent.plan_id }, 'model (via view)');
        if (!/未取得 [1-9]/.test(again.text)) break;
      }
    }
    return Math.round(performance.now() - t0);
  }

  const cold_ms = await pass('cold', file1);
  const warm_ms = await pass('warm', file2);

  const dirBytes = (d) => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? dirBytes(join(d, e.name)) : statSync(join(d, e.name)).size), 0);
  const result = {
    date: new Date().toISOString(),
    example,
    rows: size,
    distinct_keys: distinct,
    table_csv_bytes: Buffer.byteLength(csv, 'utf8'),
    tool_definitions_bytes: toolDefBytes,
    n_model_tools: modelTools.length,
    cold_ms,
    warm_ms,
    peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024),
    workspace_bytes: dirBytes(ws),
    togomcp_ref: readFileSync(join(root, 'recipes', 'TOGOMCP_REF'), 'utf8').trim(),
    calls,
  };
  // Wait for the pipe: process.exit would cut the line at the pipe buffer (8 KB).
  await new Promise((r) => process.stdout.write(JSON.stringify(result) + '\n', r));
  await client.close();
}

// ---------------------------------------------------------------- parent

if (argv[0] === '--child') {
  await child(argv[1], Number(argv[2]));
  process.exit(0);
}

const examples = opt('--example', 'compound,deg').split(',');
const sizes = opt('--sizes', '100,500,1000,5000').split(',').map(Number);
const out = opt('--out', join(root, 'docs', 'measurements', 'results.jsonl'));
mkdirSync(dirname(out), { recursive: true });
if (!existsSync(join(root, 'dist', 'tools', 'index.js'))) throw new Error('run npm run build first');

for (const example of examples) {
  if (!EXAMPLES[example]) throw new Error(`unknown example ${example}`);
  for (const size of sizes) {
    console.error(`${example} ${size} rows`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', example, String(size)], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) {
      console.error(`${example} ${size}: exit ${r.status}`);
      continue;
    }
    appendFileSync(out, r.stdout);
  }
}
console.error(`wrote ${out}`);
