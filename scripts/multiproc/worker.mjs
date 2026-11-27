// One process of the two-process test. Usage:
//   node worker.mjs <mode: store|naive> <root> <label> <count>
// store: src/db/store.ts (lock + generation per write)
// naive: the prototype design (long-lived in-memory DB + snapshot export)
const [mode, root, label, countArg] = process.argv.slice(2);
const count = Number(countArg);
const times = [];
if (mode === 'store') {
  const { withWrite } = await import('../../dist/db/store.js');
  for (let i = 0; i < count; i++) {
    const t = performance.now();
    await withWrite(root, (con) => {
      con.query('CREATE TABLE IF NOT EXISTS ev (label VARCHAR, i INTEGER)');
      con.query(`INSERT INTO ev VALUES ('${label}', ${i})`);
    });
    times.push(performance.now() - t);
  }
} else {
  process.env.TOGOBRIDGE_DB_PATH = root;
  const duck = await import('../../dist/db/duck.js');
  await duck.runStatement('CREATE TABLE IF NOT EXISTS ev (label VARCHAR, i INTEGER)');
  for (let i = 0; i < count; i++) {
    const t = performance.now();
    await duck.runStatement(`INSERT INTO ev VALUES ('${label}', ${i})`);
    await duck.saveSnapshot(root);
    times.push(performance.now() - t);
  }
}
times.sort((a, b) => a - b);
const med = times[Math.floor(times.length / 2)];
console.log(JSON.stringify({ label, mode, count, median_ms: Math.round(med), max_ms: Math.round(times.at(-1)) }));
process.exit(0);
