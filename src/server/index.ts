/**
 * @nebulr-group/bridge-auth-core/server
 *
 * For the Child App's own server: check the tokens and keys its API is
 * called with, read flag results for the caller, and count usage ("count
 * this").
 *
 * Token checks follow the app's revocation list, so a session that ended, a
 * member who was removed or a key that was revoked is refused within seconds,
 * not when its token expires. While the list cannot be read, checks answer
 * `unavailable` (503), never yes.
 *
 * The list is read with the app key (`x-api-key`): Bridge serves an app's
 * revocation list to that app's own key only, so token checks need
 * `appKey`; without it every check is refused as misconfigured, never let in.
 * On a server that can hold a connection, the list is followed the
 * recommended way: Bridge says over Live when it changed and the server
 * fetches it then, with a safety fetch once a minute
 * (`revocationUpdates: 'live'`). On edge and serverless runtimes, or while
 * Live cannot be reached, it is polled every few seconds instead, as
 * `revocationUpdates: 'polling'` always does.
 *
 * Runs on Node and edge runtimes: it uses only `fetch` and Web Crypto.
 */
import { Discovery, type Endpoints, type IssuerMetadata } from '../core/discovery.js';
import { BridgeError } from '../core/errors.js';
import { call, platformFetch, withClientHeader, withTimeout, withoutRedirects, type Fetch } from '../core/http.js';
import { REVOCATION_LANES, ROUTES } from '../core/routes.js';
import { randomId } from '../core/util.js';
import { appHintsOf, fallbackType, FlagSet, resultsOf, type Hint } from '../flags.js';
import { clientHeaderValue, type PackageSeen } from '../core/packages.js';
import { assertLanesAtIssuer } from './lanes.js';
import { requireCaller, type RequireOptions } from './require.js';
import { passkeyFilesOf, type PasskeyFiles } from './passkey-files.js';
import { canHoldConnection, liveRevocationNotices } from './revocation-notices.js';
import { createServerSession, type ResolvedSession, type ServerSessionOptions } from './session.js';
import { snapshotOf, type QuotaRead, type QuotaSnapshot } from '../quota.js';
import {
  createCredentialVerifier,
  createKeySet,
  createRevocationPuller,
  readCredentials,
  type Actor as VerifiedActor,
  type CredentialVerifier,
  type HeadersLike,
  type RevocationListStatus,
  type RevocationPuller,
} from '../verifier/index.js';

/** Who is calling the Child App's API. */
export interface Actor {
  /** `person` for a signed-in person; a key's kind (`personal_key`, `service_account_key`, `app_key`) for a key; `job` for a job. */
  readonly kind: VerifiedActor['kind'];
  /** The person's id, or the key's or job's id. */
  readonly id: string;
  /** The person behind the call: the person, or the member who made a personal key. Null otherwise. */
  readonly personId: string | null;
  /** The workspace the call is for. Null when the credential names none. */
  readonly workspaceId: string | null;
  /** The sign-in session the token belongs to, for a person. */
  readonly sessionId: string | null;
  readonly appId: string;
  /** The workspace's standing, such as `active`. A workspace that is not active can only be read: `check` refuses a person's writes there. */
  readonly standing: string | null;
  /**
   * The person's email, read from the verified token. auth-core always sets it, to null when the token names none (a
   * key, a job). Optional so that an Actor built by hand (a test fake) needs none: readers treat a missing email like null.
   */
  readonly email?: string | null;
  /**
   * The person's role in the workspace, as the verified token says (its `role` claim). Null for a job and every key,
   * and when the token names none. For the app's own choices and for display: every gate is best made a feature flag.
   * It changes when the person's token is renewed (minutes), not at once. auth-core always sets it; optional in the
   * type so that an `Actor` built by hand (a test fake) needs none: read a missing one as null.
   */
  readonly role?: string | null;
  /**
   * What the caller may do, as privilege names: a person's or a job's as its verified token lists them, a key's as
   * Bridge said when it checked the key. Same rules as `role`. auth-core always sets it; optional in the type for the
   * same reason: read a missing one as empty.
   */
  readonly privileges?: readonly string[];
}

export interface BridgeServerOptions {
  /** The issuer, as for the browser SDK. */
  readonly issuer: string;
  /**
   * The app's own key. Keep it on the server. Token checks need it: the app's revocation list is read with it, as Bridge
   * serves the list to the app's own key only; without it every check is refused (`misconfigured`). Counting
   * usage, a workspace's flags and limits need it too.
   */
  readonly appKey?: string;
  /**
   * The audience Bridge's access tokens name. Read from the issuer's
   * metadata; give it here only for an issuer that does not publish it.
   */
  readonly audience?: string;
  readonly fetch?: Fetch;
  /**
   * How long each call to Bridge for flags and usage may take before it gives up with a `network` error (a write's
   * workspace check then answers 503). The token checks keep their own 5 second limits. @default 10000
   */
  readonly timeoutMs?: number;
  /** How far behind the revocation list may fall before checks answer `unavailable`. @default 300000 (5 minutes) */
  readonly maxLagMs?: number;
  /** The tighter limit for `verify(..., { strict: true })`, for writes and sensitive actions. @default 90000 (90 seconds, as Bridge's own Access Layer) */
  readonly strictLagMs?: number;
  /** While polling: how often to fetch new revocation entries while tokens are being checked; once a minute while none are. A check never answers from a copy more than twice this old. @default 5000 */
  readonly revocationIntervalMs?: number;
  /**
   * How the revocation list is followed:
   * - `'live'` (the default, and the recommended way): Bridge says over Live
   *   when the list changed, and the server fetches it then, within about a
   *   second, plus a safety fetch once a minute. Needs a server that holds a
   *   connection; on edge and serverless runtimes, and whenever Live cannot be
   *   reached, the list is polled instead, by itself.
   * - `'polling'`: fetch every `revocationIntervalMs` while tokens are checked.
   *
   * Either way the signed list is the only proof: a notice only makes the
   * server fetch sooner, and every fail-closed rule stays the same.
   * @default 'live'
   */
  readonly revocationUpdates?: 'live' | 'polling';
  /** How often counted usage is sent. @default 5000 */
  readonly usageFlushMs?: number;
  /** How long `flags.forVisitor` keeps an answer for the same hints, so a busy public route does not ask Bridge each time. 0 asks every time. @default 10000 */
  readonly visitorFlagsTtlMs?: number;
  /**
   * How long `flags.forWorkspace` and `usage.quota(metric, { workspace })` keep an answer for the same workspace (and
   * hints or metric), so a job that loops over workspaces does not ask Bridge each time. A change made in the dashboard
   * shows after this time at the latest. 0 asks every time. @default 30000
   */
  readonly workspaceReadsTtlMs?: number;
  /** The most reports kept while Bridge cannot take them; past it, the oldest are dropped and logged. @default 10000 */
  readonly maxQueuedReports?: number;
  /**
   * Keeps waiting usage reports where a crash or restart cannot take them: see {@link UsageQueueStore}. Without one
   * they wait in memory only, and a process that ends without `flush()` loses them.
   */
  readonly usageStore?: UsageQueueStore;
  /**
   * How long a report may wait before it is dropped and logged instead of sent. Bridge counts each report id once
   * for 35 days, so this is at most 34 days. @default 2592000000 (30 days)
   */
  readonly maxQueuedAgeMs?: number;
  /** The first wait before the issuer's metadata is read again after a failure; it doubles up to a minute. @default 1000 */
  readonly discoveryRetryMs?: number;
  /** Debug messages. Never receives a credential. */
  readonly log?: (message: string, details?: Record<string, unknown>) => void;
  /**
   * The packages built on this one, such as `{ name: 'bridge-nestjs', version: '1.0.0-alpha.8' }`, as `createBridge` takes
   * them: every request to Bridge with the app key names them, then auth-core, in the `Bridge-Client` header,
   * so the app's command center shows the backend without anyone signing in. Information only: Bridge never decides on it.
   */
  readonly packages?: readonly { readonly name: string; readonly version: string }[];
  /**
   * Turns on the server sign-in session, for an app whose server builds pages: {@link ServerSessionOptions}, with the
   * app's own `secret` list (required). The server signs the person in itself, keeps the refresh token sealed in a cookie
   * the page cannot read, and gives the page only 5-minute access tokens. Needs `appKey` too. Without either it refuses
   * to start. See `server.session`.
   */
  readonly session?: ServerSessionOptions;
}

export interface VerifyOptions {
  /** Refuse unless the revocation list is at most `strictLagMs` behind. For writes and sensitive actions. */
  readonly strict?: boolean;
  /**
   * The request's HTTP method, when the request object carries none. A write (any method but `GET`, `HEAD` and
   * `OPTIONS`) by a signed-in person is refused while their workspace is not active (403) or is locked for payment
   * (402), and while that cannot be told (503). Reads are never refused for these. Without a method nothing is
   * enforced: pass it, or pass a request that has one. Call `check` only for routes that need a credential: a public
   * route that ignores a failed check ignores these refusals too.
   */
  readonly method?: string;
}

/** Bridge's own locked flags: whether the person's workspace is active, and whether it is not locked for payment. */
export const WORKSPACE_FLAGS = Object.freeze({
  active: 'bridge-workspace-active',
  paid: 'bridge-workspace-paid',
});

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function problemError(kind: 'forbidden' | 'plan-required' | 'unavailable', status: number, slug: string, title: string, detail: string, extensions: Record<string, unknown> = {}): BridgeError {
  return new BridgeError(kind, detail, { status, code: slug, problem: { type: `urn:bridge:problem:${slug}`, title, status, detail, ...extensions } });
}

/** A write in a suspended or deletion-scheduled workspace: 403. */
function notActive(standing: string): BridgeError {
  return problemError('forbidden', 403, 'workspace-not-active', 'Workspace not active', `This workspace is ${standing.replace(/_/g, ' ')}; it can be read but not changed.`, { standing });
}

/** A write in a workspace locked for payment: 402. */
function billingLocked(access: unknown): BridgeError {
  return problemError('plan-required', 402, 'billing-locked', 'Payment required', 'This workspace is locked for payment; it can be read but not changed until it is paid up.', {
    reason: 'billing_locked',
    ...(typeof access === 'string' ? { billing: { access } } : {}),
  });
}

/** Bridge could not say whether the workspace may be written to: 503, never yes. */
function stateUnknown(detail: string, cause?: unknown): BridgeError {
  return new BridgeError('unavailable', detail, {
    status: 503,
    code: 'workspace-state-unavailable',
    problem: { type: 'urn:bridge:problem:unavailable', title: 'Service unavailable', status: 503, detail },
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * A request, or anything with its headers: a Fetch `Request`, Node's `IncomingMessage`, or `{ headers }`.
 * `method` is read from it when there is one: see {@link VerifyOptions.method}.
 */
export interface RequestLike {
  readonly headers: HeadersLike;
  readonly method?: string | undefined;
}

/** One usage report waiting to be sent, as a {@link UsageQueueStore} keeps it. The id is the report's one-time id: Bridge counts each id once. */
export interface QueuedUsageReport {
  readonly id: string;
  readonly metric: string;
  readonly quantity: number;
  readonly workspace: string;
  readonly time: string;
  /** A gauge's level (`usage.set`), not sent: a newer level replaces an older one still waiting. */
  readonly level?: true;
}
type UsageReport = QueuedUsageReport;

/**
 * Where reports wait so that they survive a crash or a restart. Plug one in as `usageStore`: the reports it holds
 * when the server starts are sent first. Each report keeps the id it was counted with, so a report sent before the
 * crash and sent again after it counts once: Bridge counts each id once for 35 days.
 *
 * Calls are made one at a time, in order. A failure is logged and never stops counting: the report is then only as
 * safe as memory. `@nebulr-group/bridge-auth-core/server/node` has one that keeps a file.
 */
export interface UsageQueueStore {
  /** Every report still waiting, read once when the server starts. */
  load(): readonly QueuedUsageReport[] | Promise<readonly QueuedUsageReport[]>;
  /** Keeps reports that now wait. */
  add(reports: readonly QueuedUsageReport[]): void | Promise<void>;
  /** Forgets reports by id: sent, refused for good, replaced by a newer level, or dropped. */
  remove(ids: readonly string[]): void | Promise<void>;
}

/** Bridge keeps a report's id for 35 days; a report older than this is never sent again, so a replay cannot count twice. */
const DAY_MS = 86_400_000;
const REPORT_WINDOW_MS = 35 * DAY_MS;
const DEFAULT_MAX_AGE_MS = 30 * DAY_MS;

/** A unit of a strict limit held for an action: confirm it when the action happened, give it back when it did not. */
export interface UsageHold {
  readonly id: string;
  readonly metric: string;
  /** The plan's limit on the metric. */
  readonly limit: number;
  /** What was used when the unit was held, the held unit not counted. */
  readonly used: number;
  /** How long Bridge keeps the hold before giving the unit back itself. */
  readonly expiresInSeconds: number;
  /**
   * The action happened: the unit counts now. Once only; asking again does nothing. For a gauge, pass the `level` it
   * is at now that the action happened (your own count): Bridge sets it in the same step that lets the hold go, so the
   * next request sees it at once and never gets a unit this one used. A level older than one Bridge already
   * has changes nothing. Resolves with the gauge's level Bridge now holds when it took the level (null when it took
   * none: a counter, or a Bridge that does not take one yet, so report the level as before).
   */
  confirm(options?: ConfirmOptions): Promise<ConfirmAnswer>;
  /** The action did not happen: the unit goes back. Once only; a hold already gone is not an error. */
  giveBack(): Promise<void>;
}

/** What a confirm answers: the gauge's level Bridge holds now when the confirm carried one it took, null otherwise. */
export interface ConfirmAnswer {
  readonly level: number | null;
}

export interface ConfirmOptions {
  /** A gauge's level now, the confirmed unit included: a whole number of 0 or more. Leave out for a counter. */
  readonly level?: number;
  /**
   * When the level was counted: take it just before counting. Bridge keeps the level counted last, so of two requests
   * that finish close together, the one that counted earlier (and may have missed the other's) never replaces the
   * other's. @default now
   */
  readonly countedAt?: Date;
}

export interface HoldOptions {
  /** The unit's size, a whole number from 1. @default 1 */
  readonly quantity?: number;
  /**
   * What the unit is held for. Holding again for the same decision holds once, so a retried request does not hold
   * twice: pass the request's own id. 1 to 200 visible characters. @default a new one each time
   */
  readonly decision?: string;
  /** The workspace, for a caller that acts in none. @default the caller's workspace */
  readonly workspace?: string;
}

const METRIC = /^[a-z][a-z0-9_]{0,63}(\.[a-z][a-z0-9_]{0,63}){0,3}$/;
/** As Bridge reads them: a report's one-time id, and a workspace id. */
const REPORT_ID = /^[\x21-\x7e]{1,200}$/;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BATCH = 1000;

/** Bridge refused the batch itself: sending it again would be refused again. */
function refusedForGood(error: unknown): boolean {
  return error instanceof BridgeError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function publicActor(actor: VerifiedActor): Actor {
  const standing = actor.claims['wst'];
  const email = actor.claims['email'];
  return Object.freeze({
    kind: actor.kind,
    id: actor.id,
    personId: actor.personId,
    workspaceId: actor.workspaceId,
    sessionId: actor.credential.sessionId,
    appId: actor.appId,
    standing: typeof standing === 'string' ? standing : null,
    email: typeof email === 'string' && email !== '' ? email : null,
    role: actor.role,
    privileges: Object.isFrozen(actor.privileges) ? actor.privileges : Object.freeze([...actor.privileges]),
  });
}

function bearerOf(headers: HeadersLike): string | null {
  const found = readCredentials(headers).find((credential) => credential.type === 'token');
  return found?.value ?? null;
}

function keyOf(headers: HeadersLike): string | null {
  const found = readCredentials(headers).find((credential) => credential.type === 'key');
  return found?.value ?? null;
}

/** Whose flags to read: a person's token, or an API key that Bridge swaps for the key's own token. */
type FlagCredential = { readonly token: string } | { readonly apiKey: string; readonly workspace?: string | undefined };

/** At most this many keys go in one report of flags found in code. */
const FLAG_REPORT_BATCH = 50;
/** At most this many keys are reported by one process: enough for any app's flags, never a flood. */
const MAX_REPORTED_FLAGS = 1000;

export function createBridgeServer(options: BridgeServerOptions) {
  // The app key reaches the whole app: it must never be in a page. The package's browser build of this entry throws too.
  if (options.appKey && typeof window !== 'undefined' && typeof document !== 'undefined') {
    throw new BridgeError('misconfigured', 'createBridgeServer holds the app key and runs only on a server, never in a browser.');
  }
  // Every request to Bridge that carries a credential names the packages this server runs (Bridge-Client).
  const givenFetch = withClientHeader(options.fetch ?? platformFetch(), clientHeaderValue(options.packages), issuerOrigin(options.issuer));
  const fetchFn = withTimeout(givenFetch, options.timeoutMs);
  // The key set, the revocation lanes and key introspection are read only where the metadata says, never via a redirect.
  const guardedFetch = withoutRedirects(givenFetch);
  // 90 seconds, as Bridge's own Access Layer refuses writes; reads stay at 5 minutes (`maxLagMs`).
  const strictLagMs = options.strictLagMs ?? 90_000;
  const revocationUpdates = options.revocationUpdates ?? 'live';
  if (revocationUpdates !== 'live' && revocationUpdates !== 'polling') {
    throw new BridgeError('misconfigured', `revocationUpdates is 'live' or 'polling'; got ${JSON.stringify(revocationUpdates)}.`);
  }
  const maxQueued = options.maxQueuedReports ?? 10_000;
  let metadata: IssuerMetadata | null = null;
  let verifier: CredentialVerifier | null = null;
  let puller: RevocationPuller | null = null;
  // Read when it can be, shared by token checks, flags and usage. A failed read is tried again later, never kept.
  const discovery = new Discovery(options.issuer, fetchFn, { retryMinMs: options.discoveryRetryMs ?? 1000 });
  let settingUp: Promise<void> | null = null;

  /** The app key, which the revocation list is read with; null without one, when no token can be checked. */
  const appKey = options.appKey === undefined || options.appKey === '' ? null : options.appKey;

  /** Whether the list is followed by Live's notices: asked for, where a connection can be held. */
  function listensForNotices(): boolean {
    if (revocationUpdates === 'polling') return false;
    return canHoldConnection();
  }

  async function build(): Promise<void> {
    const endpoints = await discovery.get();
    if (verifier !== null) return;
    const found = endpoints.metadata;
    const audience = found.audience ?? options.audience;
    if (audience === undefined || audience === '') {
      throw new BridgeError('misconfigured', "The issuer's metadata does not name the access tokens' audience: pass `audience`.");
    }
    const jwksUrl = found.endpoints.jwks;
    if (jwksUrl === undefined) throw new BridgeError('misconfigured', "The issuer's metadata lists no key set (jwks).");
    const lanes: Record<string, string> = {};
    for (const lane of REVOCATION_LANES) {
      const url = found.revocationLanes[lane];
      if (url === undefined) throw new BridgeError('misconfigured', `The issuer's metadata lists no "${lane}" lane of the revocation list.`);
      lanes[lane] = url;
    }
    const keySet = createKeySet({ url: jwksUrl, fetch: guardedFetch });
    // The list is read with the app key, and only where the issuer is: no key, no list, and no token passes.
    if (appKey === null) options.log?.('No app key: the revocation list cannot be read, so every token check is refused. Pass `appKey`.');
    else assertLanesAtIssuer(lanes, options.issuer);
    const made =
      appKey === null
        ? null
        : createRevocationPuller({
            appId: found.appId,
            lanes,
            keySet,
            fetch: guardedFetch,
            headers: { 'x-api-key': appKey },
            ...(options.maxLagMs === undefined ? {} : { maxLagMs: options.maxLagMs }),
            ...(options.revocationIntervalMs === undefined ? {} : { intervalMs: options.revocationIntervalMs }),
            ...(options.log === undefined ? {} : { log: options.log }),
            ...(listensForNotices() ? { notices: liveRevocationNotices({ endpoints: () => discovery.get(), fetch: fetchFn, appKey, ...(options.log === undefined ? {} : { log: options.log }) }) } : {}),
          }).start();
    verifier = createCredentialVerifier({
      appId: found.appId,
      issuer: found.issuer,
      audience,
      keySet,
      ...(found.endpoints.introspect === undefined ? {} : { introspectionUrl: found.endpoints.introspect }),
      revocationCheck: made === null ? noRevocationList : made.check,
      fetch: guardedFetch,
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    puller = made;
    metadata = found;
  }

  /** Sets up the token checks once the metadata can be read. Calls made while it cannot fail at once, until the next try. */
  function setUp(): Promise<void> {
    if (verifier !== null) return Promise.resolve();
    settingUp ??= build().finally(() => {
      settingUp = null;
    });
    return settingUp;
  }

  const ready = setUp();
  ready.catch(() => undefined);

  // The server sign-in session: off unless asked for, and then only with the app key.
  // Refused at start, never on each request: a server that could seal no cookie or trade no code must not start quietly.
  const sessionWanted = options.session !== undefined && (options.session as unknown) !== false && options.session !== null;
  if (sessionWanted && appKey === null) {
    throw new BridgeError('misconfigured', '[bridge] createBridgeServer: session mode needs the app key (appKey is empty). It trades sign-in codes, renews and ends sessions with it: pass `appKey`.');
  }
  const signInSession =
    !sessionWanted || appKey === null
      ? null
      : createServerSession({
          issuer: options.issuer,
          appKey,
          options: options.session as ServerSessionOptions,
          fetch: fetchFn,
          endpoints: () => discovery.get(),
          check: (request) => check(request),
          log: options.log,
        });

  /**
   * Checks the request's credential: `Authorization: Bearer <token>`, or `x-api-key: <key>`.
   *
   * For a write by a signed-in person (see {@link VerifyOptions.method}) it also checks the workspace: a standing
   * that is not `active` is refused with 403, a workspace locked for payment with 402, and a workspace whose state
   * Bridge cannot tell with 503. The flag results it read for that come back as `flags`, so a gate on the same
   * request need not ask again.
   */
  async function check(request: RequestLike, verifyOptions: VerifyOptions = {}): Promise<{ ok: true; actor: Actor; flags?: FlagSet } | { ok: false; error: BridgeError }> {
    try {
      await setUp();
    } catch (cause) {
      // Not set up yet (Bridge unreachable, or its metadata unusable): never a yes.
      const reason = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, error: new BridgeError('unavailable', `Credentials cannot be checked yet: ${reason}`, { status: 503, code: 'unavailable', cause }) };
    }
    // Without the app key the revocation list cannot be read: no token or key passes, ever.
    if (puller === null) return { ok: false, error: noAppKey() };
    const verification = await (verifier as CredentialVerifier).verifyRequest(request);
    if (!verification.ok) {
      const { reason, message } = verification.refusal;
      if (reason === 'unavailable') return { ok: false, error: new BridgeError('unavailable', message, { status: 503, code: reason }) };
      return { ok: false, error: new BridgeError('signed-out', message, { status: 401, code: reason }) };
    }
    if (verifyOptions.strict) {
      try {
        const verdict = await (puller as RevocationPuller).checkWithin(strictLagMs)(verification.actor);
        if (verdict.revoked) return { ok: false, error: new BridgeError('signed-out', verdict.message ?? 'Access was taken away.', { status: 401, code: 'revoked' }) };
      } catch {
        return { ok: false, error: new BridgeError('unavailable', 'The revocation list is too far behind for this action; try again shortly.', { status: 503, code: 'unavailable' }) };
      }
    }
    const actor = publicActor(verification.actor);
    const method = (verifyOptions.method ?? request.method ?? '').toUpperCase();
    if (actor.kind !== 'person' || method === '' || READ_METHODS.has(method)) return { ok: true, actor };
    return enforceWorkspace(actor, request);
  }

  /**
   * For a write by a person: the workspace must be active and not locked for payment. A token that names no
   * workspace has none to be locked. Fails closed: results that cannot be read or lack the answer refuse.
   */
  async function enforceWorkspace(actor: Actor, request: RequestLike): Promise<{ ok: true; actor: Actor; flags?: FlagSet } | { ok: false; error: BridgeError }> {
    if (actor.workspaceId === null) return { ok: true, actor };
    if (actor.standing !== null && actor.standing !== 'active') return { ok: false, error: notActive(actor.standing) };
    const token = bearerOf(request.headers);
    if (token === null) return { ok: true, actor };
    let flags: FlagSet;
    try {
      flags = await readFlags({ token }, {});
    } catch (cause) {
      return { ok: false, error: stateUnknown('The workspace\'s payment state could not be read from Bridge; try again shortly.', cause) };
    }
    const results = flags.all();
    // The token's standing can be a few minutes old: Bridge's live answer, when it gives one, refuses at once.
    if (results.has(WORKSPACE_FLAGS.active) && !flags.enabled(WORKSPACE_FLAGS.active)) return { ok: false, error: notActive(actor.standing ?? 'not active') };
    const paid = results.get(WORKSPACE_FLAGS.paid);
    if (paid === undefined || !('value' in paid)) return { ok: false, error: stateUnknown("Bridge gave no answer on whether the workspace's payment is in order, so the write is refused.") };
    if (paid.value !== true) return { ok: false, error: billingLocked(paid.metadata?.['access']) };
    return { ok: true, actor, flags };
  }

  // App hints never carry Bridge's own facts (keys starting with `bridge:`): left out, said once per process.
  let toldBridgeFacts = false;
  const appHints = (hints: Readonly<Record<string, Hint>>): Readonly<Record<string, Hint>> =>
    appHintsOf(hints, (message) => {
      if (toldBridgeFacts) return;
      toldBridgeFacts = true;
      if (options.log !== undefined) options.log(message);
      else console.warn(message);
    });

  /** Bridge's flag results for a person's token. Throws when Bridge cannot answer. */
  async function readFlags(credential: FlagCredential, hints: Readonly<Record<string, Hint>>): Promise<FlagSet> {
    const endpoints = await discovery.get();
    const sent = 'token' in credential
      ? { token: credential.token }
      : { apiKey: credential.apiKey, ...(credential.workspace === undefined ? {} : { headers: { 'Bridge-Workspace': credential.workspace } }) };
    const answer = await call<unknown>(fetchFn, endpoints.url(ROUTES.flagsEvaluate), { method: 'POST', ...sent, body: { context: hints } });
    return new FlagSet(resultsOf(answer.body), noticeMissing);
  }

  // Flags found in code. A key the app reads that Bridge gave no result for is reported once per process, with the app
  // key, in the background: Bridge makes each one it does not have, switched off, and shows it as found in code. A flag
  // that is off gives no result either, so it is reported too; Bridge leaves a flag it has as it is. Without the app
  // key nothing is reported. A report that fails is dropped: it is only a hint for the dashboard.
  const reportedKeys = new Set<string>();
  const unreported = new Map<string, string>();
  let reportingKeys = false;

  function noticeMissing(key: string, fallback: unknown): void {
    if (options.appKey === undefined || options.appKey === '') return;
    if (key.startsWith('bridge:') || reportedKeys.has(key) || unreported.has(key)) return;
    if (reportedKeys.size + unreported.size >= MAX_REPORTED_FLAGS) return;
    unreported.set(key, fallbackType(fallback));
    if (reportingKeys) return;
    reportingKeys = true;
    setTimeout(() => void reportKeys(), 0);
  }

  async function reportKeys(): Promise<void> {
    try {
      while (unreported.size > 0) {
        const batch = [...unreported].slice(0, FLAG_REPORT_BATCH);
        for (const [key] of batch) {
          unreported.delete(key);
          reportedKeys.add(key);
        }
        const endpoints = await discovery.get();
        await call(fetchFn, endpoints.url(ROUTES.flagsReport), { method: 'POST', apiKey: options.appKey ?? null, body: { flags: batch.map(([key, type]) => ({ key, type })) } });
      }
    } catch (error) {
      options.log?.('Flags found in code could not be reported; they are not sent again.', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      unreported.clear();
      reportingKeys = false;
    }
  }

  // Flags for a caller who is not signed in: what Bridge shows a visitor, kept briefly per hints.
  const visitorTtlMs = options.visitorFlagsTtlMs ?? 10_000;
  const visitorAnswers = new Map<string, { until: number; answer: Promise<FlagSet> }>();
  const MAX_VISITOR_ANSWERS = 50;

  function readVisitorFlags(hints: Readonly<Record<string, Hint>>): Promise<FlagSet> {
    const cacheKey = JSON.stringify(Object.entries(hints).sort(([a], [b]) => (a < b ? -1 : 1)));
    const now = Date.now();
    const kept = visitorAnswers.get(cacheKey);
    if (kept !== undefined && kept.until > now) return kept.answer;
    const answer = (async (): Promise<FlagSet> => {
      const endpoints = await discovery.get();
      if (!endpoints.offers(ROUTES.flagsVisitorEvaluate)) throw new BridgeError('not-offered', "The issuer lists no visitor flags endpoint.");
      const asked = await call<unknown>(fetchFn, endpoints.url(ROUTES.flagsVisitorEvaluate), { method: 'POST', body: { context: hints } });
      return new FlagSet(resultsOf(asked.body));
    })();
    if (visitorTtlMs > 0) {
      if (visitorAnswers.size >= MAX_VISITOR_ANSWERS) visitorAnswers.delete(visitorAnswers.keys().next().value as string);
      visitorAnswers.set(cacheKey, { until: now + visitorTtlMs, answer });
      // A failed answer is never kept.
      answer.catch(() => {
        if (visitorAnswers.get(cacheKey)?.answer === answer) visitorAnswers.delete(cacheKey);
      });
    }
    return answer;
  }

  // Reads for one named workspace with the app key, from a server with no request in hand (a scheduled job, an admin
  // task): kept briefly per workspace and hints (flags) or per workspace and metric (a limit). A failed read is never kept.
  const workspaceTtlMs = options.workspaceReadsTtlMs ?? 30_000;
  const workspaceAnswers = new Map<string, { until: number; answer: Promise<unknown> }>();
  const MAX_WORKSPACE_ANSWERS = 500;

  function keptForWorkspace<T>(cacheKey: string, read: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const kept = workspaceAnswers.get(cacheKey);
    if (kept !== undefined && kept.until > now) return kept.answer as Promise<T>;
    const answer = read();
    if (workspaceTtlMs > 0) {
      workspaceAnswers.delete(cacheKey);
      if (workspaceAnswers.size >= MAX_WORKSPACE_ANSWERS) workspaceAnswers.delete(workspaceAnswers.keys().next().value as string);
      workspaceAnswers.set(cacheKey, { until: now + workspaceTtlMs, answer });
      answer.catch(() => {
        if (workspaceAnswers.get(cacheKey)?.answer === answer) workspaceAnswers.delete(cacheKey);
      });
    }
    return answer;
  }

  /** The app key, for a read that names its workspace; a clear error when it is not configured. */
  function appKeyFor(what: string): string {
    if (options.appKey === undefined || options.appKey === '') throw new BridgeError('misconfigured', `${what} needs the app key: pass \`appKey\`.`);
    return options.appKey;
  }

  function namedWorkspace(workspace: unknown): string {
    if (typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace)) throw new BridgeError('invalid', `"${String(workspace)}" is not a workspace id.`);
    return workspace;
  }

  // Counting usage.
  let queue: UsageReport[] = [];
  let dropped = 0;
  let sending: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const store = options.usageStore;
  const maxAgeMs = Math.min(Math.max(options.maxQueuedAgeMs ?? DEFAULT_MAX_AGE_MS, 0), REPORT_WINDOW_MS - DAY_MS);

  // The store's calls run one at a time, in order, and never throw: a store that fails leaves the report as safe as memory.
  let storing: Promise<unknown> = Promise.resolve();
  function inStore(what: string, action: (store: UsageQueueStore) => unknown): void {
    if (store === undefined) return;
    storing = storing.then(() => action(store)).catch((error: unknown) => {
      options.log?.(`The usage queue's store could not ${what}; the reports are only as safe as memory.`, { error: error instanceof Error ? error.message : String(error) });
    });
  }
  const keep = (reports: readonly UsageReport[]): void => {
    if (reports.length > 0) inStore('keep reports', (kept) => kept.add(reports));
  };
  const forget = (reports: readonly UsageReport[]): void => {
    if (reports.length > 0) inStore('forget reports', (kept) => kept.remove(reports.map((report) => report.id)));
  };
  const aged = (report: UsageReport, now: number): boolean => {
    const at = Date.parse(report.time);
    return Number.isNaN(at) || now - at > maxAgeMs;
  };
  /** A report as the store gave it back: anything that is not exactly one is set aside, never sent. */
  const wellFormed = (value: unknown): value is UsageReport => {
    if (value === null || typeof value !== 'object') return false;
    const report = value as Record<string, unknown>;
    return (
      typeof report['id'] === 'string' && REPORT_ID.test(report['id']) &&
      typeof report['metric'] === 'string' && METRIC.test(report['metric']) &&
      typeof report['quantity'] === 'number' && Number.isFinite(report['quantity']) && report['quantity'] >= 0 &&
      typeof report['workspace'] === 'string' && WORKSPACE_ID.test(report['workspace']) &&
      typeof report['time'] === 'string' && !Number.isNaN(Date.parse(report['time'])) &&
      (report['level'] === undefined || report['level'] === true)
    );
  };

  /** Reads what waited when the last process ended, once. It is sent first, with the ids it had. */
  const restored: Promise<void> = (async () => {
    if (store === undefined) return;
    let found: readonly unknown[];
    try {
      found = await store.load();
    } catch (error) {
      options.log?.('The usage queue could not be read from its store; reports from before this start are lost.', { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const now = Date.now();
    const waiting = new Set(queue.map((report) => report.id));
    const keptBack: UsageReport[] = [];
    const setAside: UsageReport[] = [];
    let unreadable = 0;
    let expired = 0;
    const levels = new Set<string>();
    // Newest first, so only the newest level of a gauge stays.
    for (const value of [...found].reverse()) {
      if (!wellFormed(value)) {
        unreadable += 1;
        if (value !== null && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') setAside.push(value as UsageReport);
        continue;
      }
      if (aged(value, now)) {
        expired += 1;
        setAside.push(value);
        continue;
      }
      if (waiting.has(value.id)) continue;
      if (value.level === true) {
        const gauge = `${value.workspace}\u0000${value.metric}`;
        if (levels.has(gauge) || queue.some((report) => report.level === true && report.workspace === value.workspace && report.metric === value.metric)) {
          setAside.push(value);
          continue;
        }
        levels.add(gauge);
      }
      waiting.add(value.id);
      keptBack.push(value);
    }
    keptBack.reverse();
    let all = [...keptBack, ...queue];
    if (all.length > maxQueued) {
      const overflow = all.slice(0, all.length - maxQueued);
      all = all.slice(all.length - maxQueued);
      setAside.push(...overflow);
      dropped += overflow.length;
    }
    queue = all;
    forget(setAside);
    if (unreadable > 0 || expired > 0) options.log?.('Some usage reports from before this start were not kept.', { unreadable, expired });
    if (keptBack.length > 0) options.log?.('Usage reports from before this start are sent again with their ids.', { reports: keptBack.length });
    if (queue.length > 0) schedule();
  })();
  // Reports from before this start are put in order before anything is added to the store.
  storing = storing.then(() => restored);

  async function sendQueued(): Promise<void> {
    await restored;
    while (queue.length > 0) {
      const now = Date.now();
      const stale = queue.filter((report) => aged(report, now));
      if (stale.length > 0) {
        // Past what Bridge's one-time ids cover: sent now, a report that was counted once could count again.
        options.log?.('Usage reports waited too long and were dropped.', { reports: stale.length });
        const gone = new Set(stale);
        queue = queue.filter((report) => !gone.has(report));
        forget(stale);
        continue;
      }
      const batch = queue.slice(0, MAX_BATCH);
      // Until the metadata can be read, the reports wait (within the queue's limit).
      const endpoints = await discovery.get().catch(() => null);
      if (endpoints === null) return;
      try {
        const reports = batch.map(({ level: _level, ...report }) => report);
        await call(fetchFn, endpoints.url(ROUTES.usageReport), { method: 'POST', apiKey: options.appKey ?? null, body: { reports } });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!refusedForGood(error)) {
          // Kept, and sent again whole with the same ids: Bridge counts each id once.
          options.log?.('Usage could not be sent; it is kept and sent again.', { reports: batch.length, error: message });
          return;
        }
        // Refused as it is: set aside, so the reports behind it are still counted.
        options.log?.('Usage reports were refused by Bridge and dropped.', { reports: batch.length, error: message });
      }
      const done = new Set(batch);
      queue = queue.filter((report) => !done.has(report));
      // Only now, once Bridge took them (or refused them for good): a crash before this resends them under the same ids.
      forget(batch);
    }
    if (dropped > 0) {
      options.log?.('Usage reports were dropped while the queue was full.', { dropped });
      dropped = 0;
    }
  }

  function flush(): Promise<void> {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    sending ??= sendQueued().finally(() => {
      sending = null;
      if (queue.length > 0) schedule();
    });
    return sending;
  }

  function schedule(): void {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, options.usageFlushMs ?? 5000);
    // Never keeps a Node process alive on its own.
    (timer as { unref?: () => void }).unref?.();
  }

  /** The workspace a usage call is for: the one named, or the caller's. */
  function workspaceFor(actor: Actor, named?: string): string {
    const workspace = named ?? actor.workspaceId;
    if (workspace === null) throw new BridgeError('invalid', 'This caller acts in no workspace: name the workspace the usage is for.');
    if (!WORKSPACE_ID.test(workspace)) throw new BridgeError('invalid', `"${workspace}" is not a workspace id.`);
    return workspace;
  }

  /** What a call that holds or reads a limit needs: the app key, the workspace and the endpoints. */
  async function usageCall(actor: Actor, metric: string, named?: string) {
    if (options.appKey === undefined || options.appKey === '') throw new BridgeError('misconfigured', 'Holding or reading a limit needs the app key: pass `appKey`.');
    if (!METRIC.test(metric)) throw new BridgeError('invalid', `"${metric}" is not a metric name: lower case, dot-separated, such as projects.`);
    return { workspace: workspaceFor(actor, named), endpoints: await discovery.get(), apiKey: options.appKey };
  }

  async function readQuota(workspace: string, metric: string, apiKey: string): Promise<QuotaSnapshot | null> {
    const endpoints = await discovery.get();
    const answer = await call<QuotaRead | null | undefined>(fetchFn, endpoints.url(ROUTES.usageQuota, { metric }), { method: 'GET', apiKey, headers: { 'Bridge-Workspace': workspace } });
    return snapshotOf(metric, answer.body) ?? null;
  }

  /**
   * A metric's quota for the caller's workspace, read now: what is used
   * (open holds not counted), the limit, the policy (`hard` or `metered`)
   * and the warning level. Null when the plan sets no limit on the
   * metric. Needs the app key. Throws when Bridge cannot answer: a check
   * that could not be made is not a yes.
   */
  function quota(actor: Actor, metric: string, quotaOptions?: { readonly workspace?: string }): Promise<QuotaSnapshot | null>;
  /**
   * A metric's quota for a named workspace, with no caller: for a scheduled
   * job or an admin task. Read with the app key and `Bridge-Workspace`; a
   * workspace of another app is refused by Bridge. Kept for
   * `workspaceReadsTtlMs` per workspace and metric. Throws when Bridge
   * cannot answer, and a failed read is never kept.
   */
  function quota(metric: string, quotaOptions: { readonly workspace: string }): Promise<QuotaSnapshot | null>;
  async function quota(first: Actor | string, second?: string | { readonly workspace?: string }, third: { readonly workspace?: string } = {}): Promise<QuotaSnapshot | null> {
    if (typeof first === 'string') {
      const metric = first;
      const apiKey = appKeyFor('Reading a limit');
      if (!METRIC.test(metric)) throw new BridgeError('invalid', `"${metric}" is not a metric name: lower case, dot-separated, such as projects.`);
      const named = (second as { readonly workspace?: string } | undefined)?.workspace;
      if (named === undefined) throw new BridgeError('invalid', 'Name the workspace the limit is for: `quota(metric, { workspace })`.');
      const workspace = namedWorkspace(named);
      return keptForWorkspace(JSON.stringify(['quota', workspace, metric]), () => readQuota(workspace, metric, apiKey));
    }
    const { workspace, apiKey } = await usageCall(first, second as string, third.workspace);
    return readQuota(workspace, second as string, apiKey);
  }

  const api = {
    ready,
    /** What the issuer published. Available once `ready` resolves. */
    metadata: (): IssuerMetadata => {
      if (metadata === null) throw new BridgeError('misconfigured', 'The server is not ready yet: wait for `ready`.');
      return metadata;
    },
    check,
    /**
     * The one server sign-in check: the caller, or the refusal, decided as bridge-nestjs 1.0 decides
     * a route (the backend credentials reference). `accept` says which credential counts (`jwt`, `api_token`
     * or `any`); `featureFlag` is the flag that must be on for the caller, and what lets a key in; `public: true` opens
     * the route to callers with no credential. Throws a {@link BridgeRefusal}: 401 without a credential or with one that
     * does not check out, 403 `KEY_ROUTE_NOT_OPEN` for a key on a route with no `featureFlag` that is not `public`, 403
     * or 402 with the feature-refusal body when the flag is off, 402 or 403 for a person's write in a workspace that is
     * locked or not active, and 503 while Bridge cannot be checked, never a yes. Answer it with `refusal.response()`.
     *
     * ```ts
     * try {
     *   const caller = await server.require(request, { featureFlag: 'reports' });
     * } catch (error) {
     *   if (error instanceof BridgeRefusal) return error.response();
     *   throw error;
     * }
     * ```
     *
     * Resolves with null only for `public: true` and no credential that checks out. `verify` stays the low-level check.
     */
    async require(request: RequestLike, requireOptions: RequireOptions = {}): Promise<Actor | null> {
      const { actor } = await requireCaller<Actor>(
        { check, forRequest: (credentials, hints, forOptions) => api.flags.forRequest(credentials, hints, forOptions), forVisitor: () => api.flags.forVisitor() },
        request,
        requireOptions,
      );
      return actor;
    },
    /** Checks the request's credential and returns its Actor, or throws a `BridgeError` (401, or 503 while Bridge cannot be checked). */
    async verify(request: RequestLike, verifyOptions: VerifyOptions = {}): Promise<Actor> {
      const result = await check(request, verifyOptions);
      if (!result.ok) throw result.error;
      return result.actor;
    },
    flags: {
      /**
       * The caller's flag results, worked out by Bridge for the credential
       * that came with the request. A person's token (`Authorization: Bearer`)
       * is sent as it is. A request with no token but an `x-api-key` sends the
       * key: Bridge swaps it for the key's own token, so rules on the key's
       * privileges apply, and rules on a role, user or email never match. The
       * key is never read here. When both come, only the token is sent.
       *
       * `workspace` names the workspace whose plan an app key's results use
       * (sent as `Bridge-Workspace`); it is sent only with a key, and only
       * when given. A workspace that is not the app's is refused by Bridge.
       *
       * A request with neither gets an empty set, as does one Bridge refuses
       * or cannot answer: every flag gives its fallback.
       */
      async forRequest(request: RequestLike, given: Readonly<Record<string, Hint>> = {}, forOptions: { readonly workspace?: string } = {}): Promise<FlagSet> {
        const { workspace } = forOptions;
        const hints = appHints(given);
        if (workspace !== undefined && !WORKSPACE_ID.test(workspace)) throw new BridgeError('invalid', `"${workspace}" is not a workspace id.`);
        const token = bearerOf(request.headers);
        const apiKey = token === null ? keyOf(request.headers) : null;
        if (token === null && apiKey === null) return new FlagSet();
        try {
          return await readFlags(token !== null ? { token } : { apiKey: apiKey as string, workspace }, hints);
        } catch (error) {
          // Gates fail closed: every flag gives its fallback while Bridge cannot answer.
          options.log?.('Flag results could not be read; every flag gives its fallback.', { error: error instanceof Error ? error.message : String(error) });
          return new FlagSet();
        }
      },
      /**
       * The flag results Bridge gives a visitor: a caller who is not signed in
       * and holds no key, such as the request to a public route. Only flags the
       * developer marked public are in it; any other flag is as good as absent,
       * so every gate on it gives its fallback. Bridge decides that, not this
       * client: no credential is sent, so the app's key never speaks for a
       * visitor.
       *
       * `hints` are facts the server itself knows and passes on; anything the
       * visitor said about themselves is only a hint to Bridge, never a fact.
       * An answer is kept for `visitorFlagsTtlMs` per hints. A refusal, or
       * Bridge not being reachable, gives an empty set: every flag gives its
       * fallback.
       */
      /**
       * One workspace's flag results, read with the app key and no incoming
       * request: for a scheduled job or an admin task that serves many
       * workspaces. The key is sent with `Bridge-Workspace`, so Bridge works
       * the results out for that workspace's plan.
       *
       * The results are the app key's: rules on the workspace's plan and on
       * the key's privileges apply; rules on a person (a role, a user, an
       * email, a percentage by user) never match, as for any key.
       *
       * Bridge decides which workspaces the key reaches: a workspace of
       * another app is refused by Bridge, and that refusal is thrown (a
       * `BridgeError` with Bridge's status). When Bridge cannot answer, the
       * gate fails closed: an empty set, so every flag gives its fallback.
       * An answer is kept for `workspaceReadsTtlMs` per workspace and hints.
       * Needs the app key.
       */
      async forWorkspace(workspace: string, given: Readonly<Record<string, Hint>> = {}): Promise<FlagSet> {
        const hints = appHints(given);
        const apiKey = appKeyFor("Reading a workspace's flags");
        const named = namedWorkspace(workspace);
        const cacheKey = JSON.stringify(['flags', named, Object.entries(hints).sort(([a], [b]) => (a < b ? -1 : 1))]);
        try {
          return await keptForWorkspace(cacheKey, () => readFlags({ apiKey, workspace: named }, hints));
        } catch (error) {
          if (error instanceof BridgeError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
          // Gates fail closed: every flag gives its fallback while Bridge cannot answer.
          options.log?.("A workspace's flag results could not be read; every flag gives its fallback.", { workspace: named, error: error instanceof Error ? error.message : String(error) });
          return new FlagSet();
        }
      },
      async forVisitor(hints: Readonly<Record<string, Hint>> = {}): Promise<FlagSet> {
        try {
          return await readVisitorFlags(appHints(hints));
        } catch (error) {
          options.log?.('Visitor flag results could not be read; every flag gives its fallback.', { error: error instanceof Error ? error.message : String(error) });
          return new FlagSet();
        }
      },
    },
    usage: {
      /**
       * Counts usage of a metric for the caller's workspace ("count this").
       * Sent in batches every few seconds; a batch that fails is sent again
       * with the same ids, so nothing is counted twice.
       */
      count(actor: Actor, metric: string, quantity = 1, countOptions: { readonly id?: string; readonly workspace?: string } = {}): void {
        if (options.appKey === undefined || options.appKey === '') throw new BridgeError('misconfigured', 'Counting usage needs the app key: pass `appKey`.');
        if (!METRIC.test(metric)) throw new BridgeError('invalid', `"${metric}" is not a metric name: lower case, dot-separated, such as api.calls.`);
        if (!Number.isFinite(quantity) || quantity < 0) throw new BridgeError('invalid', 'The quantity is a number of 0 or more.');
        const workspace = countOptions.workspace ?? actor.workspaceId;
        if (workspace === null) throw new BridgeError('invalid', 'This caller acts in no workspace: name the workspace the usage is for.');
        if (!WORKSPACE_ID.test(workspace)) throw new BridgeError('invalid', `"${workspace}" is not a workspace id.`);
        const id = countOptions.id ?? randomId();
        if (!REPORT_ID.test(id)) throw new BridgeError('invalid', 'A report id is 1 to 200 visible characters, with no spaces.');
        if (queue.length >= maxQueued) {
          // Full while Bridge cannot take reports: the oldest go, so memory stays bounded.
          const oldest = queue.shift();
          if (oldest !== undefined) forget([oldest]);
          dropped += 1;
          if (dropped === 1) options.log?.('The usage queue is full; the oldest reports are being dropped.', { limit: maxQueued });
        }
        const report: UsageReport = { id, metric, quantity, workspace, time: new Date().toISOString() };
        queue.push(report);
        keep([report]);
        if (queue.length >= MAX_BATCH) void flush();
        else schedule();
      },
      /**
       * Sets a gauge metric's level for the caller's workspace: how many
       * exist now (projects, storage), not an amount to add. Queued and sent
       * like `count`; a level still waiting for the same metric is replaced
       * by one counted later, since only the last one matters. For a metric
       * the plan declares as a gauge; Bridge adds the level up on a counter.
       *
       * `countedAt`: when the level was counted (take it just before
       * counting; default now). Bridge keeps the level counted last, so a
       * count read before another request's create, and sent after it, never
       * puts the level below what exists.
       */
      set(actor: Actor, metric: string, level: number, setOptions: { readonly id?: string; readonly workspace?: string; readonly countedAt?: Date } = {}): void {
        if (options.appKey === undefined || options.appKey === '') throw new BridgeError('misconfigured', 'Setting usage needs the app key: pass `appKey`.');
        if (!METRIC.test(metric)) throw new BridgeError('invalid', `"${metric}" is not a metric name: lower case, dot-separated, such as projects.`);
        if (!Number.isFinite(level) || level < 0) throw new BridgeError('invalid', 'The level is a number of 0 or more.');
        const workspace = workspaceFor(actor, setOptions.workspace);
        const id = setOptions.id ?? randomId();
        if (!REPORT_ID.test(id)) throw new BridgeError('invalid', 'A report id is 1 to 200 visible characters, with no spaces.');
        const countedAt = setOptions.countedAt ?? new Date();
        if (!(countedAt instanceof Date) || Number.isNaN(countedAt.getTime())) throw new BridgeError('invalid', 'countedAt is the time the level was counted.');
        const time = countedAt.toISOString();
        const waiting = queue.filter((report) => report.level === true && report.metric === metric && report.workspace === workspace);
        // A level counted earlier than the one waiting is older news: Bridge would keep the waiting one, so it stays (of two counted at once, the higher).
        if (waiting.some((report) => report.time > time || (report.time === time && report.quantity >= level))) return;
        queue = queue.filter((report) => !waiting.includes(report));
        forget(waiting);
        const report: UsageReport = { id, metric, quantity: level, workspace, time, level: true };
        queue.push(report);
        keep([report]);
        if (queue.length >= MAX_BATCH) void flush();
        else schedule();
      },
      /**
       * Holds one unit of a strict limit before an action, so two requests
       * never get the last unit. Resolves with the hold: `confirm()` when the
       * action happened, `giveBack()` when it did not. Throws a `BridgeError`
       * of kind `plan-required` (status 402, code `limit-reached`, with
       * `error.quota`: the metric, the limit and what is used) when the plan's
       * limit is reached; `quotaExceededBody(error)` is the 402 body to answer
       * with. Any other failure (Bridge unreachable) is thrown as it is: the
       * limit could not be checked, so treat it as refused. A metered limit
       * is never refused; the overage is billed.
       */
      async hold(actor: Actor, metric: string, holdOptions: HoldOptions = {}): Promise<UsageHold> {
        const { workspace, endpoints, apiKey } = await usageCall(actor, metric, holdOptions.workspace);
        const decision = holdOptions.decision ?? randomId();
        if (!REPORT_ID.test(decision)) throw new BridgeError('invalid', 'A decision is 1 to 200 visible characters, with no spaces.');
        const quantity = holdOptions.quantity ?? 1;
        if (!Number.isSafeInteger(quantity) || quantity < 1) throw new BridgeError('invalid', 'The quantity is a whole number from 1.');
        const answer = await call<{ id: string; limit: number; used: number; expiresInSeconds: number }>(fetchFn, endpoints.url(ROUTES.usageHold), {
          method: 'POST',
          apiKey,
          headers: { 'Bridge-Workspace': workspace },
          body: { metric, decision, quantity },
        });
        const held = answer.body;
        let done: Promise<ConfirmAnswer> | null = null;
        const finish = (route: typeof ROUTES.usageHoldConfirm | typeof ROUTES.usageHoldGiveBack, goneIsFine: boolean, body?: Record<string, unknown>): Promise<ConfirmAnswer> => {
          done ??= call<{ level?: unknown } | null | undefined>(fetchFn, endpoints.url(route, { holdId: held.id }), { method: route.method, apiKey, headers: { 'Bridge-Workspace': workspace }, ...(body === undefined ? {} : { body }) }).then(
            (answered): ConfirmAnswer => {
              const level = answered.body?.level;
              return { level: typeof level === 'number' && Number.isSafeInteger(level) && level >= 0 ? level : null };
            },
            (error: unknown): ConfirmAnswer => {
              if (goneIsFine && error instanceof BridgeError && error.status === 404) return { level: null };
              // Not finished: asking again may work.
              done = null;
              throw error;
            },
          );
          return done;
        };
        return {
          id: held.id,
          metric,
          limit: held.limit,
          used: held.used,
          expiresInSeconds: held.expiresInSeconds,
          confirm: (confirmOptions: ConfirmOptions = {}) => {
            const { level, countedAt = new Date() } = confirmOptions;
            if (level === undefined) return finish(ROUTES.usageHoldConfirm, false);
            if (!Number.isSafeInteger(level) || level < 0) return Promise.reject(new BridgeError('invalid', 'A gauge level is a whole number of 0 or more.'));
            if (!(countedAt instanceof Date) || Number.isNaN(countedAt.getTime())) return Promise.reject(new BridgeError('invalid', 'countedAt is the time the level was counted.'));
            // The time the level was counted: Bridge keeps the newest level, so one counted earlier never replaces it.
            return finish(ROUTES.usageHoldConfirm, false, { level, time: countedAt.toISOString() });
          },
          giveBack: () => finish(ROUTES.usageHoldGiveBack, true).then(() => undefined),
        };
      },
      quota,
      /** Sends what is counted now. Call it before a short-lived process ends. */
      flush,
      /** How many reports wait to be sent. */
      pending: () => queue.length,
    },
    /**
     * The files the app's passkey domain serves so its registered iPhone and Android apps may use its passkeys:
     * Apple's `/.well-known/apple-app-site-association` and Android's `/.well-known/assetlinks.json`, with their exact
     * contents, each null while no app of that platform is registered. Read from Bridge's public route, without the app
     * key, on every call: keep it yourself for a few minutes. Throws when Bridge cannot answer.
     */
    async passkeyFiles(): Promise<PasskeyFiles> {
      const endpoints = await discovery.get();
      return passkeyFilesOf((await call<unknown>(fetchFn, endpoints.url(ROUTES.passkeyFiles), { method: 'GET' })).body);
    },
    /**
     * The server sign-in session (`createBridgeServer({ session })`). Off: both answer null.
     *
     * - `handle(request, { address })`: answers the session routes under `session.base` (`/auth/session/start`,
     *   `/callback`, `/token`, `/workspace`, `/sign-out`) with a `Response`, or null for any other request. `address` is
     *   the client's address, which sign-in starts are limited by (10 a minute).
     * - `resolve(request)`: opens the session for one request: renews the access token when needed, checks it like any
     *   bearer (signature, expiry, revocation list) and applies the cross-site rule for writes. Put its
     *   `authorization` on the request before `require` and the flag reads, and its `setCookie` lines on the response.
     *   Null when the request brings its own bearer or key (that one wins) or has no session cookie.
     */
    session: {
      handle: (request: Request, handleOptions: { readonly address?: string } = {}): Promise<Response | null> => (signInSession === null ? Promise.resolve(null) : signInSession.handle(request, handleOptions)),
      resolve: (request: Request): Promise<ResolvedSession | null> => (signInSession === null ? Promise.resolve(null) : signInSession.resolve(request)),
    },
    /** How the revocation list is followed, for a health check. */
    status(): RevocationListStatus | null {
      return puller?.status() ?? null;
    },
    /** Sends counted usage, and stops following the revocation list. */
    async close(): Promise<void> {
      await flush();
      await storing;
      puller?.stop();
    },
  };
  return api;
}

export type BridgeServer = ReturnType<typeof createBridgeServer>;

/**
 * A fetch for a package's own calls to Bridge (a NestJS or Express management client) that names `packages`, then
 * auth-core, in the `Bridge-Client` header, by the rule `createBridgeServer` and `createBridgeManagement` follow: only
 * on a request to the issuer's origin, only beside a credential (`Authorization` or `x-api-key`), and never over a
 * `Bridge-Client` the request names already. Everything else goes through unchanged. Information only: Bridge never
 * decides on it.
 */
export function bridgeClientFetch(options: { readonly issuer: string; readonly packages?: readonly PackageSeen[]; readonly fetch?: Fetch }): Fetch {
  return withClientHeader(options.fetch ?? platformFetch(), clientHeaderValue(options.packages), issuerOrigin(options.issuer));
}

export { createBridgeManagement, MANAGEMENT_TIMEOUT_MS } from './management.js';
export type { BridgeManagement, Change, EventQuery, EventResult, FlagFields, ManagedFlag, ManagementArea, ManagementOptions, ManagementRequest, Revision } from './management.js';
export { BridgeError, isBridgeError } from '../core/errors.js';
export type { BridgeErrorKind } from '../core/errors.js';
export { FlagSet } from '../flags.js';
export { BridgeRefusal } from './require.js';
export type { AppleAppSiteAssociation, AssetLink, PasskeyFiles } from './passkey-files.js';
export type { RequireOptions } from './require.js';
export type { ResolvedSession, ServerSessionOptions } from './session.js';
export { DEFAULT_MANAGE_ROUTE, ENTITLEMENT_FLAG_PREFIX, entitlementFlag, isLimitReached, quotaExceededBody } from '../quota.js';
export type { QuotaExceededBody, QuotaSnapshot } from '../quota.js';
export type { LimitReached } from '../core/errors.js';
export type { FlagReason, FlagResult, Hint } from '../flags.js';
export {
  bridgeMcpGuard,
  mcpChallenge,
  protectedResourceMetadata,
  protectedResourceMetadataPaths,
  protectedResourceMetadataUrl,
  scopesAllowDelete,
  PROTECTED_RESOURCE_METADATA_PATH,
} from './mcp.js';
export { approvalFlag, createApprovals } from './approvals.js';
export type { ApprovalRequest, ApprovalResult, ApprovalSubject, ApprovalsOptions, BridgeApprovals } from './approvals.js';
export type { McpCaller, McpCheck, McpGuard, McpGuardOptions, McpRefusal, McpRequestLike, ProtectedResourceMetadata, ProtectedResourceOptions } from './mcp.js';

/** The issuer's origin, where `Bridge-Client` goes; an issuer that is not a URL names none (and fails at discovery). */
function issuerOrigin(issuer: string): string {
  try {
    return new URL(issuer).origin;
  } catch {
    return '';
  }
}

/** Without the app key the revocation list cannot be read: a check is never a yes. */
function noRevocationList(): never {
  throw new BridgeError('misconfigured', noAppKey().message);
}

function noAppKey(): BridgeError {
  return new BridgeError('misconfigured', "Checking tokens needs the app key: pass `appKey`. Bridge serves the app's revocation list to its own key only, and a token is never accepted without that list.", { status: 500, code: 'misconfigured' });
}
