// Ported from togobench v0.1.0 (MIT): tests/ingest.test.ts
/**
 * Smoke test for the ingest tool path. Hits DuckDB with a tiny CSV and
 * verifies row count + nullstr behavior.
 *
 * The MCP server registration plumbing is exercised by importing the same
 * helpers the tool uses (we don't spin up a full MCP transport here —
 * an integration test for that lives elsewhere).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeConnection, runStatement, selectRows, sqlString } from '../src/db/duck.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'togobridge-test-'));
const dbPath = join(tmpDir, 'test.duckdb');
const csvPath = join(tmpDir, 'data.csv');

beforeAll(() => {
  // Point the connection helper at a throwaway DB.
  process.env['TOGOBRIDGE_DB_PATH'] = dbPath;
  writeFileSync(
    csvPath,
    [
      'compound,target,ic50',
      'imatinib,P00533,250',
      'erlotinib,P00533,3.0',
      'unknown,P00533,N.D.',
    ].join('\n'),
    'utf8',
  );
});

afterAll(async () => {
  await closeConnection();
});

describe('ingest path', () => {
  it('loads a CSV and converts N.D. to NULL', async () => {
    await runStatement(`
      CREATE OR REPLACE TABLE screening AS
      SELECT * FROM read_csv(
        ${sqlString(csvPath)},
        delim=',',
        header=true,
        nullstr=['N.D.'],
        all_varchar=true
      )
    `);
    const rows = await selectRows(
      'SELECT compound, ic50 FROM screening ORDER BY compound',
    );
    expect(rows).toHaveLength(3);
    const ic50ByCompound = Object.fromEntries(
      rows.map((r) => [r['compound'], r['ic50']]),
    );
    expect(ic50ByCompound['imatinib']).toBe('250');
    expect(ic50ByCompound['erlotinib']).toBe('3.0');
    expect(ic50ByCompound['unknown']).toBeNull();
  });
});
