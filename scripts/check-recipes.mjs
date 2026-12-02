// Live check of recipes (docs/recipe_spec.md §5).
//   node scripts/check-recipes.mjs [--bundle recipes/bundle.json] [--json out.json]
// For every SPARQL step:
//   1. the batch query with the MIE example's own anchor (as built) must
//      reproduce the example's verified: result (transform preserved meaning);
//      for a step with an introduced VALUES block, the example as published;
//   2. bound to the recipe's test_items, every item must return >= 1 row.
// For a REST step (togovar_frequency; no MIE example backs it, so this is its
// only drift signal): every test item must return a row, and every output
// column of the step must be non-empty for at least one of them (a renamed
// API field leaves it silently empty, as in the 2026-10 TogoVar reload).
// Network failures (5xx, timeouts, including a Virtuoso timeout reported with
// another status) are NET-FAIL and do not count as failures.
import { readFileSync, writeFileSync } from 'node:fs';
import { bindItems, normalizeItem } from '../dist/recipes/bind.js';
import { frequencyQuery, frequencyRow } from '../dist/fetch/togovar.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const bundle = JSON.parse(readFileSync(opt('--bundle', 'recipes/bundle.json'), 'utf8'));

async function run(endpoint, query) {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json', 'User-Agent': 'togobridge-check-recipes' },
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!r.ok) {
    const body = (await r.text()).slice(0, 200).replace(/\s+/g, ' ');
    const e = new Error(`HTTP ${r.status}: ${body}`);
    // Virtuoso reports an overloaded endpoint as a timeout, sometimes with 400.
    e.status = /timeout|timed out/i.test(body) ? 503 : r.status;
    throw e;
  }
  return (await r.json()).results.bindings;
}

function verifiedOk(v, n) {
  const tol = v.tolerance ?? 0;
  if (typeof v.row_count === 'number') return Math.abs(n - v.row_count) <= Math.max(tol * v.row_count, 0);
  if (typeof v.min_rows === 'number') return n >= v.min_rows;
  return n > 0;
}

async function runRest(endpoint, body) {
  const r = await fetch(`${endpoint}?stat=0`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'togobridge-check-recipes' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  return (await r.json()).data;
}

async function checkRest(r, i, s) {
  const items = [...new Set(r.test_items.map((t) => normalizeItem('grch38_variant', t)))];
  const data = await runRest(s.endpoint, frequencyQuery(items));
  const rows = new Map(data.map((d) => [normalizeItem('grch38_variant', `${d.chromosome}-${d.position}-${d.reference}-${d.alternate}`), frequencyRow(d)]));
  const missing = items.filter((it) => !rows.has(it));
  const cols = r.output.columns.filter((c) => c.step === i);
  const empty = cols.filter((c) => ![...rows.values()].some((row) => (row[c.var] ?? '') !== '')).map((c) => c.var);
  return { ok: missing.length === 0 && empty.length === 0, per_item: Object.fromEntries([...rows].map(([k, v]) => [k, Object.keys(v).length])), missing, empty };
}

const results = [];
let failed = 0, net = 0;
for (const r of bundle.recipes) {
  for (const [i, s] of r.steps.entries()) {
    const label = `${r.id} step ${i}`;
    try {
      if (s.type === 'rest') {
        const c = await checkRest(r, i, s);
        if (!c.ok) failed++;
        results.push({ recipe: r.id, step: i, ...c });
        console.log(`${c.ok ? '✓' : '✗'} ${label} (${s.operation}): fields per test item ${JSON.stringify(c.per_item)}${c.missing.length ? `; missing ${c.missing}` : ''}${c.empty.length ? `; empty columns ${c.empty}` : ''}`);
        continue;
      }
      if (s.type !== 'sparql') continue;
      // With an introduced VALUES block the batch query has no items of its
      // own; the example as published is checked instead (check_query).
      const own = await run(s.endpoint, s.check_query ?? s.query);
      const ok1 = verifiedOk(s.example_verified, own.length);
      const bound = bindItems(s.query, s.bind, r.test_items, r.input.pattern);
      const rows = await run(s.endpoint, bound);
      const key = new RegExp(`^(?:${s.bind.key_regex})$`);
      const per = {};
      for (const b of rows) {
        const m = key.exec(b[s.bind.variable]?.value ?? '');
        if (m?.groups?.item) per[m.groups.item] = (per[m.groups.item] ?? 0) + 1;
      }
      const missing = r.test_items.filter((t) => !per[normalizeItem(s.bind.normalize, t)]);
      const ok = ok1 && missing.length === 0;
      if (!ok) failed++;
      results.push({ recipe: r.id, step: i, ok, example_rows: own.length, example_verified: s.example_verified, per_item: per, missing });
      console.log(`${ok ? '✓' : '✗'} ${label}: example anchor ${own.length} rows (verified ${JSON.stringify(s.example_verified)}); test items ${JSON.stringify(per)}${missing.length ? `; missing ${missing}` : ''}`);
    } catch (e) {
      if ((e.status ?? 500) >= 500 || e.name === 'TimeoutError' || e.name === 'AbortError' || e.cause) {
        net++;
        results.push({ recipe: r.id, step: i, net_fail: String(e.message ?? e) });
        console.log(`? ${label}: NET-FAIL ${e.message ?? e}`);
      } else {
        failed++;
        results.push({ recipe: r.id, step: i, ok: false, error: String(e.message ?? e) });
        console.log(`✗ ${label}: ${e.message ?? e}`);
      }
    }
  }
}
console.log(`RECIPE CHECK (TogoMCP ${bundle.togomcp_ref}): ${results.length - failed - net} ok, ${failed} failed, ${net} net-fail`);
const jsonOut = opt('--json');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ togomcp_ref: bundle.togomcp_ref, failed, net, results }, null, 2));
process.exit(failed ? 1 : 0);
