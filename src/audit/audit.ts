// Ported from togobench v0.1.0 (MIT): src/audit.ts
/**
 * Silent-failure detection helpers.
 *
 * Researchers cannot trust the system unless we surface "this row was not
 * resolved" / "this enrichment hit zero rows" / "this column has too few
 * literature measurements". These helpers compute and format such warnings.
 */

import { selectRows, safeIdentifier } from '../db/duck.js';

export interface AuditEntry {
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  detail?: Record<string, unknown>;
}

/**
 * Resolution-rate audit. Given a resolution table with a `confidence` column
 * (HIGH / MEDIUM / UNRESOLVED), warn if too many rows are unresolved.
 */
export async function auditResolution(
  tableName: string,
  thresholds: { warnUnresolvedRatio?: number; errorUnresolvedRatio?: number } = {},
): Promise<AuditEntry[]> {
  const safe = safeIdentifier(tableName);
  const rows = await selectRows(`
    SELECT confidence, COUNT(*) AS n
    FROM ${safe}
    GROUP BY confidence
  `);
  let total = 0;
  let unresolved = 0;
  const breakdown: Record<string, number> = {};
  for (const r of rows) {
    const c = String(r['confidence'] ?? 'UNKNOWN');
    const n = Number(r['n'] ?? 0);
    breakdown[c] = n;
    total += n;
    if (c === 'UNRESOLVED' || c === 'UNKNOWN') unresolved += n;
  }
  const ratio = total === 0 ? 0 : unresolved / total;
  const warn = thresholds.warnUnresolvedRatio ?? 0.1;
  const err = thresholds.errorUnresolvedRatio ?? 0.5;
  const out: AuditEntry[] = [
    {
      level: 'INFO',
      message: `${unresolved}/${total} rows unresolved`,
      detail: { breakdown },
    },
  ];
  if (ratio >= err) {
    out.push({
      level: 'ERROR',
      message: `unresolved ratio ${ratio.toFixed(2)} ≥ ${err.toFixed(2)} — search may be misconfigured`,
    });
  } else if (ratio >= warn) {
    out.push({
      level: 'WARN',
      message: `unresolved ratio ${ratio.toFixed(2)} ≥ ${warn.toFixed(2)} — review the unresolved rows manually`,
    });
  }
  return out;
}

/**
 * Per-key hit-count audit. Given an enrichment join table, warn for keys
 * whose literature support count is below a threshold.
 */
export async function auditPerKeyHits(
  tableName: string,
  keyColumn: string,
  countColumn: string = 'n_lit',
  warnThreshold: number = 5,
): Promise<AuditEntry[]> {
  const safe = safeIdentifier(tableName);
  const k = safeIdentifier(keyColumn);
  const c = safeIdentifier(countColumn);
  const lowSupport = await selectRows(`
    SELECT ${k} AS key, ${c} AS n
    FROM ${safe}
    WHERE ${c} IS NOT NULL AND ${c} < ${warnThreshold}
    ORDER BY ${c} ASC
  `);
  const out: AuditEntry[] = [];
  if (lowSupport.length > 0) {
    out.push({
      level: 'WARN',
      message: `${lowSupport.length} key(s) have < ${warnThreshold} literature records — comparisons unreliable`,
      detail: { keys: lowSupport.map((r) => r['key']) },
    });
  }
  return out;
}

/** Render an audit-entry list as a short human-readable text block. */
export function formatAudit(entries: ReadonlyArray<AuditEntry>): string {
  if (entries.length === 0) return '(no audit findings)';
  const lines = entries.map((e) => {
    const tag = e.level.padEnd(5, ' ');
    return `[${tag}] ${e.message}`;
  });
  return lines.join('\n');
}
