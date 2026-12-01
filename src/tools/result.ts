/**
 * Model-facing tool results (CLAUDE.md hard rules 1 and 2).
 *
 * Every model-visible tool returns its text through `modelText()`, which
 * enforces a size cap that does not depend on row count. Text that would
 * exceed the cap is a bug in the tool (it means a list or table slipped
 * into the result), so it is replaced by a fixed message rather than
 * truncated: a truncated list is still a leak.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { appendSendLog } from '../plan/sendlog.js';

export const MODEL_RESULT_MAX_BYTES = 2048;

export class ResultTooLargeError extends Error {}

export function modelText(text: string): CallToolResult {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MODEL_RESULT_MAX_BYTES) {
    console.error(`[TogoBridge] model result over cap (${bytes} bytes); withheld`);
    return {
      content: [
        {
          type: 'text',
          text: '内部エラー: 返答が大きすぎるため表示を控えました（TogoBridge の不具合です）。',
        },
      ],
      isError: true,
    };
  }
  return { content: [{ type: 'text', text }] };
}

/**
 * A model-visible result that is also written to the send log
 * (仕様書2.2（８）: the text returned to the model is recorded).
 */
export async function respond(
  tool: string,
  text: string,
  extra: { isError?: boolean; structuredContent?: Record<string, unknown> } = {},
): Promise<CallToolResult> {
  const r = modelText(text);
  const shown = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  await appendSendLog({ type: 'model_text', tool, text: shown });
  if (extra.isError) r.isError = true;
  if (extra.structuredContent) r.structuredContent = extra.structuredContent;
  return r;
}
