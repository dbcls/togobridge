/**
 * `summarize` and `export` (docs/specs.md §2 steps 6 and 7, §3). Both are
 * model-visible; summarize returns counts, rates and robust statistics,
 * export returns the file path and sheet sizes.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { DEFAULT_LOW_SUPPORT, SummarizeError, formatSummary, summarizeResult } from '../audit/summarize.js';
import { withRead } from '../db/store.js';
import { ExportError, FOLD_FLAG_COLUMN, FOLD_RATIO_COLUMN, exportTable } from '../export/export.js';
import { buildResult } from '../join/join.js';
import { listPlans } from '../plan/plan.js';
import { loadBundle } from '../recipes/loader.js';
import { isMissing } from '../table/classify.js';
import { readManifest, writeManifest } from '../table/manifest.js';
import { getStoreDir } from '../workspace.js';
import { NO_FILE_READING_JA } from './messages.js';
import { respond } from './result.js';

const TABLE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

async function tableExists(table: string): Promise<boolean> {
  return withRead(await getStoreDir(), (con) => {
    const r = con.query(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = '${table}'`);
    return Number(r.toArray()[0]?.toJSON()['n'] ?? 0) > 0;
  });
}

export function registerSummarize(server: McpServer): void {
  server.registerTool(
    'summarize',
    {
      title: '結果の点検',
      description:
        '表と、結合した取得結果を点検します。返すのは件数、割合、中央値と四分位、外れ値の件数、注意（文献の測定が少ない値、結果が空の送信、未取得）だけで、個々の値は返しません。' +
        'compare に利用者の測定値の列と数値要約のレシピを指定すると、文献値の中央値と10倍以上離れた行を数えます。次は export で書き出します。',
      inputSchema: {
        table: TABLE,
        compare: z
          .object({ column: z.string().min(1).describe('利用者の測定値の列'), recipe: z.string().regex(/^[a-z0-9_]{1,64}$/) })
          .optional(),
        low_support_threshold: z.number().int().positive().max(1000).optional().describe(`文献の測定件数のしきい値（既定 ${DEFAULT_LOW_SUPPORT}）`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ table, compare, low_support_threshold }) => {
      const tool = 'summarize';
      try {
        if (!(await tableExists(table))) return respond(tool, `表 ${table} は見つかりません。list_work で確認してください。`, { isError: true });
        const manifest = await readManifest(table);
        const plans = await listPlans();
        const bundle = loadBundle();
        const low = low_support_threshold ?? DEFAULT_LOW_SUPPORT;
        const report = await withRead(await getStoreDir(), (con) => {
          const info = buildResult(con, table, plans, bundle);
          return summarizeResult(con, info, manifest, isMissing, { lowSupport: low, ...(compare ? { compare } : {}) });
        });
        let text = formatSummary(report, low);
        if (compare && manifest) {
          // Remembered for export, which marks the rows (values stay in the file).
          await writeManifest({ ...manifest, compare: { column: compare.column, recipe: compare.recipe } });
          text += `\n書き出すと、結果シートに「${FOLD_RATIO_COLUMN}」と「${FOLD_FLAG_COLUMN}」の列が入ります（どの行かはファイルで確認します）。`;
        }
        return respond(tool, text);
      } catch (e) {
        if (e instanceof SummarizeError) return respond(tool, e.message, { isError: true });
        console.error('[TogoBridge] summarize failed:', e);
        return respond(tool, '点検中に予期しないエラーが起きました。', { isError: true });
      }
    },
  );

  server.registerTool(
    'export',
    {
      title: '結果の書き出し',
      description:
        '利用者が書き出しを頼んだときに呼びます。先に summarize で点検してください。' +
        '表と取得結果を、作業用フォルダの exports に書き出します。xlsx には「結果」「未解決」「送信記録」「処理の来歴」のシートが入ります。csv は「結果」だけです。' +
        'summarize で compare を指定していれば、結果に文献値との比と、10倍以上離れた行の印の列を加えます。' +
        '返すのはファイルの場所とシートの行数だけです。個々の値は、利用者がファイルを開いて確認します。書き出したファイルを、ほかのツールやコードで読まないでください。',
      inputSchema: { table: TABLE, format: z.enum(['xlsx', 'csv']).optional().describe('既定は xlsx') },
    },
    async ({ table, format }) => {
      const tool = 'export';
      try {
        if (!(await tableExists(table))) return respond(tool, `表 ${table} は見つかりません。list_work で確認してください。`, { isError: true });
        const r = await exportTable(table, format ?? 'xlsx');
        const sheets = r.sheets.map((s) => `${s.name} ${s.rows}行`).join('、');
        return respond(tool, `書き出しました: ${r.path}\nシート: ${sheets}\n元のファイルは変更していません。利用者がファイルを開いて、個々の値と未解決の項目を確認します。\n${NO_FILE_READING_JA}`);
      } catch (e) {
        if (e instanceof ExportError) return respond(tool, e.message, { isError: true });
        console.error('[TogoBridge] export failed:', e);
        return respond(tool, '書き出し中に予期しないエラーが起きました。', { isError: true });
      }
    },
  );
}
