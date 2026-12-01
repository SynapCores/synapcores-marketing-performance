import { Suspense } from 'react';
import { AppPageHeader, Card, CardContent, CardHeader, CardTitle } from '@synapcores/app-framework';
import { requireSession } from '@/lib/session';
import VisitorCard from './VisitorCard';
import FunnelCard from './FunnelCard';
import { WarehouseBottom, WarehouseTop } from './sections';

export const dynamic = 'force-dynamic';

/** Placeholder while a card streams in (same card chrome, so nothing jumps). */
function Pending({ title, height = 'h-40' }: { title?: string; height?: string }) {
  return (
    <Card aria-busy="true">
      {title ? <CardHeader><CardTitle>{title}</CardTitle></CardHeader> : null}
      <CardContent className={title ? '' : 'pt-5'}>
        <div className={`${height} w-full animate-pulse rounded bg-muted/40`} />
      </CardContent>
    </Card>
  );
}

/**
 * The shell (header) renders as soon as the session is known; every card
 * streams in on its own, so a slow read only holds up its own card. The
 * visitor and funnel cards read the dashboard rollups (lib/rollups).
 */
export default async function DashboardPage() {
  const session = await requireSession();
  const tenantId = session.tenant?.id;
  return (
    <div className="space-y-6">
      <AppPageHeader title="Dashboard" description="True ROAS and 90-day LTV across Facebook, TikTok and Google." />
      <Suspense fallback={<Pending height="h-20" />}>
        <WarehouseTop tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={<Pending title="Visitors — last 30 days" />}>
        <VisitorCard tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={<Pending title="Conversion funnel — last 30 days" />}>
        <FunnelCard tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={null}>
        <WarehouseBottom tenantId={tenantId} />
      </Suspense>
    </div>
  );
}
