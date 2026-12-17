/**
 * Tables in the workspace's inbox open by file name alone; absolute paths
 * and ~ work as before; names may not leave the inbox.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openTable } from '../src/table/open.js';
import { formatWork } from '../src/tools/list_work.js';
import { getInboxDir, resolveTablePath, TablePathError } from '../src/workspace.js';

const ws = mkdtempSync(join(tmpdir(), 'togobridge-inbox-'));
const elsewhere = mkdtempSync(join(tmpdir(), 'togobridge-inbox-data-'));
const CSV = 'gene_symbol,log2fc\nTP53,1.5\nBRCA1,-2.0\n';

beforeAll(async () => {
  process.env['TOGOBRIDGE_WORKSPACE'] = ws;
  const inbox = await getInboxDir();
  writeFileSync(join(inbox, 'deg list.csv'), CSV);
  mkdirSync(join(inbox, 'sub'));
  writeFileSync(join(inbox, 'sub', 'genes.csv'), CSV);
  writeFileSync(join(elsewhere, 'outside.csv'), CSV);
});

describe('inbox', () => {
  it('is created inside the workspace', async () => {
    expect(await getInboxDir()).toBe(join(ws, 'inbox'));
    expect(existsSync(join(ws, 'inbox'))).toBe(true);
  });

  it('opens a table by file name, quoted or not, and in a subfolder', async () => {
    expect((await openTable('deg list.csv')).manifest.table).toBe('deg_list');
    expect(await resolveTablePath('"deg list.csv"')).toBe(join(ws, 'inbox', 'deg list.csv'));
    expect(await resolveTablePath(join('sub', 'genes.csv'))).toBe(join(ws, 'inbox', 'sub', 'genes.csv'));
  });

  it('still takes absolute paths and ~', async () => {
    expect((await openTable(join(elsewhere, 'outside.csv'))).manifest.n_rows).toBe(2);
    expect(await resolveTablePath('~/x/y.csv', elsewhere)).toBe(join(elsewhere, 'x', 'y.csv'));
    expect(await resolveTablePath(`'${join(elsewhere, 'outside.csv')}'`)).toBe(join(elsewhere, 'outside.csv'));
  });

  it('refuses names that leave the inbox, and says when a name is missing', async () => {
    await expect(resolveTablePath(join('..', 'plans', 'x.json'))).rejects.toThrow('inbox の外');
    await expect(resolveTablePath('.')).rejects.toThrow(TablePathError);
    await expect(resolveTablePath('missing.csv')).rejects.toThrow('inbox に「missing.csv」が見つかりません');
    await expect(resolveTablePath('  ')).rejects.toThrow(TablePathError);
  });

  it('list_work names the inbox', async () => {
    expect(formatWork([], [], await getInboxDir())).toContain(`表を置くフォルダ（inbox）: ${join(ws, 'inbox')}`);
  });
});
