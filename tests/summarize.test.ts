// Ported from togobench v0.1.0 (MIT): tests/summarize.test.ts
/**
 * Tests for the summarize tool. Covers the four shapes summarize knows:
 *
 *   1. plain table              — missing-rate + numeric stats + Tukey outliers
 *   2. resolution table         — confidence breakdown + audit reuse
 *   3. conversion result        — sibling __pairs / __unresolved + expansion
 *   4. enrichment result        — sibling __agg + low-support keys
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeConnection, runStatement } from '../src/db/duck.js';
import { summarizeTable, formatReport } from '../src/audit/summarize.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'togobridge-summarize-'));
const dbPath = join(tmpDir, 'test.duckdb');

beforeAll(() => {
  process.env['TOGOBRIDGE_DB_PATH'] = dbPath;
});

afterAll(async () => {
  await closeConnection();
});

describe('summarize: plain table', () => {
  it('reports row count, missing rate, numeric stats, and Tukey outliers', async () => {
    await runStatement(`CREATE OR REPLACE TABLE plain_demo (label VARCHAR, value DOUBLE)`);
    // Ten rows: nine clustered around 1–9, one wild outlier (1000).
    await runStatement(`
      INSERT INTO plain_demo VALUES
        ('a', 1), ('b', 2), ('c', 3), ('d', 4), ('e', 5),
        ('f', 6), ('g', 7), ('h', 8), ('i', 9), ('j', 1000),
        ('k', NULL)
    `);
    const r = await summarizeTable({ table_name: 'plain_demo' });
    expect(r.rows).toBe(11);

    const value = r.columns.find((c) => c.name === 'value')!;
    expect(value.missing).toBe(1);
    expect(Math.abs(value.missing_rate - 1 / 11)).toBeLessThan(1e-9);
    expect(value.numeric).toBeDefined();
    expect(value.numeric!.min).toBe(1);
    expect(value.numeric!.max).toBe(1000);
    expect(value.numeric!.outliers).toBe(1);

    const label = r.columns.find((c) => c.name === 'label')!;
    expect(label.numeric).toBeUndefined();

    const text = formatReport(r);
    expect(text).toContain('plain_demo');
    expect(text).toContain('outlier(s)');
    // No overlays for a plain table.
    expect(text).not.toContain('resolution:');
    expect(text).not.toContain('conversion:');
    expect(text).not.toContain('enrichment:');
  });

  it('skips numeric stats when fewer than 4 non-null values', async () => {
    await runStatement(`CREATE OR REPLACE TABLE tiny_numeric (v DOUBLE)`);
    await runStatement(`INSERT INTO tiny_numeric VALUES (1), (2), (3)`);
    const r = await summarizeTable({ table_name: 'tiny_numeric' });
    const v = r.columns.find((c) => c.name === 'v')!;
    expect(v.numeric).toBeUndefined();
  });
});
