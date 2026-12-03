/**
 * Is this request a direct loopback call (the systemd timer), not one that
 * came through Apache? Next fills X-Forwarded-For with the socket address and
 * X-Forwarded-Proto with http only when they are absent, so a direct call has
 * exactly one loopback address there. Through Apache the header carries the
 * client's address (Apache appends it to any value the client sent), the
 * proto is https and Apache adds X-Forwarded-Server. Plain module (tested).
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isDirectLoopback(h: { has(name: string): boolean; get(name: string): string | null }): boolean {
  if (h.has('x-forwarded-server') || h.has('forwarded') || h.has('x-real-ip')) return false;
  const proto = h.get('x-forwarded-proto');
  if (proto != null && proto !== 'http') return false;
  const xff = h.get('x-forwarded-for');
  return xff != null && LOOPBACK.has(xff.trim());
}

