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

// ── Round 2 (TBP-918 end-to-end run) ─────────────────────────────────────────

import { refreshThresholdMs } from '../token-utils.js';
import { takeMagicLinkToken, takeEmailLinkToken } from '../magic-link-url.js';
import { isCurrentWorkspace } from '../workspace-match.js';
import { DirectAuthService } from '../direct-auth.js';
import { FeatureFlagService } from '../feature-flag-service.js';
import type { ResolvedConfig } from '../types.js';

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
const configFor = (apiBaseUrl: string): ResolvedConfig =>
  ({
    appId: APP,
    apiBaseUrl,
    hostedUrl: 'https://hosted.example.com',
    authBaseUrl: `${apiBaseUrl}/auth`,
    callbackUrl: '',
    defaultRedirectRoute: '/',
    loginRoute: '/login',
    teamManagementUrl: '',
    storage: { get: () => null, set: () => {}, remove: () => {} },
    debug: false,
  }) as unknown as ResolvedConfig;

const fakeJwt = (claims: Record<string, unknown>) => `x.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.y`;
const lastCall = () => fetchMock.mock.calls.at(-1) as [string, RequestInit];

describe('refresh lead time follows the token\'s lifetime', () => {
  const now = Math.floor(Date.now() / 1000);
  it('is a fifth of a short lifetime, 5 minutes at most and 30 seconds at least', () => {
    expect(refreshThresholdMs(fakeJwt({ iat: now, exp: now + 300 }))).toBe(60_000);
    expect(refreshThresholdMs(fakeJwt({ iat: now, exp: now + 3600 }))).toBe(300_000);
    expect(refreshThresholdMs(fakeJwt({ iat: now, exp: now + 60 }))).toBe(30_000);
    expect(refreshThresholdMs(fakeJwt({ exp: now + 300 }))).toBe(300_000);
  });
});

describe('sign-in link token from the address', () => {
  afterEach(() => vi.unstubAllGlobals());
  function stubWindow(search: string, hash: string) {
    const replaced: string[] = [];
    vi.stubGlobal('window', { location: { pathname: '/login', search, hash }, history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) } });
    return replaced;
  }
  it('reads today\'s query and Bridge 2027\'s fragment, and takes either off the address', () => {
    let replaced = stubWindow('?bridge_magic_link_token=t1&x=1', '');
    expect(takeMagicLinkToken()).toBe('t1');
    expect(replaced).toEqual(['/login?x=1']);
    replaced = stubWindow('?x=1', '#bridge=magic-link&token=t2');
    expect(takeMagicLinkToken()).toBe('t2');
    expect(replaced).toEqual(['/login?x=1']);
    replaced = stubWindow('', '#other=1');
    expect(takeMagicLinkToken()).toBeNull();
    expect(replaced).toEqual([]);
  });

  it('keeps the link the page opened with when the app\'s redirects drop it from the address', async () => {
    // The page opens on the app's home page with the link; the package loads there.
    stubWindow('', '#bridge=reset-password&token=r9');
    vi.resetModules();
    const fresh = await import('../magic-link-url.js');
    // The app redirects to its sign-in page: the fragment is gone from the address.
    const replaced = stubWindow('?redirectUri=%2Fadmin-main', '');
    expect(fresh.takeEmailLinkToken('magic-link')).toBeNull();
    expect(fresh.takeEmailLinkToken('reset-password')).toBe('r9');
    // Read once only.
    expect(fresh.takeEmailLinkToken('reset-password')).toBeNull();
    expect(replaced).toEqual([]);
  });

  it('hands an invite link to the hosted page Bridge\'s discovery names', async () => {
    const goTo: string[] = [];
    vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '#bridge=invite&token=i1', replace: (url: string) => goTo.push(url) }, history: { replaceState: () => {} } });
    vi.resetModules();
    const fresh = await import('../magic-link-url.js');
    fetchMock.mockImplementationOnce(async () =>
      Response.json({
        issuer: `${API}/identity-access/apps/${APP}`,
        jwks_uri: `${API}/v2/identity-access/apps/${APP}/jwks.json`,
        bridge_access_token_audience: API,
        bridge_endpoints: { '2': { sign_in_page: `https://hosted.example.com/${APP}/` } },
      }),
    );
    expect(await fresh.openInviteLink(API, APP)).toBe(true);
    expect(goTo).toEqual([`https://hosted.example.com/${APP}/#bridge=invite&token=i1`]);
    // No invite link: nothing happens.
    (window.location as { hash: string }).hash = '';
    expect(await fresh.openInviteLink(API, APP)).toBe(false);
  });

  it('reads a password-reset link from the fragment and takes it off the address', () => {
    let replaced = stubWindow('?x=1', '#bridge=reset-password&token=r1');
    expect(takeEmailLinkToken('reset-password')).toBe('r1');
    expect(replaced).toEqual(['/login?x=1']);
    // A link of another kind is not taken, and the address stays as it is.
    replaced = stubWindow('', '#bridge=magic-link&token=m1');
    expect(takeEmailLinkToken('reset-password')).toBeNull();
    expect(replaced).toEqual([]);
    replaced = stubWindow('', '#bridge=reset-password');
    expect(takeEmailLinkToken('reset-password')).toBeNull();
    expect(replaced).toEqual([]);
  });
});

describe('the current workspace', () => {
  it('matches by workspace id when both sides know it, else by id as today', () => {
    const ws = (id: string, tenant: string) => ({ id, tenant: { id: tenant, name: '', logo: '' } });
    expect(isCurrentWorkspace(ws('w1', 'w1'), { id: 'user1', tenant: { id: 'w1', name: '' } })).toBe(true);
    expect(isCurrentWorkspace(ws('w2', 'w2'), { id: 'user1', tenant: { id: 'w1', name: '' } })).toBe(false);
    expect(isCurrentWorkspace(ws('tu1', 't1'), { id: 'tu1' })).toBe(true);
    expect(isCurrentWorkspace(ws('tu1', 't1'), null)).toBe(false);
  });
});

describe('sign-in steps name the app', () => {
  it('workspace switch sends client_id and the refresh token; a link\'s redemption sends the app', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ access_token: 'a', refresh_token: 'r', id_token: 'i' }));
    await new DirectAuthService(configFor(API), silent).switchWorkspace('at', 'w2', 'rt');
    expect(JSON.parse(String(lastCall()[1].body))).toMatchObject({ client_id: APP, refresh_token: 'rt', targetTenantUserId: 'w2' });
    fetchMock.mockImplementationOnce(async () => Response.json({}));
    await new DirectAuthService(configFor(API), silent).authenticateWithMagicLinkToken('t');
    expect(JSON.parse(String(lastCall()[1].body))).toMatchObject({ token: 't', appId: APP });
    expect(new Headers(lastCall()[1].headers).get('x-app-id')).toBe(APP);
  });

  it('sends the passkey setup verifier in a POST body to Bridge 2027, never in the URL; today\'s GET stays', async () => {
    const direct = new DirectAuthService(configFor(API), silent);
    await direct.requestPasskeySetupLink('a@example.com').catch(() => undefined);
    await direct.getPasskeyRegistrationOptions('setup').catch(() => undefined);
    let [url, init] = lastCall();
    expect(url).toBe(`${API}/auth/passkeys/registration-options`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ passkeySetupToken: 'setup', code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    // Today's bridge-api publishes no discovery document: today's GET, with no verifier anywhere.
    const legacy = new DirectAuthService(configFor('https://legacy.example.com'), silent);
    await legacy.requestPasskeySetupLink('a@example.com').catch(() => undefined);
    await legacy.getPasskeyRegistrationOptions('setup').catch(() => undefined);
    [url, init] = lastCall();
    expect(init.method).toBe('GET');
    expect(url).not.toContain('code_verifier');
  });
});

describe('flag reads carry the token where each Bridge takes it', () => {
  it('Bridge 2027: as Authorization, not in the body; today\'s: in the body', async () => {
    const onNew = new FeatureFlagService(configFor(API), () => ({ accessToken: 'tok', refreshToken: 'r', idToken: 'i' }), silent);
    fetchMock.mockImplementation(async (input: string | URL | Request) => (String(input) === DISCOVERY ? Response.json(doc()) : Response.json({ flags: [] })));
    await onNew.loadAll();
    let [, init] = lastCall();
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok');
    expect(JSON.parse(String(init.body))).toEqual({});
    const onToday = new FeatureFlagService(configFor('https://legacy2.example.com'), () => ({ accessToken: 'tok', refreshToken: 'r', idToken: 'i' }), silent);
    fetchMock.mockImplementation(async (input: string | URL | Request) => (String(input).includes('openid-configuration') ? new Response('', { status: 404 }) : Response.json({ flags: [] })));
    await onToday.loadAll();
    [, init] = lastCall();
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(JSON.parse(String(init.body))).toEqual({ accessToken: 'tok' });
  });
});

// Bridge 2027's tokens carry no plan: the server resolves it, so its bulk answer
// is the only true one for a plan rule. Framework SDKs serve these verdicts.
describe('the server\'s flag verdicts on Bridge 2027', () => {
  const unsigned = (claims: Record<string, unknown>) =>
    `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;
  const bulk = { flags: [{ flag: 'paid-menus', evaluation: { enabled: true } }, { flag: 'beta', evaluation: { enabled: false, reason: 'plan', feature: 'beta' } }] };

  it('Bridge 2027: the signed-in person\'s verdicts, kept across a renewed token, dropped for another workspace or when signed out', async () => {
    let token: string | null = unsigned({ tid: 'w1', mid: 'm1', sub: 'u1', iat: 1 });
    const service = new FeatureFlagService(configFor(API), () => (token ? { accessToken: token, refreshToken: 'r', idToken: 'i' } : null), silent, () => loaded++);
    let loaded = 0;
    fetchMock.mockImplementation(async (input: string | URL | Request) => (String(input) === DISCOVERY ? Response.json(doc()) : Response.json(bulk)));
    expect(service.getServerVerdicts()).toBeNull();
    await service.loadAll();
    expect(loaded).toBe(1);
    expect(service.getServerVerdicts()).toEqual({ 'paid-menus': { enabled: true }, beta: { enabled: false, reason: 'plan', feature: 'beta' } });
    token = unsigned({ tid: 'w1', mid: 'm1', sub: 'u1', iat: 2 });
    expect(service.getServerVerdicts()?.['paid-menus']).toEqual({ enabled: true });
    token = unsigned({ tid: 'w2', mid: 'm9', sub: 'u1', iat: 3 });
    expect(service.getServerVerdicts()).toBeNull();
    token = null;
    expect(service.getServerVerdicts()).toBeNull();
  });

  it('today\'s bridge-api: no verdicts, so the SDKs keep evaluating locally', async () => {
    const service = new FeatureFlagService(configFor('https://legacy3.example.com'), () => ({ accessToken: unsigned({ tid: 'w1', sub: 'm1' }), refreshToken: 'r', idToken: 'i' }), silent);
    fetchMock.mockImplementation(async (input: string | URL | Request) => (String(input).includes('openid-configuration') ? new Response('', { status: 404 }) : Response.json(bulk)));
    await service.loadAll();
    expect(service.getCached()['paid-menus']).toBe(true);
    expect(service.getServerVerdicts()).toBeNull();
  });
});

describe('sign-up and invite links on Bridge 2027', () => {
  const V2 = `${API}/v2/identity-access/apps/${APP}`;
  const bodyOf = (url: string) => {
    const call = fetchMock.mock.calls.find(([u]) => String(u) === url) as [string, RequestInit] | undefined;
    return call ? JSON.parse(String(call[1].body)) : undefined;
  };
  const answer = (routes: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DISCOVERY) return Response.json(doc());
      return url in routes ? Response.json(routes[url]) : new Response('not found', { status: 404 });
    });
  const TOKENS = { access_token: 'a', refresh_token: 'r', id_token: 'i' };

  it('sign-up carries an S256 challenge', async () => {
    answer({ [`${API}/auth/signup`]: { success: true } });
    await new DirectAuthService(configFor(API), silent).signup('a@b.c', 'A', 'B');
    const body = bodyOf(`${API}/auth/signup`);
    expect(body.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.code_challenge_method).toBe('S256');
  });

  it('the sign-up link is finished with the same device\'s verifier and the password, then traded for tokens', async () => {
    answer({ [`${API}/auth/signup`]: { success: true }, [`${V2}/sign-up/verify`]: { code: 'c1' }, [`${API}/auth/token/code/${APP}`]: TOKENS });
    const direct = new DirectAuthService(configFor(API), silent);
    await direct.signup('a@b.c', 'A', 'B');
    const challenge = bodyOf(`${API}/auth/signup`).code_challenge;
    const result = await direct.finishSignUp('t1', 'pw-123456');
    const verify = bodyOf(`${V2}/sign-up/verify`);
    expect(verify).toMatchObject({ token: 't1', password: 'pw-123456' });
    expect(challengeOf(verify.code_verifier)).toBe(challenge);
    expect(bodyOf(`${API}/auth/token/code/${APP}`)).toEqual({ code: 'c1', code_verifier: verify.code_verifier });
    expect(result.tokens).toEqual({ accessToken: 'a', refreshToken: 'r', idToken: 'i' });
  });

  it('a next step is handed back, not tokens', async () => {
    answer({ [`${V2}/sign-up/verify`]: { next: 'second_step', flow: 'f' } });
    expect(await new DirectAuthService(configFor(API), silent).finishSignUp('t1', 'pw')).toEqual({ next: 'second_step' });
  });

  it('an invite is read, then accepted by a new person with a challenge, and signed in', async () => {
    answer({ [`${V2}/invites/preview`]: { state: 'open', workspace: { name: 'Acme' }, account: false }, [`${V2}/sign-up`]: { code: 'c2' }, [`${API}/auth/token/code/${APP}`]: TOKENS });
    const direct = new DirectAuthService(configFor(API), silent);
    expect(await direct.previewInvite('inv')).toEqual({ state: 'open', workspace: { name: 'Acme' }, account: false });
    const result = await direct.acceptInviteAsNew('inv', { password: 'pw-123456', firstName: 'A', lastName: 'B' });
    const signUp = bodyOf(`${V2}/sign-up`);
    expect(signUp).toMatchObject({ invite: 'inv', password: 'pw-123456', firstName: 'A', lastName: 'B', code_challenge_method: 'S256' });
    const trade = bodyOf(`${API}/auth/token/code/${APP}`);
    expect(challengeOf(trade.code_verifier)).toBe(signUp.code_challenge);
    expect(result.tokens?.accessToken).toBe('a');
  });

  it('someone signed in accepts with their own token', async () => {
    answer({ [`${API}/v2/identity-access/invites/accept`]: { workspace: { id: 'w2', name: 'B' }, member: { id: 'm2', role: 'VIEWER' } } });
    const joined = await new DirectAuthService(configFor(API), silent).acceptInviteSignedIn('inv', 'at1');
    expect(joined.workspace.id).toBe('w2');
    const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/invites/accept')) as [string, RequestInit];
    expect(new Headers(call[1].headers).get('authorization')).toBe('Bearer at1');
  });
});
