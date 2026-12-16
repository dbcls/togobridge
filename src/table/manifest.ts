// Adapted from togobench v0.1.0 (MIT): src/manifest.ts
/**
 * Per-table column manifest (docs/specs.md §4.2): the single source of
 * truth for column roles. One YAML file per table in
 * ${WORKSPACE}/manifests/, written atomically (temp file + rename) because
 * several server processes may share the workspace (§6.5).
 *
 * Only columns the user has confirmed as `identifier` or `name`, and that
 * are not excluded by the `excluded_columns` setting, may ever be sent
 * (CLAUDE.md hard rule 7): see `sendableColumns()`.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { getManifestsDir, replaceFile } from '../workspace.js';
import type { ColumnKind, ColumnRole, Confidence } from './classify.js';
import type { BlastInfo, TableFormat } from './ingest.js';

export interface ColumnEntry {
  name: string;
  role: ColumnRole;
  kind?: ColumnKind;
  confidence: Confidence;
  /** Counts and ratios only; shown to the model. */
  evidence: string;
  n_nonmissing: number;
  n_distinct: number;
  /** For the column view only. Never present for measurement columns. */
  samples?: string[];
  /** Listed in the `excluded_columns` setting, or excluded by default: never sent, whatever the role. */
  excluded: boolean;
  /**
   * Excluded by default rather than by the setting (a BLAST query column),
   * with the reason shown in the column view; the user may include it.
   */
  excluded_reason?: string;
}

export interface Manifest {
  table: string;
  source: { path: string; file_name: string; format: TableFormat; sheet?: string; encoding?: string; blast?: BlastInfo };
  n_rows: number;
  created_at: string;
  /** True once the user has confirmed the roles in the column view. */
  confirmed: boolean;
  confirmed_at?: string;
  columns: ColumnEntry[];
  /**
   * The last comparison asked of summarize (the user's measurement column
   * against a numeric_summary recipe's median); export marks its rows.
   */
  compare?: { column: string; recipe: string };
}

function pathFor(dir: string, table: string): string {
  return join(dir, `${table}.yaml`);
}

export async function readManifest(table: string): Promise<Manifest | null> {
  const dir = await getManifestsDir();
  try {
    return parseYaml(await readFile(pathFor(dir, table), 'utf8')) as Manifest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function writeManifest(m: Manifest): Promise<void> {
  const dir = await getManifestsDir();
  // Measurement columns never carry samples, whatever the caller passed.
  const clean: Manifest = {
    ...m,
    columns: m.columns.map((c) => {
      if (c.role !== 'measurement') return c;
      const { samples: _drop, ...rest } = c;
      return rest;
    }),
  };
  const tmp = `${pathFor(dir, m.table)}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, stringifyYaml(clean), 'utf8');
  await replaceFile(tmp, pathFor(dir, m.table));
}

/** Columns whose values may leave the machine (hard rule 7). */
export function sendableColumns(m: Manifest): ColumnEntry[] {
  if (!m.confirmed) return [];
  return m.columns.filter((c) => (c.role === 'identifier' || c.role === 'name') && !c.excluded);
}
