/**
 * `list_work`: resume support (docs/specs.md §2, §3). Table names, row
 * counts and whether the column roles are confirmed; never cell values.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { withRead } from '../db/store.js';
import { quoteIdent } from '../table/ingest.js';
import { readManifest } from '../table/manifest.js';
import { listPlans, type Plan } from '../plan/plan.js';
import { reconcilePlan } from '../plan/run.js';
import { VERSION } from '../version.js';
import { getInboxDir, getStoreDir } from '../workspace.js';
import { STATE_LABEL_JA } from './messages.js';
import { respond } from './result.js';

/**
 * Byte budgets for the two lists. Together with the version line and the
 * headers they stay under MODEL_RESULT_MAX_BYTES (2048) whatever the
 * number of tables and plans or the length of their names.
 */
const TABLES_BUDGET = 900;
const PLANS_BUDGET = 900;
const MAX_LINE_CHARS = 120;

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** As many lines as fit in `budget` bytes (each cut to MAX_LINE_CHARS), in order. */
function fit(lines: readonly string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const raw of lines) {
    const line = raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS - 1)}…` : raw;
    const b = bytes(line) + 1;
    if (used + b > budget) break;
    out.push(line);
    used += b;
  }
  return out;
}

export interface WorkTable {
  name: string;
  rows: number;
  confirmed: boolean | null;
}

export async function listTables(): Promise<WorkTable[]> {
  const counted = await withRead(await getStoreDir(), (con) => {
    const names = con
      .query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND NOT starts_with(table_name, '_') ORDER BY table_name`)
      .toArray()
      .map((r: { toJSON(): Record<string, unknown> }) => String(r.toJSON()['table_name']));
    return names.map((name: string) => ({
      name,
      rows: Number(con.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`).toArray()[0].toJSON()['n']),
    }));
  });
  const out: WorkTable[] = [];
  for (const t of counted) {
    const m = await readManifest(t.name);
    out.push({ ...t, confirmed: m ? m.confirmed : null });
  }
  return out;
}

export function formatTables(tables: WorkTable[], budget: number = TABLES_BUDGET): string {
  if (tables.length === 0) return '作業中の表はありません。open_table でファイルを読み込んでください。';
  const state = (c: boolean | null) => (c === null ? '' : c ? '、列の役割は確定済み' : '、列の役割は未確定');
  const shown = fit(tables.map((t) => `- ${t.name}: ${t.rows}行${state(t.confirmed)}`), budget);
  const more = tables.length > shown.length ? `\n（ほか${tables.length - shown.length}件）` : '';
  return `作業中の表（${tables.length}件）\n${shown.join('\n')}${more}`;
}

export function formatPlans(plans: readonly Plan[], budget: number = PLANS_BUDGET): string {
  const live = plans.filter((p) => p.state !== 'discarded');
  if (live.length === 0) return '';
  // Newest first while fitting, shown oldest first.
  const lines = live.map((p) => `- ${p.id}: ${p.op.id}（表 ${p.source.table}）${STATE_LABEL_JA[p.state]}、項目 ${p.counts.n_items}件`);
  const shown = fit([...lines].reverse(), budget).reverse();
  const more = live.length > shown.length ? `\n（ほか${live.length - shown.length}件）` : '';
  return `送信計画（${live.length}件、新しいもの${shown.length}件を表示）\n${shown.join('\n')}${more}`;
}

/** The whole model-visible text of list_work; bounded by the budgets above. */
export function formatWork(tables: WorkTable[], plans: readonly Plan[], inboxDir?: string): string {
  const inbox = inboxDir ? `表を置くフォルダ（inbox）: ${inboxDir}。ここに置いたファイルは、ファイル名だけで開けます。` : '';
  return [`TogoBridge ${VERSION}`, inbox, formatTables(tables), formatPlans(plans)].filter((s) => s.length > 0).join('\n\n');
}

export function registerListWork(server: McpServer): void {
  server.registerTool(
    'list_work',
    {
      title: '作業の一覧',
      description: 'TogoBridge のバージョン、作業中の表の名前、行数、列の役割が確定済みか、送信計画とその状態を返します。会話を再開するときに最初に呼びます。TogoBridge のバージョンを聞かれたときにも呼びます。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const all = await listPlans();
      // A run whose process is gone shows as partial (and can be resent).
      const plans = await Promise.all(all.map(async (p) => (p.state === 'running' ? ((await reconcilePlan(p.id)) ?? p) : p)));
      return respond('list_work', formatWork(await listTables(), plans, await getInboxDir()));
    },
  );
}
