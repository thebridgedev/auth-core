import { describe, expect, it } from 'vitest';
import { createBridgeServer, type BridgeServerOptions } from '../../server/index.js';

/**
 * TBP-339: a server with no request in hand (a scheduled job, an admin task) reads one workspace's flag results and
 * limits with the app key, named with `Bridge-Workspace`, and keeps each answer briefly per workspace.
 */

const ORIGIN = 'https://bridge.test';
const ISSUER = `${ORIGIN}/identity-access/apps/app-1`;
const EVALUATE = `${ORIGIN}/v2/flags/ofrep/v1/evaluate/flags`;
const QUOTA = `${ORIGIN}/v2/billing/usage/quota/`;

type Answer = (request: Request) => Response | Promise<Response>;

function setUp(options: Partial<BridgeServerOptions> & { flags?: Answer; quota?: Answer } = {}) {
  const asked: { url: string; headers: Headers; body: unknown }[] = [];
  const { flags, quota, ...serverOptions } = options;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        token_endpoint: `${ORIGIN}/v2/identity-access/apps/app-1/token`,
        bridge_app: 'app-1',
        bridge_api_version: 2,
        bridge_endpoints: { '2': { sign_in: `${ORIGIN}/v2/identity-access/apps/app-1/sign-in`, accounts: `${ORIGIN}/v2/accounts`, token: `${ORIGIN}/v2/identity-access/apps/app-1/token`, flags: `${ORIGIN}/v2/flags`, billing: `${ORIGIN}/v2/billing` } },
      });
    }
    if (request.url === EVALUATE) {
      asked.push({ url: request.url, headers: request.headers, body: await request.clone().json() });
      return flags?.(request) ?? Response.json({ flags: [{ key: 'export-csv', value: request.headers.get('bridge-workspace') === 'w1', reason: 'TARGETING_MATCH' }] });
    }
    if (request.url.startsWith(QUOTA)) {
      asked.push({ url: request.url, headers: request.headers, body: null });
      return quota?.(request) ?? Response.json({ metric: 'seats', used: 3, limit: 5, remaining: 2, policy: 'hard', kind: 'gauge' });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const logs: string[] = [];
  const server = createBridgeServer({ issuer: ISSUER, fetch: fetchFn, appKey: 'app-key-secret', log: (message) => logs.push(message), ...serverOptions });
  return { server, asked, logs };
}

const flagReads = (asked: { url: string }[]) => asked.filter((each) => each.url === EVALUATE).length;
const quotaReads = (asked: { url: string }[]) => asked.filter((each) => each.url.startsWith(QUOTA)).length;

describe("server: a workspace's flags with no request (TBP-339)", () => {
  it('sends the app key with Bridge-Workspace and the hints, and gives that workspace\'s results', async () => {
    const { server, asked } = setUp();
    expect((await server.flags.forWorkspace('w1')).enabled('export-csv')).toBe(true);
    expect((await server.flags.forWorkspace('w2', { region: 'eu' })).enabled('export-csv')).toBe(false);
    expect(asked[0]?.headers.get('x-api-key')).toBe('app-key-secret');
    expect(asked[0]?.headers.get('bridge-workspace')).toBe('w1');
    expect(asked[0]?.headers.get('authorization')).toBeNull();
    expect(asked[1]?.headers.get('bridge-workspace')).toBe('w2');
    expect(asked[1]?.body).toEqual({ context: { region: 'eu' } });
    await server.close();
  });

  it('keeps an answer per workspace and hints for a short while', async () => {
    const { server, asked } = setUp();
    await server.flags.forWorkspace('w1');
    await server.flags.forWorkspace('w1');
    expect(flagReads(asked)).toBe(1);
    await server.flags.forWorkspace('w2');
    await server.flags.forWorkspace('w1', { region: 'eu' });
    expect(flagReads(asked)).toBe(3);
    // Hints in another order are the same hints.
    await server.flags.forWorkspace('w1', { a: '1', b: '2' });
    await server.flags.forWorkspace('w1', { b: '2', a: '1' });
    expect(flagReads(asked)).toBe(4);
    await server.close();
  });

  it('asks again once the time is up, so a change in the dashboard shows', async () => {
    let on = false;
    const { server, asked } = setUp({ workspaceReadsTtlMs: 40, flags: () => Response.json({ flags: [{ key: 'export-csv', value: on, reason: 'STATIC' }] }) });
    expect((await server.flags.forWorkspace('w2')).enabled('export-csv')).toBe(false);
    on = true;
    expect((await server.flags.forWorkspace('w2')).enabled('export-csv')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await server.flags.forWorkspace('w2')).enabled('export-csv')).toBe(true);
    expect(flagReads(asked)).toBe(2);
    await server.close();
  });

  it('asks every time when told to keep nothing', async () => {
    const { server, asked } = setUp({ workspaceReadsTtlMs: 0 });
    await server.flags.forWorkspace('w1');
    await server.flags.forWorkspace('w1');
    expect(flagReads(asked)).toBe(2);
    await server.close();
  });

  it('fails closed when Bridge cannot answer, says so, keeps nothing and asks again next time', async () => {
    let down = true;
    const { server, asked, logs } = setUp({ flags: () => (down ? new Response(null, { status: 503 }) : Response.json({ flags: [{ key: 'export-csv', value: true, reason: 'STATIC' }] })) });
    expect((await server.flags.forWorkspace('w1')).enabled('export-csv')).toBe(false);
    expect(logs.some((line) => line.includes("A workspace's flag results could not be read"))).toBe(true);
    down = false;
    expect((await server.flags.forWorkspace('w1')).enabled('export-csv')).toBe(true);
    expect(flagReads(asked)).toBe(2);
    await server.close();
  });

  it('fails closed when Bridge cannot be reached', async () => {
    const { server } = setUp({ flags: () => { throw new TypeError('fetch failed'); } });
    expect((await server.flags.forWorkspace('w1')).enabled('export-csv')).toBe(false);
    await server.close();
  });

  it("surfaces Bridge's refusal of a workspace the key does not reach (another app's), and keeps nothing", async () => {
    const { server, asked } = setUp({ flags: () => Response.json({ type: 'https://bridge.test/problems/forbidden', title: 'Forbidden', status: 403 }, { status: 403 }) });
    await expect(server.flags.forWorkspace('other-app-ws')).rejects.toMatchObject({ status: 403 });
    await expect(server.flags.forWorkspace('other-app-ws')).rejects.toMatchObject({ status: 403 });
    expect(flagReads(asked)).toBe(2);
    await server.close();
  });

  it('needs the app key, and says so', async () => {
    const { server, asked } = setUp({ appKey: undefined });
    await expect(server.flags.forWorkspace('w1')).rejects.toMatchObject({ kind: 'misconfigured', message: expect.stringContaining('needs the app key') });
    expect(asked).toHaveLength(0);
    await server.close();
  });

  it('refuses what is not a workspace id before asking Bridge', async () => {
    const { server, asked } = setUp();
    await expect(server.flags.forWorkspace('w1/../x')).rejects.toMatchObject({ kind: 'invalid' });
    await expect(server.flags.forWorkspace('' as string)).rejects.toMatchObject({ kind: 'invalid' });
    expect(asked).toHaveLength(0);
    await server.close();
  });
});

describe("server: a workspace's limit with no caller (TBP-339)", () => {
  it('reads the quota with the app key and Bridge-Workspace, with no actor', async () => {
    const { server, asked } = setUp();
    const seats = await server.usage.quota('seats', { workspace: 'w1' });
    expect(seats).toMatchObject({ metric: 'seats', used: 3, limit: 5, policy: 'hard' });
    expect(asked[0]?.url).toBe(`${QUOTA}seats`);
    expect(asked[0]?.headers.get('x-api-key')).toBe('app-key-secret');
    expect(asked[0]?.headers.get('bridge-workspace')).toBe('w1');
    await server.close();
  });

  it('keeps an answer per workspace and metric for a short while, and not at all with 0', async () => {
    const kept = setUp();
    await kept.server.usage.quota('seats', { workspace: 'w1' });
    await kept.server.usage.quota('seats', { workspace: 'w1' });
    expect(quotaReads(kept.asked)).toBe(1);
    await kept.server.usage.quota('seats', { workspace: 'w2' });
    await kept.server.usage.quota('projects', { workspace: 'w1' });
    expect(quotaReads(kept.asked)).toBe(3);
    await kept.server.close();
    const fresh = setUp({ workspaceReadsTtlMs: 0 });
    await fresh.server.usage.quota('seats', { workspace: 'w1' });
    await fresh.server.usage.quota('seats', { workspace: 'w1' });
    expect(quotaReads(fresh.asked)).toBe(2);
    await fresh.server.close();
  });

  it('gives null when the plan sets no limit', async () => {
    const { server } = setUp({ quota: () => Response.json(null) });
    expect(await server.usage.quota('seats', { workspace: 'w1' })).toBeNull();
    await server.close();
  });

  it('throws when Bridge cannot answer, and keeps nothing: a check that could not be made is not a yes', async () => {
    let down = true;
    const { server, asked } = setUp({ quota: () => (down ? new Response(null, { status: 503 }) : Response.json({ metric: 'seats', used: 1, limit: 5, remaining: 4 })) });
    await expect(server.usage.quota('seats', { workspace: 'w1' })).rejects.toMatchObject({ status: 503 });
    down = false;
    expect((await server.usage.quota('seats', { workspace: 'w1' }))?.used).toBe(1);
    expect(quotaReads(asked)).toBe(2);
    await server.close();
  });

  it('needs the app key, a metric name and a named workspace', async () => {
    const noKey = setUp({ appKey: undefined });
    await expect(noKey.server.usage.quota('seats', { workspace: 'w1' })).rejects.toMatchObject({ kind: 'misconfigured', message: expect.stringContaining('needs the app key') });
    await noKey.server.close();
    const { server, asked } = setUp();
    await expect(server.usage.quota('Not A Metric', { workspace: 'w1' })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(server.usage.quota('seats', {} as { workspace: string })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(server.usage.quota('seats', { workspace: 'w 1' })).rejects.toMatchObject({ kind: 'invalid' });
    expect(asked).toHaveLength(0);
    await server.close();
  });

  it('still reads for a caller as before (actor form unchanged, never kept)', async () => {
    const { server, asked } = setUp();
    const actor = { workspaceId: 'w9' } as Parameters<typeof server.usage.quota>[0] & object;
    await server.usage.quota(actor as never, 'seats');
    await server.usage.quota(actor as never, 'seats');
    expect(quotaReads(asked)).toBe(2);
    expect(asked[0]?.headers.get('bridge-workspace')).toBe('w9');
    await server.close();
  });
});
