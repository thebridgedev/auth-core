import { createAccounts } from './accounts.js';
import { createBilling } from './billing.js';
import { BillingGate, watchLock, type BillingGateState } from './billing-gate.js';
import { Discovery, type DiscoveryOptions, type Endpoints, type IssuerMetadata } from './core/discovery.js';
import { BridgeError } from './core/errors.js';
import { platformFetch, withClientHeader, withTimeout, type Fetch } from './core/http.js';
import { defaultStorage, type BridgeStorage } from './core/storage.js';
import { originOf, secureUrl } from './core/urls.js';
import { Emitter, type Readable } from './core/util.js';
import { createEntitlements } from './entitlements.js';
import { Flags, type AppHints } from './flags.js';
import type { QuotaSnapshot } from './quota.js';
import { Live, MANY_CHANGED, type LiveNotice, type LiveOptions, type LiveStatus } from './live.js';
import { QuotaStore } from './quota-store.js';
import { QuotaEvents, type BillingEventHandlers } from './quota-events.js';
import { Session, type ChannelLike, type LockManagerLike, type SessionEvents, type SessionState } from './session.js';
import { browserCeremonies, type WebAuthnCeremonies } from './passkeys.js';
import { createRecheck } from './recheck.js';
import { createEmailChange } from './email-change.js';
import { createHosted } from './hosted.js';
import { createSecurity } from './security.js';
import { createLogout } from './logout.js';
import { signInPlaceOf } from './sign-in-place.js';
import { createSignIn } from './sign-in.js';
import { createDeviceSignIn } from './device-sign-in.js';
import { clientHeaderValue } from './core/packages.js';

export interface BridgeOptions {
  /**
   * The issuer: the one address the SDK needs. Copy it from the app's
   * settings in Bridge. Every endpoint is read from its metadata.
   */
  readonly issuer: string;
  /** Where the session is kept between page loads. @default localStorage in a browser, memory elsewhere */
  readonly storage?: BridgeStorage;
  /**
   * Where the PKCE verifier of a sign-up, or of a sign-in link, waits for
   * its email link, at most 15 minutes, as long as the link works. The link
   * usually opens in a new tab, so this must be storage every tab of the
   * page's origin shares: with `storage: memoryStorage()`, pass
   * `localStorageAdapter()` here, or the link only works in the tab that
   * asked for it. Nothing else is kept here; the verifier is removed once
   * the link is used, and when found expired. A passkey setup link's
   * verifier waits here too, as long as that link works (24 hours).
   * @default `storage`
   */
  readonly signUpStorage?: BridgeStorage;
  /**
   * Where the links in sign-up, sign-in link and recovery emails go: one of
   * the app's registered email-links addresses, exactly, usually the page
   * that runs these flows. Needed when the app has several sign-in pages
   * (its own and Bridge's hosted page). Bridge refuses an address the app
   * did not register. @default the app's first email-links address
   */
  readonly linkAddress?: string;
  /**
   * The language of the screen the person is on, as a language tag (`da`, `nb`, `sv-SE`), or a function that gives it
   * when asked. Sent with sign-up, sign-in link, password recovery, passkey setup and confirm-it-is-you requests, so
   * Bridge writes the email in it: without one the email follows the person's own language, then the workspace's, then
   * English. A value that is not a language tag is left out.
   */
  readonly language?: string | (() => string | undefined);
  /**
   * @deprecated Not needed: `logout({ redirectTo })` takes the app's browser origins from Bridge (the sign-in options'
   * `signOut.origins`). Still read for one release: the origins listed here are allowed too.
   */
  readonly appOrigins?: readonly string[];
  /**
   * The app's own sign-in page, where `logout()` goes when Bridge names no sign-out page (the app's settings list no
   * sign-out address and its users sign in in the app) and it is given no destination, or one it refuses: a path on
   * this page's origin. @default '/auth/login'
   */
  readonly signedOutPage?: string;
  /**
   * How `logout()` takes the browser to its destination. A framework plugin gives its router's, so no page reloads.
   * `null`: `logout()` only answers where to go. @default `location.assign` in a browser
   */
  readonly navigate?: ((to: string) => void | Promise<void>) | null;
  /** The browser's side of passkey ceremonies. @default `@simplewebauthn/browser` */
  readonly webauthn?: WebAuthnCeremonies;
  /** The fetch to call Bridge with. @default the platform fetch */
  readonly fetch?: Fetch;
  /**
   * How long the SDK waits for Bridge on each of its own calls before giving up with a `network` error. Not applied to
   * the app's own API called through `bridge.fetch`. @default 10000
   */
  readonly timeoutMs?: number;
  /** Live updates. `false` turns them off. */
  readonly live?: LiveOptions | false;
  /** Fetch flag results as soon as the SDK is ready. @default true */
  readonly loadFlags?: boolean;
  /**
   * The app's hints for flag rules, route rules included: facts such as "this workspace is in the beta". Fixed values,
   * or a function `({ workspace }) => hints` (or a promise of them) that is called before the first flag load, so the
   * first load already carries them, and again for every other person or workspace (a sign-in, a workspace switch).
   * `workspace` is null for a visitor and for a person with no workspace. The hints of the workspace before are dropped
   * the moment it changes, never used for the next one. A function that throws, or takes longer than
   * `hintsTimeoutMs`, gives no hints for that load (a flag whose rule needs one stays off), with a `[bridge]` warning once per client.
   * Keys starting with `bridge:` are Bridge's own facts and are left out. A visitor can change anything a page sends, so
   * a route that protects data is decided on the server with the server's hints; who the person is always comes from
   * their token, never a hint. `flags.setHints` adds a page's own hints over these; route rules never read those.
   */
  readonly hints?: AppHints;
  /** How long a `hints` function may take before flags are read without the app's hints. @default 2000 */
  readonly hintsTimeoutMs?: number;
  /**
   * The page a payer comes back to after checkout or the billing portal, such as the app's subscription page: sent with
   * `billing.choosePlan` and `billing.portal`. Bridge takes it only on one of the app's registered browser origins, and an
   * address the app's owner set in Bridge overrides it. A function is read at each call. @default none
   */
  readonly billingReturn?: string | (() => string | undefined);
  /** Refresh tokens shortly before they expire, while the page is visible. @default true in a browser */
  readonly autoRefresh?: boolean;
  /** When another tab switches workspace: follow it, or raise `session-stale`. @default 'follow' */
  readonly otherTabWorkspace?: 'follow' | 'stale';
  /**
   * Other origins `bridge.fetch` may send the person's token to, such as
   * your API on its own host (`https://api.example.com`). The page's own
   * origin and Bridge's endpoints are always allowed; nothing else is.
   */
  readonly tokenOrigins?: readonly string[];
  /** How the issuer's metadata is read again after a failure. */
  readonly discovery?: DiscoveryOptions;
  /**
   * The packages built on this one, such as `{ name: 'bridge-svelte', version: '1.0.0-alpha.19' }`: every request to
   * Bridge that carries the person's token names them, then auth-core, in the `Bridge-Client` header, so the
   * app's command center shows which packages and versions it runs. Information only: Bridge never decides on it, and it
   * costs no extra request (those requests are preflighted for their token anyway).
   */
  readonly packages?: readonly { readonly name: string; readonly version: string }[];
  /**
   * Server session mode, for an app whose server builds pages and runs the server sign-in session
   * (`createBridgeServer({ session })`): the page takes its 5-minute access tokens from the app server's same-origin
   * `token` route instead of holding a refresh token, nothing is kept in `localStorage`, and sign-in codes are traded
   * by the server, never here. `true` for the routes at `/auth/session`, or the path the server's `session.base` names.
   * @default false
   */
  readonly serverSession?: boolean | string;
  /** For tests: Web Locks, or null for none. */
  readonly locks?: LockManagerLike | null;
  /** For tests: how tabs talk, or null for not at all. */
  readonly tabChannel?: ((name: string) => ChannelLike) | null;
}

export type BridgeEvents = SessionEvents & {
  /** A Live notice: something changed, fetch it again if it is on screen. */
  notice: LiveNotice;
  /** The client started: the issuer's metadata is read and any stored session restored. Fires once. */
  ready: { readonly issuer: string };
  /** The workspace was locked for payment or unlocked, or what the gate says about billing changed: see `gateState()`. */
  'gate-changed': BillingGateState;
};

/** Notices after which the quotas a screen shows are read again (the notices carry no numbers); a gap in Live's notices too. */
/** Notices after which the lock for payment is read again. */
const GATE_NOTICES = new Set(['billing.access_changed', MANY_CHANGED]);

const QUOTA_NOTICES = new Set(['billing.quota_updated', 'billing.access_changed', MANY_CHANGED]);

/** Notices after which flag results may differ. */
const FLAG_NOTICES = new Set(['flags.revision_changed', 'accounts.member_updated', 'accounts.workspace_updated', MANY_CHANGED]);

type AsyncFn = (...args: never[]) => Promise<unknown>;

/**
 * Every function of `api`, waiting for the client to start first, so calls
 * made early wait instead of failing. A client that could not start tries
 * again at once, and the call fails with the reason if it still cannot.
 */
function afterReady<T extends object>(api: T, started: () => Promise<void>): T {
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(api)) {
    if (typeof value === 'function') {
      wrapped[name] = async (...args: never[]) => {
        await started();
        return (value as AsyncFn)(...args);
      };
    } else if (value !== null && typeof value === 'object') {
      wrapped[name] = afterReady(value as object, started);
    } else {
      wrapped[name] = value;
    }
  }
  return wrapped as T;
}

/**
 * Makes the Bridge client for one issuer. Make one per page (or per app),
 * and share it.
 *
 * ```ts
 * const bridge = createBridge({ issuer: 'https://…' });
 * await bridge.ready;
 * const step = await bridge.signIn.start({ email, password });
 * if (!step.done && step.next === 'workspace') await step.choose(step.workspaces[0].id);
 * if (bridge.flags.enabled('reports')) showReports();
 * ```
 */
export function createBridge(options: BridgeOptions) {
  if (typeof options?.issuer !== 'string' || options.issuer === '') throw new BridgeError('misconfigured', 'createBridge needs the issuer: the address from the app\'s settings in Bridge.');
  const issuer = options.issuer;
  // Every request to Bridge that carries a credential names the packages this client runs (Bridge-Client).
  const fetchFn = withTimeout(withClientHeader(options.fetch ?? platformFetch(), clientHeaderValue(options.packages), issuerOrigin(issuer)), options.timeoutMs);
  const storage = options.storage ?? defaultStorage();
  const events = new Emitter<BridgeEvents>();
  const discovery = new Discovery(issuer, fetchFn, options.discovery);
  const endpoints = (): Endpoints => {
    const found = discovery.current();
    if (found === null) throw new BridgeError('unavailable', "The issuer's metadata has not been read yet.", { status: 503 });
    return found;
  };
  const tokenOrigins = (options.tokenOrigins ?? []).map((origin) => {
    const secure = secureUrl(origin, 'https:');
    const normalised = secure === null ? null : originOf(secure);
    if (normalised === null) throw new BridgeError('misconfigured', `tokenOrigins must be https origins (http only on localhost); got "${origin}".`);
    return normalised;
  });
  const onError = (error: unknown) => events.emit('error', error);
  // A 402 for a workspace locked for payment, caught anywhere the SDK or `bridge.fetch` sees one, shows the lock at once.
  const watchedFetch = withTimeout(watchLock(fetchFn, (status) => gate.markLocked(status)), options.timeoutMs);

  const serverSession = options.serverSession === true ? '/auth/session' : typeof options.serverSession === 'string' ? options.serverSession : null;
  if (serverSession !== null && !/^\/[A-Za-z0-9._~\-/]*[A-Za-z0-9._~-]$/.test(serverSession)) {
    throw new BridgeError('misconfigured', `serverSession is true, or the path of the server's session routes such as /auth/session; got ${JSON.stringify(options.serverSession)}.`);
  }
  const session = new Session({
    issuer,
    endpoints,
    fetch: fetchFn,
    storage,
    serverSession,
    ...(options.autoRefresh === undefined ? {} : { autoRefresh: options.autoRefresh }),
    ...(options.otherTabWorkspace === undefined ? {} : { otherTabWorkspace: options.otherTabWorkspace }),
    ...(options.locks === undefined ? {} : { locks: options.locks }),
    ...(options.tabChannel === undefined ? {} : { channel: options.tabChannel }),
  });
  const hintsTimeoutMs = options.hintsTimeoutMs;
  if (hintsTimeoutMs !== undefined && !(Number.isFinite(hintsTimeoutMs) && hintsTimeoutMs > 0)) throw new BridgeError('misconfigured', `hintsTimeoutMs is a number of milliseconds above 0; got ${String(hintsTimeoutMs)}.`);
  const hints = options.hints;
  if (hints !== undefined && typeof hints !== 'function' && (typeof hints !== 'object' || hints === null || Array.isArray(hints))) throw new BridgeError('misconfigured', 'hints is an object of hint values, or a function ({ workspace }) => hints.');
  const flags = new Flags({ issuer, endpoints, fetch: watchedFetch, storage, session, onError, ...(hints === undefined ? {} : { hints }), ...(hintsTimeoutMs === undefined ? {} : { hintsTimeoutMs }) });
  const live = new Live({ endpoints, fetch: fetchFn, session, onError }, options.live === false ? { enabled: false } : (options.live ?? {}));
  const language = typeof options.language === 'function' ? options.language : () => options.language as string | undefined;
  const flows = createSignIn({ issuer, endpoints, fetch: fetchFn, signUpStorage: options.signUpStorage ?? storage, session, ceremonies: options.webauthn ?? browserCeremonies(), language, ...(options.linkAddress === undefined ? {} : { linkAddress: options.linkAddress }) });
  const recheck = createRecheck({ issuer, endpoints, fetch: fetchFn, signUpStorage: options.signUpStorage ?? storage, session, ceremonies: options.webauthn ?? browserCeremonies(), language, ...(options.linkAddress === undefined ? {} : { linkAddress: options.linkAddress }) });
  const emailChange = createEmailChange({ endpoints, fetch: fetchFn, session, ...(options.linkAddress === undefined ? {} : { linkAddress: options.linkAddress }) });
  const security = createSecurity({ issuer, endpoints, fetch: fetchFn, session, signUpStorage: options.signUpStorage ?? storage });
  const hosted = createHosted({ issuer, endpoints, fetch: fetchFn, storage: options.signUpStorage ?? storage, session });
  const deviceSignIn = createDeviceSignIn({ endpoints, fetch: fetchFn, session });
  const defaultNavigate = (to: string): void => {
    if (typeof location !== 'undefined' && typeof location.assign === 'function') location.assign(to);
  };
  const logout = createLogout({
    signOut: () => session.signOut(),
    pageOrigin: () => (typeof location !== 'undefined' && typeof location.origin === 'string' && location.origin !== 'null' ? location.origin : null),
    appOrigins: options.appOrigins ?? [],
    signedOutPage: options.signedOutPage ?? '/auth/login',
    // Where to go, from Bridge: the sign-in options' `signOut`, read when signing out. A Bridge that names no
    // `signOut` but says the app's users sign in on its hosted page sends them to where that page says they land.
    settings: async () => {
      const answer = await flows.signIn.options();
      if (answer.signOut !== undefined) return answer.signOut;
      const place = signInPlaceOf(answer);
      return place?.location === 'hosted' && place.signedOutUrl !== null ? { page: place.signedOutUrl, origins: [] } : undefined;
    },
    navigate: options.navigate === undefined ? defaultNavigate : options.navigate,
  });
  const accounts = createAccounts({ endpoints, fetch: watchedFetch, session, renewed: () => void gate.refresh() });
  const billingReturn = options.billingReturn;
  const billing = createBilling({ endpoints, fetch: watchedFetch, session, renewed: () => void gate.refresh(), ...(billingReturn === undefined ? {} : { returnUrl: typeof billingReturn === 'function' ? billingReturn : () => billingReturn }), changed: () => {
    void flags.load();
    void gate.refresh();
  } });
  const gate: BillingGate = new BillingGate({ state: () => billing.gate(), session, onError });
  gate.subscribe((state) => events.emit('gate-changed', state));
  const quotas = new QuotaStore({ endpoints, fetch: watchedFetch, session, onError });
  const quotaEvents = new QuotaEvents(quotas, () => {
    const now = session.state.get();
    return now.status === 'signed-in' ? (now.workspace?.id ?? '') : '';
  });
  const entitlements = createEntitlements(flags);

  let started = false;
  // While the start restores the stored session: the start loads the flags right after, so a load for the restore would
  // be a second request on every page that opens signed in.
  let restoring = false;
  const whoChanged = () => {
    quotas.reset();
    gate.reset();
    flags.reset();
    if (!(restoring && options.loadFlags !== false)) void flags.load();
    if (started) void live.start();
  };
  for (const name of ['signed-in', 'signed-out', 'workspace-changed', 'session-stale', 'token-refreshed', 'error'] as const) {
    session.events.on(name, (value) => events.emit(name, value as never));
  }
  session.events.on('signed-in', whoChanged);
  session.events.on('signed-out', whoChanged);
  session.events.on('workspace-changed', whoChanged);
  live.on('*', (notice) => {
    events.emit('notice', notice);
    // What the workspace may do changed (its plan): the results follow once Bridge's copy of it does, a moment later.
    // Usage changing (`billing.quota_updated`) moves numbers, not what the plan allows: only the quotas are read again.
    // A quota_updated notice also tells the handlers registered with `handle` which metrics changed.
    if (notice.type === 'billing.quota_updated') void quotaEvents.noticed();
    else if (QUOTA_NOTICES.has(notice.type)) void quotas.refresh();
    if (GATE_NOTICES.has(notice.type)) void gate.refresh();
    if (notice.type.startsWith('billing.') && notice.type !== 'billing.quota_updated') void flags.reloadAfterChange();
    else if (FLAG_NOTICES.has(notice.type)) void flags.load();
    // This session was ended elsewhere: find out now rather than at the next refresh.
    if (notice.type === 'identity.signed_out') void session.refresh({ force: true }).catch(() => undefined);
  });

  // Starting: read the metadata, restore the session, load flags, connect Live. A failed start is tried again, waiting
  // longer each time, so a page opened while Bridge was briefly unreachable recovers without a reload.
  let starting: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  function start(now: boolean): Promise<void> {
    if (started) return Promise.resolve();
    starting ??= (async () => {
      await discovery.get({ now });
      restoring = true;
      try {
        await session.restore();
      } finally {
        restoring = false;
      }
      if (options.loadFlags !== false) await flags.load();
      started = true;
      events.emit('ready', { issuer });
      void quotas.refresh();
      // The restore's sign-in may have started this read already: one read per page load.
      void gate.refreshUnlessRead();
      void live.start();
    })().finally(() => {
      starting = null;
    });
    return starting;
  }
  function retryLater(error: unknown): void {
    onError(error);
    if (destroyed || started || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      start(false).catch(retryLater);
    }, Math.max(1000, discovery.retryInMs()));
  }
  const ready = start(true);
  // A failed first start is reported through `ready` and `error`, and tried again; never an unhandled rejection.
  ready.catch(retryLater);
  const ensureStarted = () => start(true);

  /** Whether `bridge.fetch` may send the person's token to this address. */
  function mayCarryToken(url: string): boolean {
    const page = typeof location !== 'undefined' && typeof location.href === 'string' ? location : null;
    const origin = originOf(url, page?.href);
    if (origin === null) return false;
    if (page !== null && origin === page.origin) return true;
    if (tokenOrigins.includes(origin)) return true;
    const known = discovery.current()?.metadata.endpoints ?? {};
    return Object.values(known).some((endpoint) => endpoint !== undefined && originOf(endpoint) === origin);
  }

  /**
   * `fetch` for the Child App's own API: adds the person's access token, and
   * after a 401 refreshes once and tries again. A request body that is a
   * stream cannot be sent twice, so it is not retried. The token goes only to
   * the page's own origin, Bridge's endpoints and `tokenOrigins`; any other
   * address is refused before anything is sent.
   */
  async function bridgeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    await ensureStarted();
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!mayCarryToken(target)) {
      throw new BridgeError('misconfigured', `bridge.fetch sends the person's token only to this page's origin, Bridge's endpoints and \`tokenOrigins\`; ${originOf(target) ?? target} is none of them.`);
    }
    const withToken = (token: string): RequestInit => {
      const headers = new Headers(init.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined));
      headers.set('Authorization', `Bearer ${token}`);
      return { ...init, headers };
    };
    const retryable = !(typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream);
    const again = typeof Request !== 'undefined' && input instanceof Request && retryable ? input.clone() : input;
    const first = await watchedFetch(input, withToken(await session.accessToken()));
    if (first.status !== 401 || !retryable) return first;
    // Locking a workspace for payment, or lifting the lock, takes back everyone's tokens: renew silently and try once more.
    // A session that cannot be renewed has ended, as any sign-out does.
    try {
      await session.refresh({ force: true });
    } catch {
      return first;
    }
    const second = await watchedFetch(again, withToken(await session.accessToken()));
    // The lock may have changed meanwhile: read it again, so the page shows the lockscreen, or goes back to normal.
    void gate.refresh();
    return second;
  }

  return {
    issuer,
    /**
     * Resolves once the issuer's metadata is read and any stored session is
     * restored. If the first try fails, it rejects with the reason and the
     * client keeps trying in the background (`ready` fires when it starts);
     * calls made meanwhile try again at once.
     */
    ready,
    /** Who is signed in. */
    session: session.state as Readable<SessionState>,
    /** What the issuer published. Available once `ready` resolves. */
    metadata: (): IssuerMetadata => endpoints().metadata,
    ...afterReady(
      {
        signIn: flows.signIn,
        signUp: flows.signUp,
        magicLink: flows.magicLink,
        /** Codes by email, on an app set to codes: `emailCode.request(email)`, then the step's `verify(code)`. */
        emailCode: flows.emailCode,
        /** Two-step verification, for the signed-in person's Security settings. */
        security,
        social: flows.social,
        /** Company login: "Sign in with SSO" by work email, and the company's answer finished here. */
        companyLogin: flows.companyLogin,
        passkeys: flows.passkeys,
        password: flows.password,
        invites: flows.invites,
        /** What an email link is, without using it: see `links.preview`. */
        links: flows.links,
        /** Another app's sign-in request, for Bridge's hosted page: see `request.use`. */
        request: flows.request,
        /** Hosted mode: sign in on the page Bridge hosts for the app, and come back signed in. */
        hosted,
        /** Confirming it is you, for an action that wants a recent sign-in, without signing out. */
        recheck,
        /**
         * Sign-in on a device without a keyboard, such as a TV: `start({ name })` on the device gives the code,
         * the address and `wait()`; `open(code)` on the app's own page lets the signed-in person approve it.
         */
        deviceSignIn,
        /** Changing the sign-in address: confirmed in the current inbox, then the new one (see `EmailChange`). */
        emailChange,
        workspaces: {
          ...accounts.workspaces,
          /** Removes the person's own user from the workspace they are signed in to, then signs out here and in every tab: their access there ended at Bridge already. */
          leave: async (workspaceId: string) => {
            const answer = await accounts.workspaces.leave(workspaceId);
            await session.signOut();
            return answer;
          },
        },
        me: {
          ...accounts.me,
          /** Deletes the person's own account, then signs out here and in every tab: the session ended at Bridge already. */
          delete: async () => {
            const answer = await accounts.me.delete();
            await session.signOut();
            return answer;
          },
        },
        team: {
          ...accounts.team,
          workspace: {
            ...accounts.team.workspace,
            /**
             * Restores the workspace while it waits to be deleted, then renews the session and the flags at once: Bridge
             * refuses the tokens that said it waits, and the next one says it is active, so writes work again without signing out.
             */
            restore: async () => {
              const restored = await accounts.team.workspace.restore();
              await session.refresh({ force: true });
              // Bridge's flags say what the person may change: read again for the active workspace, not the waiting one.
              if (options.loadFlags !== false) await flags.load();
              return restored;
            },
          },
        },
        /** What happened in the person's workspace (their own activity, unless their role reads the workspace's audit log). */
        activity: accounts.activity,
        sessions: accounts.sessions,
        /** Agents asking the person to approve an action: the person's list, and their answer. */
        approvals: accounts.approvals,
        billing,
        /** Signs out here, in every tab, and at Bridge. Stays where it is: see `logout` to choose where the person goes. */
        signOut: () => session.signOut(),
        /**
         * Signs out, then stays (`{ silent: true }`), goes where you chose (`{ redirectTo }`, only an address of the
         * app's own), or goes to the app's own sign-in page. Everything listening hears `signed-out`, and the session
         * ends at Bridge, so a copied token stops working.
         */
        logout: logout,
        /** The person's access token, for calling the Child App's own API by hand. Prefer `fetch`. */
        token: () => session.accessToken(),
      },
      ensureStarted,
    ),
    flags,
    /**
     * Plan features as the flags `bridge:billing.entitlement.<key>`: `can(key)`
     * is whether the workspace's plan includes the feature (off until Bridge
     * says on), `all()` every one Bridge gave a result for.
     */
    entitlements,
    /** The plan limits a screen shows, one snapshot per metric: see `QuotaStore`. */
    quotas,
    /**
     * A metric's quota snapshot: what is used, the limit, the policy and the
     * warning level. The first call for a metric starts reading it and
     * returns undefined; `quotas.subscribe` tells when it arrives, and it is
     * read again when Bridge says usage or the plan changed.
     */
    quota: (metric: string): QuotaSnapshot | undefined => quotas.ensureHydrated(metric),
    /**
     * True when the workspace is locked for payment (it can be read, not
     * changed); false until that is known. For disabling write actions early.
     */
    isLocked: (): boolean => gate.isLocked(),
    /** The lock with its severity and notice state, for a custom lock screen. `on('gate-changed')` tells when it changes. */
    gateState: (): BillingGateState => gate.gateState(),
    /** Throws a `BillingLockedError` when the workspace is locked for payment. */
    assertNotLocked: (): void => gate.assertNotLocked(),
    /**
     * Runs `handlers['quota.updated']` when a metric's numbers changed, with
     * the numbers read again (Bridge's notice carries none). Returns how to
     * remove the handlers.
     */
    handle: (handlers: BillingEventHandlers): (() => void) => quotaEvents.handle(handlers),
    live: {
      status: live.status as Readable<LiveStatus>,
      on: (type: string, listener: (notice: LiveNotice) => void) => live.on(type, listener),
    },
    fetch: bridgeFetch,
    on<K extends keyof BridgeEvents & string>(name: K, listener: (value: BridgeEvents[K]) => void): () => void {
      return events.on(name, listener);
    },
    /** Stops timers, Live and tab messages. */
    destroy(): void {
      destroyed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      live.stop();
      session.destroy();
      events.clear();
    },
  };
}

export type Bridge = ReturnType<typeof createBridge>;

/** The issuer's origin, where `Bridge-Client` goes; an issuer that is not a URL names none (and fails at discovery). */
function issuerOrigin(issuer: string): string {
  try {
    return new URL(issuer).origin;
  } catch {
    return '';
  }
}
