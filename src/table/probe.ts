// Ported from togobench v0.1.0 (MIT): src/tools/probe.ts
/**
 * `probe` tool — Stage 2 of the spec §2.2 ingestion pipeline.
 *
 * Reads an already-ingested DuckDB table and proposes a role for each column
 * (identifier / measurement / categorical / opaque) with a confidence rating
 * and an evidence string. The result is persisted as a YAML manifest in
 * ${WORKSPACE}/manifests/<table>.yaml so the next stages (Ground, Synthesize,
 * Propose, Materialize) can build on it.
 *
 * Classification is deterministic — no LLM call inside the tool. The
 * orchestrator (Claude) is free to override any column in the manifest YAML
 * before the downstream tools consume it.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { safeIdentifier, selectRows, sqlString } from '../db/duck.js';
import {
  type ColumnEntry,
  type Confidence,
  type Manifest,
  writeManifest,
} from './manifest.js';

const DEFAULT_SAMPLE_SIZE = 500;
const MAX_SAMPLE_VALUES = 5;

const inputSchema = {
  table_name: z
    .string()
    .describe(
      'DuckDB table previously created by `ingest`. Must match /^[A-Za-z_][A-Za-z0-9_]*$/.',
    ),
  sample_size: z
    .number()
    .int()
    .positive()
    .max(10_000)
    .default(DEFAULT_SAMPLE_SIZE)
    .describe(
      'Rows to read from the table when computing per-column statistics. ' +
        'Smaller values keep the probe fast; larger values reduce noise on ' +
        'low-cardinality columns.',
    ),
};

/**
 * Curated identifier regexes, ordered roughly from most-specific to least.
 * Patterns chosen for low false-positive rate against typical research data.
 * Deliberately conservative — bare integers (taxonomy, PubChem CID) are NOT
 * here because they collide with measurements.
 */
const ID_PATTERNS: Array<{ database: string; regex: RegExp }> = [
  // UniProt accession — combined Swiss-Prot + TrEMBL forms.
  // Swiss-Prot: 6 char, starting with [OPQ] or [A-NR-Z] with digit-letter constraints.
  { database: 'uniprot', regex: /^[OPQ][0-9][A-Z0-9]{3}[0-9]$/ },
  { database: 'uniprot', regex: /^[A-NR-Z][0-9][A-Z][A-Z0-9]{2}[0-9](?:[A-Z][A-Z0-9]{2}[0-9])?$/ },
  { database: 'chembl', regex: /^CHEMBL\d+$/i },
  { database: 'chebi', regex: /^CHEBI:\d+$/i },
  { database: 'go', regex: /^GO:\d{7}$/i },
  { database: 'mondo', regex: /^MONDO:\d{7}$/i },
  { database: 'hp', regex: /^HP:\d{7}$/i },
  { database: 'mesh', regex: /^[DCM]\d{6,7}$/ },
  { database: 'ensembl', regex: /^ENS[A-Z]*[GTPE]\d{11}(?:\.\d+)?$/ },
  { database: 'pdb', regex: /^[1-9][A-Za-z0-9]{3}$/ },
  { database: 'rhea', regex: /^RHEA:\d+$/i },
  { database: 'reactome', regex: /^R-[A-Z]{3}-\d+$/ },
];

const NUMERIC_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function isNumericString(s: string): boolean {
  const trimmed = s.trim();
  if (trimmed.length === 0) return false;
  if (!NUMERIC_REGEX.test(trimmed)) return false;
  return Number.isFinite(Number(trimmed));
}

function bestIdMatch(values: string[]): { database: string; ratio: number } {
  let best = { database: '', ratio: 0 };
  for (const { database, regex } of ID_PATTERNS) {
    let hits = 0;
    for (const v of values) if (regex.test(v.trim())) hits++;
    const ratio = hits / values.length;
    if (ratio > best.ratio) best = { database, ratio };
  }
  return best;
}

/** Pull up to `n` representative values, biasing toward distinct ones. */
function pickSampleValues(values: string[], n: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= n) break;
  }
  return out;
}

function classifyColumn(
  name: string,
  rawValues: unknown[],
): ColumnEntry {
  const nonNull: string[] = [];
  for (const v of rawValues) {
    if (v === null || v === undefined) continue;
    const s = typeof v === 'string' ? v : String(v);
    if (s.length === 0) continue;
    nonNull.push(s);
  }

  const n = nonNull.length;
  if (n === 0) {
    return {
      name,
      role: 'unknown',
      confidence: 'LOW',
      evidence: 'all sampled values are null or empty',
    };
  }

  const distinct = new Set(nonNull).size;
  const distinctRatio = distinct / n;
  const avgLen = nonNull.reduce((s, v) => s + v.length, 0) / n;
  const hasSpace = nonNull.some((v) => /\s/.test(v));
  const sample_values = pickSampleValues(nonNull, MAX_SAMPLE_VALUES);

  const idMatch = bestIdMatch(nonNull);
  if (idMatch.ratio >= 0.8) {
    const confidence: Confidence = idMatch.ratio >= 0.95 ? 'HIGH' : 'MEDIUM';
    return {
      name,
      role: 'identifier',
      confidence,
      evidence: `${(idMatch.ratio * 100).toFixed(0)}% match ${idMatch.database} regex (n=${n}, distinct=${distinct})`,
      database: idMatch.database,
      sample_values,
    };
  }

  let numericCount = 0;
  for (const v of nonNull) if (isNumericString(v)) numericCount++;
  const numericRatio = numericCount / n;

  if (numericRatio >= 0.95) {
    return {
      name,
      role: 'measurement',
      confidence: 'HIGH',
      evidence: `${(numericRatio * 100).toFixed(0)}% parse as numeric (n=${n})`,
      sample_values,
    };
  }
  if (numericRatio >= 0.8) {
    return {
      name,
      role: 'measurement',
      confidence: 'MEDIUM',
      evidence:
        `${(numericRatio * 100).toFixed(0)}% parse as numeric (n=${n}); ` +
        `${n - numericCount} non-numeric values present`,
      sample_values,
    };
  }

  if (distinctRatio <= 0.5 && distinct <= 50) {
    const confidence: Confidence = distinct <= 8 ? 'HIGH' : 'MEDIUM';
    return {
      name,
      role: 'categorical',
      confidence,
      evidence: `${distinct} distinct values across ${n} samples (distinctness=${distinctRatio.toFixed(2)})`,
      sample_values,
    };
  }

  if (distinctRatio >= 0.9 && avgLen <= 32 && !hasSpace) {
    return {
      name,
      role: 'identifier',
      confidence: 'MEDIUM',
      evidence:
        `${distinct}/${n} distinct (${distinctRatio.toFixed(2)}), avg_len=${avgLen.toFixed(1)}, ` +
        `no whitespace; no known regex match`,
      sample_values,
    };
  }

  return {
    name,
    role: 'opaque',
    confidence: avgLen > 32 ? 'MEDIUM' : 'LOW',
    evidence:
      `${distinct}/${n} distinct, avg_len=${avgLen.toFixed(1)}, ` +
      `${hasSpace ? 'whitespace present' : 'no whitespace'}`,
    sample_values,
  };
}

/**
 * Inspect a table and return a freshly-built manifest. Exported so tests can
 * drive the classifier directly without going through the MCP wrapper.
 */
export async function probeTable(
  tableName: string,
  sampleSize: number = DEFAULT_SAMPLE_SIZE,
): Promise<Manifest> {
  const safe = safeIdentifier(tableName);

  const countRows = await selectRows(`SELECT COUNT(*) AS n FROM ${safe}`);
  const totalRows = Number(countRows[0]?.['n'] ?? 0);

  const colMeta = await selectRows(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_name = ${sqlString(safe)}
    ORDER BY ordinal_position
  `);
  const columnNames = colMeta
    .map((r) => r['column_name'])
    .filter((v): v is string => typeof v === 'string');

  const sample = await selectRows(
    `SELECT * FROM ${safe} LIMIT ${Math.max(1, Math.floor(sampleSize))}`,
  );

  const columns = columnNames.map((name) =>
    classifyColumn(
      name,
      sample.map((row) => row[name]),
    ),
  );

  return {
    table_name: tableName,
    probed_at: new Date().toISOString(),
    n_rows: totalRows,
    n_sampled: sample.length,
    columns,
  };
}

export function registerProbe(server: McpServer): void {
  server.registerTool(
    'probe',
    {
      title: 'Probe table columns',
      description:
        'Sample columns of an already-ingested table and propose a role ' +
        '(identifier / measurement / categorical / opaque) per column with ' +
        'a confidence rating and supporting evidence. Writes a YAML ' +
        'manifest to ${WORKSPACE}/manifests/<table>.yaml. Researcher / ' +
        'orchestrator may edit the manifest before downstream tools run.',
      inputSchema,
    },
    async ({ table_name, sample_size }) => {
      const manifest = await probeTable(table_name, sample_size);
      const path = await writeManifest(manifest);

      const lines: string[] = [
        `probed table "${manifest.table_name}" (${manifest.n_rows} rows, ${manifest.n_sampled} sampled)`,
        `manifest: ${path}`,
        `columns:`,
      ];
      for (const c of manifest.columns) {
        const dbTag = c.database ? ` [${c.database}]` : '';
        lines.push(`  - ${c.name} : ${c.role}${dbTag} (${c.confidence}) — ${c.evidence}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  );
}
