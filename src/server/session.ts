/**
 * The server sign-in session (server session design, revision 2).
 *
 * For an app whose server builds pages: the app server signs the person in itself (backend-for-frontend), trades the
 * code with the PKCE verifier and its app key, and keeps the refresh token in a sealed cookie the page cannot read.
 * The page gets only 5-minute access tokens, from a same-origin route.
 *
 * - `handle(request)` answers the five session routes under `base` (`/auth/session`): `start`, `callback`, `token`,
 *   `workspace`, `sign-out`. Any other request: null.
 * - `resolve(request)` opens the session for one request: refreshes when needed, runs the access token through `check`
 *   (signature, expiry, the revocation list), and applies the cross-site rule for writes. A request that brings its own
 *   bearer or key is left alone (null): that credential always wins over the cookies.
 *
 * Two cookies, each under 4 KB, host-only, HttpOnly, Secure (except on `http://localhost`), SameSite=Lax, with the
 * first 8 hex of SHA-256 of the app id in their names: the sealed refresh token, and the access token as Bridge signed
 * it. Neither holds a copy of who the person is. Fetch and Web Crypto only, so it runs on edge runtimes.
 */
import type { Endpoints } from '../core/discovery.js';
import { BridgeError, isBridgeError } from '../core/errors.js';
import { call, type Fetch } from '../core/http.js';
import { ROUTES } from '../core/routes.js';
import { createPkce, randomToken } from '../core/util.js';
import { sanitizeReturnTo } from '../return-to.js';
import { readCredentials, type HeadersLike } from '../verifier/index.js';
import { BridgeRefusal } from './require.js';
import { appHash, MIN_SECRET_LENGTH, open, sameSecret, seal, sealKeys, type SealKey } from './session-seal.js';
import type { Actor } from './index.js';

/** Turns the server sign-in session on: `createBridgeServer({ appKey, session: { secret } })`. */
export interface ServerSessionOptions {
  /**
   * The app's own secrets that seal the cookies, separate from the app key: at least one, each at least 32 characters.
   * The first seals, every one opens, so a new secret can be put first without signing everyone out. Keep them in the
   * server's secrets. Changing the app key does not touch them, so it signs nobody out. Required.
   */
  readonly secret: string | readonly string[];
  /** Where the session routes are: `<base>/start`, `/callback`, `/token`, `/workspace`, `/sign-out`. @default '/auth/session' */
  readonly base?: string;
  /**
   * The app's public origin (`https://app.example.com`), when a proxy hides it from the request's address. Cross-site
   * checks, the sign-in return and the cookies' rules use it. @default the request's own origin
   */
  readonly origin?: string;
}

/** The session for one request, as `server.session.resolve(request)` opens it. */
export interface ResolvedSession {
  /** Who is signed in, read from the verified access token; null when the session ended or cannot be checked now. */
  readonly actor: Actor | null;
  /**
   * The `Authorization` value to put on the request before `require` and the flag reads run (`Bearer <access token>`),
   * or null. After an ended session it is still the old token, so `require` answers `revoked` as for any bearer.
   */
  readonly authorization: string | null;
  /**
   * A string array of `Set-Cookie` lines, one cookie each, to add to the response as they are (one `Set-Cookie` header
   * per line): new cookies after a renewal, or the session's cookies cleared. Empty when nothing changed.
   */
  readonly setCookie: readonly string[];
}

/** What the session needs from the server it belongs to. */
export interface SessionDeps {
  readonly issuer: string;
  readonly appKey: string;
  readonly options: ServerSessionOptions;
  readonly fetch: Fetch;
  readonly endpoints: () => Promise<Endpoints>;
  readonly check: (request: { headers: HeadersLike; method?: string }) => Promise<{ ok: true; actor: Actor } | { ok: false; error: BridgeError }>;
  readonly log?: ((message: string, details?: Record<string, unknown>) => void) | undefined;
}

export const DEFAULT_SESSION_BASE = '/auth/session';

/** Why the session will not start without its own secret, and the fix. */
export const NO_SECRET =
  `[bridge] createBridgeServer: session mode needs a secret (session.secret is missing, empty or shorter than ${String(MIN_SECRET_LENGTH)} characters), so ` +
  "the sign-in cookies could not be sealed. Pass `session: { secret: [...] }`: the app's own secrets, separate from the app key, at least one and " +
  `each at least ${String(MIN_SECRET_LENGTH)} characters (for example 32 random bytes, base64), kept in the server's secrets. The first seals and every one opens, ` +
  'so put a new one first to rotate without signing anyone out.';
/** Starts allowed per client address and minute (Q10). */
export const START_LIMIT = 10;
const START_WINDOW_MS = 60_000;
const MAX_TRACKED_ADDRESSES = 10_000;
/** The access token is renewed when it has less than this left, as the browser session does. */
const RENEW_MARGIN_S = 60;
/** The access cookie never outlives this: the page and the server use 5-minute tokens. */
const MAX_ACCESS_AGE_S = 300;
/** The absolute end of an app-key session at most (Q9), and the refresh cookie's life when Bridge does not say (G6). */
export const MAX_SESSION_AGE_S = 30 * 86_400;
const FLOW_AGE_S = 600;
/** What every browser keeps of one cookie (name, value and attributes). */
export const MAX_COOKIE_BYTES = 4096;
const MAX_FLOWS = 3;
/** When the background revoke after a failed sign-out is tried again. */
export const REVOKE_RETRY_MS: readonly number[] = [1_000, 5_000, 30_000];

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const ROUTE_NAMES = ['start', 'callback', 'token', 'workspace', 'sign-out'] as const;
type RouteName = (typeof ROUTE_NAMES)[number];

interface TokenAnswer {
  readonly access_token: string;
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly refresh_token_expires_in?: number;
}

interface Flow {
  readonly verifier: string;
  readonly state: string;
  readonly returnTo: string;
  readonly at: number;
}

/** The site a request is on: its origin, and the cookies' names and attributes there. */
interface Site {
  readonly origin: string;
  readonly secure: boolean;
  readonly names: { readonly refresh: string; readonly access: string; readonly flowPrefix: string };
}

function headerOf(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const key = Object.keys(record).find((each) => each.toLowerCase() === name);
  const value = key === undefined ? undefined : record[key];
  return Array.isArray(value) ? value.join(name === 'cookie' ? '; ' : ', ') : (value as string | undefined);
}

/** The request's cookies, by name. A name sent twice keeps its first value, as browsers send the most specific first. */
function cookiesOf(headers: HeadersLike): Map<string, string> {
  const found = new Map<string, string>();
  for (const part of (headerOf(headers, 'cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name !== '' && !found.has(name)) found.set(name, value);
  }
  return found;
}

function cookieLine(site: Site, name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${String(Math.max(0, Math.floor(maxAge)))}; HttpOnly; SameSite=Lax${site.secure ? '; Secure' : ''}`;
}

function isTokenAnswer(value: unknown): value is TokenAnswer {
  if (value === null || typeof value !== 'object') return false;
  const answer = value as Record<string, unknown>;
  return typeof answer['access_token'] === 'string' && answer['access_token'] !== '' && typeof answer['expires_in'] === 'number' && (answer['refresh_token'] === undefined || typeof answer['refresh_token'] === 'string');
}

/** A JWT's payload, unverified: only to see when a token expires. */
function payloadOf(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (part === undefined) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4));
    const bytes = Uint8Array.from(json, (char) => char.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function secondsLeft(token: string, now: number): number {
  const exp = payloadOf(token)?.['exp'];
  return typeof exp === 'number' ? exp - now / 1000 : -1;
}

function refusal(status: number, code: string, message: string, headers: Record<string, string> = {}): BridgeRefusal {
  const error = status === 403 ? 'Forbidden' : status === 429 ? 'Too Many Requests' : status === 400 ? 'Bad Request' : status === 401 ? 'Unauthorized' : status === 405 ? 'Method Not Allowed' : status === 503 ? 'Service Unavailable' : 'Internal Server Error';
  return new BridgeRefusal(status, { statusCode: status, error, code, message }, headers);
}

const crossSite = () => refusal(403, 'cross-site', 'This request came from another site: the session is used only by pages of the app itself.');
const unavailable = (message: string) => refusal(503, 'unavailable', message, { 'Retry-After': '5' });

/** The answer to give, with the session's cookies and `no-store`. */
function answer(status: number, body: unknown, setCookie: readonly string[], extra: Record<string, string> = {}): Response {
  const headers = new Headers({ 'cache-control': 'no-store', ...extra });
  if (body !== null) headers.set('content-type', 'application/json');
  for (const line of setCookie) headers.append('set-cookie', line);
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
}

function refused(error: BridgeRefusal, setCookie: readonly string[] = [], extra: Record<string, string> = {}): Response {
  return answer(error.status, error.body, setCookie, { ...error.headers, ...extra });
}

export function createServerSession(deps: SessionDeps) {
  const options = deps.options;
  const base = options.base ?? DEFAULT_SESSION_BASE;
  if (!/^\/[A-Za-z0-9._~\-/]*[A-Za-z0-9._~-]$/.test(base) || base.includes('//')) {
    throw new BridgeError('misconfigured', `session.base is a path such as /auth/session, with no trailing slash; got ${JSON.stringify(base)}.`);
  }
  let fixedOrigin: URL | null = null;
  if (options.origin !== undefined) {
    try {
      fixedOrigin = new URL(options.origin);
    } catch {
      throw new BridgeError('misconfigured', `session.origin is the app's public origin, such as https://app.example.com; got ${JSON.stringify(options.origin)}.`);
    }
    if (fixedOrigin.origin !== options.origin.replace(/\/$/, '')) throw new BridgeError('misconfigured', `session.origin is an origin only (scheme, host, port); got ${JSON.stringify(options.origin)}.`);
  }
  const given = (options as { secret?: unknown }).secret;
  const secrets = typeof given === 'string' ? [given] : Array.isArray(given) ? [...(given as unknown[])] : [];
  if (secrets.length === 0 || secrets.some((secret) => typeof secret !== 'string' || secret.trim().length < MIN_SECRET_LENGTH)) {
    throw new BridgeError('misconfigured', NO_SECRET);
  }
  const keys: Promise<readonly SealKey[]> = sealKeys(secrets as string[]);
  keys.catch(() => undefined);

  let hashed: { appId: string; hash: Promise<string> } | null = null;
  /** The issuer's endpoints and `<h>` for its app. Throws while the metadata cannot be read. */
  async function bridge(): Promise<{ endpoints: Endpoints; hash: string }> {
    const endpoints = await deps.endpoints();
    const appId = endpoints.metadata.appId;
    if (hashed === null || hashed.appId !== appId) hashed = { appId, hash: appHash(appId) };
    return { endpoints, hash: await hashed.hash };
  }

  /** The site the request is on. Throws `misconfigured` for plain `http` anywhere but the loopback hosts. */
  function siteOf(request: Request, hash: string): Site {
    const url = fixedOrigin ?? new URL(request.url);
    const loopback = LOOPBACK.has(url.hostname) || LOOPBACK.has(`[${url.hostname}]`);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      throw refusal(500, 'misconfigured', `The server sign-in session needs https (plain http only on localhost); this request is on ${url.origin}. Behind a proxy, set session.origin.`);
    }
    const secure = url.protocol === 'https:';
    const prefix = secure ? '__Host-' : '';
    return { origin: url.origin, secure, names: { refresh: `${prefix}bridge-rt-${hash}`, access: `${prefix}bridge-at-${hash}`, flowPrefix: `${prefix}bridge-flow-${hash}-` } };
  }

  /** The cross-site rule for cookie writes: `Origin` must be the app's; without one, `Sec-Fetch-Site` must say same-origin. */
  function sameSite(request: Request, site: Site): boolean {
    const origin = request.headers.get('origin');
    if (origin !== null) return origin === site.origin;
    return request.headers.get('sec-fetch-site') === 'same-origin';
  }

  function clearLines(site: Site, cookies: Map<string, string>): string[] {
    return [site.names.refresh, site.names.access].filter((name) => cookies.has(name)).map((name) => cookieLine(site, name, '', 0));
  }

  // The absolute end is at most 30 days (Q9): an app may set a shorter one, never a longer one. A longer one Bridge
  // reports is held to 30 days here, and said once.
  let warnedLongEnd = false;
  function refreshLife(given: number | undefined): number {
    if (typeof given !== 'number' || !Number.isFinite(given) || given <= 0) return MAX_SESSION_AGE_S;
    if (given > MAX_SESSION_AGE_S) {
      if (!warnedLongEnd) {
        warnedLongEnd = true;
        const message = '[bridge] The session ends later than 30 days after sign-in; the refresh cookie is held to 30 days, the most a session lasts. Set the app\'s absolute session end to 30 days or less.';
        // eslint-disable-next-line no-console
        console.warn(message);
        deps.log?.(message, { seconds: given });
      }
      return MAX_SESSION_AGE_S;
    }
    return given;
  }

  async function sessionLines(site: Site, tokens: TokenAnswer, refreshToken: string | null): Promise<string[]> {
    const lines = [cookieLine(site, site.names.access, tokens.access_token, Math.min(tokens.expires_in, MAX_ACCESS_AGE_S))];
    if (refreshToken !== null) {
      const life = refreshLife(tokens.refresh_token_expires_in);
      lines.unshift(cookieLine(site, site.names.refresh, await seal(await keys, site.names.refresh, deps.issuer, refreshToken), life));
    }
    // A browser drops a cookie over 4 KB without a word: that is a token-size issue at Bridge, never split here.
    for (const line of lines) if (line.length > MAX_COOKIE_BYTES) deps.log?.('A session cookie is over 4 KB, so browsers will drop it: the access token is too large.', { bytes: line.length });
    return lines;
  }

  async function tokenCall(endpoints: Endpoints, body: Record<string, unknown>): Promise<TokenAnswer> {
    const answered = await call<unknown>(deps.fetch, endpoints.url(ROUTES.token), { method: 'POST', apiKey: deps.appKey, body });
    if (!isTokenAnswer(answered.body)) throw new BridgeError('unavailable', 'The token endpoint gave an answer this SDK cannot read.', { status: answered.status });
    return answered.body;
  }

  // One renewal per session at a time in this process (single-flight per refresh cookie). Bridge keeps one live chain:
  // of two renewals that race with the same refresh token, the later one retires the earlier one's new token, and that
  // token, used later, ends the session. So every request that brings the same refresh token while a renewal is in
  // flight gets that renewal's tokens. A workspace switch on the same token waits for the renewal in flight and goes on
  // from its new refresh token. Only while in flight: a token presented after that goes to Bridge, which alone decides
  // whether it is a lost reply or a second holder (G2). Across processes or serverless instances nothing is shared:
  // there a losing reply that is never used is fine, as the previous token stays valid until its replacement is used.
  const refreshing = new Map<string, { readonly workspace: string | undefined; readonly answer: Promise<TokenAnswer> }>();
  function refresh(endpoints: Endpoints, refreshToken: string, workspace?: string): Promise<TokenAnswer> {
    const inFlight = refreshing.get(refreshToken);
    if (inFlight !== undefined) {
      if (workspace === undefined || inFlight.workspace === workspace) return inFlight.answer;
      // Another workspace: after the renewal in flight, from the refresh token it gave.
      return inFlight.answer.then(
        (renewed) => refresh(endpoints, renewed.refresh_token ?? refreshToken, workspace),
        () => refresh(endpoints, refreshToken, workspace),
      );
    }
    const answer = tokenCall(endpoints, { grant_type: 'refresh_token', refresh_token: refreshToken, ...(workspace === undefined ? {} : { workspace }) }).finally(() => {
      if (refreshing.get(refreshToken)?.answer === answer) refreshing.delete(refreshToken);
    });
    refreshing.set(refreshToken, { workspace, answer });
    return answer;
  }

  async function revoke(endpoints: Endpoints, refreshToken: string): Promise<void> {
    await call(deps.fetch, endpoints.url(ROUTES.revoke), { method: 'POST', apiKey: deps.appKey, body: { token: refreshToken, token_type_hint: 'refresh_token' } });
  }

  /** Ends a session at Bridge in the background, tried again a few times. The refresh token stays in memory only. */
  function revokeLater(endpoints: Endpoints, refreshToken: string, delays: readonly number[] = REVOKE_RETRY_MS): void {
    let tries = 0;
    const attempt = async (): Promise<void> => {
      try {
        await revoke(endpoints, refreshToken);
      } catch (error) {
        // Already ended (an unknown or spent token): nothing more to do.
        if (isBridgeError(error) && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return;
        const wait = delays[tries];
        tries += 1;
        if (wait === undefined) {
          deps.log?.('A session could not be ended at Bridge; it stays open there until it expires.', { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const timer = setTimeout(() => void attempt(), wait);
        (timer as { unref?: () => void }).unref?.();
      }
    };
    void attempt();
  }

  // The start limit, per client address (Q10).
  const starts = new Map<string, number[]>();
  function allowStart(address: string, now: number): { ok: true } | { ok: false; retryAfter: number } {
    const recent = (starts.get(address) ?? []).filter((at) => now - at < START_WINDOW_MS);
    if (recent.length >= START_LIMIT) {
      starts.set(address, recent);
      return { ok: false, retryAfter: Math.max(1, Math.ceil((START_WINDOW_MS - (now - (recent[0] as number))) / 1000)) };
    }
    recent.push(now);
    starts.delete(address);
    if (starts.size >= MAX_TRACKED_ADDRESSES) starts.delete(starts.keys().next().value as string);
    starts.set(address, recent);
    return { ok: true };
  }
  let warnedNoAddress = false;

  async function bodyOf(request: Request): Promise<Record<string, unknown>> {
    const text = await request.text().catch(() => '');
    if (text.trim() === '') return {};
    try {
      const value: unknown = JSON.parse(text);
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  async function flowsOf(site: Site, cookies: Map<string, string>): Promise<{ name: string; flow: Flow | null }[]> {
    const found: { name: string; flow: Flow | null }[] = [];
    for (const [name, value] of cookies) {
      if (!name.startsWith(site.names.flowPrefix)) continue;
      found.push({ name, flow: await openFlow(name, value) });
    }
    return found;
  }

  async function openFlow(name: string, value: string): Promise<Flow | null> {
    const opened = await open(await keys, name, deps.issuer, value);
    if (opened === null) return null;
    try {
      const flow = JSON.parse(opened.plain) as Flow;
      return typeof flow.verifier === 'string' && typeof flow.state === 'string' && typeof flow.returnTo === 'string' && typeof flow.at === 'number' ? flow : null;
    } catch {
      return null;
    }
  }

  // The routes.

  async function start(request: Request, site: Site, endpoints: Endpoints, address: string | undefined): Promise<Response> {
    if (address === undefined && !warnedNoAddress) {
      warnedNoAddress = true;
      deps.log?.('session.handle got no client address: sign-in starts are limited for all callers together. Pass it: handle(request, { address }).');
    }
    const allowed = allowStart(address ?? '', Date.now());
    if (!allowed.ok) return refused(refusal(429, 'too-many', 'Too many sign-ins were started from this address; try again in a minute.', { 'Retry-After': String(allowed.retryAfter) }));
    if (!endpoints.offers(ROUTES.signInRequest)) return refused(refusal(500, 'misconfigured', 'Bridge offers no sign-in requests for this app, which the server sign-in session needs.'));
    const body = await bodyOf(request);
    const returnTo = sanitizeReturnTo(typeof body['returnTo'] === 'string' ? body['returnTo'] : null) ?? '/';
    const pkce = await createPkce();
    const state = randomToken(32);
    let requestId: unknown;
    try {
      const started = await call<{ request?: unknown }>(deps.fetch, endpoints.url(ROUTES.signInRequest), {
        method: 'POST',
        apiKey: deps.appKey,
        body: { redirect_uri: `${site.origin}${base}/callback`, code_challenge: pkce.challenge, code_challenge_method: 'S256', state },
      });
      requestId = started.body?.request;
    } catch (error) {
      // Bridge answered and refused: the app's settings, which the developer fixes, never "cannot be reached".
      if (isBridgeError(error) && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        const callback = `${site.origin}${base}/callback`;
        const fix = error.code === 'invalid_request' && error.message.includes('redirect_uri') ? ` Register ${callback} as a sign-in return in the app's settings in Bridge.` : '';
        const message = `Bridge refused the sign-in request: ${error.message}${fix}`;
        (deps.log ?? console.warn)(`[bridge] ${message}`);
        return refused(refusal(500, 'misconfigured', message));
      }
      return bridgeRefused(error);
    }
    if (typeof requestId !== 'string' || requestId === '') return refused(unavailable('Bridge did not answer the sign-in request.'));
    const cookies = cookiesOf(request.headers);
    const lines: string[] = [];
    // At most three sign-ins at once: the oldest goes first (unreadable ones go anyway).
    const flows = (await flowsOf(site, cookies)).sort((a, b) => (a.flow?.at ?? 0) - (b.flow?.at ?? 0));
    let keep = flows.filter((each) => each.flow !== null).length;
    for (const each of flows) {
      if (each.flow === null || keep >= MAX_FLOWS) {
        lines.push(cookieLine(site, each.name, '', 0));
        if (each.flow !== null) keep -= 1;
      }
    }
    const name = `${site.names.flowPrefix}${state.slice(0, 8)}`;
    const flow: Flow = { verifier: pkce.verifier, state, returnTo, at: Date.now() };
    lines.push(cookieLine(site, name, await seal(await keys, name, deps.issuer, JSON.stringify(flow)), FLOW_AGE_S));
    const page = endpoints.metadata.signInPage;
    let url: string | null = null;
    if (page !== null) {
      const address = new URL(page);
      address.searchParams.set('request', requestId);
      url = address.toString();
    }
    return answer(200, { request: requestId, url }, lines);
  }

  async function callback(request: Request, site: Site, endpoints: Endpoints): Promise<Response> {
    const noReferrer = { 'referrer-policy': 'no-referrer' };
    const params = new URL(request.url).searchParams;
    const cookies = cookiesOf(request.headers);
    const bad = (message: string, lines: string[] = []) => answer(400, { statusCode: 400, error: 'Bad Request', code: 'invalid', message }, lines, noReferrer);
    for (const name of ['code', 'state', 'iss']) if (params.getAll(name).length > 1) return bad(`The sign-in return has ${name} more than once.`);
    const state = params.get('state') ?? '';
    if (!/^[A-Za-z0-9_-]{8,}$/.test(state)) return bad('The sign-in return has no state.');
    const flowName = `${site.names.flowPrefix}${state.slice(0, 8)}`;
    const sealedFlow = cookies.get(flowName);
    // The flow cookie is used once, whatever happens next.
    const dropFlow = sealedFlow === undefined ? [] : [cookieLine(site, flowName, '', 0)];
    const flow = sealedFlow === undefined ? null : await openFlow(flowName, sealedFlow);
    if (flow === null || flow.at + FLOW_AGE_S * 1000 < Date.now()) return bad('This sign-in return was not started in this browser, or it is too old. Sign in again.', dropFlow);
    if (!(await sameSecret(flow.state, state))) return bad('The sign-in return does not match the sign-in this browser started.', dropFlow);
    const error = params.get('error');
    if (error !== null) return bad(`The sign-in did not finish: ${error}.`, dropFlow);
    // The issuer that answered must be ours (RFC 9207).
    if (params.get('iss')?.replace(/\/$/, '') !== deps.issuer.replace(/\/$/, '')) return bad('The sign-in return names another issuer.', dropFlow);
    const code = params.get('code');
    if (code === null || code === '') return bad('The sign-in return has no code.', dropFlow);
    let tokens: TokenAnswer;
    try {
      tokens = await tokenCall(endpoints, { grant_type: 'authorization_code', code, code_verifier: flow.verifier, redirect_uri: `${site.origin}${base}/callback` });
    } catch (caught) {
      if (isBridgeError(caught) && caught.status >= 400 && caught.status < 500) return bad('Bridge did not accept the sign-in code. Sign in again.', dropFlow);
      const failed = bridgeRefused(caught);
      return answer(failed.status, await failed.json(), dropFlow, { ...Object.fromEntries(failed.headers), ...noReferrer });
    }
    if (tokens.refresh_token === undefined || tokens.refresh_token === '') return bad('Bridge gave no refresh token for this sign-in.', dropFlow);
    // A new sign-in over an existing session ends the old one at Bridge.
    const previous = cookies.get(site.names.refresh);
    if (previous !== undefined) {
      const opened = await open(await keys, site.names.refresh, deps.issuer, previous);
      if (opened !== null && opened.plain !== tokens.refresh_token) revokeLater(endpoints, opened.plain);
    }
    const lines = [...dropFlow, ...(await sessionLines(site, tokens, tokens.refresh_token))];
    return answer(302, null, lines, { ...noReferrer, location: sanitizeReturnTo(flow.returnTo) ?? '/' });
  }

  async function tokenRoute(request: Request): Promise<Response> {
    const opened = await openSession(request);
    if (opened?.state === 'unavailable') return refused(unavailable('The sign-in session cannot be checked right now; try again shortly.'), opened.setCookie);
    if (opened === null || opened.actor === null || opened.authorization === null) return refused(refusal(401, 'signed-out', 'No sign-in session.'), opened?.setCookie ?? []);
    const token = opened.authorization.slice('Bearer '.length);
    return answer(200, { access_token: token, expires_in: Math.max(0, Math.floor(secondsLeft(token, Date.now()))), workspace: opened.actor.workspaceId }, opened.setCookie);
  }

  async function workspaceRoute(request: Request, site: Site, endpoints: Endpoints): Promise<Response> {
    const body = await bodyOf(request);
    const workspace = body['workspace'];
    if (typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace)) return refused(refusal(400, 'invalid', 'Name the workspace: { "workspace": "<id>" }.'));
    const cookies = cookiesOf(request.headers);
    const sealedRefresh = cookies.get(site.names.refresh);
    const opened = sealedRefresh === undefined ? null : await open(await keys, site.names.refresh, deps.issuer, sealedRefresh);
    if (opened === null) return refused(refusal(401, 'signed-out', 'No sign-in session.'), clearLines(site, cookies));
    let tokens: TokenAnswer;
    try {
      tokens = await refresh(endpoints, opened.plain, workspace);
    } catch (error) {
      if (isBridgeError(error, 'signed-out')) return refused(refusal(401, 'signed-out', 'The session has ended.'), clearLines(site, cookies));
      // More assurance needed, not a member, ...: Bridge's own answer, the session unchanged.
      if (isBridgeError(error) && error.status >= 400 && error.status < 500) return refused(refusal(error.status, error.code ?? error.kind, error.message));
      return bridgeRefused(error);
    }
    const lines = await sessionLines(site, tokens, tokens.refresh_token ?? null);
    const checked = await deps.check({ headers: { authorization: `Bearer ${tokens.access_token}` }, method: 'GET' });
    if (!checked.ok && checked.error.status === 401) return refused(refusal(401, 'signed-out', 'The session has ended.'), clearLines(site, new Map([[site.names.refresh, ''], [site.names.access, '']])));
    if (!checked.ok) return refused(unavailable('The sign-in session cannot be checked right now; try again shortly.'), lines);
    return answer(200, { access_token: tokens.access_token, expires_in: Math.min(tokens.expires_in, MAX_ACCESS_AGE_S), workspace: checked.actor.workspaceId }, lines);
  }

  async function signOut(request: Request, site: Site, endpoints: Endpoints): Promise<Response> {
    const body = await bodyOf(request);
    const redirectTo = sanitizeReturnTo(typeof body['redirectTo'] === 'string' ? body['redirectTo'] : null);
    const cookies = cookiesOf(request.headers);
    const access = cookies.get(site.names.access);
    const sealedRefresh = cookies.get(site.names.refresh);
    const refreshToken = sealedRefresh === undefined ? null : ((await open(await keys, site.names.refresh, deps.issuer, sealedRefresh))?.plain ?? null);
    let ended = access === undefined && refreshToken === null;
    if (access !== undefined && endpoints.offers(ROUTES.signOut)) {
      try {
        await call(deps.fetch, endpoints.url(ROUTES.signOut), { method: 'POST', token: access });
        ended = true;
      } catch {
        // The refresh token below ends the session as well.
      }
    }
    if (!ended && refreshToken !== null) {
      try {
        await revoke(endpoints, refreshToken);
        ended = true;
      } catch (error) {
        // Bridge knows no such session any more: it is ended.
        if (isBridgeError(error) && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) ended = true;
        else revokeLater(endpoints, refreshToken);
      }
    }
    return answer(200, { ended, redirectTo }, clearLines(site, cookies));
  }

  function bridgeRefused(error: unknown): Response {
    if (error instanceof BridgeRefusal) return refused(error);
    deps.log?.('Bridge could not be reached for the sign-in session.', { error: error instanceof Error ? error.message : String(error) });
    return refused(unavailable('Bridge cannot be reached right now; try again shortly.'));
  }

  /**
   * Answers the session routes under `base`; null for any other request. `address` is the client's address, which
   * sign-in starts are limited by (10 a minute).
   */
  async function handle(request: Request, handleOptions: { readonly address?: string } = {}): Promise<Response | null> {
    const address = handleOptions.address;
    const path = new URL(request.url).pathname;
    if (!path.startsWith(`${base}/`)) return null;
    const name = path.slice(base.length + 1) as RouteName;
    if (!ROUTE_NAMES.includes(name)) return null;
    const method = request.method.toUpperCase();
    const wanted = name === 'callback' ? 'GET' : 'POST';
    if (method !== wanted) return answer(405, { statusCode: 405, error: 'Method Not Allowed', code: 'method', message: `${base}/${name} takes ${wanted} only.` }, [], { allow: wanted });
    const answered = await route(request, name, address);
    // The return carries the code in its address: no page it leads to may see it in a referrer.
    if (name === 'callback') answered.headers.set('referrer-policy', 'no-referrer');
    return answered;
  }

  async function route(request: Request, name: RouteName, address: string | undefined): Promise<Response> {
    let found: { endpoints: Endpoints; hash: string };
    try {
      found = await bridge();
    } catch (error) {
      return bridgeRefused(error);
    }
    let site: Site;
    try {
      site = siteOf(request, found.hash);
    } catch (error) {
      if (error instanceof BridgeRefusal) return refused(error);
      throw error;
    }
    if (name === 'callback') return callback(request, site, found.endpoints);
    if (!sameSite(request, site)) return refused(crossSite());
    try {
      if (name === 'start') return await start(request, site, found.endpoints, address);
      if (name === 'token') return await tokenRoute(request);
      if (name === 'workspace') return await workspaceRoute(request, site, found.endpoints);
      return await signOut(request, site, found.endpoints);
    } catch (error) {
      if (error instanceof BridgeRefusal) return refused(error);
      throw error;
    }
  }

  /** Why a session gave no actor: it ended (cookies cleared), or it cannot be checked now. */
  type Opened = ResolvedSession & { readonly state: 'signed-in' | 'ended' | 'unavailable' };

  async function openSession(request: Request): Promise<Opened | null> {
    if (readCredentials(request.headers).length > 0) return null;
    const cookies = cookiesOf(request.headers);
    const ours = (name: string) => /^(__Host-)?bridge-(rt|at)-[0-9a-f]{8}$/.test(name);
    if (![...cookies.keys()].some(ours)) return null;
    let found: { endpoints: Endpoints; hash: string };
    try {
      found = await bridge();
    } catch {
      throw unavailable('The sign-in session cannot be checked right now; try again shortly.');
    }
    const site = siteOf(request, found.hash);
    const access = cookies.get(site.names.access);
    const sealedRefresh = cookies.get(site.names.refresh);
    // Another app's cookies on this host: not ours, left alone.
    if (access === undefined && sealedRefresh === undefined) return null;
    if (!READS.has(request.method.toUpperCase()) && !sameSite(request, site)) throw crossSite();

    const ended = (authorization: string | null, names = cookies): Opened => ({ state: 'ended', actor: null, authorization, setCookie: clearLines(site, names) });
    const unknown = (token: string, setCookie: readonly string[]): Opened => ({ state: 'unavailable', actor: null, authorization: `Bearer ${token}`, setCookie });
    const verified = async (token: string, setCookie: readonly string[]): Promise<Opened | BridgeError> => {
      const checked = await deps.check({ headers: { authorization: `Bearer ${token}` }, method: 'GET' });
      if (!checked.ok) return checked.error;
      return { state: 'signed-in', actor: checked.actor, authorization: `Bearer ${token}`, setCookie };
    };

    const opened = sealedRefresh === undefined ? null : await open(await keys, site.names.refresh, deps.issuer, sealedRefresh);
    // A refresh cookie that does not open (tampered, another secret, issuer or cookie): no session, own cookies cleared.
    if (sealedRefresh !== undefined && opened === null) return ended(null);
    // Sealed with an older secret in the list: sealed again with the first.
    const reseal = opened !== null && opened.keyIndex > 0 ? [cookieLine(site, site.names.refresh, await seal(await keys, site.names.refresh, deps.issuer, opened.plain), MAX_SESSION_AGE_S)] : [];

    if (access !== undefined && secondsLeft(access, Date.now()) > RENEW_MARGIN_S) {
      const result = await verified(access, reseal);
      if (!(result instanceof BridgeError)) return result;
      // The list cannot be read now: the bearer goes on, and require answers 503 as for any bearer.
      if (result.status !== 401) return unknown(access, reseal);
      // Refused (ended, removed, a plan change): one refresh tells whether the session still stands.
    }
    if (opened === null) return ended(access === undefined ? null : `Bearer ${access}`);
    let tokens: TokenAnswer;
    try {
      tokens = await refresh(found.endpoints, opened.plain);
    } catch (error) {
      if (isBridgeError(error) && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        // Ended at Bridge, or no longer let in: the old token goes on, so require answers why (revoked).
        return ended(access === undefined ? null : `Bearer ${access}`);
      }
      throw unavailable('The sign-in session cannot be renewed right now; try again shortly.');
    }
    const lines = await sessionLines(site, tokens, tokens.refresh_token ?? opened.plain);
    const result = await verified(tokens.access_token, lines);
    if (!(result instanceof BridgeError)) return result;
    if (result.status !== 401) return unknown(tokens.access_token, lines);
    return ended(`Bearer ${tokens.access_token}`, new Map([[site.names.refresh, ''], [site.names.access, '']]));
  }

  /**
   * Opens the session for one request. Null when the request brings its own bearer or key (that credential wins) or
   * has no session cookie of this app. Throws a {@link BridgeRefusal}: 403 `cross-site` for a write from another site,
   * 503 while Bridge cannot renew an expired token, 500 `misconfigured` for plain http off the loopback hosts.
   */
  async function resolve(request: Request): Promise<ResolvedSession | null> {
    const opened = await openSession(request);
    if (opened === null) return null;
    const { state: _state, ...resolved } = opened;
    return resolved;
  }

  return { handle, resolve };
}

export type ServerSession = ReturnType<typeof createServerSession>;
