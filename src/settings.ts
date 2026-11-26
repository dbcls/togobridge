/**
 * User settings from the MCPB `user_config` (docs/specs.md §7).
 *
 * Claude Desktop substitutes each `${user_config.*}` into an env var
 * (manifest.json `server.mcp_config.env`). Booleans arrive as the strings
 * "true" / "false"; list settings are comma-separated strings because
 * `multiple` applies only to `directory` and `file` fields. An unexpanded
 * placeholder (a literal "${user_config.x}") is treated as unset.
 */

export interface Settings {
  confirmBeforeSend: boolean;
  /** Host names a plan may send to. Empty means "use the defaults". */
  allowedEndpoints: readonly string[];
  /** Column names that are never sent, whatever their role. */
  excludedColumns: readonly string[];
  /** database key → SPARQL endpoint URL (仕様書2.2（７）). */
  endpointOverrides: Readonly<Record<string, string>>;
}

export const DEFAULT_ALLOWED_ENDPOINTS: readonly string[] = [
  'rdfportal.org',
  'grch38.togovar.org',
  'api.togoid.dbcls.jp',
  'rest.genenames.org',
];

function raw(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const v = env[name];
  if (v === undefined) return undefined;
  const t = v.trim();
  if (t.length === 0 || t.startsWith('${')) return undefined;
  return t;
}

export function parseList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const v = value.toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

/** Parses `db=url,db=url`. Entries without `=` or with a non-http(s) URL are dropped. */
export function parseOverrides(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of parseList(value)) {
    const i = item.indexOf('=');
    if (i <= 0) continue;
    const db = item.slice(0, i).trim();
    const url = item.slice(i + 1).trim();
    if (!/^https?:\/\//.test(url)) continue;
    out[db] = url;
  }
  return out;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const allowed = parseList(raw('TOGOBRIDGE_ALLOWED_ENDPOINTS', env));
  return {
    // Fail safe: anything unparseable means "confirm".
    confirmBeforeSend: parseBoolean(raw('TOGOBRIDGE_CONFIRM_BEFORE_SEND', env), true),
    allowedEndpoints: allowed.length > 0 ? allowed : DEFAULT_ALLOWED_ENDPOINTS,
    excludedColumns: parseList(raw('TOGOBRIDGE_EXCLUDED_COLUMNS', env)),
    endpointOverrides: parseOverrides(raw('TOGOBRIDGE_ENDPOINT_OVERRIDES', env)),
  };
}
