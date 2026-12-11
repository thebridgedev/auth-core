/**
 * The revocation puller with Bridge's "the list changed" notices (TBP-1255),
 * run on Node and in an edge runtime (`revocation-notices.node.test.ts`,
 * `revocation-notices.edge.test.ts`).
 *
 * Principle 6, taking access away works within seconds, everywhere: a notice
 * wakes the puller at once. Principle 5, only signed data is a fact: a
 * notice is a hint, never proof, so a missing, late, forged or replayed one
 * can never make the puller accept what the signed list names, nor trust a
 * copy longer than its limits allow.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCredentialVerifier, createRevocationPuller, type RevocationNotice, type RevocationNotices, type RevocationPuller, type RevocationPullerOptions, type Verification } from '../../verifier/index.js';
import { APP, AUDIENCE, ISSUER, makeKeyRing, mint, personClaims, type KeyRing } from './fixtures.js';
import { LANES, REVOCATION_JWKS_URL, fakeRevocationList, laneUrls, makeLaneKey, type LaneKey } from './revocation-fixtures.js';

/** A stand-in for Live's server channel: the test sends notices and says whether they can arrive. */
function fakeNotices() {
  let handlers: Parameters<RevocationNotices['listen']>[0] | null = null;
  let stopped = 0;
  const notices: RevocationNotices = {
    listen(given) {
      handlers = given;
      return () => {
        handlers = null;
        stopped += 1;
      };
    },
  };
  return {
    notices,
    send: (notice: RevocationNotice) => handlers?.notice(notice),
    connected: (value: boolean) => handlers?.connected(value),
    get listening() {
      return handlers !== null;
    },
    get stopped() {
      return stopped;
    },
  };
}

function outcome(result: Verification): string {
  return result.ok ? 'accepted' : result.refusal.reason;
}

const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

export function defineRevocationNoticesSuite(runtime: string): void {
  describe(`revocation puller with notices (${runtime}, TBP-1255)`, () => {
    let ring: KeyRing;
    let keys: Record<string, LaneKey>;
    let list: ReturnType<typeof fakeRevocationList>;
    let clock: number;
    let live: ReturnType<typeof fakeNotices>;
    const pullers: RevocationPuller[] = [];

    beforeEach(async () => {
      ring ??= await makeKeyRing();
      keys ??= Object.fromEntries(await Promise.all(LANES.map(async (lane) => [lane, await makeLaneKey(lane)])));
      clock = Date.now();
      list = fakeRevocationList(keys, APP, () => clock);
      live = fakeNotices();
    });

    afterEach(() => {
      for (const each of pullers.splice(0)) each.stop();
    });

    function puller(overrides: Partial<RevocationPullerOptions> = {}): RevocationPuller {
      const made = createRevocationPuller({ appId: APP, lanes: laneUrls(), jwksUrl: REVOCATION_JWKS_URL, fetch: list.fetch, now: () => clock, notices: live.notices, ...overrides });
      pullers.push(made);
      return made;
    }

    async function verifyToken(revocations: RevocationPuller, claims = personClaims(), options = {}) {
      const verifier = createCredentialVerifier({ appId: APP, issuer: ISSUER, audience: AUDIENCE, jwks: ring.jwks, revocationCheck: revocations.check });
      return outcome(await verifier.verify({ type: 'token', value: await mint(ring.app, claims, options) }));
    }

    /** A started puller, loaded, its notices connected. */
    async function listening(overrides: Partial<RevocationPullerOptions> = {}): Promise<RevocationPuller> {
      const revocations = puller(overrides).start();
      await revocations.sync();
      live.connected(true);
      await revocations.sync();
      await settle();
      return revocations;
    }

    const fetchesOf = (lane: string) => list.requests.filter((request) => request.lane === lane).length;

    it('principle 6 (taking access away works within seconds, everywhere): a notice wakes the puller at once, and a check right after it waits for that fetch and refuses', async () => {
      const revocations = await listening();
      expect(revocations.status().updates).toBe('live');
      expect(await verifyToken(revocations, personClaims(), { subject: 'user-bob' })).toBe('accepted');

      const entry = await list.revoke('members', { kind: 'person', id: 'user-bob', workspace: 'ws-alpha' });
      const before = fetchesOf('members');
      const sessions = fetchesOf('sessions');
      live.send({ lane: 'members', seq: entry.seq });
      // No timer, no interval: the very next check is refused.
      expect(await verifyToken(revocations, personClaims(), { subject: 'user-bob' })).toBe('revoked');
      expect(fetchesOf('members')).toBe(before + 1);
      // Only the lane the notice named was fetched.
      expect(fetchesOf('sessions')).toBe(sessions);
    });

    it('principle 6 (taking access away works within seconds, everywhere): a notice that arrives while an older fetch is under way is not lost when that fetch ends', async () => {
      let hold: Promise<void> | null = null;
      let release: () => void = () => {};
      const held = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (hold !== null && String(input).includes('/members')) await hold;
        return list.fetch(input, init);
      }) as typeof fetch;
      const revocations = await listening({ fetch: held });
      hold = new Promise<void>((resolve) => (release = resolve));
      // A fetch of every lane, sent before the revocation, is held back.
      const older = revocations.sync();
      await settle();
      const entry = await list.revoke('members', { kind: 'person', id: 'user-bob', workspace: 'ws-alpha' });
      live.send({ lane: 'members', seq: entry.seq });
      hold = null;
      release();
      await older;
      expect(await verifyToken(revocations, personClaims(), { subject: 'user-bob' })).toBe('revoked');
    });

    it('fetches only once a minute while notices arrive, and a check trusts the copy for 75 seconds; without notices it is back to every 5 seconds', async () => {
      const timers: Array<{ fn: () => void; ms: number }> = [];
      const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        timers.push({ fn, ms: ms ?? 0 });
        return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout);
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
      try {
        const revocations = puller().start();
        await revocations.sync();
        await settle();
        expect(timers.at(-1)?.ms).toBe(5000);
        live.connected(true);
        await revocations.sync();
        await settle();
        expect(timers.at(-1)?.ms).toBe(60_000);

        // Busy and live: checks within the minute after the last fetch ask the list nothing (polling would have asked 11 times).
        const requests = list.requests.length;
        const base = clock;
        for (const step of [5_000, 10_001, 20_000, 40_000, 59_000]) {
          clock = base + step;
          expect(await verifyToken(revocations)).toBe('accepted');
        }
        await settle();
        expect(list.requests.length).toBe(requests);

        // Notices stop: polling again, at once.
        live.connected(false);
        await revocations.sync();
        await settle();
        expect(revocations.status().updates).toBe('polling');
        expect(timers.at(-1)?.ms).toBe(5000);
      } finally {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      }
    });

    it('principle 6 (taking access away works within seconds, everywhere): a lost notice delays a revocation by one safety interval at most: a check on a copy older than 75 seconds fetches before it decides', async () => {
      const revocations = await listening();
      await list.revoke('sessions', { kind: 'session', id: 'sess-lost' });
      // The notice never arrives.
      clock += 30_000;
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-lost' }))).toBe('accepted');
      clock += 45_001;
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-lost' }))).toBe('revoked');
    });

    it('principle 5 (only signed data is a fact): a forged notice for entries the list does not have costs one fetch and changes nothing: no refusal, no gap, no copy trusted longer', async () => {
      const revocations = await listening();
      const before = fetchesOf('members');
      live.send({ lane: 'members', seq: 999 });
      expect(await verifyToken(revocations)).toBe('accepted');
      expect(fetchesOf('members')).toBe(before + 1);
      const members = revocations.status().lanes.find((lane) => lane.lane === 'members');
      expect(members).toMatchObject({ seq: 0, head: 0, problem: null });
      // The signed checkpoint said otherwise: the notice is forgotten, and the next check waits for nothing.
      expect(await verifyToken(revocations)).toBe('accepted');
      expect(fetchesOf('members')).toBe(before + 1);
    });

    it('principle 6 (taking access away works within seconds, everywhere): notices never keep a copy alive: with the list down, a flood of notices still ends in refusals once the copy is further behind than its limit', async () => {
      const revocations = await listening({ maxLagMs: 60_000 });
      list.setDown(true);
      for (let i = 0; i < 5; i++) {
        clock += 15_000;
        live.send({ lane: 'members', seq: 1 + i });
        live.send({ all: true });
        await settle();
      }
      expect(revocations.status().lagMs).toBeGreaterThan(60_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('ignores a replayed or late notice for entries the copy already has, a lane it does not follow, and a malformed one', async () => {
      const revocations = await listening();
      const entry = await list.revoke('members', { kind: 'person', id: 'user-x' });
      await revocations.sync();
      const before = list.requests.length;
      live.send({ lane: 'members', seq: entry.seq });
      live.send({ lane: 'members', seq: 0 });
      live.send({ lane: 'elsewhere', seq: 5 });
      live.send({ lane: 'members', seq: Number.NaN });
      live.send({ lane: 'members', seq: 1.5 });
      live.send(null as unknown as RevocationNotice);
      live.send({ all: false } as unknown as RevocationNotice);
      await settle();
      expect(list.requests.length).toBe(before);
      expect(await verifyToken(revocations)).toBe('accepted');
    });

    it('fetches every lane on "many changed", and folds a burst of notices into few fetches', async () => {
      const revocations = await listening();
      const before = list.requests.length;
      live.send({ all: true });
      await revocations.sync();
      await settle();
      expect(list.requests.length - before).toBeGreaterThanOrEqual(LANES.length);

      const burst = list.requests.length;
      for (let i = 0; i < 20; i++) {
        const entry = await list.revoke('sessions', { kind: 'session', id: `sess-${String(i)}` });
        live.send({ lane: 'sessions', seq: entry.seq });
      }
      await settle();
      // At most one fetch started by notices a second: far fewer than one per notice.
      expect(list.requests.length - burst).toBeLessThan(5);
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      await settle();
      expect(revocations.status().lanes.find((lane) => lane.lane === 'sessions')?.seq).toBe(20);
    });

    it('falls back to polling when the notices cannot be listened to, and stops listening when stopped', async () => {
      const broken: RevocationNotices = {
        listen() {
          throw new Error('no socket here');
        },
      };
      const polling = puller({ notices: broken }).start();
      await polling.sync();
      expect(polling.status().updates).toBe('polling');
      expect(await verifyToken(polling)).toBe('accepted');

      const revocations = await listening();
      expect(live.listening).toBe(true);
      revocations.stop();
      expect(live.listening).toBe(false);
      expect(live.stopped).toBe(1);
      // A notice after stop does nothing.
      const before = list.requests.length;
      live.send({ all: true });
      await settle();
      expect(list.requests.length).toBe(before);
    });

    it('principle 6 (taking access away works within seconds, everywhere): a strict check (writes, sensitive actions) trusts a copy for a third of its limit while live, so a lost notice delays it 30 seconds at most', async () => {
      const revocations = await listening();
      await list.revoke('sessions', { kind: 'session', id: 'sess-strict' });
      const strict = createCredentialVerifier({ appId: APP, issuer: ISSUER, audience: AUDIENCE, jwks: ring.jwks, revocationCheck: revocations.checkWithin(90_000) });
      const token = await mint(ring.app, personClaims({ sid: 'sess-strict' }));
      clock += 29_000;
      expect(outcome(await strict.verify({ type: 'token', value: token }))).toBe('accepted');
      clock += 2_000;
      expect(outcome(await strict.verify({ type: 'token', value: token }))).toBe('revoked');
    });

    it('keeps every limit: a strict check while live still refuses a copy more than its limit behind', async () => {
      const revocations = await listening();
      list.setDown(true);
      clock += 45_000;
      const strict = createCredentialVerifier({ appId: APP, issuer: ISSUER, audience: AUDIENCE, jwks: ring.jwks, revocationCheck: revocations.checkWithin(30_000) });
      expect(outcome(await strict.verify({ type: 'token', value: await mint(ring.app, personClaims()) }))).toBe('unavailable');
    });
  });
}
