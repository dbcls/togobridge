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

import { PLAN_ID_RE, PlanError, buildPlan, readPlan } from '../plan/plan.js';
import { discardPlan, executePlan } from '../plan/run.js';
import { findRecipe, loadBundle } from '../recipes/loader.js';
import { loadSettings } from '../settings.js';
import { KIND_LABEL_JA, type ColumnKind } from '../table/classify.js';
import { readManifest, sendableColumns } from '../table/manifest.js';
import { registerView, viewUri } from '../ui/views.js';
import { planCreatedText, planStatusText, recipeLines, short } from './messages.js';
import { respond } from './result.js';

const TABLE = z.string().regex(/^[a-z_][a-z0-9_]{0,63}$/);
const PLAN_ID = z.string().regex(PLAN_ID_RE);
const RECIPE_ID = z.string().regex(/^[a-z0-9_]{1,64}$/);
const KINDS = Object.keys(KIND_LABEL_JA) as [ColumnKind, ...ColumnKind[]];

const app = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) });

function planError(e: unknown, tool: string): Promise<CallToolResult> {
  if (e instanceof PlanError) return respond(tool, e.message, { isError: true });
  console.error(`[TogoBridge] ${tool} failed:`, e);
  return respond(tool, `${tool} の実行中に予期しないエラーが起きました。`, { isError: true });
}

export function registerPlanTools(server: McpServer): void {
  registerView(server, 'confirm', 'TogoBridge: 送信の確認');

  server.registerTool(
    'list_recipes',
    {
      title: 'レシピの一覧',
      description:
        '公開データから属性を取ってくる手順（レシピ）の一覧を返します。kind を指定すると、その種類の ID 列に使えるものだけを返します。' +
        'ここにない問い合わせは TogoBridge では行わず、TogoMCP を使ってください。',
      inputSchema: { kind: z.enum(KINDS).optional().describe('列の種類（open_table の結果に出る種類）') },
      annotations: { readOnlyHint: true },
    },
    async ({ kind }) => {
      const recipes = loadBundle().recipes.filter((r) => kind === undefined || r.input.kind === kind);
      return respond('list_recipes', recipeLines(recipes));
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
        column: z.string().min(1).describe('識別子として確定した列の名前'),
        recipe: RECIPE_ID.describe('list_recipes で得たレシピ ID'),
        params: z.record(z.string()).optional().describe('レシピのパラメータ（名前 → 値）'),
        execute: z.boolean().optional(),
      },
      _meta: { ui: { resourceUri: viewUri('confirm') } },
    },
    async ({ table, column, recipe: recipeId, params, execute }) => {
      const tool = 'plan_fetch';
      try {
        const m = await readManifest(table);
        if (!m) return respond(tool, `表 ${table} は見つかりません。list_work で確認してください。`, { isError: true });
        if (!m.confirmed) return respond(tool, `表 ${table} の列の役割が未確定です。利用者が確認画面で確定してから計画を作ってください。`, { isError: true });
        const col = sendableColumns(m).find((c) => c.name === column);
        if (!col) {
          return respond(tool, `列 ${short(column)} は外部に送れません（識別子・名称として確定していないか、送らない列に指定されています）。`, { isError: true });
        }
        const bundle = loadBundle();
        const recipe = findRecipe(bundle, recipeId);
        if (!recipe) return respond(tool, `レシピ ${recipeId} はありません。list_recipes で確認してください。`, { isError: true });
        if (col.kind !== recipe.input.kind) {
          const has = col.kind ? KIND_LABEL_JA[col.kind] : '未指定';
          return respond(tool, `列 ${short(column)} の種類（${has}）は、レシピ ${recipe.id} の入力（${KIND_LABEL_JA[recipe.input.kind]}）と合いません。`, { isError: true });
        }
        const settings = loadSettings();
        const plan = await buildPlan({ bundle, recipe, table, column, params: params ?? {}, endpointOverrides: settings.endpointOverrides });
        const sc = { plan_id: plan.id };
        if (execute && plan.counts.n_items > 0) {
          if (settings.confirmBeforeSend) {
            return respond(tool, `${planCreatedText(plan, true)}\n（送信前の確認が有効なため、execute は使えません。）`, { structuredContent: sc });
          }
          const done = await executePlan(plan.id);
          return respond(tool, `送信前の確認を省略する設定のため、そのまま実行しました。\n${planStatusText(done)}`, { structuredContent: sc });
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
        const p = await readPlan(plan_id);
        if (!p) return respond('get_plan_status', '指定の計画が見つかりません。', { isError: true });
        return respond('get_plan_status', planStatusText(p), { structuredContent: { plan_id } });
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
      const p = await readPlan(plan_id);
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
        return respond('run_plan', planStatusText(await executePlan(plan_id)));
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
