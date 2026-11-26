// Ported from togobench v0.1.0 (MIT): tests/probe.test.ts
/**
 * Round-trip test for the `probe` tool: build a small heterogeneous table,
 * run the deterministic classifier, then write and re-read the YAML manifest.
 *
 * Per-column expectations exercise each of the four roles:
 *   - identifier (UniProt regex match)
 *   - measurement (numeric)
 *   - categorical (low cardinality)
 *   - opaque (high-distinct free text)
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeConnection, runStatement } from '../src/db/duck.js';
import { readManifest, writeManifest } from '../src/table/manifest.js';
import { probeTable } from '../src/table/probe.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'togobridge-probe-test-'));

beforeAll(async () => {
  process.env['TOGOBRIDGE_WORKSPACE'] = tmpDir;
  process.env['TOGOBRIDGE_DB_PATH'] = join(tmpDir, 'test.duckdb');

  await runStatement(`
    CREATE OR REPLACE TABLE assay AS
    SELECT * FROM (VALUES
      ('P00533', 250.0, 'biochemical', 'Strong inhibition seen in replicate A'),
      ('Q9Y6K1', 3.0,   'biochemical', 'No inhibition observed at top dose'),
      ('O60674', 12.5,  'cell-based',  'Cytotoxic at concentrations above 10 uM'),
      ('P11362', 88.7,  'cell-based',  'Selectivity over related kinases is moderate'),
      ('Q06187', 1.4,   'biochemical', 'Hit confirmed in orthogonal assay format')
    ) AS t(accession, ic50_nM, assay_type, notes)
  `);
});

afterAll(async () => {
  await closeConnection();
});

describe('probe tool', () => {
  it('classifies each column role and round-trips the manifest YAML', async () => {
    const manifest = await probeTable('assay');

    expect(manifest.table_name).toBe('assay');
    expect(manifest.n_rows).toBe(5);
    expect(manifest.n_sampled).toBe(5);
    expect(manifest.columns).toHaveLength(4);

    const byName = Object.fromEntries(manifest.columns.map((c) => [c.name, c]));

    expect(byName['accession']?.role).toBe('identifier');
    expect(byName['accession']?.database).toBe('uniprot');
    expect(byName['accession']?.confidence).toBe('HIGH');

    expect(byName['ic50_nM']?.role).toBe('measurement');
    expect(byName['ic50_nM']?.confidence).toBe('HIGH');

    expect(byName['assay_type']?.role).toBe('categorical');

    expect(byName['notes']?.role).toBe('opaque');

    const path = await writeManifest(manifest);
    expect(path).toMatch(/manifests\/assay\.yaml$/);

    const reloaded = await readManifest('assay');
    expect(reloaded).not.toBeNull();
    expect(reloaded?.table_name).toBe('assay');
    expect(reloaded?.columns.map((c) => c.name)).toEqual([
      'accession',
      'ic50_nM',
      'assay_type',
      'notes',
    ]);
    expect(reloaded?.columns[0]?.database).toBe('uniprot');
  });

  it('returns null when no manifest exists for a table', async () => {
    const missing = await readManifest('table_that_was_never_probed');
    expect(missing).toBeNull();
  });
});
