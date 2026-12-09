import type { Endpoints } from '../core/discovery.js';
import { call, type Fetch } from '../core/http.js';
import { ROUTES } from '../core/routes.js';
import { secureUrl } from '../core/urls.js';
import { base64urlText, randomId } from '../core/util.js';
import type { WebSocketFactory, WebSocketLike } from '../live.js';
import type { RevocationNotice, RevocationNotices } from '../verifier/index.js';

/**
 * Bridge's "the revocation list changed" notices, for the app's own server:
 * one WebSocket to Bridge's Live, joined to the app's server
 * channel, `/server/<app>`, which only the app's own servers may join.
 *
 * The server asks Bridge for a join ticket with the app key (the key goes only
 * to Bridge's API, never to the socket), connects, and joins with the ticket.
 * Each notice names a lane and how far it goes now; a gap in the channel's
 * numbering, a "many changed", or a notice it cannot read means "fetch every
 * lane". It says `connected(true)` once joined and `connected(false)` when the
 * socket drops, goes silent past its keep-alive, or cannot be opened, and
 * tries again with a fresh ticket, waiting longer each time (1 s up to 5
 * minutes; back to 1 s only after a minute joined). While Live is off for the
 * app, or the key is refused, it asks again every 10 minutes.
 *
 * Notices are hints only: the puller that listens fetches the signed list and
 * believes nothing else.
 */
export interface LiveRevocationNoticesOptions {
  readonly endpoints: () => Promise<Endpoints>;
  /** For the ticket: the app's key goes only in its `x-api-key` header. */
  readonly fetch: Fetch;
  readonly appKey: string;
  /** @default the global WebSocket */
  readonly websocket?: WebSocketFactory | null;
  readonly log?: (message: string, details?: Record<string, unknown>) => void;
}

interface Ticket {
  readonly ticket?: unknown;
  readonly channel?: unknown;
  readonly connection?: { readonly kind?: unknown; readonly endpoint?: unknown; readonly host?: unknown } | null;
}

const SOCKET_PROTOCOL = 'aws-appsync-event-ws';
const NO_TOKEN = 'anonymous';
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 5 * 60_000;
const OFF_RETRY_MS = 10 * 60_000;
// A connection counts as working, and the wait before the next attempt goes back to a second, only after this long joined.
const STABLE_AFTER_MS = 60_000;
const LANE_RECORD = /^lanes\/([a-z][a-z0-9-]{0,49})$/;
const MANY_CHANGED = 'bridge.live.many_changed';

function defaultWebSocket(): WebSocketFactory | null {
  const Socket = (globalThis as { WebSocket?: new (url: string, protocols: string[]) => WebSocketLike }).WebSocket;
  return Socket === undefined ? null : (url, protocols) => new Socket(url, protocols);
}

function parsed(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** What one frame on the channel asks of the puller: a lane up to a number, or every lane. */
export function noticeOfFrame(raw: unknown): { readonly seq: number | null; readonly notice: RevocationNotice } {
  const frame = parsed(raw) as { seq?: unknown; notice?: { type?: unknown; record?: unknown; version?: unknown } } | null;
  const seq = typeof frame?.seq === 'number' && Number.isSafeInteger(frame.seq) ? frame.seq : null;
  const notice = frame?.notice;
  const lane = typeof notice?.record === 'string' ? LANE_RECORD.exec(notice.record)?.[1] : undefined;
  if (notice?.type !== MANY_CHANGED && lane !== undefined && typeof notice?.version === 'number' && Number.isSafeInteger(notice.version) && notice.version > 0) {
    return { seq, notice: { lane, seq: notice.version } };
  }
  // "Many changed", or a notice this version cannot read: something changed, so every lane is fetched.
  return { seq, notice: { all: true } };
}

export function liveRevocationNotices(options: LiveRevocationNoticesOptions): RevocationNotices {
  const websocket = options.websocket === undefined ? defaultWebSocket() : options.websocket;
  const log = options.log ?? (() => {});
  return {
    listen(handlers) {
      let stopped = false;
      let socket: WebSocketLike | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let keepAlive: ReturnType<typeof setTimeout> | null = null;
      let stable: ReturnType<typeof setTimeout> | null = null;
      let retryMs = RETRY_MIN_MS;
      let joined = false;
      let lastSeq: number | null = null;
      let attempt = 0;

      const say = (connected: boolean) => {
        if (connected === joined) return;
        joined = connected;
        handlers.connected(connected);
      };
      const later = (ms: number) => {
        if (stopped) return;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => void connect(), ms);
        (timer as { unref?: () => void }).unref?.();
      };
      const drop = (why: string, retryIn?: number) => {
        const was = socket;
        socket = null;
        attempt += 1;
        if (keepAlive !== null) clearTimeout(keepAlive);
        keepAlive = null;
        if (stable !== null) clearTimeout(stable);
        stable = null;
        if (was !== null) {
          was.onopen = was.onmessage = was.onclose = was.onerror = null;
          try {
            was.close(1000, 'done');
          } catch {
            // Already closed.
          }
        }
        say(false);
        if (stopped) return;
        const wait = retryIn ?? retryMs;
        if (retryIn === undefined) retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
        log('Revocation notices: not connected; the list is polled meanwhile', { why, retryInMs: wait });
        later(wait);
      };
      const silentFor = (ms: number, current: number) => {
        if (keepAlive !== null) clearTimeout(keepAlive);
        keepAlive = setTimeout(() => {
          if (current === attempt) drop('the connection went silent');
        }, ms);
        (keepAlive as { unref?: () => void }).unref?.();
      };

      async function connect(): Promise<void> {
        timer = null;
        if (stopped) return;
        const current = ++attempt;
        if (websocket === null) {
          log('Revocation notices: this runtime has no WebSocket; the list is polled', {});
          return;
        }
        let made: Ticket | null;
        try {
          const endpoints = await options.endpoints();
          // An issuer without Live: the list is polled, as it always was. Nothing to say.
          if (!endpoints.offers(ROUTES.liveServerTicket)) return;
          made = (await call<Ticket>(options.fetch, endpoints.url(ROUTES.liveServerTicket), { method: 'POST', apiKey: options.appKey, body: {} })).body ?? null;
        } catch (error) {
          // The key refused (revoked, or not this app's): asking again every few seconds would change nothing.
          const status = (error as { status?: unknown } | null)?.status;
          const refused = status === 401 || status === 403;
          if (current === attempt) drop(`no join ticket: ${error instanceof Error ? error.message : 'Bridge did not answer'}`, refused ? OFF_RETRY_MS : undefined);
          return;
        }
        if (stopped || current !== attempt) return;
        const ticket = typeof made?.ticket === 'string' ? made.ticket : null;
        const channel = typeof made?.channel === 'string' ? made.channel : null;
        const connection = made?.connection;
        if (connection?.kind !== 'appsync-events') return drop('Live is off for this app', OFF_RETRY_MS);
        // The ticket goes into the subscribe frame: never over a socket that is not wss (ws only on localhost).
        const endpoint = secureUrl(connection.endpoint, 'wss:');
        const host = typeof connection.host === 'string' && connection.host !== '' ? connection.host : null;
        if (ticket === null || channel === null || endpoint === null || host === null) return drop("Bridge's answer names no usable connection", OFF_RETRY_MS);
        const url = /\/event\/realtime\/?$/.test(endpoint) ? endpoint : `${endpoint}/event/realtime`;
        const header = `header-${base64urlText(JSON.stringify({ host, Authorization: NO_TOKEN }))}`;
        let opened: WebSocketLike;
        try {
          opened = (websocket as WebSocketFactory)(url, [SOCKET_PROTOCOL, header]);
        } catch (error) {
          return drop(`the socket could not be opened: ${error instanceof Error ? error.message : 'unknown'}`);
        }
        socket = opened;
        const subscription = randomId();
        opened.onopen = () => opened.send(JSON.stringify({ type: 'connection_init' }));
        opened.onerror = () => undefined;
        opened.onclose = () => {
          if (socket === opened) drop('the connection closed');
        };
        opened.onmessage = (event) => {
          if (socket !== opened || stopped) return;
          const message = parsed(event.data) as { type?: unknown; id?: unknown; event?: unknown; connectionTimeoutMs?: unknown } | null;
          if (message === null || typeof message !== 'object') return;
          switch (message.type) {
            case 'connection_ack':
              silentFor(typeof message.connectionTimeoutMs === 'number' && message.connectionTimeoutMs > 0 ? message.connectionTimeoutMs : 300_000, current);
              opened.send(JSON.stringify({ type: 'subscribe', id: subscription, channel, authorization: { host, Authorization: `Bearer ${ticket}` } }));
              return;
            case 'ka':
              silentFor(typeof message.connectionTimeoutMs === 'number' && message.connectionTimeoutMs > 0 ? message.connectionTimeoutMs : 300_000, current);
              return;
            case 'subscribe_success':
              if (message.id !== subscription) return;
              if (stable !== null) clearTimeout(stable);
              stable = setTimeout(() => {
                if (current === attempt) retryMs = RETRY_MIN_MS;
              }, STABLE_AFTER_MS);
              (stable as { unref?: () => void }).unref?.();
              lastSeq = null;
              say(true);
              // Anything written between the ticket and the join.
              handlers.notice({ all: true });
              return;
            case 'subscribe_error':
              if (message.id === subscription) drop('the join was refused');
              return;
            case 'data': {
              if (message.id !== subscription) return;
              const events = Array.isArray(message.event) ? (message.event as unknown[]) : [message.event];
              for (const raw of events) {
                const { seq, notice } = noticeOfFrame(raw);
                // A gap in the channel's numbering: notices were missed, so every lane is fetched.
                const gap = seq !== null && lastSeq !== null && seq > lastSeq + 1;
                if (seq !== null) lastSeq = lastSeq === null ? seq : Math.max(lastSeq, seq);
                handlers.notice(gap ? { all: true } : notice);
              }
              return;
            }
            case 'connection_error':
            case 'error':
              drop('Live answered with an error');
              return;
            default:
              return;
          }
        };
      }

      void connect();
      return () => {
        stopped = true;
        if (timer !== null) clearTimeout(timer);
        timer = null;
        drop('stopped');
      };
    },
  };
}

/**
 * Whether this runtime can hold a long-lived connection to Bridge's Live: a
 * WebSocket client, and not an edge or serverless runtime, where a function
 * lives for one request and the list is polled instead.
 */
export function canHoldConnection(env: Readonly<Record<string, string | undefined>> | undefined = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env): boolean {
  const global = globalThis as { WebSocket?: unknown; EdgeRuntime?: unknown; navigator?: { userAgent?: unknown }; Deno?: { env?: unknown } };
  if (typeof global.WebSocket !== 'function') return false;
  // Vercel and Next.js edge, Cloudflare Workers.
  if (global.EdgeRuntime !== undefined) return false;
  if (global.navigator?.userAgent === 'Cloudflare-Workers') return false;
  if (env === undefined) return false;
  // Serverless functions: AWS Lambda (and Netlify, Amplify on it), Vercel, Google Cloud Functions and Cloud Run, Azure Functions, Deno Deploy.
  // Cloud Run too: it may scale to nothing and slows a container between requests.
  const serverless = ['AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'VERCEL', 'NETLIFY', 'FUNCTION_TARGET', 'FUNCTIONS_WORKER_RUNTIME', 'K_SERVICE', 'DENO_DEPLOYMENT_ID'];
  return !serverless.some((name) => env[name] !== undefined && env[name] !== '');
}
