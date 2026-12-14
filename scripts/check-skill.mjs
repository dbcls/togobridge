// Check that what skill/togobridge-lite/SKILL.md relies on still exists on the
// public TogoMCP server: the tools it names and the MIE example ids it edits.
// TogoMCP knows nothing about the skill (specs §5.6), so drift is watched from
// this side, in the weekly drift workflow. Network; exits 1 on any miss.
//
//   node scripts/check-skill.mjs [--url https://togomcp.rdfportal.org/mcp]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const TOOLS = ['get_MIE_file', 'run_sparql', 'search_chembl_target'];
const EXAMPLES = { chembl: ['molecule_name_resolve', 'target_activities'] };

const i = process.argv.indexOf('--url');
const url = i > 0 ? process.argv[i + 1] : 'https://togomcp.rdfportal.org/mcp';

const client = new Client({ name: 'togobridge-check-skill', version: '0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const missing = [];
try {
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  for (const t of TOOLS) if (!names.has(t)) missing.push(`tool ${t}`);
  for (const [db, ids] of Object.entries(EXAMPLES)) {
    const res = await client.callTool({ name: 'get_MIE_file', arguments: { database: db } });
    const text = (res.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('');
    for (const id of ids) {
      if (!new RegExp(`^\\s*-\\s*id:\\s*${id}\\s*$`, 'm').test(text)) missing.push(`example ${db}/${id}`);
    }
  }
} finally {
  await client.close();
}
if (missing.length) {
  console.error(`skill check against ${url}: missing ${missing.join(', ')}`);
  process.exit(1);
}
console.error(`skill check against ${url}: OK (${TOOLS.length} tools, ${Object.values(EXAMPLES).flat().length} examples)`);
