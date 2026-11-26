// Ported from togobench v0.1.0 (MIT): src/tools/summarize.ts
/**
 * `summarize` tool — quality-aware overview of a DuckDB table.
 *
 * Always emits row count + per-column missing rate, plus min/median/max
 * and a Tukey-fence outlier count for numeric columns.
 *
 * On top of that, summarize introspects the table for the artifact shapes
 * produced by the other tools and overlays the relevant audit:
 *
 *   - resolution table (column `confidence`)              → HIGH/MEDIUM/UNRESOLVED
 *                                                            breakdown + auditResolution
 *   - conversion result (siblings `__pairs`, `__unresolved`)
 *                                                          → unique sources/targets,
 *                                                            expansion ratio, unresolved
 *   - enrichment result (sibling `__agg`)                 → enriched-row ratio,
 *                                                            low-support key list
 *
 * Researchers consult `summarize` to know when *not* to trust a row, so
 * the formatted text report leads with whichever overlay applies.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { safeIdentifier, selectRows, sqlString } from '../db/duck.js';
import {
  auditResolution,
  formatAudit,
  type AuditEntry,
} from './audit.js';

export interface ColumnSummary {
  name: string;
  data_type: string;
  missing: number;
  missing_rate: number;
  numeric?: {
    min: number | null;
    median: number | null;
    max: number | null;
    q25: number | null;
    q75: number | null;
    outliers: number;
  };
}

export interface ResolutionOverlay {
  breakdown: { HIGH: number; MEDIUM: number; UNRESOLVED: number };
  audit: ReadonlyArray<AuditEntry>;
}

export interface ConversionOverlay {
  pairs_table: string;
  unresolved_table: string;
  pair_count: number;
  unique_source_count: number;
  unique_target_count: number;
  unresolved_count: number;
  expansion_ratio: number;
}

export interface EnrichmentOverlay {
  agg_table: string;
  agg_row_count: number;
  joined_row_count: number;
  enriched_row_count: number;
  enriched_ratio: number;
  low_support_threshold: number;
  low_support_count: number;
  low_support_keys: string[];
}

export interface SummaryReport {
  table: string;
  rows: number;
  columns: ColumnSummary[];
  resolution?: ResolutionOverlay;
  conversion?: ConversionOverlay;
  enrichment?: EnrichmentOverlay;
}

export interface SummarizeArgs {
  table_name: string;
  /** Threshold for the n_lit-based low-support detection. Default 5. */
  low_support_threshold?: number;
  /** How many low-support / unresolved keys to enumerate in the text report. Default 10. */
  top_n?: number;
}

const NUMERIC_PREFIXES =
  /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|REAL|FLOAT|DOUBLE|DECIMAL|NUMERIC)/;

function isNumericType(duckType: string): boolean {
  return NUMERIC_PREFIXES.test(duckType.toUpperCase());
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await selectRows(`
    SELECT 1 AS x FROM information_schema.tables
    WHERE table_name = ${sqlString(name)}
    LIMIT 1
  `);
  return rows.length > 0;
}

async function columnExists(table: string, column: string): Promise<boolean> {
  const rows = await selectRows(`
    SELECT 1 AS x FROM information_schema.columns
    WHERE table_name = ${sqlString(table)}
      AND column_name = ${sqlString(column)}
    LIMIT 1
  `);
  return rows.length > 0;
}

export async function summarizeTable(
  args: SummarizeArgs,
): Promise<SummaryReport> {
  const safe = safeIdentifier(args.table_name);
  const lowSupportThreshold = args.low_support_threshold ?? 5;
  const topN = args.top_n ?? 10;

  const totalRows = (await selectRows(
    `SELECT COUNT(*) AS n FROM ${safe}`,
  )) as Array<{ n: bigint | number }>;
  const total = Number(totalRows[0]?.n ?? 0);

  const cols = await selectRows(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_name = ${sqlString(safe)}
    ORDER BY ordinal_position
  `);

  const columns: ColumnSummary[] = [];
  for (const c of cols) {
    const colName = String(c['column_name']);
    const dtype = String(c['data_type']);
    const safeCol = safeIdentifier(colName);
    let missing = 0;
    if (total > 0) {
      const nullRows = await selectRows(`
        SELECT COUNT(*) AS n FROM ${safe} WHERE ${safeCol} IS NULL
      `);
      missing = Number(nullRows[0]?.['n'] ?? 0);
    }
    const summary: ColumnSummary = {
      name: colName,
      data_type: dtype,
      missing,
      missing_rate: total === 0 ? 0 : missing / total,
    };
    if (isNumericType(dtype) && total - missing >= 4) {
      const numStats = await selectRows(`
        SELECT
          ROUND(MIN(${safeCol}), 3)                    AS minv,
          ROUND(MAX(${safeCol}), 3)                    AS maxv,
          ROUND(MEDIAN(${safeCol}), 3)                 AS medv,
          ROUND(QUANTILE_CONT(${safeCol}, 0.25), 3)    AS q25,
          ROUND(QUANTILE_CONT(${safeCol}, 0.75), 3)    AS q75
        FROM ${safe}
        WHERE ${safeCol} IS NOT NULL
      `);
      const r = numStats[0] ?? {};
      const q25 = numericOrNull(r['q25']);
      const q75 = numericOrNull(r['q75']);
      let outliers = 0;
      if (q25 !== null && q75 !== null && q75 > q25) {
        const iqr = q75 - q25;
        const lo = q25 - 1.5 * iqr;
        const hi = q75 + 1.5 * iqr;
        const out = await selectRows(`
          SELECT COUNT(*) AS n
          FROM ${safe}
          WHERE ${safeCol} IS NOT NULL
            AND (${safeCol} < ${lo} OR ${safeCol} > ${hi})
        `);
        outliers = Number(out[0]?.['n'] ?? 0);
      }
      summary.numeric = {
        min: numericOrNull(r['minv']),
        max: numericOrNull(r['maxv']),
        median: numericOrNull(r['medv']),
        q25,
        q75,
        outliers,
      };
    }
    columns.push(summary);
  }

  const report: SummaryReport = {
    table: safe,
    rows: total,
    columns,
  };

  if (await columnExists(safe, 'confidence')) {
    report.resolution = await buildResolutionOverlay(safe);
  }

  const pairsTable = `${safe}__pairs`;
  const unresolvedTable = `${safe}__unresolved`;
  if ((await tableExists(pairsTable)) && (await tableExists(unresolvedTable))) {
    report.conversion = await buildConversionOverlay(
      pairsTable,
      unresolvedTable,
    );
  }

  const aggTable = `${safe}__agg`;
  if (await tableExists(aggTable)) {
    report.enrichment = await buildEnrichmentOverlay(
      safe,
      aggTable,
      lowSupportThreshold,
      topN,
    );
  }

  return report;
}

function numericOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function buildResolutionOverlay(
  table: string,
): Promise<ResolutionOverlay> {
  const rows = await selectRows(`
    SELECT confidence, COUNT(*) AS n FROM ${table} GROUP BY confidence
  `);
  const breakdown = { HIGH: 0, MEDIUM: 0, UNRESOLVED: 0 };
  for (const r of rows) {
    const c = String(r['confidence'] ?? 'UNKNOWN');
    const n = Number(r['n'] ?? 0);
    if (c === 'HIGH' || c === 'MEDIUM' || c === 'UNRESOLVED') {
      breakdown[c] = n;
    } else {
      breakdown.UNRESOLVED += n;
    }
  }
  const audit = await auditResolution(table);
  return { breakdown, audit };
}

async function buildConversionOverlay(
  pairsTable: string,
  unresolvedTable: string,
): Promise<ConversionOverlay> {
  const safePairs = safeIdentifier(pairsTable);
  const safeUnresolved = safeIdentifier(unresolvedTable);
  const stats = await selectRows(`
    SELECT
      COUNT(*)                       AS pair_count,
      COUNT(DISTINCT source_id)      AS unique_sources,
      COUNT(DISTINCT target_id)      AS unique_targets
    FROM ${safePairs}
  `);
  const pairCount = Number(stats[0]?.['pair_count'] ?? 0);
  const uniqueSources = Number(stats[0]?.['unique_sources'] ?? 0);
  const uniqueTargets = Number(stats[0]?.['unique_targets'] ?? 0);
  const unresolvedRows = await selectRows(
    `SELECT COUNT(*) AS n FROM ${safeUnresolved}`,
  );
  const unresolvedCount = Number(unresolvedRows[0]?.['n'] ?? 0);
  const expansionRatio = uniqueSources === 0 ? 0 : pairCount / uniqueSources;
  return {
    pairs_table: safePairs,
    unresolved_table: safeUnresolved,
    pair_count: pairCount,
    unique_source_count: uniqueSources,
    unique_target_count: uniqueTargets,
    unresolved_count: unresolvedCount,
    expansion_ratio: expansionRatio,
  };
}

async function buildEnrichmentOverlay(
  resultTable: string,
  aggTable: string,
  threshold: number,
  topN: number,
): Promise<EnrichmentOverlay> {
  const safeAgg = safeIdentifier(aggTable);
  const aggRows = await selectRows(`SELECT COUNT(*) AS n FROM ${safeAgg}`);
  const aggRowCount = Number(aggRows[0]?.['n'] ?? 0);

  const enriched = await selectRows(`
    SELECT
      COUNT(*)                              AS joined,
      COUNT(*) FILTER (WHERE n_lit IS NOT NULL) AS enriched
    FROM ${resultTable}
  `);
  const joined = Number(enriched[0]?.['joined'] ?? 0);
  const enrichedRowCount = Number(enriched[0]?.['enriched'] ?? 0);
  const enrichedRatio = joined === 0 ? 0 : enrichedRowCount / joined;

  // The agg table's first column is the enrichment key (preserved from the
  // CSV header by record_enrichment). Read it from information_schema so we
  // do not need to be told.
  const cols = await selectRows(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = ${sqlString(safeAgg)}
    ORDER BY ordinal_position
    LIMIT 1
  `);
  const keyCol = cols[0]?.['column_name'] as string | undefined;
  let lowSupportCount = 0;
  let lowSupportKeys: string[] = [];
  if (keyCol) {
    const safeKey = safeIdentifier(keyCol);
    const allLow = await selectRows(`
      SELECT ${safeKey} AS key, n_lit
      FROM ${safeAgg}
      WHERE n_lit IS NOT NULL AND n_lit < ${threshold}
      ORDER BY n_lit ASC, ${safeKey} ASC
    `);
    lowSupportCount = allLow.length;
    lowSupportKeys = allLow
      .slice(0, topN)
      .map((r) => String(r['key']));
  }

  return {
    agg_table: safeAgg,
    agg_row_count: aggRowCount,
    joined_row_count: joined,
    enriched_row_count: enrichedRowCount,
    enriched_ratio: enrichedRatio,
    low_support_threshold: threshold,
    low_support_count: lowSupportCount,
    low_support_keys: lowSupportKeys,
  };
}

export function formatReport(report: SummaryReport): string {
  const lines: string[] = [`table "${report.table}": ${report.rows} rows`];

  for (const c of report.columns) {
    if (report.rows === 0) {
      lines.push(`  - ${c.name} (${c.data_type}): empty`);
      continue;
    }
    const ratePct = (c.missing_rate * 100).toFixed(1);
    let line = `  - ${c.name} (${c.data_type}): ${c.missing}/${report.rows} missing (${ratePct}%)`;
    if (c.numeric) {
      const n = c.numeric;
      const med = n.median ?? '?';
      const minV = n.min ?? '?';
      const maxV = n.max ?? '?';
      line += `; min=${minV} median=${med} max=${maxV}`;
      if (n.outliers > 0) {
        line += `; ${n.outliers} outlier(s) outside Tukey fences`;
      }
    }
    lines.push(line);
  }

  if (report.resolution) {
    const r = report.resolution;
    lines.push('');
    lines.push('resolution:');
    lines.push(`  HIGH       : ${r.breakdown.HIGH}`);
    lines.push(`  MEDIUM     : ${r.breakdown.MEDIUM}`);
    lines.push(`  UNRESOLVED : ${r.breakdown.UNRESOLVED}`);
    lines.push('');
    lines.push('audit:');
    lines.push(formatAudit(r.audit));
  }

  if (report.conversion) {
    const c = report.conversion;
    lines.push('');
    lines.push('conversion:');
    lines.push(`  pairs            : ${c.pair_count} (${c.pairs_table})`);
    lines.push(`  unique sources   : ${c.unique_source_count}`);
    lines.push(`  unique targets   : ${c.unique_target_count}`);
    lines.push(
      `  unresolved srcs  : ${c.unresolved_count} (${c.unresolved_table})`,
    );
    lines.push(
      `  expansion ratio  : ${c.expansion_ratio.toFixed(2)}× (mean targets/source)`,
    );
  }

  if (report.enrichment) {
    const e = report.enrichment;
    const pct = (e.enriched_ratio * 100).toFixed(1);
    lines.push('');
    lines.push('enrichment:');
    lines.push(`  agg rows         : ${e.agg_row_count} (${e.agg_table})`);
    lines.push(`  joined rows      : ${e.joined_row_count}`);
    lines.push(`  enriched rows    : ${e.enriched_row_count} (${pct}%)`);
    lines.push(
      `  low-support keys : ${e.low_support_count} (n_lit < ${e.low_support_threshold})`,
    );
    if (e.low_support_keys.length > 0) {
      const more =
        e.low_support_count > e.low_support_keys.length
          ? `, … (+${e.low_support_count - e.low_support_keys.length} more)`
          : '';
      lines.push(`    ${e.low_support_keys.join(', ')}${more}`);
    }
  }

  return lines.join('\n');
}

const inputSchema = {
  table_name: z.string().describe('DuckDB table to summarize.'),
  low_support_threshold: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'For enrichment results: threshold under which n_lit triggers a ' +
        'low-support warning (default 5).',
    ),
  top_n: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'How many problem keys to enumerate in the text report (default 10).',
    ),
};

export function registerSummarize(server: McpServer): void {
  server.registerTool(
    'summarize',
    {
      title: 'Summarize a DuckDB table with quality audit',
      description:
        'Row count, per-column missing rate, and numeric min/median/max with ' +
        'Tukey-fence outlier counts. Detects resolution / conversion / ' +
        'enrichment artifacts produced by the other tools and overlays the ' +
        'matching quality audit (resolution-class breakdown, expansion ratio, ' +
        'enrichment rate, low-support keys).',
      inputSchema,
    },
    async (args) => {
      const sumArgs: SummarizeArgs = {
        table_name: args.table_name,
        ...(args.low_support_threshold !== undefined
          ? { low_support_threshold: args.low_support_threshold }
          : {}),
        ...(args.top_n !== undefined ? { top_n: args.top_n } : {}),
      };
      const report = await summarizeTable(sumArgs);
      return {
        content: [{ type: 'text', text: formatReport(report) }],
        structuredContent: {
          table: report.table,
          rows: report.rows,
          columns: report.columns,
          ...(report.resolution ? { resolution: report.resolution } : {}),
          ...(report.conversion ? { conversion: report.conversion } : {}),
          ...(report.enrichment ? { enrichment: report.enrichment } : {}),
        },
      };
    },
  );
}
