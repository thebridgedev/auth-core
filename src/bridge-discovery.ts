import { bridgeApiRoot } from './api-address.js';
import { createRemoteJWKSet, decodeJwt, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';

/**
 * TBP-918 — Bridge 2027's tokens, for the 0.x SDKs.
 *
 * On Bridge 2027 every app has its own issuer, `<api>/identity-access/apps/<app id>`,
 * which publishes a discovery document with its key set (`jwks_uri`) and the
 * audience its access tokens name (`bridge_access_token_audience`, Bridge's API).
 * Today's bridge-api tokens name the issuer `<api>/auth` and the app id as
 * audience. Until the switch-over both kinds are in use, so the 0.x verifiers
 * keep today's check for today's issuer and use this one for any other: the
 * issuer, audience, key and algorithm of a Bridge 2027 token are always checked,
 * never relaxed.
 */

/** The discovery fields this SDK reads. */
export interface BridgeDiscovery {
  readonly issuer: string;
  readonly jwks_uri: string;
  readonly introspection_endpoint?: string;
  readonly token_endpoint?: string;
  /** The audience the app's access tokens name: Bridge's API. */
  readonly bridge_access_token_audience: string;
  readonly bridge_app?: string;
  /** Bridge's hosted sign-in page for this app (`bridge_endpoints['2'].sign_in_page`), when the app uses it. */
  readonly sign_in_page?: string;
}

/** Bridge 2027 signs access and ID tokens with PS256 only. */
export const BRIDGE_TOKEN_ALGORITHMS = ['PS256'];

const trim = (url: string): string => url.replace(/\/+$/, '');
/** Bridge 2027's discovery is at the API's root, never under /legacy (TBP-1279). */
const root = (url: string): string => bridgeApiRoot(url);

/** The app's issuer on Bridge 2027, under the API's address. */
export function bridgeIssuerFor(apiBaseUrl: string, appId: string): string {
  return `${root(apiBaseUrl)}/identity-access/apps/${encodeURIComponent(appId)}`;
}

/** Where the app's discovery document is published. */
export function discoveryUrlFor(apiBaseUrl: string, appId: string): string {
  return `${bridgeIssuerFor(apiBaseUrl, appId)}/.well-known/openid-configuration`;
}

/** The API base an SDK's `<api>/auth` issuer stands for: today's SDKs only know that one. */
export function apiBaseFromAuthBase(authBaseUrl: string | undefined): string | undefined {
  if (!authBaseUrl) return undefined;
  const trimmed = trim(authBaseUrl);
  return trimmed.endsWith('/auth') ? trimmed.slice(0, -'/auth'.length) : undefined;
}

/** Thrown when a Bridge 2027 token cannot be checked, or is refused. */
export class BridgeTokenError extends Error {
  constructor(
    message: string,
    /** `DISCOVERY_UNAVAILABLE` | `APP_MISMATCH` | `TOKEN_INVALID` */
    public readonly code: string,
  ) {
    super(message);
    this.name = 'BridgeTokenError';
  }
}

const originOf = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null;
  } catch {
    return null;
  }
};

/**
 * A discovery document is used only when it names this app's issuer, on the API's
 * own address, and its key set and introspection endpoint on that same address.
 */
export function validDiscovery(doc: unknown, apiBaseUrl: string, appId: string): BridgeDiscovery | null {
  if (!doc || typeof doc !== 'object') return null;
  const d = doc as Record<string, unknown>;
  const api = originOf(apiBaseUrl);
  if (api === null) return null;
  if (typeof d.issuer !== 'string' || originOf(d.issuer) !== api) return null;
  if (!trim(d.issuer).endsWith(`/identity-access/apps/${encodeURIComponent(appId)}`)) return null;
  if (typeof d.jwks_uri !== 'string' || originOf(d.jwks_uri) !== api) return null;
  if (typeof d.bridge_access_token_audience !== 'string' || d.bridge_access_token_audience === '') return null;
  if (d.bridge_app !== undefined && d.bridge_app !== appId) return null;
  if (d.introspection_endpoint !== undefined && (typeof d.introspection_endpoint !== 'string' || originOf(d.introspection_endpoint) !== api)) return null;
  return {
    issuer: d.issuer,
    jwks_uri: d.jwks_uri,
    bridge_access_token_audience: d.bridge_access_token_audience,
    ...(typeof d.introspection_endpoint === 'string' ? { introspection_endpoint: d.introspection_endpoint } : {}),
    ...(typeof d.token_endpoint === 'string' ? { token_endpoint: d.token_endpoint } : {}),
    ...(typeof d.bridge_app === 'string' ? { bridge_app: d.bridge_app } : {}),
    ...signInPageOf(d),
  };
}

/** The hosted page, from Bridge 2027's own endpoint list: an https address (http only on localhost). */
function signInPageOf(d: Record<string, unknown>): { sign_in_page?: string } {
  const endpoints = d.bridge_endpoints as Record<string, Record<string, unknown> | undefined> | undefined;
  const page = endpoints?.['2']?.sign_in_page;
  if (typeof page !== 'string') return {};
  try {
    const url = new URL(page);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (local && url.protocol === 'http:') ? { sign_in_page: url.href } : {};
  } catch {
    return {};
  }
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_RETRY_MS = 30 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;

type RemoteJwks = ReturnType<typeof createRemoteJWKSet>;

/**
 * Discovery documents and key sets, cached: a document for an hour (a failed read
 * is asked again after 30 s), a key set client for an hour (jose refetches it on
 * an unknown key id).
 */
export class BridgeDiscoveryCache {
  private readonly docs = new Map<string, { doc: BridgeDiscovery | null; at: number; pending?: Promise<BridgeDiscovery | null> }>();
  private readonly keySets = new Map<string, { jwks: RemoteJwks; at: number }>();

  async get(apiBaseUrl: string, appId: string): Promise<BridgeDiscovery | null> {
    const key = `${trim(apiBaseUrl)} ${appId}`;
    const now = Date.now();
    const cached = this.docs.get(key);
    if (cached?.pending) return cached.pending;
    if (cached && now - cached.at < (cached.doc ? DISCOVERY_TTL_MS : DISCOVERY_RETRY_MS)) return cached.doc;
    const pending = (async () => {
      try {
        const response = await fetch(discoveryUrlFor(apiBaseUrl, appId), { headers: { accept: 'application/json' } });
        if (!response.ok) return null;
        return validDiscovery(await response.json(), apiBaseUrl, appId);
      } catch {
        return null;
      }
    })();
    this.docs.set(key, { doc: cached?.doc ?? null, at: cached?.at ?? 0, pending });
    const doc = await pending;
    this.docs.set(key, { doc, at: Date.now() });
    return doc;
  }

  keySet(url: string): RemoteJwks {
    const cached = this.keySets.get(url);
    if (cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.jwks;
    const jwks = createRemoteJWKSet(new URL(url));
    this.keySets.set(url, { jwks, at: Date.now() });
    return jwks;
  }
}

/** One cache per process, shared by every verifier of this SDK. */
export const sharedDiscovery = new BridgeDiscoveryCache();

/** The unverified `iss` of a token, only to pick which check runs; null when it is not a JWT. */
export function peekIssuer(token: string): string | null {
  try {
    const iss = decodeJwt(token).iss;
    return typeof iss === 'string' ? iss : null;
  } catch {
    return null;
  }
}

/** Whether a key is a Bridge 2027 key (`bk.<app>.<id>.<secret>`), and its app. */
export function bridgeKeyApp(key: string): string | null {
  const match = /^bk\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.[^.]+\.[^.]+$/.exec(key);
  return match ? match[1] : null;
}

/**
 * Today's claim names on a Bridge 2027 access token, next to its own:
 * - `sub` is the Member (today's `sub` was the tenant user, the Member), and the
 *   User moves to `uid`; a token with no `mid` keeps its `sub`.
 * - `tenant_id` repeats `tid`.
 * Nothing else is made up: claims Bridge 2027 does not put in a token (email,
 * plan) stay absent.
 */
export function todaysAccessClaims<T extends JWTPayload>(payload: T): T & { uid?: string; tenant_id?: string } {
  const mid = typeof payload.mid === 'string' ? payload.mid : undefined;
  const tid = typeof payload.tid === 'string' ? payload.tid : undefined;
  return {
    ...payload,
    ...(mid !== undefined ? { sub: mid, uid: payload.sub } : {}),
    ...(tid !== undefined && payload.tenant_id === undefined ? { tenant_id: tid } : {}),
  };
}

export interface BridgeTokenCheck {
  /** The API's address, as the SDK is configured: `https://api.thebridge.dev`. */
  readonly apiBaseUrl: string;
  /**
   * The app whose tokens are accepted. Undefined accepts any app's (bridge-nestjs's
   * `acceptTokensFromAnyApp`): the token's own `aid` picks the app, and its issuer,
   * keys and audience are then checked as that app's.
   */
  readonly appId: string | undefined;
  readonly cache?: BridgeDiscoveryCache;
}

/**
 * Verify a Bridge 2027 access token: the app's issuer and key set from its
 * discovery document, the audience it names, PS256, the type `at+jwt`, and `aid`
 * equal to the app. Returns the claims with today's names added
 * ({@link todaysAccessClaims}). Throws jose's errors for a bad token, and
 * {@link BridgeTokenError} when the app is wrong or discovery cannot be read.
 */
export async function verifyBridgeAccessToken(token: string, check: BridgeTokenCheck): Promise<JWTPayload & { uid?: string; tenant_id?: string }> {
  const cache = check.cache ?? sharedDiscovery;
  let claimedApp: unknown;
  try {
    claimedApp = decodeJwt(token).aid;
  } catch {
    throw new joseErrors.JWTInvalid('Invalid token');
  }
  const appId = check.appId ?? (typeof claimedApp === 'string' ? claimedApp : undefined);
  if (!appId) throw new BridgeTokenError('The token names no app.', 'TOKEN_INVALID');
  if (claimedApp !== appId) throw new BridgeTokenError('Token issued for a different app', 'APP_MISMATCH');
  const doc = await cache.get(check.apiBaseUrl, appId);
  if (!doc) throw new BridgeTokenError("Bridge's discovery document could not be read.", 'DISCOVERY_UNAVAILABLE');
  const { payload } = await jwtVerify(token, cache.keySet(doc.jwks_uri), {
    issuer: doc.issuer,
    audience: doc.bridge_access_token_audience,
    algorithms: BRIDGE_TOKEN_ALGORITHMS,
    typ: 'at+jwt',
  });
  if (payload.aid !== appId) throw new BridgeTokenError('Token issued for a different app', 'APP_MISMATCH');
  return todaysAccessClaims(payload);
}

/**
 * Verify a Bridge 2027 ID token for `appId`: the app's issuer and key set from
 * discovery, audience the app id, PS256.
 */
export async function verifyBridgeIdToken(token: string, apiBaseUrl: string, appId: string, cache: BridgeDiscoveryCache = sharedDiscovery): Promise<JWTPayload> {
  const doc = await cache.get(apiBaseUrl, appId);
  if (!doc) throw new BridgeTokenError("Bridge's discovery document could not be read.", 'DISCOVERY_UNAVAILABLE');
  const { payload } = await jwtVerify(token, cache.keySet(doc.jwks_uri), {
    issuer: doc.issuer,
    audience: appId,
    algorithms: BRIDGE_TOKEN_ALGORITHMS,
  });
  return payload;
}
