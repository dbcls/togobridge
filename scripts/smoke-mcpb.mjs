// Unzips togobridge.mcpb into a temp dir, starts the server from there
// (as Claude Desktop does) and checks that initialize and tools/list answer.
// Catches files missing from the bundle, which unit tests cannot see.
// Then opens examples/deg_list/deg_list.csv from, and into, folders whose
// names have spaces and brackets (DuckDB-WASM path lookup; Windows 11 and
// OneDrive, 2026-12-08), and an XLSX from the same folder (exceljs is
// bundled, not downloaded). CI runs this on Linux, macOS and Windows.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';

const dir = mkdtempSync(join(tmpdir(), 'togobridge-smoke-'));
const bundle = join(dir, 'bundle');
mkdirSync(bundle);
try {
  execFileSync('unzip', ['-q', 'togobridge.mcpb', '-d', bundle]);
} catch {
  execFileSync('tar', ['-xf', 'togobridge.mcpb', '-C', bundle]); // Windows: bsdtar reads zip
}
const data = join(dir, 'OneDrive - Lab (1) [x]', 'Document');
mkdirSync(data, { recursive: true });
const csv = join(data, 'deg list (v2).csv');
copyFileSync(join('examples', 'deg_list', 'deg_list.csv'), csv);
const xlsx = join(data, 'deg list (v2).xlsx');
{
  const wb = new ExcelJS.Workbook();
  await wb.csv.readFile(csv);
  await wb.xlsx.writeFile(xlsx);
}
const p = spawn(process.execPath, [join(bundle, 'dist', 'index.js')], {
  env: { ...process.env, TOGOBRIDGE_WORKSPACE: join(data, 'togobridge') },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let buf = '';
const seen = new Map();
p.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    seen.set(m.id, m);
  }
});
const send = (o) => p.stdin.write(JSON.stringify(o) + '\n');
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
// Twice: the second call loads the snapshot the first one wrote.
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'open_table', arguments: { path: csv } } });
send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'open_table', arguments: { path: csv } } });
send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'open_table', arguments: { path: xlsx } } });
const deadline = Date.now() + 60000;
while (![3, 4, 5].every((id) => seen.has(id)) && Date.now() < deadline && p.exitCode === null) await new Promise((r) => setTimeout(r, 100));
p.kill();
const tools = seen.get(2)?.result?.tools;
if (!tools?.length) {
  console.error('smoke-mcpb: FAILED (no tools/list answer from the unpacked bundle)');
  process.exit(1);
}
for (const id of [3, 4, 5]) {
  const r = seen.get(id)?.result;
  if (!r || r.isError) {
    console.error(`smoke-mcpb: FAILED (open_table call ${id - 2}${id === 5 ? ', xlsx' : ''}):`, JSON.stringify(r?.content ?? seen.get(id) ?? 'no answer'));
    process.exit(1);
  }
}
console.error(`smoke-mcpb: OK (${tools.length} tools, open_table: csv twice, xlsx)`);
