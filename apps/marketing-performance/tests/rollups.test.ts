import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  BUCKET_S, FULL_END, ROLLUP_DDL, ROLLUP_TABLES, READ_BREAKDOWN_BOTS, READ_BREAKDOWN_VISITORS, READ_FUNNEL,
  FOLD_LIMIT, ROLLUP_COLUMNS, bucketForSince, canUseRollups, chunks, detectStatement, epochOf, floorBucket, foldSelect, insertStatements, isBudgetError,
  contextWarmPolicy, metaFromRow, metaInsert, metaPrune, shouldPrimeContext,
  orphanDeletes, planRun, requestRollupRebuild, rollupSettings, supersededDeletes, takeRollupRebuild, touchedRange, tsOf, visible,
  type RollupMeta,
} from '../src/lib/rollups/plan';
import { SwrCache } from '../src/lib/swr-cache';
import { isDirectLoopback } from '../src/lib/rollups/direct';
import { reduceBreakdown } from '../src/lib/visitor/breakdown';
import { FUNNEL_EVENT_TYPES, humanFunnel } from '../src/lib/visitor/funnel';

const APP = path.resolve(__dirname, '../..');
const src = (f: string) => readFileSync(path.join(APP, f), 'utf8');

// ── time / buckets ──────────────────────────────────────────────────────────
test('tsOf / epochOf round-trip in UTC, the pm_events timestamp format', () => {
  assert.equal(tsOf(1793545725), '2026-11-01 15:08:45');
  assert.equal(epochOf('2026-11-01 15:08:45'), 1793545725);
  assert.equal(epochOf('2026-11-01 15:08:45.999'), 1793545725);
  assert.equal(epochOf('2026-11-01T15:08:45Z'), 1793545725);
  assert.ok(Number.isNaN(epochOf('nope')));
  assert.ok(Number.isNaN(epochOf(null)));
});

test('bucketForSince: only 5-minute edges map onto buckets (exactness of occurred_at >= since)', () => {
  assert.equal(bucketForSince('2026-11-01 15:05:00'), epochOf('2026-11-01 15:05:00'));
  assert.equal(bucketForSince('2026-11-01 15:05:00.000'), epochOf('2026-11-01 15:05:00'));
  assert.equal(bucketForSince('2026-11-01 15:05:01'), null);
  assert.equal(bucketForSince('2026-11-01 15:06:00'), null);
  assert.equal(bucketForSince('2026-11-01 15:05:00.250'), null);
  assert.equal(bucketForSince('garbage'), null);
  // An event at t is counted by `occurred_at >= since` iff floor(t) >= since, for every t around the edge.
  const since = epochOf('2026-11-01 15:05:00');
  for (let t = since - 400; t < since + 400; t++) assert.equal(t >= since, floorBucket(t) >= since, `t=${t}`);
});

test('windowStart-shaped values are always bucket edges', () => {
  const step = 5 * 60_000;
  for (const now of [Date.UTC(2026, 11, 1, 12, 3, 7, 123), Date.UTC(2026, 0, 1), Date.UTC(2026, 5, 30, 23, 59, 59, 999)]) {
    const ws = new Date(Math.floor((now - 30 * 86400_000) / step) * step).toISOString().slice(0, 19).replace('T', ' ');
    assert.notEqual(bucketForSince(ws), null);
  }
});

// ── SQL shape and safety ────────────────────────────────────────────────────
test('fold SELECTs: read-only aggregates of pm_events with the LIMIT that triggers a split', () => {
  for (const t of ROLLUP_TABLES) {
    const q = foldSelect(t, 1_793_491_200, 1_793_577_600, '2026-12-01 12:00:00', FUNNEL_EVENT_TYPES);
    assert.match(q, /^SELECT z\.tenant_id AS tenant_id, z\.b AS bucket, /);
    assert.match(q, /FROM pm_events WHERE occurred_at >= '2026-11-01 00:00:00' AND occurred_at < '2026-11-02 00:00:00'/);
    assert.match(q, /\(received_at <= '2026-12-01 12:00:00' OR received_at IS NULL\)/);
    assert.match(q, new RegExp(`LIMIT ${FOLD_LIMIT}$`));
    assert.doesNotMatch(q, /(UPDATE|DELETE|INSERT)/);
    // every rollup column comes back under its own name
    for (const c of ROLLUP_COLUMNS[t]) assert.match(q, new RegExp(` AS ${c}[,\\n]`));
  }
  assert.match(foldSelect('pm_roll_funnel', 0, 300, '2026-12-01 12:00:00', FUNNEL_EVENT_TYPES), /is_bot = FALSE AND event_type IN \(/);
  assert.match(foldSelect('pm_roll_bot', 0, 300, '2026-12-01 12:00:00', FUNNEL_EVENT_TYPES), /AND is_bot = TRUE\)/);
  assert.throws(() => foldSelect('pm_roll_visitor', 0, 300, "2026-12-01 12:00:00' OR 1=1 --", []), /watermark/);
  assert.throws(() => foldSelect('pm_roll_visitor', 0.5, 300, '2026-12-01 12:00:00', []), /b0/);
  assert.throws(() => detectStatement('x', '2026-12-01 12:00:00'), /watermark/);
  assert.throws(() => foldSelect('pm_roll_funnel', 0, 300, '2026-12-01 12:00:00', []), /funnel/);
});

test('insertStatements: byte-packed multi-row INSERTs under the statement cap, values escaped, gen appended', () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    tenant_id: 't', bucket: 1_796_000_100 + i * 300, anonymous_id: `v-${i}-'ünïcødé'`, country: i % 3 ? 'DE' : null, country_name: "Côte d'Ivoire", events: i, any_bot: i % 2,
  }));
  const qs = insertStatements('pm_roll_visitor', rows, 77, 64_000);
  assert.ok(qs.length > 1);
  let n = 0;
  for (const q of qs) {
    assert.ok(Buffer.byteLength(q, 'utf8') <= 64_000);
    assert.match(q, /^INSERT INTO pm_roll_visitor \(tenant_id, bucket, anonymous_id, country, country_name, events, any_bot, gen\) VALUES \(/);
    n += (q.match(/,77\)/g) ?? []).length;
  }
  assert.equal(n, rows.length);
  const first = "('t',1796000100,'v-0-''ünïcødé''',NULL,'Côte d''Ivoire',0,0,77)";
  assert.ok(qs[0]!.includes(first));
  assert.deepEqual(insertStatements('pm_roll_bot', [], 1), []);
  assert.throws(() => insertStatements('pm_roll_bot', [{ tenant_id: 't', bucket: 'x', events: 1 }], 1), /integer/);
  assert.throws(() => insertStatements('pm_roll_bot', [{ tenant_id: 'x'.repeat(70_000), bucket: 0, events: 1 }], 1), /too large/);
});

test('budget errors are recognised (the fold splits the chunk)', () => {
  assert.equal(isBudgetError(new Error('Query operation error: Batch error: Execution error: RowAggregate state and output: resource budget exceeded reserving 1048576 bytes')), true);
  assert.equal(isBudgetError(new Error('Table or collection does not exist')), false);
});

test('rollup DDL and cleanup statements only touch the rollup tables', () => {
  for (const q of [...ROLLUP_DDL, ...orphanDeletes(5), ...supersededDeletes(5, 0, 300)]) {
    assert.doesNotMatch(q, /pm_events/);
    assert.match(q, /pm_roll_/);
  }
  assert.deepEqual(orphanDeletes(7), ROLLUP_TABLES.map((t) => `DELETE FROM ${t} WHERE gen > 7`));
});

test('dashboard reads use the plain tenant predicate on the rollups and the live LIMITs', () => {
  for (const q of [READ_BREAKDOWN_VISITORS, READ_BREAKDOWN_BOTS, READ_FUNNEL]) {
    assert.match(q, /FROM pm_roll_\w+ WHERE tenant_id = \$1 AND bucket >= \$2 AND gen <= \$3 AND \(bucket < \$4 OR bucket >= \$5 OR gen = \$3\)/);
  }
  assert.match(READ_BREAKDOWN_VISITORS, /LIMIT 40000$/);
  assert.match(READ_FUNNEL, /LIMIT 50000$/);
  assert.match(READ_BREAKDOWN_BOTS, /ORDER BY events DESC, bot_name, bot_category, bot_verified LIMIT 10$/);
});

test('meta pruning keeps more than a day of runs (run ids are epoch seconds), and the last full rebuild when they are rarer', () => {
  assert.equal(metaPrune(10_000_000, 3 * 86_400 + 3_600), `DELETE FROM pm_roll_meta WHERE run < ${10_000_000 - 3 * 86_400 - 3_600}`);
  assert.equal(metaPrune(1_796_156_319), `DELETE FROM pm_roll_meta WHERE run < ${1_796_156_319 - 2 * 86_400}`);
  assert.equal(metaPrune(1_796_156_319, 50), `DELETE FROM pm_roll_meta WHERE run < ${1_796_156_319 - 86_400 - 3_600}`);
});

test('meta row round-trip', () => {
  const m: RollupMeta = { run: 1796150000, wm: '2026-12-01 12:00:00', b0: 0, b1: FULL_END, full: true, created: '2026-12-01 12:00:30' };
  assert.match(metaInsert(m, 10, 20), /VALUES \(1796150000, '2026-12-01 12:00:00', 0, 4102444800, 1, '2026-12-01 12:00:30', 10, 20\)/);
  assert.deepEqual(metaFromRow({ run: 1796150000, wm: m.wm, b0: 0, b1: FULL_END, full_rebuild: 1, created: m.created }), m);
  assert.equal(metaFromRow(undefined), null);
  assert.equal(metaFromRow({ run: 'x', wm: 'y', b0: 0, b1: 0 }), null);
});

// ── planning ────────────────────────────────────────────────────────────────
const prevMeta = (over: Partial<RollupMeta> = {}): RollupMeta => ({ run: 1000, wm: tsOf(900), b0: 0, b1: 300, full: false, created: tsOf(930), ...over });

test('planRun: first run, requested and daily full rebuilds; otherwise incremental', () => {
  const base = { nowS: 2_000_000, lagS: 30, lastFullS: 1_990_000, forceFull: false, fullEveryS: 86_400 };
  assert.deepEqual(planRun({ ...base, prev: null }), { run: 2_000_000, wm: tsOf(1_999_970), full: true, reason: 'no rollups yet' });
  assert.equal(planRun({ ...base, prev: prevMeta() }).full, false);
  assert.equal(planRun({ ...base, prev: prevMeta(), forceFull: true }).reason, 'requested');
  assert.equal(planRun({ ...base, prev: prevMeta(), lastFullS: 2_000_000 - 86_400 }).reason, 'daily self-heal');
  assert.equal(planRun({ ...base, prev: prevMeta(), lastFullS: null }).full, true);
});

test('planRun: run ids always increase and the watermark never moves back', () => {
  const p = planRun({ nowS: 500, lagS: 30, prev: prevMeta({ run: 1000, wm: tsOf(900) }), lastFullS: 480, forceFull: false, fullEveryS: 86_400 });
  assert.equal(p.run, 1001);
  assert.equal(p.wm, tsOf(900));
});

test('touchedRange: bucket span of the new events across tenants', () => {
  assert.equal(touchedRange([]), null);
  assert.equal(touchedRange([{ tenant_id: 'a', mn: null, mx: null, n: 0 }]), null);
  const r = touchedRange([
    { tenant_id: 'a', mn: '2026-12-01 10:03:10', mx: '2026-12-01 10:07:00', n: 3 },
    { tenant_id: 'b', mn: '2026-12-01 09:59:59', mx: '2026-12-01 10:00:01', n: 2 },
  ]);
  assert.deepEqual(r, { b0: epochOf('2026-12-01 09:55:00'), b1: epochOf('2026-12-01 10:10:00'), tenants: ['a', 'b'], events: 5 });
  assert.deepEqual(touchedRange([{ tenant_id: 'a', mn: null, mx: null, n: 4 }]), { b0: 0, b1: FULL_END, tenants: ['a'], events: 4 });
});

test('chunks cover [b0, b1) exactly, in week-sized pieces', () => {
  assert.deepEqual(chunks(0, 0), []);
  const c = chunks(300, 300 + 20 * 86_400);
  assert.equal(c[0]![0], 300);
  assert.equal(c.at(-1)![1], 300 + 20 * 86_400);
  for (let i = 1; i < c.length; i++) assert.equal(c[i]![0], c[i - 1]![1]);
  assert.equal(c.length, 3);
});

test('settings and the freshness gate', () => {
  const s = rollupSettings({});
  assert.deepEqual(s, { enabled: true, maxAgeMs: 600_000, lagS: 30, fullEveryS: 86_400 });
  assert.equal(rollupSettings({ DASHBOARD_ROLLUPS: 'off' }).enabled, false);
  assert.equal(rollupSettings({ ROLLUP_MAX_AGE_MS: '5' }).maxAgeMs, 60_000);
  const meta = prevMeta({ created: '2026-12-01 12:00:00' });
  const now = Date.parse('2026-12-01T12:09:00Z');
  assert.equal(canUseRollups(meta, 0, now, s), true);
  assert.equal(canUseRollups(meta, 0, now + 120_000, s), false); // 11 min old → live path
  assert.equal(canUseRollups(meta, null, now, s), false); // window not on a bucket edge
  assert.equal(canUseRollups(null, 0, now, s), false);
  assert.equal(canUseRollups(meta, 0, now, { ...s, enabled: false }), false);
});

test('rebuild requests are taken once', () => {
  assert.equal(takeRollupRebuild(), null);
  requestRollupRebuild('reclassified 3 event(s)');
  assert.equal(takeRollupRebuild(), 'reclassified 3 event(s)');
  assert.equal(takeRollupRebuild(), null);
});

// ── the generation protocol, simulated ──────────────────────────────────────
/**
 * In-memory model of a rollup table and of the refresh's steps. At every step
 * a reader using the latest committed meta row must see each bucket exactly
 * once (no gap, no double count), including after a run that dies between
 * its INSERTs and its commit, or between its commit and its DELETE.
 */
interface SimRow { bucket: number; events: number; gen: number }
type SimMeta = { run: number; b0: number; b1: number };
function readerSum(rows: SimRow[], meta: SimMeta) {
  // The reader predicate, evaluated as SQL would.
  return rows.filter((r) => r.gen <= meta.run && (r.bucket < meta.b0 || r.bucket >= meta.b1 || r.gen === meta.run)).reduce((n, r) => n + r.events, 0);
}
test('generation protocol: readers never see a range half replaced or twice, even with the previous meta row', () => {
  // Source of truth: per-bucket event counts; a refresh folds [b0, b1).
  const truth = new Map<number, number>([[0, 2], [300, 3], [600, 5]]);
  const total = () => [...truth.values()].reduce((a, b) => a + b, 0);
  let rows: SimRow[] = [...truth.entries()].map(([bucket, events]) => ({ bucket, events, gen: 1 }));
  let meta: SimMeta = { run: 1, b0: 0, b1: FULL_END };
  // What a reader that took meta at the previous commit must keep seeing until the next run's commit.
  let prevMeta = meta;
  let prevView = readerSum(rows, meta);
  let cleaned = 0;

  const runCycle = (run: number, b0: number, b1: number, dieAt?: 'cleanup' | 'insert') => {
    const latest = () => readerSum(rows, meta);
    const before = latest();
    // Readers on the latest meta row see nothing change until the commit. (A
    // reader on the row before that one is supported across the commit below;
    // two runs back would mean a read older than the 2-minute interval.)
    const check = (what: string) => assert.equal(latest(), before, `${what}: latest meta unchanged`);
    // 1. cleanup: orphans of a dead run, and the rows the last committed run replaced
    if (cleaned !== meta.run) {
      rows = rows.filter((r) => r.gen <= meta.run);
      rows = rows.filter((r) => !(r.gen < meta.run && r.bucket >= meta.b0 && r.bucket < meta.b1));
      cleaned = meta.run;
    }
    assert.equal(latest(), before, 'cleanup is invisible to the latest meta');
    if (dieAt === 'cleanup') return;
    // 2. INSERT the new generation of [b0, b1)
    for (const [bucket, events] of truth) if (bucket >= b0 && bucket < b1) rows.push({ bucket, events, gen: run });
    check('uncommitted rows are invisible');
    if (dieAt === 'insert') return;
    // 3. commit
    prevMeta = meta;
    prevView = before;
    meta = { run, b0, b1 };
    assert.equal(latest(), total(), 'right after commit');
    assert.equal(readerSum(rows, prevMeta), prevView, 'a reader still on the previous meta row after the commit');
  };

  truth.set(600, 7);
  runCycle(2, 600, 900);
  truth.set(900, 1);
  runCycle(3, 600, 1200, 'insert'); // dies: orphans with gen 3, never committed
  cleaned = 0; // the store's catch resets cleanRun, so the next run deletes the orphans first
  assert.equal(readerSum(rows, meta), total() - 1); // bucket 900 not folded yet
  runCycle(31, 900, 1200); // a disjoint range: the gen-3 orphan in bucket 600 must not be counted
  assert.equal(readerSum(rows, meta), total());
  assert.ok(!rows.some((r) => r.gen === 3), 'orphans deleted');
  truth.set(300, 4);
  runCycle(32, 300, 1200);
  assert.ok(rows.some((r) => r.gen === 2 && r.bucket === 600), 'replaced rows are deleted one run later');
  truth.set(0, 9);
  runCycle(33, 0, FULL_END); // full rebuild
  runCycle(34, 0, 0); // nothing new: empty range; the full rebuild's predecessors go now
  assert.equal(rows.length, truth.size);
  assert.equal(readerSum(rows, meta), total());
  runCycle(35, 0, 0, 'cleanup');
  assert.equal(readerSum(rows, meta), total());
});

// ── reducers shared by both paths ───────────────────────────────────────────
test('reduceBreakdown: kinds from the context, bot flag otherwise; country ties in code order', () => {
  const rows = [
    { anonymous_id: 'a', country: 'US', country_name: 'United States', events: 3, any_bot: 0 },
    { anonymous_id: 'b', country: 'DE', country_name: 'Germany', events: 2, any_bot: 0 },
    { anonymous_id: 'c', country: 'BR', country_name: 'Brazil', events: 1, any_bot: 1 },
    { anonymous_id: 'd', country: 'AT', country_name: 'Austria', events: 4, any_bot: 0 },
    { anonymous_id: 'e', country: null, country_name: null, events: 5, any_bot: 0 },
  ];
  const kinds = new Map([['d', { kind: 'internal' as const, reason: 'our IP' }]]);
  const r = reduceBreakdown('S', rows, [{ bot_name: null, bot_category: null, bot_verified: null, events: 1 }], (id) => kinds.get(id));
  assert.deepEqual(r.humans, { visitors: 3, events: 10 });
  assert.deepEqual(r.bots, { visitors: 1, events: 1 });
  assert.deepEqual(r.internal, { visitors: 1, events: 4 });
  assert.deepEqual(r.countries.map((c) => c.country), ['DE', 'US']);
  assert.deepEqual(r.bots_by_name, [{ bot_name: 'Unknown', bot_category: 'other', bot_verified: null, events: 1 }]);
  // Row order doesn't matter.
  assert.deepEqual(reduceBreakdown('S', [...rows].reverse(), [], (id) => kinds.get(id)).countries, r.countries);
});

test('humanFunnel keeps humans (and visitors without a verdict) only', () => {
  const rows = [
    { site: 's', event_type: 'pageview', anonymous_id: 'a', events: 2 },
    { site: 's', event_type: 'pageview', anonymous_id: 'b', events: 1 },
    { site: 's', event_type: 'pageview', anonymous_id: 'c', events: 1 },
  ];
  const kinds = new Map([['b', { kind: 'suspected' }], ['c', { kind: 'human' }]]);
  const f = humanFunnel(rows, (id) => kinds.get(id));
  assert.equal(f.steps[0]!.visitors, 2);
  assert.equal(f.steps[0]!.events, 3);
});

// ── visitor context warm-keeping ────────────────────────────────────────────
test('SwrCache.set: a value stored by the refresh stays fresh for freshForMs (capped below max stale)', async () => {
  let t = 1_000;
  const c = new SwrCache<string, number>({ freshMs: 30_000, maxStaleMs: 300_000, now: () => t });
  let loads = 0;
  const load = async () => ++loads * 100;
  c.set('k', 7, { freshForMs: 240_000 });
  assert.equal(c.ageOf('k'), 0);
  t += 200_000;
  assert.equal(await c.get('k', load), 7);
  assert.equal(loads, 0, 'no background refresh while the refresh-set value is fresh');
  t += 50_000; // 250 s: stale, served, one background refresh
  assert.equal(await c.get('k', load), 7);
  await new Promise((r) => setImmediate(r));
  assert.equal(loads, 1);
  assert.equal(await c.get('k', load), 100);
  // freshForMs is capped at maxStaleMs.
  c.set('k', 8, { freshForMs: 10_000_000 });
  t += 299_999;
  assert.equal(await c.get('k', load), 8);
  assert.equal(c.ageOf('missing'), undefined);
});

test('SwrCache.set: a load that started before set() does not replace the newer value', async () => {
  let t = 0;
  const c = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: () => t });
  let release!: (v: string) => void;
  const slow = () => new Promise<string>((r) => (release = r));
  const first = c.get('k', slow); // a cold load starts at t=0
  t = 10;
  c.set('k', 'from-refresh', { freshForMs: 240_000 });
  release('older-load');
  assert.equal(await first, 'older-load', 'its own caller still gets what it loaded');
  assert.equal(await c.get('k', slow), 'from-refresh');
  t = 100_000;
  assert.equal(await c.get('k', slow), 'from-refresh', 'and it stays fresh for freshForMs');
});

test('context warm-keeping: every ~4 min while visitor pages are used, every 25 min when idle', () => {
  const policy = contextWarmPolicy(300_000);
  assert.deepEqual(policy, { activeWindowMs: 1_800_000, activeReloadMs: 165_000, idleReloadMs: 1_500_000, freshForMs: 240_000, staleForMs: 2_100_000 });
  const p = (ageMs: number | undefined, lastUseAgoMs: number | undefined, full = false) => shouldPrimeContext({ full, ageMs, lastUseAgoMs, policy });
  assert.equal(p(undefined, undefined), true, 'nothing cached');
  assert.equal(p(10_000, undefined, true), true, 'full rebuild');
  assert.equal(p(120_000, 60_000), false, 'in use, 2 min old');
  assert.equal(p(240_000, 60_000), true, 'in use, 4 min old');
  assert.equal(p(240_000, undefined), false, 'idle since boot, 4 min old');
  assert.equal(p(240_000, 31 * 60_000), false, 'idle for 31 min, 4 min old');
  assert.equal(p(25 * 60_000, 31 * 60_000), true, 'idle, 25 min old');
  // With 2-minute runs: idle reloads keep it under 27 min; staleForMs (35 min) keeps it servable.
  assert.ok(policy.idleReloadMs + 2 * 60_000 < policy.staleForMs);
});

test('SwrCache.set staleForMs: an old context set by the refresh is served at once (one background refresh), not waited for', async () => {
  let t = 0;
  const c = new SwrCache<string, string>({ freshMs: 30_000, maxStaleMs: 300_000, now: () => t });
  let loads = 0;
  const load = async () => `loaded-${++loads}`;
  c.set('k', 'warm', { freshForMs: 240_000, staleForMs: 2_100_000 });
  t = 26 * 60_000; // idle for 26 min: past maxStaleMs, within staleForMs
  assert.equal(await c.get('k', load), 'warm');
  await new Promise((r) => setImmediate(r));
  assert.equal(loads, 1, 'one background refresh');
  assert.equal(await c.get('k', load), 'loaded-1');
  // Past staleForMs a caller waits, as before.
  c.set('k', 'warm2', { freshForMs: 240_000, staleForMs: 2_100_000 });
  t += 2_100_001;
  assert.equal(await c.get('k', load), 'loaded-2');
});

test('reduceBreakdown keeps NULL visitors/countries the way the live path does', () => {
  const r = reduceBreakdown('S', [
    { anonymous_id: null, country: null, country_name: null, events: 2, any_bot: 0 },
    { anonymous_id: 'a', country: 'US', country_name: 'United States', events: 1, any_bot: null },
  ], [], () => undefined);
  assert.deepEqual(r.humans, { visitors: 2, events: 3 });
  assert.deepEqual(r.countries, [{ country: 'US', country_name: 'United States', visitors: 1 }]);
});

// ── wiring ──────────────────────────────────────────────────────────────────
test('the dashboard cards read through the rollup store; the page streams each card', () => {
  const page = src('src/app/(app)/dashboard/page.tsx');
  assert.match(page, /<Suspense fallback=\{<Pending title="Visitors — last 30 days" \/>\}>\s*<VisitorCard/);
  assert.match(page, /<Suspense fallback=\{<Pending title="Conversion funnel — last 30 days" \/>\}>\s*<FunnelCard/);
  assert.match(page, /<WarehouseTop/);
  assert.doesNotMatch(page, /await kpis\(/, 'no read before the shell');
  assert.match(src('src/app/(app)/dashboard/VisitorCard.tsx'), /dashboardBreakdown\(tenantId, 30\)/);
  assert.match(src('src/app/(app)/dashboard/FunnelCard.tsx'), /dashboardFunnel\(tenantId, 30\)/);
});

test('the refresh route refuses proxied requests and checks the token first', () => {
  const r = src('src/app/api/internal/rollups/route.ts');
  const iProxied = r.indexOf('if (!isDirectLoopback(req.headers)) return notFound();');
  const iToken = r.indexOf('rollupTokenMatches(');
  const iWork = r.indexOf('refreshRollups({');
  assert.ok(iProxied > 0 && iProxied < iToken && iToken < iWork);
});

test('isDirectLoopback: the timer\'s direct call passes; anything through Apache does not', () => {
  const H = (o: Record<string, string>) => new Headers(o);
  // What Next fills in for a direct curl to 127.0.0.1:3015.
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'http', 'x-forwarded-host': '127.0.0.1:3015' })), true);
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '::ffff:127.0.0.1', 'x-forwarded-proto': 'http' })), true);
  // Apache: client address, https, X-Forwarded-Server.
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https', 'x-forwarded-server': 'marketing.synapcores.com' })), false);
  // A client spoofing loopback: Apache appends the real address.
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '127.0.0.1, 203.0.113.9', 'x-forwarded-proto': 'https' })), false);
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https' })), false);
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '127.0.0.1', 'x-forwarded-server': 'x' })), false);
  assert.equal(isDirectLoopback(H({ 'x-forwarded-for': '127.0.0.1', forwarded: 'for=1.2.3.4' })), false);
  assert.equal(isDirectLoopback(H({})), false);
});

test('pages record their use of the visitor context (the refresh keys its reload interval on it)', () => {
  assert.match(src('src/lib/event-store.ts'), /export function visitorContext\(tenantId: string\): Promise<VisitorContext> \{\n  ctxUses\(\)\.set\(tenantId, Date\.now\(\)\);/);
});

test('reclassification asks for a full rollup rebuild; the store never writes pm_events', () => {
  assert.match(src('src/lib/event-store.ts'), /if \(r\.changed\) requestRollupRebuild\(/);
  const store = src('src/lib/rollups/store.ts');
  assert.doesNotMatch(store, /(UPDATE|DELETE FROM|INSERT INTO) pm_events/);
  assert.doesNotMatch(src('src/lib/rollups/plan.ts'), /INSERT INTO pm_roll_\w+ \([^)]*\)\s*SELECT/, 'no INSERT … SELECT (+200 MiB each on 2.5.2)');
});

test('bucket size is 5 minutes (windowStart rounds to it)', () => {
  assert.equal(BUCKET_S, 300);
  assert.match(src('src/lib/event-store.ts'), /const step = 5 \* 60_000;/);
});
