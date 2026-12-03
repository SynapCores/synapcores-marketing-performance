/**
 * Lightweight request timing: one journal line per page/API request and a
 * `Server-Timing` response header, with the number of engine statements the
 * request ran and the time spent in them.
 *
 *   [timing] GET /visitors 200 812ms db=6x/1234ms max=650ms
 *   Server-Timing: app;dur=812.3, db;dur=1234.0;desc="6 statements"
 *
 * Privacy: only the route PATTERN is logged (/visitors/[id], never the id), no
 * query string, no SQL, no values, no IPs. Paths that aren't app routes are
 * logged as /[other] (only when slow or failing, so scanners don't fill the
 * journal). Static assets are skipped.
 *
 * The Server-Timing header is sent ONLY on the signed-in app pages
 * (SERVER_TIMING_ROUTES). Logged-out routes (login, forgot-password, register,
 * auth API, beacons) never get it: a server action there can run a different
 * number of statements depending on whether an email has an account, and the
 * header would turn that into an account-existence oracle.
 *
 * How: installRequestTiming() (called once from instrumentation.ts) wraps the
 * Node HTTP server's 'request' event so each request runs inside an
 * AsyncLocalStorage scope, and registers an observer the framework's engine
 * client calls after every statement (packages/app-framework db/client.ts,
 * Symbol.for('synapcores.framework.sql-observer')). Statements started outside
 * a request (timers, background jobs) are not counted. The header is added just
 * before the response head is written, so it carries the statements that ran
 * up to then (for our pages that is the whole render: they don't stream).
 *
 * Every hook is wrapped so a failure here can never break a request.
 * Env: REQUEST_TIMING=off disables it; REQUEST_TIMING_COLLECT_LOG_MS (default
 * 1000): beacons (/api/v1/collect) are logged only when at least this slow or
 * failing, so the journal isn't one line per visitor event.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { Server, type IncomingMessage, type ServerResponse } from 'node:http';

export interface RequestStats {
  t0: number;
  /** Engine statements completed in this request. */
  n: number;
  /** Summed statement time (statements can overlap, so this can exceed the request time). */
  ms: number;
  /** Slowest single statement. */
  max: number;
  errors: number;
}

interface TimingGlobal {
  als: AsyncLocalStorage<RequestStats>;
  installed: boolean;
}

const KEY = Symbol.for('synapcores.marketing-performance.request-timing');
export const SQL_OBSERVER = Symbol.for('synapcores.framework.sql-observer');

function state(): TimingGlobal {
  const g = globalThis as unknown as Record<symbol, TimingGlobal | undefined>;
  let s = g[KEY];
  if (!s) {
    s = { als: new AsyncLocalStorage<RequestStats>(), installed: false };
    g[KEY] = s;
  }
  return s;
}

export function newStats(now = performance.now()): RequestStats {
  return { t0: now, n: 0, ms: 0, max: 0, errors: 0 };
}

/** Record one finished engine statement against the current request, if any. */
export function noteStatement(ms: number, ok: boolean): void {
  const s = state().als.getStore();
  if (!s || !Number.isFinite(ms)) return;
  s.n++;
  s.ms += ms;
  if (ms > s.max) s.max = ms;
  if (!ok) s.errors++;
}

/** Run fn inside a request scope (tests, and the server hook below). */
export function withRequestStats<T>(stats: RequestStats, fn: () => T): T {
  return state().als.run(stats, fn);
}

const STATIC_ROUTES = new Set([
  '/', '/dashboard', '/visitors', '/installs', '/utm-campaigns', '/utm-campaigns/builder', '/ingest', '/campaigns', '/attribution',
  '/creative', '/recommendations', '/tables', '/team', '/audit', '/settings', '/settings/pixels', '/settings/api-keys',
  '/settings/mcp-tokens', '/settings/profile', '/settings/workspace', '/login', '/login/magic', '/login/verify', '/register',
  '/forgot-password', '/onboard', '/api/v1/collect',
]);
/** Signed-in app pages: the only responses that carry the Server-Timing header. */
export const SERVER_TIMING_ROUTES: ReadonlySet<string> = new Set([
  '/dashboard', '/visitors', '/visitors/[id]', '/installs', '/utm-campaigns', '/utm-campaigns/builder', '/ingest', '/campaigns',
  '/attribution', '/creative', '/recommendations', '/tables', '/tables/[table]', '/team', '/audit', '/settings', '/settings/pixels',
  '/settings/api-keys', '/settings/mcp-tokens', '/settings/profile', '/settings/workspace',
]);

const DYNAMIC_ROUTES: Array<[RegExp, string]> = [
  [/^\/visitors\/[^/]+$/, '/visitors/[id]'],
  [/^\/tables\/[^/]+$/, '/tables/[table]'],
  [/^\/reset-password\/[^/]+$/, '/reset-password/[token]'],
  [/^\/accept-invite\/[^/]+$/, '/accept-invite/[token]'],
  [/^\/api\/auth(\/.*)?$/, '/api/auth/[...nextauth]'],
  [/^\/api\/v1\/ingest\/[^/]+$/, '/api/v1/ingest/[source]'],
];
const SKIP = /^\/(?:_next\/|__nextjs|favicon\.ico$|robots\.txt$|sitemap\.xml$|track\.js$|.*\.(?:png|jpe?g|gif|svg|ico|webp|css|js|map|txt|woff2?)$)/i;

/**
 * The route pattern to log for a request path, or null to skip it (static
 * assets). Never returns ids, tokens or free-form path segments.
 */
export function routeLabel(rawUrl: string | undefined): string | null {
  let path: string;
  try {
    path = new URL(rawUrl ?? '/', 'http://x').pathname;
  } catch {
    return '/[other]';
  }
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (SKIP.test(path)) return null;
  if (STATIC_ROUTES.has(path)) return path;
  for (const [re, label] of DYNAMIC_ROUTES) if (re.test(path)) return label;
  return '/[other]';
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function serverTimingValue(stats: RequestStats, totalMs: number): string {
  return `app;dur=${r1(totalMs)}, db;dur=${r1(stats.ms)};desc="${stats.n} statement${stats.n === 1 ? '' : 's'}"`;
}

export function timingLine(method: string, route: string, kind: string, status: number, totalMs: number, stats: RequestStats): string {
  const k = kind ? ` ${kind}` : '';
  return `[timing] ${method} ${route}${k} ${status} ${Math.round(totalMs)}ms db=${stats.n}x/${Math.round(stats.ms)}ms max=${Math.round(stats.max)}ms${stats.errors ? ` errors=${stats.errors}` : ''}`;
}

/** Should this finished request be logged? Beacons and non-app paths only when slow or failing. */
export function shouldLog(route: string, status: number, totalMs: number, env: Record<string, string | undefined> = process.env): boolean {
  if (route === '/api/v1/collect' || route === '/[other]') {
    const n = Number(env.REQUEST_TIMING_COLLECT_LOG_MS);
    const min = Number.isFinite(n) && n >= 0 ? n : 1000;
    return status >= 500 || totalMs >= min;
  }
  return true;
}

function requestKind(req: IncomingMessage): string {
  const h = req.headers;
  if (h['next-action']) return 'action';
  if (h['next-router-prefetch'] === '1') return 'prefetch';
  if (h['rsc'] === '1') return 'rsc';
  return '';
}

export interface InstallOptions {
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  /** The http.Server prototype to patch (tests pass their own module's). */
  serverProto?: { emit: (...args: unknown[]) => boolean };
}

/** Install once per process. Returns false when disabled or already installed. */
export function installRequestTiming(opts: InstallOptions = {}): boolean {
  const env = opts.env ?? process.env;
  if (String(env.REQUEST_TIMING ?? '').toLowerCase() === 'off') return false;
  const st = state();
  if (st.installed) return false;
  const proto = opts.serverProto ?? (Server.prototype as unknown as { emit: (...args: unknown[]) => boolean });
  const log = opts.log ?? ((line: string) => console.log(line));
  const g = globalThis as unknown as Record<symbol, unknown>;
  g[SQL_OBSERVER] = noteStatement;

  const origEmit = proto.emit;
  proto.emit = function patchedEmit(this: unknown, event: unknown, ...args: unknown[]): boolean {
    if (event !== 'request') return origEmit.call(this, event, ...args);
    let stats: RequestStats | null = null;
    let route: string | null = null;
    try {
      const req = args[0] as IncomingMessage;
      const res = args[1] as ServerResponse;
      route = routeLabel(req.url);
      if (route) {
        const s = newStats();
        stats = s;
        const method = String(req.method ?? 'GET');
        const kind = requestKind(req);
        if (SERVER_TIMING_ROUTES.has(route)) {
          const origWriteHead = res.writeHead;
          res.writeHead = function patchedWriteHead(this: ServerResponse, ...a: unknown[]) {
            try {
              if (!this.headersSent && !this.getHeader('server-timing')) this.setHeader('Server-Timing', serverTimingValue(s, performance.now() - s.t0));
            } catch {
              /* never break the response */
            }
            return (origWriteHead as (...x: unknown[]) => ServerResponse).apply(this, a);
          } as typeof res.writeHead;
        }
        const r = route;
        // 'close' also fires when the client gives up (a user leaving a slow page,
        // a cancelled router fetch): those are logged as "aborted".
        res.once('close', () => {
          try {
            const total = performance.now() - s.t0;
            const k = res.writableFinished ? kind : kind ? `${kind} aborted` : 'aborted';
            if (shouldLog(r, res.statusCode, total, env) || !res.writableFinished) log(timingLine(method, r, k, res.statusCode, total, s));
          } catch {
            /* ignore */
          }
        });
      }
    } catch {
      stats = null;
    }
    if (!stats) return origEmit.call(this, event, ...args);
    return state().als.run(stats, () => origEmit.call(this, event, ...args));
  };
  st.installed = true;
  return true;
}
