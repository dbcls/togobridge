// Build recipes/bundle.json from recipes/*.yaml and TogoMCP's published MIE
// files (docs/recipe_spec.md §3). TogoMCP is only read, never modified.
//
//   node scripts/build-recipes.mjs                 # ref from recipes/TOGOMCP_REF, write bundle.json
//   node scripts/build-recipes.mjs --check         # exit 1 if bundle.json differs
//   node scripts/build-recipes.mjs --ref main --out /tmp/b.json   # drift job
//   node scripts/build-recipes.mjs --mie-dir ../togomcp/togo_mcp/data  # local TogoMCP checkout
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { buildBundle, parseEndpointsCsv, RecipeError } from '../dist/recipes/build.js';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const ref = opt('--ref') ?? readFileSync('recipes/TOGOMCP_REF', 'utf8').trim();
const out = opt('--out') ?? 'recipes/bundle.json';
const mieDir = opt('--mie-dir');

async function fetchText(path) {
  if (mieDir) return readFileSync(join(mieDir, path), 'utf8');
  const url = `https://raw.githubusercontent.com/dbcls/togomcp/${encodeURIComponent(ref)}/togo_mcp/data/${path}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch ${url}: HTTP ${r.status}`);
  return r.text();
}

const recipes = readdirSync('recipes').filter((f) => f.endsWith('.yaml')).sort()
  .map((f) => parse(readFileSync(join('recipes', f), 'utf8')));
const dbs = [...new Set(recipes.flatMap((r) => r.steps.filter((s) => s.type === 'sparql').map((s) => s.source.database)))];
const mie = new Map();
for (const db of dbs) mie.set(db, await fetchText(`mie/${db}.yaml`));
const { byDb, byName } = parseEndpointsCsv(await fetchText('resources/endpoints.csv'));

let bundle;
try {
  bundle = buildBundle(recipes, { mie, byDb, byName }, mieDir ? `local:${mieDir}` : ref);
} catch (e) {
  if (e instanceof RecipeError) { console.error(`recipe error: ${e.message}`); process.exit(1); }
  throw e;
}
const text = JSON.stringify(bundle, null, 2) + '\n';
if (args.includes('--check')) {
  const current = (() => { try { return readFileSync(out, 'utf8'); } catch { return ''; } })();
  if (current !== text) { console.error(`${out} is out of date: run node scripts/build-recipes.mjs`); process.exit(1); }
  console.error(`recipes OK; ${out} up to date (TogoMCP ${ref})`);
} else {
  writeFileSync(out, text);
  console.error(`wrote ${out} (${bundle.recipes.length} recipes, TogoMCP ${bundle.togomcp_ref})`);
}
