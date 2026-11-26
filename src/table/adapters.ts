// Ported from togobench v0.1.0 (MIT): src/adapters.ts
/**
 * Adapters for the three response shapes returned by TogoMCP tools.
 *
 *   run_sparql              → CSV string
 *   togoid_convertId        → 2D array [[src, tgt], ...]
 *   search_*_entity         → JSON array [{key, value, ...}, ...]
 *
 * Each adapter materializes the response into a DuckDB table so downstream
 * SQL JOINs work uniformly.
 */

import { runStatement, safeIdentifier, selectRows, sqlString } from '../db/duck.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Materialize a CSV string (the response body of `run_sparql`) into a
 * DuckDB table. Returns the row count.
 */
export async function materializeCsv(
  tableName: string,
  csv: string,
  options: { delimiter?: string } = {},
): Promise<number> {
  const safe = safeIdentifier(tableName);
  const tmp = await mkdtemp(join(tmpdir(), 'togobridge-csv-'));
  const tmpFile = join(tmp, `${safe}.csv`);
  await writeFile(tmpFile, csv, 'utf8');
  const delim = options.delimiter ?? ',';
  await runStatement(`
    CREATE OR REPLACE TABLE ${safe} AS
    SELECT * FROM read_csv_auto(${sqlString(tmpFile)}, delim=${sqlString(delim)}, header=true)
  `);
  const rows = await selectRows(`SELECT COUNT(*) AS n FROM ${safe}`);
  return Number(rows[0]?.['n'] ?? 0);
}

/**
 * Materialize a 2D-array response (the shape of `togoid_convertId`) into a
 * DuckDB table with two columns. Returns the row count.
 */
export async function materializePairs(
  tableName: string,
  pairs: ReadonlyArray<readonly [string, string]>,
  columnNames: readonly [string, string] = ['source_id', 'target_id'],
): Promise<number> {
  const safe = safeIdentifier(tableName);
  const c1 = safeIdentifier(columnNames[0]);
  const c2 = safeIdentifier(columnNames[1]);
  await runStatement(`
    CREATE OR REPLACE TABLE ${safe} (${c1} VARCHAR, ${c2} VARCHAR)
  `);
  if (pairs.length === 0) return 0;
  const valuesSql = pairs
    .map(([a, b]) => `(${sqlString(a)}, ${sqlString(b)})`)
    .join(', ');
  await runStatement(`INSERT INTO ${safe} VALUES ${valuesSql}`);
  return pairs.length;
}

/**
 * Materialize a JSON-list response (the shape of `search_*_entity`) into a
 * DuckDB table. The columns are inferred from the union of object keys in
 * the input. Returns the row count.
 */
export async function materializeJsonList(
  tableName: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): Promise<number> {
  const safe = safeIdentifier(tableName);
  if (rows.length === 0) {
    await runStatement(`CREATE OR REPLACE TABLE ${safe} (placeholder VARCHAR)`);
    await runStatement(`DELETE FROM ${safe}`);
    return 0;
  }
  // Materialize via a temp NDJSON file so DuckDB infers the schema.
  const tmp = await mkdtemp(join(tmpdir(), 'togobridge-json-'));
  const tmpFile = join(tmp, `${safe}.ndjson`);
  const ndjson = rows.map((r) => JSON.stringify(r)).join('\n');
  await writeFile(tmpFile, ndjson, 'utf8');
  await runStatement(`
    CREATE OR REPLACE TABLE ${safe} AS
    SELECT * FROM read_json_auto(${sqlString(tmpFile)}, format='newline_delimited')
  `);
  const counted = await selectRows(`SELECT COUNT(*) AS n FROM ${safe}`);
  return Number(counted[0]?.['n'] ?? 0);
}
