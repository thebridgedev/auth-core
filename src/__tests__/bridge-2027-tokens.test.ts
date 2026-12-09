import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import {
  BridgeDiscoveryCache,
  BridgeTokenError,
  bridgeKeyApp,
  todaysAccessClaims,
  validDiscovery,
  verifyBridgeAccessToken,
  verifyBridgeIdToken,
} from '../bridge-discovery.js';
import { JwksService, TokenVerificationError } from '../backend/jwks-service.js';
import { challengeOf, pkceVerifier, sha256, startPkce } from '../pkce.js';
import { getTenantUserId } from '../token-utils.js';

// TBP-918 — the 0.x SDKs accept Bridge 2027's tokens: the app's own issuer, keys
// and audience come from its discovery document, and nothing is checked less.

const API = 'https://api.example.com';
const APP = 'app1';
const ISSUER = `${API}/identity-access/apps/${APP}`;
const AUDIENCE = API;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const JWKS = `${API}/v2/identity-access/apps/${APP}/jwks.json`;
const INTROSPECT = `${API}/v2/identity-access/apps/${APP}/introspect`;

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('PS256', { extractable: true });
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'PS256', use: 'sig' };
  otherKey = (await generateKeyPair('PS256')).privateKey;
});

function doc(overrides: Record<string, unknown> = {}) {
  return {
    issuer: ISSUER,
    jwks_uri: JWKS,
    introspection_endpoint: INTROSPECT,
    token_endpoint: `${API}/v2/identity-access/apps/${APP}/token`,
    bridge_access_token_audience: AUDIENCE,
    bridge_app: APP,
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let discovery: Record<string, unknown> | null;
let introspection: Record<string, unknown>;

beforeEach(() => {
  discovery = doc();
  introspection = { active: true, type: 'api', sub: 'key1', appId: APP, tenantId: 'w1', privileges: ['a'], exp: 1999999999 };
  fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === DISCOVERY) return discovery ? Response.json(discovery) : new Response('', { status: 503 });
    if (url === JWKS) return Response.json({ keys: [jwk] });
    if (url === INTROSPECT && init?.method === 'POST') return Response.json(introspection);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function accessToken(claims: Record<string, unknown> = {}, options: { key?: CryptoKey; typ?: string; alg?: string; iss?: string; aud?: string; exp?: string } = {}) {
  return new SignJWT({ aid: APP, tid: 'w1', mid: 'member1', role: 'OWNER', privileges: ['a'], sid: 's1', ...claims })
    .setProtectedHeader({ alg: options.alg ?? 'PS256', kid: 'k1', typ: options.typ ?? 'at+jwt' })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? AUDIENCE)
    .setSubject('user1')
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m')
    .sign(options.key ?? privateKey);
}

describe('Bridge 2027 access tokens (TBP-918)', () => {
  it('accepts a token of the app, from its discovery document, with today\'s claim names added', async () => {
    const claims = await verifyBridgeAccessToken(await accessToken(), { apiBaseUrl: API, appId: APP, cache: new BridgeDiscoveryCache() });
    expect(claims.sub).toBe('member1');
    expect(claims.uid).toBe('user1');
    expect(claims.tenant_id).toBe('w1');
    expect(claims.tid).toBe('w1');
  });

  it('refuses another audience, issuer, key, algorithm or type', async () => {
    const check = { apiBaseUrl: API, appId: APP, cache: new BridgeDiscoveryCache() };
    await expect(verifyBridgeAccessToken(await accessToken({}, { aud: APP }), check)).rejects.toThrow();
    await expect(verifyBridgeAccessToken(await accessToken({}, { iss: `${API}/auth` }), check)).rejects.toThrow();
    await expect(verifyBridgeAccessToken(await accessToken({}, { key: otherKey }), check)).rejects.toThrow();
    await expect(verifyBridgeAccessToken(await accessToken({}, { typ: 'JWT' }), check)).rejects.toThrow();
    await expect(verifyBridgeAccessToken(await accessToken({}, { exp: '-1m' }), check)).rejects.toThrow();
  });

  it('refuses a token of another app, and in any-app mode checks a token as the app it names', async () => {
    await expect(verifyBridgeAccessToken(await accessToken({ aid: 'app2' }), { apiBaseUrl: API, appId: APP, cache: new BridgeDiscoveryCache() })).rejects.toMatchObject({ code: 'APP_MISMATCH' });
    const any = await verifyBridgeAccessToken(await accessToken(), { apiBaseUrl: API, appId: undefined, cache: new BridgeDiscoveryCache() });
    expect(any.aid).toBe(APP);
    // app2's discovery is not served: nothing is accepted for it.
    await expect(verifyBridgeAccessToken(await accessToken({ aid: 'app2' }), { apiBaseUrl: API, appId: undefined, cache: new BridgeDiscoveryCache() })).rejects.toMatchObject({ code: 'DISCOVERY_UNAVAILABLE' });
  });

  it('fails closed when discovery cannot be read', async () => {
    discovery = null;
    await expect(verifyBridgeAccessToken(await accessToken(), { apiBaseUrl: API, appId: APP, cache: new BridgeDiscoveryCache() })).rejects.toBeInstanceOf(BridgeTokenError);
  });

  it('uses a discovery document only when it names this app on the API\'s own address', () => {
    expect(validDiscovery(doc(), API, APP)).not.toBeNull();
    expect(validDiscovery(doc({ issuer: 'https://evil.example/identity-access/apps/app1' }), API, APP)).toBeNull();
    expect(validDiscovery(doc({ issuer: `${API}/identity-access/apps/app2` }), API, APP)).toBeNull();
    expect(validDiscovery(doc({ jwks_uri: 'https://evil.example/jwks.json' }), API, APP)).toBeNull();
    expect(validDiscovery(doc({ introspection_endpoint: 'https://evil.example/introspect' }), API, APP)).toBeNull();
    expect(validDiscovery(doc({ bridge_access_token_audience: undefined }), API, APP)).toBeNull();
    expect(validDiscovery(doc({ bridge_app: 'app2' }), API, APP)).toBeNull();
  });

  it('checks an ID token against the app id as audience', async () => {
    const id = await new SignJWT({ email: 'a@example.com', email_verified: true, sid: 's1' })
      .setProtectedHeader({ alg: 'PS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(APP)
      .setSubject('user1')
      .setExpirationTime('5m')
      .sign(privateKey);
    expect((await verifyBridgeIdToken(id, API, APP, new BridgeDiscoveryCache())).email).toBe('a@example.com');
    await expect(verifyBridgeIdToken(await accessToken(), API, APP, new BridgeDiscoveryCache())).rejects.toThrow();
  });

  it('keeps a token with no Member as it is', () => {
    expect(todaysAccessClaims({ sub: 'k1', aid: APP })).toEqual({ sub: 'k1', aid: APP });
  });
});

describe('JwksService with Bridge 2027 (TBP-918)', () => {
  const service = () =>
    new JwksService({
      jwksUrl: `${API}/auth/.well-known/jwks.json`,
      introspectionUrl: `${API}/account/api-token/introspect`,
      issuer: `${API}/auth`,
      audience: APP,
      discovery: new BridgeDiscoveryCache(),
    });

  it('verifies a Bridge 2027 token through discovery, its API address taken from today\'s issuer', async () => {
    const claims = await service().verifyToken(await accessToken());
    expect(claims.sub).toBe('member1');
    expect(fetchMock).toHaveBeenCalledWith(DISCOVERY, expect.anything());
  });

  it('maps refusals to today\'s codes', async () => {
    await expect(service().verifyToken(await accessToken({ aid: 'app2' }))).rejects.toMatchObject({ code: 'APP_MISMATCH' });
    await expect(service().verifyToken(await accessToken({}, { exp: '-1m' }))).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
    await expect(service().verifyToken('not-a-jwt')).rejects.toBeInstanceOf(TokenVerificationError);
  });

  it('keeps today\'s check for a token of today\'s issuer: it is never sent to discovery', async () => {
    // Signed by a key today's key set does not hold: refused by today's check.
    await expect(service().verifyToken(await accessToken({}, { iss: `${API}/auth`, aud: APP, typ: 'JWT' }))).rejects.toBeInstanceOf(TokenVerificationError);
    expect(fetchMock).not.toHaveBeenCalledWith(DISCOVERY, expect.anything());
  });

  it('introspects a Bridge 2027 key at its app\'s endpoint, and refuses another app\'s key without asking', async () => {
    const claims = await service().verifyApiToken('bk.app1.key1.secret', APP);
    expect(claims).toMatchObject({ sub: 'key1', appId: APP, tenantId: 'w1', type: 'api' });
    expect(fetchMock).toHaveBeenCalledWith(INTROSPECT, expect.objectContaining({ method: 'POST' }));
    fetchMock.mockClear();
    await expect(service().verifyApiToken('bk.app2.key1.secret', APP)).rejects.toMatchObject({ code: 'APP_MISMATCH' });
    expect(fetchMock).not.toHaveBeenCalled();
    introspection = { active: false };
    await expect(service().verifyApiToken('bk.app1.key1.secret', APP)).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
    expect(bridgeKeyApp('eyJhbGciOi.x.y')).toBeNull();
  });
});

describe('PKCE for device-bound steps (TBP-918)', () => {
  it('computes SHA-256 and the S256 challenge as RFC 7636 says', () => {
    const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(hex(sha256(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hex(sha256(new Uint8Array(0)))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256(new TextEncoder().encode('a'.repeat(1000))))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('keeps one verifier per app and flow, used once', () => {
    const { challenge, method } = startPkce('appX', 'magic-link');
    expect(method).toBe('S256');
    const verifier = pkceVerifier('appX', 'magic-link');
    expect(verifier && challengeOf(verifier)).toBe(challenge);
    expect(pkceVerifier('appX', 'login')).toBeUndefined();
    expect(pkceVerifier('appX', 'magic-link', true)).toBe(verifier);
    expect(pkceVerifier('appX', 'magic-link')).toBeUndefined();
  });

  it('reads the Member from mid, falling back to sub', () => {
    const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
    expect(getTenantUserId(`x.${b64({ sub: 'u1', mid: 'm1' })}.y`)).toBe('m1');
    expect(getTenantUserId(`x.${b64({ sub: 'tu1' })}.y`)).toBe('tu1');
  });
});
