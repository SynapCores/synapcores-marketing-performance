import 'server-only';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Shared secret for the internal rollup route (POST /api/internal/rollups).
 * The app creates it on first boot (32 random bytes, hex, mode 600) in its
 * state dir; the systemd timer runs as the app user and sends it in the
 * X-Rollup-Token header. Nothing to configure, and it never appears in env,
 * argv or logs. ROLLUP_TOKEN_FILE moves it (default
 * /var/lib/mktperf-app/rollup-refresh.token).
 */
export function rollupTokenFile(env: Record<string, string | undefined> = process.env): string {
  return env.ROLLUP_TOKEN_FILE || '/var/lib/mktperf-app/rollup-refresh.token';
}

/** Create the token file when it doesn't exist. Returns false when it can't be read or created. */
export function ensureRollupToken(): boolean {
  const f = rollupTokenFile();
  try {
    if (readFileSync(f, 'utf8').trim().length >= 32) {
      if (statSync(f).mode & 0o077) chmodSync(f, 0o600); // created by hand with a loose mode
      return true;
    }
  } catch {
    /* missing: create below */
  }
  try {
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(f, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(f, 0o600);
    return true;
  } catch {
    // Lost a race with another process (EEXIST) or no permission: readable now?
    try {
      return readFileSync(f, 'utf8').trim().length >= 32;
    } catch {
      return false;
    }
  }
}

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time check of a presented token against the file. */
export function rollupTokenMatches(presented: string | null | undefined): boolean {
  if (!presented) return false;
  let expected: string;
  try {
    expected = readFileSync(rollupTokenFile(), 'utf8').trim();
  } catch {
    return false;
  }
  if (expected.length < 32) return false;
  return timingSafeEqual(digest(presented.trim()), digest(expected));
}
