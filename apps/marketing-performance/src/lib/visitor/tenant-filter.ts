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
 * PM_TENANT_FILTER=plain switches back to `tenant_id = $n` without a release
 * (for an engine where the index path is the faster one).
 */
export type TenantFilterMode = 'scan' | 'plain';

export function tenantFilterMode(env: Record<string, string | undefined> = process.env): TenantFilterMode {
  return String(env.PM_TENANT_FILTER ?? '').trim().toLowerCase() === 'plain' ? 'plain' : 'scan';
}

/** `COALESCE(tenant_id, '') = $n` (default) or `tenant_id = $n` (PM_TENANT_FILTER=plain). */
export function tenantMatch(n: number, mode: TenantFilterMode = tenantFilterMode()): string {
  if (!Number.isInteger(n) || n < 1) throw new Error('bad parameter index');
  return mode === 'plain' ? `tenant_id = $${n}` : `COALESCE(tenant_id, '') = $${n}`;
}
