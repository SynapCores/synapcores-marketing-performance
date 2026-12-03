/**
 * Dashboard rollups ("hot" tables): the plan, the SQL and the decisions, as a
 * plain module (no I/O) so it can be unit-tested. The store (store.ts) runs it.
 *
 * Why: on prod the dashboard's visitor and funnel cards scanned the whole
 * `pm_events` table seven times per load (3.8 s p50 on agentNet). The refresh
 * job now folds `pm_events` into three narrow tables, every 2 minutes, and the
 * cards read only those.
 *
 * Grain: one row per 5-minute bucket (UTC epoch seconds, floored to 300 s) and
 * the columns the card groups by. The dashboard's "last 30 days" window starts
 * at windowStart(), which is always a multiple of 5 minutes, so
 * `occurred_at >= since` is exactly `bucket >= since` and the cards' numbers
 * are identical to the live queries (checked by the parity checker).
 *
 *   pm_roll_visitor  (tenant_id, bucket, anonymous_id, country, country_name)  events, any_bot
 *   pm_roll_funnel   (tenant_id, bucket, site, event_type, anonymous_id)        events   human funnel events only
 *   pm_roll_bot      (tenant_id, bucket, bot_name, bot_category, bot_verified)  events   bot events only
 *   pm_roll_meta     one row per committed refresh run: run, wm, b0, b1, full, created
 *
 * Refresh (incremental, idempotent, never writes pm_events):
 *   1. wm = now - lag (30 s): events received up to wm are folded in, so a
 *      beacon INSERT still in flight is never half counted.
 *   2. Detect the buckets touched since the previous run: MIN/MAX(occurred_at)
 *      of events with prev.wm < received_at <= wm. Nothing new → only the
 *      watermark moves.
 *   3. DELETE the rows the previous run replaced (and rows of a run that died
 *      before its commit), then SELECT … GROUP BY for [b0, b1) and INSERT the
 *      rows with gen = run, then commit a meta row (run, wm, b0, b1). Readers take the
 *      latest meta row and read
 *        gen <= run AND (bucket < b0 OR bucket >= b1 OR gen = run)
 *      so they never see a range half replaced or counted twice, whatever
 *      step a concurrent read lands on. Deleting the replaced rows one run
 *      later (not right after the commit) keeps a read that took its meta row
 *      just before a commit consistent: the rows it counts on are still there.
 *   A full rebuild (first run, app boot, after a reclassification, and once a
 *   day as a self-heal) uses b0 = 0, b1 = FULL_END and folds the data in
 *   week-sized statements.
 */

export const BUCKET_S = 300;
/** Upper bound of a full rebuild's range: beyond any epoch second we will see. */
export const FULL_END = 4_102_444_800; // 2100-01-01
export const DAY_S = 86_400;

export const ROLLUP_TABLES = ['pm_roll_visitor', 'pm_roll_funnel', 'pm_roll_bot'] as const;
export type RollupTable = (typeof ROLLUP_TABLES)[number];

export const ROLLUP_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS pm_roll_visitor (tenant_id TEXT NOT NULL, bucket INTEGER NOT NULL, anonymous_id TEXT, country TEXT, country_name TEXT, events INTEGER, any_bot INTEGER, gen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pm_roll_funnel (tenant_id TEXT NOT NULL, bucket INTEGER NOT NULL, site TEXT, event_type TEXT, anonymous_id TEXT, events INTEGER, gen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pm_roll_bot (tenant_id TEXT NOT NULL, bucket INTEGER NOT NULL, bot_name TEXT, bot_category TEXT, bot_verified TEXT, events INTEGER, gen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pm_roll_meta (run INTEGER NOT NULL, wm TEXT NOT NULL, b0 INTEGER NOT NULL, b1 INTEGER NOT NULL, full_rebuild INTEGER NOT NULL, created TEXT NOT NULL, folded INTEGER, ms INTEGER)`,
];

// ── time helpers ────────────────────────────────────────────────────────────
/** 'YYYY-MM-DD HH:MM:SS' (UTC), the format pm_events timestamps are written in. */
export function tsOf(epochS: number): string {
  return new Date(epochS * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/** Epoch seconds of a 'YYYY-MM-DD HH:MM:SS[.fff]' UTC timestamp (or ISO), NaN when unparsable. */
export function epochOf(ts: string | null | undefined): number {
  if (!ts) return NaN;
  const s = String(ts).trim().replace(' ', 'T');
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
}

export const floorBucket = (epochS: number) => Math.floor(epochS / BUCKET_S) * BUCKET_S;

/**
 * The bucket a window start maps to, or null when the start isn't on a bucket
 * edge (then `occurred_at >= since` can't be answered from the rollups exactly
 * and the caller uses the live query).
 */
export function bucketForSince(since: string): number | null {
  const s = String(since);
  const e = epochOf(s);
  if (!Number.isFinite(e) || e % BUCKET_S !== 0) return null;
  // Sub-second parts must be zero too ('… 12:05:00.000' is fine, '.250' is not).
  const frac = /\.(\d+)$/.exec(s.trim());
  if (frac && /[1-9]/.test(frac[1] ?? '')) return null;
  return e;
}

// ── refresh SQL ─────────────────────────────────────────────────────────────
const BUCKET_EXPR = `EXTRACT(EPOCH FROM occurred_at) - EXTRACT(EPOCH FROM occurred_at) % ${BUCKET_S}`;

function quote(v: string): string {
  return `'${v.replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}

function intOrThrow(n: number, what: string): number {
  if (!Number.isSafeInteger(n)) throw new Error(`bad ${what}`);
  return n;
}

/** Rollup columns in insert order (gen is appended by insertStatements). */
export const ROLLUP_COLUMNS: Record<RollupTable, readonly string[]> = {
  pm_roll_visitor: ['tenant_id', 'bucket', 'anonymous_id', 'country', 'country_name', 'events', 'any_bot'],
  pm_roll_funnel: ['tenant_id', 'bucket', 'site', 'event_type', 'anonymous_id', 'events'],
  pm_roll_bot: ['tenant_id', 'bucket', 'bot_name', 'bot_category', 'bot_verified', 'events'],
};

/** Rows one fold SELECT may return; a chunk that fills it is split in half. */
export const FOLD_LIMIT = 20_000;

/**
 * The aggregate for one table over [b0, b1) of occurred_at, events received up
 * to wm (aliases = ROLLUP_COLUMNS). All values are integers or the fixed
 * watermark literal (no request input). The bucket is computed in a subquery:
 * 2.5.x refuses EXTRACT in a GROUP BY expression.
 *
 * Why SELECT, then INSERT … VALUES from the app, and not INSERT … SELECT: on
 * 2.5.2 every INSERT … SELECT from pm_events costs ~+200 MiB of engine memory
 * for a moment, even when it inserts nothing (measured at prod limits); the
 * SELECT alone costs ~6 MiB and the packed VALUES inserts ~+20 MiB.
 */
export function foldSelect(table: RollupTable, b0: number, b1: number, wm: string, funnelTypes: readonly string[]): string {
  intOrThrow(b0, 'b0');
  intOrThrow(b1, 'b1');
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(wm)) throw new Error('bad watermark');
  // received_at IS NULL: no such rows are written today, but the live queries would count them.
  const where = `occurred_at >= ${quote(tsOf(b0))} AND occurred_at < ${quote(tsOf(b1))} AND (received_at <= ${quote(wm)} OR received_at IS NULL)`;
  if (table === 'pm_roll_visitor') {
    return `SELECT z.tenant_id AS tenant_id, z.b AS bucket, z.anonymous_id AS anonymous_id, z.country AS country, z.country_name AS country_name, COUNT(*) AS events, MAX(z.bot) AS any_bot
  FROM (SELECT tenant_id, ${BUCKET_EXPR} AS b, anonymous_id, country, country_name, CASE WHEN is_bot = TRUE THEN 1 ELSE 0 END AS bot
          FROM pm_events WHERE ${where}) z
 GROUP BY z.tenant_id, z.b, z.anonymous_id, z.country, z.country_name LIMIT ${FOLD_LIMIT}`;
  }
  if (table === 'pm_roll_funnel') {
    if (!funnelTypes.length) throw new Error('no funnel event types');
    return `SELECT z.tenant_id AS tenant_id, z.b AS bucket, z.site AS site, z.event_type AS event_type, z.anonymous_id AS anonymous_id, COUNT(*) AS events
  FROM (SELECT tenant_id, ${BUCKET_EXPR} AS b, site, event_type, anonymous_id
          FROM pm_events WHERE ${where} AND is_bot = FALSE AND event_type IN (${funnelTypes.map(quote).join(',')})) z
 GROUP BY z.tenant_id, z.b, z.site, z.event_type, z.anonymous_id LIMIT ${FOLD_LIMIT}`;
  }
  return `SELECT z.tenant_id AS tenant_id, z.b AS bucket, z.bot_name AS bot_name, z.bot_category AS bot_category, z.bot_verified AS bot_verified, COUNT(*) AS events
  FROM (SELECT tenant_id, ${BUCKET_EXPR} AS b, bot_name, bot_category, bot_verified
          FROM pm_events WHERE ${where} AND is_bot = TRUE) z
 GROUP BY z.tenant_id, z.b, z.bot_name, z.bot_category, z.bot_verified LIMIT ${FOLD_LIMIT}`;
}

/** SQL literal for a rollup value (text, integer or NULL). */
function rollLit(v: unknown, integer: boolean): string {
  if (v === null || v === undefined) return 'NULL';
  if (integer) {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error('bad integer in rollup row');
    return String(n);
  }
  return quote(String(v));
}

const INTEGER_COLS = new Set(['bucket', 'events', 'any_bot']);

/**
 * Multi-row INSERTs of fold rows with gen, packed by bytes (each statement at
 * most maxBytes of UTF-8; the engine refuses statements over 99,996 bytes).
 */
export function insertStatements(table: RollupTable, rows: ReadonlyArray<Record<string, unknown>>, gen: number, maxBytes = 64_000): string[] {
  intOrThrow(gen, 'gen');
  const cols = ROLLUP_COLUMNS[table];
  const head = `INSERT INTO ${table} (${cols.join(', ')}, gen) VALUES `;
  const headBytes = Buffer.byteLength(head, 'utf8');
  const out: string[] = [];
  let buf: string[] = [];
  let bytes = headBytes;
  for (const r of rows) {
    const v = '(' + cols.map((c) => rollLit(r[c], INTEGER_COLS.has(c))).join(',') + ',' + gen + ')';
    const vb = Buffer.byteLength(v, 'utf8') + 1;
    if (headBytes + vb > maxBytes) throw new Error('rollup row too large for one statement');
    if (buf.length && bytes + vb > maxBytes) {
      out.push(head + buf.join(','));
      buf = [];
      bytes = headBytes;
    }
    buf.push(v);
    bytes += vb;
  }
  if (buf.length) out.push(head + buf.join(','));
  return out;
}

/** An engine refusal that a smaller chunk avoids (aggregate memory budget). */
export function isBudgetError(e: unknown): boolean {
  return /resource budget exceeded|memory budget|budget exceeded/i.test(String((e as Error)?.message ?? e));
}

/** Events received in (prevWm, wm], per tenant: the occurred_at span they touch, and how many. */
export function detectStatement(prevWm: string, wm: string): string {
  for (const w of [prevWm, wm]) if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(w)) throw new Error('bad watermark');
  return `SELECT tenant_id, MIN(occurred_at) AS mn, MAX(occurred_at) AS mx, COUNT(*) AS n FROM pm_events WHERE received_at > ${quote(prevWm)} AND received_at <= ${quote(wm)} GROUP BY tenant_id LIMIT 1000`;
}

/** Span of all events up to wm (full rebuild). */
export function spanStatement(wm: string): string {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(wm)) throw new Error('bad watermark');
  return `SELECT MIN(occurred_at) AS mn, MAX(occurred_at) AS mx, COUNT(*) AS n FROM pm_events WHERE received_at <= ${quote(wm)}`;
}

/** Rows of runs that never committed (gen above the committed run). */
export function orphanDeletes(committedRun: number): string[] {
  intOrThrow(committedRun, 'run');
  return ROLLUP_TABLES.map((t) => `DELETE FROM ${t} WHERE gen > ${committedRun}`);
}

/** After run `run` committed [b0, b1): drop the rows it replaced. */
export function supersededDeletes(run: number, b0: number, b1: number): string[] {
  intOrThrow(run, 'run');
  intOrThrow(b0, 'b0');
  intOrThrow(b1, 'b1');
  return ROLLUP_TABLES.map((t) => `DELETE FROM ${t} WHERE gen < ${run} AND bucket >= ${b0} AND bucket < ${b1}`);
}

export interface RollupMeta {
  run: number;
  wm: string;
  b0: number;
  b1: number;
  full: boolean;
  created: string;
}

export const META_LATEST = `SELECT run, wm, b0, b1, full_rebuild, created FROM pm_roll_meta ORDER BY run DESC LIMIT 1`;
export const META_LAST_FULL = `SELECT run, created FROM pm_roll_meta WHERE full_rebuild = 1 ORDER BY run DESC LIMIT 1`;

export function metaInsert(m: RollupMeta, folded: number, ms: number): string {
  for (const [k, v] of [['run', m.run], ['b0', m.b0], ['b1', m.b1], ['folded', folded], ['ms', ms]] as const) intOrThrow(v, k);
  return `INSERT INTO pm_roll_meta (run, wm, b0, b1, full_rebuild, created, folded, ms) VALUES (${m.run}, ${quote(m.wm)}, ${m.b0}, ${m.b1}, ${m.full ? 1 : 0}, ${quote(m.created)}, ${folded}, ${ms})`;
}

/**
 * Keep two days of meta rows (run ids are epoch seconds). The latest row is
 * what readers use; the latest full rebuild's row (at most a day old while the
 * job runs) tells the daily self-heal when it is due.
 */
export function metaPrune(run: number, keepS = 2 * DAY_S): string {
  intOrThrow(run, 'run');
  intOrThrow(keepS, 'keep');
  return `DELETE FROM pm_roll_meta WHERE run < ${run - Math.max(DAY_S + 3_600, keepS)}`;
}

export function metaFromRow(r: Record<string, unknown> | undefined): RollupMeta | null {
  if (!r) return null;
  const run = Number(r.run);
  const b0 = Number(r.b0);
  const b1 = Number(r.b1);
  if (!Number.isSafeInteger(run) || !Number.isSafeInteger(b0) || !Number.isSafeInteger(b1) || r.wm == null) return null;
  return { run, wm: String(r.wm), b0, b1, full: Number(r.full_rebuild) === 1, created: String(r.created ?? '') };
}

// ── planning ────────────────────────────────────────────────────────────────
export interface RefreshPlanInput {
  nowS: number;
  lagS: number;
  prev: RollupMeta | null;
  /** Epoch s of the last committed full rebuild (null: none known). */
  lastFullS: number | null;
  /** A full rebuild was asked for (boot, reclassification, operator). */
  forceFull: boolean;
  fullEveryS: number;
}

export interface RefreshPlan {
  run: number;
  wm: string;
  full: boolean;
  reason: string;
}

/** Run number: epoch seconds, but always above the previous run. */
export function planRun(i: RefreshPlanInput): RefreshPlan {
  const wmS = i.nowS - Math.max(0, Math.floor(i.lagS));
  let wm = tsOf(wmS);
  const run = Math.max(i.nowS, (i.prev?.run ?? 0) + 1);
  let full = false;
  let reason = 'incremental';
  if (!i.prev) {
    full = true;
    reason = 'no rollups yet';
  } else if (i.forceFull) {
    full = true;
    reason = 'requested';
  } else if (i.lastFullS == null || i.nowS - i.lastFullS >= i.fullEveryS) {
    full = true;
    reason = 'daily self-heal';
  }
  // The watermark never moves back (a clock step would otherwise re-fold or skip events).
  if (i.prev && epochOf(wm) < epochOf(i.prev.wm)) wm = i.prev.wm;
  return { run, wm, full, reason };
}

/**
 * [b0, b1) for an incremental run from the per-tenant detection rows (null:
 * nothing new), plus the tenants that got events.
 */
export function touchedRange(rows: Array<Record<string, unknown>>): { b0: number; b1: number; tenants: string[]; events: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  let events = 0;
  let unparsable = false;
  const tenants: string[] = [];
  for (const r of rows) {
    const n = Number(r.n ?? 0);
    if (!n) continue;
    events += n;
    if (r.tenant_id != null) tenants.push(String(r.tenant_id));
    const a = epochOf(r.mn == null ? null : String(r.mn));
    const b = epochOf(r.mx == null ? null : String(r.mx));
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      unparsable = true; // e.g. only NULL occurred_at: those never count; refold everything to be safe
      continue;
    }
    lo = Math.min(lo, a, b);
    hi = Math.max(hi, a, b);
  }
  if (!events) return null;
  if (unparsable || !Number.isFinite(lo)) return { b0: 0, b1: FULL_END, tenants, events };
  return { b0: floorBucket(lo), b1: floorBucket(hi) + BUCKET_S, tenants, events };
}

/** Week-sized [from, to) chunks covering [b0, b1) (full rebuilds fold in several statements). */
export function chunks(b0: number, b1: number, sizeS = 7 * DAY_S): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (b1 <= b0) return out;
  const step = Math.max(BUCKET_S, floorBucket(sizeS));
  for (let a = b0; a < b1; a += step) out.push([a, Math.min(b1, a + step)]);
  return out;
}

// ── reading ─────────────────────────────────────────────────────────────────
/**
 * Visibility predicate for the latest committed run (parameters $runP, $b0P, $b1P).
 * Rows of the latest run's range count only from that run; elsewhere every
 * committed generation (only one survives the run's DELETE).
 */
export function visible(runP: number, b0P: number, b1P: number): string {
  return `gen <= $${runP} AND (bucket < $${b0P} OR bucket >= $${b1P} OR gen = $${runP})`;
}

const CAP_VISITORS = 40_000; // = MAX_VISITORS * 2 in event-store (the live breakdown's LIMIT)
const CAP_FUNNEL = 50_000;

/** Params: $1 tenant, $2 since bucket, $3 run, $4 b0, $5 b1. Same output shape and LIMIT as the live query. */
export const READ_BREAKDOWN_VISITORS = `SELECT anonymous_id, country, country_name, SUM(events) AS events, MAX(any_bot) AS any_bot
  FROM pm_roll_visitor WHERE tenant_id = $1 AND bucket >= $2 AND ${visible(3, 4, 5)}
 GROUP BY anonymous_id, country, country_name LIMIT ${CAP_VISITORS}`;

export const READ_BREAKDOWN_BOTS = `SELECT bot_name, bot_category, bot_verified, SUM(events) AS events
  FROM pm_roll_bot WHERE tenant_id = $1 AND bucket >= $2 AND ${visible(3, 4, 5)}
 GROUP BY bot_name, bot_category, bot_verified ORDER BY events DESC, bot_name, bot_category, bot_verified LIMIT 10`;

export const READ_FUNNEL = `SELECT site, event_type, anonymous_id, SUM(events) AS events
  FROM pm_roll_funnel WHERE tenant_id = $1 AND bucket >= $2 AND ${visible(3, 4, 5)}
 GROUP BY site, event_type, anonymous_id LIMIT ${CAP_FUNNEL}`;

export const FUNNEL_CAP = CAP_FUNNEL;

/** Tenants with activity since `sinceBucket` (whose visitor context the refresh keeps warm). */
export function activeTenantsStatement(sinceBucket: number, limit = 20): string {
  intOrThrow(sinceBucket, 'since');
  intOrThrow(limit, 'limit');
  return `SELECT tenant_id, COUNT(*) AS n FROM pm_roll_visitor WHERE bucket >= ${sinceBucket} GROUP BY tenant_id ORDER BY n DESC LIMIT ${limit}`;
}

// ── settings ────────────────────────────────────────────────────────────────
export interface RollupSettings {
  /** DASHBOARD_ROLLUPS=off: the dashboard reads pm_events live (the old path) and nothing refreshes. */
  enabled: boolean;
  /** Rollups older than this (by their meta row) are not used: the dashboard falls back to the live path. */
  maxAgeMs: number;
  /** Seconds the watermark trails the clock. */
  lagS: number;
  /** Full rebuild at least this often. */
  fullEveryS: number;
}

function num(raw: string | undefined, dflt: number, lo: number, hi: number): number {
  const n = raw == null || raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

export function rollupSettings(env: Record<string, string | undefined> = process.env): RollupSettings {
  return {
    enabled: String(env.DASHBOARD_ROLLUPS ?? '').trim().toLowerCase() !== 'off',
    maxAgeMs: num(env.ROLLUP_MAX_AGE_MS, 10 * 60_000, 60_000, 24 * 3_600_000),
    lagS: num(env.ROLLUP_LAG_S, 30, 0, 600),
    fullEveryS: num(env.ROLLUP_FULL_EVERY_S, DAY_S, 3_600, 30 * DAY_S),
  };
}

/** Use the rollups for this read? (fresh enough and the window maps onto buckets) */
export function canUseRollups(meta: RollupMeta | null, sinceBucket: number | null, nowMs: number, s: RollupSettings): boolean {
  if (!s.enabled || !meta || sinceBucket == null) return false;
  const created = epochOf(meta.created);
  if (!Number.isFinite(created)) return false;
  return nowMs - created * 1000 <= s.maxAgeMs;
}

// ── rebuild requests (process-wide, survives module duplication in a Next build) ──
const REBUILD_KEY = Symbol.for('synapcores.marketing-performance.rollup-rebuild');

/** Ask the next refresh for a full rebuild (e.g. stored events were reclassified). */
export function requestRollupRebuild(reason: string): void {
  (globalThis as unknown as Record<symbol, string | undefined>)[REBUILD_KEY] = reason;
}

/** The pending rebuild request, cleared (null: none). */
export function takeRollupRebuild(): string | null {
  const g = globalThis as unknown as Record<symbol, string | undefined>;
  const r = g[REBUILD_KEY] ?? null;
  g[REBUILD_KEY] = undefined;
  return r;
}

// ── visitor-context warm-keeping ─────────────────────────────────────────────
/**
 * Loading a visitor context costs the engine ~+70-110 MiB for a moment (a
 * window query over the tenant's events), so the refresh doesn't reload it
 * every run around the clock:
 * - while a visitor page used it in the last ACTIVE window: reload once it is
 *   `activeReloadMs` old (every other 2-minute run), so pages never trigger
 *   loads of their own;
 * - when idle: reload once it is `idleReloadMs` old, and keep it servable
 *   (stale, with one background refresh on the next visit) for `staleForMs`,
 *   so the first visitor after a quiet spell still doesn't wait on a cold load.
 */
export interface ContextWarmPolicy {
  activeWindowMs: number;
  activeReloadMs: number;
  idleReloadMs: number;
  freshForMs: number;
  staleForMs: number;
}

export function contextWarmPolicy(maxStaleMs: number): ContextWarmPolicy {
  const freshForMs = Math.max(30_000, Math.min(4 * 60_000, maxStaleMs - 60_000));
  return {
    activeWindowMs: 30 * 60_000,
    activeReloadMs: Math.max(0, freshForMs - 75_000),
    idleReloadMs: 25 * 60_000,
    freshForMs,
    staleForMs: 35 * 60_000,
  };
}

export function shouldPrimeContext(i: { full: boolean; ageMs: number | undefined; lastUseAgoMs: number | undefined; policy: ContextWarmPolicy }): boolean {
  if (i.full || i.ageMs === undefined) return true;
  const active = i.lastUseAgoMs !== undefined && i.lastUseAgoMs < i.policy.activeWindowMs;
  return i.ageMs >= (active ? i.policy.activeReloadMs : i.policy.idleReloadMs);
}
