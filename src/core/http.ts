import { BridgeError, errorFromAnswer } from './errors.js';

/**
 * The one way the SDK calls Bridge: JSON in and out, a bearer token in the
 * `Authorization` header and never in a body or URL, refusals as
 * `BridgeError`, and ETags for answers that can be revalidated.
 */

export type Fetch = typeof fetch;

export interface CallOptions {
  readonly method: string;
  readonly body?: unknown;
  /** The bearer token. Sent only in the `Authorization` header. */
  readonly token?: string | null;
  /** The app key, for the app's own server. Sent only in the `x-api-key` header. */
  readonly apiKey?: string | null;
  /** Sent as `If-None-Match`; a 304 answer comes back as `notModified`. */
  readonly etag?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /** How long to wait for Bridge before giving up with a `network` error. @default the fetch's limit, else {@link DEFAULT_TIMEOUT_MS} */
  readonly timeoutMs?: number;
}

/**
 * The header that names the Bridge packages and versions a client runs: `<package>/<version>`, separated by
 * spaces, outermost first, such as `bridge-svelte/1.0.0-alpha.39 auth-core/1.0.0-alpha.34`. Bridge notes it for the app
 * once a request is accepted, so the app's command center shows what it runs. Information only: Bridge never decides on
 * it, and what a browser says is whatever the page says.
 */
export const CLIENT_HEADER = 'Bridge-Client';

/**
 * The same fetch, adding {@link CLIENT_HEADER} to each request to Bridge (`origin`, the issuer's) that carries a
 * credential (`Authorization` or `x-api-key`), unless it names one already. Only those: they are not simple requests,
 * so a browser preflights them anyway, and the header costs no extra round-trip; a request without a credential (a
 * public route) stays as it was, and a request anywhere else (the app's own API, through `bridge.fetch`) never gets it.
 */
export function withClientHeader(fetchFn: Fetch, value: string, origin: string): Fetch {
  return ((input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    let target: string;
    try {
      target = new URL(isRequest ? (input as Request).url : String(input)).origin;
    } catch {
      return fetchFn(input, init);
    }
    if (target !== origin) return fetchFn(input, init);
    const given = init?.headers ?? (isRequest ? (input as Request).headers : undefined);
    const headers = new Headers(given);
    if ((!headers.has('authorization') && !headers.has('x-api-key')) || headers.has(CLIENT_HEADER)) return fetchFn(input, init);
    // A plain object stays a plain object, as callers and tests read it.
    if (given !== undefined && !(given instanceof Headers) && !Array.isArray(given)) return fetchFn(input, { ...init, headers: { ...given, [CLIENT_HEADER]: value } });
    headers.set(CLIENT_HEADER, value);
    return fetchFn(input, { ...init, headers });
  }) as Fetch;
}

/** How long a call to Bridge may take, answer included, before it gives up: the management client's own figure. */
export const DEFAULT_TIMEOUT_MS = 10_000;

const TIMEOUT = Symbol('bridge.timeoutMs');
type Timed = Fetch & { [TIMEOUT]?: number };

/**
 * The same fetch, carrying how long {@link call} waits for Bridge through it (the app's `timeoutMs`). The fetch itself
 * is unchanged: the app's own API, called through `bridge.fetch`, gets no limit from this.
 */
export function withTimeout(fetchFn: Fetch, timeoutMs: number | undefined): Fetch {
  if (timeoutMs === undefined) return fetchFn;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new BridgeError('misconfigured', `timeoutMs must be a positive number of milliseconds; got ${String(timeoutMs)}.`);
  }
  const timed = ((input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => fetchFn(input, init)) as Timed;
  timed[TIMEOUT] = timeoutMs;
  return timed;
}

/** Aborts when either signal does. */
function either(first: AbortSignal, second: AbortSignal): AbortSignal {
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return any.call(AbortSignal, [first, second]);
  const controller = new AbortController();
  for (const signal of [first, second]) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** Settles as `work` does, or rejects once `signal` aborts, even when a fetch does not listen to its signal. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error);
      },
    );
  });
}

export interface Answer<T> {
  readonly status: number;
  /** The parsed body; undefined for an empty body or a 304. */
  readonly body: T;
  readonly etag: string | null;
  readonly notModified: boolean;
}

/**
 * The platform `fetch`, bound so it can be stored and called as a method.
 * A browser's `fetch` throws "Illegal invocation" when called with `this`
 * set to anything but the window.
 */
export function platformFetch(): Fetch {
  if (typeof fetch === 'undefined') {
    return (() => Promise.reject(new BridgeError('misconfigured', 'There is no fetch in this runtime: pass one as `fetch`.'))) as unknown as Fetch;
  }
  const found = fetch;
  return ((input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => found.call(globalThis, input, init)) as Fetch;
}

async function readBody(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * A fetch that never follows a redirect, for the token checks: their key set,
 * revocation lanes and key introspection are read only where the issuer said.
 */
export function withoutRedirects(fetchFn: Fetch): Fetch {
  return (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const response = await fetchFn(input, { ...init, redirect: 'manual' });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
      throw new TypeError('Bridge answered with a redirect, which is not followed.');
    }
    return response;
  }) as Fetch;
}

export async function call<T>(fetchFn: Fetch, url: string, options: CallOptions): Promise<Answer<T>> {
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.apiKey) headers['x-api-key'] = options.apiKey;
  if (options.etag) headers['If-None-Match'] = options.etag;

  // A Bridge that took the connection and then stalled is given up on, so a caller (a write waiting on its flag check, a
  // renewal holding the cross-tab lock) is refused in time instead of hanging. A timeout is a `network` error, never a
  // refusal: nothing reads it as signed out.
  const limit = options.timeoutMs ?? (fetchFn as Timed)[TIMEOUT] ?? DEFAULT_TIMEOUT_MS;
  const timer = AbortSignal.timeout(limit);
  const signal = options.signal === undefined ? timer : either(options.signal, timer);
  const timedOut = (cause: unknown) => new BridgeError('network', `Bridge did not answer within ${String(limit)} ms.`, { cause });

  let response: Response;
  try {
    response = await until(
      fetchFn(url, {
        method: options.method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
        // Never followed: a redirect would carry the token or key, or the metadata, to an address the issuer did not list.
        redirect: 'manual',
      }),
      signal,
    );
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    if (timer.aborted) throw timedOut(cause);
    throw new BridgeError('network', `Could not reach Bridge (${options.method} ${new URL(url).pathname}).`, { cause });
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
    throw new BridgeError('misconfigured', `Bridge answered ${options.method} ${new URL(url).pathname} with a redirect, which the SDK does not follow.`, { status: response.status });
  }
  const etag = response.headers.get('etag');
  if (response.status === 304) return { status: 304, body: undefined as T, etag: etag ?? options.etag ?? null, notModified: true };
  let body: unknown;
  try {
    body = await until(readBody(response), signal);
  } catch (cause) {
    if (timer.aborted && !options.signal?.aborted) throw timedOut(cause);
    throw cause;
  }
  if (!response.ok) throw errorFromAnswer(response.status, body, response.headers);
  return { status: response.status, body: body as T, etag, notModified: false };
}
