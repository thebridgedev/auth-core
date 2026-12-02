import { describe, expect, it } from 'vitest';
import type { createFakeIssuer } from '../../testing/index.js';
import { createFakeIssuer as fakeIssuer } from '../../testing/index.js';
import { VERSION } from '../../version.js';
import { clientOn, issuerWithPeople, PASSWORD } from './helpers.js';

const reports = (fake: ReturnType<typeof createFakeIssuer>) =>
  fake.requests.filter((each) => each.method === 'POST' && each.path === '/v2/app-registry/packages-seen').map((each) => each.body);

/** Waits for the calls the client makes after its start without being waited for. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the packages a client runs (TBP-868)', () => {
  it('says the packages built on auth-core, once each and without auth-core, with the person\'s token as soon as someone is signed in', async () => {
    const { fake } = issuerWithPeople();
    const bridge = clientOn(fake, { packages: [{ name: 'bridge-svelte', version: '1.0.0-alpha.19' }, { name: 'auth-core', version: '9.9.9' }] });
    await bridge.ready;
    await settled();
    // Nobody signed in yet: nothing is said.
    expect(reports(fake)).toEqual([]);
    const step = await bridge.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose(step.workspaces[0]!.id);
    await settled();
    await settled();
    // auth-core came in through the plugin: only the plugin is said (TBP-1047).
    expect(reports(fake)).toEqual([{ package: 'bridge-svelte', version: '1.0.0-alpha.19' }]);
    const sent = fake.requests.find((each) => each.path.endsWith('/packages-seen'));
    expect(sent?.headers['authorization'] ?? sent?.headers['Authorization']).toMatch(/^Bearer /);
    // Signing out and in again, or reading flags, says nothing again in this start.
    await bridge.signOut();
    const again = await bridge.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    if (!again.done && again.next === 'workspace') await again.choose(again.workspaces[0]!.id);
    await bridge.flags.load();
    await settled();
    expect(reports(fake).length).toBe(1);
    bridge.destroy();
  });

  it('says auth-core itself when the app names no package built on it (TBP-1047)', async () => {
    const { fake } = issuerWithPeople();
    const bridge = clientOn(fake);
    await bridge.ready;
    const step = await bridge.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose(step.workspaces[0]!.id);
    await settled();
    await settled();
    expect(reports(fake)).toEqual([{ package: 'auth-core', version: VERSION }]);
    bridge.destroy();
  });

  it('an issuer that lists no such endpoint is not called, and one that fails it changes nothing', async () => {
    const quiet = fakeIssuer({ metadata: 'standard' });
    const one = clientOn(quiet);
    await one.ready;
    await settled();
    expect(reports(quiet)).toEqual([]);
    one.destroy();

    const { fake } = issuerWithPeople();
    const errors: unknown[] = [];
    const failing: typeof fetch = (input, init) => (String(input instanceof Request ? input.url : input).endsWith('/packages-seen') ? Promise.reject(new TypeError('offline')) : fake.fetch(input, init));
    const two = clientOn(fake, { fetch: failing });
    two.on('error', (error) => errors.push(error));
    await two.ready;
    const step = await two.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose(step.workspaces[0]!.id);
    await settled();
    expect(errors).toEqual([]);
    two.destroy();
  });
});
