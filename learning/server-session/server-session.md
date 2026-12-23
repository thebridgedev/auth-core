# A sign-in session on your server

For an app whose server builds pages: SvelteKit, Next.js, Angular SSR. Without it the person's tokens live only in the browser, so a page built on the server cannot know who is asking. With it, the app's server signs the person in itself, and every request, the first one included, carries a session the server can check.

The framework packages (bridge-svelte, bridge-nextjs, bridge-angular) wire this up for you. This guide is for the developer of one of those packages, or of a server that uses `@nebulr-group/bridge-auth-core/server` directly.

## How it works

1. The page asks its own server to start: `POST /auth/session/start` with `{ returnTo }`.
2. The server makes a PKCE pair and a `state`, and asks Bridge for a sign-in request with its app key. It keeps the verifier, the state and `returnTo` in a sealed flow cookie that lives 10 minutes, and answers `{ request, url }`.
3. The page runs the sign-in steps on that request: Bridge's hosted page (`url`), or the app's own sign-in components with the request id. Every way of signing in works the same: password, email code, sign-in link, passkey, social, company login.
4. Bridge sends the browser to `GET /auth/session/callback` with `code`, `state` and `iss`. The server checks the state against the flow cookie and the issuer, trades the code with the verifier and its app key, writes the two session cookies, and redirects to `returnTo` at once, with no referrer.
5. From then on, every request carries the cookies. `server.session.resolve(request)` renews the access token when needed and checks it like any bearer.

The refresh token never reaches the page. The page gets only 5-minute access tokens, from `POST /auth/session/token`, for Bridge's components and Live.

## Set it up

```ts
import { BridgeRefusal, createBridgeServer } from '@nebulr-group/bridge-auth-core/server';

const bridge = createBridgeServer({ issuer: process.env.BRIDGE_ISSUER, appKey: process.env.BRIDGE_APP_KEY, session: { secret: [sessionSecret] } });
```

`session.secret` is the app's own list of secrets that seal the cookies, separate from the app key: at least one, each at least 32 characters (32 random bytes, base64, is a good one), kept in the server's secrets. Without it, or without the app key, `createBridgeServer` refuses to start with a `[bridge] …` message, so a server that could seal no cookie never runs quietly. (A framework package does this check when the app starts, never while it builds.)

On the page, turn on server session mode in the browser client:

```ts
const bridge = createBridge({ issuer, serverSession: true }); // or a path, which must equal the server's session.base
```

`serverSession` is `true` for the routes at `/auth/session`, or a path that must equal the server's `session.base` when that moved them. It takes the page's 5-minute access tokens from `POST /auth/session/token`, switches workspace through `/workspace` and signs out through `/sign-out`. It keeps nothing in `localStorage` (the keys of a session the browser kept itself before are removed), never trades a sign-in code, and tabs still share one session. When a sign-out could not reach Bridge, the page is signed out and an `error` event says the session may still be open there.

Register `https://<your app>/auth/session/callback` as a sign-in return of the app (on `http://localhost` any port works for an app in Development mode).

Then, once per request, before your routes:

```ts
export async function handle(request: Request, clientAddress: string): Promise<Response> {
  // 1. The session routes.
  const answered = await bridge.session.handle(request, { address: clientAddress });
  if (answered) return answered;

  // 2. The session for this request.
  let resolved;
  try {
    resolved = await bridge.session.resolve(request);
  } catch (error) {
    if (error instanceof BridgeRefusal) return error.response(); // 403 cross-site, or 503 while Bridge cannot renew
    throw error;
  }
  const headers = new Headers(request.headers);
  if (resolved?.authorization) headers.set('authorization', resolved.authorization);

  // 3. Your routes, with the same calls as for any bearer.
  const response = await routes({ headers, method: request.method, actor: resolved?.actor ?? null });

  // 4. New or cleared cookies.
  for (const line of resolved?.setCookie ?? []) response.headers.append('set-cookie', line);
  return response;
}
```

In a route:

```ts
const caller = await bridge.require({ headers, method }, { featureFlag: 'reports' });
const sensitive = await bridge.require({ headers, method }, { featureFlag: 'payroll', strict: true });
const flags = await bridge.flags.forRequest({ headers });
```

`require` and the flag reads do not change: the session only puts the access token on the request as `Authorization: Bearer`.

## What `resolve` answers

`null` when the request has no session cookie of this app, or brings its own `Authorization` or `x-api-key` (that credential always wins, so backends and scripts are answered as before). Otherwise:

| Field | What it is |
|---|---|
| `actor` | Who is signed in, read from the verified access token, with the person's `email`, `role` and `privileges` (for display and your own choices; feature flags stay the recommended gate). Null when the session ended or cannot be checked right now. |
| `authorization` | `Bearer <access token>` to put on the request. After an ended session it is still the old token, so `require` answers `401 revoked`, as for any bearer. |
| `setCookie` | A string array of `Set-Cookie` lines, one cookie each, to add to the response as they are: new cookies after a renewal, or the session's cookies cleared. Empty when nothing changed. |

Put the session state (never a token) into what the page is built with: the actor's id, workspace, email, role and privileges. A token is never part of rendered output. On the page the role and privileges are never a security check: your server must check again (with a flag or the server Actor's privileges), and they change at the next token renewal (minutes), not at once.

## The cookies

| | Refresh cookie | Access cookie |
|---|---|---|
| Name | `__Host-bridge-rt-<h>` | `__Host-bridge-at-<h>` |
| Holds | The refresh token, sealed | The access token as Bridge signed it |
| Lives | To the session's absolute end: the app's own, at most 30 days. A longer one is held to 30 days, with one warning | As long as the token, at most 5 minutes |

`<h>` is the first 8 hex characters of SHA-256 of the app id, so two apps on one host never touch each other's cookies. Both are HttpOnly, Secure, SameSite=Lax, Path=/ and host-only. On `http://localhost`, `127.0.0.1` and `[::1]` they drop the `__Host-` prefix and Secure; plain `http` on any other host refuses to start a session (`misconfigured`).

Sealing is AES-256-GCM through Web Crypto, with a new key for every value (a random salt and HKDF), and is bound to the cookie's name and the issuer, so a value cannot be moved to another cookie or another Bridge environment. It uses only `session.secret`: put a new secret first (`[newest, older]`) to rotate without signing anyone out, and drop the old one once every session has been renewed (30 days at most). Changing the app key signs nobody out.

## Renewal and ending

- The access token is renewed when it has less than a minute left. The refresh token is replaced at every renewal. If the answer with the new one is lost on the way to the browser, the previous one still works once, as long as the new one was never used; a refresh token used after its replacement ends the session (someone else has it).
- One renewal per session at a time. Within one server process, every request of a session that arrives while its renewal is in flight gets that renewal's tokens, and a workspace switch waits for it. Bridge keeps one live chain: of two renewals that race with the same refresh token, the later one retires the earlier one's new token, and that token, used later, ends the session.
- Across separate processes or serverless instances, renewals cannot be put in line in memory. There a race is still safe: the losing reply is never used (the browser keeps one cookie), and the previous refresh token stays valid until its replacement is used.
- A session ended anywhere (sign out everywhere, "Not you?", an admin), a member removed from the workspace, or a plan change is on the app's revocation list: the next request is refused within about a second (Live) or ten seconds (polling), and the cookies are cleared.
- While Bridge cannot be reached, reads are served from a revocation list up to 5 minutes old and writes from one up to 90 seconds old. An access token that needs renewing while Bridge cannot be reached answers `503`.

## Sign-out and workspaces

`POST /auth/session/sign-out` with `{ redirectTo }` (a path on the app) ends the session at Bridge, clears the cookies and answers `{ ended, redirectTo }`. When Bridge cannot be reached, `ended` is `false`: say so to the person. The server keeps trying to end it in the background for a little while.

`POST /auth/session/workspace` with `{ workspace }` switches the session's workspace with a renewal that names it, and answers like the token route. When the workspace asks for more assurance, Bridge's refusal comes back as it is, and the session stays as it was.

## Cross-site requests

Every session route, and every write known only by the cookies (`POST`, `PUT`, `PATCH`, `DELETE` without `Authorization` or `x-api-key`), needs the app's own `Origin`, or `Sec-Fetch-Site: same-origin` when no `Origin` comes. Anything else is `403 cross-site`. `GET` requests must not change anything; the callback is the one exception, and it only finishes a sign-in this browser started. `start` is limited to 10 a minute per client address (`429 too-many`, with `Retry-After`).

## Behind a proxy

When a proxy hides the public address from the request (`http://10.0.0.5:3000` instead of `https://app.example.com`), pass `session: { origin: 'https://app.example.com' }`. The cross-site check, the sign-in return and the cookies' rules use it.
