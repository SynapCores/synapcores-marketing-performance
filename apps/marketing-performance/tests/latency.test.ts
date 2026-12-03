import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SwrCache } from '../src/lib/swr-cache';
import { guardedTruncation, truncationGuardSql, truncationSql } from '../src/lib/visitor/retention';
import { describeTenantFilter, tenantFilterMode, tenantMatch } from '../src/lib/visitor/tenant-filter';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  installRequestTiming,
  newStats,
  noteStatement,
  routeLabel,
  SERVER_TIMING_ROUTES,
  serverTimingValue,
  shouldLog,
  timingLine,
  withRequestStats,
  SQL_OBSERVER,
} from '../src/lib/request-timing';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}
const tick = () => new Promise((r) => setImmediate(r));
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

// ── SwrCache ────────────────────────────────────────────────────────────────
test('swr: first get loads; fresh hits do not reload', async () => {
  const c = clock();
  const cache = new SwrCache<string, number>({ freshMs: 30_000, maxStaleMs: 300_000, now: c.now });
  let loads = 0;
  const load = async () => ++loads;
  assert.equal(await cache.get('t', load), 1);
  c.advance(29_999);
  assert.equal(await cache.get('t', load), 1);
  assert.equal(loads, 1);
});

test('swr: concurrent first gets share one load; a failed load is not cached', async () => {
  const cache = new SwrCache<string, number>({ freshMs: 30_000, maxStaleMs: 300_000 });
  const d = deferred<number>();
  let loads = 0;
  const load = () => {
    loads++;
    return d.promise;
  };
  const a = cache.get('t', load);
  const b = cache.get('t', load);
  d.reject(new Error('engine down'));
  await assert.rejects(a, /engine down/);
  await assert.rejects(b, /engine down/);
  assert.equal(loads, 1);
  assert.equal(await cache.get('t', async () => 7), 7);
});

test('swr: stale value is served at once and refreshed once in the background', async () => {
  const c = clock();
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: c.now });
  await cache.get('t', async () => 'v1');
  c.advance(31_000);
  const d = deferred<string>();
  let refreshes = 0;
  const slow = () => {
    refreshes++;
    return d.promise;
  };
  assert.equal(await cache.get('t', slow), 'v1'); // stale, no wait
  assert.equal(await cache.get('t', slow), 'v1'); // still stale, refresh already running
  assert.equal(refreshes, 1);
  d.resolve('v2');
  await tick();
  assert.equal(await cache.get('t', slow), 'v2'); // fresh again
  assert.equal(refreshes, 1);
  assert.deepEqual(
    { ...cache.stats(), fresh: undefined },
    { fresh: undefined, stale: 2, loads: 1, refreshes: 1, refreshErrors: 0 },
  );
});

test('swr: failed background refresh keeps the old value and is retried by the next caller', async () => {
  const c = clock();
  const errors: unknown[] = [];
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: c.now, onRefreshError: (e) => errors.push(e) });
  await cache.get('t', async () => 'v1');
  c.advance(60_000);
  assert.equal(await cache.get('t', async () => { throw new Error('boom'); }), 'v1');
  await tick();
  assert.equal(errors.length, 1);
  assert.equal(await cache.get('t', async () => 'v2'), 'v1'); // retry started, old value served
  await tick();
  assert.equal(await cache.get('t', async () => 'v3'), 'v2');
});

test('swr: a value older than maxStaleMs is not served; callers wait for the load', async () => {
  const c = clock();
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: c.now });
  await cache.get('t', async () => 'old');
  c.advance(300_000);
  assert.equal(await cache.get('t', async () => 'new'), 'new');
});

test('swr: once past maxStaleMs, callers wait for the refresh already in flight (the old value is never served)', async () => {
  const c = clock();
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: c.now });
  await cache.get('t', async () => 'old');
  c.advance(60_000);
  const d = deferred<string>();
  let loads = 0;
  assert.equal(await cache.get('t', () => { loads++; return d.promise; }), 'old'); // stale: served, refresh starts
  c.advance(300_000); // now too old to serve while that refresh is still running
  let settled: string | null = null;
  const waiting = cache.get('t', async () => { loads++; return 'other'; }).then((v) => (settled = v));
  await tick();
  assert.equal(settled, null); // not served the old value
  d.resolve('new');
  await waiting;
  assert.equal(settled, 'new');
  assert.equal(loads, 1); // joined the in-flight refresh, no second load
});

test('swr: maxStaleMs equal to freshMs behaves like a plain TTL cache (stale serving off)', async () => {
  const c = clock();
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 0, now: c.now });
  assert.equal(cache.maxStaleMs, 30_000);
  await cache.get('t', async () => 'a');
  c.advance(30_000);
  assert.equal(await cache.get('t', async () => 'b'), 'b');
});

test('swr: invalidate drops the entry; an in-flight load still answers but is not kept', async () => {
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000 });
  const d = deferred<string>();
  const p = cache.get('t', () => d.promise);
  cache.invalidate('t');
  d.resolve('late');
  assert.equal(await p, 'late');
  assert.equal(await cache.get('t', async () => 'fresh'), 'fresh');
  cache.invalidate();
  assert.equal(await cache.get('t', async () => 'again'), 'again');
});

test('swr: refreshDelayMs defers the background refresh (still single flight); foreground loads are not delayed', async () => {
  const c = clock();
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, refreshDelayMs: 40, now: c.now });
  let calls = 0;
  const t0 = Date.now();
  assert.equal(await cache.get('t', async () => { calls++; return 'v1'; }), 'v1'); // first load: immediate
  assert.ok(Date.now() - t0 < 30);
  c.advance(31_000);
  const refresh = async () => { calls++; return 'v2'; };
  assert.equal(await cache.get('t', refresh), 'v1');
  assert.equal(await cache.get('t', refresh), 'v1');
  assert.equal(calls, 1); // scheduled, not started yet
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, 2); // started once after the delay
  assert.equal(await cache.get('t', refresh), 'v2');
});

test('swr: keys are independent', async () => {
  const cache = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000 });
  assert.equal(await cache.get('a', async () => 'A'), 'A');
  assert.equal(await cache.get('b', async () => 'B'), 'B');
  assert.equal(await cache.get('a', async () => 'X'), 'A');
});

// ── retention sweep guard ───────────────────────────────────────────────────
test('sweep guard: same WHERE as the UPDATE, LIMIT 1, cutoff validated', () => {
  const cut = '2026-08-17 00:00:00';
  assert.equal(truncationGuardSql(cut), "SELECT event_id FROM pm_events WHERE received_at < '2026-08-17 00:00:00' AND ip_truncated = FALSE LIMIT 1");
  assert.equal(truncationSql(cut).split(' WHERE ')[1], (truncationGuardSql(cut).split(' WHERE ')[1] ?? '').replace(' LIMIT 1', ''));
  assert.throws(() => truncationGuardSql("x' OR 1=1 --"));
});

test('sweep guard: nothing to truncate -> no UPDATE, no cache flush', async () => {
  const ran: string[] = [];
  let flushed = 0;
  const r = await guardedTruncation(async (s) => {
    ran.push(s);
    return { rows: [] };
  }, '2026-08-17 00:00:00', () => flushed++);
  assert.deepEqual(r, { updated: 0, skipped: true });
  assert.equal(ran.length, 1);
  assert.match(ran[0]!, /^SELECT event_id FROM pm_events/);
  assert.equal(flushed, 0);
});

test('sweep guard: a pending row -> the UPDATE runs, its count is returned and caches are flushed', async () => {
  const ran: string[] = [];
  let flushed = 0;
  const r = await guardedTruncation(async (s) => {
    ran.push(s);
    return s.startsWith('SELECT') ? { rows: [{ event_id: 'e1' }] } : { rows: [{ count: 42 }] };
  }, '2026-08-17 00:00:00', () => flushed++);
  assert.deepEqual(r, { updated: 42, skipped: false });
  assert.equal(ran.length, 2);
  assert.match(ran[1]!, /^UPDATE pm_events SET ip = ip_prefix, ip_truncated = TRUE WHERE received_at < '2026-08-17 00:00:00' AND ip_truncated = FALSE$/);
  assert.equal(flushed, 1);
});

test('sweep guard: a failed UPDATE still flushes caches and rethrows; a failed guard runs nothing else', async () => {
  let flushed = 0;
  await assert.rejects(
    guardedTruncation(async (s) => {
      if (s.startsWith('SELECT')) return { rows: [{ event_id: 'e1' }] };
      throw new Error('update failed');
    }, '2026-08-17 00:00:00', () => flushed++),
    /update failed/,
  );
  assert.equal(flushed, 1);
  const ran: string[] = [];
  await assert.rejects(
    guardedTruncation(async (s) => {
      ran.push(s);
      throw new Error('engine down');
    }, '2026-08-17 00:00:00', () => flushed++),
    /engine down/,
  );
  assert.equal(ran.length, 1);
  assert.equal(flushed, 1);
});

test('sweep guard: rowCount fallback when the engine returns no count row', async () => {
  const r = await guardedTruncation(async (s) => (s.startsWith('SELECT') ? { rows: [{ event_id: 'e' }] } : { rows: [], rowCount: 3 }), '2026-08-17 00:00:00');
  assert.deepEqual(r, { updated: 3, skipped: false });
});

// ── request timing ──────────────────────────────────────────────────────────
test('routeLabel: route patterns only, never ids, tokens or query strings', () => {
  assert.equal(routeLabel('/visitors?kind=bot&site=x'), '/visitors');
  assert.equal(routeLabel('/visitors/pv-02243-fe3ef57e'), '/visitors/[id]');
  assert.equal(routeLabel('/visitors/abc%20def/'), '/visitors/[id]');
  assert.equal(routeLabel('/tables/recipe_pm_click_events'), '/tables/[table]');
  assert.equal(routeLabel('/reset-password/SECRET-TOKEN'), '/reset-password/[token]');
  assert.equal(routeLabel('/accept-invite/tok'), '/accept-invite/[token]');
  assert.equal(routeLabel('/api/auth/callback/credentials?x=1'), '/api/auth/[...nextauth]');
  assert.equal(routeLabel('/api/v1/ingest/shopify'), '/api/v1/ingest/[source]');
  assert.equal(routeLabel('/login/verify?token=abc'), '/login/verify');
  assert.equal(routeLabel('/dashboard'), '/dashboard');
  assert.equal(routeLabel('/'), '/');
  assert.equal(routeLabel('/wp-admin/user@example.com'), '/[other]');
  assert.equal(routeLabel('/_next/static/chunks/a.js'), null);
  assert.equal(routeLabel('/favicon.ico'), null);
  assert.equal(routeLabel('/track.js'), null);
});

test('timing strings: header and journal line carry counts and durations only', () => {
  const s = newStats(0);
  s.n = 6;
  s.ms = 1234.04;
  s.max = 650.4;
  assert.equal(serverTimingValue(s, 812.34), 'app;dur=812.3, db;dur=1234;desc="6 statements"');
  assert.equal(timingLine('GET', '/visitors', '', 200, 812.3, s), '[timing] GET /visitors 200 812ms db=6x/1234ms max=650ms');
  s.errors = 1;
  assert.equal(timingLine('POST', '/visitors', 'action', 500, 10, s), '[timing] POST /visitors action 500 10ms db=6x/1234ms max=650ms errors=1');
  const one = newStats(0);
  one.n = 1;
  assert.match(serverTimingValue(one, 1), /desc="1 statement"$/);
});

test('SERVER_TIMING_ROUTES: signed-in pages only', () => {
  for (const r of ['/login', '/forgot-password', '/register', '/api/auth/[...nextauth]', '/api/v1/collect', '/[other]', '/', '/reset-password/[token]', '/accept-invite/[token]', '/onboard', '/login/magic', '/login/verify']) {
    assert.equal(SERVER_TIMING_ROUTES.has(r), false, r);
  }
  for (const r of ['/dashboard', '/visitors', '/visitors/[id]', '/installs', '/utm-campaigns', '/tables/[table]']) assert.equal(SERVER_TIMING_ROUTES.has(r), true, r);
});

test('shouldLog: beacons and non-app paths only when slow or failing; everything else always', () => {
  assert.equal(shouldLog('/visitors', 200, 5, {}), true);
  assert.equal(shouldLog('/[other]', 404, 5, {}), false);
  assert.equal(shouldLog('/[other]', 200, 1500, {}), true);
  assert.equal(shouldLog('/api/v1/collect', 200, 30, {}), false);
  assert.equal(shouldLog('/api/v1/collect', 200, 1000, {}), true);
  assert.equal(shouldLog('/api/v1/collect', 503, 3, {}), true);
  assert.equal(shouldLog('/api/v1/collect', 200, 300, { REQUEST_TIMING_COLLECT_LOG_MS: '250' }), true);
});

test('noteStatement: counts only inside a request scope', async () => {
  noteStatement(5, true); // outside any request: ignored, no throw
  const s = newStats(0);
  await withRequestStats(s, async () => {
    noteStatement(10, true);
    await tick();
    noteStatement(30, false);
  });
  assert.deepEqual({ n: s.n, ms: s.ms, max: s.max, errors: s.errors }, { n: 2, ms: 40, max: 30, errors: 1 });
});

test('installRequestTiming: Server-Timing header + one journal line per request; static assets untouched', async () => {
  // A private prototype so the real http.Server is not patched by this test.
  class FakeServerBase extends http.Server {}
  const proto = FakeServerBase.prototype as unknown as { emit: (...a: unknown[]) => boolean };
  const lines: string[] = [];
  assert.equal(installRequestTiming({ env: {}, log: (l) => lines.push(l), serverProto: proto }), true);
  assert.equal(installRequestTiming({ env: {}, log: (l) => lines.push(l), serverProto: proto }), false); // once per process
  const observer = (globalThis as unknown as Record<symbol, unknown>)[SQL_OBSERVER] as (ms: number, ok: boolean) => void;
  assert.equal(typeof observer, 'function');
  const server = new FakeServerBase(async (req, res) => {
    if (req.url?.startsWith('/visitors')) {
      await tick();
      observer(12, true);
      await tick();
      observer(8, true);
    }
    res.setHeader('content-type', 'text/plain');
    res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const get = (path: string) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      }).on('error', reject);
    });
  const a = await get('/visitors/pv-123?x=1');
  const b = await get('/_next/static/x.js');
  const loggedOut = await Promise.all(['/forgot-password', '/login', '/login/magic', '/register', '/api/auth/session', '/api/v1/collect', '/reset-password/tok'].map((p) => get(p)));
  const other = await get('/wp-login.php');
  await new Promise((r) => setTimeout(r, 20));
  server.close();
  assert.match(String(a.headers['server-timing']), /^app;dur=[\d.]+, db;dur=20;desc="2 statements"$/);
  assert.equal(b.headers['server-timing'], undefined);
  for (const r of loggedOut) assert.equal(r.headers['server-timing'], undefined); // no account-existence oracle
  assert.equal(other.headers['server-timing'], undefined);
  // journal: the app page, the 6 logged-out pages/APIs (fast beacons and fast /[other] are not logged)
  assert.equal(lines.length, 7);
  assert.match(lines[0]!, /^\[timing\] GET \/visitors\/\[id\] 200 \d+ms db=2x\/20ms max=12ms$/);
  assert.ok(lines.some((l) => l.startsWith('[timing] GET /forgot-password 200')));
  assert.ok(!lines.some((l) => l.includes('/api/v1/collect') || l.includes('/[other]')));
  assert.doesNotMatch(lines[0]!, /pv-123|\?x=1/);
});

test('installRequestTiming: REQUEST_TIMING=off installs nothing', () => {
  class Other extends http.Server {}
  const proto = Other.prototype as unknown as { emit: (...a: unknown[]) => boolean };
  const before = proto.emit;
  assert.equal(installRequestTiming({ env: { REQUEST_TIMING: 'off' }, serverProto: proto }), false);
  assert.equal(proto.emit, before);
});

// ── tenant predicate ────────────────────────────────────────────────────────
test('tenantMatch: scan form by default (not index-mappable), plain form on request', () => {
  assert.equal(tenantMatch(1, 'scan'), "COALESCE(tenant_id, '') = $1");
  assert.equal(tenantMatch(3, 'plain'), 'tenant_id = $3');
  assert.equal(tenantFilterMode({}), 'scan');
  assert.equal(tenantFilterMode({ PM_TENANT_FILTER: ' Plain ' }), 'plain');
  assert.equal(tenantFilterMode({ PM_TENANT_FILTER: 'index' }), 'scan');
  assert.throws(() => tenantMatch(0, 'scan'));
  assert.throws(() => tenantMatch(1.5, 'scan'));
});

test('tenantMatch: concat spelling, boot description', () => {
  assert.equal(tenantMatch(2, 'concat'), "tenant_id || '' = $2");
  assert.equal(tenantFilterMode({ PM_TENANT_FILTER: 'concat' }), 'concat');
  assert.equal(describeTenantFilter('scan'), "[pm-events] tenant filter: scan (COALESCE(tenant_id, '') = $1); PM_TENANT_FILTER=plain|concat switches it");
  // Row equivalence of the forms is a property of the engine, proven on the real engine with two tenants
  // (reports/mktperf-latency-2026-11-30, section 2.1), not re-implemented here.
});

// ── wiring (source text): readers keep the scan form, the sweep keeps its guard ──
const SRC = path.resolve(__dirname, '../../src/lib');
const src = (f: string) => readFileSync(path.join(SRC, f), 'utf8');

test('wiring: no pm_events read uses a bare tenant_id = $n; every tenant-filtered pm_events read goes through tenantMatch', () => {
  for (const f of ['event-store.ts', 'installs-store.ts']) {
    const text = src(f);
    // statements are template literals; split on backticks and look at each SQL string
    const sqls = text.split('`').filter((x, i) => i % 2 === 1 && /\bpm_events\b/.test(x) && /^\s*(SELECT|WITH)\b/i.test(x));
    for (const q of sqls) {
      assert.doesNotMatch(q, /\btenant_id\s*=\s*\$\d/, `${f}: bare tenant predicate in: ${q.slice(0, 80)}`);
    }
    assert.ok(sqls.length > 0, `${f}: found the pm_events reads`);
  }
  const es = src('event-store.ts');
  assert.match(es, /const parts = \[tenantMatch\(1\)\]/); // whereClause (listVisitors)
  assert.match(es, /let where = tenantMatch\(1\)/); // kindCounts
  assert.ok((es.match(/\$\{tenantMatch\(1\)\}/g) ?? []).length >= 13);
  assert.ok((src('installs-store.ts').match(/\$\{tenantMatch\(1\)\}/g) ?? []).length === 3);
});

test('wiring: truncateExpiredIps runs the guarded sweep, never the bare UPDATE', () => {
  const es = src('event-store.ts');
  const body = es.slice(es.indexOf('export async function truncateExpiredIps'), es.indexOf('// ── reads'));
  assert.match(body, /guardedTruncation\(/);
  assert.doesNotMatch(body, /truncationSql\(/);
  assert.doesNotMatch(es, /import \{[^}]*\btruncationSql\b[^}]*\} from '\.\/visitor\/retention'/);
});
