/**
 * Tool registration. Model-visible tools in the order of docs/specs.md §3.
 *
 * Ported but not yet registered (they predate the hard rules and return
 * cell values or sample values to the model): src/table/ingest.ts,
 * src/table/probe.ts, src/audit/summarize.ts. They are reworked into
 * `open_table` and `summarize` before being wired here.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerListWork } from './list_work.js';

export function registerAllTools(server: McpServer): void {
  registerListWork(server);
}
