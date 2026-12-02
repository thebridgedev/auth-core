import { compactVerify, importJWK, type JSONWebKeySet, type JWK } from 'jose';
import type { Actor } from './actor.js';
import { createKeySet, type KeySet } from './key-set.js';
import {
  REVOCATION_ALGORITHMS,
  REVOCATION_CHECKPOINT_TYPE,
  REVOCATION_ENTRY_TYPE,
  REVOCATION_FORMAT_VERSION,
  RevocationIndex,
  parseRevocationCheckpoint,
  parseRevocationEntry,
  type RevocationCheckpoint,
  type RevocationEntry,
} from './revocation-entry.js';
import type { RevocationCheck, RevocationVerdict } from './revocation.js';

/**
 * The revocation puller: a verifier's own copy of the app's revocation list.
 *
 * Tokens are checked by signature, without asking the issuer each time, so a
 * token stays valid until it expires. The revocation list is how access is
 * taken away sooner: every change that takes access away writes a signed,
 * numbered entry, and every verifier follows the list and refuses what it
 * names within seconds.
 *
 * The puller keeps a copy in memory and, every few seconds while tokens are
 * being checked, asks for what changed: one request for every lane where
 * Bridge serves the combined list (`listUrl`), answered "not modified" while
 * nothing changed, and otherwise one request per lane. While nothing
 * is checked it fetches once a minute, so an idle server costs Bridge almost
 * nothing; the first check after a quiet spell fetches before it decides. It checks every entry's signature against the
 * app's published keys and never accepts an unsigned or altered one. Each
 * lane comes with a checkpoint signed with that lane's own key, saying
 * how far the lane goes and when; how far behind the copy is counts, lane by
 * lane, from that signed time and from nothing else, so a cached, withheld or
 * replayed answer cannot make a stale copy look current. The combined list
 * adds nothing the puller trusts: it is the lanes' own pages in one answer,
 * its ETag is only a way to ask "anything new?", and "not modified" never
 * moves a signed time on. Whoever serves it can hold a lane back, never make
 * it look newer than its own writer signed. In the combined list a writer
 * signs an unchanged lane again about once a minute; when that leaves a lane
 * further behind than a check allows, the puller asks that lane's own route,
 * as it did before there was a combined list, before it refuses. A push from
 * Bridge (`syncSoon`) only makes the puller ask sooner.
 *
 * It fails closed: until its copy has loaded every lane, while any lane is
 * out of step (a gap in the numbering, an entry or checkpoint that fails its
 * check, a list that went backwards), and once its copy is further behind
 * than the limit, its check throws, so the verifier refuses with
 * `unavailable` instead of accepting. A copy that has not been refreshed for
 * a while (a process that was frozen between invocations, for example)
 * fetches before it decides.
 *
 * Uses only `fetch` and Web Crypto, so it runs on servers and at the edge.
 */

/** Thrown by a puller's check while its copy of the list cannot be trusted. The verifier refuses with `unavailable`. */
export class RevocationListUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevocationListUnavailableError';
  }
}

export interface RevocationPullerOptions {
  /** The app whose list this is. Entries for any other app are refused. */
  appId: string;
  /**
   * The lanes to follow, each with the URL its entries are served from. Every
   * lane must load before any check passes. The puller adds the query
   * parameters `v`, `after` and `limit` to each URL.
   */
  lanes: Readonly<Record<string, string>>;
  /**
   * Where every lane is served in one answer (the issuer's metadata lists it
   * as `revocation_list`). With it the puller asks once per fetch for all
   * lanes, sending the ETag it holds. Each lane in the answer is checked as
   * a page of that lane, against the lane's own key. It falls back to asking
   * each lane (`lanes`) while Bridge does not serve it there (404), and asks
   * a lane's own route whenever the combined list leaves that lane behind.
   */
  listUrl?: string;
  /** Where the app's public keys are published (a JSON Web Key Set URL), including the lanes' keys. */
  jwksUrl?: string;
  /** The published keys themselves, instead of `jwksUrl`. */
  jwks?: JSONWebKeySet;
  /**
   * The app's key set, made with `createKeySet`, instead of `jwksUrl` or
   * `jwks`. Pass the same one to the verifier so the keys are fetched once.
   */
  keySet?: KeySet;
  /**
   * How often to fetch new entries while tokens are being checked. Every
   * fetch is one request with `listUrl`, or one per lane without, and each
   * counts against Bridge's limit of requests per network address, so a
   * shorter interval costs every server copy behind the same address.
   * @default 5000
   */
  intervalMs?: number;
  /**
   * How long without a check before the puller counts as idle and fetches
   * only every `idleIntervalMs`. The next check after that fetches first if
   * the copy is older than `freshForMs`, then the puller is back to
   * `intervalMs`. @default 60000
   */
  idleAfterMs?: number;
  /**
   * How often an idle puller fetches, so its copy never falls below the
   * oldest entry the list keeps (15 minutes at least). Never shorter than
   * `intervalMs`. @default 60000
   */
  idleIntervalMs?: number;
  /**
   * How long after a fetch that reached the end of every lane the copy is
   * trusted without fetching again. A check on an older copy fetches first
   * and decides after, so a process that was frozen, an idle puller, or a
   * puller without `start()`, never answers from what it knew before. This
   * is the bound on how long a revocation Bridge serves can take to reach a
   * check: 10 seconds by default. Where the combined list is used, add the
   * time a change takes to reach it at Bridge (see the README).
   * @default twice `intervalMs`
   */
  freshForMs?: number;
  /**
   * How far behind the copy may fall before every check refuses. Measured
   * from the time the lanes' signed checkpoints vouch for.
   * @default 300000 (5 minutes, one access-token lifetime)
   */
  maxLagMs?: number;
  /**
   * How far ahead of this clock a checkpoint may be dated. A checkpoint dated
   * further ahead is refused.
   * @default 5000
   */
  clockToleranceMs?: number;
  /** How long to wait for one fetch. @default 5000 */
  timeoutMs?: number;
  /** How many entries to ask for per fetch. @default 500 */
  pageSize?: number;
  /** Headers sent with every list fetch, for example the app's key. Never logged. */
  headers?: Readonly<Record<string, string>>;
  /** The fetch used for the list and the key set. @default the global fetch */
  fetch?: typeof fetch;
  /**
   * Called once for every accepted entry, in order. For code that keeps
   * something derived from what an entry changes, such as a cache of who owns
   * an app, and must drop it.
   */
  onEntry?: (entry: RevocationEntry) => void;
  /** Optional debug logger. Never receives a credential or a header. */
  log?: (message: string, details?: Record<string, unknown>) => void;
  /** The clock, in milliseconds. For tests. @default Date.now */
  now?: () => number;
}

export interface RevocationLaneStatus {
  readonly lane: string;
  /** The number of the last entry accepted, or of the entry before the floor it started from. 0 before any. */
  readonly seq: number;
  /** The last entry the list said it had. */
  readonly head: number;
  /** The oldest entry the list said it still keeps. */
  readonly floor: number;
  /** The time, in ms, the lane's signed checkpoint vouches the copy is complete up to. Null before the first. */
  readonly caughtUpAt: number | null;
  /** When the last fetch that reached the end of the lane was sent, in ms. Null before the first. */
  readonly syncedAt: number | null;
  /** Why the lane cannot be trusted right now, or null. */
  readonly problem: string | null;
  /** Why the last fetch failed, or null. The copy only falls behind while this lasts. */
  readonly error: string | null;
}

export interface RevocationListStatus {
  /** Every lane has loaded at least once. */
  readonly ready: boolean;
  /** How far behind the copy is, in ms. Infinity until it is ready. */
  readonly lagMs: number;
  /**
   * Credentials checked by signature and issued before this time (ms) are
   * refused: the list no longer keeps entries this copy has not seen that
   * could name them. Null when the copy holds every entry that matters.
   */
  readonly refusesIssuedBefore: number | null;
  readonly lanes: readonly RevocationLaneStatus[];
}

export interface RevocationPuller {
  /**
   * The check to give the verifier as `revocationCheck`. Throws while the
   * copy cannot be trusted or is more than `maxLagMs` behind.
   */
  readonly check: RevocationCheck;
  /**
   * The same check with a stricter limit, for example 90 seconds for writes
   * and sensitive actions (what Bridge's own Access Layer uses).
   */
  checkWithin(maxLagMs: number): RevocationCheck;
  /** Fetch new entries now. Never rejects; `status()` says how it went. */
  sync(): Promise<void>;
  /**
   * Start fetching every `intervalMs` while checked, every `idleIntervalMs`
   * while not. Without it, checks still fetch when the copy is behind.
   */
  start(): RevocationPuller;
  /**
   * Fetch soon, because something says the list changed: a push from Bridge
   * over a live connection, for example. Only ever an accelerator: it makes
   * the puller ask Bridge now (past any shared cache), and what comes back is
   * checked exactly like any other fetch. At most one fetch a second; never
   * rejects.
   */
  syncSoon(): Promise<void>;
  /** Stop fetching on a timer. */
  stop(): void;
  status(): RevocationListStatus;
}

// Every 2 seconds on 4 lanes was 120 requests a minute per server copy, idle or not, all counted against Bridge's
// 600-a-minute limit per address. Now 48 a minute while checked and 4 a minute while idle, and 12 and 1 where the
// combined list is served (one request for all lanes, answered from a file); a check still never answers from a copy
// more than `freshForMs` (10 s) old.
const DEFAULT_INTERVAL_MS = 5000;
// How long the puller asks each lane after Bridge said it serves no combined list, before it tries the list again.
const LIST_RETRY_MS = 5 * 60 * 1000;
const SOON_MIN_GAP_MS = 1000;
const DEFAULT_IDLE_AFTER_MS = 60_000;
const DEFAULT_IDLE_INTERVAL_MS = 60_000;
const DEFAULT_MAX_LAG_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_CLOCK_TOLERANCE_MS = 5000;
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGES_PER_SYNC = 1000;

interface LaneState {
  readonly lane: string;
  readonly url: string;
  seq: number;
  head: number;
  floor: number;
  /** Credentials issued before this time (ms) are refused: entries this copy skipped could name them. */
  horizon: number;
  knownAt: number | null;
  syncedAt: number | null;
  loaded: boolean;
  problem: string | null;
  error: string | null;
}

interface LaneKey {
  readonly lane: string;
  readonly jwk: JWK;
  key?: CryptoKey | Uint8Array;
}

/** A signed item that is refused, with the reason. */
class SignedRefused extends Error {}

/** The published keys could not be loaded, so nothing can be checked yet. */
class KeySetUnavailable extends Error {}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

/**
 * The lanes' public keys, from the app's key set. A lane key is an EC P-256
 * key with a `kid` and a `lane` member naming the lane it signs for; every
 * other key in the set (such as the token signing keys) is ignored. A key id
 * used twice is ignored too, so anything signed with it is refused.
 */
function readLaneKeys(set: unknown): Map<string, LaneKey> {
  const found = new Map<string, LaneKey>();
  const seen = new Set<string>();
  const keys = (set as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return found;
  for (const candidate of keys) {
    const k = candidate as Record<string, unknown> | null;
    if (!k || typeof k !== 'object' || !isText(k.kid) || !isText(k.lane)) continue;
    if (seen.has(k.kid)) {
      found.delete(k.kid);
      continue;
    }
    seen.add(k.kid);
    const usable =
      k.kty === 'EC' &&
      k.crv === 'P-256' &&
      isText(k.x) &&
      isText(k.y) &&
      k.d === undefined &&
      (k.alg === undefined || k.alg === 'ES256') &&
      (k.use === undefined || k.use === 'sig');
    if (!usable) continue;
    found.set(k.kid, { lane: k.lane, jwk: { kty: 'EC', crv: 'P-256', x: k.x as string, y: k.y as string } });
  }
  return found;
}

/**
 * Create a revocation puller for one app.
 *
 * ```ts
 * const keySet = createKeySet({ url: jwksUrl });
 * const revocations = createRevocationPuller({ appId, keySet, lanes: { … } }).start();
 * const verifier = createCredentialVerifier({ appId, issuer, audience, keySet, revocationCheck: revocations.check });
 * ```
 */
export function createRevocationPuller(options: RevocationPullerOptions): RevocationPuller {
  if (!options || !isText(options.appId)) {
    throw new TypeError('createRevocationPuller: `appId` is required.');
  }
  const laneEntries = Object.entries(options.lanes ?? {});
  if (laneEntries.length === 0) {
    throw new TypeError('createRevocationPuller: `lanes` must name at least one lane and its URL.');
  }
  for (const [lane, url] of laneEntries) {
    if (!isText(lane) || !isText(url)) {
      throw new TypeError('createRevocationPuller: every lane needs a name and a URL.');
    }
  }
  if (!options.keySet && !options.jwks && !options.jwksUrl) {
    throw new TypeError('createRevocationPuller: `jwksUrl`, `jwks` or `keySet` is required to check the entries.');
  }

  const appId = options.appId;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const freshForMs = options.freshForMs ?? 2 * intervalMs;
  if (options.listUrl !== undefined && !isText(options.listUrl)) {
    throw new TypeError('createRevocationPuller: `listUrl` must be a URL.');
  }
  const listUrl = options.listUrl;
  const idleAfterMs = options.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS;
  const idleIntervalMs = Math.max(intervalMs, options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS);
  const maxLagMs = options.maxLagMs ?? DEFAULT_MAX_LAG_MS;
  const clockToleranceMs = options.clockToleranceMs ?? DEFAULT_CLOCK_TOLERANCE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const clock = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  // The list must never come from a cache: a stale page is a stale copy.
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
    'Cache-Control': 'no-store',
  };
  const keySet: KeySet =
    options.keySet ??
    createKeySet({ url: options.jwksUrl, keys: options.jwks, fetch: fetchImpl, timeoutMs, now: clock });

  const lanes: LaneState[] = laneEntries.map(([lane, url]) => ({
    lane,
    url,
    seq: 0,
    head: 0,
    floor: 1,
    horizon: -Infinity,
    knownAt: null,
    syncedAt: null,
    loaded: false,
    problem: null,
    error: null,
  }));
  const index = new RevocationIndex();

  // ---- the lanes' public keys ---------------------------------------------

  const laneKeysOf = new WeakMap<object, Map<string, LaneKey>>();

  async function laneKey(kid: unknown, lane: string): Promise<CryptoKey | Uint8Array> {
    if (!isText(kid)) throw new SignedRefused('names no key');
    let set: JSONWebKeySet;
    try {
      // Fetches the key set again for a key id it does not hold (a rotated key), at most once per cooldown.
      set = await keySet.keys(kid);
    } catch {
      throw new KeySetUnavailable();
    }
    let keys = laneKeysOf.get(set);
    if (!keys) {
      keys = readLaneKeys(set);
      laneKeysOf.set(set, keys);
    }
    const found = keys.get(kid);
    if (!found) throw new SignedRefused('is signed with a key that is not published');
    if (found.lane !== lane) throw new SignedRefused("is signed with another lane's key");
    if (!found.key) found.key = await importJWK(found.jwk, 'ES256');
    return found.key;
  }

  /**
   * Check one signed item of a lane (an entry or a checkpoint): its signature
   * with the lane's key, its type, and that it reads as JSON. Returns the
   * payload, the reason it is refused, or `null` when the keys to check it
   * could not be loaded.
   */
  async function readSigned(jws: unknown, lane: string, typ: string, what: string, isA: string): Promise<unknown> {
    if (typeof jws !== 'string') return `${what} is not signed`;
    let payload: Uint8Array;
    try {
      const verified = await compactVerify(jws, (header) => laneKey(header.kid, lane), {
        algorithms: [...REVOCATION_ALGORITHMS],
      });
      if (verified.protectedHeader.typ !== typ) return `${what} is not ${isA}`;
      payload = verified.payload;
    } catch (error) {
      if (error instanceof KeySetUnavailable) return null;
      if (error instanceof SignedRefused) return `${what} ${error.message}`;
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') return `${what}'s signature does not match`;
      if (code === 'ERR_JOSE_ALG_NOT_ALLOWED') return `${what} is unsigned or signed with the wrong algorithm`;
      return `${what} failed its signature check`;
    }
    try {
      return { payload: JSON.parse(new TextDecoder().decode(payload)) as unknown };
    } catch {
      return `${what} is not readable`;
    }
  }

  /** An accepted entry, the reason it was refused, or `null` when the keys to check it could not be loaded. */
  async function readEntry(jws: unknown, lane: string): Promise<RevocationEntry | string | null> {
    const read = await readSigned(jws, lane, REVOCATION_ENTRY_TYPE, 'an entry', 'a revocation entry');
    if (read === null || typeof read === 'string') return read;
    const entry = parseRevocationEntry((read as { payload: unknown }).payload);
    if (!entry) return 'an entry is not in a format this version reads';
    if (entry.app !== appId) return 'an entry belongs to another app';
    if (entry.lane !== lane) return 'an entry belongs to another lane';
    return entry;
  }

  /** The lane's accepted checkpoint, the reason it was refused, or `null` when the keys could not be loaded. */
  async function readCheckpoint(jws: unknown, lane: string): Promise<RevocationCheckpoint | string | null> {
    if (jws === undefined || jws === null) return 'the list sent no signed checkpoint';
    const read = await readSigned(jws, lane, REVOCATION_CHECKPOINT_TYPE, 'the checkpoint', 'a revocation checkpoint');
    if (read === null || typeof read === 'string') return read;
    const checkpoint = parseRevocationCheckpoint((read as { payload: unknown }).payload);
    if (!checkpoint) return 'the checkpoint is not in a format this version reads';
    if (checkpoint.app !== appId) return 'the checkpoint belongs to another app';
    if (checkpoint.lane !== lane) return 'the checkpoint belongs to another lane';
    if (checkpoint.at > clock() + clockToleranceMs) return 'the checkpoint is dated in the future';
    return checkpoint;
  }

  // ---- fetching a lane ----------------------------------------------------

  function fail(state: LaneState, problem: string): void {
    state.problem = problem;
    log('Revocation lane cannot be trusted', { lane: state.lane, problem });
  }

  async function syncLane(state: LaneState): Promise<void> {
    const startedAt = clock();
    for (let page = 0; page < MAX_PAGES_PER_SYNC; page++) {
      const url = new URL(state.url);
      url.searchParams.set('v', String(REVOCATION_FORMAT_VERSION));
      url.searchParams.set('after', String(state.seq));
      url.searchParams.set('limit', String(pageSize));

      let body: unknown;
      try {
        const response = await fetchImpl(url.href, { headers, signal: timeoutSignal(timeoutMs) });
        if (!response.ok) throw new Error(`the list answered ${response.status}`);
        body = await response.json();
      } catch (error) {
        state.error = error instanceof Error && error.message ? error.message : 'the list did not answer';
        return;
      }
      state.error = null;

      const b = body as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || !Array.isArray(b.entries)) {
        return fail(state, 'the list answered in a shape this version does not read');
      }
      if (b.v !== REVOCATION_FORMAT_VERSION) return fail(state, 'the list answered in another format version');
      if (b.app !== appId) return fail(state, 'the list answered for another app');
      if (b.lane !== state.lane) return fail(state, 'the list answered for another lane');

      const checkpoint = await readCheckpoint(b.checkpoint, state.lane);
      if (checkpoint === null) {
        state.error = "the app's published keys could not be loaded";
        return;
      }
      if (typeof checkpoint === 'string') return fail(state, checkpoint);
      if (checkpoint.head < state.seq) return fail(state, 'the list went backwards');
      state.floor = checkpoint.floor;

      if (checkpoint.floor > state.seq + 1) {
        // The list no longer keeps entries this copy has not seen. Start again
        // from the oldest entry it keeps. Credentials issued before the dropped
        // entries stop counting are refused from now on, since one of them
        // could have named it; a copy that had loaded refuses everything until
        // it has caught up again.
        if (state.loaded) fail(state, 'the copy fell below the oldest entry the list keeps and is reloading from there');
        state.horizon = Math.max(state.horizon, checkpoint.floorAt);
        state.seq = checkpoint.floor - 1;
      }

      for (const jws of b.entries) {
        const entry = await readEntry(jws, state.lane);
        if (entry === null) {
          state.error = "the app's published keys could not be loaded";
          return;
        }
        if (typeof entry === 'string') return fail(state, entry);
        if (entry.seq !== state.seq + 1) {
          return fail(state, `the numbering has a gap after entry ${state.seq}`);
        }
        index.add(entry);
        state.seq = entry.seq;
        try {
          options.onEntry?.(entry);
        } catch {
          log('A revocation entry listener threw', { lane: state.lane, seq: entry.seq });
        }
      }

      state.head = Math.max(checkpoint.head, state.seq);
      if (state.seq >= state.head) {
        // Complete as of the earlier of when this fetch was sent and when the
        // checkpoint was signed; a replayed checkpoint never moves it back.
        const vouched = Math.min(startedAt, checkpoint.at);
        state.knownAt = state.knownAt === null ? vouched : Math.max(state.knownAt, vouched);
        state.syncedAt = startedAt;
        state.loaded = true;
        state.problem = null;
        return;
      }
      if (b.entries.length === 0) return fail(state, 'the list says it has entries it did not send');
    }
  }

  // ---- the combined list: every lane in one answer -------------------------

  // The ETag of the last combined list that was applied in full, to ask "anything new?" with. Transport only.
  let listEtag: string | null = null;
  let listOffUntil = -Infinity;
  let pastCache = false;
  // Set once a runtime refused the `cache` option of fetch: the list is then asked for without it.
  let cacheOptionRefused = false;

  /** An entry's number as its payload states it, unchecked: only to skip entries this copy already holds. */
  function statedSeq(jws: unknown): number | null {
    if (typeof jws !== 'string') return null;
    try {
      const part = (jws.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
      const seq = (JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0)))) as { seq?: unknown }).seq;
      return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : null;
    } catch {
      return null;
    }
  }

  /**
   * One lane out of a combined list: a page of that lane, checked exactly as
   * a fetch of the lane alone. The checkpoint must be signed with the lane's
   * own key, and it alone says how far the lane goes and as of when; every
   * new entry is checked against the same key. Nothing else in the answer is
   * trusted. Returns 'done' when the copy holds everything the checkpoint
   * says the lane has, 'older' when the page is older than the copy (the
   * lane's own route is asked instead), and 'failed' otherwise.
   */
  async function applyLane(state: LaneState, given: unknown, startedAt: number): Promise<'done' | 'older' | 'failed'> {
    const page = given as { checkpoint?: unknown; entries?: unknown } | null;
    if (!page || typeof page !== 'object' || !Array.isArray(page.entries)) {
      fail(state, 'the list answered in a shape this version does not read');
      return 'failed';
    }
    const checkpoint = await readCheckpoint(page.checkpoint, state.lane);
    if (checkpoint === null) {
      state.error = "the app's published keys could not be loaded";
      return 'failed';
    }
    if (typeof checkpoint === 'string') {
      fail(state, checkpoint);
      return 'failed';
    }
    // A page older than this copy (from a shared cache, or a copy of Bridge a moment behind) is left alone:
    // the copy keeps what it has, nothing moves on, and the lane's own route is asked in the same fetch.
    if (checkpoint.head < state.seq) {
      state.error = 'the list answered with an older copy than this one';
      return 'older';
    }
    state.error = null;
    state.floor = checkpoint.floor;
    if (checkpoint.floor > state.seq + 1) {
      // As in a fetch of the lane alone: the list no longer keeps entries this copy has not seen.
      if (state.loaded) fail(state, 'the copy fell below the oldest entry the list keeps and is reloading from there');
      state.horizon = Math.max(state.horizon, checkpoint.floorAt);
      state.seq = checkpoint.floor - 1;
    }
    for (const jws of page.entries as unknown[]) {
      // The list carries every entry still kept: those this copy holds were checked when it took them.
      const stated = statedSeq(jws);
      if (stated !== null && stated <= state.seq) continue;
      const entry = await readEntry(jws, state.lane);
      if (entry === null) {
        state.error = "the app's published keys could not be loaded";
        return 'failed';
      }
      if (typeof entry === 'string') {
        fail(state, entry);
        return 'failed';
      }
      if (entry.seq !== state.seq + 1) {
        fail(state, `the numbering has a gap after entry ${state.seq}`);
        return 'failed';
      }
      index.add(entry);
      state.seq = entry.seq;
      try {
        options.onEntry?.(entry);
      } catch {
        log('A revocation entry listener threw', { lane: state.lane, seq: entry.seq });
      }
    }
    state.head = Math.max(checkpoint.head, state.seq);
    if (state.seq !== checkpoint.head) {
      fail(state, state.seq < checkpoint.head ? 'the list says it has entries it did not send' : 'the list sent entries past its checkpoint');
      return 'failed';
    }
    // Complete as of the earlier of when this fetch was sent and when the lane's own writer signed the
    // checkpoint; a replayed checkpoint never moves it back, and nothing but this signature moves it on.
    const vouched = Math.min(startedAt, checkpoint.at);
    state.knownAt = state.knownAt === null ? vouched : Math.max(state.knownAt, vouched);
    state.syncedAt = startedAt;
    state.loaded = true;
    state.problem = null;
    return 'done';
  }

  /** The combined list, never from a cache of the runtime's own: a replayed answer is a stale copy. */
  async function askList(url: string, asked: Record<string, string>): Promise<Response> {
    if (!cacheOptionRefused) {
      try {
        return await fetchImpl(url, { headers: asked, cache: 'no-store', signal: timeoutSignal(timeoutMs) });
      } catch (error) {
        // A runtime that does not take the option says so by name; anything else is the list not answering.
        if (!(error instanceof Error) || !/\bcache\b/i.test(error.message)) throw error;
        cacheOptionRefused = true;
      }
    }
    return fetchImpl(url, { headers: asked, signal: timeoutSignal(timeoutMs) });
  }

  /**
   * Every lane from the combined list, in one request. Returns the lanes to
   * ask by their own routes in the same fetch: all of them when Bridge serves
   * no combined list there, and those the list held an older page of.
   */
  async function syncCombined(url: string): Promise<LaneState[]> {
    const startedAt = clock();
    const settled = lanes.every((state) => state.loaded && state.problem === null && state.error === null);
    const sent = settled ? listEtag : null;
    const asked: Record<string, string> = { ...headers };
    // The combined list may come from a shared cache, 5 seconds old at most; after a push it is asked for past it.
    if (pastCache) asked['Cache-Control'] = 'no-cache';
    else delete asked['Cache-Control'];
    pastCache = false;
    if (sent !== null) asked['If-None-Match'] = sent;
    const failed = (message: string): LaneState[] => {
      for (const state of lanes) state.error = message;
      return [];
    };

    let body: unknown;
    let etag: string | null = null;
    try {
      const response = await askList(url, asked);
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        listOffUntil = clock() + LIST_RETRY_MS;
        listEtag = null;
        log('Bridge serves no combined revocation list here; asking each lane', { status: response.status });
        return lanes;
      }
      if (response.status === 304) {
        // "Not modified" is only an answer to the ETag this fetch sent, and it proves nothing about time:
        // each lane stays exactly as complete, as of exactly when, as the signed checkpoint it holds said.
        if (sent === null) return failed('the list answered "not modified" to a request that named no copy');
        for (const state of lanes) {
          state.error = null;
          state.syncedAt = startedAt;
        }
        return [];
      }
      if (!response.ok) throw new Error(`the list answered ${response.status}`);
      etag = response.headers.get('etag');
      body = await response.json();
    } catch (error) {
      return failed(error instanceof Error && error.message ? error.message : 'the list did not answer');
    }

    const refuse = (problem: string): LaneState[] => {
      listEtag = null;
      for (const state of lanes) fail(state, problem);
      return [];
    };
    const b = body as Record<string, unknown> | null;
    if (!b || typeof b !== 'object' || !b.lanes || typeof b.lanes !== 'object' || Array.isArray(b.lanes)) {
      return refuse('the list answered in a shape this version does not read');
    }
    if (b.v !== REVOCATION_FORMAT_VERSION) return refuse('the list answered in another format version');
    if (b.app !== appId) return refuse('the list answered for another app');

    let complete = true;
    const older: LaneState[] = [];
    for (const state of lanes) {
      const done = await applyLane(state, (b.lanes as Record<string, unknown>)[state.lane], startedAt).catch(() => {
        fail(state, 'the list could not be read');
        return 'failed' as const;
      });
      if (done === 'older') older.push(state);
      complete = complete && done === 'done';
    }
    listEtag = complete && isText(etag) ? etag : null;
    return older;
  }

  // ---- syncing every lane -------------------------------------------------

  let inFlight: Promise<void> | null = null;
  let inFlightStartedAt = -Infinity;
  let lastAttemptAt = -Infinity;
  let lastFailureAt = -Infinity;
  let lastOwnRoutesAt = -Infinity;

  const eachLane = (which: readonly LaneState[]): Promise<unknown> => Promise.all(which.map((state) => syncLane(state).catch(() => undefined)));

  /** One fetch at a time: every caller meanwhile joins it. */
  function begin(work: () => Promise<unknown>): Promise<void> {
    inFlightStartedAt = clock();
    const started = work()
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        inFlight = null;
        lastAttemptAt = clock();
        if (lanes.some((state) => state.error !== null || state.problem !== null)) lastFailureAt = lastAttemptAt;
      });
    inFlight = started;
    return started;
  }

  const listInUse = (now: number): boolean => listUrl !== undefined && now >= listOffUntil;

  function sync(): Promise<void> {
    if (inFlight) return inFlight;
    const url = listUrl;
    return begin(() =>
      url !== undefined && listInUse(clock())
        ? syncCombined(url)
            .catch((): LaneState[] => [])
            .then((own) => (own.length === 0 ? undefined : eachLane(own)))
        : eachLane(lanes),
    );
  }

  /**
   * Asks the lanes that are more than `limitMs` behind by their own routes,
   * as before there was a combined list: each answers with a checkpoint its
   * writer signs then. For a check that is about to refuse only because the
   * combined list's checkpoints, signed about once a minute, are older than
   * it allows. At most once per interval (5 seconds at most), after any fetch
   * under way.
   */
  async function syncOwnRoutes(limitMs: number): Promise<void> {
    const every = Math.min(intervalMs, limitMs);
    if (clock() - lastOwnRoutesAt < every) {
      if (inFlight) await inFlight;
      return;
    }
    lastOwnRoutesAt = clock();
    if (inFlight) await inFlight;
    const now = clock();
    const behind = lanes.filter((state) => state.problem === null && (state.knownAt === null || now - state.knownAt > limitMs));
    if (behind.length === 0) return;
    if (inFlight) return inFlight;
    return begin(() => eachLane(behind));
  }

  /** Wait for a sync that was sent at or after `since`: join one, or start one once an older one ends. */
  async function syncSentSince(since: number): Promise<void> {
    if (inFlight && inFlightStartedAt >= since) return inFlight;
    if (inFlight) await inFlight;
    return sync();
  }

  function ready(): boolean {
    return lanes.every((state) => state.knownAt !== null);
  }

  function lagAt(now: number): number {
    let oldest = Infinity;
    for (const state of lanes) {
      if (state.knownAt === null) return Infinity;
      oldest = Math.min(oldest, state.knownAt);
    }
    return now - oldest;
  }

  /** When the oldest lane last reached its end, by this clock. -Infinity before every lane has. */
  function syncedAt(): number {
    let oldest = Infinity;
    for (const state of lanes) {
      if (state.syncedAt === null) return -Infinity;
      oldest = Math.min(oldest, state.syncedAt);
    }
    return oldest;
  }

  /**
   * Whether the list is known to be failing right now: a sync failed within
   * the last interval and timeout, or a retry after a failure is under way.
   * Checks then answer from the copy, within its limit, instead of each
   * waiting for the list.
   */
  function listFailing(now: number): boolean {
    if (lastFailureAt === -Infinity) return false;
    if (now - lastFailureAt < intervalMs + timeoutMs) return true;
    return inFlight !== null && inFlightStartedAt >= lastFailureAt && now - inFlightStartedAt < intervalMs + timeoutMs;
  }

  function horizon(): number {
    return lanes.reduce((latest, state) => Math.max(latest, state.horizon), -Infinity);
  }

  function checkWithin(limitMs: number): RevocationCheck {
    if (typeof limitMs !== 'number' || !(limitMs > 0)) {
      throw new TypeError('checkWithin: the limit must be a positive number of milliseconds.');
    }
    const refreshAfterMs = Math.min(freshForMs, limitMs);
    return async (actor: Actor): Promise<RevocationVerdict> => {
      const now = clock();
      checked(now);
      const broken = () => lanes.find((state) => state.problem !== null);
      if (broken() || lagAt(now) > limitMs) {
        // About to refuse: catch up first, but never ask the list more than once per interval.
        if (inFlight || now - lastAttemptAt >= Math.min(intervalMs, limitMs)) await syncSentSince(now - refreshAfterMs);
        // Still too far behind though the combined list answered, or did not: its checkpoints are signed about
        // once a minute, the lanes' own routes sign theirs as they answer. Ask those before refusing.
        if (listInUse(clock()) && !broken() && lagAt(clock()) > limitMs) await syncOwnRoutes(limitMs);
      } else if (now - syncedAt() > refreshAfterMs && !listFailing(now)) {
        // Not refreshed lately, though nothing says the list is down: a process
        // that was frozen, or a puller without a timer. Refresh before deciding.
        await syncSentSince(now - refreshAfterMs);
      }

      const problem = broken();
      if (problem) {
        throw new RevocationListUnavailableError(
          `The revocation list cannot be trusted right now: in lane ${problem.lane}, ${problem.problem}.`,
        );
      }
      const after = clock();
      const lag = lagAt(after);
      if (lag > limitMs) {
        throw new RevocationListUnavailableError(
          ready()
            ? `The revocation list is ${Math.round(lag / 1000)} seconds behind.`
            : 'The revocation list has not loaded yet.',
        );
      }
      // Top up in the background, at most once per interval.
      if (after - syncedAt() > intervalMs && !inFlight && after - lastAttemptAt >= intervalMs) void sync();

      const issuedBefore = horizon();
      if (issuedBefore > -Infinity && actor.credential.checkedBy === 'signature') {
        const issuedAt = actor.credential.issuedAt;
        if (issuedAt === null || issuedAt * 1000 < issuedBefore) {
          return Object.freeze({
            revoked: true,
            message: 'The credential was issued before the oldest entry the revocation list still keeps; a new one is needed.',
          });
        }
      }
      return index.check(actor);
    };
  }

  // ---- the timer ----------------------------------------------------------

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerIdle = false;
  let running = false;
  // Each start() begins a new run; a fetch from an earlier run never schedules another.
  let run = 0;
  let tick: (() => void) | null = null;
  // When a check last ran. Starting counts as one, so a server that just started keeps up for a while.
  let lastCheckAt = -Infinity;

  function schedule(delayMs: number, idle: boolean): void {
    if (tick === null) return;
    timer = setTimeout(tick, delayMs);
    timerIdle = idle;
    // On Node, a puller must not keep the process alive by itself.
    (timer as { unref?: () => void }).unref?.();
  }

  /** A check ran: an idle puller waiting for its next minute goes back to fetching every interval. */
  function checked(now: number): void {
    lastCheckAt = now;
    if (running && timer !== null && timerIdle) {
      clearTimeout(timer);
      timer = null;
      schedule(intervalMs, false);
    }
  }

  let lastSoonAt = -Infinity;

  const puller: RevocationPuller = {
    check: checkWithin(maxLagMs),
    checkWithin,
    sync,
    syncSoon() {
      const now = clock();
      if (now - lastSoonAt < SOON_MIN_GAP_MS) return inFlight ?? Promise.resolve();
      lastSoonAt = now;
      pastCache = true;
      return syncSentSince(now);
    },
    start() {
      if (running) return puller;
      running = true;
      const current = ++run;
      lastCheckAt = Math.max(lastCheckAt, clock());
      const thisTick = () => {
        timer = null;
        void sync().finally(() => {
          if (!running || current !== run || timer !== null) return;
          const idle = clock() - lastCheckAt >= idleAfterMs;
          schedule(idle ? idleIntervalMs : intervalMs, idle);
        });
      };
      tick = thisTick;
      thisTick();
      return puller;
    },
    stop() {
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    status() {
      const now = clock();
      const issuedBefore = horizon();
      return {
        ready: ready(),
        lagMs: lagAt(now),
        refusesIssuedBefore: issuedBefore > -Infinity ? issuedBefore : null,
        lanes: lanes.map((state) => ({
          lane: state.lane,
          seq: state.seq,
          head: state.head,
          floor: state.floor,
          caughtUpAt: state.knownAt,
          syncedAt: state.syncedAt,
          problem: state.problem,
          error: state.error,
        })),
      };
    },
  };
  return puller;
}
