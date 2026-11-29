import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { memoryStorage } from '../../core/storage.js';
import { handoffReturnUrl, isLoopbackRedirect, readHandoffRequest } from '../../handoff.js';
import { readEmailLink, takeEmailLink, type EmailLinkWindow } from '../../sign-in.js';
import { fakeWebAuthn } from '../../testing/index.js';
import { clientOn, issuerWithPeople, PASSWORD, tokenCalls } from './helpers.js';

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

describe('sign-in with email and password', () => {
  it('signs in straight away with one workspace', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await expect(client.signIn.start({ email: 'alice@acme.test', password: PASSWORD })).resolves.toEqual({ done: true });
    const signIn = fake.requests.find((request) => request.path.endsWith('/sign-in'))!;
    expect(signIn.body).toMatchObject({ code_challenge_method: 'S256' });
    expect((signIn.body as { code_challenge: string }).code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const exchange = tokenCalls(fake, 'authorization_code')[0]!.body as { code_verifier: string };
    expect(challengeOf(exchange.code_verifier)).toBe((signIn.body as { code_challenge: string }).code_challenge);
  });

  it('asks which workspace with several, and signs in to the chosen one', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    const step = await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD });
    expect(step.done).toBe(false);
    if (step.done || step.next !== 'workspace') return;
    expect(step.workspaces).toEqual([
      { id: 'ws-acme', name: 'Acme', logo: null },
      { id: 'ws-globex', name: 'Globex', logo: null },
    ]);
    await expect(step.choose('ws-globex')).resolves.toEqual({ done: true });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-globex' } });
  });

  it('signs in to a named workspace without asking', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await expect(client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-globex' })).resolves.toEqual({ done: true });
  });

  it('answers wrong-credentials for a wrong password and for an unknown address alike', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await expect(client.signIn.start({ email: 'alice@acme.test', password: 'nope' })).rejects.toMatchObject({ kind: 'wrong-credentials' });
    await expect(client.signIn.start({ email: 'nobody@acme.test', password: PASSWORD })).rejects.toMatchObject({ kind: 'wrong-credentials' });
  });

  it('refuses a workspace step that was already used', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    const step = await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD });
    if (step.done || step.next !== 'workspace') throw new Error('expected a step');
    await step.choose('ws-acme');
    await expect(step.choose('ws-acme')).rejects.toMatchObject({ kind: 'flow-expired' });
  });

  it('refuses a step it does not know with unsupported-step, and leaves the seam for it', async () => {
    const { fake } = issuerWithPeople();
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.endsWith('/sign-in') ? Response.json({ next: 'email_code', flow: 'f1' }) : fake.fetch(input, init);
    }) as typeof fetch;
    const client = clientOn(fake, { fetch: fetchFn });
    await expect(client.signIn.start({ email: 'alice@acme.test', password: PASSWORD })).rejects.toMatchObject({ kind: 'unsupported-step', step: 'email_code' });
  });

  it('never sends an invite with a sign-in: accepting is its own call', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    expect(fake.requests.find((request) => request.path.endsWith('/sign-in'))!.body).not.toHaveProperty('invite');
  });
});

describe('sign-up, finished from the email link on the same device', () => {
  it('signs up, then finishes from the link and is signed in', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    const client = clientOn(fake, { storage });
    await expect(client.signUp.start({ email: 'carol@acme.test', password: PASSWORD, firstName: 'Carol', workspace: 'Carol Co' })).resolves.toEqual({ next: 'verify_email' });
    const link = fake.lastLink('carol@acme.test', 'verify-sign-up')!;
    // The link opens a new tab on the same device: a new client, the same storage.
    const linkTab = clientOn(fake, { storage });
    await expect(linkTab.signUp.finish(link)).resolves.toEqual({ done: true });
    expect(linkTab.session.get()).toMatchObject({ status: 'signed-in', user: { email: 'carol@acme.test' } });
    expect(await storage.get(`bridge:${fake.issuer}:sign-up`)).toBeNull();
  });

  it('sends the plan a sign-up names, and nothing of it when there is none', async () => {
    const { fake } = issuerWithPeople();
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'ivy@acme.test', password: PASSWORD, plan: 'pro', currency: 'SEK', interval: 'year' });
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'jay@acme.test', password: PASSWORD, currency: 'SEK', interval: 'year' });
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'kim@acme.test', password: PASSWORD, plan: 'pro', currency: 'SEK' });
    const sent = fake.requests.filter((each) => each.path.endsWith('/sign-up')).map((each) => each.body as Record<string, unknown>);
    expect(sent.find((body) => body['email'] === 'ivy@acme.test')).toMatchObject({ plan: 'pro', currency: 'SEK', interval: 'year' });
    // The price goes only with a plan and both of its parts.
    expect(sent.find((body) => body['email'] === 'jay@acme.test')).not.toHaveProperty('plan');
    expect(sent.find((body) => body['email'] === 'jay@acme.test')).not.toHaveProperty('currency');
    expect(sent.find((body) => body['email'] === 'kim@acme.test')).not.toHaveProperty('currency');
  });

  it('sends a sign-up\'s attribution with it, and nothing of it when there is none', async () => {
    const { fake } = issuerWithPeople();
    const attribution = { first: { utm_source: 'reddit', rdt_cid: 'c1' }, last: { utm_source: 'youtube' }, marketingConsent: true };
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'gil@acme.test', password: PASSWORD, attribution });
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'hal@acme.test', password: PASSWORD });
    const sent = fake.requests.filter((each) => each.path.endsWith('/sign-up')).map((each) => each.body as Record<string, unknown>);
    expect(sent.find((body) => body['email'] === 'gil@acme.test')?.['attribution']).toEqual(attribution);
    expect(sent.find((body) => body['email'] === 'hal@acme.test')).not.toHaveProperty('attribution');
  });

  it('names the connect request a sign-up is beside as connect_request, never as the request it signs in on (TBP-833)', async () => {
    const { fake } = issuerWithPeople();
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'lea@acme.test', password: PASSWORD, connectRequest: 'req_0123456789abcdefghij' });
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'max@acme.test', password: PASSWORD, connectRequest: '' });
    const sent = fake.requests.filter((each) => each.path.endsWith('/sign-up')).map((each) => each.body as Record<string, unknown>);
    expect(sent.find((body) => body['email'] === 'lea@acme.test')).toMatchObject({ connect_request: 'req_0123456789abcdefghij' });
    expect(sent.find((body) => body['email'] === 'lea@acme.test')).not.toHaveProperty('request');
    expect(sent.find((body) => body['email'] === 'max@acme.test')).not.toHaveProperty('connect_request');
  });

  it('finishes a sign-up with the password the person chooses at the link, when it was started with none', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    await clientOn(fake, { storage }).signUp.start({ email: 'ivy@acme.test' });
    const link = fake.lastLink('ivy@acme.test', 'verify-sign-up')!;
    await clientOn(fake, { storage }).signUp.finish(link, PASSWORD).catch(() => undefined);
    const verify = fake.requests.filter((each) => each.path.endsWith('/sign-up/verify')).pop()!;
    expect(verify.body).toMatchObject({ token: link, password: PASSWORD, code_verifier: expect.any(String) });
  });

  it('answers the same for an address that already has an account', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).signUp.start({ email: 'alice@acme.test', password: PASSWORD })).resolves.toEqual({ next: 'verify_email' });
  });

  it('says wrong-device on another device, and the link still works on the right one', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    await clientOn(fake, { storage }).signUp.start({ email: 'dan@acme.test', password: PASSWORD });
    const link = fake.lastLink('dan@acme.test', 'verify-sign-up')!;
    await expect(clientOn(fake).signUp.finish(link)).rejects.toMatchObject({ kind: 'wrong-device' });
    await expect(clientOn(fake, { storage }).signUp.finish(link)).resolves.toEqual({ done: true });
  });

  it('with the session in memory, keeps only the verifier in the shared signUpStorage: a new tab finishes after the first is gone', async () => {
    const { fake } = issuerWithPeople();
    const shared = memoryStorage();
    const firstTab = memoryStorage();
    await clientOn(fake, { storage: firstTab, signUpStorage: shared }).signUp.start({ email: 'erin@acme.test', password: PASSWORD });
    const key = `bridge:${fake.issuer}:sign-up`;
    expect(JSON.parse((await shared.get(key))!)).toMatchObject({ verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43,128}$/) });
    expect(await firstTab.get(key)).toBeNull();
    // The first tab is closed: its memory is gone. The link opens in a new tab of the same browser.
    const linkTab = clientOn(fake, { storage: memoryStorage(), signUpStorage: shared });
    await expect(linkTab.signUp.finish(fake.lastLink('erin@acme.test', 'verify-sign-up')!)).resolves.toEqual({ done: true });
    expect(linkTab.session.get()).toMatchObject({ status: 'signed-in', user: { email: 'erin@acme.test' } });
    // Used: the verifier is gone.
    expect(await shared.get(key)).toBeNull();
  });

  it('with the session in memory and no signUpStorage, a new tab cannot finish: wrong-device', async () => {
    const { fake } = issuerWithPeople();
    await clientOn(fake, { storage: memoryStorage() }).signUp.start({ email: 'fay@acme.test', password: PASSWORD });
    await expect(clientOn(fake, { storage: memoryStorage() }).signUp.finish(fake.lastLink('fay@acme.test', 'verify-sign-up')!)).rejects.toMatchObject({ kind: 'wrong-device' });
  });

  it('drops a verifier past its link\'s lifetime, and does not send it', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    await clientOn(fake, { storage }).signUp.start({ email: 'gus@acme.test', password: PASSWORD });
    const key = `bridge:${fake.issuer}:sign-up`;
    const stored = JSON.parse((await storage.get(key))!) as { verifier: string; expiresAt: number };
    await storage.set(key, JSON.stringify({ ...stored, expiresAt: Date.now() - 1 }));
    await expect(clientOn(fake, { storage }).signUp.finish(fake.lastLink('gus@acme.test', 'verify-sign-up')!)).rejects.toMatchObject({ kind: 'wrong-device' });
    expect(await storage.get(key)).toBeNull();
    const verify = fake.requests.filter((request) => request.path.endsWith('/sign-up/verify')).at(-1)!;
    expect(verify.body).not.toHaveProperty('code_verifier');
  });

  it('says link-invalid for a used or unknown link', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).signUp.finish('nope')).rejects.toMatchObject({ kind: 'link-invalid' });
  });
});

describe('sign-in links (magic links), finished on the device that asked', () => {
  it('asks for a link, then signs in from it in another tab of the same browser; the verifier is kept only until then', async () => {
    const { fake } = issuerWithPeople();
    const shared = memoryStorage();
    await expect(clientOn(fake, { storage: memoryStorage(), signUpStorage: shared }).magicLink.start('alice@acme.test')).resolves.toEqual({ next: 'verify_email' });
    const key = `bridge:${fake.issuer}:magic-link`;
    const stored = JSON.parse((await shared.get(key))!) as { verifier: string; expiresAt: number };
    expect(stored.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    // Kept no longer than the link works.
    expect(stored.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);
    const request = fake.requests.find((each) => each.path.endsWith('/magic-link'))!;
    expect(request.body).toEqual({ email: 'alice@acme.test', code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), code_challenge_method: 'S256' });
    expect(request.body).not.toHaveProperty('code_verifier');
    const linkTab = clientOn(fake, { storage: memoryStorage(), signUpStorage: shared });
    const link = fake.lastLink('alice@acme.test', 'magic-link')!;
    await expect(linkTab.magicLink.finish(link)).resolves.toEqual({ done: true });
    expect(linkTab.session.get()).toMatchObject({ status: 'signed-in', user: { email: 'alice@acme.test' } });
    expect(await shared.get(key)).toBeNull();
    // Used once: a second time it is no link at all.
    await expect(clientOn(fake, { signUpStorage: shared }).magicLink.finish(link)).rejects.toMatchObject({ kind: 'link-invalid' });
  });

  it('opened on another device, fails with wrong-device and still works on the right one', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    await clientOn(fake, { storage }).magicLink.start('bob@acme.test');
    const link = fake.lastLink('bob@acme.test', 'magic-link')!;
    await expect(clientOn(fake).magicLink.finish(link)).rejects.toMatchObject({ kind: 'wrong-device' });
    const step = await clientOn(fake, { storage }).magicLink.finish(link);
    expect(step).toMatchObject({ done: false, next: 'workspace' });
  });

  it('drops a verifier past its link\'s lifetime, and does not send it', async () => {
    const { fake } = issuerWithPeople();
    const storage = memoryStorage();
    await clientOn(fake, { storage }).magicLink.start('alice@acme.test');
    const key = `bridge:${fake.issuer}:magic-link`;
    const stored = JSON.parse((await storage.get(key))!) as { verifier: string; expiresAt: number };
    await storage.set(key, JSON.stringify({ ...stored, expiresAt: Date.now() - 1 }));
    await expect(clientOn(fake, { storage }).magicLink.finish(fake.lastLink('alice@acme.test', 'magic-link')!)).rejects.toMatchObject({ kind: 'wrong-device' });
    expect(await storage.get(key)).toBeNull();
    expect(fake.requests.filter((each) => each.path.endsWith('/magic-link/verify')).at(-1)!.body).not.toHaveProperty('code_verifier');
  });

  it('answers the same for an address with no account, and keeps no verifier when the app does not offer links', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).magicLink.start('nobody@acme.test')).resolves.toEqual({ next: 'verify_email' });
    expect(fake.lastLink('nobody@acme.test', 'magic-link')).toBeNull();
    const off = issuerWithPeople({ methods: ['password'] }).fake;
    const storage = memoryStorage();
    await expect(clientOn(off, { storage }).magicLink.start('alice@acme.test')).rejects.toMatchObject({ kind: 'forbidden', code: 'method_disabled' });
    expect(await storage.get(`bridge:${off.issuer}:magic-link`)).toBeNull();
  });

  it('reads a sign-in link from the page address', () => {
    expect(readEmailLink('#bridge=magic-link&token=abc')).toEqual({ kind: 'magic-link', token: 'abc' });
  });
});

describe('passkeys', () => {
  const withPasskeys = () => issuerWithPeople({ methods: ['password', 'magicLink', 'passkeys'] });
  /** Alice signed in on a device whose authenticator holds a passkey she added. */
  async function aliceWithPasskey(fake: ReturnType<typeof withPasskeys>['fake'], device = fakeWebAuthn()) {
    const client = clientOn(fake, { webauthn: device });
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const added = await client.passkeys.add('Work laptop');
    return { client, device, added };
  }

  it('adds a passkey while signed in, lists it, and signs in with it: a code bound to this device, no address typed', async () => {
    const { fake } = withPasskeys();
    const { device, added, client } = await aliceWithPasskey(fake);
    expect(added).toMatchObject({ name: 'Work laptop', deviceType: 'multiDevice' });
    expect(await client.passkeys.list()).toEqual([added]);
    const fresh = clientOn(fake, { webauthn: device });
    await expect(fresh.passkeys.signIn()).resolves.toEqual({ done: true });
    expect(fresh.session.get()).toMatchObject({ status: 'signed-in', user: { email: 'alice@acme.test' } });
    const options = fake.requests.filter((each) => each.path.endsWith('/passkeys/sign-in/options')).at(-1)!;
    expect(options.body).toEqual({ code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), code_challenge_method: 'S256' });
    const exchange = tokenCalls(fake, 'authorization_code').at(-1)!.body as { code_verifier: string };
    expect(challengeOf(exchange.code_verifier)).toBe((options.body as { code_challenge: string }).code_challenge);
  });

  it('naming an address signs in only with that address\'s passkey, and asks which workspace for someone in several', async () => {
    const { fake } = withPasskeys();
    const { device } = await aliceWithPasskey(fake);
    await expect(clientOn(fake, { webauthn: device }).passkeys.signIn({ email: 'bob@acme.test' })).rejects.toMatchObject({ kind: 'wrong-credentials', code: 'passkey_refused' });
    const bobDevice = fakeWebAuthn();
    const bob = clientOn(fake, { webauthn: bobDevice });
    await bob.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
    await bob.passkeys.add();
    const step = await clientOn(fake, { webauthn: bobDevice }).passkeys.signIn({ email: 'bob@acme.test' });
    expect(step).toMatchObject({ done: false, next: 'workspace' });
    if (!step.done && step.next === 'workspace') await expect(step.choose('ws-globex')).resolves.toEqual({ done: true });
  });

  it('says plainly what went wrong: a closed dialog, a passkey Bridge does not know, a browser without passkeys, an app that does not offer them', async () => {
    const { fake } = withPasskeys();
    const { device } = await aliceWithPasskey(fake);
    device.cancelNext();
    await expect(clientOn(fake, { webauthn: device }).passkeys.signIn()).rejects.toMatchObject({ kind: 'cancelled' });
    const stranger = fakeWebAuthn();
    await stranger.create({ challenge: 'x' });
    await expect(clientOn(fake, { webauthn: stranger }).passkeys.signIn()).rejects.toMatchObject({ kind: 'wrong-credentials', code: 'unknown_passkey' });
    await expect(clientOn(fake, { webauthn: fakeWebAuthn({ supported: false }) }).passkeys.signIn()).rejects.toMatchObject({ kind: 'not-supported' });
    const off = issuerWithPeople().fake;
    await expect(clientOn(off, { webauthn: device }).passkeys.signIn()).rejects.toMatchObject({ kind: 'forbidden', code: 'method_disabled' });
  });

  it('an autofill wait the browser cannot run is `cancelled`, so a page shows no error on load; a dialog the person opened still says it', async () => {
    const { fake } = withPasskeys();
    const { device } = await aliceWithPasskey(fake);
    // What headless Chromium does: the conditional-mediation request fails with something that is not "closed" or "timed out".
    const cannot = { ...device, get: () => Promise.reject(Object.assign(new Error('The operation is not supported.'), { name: 'NotSupportedError' })) };
    await expect(clientOn(fake, { webauthn: cannot }).passkeys.signIn({ autofill: true })).rejects.toMatchObject({ kind: 'cancelled' });
    await expect(clientOn(fake, { webauthn: cannot }).passkeys.signIn()).rejects.toMatchObject({ kind: 'not-supported' });
    // An answer Bridge refuses after the person picked a passkey is not hidden.
    const stranger = fakeWebAuthn();
    await stranger.create({ challenge: 'x' });
    await expect(clientOn(fake, { webauthn: stranger }).passkeys.signIn({ autofill: true })).rejects.toMatchObject({ kind: 'wrong-credentials', code: 'unknown_passkey' });
  });

  it('refuses the same device twice, and removes a passkey', async () => {
    const { fake } = withPasskeys();
    const { client, device, added } = await aliceWithPasskey(fake);
    // The same credential sent again, as a browser that ignored the exclusion list would: Bridge refuses it.
    const sameDevice = { ...device, create: (options: Record<string, unknown>) => device.create(options).then((made) => ({ ...made, id: added.id, rawId: added.id })) };
    const other = clientOn(fake, { webauthn: sameDevice });
    await other.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    await expect(other.passkeys.add()).rejects.toMatchObject({ kind: 'conflict', code: 'passkey_exists' });
    await client.passkeys.remove(added.id);
    expect((await client.passkeys.list()).some((each) => each.id === added.id)).toBe(false);
  });

  it('sets up a passkey from an emailed link on the device that asked, keeping the verifier only for the link\'s lifetime, and signs in', async () => {
    const { fake } = withPasskeys();
    const shared = memoryStorage();
    const device = fakeWebAuthn();
    await expect(clientOn(fake, { storage: memoryStorage(), signUpStorage: shared, webauthn: device }).passkeys.setupLink.request('alice@acme.test')).resolves.toEqual({ next: 'verify_email' });
    const key = `bridge:${fake.issuer}:passkey-setup`;
    const stored = JSON.parse((await shared.get(key))!) as { verifier: string; expiresAt: number };
    expect(stored.expiresAt).toBeLessThanOrEqual(Date.now() + 24 * 3600 * 1000);
    const token = fake.lastLink('alice@acme.test', 'passkey-setup')!;
    expect(readEmailLink(`#bridge=passkey-setup&token=${token}`)).toEqual({ kind: 'passkey-setup', token });
    await expect(clientOn(fake, { webauthn: device }).passkeys.setupLink.finish(token)).rejects.toMatchObject({ kind: 'wrong-device' });
    const linkTab = clientOn(fake, { storage: memoryStorage(), signUpStorage: shared, webauthn: device });
    await expect(linkTab.passkeys.setupLink.finish(token, 'Phone')).resolves.toEqual({ done: true });
    expect(await shared.get(key)).toBeNull();
    await expect(clientOn(fake, { webauthn: device }).passkeys.signIn()).resolves.toEqual({ done: true });
  });
});

describe('forgot and reset password', () => {
  it('sends a link, sets the password, signs nobody in, and ends every session', async () => {
    const { fake } = issuerWithPeople();
    const signedIn = clientOn(fake);
    await signedIn.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const client = clientOn(fake);
    await client.password.forgot('alice@acme.test');
    const token = fake.lastLink('alice@acme.test', 'reset-password')!;
    await client.password.set(token, 'a brand new password');
    expect(client.session.get().status).toBe('signed-out');
    expect(fake.sessions().every((session) => session.ended)).toBe(true);
    await expect(client.signIn.start({ email: 'alice@acme.test', password: 'a brand new password' })).resolves.toEqual({ done: true });
  });

  it('answers the same for an unknown address', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).password.forgot('nobody@acme.test')).resolves.toBeUndefined();
  });

  it('refuses a used reset link', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await client.password.forgot('alice@acme.test');
    const token = fake.lastLink('alice@acme.test', 'reset-password')!;
    await client.password.set(token, 'a brand new password');
    await expect(client.password.set(token, 'another new password')).rejects.toMatchObject({ kind: 'link-invalid' });
  });
});

describe('sign-in options and invites', () => {
  it('reads the sign-in options when the issuer lists them', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).signIn.options()).resolves.toEqual({ app: { id: fake.appId }, signUp: true, methods: ['password', 'magicLink'], social: [], password: { minLength: 8, maxLength: 128 } });
    // An app that offers no passwords lists no password rules.
    const linksOnly = issuerWithPeople({ methods: ['magicLink'] }).fake;
    await expect(clientOn(linksOnly).signIn.options()).resolves.toEqual({ app: { id: linksOnly.appId }, signUp: true, methods: ['magicLink'], social: [] });
  });

  it('answers not-offered while the issuer does not list them', async () => {
    const { fake } = issuerWithPeople({ metadata: 'standard' });
    const client = clientOn(fake);
    await expect(client.signIn.options()).rejects.toMatchObject({ kind: 'not-offered' });
    await expect(client.invites.preview('t')).rejects.toMatchObject({ kind: 'not-offered' });
    await expect(client.invites.accept('t')).rejects.toMatchObject({ kind: 'not-offered' });
  });
});

describe('invites: preview, sign up from one, or sign in and accept', () => {
  const ACME = { id: 'ws-acme', name: 'Acme' };

  it('previews an open invite with the token in the body, never in the address', async () => {
    const { fake } = issuerWithPeople();
    const token = fake.invite('new@acme.test', ACME);
    const client = clientOn(fake);
    await expect(client.invites.preview(token)).resolves.toEqual({ state: 'open', workspace: { name: 'Acme', logo: null }, account: false });
    const asked = fake.requests.find((request) => request.path.endsWith('/invites/preview'))!;
    expect(asked).toMatchObject({ method: 'POST', path: `/v2/identity-access/apps/${fake.appId}/invites/preview`, body: { token } });
    expect(fake.requests.every((request) => !request.path.includes(token))).toBe(true);
    expect(asked.headers).not.toHaveProperty('authorization');
  });

  it('says when the invited address already has an account', async () => {
    const { fake } = issuerWithPeople();
    const token = fake.invite('bob@acme.test', { id: 'ws-initech', name: 'Initech' });
    await expect(clientOn(fake).invites.preview(token)).resolves.toMatchObject({ state: 'open', account: true });
  });

  it('previews a revoked, used, expired or unknown invite by its state only', async () => {
    const { fake, alice } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: alice.email, password: PASSWORD });
    const revoked = (await client.team.invites.create({ email: 'gone@acme.test' })).id;
    const revokedToken = fake.lastLink('gone@acme.test', 'invite')!;
    await client.team.invites.revoke(revoked);
    const expiredToken = fake.invite('late@acme.test', ACME);
    fake.expireInvites('late@acme.test');
    const usedToken = fake.invite('used@acme.test', ACME);
    await clientOn(fake).invites.signUp({ token: usedToken, password: PASSWORD });

    const fresh = clientOn(fake);
    await expect(fresh.invites.preview(revokedToken)).resolves.toEqual({ state: 'revoked' });
    await expect(fresh.invites.preview(usedToken)).resolves.toEqual({ state: 'used' });
    await expect(fresh.invites.preview(expiredToken)).resolves.toEqual({ state: 'expired' });
    await expect(fresh.invites.preview('ws-acme_made-up')).resolves.toEqual({ state: 'expired' });
  });

  it('signs a new person up from the invite and in, in the inviting workspace, with no email to verify', async () => {
    const { fake } = issuerWithPeople();
    const token = fake.invite('new@acme.test', ACME, 'EDITOR');
    const storage = memoryStorage();
    const client = clientOn(fake, { storage });
    await expect(client.invites.signUp({ token, password: PASSWORD, firstName: 'New', lastName: 'Person' })).resolves.toEqual({ done: true });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', user: { email: 'new@acme.test' }, workspace: { id: 'ws-acme' } });
    expect(fake.person('new@acme.test')!.workspaces).toEqual([{ id: 'ws-acme', name: 'Acme', role: 'EDITOR' }]);
    const signUp = fake.requests.find((request) => request.path.endsWith('/sign-up'))!;
    expect(signUp.body).toEqual({ invite: token, password: PASSWORD, code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), code_challenge_method: 'S256', firstName: 'New', lastName: 'Person' });
    // The code is bound to this device: the verifier traded for it matches the challenge, and none was stored for another tab.
    const exchange = tokenCalls(fake, 'authorization_code')[0]!.body as { code_verifier: string };
    expect(challengeOf(exchange.code_verifier)).toBe((signUp.body as { code_challenge: string }).code_challenge);
    expect(await storage.get(`bridge:${fake.issuer}:sign-up`)).toBeNull();
    expect(fake.sentLinks.filter((link) => link.to === 'new@acme.test').map((link) => link.purpose)).toEqual(['invite-new']);
  });

  it('refuses a sign-up from an invite for an address with an account, or for another address', async () => {
    const { fake } = issuerWithPeople();
    const forBob = fake.invite('bob@acme.test', { id: 'ws-initech', name: 'Initech' });
    await expect(clientOn(fake).invites.signUp({ token: forBob, password: PASSWORD })).rejects.toMatchObject({ kind: 'conflict', code: 'account_exists' });
    const forNew = fake.invite('new@acme.test', ACME);
    await expect(clientOn(fake).invites.signUp({ token: forNew, password: PASSWORD, email: 'other@acme.test' })).rejects.toMatchObject({ kind: 'forbidden', code: 'invite_for_another_address' });
    await expect(clientOn(fake).invites.signUp({ token: 'ws-acme_made-up', password: PASSWORD })).rejects.toMatchObject({ kind: 'link-invalid', code: 'invite_expired' });
  });

  it('accepts as the signed-in person, then moves the session into the invited workspace', async () => {
    const { fake, bob } = issuerWithPeople();
    const token = fake.invite(bob.email, { id: 'ws-initech', name: 'Initech' }, 'EDITOR');
    const client = clientOn(fake);
    const step = await client.signIn.start({ email: bob.email, password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose('ws-acme');
    await expect(client.invites.accept(token)).resolves.toEqual({ workspace: { id: 'ws-initech', name: 'Initech' }, member: { id: `mem-${bob.id}`, role: 'EDITOR' } });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-initech' } });
    const accept = fake.requests.find((request) => request.path === '/v2/identity-access/invites/accept')!;
    expect(accept.body).toEqual({ token });
    expect(accept.headers['authorization']).toMatch(/^Bearer /);
    expect(tokenCalls(fake, 'refresh_token').at(-1)!.body).toMatchObject({ workspace: 'ws-initech' });
    await expect(client.invites.accept(token)).rejects.toMatchObject({ kind: 'link-invalid', code: 'invite_used' });
  });

  it('refuses an accept for another address, by a member already, or with nobody signed in', async () => {
    const { fake, alice, bob } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: alice.email, password: PASSWORD });
    const forBob = fake.invite(bob.email, { id: 'ws-initech', name: 'Initech' });
    await expect(client.invites.accept(forBob)).rejects.toMatchObject({ kind: 'forbidden', code: 'invite_for_another_address' });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-acme' } });
    const forAlice = fake.invite(alice.email, ACME);
    await expect(client.invites.accept(forAlice)).rejects.toMatchObject({ kind: 'conflict', code: 'already_member' });
    await expect(clientOn(fake).invites.accept(forBob)).rejects.toMatchObject({ kind: 'signed-out' });
  });

  it('a new token stops the old one working (sent again)', async () => {
    const { fake } = issuerWithPeople();
    const first = fake.invite('new@acme.test', ACME);
    const second = fake.invite('new@acme.test', ACME);
    expect(second).not.toBe(first);
    await expect(clientOn(fake).invites.preview(first)).resolves.toEqual({ state: 'expired' });
    await expect(clientOn(fake).invites.preview(second)).resolves.toMatchObject({ state: 'open' });
  });
});

describe('hand-off: signing in for a program on this machine', () => {
  const challenge = challengeOf('the-programs-own-verifier-that-never-leaves-it');

  it('signs in with the program\'s challenge and returns the code without trading it', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    const step = await client.signIn.handoff({ email: 'alice@acme.test', password: PASSWORD, codeChallenge: challenge });
    expect(step).toMatchObject({ done: true, code: expect.any(String) });
    expect(tokenCalls(fake)).toHaveLength(0);
    expect(client.session.get().status).toBe('signed-out');
    expect(fake.requests.find((request) => request.path.endsWith('/sign-in'))!.body).toMatchObject({ code_challenge: challenge });
  });

  it('asks which workspace, and still returns only the code', async () => {
    const { fake } = issuerWithPeople();
    const step = await clientOn(fake).signIn.handoff({ email: 'bob@acme.test', password: PASSWORD, codeChallenge: challenge });
    if (step.done) throw new Error('expected a step');
    await expect(step.choose('ws-globex')).resolves.toMatchObject({ done: true, code: expect.any(String) });
    expect(tokenCalls(fake)).toHaveLength(0);
  });

  it('refuses a challenge that is not S256', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).signIn.handoff({ email: 'a@b.test', password: PASSWORD, codeChallenge: 'plain' })).rejects.toMatchObject({ kind: 'invalid' });
  });

  it.each([
    ['http://127.0.0.1:53123/callback', true],
    ['http://[::1]:53123/callback', true],
    ['http://localhost:53123/callback', false],
    ['https://127.0.0.1:53123/callback', false],
    ['http://127.0.0.1/callback', false],
    ['http://evil.test:53123/callback', false],
    ['http://127.0.0.1.evil.test:53123/callback', false],
    ['http://127.0.0.1.evil.com:53123/callback', false],
    ['http://user@127.0.0.1:53123/callback', false],
    ['http://127.0.0.1@evil.test:53123/callback', false],
    ['http://127.0.0.1@evil.com/callback', false],
    ['http://127.0.0.1:53123/callback#x', false],
    ['http://[::ffff:127.0.0.1]:53123/callback', false],
    ['http://127.0.0.1:53123/', false],
    ['http://127.0.0.1:53123/cb', false],
    ['http://127.0.0.1:53123/callback/', false],
    ['http://127.0.0.1:53123/callback/x', false],
    ['http://127.0.0.1:53123/%63allback', false],
    ['http://127.0.0.1:53123/other/callback', false],
    ['not a url', false],
  ])('returns a code to %s: %s', (address, allowed) => {
    expect(isLoopbackRedirect(address)).toBe(allowed);
  });

  const query = (redirect: string, extra = '') =>
    `?code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(redirect)}&state=state-123456${extra}`;

  it('reads a hand-off request, and sends the code back with the state and the issuer', () => {
    const request = readHandoffRequest(query('http://127.0.0.1:5000/callback'));
    const back = new URL(handoffReturnUrl(request, 'the-code', 'https://bridge.test/identity-access/apps/app-1'));
    expect(back.origin + back.pathname).toBe('http://127.0.0.1:5000/callback');
    expect(back.searchParams.get('code')).toBe('the-code');
    expect(back.searchParams.get('state')).toBe('state-123456');
    expect(back.searchParams.get('iss')).toBe('https://bridge.test/identity-access/apps/app-1');
    expect(() => handoffReturnUrl(request, 'the-code', '')).toThrow(/issuer/);
  });

  it('refuses a callback other than /callback, and a parameter given twice', () => {
    expect(() => readHandoffRequest(query('http://127.0.0.1:5000/cb'))).toThrow(/callback/);
    expect(() => readHandoffRequest(query('http://127.0.0.1:5000/callback', `&redirect_uri=${encodeURIComponent('https://evil.test/callback')}`))).toThrow(/more than once/);
    expect(() => readHandoffRequest(query('http://127.0.0.1:5000/callback', '&state=another-state-1'))).toThrow(/more than once/);
    expect(() => readHandoffRequest(query('http://127.0.0.1:5000/callback', `&code_challenge=${challenge}`))).toThrow(/more than once/);
  });

  it('refuses a request that would send the code off the machine', () => {
    expect(() => readHandoffRequest(`code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fevil.test%2F&state=state-123456`)).toThrow(/loopback|127\.0\.0\.1/);
    expect(() => readHandoffRequest(`code_challenge=${challenge}&code_challenge_method=plain&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback&state=state-123456`)).toThrow(/S256/);
    expect(() => readHandoffRequest(`code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback`)).toThrow(/state/);
  });
});

describe('email links', () => {
  it('reads the kind and token from the fragment', () => {
    expect(readEmailLink('https://app.test/auth#bridge=verify-email&token=abc')).toEqual({ kind: 'verify-email', token: 'abc' });
    expect(readEmailLink('#bridge=reset-password&token=t1')).toEqual({ kind: 'reset-password', token: 't1' });
    expect(readEmailLink('https://app.test/auth?token=abc')).toBeNull();
    expect(readEmailLink('#bridge=other&token=abc')).toBeNull();
    expect(readEmailLink('#bridge=invite&token=ws-1_abc')).toEqual({ kind: 'invite', token: 'ws-1_abc' });
  });
});

describe('takeEmailLink: the token leaves the address bar and the history', () => {
  function pageAt(url: string) {
    const at = new URL(url);
    const replaced: string[] = [];
    const win: EmailLinkWindow = {
      location: { hash: at.hash, pathname: at.pathname, search: at.search },
      history: { state: { kept: true }, replaceState: (_data, _unused, next) => void replaced.push(String(next)) },
    };
    return { win, replaced };
  }

  it('takes an invite link and replaces the address without its fragment, keeping the query', () => {
    const { win, replaced } = pageAt('https://app.test/auth/invite?lang=de#bridge=invite&token=ws-1_secret');
    expect(takeEmailLink('invite', win)).toEqual({ kind: 'invite', token: 'ws-1_secret' });
    expect(replaced).toEqual(['/auth/invite?lang=de']);
  });

  it('leaves a link of another kind, and any other fragment, where it is', () => {
    const other = pageAt('https://app.test/auth/invite#bridge=verify-email&token=t');
    expect(takeEmailLink('invite', other.win)).toBeNull();
    expect(other.replaced).toEqual([]);
    const plain = pageAt('https://app.test/docs#section-2');
    expect(takeEmailLink(undefined, plain.win)).toBeNull();
    expect(plain.replaced).toEqual([]);
  });

  it('takes any Bridge link without a kind, and nothing outside a browser', () => {
    const { win } = pageAt('https://app.test/auth#bridge=reset-password&token=r1');
    expect(takeEmailLink(undefined, win)).toEqual({ kind: 'reset-password', token: 'r1' });
    expect(takeEmailLink('invite', undefined)).toBeNull();
  });
});
