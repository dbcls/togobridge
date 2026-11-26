// Ported from togobench v0.1.0 (MIT): src/tools/ingest.ts
/**
 * `ingest` tool — load a TSV/CSV/XLSX file into a DuckDB table.
 *
 * This is the only tool with a real implementation in the skeleton. It
 * exercises the DuckDB layer and proves that the toolchain (npm install →
 * tsc → mcpb pack → Claude Desktop) is end-to-end functional.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  markDirty,
  runStatement,
  safeIdentifier,
  selectRows,
  sqlString,
} from '../db/duck.js';

const inputSchema = {
  path: z
    .string()
    .describe('Absolute path to the input file (.tsv, .csv, or .xlsx).'),
  table_name: z
    .string()
    .describe(
      'DuckDB table name to create. Must match /^[A-Za-z_][A-Za-z0-9_]*$/.',
    ),
  delimiter: z
    .enum(['\t', ','])
    .default('\t')
    .describe('Column delimiter for TSV/CSV. Ignored for XLSX.'),
  na_values: z
    .array(z.string())
    .default(['N.D.', 'N/A', 'NA', 'na', ''])
    .describe('Strings to convert to NULL.'),
};

export function registerIngest(server: McpServer): void {
  server.registerTool(
    'ingest',
    {
      title: 'Ingest TSV/CSV/XLSX',
      description:
        'Load a tab-separated, comma-separated, or Excel file into a ' +
        'DuckDB table. Maps user-specified literal strings (e.g. "N.D.") ' +
        'to NULL. Returns row count and basic column profile.',
      inputSchema,
    },
    async ({ path, table_name, delimiter, na_values }) => {
      const safe = safeIdentifier(table_name);

      // Build DuckDB nullstr list. read_csv accepts an array of strings.
      const naList = na_values.map((s) => sqlString(s)).join(', ');

      const lower = path.toLowerCase();
      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        // Requires DuckDB excel extension. Lazy-loaded.
        await runStatement(`INSTALL excel; LOAD excel;`);
        await runStatement(`
          CREATE OR REPLACE TABLE ${safe} AS
          SELECT * FROM read_xlsx(${sqlString(path)})
        `);
      } else {
        await runStatement(`
          CREATE OR REPLACE TABLE ${safe} AS
          SELECT * FROM read_csv(
            ${sqlString(path)},
            delim=${sqlString(delimiter)},
            header=true,
            nullstr=[${naList}],
            all_varchar=true
          )
        `);
      }

      markDirty();
      const counts = await selectRows(`SELECT COUNT(*) AS n FROM ${safe}`);
      const n = Number(counts[0]?.['n'] ?? 0);

      const cols = await selectRows(`
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_name = ${sqlString(safe)}
        ORDER BY ordinal_position
      `);

      const summary = [
        `ingested ${n} rows into table "${safe}"`,
        `columns:`,
        ...cols.map((c) => `  - ${c['column_name']} : ${c['data_type']}`),
      ].join('\n');

      return {
        content: [{ type: 'text', text: summary }],
      };
    },
  );
}
