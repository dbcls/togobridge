/**
 * `open_table` (model-visible) and the app-only tools of the column view:
 * `get_columns` and `set_column_roles` (docs/specs.md §2 steps 1 and 2, §3).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';

import { loadSettings } from '../settings.js';
import { KIND_LABEL_JA, type ColumnKind, type ColumnRole } from '../table/classify.js';
import { IngestError } from '../table/ingest.js';
import { TablePathError } from '../workspace.js';
import { readManifest, writeManifest } from '../table/manifest.js';
import { columnLine, openTable, summarizeOpen } from '../table/open.js';
import { registerView, viewUri } from '../ui/views.js';
import { respond } from './result.js';

const ROLES = ['identifier', 'name', 'measurement', 'categorical', 'opaque', 'unknown'] as const satisfies readonly ColumnRole[];
const KINDS = Object.keys(KIND_LABEL_JA) as [ColumnKind, ...ColumnKind[]];
const TABLE = z.string().regex(/^[a-z_][a-z0-9_]{0,63}$/);

function errorText(text: string) {
  return respond('open_table', text, { isError: true });
}

export function registerOpenTable(server: McpServer): void {
  registerView(server, 'columns', 'TogoBridge: 列の役割の確認');

  registerAppTool(
    server,
    'open_table',
    {
      title: '表を開く',
      description:
        '手元の Excel（.xlsx）、CSV、TSV ファイルを読み込み、各列の役割（識別子・名称・測定値など）を自動で判定して、確認画面を開きます。' +
        'セルの値はモデルに返しません。元のファイルは変更しません。' +
        '次は、利用者が確認画面で役割を確定するのを待ってください（確定は画面からしかできません）。',
      inputSchema: {
        path: z.string().describe('読み込むファイルの絶対パス、または作業用フォルダの inbox に置いたファイルの名前（例 deg_list.csv）'),
        sheet: z.string().optional().describe('Excel のシート名（省略時は最初の値のあるシート）'),
      },
      _meta: { ui: { resourceUri: viewUri('columns') } },
    },
    async ({ path, sheet }) => {
      try {
        const { manifest, other_sheets } = await openTable(path, sheet);
        return await respond('open_table', summarizeOpen(manifest, other_sheets), { structuredContent: { table: manifest.table } });
      } catch (e) {
        if (e instanceof IngestError || e instanceof TablePathError) return errorText(e.message);
        console.error('[TogoBridge] open_table failed:', e);
        return errorText('表の読み込み中に予期しないエラーが起きました。');
      }
    },
  );

  // App-only: the manifest including sample values, for the column view.
  registerAppTool(
    server,
    'get_columns',
    {
      title: '列の一覧（確認画面専用）',
      description: '確認画面専用。',
      inputSchema: { table: TABLE },
      _meta: { ui: { resourceUri: viewUri('columns'), visibility: ['app'] } },
    },
    async ({ table }) => {
      const m = await readManifest(table);
      if (!m) return { content: [{ type: 'text' as const, text: 'unknown table' }], isError: true };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ...m, source: { ...m.source, path: undefined } }) }],
      };
    },
  );

  // App-only: the user's confirmation. Returns a names-and-roles summary that
  // the view passes on to the model context.
  registerAppTool(
    server,
    'set_column_roles',
    {
      title: '列の役割を確定（確認画面専用）',
      description: '確認画面専用。',
      inputSchema: {
        table: TABLE,
        columns: z.array(
          z.object({
            name: z.string(),
            role: z.enum(ROLES),
            kind: z.enum(KINDS).optional(),
            excluded: z.boolean().optional(),
          }),
        ),
      },
      _meta: { ui: { resourceUri: viewUri('columns'), visibility: ['app'] } },
    },
    async ({ table, columns }) => {
      const m = await readManifest(table);
      if (!m) return { content: [{ type: 'text' as const, text: 'unknown table' }], isError: true };
      const settingsExcluded = loadSettings().excludedColumns;
      const byName = new Map(columns.map((c) => [c.name, c]));
      for (const c of m.columns) {
        const u = byName.get(c.name);
        if (!u) continue;
        c.role = u.role;
        if ((u.role === 'identifier' || u.role === 'name') && u.kind) c.kind = u.kind;
        else delete c.kind;
        // The setting always wins; the view may add exclusions, not remove them.
        c.excluded = settingsExcluded.includes(c.name) || u.excluded === true;
        if (!c.excluded || settingsExcluded.includes(c.name)) delete c.excluded_reason;
        if (c.role === 'measurement') delete c.samples;
      }
      m.confirmed = true;
      m.confirmed_at = new Date().toISOString();
      await writeManifest(m);
      const sendable = m.columns.filter((c) => (c.role === 'identifier' || c.role === 'name') && !c.excluded);
      const lines = [
        `表 ${m.table} の列の役割を、利用者が確定しました。`,
        ...m.columns.slice(0, 25).map((c) => columnLine(c, false)),
        sendable.length > 0
          ? `外部に送れる列: ${sendable.map((c) => c.name).join('、')}`
          : '外部に送れる列はありません（識別子・名称の列がないため）。',
      ];
      return respond('set_column_roles', lines.join('\n'));
    },
  );
}

