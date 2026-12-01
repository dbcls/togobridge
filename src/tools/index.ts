/**
 * Tool registration. Model-visible tools in the order of docs/specs.md §3.
 *
 * Ported but not yet registered: src/audit/summarize.ts (returns values
 * to the model; reworked into `summarize` later, and still on db/duck.ts).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerListWork } from './list_work.js';
import { registerOpenTable } from './open_table.js';
import { registerPlanTools } from './plan.js';

export function registerAllTools(server: McpServer): void {
  registerOpenTable(server);
  registerPlanTools(server);
  registerListWork(server);
}
