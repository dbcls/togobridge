/**
 * Append-only send log (docs/specs.md §6.4, 仕様書2.2（８）).
 *
 * One JSON object per line in ${WORKSPACE}/sendlog/sendlog.jsonl. Each
 * record is written with a single appendFile call, so lines from several
 * server processes do not interleave. The log holds the items that were
 * sent (it is the user's record of what left the machine) and the text of
 * every model-visible tool result. It is never returned to the model.
 */

import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getSendLogDir } from '../workspace.js';

type OpRef = { id: string; version: number; sha256: string };

export type SendLogRecord =
  | {
      type: 'plan';
      event: 'created' | 'discarded';
      plan_id: string;
      op: OpRef;
      endpoints: string[];
      source: { table: string; column: string };
      n_items: number;
      n_rejected: number;
    }
  | {
      type: 'run';
      event: 'start' | 'end';
      plan_id: string;
      op: OpRef;
      togomcp_ref?: string;
      /** Per step: destination and form (query with parameters bound, or route). */
      steps?: Array<{ endpoint: string; query_sha256: string; query_template?: string; route?: [string, string] }>;
      state?: string;
      counts?: Record<string, unknown>;
      /** The run's process stopped before the end (found by reconcilePlan). */
      interrupted?: boolean;
    }
  | {
      type: 'batch';
      plan_id: string;
      op: OpRef;
      togomcp_ref?: string;
      step_index: number;
      endpoint: string;
      query_sha256: string;
      batch_index: number;
      status: 'ok' | 'failed' | 'skipped';
      /** False when the batch was skipped (deadline) or refused before any connection. */
      sent: boolean;
      n_items: number;
      items: string[];
      http_status?: number;
      attempts: number;
      n_rows: number;
      error_kind?: string;
      /** The failed batch was sent again in two halves (these batch indexes). */
      split_into?: [number, number];
    }
  | { type: 'cache_hit'; plan_id: string; step_index: number; endpoint: string; sent: false; n_items: number; items: string[] }
  | { type: 'model_text'; tool: string; text: string };

export type LoggedRecord = SendLogRecord & { at: string };

export async function sendLogPath(): Promise<string> {
  return join(await getSendLogDir(), 'sendlog.jsonl');
}

export async function appendSendLog(rec: SendLogRecord): Promise<void> {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...rec })}\n`;
  await appendFile(await sendLogPath(), line, { encoding: 'utf8', flag: 'a' });
}

/** All records (for the export's 送信記録 sheet and tests). */
export async function readSendLog(): Promise<LoggedRecord[]> {
  let text: string;
  try {
    text = await readFile(await sendLogPath(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return text
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LoggedRecord);
}
