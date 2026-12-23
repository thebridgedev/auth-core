import type { Endpoints } from './core/discovery.js';
import { BridgeError, isBridgeError } from './core/errors.js';
import { call, type Fetch } from './core/http.js';
import { ROUTES } from './core/routes.js';
import { readJson, storageKey, type BridgeStorage } from './core/storage.js';
import { Emitter, Store, readJwtPayload, type Readable } from './core/util.js';

/**
 * The session: who is signed in on this device, and the tokens that prove it.
 *
 * - The access token lives in memory only, for its five minutes.
 * - The refresh token and the ID token are kept in storage, so a reload stays
 *   signed in. Bridge replaces the refresh token on every use; an old one
 *   used again after a short grace ends the session, because that means it
 *   was copied.
 * - Tabs share one session. Only one tab refreshes at a time (Web Locks), and
 *   it hands the new access token to the others (BroadcastChannel), so two
 *   tabs never spend the same refresh token.
 * - A failed refresh says why: `signed-out` when the session ended, and
 *   `network` or `unavailable` when Bridge could not be reached, which keeps
 *   the session and tries again.
 */

export interface SessionUser {
  readonly id: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
}

export interface SessionWorkspace {
  readonly id: string;
  /** The workspace's standing, such as `active` or `suspended`. A workspace that is not active can only read. */
  readonly standing: string | null;
  /**
   * The signed-in person's role in this workspace, as the access token says (its `role` claim), or null when it names
   * none. For display and the app's own choices: every gate is best made a feature flag. On the page it is never a
   * security check: your server must check again (with a flag or the server Actor's privileges). It is read again at
   * every renewal and workspace switch, so a change made in Bridge shows here at the next renewal (minutes), not at once.
   */
  readonly role: string | null;
  /**
   * The signed-in person's privileges in this workspace, as the access token lists them (its `privileges` claim);
   * empty when it lists none. The same rules as `role`: for display and the app's own choices, never a security check
   * on the page, and changed at the next renewal.
   */
  readonly privileges: readonly string[];
}

/** Why the session is signed out. */
export type SignedOutReason =
  /** Nobody has signed in on this device. */
  | 'never-signed-in'
  /** The person signed out, here or in another tab. */
  | 'signed-out'
  /** Bridge ended the session: it expired, was ended from another device, or its password was reset. */
  | 'session-ended'
  /**
   * Bridge refused to renew the session: the person was removed from the
   * workspace or suspended. Ask them to sign in again; they can pick another
   * workspace then.
   */
  | 'access-removed'
  /**
   * Bridge refused to renew the session because the workspace now asks for a
   * second step this session did not give (the app or the workspace turned the
   * requirement on). Ask them to sign in again: the sign-in asks for the second
   * step, or to set one up.
   */
  | 'second-step-required';

export type SessionState =
  | { readonly status: 'loading' }
  | { readonly status: 'signed-out'; readonly reason: SignedOutReason }
  | { readonly status: 'signed-in'; readonly user: SessionUser; readonly workspace: SessionWorkspace | null };

export type SignedInState = Extract<SessionState, { status: 'signed-in' }>;

export interface SessionEvents {
  [name: string]: unknown;
  'signed-in': SignedInState;
  'signed-out': { readonly reason: SignedOutReason };
  'workspace-changed': { readonly workspace: SessionWorkspace | null };
  /** Another tab moved this session to another workspace, and this tab was told not to follow (`otherTabWorkspace: 'stale'`). */
  'session-stale': { readonly workspace: string | null };
  'token-refreshed': { readonly expiresAt: number };
  error: unknown;
}

/** The token endpoint's answer. */
export interface TokenAnswer {
  readonly access_token: string;
  readonly token_type?: string;
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly id_token?: string;
  readonly workspace?: string;
}

/** The parts of Web Locks the session uses. */
export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/** The parts of BroadcastChannel the session uses. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface SessionOptions {
  readonly issuer: string;
  readonly endpoints: () => Endpoints;
  readonly fetch: Fetch;
  readonly storage: BridgeStorage;
  /** Refresh shortly before the access token expires, while the page is visible. @default true in a browser */
  readonly autoRefresh?: boolean;
  /** When another tab switches workspace: follow it, or raise `session-stale` and stay. @default 'follow' */
  readonly otherTabWorkspace?: 'follow' | 'stale';
  /** Web Locks. @default navigator.locks when there is one */
  readonly locks?: LockManagerLike | null;
  /** Makes the channel tabs talk on. @default BroadcastChannel when there is one */
  readonly channel?: ((name: string) => ChannelLike) | null;
  readonly now?: () => number;
  /**
   * Server session mode: the path of the app server's session routes (`/auth/session`). The access token comes from
   * the app server's `token` route; no refresh token is held here, nothing is stored, and codes are never traded here.
   * Null or absent: the browser holds the session itself.
   */
  readonly serverSession?: string | null;
}

/** What the app server's `token` and `workspace` routes answer. */
interface ServerTokenAnswer {
  readonly access_token: string;
  readonly expires_in: number;
  readonly workspace: string | null;
}

interface Stored {
  readonly refreshToken: string;
  readonly idToken: string | null;
  readonly workspace: SessionWorkspace | null;
}

interface Access {
  readonly token: string;
  readonly expiresAt: number;
}

type TabMessage =
  | { readonly type: 'tokens'; readonly access: Access; readonly idToken: string | null; readonly workspace: SessionWorkspace | null }
  | { readonly type: 'signed-out'; readonly reason: SignedOutReason };

/** Refresh when less than this is left. */
const REFRESH_MARGIN_MS = 60_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** How long a call to the app's own session route may take. */
const SERVER_TIMEOUT_MS = 10_000;

function signedOut(message = 'Nobody is signed in.'): BridgeError {
  return new BridgeError('signed-out', message, { status: 401 });
}

function defaultLocks(): LockManagerLike | null {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return locks !== undefined && typeof locks.request === 'function' ? locks : null;
}

function defaultChannel(): ((name: string) => ChannelLike) | null {
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => ChannelLike }).BroadcastChannel;
  return Channel === undefined ? null : (name) => new Channel(name);
}

function isTokenAnswer(value: unknown): value is TokenAnswer {
  const answer = value as Partial<TokenAnswer> | null;
  return typeof answer?.access_token === 'string' && typeof answer.expires_in === 'number';
}

function userFrom(idToken: string | null, accessToken: string): SessionUser | null {
  const claims = readJwtPayload(idToken) ?? readJwtPayload(accessToken);
  if (claims === null || typeof claims['sub'] !== 'string') return null;
  return {
    id: claims['sub'],
    email: typeof claims['email'] === 'string' ? claims['email'] : null,
    emailVerified: claims['email_verified'] === true,
  };
}

/** A privilege list as a token claim holds it: only its strings, frozen. Anything that is not a list is none. */
function privilegesOf(value: unknown): readonly string[] {
  return Object.freeze(Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []);
}

function roleOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Read from the ACCESS token, never the id token: it is the one renewed with every refresh and workspace switch. */
function workspaceFrom(answer: TokenAnswer): SessionWorkspace | null {
  const claims = readJwtPayload(answer.access_token);
  const id = answer.workspace ?? (typeof claims?.['tid'] === 'string' ? claims['tid'] : null);
  if (id === null) return null;
  return {
    id,
    standing: typeof claims?.['wst'] === 'string' ? claims['wst'] : null,
    role: roleOf(claims?.['role']),
    privileges: privilegesOf(claims?.['privileges']),
  };
}

/**
 * A workspace kept in storage or sent by another tab, in today's shape: one stored by an older version of this
 * package has no `role` or `privileges`, and reads as none until the next renewal.
 */
function workspaceKept(value: unknown): SessionWorkspace | null {
  const kept = value as Partial<Record<keyof SessionWorkspace, unknown>> | null | undefined;
  if (kept === null || kept === undefined || typeof kept !== 'object' || typeof kept.id !== 'string') return null;
  return {
    id: kept.id,
    standing: typeof kept.standing === 'string' ? kept.standing : null,
    role: roleOf(kept.role),
    privileges: privilegesOf(kept.privileges),
  };
}

export class Session {
  readonly events = new Emitter<SessionEvents>();
  private readonly store = new Store<SessionState>({ status: 'loading' });
  private readonly key: string;
  private readonly lockName: string;
  private readonly now: () => number;
  private readonly locks: LockManagerLike | null;
  private readonly channel: ChannelLike | null;
  private access: Access | null = null;
  /** The sign-in session the tokens belong to (`sid`), for code that keeps things per session. */
  private sid: string | null = null;
  private generation = 0;
  /**
   * Counts the times the session ended here. An answer to a refresh or a
   * code exchange started before the latest end is never adopted, so a
   * sign-out always wins over a refresh in flight.
   */
  private endings = 0;
  private signingOut = false;
  private inflight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = RETRY_MIN_MS;
  private restoring: Promise<void> | null = null;
  private destroyed = false;
  private readonly onVisible = () => {
    if (this.isVisible() && this.store.get().status === 'signed-in' && !this.accessFresh()) void this.refreshInBackground();
  };
  private readonly onStorage = (event: { key: string | null; newValue: string | null }) => {
    if (event.key === this.key && event.newValue === null && this.store.get().status === 'signed-in') this.endLocally('signed-out', false);
  };

  constructor(private readonly options: SessionOptions) {
    this.key = storageKey(options.issuer, 'session');
    this.lockName = storageKey(options.issuer, 'refresh');
    this.now = options.now ?? Date.now;
    this.locks = options.locks === undefined ? defaultLocks() : options.locks;
    const makeChannel = options.channel === undefined ? defaultChannel() : options.channel;
    this.channel = makeChannel === null ? null : makeChannel(storageKey(options.issuer, 'tabs'));
    if (this.channel !== null) this.channel.onmessage = (event) => this.fromOtherTab(event.data as TabMessage);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      if (this.channel === null) window.addEventListener('storage', this.onStorage as unknown as EventListener);
      if (this.autoRefresh && typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible);
    }
  }

  /** The session now, to read and watch. */
  get state(): Readable<SessionState> {
    return this.store;
  }

  private get autoRefresh(): boolean {
    return this.options.autoRefresh ?? (typeof document !== 'undefined');
  }

  /** Loads the stored session and gets a fresh access token for it. */
  restore(): Promise<void> {
    this.restoring ??= this.doRestore();
    return this.restoring;
  }

  private get serverBase(): string | null {
    return this.options.serverSession ?? null;
  }

  private async doRestore(): Promise<void> {
    if (this.serverBase !== null) return this.restoreFromServer();
    const stored = await this.read();
    if (stored === null) {
      this.store.set({ status: 'signed-out', reason: 'never-signed-in' });
      return;
    }
    try {
      await this.refresh();
    } catch (error) {
      if (isBridgeError(error, 'signed-out')) return;
      // Bridge could not be reached: stay signed in on what is stored, and try again.
      const user = userFrom(stored.idToken, '');
      if (user === null) {
        this.endLocally('session-ended', false);
        return;
      }
      this.store.set({ status: 'signed-in', user, workspace: workspaceKept(stored.workspace) });
      this.events.emit('error', error);
      this.scheduleRetry();
    }
  }

  /** A valid access token, refreshed first when it is close to expiring. Throws `signed-out` when there is no session. */
  async accessToken(): Promise<string> {
    if (this.store.get().status === 'loading') await this.restore();
    if (this.store.get().status === 'signed-out') throw signedOut();
    if (this.accessFresh()) return (this.access as Access).token;
    await this.refresh();
    if (this.access === null) throw signedOut();
    return this.access.token;
  }

  /** The sign-in session the current tokens belong to, or null. Changes when someone signs in again. */
  sessionId(): string | null {
    return this.store.get().status === 'signed-in' ? this.sid : null;
  }

  /** The access token if one is held, without refreshing. */
  currentAccessToken(): string | null {
    return this.access !== null && this.access.expiresAt > this.now() ? this.access.token : null;
  }

  /**
   * Gets new tokens with the refresh token. With `workspace`, the new tokens
   * are for that workspace: this is how a person switches. With `force`, it
   * refreshes even when the access token is still fresh (after a 401).
   */
  refresh(options: { readonly workspace?: string; readonly force?: boolean } = {}): Promise<void> {
    if (this.signingOut) return Promise.reject(signedOut('Signing out.'));
    if (options.workspace === undefined && this.inflight !== null) return this.inflight;
    const seen = this.generation;
    const run = this.withLock(() => this.refreshLocked(options, seen));
    if (options.workspace !== undefined) return run;
    this.inflight = run.finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async refreshLocked(options: { readonly workspace?: string; readonly force?: boolean }, seen: number): Promise<void> {
    // Another tab refreshed while this one waited for the lock, and handed over its access token.
    if (options.workspace === undefined && !options.force && this.generation !== seen && this.accessFresh()) return;
    if (this.signingOut) throw signedOut('Signing out.');
    if (this.serverBase !== null) return this.refreshFromServer(options);
    const endings = this.endings;
    const stored = await this.read();
    if (stored === null) {
      this.endLocally(this.store.get().status === 'signed-in' ? 'signed-out' : 'never-signed-in', false);
      throw signedOut();
    }
    const grant = (refreshToken: string) =>
      this.tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken, ...(options.workspace === undefined ? {} : { workspace: options.workspace }) });
    let answer: TokenAnswer;
    try {
      answer = await grant(stored.refreshToken);
    } catch (error) {
      if ((isBridgeError(error, 'forbidden') || isBridgeError(error, 'suspended') || isBridgeError(error, 'unsupported-step')) && options.workspace === undefined) {
        // The person may no longer enter this workspace (removed, suspended across the app, or it now asks for a step this SDK lacks):
        // renewing will never work, so end the session cleanly instead of retrying.
        await this.revokeQuietly(stored.refreshToken);
        // Said as what it is when the missing step is the second step, so the sign-in page asks for it, not "access changed".
        this.endLocally(isBridgeError(error, 'unsupported-step') && error.step === 'second_step' ? 'second-step-required' : 'access-removed', true);
        throw new BridgeError('signed-out', 'Bridge refused to renew the session: access was removed.', { status: 403, code: error.code });
      }
      if (!isBridgeError(error, 'signed-out')) throw error;
      // Without Web Locks another tab may have spent this refresh token a moment ago: try the one it stored.
      const again = await this.read();
      if (again === null || again.refreshToken === stored.refreshToken) {
        this.endLocally('session-ended', true);
        throw error;
      }
      try {
        answer = await grant(again.refreshToken);
      } catch (retryError) {
        if (isBridgeError(retryError, 'signed-out')) this.endLocally('session-ended', true);
        throw retryError;
      }
    }
    await this.adoptUnlessEnded(answer, stored.idToken, endings);
  }

  /** Trades an authorization code and its PKCE verifier for tokens: the last step of every sign-in. */
  async exchangeCode(code: string, verifier: string, redirectUri?: string): Promise<void> {
    this.refuseInServerMode();
    const endings = this.endings;
    // A code made for a registered return is traded only with that same return (RFC 6749, 4.1.3).
    const answer = await this.tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier, ...(redirectUri === undefined ? {} : { redirect_uri: redirectUri }) });
    await this.adoptUnlessEnded(answer, null, endings);
  }

  /**
   * Trades an approved short code's device code for tokens (RFC 8628, 3.4): a device's sign-in. Refused with
   * Bridge's OAuth code (`authorization_pending`, `slow_down`, `access_denied`, `expired_token`) while it is not approved.
   */
  async exchangeDeviceCode(deviceCode: string): Promise<void> {
    this.refuseInServerMode();
    const endings = this.endings;
    const answer = await this.tokenCall({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode });
    await this.adoptUnlessEnded(answer, null, endings);
  }

  /** Adopts new tokens, unless the session ended since they were asked for: then they are revoked instead. */
  private async adoptUnlessEnded(answer: TokenAnswer, previousIdToken: string | null, endings: number): Promise<void> {
    if (this.endings !== endings || this.signingOut) {
      if (answer.refresh_token !== undefined) await this.revokeQuietly(answer.refresh_token);
      throw signedOut('The session ended while it was being renewed.');
    }
    await this.adopt(answer, previousIdToken);
  }

  private async revokeQuietly(refreshToken: string): Promise<void> {
    try {
      await call(this.options.fetch, this.options.endpoints().url(ROUTES.revoke), { method: 'POST', body: { token: refreshToken, token_type_hint: 'refresh_token' } });
    } catch {
      // Best effort: the session is forgotten here regardless.
    }
  }

  /**
   * Signs out: the session ends at Bridge, so its tokens are refused
   * everywhere within seconds, and this device and every tab forget it.
   * Never throws; the session is forgotten here even when Bridge cannot be
   * reached.
   */
  async signOut(): Promise<void> {
    // From here on, no refresh starts and no answer in flight is adopted.
    this.signingOut = true;
    this.endings += 1;
    if (this.serverBase !== null) {
      try {
        await this.inflight?.catch(() => undefined);
        await this.withLock(() => this.signOutAtServer());
      } finally {
        this.signingOut = false;
      }
      return;
    }
    try {
      // After any refresh this tab or another has in flight, so its new refresh token is the one revoked.
      await this.inflight?.catch(() => undefined);
      await this.withLock(async () => {
        const stored = await this.read();
        const token = this.currentAccessToken();
        let ended = false;
        if (token !== null && this.options.endpoints().offers(ROUTES.signOut)) {
          try {
            await call(this.options.fetch, this.options.endpoints().url(ROUTES.signOut), { method: 'POST', token });
            ended = true;
          } catch {
            // Revoking the refresh token below ends the session as well.
          }
        }
        if (!ended && stored !== null) await this.revokeQuietly(stored.refreshToken);
        this.endLocally('signed-out', true);
      });
    } finally {
      this.signingOut = false;
    }
  }

  // Server session mode: the app server holds the session; this page holds only a 5-minute access token.

  private refuseInServerMode(): void {
    if (this.serverBase !== null) {
      throw new BridgeError('misconfigured', "In server session mode the app's server trades the sign-in code: start the sign-in with the server's start route and sign in on its request (signIn.request.use(id)), or use Bridge's hosted page.");
    }
  }

  private serverUrl(route: string): string {
    const path = `${this.serverBase as string}/${route}`;
    const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
    return typeof origin === 'string' && origin !== 'null' ? new URL(path, origin).toString() : path;
  }

  /** A call to the app server's session route: the JSON answer, or a `BridgeError` that says why not. */
  private async serverCall<T>(route: string, body: Readonly<Record<string, unknown>> = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.options.fetch(this.serverUrl(route), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'same-origin',
        redirect: 'manual',
        signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new BridgeError('network', "The app's server could not be reached for the session.", { cause });
    }
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok && answer !== null) return answer as T;
    const code = typeof answer?.['code'] === 'string' ? answer['code'] : null;
    const message = typeof answer?.['message'] === 'string' ? answer['message'] : `The app's server answered ${String(response.status)} for the session.`;
    if (response.status === 401 && code === 'insufficient_user_authentication') throw new BridgeError('reauthenticate', message, { status: 401, code });
    if (response.status === 401) throw new BridgeError('signed-out', message, { status: 401, code });
    if (response.status === 403 && code === 'cross-site') throw new BridgeError('misconfigured', message, { status: 403, code });
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) throw new BridgeError(response.status === 403 ? 'forbidden' : 'invalid', message, { status: response.status, code });
    throw new BridgeError('unavailable', message, { status: response.status, code });
  }

  private async restoreFromServer(): Promise<void> {
    // A session the browser kept itself before server session mode is not carried over: its keys go.
    await this.options.storage.remove(this.key);
    try {
      await this.refresh();
    } catch (error) {
      if (isBridgeError(error, 'signed-out')) return;
      // The app's server could not answer: nothing is known here yet; try again.
      this.events.emit('error', error);
      this.scheduleRetry();
    }
  }

  private async refreshFromServer(options: { readonly workspace?: string }): Promise<void> {
    const endings = this.endings;
    let answer: ServerTokenAnswer;
    try {
      answer = options.workspace === undefined ? await this.serverCall<ServerTokenAnswer>('token') : await this.serverCall<ServerTokenAnswer>('workspace', { workspace: options.workspace });
    } catch (error) {
      if (isBridgeError(error, 'signed-out')) this.endLocally(this.store.get().status === 'signed-in' ? 'session-ended' : 'never-signed-in', true);
      throw error;
    }
    if (typeof answer.access_token !== 'string' || typeof answer.expires_in !== 'number') throw new BridgeError('unavailable', "The app's server gave a session answer this SDK cannot read.");
    const tokens: TokenAnswer = { access_token: answer.access_token, expires_in: answer.expires_in, ...(typeof answer.workspace === 'string' ? { workspace: answer.workspace } : {}) };
    await this.adoptUnlessEnded(tokens, null, endings);
  }

  private async signOutAtServer(): Promise<void> {
    let ended = false;
    let failure: unknown = null;
    try {
      ended = (await this.serverCall<{ ended?: unknown }>('sign-out'))['ended'] === true;
    } catch (error) {
      failure = error;
    }
    this.endLocally('signed-out', true);
    // Signed out here either way; the page is told when the session may still be open at Bridge.
    if (!ended) this.events.emit('error', new BridgeError('unavailable', 'Signed out here, but the session could not be ended at Bridge yet; the server keeps trying.', { ...(failure === null ? {} : { cause: failure }) }));
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimer();
    this.channel?.close();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', this.onStorage as unknown as EventListener);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
    }
    this.events.clear();
  }

  private async tokenCall(body: Readonly<Record<string, unknown>>): Promise<TokenAnswer> {
    const answer = await call<unknown>(this.options.fetch, this.options.endpoints().url(ROUTES.token), { method: 'POST', body });
    if (!isTokenAnswer(answer.body)) throw new BridgeError('unavailable', 'The token endpoint gave an answer this SDK cannot read.', { status: answer.status });
    return answer.body;
  }

  private async adopt(answer: TokenAnswer, previousIdToken: string | null): Promise<void> {
    const idToken = answer.id_token ?? previousIdToken;
    const user = userFrom(idToken, answer.access_token);
    if (user === null) throw new BridgeError('unavailable', 'The token endpoint gave tokens that name nobody.');
    const workspace = workspaceFrom(answer);
    if (answer.refresh_token !== undefined) {
      const record: Stored = { refreshToken: answer.refresh_token, idToken, workspace };
      await this.options.storage.set(this.key, JSON.stringify(record));
    }
    const access: Access = { token: answer.access_token, expiresAt: this.now() + answer.expires_in * 1000 };
    this.take(access, user, workspace, idToken);
    this.channel?.postMessage({ type: 'tokens', access, idToken, workspace } satisfies TabMessage);
  }

  /** Holds new tokens and says what changed. */
  private take(access: Access, user: SessionUser, workspace: SessionWorkspace | null, idToken: string | null): void {
    const before = this.store.get();
    this.access = access;
    const previousSid = this.sid;
    const sid = readJwtPayload(idToken)?.['sid'] ?? readJwtPayload(access.token)?.['sid'];
    this.sid = typeof sid === 'string' ? sid : null;
    this.generation += 1;
    this.retryMs = RETRY_MIN_MS;
    const state: SignedInState = { status: 'signed-in', user, workspace };
    this.store.set(state);
    // A new sign-in, even by the same person, is a new session: whatever was kept for the last one is dropped.
    if (before.status !== 'signed-in' || before.user.id !== user.id || previousSid !== this.sid) this.events.emit('signed-in', state);
    else if ((before.workspace?.id ?? null) !== (workspace?.id ?? null)) this.events.emit('workspace-changed', { workspace });
    this.events.emit('token-refreshed', { expiresAt: access.expiresAt });
    this.schedule();
  }

  private fromOtherTab(message: TabMessage): void {
    if (this.destroyed || message === null || typeof message !== 'object') return;
    // A tab that is signing out takes no tokens: its sign-out ends them.
    if (message.type === 'tokens' && this.signingOut) return;
    if (message.type === 'signed-out') {
      if (this.store.get().status !== 'signed-out') this.endLocally(message.reason, false);
      return;
    }
    if (message.type !== 'tokens') return;
    const user = userFrom(message.idToken, message.access.token);
    if (user === null) return;
    const before = this.store.get();
    const otherWorkspace = message.workspace?.id ?? null;
    if (before.status === 'signed-in' && before.user.id === user.id && (before.workspace?.id ?? null) !== otherWorkspace && this.options.otherTabWorkspace === 'stale') {
      // Its tokens are for another workspace: keep this tab's until the person decides.
      this.events.emit('session-stale', { workspace: otherWorkspace });
      return;
    }
    this.take(message.access, user, workspaceKept(message.workspace), message.idToken);
  }

  private endLocally(reason: SignedOutReason, tellOtherTabs: boolean): void {
    const before = this.store.get();
    this.clearTimer();
    this.access = null;
    this.sid = null;
    this.generation += 1;
    this.endings += 1;
    void this.options.storage.remove(this.key);
    this.store.set({ status: 'signed-out', reason });
    if (before.status === 'signed-in') this.events.emit('signed-out', { reason });
    if (tellOtherTabs) this.channel?.postMessage({ type: 'signed-out', reason } satisfies TabMessage);
  }

  private async read(): Promise<Stored | null> {
    const stored = await readJson<Stored>(this.options.storage, this.key);
    return stored !== null && typeof stored.refreshToken === 'string' ? stored : null;
  }

  private withLock<T>(work: () => Promise<T>): Promise<T> {
    return this.locks === null ? work() : this.locks.request(this.lockName, work);
  }

  private accessFresh(): boolean {
    return this.access !== null && this.access.expiresAt - this.now() > REFRESH_MARGIN_MS;
  }

  private isVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.autoRefresh || this.destroyed || this.access === null) return;
    const wait = Math.max(1_000, this.access.expiresAt - this.now() - REFRESH_MARGIN_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      // A hidden tab does not keep the session alive: it refreshes when it is looked at again.
      if (this.isVisible()) void this.refreshInBackground();
    }, wait);
  }

  private async refreshInBackground(): Promise<void> {
    try {
      await this.refresh();
    } catch (error) {
      if (isBridgeError(error, 'signed-out')) return;
      this.events.emit('error', error);
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    this.clearTimer();
    if (!this.autoRefresh || this.destroyed) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.isVisible()) void this.refreshInBackground();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
