/**
 * The only HTTP client in TogoBridge (CLAUDE.md hard rule 3, docs/specs.md §8).
 *
 * - Destinations: the host must be in `allowed_endpoints` (exact or a
 *   subdomain). HTTPS only; plain HTTP is accepted for loopback hosts
 *   (local test servers, a TogoPackage on the same machine).
 * - Concurrency: at most `concurrency` requests in flight per host in this
 *   process (default 2). A host may also have a minimum interval between
 *   request starts (HGNC REST: 10 per second).
 * - Redirects are not followed and not retried (FetchError 'redirect').
 * - Retries: 429, 5xx and network errors, with exponential backoff and
 *   jitter; `Retry-After` is honoured up to `maxDelayMs`. Other 4xx are
 *   not retried. Timeouts are not retried by default (a SPARQL query that
 *   timed out once usually times out again; the caller marks the batch as
 *   pending instead).
 *
 * Callers never see response bodies of failed requests in model text; the
 * error carries only a kind and an HTTP status.
 */

/**
 * `redirect`: the endpoint answered with a redirect, which is never followed
 * (it could leave the allowed hosts). RDF Portal has answered an oversized
 * request with a 302 to its error page (2026-12-16, plan V3), so the batch
 * layer treats it like a size failure (src/fetch/batch.ts).
 */
export type FetchErrorKind = 'refused' | 'timeout' | 'http' | 'network' | 'redirect' | 'parse';

export class FetchError extends Error {
  constructor(
    readonly kind: FetchErrorKind,
    message: string,
    readonly status?: number,
    readonly attempts = 0,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

export interface HostPolicy {
  concurrency?: number;
  /** Minimum time between two request starts to this host. */
  minIntervalMs?: number;
}

export interface HttpOptions {
  allowedHosts: readonly string[];
  /** Default per-host concurrency (specs §8: 2). */
  concurrency?: number;
  hostPolicies?: Readonly<Record<string, HostPolicy>>;
  /** Retries after the first attempt. */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  retryOnTimeout?: boolean;
  userAgent?: string;
  /** Injection points for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface HttpResponse {
  status: number;
  body: string;
  attempts: number;
}

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Overrides the client's per-attempt timeout. */
  timeoutMs?: number;
}

export const DEFAULT_HOST_POLICIES: Readonly<Record<string, HostPolicy>> = {
  // HGNC REST asks clients to stay at or below 10 requests per second.
  'rest.genenames.org': { minIntervalMs: 100 },
};

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** True if `host` equals an allowed entry or is a subdomain of one. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((a) => {
    const e = a.trim().toLowerCase().replace(/\.$/, '');
    return e.length > 0 && (h === e || h.endsWith(`.${e}`));
  });
}

/** Throws FetchError('refused') unless the URL may be contacted. */
export function checkDestination(url: string, allowed: readonly string[]): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new FetchError('refused', 'invalid URL');
  }
  if (u.username || u.password) throw new FetchError('refused', 'credentials in URL');
  const loopback = LOOPBACK.has(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new FetchError('refused', `protocol ${u.protocol} not allowed for ${u.hostname}`);
  }
  if (!hostAllowed(u.hostname, allowed)) throw new FetchError('refused', `host ${u.hostname} is not in allowed_endpoints`);
  return u;
}

class HostGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private nextStart = 0;

  constructor(
    private readonly limit: number,
    private readonly minIntervalMs: number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    else this.active++;
    try {
      if (this.minIntervalMs > 0) {
        const now = Date.now();
        const at = Math.max(now, this.nextStart);
        this.nextStart = at + this.minIntervalMs;
        if (at > now) await this.sleep(at - now);
      }
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next(); // hand the slot over; `active` is unchanged
      else this.active--;
    }
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

function retryAfterMs(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const t = Date.parse(h);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** fetch with `redirect: 'error'` rejects a 3xx with a TypeError whose cause names the redirect (undici). */
function isRedirectError(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 3; x = (x as Error & { cause?: unknown }).cause, i++) {
    if (/redirect/i.test(x.message)) return true;
  }
  return false;
}

export class HttpClient {
  private readonly gates = new Map<string, HostGate>();
  private readonly o: Required<Omit<HttpOptions, 'hostPolicies'>> & { hostPolicies: Readonly<Record<string, HostPolicy>> };

  constructor(opts: HttpOptions) {
    this.o = {
      allowedHosts: opts.allowedHosts,
      concurrency: opts.concurrency ?? 2,
      hostPolicies: { ...DEFAULT_HOST_POLICIES, ...(opts.hostPolicies ?? {}) },
      maxRetries: opts.maxRetries ?? 4,
      baseDelayMs: opts.baseDelayMs ?? 1000,
      maxDelayMs: opts.maxDelayMs ?? 30_000,
      timeoutMs: opts.timeoutMs ?? 120_000,
      retryOnTimeout: opts.retryOnTimeout ?? false,
      userAgent: opts.userAgent ?? 'TogoBridge',
      fetchImpl: opts.fetchImpl ?? fetch,
      sleep: opts.sleep ?? defaultSleep,
    };
  }

  private gate(host: string): HostGate {
    let g = this.gates.get(host);
    if (!g) {
      const p = this.o.hostPolicies[host] ?? {};
      g = new HostGate(p.concurrency ?? this.o.concurrency, p.minIntervalMs ?? 0, this.o.sleep);
      this.gates.set(host, g);
    }
    return g;
  }

  private backoff(attempt: number, retryAfter: number | undefined): number {
    if (retryAfter !== undefined) return Math.min(retryAfter, this.o.maxDelayMs);
    const exp = this.o.baseDelayMs * 2 ** attempt;
    return Math.min(exp / 2 + Math.random() * (exp / 2), this.o.maxDelayMs);
  }

  /** One request with retries. Throws FetchError; resolves only on 2xx. */
  async request(req: HttpRequest): Promise<HttpResponse> {
    const u = checkDestination(req.url, this.o.allowedHosts);
    const gate = this.gate(u.hostname);
    const timeoutMs = req.timeoutMs ?? this.o.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      const attempts = attempt + 1;
      let retryAfter: number | undefined;
      let err: FetchError;
      try {
        const res = await gate.run(async () => {
          const r = await this.o.fetchImpl(u, {
            method: req.method,
            headers: { 'User-Agent': this.o.userAgent, ...(req.headers ?? {}) },
            ...(req.body !== undefined ? { body: req.body } : {}),
            redirect: 'error', // a redirect could leave the allowed hosts
            signal: AbortSignal.timeout(timeoutMs),
          });
          return { status: r.status, retryAfter: r.headers.get('retry-after'), body: await r.text() };
        });
        if (res.status >= 200 && res.status < 300) return { status: res.status, body: res.body, attempts };
        err = new FetchError('http', `HTTP ${res.status}`, res.status, attempts);
        if (!RETRY_STATUS.has(res.status)) throw err;
        retryAfter = retryAfterMs(res.retryAfter);
      } catch (e) {
        if (e instanceof FetchError) {
          if (e.kind !== 'http' || !RETRY_STATUS.has(e.status ?? 0)) throw e;
          err = e;
        } else {
          const name = (e as Error).name;
          if (name === 'TimeoutError' || name === 'AbortError') {
            err = new FetchError('timeout', `timed out after ${timeoutMs} ms`, undefined, attempts);
            if (!this.o.retryOnTimeout) throw err;
          } else if (isRedirectError(e)) {
            throw new FetchError('redirect', 'redirect not followed', undefined, attempts);
          } else {
            err = new FetchError('network', (e as Error).message, undefined, attempts);
          }
        }
      }
      if (attempt >= this.o.maxRetries) throw err;
      await this.o.sleep(this.backoff(attempt, retryAfter));
    }
  }

  /** SPARQL SELECT over POST (form-encoded), parsed as SPARQL JSON results. */
  async sparqlSelect(endpoint: string, query: string, timeoutMs?: number): Promise<SparqlResult> {
    const res = await this.request({
      method: 'POST',
      url: endpoint,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json' },
      body: new URLSearchParams({ query }).toString(),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    let json: unknown;
    try {
      json = JSON.parse(res.body);
    } catch {
      throw new FetchError('parse', 'response is not JSON', res.status, res.attempts);
    }
    const bindings = (json as { results?: { bindings?: unknown } }).results?.bindings;
    if (!Array.isArray(bindings)) throw new FetchError('parse', 'no results.bindings in response', res.status, res.attempts);
    const rows = bindings.map((b) => {
      const row: Record<string, string> = {};
      for (const [k, v] of Object.entries(b as Record<string, { value?: unknown }>)) {
        if (typeof v?.value === 'string') row[k] = v.value;
      }
      return row;
    });
    return { rows, status: res.status, attempts: res.attempts };
  }

  /** GET (or POST with a JSON body) returning parsed JSON. */
  async json(url: string, init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {}): Promise<{ data: unknown; status: number; attempts: number }> {
    const res = await this.request({
      method: init.method ?? 'GET',
      url,
      headers: { Accept: 'application/json', ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
    });
    try {
      return { data: JSON.parse(res.body), status: res.status, attempts: res.attempts };
    } catch {
      throw new FetchError('parse', 'response is not JSON', res.status, res.attempts);
    }
  }
}

export interface SparqlResult {
  /** One record per solution: variable → lexical value (unbound variables omitted). */
  rows: Array<Record<string, string>>;
  status: number;
  attempts: number;
}
