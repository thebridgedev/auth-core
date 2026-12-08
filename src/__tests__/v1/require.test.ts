import { describe, expect, it } from 'vitest';
import { BridgeError } from '../../core/errors.js';
import { FlagSet } from '../../flags.js';
import { BridgeRefusal, requireCaller, type RequireDeps, type RequireOptions } from '../../server/require.js';
import { BACKEND_CREDENTIALS, CREDENTIAL_HEADERS, type Route, type Row } from '../conformance/backend-credentials.js';

/**
 * Naming table D3: `server.require` is the one server sign-in check. It decides as bridge-nestjs 1.0, the reference for
 * every backend, so it runs the same rows (TBP-412), copied unchanged from bridge-nestjs. Bridge stands in exactly as
 * in bridge-nestjs's test: what it answers for each credential is the row's; what `require` does with it is tested.
 */

type Caller = { kind: string; id: string };
const person: Caller = { kind: 'person', id: 'usr-1' };
const job: Caller = { kind: 'job', id: 'job-1' };
const appKey: Caller = { kind: 'app_key', id: 'app-key-1' };
const workspaceKey: Caller = { kind: 'service_account_key', id: 'ws-key-1' };

const problem = (status: number, type: string, extra: Record<string, unknown> = {}) => ({ type: `urn:bridge:problem:${type}`, title: type, status, detail: type, ...extra });
const locked = new BridgeError('plan-required', 'Locked for payment.', { status: 402, code: 'billing-locked', problem: problem(402, 'billing-locked', { reason: 'billing_locked', billing: { access: 'payment_due' } }) });
const notActive = new BridgeError('forbidden', 'Suspended.', { status: 403, code: 'workspace-not-active', problem: problem(403, 'workspace-not-active', { standing: 'suspended' }) });

const OPTIONS: Record<Route, RequireOptions> = {
  gated: { featureFlag: 'reports' },
  ungated: {},
  open: { public: true },
  'people-only': { accept: 'jwt', featureFlag: 'reports' },
  'keys-only': { accept: 'api_token', featureFlag: 'reports' },
};

function header(headers: unknown, name: string): string | undefined {
  return (headers as Record<string, string | undefined>)[name];
}

/** Bridge, standing in: answers each credential as bridge-nestjs's stand-in does. */
function bridgeFor(row: Row): RequireDeps<Caller> {
  const off = row.offBy === 'plan' ? { metadata: { entitlement: 'reports' } } : {};
  const flagSet = (on = row.flagOn ?? true) => new FlagSet(new Map([['reports', { key: 'reports', value: on, reason: 'TARGETING_MATCH', ...(on ? {} : off) }]]));
  return {
    check: async (checked) => {
      const bearer = header(checked.headers, 'authorization');
      const key = header(checked.headers, 'x-api-key');
      const write = (checked.method ?? 'GET') !== 'GET';
      if (bearer === 'Bearer person-token') {
        if (write && row.workspace === 'locked') return { ok: false, error: locked };
        if (write && row.workspace === 'suspended') return { ok: false, error: notActive };
        return { ok: true, actor: person };
      }
      if (bearer === 'Bearer job-token') return { ok: true, actor: job };
      if (bearer === 'Bearer expired-token') return { ok: false, error: new BridgeError('signed-out', 'Expired.', { status: 401, code: 'expired' }) };
      if (bearer === 'Bearer silent-token') return { ok: false, error: new BridgeError('unavailable', 'No answer.', { status: 503, code: 'workspace-state-unavailable', problem: problem(503, 'unavailable') }) };
      if (bearer === 'Bearer revoked-token' || key === 'revoked-key') return { ok: false, error: new BridgeError('signed-out', 'Revoked.', { status: 401, code: 'revoked' }) };
      if (bearer === 'Bearer any-token' || key === 'any-key') return { ok: false, error: new BridgeError('unavailable', 'Behind.', { status: 503, code: 'unavailable' }) };
      if (key === 'app-key') return { ok: true, actor: appKey };
      if (key === 'workspace-key') return { ok: true, actor: workspaceKey };
      return { ok: false, error: new BridgeError('signed-out', 'No.', { status: 401, code: 'inactive' }) };
    },
    forRequest: async (asked, _hints, options) => (header(asked.headers, 'x-api-key') === 'workspace-key' && options.workspace !== 'ws-1' ? flagSet(false) : flagSet()),
    forVisitor: async () => new FlagSet(),
  };
}

/** The answer a server gives: the caller as JSON, or the refusal's own response. */
async function answer(row: Row): Promise<Response> {
  const request = { headers: { ...CREDENTIAL_HEADERS[row.credential] }, method: row.method ?? 'GET' };
  try {
    const { actor } = await requireCaller(bridgeFor(row), request, OPTIONS[row.route]);
    return Response.json({ caller: actor?.kind ?? null });
  } catch (error) {
    if (error instanceof BridgeRefusal) return error.response();
    throw error;
  }
}

describe('server.require (D3): the backend credentials reference (TBP-412)', () => {
  it.each(BACKEND_CREDENTIALS.map((row) => [row.line, row] as const))('%s', async (_line, row) => {
    const response = await answer(row);
    const body = (await response.json()) as Record<string, unknown>;
    expect({ status: response.status, code: body['code'] }).toEqual({ status: row.status, code: row.code ?? body['code'] });
    if (row.message !== undefined) expect(String(body['message'])).toContain(row.message);
    if (row.caller !== undefined) expect(body['caller']).toBe(row.caller);
    if (row.type !== undefined) expect(body['type']).toBe(row.type);
    if (row.flag !== undefined) expect(body['flag']).toBe(row.flag);
    for (const [name, part] of Object.entries(row.headers ?? {})) expect(String(response.headers.get(name))).toContain(part);
  });
});

describe('server.require: the refusal it throws', () => {
  it('is a BridgeError with the status, the code and a kind', async () => {
    const error = await requireCaller(bridgeFor({ line: '', credential: 'none', route: 'gated', status: 401 }), { headers: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BridgeRefusal);
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ kind: 'signed-out', status: 401, name: 'BridgeRefusal', headers: { 'WWW-Authenticate': 'Bearer' } });
  });

  it('refuses an accept value it does not know, rather than taking either', async () => {
    await expect(requireCaller(bridgeFor({ line: '', credential: 'person', route: 'gated', status: 200 }), { headers: CREDENTIAL_HEADERS.person }, { accept: 'both' as never })).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('reads the flags once, and a workspace check on a write is not asked again', async () => {
    let reads = 0;
    const checkedFlags = new FlagSet(new Map([['reports', { key: 'reports', value: true, reason: 'STATIC' }]]));
    const deps: RequireDeps<Caller> = {
      check: async () => ({ ok: true, actor: person, flags: checkedFlags }),
      forRequest: async () => {
        reads += 1;
        return checkedFlags;
      },
      forVisitor: async () => new FlagSet(),
    };
    const decided = await requireCaller(deps, { headers: CREDENTIAL_HEADERS.person, method: 'POST' }, { featureFlag: 'reports' });
    await decided.flags();
    expect(reads).toBe(0);
  });
});
