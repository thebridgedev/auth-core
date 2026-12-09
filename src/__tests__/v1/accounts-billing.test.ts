import { describe, expect, it } from 'vitest';
import { billingNotice, readCheckoutReturn, type BillingFacts, type Plan } from '../../billing.js';
import { checkoutSetupProblem } from '../../core/errors.js';
import { clientOn, issuerWithPeople, PASSWORD } from './helpers.js';

async function aliceClient() {
  const { fake, alice, bob } = issuerWithPeople();
  const client = clientOn(fake);
  await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
  return { fake, client, alice, bob };
}

describe('accounts: the person, workspaces and the team, over REST', () => {
  it('reads and updates the person', async () => {
    const { client, fake } = await aliceClient();
    await expect(client.me.get()).resolves.toMatchObject({ email: 'alice@acme.test', firstName: 'Alice' });
    await expect(client.me.update({ firstName: 'Alicia' })).resolves.toMatchObject({ firstName: 'Alicia' });
    const patch = fake.requests.find((request) => request.method === 'PATCH' && request.path === '/v2/accounts/me')!;
    expect(patch.body).toEqual({ firstName: 'Alicia' });
    expect(patch.headers['authorization']).toMatch(/^Bearer /);
  });

  it('lists the workspaces with names for a chooser, and switches', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
    const workspaces = await client.workspaces.list();
    expect(workspaces.map((each) => each.name)).toEqual(['Acme', 'Globex']);
    await client.workspaces.switch('ws-globex');
    expect(client.session.get()).toMatchObject({ workspace: { id: 'ws-globex' } });
  });

  it('refuses a switch to a workspace the person is not in, and keeps the session', async () => {
    const { client } = await aliceClient();
    await expect(client.workspaces.switch('ws-globex')).rejects.toMatchObject({ kind: 'forbidden' });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-acme' } });
  });

  it('removes the person\'s own user from the workspace they are signed in to, then signs out; the only Owner is refused (TBP-1148)', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
    await expect(client.workspaces.leave('ws-globex')).rejects.toMatchObject({ kind: 'forbidden' });
    expect(client.session.get()).toMatchObject({ status: 'signed-in' });
    await expect(client.workspaces.leave('ws-acme')).resolves.toMatchObject({ removed: true, workspace: 'ws-acme' });
    expect(fake.requests.some((request) => request.method === 'DELETE' && request.path === '/v2/accounts/me/memberships/ws-acme')).toBe(true);
    expect(client.session.get()).toMatchObject({ status: 'signed-out' });
    const { client: alice } = await aliceClient();
    await expect(alice.workspaces.leave('ws-acme')).rejects.toMatchObject({ kind: 'conflict', status: 409 });
  });

  it('an Owner reads that the workspace waits to be deleted, with its date, and restores it; the session is renewed and says active (TBP-1165)', async () => {
    const { fake } = issuerWithPeople();
    fake.scheduleDeletion('ws-acme', '2027-01-06T10:00:00.000Z');
    const client = clientOn(fake);
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-acme', standing: 'deletion_scheduled' } });
    await expect(client.team.workspace.get()).resolves.toMatchObject({ id: 'ws-acme', state: 'deletion_scheduled', deleteAt: '2027-01-06T10:00:00.000Z' });
    await expect(client.team.workspace.restore()).resolves.toMatchObject({ id: 'ws-acme', state: 'active', deleteAt: null });
    expect(fake.requests.some((request) => request.method === 'POST' && request.path === '/v2/accounts/workspace/restore')).toBe(true);
    // No sign-out: the renewed session says the workspace is active.
    expect(client.session.get()).toMatchObject({ status: 'signed-in', workspace: { id: 'ws-acme', standing: 'active' } });
    // It no longer waits: a second restore is refused, and the session stays.
    await expect(client.team.workspace.restore()).rejects.toMatchObject({ kind: 'conflict', status: 409 });
    expect(client.session.get()).toMatchObject({ status: 'signed-in' });
  });

  it('creates a workspace', async () => {
    const { client } = await aliceClient();
    await expect(client.workspaces.create({ name: 'New Co' })).resolves.toMatchObject({ name: 'New Co' });
  });

  it('lists members, invites and the roles the person may give', async () => {
    const { client, fake } = await aliceClient();
    await expect(client.team.members.list({ limit: 50 })).resolves.toHaveLength(2);
    expect(fake.requests.some((request) => request.path === '/v2/accounts/members?limit=50')).toBe(true);
    const invite = await client.team.invites.create({ email: 'erin@acme.test', role: 'MEMBER' });
    await expect(client.team.invites.list()).resolves.toHaveLength(1);
    await expect(client.team.invites.revoke(invite.id)).resolves.toEqual({ revoked: true });
    await expect(client.team.roles.list({ assignable: true })).resolves.toEqual([{ key: 'MEMBER', name: 'Member', privileges: [] }]);
  });

  it('@TBP-1252 says which roles the person may assign and, for the rest, Bridge\'s reason; for one member too', async () => {
    const { fake, bob } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
    const roles = await client.team.roles.forAssigning();
    expect(roles.find((each) => each.key === 'OWNER')).toEqual({ key: 'OWNER', name: 'Owner', assignable: false, reason: 'Only an Owner can make someone Owner', reasonWithKeys: 'Only an Owner can make someone Owner', missing: [] });
    expect(roles.find((each) => each.key === 'MEMBER')).toMatchObject({ assignable: true, reason: null });
    expect(fake.requests.some((request) => request.method === 'GET' && request.path === '/v2/accounts/assignable-roles')).toBe(true);
    const own = await client.team.roles.forAssigning({ memberId: `mem-${bob.id}` });
    expect(fake.requests.some((request) => request.path.startsWith('/v2/accounts/assignable-roles?memberId=mem-'))).toBe(true);
    expect(own.every((each) => each.reason === "You can't change your own role")).toBe(true);
  });

  it('@TBP-1253 says what the person may do to one member, and why not: nobody acts on themselves, only an Owner on an Owner', async () => {
    const { fake, alice, bob } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD, workspace: 'ws-acme' });
    const onSelf = await client.team.members.actions(`mem-${bob.id}`);
    expect(onSelf).toEqual({
      role: { allowed: false, reason: "You can't change your own role", reasonWithKeys: "You can't change your own role" },
      suspend: { allowed: false, reason: "You can't suspend or resume yourself", reasonWithKeys: "You can't suspend or resume yourself" },
      remove: { allowed: false, reason: 'To remove yourself, use Leave workspace', reasonWithKeys: 'To remove yourself, use Leave workspace' },
    });
    const onOwner = await client.team.members.actions(`mem-${alice.id}`);
    expect(onOwner.remove).toEqual({ allowed: false, reason: 'Only an Owner can change, suspend or remove an Owner', reasonWithKeys: 'Only an Owner can change, suspend or remove an Owner' });
    expect(fake.requests.some((request) => request.method === 'GET' && request.path === `/v2/accounts/assignable-roles?memberId=mem-${alice.id}`)).toBe(true);
  });

  it('never sends a token in a URL or a body', async () => {
    const { fake, client } = await aliceClient();
    await client.team.members.list();
    const token = await client.token();
    for (const request of fake.requests) {
      expect(request.path).not.toContain(token);
      expect(JSON.stringify(request.body ?? {})).not.toContain(token);
    }
  });

  it('answers signed-out for any of them while nobody is signed in', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).team.members.list()).rejects.toMatchObject({ kind: 'signed-out' });
  });
});

describe('activity: the audit log the person may read', () => {
  it("gives an Owner the workspace's activity, newest first, and says so", async () => {
    const { client, fake, alice, bob } = await aliceClient();
    fake.addActivity({ type: 'identity.signed_in', userId: bob.id, workspaceId: 'ws-acme', at: '2026-11-26T10:00:00.000Z' });
    fake.addActivity({ type: 'accounts.member_updated', userId: alice.id, workspaceId: 'ws-acme', data: { user: bob.id, role: 'ADMIN', changed: ['role'] }, at: '2026-11-26T11:00:00.000Z' });
    fake.addActivity({ type: 'identity.signed_in', userId: bob.id, workspaceId: 'ws-globex', at: '2026-11-26T12:00:00.000Z' });
    const page = await client.activity.list({ limit: 10 });
    expect(page.scope).toBe('workspace');
    expect(page.events.map((each) => each.type)).toEqual(['accounts.member_updated', 'identity.signed_in']);
    const request = fake.requests.find((each) => each.path.startsWith('/v2/events-and-logs/audit'))!;
    expect(request.path).toBe('/v2/events-and-logs/audit?limit=10');
    expect(request.headers['authorization']).toMatch(/^Bearer /);
  });

  it('gives anyone else only their own activity, and passes the search and the cursor on', async () => {
    const { fake, alice, bob } = issuerWithPeople();
    fake.addActivity({ type: 'identity.signed_in', userId: alice.id, workspaceId: 'ws-acme' });
    fake.addActivity({ type: 'identity.signed_in', userId: bob.id, workspaceId: 'ws-acme' });
    fake.addActivity({ type: 'identity.signed_out', userId: bob.id, workspaceId: 'ws-acme' });
    const client = clientOn(fake);
    const step = await client.signIn.start({ email: 'bob@acme.test', password: PASSWORD });
    if (!step.done && step.next === 'workspace') await step.choose('ws-acme');
    const first = await client.activity.list({ limit: 1, search: 'identity.' });
    expect(first.scope).toBe('own');
    expect(first.events.map((each) => [each.type, each.userId])).toEqual([['identity.signed_out', bob.id]]);
    const second = await client.activity.list({ limit: 1, search: 'identity.', cursor: first.next! });
    expect(second.events.map((each) => [each.type, each.userId])).toEqual([['identity.signed_in', bob.id]]);
    expect(second.next).toBeNull();
    expect(fake.requests.some((each) => each.path === `/v2/events-and-logs/audit?limit=1&search=identity.&cursor=${first.next!}`)).toBe(true);
  });

  it('keeps one person and a time span when asked (TBP-1098)', async () => {
    const { client, fake, alice, bob } = await aliceClient();
    fake.addActivity({ type: 'identity.signed_in', userId: bob.id, workspaceId: 'ws-acme', at: '2026-11-26T10:00:00.000Z' });
    fake.addActivity({ type: 'identity.signed_in', userId: alice.id, workspaceId: 'ws-acme', at: '2026-11-27T10:00:00.000Z' });
    fake.addActivity({ type: 'identity.signed_out', userId: bob.id, workspaceId: 'ws-acme', at: '2026-11-28T10:00:00.000Z' });
    const bobs = await client.activity.list({ person: bob.id });
    expect(bobs.events.map((each) => each.type)).toEqual(['identity.signed_out', 'identity.signed_in']);
    const span = await client.activity.list({ person: bob.id, from: '2026-11-27T00:00:00.000Z', to: '2026-11-28T23:59:59.999Z' });
    expect(span.events.map((each) => each.type)).toEqual(['identity.signed_out']);
    expect(fake.requests.some((each) => each.path === `/v2/events-and-logs/audit?people=${bob.id}&from=2026-11-27T00%3A00%3A00.000Z&to=2026-11-28T23%3A59%3A59.999Z`)).toBe(true);
  });

  it('answers signed-out while nobody is signed in', async () => {
    const { fake } = issuerWithPeople();
    await expect(clientOn(fake).activity.list()).rejects.toMatchObject({ kind: 'signed-out' });
  });
});

describe('billing: the payer, checkout and the portal', () => {
  const plans = [
    { key: 'free', name: 'Free', free: true, prices: [], features: [], limits: {}, archived: false, description: null, trial: null },
    { key: 'pro', name: 'Pro', free: false, prices: [{ currency: 'eur', interval: 'month', amount: 2000 }], features: [], limits: {}, archived: false, description: null, trial: null },
  ];

  it('chooses a free plan at once, and a paid one through checkout', async () => {
    const { client, fake } = await aliceClient();
    fake.setPlans(plans);
    await expect(client.billing.plans()).resolves.toHaveLength(2);
    await expect(client.billing.choosePlan({ plan: 'free' })).resolves.toEqual({ status: 'changed' });
    const paid = await client.billing.choosePlan({ plan: 'pro', currency: 'eur', interval: 'month' });
    expect(paid.status).toBe('payment_required');
    if (paid.status !== 'payment_required') return;
    expect(paid.checkout.url).toMatch(/^https:\/\//);
    await expect(client.billing.confirmCheckout(paid.checkout.session)).resolves.toMatchObject({ plan: { key: 'pro' }, access: 'ok' });
    await expect(client.billing.state()).resolves.toMatchObject({ plan: { key: 'pro' } });
  });

  it("gives each plan's features as Bridge sends them, a key and a name (TBP-1258)", async () => {
    const { client, fake } = await aliceClient();
    const pro = { ...plans[1]!, features: [{ key: 'reports', name: 'Advanced reports' }, { key: 'sso', name: 'Single sign-on' }] };
    // The type takes Bridge's shape as it is.
    const typed: Plan = pro;
    fake.setPlans([plans[0]!, typed]);
    const answered = await client.billing.plans();
    expect(answered.find((plan) => plan.key === 'pro')?.features).toEqual([
      { key: 'reports', name: 'Advanced reports' },
      { key: 'sso', name: 'Single sign-on' },
    ]);
  });

  it('fetches flags again after a plan change, since rules may read the plan', async () => {
    const { client, fake } = await aliceClient();
    fake.setPlans(plans);
    // Let the load that signing in started settle first.
    await client.flags.load();
    const loads = () => fake.requests.filter((request) => request.path.endsWith('/evaluate/flags')).length;
    const before = loads();
    await client.billing.choosePlan({ plan: 'free' });
    for (let tries = 0; loads() === before && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(loads()).toBe(before + 1);
  });

  it('@TBP-1016 reads the workspace\'s invoices and billing details, changes the buyer\'s details, and opens the card page with the return address', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake, { billingReturn: () => 'https://app.test/subscription' });
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const basis = { id: 'b1', period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' }, currency: 'EUR', total: 4900, status: 'open', issuer: null, issued: null };
    fake.setInvoices([basis]);
    await expect(client.billing.invoices()).resolves.toEqual([basis]);
    await expect(client.billing.invoice('b1')).resolves.toEqual(basis);
    await expect(client.billing.invoice('nope')).rejects.toMatchObject({ status: 404 });
    fake.setBillingDetails({ paysBy: { method: 'card_pending', daysUntilDue: 30 } });
    await expect(client.billing.details()).resolves.toMatchObject({ paysBy: { method: 'card_pending' } });
    await expect(client.billing.updateDetails({ taxId: 'SE556677889901' })).resolves.toMatchObject({ taxId: 'SE556677889901' });
    await expect(client.billing.cardSetup()).resolves.toEqual({ url: 'https://cards.bridge.test/setup' });
    expect(fake.cardSetups).toEqual(['https://app.test/subscription']);
  });

  it('@TBP-1221 reads what this period\'s invoice comes to so far, and null when nothing is billed', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake);
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    await expect(client.billing.nextInvoice()).resolves.toBeNull();
    const estimate = {
      basis: 'b1',
      billedOn: '2027-01-08T00:00:00.000Z',
      period: { start: '2026-12-08T00:00:00.000Z', end: '2027-01-08T00:00:00.000Z' },
      plan: 'pro',
      currency: 'EUR',
      lines: [
        { kind: 'plan', key: 'pro', name: 'Pro', quantity: 1, listAmount: 1000, amount: 1000 },
        { kind: 'usage', key: 'qr.codes', name: 'QR codes', quantity: 2, listAmount: 200, amount: 200, unitAmount: '100', included: 3 },
      ],
      dealDiscount: 0,
      tax: { basisPoints: null, amount: 0 },
      subtotal: 1200,
      total: 1200,
      collection: 'card',
      unpriced: [{ metric: 'tickets', name: 'Tickets', extra: 1, reason: 'not_billed' }],
    };
    fake.setNextInvoice(estimate);
    await expect(client.billing.nextInvoice()).resolves.toEqual(estimate);
    expect(fake.requests.some((request) => request.path === '/v2/billing/payer/next-invoice')).toBe(true);
  });

  it('@TBP-819 lists the add-ons on offer, adds one with the return address, and takes it off to end with the period', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake, { billingReturn: () => 'https://app.test/subscription' });
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const hotline = { key: 'hotline', kind: 'addon', name: 'Phone hotline', description: '', archived: false, prices: [{ currency: 'EUR', interval: 'month', amount: 2900 }], features: [{ key: 'hotline', name: 'Phone hotline' }], limits: [] };
    fake.setAddons([hotline, { ...hotline, key: 'setup', kind: 'one_time' }, { ...hotline, key: 'old', archived: true }]);
    await expect(client.billing.addons()).resolves.toEqual([hotline]);
    await expect(client.billing.addAddon('hotline')).resolves.toEqual({ status: 'changed' });
    expect(fake.addonChanges).toEqual([{ product: 'hotline', quantity: 1, returnUrl: 'https://app.test/subscription' }]);
    await expect(client.billing.state()).resolves.toMatchObject({ addons: [{ key: 'hotline', quantity: 1, endsAtPeriodEnd: false }] });
    await expect(client.billing.removeAddon('hotline')).resolves.toEqual({ status: 'scheduled' });
    expect(fake.addonChanges.at(-1)).toEqual({ product: 'hotline', quantity: 0, returnUrl: null });
    await expect(client.billing.state()).resolves.toMatchObject({ addons: [{ key: 'hotline', endsAtPeriodEnd: true }] });
    await expect(client.billing.addAddon('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('gives the billing portal address', async () => {
    const { client } = await aliceClient();
    await expect(client.billing.portal()).resolves.toEqual({ url: 'https://portal.bridge.test/session' });
  });

  it('sends the page a payer comes back to, with a plan choice and with the portal, when the app names one', async () => {
    const { fake } = issuerWithPeople();
    const client = clientOn(fake, { billingReturn: () => 'https://app.test/subscription' });
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    fake.setPlans(plans);
    await client.billing.choosePlan({ plan: 'pro', currency: 'eur', interval: 'month' });
    await client.billing.portal();
    expect(fake.planChoices).toEqual([{ plan: 'pro', returnUrl: 'https://app.test/subscription' }]);
    expect(fake.portalReturns).toEqual(['https://app.test/subscription']);
    // A call that names its own wins; with none named, none is sent.
    await client.billing.choosePlan({ plan: 'pro', returnUrl: 'https://app.test/elsewhere' });
    expect(fake.planChoices.at(-1)).toEqual({ plan: 'pro', returnUrl: 'https://app.test/elsewhere' });
    const plain = await aliceClient();
    plain.fake.setPlans(plans);
    await plain.client.billing.choosePlan({ plan: 'pro' });
    expect(plain.fake.planChoices).toEqual([{ plan: 'pro', returnUrl: null }]);
  });

  it('names a checkout that could not start because of how the app is set up, so a screen can tell the payer plainly and the developer exactly', async () => {
    const { fake } = issuerWithPeople();
    fake.setPlans(plans);
    fake.requireCheckoutReturnOn(['https://app.test']);
    const client = clientOn(fake, { billingReturn: 'https://other.test/subscription' });
    await client.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    const refused = await client.billing.choosePlan({ plan: 'pro' }).catch((error: unknown) => error);
    expect(checkoutSetupProblem(refused)).toBe('return-url-not-registered');
    expect(refused).toMatchObject({ kind: 'conflict', code: 'return-url-not-registered' });
    const plain = clientOn(fake);
    await plain.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    expect(checkoutSetupProblem(await plain.billing.choosePlan({ plan: 'pro' }).catch((error: unknown) => error))).toBe('no-return-url');
    expect(checkoutSetupProblem(new Error('x'))).toBeNull();
    const allowed = clientOn(fake, { billingReturn: 'https://app.test/subscription' });
    await allowed.signIn.start({ email: 'alice@acme.test', password: PASSWORD });
    await expect(allowed.billing.choosePlan({ plan: 'pro' })).resolves.toMatchObject({ status: 'payment_required' });
  });

  it('schedules a downgrade for the end of the period, keeps the plan on request, and waits for the payment of an upgrade', async () => {
    const { client, fake } = await aliceClient();
    const mega = { key: 'mega', name: 'Mega', free: false, prices: [{ currency: 'eur', interval: 'month', amount: 9000 }], features: [], limits: {}, archived: false, description: null, trial: null };
    fake.setPlans([...plans, mega]);
    fake.setFacts({ plan: { key: 'pro', name: 'Pro' }, status: 'active', access: 'ok', periodEnd: '2026-12-24T00:00:00.000Z' });
    await expect(client.billing.choosePlan({ plan: 'free' })).resolves.toEqual({ status: 'scheduled' });
    await expect(client.billing.state()).resolves.toMatchObject({ plan: { key: 'pro' }, waiting: { plan: 'free', waitsFor: 'period_end', at: '2026-12-24T00:00:00.000Z' } });
    await expect(client.billing.keepPlan('pro')).resolves.toEqual({ status: 'changed' });
    await expect(client.billing.state()).resolves.toMatchObject({ plan: { key: 'pro' }, waiting: null });
    await expect(client.billing.choosePlan({ plan: 'mega' })).resolves.toEqual({ status: 'waiting_for_payment' });
    await expect(client.billing.state()).resolves.toMatchObject({ plan: { key: 'pro' }, waiting: { plan: 'mega', waitsFor: 'payment' } });
    fake.settlePayment();
    await expect(client.billing.state()).resolves.toMatchObject({ plan: { key: 'mega' }, waiting: null });
  });

  it('reads a return from checkout', () => {
    expect(readCheckoutReturn('https://app.test/billing?stripe_success=1&session_id=cs_test_1')).toEqual({ session: 'cs_test_1' });
    expect(readCheckoutReturn('https://app.test/billing')).toBeNull();
    expect(readCheckoutReturn('https://app.test/billing?session_id=<script>')).toBeNull();
  });

  describe('the notice to show', () => {
    const base: BillingFacts = { plan: { key: 'pro', name: 'Pro' }, status: 'active', access: 'ok', limits: {}, usage: {}, periodStart: null, periodEnd: '2026-12-01T00:00:00.000Z', trialEnd: null, cancelAtPeriodEnd: false, waiting: null, locked: false };
    const now = Date.parse('2026-11-06T00:00:00.000Z');

    it.each([
      [{ access: 'blocked' }, 'blocked'],
      [{ access: 'payment_due' }, 'payment-due'],
      [{ access: 'needs_plan', plan: null }, 'needs-plan'],
      [{ status: 'trialing', trialEnd: '2026-11-09T00:00:00.000Z' }, 'trial-ending'],
      [{ cancelAtPeriodEnd: true }, 'ending'],
      [{ waiting: { plan: 'team', waitsFor: 'period_end', at: null } }, 'waiting'],
    ] as const)('%j gives %s', (change, kind) => {
      expect(billingNotice({ ...base, ...change } as BillingFacts, now)?.kind).toBe(kind);
    });

    it('carries the provider\'s retry schedule on a payment that is due', () => {
      const retry = { attempts: 2, nextAt: '2026-11-09T00:00:00.000Z', final: false };
      expect(billingNotice({ ...base, status: 'past_due', access: 'payment_due', retry } as BillingFacts, now)).toEqual({ kind: 'payment-due', retry });
      expect(billingNotice({ ...base, status: 'past_due', access: 'payment_due', retry: null } as BillingFacts, now)).toEqual({ kind: 'payment-due' });
    });

    it('says how many days a trial has left', () => {
      expect(billingNotice({ ...base, status: 'trialing', trialEnd: '2026-11-09T00:00:00.000Z' }, now)).toMatchObject({ daysLeft: 3 });
    });

    it('shows nothing for a trial far from its end, or a plan in good standing', () => {
      expect(billingNotice({ ...base, status: 'trialing', trialEnd: '2026-12-30T00:00:00.000Z' }, now)).toBeNull();
      expect(billingNotice(base, now)).toBeNull();
    });
  });
});
