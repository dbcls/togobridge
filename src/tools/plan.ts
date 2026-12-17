/**
 * Recipes and plans (docs/specs.md §3, §6):
 *   list_recipes     model     recipe ids, titles, parameters
 *   plan_fetch       model     build a plan; opens the send-confirmation view
 *   get_plan_status  model     counts and rates; opens the view (retry)
 *   get_plan         app only  the plan with its item list and query
 *   run_plan         app only  execute (the user's 送信する)
 *   discard_plan     app only  the user's 送信しない
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';

import { derivedColumns, sourceValues } from '../join/join.js';
import { bundleResolutions, findOperation, recipeRunnable } from '../ops/registry.js';
import { PLAN_ID_RE, PlanError, buildPlan, listPlans, type Plan } from '../plan/plan.js';
import { discardPlan, reconcilePlan, startPlan } from '../plan/run.js';
import { loadBundle } from '../recipes/loader.js';
import type { Bundle } from '../recipes/types.js';
import { loadSettings } from '../settings.js';
import { KIND_LABEL_JA, type ColumnKind } from '../table/classify.js';
import { readManifest, sendableColumns, type Manifest } from '../table/manifest.js';
import { registerView, viewUri } from '../ui/views.js';
import { planCreatedText, planStatusText, recipeLines, short } from './messages.js';
import { respond } from './result.js';

const TABLE = z.string().regex(/^[a-z_][a-z0-9_]{0,63}$/);
const PLAN_ID = z.string().regex(PLAN_ID_RE);
const STEP = z.string().regex(/^(?:recipe:)?[a-z0-9_]{1,64}$|^convert:[a-z_]{1,32}$|^resolve:[a-z_]{1,32}$|^function:[a-z_]{1,40}$/);
const KINDS = Object.keys(KIND_LABEL_JA) as [ColumnKind, ...ColumnKind[]];

const app = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) });

function planError(e: unknown, tool: string): Promise<CallToolResult> {
  if (e instanceof PlanError) return respond(tool, e.message, { isError: true });
  console.error(`[TogoBridge] ${tool} failed:`, e);
  return respond(tool, `${tool} の実行中に予期しないエラーが起きました。`, { isError: true });
}

/**
 * The kind of a column that may be sent (hard rule 7), or null. A column
 * added by a conversion may be sent if the column it came from may be
 * (followed back to the table's own column).
 */
async function sendableKind(m: Manifest, column: string, plans: readonly Plan[], bundle: Bundle): Promise<ColumnKind | null> {
  const own = sendableColumns(m);
  const direct = own.find((c) => c.name === column);
  if (direct) return direct.kind ?? null;
  if (m.columns.some((c) => c.name === column)) return null; // in the table, but not sendable
  const derived = await derivedColumns(m.table, plans, bundle);
  let d = derived.find((x) => x.name === column);
  const kind = d?.kind ?? null;
  for (let i = 0; d && i < 20; i++) {
    const from = d.from;
    if (own.some((c) => c.name === from)) return kind;
    d = derived.find((x) => x.name === from);
  }
  return null;
}

/** The name of the identifier column a conversion added (for the status text). */
async function newColumnOf(p: Plan): Promise<string | undefined> {
  if (!p.output_kind) return undefined;
  const d = await derivedColumns(p.source.table, await listPlans(), loadBundle());
  return d.find((x) => x.plan_id === p.id)?.name;
}

/** Other plans on the same table still waiting for 送信する (a count only). */
async function othersWaiting(p: Plan): Promise<number> {
  return (await listPlans()).filter((x) => x.id !== p.id && x.state === 'planned' && x.source.table === p.source.table).length;
}

export function registerPlanTools(server: McpServer): void {
  registerView(server, 'confirm', 'TogoBridge: 送信の確認');

  server.registerTool(
    'list_recipes',
    {
      title: 'レシピと変換の一覧',
      description:
        '公開データから属性を取ってくる手順（レシピ）と、ID の変換・名前の解決（遺伝子記号、化合物名）の一覧を返します。kind を指定すると、その種類の列に使えるものだけを返します。' +
        'ここにない問い合わせは TogoBridge では行わず、TogoMCP を使ってください。',
      inputSchema: { kind: z.enum(KINDS).optional().describe('列の種類（open_table の結果に出る種類）') },
      annotations: { readOnlyHint: true },
    },
    async ({ kind }) => {
      const bundle = loadBundle();
      const fits = (r: { input: { kind: string } }) => kind === undefined || r.input.kind === kind;
      const recipes = bundle.recipes.filter((r) => r.use === undefined && recipeRunnable(r) && fits(r));
      return respond('list_recipes', recipeLines(recipes, kind, bundleResolutions(bundle).filter(fits)));
    },
  );

  registerAppTool(
    server,
    'plan_fetch',
    {
      title: '送信計画を作る',
      description:
        '確定済みの識別子の列について、レシピで公開データを取るための送信計画を作り、送信の確認画面を開きます。この時点では何も送信しません。' +
        '返すのは計画 ID、送信先、件数だけです。利用者が確認画面で「送信する」を押すと送信されます。結果は get_plan_status で確認します。' +
        'execute=true は、設定で送信前の確認を切っている場合にだけ、そのまま実行します。',
      inputSchema: {
        table: TABLE,
        column: z.string().min(1).describe('識別子・名称として確定した列、または変換で加わった列の名前'),
        step: STEP.describe('recipe:<レシピ ID>、convert:<変換先の種類>、resolve:gene_symbol、resolve:compound_name、function:togovar_gene_clinical（list_recipes で確認）'),
        params: z.record(z.string()).optional().describe('レシピのパラメータ（名前 → 値）'),
        execute: z.boolean().optional(),
      },
      _meta: { ui: { resourceUri: viewUri('confirm') } },
    },
    async ({ table, column, step, params, execute }) => {
      const tool = 'plan_fetch';
      try {
        const m = await readManifest(table);
        if (!m) return respond(tool, `表 ${table} は見つかりません。list_work で確認してください。`, { isError: true });
        if (!m.confirmed) return respond(tool, `表 ${table} の列の役割が未確定です。利用者が確認画面で確定してから計画を作ってください。`, { isError: true });
        const bundle = loadBundle();
        const plans = await listPlans();
        const kind = await sendableKind(m, column, plans, bundle);
        if (kind === null) {
          return respond(tool, `列 ${short(column)} は外部に送れません（識別子・名称として確定していないか、送らない列に指定されているか、その列から変換した列です）。`, { isError: true });
        }
        const settings = loadSettings();
        const op = findOperation(step, kind, bundle, settings.endpointOverrides);
        if (!op) return respond(tool, `手順 ${short(step)} は使えません。list_recipes(kind) で、この列に使える手順を確認してください。`, { isError: true });
        if (op.input.kind !== kind) {
          return respond(tool, `列 ${short(column)} の種類（${KIND_LABEL_JA[kind]}）は、手順 ${op.id} の入力（${KIND_LABEL_JA[op.input.kind]}）と合いません。`, { isError: true });
        }
        const values = await sourceValues(table, column, plans, bundle);
        const plan = await buildPlan({ op, table, column, values, params: params ?? {} });
        const sc = { plan_id: plan.id };
        if (execute && plan.counts.n_items > 0) {
          if (settings.confirmBeforeSend) {
            return respond(tool, `${planCreatedText(plan, true)}\n（送信前の確認が有効なため、execute は使えません。）`, { structuredContent: sc });
          }
          const { plan: p } = await startPlan(plan.id);
          return respond(tool, `送信前の確認を省略する設定のため、そのまま実行しました。\n${planStatusText(p, await newColumnOf(p))}`, { structuredContent: sc });
        }
        return respond(tool, planCreatedText(plan, settings.confirmBeforeSend), { structuredContent: sc });
      } catch (e) {
        return planError(e, tool);
      }
    },
  );

  registerAppTool(
    server,
    'get_plan_status',
    {
      title: '送信計画の状態',
      description: '送信計画の状態と件数（結果あり・結果なし・未取得、割合）を返し、確認画面を開きます。項目そのものは返しません。',
      inputSchema: { plan_id: PLAN_ID },
      _meta: { ui: { resourceUri: viewUri('confirm') } },
      annotations: { readOnlyHint: true },
    },
    async ({ plan_id }) => {
      try {
        const p = await reconcilePlan(plan_id);
        if (!p) return respond('get_plan_status', '指定の計画が見つかりません。', { isError: true });
        return respond('get_plan_status', planStatusText(p, await newColumnOf(p), await othersWaiting(p)), { structuredContent: { plan_id, view: 'status' } });
      } catch (e) {
        return planError(e, 'get_plan_status');
      }
    },
  );

  // App-only: the full plan, including the item list and the query.
  registerAppTool(
    server,
    'get_plan',
    {
      title: '送信計画の内容（確認画面専用）',
      description: '確認画面専用。',
      inputSchema: { plan_id: PLAN_ID },
      _meta: { ui: { resourceUri: viewUri('confirm'), visibility: ['app'] } },
    },
    async ({ plan_id }) => {
      const p = await reconcilePlan(plan_id);
      if (!p) return app('unknown plan', true);
      return app(JSON.stringify({ plan: p, confirm_before_send: loadSettings().confirmBeforeSend }));
    },
  );

  // App-only: the user pressed 送信する. The returned text goes to the model
  // context through the view, so it is logged like any model-visible result.
  registerAppTool(
    server,
    'run_plan',
    {
      title: '送信を実行（確認画面専用）',
      description: '確認画面専用。',
      inputSchema: { plan_id: PLAN_ID },
      _meta: { ui: { resourceUri: viewUri('confirm'), visibility: ['app'] } },
    },
    async ({ plan_id }) => {
      try {
        const { plan: p } = await startPlan(plan_id);
        return respond('run_plan', planStatusText(p, await newColumnOf(p), await othersWaiting(p)));
      } catch (e) {
        return planError(e, 'run_plan');
      }
    },
  );

  registerAppTool(
    server,
    'discard_plan',
    {
      title: '送信を取り消す（確認画面専用）',
      description: '確認画面専用。',
      inputSchema: { plan_id: PLAN_ID },
      _meta: { ui: { resourceUri: viewUri('confirm'), visibility: ['app'] } },
    },
    async ({ plan_id }) => {
      try {
        const p = await discardPlan(plan_id);
        return respond('discard_plan', `送信計画 ${p.id} は、利用者が取り消しました（何も送信していません）。`);
      } catch (e) {
        return planError(e, 'discard_plan');
      }
    },
  );
}
