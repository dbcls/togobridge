// Builds self-contained MCP Apps views: inlines the ext-apps browser bundle
// (app-with-deps.js) into each src/ui/*.html at the <!--MCP_APPS_SDK--> marker,
// exposing its exports as globalThis.McpApps. Output: dist/ui/*.html.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
// Resolve through the package's exported subpath (package.json is not exported).
let sdk = readFileSync(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8');

const m = sdk.match(/export\s*\{([^}]*)\}\s*;?\s*$/);
if (!m) throw new Error('build-ui: export list not found in app-with-deps.js');
const pairs = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
  const [local, exported] = s.split(/\s+as\s+/);
  return `${JSON.stringify(exported ?? local)}: ${local}`;
});
sdk = sdk.slice(0, m.index) + `globalThis.McpApps = { ${pairs.join(', ')} };\n`;
const tag = `<script type="module">\n${sdk.replace(/<\/script/gi, '<\\/script')}\n</script>`;

const srcDir = 'src/ui';
const outDir = 'dist/ui';
mkdirSync(outDir, { recursive: true });
const views = readdirSync(srcDir).filter((f) => f.endsWith('.html'));
// Remove views that no longer have a source (they would ship in the .mcpb).
for (const f of readdirSync(outDir).filter((f) => f.endsWith('.html') && !views.includes(f))) {
  rmSync(join(outDir, f));
  console.error(`build-ui: removed stale ${f}`);
}
for (const f of views) {
  const html = readFileSync(join(srcDir, f), 'utf8');
  if (!html.includes('<!--MCP_APPS_SDK-->')) throw new Error(`build-ui: marker missing in ${f}`);
  writeFileSync(join(outDir, f), html.replace('<!--MCP_APPS_SDK-->', () => tag));
  console.error(`build-ui: ${f}`);
}
