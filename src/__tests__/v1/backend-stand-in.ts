import { BridgeError } from '../../core/errors.js';
import { FlagSet } from '../../flags.js';
import type { RequireDeps, RequireOptions } from '../../server/require.js';
import type { Route, Row } from '../conformance/backend-credentials.js';

/**
 * Bridge standing in for the backend credentials rows (TBP-412), exactly as in bridge-nestjs's test: what it answers for
 * each credential is the row's. Shared by require.test.ts and the server session's run of the same rows.
 */

export type Caller = { kind: string; id: string };
export const person: Caller = { kind: 'person', id: 'usr-1' };
const job: Caller = { kind: 'job', id: 'job-1' };
const appKey: Caller = { kind: 'app_key', id: 'app-key-1' };
const workspaceKey: Caller = { kind: 'service_account_key', id: 'ws-key-1' };

const problem = (status: number, type: string, extra: Record<string, unknown> = {}) => ({ type: `urn:bridge:problem:${type}`, title: type, status, detail: type, ...extra });
const locked = new BridgeError('plan-required', 'Locked for payment.', { status: 402, code: 'billing-locked', problem: problem(402, 'billing-locked', { reason: 'billing_locked', billing: { access: 'payment_due' } }) });
const notActive = new BridgeError('forbidden', 'Suspended.', { status: 403, code: 'workspace-not-active', problem: problem(403, 'workspace-not-active', { standing: 'suspended' }) });

export const OPTIONS: Record<Route, RequireOptions> = {
  gated: { featureFlag: 'reports' },
  ungated: {},
  open: { public: true },
  'people-only': { accept: 'jwt', featureFlag: 'reports' },
  'keys-only': { accept: 'api_token', featureFlag: 'reports' },
};

export function header(headers: unknown, name: string): string | undefined {
  return (headers as Record<string, string | undefined>)[name];
}

/** Bridge, standing in: answers each credential as bridge-nestjs's stand-in does. */
export function bridgeFor(row: Row): RequireDeps<Caller> {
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

