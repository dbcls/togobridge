import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeConnection, runStatement } from '../src/db/duck.js';
import { formatTables, listTables } from '../src/tools/list_work.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'togobridge-listwork-'));

beforeAll(() => {
  process.env['TOGOBRIDGE_DB_PATH'] = join(tmpDir, 'snap');
});
afterAll(async () => {
  await closeConnection();
});

describe('list_work', () => {
  it('lists names and row counts only, never values', async () => {
    await runStatement(`CREATE TABLE screen AS SELECT * FROM (VALUES ('imatinib', 220), ('gefitinib', 33)) t(name, ic50)`);
    const tables = await listTables();
    expect(tables).toContainEqual({ name: 'screen', rows: 2 });
    const text = formatTables(tables);
    expect(text).toContain('screen: 2行');
    expect(text).not.toContain('imatinib');
  });

  it('stays under the result cap with many tables', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ name: `t_${i}_${'x'.repeat(40)}`, rows: i }));
    expect(Buffer.byteLength(formatTables(many), 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
  });
});
