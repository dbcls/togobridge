/**
 * Paths DuckDB-WASM cannot glob: its Node runtime resolves files through
 * fast-glob, so `\` (Windows separators) and `( [ {` in a path matched
 * nothing and open_table failed with the delimiter message (Windows 11,
 * OneDrive workspace, 2026-12-08). Brackets reproduce it on any OS.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openTable } from '../src/table/open.js';
import { IngestError } from '../src/table/ingest.js';
import { globSafePath } from '../src/db/store.js';
import { listTables } from '../src/tools/list_work.js';

const base = mkdtempSync(join(tmpdir(), 'togobridge-paths-'));
const ws = join(base, 'OneDrive - lab (1) [x] {y}', 'togobridge');
const data = join(base, 'Data (2026) [raw] {a,b}');

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  mkdirSync(data, { recursive: true });
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  writeFileSync(join(data, 'deg list (v2).csv'), 'gene_symbol,log2fc\nTP53,1.5\nBRCA1,-2.0\n');
  writeFileSync(join(data, 'broken.csv'), 'a,b\n"x,1\ny,2\n');
});

describe('paths with glob syntax', () => {
  it('opens a table when the file and the workspace paths contain brackets', async () => {
    const first = await openTable(join(data, 'deg list (v2).csv'));
    expect(first.manifest.n_rows).toBe(2);
    // The second write imports the first snapshot (load.sql paths).
    const second = await openTable(join(data, 'deg list (v2).csv'));
    expect(second.manifest.table).not.toBe(first.manifest.table);
    expect((await listTables()).length).toBe(2);
  });

  it('still reports malformed CSV as a delimiter or quote problem', async () => {
    await expect(openTable(join(data, 'broken.csv'))).rejects.toThrow(IngestError);
    await expect(openTable(join(data, 'broken.csv'))).rejects.toThrow(/区切り文字や引用符/);
  });

  it('turns a Windows path into a forward-slash pattern with glob syntax escaped', () => {
    expect(globSafePath('C:\\Users\\user\\OneDrive - Lab\\Document\\deg_list.csv', '\\')).toBe(
      'C:/Users/user/OneDrive - Lab/Document/deg_list.csv',
    );
    expect(globSafePath('C:\\Data (1)\\[x] {a,b}\\t.csv', '\\')).toBe('C:/Data \\(1\\)/\\[x\\] [{]a,b[}]/t.csv');
  });
});
