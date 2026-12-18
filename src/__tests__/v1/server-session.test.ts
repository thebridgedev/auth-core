import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeError } from '../../core/errors.js';
import { requireCaller } from '../../server/require.js';
import type { BridgeServer } from '../../server/index.js';
import { NO_SECRET, REVOKE_RETRY_MS } from '../../server/session.js';
import { appHash, open, seal, sealKeys } from '../../server/session-seal.js';
import { BACKEND_CREDENTIALS, CREDENTIAL_HEADERS } from '../conformance/backend-credentials.js';
import { SERVER_SESSION, type Scenario, type SessionRow } from '../conformance/server-session.js';
import { APP } from '../verifier/fixtures.js';
import { bridgeFor, OPTIONS } from './backend-stand-in.js';
import { appRoute, Jar, requestTo, signIn, tick, until } from './session-helpers.js';
import { ALICE, APP_ORIGIN, ISSUER, SESSION_SECRET, sessionStandIn, type Person, type SessionStandIn } from './session-stand-in.js';

/**
 * The server sign-in session (TBP-1320), against a strict local Bridge stand-in (G1, G2, G5 as the design says).
 * The conformance rows (`../conformance/server-session.ts`) are auth-core's reference; the packages copy them.
 */

const BOB: Person = { id: 'usr-bob', email: 'bob@acme.test', workspaces: ['ws-acme'] };
const SECRET_A = 'a'.repeat(32) + '-first-secret-of-this-app';
const SECRET_B = 'b'.repeat(32) + '-second-secret-of-this-app';
const H = createHash('sha256').update(APP).digest('hex').slice(0, 8);
const RT = `__Host-bridge-rt-${H}`;
const AT = `__Host-bridge-at-${H}`;

const servers: BridgeServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

async function setUp(options: Parameters<SessionStandIn['server']>[0] = {}, standIn: Parameters<typeof sessionStandIn>[0] = {}) {
  const bridge = await sessionStandIn(standIn);
  const server = bridge.server(options);
  servers.push(server);
  return { bridge, server };
}

async function signedIn(options: Parameters<SessionStandIn['server']>[0] = {}, standIn: Parameters<typeof sessionStandIn>[0] = {}) {
  const made = await setUp(options, standIn);
  const jar = new Jar();
  await signIn(made.bridge, made.server, jar);
  return { ...made, jar };
}

/** Refreshes once through the app: the access cookie dropped, the request answered, its cookies taken or not. */
async function refreshVia(server: BridgeServer, jar: Jar, take = true): Promise<Response> {
  jar.cookies.delete(AT);
  const response = await appRoute(server, requestTo('/api/me', jar));
  if (take) jar.take(response);
  return response;
}

function sessionLines(response: Response): string[] {
  return response.headers.getSetCookie().filter((line) => line.startsWith(`${RT}=`) || line.startsWith(`${AT}=`));
}

interface Prepared {
  readonly server: BridgeServer;
  readonly bridge: SessionStandIn;
  readonly request: Request;
  readonly address?: string;
  readonly sessionPerson?: string;
  readonly bearerPerson?: string;
  readonly after?: (response: Response) => Promise<void>;
}

/** Sets up one row's situation and the request it sends. */
async function prepare(row: SessionRow): Promise<Prepared> {
  const scenario: Scenario = row.scenario;
  const path = row.target === 'person' || row.target === 'keys-only' ? '/api/me' : `/auth/session/${row.target}`;
  const method = row.method ?? (row.target === 'person' || row.target === 'keys-only' || row.target === 'callback' ? 'GET' : 'POST');
  const send = (jar: Jar | null, extra: Parameters<typeof requestTo>[2] = {}) => requestTo(path, jar, { method, ...extra });

  if (scenario === 'plain-http') {
    const { bridge, server } = await setUp();
    return { bridge, server, request: requestTo(path, null, { method, at: 'http://app.example.test', origin: 'http://app.example.test' }) };
  }
  if (scenario === 'start-over-limit') {
    const { bridge, server } = await setUp();
    for (let i = 0; i < 10; i += 1) expect((await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: {} }), { address: '198.51.100.9' }))?.status).toBe(200);
    return { bridge, server, request: send(null, { body: {} }), address: '198.51.100.9' };
  }
  if (scenario.startsWith('callback-') || scenario === 'sign-in-over-session') {
    const { bridge, server } = await setUp();
    const jar = new Jar();
    let oldSession: string | null = null;
    if (scenario === 'sign-in-over-session') {
      await signIn(bridge, server, jar);
      oldSession = [...bridge.sessions.keys()][0] as string;
    }
    const started = await server.session.handle(requestTo('/auth/session/start', jar, { method: 'POST', body: { returnTo: scenario === 'callback-bad-return' ? 'https://evil.test/x' : '/dashboard' } }), { address: '203.0.113.7' });
    jar.take(started as Response);
    const { request } = (await (started as Response).json()) as { request: string };
    const back = new URL(bridge.approve(request));
    if (scenario === 'callback-wrong-state') back.searchParams.set('state', `${back.searchParams.get('state') as string}x`);
    if (scenario === 'callback-wrong-iss') back.searchParams.set('iss', 'https://evil.test/identity-access/apps/app-acme');
    if (scenario === 'callback-no-flow') for (const name of [...jar.cookies.keys()]) if (name.includes('bridge-flow-')) jar.cookies.delete(name);
    const flowName = jar.named('bridge-flow-');
    return {
      bridge,
      server,
      request: requestTo(`${back.pathname}${back.search}`, jar),
      after: async (response) => {
        if (row.then === 'old-session-ended') {
          const ended = await until(async () => bridge.sessions.get(oldSession as string)?.ended, (value) => value === true);
          expect(ended).toBe(true);
        }
        if (row.then === 'flow-cookie-deleted') expect(response.headers.getSetCookie().find((line) => line.startsWith(`${flowName as string}=`))).toMatch(/Max-Age=0(;|$)/);
      },
    };
  }
  if (scenario === 'list-behind') {
    const made = await signedIn({ strictLagMs: 150, maxLagMs: 300_000 });
    await appRoute(made.server, requestTo('/api/me', made.jar));
    made.bridge.setListDown(true);
    await tick(400);
    return { ...made, request: send(made.jar) };
  }
  if (scenario === 'older-key') {
    const bridge = await sessionStandIn();
    const before = bridge.server({ session: { secret: SECRET_A } });
    servers.push(before);
    const jar = new Jar();
    await signIn(bridge, before, jar);
    const server = bridge.server({ session: { secret: [SECRET_B, SECRET_A] } });
    servers.push(server);
    return { bridge, server, request: send(jar) };
  }
  if (scenario === 'wrong-key-refresh') {
    const bridge = await sessionStandIn();
    const before = bridge.server({ session: { secret: SECRET_A } });
    servers.push(before);
    const jar = new Jar();
    await signIn(bridge, before, jar);
    jar.cookies.delete(AT);
    const server = bridge.server({ session: { secret: SECRET_B } });
    servers.push(server);
    return { bridge, server, request: send(jar) };
  }

  const made = await signedIn();
  const { bridge, server, jar } = made;
  const sessionId = [...bridge.sessions.keys()][0] as string;
  switch (scenario) {
    case 'fresh':
      return { ...made, request: send(jar), sessionPerson: ALICE.id };
    case 'expired-access':
      jar.cookies.delete(AT);
      return { ...made, request: send(jar), sessionPerson: ALICE.id };
    case 'previous-unused': {
      const old = jar.copy();
      await refreshVia(server, jar, false);
      old.cookies.delete(AT);
      return { ...made, request: send(old) };
    }
    case 'previous-used': {
      const old = jar.copy();
      await refreshVia(server, jar);
      await refreshVia(server, jar);
      old.cookies.delete(AT);
      return { ...made, request: send(old) };
    }
    case 'ended-at-bridge':
    case 'removed-member': {
      const access = jar.cookies.get(AT) as string;
      if (scenario === 'ended-at-bridge') await bridge.endSession(sessionId);
      else await bridge.removeMember(ALICE.id, 'ws-acme');
      const refused = await until(() => server.check({ headers: { authorization: `Bearer ${access}` } }), (result) => !result.ok);
      expect(refused.ok).toBe(false);
      return { ...made, request: send(jar) };
    }
    case 'tampered-refresh': {
      const value = jar.cookies.get(RT) as string;
      jar.cookies.set(RT, `${value.slice(0, -4)}${value.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`);
      return { ...made, request: send(jar) };
    }
    case 'other-issuer-refresh': {
      const keys = await sealKeys([SESSION_SECRET]);
      jar.cookies.set(RT, await seal(keys, RT, 'https://other-bridge.test/identity-access/apps/app-acme', 'some-refresh-token'));
      jar.cookies.delete(AT);
      return { ...made, request: send(jar) };
    }
    case 'other-app-cookies': {
      const other = new Jar();
      other.cookies.set('__Host-bridge-rt-0badc0de', jar.cookies.get(RT) as string);
      other.cookies.set('__Host-bridge-at-0badc0de', jar.cookies.get(AT) as string);
      return { ...made, request: send(other) };
    }
    case 'foreign-origin':
      return { ...made, request: send(jar, { origin: 'https://evil.test' }) };
    case 'no-origin-same-site':
      return { ...made, request: send(jar, { origin: null, headers: { 'sec-fetch-site': 'same-origin' } }) };
    case 'bearer-of-another': {
      const bobJar = new Jar();
      await signIn(bridge, server, bobJar, { person: BOB, address: '203.0.113.8' });
      return { ...made, request: send(jar, { headers: { authorization: `Bearer ${bobJar.cookies.get(AT) as string}` } }), sessionPerson: ALICE.id, bearerPerson: BOB.id };
    }
    case 'sign-out-bridge-down': {
      bridge.setDown(true);
      return {
        ...made,
        request: send(jar, { body: {} }),
        after: async () => {
          const tries = () => bridge.calls.filter((call) => call.path.endsWith('/revoke')).length;
          const first = tries();
          bridge.setDown(false);
          await tick((REVOKE_RETRY_MS[0] as number) + 200);
          expect(tries()).toBeGreaterThan(first);
          expect(bridge.sessions.get(sessionId)?.ended).toBe(true);
        },
      };
    }
    default:
      throw new Error(`No setup for ${scenario}`);
  }
}

describe('server session: the conformance rows (auth-core is the reference)', () => {
  const rows = SERVER_SESSION.filter((row) => row.only === undefined);
  it.each(rows.map((row) => [row.line, row] as const))('%s', async (_line, row) => {
    const prepared = await prepare(row);
    const { server, request } = prepared;
    const response =
      row.target === 'person' || row.target === 'keys-only'
        ? await appRoute(server, request, row.target === 'keys-only' ? { accept: 'api_token', featureFlag: 'reports' } : {})
        : ((await server.session.handle(request, { address: prepared.address ?? '203.0.113.7' })) as Response);
    const text = await response.clone().text();
    const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
    expect({ status: response.status, code: body['code'] }, text).toEqual({ status: row.status, code: row.code ?? body['code'] });
    if (row.message !== undefined) expect(String(body['message'])).toContain(row.message);
    if (row.caller !== undefined) expect(body['caller']).toBe(row.caller);
    if (row.who === 'session') expect(body['id']).toBe(prepared.sessionPerson);
    if (row.who === 'bearer') expect(body['id']).toBe(prepared.bearerPerson);
    for (const [name, value] of Object.entries(row.body ?? {})) expect(body[name]).toEqual(value);
    for (const [name, part] of Object.entries(row.headers ?? {})) expect(String(response.headers.get(name))).toContain(part);
    const lines = sessionLines(response);
    if (row.setCookie === 'none') expect(lines).toEqual([]);
    if (row.setCookie === 'both') expect(lines.map((line) => [line.split('=')[0], /Max-Age=0(;|$)/.test(line)])).toEqual([[RT, false], [AT, false]]);
    if (row.setCookie === 'refresh') expect(lines.map((line) => [line.split('=')[0], /Max-Age=0(;|$)/.test(line)])).toEqual([[RT, false]]);
    if (row.setCookie === 'cleared') {
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toMatch(/Max-Age=0(;|$)/);
    }
    await prepared.after?.(response);
  });
});

describe('server session: the 31 backend rows answer as before with the session on', () => {
  it.each(BACKEND_CREDENTIALS.map((row) => [row.line, row] as const))('%s', async (_line, row) => {
    const { server, jar } = await signedIn();
    // Without session cookies (a backend or a script), and with them when the request brings its own credential.
    const jars = row.credential === 'none' ? [null] : [null, jar];
    for (const cookies of jars) {
      const request = requestTo('/api/reports', cookies, { method: row.method ?? 'GET', headers: { ...CREDENTIAL_HEADERS[row.credential] } });
      const resolved = await server.session.resolve(request);
      expect(resolved).toBeNull();
      let status: number;
      try {
        await requireCaller(bridgeFor(row), { headers: Object.fromEntries(request.headers), method: request.method }, OPTIONS[row.route]);
        status = 200;
      } catch (error) {
        status = (error as BridgeError).status;
      }
      expect(status).toBe(row.status);
    }
  });
});

describe('server session: sealing', () => {
  it('opens what it sealed, and nothing moved to another cookie or issuer', async () => {
    const keys = await sealKeys([SECRET_A]);
    const sealed = await seal(keys, RT, ISSUER, 'refresh-1');
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(await open(keys, RT, ISSUER, sealed)).toEqual({ plain: 'refresh-1', keyIndex: 0 });
    expect(await open(keys, AT, ISSUER, sealed)).toBeNull();
    expect(await open(keys, RT, 'https://other.test', sealed)).toBeNull();
    expect(await open(await sealKeys([SECRET_B]), RT, ISSUER, sealed)).toBeNull();
    expect(await open(keys, RT, ISSUER, 'v1.not.sealed.value')).toBeNull();
  });

  it('uses a new salt, so a new key, and a new nonce for every value', async () => {
    const keys = await sealKeys([SESSION_SECRET]);
    const sealed = await Promise.all(Array.from({ length: 500 }, () => seal(keys, RT, ISSUER, 'same value')));
    const salts = new Set(sealed.map((value) => value.split('.')[1]));
    const nonces = new Set(sealed.map((value) => value.split('.')[2]));
    const bodies = new Set(sealed.map((value) => value.split('.')[3]));
    expect([salts.size, nonces.size, bodies.size]).toEqual([500, 500, 500]);
  });

  it('opens with every secret in the list and says which one', async () => {
    const old = await seal(await sealKeys([SECRET_A]), RT, ISSUER, 'r');
    expect(await open(await sealKeys([SECRET_B, SECRET_A]), RT, ISSUER, old)).toEqual({ plain: 'r', keyIndex: 1 });
  });

  it('depends on the secret only, never on the app key', async () => {
    const sealed = await seal(await sealKeys([SECRET_A]), RT, ISSUER, 'r');
    expect(await open(await sealKeys([SECRET_A]), RT, ISSUER, sealed)).not.toBeNull();
    expect(await open(await sealKeys(['app-key-1'.padEnd(40, 'x')]), RT, ISSUER, sealed)).toBeNull();
  });

  it('names cookies with the first 8 hex of SHA-256 of the app id', async () => {
    expect(await appHash(APP)).toBe(H);
    expect(await appHash('another-app')).not.toBe(H);
  });
});

describe('server session: cookies', () => {
  it('in production: __Host- names, HttpOnly, Secure, SameSite=Lax, Path=/, no Domain, no identity in them', async () => {
    const { jar, bridge } = await signedIn();
    const lines = jar.lines.filter((line) => line.startsWith(RT) || line.startsWith(AT));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toMatch(/; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
      expect(line).not.toMatch(/Domain=/i);
    }
    const refresh = jar.cookies.get(RT) as string;
    expect(refresh.startsWith('v1.')).toBe(true);
    expect(refresh).not.toContain('alice');
    const accessToken = jar.cookies.get(AT) as string;
    expect(accessToken.split('.')).toHaveLength(3);
    // The refresh cookie holds the refresh token only, sealed: nobody's name or email.
    const session = [...bridge.sessions.values()][0];
    expect(refresh).not.toContain(session?.chain.at(-1)?.token);
  });

  it.each([['http://localhost:5173'], ['http://127.0.0.1:3000'], ['http://[::1]:8080']])('on %s: plain names, no Secure', async (origin) => {
    const { bridge, server } = await setUp();
    const jar = new Jar();
    const started = (await server.session.handle(requestTo('/auth/session/start', jar, { method: 'POST', at: origin, origin, body: {} }), { address: '127.0.0.1' })) as Response;
    expect(started.status).toBe(200);
    jar.take(started);
    const { request } = (await started.json()) as { request: string };
    expect(bridge.request(request)?.redirectUri).toBe(`${origin}/auth/session/callback`);
    const back = new URL(bridge.approve(request));
    jar.take((await server.session.handle(requestTo(`${back.pathname}${back.search}`, jar, { at: origin })))!);
    expect([...jar.cookies.keys()].sort()).toEqual([`bridge-at-${H}`, `bridge-rt-${H}`]);
    for (const line of jar.lines) expect(line).not.toContain('Secure');
    const me = await appRoute(server, requestTo('/api/me', jar, { at: origin }));
    expect(await me.json()).toMatchObject({ caller: 'person', email: 'alice@acme.test' });
  });

  it('the access cookie lives as long as the token, at most 300 seconds; the refresh cookie to the session end', async () => {
    const { jar } = await signedIn({}, { refreshLifetime: true, absoluteEndMs: 7 * 86_400_000 });
    const age = (name: string) => Number(/Max-Age=(\d+)/.exec(jar.lines.find((line) => line.startsWith(`${name}=`)) as string)?.[1]);
    expect(age(AT)).toBe(300);
    expect(age(RT)).toBeGreaterThan(7 * 86_400 - 5);
    expect(age(RT)).toBeLessThanOrEqual(7 * 86_400);
    const { jar: other } = await signedIn();
    expect(Number(/Max-Age=(\d+)/.exec(other.lines.find((line) => line.startsWith(`${RT}=`)) as string)?.[1])).toBe(30 * 86_400);
  });

  it('keeps at most three sign-ins at once: the oldest flow cookie goes first', async () => {
    const { server } = await setUp();
    const jar = new Jar();
    const names: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const before = new Set(jar.cookies.keys());
      jar.take((await server.session.handle(requestTo('/auth/session/start', jar, { method: 'POST', body: {} }), { address: '203.0.113.7' }))!);
      names.push([...jar.cookies.keys()].find((name) => !before.has(name)) as string);
      await tick(2);
    }
    const flows = [...jar.cookies.keys()].filter((name) => name.includes('bridge-flow-'));
    expect(flows).toHaveLength(3);
    expect(flows).not.toContain(names[0]);
    for (const line of jar.lines.filter((each) => each.includes('bridge-flow-') && !/Max-Age=0/.test(each))) expect(line).toMatch(/Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  });

  it('cookie size: a privilege-heavy person stays under 4 KB; past it the server says so, and never splits a cookie', async () => {
    // Measured against the stand-in's tokens (Identity and Access's claims, PS256). The real measurement is on stage.
    const sizes: Record<number, { access: number; header: number }> = {};
    const logged: string[] = [];
    for (const extra of [0, 40, 80, 120]) {
      const { bridge, server, jar } = await signedIn({ log: (message) => logged.push(message) });
      bridge.morePrivileges(extra);
      jar.cookies.delete(AT);
      const response = await appRoute(server, requestTo('/api/me', jar));
      expect(response.status).toBe(200);
      jar.take(response);
      const lines = sessionLines(response);
      expect(lines).toHaveLength(2);
      expect((lines.find((line) => line.startsWith(`${RT}=`)) as string).length).toBeLessThan(400);
      sizes[extra] = { access: (lines.find((line) => line.startsWith(`${AT}=`)) as string).length, header: jar.header().length };
    }
    // eslint-disable-next-line no-console
    console.info(`[cookie size] extra privileges -> access Set-Cookie / Cookie header bytes: ${JSON.stringify(sizes)}`);
    expect(sizes[40]?.access).toBeLessThan(4096);
    expect(sizes[40]?.header).toBeLessThan(4096);
    expect(sizes[120]?.access).toBeGreaterThan(4096);
    expect(logged.filter((message) => message.includes('over 4 KB'))).toHaveLength(1);
  });
});

describe('server session: the routes', () => {
  it('start answers the request and the hosted page; without a hosted page, no address', async () => {
    const { server } = await setUp();
    const started = (await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: { returnTo: '/x' } }), { address: '203.0.113.7' }))!;
    expect(started.headers.get('cache-control')).toBe('no-store');
    const body = (await started.json()) as { request: string; url: string };
    expect(body.url).toBe(`https://bridge.test/sign-in/${APP}/?request=${body.request}`);
    const { server: embedded } = await setUp({}, { hostedPage: false });
    const plain = (await embedded.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: {} }), { address: '203.0.113.7' }))!;
    expect(await plain.json()).toMatchObject({ url: null });
  });

  it('start calls Bridge with the app key, a PKCE challenge and the registered return; the page never sees the verifier', async () => {
    const { bridge, server } = await setUp();
    const started = (await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: {} }), { address: '203.0.113.7' }))!;
    const call = bridge.calls.find((each) => each.path.endsWith('/sign-in-requests'));
    expect(call).toMatchObject({ apiKey: 'app-key-1', body: { code_challenge_method: 'S256', redirect_uri: `${APP_ORIGIN}/auth/session/callback` } });
    const text = await started.text();
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['request', 'url']);
  });

  it('start refused by Bridge (an unregistered return) says what to fix, never that Bridge cannot be reached', async () => {
    const logged: string[] = [];
    const { server } = await setUp({ log: (message: string) => logged.push(message) }, { returns: [`${APP_ORIGIN}/auth/callback`] });
    const started = (await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: {} }), { address: '203.0.113.7' }))!;
    expect(started.status).toBe(500);
    const text = await started.text();
    expect(text).not.toContain('cannot be reached');
    expect(text).toContain(`Register ${APP_ORIGIN}/auth/session/callback as a sign-in return`);
    expect(logged.join('\n')).toContain(`Register ${APP_ORIGIN}/auth/session/callback as a sign-in return`);
  });

  it('only the session routes are answered, each with its one method', async () => {
    const { server } = await setUp();
    expect(await server.session.handle(requestTo('/dashboard', null))).toBeNull();
    expect(await server.session.handle(requestTo('/auth/session/other', null, { method: 'POST' }))).toBeNull();
    expect((await server.session.handle(requestTo('/auth/session/token', null)))?.status).toBe(405);
    expect((await server.session.handle(requestTo('/auth/session/callback', null, { method: 'POST' })))?.status).toBe(405);
  });

  it('the callback trades the code with the verifier, the return and the app key, and renders nothing', async () => {
    const { bridge, server } = await setUp();
    const jar = new Jar();
    const returned = await signIn(bridge, server, jar);
    expect(returned.status).toBe(302);
    expect(await returned.text()).toBe('');
    expect(returned.headers.get('cache-control')).toBe('no-store');
    expect(bridge.calls.find((each) => each.grant === 'authorization_code')).toMatchObject({ apiKey: 'app-key-1', body: { redirect_uri: `${APP_ORIGIN}/auth/session/callback` } });
    expect(jar.named('bridge-flow-')).toBeUndefined();
  });

  it('a callback used twice is refused the second time', async () => {
    const { bridge, server } = await setUp();
    const jar = new Jar();
    const started = (await server.session.handle(requestTo('/auth/session/start', jar, { method: 'POST', body: {} }), { address: '203.0.113.7' }))!;
    jar.take(started);
    const back = new URL(bridge.approve(((await started.json()) as { request: string }).request));
    const flowJar = jar.copy();
    expect((await server.session.handle(requestTo(`${back.pathname}${back.search}`, jar)))?.status).toBe(302);
    expect((await server.session.handle(requestTo(`${back.pathname}${back.search}`, flowJar)))?.status).toBe(400);
  });

  it('the token route answers a 5-minute token and the workspace, from the session', async () => {
    const { server, jar } = await signedIn();
    const answered = (await server.session.handle(requestTo('/auth/session/token', jar, { method: 'POST' })))!;
    const body = (await answered.json()) as { access_token: string; expires_in: number; workspace: string };
    expect(body.access_token).toBe(jar.cookies.get(AT));
    expect(body.expires_in).toBeGreaterThan(290);
    expect(body.expires_in).toBeLessThanOrEqual(300);
    expect(body.workspace).toBe('ws-acme');
    expect(answered.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('the token route without a session: 401', async () => {
    const { server } = await setUp();
    expect((await server.session.handle(requestTo('/auth/session/token', null, { method: 'POST' })))?.status).toBe(401);
  });

  it('switches the workspace by a refresh that names it; the workspace comes from the new token', async () => {
    const { server, jar, bridge } = await signedIn();
    const switched = (await server.session.handle(requestTo('/auth/session/workspace', jar, { method: 'POST', body: { workspace: 'ws-globex' } })))!;
    expect(switched.status).toBe(200);
    expect(await switched.clone().json()).toMatchObject({ workspace: 'ws-globex' });
    jar.take(switched);
    expect(bridge.calls.filter((each) => each.grant === 'refresh_token').at(-1)?.body).toMatchObject({ workspace: 'ws-globex' });
    const me = await appRoute(server, requestTo('/api/me', jar));
    expect(me.status).toBe(200);
    const token = (await (await server.session.handle(requestTo('/auth/session/token', jar, { method: 'POST' })))!.json()) as { workspace: string };
    expect(token.workspace).toBe('ws-globex');
  });

  it('a workspace that needs more assurance answers so, and the session stays as it was', async () => {
    const { server, jar, bridge } = await signedIn();
    bridge.stepUp('ws-globex');
    const switched = (await server.session.handle(requestTo('/auth/session/workspace', jar, { method: 'POST', body: { workspace: 'ws-globex' } })))!;
    expect(switched.status).toBe(401);
    expect(await switched.json()).toMatchObject({ code: 'insufficient_user_authentication' });
    expect(sessionLines(switched)).toEqual([]);
  });

  it('signs out at Bridge with the access token, clears the cookies and checks where to go', async () => {
    const { server, jar, bridge } = await signedIn();
    const out = (await server.session.handle(requestTo('/auth/session/sign-out', jar, { method: 'POST', body: { redirectTo: '//evil.test' } })))!;
    expect(await out.clone().json()).toEqual({ ended: true, redirectTo: null });
    expect(bridge.calls.at(-1)?.path).toBe('/v2/identity-access/sign-out');
    jar.take(out);
    expect(jar.cookies.has(RT) || jar.cookies.has(AT)).toBe(false);
    const again = (await server.session.handle(requestTo('/auth/session/sign-out', null, { method: 'POST', body: { redirectTo: '/goodbye' } })))!;
    expect(await again.json()).toEqual({ ended: true, redirectTo: '/goodbye' });
  });

  it('signs out with the refresh token when the access cookie is gone', async () => {
    const { server, jar, bridge } = await signedIn();
    jar.cookies.delete(AT);
    const out = (await server.session.handle(requestTo('/auth/session/sign-out', jar, { method: 'POST' })))!;
    expect(await out.json()).toMatchObject({ ended: true });
    expect(bridge.calls.at(-1)).toMatchObject({ path: expect.stringMatching(/\/revoke$/), apiKey: 'app-key-1' });
  });

  it('the start limit counts per address', async () => {
    const { server } = await setUp();
    const startFrom = (address: string) => server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', body: {} }), { address });
    for (let i = 0; i < 10; i += 1) await startFrom('192.0.2.1');
    expect((await startFrom('192.0.2.1'))?.status).toBe(429);
    expect((await startFrom('192.0.2.2'))?.status).toBe(200);
  });
});

describe('server session: Bridge as the design says (the stand-in is strict)', () => {
  it('refuses to renew an app-key session without the app key (G1)', async () => {
    const { bridge, jar } = await signedIn();
    const sealed = jar.cookies.get(RT) as string;
    const refresh = (await open(await sealKeys([SESSION_SECRET]), RT, ISSUER, sealed))?.plain as string;
    const answer = await bridge.fetch(`${ISSUER.replace('/identity-access/apps/', '/v2/identity-access/apps/')}/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh }) });
    expect(answer.status).toBe(401);
  });

  it('ends nothing when the same page sends parallel requests: one refresh for all', async () => {
    const { server, jar, bridge } = await signedIn();
    jar.cookies.delete(AT);
    const before = bridge.calls.filter((each) => each.grant === 'refresh_token').length;
    const answers = await Promise.all(Array.from({ length: 5 }, () => appRoute(server, requestTo('/api/me', jar))));
    expect(answers.map((each) => each.status)).toEqual([200, 200, 200, 200, 200]);
    expect(bridge.calls.filter((each) => each.grant === 'refresh_token').length - before).toBe(1);
  });

  it('two parallel requests with the same expired access cookie: exactly one renewal, both succeed with its tokens', async () => {
    const { server, jar, bridge } = await signedIn();
    jar.cookies.delete(AT);
    const before = bridge.calls.filter((each) => each.grant === 'refresh_token').length;
    const [first, second] = await Promise.all([appRoute(server, requestTo('/api/me', jar)), appRoute(server, requestTo('/api/reports', jar))]);
    expect([first?.status, second?.status]).toEqual([200, 200]);
    expect(bridge.calls.filter((each) => each.grant === 'refresh_token').length - before).toBe(1);
    const accessOf = (response: Response) => sessionLines(response).find((line) => line.startsWith(`${AT}=`))?.split(';')[0];
    expect(accessOf(first as Response)).toBe(accessOf(second as Response));
    const refreshOf = async (response: Response) => (await open(await sealKeys([SESSION_SECRET]), RT, ISSUER, (sessionLines(response).find((line) => line.startsWith(`${RT}=`)) as string).split(';')[0]!.slice(RT.length + 1)))?.plain;
    expect(await refreshOf(first as Response)).toBe(await refreshOf(second as Response));
  });

  it('a workspace switch racing a renewal of the same session waits for it, so Bridge sees one chain', async () => {
    const { server, jar, bridge } = await signedIn();
    jar.cookies.delete(AT);
    const [renewed, switched] = await Promise.all([
      appRoute(server, requestTo('/api/me', jar)),
      server.session.handle(requestTo('/auth/session/workspace', jar, { method: 'POST', body: { workspace: 'ws-globex' } })),
    ]);
    expect([renewed.status, switched?.status]).toEqual([200, 200]);
    const session = [...bridge.sessions.values()][0];
    expect(session?.ended).toBe(false);
    expect(session?.chain.filter((link) => link.retired)).toEqual([]);
  });

  it('Bridge, across processes: a racing second renewal retires the first, unused reply; using that one later ends the session', async () => {
    const { bridge, jar } = await signedIn();
    const first = (await open(await sealKeys([SESSION_SECRET]), RT, ISSUER, jar.cookies.get(RT) as string))?.plain as string;
    const [a, b] = [await bridge.refreshWith(first), await bridge.refreshWith(first)];
    expect([a.status, b.status]).toEqual([200, 200]);
    // The winner (b) works; a's token was retired, and using it is a second holder.
    expect((await bridge.refreshWith(a.body['refresh_token'] as string)).status).toBe(400);
    expect([...bridge.sessions.values()][0]?.ended).toBe(true);
  });

  it('Bridge: retrying with the previous token after a lost reply works while the new token was never used', async () => {
    const { bridge, jar } = await signedIn();
    const first = (await open(await sealKeys([SESSION_SECRET]), RT, ISSUER, jar.cookies.get(RT) as string))?.plain as string;
    const lost = await bridge.refreshWith(first);
    const retried = await bridge.refreshWith(first);
    expect([lost.status, retried.status]).toEqual([200, 200]);
    expect((await bridge.refreshWith(retried.body['refresh_token'] as string)).status).toBe(200);
    expect([...bridge.sessions.values()][0]?.ended).toBe(false);
  });

  it('the absolute end is at most 30 days: a longer one is held to 30 and warned about once, never thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { server, jar } = await signedIn({}, { reportedLifetimeS: 60 * 86_400 });
    const age = (line: string | undefined) => Number(/Max-Age=(\d+)/.exec(line ?? '')?.[1]);
    expect(age(jar.lines.find((line) => line.startsWith(`${RT}=`)))).toBe(30 * 86_400);
    const renewed = await refreshVia(server, jar);
    expect(renewed.status).toBe(200);
    expect(age(sessionLines(renewed).find((line) => line.startsWith(`${RT}=`)))).toBe(30 * 86_400);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('30 days'))).toHaveLength(1);
    const { jar: shorter } = await signedIn({}, { reportedLifetimeS: 7 * 86_400 });
    expect(age(shorter.lines.find((line) => line.startsWith(`${RT}=`)))).toBe(7 * 86_400);
  });

  it('a session past its absolute end is not renewed (G5)', async () => {
    const { server, jar } = await signedIn({}, { absoluteEndMs: 100 });
    await tick(150);
    const response = await refreshVia(server, jar, false);
    expect(response.status).toBe(401);
    expect(sessionLines(response).every((line) => /Max-Age=0/.test(line))).toBe(true);
  });

  it('while Bridge cannot renew an expired token: 503, never a yes', async () => {
    const { server, jar, bridge } = await signedIn();
    bridge.setDown(true);
    const response = await refreshVia(server, jar, false);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });
});

describe('server session: setup', () => {
  it('needs the app key', async () => {
    const bridge = await sessionStandIn();
    expect(() => bridge.server({ appKey: undefined })).toThrow(BridgeError);
  });

  it('refuses to start without its own secret: missing, empty, or shorter than 32 characters', async () => {
    const bridge = await sessionStandIn();
    for (const session of [{}, { secret: [] }, { secret: '' }, { secret: 'short' }, { secret: [SECRET_A, 'short'] }, true]) {
      expect(() => bridge.server({ session: session as never })).toThrow(NO_SECRET);
    }
    expect(NO_SECRET).toMatch(/^\[bridge\] createBridgeServer: session mode needs a secret/);
    const plain = bridge.server({ session: undefined });
    servers.push(plain);
  });

  it('refuses a base that is not a path, and an origin that is not one', async () => {
    const bridge = await sessionStandIn();
    expect(() => bridge.server({ session: { secret: SECRET_A, base: 'auth/session/' } })).toThrow(/session.base/);
    expect(() => bridge.server({ session: { secret: SECRET_A, origin: 'https://app.example.test/path' } })).toThrow(/session.origin/);
  });

  it('a changed app key keeps everyone signed in: the cookies are sealed with the secret, not the key', async () => {
    const { bridge, jar } = await signedIn();
    bridge.addAppKey('app-key-2');
    const server = bridge.server({ appKey: 'app-key-2' });
    servers.push(server);
    const fresh = await appRoute(server, requestTo('/api/me', jar));
    expect(await fresh.json()).toMatchObject({ caller: 'person', email: 'alice@acme.test' });
    const renewed = await refreshVia(server, jar);
    expect(renewed.status).toBe(200);
    expect(bridge.calls.filter((each) => each.grant === 'refresh_token').at(-1)?.apiKey).toBe('app-key-2');
  });

  it('rotates with two secrets: the new one seals, the old one still opens, and once dropped signs out', async () => {
    const bridge = await sessionStandIn();
    const before = bridge.server({ session: { secret: SECRET_A } });
    servers.push(before);
    const jar = new Jar();
    await signIn(bridge, before, jar);
    const rotated = bridge.server({ session: { secret: [SECRET_B, SECRET_A] } });
    servers.push(rotated);
    const resealed = await appRoute(rotated, requestTo('/api/me', jar));
    expect(resealed.status).toBe(200);
    jar.take(resealed);
    expect(await open(await sealKeys([SECRET_B]), RT, ISSUER, jar.cookies.get(RT) as string)).not.toBeNull();
    const onlyNew = bridge.server({ session: { secret: SECRET_B } });
    servers.push(onlyNew);
    expect((await refreshVia(onlyNew, jar)).status).toBe(200);
  });

  it('is off without the option: both answer null', async () => {
    const bridge = await sessionStandIn();
    const server = bridge.server({ session: undefined });
    servers.push(server);
    expect(await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST' }))).toBeNull();
    expect(await server.session.resolve(requestTo('/x', null))).toBeNull();
  });

  it('uses session.origin behind a proxy that hides it', async () => {
    const { bridge, server } = await setUp({ session: { secret: SECRET_A, origin: APP_ORIGIN } });
    const started = (await server.session.handle(requestTo('/auth/session/start', null, { method: 'POST', at: 'http://10.0.0.5:3000', body: {} }), { address: '203.0.113.7' }))!;
    expect(started.status).toBe(200);
    const { request } = (await started.json()) as { request: string };
    expect(bridge.request(request)?.redirectUri).toBe(`${APP_ORIGIN}/auth/session/callback`);
  });
});
