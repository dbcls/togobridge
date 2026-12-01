/**
 * MCP Apps views (docs/specs.md §6.2). Each view is one self-contained HTML
 * file built by scripts/build-ui.mjs into dist/ui/<name>.html.
 *
 * View URIs carry the package version because Claude Desktop caches a view
 * by URI: an unversioned URI keeps showing the old HTML after an update
 * (MCP Apps spike, run 4).
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { RESOURCE_MIME_TYPE, registerAppResource } from '@modelcontextprotocol/ext-apps/server';

import { VERSION } from '../version.js';

export type ViewName = 'columns' | 'confirm';

export function viewUri(name: ViewName): string {
  return `ui://togobridge/${name}-${VERSION}.html`;
}

export function registerView(server: McpServer, name: ViewName, description: string): void {
  const uri = viewUri(name);
  const file = join(dirname(fileURLToPath(import.meta.url)), `${name}.html`);
  registerAppResource(server, `TogoBridge ${name} view`, uri, { mimeType: RESOURCE_MIME_TYPE, description }, async () => ({
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await readFile(file, 'utf8') }],
  }));
}
