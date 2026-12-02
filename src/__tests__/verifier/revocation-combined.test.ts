/**
 * The combined revocation list (TBP-1113): every lane in one request,
 * answered "not modified" while nothing changed, asked for every 15 seconds.
 *
 * Principle 5, only signed data is a fact: the combined statement, every
 * lane's checkpoint and every entry is checked against its signer's published
 * key, and nothing unsigned moves the copy on. Principle 6, taking access
 * away works within seconds, everywhere: what the list names is refused
 * within the stated bound (20 seconds with the defaults), and a copy that
 * cannot be shown to be current refuses everything rather than accept.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createCredentialVerifier,
  createRevocationPuller,
  RevocationListUnavailableError,
  type RevocationPuller,
  type RevocationPullerOptions,
  type Verification,
} from '../../verifier/index.js';
import { APP, AUDIENCE, INTROSPECTION_URL, ISSUER, OTHER_APP, encodeSegment, fakeIntrospection, makeKeyRing, mint, personClaims, type KeyRing } from './fixtures.js';
import { LANES, LIST_URL, REVOCATION_JWKS_URL, alterEntry, fakeRevocationList, laneUrls, makeLaneKey, signCheckpoint, signEntry, type LaneKey } from './revocation-fixtures.js';

const COMBINED_URL = LIST_URL;
const COMBINED_TYPE = 'revocation-combined+jws';
const SIGNER = 'sessions';

interface Asked {
  ifNoneMatch: string | null;
  cacheControl: string | null;
}
interface Said {
  head: number;
  floor: number;
  floorAt: number;
  at: number;
}

/**
 * Bridge's combined list as Identity and Access serves it from the shared store: each lane's entries and the checkpoint
 * its writer signed at its last change, and a statement signed with the serving lane's key saying each lane's head and
 * the time its writer last vouched for (`sweep` moves it on, as the writers' one-minute marker does).
 */
function fakeCombinedList(keys: Record<string, LaneKey>, now: () => number, app = APP) {
  const lanes = new Map<string, { jws: string; seq: number }[]>(LANES.map((lane) => [lane, []]));
  const checkpoints = new Map<string, { jws: string; payload: Record<string, unknown> }>();
  const vouched = new Map<string, number>();
  const asked: Asked[] = [];
  let served = 0;
  const state = {
    /** The answer's status instead of 200 or 304. */
    status: null as number | null,
    /** Changes the statement's payload before it is signed. */
    statement: null as null | ((payload: { v: number; app: string; by: string; lanes: Record<string, Said> }) => void),
    /** Signs the statement instead of the serving lane's key. */
    sign: null as null | ((payload: Record<string, unknown>) => Promise<unknown> | unknown),
    /** Changes the body before it is sent. */
    body: null as null | ((body: { v: number; app: string; combined: unknown; lanes: Record<string, { checkpoint: unknown; entries: unknown[] }> }) => unknown),
    /** Answers 304 whatever the request named. */
    always304: false,
    down: false,
  };
  async function checkpoint(lane: string): Promise<void> {
    const list = lanes.get(lane) ?? [];
    const payload = { v: 1, app, lane, head: list.at(-1)?.seq ?? 0, floor: 1, floorAt: 0, at: now() };
    checkpoints.set(lane, { jws: await signCheckpoint(keys[lane] as LaneKey, payload), payload });
  }
  async function revoke(lane: string, revocation: Record<string, unknown>, forApp = app): Promise<void> {
    const list = lanes.get(lane) ?? [];
    const seq = (list.at(-1)?.seq ?? 0) + 1;
    list.push({ seq, jws: await signEntry(keys[lane] as LaneKey, { v: 1, app: forApp, lane, seq, at: now(), ...revocation }) });
    await checkpoint(lane);
    vouched.set(lane, now());
  }
  /** Every writer's sweep: nothing new, its lane vouched for as of now. */
  const sweep = (only: readonly string[] = LANES): void => {
    for (const lane of only) vouched.set(lane, now());
  };
  const etagOf = (payload: unknown): string => `W/"${encodeSegment(payload as Record<string, unknown>)}"`;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === REVOCATION_JWKS_URL) return Response.json({ keys: Object.values(keys).map((key) => key.publicJwk) });
    if (url !== COMBINED_URL) return new Response('not found', { status: 404 });
    const headers = new Headers(init?.headers);
    asked.push({ ifNoneMatch: headers.get('if-none-match'), cacheControl: headers.get('cache-control') });
    if (state.down) throw new TypeError('fetch failed');
    if (state.status !== null) return new Response('{}', { status: state.status });
    const payload = {
      v: 1,
      app,
      by: SIGNER,
      lanes: Object.fromEntries(LANES.map((lane) => [lane, { head: checkpoints.get(lane)?.payload.head as number, floor: 1, floorAt: 0, at: vouched.get(lane) ?? 0 }])) as Record<string, Said>,
    };
    state.statement?.(payload);
    const etag = etagOf(payload);
    if (state.always304 || headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    const combined = state.sign ? await state.sign(payload) : await signEntry(keys[SIGNER] as LaneKey, payload, { typ: COMBINED_TYPE });
    const fresh = { v: 1, app, combined, lanes: Object.fromEntries(LANES.map((lane) => [lane, { checkpoint: checkpoints.get(lane)?.jws as unknown, entries: (lanes.get(lane) ?? []).map((entry) => entry.jws) as unknown[] }])) };
    served += 1;
    return Response.json(state.body ? state.body(fresh) : fresh, { headers: { ETag: etag } });
  };
  return {
    fetch: fetchImpl as typeof fetch,
    revoke,
    sweep,
    state,
    asked,
    /** How many answers carried a list (200). */
    get served() {
      return served;
    },
    async start(): Promise<void> {
      for (const lane of LANES) await checkpoint(lane);
      sweep();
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
    return createRevocationPuller({ appId: APP, lanes: laneUrls(), listUrl: COMBINED_URL, listSignedBy: SIGNER, jwksUrl: REVOCATION_JWKS_URL, fetch: list.fetch, now: () => clock, ...overrides });
  }
  async function verifyToken(revocations: RevocationPuller, claims = personClaims()): Promise<string> {
    const token = await mint(ring.app, claims);
    const verifier = createCredentialVerifier({ appId: APP, issuer: ISSUER, audience: AUDIENCE, jwks: ring.jwks, introspectionUrl: INTROSPECTION_URL, fetch: introspection.fetch, revocationCheck: revocations.check });
    return outcome(await verifier.verify({ type: 'token', value: token }));
  }
  const problems = (revocations: RevocationPuller) => revocations.status().lanes.map((lane) => lane.problem);

  describe('one request for every lane', () => {
    it('loads all four lanes with one request, and refuses what any lane names', async () => {
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      await list.revoke('members', { kind: 'session', id: 'sess-removed' });
      const revocations = puller();
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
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
      // The combined list may come from a shared cache: the request does not forbid it.
      expect(list.asked.every((each) => each.cacheControl === null)).toBe(true);
      expect(await verifyToken(revocations)).toBe('accepted');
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
      expect(problems(revocations)).toEqual([null, null, null, null]);
    });
  });

  describe('principle 6 (taking access away works within seconds, everywhere): how current the copy is counts only from signed time', () => {
    it('"not modified" never makes the copy look current: it falls behind from the last signed time, and refuses everything past the limit', async () => {
      const revocations = puller({ maxLagMs: 300_000 });
      await revocations.sync();
      // The writers stop vouching (their relays are down, or a cache keeps answering): every answer is 304.
      for (let i = 0; i < 20; i += 1) {
        clock += 15_000;
        await revocations.sync();
      }
      expect(list.served).toBe(1);
      expect(revocations.status().lagMs).toBe(300_000);
      expect(await verifyToken(revocations)).toBe('accepted');
      clock += 15_000;
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(315_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
      await expect(revocations.check({} as never)).rejects.toBeInstanceOf(RevocationListUnavailableError);
    });

    it('a server that answers "not modified" to everything, forever, is refused past the limit even though every request succeeds', async () => {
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

    it('the same list replayed with status 200 does not move the signed time either', async () => {
      const revocations = puller({ maxLagMs: 90_000 });
      let first: unknown = null;
      list.state.body = (body) => (first ??= body);
      await revocations.sync();
      list.sweep();
      await list.revoke('sessions', { kind: 'session', id: 'sess-hidden' });
      clock += 91_000;
      list.sweep();
      // The replay carries the old statement; the ETag in the header is the new one, and is not what the copy trusts.
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(91_000);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-hidden' }))).toBe('unavailable');
    });

    it('an unchanged list proves it is current again once its writers vouch for it: the statement carries their newer time', async () => {
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      clock += 60_000;
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(60_000);
      list.sweep();
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(0);
      expect(list.served).toBe(2);
    });

    it('is only as current as its least current lane: one writer that stopped vouching holds the whole copy back', async () => {
      const revocations = puller({ maxLagMs: 90_000 });
      await revocations.sync();
      clock += 100_000;
      list.sweep(['sessions', 'members', 'apps']);
      await revocations.sync();
      expect(revocations.status().lagMs).toBe(100_000);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('a statement dated in the future is refused', async () => {
      list.state.statement = (payload) => {
        (payload.lanes['billing'] as Said).at = clock + 60_000;
      };
      const revocations = puller();
      await revocations.sync();
      expect(revocations.status().lanes.find((lane) => lane.lane === 'billing')?.problem).toMatch(/future/);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('with the defaults a check never answers from a copy more than 20 seconds old: a revocation is refused within that, with no push', async () => {
      const revocations = createRevocationPuller({ appId: APP, lanes: laneUrls(), listUrl: COMBINED_URL, listSignedBy: SIGNER, jwksUrl: REVOCATION_JWKS_URL, fetch: list.fetch, now: () => clock });
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-late' });
      clock += 19_000;
      list.sweep();
      const before = list.asked.length;
      // 19 seconds after its last fetch the copy still answers by itself (a running puller would have fetched at 15).
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-late' }))).toBe('accepted');
      clock += 1_001;
      // Past 20 seconds the check fetches first and decides after.
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-late' }))).toBe('revoked');
      expect(list.asked.length).toBeGreaterThan(before);
    });
  });

  describe('principle 5 (only signed data is a fact): a forged, unsigned or mismatched list is refused, and nothing in it is applied', () => {
    const refused = async (revocations: RevocationPuller, reason: RegExp): Promise<void> => {
      expect(problems(revocations).some((problem) => problem !== null && reason.test(problem)), JSON.stringify(problems(revocations))).toBe(true);
      expect(await verifyToken(revocations)).toBe('unavailable');
    };

    it('refuses a list with no statement, an unsigned one, and one whose payload was changed after signing', async () => {
      list.state.sign = () => undefined;
      let revocations = puller();
      await revocations.sync();
      await refused(revocations, /no signed statement/);

      list.state.sign = (payload) => `${encodeSegment({ alg: 'none', typ: COMBINED_TYPE })}.${encodeSegment(payload)}.`;
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /unsigned|signature/);

      list.state.sign = async (payload) => alterEntry(await signEntry(keys[SIGNER] as LaneKey, payload, { typ: COMBINED_TYPE }), (changed) => {
        ((changed['lanes'] as Record<string, Said>)['sessions'] as Said).at = clock + 1;
      });
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /signature does not match/);
    });

    it("refuses a statement signed with another lane's key, with a key that is not published, or of another type", async () => {
      list.state.sign = (payload) => signEntry(keys['members'] as LaneKey, { ...payload, by: 'members' }, { typ: COMBINED_TYPE });
      let revocations = puller();
      await revocations.sync();
      await refused(revocations, /another lane's key/);

      const stranger = await makeLaneKey(SIGNER, 'stranger-key');
      list.state.sign = (payload) => signEntry(stranger, payload, { typ: COMBINED_TYPE });
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /not published/);

      // A checkpoint, validly signed by the serving lane, is not a statement.
      list.state.sign = (payload) => signCheckpoint(keys[SIGNER] as LaneKey, payload);
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /not a combined statement/);
    });

    it('a forged list never undoes a copy that had loaded: everything is refused until a good list arrives', async () => {
      const revocations = puller();
      await revocations.sync();
      expect(await verifyToken(revocations)).toBe('accepted');
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      // The attacker cannot sign: it drops the new entry and vouches for the old head itself.
      const stranger = await makeLaneKey(SIGNER, 'stranger-key');
      list.state.sign = (payload) => signEntry(stranger, { ...payload, lanes: { ...(payload['lanes'] as object), sessions: { head: 0, floor: 1, floorAt: 0, at: clock } } }, { typ: COMBINED_TYPE });
      list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, sessions: { ...body.lanes['sessions'], entries: [] } } });
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('unavailable');
      // No ETag is kept from a refused list: the next request asks for the whole list.
      await revocations.sync();
      expect(list.asked.at(-1)?.ifNoneMatch).toBeNull();
      list.state.sign = null;
      list.state.body = null;
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      expect(await verifyToken(revocations)).toBe('accepted');
    });

    it("refuses a real statement paired with an older copy of a lane: the lane's own checkpoint must agree with it", async () => {
      const revocations = puller();
      let old: { checkpoint: unknown; entries: unknown[] } | null = null;
      list.state.body = (body) => {
        old ??= body.lanes['sessions'] as { checkpoint: unknown; entries: unknown[] };
        return { ...body, lanes: { ...body.lanes, sessions: old } };
      };
      await revocations.sync();
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      await revocations.sync();
      await refused(revocations, /disagree/);
    });

    it('refuses a list that holds an entry back, a gap, an altered entry and an entry of another lane', async () => {
      await list.revoke('members', { kind: 'session', id: 'a' });
      await list.revoke('members', { kind: 'session', id: 'b' });
      const serve = (change: (entries: unknown[]) => unknown[]) => {
        list.state.body = (body) => ({ ...body, lanes: { ...body.lanes, members: { ...body.lanes['members'], entries: change((body.lanes['members'] as { entries: unknown[] }).entries) } } });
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

    it("never takes another app's list for its own: a statement, a body or an entry of another app is refused", async () => {
      // Another app's whole list, validly signed for that app.
      const theirs = fakeCombinedList(keys, () => clock, OTHER_APP);
      await theirs.start();
      await theirs.revoke('sessions', { kind: 'session', id: 'their-session' });
      let revocations = puller({ fetch: theirs.fetch });
      await revocations.sync();
      await refused(revocations, /another app/);

      // The other app's statement under this app's name in the body.
      theirs.state.body = (body) => ({ ...body, app: APP });
      revocations = puller({ fetch: theirs.fetch });
      await revocations.sync();
      await refused(revocations, /statement belongs to another app/);

      // This app's statement and checkpoints, with an entry of another app's on a lane.
      list.state.body = null;
      await list.revoke('members', { kind: 'session', id: 'smuggled' }, OTHER_APP);
      revocations = puller();
      await revocations.sync();
      await refused(revocations, /entry belongs to another app/);
    });

    it('"not modified" to a request that named no copy is not an answer', async () => {
      list.state.always304 = true;
      const revocations = puller();
      await revocations.sync();
      expect(revocations.status().ready).toBe(false);
      expect(await verifyToken(revocations)).toBe('unavailable');
    });

    it('a list that cannot be fetched only lets the copy fall behind: it never looks current, and never loads from nothing', async () => {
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
    it('leaves alone a list older than its copy (a cache, or a copy of Bridge a moment behind): it keeps what it has', async () => {
      const revocations = puller();
      let old: unknown = null;
      list.state.body = (body) => (old ??= body);
      await revocations.sync();
      list.state.body = null;
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      await revocations.sync();
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      // The older list again: what the copy took is kept, and nothing is trusted from the older one.
      list.state.body = () => old;
      list.state.statement = (payload) => {
        (payload.lanes['sessions'] as Said).head = 0;
      };
      const signedOld = list.state.sign;
      await revocations.sync();
      list.state.sign = signedOld;
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      expect(revocations.status().lanes[0]).toMatchObject({ seq: 1, problem: null });
    });

    it('where Bridge serves no combined list (404), asks each lane as before, and tries the list again after 5 minutes', async () => {
      const each = fakeRevocationList(keys, APP, () => clock);
      await each.revoke('sessions', { kind: 'session', id: 'sess-gone' });
      list.state.status = 404;
      const both = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return url === COMBINED_URL ? list.fetch(input, init) : each.fetch(input, init);
      }) as typeof fetch;
      const revocations = puller({ fetch: both });
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
      expect(each.requests.map((request) => request.lane).sort()).toEqual([...LANES].sort());
      // The lanes are asked as they always were: never from a cache.
      expect(each.requests.every((request) => request.cacheControl === 'no-store')).toBe(true);
      expect(await verifyToken(revocations, personClaims({ sid: 'sess-gone' }))).toBe('revoked');
      await revocations.sync();
      expect(list.asked).toHaveLength(1);
      clock += 5 * 60_000 + 1;
      list.state.status = null;
      await list.revoke('sessions', { kind: 'session', id: 'sess-gone' });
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
      const stranger = await makeLaneKey(SIGNER, 'stranger-key');
      list.state.sign = (payload) => signEntry(stranger, payload, { typ: COMBINED_TYPE });
      clock += 2_000;
      list.sweep();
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
