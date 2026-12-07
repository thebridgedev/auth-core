import type { Endpoints } from './core/discovery.js';
import { BridgeError, isBridgeError } from './core/errors.js';
import { call, type Fetch } from './core/http.js';
import { ROUTES } from './core/routes.js';
import type { Session } from './session.js';

/**
 * Sign-in on a device without a keyboard or a browser, such as a TV, a kiosk or a console, on the short-code
 * sign-in Bridge already has (RFC 8628). The app switches it on in Bridge (Authentication › Tools, "Sign in
 * with a short code"); it is off by default.
 *
 * On the device:
 *
 *   const signIn = await bridge.deviceSignIn.start({ name: 'Living room TV' });
 *   show(signIn.code, signIn.url);  // draw a QR code of signIn.urlWithCode with any QR library
 *   await signIn.wait();            // signed in here, like any other sign-in
 *
 * The person opens the address on their phone or laptop, signs in there if they are not yet, sees "Living room TV
 * wants to sign in as you" and approves. Apps on Bridge's hosted page need nothing more. Apps with their own pages
 * approve with `open(code)` (bridge-svelte's `BridgeAuthRoutes` has the page, at `/auth/device`).
 */

/** The longest name a device may give itself: Bridge refuses a longer one. */
export const DEVICE_NAME_MAX = 60;

export interface DeviceSignInOptions {
  /** What the person sees on the approval and in their sessions: "Living room TV". 1 to 60 characters. */
  readonly name: string;
  /**
   * The app's own code page, when it has one (bridge-svelte: `https://your.app/auth/device`): `url` and `urlWithCode` go
   * there instead of to Bridge's hosted page. Leave it out on the hosted page.
   */
  readonly page?: string;
  /** Stops waiting (`wait()` rejects with `cancelled`), as `cancel()` does. */
  readonly signal?: AbortSignal;
}

/** A device's sign-in, waiting for the person's approval. */
export interface DeviceSignInStarted {
  /** The code to show, as the person types it: `WDJB-MJHT`. */
  readonly code: string;
  /** Where the person types the code. */
  readonly url: string;
  /** The same address with the code filled in: the one to put in a QR code. */
  readonly urlWithCode: string;
  /** When the code stops working (10 minutes after `start`): then start again for a new one. */
  readonly expiresAt: Date;
  /**
   * Resolves once the person approved and this device is signed in (the session is kept, as for any sign-in). Rejects
   * with a `BridgeError`: `cancelled` (denied, or `cancel()`), `flow-expired` (the code expired or was used).
   */
  wait(): Promise<void>;
  /** Stops waiting. The code then simply expires. */
  cancel(): void;
}

/** A code the person typed, on the app's own approval page: who is asking, and the answer. */
export interface DeviceSignInAsk {
  /** The device's name, as it gave it; null for a program that gave none. Show it with the warning to approve only a code you started. */
  readonly name: string | null;
  /** The code, as the person typed it. */
  readonly code: string;
  /** Lets the device sign in as the signed-in person, in the workspace they are in. */
  approve(): Promise<void>;
  /** Refuses it: the device is told the sign-in was not approved. */
  deny(): Promise<void>;
}

export interface DeviceSignInDeps {
  readonly endpoints: () => Endpoints;
  readonly fetch: Fetch;
  readonly session: Session;
  /** For tests: waiting between polls. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}

function cancelled(): BridgeError {
  return new BridgeError('cancelled', 'Signing in on this device was stopped.', { code: 'cancelled' });
}

/** The app's own code page with the code filled in: `?code=` on its address. */
function onPage(page: string, code?: string): string {
  const url = new URL(page);
  if (code !== undefined) url.searchParams.set('code', code);
  return url.toString();
}

export function createDeviceSignIn(deps: DeviceSignInDeps) {
  const sleep = deps.sleep ?? abortableSleep;
  const now = deps.now ?? Date.now;

  async function start(options: DeviceSignInOptions): Promise<DeviceSignInStarted> {
    const name = typeof options?.name === 'string' ? options.name.trim() : '';
    if (name === '' || [...name].length > DEVICE_NAME_MAX) throw new BridgeError('invalid', `deviceSignIn.start needs the device's name, 1 to ${String(DEVICE_NAME_MAX)} characters ("Living room TV").`);
    const page = options.page === undefined ? null : options.page;
    if (page !== null && !/^https?:\/\//.test(page)) throw new BridgeError('misconfigured', 'deviceSignIn.start: page is the address of the app\'s own code page (https).');
    const endpoints = deps.endpoints();
    if (!endpoints.offers(ROUTES.deviceAuthorization)) throw new BridgeError('not-offered', 'This app does not allow sign-in with a short code. Switch it on in Bridge: Authentication › Tools.', { code: 'unauthorized_client' });
    const asked = await call<Record<string, unknown>>(deps.fetch, endpoints.url(ROUTES.deviceAuthorization), { method: 'POST', body: { device_name: name } });
    const deviceCode = text(asked.body['device_code']);
    const code = text(asked.body['user_code']);
    const verification = text(asked.body['verification_uri']);
    if (deviceCode === null || code === null || verification === null) throw new BridgeError('unavailable', 'Bridge answered without a short code.');
    const complete = text(asked.body['verification_uri_complete']) ?? `${verification}?code=${encodeURIComponent(code)}`;
    const expiresIn = typeof asked.body['expires_in'] === 'number' ? asked.body['expires_in'] : 600;
    let intervalMs = (typeof asked.body['interval'] === 'number' ? asked.body['interval'] : 5) * 1000;
    const expiresAt = new Date(now() + expiresIn * 1000);

    const stop = new AbortController();
    if (options.signal !== undefined) {
      if (options.signal.aborted) stop.abort();
      else options.signal.addEventListener('abort', () => stop.abort(), { once: true });
    }
    let waiting: Promise<void> | null = null;
    async function poll(): Promise<void> {
      for (;;) {
        await sleep(intervalMs, stop.signal);
        if (now() > expiresAt.getTime()) throw new BridgeError('flow-expired', 'The code expired before it was approved. Start again for a new one.', { code: 'expired_token' });
        try {
          // The session keeps what the token endpoint gives, as for any sign-in.
          await deps.session.exchangeDeviceCode(deviceCode as string);
          return;
        } catch (error) {
          if (stop.signal.aborted) throw cancelled();
          if (!isBridgeError(error)) throw error;
          switch (error.code) {
            case 'authorization_pending':
              continue;
            case 'slow_down':
              // RFC 8628, 3.5: five seconds more, from now on.
              intervalMs += 5000;
              continue;
            case 'access_denied':
              throw new BridgeError('cancelled', 'The sign-in was not approved.', { status: error.status, code: 'access_denied' });
            case 'expired_token':
              throw new BridgeError('flow-expired', 'The code expired before it was approved. Start again for a new one.', { status: error.status, code: 'expired_token' });
            case 'invalid_grant':
              throw new BridgeError('flow-expired', 'The code was already used. Start again for a new one.', { status: error.status, code: 'invalid_grant' });
            default:
              // A dropped connection is not the end: the code is still valid, so the device tries again.
              if (error.kind === 'network' || error.kind === 'unavailable') continue;
              throw error;
          }
        }
      }
    }
    return {
      code,
      url: page === null ? verification : onPage(page),
      urlWithCode: page === null ? complete : onPage(page, code),
      expiresAt,
      wait: () => (waiting ??= poll()),
      cancel: () => stop.abort(),
    };
  }

  /**
   * The app's own approval page: the code the person typed (signed in, in their own session). Refuses an unknown,
   * used or expired code with `link-invalid`; typing codes is counted and slowed by Bridge.
   */
  async function open(code: string): Promise<DeviceSignInAsk> {
    const endpoints = deps.endpoints();
    if (!endpoints.offers(ROUTES.deviceRequest) || !endpoints.offers(ROUTES.signInRequestApproval)) throw new BridgeError('not-offered', 'This app does not allow sign-in with a short code.', { code: 'unauthorized_client' });
    let opened;
    try {
      opened = await call<Record<string, unknown>>(deps.fetch, endpoints.url(ROUTES.deviceRequest), { method: 'POST', body: { user_code: code } });
    } catch (error) {
      if (isBridgeError(error) && error.code === 'invalid_code') throw new BridgeError('link-invalid', error.message, { status: error.status, code: 'invalid_code' });
      throw error;
    }
    const request = text(opened.body['request']);
    if (request === null) throw new BridgeError('unavailable', 'Bridge answered without a request.');
    const answer = async (approve: boolean): Promise<void> => {
      const token = await deps.session.accessToken();
      await call(deps.fetch, deps.endpoints().url(ROUTES.signInRequestApproval), { method: 'POST', token, body: { request, approve } });
    };
    return { name: text(opened.body['device_name']), code, approve: () => answer(true), deny: () => answer(false) };
  }

  return { start, open };
}

export type DeviceSignIn = ReturnType<typeof createDeviceSignIn>;
