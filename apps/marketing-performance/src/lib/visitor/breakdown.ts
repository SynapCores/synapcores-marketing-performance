/**
 * The dashboard's "Visitors — last 30 days" numbers from grouped rows. Pure, so
 * the live path (pm_events) and the rollup path (pm_roll_*) share it and can't
 * drift apart.
 */
import type { KindVerdict, VisitorKind } from './kinds';

export interface VisitorBreakdown {
  since: string;
  humans: { visitors: number; events: number };
  bots: { visitors: number; events: number };
  internal: { visitors: number; events: number };
  suspected: { visitors: number; events: number };
  countries: Array<{ country: string; country_name: string; visitors: number }>;
  bots_by_name: Array<{ bot_name: string; bot_category: string; bot_verified: string | null; events: number }>;
}

type Row = Record<string, unknown>;
const asStr = (v: unknown) => (v == null ? null : String(v));

/**
 * perVisitor: (anonymous_id, country, country_name, events, any_bot) rows of the window;
 * bots: (bot_name, bot_category, bot_verified, events) rows, busiest first;
 * kindOf: the visitor-context verdict (undefined → bot flag decides, as on every visitor page).
 */
export function reduceBreakdown(
  since: string,
  perVisitor: Row[],
  bots: Row[],
  kindOf: (id: string) => KindVerdict | undefined,
): VisitorBreakdown {
  const acc: Record<VisitorKind, { ids: Set<string>; events: number }> = {
    human: { ids: new Set(), events: 0 }, bot: { ids: new Set(), events: 0 }, internal: { ids: new Set(), events: 0 }, suspected: { ids: new Set(), events: 0 },
  };
  const countryIds = new Map<string, { name: string; ids: Set<string> }>();
  for (const r of perVisitor) {
    const id = String(r.anonymous_id);
    const k = kindOf(id)?.kind ?? (Number(r.any_bot ?? 0) > 0 ? 'bot' : 'human');
    acc[k].ids.add(id);
    acc[k].events += Number(r.events ?? 0);
    if (k === 'human' && r.country) {
      const c = countryIds.get(String(r.country)) ?? { name: String(r.country_name ?? r.country), ids: new Set<string>() };
      c.ids.add(id);
      countryIds.set(String(r.country), c);
    }
  }
  const pack = (k: VisitorKind) => ({ visitors: acc[k].ids.size, events: acc[k].events });
  return {
    since,
    humans: pack('human'),
    bots: pack('bot'),
    internal: pack('internal'),
    suspected: pack('suspected'),
    countries: [...countryIds.entries()]
      .map(([country, c]) => ({ country, country_name: c.name, visitors: c.ids.size }))
      // Ties: by country code, so the top 10 doesn't depend on the order the engine returned rows in.
      .sort((x, y) => y.visitors - x.visitors || x.country.localeCompare(y.country))
      .slice(0, 10),
    bots_by_name: bots.map((r) => ({ bot_name: String(r.bot_name ?? 'Unknown'), bot_category: String(r.bot_category ?? 'other'), bot_verified: asStr(r.bot_verified), events: Number(r.events ?? 0) })),
  };
}
