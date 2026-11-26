// Ported from togobench v0.1.0 (MIT): src/duck.ts
/**
 * DuckDB lifecycle — duckdb-wasm + EXPORT/IMPORT snapshot persistence.
 *
 * Why duckdb-wasm: shipping the native `@duckdb/node-api` binding inside an
 * `.mcpb` ran into macOS Library Validation — Claude Desktop's hardened
 * runtime refuses to `dlopen` a `*.dylib` signed with a different Team ID,
 * and ad-hoc re-signing did not bypass that check. duckdb-wasm has no
 * native dylibs (pure WebAssembly + JS), so the bundle is portable across
 * machines without per-user codesigning.
 *
 * Why EXPORT/IMPORT snapshots: duckdb-wasm's Node runtime is read-only at
 * the host fs (its JS shim has only `fs.read*` calls and rejects
 * `opfs://` with "Unsupported data protocol"), so a file-backed
 * `db.open({ path: '/file.duckdb' })` writes to Emscripten's MEMFS and
 * gets thrown away on shutdown. The escape hatch is `EXPORT DATABASE` /
 * `IMPORT DATABASE`: those route through DuckDB's WASM-internal NODEFS
 * adapter rather than the JS shim, and they DO write to the host fs. So
 * we run everything in-memory and bookend the connection lifecycle with
 * snapshot save/restore.
 *
 * Public API (preserved from the @duckdb/node-api version so callers do
 * not change):
 *
 *   getConnection()    — lazy-init in-memory DB + auto-load snapshot
 *   closeConnection()  — flush pending save + tear down
 *   runStatement(sql)  — DDL / no-row-result
 *   selectRows(sql)    — SELECT, returns plain row objects
 *   safeIdentifier()   — SQL identifier validation
 *   sqlString()        — SQL string-literal escape
 *
 * Public additions for snapshot persistence:
 *
 *   loadSnapshot(dir)  — explicit IMPORT DATABASE (no-op if dir empty)
 *   saveSnapshot(dir)  — explicit EXPORT DATABASE (FORMAT CSV)
 *   markDirty()        — schedule a debounced auto-save
 *
 * Snapshot location:
 *   process.env.TOGOBRIDGE_DB_PATH (verbatim, treated as a directory) or
 *   ${WORKSPACE}/togobridge-snapshot/. Sandbox validation showed
 *   100/10K/100K rows export in 30-300ms and import in 90-410ms, so the
 *   500ms debounce keeps the snapshot fresh without coalescing meaningful
 *   bursts of work.
 */

import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { getDuckDBPath } from '../workspace.js';

// Type-only imports — erased at compile time. Runtime uses dynamic import
// so a broken WASM load does not kill the MCP server before it can answer
// `initialize`.
import type * as DuckDBWasm from '@duckdb/duckdb-wasm/blocking';

type DuckDBModule = typeof DuckDBWasm;
type DuckDBNodeBindings = ReturnType<DuckDBModule['createDuckDB']> extends Promise<infer R>
  ? R
  : never;
type DuckDBConnection = ReturnType<DuckDBNodeBindings['connect']>;

let _module: DuckDBModule | null = null;
let _db: DuckDBNodeBindings | null = null;
let _connection: DuckDBConnection | null = null;
let _exitHandlerInstalled = false;

// ---- Snapshot persistence state -----------------------------------------

let _dirty = false;
let _saving = false;
let _saveTimer: NodeJS.Timeout | null = null;
const SAVE_DEBOUNCE_MS = 500;

// ---- Module loader -------------------------------------------------------

async function loadModule(): Promise<DuckDBModule> {
  if (_module) return _module;
  _module = (await import('@duckdb/duckdb-wasm/blocking')) as DuckDBModule;
  return _module;
}

/**
 * Find the duckdb-wasm `dist/` directory at runtime. The package ships
 * platform-agnostic `.wasm` blobs and Node-specific worker `.cjs` files
 * we need to feed to `createDuckDB`. We resolve a known asset
 * (`dist/duckdb-eh.wasm`) and use its parent.
 */
function resolveDistDir(): string {
  const requireFromHere = createRequire(import.meta.url);
  const wasmPath = requireFromHere.resolve(
    '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm',
  );
  return dirname(wasmPath);
}

function makeBundles(distDir: string): DuckDBWasm.DuckDBBundles {
  return {
    mvp: {
      mainModule: join(distDir, 'duckdb-mvp.wasm'),
      mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs'),
    },
    eh: {
      mainModule: join(distDir, 'duckdb-eh.wasm'),
      mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs'),
    },
  };
}

// ---- Path resolution -----------------------------------------------------

/**
 * Snapshot directory. EXPORT DATABASE creates this directory if it does
 * not exist; IMPORT DATABASE reads `schema.sql` + `load.sql` + per-table
 * CSV files from inside it. The env var name is preserved from the old
 * file-based design — the value is treated as a directory path verbatim.
 */
async function getSnapshotDir(): Promise<string> {
  const fromEnv = process.env['TOGOBRIDGE_DB_PATH'];
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  // getDuckDBPath() returns ${WORKSPACE}/togobridge.duckdb. We adapt that
  // to a sibling directory so the on-disk artifact name reflects the new
  // multi-file format.
  const legacy = await getDuckDBPath();
  return legacy.replace(/\.duckdb$/i, '-snapshot');
}

// ---- Connection lifecycle ------------------------------------------------

async function ensureConnection(): Promise<DuckDBConnection> {
  if (_connection) return _connection;
  const mod = await loadModule();
  const distDir = resolveDistDir();
  const bundles = makeBundles(distDir);
  const logger = new mod.ConsoleLogger(mod.LogLevel.WARNING);
  _db = await mod.createDuckDB(bundles, logger, mod.NODE_RUNTIME);
  await _db.instantiate(() => {});
  _db.open({}); // in-memory; persistence is via EXPORT/IMPORT.
  _connection = _db.connect();
  installExitHandler();
  return _connection;
}

function installExitHandler(): void {
  if (_exitHandlerInstalled) return;
  _exitHandlerInstalled = true;
  // Best-effort flush on graceful exit. The MCP server normally lives for
  // the parent's lifetime; this is a backstop for `node`-managed exits.
  process.on('beforeExit', () => {
    if (_saveTimer) clearTimeout(_saveTimer);
    void runScheduledSave();
  });
}

export async function getConnection(): Promise<DuckDBConnection> {
  const wasFresh = _connection === null;
  const con = await ensureConnection();
  if (wasFresh) {
    const dir = await getSnapshotDir();
    loadSnapshotInto(con, dir);
  }
  return con;
}

export async function closeConnection(): Promise<void> {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
  // Make absolutely sure any pending dirty state lands on disk before tear-down.
  await runScheduledSave();
  if (_connection) {
    _connection.close();
    _connection = null;
  }
  if (_db) {
    _db.reset();
    _db = null;
  }
}

// ---- Public query API ----------------------------------------------------

export async function runStatement(sql: string): Promise<void> {
  const con = await getConnection();
  con.query(sql);
}

export async function selectRows(
  sql: string,
): Promise<Record<string, unknown>[]> {
  const con = await getConnection();
  const table = con.query(sql);
  return arrowToRowObjects(table);
}

/**
 * Convert an Apache Arrow Table (the duckdb-wasm result shape) into the
 * plain-object array shape the rest of TogoBridge expects.
 *
 * Arrow's per-row `.toJSON()` covers the common cases (strings, numbers,
 * booleans, nulls) and returns BigInt for INT64 columns. Callers that
 * need a plain Number for `COUNT(*)` already wrap with `Number(...)`, so
 * we leave BigInt as-is rather than lose precision.
 */
function arrowToRowObjects(table: unknown): Record<string, unknown>[] {
  const rows = (table as { toArray(): Array<{ toJSON(): Record<string, unknown> }> })
    .toArray();
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    out.push(r.toJSON());
  }
  return out;
}

// ---- Snapshot persistence ------------------------------------------------

/**
 * IMPORT DATABASE from `dir` if it has a `schema.sql` indicator file.
 * Returns true if a snapshot was loaded, false if nothing was found
 * (first-run case). Does NOT throw on missing directory.
 */
export async function loadSnapshot(dir: string): Promise<boolean> {
  const con = await ensureConnection();
  return loadSnapshotInto(con, dir);
}

function loadSnapshotInto(con: DuckDBConnection, dir: string): boolean {
  const schema = join(dir, 'schema.sql');
  try {
    if (!statSync(schema).isFile()) return false;
  } catch {
    return false;
  }
  con.query(`IMPORT DATABASE ${sqlString(dir)}`);
  return true;
}

/**
 * EXPORT DATABASE (FORMAT CSV) to `dir`. Output is a directory of
 * `schema.sql` + `load.sql` + one `<table>.csv` per table. Sandbox
 * validation: 30-300ms for 100-100K rows.
 *
 * Implementation note: we cannot just `rmSync(dir)` and `EXPORT` to the
 * same path. After a previous `IMPORT DATABASE` the WASM-side filesystem
 * keeps handles open in read mode; reusing those paths for a write
 * fails with "Invalid Error: File is not opened in write mode".
 *
 * Instead we write to a sibling `.tmp` dir, then atomically swap:
 * delete the old `dir`, rename `.tmp` to `dir`. Each EXPORT touches
 * fresh paths so no read-mode handle is reused. This also gives crash
 * safety — a failure mid-EXPORT leaves the old snapshot intact.
 *
 * The wipe is also necessary semantically: a table that existed in
 * snapshot N but was dropped before snapshot N+1 would otherwise
 * survive in the saved CSVs.
 */
export async function saveSnapshot(dir: string): Promise<void> {
  const con = await ensureConnection();
  const stagingDir = `${dir}.tmp.${process.pid}.${Date.now()}`;
  // EXPORT DATABASE itself creates the directory.
  con.query(`EXPORT DATABASE ${sqlString(stagingDir)} (FORMAT CSV)`);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
  }
  renameSync(stagingDir, dir);
}

/**
 * Mark the database as having uncommitted changes. Schedules a debounced
 * snapshot save; if `markDirty()` is called repeatedly inside the
 * debounce window only one save fires. Safe to call from anywhere; does
 * not block.
 *
 * Tools that mutate DuckDB state (ingest + the record_* family) call this
 * after their final write so a Claude Desktop restart does not lose the
 * researcher's work.
 */
export function markDirty(): void {
  _dirty = true;
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    void runScheduledSave();
  }, SAVE_DEBOUNCE_MS);
  // Don't keep the event loop alive solely for the debounce timer — it
  // would block process exit in tests.
  _saveTimer.unref();
}

async function runScheduledSave(): Promise<void> {
  if (_saving) return; // a save is in flight; it will pick up the new _dirty
  while (_dirty) {
    _saving = true;
    _dirty = false;
    try {
      const dir = await getSnapshotDir();
      await saveSnapshot(dir);
    } catch (err) {
      // Print and re-mark dirty so the next markDirty / closeConnection
      // gets another chance. We deliberately do not rethrow — a snapshot
      // failure should not crash a tool result.
      console.error('[togobridge] snapshot save failed:', err);
      _dirty = true;
      _saving = false;
      break;
    }
    _saving = false;
  }
}

// ---- Pure helpers (unchanged) -------------------------------------------

/**
 * Validate that a string is safe to interpolate as a SQL identifier
 * (table or column name). Throws on suspicious input. Use this whenever
 * a tool argument is going to land inside a CREATE TABLE / SELECT.
 */
export function safeIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
    throw new Error(`unsafe SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

/** Quote a string literal for SQL by escaping single quotes. */
export function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}
