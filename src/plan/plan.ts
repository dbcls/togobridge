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
import { closeSync, openSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { planSteps, type PlanStep } from '../ops/execute.js';
import type { Operation, OpKind } from '../ops/types.js';
import { fullMatch, partitionItems } from '../recipes/bind.js';
import type { ColumnKind } from '../table/classify.js';
import { countKinds } from '../table/idkind.js';
import { getPlansDir, replaceFile } from '../workspace.js';
import { appendSendLog } from './sendlog.js';

export type { PlanStep };

export type PlanState = 'planned' | 'running' | 'done' | 'partial' | 'failed' | 'discarded';

export const PLAN_ID_RE = /^p[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

export interface PlanCounts {
  /** Distinct non-missing values in the column. */
  n_distinct: number;
  /** Values that do not match the operation's input pattern (never sent). */
  n_rejected: number;
  /** Values that may be sent (n_distinct - n_rejected). */
  n_items: number;
  /**
   * Sequence accession columns only: the values not sent, counted by their
   * form (src/table/idkind.ts), e.g. RefSeq 塩基配列 1. Counts, never values.
   */
  rejected_by_kind?: Array<{ label_ja: string; n: number }>;
  /**
   * Batches to send: of the first step when later steps are fallbacks (they
   * send only what earlier ones missed); of every step when each step gets
   * every item (a recipe with a REST step).
   */
  n_batches: number;
}

export interface PlanResult {
  n_cached: number;
  n_fetched: number;
  n_pending: number;
  /** Items with at least one result row (ambiguous ones excluded). */
  n_with_rows: number;
  /** Items whose result is ambiguous (several candidates, none chosen). */
  n_ambiguous: number;
  n_rows: number;
  n_batches_sent: number;
  n_batches_failed: number;
  /** Batches that succeeded with zero rows: possible silent failure (specs §9). */
  n_batches_empty: number;
  unmatched_rows: number;
  /** Items answered by each step (fallback steps answer what earlier ones missed). */
  per_step: Array<{ n_items: number; n_with_rows: number }>;
  finished_at: string;
}

export interface Plan {
  id: string;
  created_at: string;
  updated_at: string;
  op: { kind: OpKind; id: string; short: string; version: number; sha256: string; title_ja: string };
  /** TogoMCP ref the recipe's query came from (recipes only). */
  togomcp_ref?: string;
  params: Record<string, string>;
  /** Destinations and forms, as shown to the user; the run sends exactly these. */
  steps: PlanStep[];
  /** For conversions and resolutions: the kind of the new identifier column. */
  output_kind?: ColumnKind;
  source: { table: string; column: string };
  counts: PlanCounts;
  items_sha256: string;
  /** Present only while the plan waits for confirmation. */
  items?: string[];
  rejected?: string[];
  state: PlanState;
  approved_at?: string;
  /** While running: batches answered so far (all steps). Removed when the run ends. */
  progress?: { batches_done: number };
  result?: PlanResult;
  /** Short Japanese reason when state is failed. */
  error?: string;
}

export class PlanError extends Error {}

/** Column kinds whose rejected values are counted by form (PlanCounts.rejected_by_kind). */
const ACCESSION_KINDS: ReadonlySet<ColumnKind> = new Set(['nucleotide_accession', 'protein_accession']);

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
  await replaceFile(tmp, path);
}

export async function listPlans(): Promise<Plan[]> {
  const dir = await getPlansDir();
  const out: Plan[] = [];
  for (const f of (await readdir(dir)).sort()) {
    const m = /^(p[0-9]{8}-[0-9]{6}-[0-9a-f]{6})\.json$/.exec(f);
    if (!m?.[1]) continue;
    const p = await readPlan(m[1]);
    if (p?.op) out.push(p); // plans written before operations (2026-12-01) are ignored
  }
  return out;
}

export interface BuildPlanInput {
  op: Operation;
  table: string;
  column: string;
  /** Distinct non-missing values of the column (table or result column). */
  values: readonly string[];
  params: Record<string, string>;
}

/**
 * Batches to send: every step's when each step gets every item; with steps
 * that take only items of their own form (patterns), each step's share;
 * otherwise the first step's (later fallback steps send only what it missed).
 */
function countBatches(op: Operation, steps: readonly PlanStep[], items: readonly string[]): number {
  const per = (s: PlanStep) => Math.ceil(items.filter((it) => s.pattern === undefined || fullMatch(s.pattern, it)).length / s.batch_size);
  if (op.step_mode === 'all' || steps.some((s) => s.pattern !== undefined)) return steps.reduce((n, s) => n + per(s), 0);
  return steps[0] ? per(steps[0]) : 0;
}

/** Build and store a plan. Nothing is sent. */
export async function buildPlan(input: BuildPlanInput): Promise<Plan> {
  const { op } = input;
  for (const k of Object.keys(input.params)) {
    if (!op.params.some((p) => p.name === k)) throw new PlanError(`${op.id} にパラメータ ${k} はありません。`);
  }
  let steps: PlanStep[];
  try {
    steps = planSteps(op, input.params);
  } catch {
    throw new PlanError('パラメータが足りないか、形式が正しくありません（list_recipes で確認してください）。');
  }
  const params: Record<string, string> = {};
  for (const p of op.params) {
    const v = input.params[p.name] ?? p.default;
    if (v !== undefined) params[p.name] = v;
  }
  const { ok, rejected } = partitionItems(input.values, op.input.pattern);
  const first = steps[0];
  if (!first) throw new PlanError(`${op.id} には手順がありません。`);
  const now = new Date();
  const plan: Plan = {
    id: newPlanId(now),
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    op: { kind: op.kind, id: op.id, short: op.short, version: op.version, sha256: op.sha256, title_ja: op.title_ja },
    ...(op.togomcp_ref ? { togomcp_ref: op.togomcp_ref } : {}),
    params,
    steps,
    ...(op.output.mode === 'expand' ? { output_kind: op.output.kind } : {}),
    source: { table: input.table, column: input.column },
    counts: {
      n_distinct: input.values.length,
      n_rejected: rejected.length,
      n_items: ok.length,
      n_batches: countBatches(op, steps, ok),
      ...(ACCESSION_KINDS.has(op.input.kind) && rejected.length > 0 ? { rejected_by_kind: countKinds(rejected).map(({ label_ja, n }) => ({ label_ja, n })) } : {}),
    },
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
    op: { id: op.id, version: op.version, sha256: op.sha256 },
    endpoints: steps.map((s) => s.endpoint),
    source: plan.source,
    n_items: ok.length,
    n_rejected: rejected.length,
  });
  return plan;
}

// ---------------------------------------------------------------- run lock

/**
 * A run lock not touched for this long belongs to a process that is gone
 * (Claude Desktop quit, crash). The running process touches its lock every
 * RUN_LOCK_HEARTBEAT_MS, whatever its network calls are doing.
 */
export const RUN_LOCK_STALE_MS = 3 * 60_000;
export const RUN_LOCK_HEARTBEAT_MS = 30_000;

export interface RunLock {
  release(): void;
  /** Mark the lock as alive (updates its mtime). */
  touch(): void;
}

/**
 * Exclusive lock for running one plan, so that two processes (or two
 * clicks) never send the same plan twice at once. Stale after
 * RUN_LOCK_STALE_MS without a touch.
 */
export async function acquireRunLock(id: string): Promise<RunLock | null> {
  const path = `${await planPath(id)}.lock`;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return {
        release: () => rmSync(path, { force: true }),
        touch: () => {
          try {
            const now = new Date();
            utimesSync(path, now, now);
          } catch {
            /* released meanwhile */
          }
        },
      };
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
