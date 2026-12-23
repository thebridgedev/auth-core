import type { Endpoints } from './core/discovery.js';
import { isBridgeError } from './core/errors.js';
import { call, type Fetch } from './core/http.js';
import { ROUTES } from './core/routes.js';
import { storageKey, type BridgeStorage } from './core/storage.js';
import { Store, randomId, sleep, type Readable } from './core/util.js';
import { RENEW_WAITS_MS } from './renewal.js';
import type { Session } from './session.js';

/**
 * Flags: Bridge's answers, never its rules.
 *
 * Every gate in the Child App (a page, a button, a link) is a flag, and the
 * flag's rule says why: a privilege, a plan feature or a rollout. Bridge
 * works out the results for the signed-in person (or, for a visitor, only
 * the flags with no rule: any rule waits for sign-in) and the SDK fetches them in one call, revalidated with
 * an ETag. Nothing here reads a role, a privilege or the plan.
 *
 * A flag Bridge did not answer for gives the fallback you pass: gates fail
 * closed.
 */

/** One flag's result, as Bridge answered it (OFREP). */
export type FlagResult =
  | {
      readonly key: string;
      readonly value: unknown;
      readonly reason: string;
      readonly variant?: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | { readonly key: string; readonly errorCode: string; readonly errorDetails?: string };

/** Why a flag has its value, to explain a hidden page or offer an upgrade. */
export interface FlagReason {
  /** OFREP's reason: `TARGETING_MATCH`, `DEFAULT`, `DISABLED`, `ERROR` and so on. */
  readonly reason: string;
  /** Bridge's own words for which part of the rule decided, when it says. */
  readonly why: string | null;
  /** The plan feature the rule needs, when a missing plan feature is why it is off: offer an upgrade. */
  readonly entitlement: string | null;
}

export type FlagsStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * The flags The Bridge keeps for every app, which the SDK's own screens gate
 * on. Their rules are yours to change; pass other keys to a plugin to use
 * your own flags instead.
 */
export const STANDARD_FLAGS = Object.freeze({
  /** May manage billing: choose a plan, open the portal. */
  billingManage: 'bridge-billing-manage',
  /** May manage the team: invite, change roles, remove members. */
  teamManage: 'bridge-team-manage',
  /** The app is active for this workspace: off means show the paywall. */
  appActive: 'bridge-app-active',
  /** May read the workspace's activity (its audit log): by default Owner and Admin, who hold `audit:read`. */
  auditRead: 'bridge-audit-read',
});

/** A context value Bridge may read as a hint. Bridge takes who the person is from their token, never from here. */
export type Hint = string | number | boolean | null;

/**
 * The app's hints for route rules in the browser: fixed values, or a function Bridge calls before the first flag load
 * and again for every other person or workspace. `workspace` is null for a visitor and for a person with no workspace.
 */
export type AppHints =
  | Readonly<Record<string, Hint>>
  | ((context: { readonly workspace: { readonly id: string } | null }) => Readonly<Record<string, Hint>> | Promise<Readonly<Record<string, Hint>>>);

/** How long a hints function may take before flags are read without the app's hints. */
export const HINTS_TIMEOUT_MS = 2_000;

/**
 * Keys Bridge keeps for its own facts (a plan feature, for instance): Bridge works them out itself, so an app hint with
 * one is dropped, never sent.
 */
const BRIDGE_FACT_PREFIX = 'bridge:';

/**
 * The app's hints as they are sent: keys for Bridge's own facts dropped (`warn` is told once per call that dropped
 * any), and anything that is not a hint value left out.
 */
export function appHintsOf(hints: unknown, warn?: (message: string) => void): Readonly<Record<string, Hint>> {
  if (typeof hints !== 'object' || hints === null || Array.isArray(hints)) return {};
  const kept: Record<string, Hint> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(hints as Record<string, unknown>)) {
    if (key.startsWith(BRIDGE_FACT_PREFIX)) {
      dropped.push(key);
      continue;
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value;
  }
  if (dropped.length > 0) warn?.(`[bridge] Hints whose key starts with "${BRIDGE_FACT_PREFIX}" are Bridge's own facts, which Bridge works out itself: ${dropped.join(', ')} left out.`);
  return kept;
}

/**
 * Calls an app's hints function, waiting at most `timeoutMs`. Fails closed: a function that throws, or answers too
 * late, gives no hints (a flag whose rule needs one stays off), with one `[bridge]` warning.
 */
export async function callHints<A extends unknown[]>(
  hints: (...args: A) => unknown,
  args: A,
  timeoutMs: number,
  warn: (message: string) => void,
): Promise<{ readonly hints: Readonly<Record<string, Hint>>; readonly failed: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = Symbol('late');
  const asked = Promise.resolve().then(() => hints(...args));
  // An answer after the timeout is ignored, a late failure too.
  asked.catch(() => undefined);
  try {
    const answer = await Promise.race([
      asked,
      new Promise<typeof late>((resolve) => {
        timer = setTimeout(() => resolve(late), timeoutMs);
      }),
    ]);
    if (answer === late) {
      warn(`[bridge] The hints function gave no answer within ${String(timeoutMs)} ms: flags are read without the app's hints, so a flag whose rule needs one stays off.`);
      return { hints: {}, failed: true };
    }
    return { hints: appHintsOf(answer, warn), failed: false };
  } catch (error) {
    warn(`[bridge] The hints function failed (${error instanceof Error ? error.message : String(error)}): flags are read without the app's hints, so a flag whose rule needs one stays off.`);
    return { hints: {}, failed: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface FlagsDeps {
  readonly issuer: string;
  readonly endpoints: () => Endpoints;
  readonly fetch: Fetch;
  readonly storage: BridgeStorage;
  readonly session: Session;
  readonly onError: (error: unknown) => void;
  /** The app's hints for route rules (`createBridge({ hints })`). */
  readonly hints?: AppHints;
  /** @default HINTS_TIMEOUT_MS */
  readonly hintsTimeoutMs?: number;
  /** Where `[bridge]` warnings go. @default console.warn */
  readonly warn?: (message: string) => void;
}

const NO_RESULTS: ReadonlyMap<string, FlagResult> = new Map();

/**
 * After Bridge says something the results depend on changed (a plan, for
 * instance), its answer can lag the notice by a moment: an unchanged answer
 * is asked again after each of these waits.
 */
const AFTER_CHANGE_RETRY_MS = [1_000, 2_000, 4_000] as const;

/** Reads an OFREP bulk answer. */
export function resultsOf(body: unknown): Map<string, FlagResult> {
  const flags = (body as { flags?: unknown } | undefined)?.flags;
  const results = new Map<string, FlagResult>();
  if (!Array.isArray(flags)) return results;
  for (const each of flags as unknown[]) {
    const result = each as Partial<FlagResult> | null;
    if (typeof result?.key === 'string') results.set(result.key, result as FlagResult);
  }
  return results;
}

/** The type of a flag as its fallback shows it, for a flag Bridge does not have yet. */
export function fallbackType(fallback: unknown): 'boolean' | 'string' | 'number' | 'json' {
  if (typeof fallback === 'string') return 'string';
  if (typeof fallback === 'number') return 'number';
  if (typeof fallback === 'object' && fallback !== null) return 'json';
  return 'boolean';
}

/** A set of results, read the same way in the browser and on a server. */
export class FlagSet {
  /**
   * @param missing called with each key read that Bridge gave no result for, and the fallback it was read with: the
   * server SDK reports such keys to Bridge, which shows them as found in code.
   */
  constructor(
    private readonly results: ReadonlyMap<string, FlagResult> = new Map(),
    private readonly missing?: (key: string, fallback: unknown) => void,
  ) {}

  /** A flag's value, or `fallback` when Bridge gave none or one of another type. */
  get<T>(key: string, fallback: T): T {
    const result = this.results.get(key);
    if (result === undefined) this.missing?.(key, fallback);
    if (result === undefined || !('value' in result)) return fallback;
    const value = result.value;
    if (fallback === undefined || fallback === null) return value as T;
    if (typeof value !== typeof fallback || (typeof fallback === 'object' && value === null)) return fallback;
    return value as T;
  }

  /** Whether a boolean flag is on. Off unless Bridge said on. */
  enabled(key: string): boolean {
    return this.get<boolean>(key, false) === true;
  }

  reason(key: string): FlagReason {
    const result = this.results.get(key);
    if (result === undefined) return { reason: 'FLAG_NOT_FOUND', why: null, entitlement: null };
    if (!('value' in result)) return { reason: 'ERROR', why: result.errorDetails ?? result.errorCode, entitlement: null };
    const metadata = result.metadata ?? {};
    return {
      reason: result.reason,
      why: typeof metadata['why'] === 'string' ? metadata['why'] : null,
      entitlement: typeof metadata['entitlement'] === 'string' ? metadata['entitlement'] : null,
    };
  }

  /** Every result Bridge gave. */
  all(): ReadonlyMap<string, FlagResult> {
    return this.results;
  }
}

export class Flags {
  private readonly results = new Store<ReadonlyMap<string, FlagResult>>(new Map());
  private readonly statusStore = new Store<FlagsStatus>('idle');
  /** Results for the app's hints alone, when the page added its own: what route rules read. Null: the same as `results`. */
  private readonly routeResults = new Store<ReadonlyMap<string, FlagResult> | null>(null);
  private etag: string | null = null;
  private routeEtag: string | null = null;
  private context = '';
  /** The page layer (`setHints`), over the app's hints. */
  private pageHints: Readonly<Record<string, Hint>> = {};
  /** The app's hints, as its function answered them for `appHintsFor`. */
  private appHintsNow: Readonly<Record<string, Hint>> | null = null;
  private appHintsFor: string | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  private anonymousId: string | null = null;

  constructor(private readonly deps: FlagsDeps) {}

  /** Whether results have loaded. */
  get status(): Readable<FlagsStatus> {
    return this.statusStore;
  }

  /**
   * Who the results are for: the person, the workspace and the sign-in
   * session, or a visitor. Results are only ever read for the context they
   * were fetched for, so no screen sees another person's or workspace's
   * results while a session changes.
   */
  private contextNow(): string {
    const state = this.deps.session.state.get();
    if (state.status !== 'signed-in') return 'visitor';
    return `person:${state.user.id}:${state.workspace?.id ?? ''}:${this.deps.session.sessionId() ?? ''}`;
  }

  private visible(): ReadonlyMap<string, FlagResult> {
    return this.contextNow() === this.context ? this.results.get() : NO_RESULTS;
  }

  /** A flag's value, or `fallback` when Bridge gave none or one of another type. */
  get<T>(key: string, fallback: T): T {
    return new FlagSet(this.visible()).get(key, fallback);
  }

  /** Whether a boolean flag is on. Off unless Bridge said on. */
  enabled(key: string): boolean {
    return this.get<boolean>(key, false) === true;
  }

  /** Why a flag has its value. */
  reason(key: string): FlagReason {
    return new FlagSet(this.visible()).reason(key);
  }

  /** Every result Bridge gave. */
  all(): ReadonlyMap<string, FlagResult> {
    return this.visible();
  }

  /**
   * The results route rules read: app hints only (`createBridge({ hints })`). Read-only, and it ignores `setHints`:
   * a page's own hints never change a route decision. The same as the other reads while the page gives none.
   */
  forRoutes(): FlagSet {
    if (this.contextNow() !== this.context) return new FlagSet(NO_RESULTS);
    return new FlagSet(this.routeResults.get() ?? this.results.get());
  }

  /** Called now and whenever results change, the route results included. */
  subscribe(listener: (results: ReadonlyMap<string, FlagResult>) => void): () => void {
    const stopResults = this.results.subscribe(() => listener(this.visible()));
    let first = true;
    const stopRoutes = this.routeResults.subscribe(() => {
      if (first) first = false;
      else listener(this.visible());
    });
    return () => {
      stopResults();
      stopRoutes();
    };
  }

  /**
   * Tells Bridge more about this page, for rules that read it (a country, a
   * page, an experiment group). These are hints: a rule on who the person is
   * reads their token, never a hint.
   *
   * They are the page's layer, over the app's hints (`createBridge({ hints })`):
   * Bridge reads both, the page's winning on the same key. Each call replaces
   * the page's layer only. Route rules never read it: they read
   * `forRoutes()`, Bridge's answer for the app's hints alone. Keys starting
   * with `bridge:` are Bridge's own facts and are left out.
   */
  async setHints(hints: Readonly<Record<string, Hint>>): Promise<void> {
    this.pageHints = appHintsOf(hints, this.warn);
    this.etag = null;
    await this.load();
  }

  private readonly told = new Set<'bridge-facts' | 'hints-failed'>();
  /** Says each kind of warning once for this client: dropped `bridge:` keys, and a hints function that failed. */
  private readonly warn = (message: string): void => {
    const kind = message.includes(`"${BRIDGE_FACT_PREFIX}"`) ? 'bridge-facts' : 'hints-failed';
    if (this.told.has(kind)) return;
    this.told.add(kind);
    (this.deps.warn ?? console.warn)(message);
  };

  /**
   * The app's hints for the context the results are being read for. A function is called once per context (a person,
   * workspace and sign-in session, or a visitor) and its answer kept; a failed answer is not kept, so the next load asks
   * again. Null when the context changed while the function answered: that answer is never used.
   */
  private async appHints(context: string): Promise<Readonly<Record<string, Hint>> | null> {
    const source = this.deps.hints;
    if (source === undefined) return {};
    if (typeof source !== 'function') return appHintsOf(source, this.warn);
    if (this.appHintsFor === context && this.appHintsNow !== null) return this.appHintsNow;
    // Another person or workspace: the hints of the one before are dropped before the function is asked.
    this.appHintsNow = null;
    this.appHintsFor = null;
    const state = this.deps.session.state.get();
    const workspace = state.status === 'signed-in' && state.workspace !== null ? { id: state.workspace.id } : null;
    const answer = await callHints(source, [{ workspace }], this.deps.hintsTimeoutMs ?? HINTS_TIMEOUT_MS, this.warn);
    if (this.contextNow() !== context) return null;
    if (!answer.failed) {
      this.appHintsNow = answer.hints;
      this.appHintsFor = context;
    }
    return answer.hints;
  }

  /** Fetches results now. Several calls at once make one request. */
  load(): Promise<void> {
    if (this.inflight !== null) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      do {
        this.again = false;
        await this.fetchOnce();
      } while (this.again);
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * Fetches results again after Bridge said something they depend on
   * changed, such as the workspace's plan. While the answer is still the one
   * already held, it asks again a few times, waiting longer each time, and
   * stops once the answer changes or the person or workspace does.
   */
  async reloadAfterChange(): Promise<void> {
    const context = this.contextNow();
    const before = this.etag;
    await this.load();
    for (const wait of AFTER_CHANGE_RETRY_MS) {
      if (before === null || this.etag !== before || this.contextNow() !== context) return;
      await sleep(wait);
      if (this.contextNow() !== context) return;
      await this.load();
    }
  }

  /** Drops results that were for another person or workspace. */
  reset(): void {
    this.etag = null;
    this.routeEtag = null;
    this.context = '';
    this.appHintsNow = null;
    this.appHintsFor = null;
    this.routeResults.set(null);
    this.results.set(new Map());
    this.statusStore.set('idle');
  }

  /** `renewals`: how many times this read has renewed the session already, for a refused token. */
  private async fetchOnce(renewals = 0): Promise<void> {
    const signedIn = this.deps.session.state.get().status === 'signed-in';
    const context = this.contextNow();
    let endpoints: Endpoints;
    try {
      endpoints = this.deps.endpoints();
    } catch (error) {
      // Not started yet: every flag gives its fallback until it is.
      this.statusStore.set('error');
      this.deps.onError(error);
      return;
    }
    if (context !== this.context) {
      this.etag = null;
      this.routeEtag = null;
      if (this.context !== '') {
        this.routeResults.set(null);
        this.results.set(new Map());
      }
      this.context = context;
    }
    if (!signedIn && !endpoints.offers(ROUTES.flagsVisitorEvaluate)) {
      this.statusStore.set('ready');
      return;
    }
    if (this.results.get().size === 0) this.statusStore.set('loading');
    // The app's hints go with the first load already: the function is asked (and waited for) before anything is read.
    const appHints = await this.appHints(context);
    // The person or workspace changed while the function answered: the load that change started asks again.
    if (appHints === null || context !== this.context) return;
    const pageHints = this.pageHints;
    const layered = Object.keys(pageHints).length > 0;
    try {
      const token = signedIn ? await this.deps.session.accessToken() : null;
      const route = signedIn ? ROUTES.flagsEvaluate : ROUTES.flagsVisitorEvaluate;
      const targeting = signedIn ? {} : { targetingKey: await this.visitorId() };
      const ask = (hints: Readonly<Record<string, Hint>>, etag: string | null) =>
        call<unknown>(this.deps.fetch, endpoints.url(route), { method: 'POST', token, etag, body: { context: { ...targeting, ...hints } } });
      // With page hints, route rules read their own answer, for the app's hints alone: a page never changes a route's.
      const routeAnswer = layered ? await ask(appHints, this.routeEtag) : null;
      const answer = await ask({ ...appHints, ...pageHints }, this.etag);
      // Answers for a context that changed meanwhile are dropped; the next load asks again.
      if (context !== this.context) return;
      this.etag = answer.etag;
      if (!answer.notModified) this.results.set(resultsOf(answer.body));
      if (routeAnswer === null) {
        this.routeEtag = null;
        if (this.routeResults.get() !== null) this.routeResults.set(null);
      } else {
        this.routeEtag = routeAnswer.etag;
        if (!routeAnswer.notModified) this.routeResults.set(resultsOf(routeAnswer.body));
      }
      this.statusStore.set('ready');
    } catch (error) {
      if (isBridgeError(error, 'signed-out') && signedIn) {
        // A token issued before a change to what the person may do (their plan, their role) is refused once Bridge has
        // saved the change: renew it and ask again. Bridge takes back the tokens issued until a moment after the change,
        // so a token renewed at once (a plan change just after the sign-in) can be refused too: wait a little longer and
        // renew again, as the other reads do (renewal.ts), then give up. A session that cannot be renewed has ended, and
        // signs out.
        const wait = RENEW_WAITS_MS[renewals];
        if (wait === undefined) return;
        if (wait > 0) await sleep(wait);
        if (this.deps.session.state.get().status !== 'signed-in' || this.contextNow() !== context) return;
        try {
          await this.deps.session.refresh({ force: true });
        } catch {
          return;
        }
        return this.fetchOnce(renewals + 1);
      }
      // Results already held stay: they are Bridge's answers for this same person, workspace and session (a change of any
      // of them dropped them). None held: every flag gives its fallback.
      this.statusStore.set('error');
      this.deps.onError(error);
    }
  }

  private async visitorId(): Promise<string> {
    if (this.anonymousId !== null) return this.anonymousId;
    const key = storageKey(this.deps.issuer, 'visitor');
    let id = await this.deps.storage.get(key);
    if (id === null || id === '') {
      id = randomId();
      await this.deps.storage.set(key, id);
    }
    this.anonymousId = id;
    return id;
  }
}
