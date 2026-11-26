// Ported from togobench v0.1.0 (MIT): tests/snapshot.test.ts
/**
 * Snapshot persistence round-trip test.
 *
 * The duckdb-wasm migration runs the database in-memory and persists
 * across MCP sessions via EXPORT/IMPORT DATABASE bookends in src/duck.ts.
 * This test exercises the round-trip explicitly: write → snapshot → tear
 * down → fresh connection → load snapshot → verify same data.
 *
 *   1. Open a connection, ingest two tables, call saveSnapshot(dir).
 *   2. closeConnection() to discard the in-memory state.
 *   3. Open a new connection pointed at the same dir; auto-load fires.
 *   4. Confirm both tables are present with identical contents.
 *   5. Verify the on-disk format matches what src/duck.ts emits:
 *      schema.sql + load.sql + per-table CSV (this is the format the
 *      sandbox validation pinned).
 *   6. markDirty() debounce smoke: ingest a fresh row → wait for the
 *      debounce window → snapshot dir reflects the new row without an
 *      explicit saveSnapshot call.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  closeConnection,
  loadSnapshot,
  markDirty,
  runStatement,
  saveSnapshot,
  selectRows,
  sqlString,
} from '../src/db/duck.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'togobridge-snapshot-'));
const snapshotDir = join(tmpDir, 'snapshot');

beforeAll(() => {
  // Point auto-snapshot here. Tests in other files use TOGOBRIDGE_DB_PATH
  // for the same purpose; we share the convention.
  process.env['TOGOBRIDGE_DB_PATH'] = snapshotDir;
});

afterAll(async () => {
  await closeConnection();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('snapshot persistence', () => {
  it('round-trips two tables across closeConnection (explicit save)', async () => {
    // Phase 1: write data, then EXPORT.
    await runStatement(`
      CREATE OR REPLACE TABLE proteins (acc VARCHAR, name VARCHAR)
    `);
    await runStatement(`
      INSERT INTO proteins VALUES
        ('P00533', 'EGFR'), ('P10145', 'IL-8'), ('P12345', 'AATM_RABIT')
    `);
    await runStatement(`CREATE OR REPLACE TABLE compounds (id VARCHAR)`);
    await runStatement(
      `INSERT INTO compounds VALUES ('CHEMBL941'), ('CHEMBL553')`,
    );
    await saveSnapshot(snapshotDir);

    // Format guard: schema.sql + load.sql + per-table CSV
    expect(existsSync(join(snapshotDir, 'schema.sql'))).toBe(true);
    expect(existsSync(join(snapshotDir, 'load.sql'))).toBe(true);
    const files = readdirSync(snapshotDir).sort();
    expect(files).toContain('proteins.csv');
    expect(files).toContain('compounds.csv');
    const proteinsCsv = readFileSync(join(snapshotDir, 'proteins.csv'), 'utf8');
    expect(proteinsCsv).toContain('P00533');
    expect(proteinsCsv).toContain('EGFR');

    // Phase 2: tear down, fresh connection, IMPORT, verify.
    await closeConnection();

    const reloaded = await loadSnapshot(snapshotDir);
    expect(reloaded).toBe(true);

    const proteins = await selectRows(`SELECT acc, name FROM proteins ORDER BY acc`);
    expect(proteins).toEqual([
      { acc: 'P00533', name: 'EGFR' },
      { acc: 'P10145', name: 'IL-8' },
      { acc: 'P12345', name: 'AATM_RABIT' },
    ]);
    const compounds = await selectRows(`SELECT id FROM compounds ORDER BY id`);
    expect(compounds.map((r) => r['id'])).toEqual(['CHEMBL553', 'CHEMBL941']);
  });

  it('loadSnapshot is a no-op when the directory has no schema.sql', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'togobridge-empty-snapshot-'));
    const ok = await loadSnapshot(empty);
    expect(ok).toBe(false);
    rmSync(empty, { recursive: true, force: true });
  });

  it('markDirty() triggers a debounced auto-save', async () => {
    // Start from the snapshot the previous test left behind. Add a new
    // row + a new table; markDirty should flush within the debounce
    // window (500ms) without an explicit saveSnapshot call.
    await runStatement(
      `INSERT INTO proteins VALUES (${sqlString('Q9Y6Y9')}, ${sqlString('LY96')})`,
    );
    await runStatement(`CREATE OR REPLACE TABLE deg_run (gene VARCHAR)`);
    await runStatement(
      `INSERT INTO deg_run VALUES (${sqlString('TP53')}), (${sqlString('BRCA1')})`,
    );
    markDirty();

    // Give the debounce timer + a typical 30-300ms export window room to
    // land. 1.5s is generous; the test would still finish promptly even
    // on a slow machine.
    await sleep(1_500);

    // Re-import in a fresh connection and confirm the new state is on disk.
    await closeConnection();
    const reloaded = await loadSnapshot(snapshotDir);
    expect(reloaded).toBe(true);

    const deg = await selectRows(`SELECT gene FROM deg_run ORDER BY gene`);
    expect(deg.map((r) => r['gene'])).toEqual(['BRCA1', 'TP53']);

    const rows = await selectRows(
      `SELECT acc FROM proteins WHERE acc = 'Q9Y6Y9'`,
    );
    expect(rows).toHaveLength(1);
  });
});
