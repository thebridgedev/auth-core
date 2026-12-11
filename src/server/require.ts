/**
 * `server.require(request, options)`: the one server sign-in check.
 *
 * It decides a route the way bridge-nestjs 1.0's guard does, the reference for every backend (the backend credentials
 * reference): which credential counts, the check through the verifier, a key refused on a route no flag gates,
 * the flag gate, and the workspace's refusals for a write. A refusal is thrown as a {@link BridgeRefusal} that carries
 * the exact status, body and headers bridge-nestjs answers, so any server answers it with `refusal.response()`.
 *
 * Runs on Node and edge runtimes, like the rest of this entry.
 */
import { BridgeError, type BridgeErrorKind } from '../core/errors.js';
import { FlagSet } from '../flags.js';
import type { HeadersLike } from '../verifier/index.js';

/** Which credential a route takes: a person's or job's token (`jwt`), a key (`api_token`), or either (`any`). */
export type Accept = 'jwt' | 'api_token' | 'any';

/** A flag, or several: all of them on, or any one of them. */
export type FlagRequirement = string | { readonly all: readonly string[] } | { readonly any: readonly string[] };

/** What a route asks of its caller: the keys of a route rule (the same keys in every Bridge package). */
export interface RequireOptions {
  /** Which credential counts. When both come, only the accepted one is read; for `any`, the token decides. @default 'any' */
  readonly accept?: Accept;
  /**
   * The flag that must be on for the caller, worked out by Bridge for the person or the key. It is also what lets a key
   * in: a key on a route with no `featureFlag` is refused (403 `KEY_ROUTE_NOT_OPEN`) unless the route is `public`.
   */
  readonly featureFlag?: FlagRequirement;
  /**
   * Open to callers with no credential, and to keys with no flag gate. A credential that comes is still checked; one
   * that does not check out is ignored, never trusted. `require` then resolves with null instead of refusing.
   */
  readonly public?: boolean;
  /** Check against the tighter revocation-list limit (`strictLagMs`). @default true for POST, PUT, PATCH and DELETE */
  readonly strict?: boolean;
  /** The request's method, when the request object carries none. A person's write is refused in a workspace that is locked or not active. */
  readonly method?: string;
  /** Where a refusal about the plan sends the caller (the body's `fix`). @default '/subscription' */
  readonly manageRoute?: string;
}

/**
 * A refusal from `server.require`: a {@link BridgeError} that also carries the answer to give, the same status, body and
 * headers as bridge-nestjs 1.0 gives. Answer it as it is: `return refusal.response()`.
 */
export class BridgeRefusal extends BridgeError {
  /** The body to answer with, as JSON. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The headers to answer with, such as `WWW-Authenticate` or `Retry-After`. */
  readonly headers: Readonly<Record<string, string>>;

  constructor(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}, cause?: unknown) {
    const message = typeof body['message'] === 'string' ? body['message'] : typeof body['detail'] === 'string' ? body['detail'] : 'Refused.';
    const code = typeof body['code'] === 'string' ? body['code'] : null;
    super(KIND_FOR[status] ?? 'forbidden', message, { status, code, ...(cause === undefined ? {} : { cause }) });
    (this as { name: string }).name = 'BridgeRefusal';
    this.body = body;
    this.headers = headers;
  }

  /** The answer, as a Fetch `Response` (Next.js route handlers, Hono, any edge runtime). */
  response(): Response {
    const problem = typeof this.body['type'] === 'string' && this.body['type'].startsWith('urn:bridge:problem:') && this.body['code'] === undefined;
    return new Response(JSON.stringify(this.body), {
      status: this.status,
      headers: { 'content-type': problem ? 'application/problem+json' : 'application/json', ...this.headers },
    });
  }
}

const KIND_FOR: Record<number, BridgeErrorKind> = { 401: 'signed-out', 402: 'plan-required', 403: 'forbidden', 503: 'unavailable' };

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_MANAGE_ROUTE = '/subscription';

const KEY_ROUTE_MESSAGE =
  'A key may call this route only when a flag gates it (featureFlag) and the flag is on for the key, or when the route is open (public: true).';

/** Who called, as `check` answers it: only the fields `require` reads. */
interface Caller {
  readonly kind: string;
}

/** What `require` needs from the server: its own `check` and flag reads. */
export interface RequireDeps<A extends Caller> {
  check(request: { headers: HeadersLike; method?: string }, options: { strict?: boolean }): Promise<{ ok: true; actor: A; flags?: FlagSet } | { ok: false; error: BridgeError }>;
  forRequest(request: { headers: HeadersLike }, hints: Record<string, never>, options: { workspace?: string }): Promise<FlagSet>;
  forVisitor(): Promise<FlagSet>;
}

function headerOf(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const key = Object.keys(record).find((each) => each.toLowerCase() === name);
  const value = key === undefined ? undefined : record[key];
  return Array.isArray(value) ? (value[0] as string | undefined) : (value as string | undefined);
}

/** A person (or a job) arrives with a token of its own; every other kind of caller came with a key. */
function isKey(actor: Caller): boolean {
  return actor.kind !== 'person' && actor.kind !== 'job';
}

const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The workspace a key names for its flag results: `Bridge-Workspace`, or `x-tenant-id` as 0.x callers send it. */
function workspaceNamed(headers: HeadersLike): string | undefined {
  const named = (headerOf(headers, 'bridge-workspace') ?? headerOf(headers, 'x-tenant-id'))?.trim();
  return named !== undefined && WORKSPACE_ID.test(named) ? named : undefined;
}

/** Only the header the route accepts, so a second credential can never decide. Null when none of them came. */
function credentialsFor(headers: HeadersLike, accept: Accept): { headers: Record<string, string> } | null {
  const authorization = headerOf(headers, 'authorization');
  const apiKey = headerOf(headers, 'x-api-key');
  const bearer = authorization !== undefined && /^Bearer\s+\S/i.test(authorization) ? authorization : undefined;
  const key = apiKey === undefined || apiKey === '' ? undefined : apiKey;
  if (accept === 'jwt') return bearer === undefined ? null : { headers: { authorization: bearer } };
  if (accept === 'api_token') return key === undefined ? null : { headers: { 'x-api-key': key } };
  if (bearer !== undefined) return { headers: { authorization: bearer } };
  return key === undefined ? null : { headers: { 'x-api-key': key } };
}

function missingMessage(accept: Accept): string {
  if (accept === 'jwt') return 'This endpoint needs a signed-in person: send Authorization: Bearer <token>.';
  if (accept === 'api_token') return 'This endpoint needs a key: send x-api-key.';
  return 'This endpoint needs a credential: Authorization: Bearer <token>, or x-api-key.';
}

/** The refusal for a credential that did not check out, or for the workspace of a write. */
function refusalFor(error: BridgeError, manageRoute: string): BridgeRefusal {
  const problem = error.problem as (Record<string, unknown> & { billing?: Record<string, unknown> }) | null;
  // A workspace locked for payment: 0.9's 402 body (`BILLING_GATE_ENGAGED`), with Bridge's problem beside it.
  if (error.status === 402 && (error.code === 'billing-locked' || error.code === 'BILLING_GATE_ENGAGED' || problem?.['type'] === 'urn:bridge:problem:billing-locked' || problem?.['reason'] === 'billing_locked')) {
    const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
    const billing = problem?.billing;
    return new BridgeRefusal(402, {
      ...(text(problem?.['type']) === undefined ? {} : { type: text(problem?.['type']) }),
      ...(text(problem?.['title']) === undefined ? {} : { title: text(problem?.['title']) }),
      ...(problem === null ? {} : { status: 402 }),
      ...(text(problem?.['detail']) === undefined ? {} : { detail: text(problem?.['detail']) }),
      statusCode: 402,
      code: 'BILLING_GATE_ENGAGED',
      message: 'Billing gate engaged — workspace access is locked',
      reason: 'billing_locked',
      billing: {
        status: text(billing?.['status']) ?? 'past_due',
        gateEngaged: true,
        recoveryUrl: text(billing?.['recoveryUrl']) ?? DEFAULT_MANAGE_ROUTE,
        ...(text(billing?.['access']) === undefined ? {} : { access: text(billing?.['access']) }),
      },
      fix: manageRoute,
    }, {}, error);
  }
  // Bridge's own other refusals for a write (403 workspace not active, 503 cannot be told): the problem as the body.
  if (problem !== null && [402, 403, 503].includes(error.status)) {
    return new BridgeRefusal(error.status, { ...problem }, error.status === 503 ? { 'Retry-After': '5' } : {}, error);
  }
  if (error.status === 503) {
    return new BridgeRefusal(503, { statusCode: 503, error: 'Service Unavailable', message: 'Credentials cannot be checked right now; try again shortly.' }, { 'Retry-After': '5' }, error);
  }
  const code = error.code ?? 'invalid_token';
  const description = code === 'revoked' ? 'Access was taken away' : 'The credential is not valid';
  return new BridgeRefusal(401, { statusCode: 401, error: 'Unauthorized', message: description, code }, { 'WWW-Authenticate': `Bearer error="invalid_token", error_description="${description}"` }, error);
}

/** The first flag that keeps a requirement from being met, or null. For `any`, a flag an upgrade would turn on stands for the refusal. */
function unmetFlag(flags: FlagSet, requirement: FlagRequirement): string | null {
  if (typeof requirement === 'string') return flags.enabled(requirement) ? null : requirement;
  if ('all' in requirement) return requirement.all.find((key) => !flags.enabled(key)) ?? null;
  const keys = requirement.any;
  if (keys.some((key) => flags.enabled(key))) return null;
  return keys.find((key) => flags.reason(key).entitlement !== null) ?? keys[0] ?? '(no flag named)';
}

/** 402 `FEATURE_NOT_IN_PLAN` when the plan keeps the flag off, 403 `FEATURE_OFF` otherwise: bridge-nestjs's feature refusal. */
function featureRefusal(flags: FlagSet, flag: string, manageRoute: string): BridgeRefusal {
  const reason = flags.reason(flag);
  if (reason.entitlement !== null || reason.why === 'plan') {
    const result = flags.all().get(flag);
    const metadata = (result !== undefined && 'metadata' in result ? result.metadata : undefined) ?? {};
    const message = reason.entitlement !== null ? `Your plan does not include '${reason.entitlement}'. Upgrade to use it.` : 'Your plan does not allow this. Upgrade to use it.';
    const metric = typeof metadata['metric'] === 'string' ? metadata['metric'] : undefined;
    return new BridgeRefusal(402, {
      statusCode: 402,
      code: 'FEATURE_NOT_IN_PLAN',
      error: 'Payment Required',
      type: reason.entitlement !== null ? 'urn:bridge:problem:entitlement-missing' : 'urn:bridge:problem:limit-reached',
      title: 'Payment required',
      status: 402,
      detail: message,
      ...(reason.entitlement === null ? { reason: 'limit_reached' } : {}),
      ...(metric === undefined ? {} : { metric }),
      ...(typeof metadata['limit'] === 'number' ? { limit: metadata['limit'] } : {}),
      ...(typeof metadata['used'] === 'number' ? { used: metadata['used'] } : {}),
      message,
      flag,
      ...(reason.entitlement === null ? {} : { feature: reason.entitlement, entitlement: reason.entitlement }),
      ...(reason.why === null ? {} : { why: reason.why }),
      fix: manageRoute,
    });
  }
  return new BridgeRefusal(403, {
    statusCode: 403,
    code: 'FEATURE_OFF',
    error: 'Forbidden',
    message: `Feature flag '${flag}' is not enabled`,
    flag,
    ...(reason.why === null ? {} : { why: reason.why }),
    fix: 'This feature is not available to this caller.',
  });
}

/**
 * The decision behind `server.require`. Resolves with the caller (null only for a `public` route with no credential that
 * checks out) and its flag results, or throws a {@link BridgeRefusal}.
 */
export async function requireCaller<A extends Caller>(
  deps: RequireDeps<A>,
  request: { readonly headers: HeadersLike; readonly method?: string | undefined },
  options: RequireOptions = {},
): Promise<{ actor: A | null; flags: () => Promise<FlagSet> }> {
  const accept = options.accept ?? 'any';
  if (accept !== 'jwt' && accept !== 'api_token' && accept !== 'any') throw new BridgeError('invalid', `accept is 'jwt', 'api_token' or 'any', not '${String(accept)}'.`);
  const open = options.public === true;
  const manageRoute = options.manageRoute || DEFAULT_MANAGE_ROUTE;
  const method = (options.method ?? request.method ?? 'GET').toUpperCase();
  const strict = options.strict ?? WRITES.has(method);
  const credentials = credentialsFor(request.headers, accept);

  let actor: A | null = null;
  let checked: FlagSet | null = null;
  if (credentials === null) {
    if (!open) throw new BridgeRefusal(401, { statusCode: 401, error: 'Unauthorized', message: missingMessage(accept) }, { 'WWW-Authenticate': 'Bearer' });
  } else {
    const result = await deps.check({ headers: credentials.headers, method }, { strict });
    if (result.ok) {
      actor = result.actor;
      // Read for the workspace check on a write: a gate on this request uses it, not a second call.
      checked = result.flags ?? null;
    } else if (!open) {
      throw refusalFor(result.error, manageRoute);
    }
    // An open route: a credential that does not check out is ignored, never trusted.
  }

  let flags: Promise<FlagSet> | null = null;
  const readFlags = (): Promise<FlagSet> => {
    // For the caller that checked out, a person or a key; with no caller, what Bridge shows any visitor.
    if (flags === null) {
      if (actor === null) flags = deps.forVisitor();
      else if (checked !== null) flags = Promise.resolve(checked);
      else {
        const workspace = isKey(actor) ? workspaceNamed(request.headers) : undefined;
        flags = deps.forRequest(credentials as { headers: Record<string, string> }, {}, workspace === undefined ? {} : { workspace });
      }
    }
    return flags;
  };

  // A key is protected by default: on a route no flag gates it is refused, unless the route is open.
  if (actor !== null && isKey(actor) && options.featureFlag === undefined && !open) {
    throw new BridgeRefusal(403, { statusCode: 403, error: 'Forbidden', message: KEY_ROUTE_MESSAGE, code: 'KEY_ROUTE_NOT_OPEN' });
  }
  if (options.featureFlag !== undefined) {
    const results = await readFlags();
    const unmet = unmetFlag(results, options.featureFlag);
    if (unmet !== null) throw featureRefusal(results, unmet, manageRoute);
  }
  return { actor, flags: readFlags };
}
