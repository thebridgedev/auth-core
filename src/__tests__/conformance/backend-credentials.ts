// COPIED from bridge-nestjs bridge-nestjs/test/conformance/backend-credentials.ts (commit 25f94e0, TBP-412), the reference.
// Change it there first, then copy it here unchanged; backend-credentials.test.ts checks every row against server.require.

/**
 * The backend credentials reference (TBP-412), as data: what every backend 1.0 package accepts and refuses. bridge-nestjs
 * 1.0 is the reference; each backend port (the Next.js server helper, Express) runs these same rows against its own
 * routes and must give the same status, code, message and headers. A row it cannot meet is a gap: fixed in
 * bridge-nestjs first, then ported. The readable version of the same list is "Backend credentials", beside the naming
 * table (TBP-840).
 *
 * Words: a "person" sends `Authorization: Bearer <token>` (a job's token counts as a person's); a key sends `x-api-key`
 * (the app key, or a workspace key that names its workspace in `Bridge-Workspace`). A route accepts a person, a key, or
 * either (`accept`: `jwt`, `api_token`, `any`). A gated route needs the flag `reports`; an ungated route has no flag
 * gate; an open route is marked public by the developer.
 *
 * Bridge is a stand-in when a package runs these rows: each credential below says what Bridge answers for it. What is
 * tested is what the package does with that answer. The codes of a credential that does not check out are auth-core's
 * verifier reasons (`expired`, `revoked`, `inactive`, ...), the same in every package because every package uses
 * auth-core.
 */

export type Credential =
  | 'none'
  | 'person'
  /** A job's token (`Authorization: Bearer`): a caller like a person, never a key. */
  | 'job'
  | 'app-key'
  /** A workspace key, sent with `Bridge-Workspace: ws-1`. Bridge has the flag on for it only when asked for ws-1. */
  | 'workspace-key'
  /** A key of another app, or one that is not a key at all: Bridge says it is not active (`inactive`). */
  | 'other-app-key'
  /** A key that was revoked: on the revocation list. */
  | 'revoked'
  /** A person's token whose session was ended: on the revocation list. */
  | 'revoked-session'
  /** A person's token past its expiry. */
  | 'expired'
  /** Bridge cannot be checked (the revocation list is too far behind, or Bridge does not answer). */
  | 'bridge-down'
  /** A person's write while Bridge does not answer the workspace check within the SDK's 10 second limit (TBP-1041). */
  | 'bridge-silent'
  /** A person's token and a key that does not check out, both on the same request. */
  | 'person-and-bad-key'
  /** A person's token and the app key, both good, on the same request. */
  | 'person-and-key'
  /** A token that does not check out and the app key, on the same request. */
  | 'bad-token-and-key';

export type Route = 'gated' | 'ungated' | 'open' | 'people-only' | 'keys-only';

export interface Row {
  readonly line: string;
  readonly credential: Credential;
  readonly route: Route;
  readonly method?: 'GET' | 'POST';
  /** The flag `reports` for this caller. @default true */
  readonly flagOn?: boolean;
  /** When the flag is off: why. `plan` is a plan feature the workspace lacks (an upgrade turns it on). @default 'rule' */
  readonly offBy?: 'rule' | 'plan';
  /** The caller's workspace. @default 'active' */
  readonly workspace?: 'active' | 'suspended' | 'locked';
  readonly status: number;
  /** The body's `code`, where the reference names one. */
  readonly code?: string;
  /** Part of the body's `message`, where the reference names one. */
  readonly message?: string;
  /** The body's `type`, for a refusal answered as a problem (RFC 9457). */
  readonly type?: string;
  /** The body's `flag`, for a feature refusal. */
  readonly flag?: string;
  /** Response headers the answer must carry: each value is part of the header's value. */
  readonly headers?: Readonly<Record<string, string>>;
  /** For a 200: the kind of caller the handler sees; null when it sees none. */
  readonly caller?: 'person' | 'job' | 'app_key' | 'service_account_key' | null;
}

export const BACKEND_CREDENTIALS: readonly Row[] = [
  // Accepts
  { line: 'accepts a signed-in person on a gated route', credential: 'person', route: 'gated', status: 200, caller: 'person' },
  { line: 'accepts a job\'s token like a person\'s, never as a key', credential: 'job', route: 'ungated', status: 200, caller: 'job' },
  { line: 'accepts the app key on a gated route', credential: 'app-key', route: 'gated', status: 200, caller: 'app_key' },
  { line: 'accepts a workspace key on a gated route, its flags read for the workspace it names', credential: 'workspace-key', route: 'gated', status: 200, caller: 'service_account_key' },
  { line: 'a route for people only takes no key', credential: 'app-key', route: 'people-only', status: 401, message: 'needs a signed-in person', headers: { 'www-authenticate': 'Bearer' } },
  { line: 'a route for keys only takes no person', credential: 'person', route: 'keys-only', status: 401, message: 'needs a key', headers: { 'www-authenticate': 'Bearer' } },
  // When both come, only the accepted header counts
  { line: 'both on a route for either: the token decides', credential: 'person-and-bad-key', route: 'gated', status: 200, caller: 'person' },
  { line: 'both on a route for either: the token decides, even one that does not check out', credential: 'bad-token-and-key', route: 'gated', status: 401, code: 'expired' },
  { line: 'both on a route for people only: only the token counts', credential: 'person-and-bad-key', route: 'people-only', status: 200, caller: 'person' },
  { line: 'both on a route for keys only: only the key counts', credential: 'person-and-key', route: 'keys-only', status: 200, caller: 'app_key' },
  { line: 'both on a route for keys only: a bad token beside a good key is never read', credential: 'bad-token-and-key', route: 'keys-only', status: 200, caller: 'app_key' },
  // Refuses: no credential
  { line: 'no credential: 401, with the message for either', credential: 'none', route: 'gated', status: 401, message: 'needs a credential', headers: { 'www-authenticate': 'Bearer' } },
  { line: 'no credential on a route for people: 401, saying a person is needed', credential: 'none', route: 'people-only', status: 401, message: 'needs a signed-in person' },
  { line: 'no credential on a route for keys: 401, saying a key is needed', credential: 'none', route: 'keys-only', status: 401, message: 'needs a key' },
  { line: 'no credential on an open route: through, with no caller', credential: 'none', route: 'open', status: 200, caller: null },
  // Checks
  { line: 'a credential that does not check out: 401 with the verifier\'s reason', credential: 'other-app-key', route: 'gated', status: 401, code: 'inactive', message: 'The credential is not valid', headers: { 'www-authenticate': 'error="invalid_token"' } },
  { line: 'a token past its expiry: 401 expired', credential: 'expired', route: 'gated', status: 401, code: 'expired', message: 'The credential is not valid' },
  { line: 'a revoked key: 401 revoked', credential: 'revoked', route: 'gated', status: 401, code: 'revoked', message: 'Access was taken away', headers: { 'www-authenticate': 'Access was taken away' } },
  { line: 'an ended session: 401 revoked', credential: 'revoked-session', route: 'gated', status: 401, code: 'revoked', message: 'Access was taken away' },
  { line: 'a credential that does not check out on an open route: ignored, never trusted', credential: 'other-app-key', route: 'open', status: 200, caller: null },
  { line: 'while Bridge cannot be checked: 503, never yes', credential: 'bridge-down', route: 'gated', status: 503, message: 'cannot be checked right now', headers: { 'retry-after': '5' } },
  { line: 'Bridge does not answer for 10 seconds: a person\'s write answers 503 in time, never hangs', credential: 'bridge-silent', route: 'gated', method: 'POST', status: 503, type: 'urn:bridge:problem:unavailable', headers: { 'retry-after': '5' } },
  // Gates
  { line: 'a key on a route with no flag gate: 403 KEY_ROUTE_NOT_OPEN', credential: 'app-key', route: 'ungated', status: 403, code: 'KEY_ROUTE_NOT_OPEN', message: 'only when a flag gates it' },
  { line: 'a key on a route the developer opened: through', credential: 'app-key', route: 'open', status: 200, caller: 'app_key' },
  { line: 'a person on a route with no flag gate: through', credential: 'person', route: 'ungated', status: 200, caller: 'person' },
  { line: 'a flag that is off, for a person: 403 with the feature-refusal body', credential: 'person', route: 'gated', flagOn: false, status: 403, code: 'FEATURE_OFF', flag: 'reports', message: "Feature flag 'reports' is not enabled" },
  { line: 'a flag that is off, for a key: 403 with the feature-refusal body', credential: 'app-key', route: 'gated', flagOn: false, status: 403, code: 'FEATURE_OFF', flag: 'reports' },
  { line: 'a flag the plan keeps off: 402 FEATURE_NOT_IN_PLAN, the feature-refusal body with the problem', credential: 'person', route: 'gated', flagOn: false, offBy: 'plan', status: 402, code: 'FEATURE_NOT_IN_PLAN', flag: 'reports', type: 'urn:bridge:problem:entitlement-missing' },
  // The workspace
  { line: 'a write to a workspace locked for payment: 402 BILLING_GATE_ENGAGED', credential: 'person', route: 'gated', method: 'POST', workspace: 'locked', status: 402, code: 'BILLING_GATE_ENGAGED' },
  { line: 'a read in a workspace locked for payment: through', credential: 'person', route: 'gated', method: 'GET', workspace: 'locked', status: 200, caller: 'person' },
  { line: 'a write to a workspace that is not active: 403, the problem as the body', credential: 'person', route: 'gated', method: 'POST', workspace: 'suspended', status: 403, type: 'urn:bridge:problem:workspace-not-active' },
];

/** The request headers each credential sends. */
export const CREDENTIAL_HEADERS: Readonly<Record<Credential, Readonly<Record<string, string>>>> = {
  none: {},
  person: { authorization: 'Bearer person-token' },
  job: { authorization: 'Bearer job-token' },
  'app-key': { 'x-api-key': 'app-key' },
  'workspace-key': { 'x-api-key': 'workspace-key', 'bridge-workspace': 'ws-1' },
  'other-app-key': { 'x-api-key': 'another-apps-key' },
  revoked: { 'x-api-key': 'revoked-key' },
  'revoked-session': { authorization: 'Bearer revoked-token' },
  expired: { authorization: 'Bearer expired-token' },
  'bridge-down': { 'x-api-key': 'any-key' },
  'bridge-silent': { authorization: 'Bearer silent-token' },
  'person-and-bad-key': { authorization: 'Bearer person-token', 'x-api-key': 'another-apps-key' },
  'person-and-key': { authorization: 'Bearer person-token', 'x-api-key': 'app-key' },
  'bad-token-and-key': { authorization: 'Bearer expired-token', 'x-api-key': 'app-key' },
};
