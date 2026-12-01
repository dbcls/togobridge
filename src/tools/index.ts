/**
 * Tool registration. Model-visible tools in the order of docs/specs.md §3.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerListWork } from './list_work.js';
import { registerOpenTable } from './open_table.js';
import { registerPlanTools } from './plan.js';
import { registerSummarize } from './summarize.js';

export function registerAllTools(server: McpServer): void {
  registerOpenTable(server);
  registerPlanTools(server);
  registerSummarize(server);
  registerListWork(server);
}
