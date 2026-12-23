import { describe, expect, it } from 'vitest';
import type { BridgeOptions } from '../../bridge.js';
import { createBridgeServer } from '../../server/index.js';
import { clientOn, flush, issuerWithPeople, PASSWORD } from './helpers.js';

/**
 * The app's hints reach route rules: `createBridge({ hints })` gives them, fixed or from a function, before the first
 * flag load; `setHints` adds a page's own over them, which route rules (`flags.forRoutes()`) never read.
 *
 * Bridge's rule here, as a stand-in: `dashboard-preview` is on when the hint `betaEnrolled` is true.
 */

type Hints = Readonly<Record<string, unknown>>;

function setUp(options: Partial<BridgeOptions> = {}) {
  const { fake } = issuerWithPeople();
  const asked: { context: Hints; signedIn: boolean }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === 'POST' && request.url.endsWith('/ofrep/v1/evaluate/flags')) {
      const body = (await request.clone().json()) as { context: Hints };
      asked.push({ context: body.context, signedIn: request.headers.has('authorization') });
      return Response.json({ flags: [{ key: 'dashboard-preview', value: body.context['betaEnrolled'] === true, reason: 'TARGETING_MATCH' }] });
    }
    return fake.fetch(request);
  }) as typeof fetch;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: unknown) => void warnings.push(String(message));
  const client = clientOn(fake, { fetch: fetchFn, ...options });
  const restore = () => {
    console.warn = realWarn;
  };
  return { fake, client, asked, warnings, restore };
}

/** What an app's database would answer: which workspaces are in the beta. */
const BETA = new Set(['ws-acme']);
const db = { isBetaEnrolled: async (workspaceId: string) => BETA.has(workspaceId) };

describe('the app hints reach route rules', () => {
  it('fixed hints go with the first flag load: no load without them first', async () => {
    const { client, asked, restore } = setUp({ hints: { betaEnrolled: true } });
    try {
      await client.ready;
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((each) => each.context['betaEnrolled'] === true)).toBe(true);
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(true);
    } finally {
      restore();
    }
  });

  it('a hints function is asked before the first load, which carries its answer; a visitor gets workspace null', async () => {
    const calls: unknown[] = [];
    const { client, asked, restore } = setUp({
      hints: async ({ workspace }) => {
        calls.push(workspace);
        return { betaEnrolled: workspace === null ? false : await db.isBetaEnrolled(workspace.id) };
      },
    });
    try {
      await client.ready;
      expect(calls).toEqual([null]);
      expect(asked.map((each) => each.context['betaEnrolled'])).toEqual([false]);
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      expect(calls).toEqual([null, { id: 'ws-acme' }]);
      // Every signed-in load carried the workspace's hints: none went without them first.
      const signedIn = asked.filter((each) => each.signedIn);
      expect(signedIn.length).toBeGreaterThan(0);
      expect(signedIn.every((each) => each.context['betaEnrolled'] === true)).toBe(true);
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(true);
    } finally {
      restore();
    }
  });

  it('asks the function once per person and workspace, not at every load', async () => {
    let calls = 0;
    const { client, restore } = setUp({
      hints: () => {
        calls += 1;
        return { betaEnrolled: true };
      },
    });
    try {
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      const after = calls;
      await client.flags.load();
      await client.flags.load();
      expect(calls).toBe(after);
    } finally {
      restore();
    }
  });

  it('fails closed when the function throws: no app hints, the flag stays off, one [bridge] warning', async () => {
    const { client, asked, warnings, restore } = setUp({
      hints: () => {
        throw new Error('database down');
      },
    });
    try {
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      expect(asked.at(-1)?.context).toEqual({});
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
      expect(warnings.filter((each) => each.startsWith('[bridge]') && each.includes('database down'))).toHaveLength(1);
      // Still failing at the next load: still no app hints, and no second warning.
      await client.flags.load();
      expect(asked.at(-1)?.context).toEqual({});
      expect(warnings.filter((each) => each.startsWith('[bridge]') && each.includes('database down'))).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('fails closed when the function takes longer than hintsTimeoutMs', async () => {
    const { client, asked, warnings, restore } = setUp({
      hintsTimeoutMs: 20,
      hints: () => new Promise((resolve) => setTimeout(() => resolve({ betaEnrolled: true }), 500)),
    });
    try {
      await client.ready;
      expect(asked).toHaveLength(1);
      expect(asked[0]?.context['betaEnrolled']).toBeUndefined();
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
      expect(warnings.filter((each) => each.startsWith('[bridge]') && each.includes('20 ms'))).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('refuses a hintsTimeoutMs that is not above 0, and hints that are neither an object nor a function', () => {
    const { fake } = issuerWithPeople();
    expect(() => clientOn(fake, { hintsTimeoutMs: 0 })).toThrow(/hintsTimeoutMs/);
    expect(() => clientOn(fake, { hints: 'beta' as never })).toThrow(/hints/);
  });

  it('leaves out keys for Bridge\'s own facts (bridge:), from the app and from the page', async () => {
    const { client, asked, warnings, restore } = setUp({ hints: () => ({ betaEnrolled: true, 'bridge:billing.entitlement.reports': true }) });
    try {
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      expect(asked.at(-1)?.context).toEqual({ betaEnrolled: true });
      await client.flags.setHints({ page: 'reports', 'bridge:plan': 'pro' });
      expect(asked.every((each) => Object.keys(each.context).every((key) => !key.startsWith('bridge:')))).toBe(true);
      expect(warnings.filter((each) => each.startsWith('[bridge]') && each.includes('bridge:'))).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('asks again at a workspace switch, and never reads the new workspace with the old one\'s hints', async () => {
    const calls: unknown[] = [];
    let releaseGlobex: () => void = () => undefined;
    const { client, asked, restore } = setUp({
      hints: async ({ workspace }) => {
        calls.push(workspace);
        if (workspace?.id === 'ws-globex') await new Promise<void>((resolve) => (releaseGlobex = resolve));
        return { betaEnrolled: workspace === null ? false : await db.isBetaEnrolled(workspace.id), workspaceHint: workspace?.id ?? null };
      },
    });
    try {
      await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
      await client.flags.load();
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(true);
      const before = asked.length;
      const switched = client.workspaces.switch('ws-globex');
      await switched;
      // The switch is done but the function has not answered for the new workspace: nothing is read yet, and the old
      // workspace's answer is gone.
      await flush();
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
      expect(asked.slice(before).some((each) => each.context['workspaceHint'] === 'ws-acme')).toBe(false);
      releaseGlobex();
      await client.flags.load();
      expect(calls.at(-1)).toEqual({ id: 'ws-globex' });
      const after = asked.slice(before);
      expect(after.length).toBeGreaterThan(0);
      expect(after.every((each) => each.context['workspaceHint'] === 'ws-globex' && each.context['betaEnrolled'] === false)).toBe(true);
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
    } finally {
      restore();
    }
  });

  it('setHints is a page layer over the app hints, the page winning on a key, and never changes a route decision', async () => {
    const { client, asked, restore } = setUp({ hints: () => ({ betaEnrolled: false, country: 'SE' }) });
    try {
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      expect(client.flags.enabled('dashboard-preview')).toBe(false);
      await client.flags.setHints({ betaEnrolled: true, page: 'home' });
      // Route rules read the app's hints alone; Bridge reads both layers for the page, the page winning on betaEnrolled.
      expect(asked.slice(-2).map((each) => each.context)).toEqual([
        { betaEnrolled: false, country: 'SE' },
        { betaEnrolled: true, country: 'SE', page: 'home' },
      ]);
      expect(client.flags.enabled('dashboard-preview')).toBe(true);
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
      // Each call replaces the page layer only: the app's hints stay.
      await client.flags.setHints({ page: 'reports' });
      expect(asked.at(-1)?.context).toEqual({ betaEnrolled: false, country: 'SE', page: 'reports' });
      expect(client.flags.enabled('dashboard-preview')).toBe(false);
      await client.flags.setHints({});
      expect(asked.at(-1)?.context).toEqual({ betaEnrolled: false, country: 'SE' });
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(false);
    } finally {
      restore();
    }
  });

  it('without page hints, one load serves both reads', async () => {
    const { client, asked, restore } = setUp({ hints: { betaEnrolled: true } });
    try {
      await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
      await client.flags.load();
      const before = asked.length;
      await client.flags.load();
      expect(asked.length - before).toBe(1);
      expect(client.flags.enabled('dashboard-preview')).toBe(true);
      expect(client.flags.forRoutes().enabled('dashboard-preview')).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('server: app hints never carry Bridge\'s own facts', () => {
  it('leaves bridge: keys out of forRequest and forVisitor, saying so once', async () => {
    const { fake } = issuerWithPeople();
    const sent: Hints[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === 'POST' && request.url.endsWith('/ofrep/v1/evaluate/flags')) {
        sent.push(((await request.clone().json()) as { context: Hints }).context);
        return Response.json({ flags: [] });
      }
      return fake.fetch(request);
    }) as typeof fetch;
    const logs: string[] = [];
    const server = createBridgeServer({ issuer: fake.issuer, fetch: fetchFn, log: (message) => logs.push(message) });
    await server.flags.forRequest({ headers: { authorization: 'Bearer not-checked-here' } }, { betaEnrolled: true, 'bridge:billing.entitlement.reports': true });
    await server.flags.forVisitor({ country: 'SE', 'bridge:plan': 'pro' });
    expect(sent).toEqual([{ betaEnrolled: true }, { country: 'SE' }]);
    expect(logs.filter((each) => each.startsWith('[bridge]') && each.includes('bridge:'))).toHaveLength(1);
    await server.close();
  });
});
