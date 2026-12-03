/**
 * The tenant predicate for reads on `pm_events`.
 *
 * Why not plain `tenant_id = $1`: on SynapCores 2.5.1 a bare equality on
 * tenant_id makes the planner read through idx_pm_events_tenant. For a
 * workspace that owns most rows that path is several times slower than a plain
 * scan: measured at 39.7k rows, every whole-tenant aggregate behind the
 * Visitors / UTM / Installs / dashboard pages took 0.7-0.9 s warm and 1.7-2.5 s
 * on first touch, against 0.08-0.19 s for the same statement written as
 * `COALESCE(tenant_id, '') = $1`, which the planner can't map to the index.
 * The rows are identical (tenant_id is NOT NULL, so COALESCE changes nothing;
 * checked with two tenants). Lookups by anonymous_id still use their own index
 * (visitor detail ~3 ms, the 200-visitor lookups ~95 ms, unchanged).
 *
 * PM_TENANT_FILTER switches the form without a release:
 *   (unset)  `COALESCE(tenant_id, '') = $n`  scan (default)
 *   concat   `tenant_id || '' = $n`          scan, other spelling (in case an engine folds COALESCE on a NOT NULL column)
 *   plain    `tenant_id = $n`                index (for an engine where the index path is the faster one)
 */
export type TenantFilterMode = 'scan' | 'concat' | 'plain';

export function tenantFilterMode(env: Record<string, string | undefined> = process.env): TenantFilterMode {
  const v = String(env.PM_TENANT_FILTER ?? '').trim().toLowerCase();
  return v === 'plain' ? 'plain' : v === 'concat' ? 'concat' : 'scan';
}

/** The predicate for parameter $n in the given (default: configured) form. */
export function tenantMatch(n: number, mode: TenantFilterMode = tenantFilterMode()): string {
  if (!Number.isInteger(n) || n < 1) throw new Error('bad parameter index');
  if (mode === 'plain') return `tenant_id = $${n}`;
  if (mode === 'concat') return `tenant_id || '' = $${n}`;
  return `COALESCE(tenant_id, '') = $${n}`;
}

/** One line for the boot log: which form is active. */
export function describeTenantFilter(mode: TenantFilterMode = tenantFilterMode()): string {
  return `[pm-events] tenant filter: ${mode} (${tenantMatch(1, mode)}); PM_TENANT_FILTER=plain|concat switches it`;
}
