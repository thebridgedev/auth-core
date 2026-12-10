import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBridgeServer, type BridgeServerOptions } from '../../server/index.js';
import { canHoldConnection, noticeOfFrame } from '../../server/revocation-notices.js';
import { APP, makeKeyRing, mint, type KeyRing } from '../verifier/fixtures.js';
import { fakeRevocationList, makeLaneKey, type LaneKey } from '../verifier/revocation-fixtures.js';

/**
 * createBridgeServer following the revocation list by Bridge's notices
 * (TBP-1255): the app key gets a join ticket from Bridge's API, the ticket
 * (never the key) joins the app's server channel over Live's WebSocket, and a
 * notice there makes the server fetch the list at once. Without a
 * connection, the list is polled as before.
 */

const ORIGIN = 'https://bridge.test';
const ISSUER = `${ORIGIN}/identity-access/apps/${APP}`;
const AUDIENCE = `${ORIGIN}/api`;
const LIST = `${ORIGIN}/v2/lanes`;
const JWKS = `${ORIGIN}/v2/identity-access/apps/${APP}/jwks.json`;
const LANES = ['identity-access', 'accounts', 'billing', 'app-registry'] as const;
const APP_KEY = 'bk.app-key-secret-1';
const TICKET = 'lst1.eyJhIjoiYXBwLWFjbWUifQ.mac';
const REALTIME = 'wss://live.bridge.test/event/realtime';
const HOST = 'live-http.bridge.test';

/** A WebSocket stand-in: the test plays AppSync Events' side. */
class FakeSocket {
  static made: FakeSocket[] = [];
  readonly sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.made.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
  }
  /** AppSync's side: a message to the server. */
  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.onclose?.();
  }
}

interface Setup {
  ring: KeyRing;
  list: ReturnType<typeof fakeRevocationList>;
  requests: { url: string; method: string; headers: Headers }[];
  server: ReturnType<typeof createBridgeServer>;
}

async function setUp(options: Partial<BridgeServerOptions> & { live?: 'on' | 'off' | 'none' } = {}): Promise<Setup> {
  const ring = await makeKeyRing();
  const laneKeys: Record<string, LaneKey> = {};
  for (const lane of LANES) laneKeys[lane] = await makeLaneKey(lane);
  const list = fakeRevocationList(laneKeys, APP, () => Date.now(), { list: LIST, jwks: JWKS });
  list.setKeys({ keys: [ring.app.publicJwk, ...Object.values(laneKeys).map((key) => key.publicJwk)] });
  const requests: Setup['requests'] = [];
  const live = options.live ?? 'on';
  const endpoints: Record<string, string> = { sign_in: `${ORIGIN}/v2/identity-access/apps/${APP}/sign-in`, accounts: `${ORIGIN}/v2/accounts`, billing: `${ORIGIN}/v2/billing`, flags: `${ORIGIN}/v2/flags` };
  if (live !== 'none') endpoints['live'] = `${ORIGIN}/v2/live`;
  const metadata = {
    issuer: ISSUER,
    token_endpoint: `${ORIGIN}/v2/identity-access/apps/${APP}/token`,
    introspection_endpoint: `${ORIGIN}/v2/identity-access/apps/${APP}/introspect`,
    jwks_uri: JWKS,
    bridge_app: APP,
    bridge_access_token_audience: AUDIENCE,
    bridge_revocation_lanes: Object.fromEntries(LANES.map((lane) => [lane, `${LIST}/${lane}`])),
    bridge_endpoints: { '2': endpoints },
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, method: request.method, headers: request.headers });
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) return Response.json(metadata);
    if (request.url === `${ORIGIN}/v2/live/server-ticket`) {
      if (request.method !== 'POST' || request.headers.get('x-api-key') !== APP_KEY) return new Response(null, { status: 401 });
      const connection = live === 'off' ? { kind: 'off' } : { kind: 'appsync-events', endpoint: REALTIME, host: HOST, region: 'eu-west-1' };
      return Response.json({ ticket: TICKET, channel: `/server/${APP}`, expiresAt: new Date(Date.now() + 300_000).toISOString(), connection });
    }
    if (request.url.startsWith(`${ORIGIN}/v2/packages`)) return new Response(null, { status: 204 });
    return list.fetch(input, init);
  }) as typeof fetch;
  const { live: _live, ...serverOptions } = options;
  const server = createBridgeServer({ issuer: ISSUER, fetch: fetchFn, appKey: APP_KEY, usageFlushMs: 60_000, ...serverOptions });
  return { ring, list, requests, server };
}

function personToken(ring: KeyRing) {
  const now = Math.floor(Date.now() / 1000);
  return mint(ring.app, { aid: APP, tid: 'ws-acme', wst: 'active', sid: 'ses-1', client_id: APP, auth_time: now, jti: 'jti-1' }, { issuer: ISSUER, audience: AUDIENCE, subject: 'usr-alice', typ: 'at+jwt' });
}

const withBearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!condition()) throw new Error(`timed out waiting for ${what}`);
}

/** Plays AppSync's side up to a joined subscription; returns the socket and its subscription id. */
async function joined(): Promise<{ socket: FakeSocket; id: string }> {
  await until(() => FakeSocket.made.length > 0 && (FakeSocket.made.at(-1)?.sent.length ?? 0) > 0, 'the socket to open');
  const socket = FakeSocket.made.at(-1) as FakeSocket;
  expect(socket.sent[0]).toEqual({ type: 'connection_init' });
  socket.receive({ type: 'connection_ack', connectionTimeoutMs: 300_000 });
  await until(() => socket.sent.length > 1, 'the subscribe frame');
  const subscribe = socket.sent[1] as { type: string; id: string; channel: string; authorization: Record<string, string> };
  socket.receive({ type: 'subscribe_success', id: subscribe.id });
  return { socket, id: subscribe.id };
}

const laneFrame = (seq: number, lane: string, version: number) =>
  JSON.stringify({ seq, cursor: `c${String(seq)}`, notice: { type: 'revocation.identity_access_changed', record: `lanes/${lane}`, version, time: new Date().toISOString(), workspace: null } });

describe('createBridgeServer: the revocation list by Live notices (TBP-1255)', () => {
  afterEach(() => {
    FakeSocket.made = [];
    vi.unstubAllGlobals();
  });

  it('joins the server channel with a ticket, never the app key, and a notice makes the next check refuse the revoked session', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { server, ring, list, requests } = await setUp();
    const token = await personToken(ring);
    expect(await server.verify(withBearer(token))).toMatchObject({ id: 'usr-alice' });
    const { socket, id } = await joined();

    // The ticket came from Bridge's API with the key; the socket and its frames carry the ticket only.
    const ticketCalls = requests.filter((request) => request.url.endsWith('/v2/live/server-ticket'));
    expect(ticketCalls).toHaveLength(1);
    expect(ticketCalls[0]?.headers.get('x-api-key')).toBe(APP_KEY);
    expect(socket.url).toBe(REALTIME);
    const subscribe = socket.sent[1] as { channel: string; authorization: Record<string, string> };
    expect(subscribe).toMatchObject({ type: 'subscribe', channel: `/server/${APP}`, authorization: { host: HOST, Authorization: `Bearer ${TICKET}` } });
    expect(JSON.stringify([socket.url, socket.protocols, socket.sent])).not.toContain(APP_KEY);
    await until(() => server.status()?.updates === 'live', 'live updates');

    // A session ends; Bridge's notice arrives; the next check is refused, with no wait for an interval.
    const entry = await list.revoke('identity-access', { kind: 'session', id: 'ses-1' });
    socket.receive({ type: 'data', id, event: [laneFrame(1, 'identity-access', entry.seq)] });
    const result = await server.check(withBearer(token));
    expect(result.ok ? null : result.error.code).toBe('revoked');
    await server.close();
    expect(socket.closed).toBe(true);
  });

  it('polls when the socket drops, and listens again with a fresh ticket once it is back', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { server, ring, requests } = await setUp();
    await server.verify(withBearer(await personToken(ring)));
    const { socket } = await joined();
    await until(() => server.status()?.updates === 'live', 'live updates');
    socket.drop();
    expect(server.status()?.updates).toBe('polling');
    await until(() => FakeSocket.made.length === 2, 'a second socket');
    await joined();
    await until(() => server.status()?.updates === 'live', 'live again');
    expect(requests.filter((request) => request.url.endsWith('/v2/live/server-ticket'))).toHaveLength(2);
    await server.close();
  });

  it('polls, and asks for no ticket, when told to, when the issuer offers no Live, or when Live is off for the app', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    for (const options of [{ revocationUpdates: 'polling' as const }, { live: 'none' as const }]) {
      const { server, ring, requests } = await setUp(options);
      await server.verify(withBearer(await personToken(ring)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.status()?.updates).toBe('polling');
      expect(FakeSocket.made).toEqual([]);
      if (!('live' in options)) expect(requests.filter((request) => request.url.endsWith('/server-ticket'))).toEqual([]);
      await server.close();
    }
    const { server, ring } = await setUp({ live: 'off' });
    await server.verify(withBearer(await personToken(ring)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.status()?.updates).toBe('polling');
    expect(FakeSocket.made).toEqual([]);
    await server.close();
    expect(() => createBridgeServer({ issuer: ISSUER, revocationUpdates: 'sometimes' as never })).toThrow(/revocationUpdates/);
  });

  it('never follows the list without the app key: no polling fallback, no ticket, no lane read, and every check refused (TBP-1257)', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { server, ring, requests } = await setUp({ appKey: '' });
    await expect(server.verify(withBearer(await personToken(ring)))).rejects.toMatchObject({ code: 'misconfigured' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.status()).toBeNull();
    expect(FakeSocket.made).toEqual([]);
    expect(requests.filter((request) => request.url.endsWith('/server-ticket') || request.url.startsWith(`${LIST}/`))).toEqual([]);
    await server.close();
  });

  it('reads a notice as a lane and its number, and anything else as "fetch every lane"', () => {
    expect(noticeOfFrame(laneFrame(3, 'accounts', 12))).toEqual({ seq: 3, notice: { lane: 'accounts', seq: 12 } });
    expect(noticeOfFrame(JSON.stringify({ seq: 4, notice: { type: 'bridge.live.many_changed', record: null, version: null } }))).toEqual({ seq: 4, notice: { all: true } });
    expect(noticeOfFrame('not json')).toEqual({ seq: null, notice: { all: true } });
    expect(noticeOfFrame(JSON.stringify({ seq: 5, notice: { type: 'x', record: 'lanes/../../x', version: 1 } }))).toEqual({ seq: 5, notice: { all: true } });
    expect(noticeOfFrame(JSON.stringify({ seq: 6, notice: { type: 'x', record: 'lanes/accounts', version: -1 } }))).toEqual({ seq: 6, notice: { all: true } });
  });

  it('holds a connection only where one can be held: never at the edge or in a serverless function', () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    expect(canHoldConnection({})).toBe(true);
    for (const name of ['AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'VERCEL', 'NETLIFY', 'FUNCTION_TARGET', 'FUNCTIONS_WORKER_RUNTIME', 'K_SERVICE', 'DENO_DEPLOYMENT_ID']) expect(canHoldConnection({ [name]: '1' }), name).toBe(false);
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    expect(canHoldConnection({})).toBe(false);
    vi.unstubAllGlobals();
    vi.stubGlobal('WebSocket', undefined);
    expect(canHoldConnection({})).toBe(false);
  });
});
