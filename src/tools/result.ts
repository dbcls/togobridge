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
