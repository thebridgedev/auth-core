/** A browser for the server session tests: a cookie jar on the app's origin, and the app's reference routes. */
import { BridgeRefusal, type BridgeServer, type RequireOptions } from '../../server/index.js';
import { APP_ORIGIN, type Person, type SessionStandIn } from './session-stand-in.js';

export class Jar {
  readonly cookies = new Map<string, string>();
  /** Every Set-Cookie line seen, newest last. */
  readonly lines: string[] = [];

  take(response: Response): this {
    for (const line of response.headers.getSetCookie()) {
      this.lines.push(line);
      const [pair] = line.split(';');
      const at = (pair as string).indexOf('=');
      const name = (pair as string).slice(0, at);
      const value = (pair as string).slice(at + 1);
      if (/Max-Age=0(;|$)/.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return this;
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  copy(): Jar {
    const jar = new Jar();
    for (const [name, value] of this.cookies) jar.cookies.set(name, value);
    return jar;
  }

  named(part: string): string | undefined {
    return [...this.cookies.keys()].find((name) => name.includes(part));
  }
}

export interface Send {
  readonly method?: string;
  readonly body?: unknown;
  readonly origin?: string | null;
  readonly headers?: Record<string, string>;
  readonly at?: string;
}

export function requestTo(path: string, jar: Jar | null, send: Send = {}): Request {
  const method = send.method ?? 'GET';
  const headers: Record<string, string> = { ...send.headers };
  if (jar !== null && jar.cookies.size > 0) headers['cookie'] = jar.header();
  const origin = send.origin === undefined ? (method === 'GET' ? null : APP_ORIGIN) : send.origin;
  if (origin !== null) headers['origin'] = origin;
  if (send.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${send.at ?? APP_ORIGIN}${path}`, { method, headers, ...(send.body === undefined ? {} : { body: JSON.stringify(send.body) }) });
}

/** The app's API route, as every package builds it: resolve, then require on the request with the session's bearer. */
export async function appRoute(server: BridgeServer, request: Request, options: RequireOptions = {}): Promise<Response> {
  let setCookie: readonly string[] = [];
  let response: Response;
  try {
    const resolved = await server.session.resolve(request);
    setCookie = resolved?.setCookie ?? [];
    const headers = new Headers(request.headers);
    if (resolved?.authorization) headers.set('authorization', resolved.authorization);
    const actor = await server.require({ headers, method: request.method }, options);
    response = Response.json({ caller: actor?.kind ?? null, id: actor?.id ?? null, email: resolved?.actor?.email ?? null });
  } catch (error) {
    if (!(error instanceof BridgeRefusal)) throw error;
    response = error.response();
  }
  for (const line of setCookie) response.headers.append('set-cookie', line);
  return response;
}

/** Signs a person in through the session routes, as the page and Bridge's sign-in steps do. */
export async function signIn(bridge: SessionStandIn, server: BridgeServer, jar: Jar, options: { person?: Person; returnTo?: string; address?: string } = {}): Promise<Response> {
  const started = await server.session.handle(requestTo('/auth/session/start', jar, { method: 'POST', body: { returnTo: options.returnTo ?? '/dashboard' } }), { address: options.address ?? '203.0.113.7' });
  if (started === null || started.status !== 200) throw new Error(`start answered ${String(started?.status)}: ${await started?.text()}`);
  jar.take(started);
  const { request } = (await started.json()) as { request: string };
  const back = new URL(bridge.approve(request, options.person));
  const returned = await server.session.handle(requestTo(`${back.pathname}${back.search}`, jar));
  if (returned === null) throw new Error('callback not handled');
  jar.take(returned);
  return returned;
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks until `done` says yes, or gives up after about two seconds. */
export async function until<T>(ask: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await ask();
  for (let tries = 0; !done(value) && tries < 100; tries += 1) {
    await tick(20);
    value = await ask();
  }
  return value;
}
