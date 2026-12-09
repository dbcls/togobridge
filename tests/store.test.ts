import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentGeneration, withRead, withWrite } from '../src/db/store.js';

const root = mkdtempSync(join(tmpdir(), 'togobridge-store-'));

describe('store (multi-process-safe snapshots)', () => {
  it('publishes a new generation per write and reads the latest', async () => {
    await withWrite(root, (con) => { con.query('CREATE TABLE t (x INTEGER)'); con.query('INSERT INTO t VALUES (1)'); });
    await withWrite(root, (con) => { con.query('INSERT INTO t VALUES (2)'); });
    expect(currentGeneration(root)).toBe(2);
    const n = await withRead(root, (con) => Number(con.query('SELECT COUNT(*) AS n FROM t').toArray()[0].toJSON().n));
    expect(n).toBe(2);
    expect(existsSync(join(root, 'LOCK'))).toBe(false);
  });

  it('keeps only the last generations', async () => {
    for (let i = 0; i < 5; i++) await withWrite(root, (con) => { con.query(`INSERT INTO t VALUES (${10 + i})`); });
    const gens = readdirSync(root).filter((d) => d.startsWith('gen-'));
    expect(gens.length).toBeLessThanOrEqual(3);
  });

  it('does not publish when the change throws, and releases the lock', async () => {
    const before = currentGeneration(root);
    await expect(withWrite(root, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(currentGeneration(root)).toBe(before);
    expect(existsSync(join(root, 'LOCK'))).toBe(false);
  });

  it('takes over a stale lock', async () => {
    const lock = join(root, 'LOCK');
    writeFileSync(lock, '{"pid":1}');
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(lock, old, old);
    await withWrite(root, (con) => { con.query('INSERT INTO t VALUES (99)'); });
    expect(existsSync(lock)).toBe(false);
  });

  it('runs concurrent calls in one process one at a time', async () => {
    // The host may send several calls at once; they share one DuckDB-WASM
    // instance, and concurrent use crashed inside WASM.
    const r2 = mkdtempSync(join(tmpdir(), 'togobridge-store-conc-'));
    await withWrite(r2, (con) => { con.query('CREATE TABLE c (x INTEGER)'); });
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(withWrite(r2, (con) => { con.query(`INSERT INTO c VALUES (${i})`); }));
      jobs.push(withRead(r2, (con) => con.query('SELECT COUNT(*) FROM c').toArray().length));
    }
    const settled = await Promise.allSettled(jobs);
    expect(settled.filter((s) => s.status === 'rejected')).toEqual([]);
    const n = await withRead(r2, (con) => Number(con.query('SELECT COUNT(*) AS n FROM c').toArray()[0].toJSON().n));
    expect(n).toBe(20);
  });
});

afterAll(() => {});
