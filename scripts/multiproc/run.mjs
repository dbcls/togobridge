// Two-process test for docs/specs.md §6.5. Usage: node scripts/multiproc/run.mjs <count>
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const count = Number(process.argv[2] ?? 20);
const run = (mode, root, label) =>
  new Promise((resolve, reject) => {
    const p = spawn('node', ['scripts/multiproc/worker.mjs', mode, root, label, String(count)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : resolve({ label, mode, crashed: true, exit: code })));
  });

for (const mode of ['naive', 'store']) {
  const root = mkdtempSync(join(tmpdir(), `tb-mp-${mode}-`));
  const results = await Promise.all([run(mode, root, 'A'), run(mode, root, 'B')]);
  let rows = [];
  try {
  if (mode === 'store') {
    const { withRead } = await import('../../dist/db/store.js');
    rows = await withRead(root, (con) => con.query('SELECT label, COUNT(*) AS n FROM ev GROUP BY label ORDER BY label').toArray().map((r) => r.toJSON()));
  } else {
    process.env.TOGOBRIDGE_DB_PATH = root;
    const duck = await import('../../dist/db/duck.js');
    rows = await duck.selectRows('SELECT label, COUNT(*) AS n FROM ev GROUP BY label ORDER BY label');
  }
  } catch (e) {
    console.log(JSON.stringify({ mode, read_back_failed: String(e.message).slice(0, 160) }));
  }
  const total = rows.reduce((s, r) => s + Number(r.n), 0);
  console.log(JSON.stringify({ mode, expected: 2 * count, found: total, per_label: rows.map((r) => `${r.label}=${Number(r.n)}`), workers: results }));
}
process.exit(0);
