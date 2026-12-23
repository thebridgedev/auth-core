import { afterEach, describe, expect, it } from 'vitest';
import { createBridge, type BridgeOptions } from '../../bridge.js';
import { BridgeError } from '../../core/errors.js';
import { memoryStorage, type BridgeStorage } from '../../core/storage.js';
import type { BridgeServer } from '../../server/index.js';
import { Session } from '../../session.js';
import { sharedChannels, sharedLocks } from './helpers.js';
import { Jar, requestTo, signIn } from './session-helpers.js';
import { ISSUER, sessionStandIn, type SessionStandIn } from './session-stand-in.js';

/**
 * The page's side of the server sign-in session (TBP-1320): `createBridge({ serverSession })` takes its 5-minute access
 * tokens from the app server's same-origin `token` route, keeps nothing in storage, and never trades a code.
 */

const servers: BridgeServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

/** A browser on the app's origin: calls to /auth/session go to the app server with the jar's cookies, the rest to Bridge. */
function browserFetch(bridge: SessionStandIn, server: BridgeServer, jar: Jar, seen: string[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('/auth/session/')) {
      seen.push(url);
      expect(init?.credentials).toBe('same-origin');
      const answered = await server.session.handle(requestTo(url, jar, { method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}) }));
      if (answered === null) return new Response(null, { status: 404 });
      jar.take(answered);
      return answered;
    }
    return bridge.fetch(input, init);
  }) as typeof fetch;
}

async function setUp(options: { signedIn?: boolean } = {}) {
  const bridge = await sessionStandIn();
  const server = bridge.server();
  servers.push(server);
  const jar = new Jar();
  if (options.signedIn !== false) await signIn(bridge, server, jar);
  const seen: string[] = [];
  const storage = memoryStorage();
  const client = (more: Partial<BridgeOptions> = {}, store: BridgeStorage = storage) =>
    createBridge({ issuer: ISSUER, fetch: browserFetch(bridge, server, jar, seen), storage: store, autoRefresh: false, locks: null, tabChannel: null, live: false, loadFlags: false, serverSession: true, ...more });
  return { bridge, server, jar, seen, storage, client };
}

describe('createBridge({ serverSession }): the page takes 5-minute tokens from the app server', () => {
  it('knows who is signed in from the server token route, and stores nothing', async () => {
    const { client, seen, storage, jar } = await setUp();
    await storage.set(`bridge:${ISSUER}:session`, JSON.stringify({ refreshToken: 'from-before', idToken: null, workspace: null }));
    const page = client();
    await page.ready;
    expect(page.session.get()).toEqual({ status: 'signed-in', user: { id: 'usr-alice', email: 'alice@acme.test', emailVerified: true }, workspace: { id: 'ws-acme', standing: 'active', role: 'OWNER', privileges: ['billing:manage', 'users:write'] } });
    expect(seen).toEqual(['/auth/session/token']);
    // The old session the browser kept itself is gone, and nothing new is written.
    expect(await storage.get(`bridge:${ISSUER}:session`)).toBeNull();
    const token = await page.token();
    expect(token).toBe([...jar.cookies].find(([name]) => name.includes('bridge-at-'))?.[1]);
  });

  it('with no session on the server: signed out, never signed in', async () => {
    const { client } = await setUp({ signedIn: false });
    const page = client();
    await page.ready;
    expect(page.session.get()).toEqual({ status: 'signed-out', reason: 'never-signed-in' });
  });

  it('a session ended at Bridge: the next renewal signs the page out', async () => {
    const { client, bridge, jar } = await setUp();
    const page = client();
    await page.ready;
    await bridge.endSession([...bridge.sessions.keys()][0] as string);
    for (const name of [...jar.cookies.keys()]) if (name.includes('bridge-at-')) jar.cookies.delete(name);
    const signedOut = new Promise((resolve) => page.on('signed-out', resolve));
    await expect(page.workspaces.switch('ws-acme')).rejects.toMatchObject({ kind: 'signed-out' });
    expect(await signedOut).toEqual({ reason: 'session-ended' });
    expect(page.session.get()).toEqual({ status: 'signed-out', reason: 'session-ended' });
  });

  it('switches the workspace through the server', async () => {
    const { client, seen } = await setUp();
    const page = client();
    await page.ready;
    await page.workspaces.switch('ws-globex');
    expect(seen.at(-1)).toBe('/auth/session/workspace');
    expect(page.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-globex' } });
  });

  it('a workspace that asks for more assurance says so, and the page stays signed in', async () => {
    const { client, bridge } = await setUp();
    const page = client();
    await page.ready;
    bridge.stepUp('ws-globex');
    await expect(page.workspaces.switch('ws-globex')).rejects.toMatchObject({ kind: 'reauthenticate' });
    expect(page.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-acme' } });
  });

  it('signs out through the server: the session ends at Bridge and the cookies go', async () => {
    const { client, bridge, jar, seen } = await setUp();
    const page = client();
    await page.ready;
    await page.signOut();
    expect(seen.at(-1)).toBe('/auth/session/sign-out');
    expect(page.session.get()).toEqual({ status: 'signed-out', reason: 'signed-out' });
    expect([...jar.cookies.keys()].filter((name) => /bridge-(rt|at)-/.test(name))).toEqual([]);
    expect([...bridge.sessions.values()][0]?.ended).toBe(true);
  });

  it('when Bridge could not be told: signed out here, and the page hears that the session may still be open', async () => {
    const { client, bridge } = await setUp();
    const page = client();
    await page.ready;
    const errors: unknown[] = [];
    page.on('error', (error) => errors.push(error));
    bridge.setDown(true);
    await page.signOut();
    expect(page.session.get()).toEqual({ status: 'signed-out', reason: 'signed-out' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BridgeError);
    expect(String((errors[0] as Error).message)).toContain('could not be ended at Bridge');
  });

  it('never trades a code in the page', async () => {
    const session = new Session({ issuer: ISSUER, endpoints: () => { throw new Error('not used'); }, fetch: (() => { throw new Error('not used'); }) as unknown as typeof fetch, storage: memoryStorage(), serverSession: '/auth/session', locks: null, channel: null, autoRefresh: false });
    await expect(session.exchangeCode('code', 'verifier')).rejects.toMatchObject({ kind: 'misconfigured' });
    await expect(session.exchangeDeviceCode('device')).rejects.toMatchObject({ kind: 'misconfigured' });
  });

  it('tabs ask the server one at a time, and share the token', async () => {
    const { client, seen } = await setUp();
    const locks = sharedLocks();
    const channel = sharedChannels();
    const storage = memoryStorage();
    const first = client({ locks, tabChannel: channel }, storage);
    const second = client({ locks, tabChannel: channel }, storage);
    await Promise.all([first.ready, second.ready]);
    expect(await first.token()).toBe(await second.token());
    expect(seen.filter((url) => url === '/auth/session/token')).toHaveLength(1);
  });

  it('refuses a serverSession path that is not one', () => {
    expect(() => createBridge({ issuer: ISSUER, serverSession: 'auth/session/', live: false })).toThrow(/serverSession/);
  });
});
