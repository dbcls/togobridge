/**
 * Reading a table needs no network (specs §4.1). The Windows check could not
 * show it (Claude itself needs the network, 2026-12-10), so the test blocks
 * every outgoing connection and opens an XLSX and a Shift_JIS CSV. DuckDB-WASM
 * is loaded for the first time inside this file, with the network blocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import dns from 'node:dns';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';

import { openTable } from '../src/table/open.js';

const attempts: string[] = [];
const saved = {
  connect: net.Socket.prototype.connect,
  fetch: globalThis.fetch,
  lookup: dns.lookup,
};

function blocked(what: string): never {
  attempts.push(what);
  throw new Error(`network blocked in test: ${what}`);
}

let data: string;

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'togobridge-offline-'));
  data = join(root, 'data');
  process.env['TOGOBRIDGE_WORKSPACE'] = join(root, 'ws');

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('genes');
  ws.addRow(['gene_symbol', 'log2_fold_change', '分類']);
  ws.addRow(['TP53', -2.12, 'down']);
  ws.addRow(['BRCA2', 1.84, 'up']);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(data, { recursive: true });
  await wb.xlsx.writeFile(join(data, 'genes.xlsx'));
  // "遺伝子,値\nTP53,1\n" in Shift_JIS
  writeFileSync(
    join(data, 'sjis.csv'),
    Buffer.from([0x88, 0xe2, 0x93, 0x60, 0x8e, 0x71, 0x2c, 0x92, 0x6c, 0x0a, 0x54, 0x50, 0x35, 0x33, 0x2c, 0x31, 0x0a]),
  );

  net.Socket.prototype.connect = function () {
    return blocked('net.Socket.connect');
  } as typeof net.Socket.prototype.connect;
  globalThis.fetch = (() => blocked('fetch')) as typeof fetch;
  (dns as { lookup: unknown }).lookup = () => blocked('dns.lookup');
});

afterAll(() => {
  net.Socket.prototype.connect = saved.connect;
  globalThis.fetch = saved.fetch;
  (dns as { lookup: unknown }).lookup = saved.lookup;
});

describe('opening tables with the network blocked', () => {
  it('reads an XLSX', async () => {
    const { manifest } = await openTable(join(data, 'genes.xlsx'));
    expect(manifest.n_rows).toBe(2);
    expect(manifest.columns.map((c) => c.name)).toEqual(['gene_symbol', 'log2_fold_change', '分類']);
  });

  it('reads a Shift_JIS CSV', async () => {
    const { manifest } = await openTable(join(data, 'sjis.csv'));
    expect(manifest.columns.map((c) => c.name)).toEqual(['遺伝子', '値']);
  });

  it('made no connection attempt', () => {
    expect(attempts).toEqual([]);
  });
});
