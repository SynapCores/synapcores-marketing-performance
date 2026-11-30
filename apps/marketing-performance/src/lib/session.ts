import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import { frameworkSessionOf } from '@synapcores/app-framework/auth/session-state';
import { auth } from './auth';
import type { Session } from '@synapcores/app-framework';

/**
 * The signed-in framework session, or null when signed out. Throws
 * SessionUnavailableError when the session could not be looked up (the
 * analytics engine is restarting): the error boundary then shows
 * "Reconnecting…" and retries, instead of sending a signed-in user to /login.
 *
 * Memoised per request with React cache(): the layout and the page of one
 * render share a single lookup (users + memberships + tenants) instead of
 * running it once each. The memo lives only as long as that request, so a
 * revoked membership or a signed-out cookie still takes effect on the next
 * request, exactly as before. Outside a React render (route handlers, server
 * actions) cache() does not memoise and every call looks the session up.
 */
export const getSession = cache(async (): Promise<Session | null> => frameworkSessionOf(await auth()));

export async function requireSession(): Promise<Session> {
  const s = await getSession();
  if (!s) redirect('/login');
  return s;
}
