/**
 * Client-consistency signals that mark a visitor "suspected" even when nothing
 * in the user agent says bot. Pure, so it is unit tested directly.
 *
 *   geo-blocked page  a pageview from outside the U.S. on a page the site only
 *                     serves to U.S. visitors (werkor.us US-only gate). The
 *                     server 403s those requests, so the event can only come
 *                     from a scraped copy of the page or a forged beacon.
 *   timezone          the browser's timezone sits on another continent than the
 *                     IP's country (e.g. Asia/Shanghai from a Frankfurt IP):
 *                     typical of a scraper rotating proxies. Only on U.S.-market
 *                     sites (a site with US-only pages): on a global site such as
 *                     synapcores.com that is a developer on a VPN, a real visitor.
 *   outdated iOS      iOS 13 and older. Real iPhones that old are rare by now;
 *                     DevTools / Puppeteer iPhone emulation still sends iOS 13.
 *
 * US-only pages are configured by VISITOR_US_ONLY_PAGES ("site path-prefix"
 * entries, comma/newline separated; a trailing * is a prefix, otherwise the
 * path must match exactly, with or without a trailing slash). Unset → the
 * werkor.us defaults below; "off" disables the check.
 */

/** Countries the werkor.us gate lets through: the U.S. and its territories. */
export const US_COUNTRIES = new Set(['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM']);

export const DEFAULT_US_ONLY_PAGES = [
  'werkor.us /login',
  'werkor.us /signup',
  'werkor.us /supplier-signup',
  'werkor.us /homes/contractors*',
  'werkor.us /homes/find-a-pro*',
  'werkor.us /homes/pros/*',
  'werkor.us /company/*',
].join(',');

export interface PageRule { site: string; path: string; prefix: boolean }

export function parseUsOnlyPages(raw: string | undefined): PageRule[] {
  const src = raw === undefined || raw.trim() === '' ? DEFAULT_US_ONLY_PAGES : raw;
  if (src.trim().toLowerCase() === 'off') return [];
  const out: PageRule[] = [];
  for (const entry of src.split(/[,\n]/)) {
    const [site, path] = entry.trim().split(/\s+/);
    if (!site || !path || !path.startsWith('/')) continue;
    const prefix = path.endsWith('*');
    out.push({ site: site.toLowerCase(), path: prefix ? path.slice(0, -1) : path.replace(/\/+$/, '') || '/', prefix });
  }
  return out;
}

export function isUsOnlyPage(rules: PageRule[], site: string | null, path: string | null): boolean {
  if (!site || !path) return false;
  const s = site.toLowerCase().replace(/^www\./, '');
  const p = path.split('?')[0]!;
  const bare = p.replace(/\/+$/, '') || '/';
  return rules.some((r) => r.site === s && (r.prefix ? p.startsWith(r.path) || bare === r.path.replace(/\/+$/, '') : bare === r.path));
}

/** IANA timezone area → the countries that plausibly use it (only countries we see; unknown → no verdict). */
const AREA_COUNTRIES: Record<string, string> = {
  America: 'US CA MX BR AR CO CL PE VE EC BO PY UY GT HN SV NI CR PA CU DO HT JM TT BS BB PR GU VI BZ GY SR',
  Europe: 'GB IE FR DE NL BE LU ES PT IT MT CH AT PL CZ SK HU RO BG GR SE NO FI DK IS EE LV LT UA BY MD RU RS HR SI BA ME MK AL CY TR GE AM AZ KZ',
  Asia: 'CN HK MO TW JP KR KP IN PK BD LK NP SG MY ID PH TH VN KH LA MM IL PS JO LB SY IQ IR SA AE QA KW BH OM YE AF UZ TM TJ KG MN RU KZ TR GE AM AZ CY',
  Africa: 'ZA NG EG KE MA DZ TN LY GH CI SN ET TZ UG RW CM AO MZ ZW ZM NA BW SD',
  Australia: 'AU',
  Pacific: 'NZ FJ PG US AS GU MP UM',
  Atlantic: 'PT ES IS GB BM CV FO',
  Indian: 'MU MV SC RE MG IN',
};
const AREA_SETS = new Map(Object.entries(AREA_COUNTRIES).map(([a, l]) => [a, new Set(l.split(' '))]));
const KNOWN = new Set(Object.values(AREA_COUNTRIES).join(' ').split(' '));

/** "Asia/Shanghai vs DE" when the timezone's area doesn't fit the IP country; null when consistent or unknown. */
export function timezoneMismatch(country: string | null, timezone: string | null): string | null {
  if (!country || !timezone || !KNOWN.has(country)) return null;
  const area = timezone.split('/')[0]!;
  const set = AREA_SETS.get(area);
  if (!set || set.has(country)) return null;
  // An Americas timezone on a foreign IP is usually a U.S. visitor on a VPN or travelling: not a signal.
  if (area === 'America') return null;
  return `browser timezone ${timezone} vs IP country ${country}`;
}

export function outdatedMobileOs(os: string | null, osVersion: string | null): string | null {
  if (os !== 'iOS' && os !== 'iPadOS') return null;
  const v = Number.parseInt(osVersion ?? '', 10);
  return Number.isFinite(v) && v > 0 && v <= 13 ? `outdated ${os} ${v} (emulated device)` : null;
}

export interface SignalInput {
  site: string | null;
  country: string | null;
  timezone: string | null;
  os: string | null;
  os_version: string | null;
  /** Non-U.S. pageviews: site + path + country. */
  foreign_pages: Array<{ site: string | null; path: string | null; country: string | null }>;
}

export function suspicionReason(p: SignalInput, usOnly: PageRule[]): string | null {
  for (const f of p.foreign_pages) {
    if (f.country && !US_COUNTRIES.has(f.country) && isUsOnlyPage(usOnly, f.site, f.path)) {
      return `${f.country} pageview on US-only page ${f.path} (the site blocks that region)`;
    }
  }
  const site = (p.site ?? '').toLowerCase().replace(/^www\./, '');
  const usMarket = usOnly.some((r) => r.site === site);
  return (usMarket ? timezoneMismatch(p.country, p.timezone) : null) ?? outdatedMobileOs(p.os, p.os_version);
}
