// Ported from togobench v0.1.0 (MIT): src/manifest.ts
/**
 * Per-table column manifest — the YAML document the `probe` tool writes.
 *
 * Spec reference: docs/specs.md §2.2 "Data ingestion and automatic structuring".
 * In the spec the manifest is the single source of truth for column semantics;
 * v0.1 ships only the Probe stage, so most fields (database, quantity, unit,
 * ontology_match) remain optional until later stages (Ground, Synthesize)
 * land. The Frictionless / CSVW JSON-LD interop is also deferred.
 *
 * On-disk location: ${WORKSPACE}/manifests/<table_name>.yaml
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { getManifestsDir } from '../workspace.js';

export type ColumnRole =
  | 'identifier'
  | 'measurement'
  | 'categorical'
  | 'opaque'
  | 'unknown';

export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface ColumnEntry {
  name: string;
  role: ColumnRole;
  confidence: Confidence;
  /** Free-text justification — what the probe saw that produced this role. */
  evidence: string;
  /** Populated when role=identifier and a known regex matched (e.g. "uniprot"). */
  database?: string;
  /** Sample of distinct values seen, for human review. */
  sample_values?: string[];
  // The following fields are placeholders for later stages of the pipeline
  // (Ground / Synthesize). The probe leaves them undefined.
  quantity?: string;
  unit?: string;
  ontology_match?: string;
  na_values?: string[];
}

export interface Manifest {
  table_name: string;
  /** ISO-8601 timestamp at which the probe ran. */
  probed_at: string;
  n_rows: number;
  /** Number of rows actually sampled when computing per-column stats. */
  n_sampled: number;
  columns: ColumnEntry[];
}

function manifestPath(dir: string, tableName: string): string {
  return join(dir, `${tableName}.yaml`);
}

/** Read a stored manifest for `tableName`. Returns null if none has been written yet. */
export async function readManifest(tableName: string): Promise<Manifest | null> {
  const dir = await getManifestsDir();
  try {
    const text = await readFile(manifestPath(dir, tableName), 'utf8');
    return parseYaml(text) as Manifest;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Persist a manifest as YAML. Overwrites any existing manifest for this table. */
export async function writeManifest(manifest: Manifest): Promise<string> {
  const dir = await getManifestsDir();
  const path = manifestPath(dir, manifest.table_name);
  await writeFile(path, stringifyYaml(manifest), 'utf8');
  return path;
}
