/**
 * `list_work`: resume support (docs/specs.md §2, §3).
 *
 * Returns the names and row counts of the tables in the workspace snapshot.
 * Names and counts only: no cell values (CLAUDE.md hard rule 1). Plans are
 * added here once src/plan/ exists.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { safeIdentifier, selectRows } from '../db/duck.js';
import { modelText } from './result.js';

const MAX_LISTED = 30;

export async function listTables(): Promise<Array<{ name: string; rows: number }>> {
  const tables = await selectRows(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'main' ORDER BY table_name`,
  );
  const out: Array<{ name: string; rows: number }> = [];
  for (const t of tables) {
    const name = String(t['table_name']);
    const r = await selectRows(`SELECT COUNT(*) AS n FROM ${safeIdentifier(name)}`);
    out.push({ name, rows: Number(r[0]?.['n'] ?? 0) });
  }
  return out;
}

export function formatTables(tables: Array<{ name: string; rows: number }>): string {
  if (tables.length === 0) return '作業中の表はありません。';
  const shown = tables.slice(0, MAX_LISTED).map((t) => `- ${t.name}: ${t.rows}行`);
  const more = tables.length > MAX_LISTED ? `\n（ほか${tables.length - MAX_LISTED}件）` : '';
  return `作業中の表（${tables.length}件）\n${shown.join('\n')}${more}`;
}

export function registerListWork(server: McpServer): void {
  server.registerTool(
    'list_work',
    {
      title: '作業の一覧',
      description:
        '作業中の表の名前と行数を返します。会話を再開するときに最初に呼びます。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => modelText(formatTables(await listTables())),
  );
}
