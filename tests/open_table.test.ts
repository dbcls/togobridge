import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';

import { openTable, summarizeOpen } from '../src/table/open.js';
import { readManifest, sendableColumns, writeManifest } from '../src/table/manifest.js';
import { formatTables, listTables } from '../src/tools/list_work.js';
import { IngestError } from '../src/table/ingest.js';
import { MODEL_RESULT_MAX_BYTES } from '../src/tools/result.js';
import { withoutPlanIds } from './leak.js';

const ws = mkdtempSync(join(tmpdir(), 'togobridge-open-'));
const data = mkdtempSync(join(tmpdir(), 'togobridge-open-data-'));

// Cell values carry markers that must never appear in model-facing text.
const MARK_NAMES = Array.from({ length: 40 }, (_, i) => `zqmark-compound-${i}`);
const MARK_VALUES = Array.from({ length: 40 }, (_, i) => `98765.${4321 + i}`);

beforeAll(() => {
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  process.env['TOGOBRIDGE_EXCLUDED_COLUMNS'] = 'plate_id';
  const lines = ['compound_name,plate_id,ic50_nM,uniprot'];
  for (let i = 0; i < 40; i++) lines.push(`${MARK_NAMES[i]},PL-${i % 3},${MARK_VALUES[i]},P00533`);
  writeFileSync(join(data, 'Screen 2026.csv'), lines.join('\n') + '\n');
});

function assertNoValues(text: string): void {
  for (const v of [...MARK_NAMES, ...MARK_VALUES, 'P00533', 'PL-1']) expect(withoutPlanIds(text)).not.toContain(v);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
}

describe('open_table', () => {
  it('reads a CSV, classifies columns and returns no cell values to the model', async () => {
    const { manifest } = await openTable(join(data, 'Screen 2026.csv'));
    expect(manifest.table).toBe('screen_2026');
    expect(manifest.n_rows).toBe(40);
    const roles = Object.fromEntries(manifest.columns.map((c) => [c.name, [c.role, c.kind]]));
    expect(roles['compound_name']).toEqual(['name', 'compound_name']);
    expect(roles['ic50_nM']).toEqual(['measurement', undefined]);
    expect(roles['uniprot']).toEqual(['identifier', 'uniprot']);
    expect(manifest.columns.find((c) => c.name === 'plate_id')?.excluded).toBe(true);
    assertNoValues(summarizeOpen(manifest));
  });

  it('stores no samples for measurement columns and sends nothing before confirmation', async () => {
    const m = (await readManifest('screen_2026'))!;
    expect(m.columns.find((c) => c.name === 'ic50_nM')?.samples).toBeUndefined();
    expect(sendableColumns(m)).toEqual([]);
    m.confirmed = true;
    await writeManifest(m);
    expect(sendableColumns((await readManifest('screen_2026'))!).map((c) => c.name)).toEqual(['compound_name', 'uniprot']);
  });

  it('gives a second file of the same name a new table', async () => {
    const { manifest } = await openTable(join(data, 'Screen 2026.csv'));
    expect(manifest.table).toBe('screen_2026_2');
  });

  it('reads Shift_JIS CSV', async () => {
    // "化合物,値\nA,1\nB,2\n" in Shift_JIS
    const sjis = Buffer.from([0x89, 0xbb, 0x8d, 0x87, 0x95, 0xa8, 0x2c, 0x92, 0x6c, 0x0a, 0x41, 0x2c, 0x31, 0x0a, 0x42, 0x2c, 0x32, 0x0a]);
    writeFileSync(join(data, 'sjis.csv'), sjis);
    const { manifest } = await openTable(join(data, 'sjis.csv'));
    expect(manifest.columns.map((c) => c.name)).toEqual(['化合物', '値']);
    expect(manifest.source.encoding).toBe('shift_jis');
  });

  it('reads XLSX and reports other sheets by name only', async () => {
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet('DEG');
    s1.addRow(['gene_symbol', 'log2FC']);
    s1.addRow(['EGFR', 2.31]);
    s1.addRow(['TP53', { formula: '1-2.84', result: -1.84 }]);
    wb.addWorksheet('notes').addRow(['zqmark-note']);
    await wb.xlsx.writeFile(join(data, 'deg.xlsx'));
    const { manifest, other_sheets } = await openTable(join(data, 'deg.xlsx'));
    expect(manifest.source.sheet).toBe('DEG');
    expect(other_sheets).toEqual(['notes']);
    expect(manifest.columns.map((c) => [c.name, c.role])).toEqual([['gene_symbol', 'name'], ['log2FC', 'measurement']]);
    const text = summarizeOpen(manifest, other_sheets);
    expect(withoutPlanIds(text)).not.toContain('EGFR');
    expect(withoutPlanIds(text)).not.toContain('zqmark-note');
  });

  it('rejects unsupported files with a Japanese message', async () => {
    writeFileSync(join(data, 'old.xls'), 'x');
    await expect(openTable(join(data, 'old.xls'))).rejects.toThrow(IngestError);
    await expect(openTable('relative.csv')).rejects.toThrow('inbox に「relative.csv」が見つかりません');
  });

  it('list_work shows names, rows and confirmation only', async () => {
    const text = formatTables(await listTables());
    expect(text).toContain('screen_2026: 40行、列の役割は確定済み');
    expect(text).toContain('screen_2026_2: 40行、列の役割は未確定');
    assertNoValues(text);
  });

  it('keeps the summary under the cap for very wide tables', async () => {
    const cols = Array.from({ length: 300 }, (_, i) => `measurement_column_with_a_long_name_${i}`);
    const lines = [cols.join(','), cols.map((_, i) => String(i)).join(',')];
    writeFileSync(join(data, 'wide.csv'), lines.join('\n') + '\n');
    const { manifest } = await openTable(join(data, 'wide.csv'));
    expect(Buffer.byteLength(summarizeOpen(manifest), 'utf8')).toBeLessThan(MODEL_RESULT_MAX_BYTES);
  });
});
