import { NextResponse } from 'next/server';
import { checkParity, refreshRollups } from '@/lib/rollups/store';
import { rollupSettings } from '@/lib/rollups/plan';
import { rollupTokenMatches } from '@/lib/rollups/token';
import { isDirectLoopback } from '@/lib/rollups/direct';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Internal: dashboard rollup refresh (the systemd timer) and parity check.
 *
 *   POST /api/internal/rollups                      refresh (incremental)
 *   POST /api/internal/rollups?full=1               full rebuild
 *   POST /api/internal/rollups?check=1&days=1,7,30  compare rollup vs live cards
 *
 * Only for direct loopback calls with the token from the app's state dir
 * (lib/rollups/token.ts); anything else gets a plain 404, token or not.
 * "Direct": Next fills X-Forwarded-For with the socket address and
 * X-Forwarded-Proto with http only when they are absent, so a direct call has
 * exactly one loopback address there. Through Apache the header carries the
 * client's address (Apache appends it to any value the client sent), the
 * proto is https and Apache adds X-Forwarded-Server.
 */
// One journal line per full rebuild or slow run, and an hourly summary of the rest.
const LOG_KEY = Symbol.for('synapcores.marketing-performance.rollup-log');
type RunLog = { since: number; runs: number; events: number; maxMs: number; phases: Record<string, number> };
function logRun(r: Awaited<ReturnType<typeof refreshRollups>>) {
  const g = globalThis as unknown as Record<symbol, RunLog | undefined>;
  const l = (g[LOG_KEY] ??= { since: Date.now(), runs: 0, events: 0, maxMs: 0, phases: {} });
  l.runs++;
  for (const [k, v] of Object.entries(r.phases)) l.phases[k] = (l.phases[k] ?? 0) + v;
  l.events += r.events;
  l.maxMs = Math.max(l.maxMs, r.ms);
  if (r.full || r.ms > 10_000) {
    const range = r.range ? `${r.range[0]}..${r.range[1]}` : 'none';
    console.log(
      `[rollups] run ${r.run} ${r.full ? 'full' : 'incremental'} (${r.reason}): ${r.events} event(s), range ${range}, ${r.folded} row(s) folded, ` +
        `${r.contexts.length} context(s) warmed, ${r.statements} statements, ${r.ms} ms`,
    );
  }
  if (Date.now() - l.since >= 3_600_000) {
    const avg = Object.entries(l.phases).map(([k, v]) => `${k} ${Math.round(v / l.runs)}`).join(', ');
    console.log(`[rollups] last hour: ${l.runs} run(s), ${l.events} new event(s) folded, slowest ${l.maxMs} ms, average ms per run: ${avg}; latest run ${r.run}`);
    g[LOG_KEY] = { since: Date.now(), runs: 0, events: 0, maxMs: 0, phases: {} };
  }
}

function notFound() {
  return new NextResponse('Not Found', { status: 404 });
}

export async function POST(req: Request) {
  if (!isDirectLoopback(req.headers)) return notFound();
  if (!rollupTokenMatches(req.headers.get('x-rollup-token'))) return notFound();
  if (!rollupSettings().enabled) return NextResponse.json({ ok: false, error: 'DASHBOARD_ROLLUPS=off' }, { status: 409 });
  const url = new URL(req.url);
  try {
    if (url.searchParams.get('check') === '1') {
      const days = (url.searchParams.get('days') ?? '1,7,30,90')
        .split(',')
        .map((d) => Number(d))
        .filter((d) => Number.isInteger(d) && d >= 1 && d <= 3650)
        .slice(0, 12);
      if (!days.length) return NextResponse.json({ ok: false, error: 'no valid days' }, { status: 400 });
      const tenant = url.searchParams.get('tenant');
      const r = await checkParity({ days, tenants: tenant ? [tenant] : undefined });
      if (!r.cases.length) return NextResponse.json({ ...r, ok: false, error: 'no tenants to check' }, { status: 409 });
      if (!r.ok) console.error(`[rollups] parity check FAILED: ${r.cases.filter((c) => !c.ok).length} of ${r.cases.length} case(s) differ`);
      return NextResponse.json(r, { status: r.ok ? 200 : 409 });
    }
    const r = await refreshRollups({ full: url.searchParams.get('full') === '1' });
    logRun(r);
    return NextResponse.json(r);
  } catch (e) {
    console.error('[rollups] refresh failed:', (e as Error)?.message ?? e);
    return NextResponse.json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) }, { status: 500 });
  }
}
