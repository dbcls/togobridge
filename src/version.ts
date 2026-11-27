/** Package version, read once from package.json (shipped in the .mcpb). */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function read(): string {
  try {
    const p = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return String((JSON.parse(readFileSync(p, 'utf8')) as { version?: unknown }).version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export const VERSION = read();
