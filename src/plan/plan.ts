/**
 * Fetch plans (docs/specs.md §6.1). One JSON file per plan in
 * ${WORKSPACE}/plans/, written atomically (temp file + rename) and read
 * from disk on every call: the process that builds a plan and the one that
 * runs it may differ (§6.5).
 *
 * The plan holds the distinct items to send only while it waits for
 * confirmation; they are removed when it runs or is discarded (§6.6). A
 * retry of a partial plan derives the items again from the (immutable)
 * table and checks them against `items_sha256`, the list the user saw.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { withRead } from '../db/store.js';
import { partitionItems } from '../recipes/bind.js';
import { paramQuery, sparqlStep } from '../fetch/sparql.js';
import { cacheKey } from '../fetch/cache.js';
import type { Bundle, BundleRecipe } from '../recipes/types.js';
import { isMissing } from '../table/classify.js';
import { quoteIdent } from '../table/ingest.js';
import { getPlansDir, getStoreDir } from '../workspace.js';
import { appendSendLog } from './sendlog.js';

export type PlanState = 'planned' | 'running' | 'done' | 'partial' | 'failed' | 'discarded';

export const PLAN_ID_RE = /^p[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

export interface PlanCounts {
  /** Distinct non-missing values in the column. */
  n_distinct: number;
  /** Values that do not match the recipe's input pattern (never sent). */
  n_rejected: number;
  /** Values that may be sent (n_distinct - n_rejected). */
  n_items: number;
  n_batches: number;
}

export interface PlanResult {
  n_cached: number;
  n_fetched: number;
  n_pending: number;
  /** Items with at least one result row. */
  n_with_rows: number;
  n_rows: number;
  n_batches_sent: number;
  n_batches_failed: number;
  /** Batches that succeeded with zero rows: possible silent failure (specs §9). */
  n_batches_empty: number;
  unmatched_rows: number;
  finished_at: string;
}

export interface Plan {
  id: string;
  created_at: string;
  updated_at: string;
  step: 'recipe';
  recipe: { id: string; version: number; sha256: string; title_ja: string };
  togomcp_ref: string;
  params: Record<string, string>;
  endpoint: string;
  query_sha256: string;
  /** Query with parameters bound; the items' VALUES block is filled per batch. */
  query_template: string;
  batch_size: number;
  /** Where the results are stored (fetch_cache). */
  cache_key: string;
  source: { table: string; column: string };
  counts: PlanCounts;
  items_sha256: string;
  /** Present only while the plan waits for confirmation. */
  items?: string[];
  rejected?: string[];
  state: PlanState;
  approved_at?: string;
  result?: PlanResult;
  /** Short Japanese reason when state is failed. */
  error?: string;
}

export class PlanError extends Error {}

function newPlanId(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const d = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const t = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `p${d}-${t}-${randomBytes(3).toString('hex')}`;
}

export function itemsSha256(items: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(items), 'utf8').digest('hex');
}

async function planPath(id: string): Promise<string> {
  if (!PLAN_ID_RE.test(id)) throw new PlanError('計画の ID の形式が正しくありません。');
  return join(await getPlansDir(), `${id}.json`);
}

export async function readPlan(id: string): Promise<Plan | null> {
  try {
    return JSON.parse(await readFile(await planPath(id), 'utf8')) as Plan;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function writePlan(plan: Plan): Promise<void> {
  const path = await planPath(plan.id);
  plan.updated_at = new Date().toISOString();
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(tmp, JSON.stringify(plan, null, 1), 'utf8');
  await rename(tmp, path);
}

export async function listPlans(): Promise<Plan[]> {
  const dir = await getPlansDir();
  const out: Plan[] = [];
  for (const f of (await readdir(dir)).sort()) {
    const m = /^(p[0-9]{8}-[0-9]{6}-[0-9a-f]{6})\.json$/.exec(f);
    if (!m?.[1]) continue;
    const p = await readPlan(m[1]);
    if (p) out.push(p);
  }
  return out;
}

/** Distinct non-missing values of a column, trimmed, in first-seen order. */
export async function distinctValues(table: string, column: string): Promise<string[]> {
  return withRead(await getStoreDir(), (con) => {
    const r = con.query(
      `SELECT v FROM (SELECT trim(${quoteIdent(column)}) AS v, MIN(rowid) AS r FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} IS NOT NULL GROUP BY 1) ORDER BY r`,
    );
    return r
      .toArray()
      .map((x: { toJSON(): Record<string, unknown> }) => String(x.toJSON()['v']))
      .filter((v: string) => v.length > 0 && !isMissing(v));
  });
}

export interface BuildPlanInput {
  bundle: Bundle;
  recipe: BundleRecipe;
  table: string;
  column: string;
  params: Record<string, string>;
  endpointOverrides: Readonly<Record<string, string>>;
}

/** Build and store a plan for a single-step SPARQL recipe. */
export async function buildPlan(input: BuildPlanInput): Promise<Plan> {
  const { recipe } = input;
  if (recipe.steps.length !== 1 || recipe.steps[0]?.type !== 'sparql') {
    throw new PlanError(`レシピ ${recipe.id} はまだ実行できません（試行版で未対応の形式です）。`);
  }
  const step = sparqlStep(recipe, 0);
  for (const k of Object.keys(input.params)) {
    if (!recipe.params.some((p) => p.name === k)) throw new PlanError(`レシピ ${recipe.id} にパラメータ ${k} はありません。`);
  }
  let template: string;
  try {
    template = paramQuery(recipe, step, input.params);
  } catch {
    throw new PlanError('パラメータが足りないか、形式が正しくありません（list_recipes で確認してください）。');
  }
  const params: Record<string, string> = {};
  for (const p of recipe.params) {
    const v = input.params[p.name] ?? p.default;
    if (v !== undefined) params[p.name] = v;
  }
  const values = await distinctValues(input.table, input.column);
  const { ok, rejected } = partitionItems(values, recipe.input.pattern);
  const endpoint = input.endpointOverrides[step.database] ?? step.endpoint;
  const size = Math.max(1, step.batch_size);
  const now = new Date();
  const plan: Plan = {
    id: newPlanId(now),
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    step: 'recipe',
    recipe: { id: recipe.id, version: recipe.version, sha256: recipe.sha256, title_ja: recipe.title_ja },
    togomcp_ref: input.bundle.togomcp_ref,
    params,
    endpoint,
    query_sha256: step.query_sha256,
    query_template: template,
    batch_size: size,
    cache_key: cacheKey(recipe.id, recipe.version, step.query_sha256, params),
    source: { table: input.table, column: input.column },
    counts: { n_distinct: values.length, n_rejected: rejected.length, n_items: ok.length, n_batches: Math.ceil(ok.length / size) },
    items_sha256: itemsSha256(ok),
    items: ok,
    rejected,
    state: 'planned',
  };
  await writePlan(plan);
  await appendSendLog({
    type: 'plan',
    event: 'created',
    plan_id: plan.id,
    recipe: { id: recipe.id, version: recipe.version, sha256: recipe.sha256 },
    endpoint,
    source: plan.source,
    n_items: ok.length,
    n_rejected: rejected.length,
  });
  return plan;
}

// ---------------------------------------------------------------- run lock

const RUN_LOCK_STALE_MS = 20 * 60_000;

/**
 * Exclusive lock for running one plan, so that two processes (or two
 * clicks) never send the same plan twice at once. Stale after
 * RUN_LOCK_STALE_MS (a crashed process).
 */
export async function acquireRunLock(id: string): Promise<(() => void) | null> {
  const path = `${await planPath(id)}.lock`;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(path).mtimeMs <= RUN_LOCK_STALE_MS) return null;
        rmSync(path, { force: true });
      } catch {
        /* vanished; try again */
      }
    }
  }
  return null;
}
