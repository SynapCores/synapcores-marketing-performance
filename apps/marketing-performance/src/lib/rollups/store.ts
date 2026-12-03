import 'server-only';
import { getAdminClient } from '@synapcores/app-framework/db/server';
import { reportDb } from '../report-db';
import {
  conversionFunnel, ensureEventsTable, kindLookup, primeVisitorContext, visitorBreakdown, visitorContext, visitorContextAge,
  visitorContextLastUse, visitorContextMaxStaleMs, windowStart, type LiveReadOptions,
} from '../event-store';
import { FUNNEL_EVENT_TYPES, humanFunnel, type FunnelReport } from '../visitor/funnel';
import { reduceBreakdown, type VisitorBreakdown } from '../visitor/breakdown';
import type { KindVerdict } from '../visitor/kinds';
import {
  BUCKET_S, DAY_S, FULL_END, FUNNEL_CAP, META_LAST_FULL, META_LATEST, READ_BREAKDOWN_BOTS, READ_BREAKDOWN_VISITORS, READ_FUNNEL,
  ROLLUP_DDL, ROLLUP_TABLES, activeTenantsStatement, bucketForSince, canUseRollups, chunks, contextWarmPolicy, detectStatement, epochOf, floorBucket,
  FOLD_LIMIT, foldSelect, insertStatements, isBudgetError, metaFromRow, metaInsert, metaPrune, orphanDeletes, planRun, rollupSettings, shouldPrimeContext,
  spanStatement, supersededDeletes,
  requestRollupRebuild, takeRollupRebuild, touchedRange, tsOf, type RollupMeta, type RollupTable,
} from './plan';

/** Detection re-reads this much before the previous watermark (late-landing beacon INSERTs). */
const DETECT_OVERLAP_S = 300;

/**
 * Dashboard rollups: the refresh job and the dashboard's reads. See plan.ts for
 * the tables, the refresh algorithm and why the numbers are exact.
 */

const db = () => getAdminClient();
type Row = Record<string, unknown>;

interface StoreState {
  ensured: Promise<void> | null;
  running: Promise<RefreshSummary> | null;
  /** Last run whose superseded / orphan rows this process has cleaned up. */
  cleanRun: number | null;
  meta: { value: RollupMeta | null; at: number } | null;
}

const STATE_KEY = Symbol.for('synapcores.marketing-performance.rollups');
function state(): StoreState {
  const g = globalThis as unknown as Record<symbol, StoreState | undefined>;
  let s = g[STATE_KEY];
  if (!s) {
    s = { ensured: null, running: null, cleanRun: null, meta: null };
    g[STATE_KEY] = s;
  }
  return s;
}

export function ensureRollupTables(): Promise<void> {
  const s = state();
  if (!s.ensured) {
    s.ensured = (async () => {
      for (const ddl of ROLLUP_DDL) await db().sql(ddl);
    })().catch((e) => {
      s.ensured = null;
      throw e;
    });
  }
  return s.ensured;
}

const META_TTL_MS = 5_000;

/** Latest committed run (cached for a few seconds; the refresh updates it in place). */
async function currentMeta(): Promise<RollupMeta | null> {
  const s = state();
  if (s.meta && Date.now() - s.meta.at < META_TTL_MS) return s.meta.value;
  await ensureRollupTables();
  const value = metaFromRow((await db().sql<Row>(META_LATEST)).rows[0]);
  s.meta = { value, at: Date.now() };
  return value;
}

// ── refresh ─────────────────────────────────────────────────────────────────
export interface RefreshSummary {
  run: number;
  wm: string;
  full: boolean;
  reason: string;
  range: [number, number] | null;
  /** Rollup rows written. */
  folded: number;
  /** Events newly received since the previous run (incremental runs). */
  events: number;
  statements: number;
  contexts: string[];
  ms: number;
  /** Phase timings (ms). */
  phases: Record<string, number>;
  /** Set when warming a visitor context failed (the run committed anyway). */
  contextError?: string;
}

/**
 * One refresh cycle (single flight: a call while one runs gets that run's
 * result). `full` forces a full rebuild.
 */
export function refreshRollups(opts: { full?: boolean } = {}): Promise<RefreshSummary> {
  const s = state();
  if (s.running && opts.full) requestRollupRebuild('asked for while a run was in progress'); // the next run rebuilds
  if (!s.running) {
    s.running = refreshNow(opts).finally(() => {
      s.running = null;
    });
  }
  return s.running;
}

async function refreshNow(opts: { full?: boolean }): Promise<RefreshSummary> {
  const t0 = Date.now();
  const phases: Record<string, number> = {};
  const lap = (name: string, since: number) => {
    phases[name] = (phases[name] ?? 0) + (Date.now() - since);
  };
  const settings = rollupSettings();
  const s = state();
  let statements = 0;
  const sql = async (q: string) => {
    statements++;
    return db().sql<Row>(q);
  };
  let t = Date.now();
  await ensureEventsTable();
  await ensureRollupTables();
  const prev = metaFromRow((await sql(META_LATEST)).rows[0]);
  const lastFull = prev ? (await sql(META_LAST_FULL)).rows[0] : undefined;
  const lastFullS = lastFull ? epochOf(String(lastFull.created ?? '')) : NaN;
  const requested = takeRollupRebuild();
  lap('meta', t);

  const nowS = Math.floor(Date.now() / 1000);
  const plan = planRun({
    nowS,
    lagS: settings.lagS,
    prev,
    lastFullS: Number.isFinite(lastFullS) ? lastFullS : null,
    forceFull: !!opts.full || requested != null,
    fullEveryS: settings.fullEveryS,
  });
  let reason = requested && plan.full ? `requested: ${requested}` : plan.reason;
  let committed = false;

  try {
    // Before folding: drop the rows the previous run replaced (deferred until
    // now, so a dashboard read that took its meta row just before that run
    // committed still finds every row it counts on), and rows of a run that
    // died before its commit (gen above the committed run). Both are invisible
    // to readers of the latest run already. A failed run resets cleanRun, so
    // the next one cleans up after it.
    t = Date.now();
    if (prev && s.cleanRun !== prev.run) {
      for (const q of orphanDeletes(prev.run)) await sql(q);
      if (prev.b1 > prev.b0) for (const q of supersededDeletes(prev.run, prev.b0, prev.b1)) await sql(q);
      s.cleanRun = prev.run;
    }
    lap('cleanup', t);

    let range: [number, number] | null = null;
    let folds: Array<[number, number]> = [];
    let events = 0;
    let full = plan.full || !prev;
    t = Date.now();
    if (!full && prev) {
      // Overlap the previous window by 5 minutes: a beacon stamped before the
      // last watermark whose INSERT landed after that run is still picked up
      // (re-folding a range is idempotent).
      const from = tsOf(Math.max(0, epochOf(prev.wm) - DETECT_OVERLAP_S));
      const touched = touchedRange((await sql(detectStatement(from, plan.wm))).rows);
      if (touched && touched.b1 === FULL_END) {
        full = true; // an unparsable time: rebuild from the data's real span instead of scanning 2100 years of chunks
        reason = 'unparsable event time in the new events';
      } else if (touched) {
        range = [touched.b0, touched.b1];
        events = touched.events;
        folds = touched.b1 - touched.b0 > 7 * DAY_S ? chunks(touched.b0, touched.b1) : [[touched.b0, touched.b1]];
      }
    }
    if (full) {
      range = [0, FULL_END];
      const span = (await sql(spanStatement(plan.wm))).rows[0];
      const mn = epochOf(span?.mn == null ? null : String(span.mn));
      const mx = epochOf(span?.mx == null ? null : String(span.mx));
      events = Number(span?.n ?? 0);
      if (events) {
        // Never commit an empty generation over real data.
        if (!Number.isFinite(mn) || !Number.isFinite(mx)) throw new Error('rollups: cannot read the span of pm_events.occurred_at');
        folds = chunks(floorBucket(mn), floorBucket(mx) + BUCKET_S);
      }
    }
    lap('detect', t);

    let folded = 0;
    t = Date.now();
    // SELECT the aggregate of a chunk, INSERT its rows (packed by bytes). A
    // chunk that hits the engine's aggregate budget or fills FOLD_LIMIT is
    // split in half (down to one bucket).
    const foldChunk = async (table: RollupTable, a: number, b: number): Promise<void> => {
      let rows: Row[] | null = null;
      try {
        const r = await sql(foldSelect(table, a, b, plan.wm, FUNNEL_EVENT_TYPES));
        if (r.rows.length < FOLD_LIMIT) rows = r.rows;
      } catch (e) {
        if (!isBudgetError(e)) throw e;
      }
      if (!rows) {
        if (b - a <= BUCKET_S) throw new Error(`rollups: one 5-minute bucket of ${table} is too large to fold`);
        const mid = a + Math.max(BUCKET_S, floorBucket(Math.floor((b - a) / 2)));
        await foldChunk(table, a, mid);
        await foldChunk(table, mid, b);
        return;
      }
      for (const q of insertStatements(table, rows, plan.run)) await sql(q);
      folded += rows.length;
    };
    for (const [a, b] of folds) for (const table of ROLLUP_TABLES) await foldChunk(table, a, b);
    lap('fold', t);

    // Commit: from here on readers use this run.
    t = Date.now();
    const meta: RollupMeta = { run: plan.run, wm: plan.wm, b0: range?.[0] ?? 0, b1: range?.[1] ?? 0, full, created: tsOf(nowS) };
    await sql(metaInsert(meta, folded, Date.now() - t0));
    committed = true;
    s.meta = { value: meta, at: Date.now() };
    await sql(metaPrune(meta.run, Math.max(2 * DAY_S, settings.fullEveryS + 3_600)));
    lap('commit', t);

    // Keep the visitor contexts of active workspaces warm (plan.ts
    // shouldPrimeContext: every ~4 min while visitor pages are in use, every
    // 25 min when idle). Visitors newer than the context get the bot-flag
    // verdict meanwhile, as before. A failure here doesn't fail the committed run.
    t = Date.now();
    const contexts: string[] = [];
    let contextError: string | undefined;
    try {
      const policy = contextWarmPolicy(visitorContextMaxStaleMs());
      const active = (await sql(activeTenantsStatement(floorBucket(nowS - 30 * DAY_S)))).rows.map((r) => String(r.tenant_id));
      for (const tenant of active) {
        const lastUse = visitorContextLastUse(tenant);
        const prime = shouldPrimeContext({
          full,
          ageMs: visitorContextAge(tenant),
          lastUseAgoMs: lastUse === undefined ? undefined : Date.now() - lastUse,
          policy,
        });
        if (prime) {
          await primeVisitorContext(tenant, policy.freshForMs, policy.staleForMs);
          statements += 4;
          contexts.push(tenant);
        }
      }
    } catch (e) {
      contextError = String((e as Error)?.message ?? e).slice(0, 200);
      console.warn('[rollups] warming the visitor context failed (the run itself committed):', contextError);
    }
    lap('contexts', t);

    return { run: meta.run, wm: meta.wm, full, reason, range, folded, events, statements, contexts, ms: Date.now() - t0, phases, ...(contextError ? { contextError } : {}) };
  } catch (e) {
    if (!committed) {
      s.cleanRun = null; // the next run deletes this run's orphans first
      if (requested) requestRollupRebuild(requested); // keep the request for the next run
    }
    throw e;
  }
}

// ── dashboard reads ─────────────────────────────────────────────────────────
export interface RollupReadOptions {
  /** Use the rollups even when they are older than ROLLUP_MAX_AGE_MS (the parity checker). */
  force?: boolean;
  kindOf?: (id: string) => KindVerdict | undefined;
  uncached?: boolean;
  nowMs?: number;
}

type Source = 'rollup' | 'live';

async function rollupWindow(days: number, opts: RollupReadOptions): Promise<{ since: string; params: unknown[] | null; meta: RollupMeta | null }> {
  const since = windowStart(days, opts.nowMs);
  const sb = bucketForSince(since);
  const settings = rollupSettings();
  if (!settings.enabled && !opts.force) return { since, params: null, meta: null }; // the kill switch touches nothing
  let meta: RollupMeta | null = null;
  try {
    meta = await currentMeta();
  } catch {
    return { since, params: null, meta: null };
  }
  const ok = opts.force ? !!meta && sb != null : canUseRollups(meta, sb, Date.now(), settings);
  return { since, params: ok && meta ? [sb, meta.run, meta.b0, meta.b1] : null, meta };
}

const kindsOf = (tenantId: string, opts: RollupReadOptions) => kindLookup(tenantId, opts.kindOf);

/** The dashboard's visitor card: from the rollups when they are current, else live. */
export async function dashboardBreakdown(tenantId: string, days = 30, opts: RollupReadOptions = {}): Promise<VisitorBreakdown & { source: Source }> {
  const w = await rollupWindow(days, opts);
  if (w.params) {
    try {
      const rdb = opts.uncached ? db() : reportDb(tenantId);
      const params = [tenantId, ...w.params];
      const [pv, bots, kindOf] = await Promise.all([
        rdb.sql<Row>(READ_BREAKDOWN_VISITORS, params),
        rdb.sql<Row>(READ_BREAKDOWN_BOTS, params),
        kindsOf(tenantId, opts),
      ]);
      return { ...reduceBreakdown(w.since, pv.rows, bots.rows, kindOf), source: 'rollup' };
    } catch (e) {
      if (opts.force) throw e;
      console.warn('[rollups] visitor card: rollup read failed, reading pm_events:', (e as Error)?.message ?? e);
    }
  }
  if (opts.force) throw new Error('rollups unavailable');
  return { ...(await visitorBreakdown(tenantId, days, opts as LiveReadOptions)), source: 'live' };
}

/** The dashboard's funnel card: from the rollups when they are current, else live. */
export async function dashboardFunnel(tenantId: string, days = 30, opts: RollupReadOptions = {}): Promise<FunnelReport & { since: string; truncated: boolean; source: Source }> {
  const w = await rollupWindow(days, opts);
  if (w.params) {
    try {
      const rdb = opts.uncached ? db() : reportDb(tenantId);
      const [r, kindOf] = await Promise.all([rdb.sql<Row>(READ_FUNNEL, [tenantId, ...w.params]), kindsOf(tenantId, opts)]);
      return { ...humanFunnel(r.rows, kindOf), since: w.since, truncated: r.rows.length >= FUNNEL_CAP, source: 'rollup' };
    } catch (e) {
      if (opts.force) throw e;
      console.warn('[rollups] funnel card: rollup read failed, reading pm_events:', (e as Error)?.message ?? e);
    }
  }
  if (opts.force) throw new Error('rollups unavailable');
  return { ...(await conversionFunnel(tenantId, days, opts as LiveReadOptions)), source: 'live' };
}

// ── parity check ────────────────────────────────────────────────────────────
export interface ParityCase {
  tenant: string;
  days: number;
  ok: boolean;
  /** First differing paths (live vs rollup), when not ok. */
  diff?: string[];
  numbers?: { visitors: number; events: number; funnel_visits: number };
}

function diffPaths(a: unknown, b: unknown, path = '', out: string[] = []): string[] {
  if (out.length >= 8) return out;
  if (Object.is(a, b)) return out;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    out.push(`${path || '.'}: ${JSON.stringify(a)?.slice(0, 80)} != ${JSON.stringify(b)?.slice(0, 80)}`);
    return out;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    out.push(`${path}: array/object mismatch`);
    return out;
  }
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
  for (const k of keys) diffPaths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
  return out;
}

/**
 * Compare the dashboard cards computed from the rollups with the live pm_events
 * queries, for each tenant and window. Both sides share one clock, one
 * visitor-kind snapshot and the rollups' watermark (the live side reads events
 * received up to it), and bypass the report cache. A difference is retried
 * once after a fresh refresh (a beacon can land in the second between a fold
 * and its watermark check).
 */
export async function checkParity(opts: { tenants?: string[]; days: number[]; attempts?: number }): Promise<{ ok: boolean; cases: ParityCase[]; run: number | null; wm: string | null; attempts: number }> {
  await ensureRollupTables();
  const tenants = opts.tenants?.length
    ? opts.tenants
    : (await db().sql<Row>(activeTenantsStatement(0, 50))).rows.map((r) => String(r.tenant_id));
  const maxAttempts = Math.max(1, Math.min(5, opts.attempts ?? 2));
  let cases: ParityCase[] = [];
  let attempts = 0;
  let meta: RollupMeta | null = null;
  for (; attempts < maxAttempts; ) {
    attempts++;
    cases = [];
    state().meta = null;
    meta = await currentMeta();
    if (!meta) throw new Error('no rollups yet');
    const nowMs = Date.now();
    for (const tenant of tenants) {
      const ctx = await visitorContext(tenant);
      const kindOf = (id: string) => ctx.kinds.get(id);
      for (const days of opts.days) {
        const o = { kindOf, uncached: true, nowMs };
        const [lb, lf] = await Promise.all([
          visitorBreakdown(tenant, days, { ...o, receivedBy: meta.wm }),
          conversionFunnel(tenant, days, { ...o, receivedBy: meta.wm }),
        ]);
        const [rb, rf] = await Promise.all([dashboardBreakdown(tenant, days, { ...o, force: true }), dashboardFunnel(tenant, days, { ...o, force: true })]);
        const { source: _a, ...rbx } = rb;
        const { source: _b, ...rfx } = rf;
        const diff = [...diffPaths(lb, rbx, 'breakdown'), ...diffPaths(lf, rfx, 'funnel')];
        cases.push({
          tenant,
          days,
          ok: diff.length === 0,
          ...(diff.length ? { diff } : {}),
          numbers: {
            visitors: lb.humans.visitors + lb.bots.visitors + lb.internal.visitors + lb.suspected.visitors,
            events: lb.humans.events + lb.bots.events + lb.internal.events + lb.suspected.events,
            funnel_visits: lf.steps[0]?.visitors ?? 0,
          },
        });
      }
    }
    if (cases.every((c) => c.ok) || attempts >= maxAttempts) break;
    await refreshRollups();
  }
  return { ok: cases.every((c) => c.ok), cases, run: meta?.run ?? null, wm: meta?.wm ?? null, attempts };
}
