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
import { getStoreDir } from '../workspace.js';
import { STATE_LABEL_JA } from './messages.js';
import { respond } from './result.js';

const MAX_LISTED = 30;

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

export function formatTables(tables: WorkTable[]): string {
  if (tables.length === 0) return '作業中の表はありません。open_table でファイルを読み込んでください。';
  const state = (c: boolean | null) => (c === null ? '' : c ? '、列の役割は確定済み' : '、列の役割は未確定');
  const shown = tables.slice(0, MAX_LISTED).map((t) => `- ${t.name}: ${t.rows}行${state(t.confirmed)}`);
  const more = tables.length > MAX_LISTED ? `\n（ほか${tables.length - MAX_LISTED}件）` : '';
  return `作業中の表（${tables.length}件）\n${shown.join('\n')}${more}`;
}

const MAX_PLANS_LISTED = 15;

export function formatPlans(plans: readonly Plan[]): string {
  const live = plans.filter((p) => p.state !== 'discarded');
  if (live.length === 0) return '';
  const shown = live
    .slice(-MAX_PLANS_LISTED)
    .map((p) => `- ${p.id}: ${p.op.id}（表 ${p.source.table}）${STATE_LABEL_JA[p.state]}、項目 ${p.counts.n_items}件`);
  const more = live.length > MAX_PLANS_LISTED ? `\n（ほか${live.length - MAX_PLANS_LISTED}件）` : '';
  return `送信計画（${live.length}件、新しいもの${Math.min(live.length, MAX_PLANS_LISTED)}件を表示）\n${shown.join('\n')}${more}`;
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
      const plans = formatPlans(await Promise.all(all.map(async (p) => (p.state === 'running' ? ((await reconcilePlan(p.id)) ?? p) : p))));
      return respond('list_work', [`TogoBridge ${VERSION}`, formatTables(await listTables()), plans].filter((s) => s.length > 0).join('\n\n'));
    },
  );
}
