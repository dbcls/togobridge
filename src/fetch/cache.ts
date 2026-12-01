/**
 * Per-item result cache in the DuckDB store (docs/specs.md §8).
 *
 * Keyed by (cache key, endpoint, item). The cache key covers the recipe id
 * and version, the sha256 of the batch query actually sent (a rebuilt
 * bundle with a changed query never reuses old rows), and the parameter
 * values. An item with no result rows is cached too, so it is not re-sent.
 *
 * Reads use withRead (no lock); writes use withWrite after the network work
 * is done (hard rule 11: never hold the lock across network I/O).
 */

import { createHash } from 'node:crypto';

import { withRead, withWrite, type Connection } from '../db/store.js';

/** Leading underscore: ingested table names never start with one (table/ingest.ts). */
export const CACHE_TABLE = '_fetch_cache';

export type Row = Record<string, string>;

export interface CacheEntry {
  item: string;
  rows: Row[];
}

export function cacheKey(recipeId: string, version: number, querySha256: string, params: Readonly<Record<string, string>> = {}): string {
  const p = Object.keys(params)
    .sort()
    .map((k) => [k, params[k]]);
  const ph = createHash('sha256').update(JSON.stringify(p), 'utf8').digest('hex').slice(0, 16);
  return `${recipeId}@${version}#${querySha256.slice(0, 16)}#${ph}`;
}

function sq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function ensureTable(con: Connection): void {
  con.query(
    `CREATE TABLE IF NOT EXISTS ${CACHE_TABLE} (cache_key VARCHAR, endpoint VARCHAR, item VARCHAR, n_rows INTEGER, rows_json VARCHAR, fetched_at VARCHAR)`,
  );
}

function tableExists(con: Connection): boolean {
  const r = con.query(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = ${sq(CACHE_TABLE)}`);
  return Number(r.toArray()[0]?.toJSON()['n'] ?? 0) > 0;
}

/** Cached entries for the given items (items not in the cache are absent). */
export async function cacheLookup(root: string, key: string, endpoint: string, items: readonly string[]): Promise<Map<string, Row[]>> {
  const want = new Set(items);
  const out = new Map<string, Row[]>();
  if (want.size === 0) return out;
  await withRead(root, (con) => {
    if (!tableExists(con)) return;
    const r = con.query(`SELECT item, rows_json FROM ${CACHE_TABLE} WHERE cache_key = ${sq(key)} AND endpoint = ${sq(endpoint)}`);
    for (const rec of r.toArray()) {
      const o = rec.toJSON() as { item: string; rows_json: string };
      if (want.has(o.item)) out.set(o.item, JSON.parse(o.rows_json) as Row[]);
    }
  });
  return out;
}

const INSERT_CHUNK = 500;

/** Store entries (replacing earlier ones for the same item). One snapshot generation. */
export async function cacheStore(root: string, key: string, endpoint: string, entries: readonly CacheEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const at = new Date().toISOString();
  await withWrite(root, (con) => {
    ensureTable(con);
    for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
      const chunk = entries.slice(i, i + INSERT_CHUNK);
      con.query(
        `DELETE FROM ${CACHE_TABLE} WHERE cache_key = ${sq(key)} AND endpoint = ${sq(endpoint)} AND item IN (${chunk.map((e) => sq(e.item)).join(', ')})`,
      );
      const values = chunk
        .map((e) => `(${sq(key)}, ${sq(endpoint)}, ${sq(e.item)}, ${e.rows.length}, ${sq(JSON.stringify(e.rows))}, ${sq(at)})`)
        .join(',\n');
      con.query(`INSERT INTO ${CACHE_TABLE} VALUES ${values}`);
    }
  });
}
