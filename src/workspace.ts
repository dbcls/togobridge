// Ported from togobench v0.1.0 (MIT): src/workspace.ts
/**
 * Workspace and runtime configuration.
 *
 * The workspace directory is where TogoBridge persists state:
 *   ${WORKSPACE}/db/                     — DuckDB snapshot generations (src/db/store.ts)
 *   ${WORKSPACE}/tmp/                    — short-lived converted copies of input files
 *   ${WORKSPACE}/manifests/<table>.yaml  — per-table column manifests (docs/specs.md §4.2)
 *   ${WORKSPACE}/plans/                  — fetch plans (§6.1)
 *   ${WORKSPACE}/sendlog/                — append-only send log (§6.4)
 *   ${WORKSPACE}/recipes/                — cached recipe index and recipes (§5.1)
 *   ${WORKSPACE}/exports/                — Excel/CSV output (§2, step 7)
 *
 * Configured via TOGOBRIDGE_WORKSPACE env var, which the MCPB manifest fills
 * from the user's `workspace_dir` setting in Claude Desktop's UI.
 */

import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

let _workspaceDir: string | null = null;

/** Returns the absolute path to the workspace directory, creating it if needed. */
export async function getWorkspaceDir(): Promise<string> {
  if (_workspaceDir) return _workspaceDir;
  const fromEnv = process.env['TOGOBRIDGE_WORKSPACE'];
  const dir = resolve(fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), 'TogoBridge'));
  await mkdir(dir, { recursive: true });
  _workspaceDir = dir;
  return dir;
}

export async function getDuckDBPath(): Promise<string> {
  const dir = await getWorkspaceDir();
  return join(dir, 'togobridge.duckdb');
}

export async function getExportsDir(): Promise<string> {
  const dir = await getWorkspaceDir();
  const exportsDir = join(dir, 'exports');
  await mkdir(exportsDir, { recursive: true });
  return exportsDir;
}

export async function getManifestsDir(): Promise<string> {
  const dir = await getWorkspaceDir();
  const manifestsDir = join(dir, 'manifests');
  await mkdir(manifestsDir, { recursive: true });
  return manifestsDir;
}

async function subdir(name: string): Promise<string> {
  const dir = join(await getWorkspaceDir(), name);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** DuckDB snapshot generations managed by src/db/store.ts (§6.5). */
export function getStoreDir(): Promise<string> {
  return subdir('db');
}

/** Short-lived files (converted CSV copies); removed after use. */
export function getTmpDir(): Promise<string> {
  return subdir('tmp');
}

/** Fetch plans (one JSON per plan) and per-plan item lists. */
export function getPlansDir(): Promise<string> {
  return subdir('plans');
}

/** Append-only send log (JSONL), see docs/specs.md §6.4. */
export function getSendLogDir(): Promise<string> {
  return subdir('sendlog');
}

/** Cached recipe index and recipe files, see docs/specs.md §5.1. */
export function getRecipesDir(): Promise<string> {
  return subdir('recipes');
}
