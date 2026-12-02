/**
 * Build-time recipe resolution (docs/recipe_spec.md §3). Not used by the
 * server at run time: scripts/build-recipes.mjs calls it with MIE files read
 * from a pinned TogoMCP ref and writes recipes/bundle.json.
 *
 * MIE examples are used as published. The batch transforms below turn an
 * example into a query over many items; TogoMCP is never modified.
 */

import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';

import { TOGOVAR_API, TOGOVAR_FIELD_RE, TOGOVAR_MAX_BATCH } from '../fetch/togovar.js';
import { KIND_LABEL_JA, type ColumnKind } from '../table/classify.js';
import { BindError, bifItems, bindItems, fullMatch, normalizeItem, valuesItems } from './bind.js';
import {
  BUNDLE_SPEC,
  RECIPE_SPEC,
  TRANSFORMS,
  type Bundle,
  type BundleRecipe,
  type BundleSparqlStep,
  type RecipeSource,
  type SourceSparqlStep,
  type StepBind,
} from './types.js';

export class RecipeError extends Error {}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const PREFIX_DECL = /^\s*PREFIX\s+([A-Za-z][\w.-]*)\s*:\s*(<[^>]+>)/gim;

function prefixes(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const [, p, iri] of text.matchAll(PREFIX_DECL)) if (p && iri && !m.has(p)) m.set(p, iri);
  return m;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Expand `pfx:local` to `<iri>` with the given prefixes; other tokens unchanged. */
/** A literal term's value: `"x"`, `"x"^^xsd:string`, `"x"@en` → x. */
const LITERAL_VALUE = /^"(.*)"(?:\^\^\S+|@[\w-]+)?$/s;

export function expand(token: string, pfx: Map<string, string>): string {
  const m = /^([A-Za-z][\w.-]*):(\S*)$/.exec(token);
  if (m && m[1] && pfx.has(m[1])) return `<${pfx.get(m[1])!.slice(1, -1)}${m[2] ?? ''}>`;
  return token;
}

/**
 * Turn a fixed anchor term into `?variable` with a `VALUES` block holding the
 * original anchor, and make sure the variable is selected. Refuses queries
 * whose shape this cannot handle safely (aggregates, SELECT *-less forms).
 */
export function anchorToValues(query: string, anchor: string, variable: string): string {
  if (/\bGROUP\s+BY\b/i.test(query)) throw new RecipeError('cannot batch an aggregate query (GROUP BY)');
  const tokenRe = new RegExp(`(?<![\\w:/#<?.-])${escapeRe(anchor)}(?![\\w-])`, 'g');
  const uses = query.match(tokenRe)?.length ?? 0;
  if (uses === 0) throw new RecipeError(`anchor ${anchor} not found in the example`);
  let q = query.replace(tokenRe, `?${variable}`);
  const where = /\bWHERE\s*\{/i.exec(q);
  if (!where) throw new RecipeError('no WHERE { in the example');
  const at = where.index + where[0].length;
  q = `${q.slice(0, at)}\n  VALUES ?${variable} { ${anchor} }${q.slice(at)}`;
  return ensureSelected(q, variable);
}

/**
 * Add an empty `VALUES ?variable {}` block for a variable the example uses
 * but neither fixes nor lists; binding the batch then narrows the example to
 * those items (a subset of its rows). The variable must already occur in the
 * WHERE clause, and must not have a VALUES block.
 */
export function introduceValues(query: string, variable: string): string {
  if (/\bGROUP\s+BY\b/i.test(query)) throw new RecipeError('cannot batch an aggregate query (GROUP BY)');
  if (new RegExp(`VALUES\\s+\\?${variable}\\b`).test(query)) throw new RecipeError(`?${variable} already has a VALUES block`);
  const where = /\bWHERE\s*\{/i.exec(query);
  if (!where) throw new RecipeError('no WHERE { in the example');
  const at = where.index + where[0].length;
  if (!new RegExp(`\\?${variable}\\b`).test(query.slice(at))) throw new RecipeError(`?${variable} does not occur in the example`);
  return ensureSelected(`${query.slice(0, at)}\n  VALUES ?${variable} { }${query.slice(at)}`, variable);
}

export function ensureSelected(query: string, variable: string): string {
  const sel = /\bSELECT\s+(DISTINCT\s+|REDUCED\s+)?/i.exec(query);
  if (!sel) throw new RecipeError('not a SELECT query');
  const rest = query.slice(sel.index + sel[0].length);
  if (/^\*/.test(rest)) return query;
  const projection = rest.split(/\b(?:WHERE|FROM)\b|\{/i)[0] ?? '';
  if (new RegExp(`\\?${variable}\\b`).test(projection)) return query;
  const at = sel.index + sel[0].length;
  return `${query.slice(0, at)}?${variable} ${query.slice(at)}`;
}

export function dropLimit(query: string): string {
  return query.replace(/\n?\s*LIMIT\s+\d+\s*$/i, '\n');
}

function withPrefixes(query: string, fileText: string): string {
  const declared = prefixes(query);
  const file = prefixes(fileText);
  const body = query.replace(/<[^>]*>|"[^"]*"|#[^\n]*/g, '');
  const used = new Set([...body.matchAll(/(?<![\w<:/?#])([A-Za-z][\w.-]*):[A-Za-z_]/g)].map((m) => m[1]!));
  const missing = [...used].filter((p) => !declared.has(p) && file.has(p)).sort();
  return missing.length ? `${missing.map((p) => `PREFIX ${p}: ${file.get(p)}`).join('\n')}\n${query}` : query;
}

export interface MieSource {
  /** Raw MIE YAML text by database key. */
  mie: ReadonlyMap<string, string>;
  /** endpoints.csv rows: database → URL, endpoint_name → URL. */
  byDb: ReadonlyMap<string, string>;
  byName: ReadonlyMap<string, string>;
}

export function parseEndpointsCsv(text: string): { byDb: Map<string, string>; byName: Map<string, string> } {
  const [head, ...rows] = text.trim().split(/\r?\n/);
  const cols = (head ?? '').split(',');
  const ix = (k: string) => cols.indexOf(k);
  const byDb = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const line of rows) {
    const c = line.split(',');
    const db = c[ix('database')]?.trim();
    const url = c[ix('endpoint_url')]?.trim();
    const name = c[ix('endpoint_name')]?.trim();
    if (db && url) byDb.set(db, url);
    if (name && url && !byName.has(name)) byName.set(name, url);
  }
  return { byDb, byName };
}

interface MieExample {
  id?: string;
  sparql?: string;
  verified?: Record<string, unknown>;
  endpoint_url?: string;
  endpoint_name?: string;
}

function resolveStep(r: RecipeSource, step: SourceSparqlStep, index: number, src: MieSource): BundleSparqlStep {
  const where = `recipe ${r.id}`;
  const db = step.source.database;
  const text = src.mie.get(db);
  if (text === undefined) throw new RecipeError(`${where}: no MIE file for ${db}`);
  const mie = parseYaml(text) as { endpoint?: string; examples?: MieExample[] };
  const ex = (mie.examples ?? []).find((e) => e.id === step.source.example);
  if (!ex?.sparql) throw new RecipeError(`${where}: ${db} has no example ${step.source.example}`);
  const original = ex.sparql;
  const b = step.bind;
  if (!b.term.includes('{item}')) throw new RecipeError(`${where}: bind.term needs {item}`);
  const keyRe = new RegExp(`^(?:${b.key_regex})$`);
  if (!/\(\?<item>/.test(b.key_regex)) throw new RecipeError(`${where}: key_regex needs a named group (?<item>…)`);

  if (b.introduce && (b.anchor || b.kind === 'bif_or')) throw new RecipeError(`${where}: introduce excludes anchor and bif_or`);
  let q = b.anchor ? anchorToValues(original, b.anchor, b.variable) : b.introduce ? introduceValues(original, b.variable) : ensureSelected(original, b.variable);
  for (const e of step.edits ?? []) if (e === 'drop_limit') q = dropLimit(q);
  for (const p of r.params ?? []) valuesItems(q, p.bind.variable);

  // Round trip: the example's own anchor, mapped through key_regex and re-bound
  // with term, gives the same IRI; the drift job then checks it live. An
  // introduced variable has no items of its own: the test items are used.
  const pfx = new Map([...prefixes(text), ...prefixes(original)]);
  let own: string[];
  try {
    own = b.introduce ? [] : valuesItems(q, b.variable).map((t) => expand(t, pfx));
  } catch (e) {
    throw new RecipeError(`${where}: ${(e as Error).message}`);
  }
  // A VALUES term is an IRI (<…>) or a literal ("…", typed or tagged); key_regex sees its value.
  const ownItems = own.map((t) => {
    const v = t.replace(/^<(.*)>$/s, '$1').replace(LITERAL_VALUE, '$1');
    const m = keyRe.exec(v);
    if (!m?.groups?.['item']) throw new RecipeError(`${where}: key_regex does not match the example's anchor ${t}`);
    const item = m.groups['item'];
    if (normalizeItem(b.normalize, item) !== item) throw new RecipeError(`${where}: the example's item ${item} is not in normal form`);
    return item;
  });
  const bind: StepBind = { variable: b.variable, term: b.term, key_regex: b.key_regex };
  if (b.kind && b.kind !== 'values') {
    if (b.kind !== 'bif_or') throw new RecipeError(`${where}: unknown bind.kind ${b.kind}`);
    if (b.anchor) throw new RecipeError(`${where}: bif_or needs the example's own VALUES block (no anchor)`);
    // The example's text prefilter must name exactly its VALUES items.
    if (JSON.stringify(bifItems(q)) !== JSON.stringify(ownItems)) throw new RecipeError(`${where}: bif:contains phrases differ from the VALUES items`);
    bind.kind = b.kind;
  }
  if (b.normalize) {
    if (b.normalize !== 'lowercase' && b.normalize !== 'grch38_variant') throw new RecipeError(`${where}: unknown bind.normalize ${b.normalize}`);
    bind.normalize = b.normalize;
  }
  if (!b.introduce) {
    const rebound = bindItems(q, bind, ownItems, r.input.pattern);
    const again = valuesItems(rebound, b.variable).map((t) => expand(t, pfx));
    if (JSON.stringify(again) !== JSON.stringify(own)) throw new RecipeError(`${where}: round trip ${own} ≠ ${again}`);
    if (bind.kind === 'bif_or' && rebound !== q) throw new RecipeError(`${where}: bif_or round trip changed the query`);
  }
  if (b.introduce) {
    bind.introduce = true;
    // Each test item, written with term, must map back to itself through key_regex.
    const terms = valuesItems(bindItems(q, bind, r.test_items, r.input.pattern), b.variable).map((t) => expand(t, pfx));
    const back = terms.map((t) => keyRe.exec(t.replace(/^<(.*)>$/s, '$1').replace(LITERAL_VALUE, '$1'))?.groups?.['item']);
    const want = [...new Set(r.test_items.map((t) => normalizeItem(b.normalize, t)))];
    if (JSON.stringify(back) !== JSON.stringify(want)) throw new RecipeError(`${where}: key_regex does not map the test items back (${back})`);
  }

  const projection = (q.split(/\bWHERE\b/i)[0] ?? '');
  const mine = r.output.columns.filter((c) => (c.step ?? 0) === index).map((c) => c.var);
  for (const v of [...mine, ...(index === 0 && r.output.unit ? [r.output.unit.var] : [])]) {
    if (!new RegExp(`\\?${v}\\b`).test(projection)) throw new RecipeError(`${where}: ?${v} is not selected`);
  }

  let endpoint = ex.endpoint_url?.trim();
  if (!endpoint && ex.endpoint_name) endpoint = src.byName.get(ex.endpoint_name.trim());
  endpoint ??= src.byDb.get(db) ?? mie.endpoint;
  if (!endpoint) throw new RecipeError(`${where}: no endpoint for ${db}`);

  const query = withPrefixes(q, text);
  const check = b.introduce ? { check_query: withPrefixes(original, text) } : {};
  return {
    type: 'sparql',
    database: db,
    example: step.source.example,
    endpoint,
    example_sha256: sha256(original),
    example_verified: pickVerified(ex.verified),
    query,
    query_sha256: sha256(query),
    ...check,
    bind,
    params: (r.params ?? []).map((p) => ({ name: p.name, variable: p.bind.variable, term: p.bind.term })),
    batch_size: step.batch_size ?? 200,
  };
}

/** The machine-checkable keys of an MIE `verified:` block (MIE v3 §4.1). */
function pickVerified(v: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of ['row_count', 'min_rows', 'n', 'tolerance']) {
    const x = v?.[k];
    if (typeof x === 'number') out[k] = x;
  }
  return out;
}

export function resolveRecipe(r: RecipeSource, src: MieSource): BundleRecipe {
  const where = `recipe ${r.id}`;
  if (r.recipe_spec !== RECIPE_SPEC) throw new RecipeError(`${where}: recipe_spec must be ${RECIPE_SPEC}`);
  if (!/^[a-z][a-z0-9_]{2,63}$/.test(r.id)) throw new RecipeError(`${where}: bad id`);
  if (!Number.isInteger(r.version) || r.version < 1) throw new RecipeError(`${where}: bad version`);
  if (!(r.input?.kind in KIND_LABEL_JA)) throw new RecipeError(`${where}: unknown input.kind`);
  new RegExp(r.input.pattern);
  if (!r.test_items?.length || !r.test_items.every((t) => fullMatch(r.input.pattern, t))) {
    throw new RecipeError(`${where}: test_items must be non-empty and match input.pattern`);
  }
  const use = r.use ?? 'recipe';
  if (use === 'recipe') {
    if (!['list', 'numeric_summary', 'first'].includes(r.output?.aggregate ?? '') || r.output.expand !== undefined) throw new RecipeError(`${where}: bad output.aggregate`);
    if (r.output.unit && (r.output.aggregate !== 'numeric_summary' || !r.output.unit.var || !r.output.unit.value)) throw new RecipeError(`${where}: output.unit needs numeric_summary, var and value`);
  } else if (use === 'resolve') {
    // A resolution adds a new identifier column (its first output column).
    if (r.output?.aggregate !== undefined || !(r.output?.expand && r.output.expand in KIND_LABEL_JA)) throw new RecipeError(`${where}: a resolution needs output.expand (a column kind)`);
  } else throw new RecipeError(`${where}: bad use`);
  // Steps after the first run on every item too (unlike the fallback steps
  // of functions); their columns name them with `step` (recipe_spec §2.3).
  if (!r.steps?.length || r.steps[0]?.type !== 'sparql') throw new RecipeError(`${where}: the first step must be a SPARQL step`);
  if (use === 'resolve' && r.steps.length > 1) throw new RecipeError(`${where}: a resolution has one step`);
  for (const c of r.output.columns) {
    if (c.transform !== undefined && !TRANSFORMS.includes(c.transform)) throw new RecipeError(`${where}: column ${c.name}: unknown transform ${c.transform}`);
    const i = c.step ?? 0;
    const st = r.steps[i];
    if (!Number.isInteger(i) || !st) throw new RecipeError(`${where}: column ${c.name}: no step ${i}`);
    if (c.type !== undefined && (c.type !== 'number' || i === 0)) throw new RecipeError(`${where}: column ${c.name}: type number is for columns of a later step`);
    if (st.type === 'rest' && !TOGOVAR_FIELD_RE.test(c.var)) throw new RecipeError(`${where}: column ${c.name}: togovar_frequency has no field ${c.var}`);
  }
  for (const i of r.steps.keys()) {
    if (i > 0 && !r.output.columns.some((c) => c.step === i)) throw new RecipeError(`${where}: step ${i} has no output column`);
  }
  const steps: BundleRecipe['steps'] = r.steps.map((s, i) => {
    if (s.type === 'rest') {
      if (s.operation !== 'togovar_frequency') throw new RecipeError(`${where}: unknown rest operation`);
      if (r.input.kind !== 'grch38_variant') throw new RecipeError(`${where}: togovar_frequency needs input.kind grch38_variant`);
      const batch = s.batch_size ?? 100;
      if (!Number.isInteger(batch) || batch < 1 || batch > TOGOVAR_MAX_BATCH) throw new RecipeError(`${where}: bad batch_size`);
      return { type: 'rest' as const, operation: s.operation, endpoint: TOGOVAR_API, batch_size: batch };
    }
    try {
      return resolveStep(r, s, i, src);
    } catch (e) {
      if (e instanceof RecipeError) throw e;
      if (e instanceof BindError) throw new RecipeError(`${where}: ${e.message}`);
      throw e;
    }
  });
  const columns = r.output.columns.map((c) => ({
    var: c.var,
    name: c.name,
    transform: c.transform ?? 'none',
    ...(c.step ? { step: c.step } : {}),
    ...(c.type ? { type: c.type } : {}),
  }));
  const entry: Omit<BundleRecipe, 'sha256'> = {
    id: r.id,
    ...(use === 'resolve' ? { use: 'resolve' as const } : {}),
    version: r.version,
    title_ja: r.title_ja,
    summary_ja: r.summary_ja ?? '',
    input: { kind: r.input.kind as ColumnKind, pattern: r.input.pattern },
    params: (r.params ?? []).map((p) => {
      const o: { name: string; label_ja: string; pattern: string; default?: string } = { name: p.name, label_ja: p.label_ja, pattern: p.pattern };
      if (p.default !== undefined) o.default = p.default;
      return o;
    }),
    steps,
    output:
      use === 'resolve'
        ? { expand: r.output.expand as ColumnKind, columns }
        : { aggregate: r.output.aggregate!, ...(r.output.unit ? { unit: { var: r.output.unit.var, value: r.output.unit.value } } : {}), columns },
    test_items: r.test_items,
  };
  return { ...entry, sha256: sha256(JSON.stringify(entry)) };
}

export function buildBundle(recipes: RecipeSource[], src: MieSource, togomcpRef: string): Bundle {
  const out = recipes.map((r) => resolveRecipe(r, src));
  const ids = out.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new RecipeError('duplicate recipe ids');
  return { bundle_spec: BUNDLE_SPEC, togomcp_ref: togomcpRef, recipes: out };
}
