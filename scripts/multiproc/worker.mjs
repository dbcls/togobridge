// One process of the two-process test. Usage:
//   node worker.mjs store <root> <label> <count>
// store: src/db/store.ts (lock + generation per write). The prototype design
// ("naive") was compared on 2026-11-27 (docs/specs.md §6.5) and removed.
const [mode, root, label, countArg] = process.argv.slice(2);
const count = Number(countArg);
const times = [];
if (mode !== 'store') throw new Error('only mode "store" is supported (the prototype design was removed with src/db/duck.ts)');
const { withWrite } = await import('../../dist/db/store.js');
for (let i = 0; i < count; i++) {
  const t = performance.now();
  await withWrite(root, (con) => {
    con.query('CREATE TABLE IF NOT EXISTS ev (label VARCHAR, i INTEGER)');
    con.query(`INSERT INTO ev VALUES ('${label}', ${i})`);
  });
  times.push(performance.now() - t);
}
times.sort((a, b) => a - b);
const med = times[Math.floor(times.length / 2)];
console.log(JSON.stringify({ label, mode, count, median_ms: Math.round(med), max_ms: Math.round(times.at(-1)) }));
process.exit(0);
