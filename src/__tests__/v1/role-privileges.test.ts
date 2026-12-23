import { describe, expect, it, vi } from 'vitest';
import { memoryStorage } from '../../core/storage.js';
import { createFakeIssuer } from '../../testing/index.js';
import { clientOn, PASSWORD, tokenCalls } from './helpers.js';

/**
 * The signed-in person's role and privileges on the page: `session.workspace.role` and `session.workspace.privileges`,
 * read from the access token's `role` and `privileges` claims (as the verifier and the CLI's whoami read them).
 */

function issuer() {
  const fake = createFakeIssuer();
  const carol = fake.addPerson({
    email: 'carol@acme.test',
    password: PASSWORD,
    workspaces: [
      { id: 'ws-acme', name: 'Acme', role: 'ADMIN', privileges: ['users:write', 'billing:manage'] },
      { id: 'ws-globex', name: 'Globex', role: 'MEMBER', privileges: ['reports:read'] },
    ],
  });
  const dan = fake.addPerson({ email: 'dan@acme.test', password: PASSWORD });
  return { fake, carol, dan };
}

async function signIn(client: ReturnType<typeof clientOn>, email: string, workspace = 'ws-acme') {
  await client.ready;
  const step = await client.signIn.start({ email, password: PASSWORD });
  if (!step.done && step.next === 'workspace') await step.choose(workspace);
}

const workspaceOf = (client: ReturnType<typeof clientOn>) => {
  const state = client.session.get();
  return state.status === 'signed-in' ? state.workspace : undefined;
};

describe('session.workspace.role and privileges', () => {
  it('reads them from the access token at sign-in', async () => {
    const { fake } = issuer();
    const client = clientOn(fake);
    await signIn(client, 'carol@acme.test');
    expect(workspaceOf(client)).toEqual({ id: 'ws-acme', standing: 'active', role: 'ADMIN', privileges: ['users:write', 'billing:manage'] });
    expect(Object.isFrozen(workspaceOf(client)?.privileges)).toBe(true);
  });

  it('reads them again at every renewal, so a change in Bridge shows at the next one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { fake, carol } = issuer();
      const client = clientOn(fake);
      await signIn(client, 'carol@acme.test');
      const acme = carol.workspaces.find((each) => each.id === 'ws-acme')!;
      acme.role = 'MEMBER';
      acme.privileges = ['reports:read'];
      // Not at once: the access token held still says what it said.
      expect(workspaceOf(client)).toMatchObject({ role: 'ADMIN', privileges: ['users:write', 'billing:manage'] });
      vi.setSystemTime(Date.now() + 241_000);
      await client.token();
      expect(tokenCalls(fake, 'refresh_token')).toHaveLength(1);
      expect(workspaceOf(client)).toEqual({ id: 'ws-acme', standing: 'active', role: 'MEMBER', privileges: ['reports:read'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads them again on a workspace switch', async () => {
    const { fake } = issuer();
    const client = clientOn(fake);
    await signIn(client, 'carol@acme.test');
    await client.workspaces.switch('ws-globex');
    expect(workspaceOf(client)).toEqual({ id: 'ws-globex', standing: 'active', role: 'MEMBER', privileges: ['reports:read'] });
  });

  it('keeps them across a reload', async () => {
    const { fake } = issuer();
    const storage = memoryStorage();
    await signIn(clientOn(fake, { storage }), 'carol@acme.test');
    const reloaded = clientOn(fake, { storage, loadFlags: false });
    await reloaded.ready;
    expect(workspaceOf(reloaded)).toEqual({ id: 'ws-acme', standing: 'active', role: 'ADMIN', privileges: ['users:write', 'billing:manage'] });
  });

  it('keeps them across a reload while Bridge cannot be reached, from what is stored', async () => {
    const { fake } = issuer();
    const storage = memoryStorage();
    await signIn(clientOn(fake, { storage }), 'carol@acme.test');
    let calls = 0;
    // Discovery answers; the renewal cannot reach Bridge.
    const offline = ((input: RequestInfo | URL, init?: RequestInit) => (++calls > 1 ? Promise.reject(new TypeError('offline')) : fake.fetch(input, init))) as typeof fetch;
    const reloaded = clientOn(fake, { storage, fetch: offline, loadFlags: false });
    await reloaded.ready;
    expect(workspaceOf(reloaded)).toEqual({ id: 'ws-acme', standing: 'active', role: 'ADMIN', privileges: ['users:write', 'billing:manage'] });
  });

  it('reads a session stored by an older version, without them, as none until the next renewal', async () => {
    const { fake } = issuer();
    const storage = memoryStorage();
    await signIn(clientOn(fake, { storage }), 'carol@acme.test');
    const key = `bridge:${fake.issuer}:session`;
    const stored = JSON.parse((await storage.get(key)) as string) as Record<string, unknown>;
    await storage.set(key, JSON.stringify({ ...stored, workspace: { id: 'ws-acme', standing: 'active' } }));
    let calls = 0;
    // Discovery answers; the renewal cannot reach Bridge.
    const offline = ((input: RequestInfo | URL, init?: RequestInit) => (++calls > 1 ? Promise.reject(new TypeError('offline')) : fake.fetch(input, init))) as typeof fetch;
    const reloaded = clientOn(fake, { storage, fetch: offline, loadFlags: false });
    await reloaded.ready;
    expect(workspaceOf(reloaded)).toEqual({ id: 'ws-acme', standing: 'active', role: null, privileges: [] });
  });

  it('has no workspace, so no role and no privileges, for a person signed in without one', async () => {
    const { fake } = issuer();
    const client = clientOn(fake);
    await signIn(client, 'dan@acme.test');
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: null });
  });

  it('reads null and empty when the access token names no role and no privileges', async () => {
    const fake = createFakeIssuer();
    fake.addPerson({ email: 'erin@acme.test', password: PASSWORD, workspaces: [{ id: 'ws-acme', name: 'Acme', role: '' }] });
    const client = clientOn(fake);
    await signIn(client, 'erin@acme.test');
    expect(workspaceOf(client)).toEqual({ id: 'ws-acme', standing: 'active', role: null, privileges: [] });
  });
});
