import { describe, expect, it } from 'vitest';
import { approvalFlag, createApprovals } from '../../server/index.js';

/**
 * Agents ask the person to approve an action (TBP-876): auth-core's one-call helper against a fake issuer. It asks with
 * the app's key for the session the agent acts in, polls as CIBA's poll mode does (pending, slow_down, denied,
 * expired), and redeems the approval once; the gate reads the workspace's flag rule and fails closed.
 */

const ORIGIN = 'https://bridge.test';
const ISSUER = `${ORIGIN}/identity-access/apps/app-1`;
const KEY = 'app-key-secret';
const WHO = { userId: 'user-1', sessionId: '0123456789abcdef01234567' };

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

const oauth = (error: string, status = 400) => Response.json({ error }, { status });

function setUp(respond: (seen: Seen, count: number) => Response | undefined, offered = true) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        bridge_app: 'app-1',
        bridge_api_version: 2,
        bridge_endpoints: {
          '2': {
            sign_in: `${ORIGIN}/v2/identity-access/apps/app-1/sign-in`,
            token: `${ORIGIN}/v2/identity-access/apps/app-1/token`,
            accounts: `${ORIGIN}/v2/accounts`,
            flags: `${ORIGIN}/v2/flags`,
            ...(offered ? { approval_requests: `${ORIGIN}/v2/identity-access/approval-requests`, approvals: `${ORIGIN}/v2/identity-access/approvals` } : {}),
          },
        },
      });
    }
    const text = await request.text();
    const entry: Seen = { method: request.method, url: new URL(request.url), headers: request.headers, body: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>) };
    seen.push(entry);
    return respond(entry, seen.filter((each) => each.url.pathname === entry.url.pathname).length) ?? Response.json({});
  }) as typeof fetch;
  const waits: number[] = [];
  const approvals = createApprovals({ issuer: ISSUER, appKey: KEY, fetch: fetchFn, sleep: (ms, signal) => (signal?.aborted ? Promise.reject(signal.reason) : (waits.push(ms), Promise.resolve())) });
  return { approvals, seen, waits };
}

const asked = () => Response.json({ auth_req_id: 'req-secret', expires_in: 300, interval: 2, request: 'r1' });

describe('requestApproval: one call, and the wait', () => {
  it('asks with the app key for the agent\'s session, then polls until the person approves: the approval for that action', async () => {
    const { approvals, seen, waits } = setUp((entry, count) => {
      if (entry.url.pathname === '/v2/identity-access/approval-requests') return asked();
      if (entry.url.pathname === '/v2/identity-access/approval-requests/poll') return count < 3 ? oauth('authorization_pending') : Response.json({ approval: 'appr-1', action: 'invoices.send', expires_in: 300 });
      return undefined;
    });
    let told: unknown = null;
    const result = await approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'Send 230 open invoices', timeoutSeconds: 120, onRequested: (request) => (told = request) });
    expect(result).toEqual({ outcome: 'approved', approval: 'appr-1', action: 'invoices.send', request: 'r1' });
    expect(told).toEqual({ id: 'r1', expiresInSeconds: 300 });
    const ask = seen[0] as Seen;
    expect(ask.method).toBe('POST');
    expect(ask.headers.get('x-api-key')).toBe(KEY);
    expect(ask.headers.get('authorization')).toBeNull();
    expect(ask.body).toEqual({ login_hint: 'user-1', session: WHO.sessionId, action: 'invoices.send', binding_message: 'Send 230 open invoices', requested_expiry: 120 });
    const polls = seen.filter((each) => each.url.pathname.endsWith('/poll'));
    expect(polls).toHaveLength(3);
    for (const poll of polls) expect(poll.body).toEqual({ auth_req_id: 'req-secret' });
    expect(waits).toEqual([2000, 2000, 2000]);
  });

  it('slows down when Bridge says so, by 5 seconds each time', async () => {
    const { approvals, waits } = setUp((entry, count) => {
      if (entry.url.pathname.endsWith('/approval-requests')) return asked();
      if (count === 1) return oauth('slow_down');
      return Response.json({ approval: 'a', action: 'x.y' });
    });
    expect((await approvals.requestApproval({ for: WHO, action: 'x.y', message: 'm' })).outcome).toBe('approved');
    expect(waits).toEqual([2000, 7000]);
  });

  it('denied, and unanswered in time, are answers, not errors', async () => {
    const denied = setUp((entry) => (entry.url.pathname.endsWith('/approval-requests') ? asked() : oauth('access_denied')));
    expect(await denied.approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'm' })).toEqual({ outcome: 'denied', request: 'r1' });
    const expired = setUp((entry) => (entry.url.pathname.endsWith('/approval-requests') ? asked() : oauth('expired_token')));
    expect(await expired.approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'm' })).toEqual({ outcome: 'timed_out', request: 'r1' });
  });

  it('refuses a caller with no person or session, or an action that is no name, before asking Bridge', async () => {
    const { approvals, seen } = setUp(() => undefined);
    await expect(approvals.requestApproval({ for: { userId: null, sessionId: null }, action: 'invoices.send', message: 'm' })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(approvals.requestApproval({ for: WHO, action: 'send invoices!', message: 'm' })).rejects.toMatchObject({ kind: 'invalid' });
    expect(seen).toHaveLength(0);
  });

  it('a refusal of the request itself (an ended session) is thrown with Bridge\'s code', async () => {
    const { approvals } = setUp(() => oauth('unknown_user_id'));
    await expect(approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'm' })).rejects.toMatchObject({ code: 'unknown_user_id' });
  });

  it('an issuer that lists no approval endpoints: not-offered', async () => {
    const { approvals } = setUp(() => undefined, false);
    await expect(approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'm' })).rejects.toMatchObject({ kind: 'not-offered' });
  });

  it('stops waiting when the signal aborts', async () => {
    const controller = new AbortController();
    const { approvals } = setUp((entry) => {
      if (entry.url.pathname.endsWith('/approval-requests')) return asked();
      controller.abort(new Error('the agent stopped'));
      return oauth('authorization_pending');
    });
    await expect(approvals.requestApproval({ for: WHO, action: 'invoices.send', message: 'm', signal: controller.signal })).rejects.toBeDefined();
  });
});

describe('useApproval and the gate', () => {
  it('redeems once with the app key: true, then false for any refusal of the approval', async () => {
    const { approvals, seen } = setUp((entry, count) => (count === 1 ? Response.json({ used: true }) : oauth('invalid_grant')));
    expect(await approvals.useApproval('appr-1', 'invoices.send')).toBe(true);
    expect(await approvals.useApproval('appr-1', 'invoices.send')).toBe(false);
    expect(await approvals.useApproval('', 'invoices.send')).toBe(false);
    expect(seen[0]?.url.pathname).toBe('/v2/identity-access/approval-requests/redeem');
    expect(seen[0]?.body).toEqual({ approval: 'appr-1', action: 'invoices.send' });
  });

  it('the workspace\'s flag rule decides which actions need approval, read with the app key for the workspace; it fails closed', async () => {
    const flags = (on: boolean) => Response.json({ flags: [{ key: approvalFlag('invoices.send'), value: on, reason: on ? 'TARGETING_MATCH' : 'DEFAULT', variant: on ? 'rule-1' : 'otherwise' }] });
    const on = setUp((entry) => (entry.url.pathname.endsWith('/ofrep/v1/evaluate/flags') ? flags(true) : undefined));
    expect(await on.approvals.approvalRequired('invoices.send', { workspace: 'ws-1' })).toBe(true);
    expect(on.seen[0]?.headers.get('bridge-workspace')).toBe('ws-1');
    expect(on.seen[0]?.headers.get('x-api-key')).toBe(KEY);
    const off = setUp(() => flags(false));
    expect(await off.approvals.approvalRequired('invoices.send', { workspace: 'ws-1' })).toBe(false);
    const down = setUp(() => new Response('no', { status: 503 }));
    expect(await down.approvals.approvalRequired('invoices.send', { workspace: 'ws-1' })).toBe(true);
  });

  it('guardAction: required and none given is refused; given, it is redeemed for that action; not required, the action goes on', async () => {
    const flags = (on: boolean) => Response.json({ flags: [{ key: 'approval-invoices.send', value: on, reason: 'TARGETING_MATCH' }] });
    const required = setUp((entry) => (entry.url.pathname.endsWith('/flags') ? flags(true) : entry.url.pathname.endsWith('/redeem') ? (entry.body?.['approval'] === 'good' ? Response.json({ used: true }) : oauth('invalid_grant')) : undefined));
    expect(await required.approvals.guardAction('invoices.send', { workspace: 'ws-1' })).toEqual({ allowed: false, reason: 'approval_required' });
    expect(await required.approvals.guardAction('invoices.send', { workspace: 'ws-1', approval: 'bad' })).toEqual({ allowed: false, reason: 'approval_not_valid' });
    expect(await required.approvals.guardAction('invoices.send', { workspace: 'ws-1', approval: 'good' })).toEqual({ allowed: true, approved: true });
    const free = setUp(() => flags(false));
    expect(await free.approvals.guardAction('invoices.send', { workspace: 'ws-1' })).toEqual({ allowed: true, approved: false });
  });

  it('holds the key on a server only, and needs it', () => {
    expect(() => createApprovals({ issuer: ISSUER, appKey: '' })).toThrow(/appKey/);
  });
});
