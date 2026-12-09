const REFRESH_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1];
    const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

export function getTokenExpiry(token: string): number | null {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') return null;
  return (payload.exp as number) * 1000;
}

/** The shortest refresh lead time: a token is never refreshed sooner than this before its expiry. */
const MIN_REFRESH_THRESHOLD_MS = 30 * 1000;

/**
 * How long before expiry a token is refreshed: 5 minutes for today's 1-hour
 * tokens, a fifth of the lifetime for short ones (TBP-918: Bridge 2027's access
 * tokens live 5 minutes, and a 5-minute lead refreshed each one at once), and
 * never less than 30 seconds.
 */
export function refreshThresholdMs(accessToken: string): number {
  const payload = decodeJwtPayload(accessToken);
  const exp = payload && typeof payload.exp === 'number' ? payload.exp : null;
  const iat = payload && typeof payload.iat === 'number' ? payload.iat : null;
  if (exp === null || iat === null || exp <= iat) return REFRESH_THRESHOLD_MS;
  const lifetimeMs = (exp - iat) * 1000;
  return Math.min(REFRESH_THRESHOLD_MS, Math.max(MIN_REFRESH_THRESHOLD_MS, Math.floor(lifetimeMs / 5)));
}

export function shouldRefreshNow(accessToken: string | null): boolean {
  if (!accessToken) return false;
  const exp = getTokenExpiry(accessToken);
  if (!exp) return false;
  return exp - Date.now() <= refreshThresholdMs(accessToken);
}

export function isTokenExpired(token: string): boolean {
  const exp = getTokenExpiry(token);
  if (!exp) return true;
  return Date.now() >= exp;
}

/** Read the `tid` (tenant) claim from a Bridge access token. Null if missing/malformed. */
export function getTenantId(token: string): string | null {
  const p = decodeJwtPayload(token);
  return p && typeof p.tid === 'string' ? p.tid : null;
}

/**
 * Read the tenantUser (Member) id. Today's Bridge puts it in `sub`; Bridge 2027
 * puts the Member in `mid` and the User in `sub` (TBP-918), so `mid` wins.
 */
export function getTenantUserId(token: string): string | null {
  const p = decodeJwtPayload(token);
  if (p && typeof p.mid === 'string') return p.mid;
  return p && typeof p.sub === 'string' ? p.sub : null;
}

export { REFRESH_THRESHOLD_MS };
