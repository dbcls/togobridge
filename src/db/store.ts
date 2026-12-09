/**
 * Multi-process-safe DuckDB store (docs/specs.md §6.5). Spike version.
 *
 * Claude Desktop may run several processes of this server on one
 * workspace. Each tool call therefore works on a fresh in-memory database
 * loaded from the latest snapshot, and a mutating call publishes a new
 * snapshot generation under a workspace lock:
 *
 *   <root>/CURRENT          text file with the current generation number
 *   <root>/gen-000042/      EXPORT DATABASE output (schema.sql, load.sql, CSVs)
 *   <root>/LOCK             exclusive-create lock file {pid, at}
 *
 * Generations are never overwritten, so an IMPORT never reuses a path that
 * a previous EXPORT or IMPORT touched (DuckDB-WASM keeps read handles open,
 * see CLAUDE.md "Known pitfalls"), and a reader never sees a half-written
 * snapshot. Old generations are removed after KEEP_GENERATIONS.
 *
 * DuckDB-WASM's Node runtime looks up every file it reads with fast-glob,
 * which reads `\` as an escape and `( [ {` as pattern syntax: Windows
 * paths, and any path with brackets, match nothing ("No files found").
 * Paths handed to DuckDB for reading therefore go through globSafePath().
 * IMPORT DATABASE cannot take such a path (it opens schema.sql directly
 * and rebuilds the COPY paths from its own argument), so importGeneration
 * runs schema.sql and load.sql itself.
 *
 * Hold the lock only for local work: fetch from the network first, then
 * call withWrite() to store the results. The lock is treated as stale
 * after LOCK_STALE_MS (a crashed process).
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';

import { replaceFile } from '../workspace.js';

import type * as DuckDBWasm from '@duckdb/duckdb-wasm/blocking';

type DuckDBModule = typeof DuckDBWasm;
type Bindings = ReturnType<DuckDBModule['createDuckDB']> extends Promise<infer R> ? R : never;
export type Connection = ReturnType<Bindings['connect']>;

const KEEP_GENERATIONS = 3;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 30_000;

let _mod: DuckDBModule | null = null;
let _db: Promise<Bindings> | null = null;

/** One DuckDB-WASM instance per process, set up once (concurrent first calls share it). */
function bindings(): Promise<Bindings> {
  _db ??= load().catch((e: unknown) => {
    _db = null; // let a later call try again
    throw e;
  });
  return _db;
}

async function load(): Promise<Bindings> {
  _mod ??= (await import('@duckdb/duckdb-wasm/blocking')) as DuckDBModule;
  const dist = dirname(createRequire(import.meta.url).resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
  const db = await _mod.createDuckDB(
    {
      mvp: { mainModule: join(dist, 'duckdb-mvp.wasm'), mainWorker: join(dist, 'duckdb-node-mvp.worker.cjs') },
      eh: { mainModule: join(dist, 'duckdb-eh.wasm'), mainWorker: join(dist, 'duckdb-node-eh.worker.cjs') },
    },
    new _mod.ConsoleLogger(_mod.LogLevel.WARNING),
    _mod.NODE_RUNTIME,
  );
  await db.instantiate(() => {});
  return db;
}

/**
 * Close the file handles DuckDB-WASM's Node runtime still holds. Its
 * closeFile only closes a handle whose file info is still cached, so the
 * handles of IMPORTed files stay open ("IMPORT leaves read handles open").
 * POSIX does not care; Windows refuses to delete an open file, so old
 * generations could not be removed and every later write failed
 * (windows-latest CI, 2026-12-09). Each call uses a fresh database, so
 * nothing is open once a call is done.
 */
function releaseFiles(): void {
  const rt = _mod?.NODE_RUNTIME as unknown as { _files?: Map<string, unknown>; _filesById?: Map<number, unknown> } | undefined;
  if (!rt) return;
  const fds = new Set<unknown>([...(rt._filesById?.values() ?? []), ...(rt._files?.values() ?? [])]);
  rt._filesById?.clear();
  rt._files?.clear();
  for (const fd of fds) {
    if (typeof fd !== 'number') continue;
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/**
 * Store calls run one at a time within a process: they share the one
 * DuckDB instance, and each starts with db.reset(). Concurrent calls (the
 * host may send several; the send view polls while a tool runs) crashed
 * inside WASM ("table index is out of bounds"). Processes are kept apart by
 * the workspace lock.
 */
let _queue: Promise<unknown> = Promise.resolve();

function serialized<T>(job: () => Promise<T>): Promise<T> {
  const run = _queue.then(job, job);
  _queue = run.catch(() => undefined);
  return run;
}

/** A fresh, empty in-memory database for one call. */
async function freshConnection(): Promise<Connection> {
  const db = await bindings();
  db.reset();
  db.open({});
  return db.connect();
}

function genDir(root: string, gen: number): string {
  return join(root, `gen-${String(gen).padStart(6, '0')}`);
}

export function currentGeneration(root: string): number {
  try {
    const n = Number(readFileSync(join(root, 'CURRENT'), 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function sq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * fast-glob's own escaping rules (escapePath, POSIX variant). Braces are
 * written as character classes: DuckDB expands `{…}` itself before the
 * runtime sees the pattern and rejects `\{`.
 */
const GLOB_SPECIAL = /([()*?[\]|]|^!|[!+@](?=\())|([{}])/g;

/**
 * An absolute host path as DuckDB-WASM must be given it to read a file:
 * `/` separators, glob syntax escaped. Not for EXPORT targets, which are
 * created with the literal path.
 */
export function globSafePath(abs: string, pathSep: string = sep): string {
  return slashPath(abs, pathSep).replace(GLOB_SPECIAL, (_, c: string | undefined, brace: string | undefined) =>
    brace !== undefined ? `[${brace}]` : `\\${c}`,
  );
}

function slashPath(abs: string, pathSep: string = sep): string {
  return pathSep === '\\' ? abs.split(pathSep).join('/') : abs;
}

const COPY_LINE = /^(COPY\s.+?\sFROM\s)'((?:[^']|'')*)'(.*)$/s;

function importGeneration(con: Connection, root: string, gen: number): void {
  if (gen === 0) return;
  const dir = genDir(root, gen);
  const schema = readFileSync(join(dir, 'schema.sql'), 'utf8');
  if (schema.trim() !== '') con.query(schema);
  for (const stmt of readFileSync(join(dir, 'load.sql'), 'utf8').split(/;\s*\n/)) {
    const text = stmt.trim().replace(/;$/, '');
    if (text === '') continue;
    const m = COPY_LINE.exec(text);
    if (!m) throw new Error(`TogoBridge: unexpected statement in ${gen} load.sql`);
    // EXPORT names files by table; the stored path may be absolute (older
    // snapshots, another machine) or relative, so keep only the name.
    const file = basename(m[2]!.replace(/''/g, "'").replace(/\\/g, '/'));
    con.query(`${m[1]}${sq(globSafePath(join(dir, file)))}${m[3]}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function acquireLock(root: string): Promise<() => void> {
  const path = join(root, 'LOCK');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
          console.error('[TogoBridge] removing stale workspace lock');
          rmSync(path, { force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat
      }
      if (Date.now() > deadline) throw new Error('TogoBridge: workspace is busy (lock wait timed out)');
      await sleep(20 + Math.random() * 30);
    }
  }
}

/**
 * Best effort: on Windows a generation another process is reading cannot
 * be deleted (EPERM / ENOTEMPTY). It is left for a later write; a failed
 * clean-up must not fail the write that has already been published.
 */
function collectOld(root: string, current: number): void {
  for (const name of readdirSync(root)) {
    const m = /^gen-(\d+)$/.exec(name);
    if (m && Number(m[1]) <= current - KEEP_GENERATIONS) {
      try {
        rmSync(join(root, name), { recursive: true, force: true });
      } catch (e) {
        console.error(`[TogoBridge] could not remove ${name} yet: ${(e as NodeJS.ErrnoException).code ?? e}`);
      }
    }
  }
}

/**
 * Read-only call: latest snapshot, no lock. If writers advance past
 * KEEP_GENERATIONS while we import, the generation may vanish under us;
 * retry once on the then-current generation.
 */
export function withRead<T>(root: string, fn: (con: Connection) => T | Promise<T>): Promise<T> {
  return serialized(() => readOnce(root, fn));
}

async function readOnce<T>(root: string, fn: (con: Connection) => T | Promise<T>): Promise<T> {
  mkdirSync(root, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    const con = await freshConnection();
    try {
      try {
        importGeneration(con, root, currentGeneration(root));
      } catch (e) {
        if (attempt === 0) continue;
        throw e;
      }
      return await fn(con);
    } finally {
      con.close();
      releaseFiles();
    }
  }
}

/** Mutating call: lock, load latest, change, publish a new generation. */
export function withWrite<T>(root: string, fn: (con: Connection) => T | Promise<T>): Promise<T> {
  return serialized(() => writeOnce(root, fn));
}

async function writeOnce<T>(root: string, fn: (con: Connection) => T | Promise<T>): Promise<T> {
  mkdirSync(root, { recursive: true });
  const release = await acquireLock(root);
  try {
    const gen = currentGeneration(root);
    const next = gen + 1;
    const con = await freshConnection();
    let published = false;
    try {
      importGeneration(con, root, gen);
      const result = await fn(con);
      const dir = genDir(root, next);
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); // leftover of a crash
      con.query(`EXPORT DATABASE ${sq(slashPath(dir))} (FORMAT CSV)`);
      const tmp = join(root, `CURRENT.tmp.${process.pid}`);
      writeFileSync(tmp, String(next));
      await replaceFile(tmp, join(root, 'CURRENT'));
      published = true;
      return result;
    } finally {
      con.close();
      releaseFiles(); // before collectOld: Windows cannot delete open files
      if (published) collectOld(root, next);
    }
  } finally {
    release();
  }
}
