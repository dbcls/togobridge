// Unzips togobridge.mcpb into a temp dir, starts the server from there
// (as Claude Desktop does) and checks that initialize and tools/list answer.
// Catches files missing from the bundle, which unit tests cannot see.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'togobridge-smoke-'));
execFileSync('unzip', ['-q', 'togobridge.mcpb', '-d', dir]);
const p = spawn('node', [join(dir, 'dist/index.js')], {
  env: { ...process.env, TOGOBRIDGE_WORKSPACE: join(dir, 'ws') },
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
const deadline = Date.now() + 20000;
while (!seen.has(2) && Date.now() < deadline && p.exitCode === null) await new Promise((r) => setTimeout(r, 100));
p.kill();
const tools = seen.get(2)?.result?.tools;
if (!tools?.length) {
  console.error('smoke-mcpb: FAILED (no tools/list answer from the unpacked bundle)');
  process.exit(1);
}
console.error(`smoke-mcpb: OK (${tools.length} tools)`);
