import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamService } from '../team-service.js';
import { isBridge2027Token } from '../team-rest.js';
import type { Logger } from '../logger.js';
import type { ResolvedConfig, TokenSet } from '../types.js';

// TBP-1229 — team operations use REST on Bridge 2027 (no GraphQL there), and stay as they were on today's Bridge.

const API = 'https://api.example.com';
const CONFIG: ResolvedConfig = {
  appId: 'app1',
  apiBaseUrl: API,
  hostedUrl: 'https://hosted.example.com',
  authBaseUrl: `${API}/auth`,
  callbackUrl: 'https://myapp.com/callback',
  defaultRedirectRoute: '/',
  loginRoute: '/login',
  teamManagementUrl: 'https://team.example.com',
  storage: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } as any,
  debug: false,
};
const logger: Logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

function jwt(payload: Record<string, unknown>): string {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

const NEW_TOKEN = jwt({ iss: `${API}/v2/identity-access/apps/app1`, sub: 'u1', tid: 'w1', aid: 'app1', role: 'ADMIN', exp: 9999999999 });
const OLD_TOKEN = jwt({ iss: 'https://auth.thebridge.dev', sub: 'tu1', tid: 'w1', role: 'ADMIN', exp: 9999999999 });

const MEMBER = (id: string, email: string, extra: Record<string, unknown> = {}) => ({
  id,
  user: { id: `user-${id}`, email, firstName: 'Ada', lastName: 'Lovelace', username: null, phoneNumber: null, customParams: [], suspended: false },
  role: 'USER',
  teams: [],
  status: 'active',
  customParams: [],
  ownerOffered: false,
  lastSignIn: null,
  joinedAt: '2026-12-01T00:00:00.000Z',
  directory: null,
  ...extra,
});

type Call = { url: string; method: string; body: unknown; auth: string | null };
let calls: Call[];
let answers: Array<(call: Call) => { status: number; body?: unknown } | undefined>;

function answer(match: (call: Call) => boolean, status: number, body?: unknown) {
  answers.push((call) => (match(call) ? { status, body } : undefined));
}

beforeEach(() => {
  calls = [];
  answers = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = { url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined, auth: headers.Authorization ?? null };
    calls.push(call);
    for (const each of answers) {
      const found = each(call);
      if (found) {
        const text = found.body === undefined ? '' : JSON.stringify(found.body);
        return new Response(text, { status: found.status, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response(JSON.stringify({ message: `unexpected ${call.method} ${url}` }), { status: 599 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function service(token: string): TeamService {
  const tokens: TokenSet = { accessToken: token, refreshToken: 'r', idToken: 'i' } as any;
  return new TeamService(CONFIG, () => tokens, logger);
}

describe('isBridge2027Token', () => {
  it('knows a Bridge 2027 token by its issuer', () => {
    expect(isBridge2027Token(NEW_TOKEN)).toBe(true);
    expect(isBridge2027Token(OLD_TOKEN)).toBe(false);
    expect(isBridge2027Token(jwt({ iss: 'https://evil.example/identity-access/apps/x/extra' }))).toBe(false);
    expect(isBridge2027Token('not-a-jwt')).toBe(false);
    expect(isBridge2027Token(null)).toBe(false);
  });
});

describe('TeamService on Bridge 2027 (REST, never GraphQL)', () => {
  afterEach(() => {
    expect(calls.some((call) => call.url.endsWith('/graphql'))).toBe(false);
  });

  it('lists members and open invites, with the workspace MFA setting, paging until a short page', async () => {
    const firstPage = Array.from({ length: 500 }, (_, i) => MEMBER(i.toString(16).padStart(24, '0'), `p${i}@example.com`));
    answer((c) => c.url === `${API}/v2/accounts/members?limit=500`, 200, firstPage);
    answer((c) => c.url === `${API}/v2/accounts/members?limit=500&after=${firstPage[499].id}`, 200, [MEMBER('m-last', 'last@example.com', { status: 'suspended' })]);
    answer((c) => c.url === `${API}/v2/accounts/invites`, 200, [
      { id: 'inv1', email: 'new@example.com', role: 'USER', state: 'open', firstName: null, lastName: null, createdAt: '2026-12-02T00:00:00.000Z', expiresAt: 'x', invitedBy: null },
      { id: 'inv2', email: 'old@example.com', role: 'USER', state: 'expired', firstName: null, lastName: null, createdAt: null, expiresAt: 'x', invitedBy: null },
    ]);
    answer((c) => c.url === `${API}/v2/accounts/workspace`, 200, { id: 'w1', name: 'Acme', logo: null, locale: 'en', mfa: true, onboarded: true });

    const result = await service(NEW_TOKEN).listUsers();

    expect(result.mfaEnabled).toBe(true);
    expect(result.users).toHaveLength(502);
    const last = result.users.find((u) => u.id === 'm-last')!;
    expect(last).toMatchObject({ email: 'last@example.com', fullName: 'Ada Lovelace', role: 'USER', enabled: false, onboarded: true });
    expect(result.users.find((u) => u.id === 'inv1')).toMatchObject({ email: 'new@example.com', onboarded: false, enabled: true });
    expect(result.users.find((u) => u.id === 'inv2')).toBeUndefined();
    expect(calls.every((c) => c.auth === `Bearer ${NEW_TOKEN}`)).toBe(true);
  });

  it('still lists members when the person may not read invites', async () => {
    answer((c) => c.url.startsWith(`${API}/v2/accounts/members`), 200, [MEMBER('m1', 'a@example.com')]);
    answer((c) => c.url === `${API}/v2/accounts/invites`, 403, { message: 'Forbidden' });
    answer((c) => c.url === `${API}/v2/accounts/workspace`, 200, { id: 'w1', name: 'Acme', logo: null, locale: 'en', mfa: false, onboarded: true });
    const result = await service(NEW_TOKEN).listUsers();
    expect(result.users.map((u) => u.id)).toEqual(['m1']);
  });

  it('lists the roles the person may give, as keys', async () => {
    answer((c) => c.url === `${API}/v2/accounts/roles?assignable=true`, 200, [{ key: 'ADMIN', name: 'Admin', privileges: [] }, { key: 'USER', name: 'User', privileges: [] }]);
    expect(await service(NEW_TOKEN).listUserRoles()).toEqual(['ADMIN', 'USER']);
  });

  it('adds people by invite, and removing one of them revokes the invite', async () => {
    answer((c) => c.method === 'POST' && c.url === `${API}/v2/accounts/invites`, 200, { id: 'inv9', email: 'x@example.com', role: 'USER', state: 'open', firstName: null, lastName: null, createdAt: null });
    answer((c) => c.method === 'DELETE' && c.url === `${API}/v2/accounts/invites/inv9`, 200, { revoked: true });
    const team = service(NEW_TOKEN);

    const created = await team.createUsers(['x@example.com']);
    expect(calls[0].body).toEqual({ email: 'x@example.com' });
    expect(created).toEqual([expect.objectContaining({ id: 'inv9', email: 'x@example.com', onboarded: false })]);

    await expect(team.updateUser({ id: 'inv9', role: 'ADMIN' })).rejects.toMatchObject({ code: 'INVITE_PENDING' });
    expect(await team.deleteUser('inv9')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `${API}/v2/accounts/invites/inv9`, body: {} });
  });

  it('changes a member role and enabled, and sends nothing else', async () => {
    answer((c) => c.method === 'PATCH' && c.url === `${API}/v2/accounts/members/m1`, 200, MEMBER('m1', 'a@example.com', { role: 'ADMIN' }));
    const updated = await service(NEW_TOKEN).updateUser({ id: 'm1', role: 'ADMIN' });
    expect(calls[0].body).toEqual({ role: 'ADMIN' });
    expect(updated).toMatchObject({ id: 'm1', role: 'ADMIN' });
  });

  it('removes a member, and answers false when Bridge refuses', async () => {
    answer((c) => c.method === 'DELETE' && c.url === `${API}/v2/accounts/members/m1`, 200, { removed: true });
    answer((c) => c.method === 'DELETE' && c.url === `${API}/v2/accounts/members/m2`, 403, { message: 'Forbidden' });
    const team = service(NEW_TOKEN);
    expect(await team.deleteUser('m1')).toBe(true);
    expect(await team.deleteUser('m2')).toBe(false);
  });

  it("emails a password link to the member's own address through forgot password, without the person's token", async () => {
    answer((c) => c.url === `${API}/v2/accounts/members/m1`, 200, MEMBER('m1', 'a@example.com'));
    answer((c) => c.method === 'POST' && c.url === `${API}/v2/identity-access/apps/app1/password/forgot`, 200, { ok: true });
    expect(await service(NEW_TOKEN).sendPasswordResetLink('m1')).toBe(true);
    expect(calls[1]).toMatchObject({ body: { email: 'a@example.com' }, auth: null });
  });

  it("reads and changes the person's profile, with their member id and role in the token's workspace", async () => {
    const me = { id: 'u1', email: 'me@example.com', firstName: 'Grace', lastName: 'Hopper', username: null, onboarded: true, workspaces: [{ id: 'w0', member: 'mx', role: 'OWNER', status: 'active' }, { id: 'w1', member: 'm7', role: 'ADMIN', status: 'active' }] };
    answer((c) => c.method === 'GET' && c.url === `${API}/v2/accounts/me`, 200, me);
    answer((c) => c.method === 'PATCH' && c.url === `${API}/v2/accounts/me`, 200, { ...me, workspaces: undefined });
    const team = service(NEW_TOKEN);
    expect(await team.getProfile()).toEqual({ id: 'm7', firstName: 'Grace', lastName: 'Hopper', fullName: 'Grace Hopper', email: 'me@example.com', username: 'me@example.com', role: 'ADMIN', onboarded: true });
    await team.updateProfile({ firstName: 'G' });
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ firstName: 'G' });
  });

  it('reads and changes the workspace', async () => {
    answer((c) => c.method === 'GET' && c.url === `${API}/v2/accounts/workspace`, 200, { id: 'w1', name: 'Acme', logo: null, locale: 'sv', mfa: false, onboarded: true, metadata: {} });
    answer((c) => c.method === 'PATCH' && c.url === `${API}/v2/accounts/workspace`, 200, { id: 'w1' });
    const team = service(NEW_TOKEN);
    expect(await team.getWorkspace()).toEqual({ id: 'w1', name: 'Acme', locale: 'sv', logo: null, mfa: false, onboarded: true, plan: null });
    await team.updateWorkspace({ name: 'Acme AB', locale: 'en' });
    expect(calls.at(-1)!.body).toEqual({ name: 'Acme AB', locale: 'en' });
  });
});

describe("TeamService on today's Bridge (unchanged until the switch-over)", () => {
  it('keeps using the operations today\'s Bridge checks', async () => {
    answer((c) => c.url === `${API}/graphql`, 200, { data: { listUserRoles: ['USER'] } });
    expect(await service(OLD_TOKEN).listUserRoles()).toEqual(['USER']);
    expect(calls.map((c) => c.url)).toEqual([`${API}/graphql`]);
    expect(calls.some((c) => c.url.includes('/v2/'))).toBe(false);
  });
});
