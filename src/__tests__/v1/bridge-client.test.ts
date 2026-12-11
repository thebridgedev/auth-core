import { describe, expect, it } from 'vitest';
import { CLIENT_HEADER, withClientHeader } from '../../core/http.js';
import { clientHeaderValue } from '../../core/packages.js';
import { VERSION } from '../../version.js';
import { clientOn, issuerWithPeople, PASSWORD } from './helpers.js';

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));

describe('Bridge-Client: the packages a client runs come with each request (TBP-1257)', () => {
  it('names the packages built on auth-core, once each, outermost first, then auth-core itself', () => {
    expect(clientHeaderValue([{ name: 'bridge-svelte', version: '1.0.0-alpha.39' }, { name: 'auth-core', version: '9.9.9' }, { name: 'bridge-svelte', version: '2.0.0' }])).toBe(`bridge-svelte/1.0.0-alpha.39 auth-core/${VERSION}`);
    expect(clientHeaderValue(undefined)).toBe(`auth-core/${VERSION}`);
    // A name or version Bridge would not read is left out, and the list stays short.
    expect(clientHeaderValue([{ name: 'Bad Name', version: '1.0.0' }, { name: 'x', version: 'a b' }])).toBe(`auth-core/${VERSION}`);
    expect(clientHeaderValue(['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, version: '1.0.0' }))).split(' ')).toHaveLength(4);
  });

  it("goes with every request to Bridge that carries the person's token, never with one that carries none, and never to the app's own API", async () => {
    const { fake } = issuerWithPeople();
    const elsewhere: { url: string; client: string | null }[] = [];
    const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(urlOf(input));
      if (url.origin !== 'https://bridge.test') {
        elsewhere.push({ url: url.href, client: new Headers(init?.headers).get(CLIENT_HEADER) });
        return Promise.resolve(Response.json({ ok: true }));
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    const bridge = clientOn(fake, { fetch: fetchFn, tokenOrigins: ['https://api.app.test'], packages: [{ name: 'bridge-svelte', version: '1.0.0-alpha.39' }] });
    await bridge.ready;
    const step = await bridge.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose(step.workspaces[0]!.id);
    await bridge.flags.load();
    await bridge.fetch('https://api.app.test/invoices');
    const withToken = fake.requests.filter((each) => each.headers['authorization'] !== undefined);
    const without = fake.requests.filter((each) => each.headers['authorization'] === undefined && each.headers['x-api-key'] === undefined);
    expect(withToken.length).toBeGreaterThan(0);
    for (const each of withToken) expect(each.headers['bridge-client']).toBe(`bridge-svelte/1.0.0-alpha.39 auth-core/${VERSION}`);
    // The metadata, the sign-in steps and every public read: no credential, no header, so they stay simple requests.
    expect(without.length).toBeGreaterThan(0);
    for (const each of without) expect(each.headers['bridge-client']).toBeUndefined();
    // The app's own API, through bridge.fetch: the token goes there, the header never does.
    expect(elsewhere).toEqual([{ url: 'https://api.app.test/invoices', client: null }]);
    // No report of its own any more.
    expect(fake.requests.some((each) => each.path.endsWith('/packages-seen'))).toBe(false);
    bridge.destroy();
  });

  it('keeps a header the caller set, and the shape of the headers it was given', async () => {
    const seen: (HeadersInit | undefined)[] = [];
    const inner = ((_input: RequestInfo | URL, init?: RequestInit) => (seen.push(init?.headers), Promise.resolve(new Response(null, { status: 204 })))) as typeof fetch;
    const wrapped = withClientHeader(inner, 'auth-core/1.0.0', 'https://bridge.test');
    await wrapped('https://bridge.test/v2/flags', { headers: { 'x-api-key': 'k' } });
    await wrapped('https://bridge.test/v2/flags', { headers: { authorization: 'Bearer t', [CLIENT_HEADER]: 'mine/1.0.0' } });
    await wrapped('https://bridge.test/v2/flags', { headers: new Headers({ authorization: 'Bearer t' }) });
    expect(seen[0]).toEqual({ 'x-api-key': 'k', [CLIENT_HEADER]: 'auth-core/1.0.0' });
    expect(new Headers(seen[1]).get(CLIENT_HEADER)).toBe('mine/1.0.0');
    expect(new Headers(seen[2]).get(CLIENT_HEADER)).toBe('auth-core/1.0.0');
  });
});
