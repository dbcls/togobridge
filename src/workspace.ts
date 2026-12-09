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

import { mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

let _workspaceDir: string | null = null;

/**
 * Expands the workspace setting into an absolute path.
 *
 * Claude Desktop substitutes MCPB variables in a `user_config` default only
 * while the setting is unsaved: once the user presses 保存 in the settings
 * dialog, the literal `${HOME}/TogoBridge` is stored and passed through
 * unchanged (macOS, 2026-12-04). So expand the MCPB path variables here.
 * A relative path is taken from the home folder (the server's cwd is `/`).
 */
export function expandWorkspacePath(raw: string | undefined, home: string = homedir()): string {
  const value = raw?.trim() ?? '';
  if (value === '' || value.startsWith('${user_config.')) return join(home, 'TogoBridge');
  const vars: Record<string, string> = {
    HOME: home,
    DOCUMENTS: join(home, 'Documents'),
    DESKTOP: join(home, 'Desktop'),
    DOWNLOADS: join(home, 'Downloads'),
    '/': sep,
    pathSeparator: sep,
  };
  let path = value.replace(/\$\{([^}]*)\}/g, (whole, name: string) => {
    const v = vars[name];
    if (v === undefined) {
      throw new Error(`作業用フォルダの設定 ${value} を解釈できません（${whole}）。拡張機能の設定で、作業用フォルダを「参照」で選び直してください。`);
    }
    return v;
  });
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) path = join(home, path.slice(1));
  return isAbsolute(path) ? resolve(path) : resolve(home, path);
}

/** Returns the absolute path to the workspace directory, creating it if needed. */
export async function getWorkspaceDir(): Promise<string> {
  if (_workspaceDir) return _workspaceDir;
  const dir = expandWorkspacePath(process.env['TOGOBRIDGE_WORKSPACE']);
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

/**
 * Replace `to` with `from` (write-then-rename). POSIX rename replaces
 * atomically even while another process reads `to`; Windows refuses with
 * EPERM / EBUSY / EACCES while the file is open (the send view polls the
 * plan during a background run; windows-latest CI, 2026-12-09), so retry
 * for up to about 3 s.
 */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || i >= 60) throw e;
      await new Promise((r) => setTimeout(r, 10 + Math.min(i, 10) * 5));
    }
  }
}
