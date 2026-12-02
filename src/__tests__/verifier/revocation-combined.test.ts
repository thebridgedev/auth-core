/**
 * The combined revocation list (TBP-1113): every lane in one request,
 * answered "not modified" while nothing changed.
 *
 * Principle 5, only signed data is a fact: each lane in the combined list is
 * a page of that lane, and its checkpoint and every entry are checked against
 * that lane's own published key. Nothing else in the answer is trusted: how
 * current a lane is counts only from the time its own writer signed, never
 * from the answer, its ETag, or anything whoever serves the list adds.
 * Principle 6, taking access away works within seconds, everywhere: what the
 * list names is refused within the stated bound (10 seconds with the
 * defaults), and a copy that cannot be shown to be current refuses everything
 * rather than accept.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createCredentialVerifier,
  createRevocationPuller,
  RevocationListUnavailableError,
  type RevocationCheck,
  type RevocationPuller,
  type RevocationPullerOptions,
  type Verification,
} from '../../verifier/index.js';
import { APP, AUDIENCE, INTROSPECTION_URL, ISSUER, OTHER_APP, encodeSegment, fakeIntrospection, makeKeyRing, mint, personClaims, type KeyRing } from './fixtures.js';
import { LANES, LIST_URL, REVOCATION_JWKS_URL, alterEntry, fakeRevocationList, laneUrls, makeLaneKey, signCheckpoint, signEntry, type LaneKey } from './revocation-fixtures.js';

const COMBINED_URL = LIST_URL;

interface Asked {
  ifNoneMatch: string | null;
  cacheControl: string | null;
  /** The `cache` option of the fetch. */
  cache: string | null;
}
type Page = { checkpoint: unknown; entries: unknown[] };
type Body = { v: number; app: string; lanes: Record<string, Page> } & Record<string, unknown>;

/**
 * Bridge's combined list as Identity and Access serves it from the shared store: for each lane its entries and a
 * checkpoint signed with that lane's own key, by its writer: at the lane's last change, or at the writer's last sweep
 * (`sweep`, once a minute at Bridge). Nothing in it is signed by whoever serves it. The lanes' own routes answer next
 * to it, each with a checkpoint signed as it answers, as they always have.
 */
function fakeCombinedList(keys: Record<string, LaneKey>, now: () => number, app = APP) {
  const own = fakeRevocationList(keys, app, now);
  const checkpoints = new Map<string, string>();
  const asked: Asked[] = [];
  let served = 0;
  let version = 0;
  const state = {
    /** The answer's status instead of 200 or 304. */
    status: null as number | null,
    /** Changes the body before it is sent. */
    body: null as null | ((body: Body) => unknown | Promise<unknown>),
    /** Answers 304 whatever the request named. */
    always304: false,
    down: false,
    /** The lanes' own routes do not answer. */
    ownDown: false,
    /** A runtime whose fetch does not take the `cache` option. */
    refusesCacheOption: false,
  };
  const head = (lane: string): number => own.entries(lane).at(-1)?.seq ?? 0;
  /** The lane's writer signs how far its lane goes, as of `at`. */
  async function sign(lane: string, at = now()): Promise<void> {
    checkpoints.set(lane, await signCheckpoint(keys[lane] as LaneKey, { v: 1, app, lane, head: head(lane), floor: 1, floorAt: 0, at }));
    version += 1;
  }
  async function revoke(lane: string, revocation: Record<string, unknown> & { kind: string }, signedBy?: LaneKey): Promise<void> {
    await own.revoke(lane, revocation, signedBy);
    await sign(lane);
  }
  /** The writers' sweep: nothing new, each lane signed again by its own writer as of `at`. */
  async function sweep(only: readonly string[] = LANES, at = now()): Promise<void> {
    for (const lane of only) await sign(lane, at);
  }
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === REVOCATION_JWKS_URL) return Response.json({ keys: Object.values(keys).map((key) => key.publicJwk) });
    if (url !== COMBINED_URL) {
      if (state.ownDown) return new Response('{}', { status: 503 });
      return own.fetch(input, init);
    }
    if (state.refusesCacheOption && init?.cache !== undefined) throw new TypeError("The 'cache' field on 'RequestInitializerDict' is not implemented.");
    const headers = new Headers(init?.headers);
    asked.push({ ifNoneMatch: headers.get('if-none-match'), cacheControl: headers.get('cache-control'), cache: init?.cache ?? null });
    if (state.down) throw new TypeError('fetch failed');
    if (state.status !== null) return new Response('{}', { status: state.status });
    const etag = `W/"${app}-${String(version)}"`;
    if (state.always304 || headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    const fresh: Body = { v: 1, app, lanes: Object.fromEntries(LANES.map((lane) => [lane, { checkpoint: checkpoints.get(lane) as unknown, entries: own.entries(lane).map((entry) => entry.jws) as unknown[] }])) };
    served += 1;
    return Response.json(state.body ? await state.body(fresh) : fresh, { headers: { ETag: etag } });
  };
  return {
    fetch: fetchImpl as typeof fetch,
    revoke,
    sweep,
    state,
    asked,
    /** The lanes asked by their own routes, in order. */
    get ownAsked(): string[] {
      return own.requests.map((request) => request.lane);
    },
    ownRequests: own.requests,
    /** How many answers carried a list (200). */
    get served() {
      return served;
    },
    async start(): Promise<void> {
      await sweep();
    },
  };
}

function outcome(result: Verification): string {
  return result.ok ? 'accepted' : result.refusal.reason;
}

describe('@TBP-1113 the combined revocation list', () => {
  let ring: KeyRing;
  let keys: Record<string, LaneKey>;
  let list: ReturnType<typeof fakeCombinedList>;
  let clock: number;
  const introspection = fakeIntrospection({});

  beforeEach(async () => {
    ring ??= await makeKeyRing();
    keys ??= Object.fromEntries(await Promise.all(LANES.map(async (lane) => [lane, await makeLaneKey(lane)])));
    clock = Date.now();
    list = fakeCombinedList(keys, () => clock);
    await list.start();
  });

  function puller(overrides: Partial<RevocationPullerOptions> = {}): RevocationPuller {
    return createRevocationPuller({ appId: APP, lanes: laneUrls(), listUrl: COMBINED_URL, jwksUrl: REVOCATION_JWKS_URL, fetch: list.fetch, now: () => clock, ...overrides });
  }
  async function verifyToken(revocations: RevocationPuller, claims = personClaims(), check: RevocationCheck = revocations.check): Promise<string> {
    const token = await mint(ring.app, claims);
    const verifier = createCredentialVerifier({ appId: APP, issuer: ISSUER, audience: AUDIENCE, jwks: ring.jwks, introspectionUrl: INTROSPECTION_URL, fetch: introspection.fetch, revocationCheck: check });
    return outcome(await verifier.verify({ type: 'token', value: token }));
  }
  const problems = (revocations: RevocationPuller) => revocations.status().lanes.map((lane) => lane.problem);
  const lagOf = (revocations: RevocationPuller, lane: string) => clock - (revocations.status().lanes.find((each) => each.lane === lane)?.caughtUpAt ?? Number.NEGATIVE_INFINITY);

  describe('one request for every lane', () => {
    it('loads all four lanes with one request, and refuses what any lane names', async () => {
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      await list.revoke('members', { kind: 'session', id: 'sess-removed' });
      const revocations = puller();
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
      expect(list.ownAsked).toEqual([]);
      expect(revocations.status()).toMatchObject({ ready: true, lagMs: 0 });
      expect(revocations.status().lanes.map((lane) => [lane.lane, lane.seq])).toEqual([['sessions', 1], ['members', 1], ['billing', 0], ['apps', 0]]);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-removed' }))).toBe('revoked');
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-fine' }))).toBe('accepted');
    });

    it('asks with the ETag it holds, and "not modified" costs no list and no signature check', async () => {
      const revocations = puller();
      await revocations.sync();
      await revocations.sync();
      await revocations.sync();
      expect(list.asked.map((each) => each.ifNoneMatch === null)).toEqual([true, false, false]);
      expect(list.served).toBe(1);
      // The combined list may come from a shared cache in front of Bridge: the request's headers do not forbid it.
      expect(list.asked.every((each) => each.cacheControl === null)).toBe(true);
      expect(await verifyToken(revocations)).toBe('accepted');
    });

    it("never takes the list from the runtime's own cache: every request is sent with cache 'no-store'", async () => {
      const revocations = puller();
      await revocations.sync();
      await list.revoke('apps', { kind: 'session', id: 'sess-x' });
      await revocations.sync();
      clock += 2_000;
      await revocations.syncSoon();
      expect(list.asked).toHaveLength(3);
      expect(list.asked.every((each) => each.cache === 'no-store')).toBe(true);
    });

    it('on a runtime whose fetch refuses the cache option, asks without it and still loads; a list that is down is not taken for that', async () => {
      list.state.refusesCacheOption = true;
      const revocations = puller();
      await revocations.sync();
      await revocations.sync();
      expect(revocations.status().ready).toBe(true);
      expect(list.asked.map((each) => each.cache)).toEqual([null, null]);
      // A failed fetch that does not name the option is the list not answering: the option stays on.
      list.state.refusesCacheOption = false;
      list.state.down = true;
      const other = puller();
      await other.sync();
      list.state.down = false;
      await other.sync();
      expect(list.asked.slice(-2).map((each) => each.cache)).toEqual(['no-store', 'no-store']);
    });

    it('a new entry on any lane ends "not modified": the next request brings it, and only it is checked again', async () => {
      const revocations = puller();
      await revocations.sync();
      for (const lane of LANES) {
        await list.revoke(lane, { kind: 'session', id: `sess-${lane}` });
        await revocations.sync();
        expect(await verifyToken(revocations, personClaims({ sid: `sess-${lane}` })), lane).toBe('revoked');
      }
      expect(list.served).toBe(5);
      expect(list.ownAsked).toEqual([]);
      expect(problems(revocations)).toEqual([null, null, null, null]);
    });
  });

  describe("principle 6 (taking access away works within seconds, everywhere): how current a lane is counts only from its own writer's signed time", () => {
    it('"not modified" never makes the copy look current: it falls behind from the last signed time, and refuses everything past the limit', async () => {
      list.state.ownDown = true;
      const revocations = puller({ maxLagMs: 300_000 });
      await revocations.sync();
      // The writers stop signing (their relays are down, or a cache keeps answering): every answer is 304.
      for (let i = 0; i < 60; i += 1) {
        clock += 5_000;
        await revocations.sync();
      }
      expect(list.served).toBe(1);
      expect(revocations.status().lagMs).toBe(300_000);
      expect(await verifyToken(revocations)).toBe('accepted');
      clock += 5_000;
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(305_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
      await expect(revocations.check({} as never)).rejects.toBeInstanceOf(RevocationListUnavailableError);
    });

    it('a server that answers "not modified" to everything, forever, is refused past the limit even though every request succeeds', async () => {
      list.state.ownDown = true;
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-hidden' });
      list.state.always304 = true;
      clock += 60_000;
      await revocations.sync();
      // Within the limit the copy still answers (the revocation is held back, as a cut connection would hold it)...
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('accepted');
      clock += 31_000;
      // ...and past it everything is refused, the hidden session included.
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('unavailable');
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it("past the limit the lanes' own routes are asked before refusing: what the combined list held back is found there", async () => {
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-hidden' });
      list.state.always304 = true;
      clock += 91_000;
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('revoked');
      expect([...list.ownAsked].sort()).toEqual([...LANES].sort());
      // Asked as the lanes always were: never from a cache.
      expect(list.ownRequests.every((request) => request.cacheControl === 'no-store')).toBe(true);
      expect(revocations.status().lagMs).toBe(0);
      expect(await verifyToken(revocations)).toBe('accepted');
    });

    it('the same list replayed with status 200 does not move the signed time either', async () => {
      list.state.ownDown = true;
      const revocations = puller({ maxLagMs: 90_000 });
      let first: unknown = null;
      list.state.body = (body) => (first ??= body);
      await revocations.sync();
      await list.sweep();
      await list.revoke('sessions', { kind: 'session', id: 'sess-hidden' });
      clock += 91_000;
      await list.sweep();
      // The replay carries the old checkpoints; the ETag in the header is the new one, and is not what the copy trusts.
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(91_000);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('unavailable');
    });

    it('an unchanged list proves it is current again once its writers sign it again: each lane by its own key', async () => {
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      clock += 60_000;
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(60_000);
      await list.sweep();
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(0);
      expect(list.served).toBe(2);
      expect(list.ownAsked).toEqual([]);
    });

    it('is only as current as its least current lane: one writer that stopped signing holds the whole copy back, whatever the others say', async () => {
      list.state.ownDown = true;
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      clock += 100_000;
      await list.sweep(['sessions', 'members', 'apps']);
      await revocations.sync();
      expect(lagOf(revocations, 'sessions')).toBe(0);
      expect(lagOf(revocations, 'billing')).toBe(100_000);
      expect(revocations.status().lagMs).toBe(100_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
      // Only that lane is asked by its own route, and once it answers the copy is current again.
      list.state.ownDown = false;
      clock += 5_000;
      expect(await verifyToken(revocations)).toBe('accepted');
      expect(new Set(list.ownAsked)).toEqual(new Set(['billing']));
    });

    it("whoever serves the list cannot say a lane is current: a statement by another lane's key, or any unsigned time, moves nothing", async () => {
      list.state.ownDown = true;
      const revocations = puller({ maxLagMs: 90_000 });
      // Billing's lane as it is before the revocation: genuine, signed by Billing's own writer.
      let old: Page | null = null;
      list.state.body = (body) => {
        old ??= body.lanes['billing'] as Page;
        return body;
      };
      await revocations.sync();
      await list.revoke('billing', { kind: 'session', id: 'sess-hidden' });
      clock += 100_000;
      await list.sweep(['sessions', 'members', 'apps']);
      // The serving lane (sessions) is broken into: it serves Billing's lane as it was, genuine and old, and adds
      // everything it can sign or say itself that Billing is current as of now.
      const statement = await signEntry(keys['sessions'] as LaneKey, { v: 1, app: APP, by: 'sessions', lanes: Object.fromEntries(LANES.map((lane) => [lane, { head: 0, floor: 1, floorAt: 0, at: clock }])) }, { typ: 'revocation-combined+jws' });
      list.state.body = (body) => ({ ...body, at: clock, combined: statement, vouched: { billing: clock }, lanes: { ...body.lanes, billing: old as Page } });
      await revocations.sync();
      expect(problems(revocations)).toEqual([null, null, null, null]);
      // Billing's lane counts from the time Billing's own key signed, and nothing else.
      expect(lagOf(revocations, 'billing')).toBe(100_000);
      expect(lagOf(revocations, 'sessions')).toBe(0);
      expect(revocations.status().lagMs).toBe(100_000);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('unavailable');
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it("a lane's checkpoint signed with another lane's key is refused, though that key is published and the checkpoint names the lane", async () => {
      const revocations = puller();
      await revocations.sync();
      clock += 60_000;
      await list.sweep(['sessions', 'members', 'apps']);
      const forged = await signCheckpoint(keys['sessions'] as LaneKey, { v: 1, app: APP, lane: 'billing', head: 0, floor: 1, floorAt: 0, at: clock });
      list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, billing: { checkpoint: forged, entries: [] } } });
      await revocations.sync();
      expect(revocations.status().lanes.find((lane) => lane.lane === 'billing')?.problem).toMatch(/another lane's key/);
      expect(lagOf(revocations, 'billing')).toBe(60_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('a checkpoint dated in the future is refused', async () => {
      await list.sweep(['billing'], clock + 60_000);
      const revocations = puller();
      await revocations.sync();
      expect(revocations.status().lanes.find((lane) => lane.lane === 'billing')?.problem).toMatch(/future/);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('with the defaults a check never answers from a copy more than 10 seconds old: a revocation is refused within that, with no push', async () => {
      const revocations = createRevocationPuller({ appId: APP, lanes: laneUrls(), listUrl: COMBINED_URL, jwksUrl: REVOCATION_JWKS_URL, fetch: list.fetch, now: () => clock });
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-late' });
      clock += 9_000;
      const before = list.asked.length;
      // 9 seconds after its last fetch the copy still answers by itself (a running puller would have fetched at 5).
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-late' }))).toBe('accepted');
      clock += 1_001;
      // Past 10 seconds the check fetches first and decides after.
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-late' }))).toBe('revoked');
      expect(list.asked.length).toBeGreaterThan(before);
      expect(list.ownAsked).toEqual([]);
    });

    it('strict 90-second checks keep their margin at the real cadence: writers sign once a minute, the puller asks every 5 seconds', async () => {
      // What Bridge adds between a writer signing and the list serving it: its own caches (5 + 2 + 5 seconds).
      const SERVED_AFTER = 12_000;
      const offsets: Record<string, number> = { sessions: 0, members: 15_000, billing: 30_000, apps: 45_000 };
      const revocations = puller();
      const strict = revocations.checkWithin(90_000);
      const due = new Map<string, number>(LANES.map((lane) => [lane, clock + (offsets[lane] as number)]));
      const waiting: { lane: string; at: number; from: number }[] = [];
      let sweeping = true;
      let worst = 0;
      const outcomes = new Set<string>();
      /** `ms` of a server checking every second and fetching every 5, while the writers sweep every minute. */
      const run = async (ms: number, each?: (result: string) => void): Promise<void> => {
        const from = clock;
        for (let t = 0; t <= ms; t += 1_000) {
          clock = from + t;
          for (const lane of LANES) {
            const at = due.get(lane) as number;
            if (sweeping && clock >= at) {
              waiting.push({ lane, at, from: at + SERVED_AFTER });
              due.set(lane, at + 60_000);
            }
          }
          for (const signed of waiting.filter((one) => one.from <= clock)) {
            await list.sweep([signed.lane], signed.at);
            waiting.splice(waiting.indexOf(signed), 1);
          }
          if (t % 5_000 === 0) await revocations.sync();
          const result = await verifyToken(revocations, personClaims(), strict);
          outcomes.add(result);
          each?.(result);
          worst = Math.max(worst, revocations.status().lagMs);
        }
      };
      await revocations.sync();

      // Ten minutes of the ordinary cadence: no strict check is refused, and no lane's own route is needed.
      await run(600_000);
      expect([...outcomes]).toEqual(['accepted']);
      expect(list.ownAsked).toEqual([]);
      // The copy is at most a sweep, Bridge's caches and one fetch behind: 13 seconds inside the limit.
      expect(worst).toBeGreaterThan(60_000);
      expect(worst).toBeLessThanOrEqual(60_000 + SERVED_AFTER + 5_000);

      // Billing's writer runs 25 seconds late once: the combined list leaves its lane past 90 seconds. The strict check
      // is not refused: Billing's own route is asked, as before there was a combined list, and only Billing's.
      due.set('billing', (due.get('billing') as number) + 25_000);
      await run(180_000);
      expect([...outcomes]).toEqual(['accepted']);
      expect(new Set(list.ownAsked)).toEqual(new Set(['billing']));
      expect(list.ownAsked.length).toBeLessThanOrEqual(2);

      // The writers stop and the lanes' own routes do not answer: the strict check holds for exactly its 90 seconds
      // from the last signed time and then refuses, while the ordinary check (5 minutes) still answers.
      sweeping = false;
      waiting.length = 0;
      list.state.ownDown = true;
      outcomes.clear();
      await run(200_000, (result) => expect(result).toBe(revocations.status().lagMs > 90_000 ? 'unavailable' : 'accepted'));
      expect([...outcomes].sort()).toEqual(['accepted', 'unavailable']);
      expect(await verifyToken(revocations)).toBe('accepted');
    }, 60_000);
  });

  describe('principle 5 (only signed data is a fact): a forged, unsigned or mismatched list is refused, and nothing in it is applied', () => {
    const refused = async (revocations: RevocationPuller, reason: RegExp): Promise<void> => {
      expect(problems(revocations).some((problem) => problem !== null && reason.test(problem)), JSON.stringify(problems(revocations))).toBe(true);
      expect(await verifyToken(revocations)).toBe('unavailable');
    };
    const withCheckpoint = (lane: string, change: (jws: string) => unknown | Promise<unknown>) => {
      list.state.body = async (body) => ({ ...body, lanes: { ...body.lanes, [lane]: { ...(body.lanes[lane] as Page), checkpoint: await change((body.lanes[lane] as Page).checkpoint as string) } } });
    };

    it('refuses a list in which a lane has no checkpoint, an unsigned one, or one whose payload was changed after signing', async () => {
      withCheckpoint('members', () => undefined);
      let revocations = puller();
      await revocations.sync();
      await refused(revocations, /no signed checkpoint/);

      withCheckpoint('members', () => `${encodeSegment({ alg: 'none', typ: 'revocation-checkpoint+jws' })}.${encodeSegment({ v: 1, app: APP, lane: 'members', head: 0, floor: 1, floorAt: 0, at: clock })}.`);
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /unsigned|signature/);

      withCheckpoint('members', (jws) => alterEntry(jws, (changed) => (changed['at'] = clock + 1)));
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /signature does not match/);
    });

    it('refuses a checkpoint signed with a key that is not published, and a signed entry served as a checkpoint', async () => {
      const stranger = await makeLaneKey('members', 'stranger-key');
      withCheckpoint('members', () => signCheckpoint(stranger, { v: 1, app: APP, lane: 'members', head: 0, floor: 1, floorAt: 0, at: clock }));
      let revocations = puller();
      await revocations.sync();
      await refused(revocations, /not published/);

      withCheckpoint('members', () => signEntry(keys['members'] as LaneKey, { v: 1, app: APP, lane: 'members', head: 0, floor: 1, floorAt: 0, at: clock }));
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /not a revocation checkpoint/);
    });

    it('a forged list never undoes a copy that had loaded: everything is refused until a good list arrives', async () => {
      const revocations = puller();
      await revocations.sync();
      expect(await verifyToken(revocations)).toBe('accepted');
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      // The attacker cannot sign for the lane: it drops the new entry and signs the old head itself.
      const stranger = await makeLaneKey('sessions', 'stranger-key');
      const forged = await signCheckpoint(stranger, { v: 1, app: APP, lane: 'sessions', head: 0, floor: 1, floorAt: 0, at: clock });
      list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, sessions: { checkpoint: forged, entries: [] } } });
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('unavailable');
      // No ETag is kept from a refused list: the next request asks for the whole list.
      await revocations.sync();
      expect(list.asked.at(-1)?.ifNoneMatch).toBeNull();
      // And a lane that failed its check is not asked by its own route to get past it.
      expect(list.ownAsked).toEqual([]);
      list.state.body = null;
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      expect(await verifyToken(revocations)).toBe('accepted');
    });

    it('refuses a list that holds an entry back, a gap, an altered entry and an entry of another lane', async () => {
      await list.revoke('members', { kind: 'session', id: 'a' });
      await list.revoke('members', { kind: 'session', id: 'b' });
      const serve = (change: (entries: unknown[]) => unknown[]) => {
        list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, members: { ...(body.lanes['members'] as Page), entries: change((body.lanes['members'] as Page).entries) } } });
      };
      serve((entries) => entries.slice(0, 1));
      let revocations = puller();
      await revocations.sync();
      await refused(revocations, /did not send/);

      serve((entries) => entries.slice(1));
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /gap/);

      serve((entries) => [alterEntry(entries[0] as string, (payload) => (payload['id'] = 'someone-else')), entries[1]]);
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /signature does not match/);

      const foreign = await signEntry(keys['billing'] as LaneKey, { v: 1, app: APP, lane: 'billing', seq: 1, at: clock, kind: 'session', id: 'x' });
      serve((entries) => [foreign, entries[1]]);
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /another lane/);
    });

    it("never takes another app's list for its own: a body, a checkpoint or an entry of another app is refused", async () => {
      // Another app's whole list, validly signed for that app.
      const theirs = fakeCombinedList(keys, () => clock, OTHER_APP);
      await theirs.start();
      await theirs.revoke('sessions', { kind: 'session', id: 'their-session' });
      let revocations = puller({ fetch: theirs.fetch });
      await revocations.sync();
      await refused(revocations, /another app/);

      // The other app's lanes under this app's name in the body.
      theirs.state.body = (body) => ({ ...body, app: APP });
      revocations = puller({ fetch: theirs.fetch });
      await revocations.sync();
      await refused(revocations, /checkpoint belongs to another app/);

      // This app's checkpoints, with an entry of another app's on a lane, signed by that lane.
      const smuggled = await signEntry(keys['members'] as LaneKey, { v: 1, app: OTHER_APP, lane: 'members', seq: 1, at: clock, kind: 'session', id: 'smuggled' });
      const one = await signCheckpoint(keys['members'] as LaneKey, { v: 1, app: APP, lane: 'members', head: 1, floor: 1, floorAt: 0, at: clock });
      list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, members: { checkpoint: one, entries: [smuggled] } } });
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /entry belongs to another app/);
    });

    it('"not modified" to a request that named no copy is not an answer', async () => {
      list.state.always304 = true;
      list.state.ownDown = true;
      const revocations = puller();
      await revocations.sync();
      expect(revocations.status().ready).toBe(false);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('a list that cannot be fetched only lets the copy fall behind: it never looks current, and never loads from nothing', async () => {
      list.state.ownDown = true;
      list.state.down = true;
      const cold = puller();
      await cold.sync();
      expect(await verifyToken(cold)).toBe('unavailable');
      list.state.down = false;
      const warm = puller({ maxLagMs: 90_000 });
      await warm.sync();
      list.state.status = 503;
      clock += 91_000;
      await warm.sync();
      expect(warm.status().lanes[0]?.error).toMatch(/503/);
      expect(await verifyToken(warm)).toBe('unavailable');
    });
  });

  describe('older lists, older Bridge', () => {
    it("a page older than its copy (a cache, or a copy of Bridge a moment behind) is left alone, and that lane's own route is asked in the same fetch", async () => {
      const revocations = puller();
      let old: unknown = null;
      list.state.body = (body) => (old ??= body);
      await revocations.sync();
      list.state.body = null;
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      // The older list again, and meanwhile one more revocation the older list does not hold.
      await list.revoke('sessions', { kind: 'session', id: 'sess-next' });
      list.state.body = () => old;
      clock += 5_000;
      await revocations.sync();
      // What the copy took is kept, nothing is trusted from the older page, and the lane is brought up to date by its own route.
      expect(list.ownAsked).toEqual(['sessions']);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-next' }))).toBe('revoked');
      expect(revocations.status().lanes[0]).toMatchObject({ seq: 2, problem: null, error: null });
      expect(revocations.status().lagMs).toBe(5_000);
    });

    it('where Bridge serves no combined list (404), asks each lane as before, and tries the list again after 5 minutes', async () => {
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      list.state.status = 404;
      const revocations = puller();
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
      expect([...list.ownAsked].sort()).toEqual([...LANES].sort());
      // The lanes are asked as they always were: never from a cache.
      expect(list.ownRequests.every((request) => request.cacheControl === 'no-store')).toBe(true);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
      clock += 5 * 60_000 + 1;
      list.state.status = null;
      await list.sweep();
      await revocations.sync();
      expect(list.asked).toHaveLength(2);
      expect(revocations.status().lanes.every((lane) => lane.problem === null)).toBe(true);
    });

    it('without listUrl nothing changes: one request per lane', async () => {
      const each = fakeRevocationList(keys, APP, () => clock);
      const revocations = createRevocationPuller({ appId: APP, lanes: laneUrls(), jwksUrl: REVOCATION_JWKS_URL, fetch: each.fetch, now: () => clock });
      await revocations.sync();
      expect(each.requests).toHaveLength(LANES.length);
    });
  });

  describe('a push is only ever an accelerator', () => {
    it('syncSoon fetches now, past any shared cache, at most once a second, and what comes back is checked like any other fetch', async () => {
      const revocations = puller();
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      clock += 1_500;
      await revocations.syncSoon();
      expect(list.asked.at(-1)?.cacheControl).toBe('no-cache');
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      const before = list.asked.length;
      await revocations.syncSoon();
      await revocations.syncSoon();
      expect(list.asked.length).toBe(before);
      clock += 1_000;
      await revocations.syncSoon();
      expect(list.asked.length).toBe(before + 1);
      // The next ordinary fetch may come from the cache again.
      await revocations.sync();
      expect(list.asked.at(-1)?.cacheControl).toBeNull();
    });

    it('a push with a forged list behind it changes nothing for the worse: the list is refused as always', async () => {
      const revocations = puller();
      await revocations.sync();
      const stranger = await makeLaneKey('sessions', 'stranger-key');
      const forged = await signCheckpoint(stranger, { v: 1, app: APP, lane: 'sessions', head: 0, floor: 1, floorAt: 0, at: clock + 2_000 });
      list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, sessions: { checkpoint: forged, entries: [] } } });
      clock += 2_000;
      await list.sweep();
      await revocations.syncSoon();
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('never rejects, even when the list is down', async () => {
      const revocations = puller();
      list.state.down = true;
      await expect(revocations.syncSoon()).resolves.toBeUndefined();
    });
  });
});
