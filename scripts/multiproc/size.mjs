// Per-call cost of src/db/store.ts at the trial's size target (docs/specs.md §1.3):
// a 5,000-row user table, a 5,000-row resolution table, a 20,000-row 1:N
// enrichment table. Usage: node scripts/multiproc/size.mjs
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withRead, withWrite } from '../../dist/db/store.js';

const root = mkdtempSync(join(tmpdir(), 'tb-size-'));
const t0 = performance.now();
await withWrite(root, (con) => {
  con.query(`CREATE TABLE screen AS SELECT 'compound_' || i AS compound_name, i % 7 AS plate, random() * 1000 AS ic50_nM FROM range(5000) t(i)`);
  con.query(`CREATE TABLE resolution AS SELECT 'compound_' || i AS compound_name, 'CHEMBL' || (100000 + i) AS chembl_id, 'HIGH' AS confidence FROM range(5000) t(i)`);
  con.query(`CREATE TABLE enrichment AS SELECT 'CHEMBL' || (100000 + (i % 5000)) AS chembl_id, 'CHEMBL203' AS target, random() * 1000 AS value, 'nM' AS units FROM range(20000) t(i)`);
});
console.log(`setup (incl. WASM init): ${Math.round(performance.now() - t0)} ms`);

const time = async (label, f, n = 5) => {
  const ts = [];
  for (let i = 0; i < n; i++) { const t = performance.now(); await f(); ts.push(performance.now() - t); }
  ts.sort((a, b) => a - b);
  console.log(`${label}: median ${Math.round(ts[Math.floor(n / 2)])} ms, max ${Math.round(ts.at(-1))} ms`);
};
await time('read  (import + COUNT)', () => withRead(root, (con) => con.query('SELECT COUNT(*) FROM enrichment')));
await time('write (import + small change + export)', () => withWrite(root, (con) => con.query(`UPDATE screen SET plate = plate WHERE compound_name = 'compound_1'`)));
await time('write (import + join 20k rows into a new table + export)', () => withWrite(root, (con) => {
  con.query('DROP TABLE IF EXISTS joined');
  con.query(`CREATE TABLE joined AS SELECT s.*, e.value, e.units FROM screen s LEFT JOIN resolution r USING (compound_name) LEFT JOIN enrichment e USING (chembl_id)`);
}), 3);
process.exit(0);
