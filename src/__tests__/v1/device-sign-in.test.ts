import { describe, expect, it } from 'vitest';
import type { Endpoints } from '../../core/discovery.js';
import { BridgeError } from '../../core/errors.js';
import { ROUTES, type Route } from '../../core/routes.js';
import { createDeviceSignIn } from '../../device-sign-in.js';
import type { Session } from '../../session.js';

/**
 * Sign-in on a device such as a TV: `deviceSignIn.start({ name })` asks for a short code with the device's
 * name and waits, honouring `interval` and `slow_down`, until the person approves; `open(code)` is the app's own page's
 * side, approving in the person's own session.
 */

const ORIGIN = 'https://bridge.test';
const AT: Record<string, string> = {
  device_authorization: `${ORIGIN}/v2/identity-access/apps/app-1/device-authorization`,
  device_request: `${ORIGIN}/v2/identity-access/apps/app-1/device/request`,
  sign_in_request_approval: `${ORIGIN}/v2/identity-access/sign-in-requests/approve`,
};

interface Seen {
  url: string;
  body: Record<string, unknown>;
  auth: string | null;
}

function setUp(options: { offered?: boolean; polls?: string[]; respond?: (seen: Seen) => Response | undefined } = {}) {
  const seen: Seen[] = [];
  const polls = [...(options.polls ?? [])];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const entry: Seen = { url: request.url, body: JSON.parse((await request.text()) || '{}') as Record<string, unknown>, auth: request.headers.get('authorization') };
    seen.push(entry);
    const given = options.respond?.(entry);
    if (given !== undefined) return given;
    if (entry.url === AT['device_authorization']) {
      return Response.json({ device_code: 'dev-secret', user_code: 'WDJB-MJHT', verification_uri: 'https://app.test/sign-in/app-1/device/', verification_uri_complete: 'https://app.test/sign-in/app-1/device/?code=WDJB-MJHT', expires_in: 600, interval: 5 });
    }
    return Response.json({});
  }) as typeof fetch;
  const endpoints = (): Endpoints => ({
    metadata: {} as Endpoints['metadata'],
    offers: (route: Route) => options.offered !== false && AT[route.at] !== undefined,
    url: (route: Route) => {
      const found = AT[route.at];
      if (found === undefined || options.offered === false) throw new BridgeError('not-offered', 'no');
      return found;
    },
  });
  const traded: string[] = [];
  const session = {
    exchangeDeviceCode: async (code: string) => {
      traded.push(code);
      const next = polls.shift();
      if (next === undefined || next === 'ok') return;
      throw new BridgeError('invalid', next, { status: 400, code: next });
    },
    accessToken: async () => 'person-token',
  } as unknown as Session;
  const waits: number[] = [];
  let clock = 0;
  const device = createDeviceSignIn({
    endpoints,
    fetch: fetchFn,
    session,
    now: () => clock,
    sleep: (ms, signal) => {
      if (signal.aborted) return Promise.reject(new BridgeError('cancelled', 'stopped', { code: 'cancelled' }));
      waits.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  });
  return { device, seen, traded, waits };
}

describe('deviceSignIn.start: the device', () => {
  it('asks for a code with its name, gives the code, both addresses and when it ends, and waits until approved', async () => {
    const { device, seen, traded, waits } = setUp({ polls: ['authorization_pending', 'slow_down', 'authorization_pending', 'ok'] });
    const started = await device.start({ name: '  Living room TV ' });
    expect(seen[0]?.url).toBe(AT['device_authorization']);
    expect(seen[0]?.body).toEqual({ device_name: 'Living room TV' });
    expect(started.code).toBe('WDJB-MJHT');
    expect(started.url).toBe('https://app.test/sign-in/app-1/device/');
    expect(started.urlWithCode).toBe('https://app.test/sign-in/app-1/device/?code=WDJB-MJHT');
    expect(started.expiresAt.getTime()).toBe(600_000);
    await started.wait();
    expect(traded).toEqual(['dev-secret', 'dev-secret', 'dev-secret', 'dev-secret']);
    // Every 5 seconds, then 10 from the slow_down on (RFC 8628, 3.5).
    expect(waits).toEqual([5000, 5000, 10_000, 10_000]);
  });

  it('points both addresses at the app\'s own code page when it names one', async () => {
    const { device } = setUp();
    const started = await device.start({ name: 'Kiosk 3', page: 'https://shop.test/auth/device' });
    expect(started.url).toBe('https://shop.test/auth/device');
    expect(started.urlWithCode).toBe('https://shop.test/auth/device?code=WDJB-MJHT');
  });

  it('says why it stopped: denied, expired, already used', async () => {
    for (const [answer, kind, code] of [
      ['access_denied', 'cancelled', 'access_denied'],
      ['expired_token', 'flow-expired', 'expired_token'],
      ['invalid_grant', 'flow-expired', 'invalid_grant'],
    ] as const) {
      const { device } = setUp({ polls: ['authorization_pending', answer] });
      const started = await device.start({ name: 'TV' });
      await expect(started.wait()).rejects.toMatchObject({ kind, code });
    }
  });

  it('stops at the code\'s end without asking again, and when cancelled', async () => {
    const { device, traded } = setUp({ polls: Array.from({ length: 200 }, () => 'authorization_pending') });
    const started = await device.start({ name: 'TV' });
    await expect(started.wait()).rejects.toMatchObject({ kind: 'flow-expired', code: 'expired_token' });
    expect(traded.length).toBe(120);

    const again = setUp({ polls: ['authorization_pending'] });
    const stop = new AbortController();
    stop.abort();
    const cancelled = await again.device.start({ name: 'TV', signal: stop.signal });
    await expect(cancelled.wait()).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('needs a name of 1 to 60 characters, and an app that switched short codes on', async () => {
    const { device, seen } = setUp();
    await expect(device.start({ name: '' })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(device.start({ name: 'x'.repeat(61) })).rejects.toMatchObject({ kind: 'invalid' });
    expect(seen).toEqual([]);
    const off = setUp({ offered: false });
    await expect(off.device.start({ name: 'TV' })).rejects.toMatchObject({ kind: 'not-offered' });
  });
});

describe('deviceSignIn.open: the app\'s own approval page', () => {
  it('opens the typed code, shows the device\'s name, and approves or denies with the person\'s own token', async () => {
    const { device, seen } = setUp({ respond: (entry) => (entry.url === AT['device_request'] ? Response.json({ request: 'req-1', expires_in: 600, device_name: 'Living room TV' }, { status: 201 }) : undefined) });
    const ask = await device.open('wdjb-mjht');
    expect(ask.name).toBe('Living room TV');
    expect(seen[0]).toMatchObject({ url: AT['device_request'], body: { user_code: 'wdjb-mjht' }, auth: null });
    await ask.approve();
    expect(seen[1]).toMatchObject({ url: AT['sign_in_request_approval'], body: { request: 'req-1', approve: true }, auth: 'Bearer person-token' });
    await ask.deny();
    expect(seen[2]).toMatchObject({ body: { request: 'req-1', approve: false } });
  });

  it('refuses a code that is not valid as link-invalid', async () => {
    const { device } = setUp({ respond: (entry) => (entry.url === AT['device_request'] ? Response.json({ error: 'invalid_code', error_description: 'This code is not valid.' }, { status: 400 }) : undefined) });
    await expect(device.open('NOPE-NOPE')).rejects.toMatchObject({ kind: 'link-invalid', code: 'invalid_code' });
  });

  it('uses the routes Bridge lists for it', () => {
    expect([ROUTES.deviceAuthorization.at, ROUTES.deviceRequest.at, ROUTES.signInRequestApproval.at]).toEqual(['device_authorization', 'device_request', 'sign_in_request_approval']);
  });
});
