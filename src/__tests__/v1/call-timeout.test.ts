import { describe, expect, it } from 'vitest';
import { BridgeError, isBridgeError } from '../../core/errors.js';
import { call, DEFAULT_TIMEOUT_MS, withTimeout } from '../../core/http.js';
import { memoryStorage } from '../../core/storage.js';
import { bodyOf, clientOn, issuerWithPeople, PASSWORD, twoTabs, urlOf } from './helpers.js';

/**
 * TBP-1041: the SDK's own calls to Bridge give up after a time limit, as a `network` error, instead of waiting as long
 * as the runtime does. A timeout is never "signed out" and never lets a check through.
 */

const URL_ = 'https://bridge.test/v2/flags/ofrep/v1/evaluate/flags';
const never = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
const listening = (() =>
  ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof fetch)();

describe('call: a time limit on every call to Bridge', () => {
  it('waits 10 seconds by default, the management client\'s figure', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(10_000);
  });

  it('always sends a signal, so the platform fetch can stop the request', async () => {
    let signal: AbortSignal | undefined;
    const seen = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return Response.json({ ok: true });
    }) as typeof fetch;
    await call(seen, URL_, { method: 'GET' });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['a fetch that listens to its signal', listening],
    ['a fetch that ignores its signal', never],
  ])('gives up on %s with a network error naming the limit', async (_name, fetchFn) => {
    const started = Date.now();
    const error = await call(fetchFn, URL_, { method: 'POST', timeoutMs: 50 }).catch((caught: unknown) => caught);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(isBridgeError(error, 'network')).toBe(true);
    expect((error as BridgeError).message).toBe('Bridge did not answer within 50 ms.');
  });

  it('gives up when Bridge sends its headers and then stalls in the body', async () => {
    const stalledBody = (async () => new Response(new ReadableStream({ start() {} }), { status: 200 })) as unknown as typeof fetch;
    const error = await call(stalledBody, URL_, { method: 'GET', timeoutMs: 50 }).catch((caught: unknown) => caught);
    expect(isBridgeError(error, 'network')).toBe(true);
    expect((error as BridgeError).message).toBe('Bridge did not answer within 50 ms.');
  });

  it('takes the limit the app chose, carried on its fetch', async () => {
    const error = await call(withTimeout(never, 30), URL_, { method: 'GET' }).catch((caught: unknown) => caught);
    expect((error as BridgeError).message).toBe('Bridge did not answer within 30 ms.');
  });

  it('leaves a caller\'s own abort to the caller, not a timeout', async () => {
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const pending = call(listening, URL_, { method: 'GET', signal: controller.signal, timeoutMs: 5_000 });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('changes nothing for an answer in time', async () => {
    const quick = (async () => Response.json({ flags: [] }, { headers: { etag: '"1"' } })) as unknown as typeof fetch;
    await expect(call(quick, URL_, { method: 'POST', timeoutMs: 1_000 })).resolves.toEqual({ status: 200, body: { flags: [] }, etag: '"1"', notModified: false });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses timeoutMs %s as misconfigured', (value) => {
    expect(() => withTimeout(never, value)).toThrow(/timeoutMs must be a positive number/);
  });
});

describe('the browser client: a stalled Bridge', () => {
  /** The fake issuer, with refresh grants that never answer while `stall` is on. */
  function stallingRefreshes(fake: ReturnType<typeof issuerWithPeople>['fake']) {
    const state = { stall: false, stalled: 0 };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (state.stall && urlOf(input).endsWith('/token') && bodyOf(init)['grant_type'] === 'refresh_token') {
        state.stalled += 1;
        return new Promise<Response>(() => undefined);
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    return { state, fetchFn };
  }

  it('a renewal that never answers lets go of the cross-tab lock: the other tab is not left waiting, and nobody is signed out', async () => {
    const { fake } = issuerWithPeople();
    const { state, fetchFn } = stallingRefreshes(fake);
    const tabs = twoTabs(fake, { fetch: fetchFn, timeoutMs: 100, loadFlags: false });
    await tabs.first.ready;
    await tabs.first.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    state.stall = true;
    // Two more tabs open: each renews under the one cross-tab lock, the second behind the first.
    const third = tabs.another();
    const fourth = tabs.another();
    const started = Date.now();
    const renewals = await Promise.allSettled([third.token(), fourth.token()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // Each tab tried (its restore, then its token call), one at a time under the lock, and each gave up in time.
    expect(state.stalled).toBeGreaterThanOrEqual(2);
    for (const renewal of renewals) {
      expect(renewal.status).toBe('rejected');
      if (renewal.status === 'rejected') {
        expect(isBridgeError(renewal.reason, 'network')).toBe(true);
        expect((renewal.reason as Error).message).toBe('Bridge did not answer within 100 ms.');
      }
    }
    expect(tabs.locks.held).toEqual([]);
    // A timeout is not a sign-out: the session stays stored, and nobody was told it ended.
    expect(await tabs.storage.get(`bridge:${fake.issuer}:session`)).not.toBeNull();
    for (const tab of [tabs.first, third, fourth]) expect(tab.session.get().status).not.toBe('signed-out');
    // Bridge answers again: the next renewal works.
    state.stall = false;
    await expect(fourth.token()).resolves.toEqual(expect.any(String));
    expect(fourth.session.get().status).toBe('signed-in');
    expect(fake.sessions().every((session) => !session.ended)).toBe(true);
    for (const tab of [tabs.first, tabs.second, third, fourth]) tab.destroy();
  });

  it('a page that opens while Bridge stalls its renewal is not signed out by the timeout', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    const { state, fetchFn } = stallingRefreshes(fake);
    const signedIn = clientOn(fake, { storage, fetch: fetchFn, loadFlags: false });
    await signedIn.ready;
    await signedIn.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    state.stall = true;
    const reloaded = clientOn(fake, { storage, fetch: fetchFn, timeoutMs: 100, loadFlags: false });
    await reloaded.ready.catch(() => undefined);
    expect(state.stalled).toBeGreaterThan(0);
    expect(reloaded.session.get().status).not.toBe('signed-out');
    expect(await storage.get(`bridge:${fake.issuer}:session`)).not.toBeNull();
    reloaded.destroy();
  });

  it('does not put a limit on the app\'s own API called through bridge.fetch', async () => {
    const { fake } = issuerWithPeople();
    const api = 'https://api.acme.test';
    const slowApi = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (urlOf(input).startsWith(api)) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return Response.json({ slow: true });
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    const client = clientOn(fake, { fetch: slowApi, timeoutMs: 50, tokenOrigins: [api], loadFlags: false });
    await client.ready;
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const answer = await client.fetch(`${api}/reports`);
    expect(await answer.json()).toEqual({ slow: true });
  });

  it('refuses a timeoutMs that is not a positive number', () => {
    const { fake } = issuerWithPeople();
    expect(() => clientOn(fake, { timeoutMs: 0 })).toThrow(BridgeError);
  });
});
