/**
 * @nebulr-group/bridge-auth-core/testing
 *
 * A fake Bridge issuer in memory, for testing code built on the browser SDK
 * without a network: discovery, sign-in with the workspace step, sign-up
 * with its email link, password recovery, invites, refresh with rotation,
 * sign-out, accounts, flags, billing, usage and Live. Pass its `fetch` (and its
 * `websocket` for Live) to `createBridge`.
 *
 * Its tokens are shaped like Bridge's but not signed: they are for code
 * that reads who is signed in, never for a token check. It answers the way
 * Bridge does, including its refusals, but it is not Bridge: test against a
 * real Bridge before you ship.
 */

export interface FakePerson {
  readonly id: string;
  /** Changes only through an email change, both inboxes confirmed (or an admin's change). */
  email: string;
  password: string | null;
  firstName: string | null;
  lastName: string | null;
  /** The person's workspaces. Their `role` and `privileges` (none when absent) go into the access token for that workspace, as `role` and `privileges`. */
  readonly workspaces: { id: string; name: string; role: string; mfa?: boolean; privileges?: string[] }[];
  /** The phone number the text-message second step goes to; none until set up. */
  phone?: string | null;
  /** The profile's phone number (`me`), apart from the second step's. */
  phoneNumber?: string | null;
  /** The person's own language, as `me` has it. */
  language?: string | null;
  /** Who manages the person's address (`google`, a company's provider…): it cannot be changed here. */
  managedBy?: string | null;
  /** The app's own fields on the profile, as `me` sends them. */
  /** The app's own fields on the profile, as `me` sends them; `editable` false is read-only (absent: editable, for short tests). */
  customFields?: { label: string; userLabel?: string; type: string; regex?: string; value: string | null; editable?: boolean }[];
  /** With `mfa`: whether an authenticator app is set up (its current code: `authenticatorCode`). */
  totp?: boolean;
  /** With `mfa`: whether the person turned two-step verification on for themselves. */
  mfaSelf?: boolean;
}

type FakeField = NonNullable<FakePerson['customFields']>[number];

/** A field as Bridge sends it with `me`: `editable` always said. */
const profileFieldsOf = (fields: readonly FakeField[]) => fields.map((field) => ({ ...field, editable: field.editable !== false }));

/** Bridge's rules for a value of one of the app's fields (Accounts' custom-fields.ts). */
function fieldValueFits(field: FakeField, value: string): boolean {
  if (value.length > 1000) return false;
  switch (field.type) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'phone':
      return /^\+?[\d\s-]{8,}$/.test(value);
    case 'number':
      return value.trim() !== '' && !Number.isNaN(Number(value));
    case 'integer':
      return /^-?\d+$/.test(value.trim());
    case 'boolean':
      return ['true', 'false'].includes(value.toLowerCase());
    case 'regex':
      try {
        return field.regex !== undefined && new RegExp(field.regex).test(value);
      } catch {
        return false;
      }
    default:
      return true;
  }
}

/** A change of address waiting for its two inboxes, as the issuer holds it. */
interface PendingEmailChangeRecord {
  readonly user: string;
  readonly from: string;
  readonly to: string;
  stage: 'current' | 'new';
  readonly expiresAt: number;
  /** False when the new address is taken: the current inbox still confirms, but no link reaches the taken one. */
  readonly usable: boolean;
}

export interface FakeIssuerOptions {
  readonly appId?: string;
  readonly origin?: string;
  /** `published`: metadata lists every endpoint (`bridge_endpoints`). `standard`: only the standard fields. @default 'published' */
  readonly metadata?: 'published' | 'standard';
  readonly accessTokenSeconds?: number;
  /** How long a replaced refresh token still works. @default 30 */
  readonly refreshGraceSeconds?: number;
  /** The clock, in ms. @default Date.now */
  readonly now?: () => number;
  /** The sign-in methods the app offers, as its sign-in options list them. @default ['password', 'magicLink'] */
  readonly methods?: readonly string[];
  /**
   * The app's registered sign-in returns: with any, the app uses the hosted
   * sign-in page, its metadata lists `sign_in_page` (`<origin>/sign-in/<app>/`)
   * and `sign_in_requests`, and a request names one of them exactly (a
   * loopback IP on any port). @default none
   */
  readonly returns?: readonly string[];
  /** The two pages the sign-in options list as `signUpNotice` (the terms line). @default none: no line */
  readonly signUpNotice?: { readonly terms: string; readonly privacy: string };
  /**
   * What the sign-in options say about signing out: a value, or a function asked on each read, so a test can
   * change it, fail it (throw: the options answer 503) or hold it (a promise that never settles). @default none listed
   */
  readonly signOut?: { readonly page: string | null; readonly origins: readonly string[] } | (() => { readonly page: string | null; readonly origins: readonly string[] } | Promise<{ readonly page: string | null; readonly origins: readonly string[] }>);
  /**
   * An app in production whose sign-in request returns to the person's own machine (localhost): the answer carries
   * `confirm_return: true`, so the page asks for a click before going back. @default false
   */
  readonly confirmReturn?: boolean;
  /**
   * The app's own sign-in page. Set, the passkey options asked for from Bridge's hosted page (an `Origin` that is the
   * metadata's `sign_in_page`) are refused with 409 `passkey_on_app_page` and this address. @default none
   */
  readonly passkeysBelongTo?: string;
  /** When a passkey is offered, as the app's settings say it: after a sign-in another way, and made automatically. @default both on */
  readonly passkeyOffer?: { readonly afterSignIn: boolean; readonly automatic: boolean };
  /**
   * Routes that want a recent sign-in, as `"METHOD /v2/path"`: called with a
   * token whose sign-in is older than `maxAgeSeconds` they answer 401
   * `identity-recheck`, as Bridge's do. See `signedInLongAgo`. @default none
   */
  readonly recheck?: { readonly routes: readonly string[]; readonly maxAgeSeconds?: number };
  /** The social providers the app offers (`google`, `github`, …), as its sign-in options list them. @default none */
  readonly social?: readonly string[];
  /**
   * Whether the app offers the text-message second step: a workspace with `mfa: true` then asks for a code after the
   * sign-in, sent to the person's phone (`lastText`), or a number to set up first. @default true
   */
  readonly secondStep?: boolean;
  /**
   * Where the app's users sign in, as its sign-in options publish it: `{ location, main, path, emailLinks,
   * url, signedOutUrl }`. @default none (an app from before the setting)
   */
  readonly signIn?: Readonly<Record<string, unknown>>;
  /** How the app's emails prove the address: `code` (six-digit codes, `lastCode`) or `link`. @default 'link' */
  readonly emailConfirmation?: 'code' | 'link';
  /**
   * Two-step verification with its ways (an authenticator app, an email code, a text): set, a workspace with `mfa: true`,
   * a person who turned it on, or every sign-in (`requiredIn: 'all'`) asks for the first way the person may use, and the
   * Security settings routes answer. Unset, the second step is the text message only, as before.
   */
  readonly mfa?: { readonly methods?: readonly ('totp' | 'email' | 'sms')[]; readonly rememberDeviceDays?: number; readonly requiredIn?: 'workspaces' | 'all' };
}

/** A Child App's sign-in request, held by the issuer: its challenge, return and state. */
interface SignInRequest {
  readonly challenge: string;
  readonly redirectUri: string;
  readonly state: string;
  /** Where an email link sent on it goes. */
  readonly linkAddress: string;
  readonly expiresAt: number;
  used: boolean;
}

interface Session {
  readonly id: string;
  readonly user: string;
  workspace: string | null;
  ended: boolean;
  /** When the person last signed in or confirmed it is them, in ms: the tokens' `auth_time`. */
  authTime: number;
}

interface Code {
  readonly user: string;
  readonly workspace: string | null;
  readonly challenge: string;
  /** The registered return it was made for: traded only with the same `redirect_uri`. */
  readonly redirectUri?: string;
  used: boolean;
  session: string | null;
}

interface LiveFrame {
  readonly seq: number;
  readonly cursor: string;
  readonly notice: { type: string; record: string | null; version: number | null; time: string; workspace: string | null };
}

export interface FakeSocket {
  readonly url: string;
  readonly protocols: readonly string[];
  readonly sent: unknown[];
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

interface FakeInvite {
  readonly id: string;
  readonly email: string;
  role: string;
  state: 'open' | 'accepted' | 'revoked';
  expiresAt: string;
  invitedBy: string | null;
  createdAt: string;
  /** The link's token, as Bridge emails it: `<workspace>_<secret>`. Bridge keeps only its digest; the fake keeps it to answer. */
  token: string;
  readonly workspace: { readonly id: string; readonly name: string };
}

/** How long an invite works. */
const INVITE_DAYS = 30;

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

function base64url(text: string): string {
  return btoa(unescape(encodeURIComponent(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(typ: string, claims: Record<string, unknown>): string {
  return `${base64url(JSON.stringify({ alg: 'none', typ }))}.${base64url(JSON.stringify(claims))}.`;
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const secret = () => crypto.randomUUID().replace(/-/g, '');

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  if (status === 204 || body === undefined) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const oauth = (status: number, error: string, extra: Record<string, unknown> = {}) => json(status, { error, ...extra });
const problem = (status: number, kind: string, detail: string) =>
  json(status, { type: `urn:bridge:problem:${kind}`, title: kind, status, detail }, { 'content-type': 'application/problem+json' });

export function createFakeIssuer(options: FakeIssuerOptions = {}) {
  const appId = options.appId ?? 'app-test';
  const origin = options.origin ?? 'https://bridge.test';
  const now = options.now ?? Date.now;
  const accessSeconds = options.accessTokenSeconds ?? 300;
  const graceMs = (options.refreshGraceSeconds ?? 30) * 1000;
  const issuer = `${origin}/identity-access/apps/${appId}`;
  const at = `${origin}/v2/identity-access/apps/${appId}`;

  const people = new Map<string, FakePerson>();
  const sessions = new Map<string, Session>();
  const accessTokens = new Map<string, { session: string; user: string; workspace: string | null; exp: number; authTime: number; refused?: true }>();
  /** Per session, the latest sign-in time (ms, in whole seconds) one of its tokens carried. */
  const claimedAuthTimes = new Map<string, number>();
  /**
   * The sign-in time a confirmation gives the session: now, and always later
   * than any sign-in time its tokens carried. On Bridge the refusal itself
   * means the sign-in is old; here `signedInLongAgo` makes it old without
   * changing the time the tokens already given carry, so a confirmation within
   * the same second as the sign-in would otherwise not look like a renewal.
   */
  const confirmedAuthTime = (session: string) => Math.max(now(), (claimedAuthTimes.get(session) ?? -Infinity) + 1000);
  const refreshTokens = new Map<string, { session: string; rotatedAt: number | null }>();
  // Tokens given before this time are refused too: a lock's revocation entry takes effect a little after it is written.
  let refuseGivenBefore = 0;
  /** Workspaces waiting to be deleted, with when (as Bridge's `deleteAt`): only their Owners come in, and only read. */
  const deletionScheduled = new Map<string, string>();
  const codes = new Map<string, Code>();
  const flows = new Map<string, { user: string; challenge: string; request?: SignInRequest }>();
  const socialStates = new Map<string, { provider: string; intent: string; challenge: string; returnPage: string; request?: SignInRequest; used: boolean }>();
  /** Links waiting for their person: the handle, the address's person (null for an address with none), the provider and the device's challenge. */
  const waitingLinks = new Map<string, { person: string | null; provider: string; challenge: string; used: boolean }>();
  /** The providers linked to each person by a waiting link. */
  const linked = new Map<string, string[]>();
  const socialCodes = new Map<string, { email: string; verified: boolean; unconfirmed: boolean; state: string }>();
  const secondSteps = new Map<string, { user: string; challenge: string; workspace: string | null; request?: SignInRequest; code: string | null; tries: number; settingUp: string | null; method?: string; settingUpTotp?: boolean; amr?: string; sentAt?: number }>();
  const sentTexts: { to: string; code: string }[] = [];
  // Email codes: each flow's code, what it is for, and every code "emailed".
  const emailFlows = new Map<string, { purpose: 'sign-in' | 'sign-up' | 'reset'; email: string; challenge: string | null; code: string | null; tries: number; sentAt: number; expiresAt: number; request?: SignInRequest; signUp?: { password: string | null; firstName: string | null; lastName: string | null; workspace: string | boolean | null }; verified: boolean }>();
  const sentCodes: { to: string; purpose: string; code: string }[] = [];
  // Two-step verification with its ways: each person's authenticator code, recovery codes, remembered devices, order.
  const mfa = options.mfa;
  const mfaMethods = mfa?.methods ?? ['totp', 'email'];
  const rememberDays = mfa?.rememberDeviceDays ?? 30;
  const authenticator = new Map<string, string>();
  const recoveryCodes = new Map<string, string[]>();
  const devices = new Map<string, Set<string>>();
  const firstWay = new Map<string, string>();
  const pendingSecurity = new Map<string, { totp?: boolean; phone?: string; code?: string }>();
  const expiredPasswords = new Set<string>();
  const previousPasswords = new Map<string, string[]>();
  const newCode = () => String(100000 + Math.floor(Math.random() * 900000));
  const maskEmail = (email: string) => `${email.slice(0, 1)}…${email.slice(email.indexOf('@'))}`;
  const emailConfirmation = options.emailConfirmation ?? 'link';
  const social = options.social ?? [];
  const returns = options.returns ?? [];
  const signInRequests = new Map<string, SignInRequest>();
  const methods = options.methods ?? ['password', 'magicLink'];
  const recentOnly = new Set(options.recheck?.routes ?? []);
  const recentMs = (options.recheck?.maxAgeSeconds ?? 300) * 1000;
  // Passkeys: each ceremony's challenge, used once; each registered passkey, by its credential id.
  const passkeyChallenges = new Map<string, { purpose: 'sign-in' | 'register' | 'recheck'; pkce?: string; email?: string | null; user?: string; link?: string; request?: SignInRequest }>();
  const passkeys = new Map<string, { id: string; user: string; name: string; createdAt: string; lastUsedAt: string | null; usable?: boolean }>();
  // The passkey offer's answers, per person: Not now until a time, or Don't ask again.
  const passkeyOffer = options.passkeyOffer ?? { afterSignIn: true, automatic: true };
  const offerAnswers = new Map<string, { until: number; never: boolean }>();
  const offerFor = (user: string) => {
    const answered = offerAnswers.get(user);
    if (!methods.includes('passkeys') || [...passkeys.values()].some((each) => each.user === user) || answered?.never === true) return { offer: false, automatic: false };
    return { offer: passkeyOffer.afterSignIn && (answered === undefined || answered.until <= now()), automatic: passkeyOffer.automatic };
  };
  const links = new Map<string, { purpose: 'sign-up' | 'reset' | 'magic-link' | 'passkey-setup' | 'recheck'; email: string; afterReset?: boolean; session?: string; challenge?: string; request?: SignInRequest; expiresAt?: number; signUp?: { password: string; firstName: string | null; lastName: string | null; workspace: string | boolean | null; existing?: string } }>();
  /** People whose password breaks the app's rules since it went to production, and which rules. */
  const mustChange = new Map<string, readonly string[]>();
  // A link that was used: told apart from one that never was, as Bridge's preview does.
  const spentTokens = new Set<string>();
  const dropLink = links.delete.bind(links);
  links.delete = (key: string) => {
    if (links.has(key)) spentTokens.add(key);
    return dropLink(key);
  };
  const sentLinks: { to: string; purpose: string; token: string; language?: string }[] = [];
  /** The language the screen named for the email being sent, when it named one. */
  const screenLanguage = (body: Record<string, unknown>) => (typeof body['language'] === 'string' ? { language: body['language'] } : {});
  // Changing the address: the change waiting per person, each link's token, and the notices to old addresses.
  const emailChange = {
    offered: true,
    recentMs: 10 * 60 * 1000,
    pending: new Map<string, PendingEmailChangeRecord>(),
    links: new Map<string, { kind: 'confirm' | 'revert'; user: string; stage?: 'current' | 'new'; from?: string; to?: string; expiresAt: number }>(),
    notices: [] as { to: string; kind: 'changed' | 'reverted' | 'admin-changed'; newEmail: string }[],
  };
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  // Login security: what the app's owner set, and what the issuer found.
  const security = {
    leaked: new Set<string>(),
    leakedMode: 'warn' as 'warn' | 'refuse',
    suspended: new Set<string>(),
    blockedDomains: new Set<string>(),
    throwaway: new Set<string>(),
    botCheckSiteKey: null as string | null,
    supportContact: null as string | null,
    workspaceLimit: null as number | null,
  };
  const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  /** A new password from a public leak: refused, or on Warn taken once the person confirms (`acceptLeaked`). */
  const leakedRefusal = (password: unknown, acceptLeaked: unknown): Response | null =>
    typeof password === 'string' && security.leaked.has(password) && !(security.leakedMode === 'warn' && acceptLeaked === true)
      ? oauth(400, 'password_leaked', { mode: security.leakedMode, error_description: 'This password has appeared in a public data leak. Choose another.' })
      : null;
  const suspendedRefusal = () => oauth(403, 'access_denied', { reason: 'user_suspended' });
  /** A Response's JSON body with more fields, same status. */
  const withFields = async (reply: Response, fields: Record<string, unknown>): Promise<Response> => (reply.status === 200 ? json(200, { ...((await reply.json()) as Record<string, unknown>), ...fields }) : reply);
  const requests: RecordedRequest[] = [];
  const invites: FakeInvite[] = [];
  /** The audit log the fake answers, newest last as added (addActivity). */
  const activity: { id: string; type: string; time: string; occurredAt: string; workspaceId: string | null; userId: string | null; actor: { kind: string; id: string | null } | null; subject: unknown; data: Record<string, unknown> }[] = [];
  const usage: unknown[] = [];
  /** What the quota read answers for each metric: a snapshot, or null for a metric the plan sets no limit on. */
  const quotas = new Map<string, object | null>();
  const quotaReads: string[] = [];
  let flagResults: Record<string, unknown>[] = [];
  let flagsRevision = 1;
  let visitorFlags: Record<string, unknown>[] = [];
  const forcedAnswers = new Map<string, { status: number; body: unknown }>();
  const planChoices: { plan: string; returnUrl: string | null }[] = [];
  const portalReturns: (string | null)[] = [];
  // The workspace's invoices and billing details, and the card pages asked for.
  let invoices: Record<string, unknown>[] = [];
  // What this period's invoice comes to so far: null until a test sets one.
  let nextInvoice: Record<string, unknown> | null = null;
  // The passkey association files: none until a test sets them.
  let passkeyFiles: Record<string, unknown> = { rpId: null, appleAppSiteAssociation: null, assetLinks: null };
  let details: Record<string, unknown> = { email: null, name: null, country: null, address: null, taxId: null, invoiceEmail: null, trials: [], deal: null, paysBy: { method: 'card', cardAddedAt: null } };
  const cardSetups: (string | null)[] = [];
  // The add-ons on offer, and each add or remove asked for.
  let addons: Record<string, unknown>[] = [];
  const addonChanges: { product: string; quantity: number; returnUrl: string | null }[] = [];
  let checkoutOrigins: string[] | null = null;
  let facts: Record<string, unknown> = { plan: null, status: 'none', access: 'needs_plan', features: {}, limits: {}, usage: {}, periodStart: null, periodEnd: null, trialEnd: null, cancelAtPeriodEnd: false, waiting: null, locked: false };
  let plans: Record<string, unknown>[] = [];
  const checkouts = new Set<string>();
  const live = { history: new Map<string, LiveFrame[]>(), sockets: [] as FakeSocket[], subscribed: new Map<FakeSocket, Map<string, string>>(), offered: true, lost: new Set<string>() };
  let nextId = 1;
  const id = (prefix: string) => `${prefix}${String(nextId++).padStart(4, '0')}`;

  function metadata(): Record<string, unknown> {
    const standard = {
      issuer,
      authorization_challenge_endpoint: `${at}/sign-in`,
      token_endpoint: `${at}/token`,
      revocation_endpoint: `${at}/revoke`,
      introspection_endpoint: `${at}/introspect`,
      jwks_uri: `${at}/jwks.json`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
      code_challenge_methods_supported: ['S256'],
    };
    if (options.metadata === 'standard') return standard;
    const v2 = `${origin}/v2`;
    return {
      ...standard,
      bridge_app: appId,
      bridge_api_version: 2,
      bridge_access_token_audience: `${origin}/api`,
      bridge_revocation_lanes: Object.fromEntries(['identity-access', 'accounts', 'billing', 'app-registry'].map((lane) => [lane, `${v2}/${lane}/apps/${appId}/revocations/${lane}`])),
      bridge_endpoints: {
        '2': {
          sign_in: `${at}/sign-in`,
          token: `${at}/token`,
          revoke: `${at}/revoke`,
          introspect: `${at}/introspect`,
          jwks: `${at}/jwks.json`,
          sign_in_options: `${at}/sign-in-options`,
          sign_up: `${at}/sign-up`,
          sign_up_verify: `${at}/sign-up/verify`,
          ...(returns.length === 0 ? {} : { sign_in_page: `${origin}/sign-in/${appId}/`, sign_in_requests: `${at}/sign-in-requests` }),
          magic_link: `${at}/magic-link`,
          magic_link_verify: `${at}/magic-link/verify`,
          email_code: `${at}/email-code`,
          email_code_verify: `${at}/email-code/verify`,
          sign_up_code: `${at}/sign-up/code`,
          password_forgot_verify: `${at}/password/forgot/verify`,
          security: `${v2}/identity-access/second-step`,
          password_change: `${v2}/identity-access/password/change`,
          passkey_sign_in_options: `${at}/passkeys/sign-in/options`,
          passkey_sign_in: `${at}/passkeys/sign-in`,
          passkey_setup_link: `${at}/passkeys/setup-link`,
          passkey_setup_options: `${at}/passkeys/setup/options`,
          passkey_setup: `${at}/passkeys/setup`,
          passkeys: `${v2}/identity-access/passkeys`,
          account_password: `${v2}/identity-access/password`,
          social_start: `${at}/social/start`,
          social_finish: `${at}/social/finish`,
          social_link: `${v2}/identity-access/social/link`,
          second_step: `${at}/second-step`,
          recheck: `${v2}/identity-access/recheck`,
          ...(emailChange.offered
            ? { me_login: `${v2}/identity-access/me/login`, email_change: `${v2}/identity-access/me/email-change`, email_change_confirm: `${at}/email-change/confirm`, email_change_revert: `${at}/email-change/revert` }
            : {}),
          password_forgot: `${at}/password/forgot`,
          password: `${at}/password`,
          sign_out: `${v2}/identity-access/sign-out`,
          sessions: `${v2}/identity-access/sessions`,
          accounts: `${v2}/accounts`,
          billing: `${v2}/billing`,
          flags: `${v2}/flags`,
          flags_visitor: `${v2}/flags/apps/${appId}`,
          live: `${v2}/live`,
          live_visitor: `${v2}/live/apps/${appId}`,
          ...(live.offered ? { live_connection: `${v2}/live/apps/${appId}/connection` } : {}),
          events_and_logs: `${v2}/events-and-logs`,
          invites: `${v2}/identity-access/invites`,
          invite_preview: `${at}/invites/preview`,
        },
      },
    };
  }

  function issueTokens(session: Session, withRefresh = true) {
    const person = people.get(session.user) as FakePerson;
    const membership = person.workspaces.find((each) => each.id === session.workspace) ?? null;
    const exp = Math.floor(now() / 1000) + accessSeconds;
    const claimed = Math.floor(session.authTime / 1000) * 1000;
    claimedAuthTimes.set(session.id, Math.max(claimedAuthTimes.get(session.id) ?? -Infinity, claimed));
    const access = fakeJwt('at+jwt', {
      iss: issuer, aud: `${origin}/api`, sub: person.id, aid: appId, sid: session.id, jti: secret(), exp, auth_time: Math.floor(session.authTime / 1000),
      ...(membership === null ? {} : { tid: membership.id, wst: deletionScheduled.has(membership.id) ? 'deletion_scheduled' : 'active', role: membership.role, privileges: [...(membership.privileges ?? [])] }),
      email: person.email, email_verified: true,
    });
    accessTokens.set(access, { session: session.id, user: person.id, workspace: session.workspace, exp: exp * 1000, authTime: session.authTime, ...(now() < refuseGivenBefore ? { refused: true as const } : {}) });
    const idToken = fakeJwt('JWT', { iss: issuer, aud: appId, sub: person.id, aid: appId, sid: session.id, email: person.email, email_verified: true, exp });
    const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: accessSeconds, id_token: idToken, ...(membership === null ? {} : { workspace: membership.id }) };
    if (withRefresh) {
      const refresh = secret();
      refreshTokens.set(refresh, { session: session.id, rotatedAt: null });
      body['refresh_token'] = refresh;
    }
    return json(200, body, { 'cache-control': 'no-store' });
  }

  function endSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session !== undefined) session.ended = true;
    for (const [token, record] of refreshTokens) if (record.session === sessionId) refreshTokens.delete(token);
  }

  /** A registered return, exactly, or a registered loopback IP's on any port (RFC 8252, 7.3). */
  function isReturn(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    if (returns.includes(value)) return true;
    const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}(\/.*)$/.exec(value);
    return loopback !== null && returns.includes(`http://${loopback[1]}${loopback[2]}`);
  }

  /** The request a step names, open now: undefined when it names none, a refusal when it is gone. */
  function openRequest(body: Record<string, unknown>): SignInRequest | Response | undefined {
    if (body['request'] === undefined) return undefined;
    const found = signInRequests.get(String(body['request']));
    if (found === undefined || found.used || found.expiresAt <= now()) return oauth(400, 'invalid_request_uri', { error_description: 'The sign-in request has expired or was already used.' });
    return found;
  }

  /** Sends a new code to the second step's number, as Bridge's text message does. */
  function textCode(handle: string, phone: string): Response {
    const step = secondSteps.get(handle);
    if (step === undefined) return oauth(400, 'flow_expired');
    step.code = String(100000 + Math.floor(Math.random() * 900000));
    step.tries = 0;
    sentTexts.push({ to: phone, code: step.code });
    return json(200, { next: 'second_step', flow: handle, phone: `${phone.slice(0, 3)} •••• ${phone.slice(-2)}`, sent: true });
  }

  /** The ways of the second step a person may use now, the first one first (an email code only after another first factor). */
  function usableWays(person: FakePerson, amr: string): string[] {
    const has: Record<string, boolean> = { totp: person.totp === true, sms: typeof person.phone === 'string', email: amr !== 'email' };
    const order = [firstWay.get(person.id), 'totp', 'sms', 'email'].filter((each): each is string => each !== undefined);
    return [...new Set(order)].filter((method) => mfaMethods.includes(method as 'totp') && has[method]);
  }

  /** Asks for the second step by `method`, as Bridge does: the app's code, or a code sent by email or text. */
  function askWay(handle: string, person: FakePerson, method: string): Response {
    const step = secondSteps.get(handle);
    if (step === undefined) return oauth(400, 'flow_expired');
    const others = { methods: usableWays(person, step.amr ?? 'pwd'), remember_days: rememberDays, recovery: (recoveryCodes.get(person.id)?.length ?? 0) > 0 };
    step.method = method;
    step.code = null;
    step.tries = 0;
    if (method === 'totp') return json(200, { next: 'second_step', flow: handle, method, ...others });
    if (method === 'sms') {
      const texted = textCode(handle, person.phone ?? '');
      step.method = 'sms';
      return json(200, { next: 'second_step', flow: handle, method, phone: `${(person.phone ?? '').slice(0, 3)} •••• ${(person.phone ?? '').slice(-2)}`, sent: texted.ok, expires_in: 600, ...others });
    }
    step.code = newCode();
    step.sentAt = now();
    sentCodes.push({ to: person.email, purpose: 'second-step', code: step.code });
    return json(200, { next: 'second_step', flow: handle, method: 'email', email: maskEmail(person.email), sent: true, expires_in: 600, resend_in: 60, ...others });
  }

  /** Ten recovery codes, made the first time a way is set up. */
  function giveRecovery(person: FakePerson): string[] | null {
    if ((recoveryCodes.get(person.id)?.length ?? 0) > 0) return null;
    const made = Array.from({ length: 10 }, (_, index) => `RC${String(index).padStart(2, '0')}-${secret().slice(0, 4).toUpperCase()}`);
    recoveryCodes.set(person.id, [...made]);
    return made;
  }

  function securityView(person: FakePerson) {
    return {
      available: true,
      requiredIn: mfa?.requiredIn ?? 'workspaces',
      allowed: mfaMethods,
      on: person.mfaSelf === true || mfa?.requiredIn === 'all',
      self: person.mfaSelf === true,
      methods: usableWays(person, 'pwd').map((method, index) => ({ method, first: index === 0, ...(method === 'sms' ? { phone: `${(person.phone ?? '').slice(0, 3)} •••• ${(person.phone ?? '').slice(-2)}`, setUpAt: null } : {}), ...(method === 'totp' ? { setUpAt: null } : {}), ...(method === 'email' ? { email: maskEmail(person.email) } : {}) })),
      setUp: person.totp === true || typeof person.phone === 'string',
      recoveryCodesLeft: recoveryCodes.get(person.id)?.length ?? 0,
      rememberedDevices: devices.get(person.id)?.size ?? 0,
      rememberDeviceDays: rememberDays,
      strongest: 'totp',
    };
  }

  function toWorkspace(person: FakePerson, challenge: string, requested: string | null, request?: SignInRequest, sms = false, proof: { amr?: string; device?: unknown } = {}): Response {
    let workspace = requested;
    if (workspace === null) {
      if (person.workspaces.length > 1) {
        const flow = secret();
        flows.set(flow, { user: person.id, challenge, ...(request === undefined ? {} : { request }) });
        return json(200, { next: 'workspace', flow, workspaces: person.workspaces.map((each) => ({ id: each.id, name: each.name, logo: null })) });
      }
      workspace = person.workspaces[0]?.id ?? null;
    }
    if (workspace !== null && !person.workspaces.some((each) => each.id === workspace)) return oauth(403, 'access_denied', { reason: 'not_a_member' });
    // Two-step verification with its ways: a remembered device skips it; otherwise the first way the person may use, or a setup.
    const wanted = mfa !== undefined && !sms && (mfa.requiredIn === 'all' || person.mfaSelf === true || person.workspaces.some((each) => each.id === workspace && each.mfa === true));
    if (wanted && !(typeof proof.device === 'string' && devices.get(person.id)?.has(proof.device) === true)) {
      const handle = secret();
      secondSteps.set(handle, { user: person.id, challenge, workspace, ...(request === undefined ? {} : { request }), code: null, tries: 0, settingUp: null, amr: proof.amr ?? 'pwd' });
      const usable = usableWays(person, proof.amr ?? 'pwd');
      if (usable.length === 0) {
        const setup = mfaMethods.filter((each) => each !== 'email');
        if (setup.length === 0) return oauth(403, 'second_step_unavailable', { error_description: "This account has no way to finish the second step that the app allows. Ask the app's admin to reset your two-step verification." });
        return json(200, { next: 'second_step_setup', flow: handle, methods: setup });
      }
      return askWay(handle, person, usable[0] as string);
    }
    // A workspace that requires a second step: a code by text message first, on an app that offers it.
    if (mfa === undefined && workspace !== null && !sms && person.workspaces.some((each) => each.id === workspace && each.mfa === true)) {
      if (options.secondStep === false) return oauth(403, 'insufficient_user_authentication', { needs: 'second_step' });
      const handle = secret();
      secondSteps.set(handle, { user: person.id, challenge, workspace, ...(request === undefined ? {} : { request }), code: null, tries: 0, settingUp: null });
      if (person.phone == null) return json(200, { next: 'second_step_setup', flow: handle });
      return textCode(handle, person.phone);
    }
    const code = secret();
    if (request !== undefined) {
      codes.set(code, { user: person.id, workspace, challenge: request.challenge, redirectUri: request.redirectUri, used: false, session: null });
      return json(200, { code, redirect_uri: request.redirectUri, state: request.state, ...(options.confirmReturn === true ? { confirm_return: true } : {}) });
    }
    codes.set(code, { user: person.id, workspace, challenge, used: false, session: null });
    return json(200, { code });
  }

  /** Makes an invite, or sends it again with a new token (the old one stops working), and "emails" its link. */
  function makeInvite(email: string, workspace: { id: string; name: string }, role: string, invitedBy: string | null) {
    const address = email.toLowerCase();
    const token = `${workspace.id}_${secret()}`;
    const fields = { role, state: 'open' as const, expiresAt: new Date(now() + INVITE_DAYS * 86_400_000).toISOString(), invitedBy, token };
    let invite = invites.find((each) => each.email === address && each.workspace.id === workspace.id);
    if (invite === undefined) {
      invite = { id: id('inv'), email: address, workspace, createdAt: new Date(now()).toISOString(), ...fields };
      invites.push(invite);
    } else {
      Object.assign(invite, fields);
    }
    const known = [...people.values()].some((each) => each.email === address);
    sentLinks.push({ to: address, purpose: known ? 'invite-existing' : 'invite-new', token });
    return invite;
  }

  const inviteView = (invite: FakeInvite) => ({
    id: invite.id,
    email: invite.email,
    role: invite.role,
    state: invite.state === 'open' && Date.parse(invite.expiresAt) <= now() ? 'expired' : invite.state,
    expiresAt: invite.expiresAt,
    invitedBy: invite.invitedBy,
    createdAt: invite.createdAt,
  });

  /** The invite a token is for while it works, or why it does not: as Bridge, a token that names none reads as expired. */
  function inviteFor(token: unknown): FakeInvite | 'invite_revoked' | 'invite_used' | 'invite_expired' {
    const invite = invites.find((each) => each.token === token);
    if (invite === undefined) return 'invite_expired';
    if (invite.state === 'revoked') return 'invite_revoked';
    if (invite.state === 'accepted') return 'invite_used';
    if (Date.parse(invite.expiresAt) <= now()) return 'invite_expired';
    return invite;
  }

  const inviteRefused = (reason: 'invite_revoked' | 'invite_used' | 'invite_expired') =>
    oauth(410, reason, { error_description: reason === 'invite_revoked' ? 'This invite was revoked.' : reason === 'invite_used' ? 'This invite was used already.' : 'This invite has expired; ask for a new one.' });

  function join(person: FakePerson, invite: FakeInvite): void {
    person.workspaces.push({ id: invite.workspace.id, name: invite.workspace.name, role: invite.role });
    invite.state = 'accepted';
  }

  function personOf(headers: Headers): { session: Session; person: FakePerson; authTime: number } | null {
    const token = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const record = accessTokens.get(token);
    if (record === undefined || record.exp <= now() || record.refused === true) return null;
    const session = sessions.get(record.session);
    if (session === undefined || session.ended) return null;
    return { session: { ...session, workspace: record.workspace }, person: people.get(record.user) as FakePerson, authTime: record.authTime };
  }

  const unauthorized = () => problem(401, 'credential-refused', 'The token is not valid.');

  /** A ceremony's options, its challenge kept to be used once. */
  function passkeyOptions(purpose: 'sign-in' | 'register' | 'recheck', record: { pkce?: string; email?: string | null; user?: string; link?: string }): Response {
    const challenge = secret();
    passkeyChallenges.set(challenge, { purpose, ...record });
    if (purpose === 'sign-in') return json(200, { options: { challenge, rpId: 'localhost', userVerification: 'required', timeout: 300_000, allowCredentials: [] } });
    if (purpose === 'recheck') {
      const allowCredentials = [...passkeys.values()].filter((each) => each.user === record.user).map((each) => ({ id: each.id, type: 'public-key' }));
      return json(200, { options: { challenge, rpId: 'localhost', userVerification: 'required', timeout: 300_000, allowCredentials } });
    }
    const person = people.get(record.user as string) as FakePerson;
    const excludeCredentials = [...passkeys.values()].filter((each) => each.user === person.id).map((each) => ({ id: each.id, type: 'public-key' }));
    return json(200, { options: { challenge, rp: { id: 'localhost', name: 'localhost' }, user: { id: base64url(person.id), name: person.email, displayName: person.email }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 300_000, attestation: 'none', excludeCredentials, authenticatorSelection: { residentKey: 'required', userVerification: 'required' } } });
  }

  /** Spends the challenge an authenticator's answer signed, once: its record, or null. */
  function spentChallenge(response: unknown, purpose: 'sign-in' | 'register' | 'recheck') {
    const client = (response as { response?: { clientDataJSON?: unknown } } | null)?.response?.clientDataJSON;
    let challenge: unknown;
    try {
      challenge = (JSON.parse(atob(String(client).replace(/-/g, '+').replace(/_/g, '/'))) as { challenge?: unknown }).challenge;
    } catch {
      return null;
    }
    const record = passkeyChallenges.get(String(challenge));
    passkeyChallenges.delete(String(challenge));
    return record?.purpose === purpose ? record : null;
  }

  /** Keeps the passkey an authenticator made, or refuses one registered already. */
  function keepPasskey(response: unknown, user: string, name: unknown): Response | { id: string } {
    const credential = String((response as { id?: unknown } | null)?.id);
    if (passkeys.has(credential)) return oauth(409, 'passkey_exists', { error_description: 'This device has a passkey for the app already.' });
    passkeys.set(credential, { id: credential, user, name: typeof name === 'string' && name !== '' ? name : 'Passkey', createdAt: new Date(now()).toISOString(), lastUsedAt: null });
    return { id: credential };
  }
  const passkeyView = (each: { id: string; name: string; createdAt: string; lastUsedAt: string | null; usable?: boolean; user?: string }) => ({ id: each.id, name: each.name, createdAt: each.createdAt, lastUsedAt: each.lastUsedAt, deviceType: 'multiDevice', backedUp: true, aaguid: '00000000-0000-0000-0000-000000000000', authenticator: { name: 'Passkey', icon: null }, credentialId: each.id, rpId: 'localhost', userHandle: base64url(each.user ?? ''), usable: each.usable !== false });

  function channelsFor(who: { session: Session; person: FakePerson } | null) {
    const channels = [{ kind: 'app', name: `/app/${appId}` }];
    if (who !== null) {
      channels.push({ kind: 'account', name: `/account/${appId}/${who.person.id}/1` });
      if (who.session.workspace !== null) channels.push({ kind: 'workspace', name: `/workspace/${appId}/${who.session.workspace}/1` });
    }
    return channels.map((channel) => {
      const frames = live.history.get(channel.name) ?? [];
      return { ...channel, cursor: `${channel.name}#${String(frames.at(-1)?.seq ?? 0)}` };
    });
  }

  function historyFrom(cursor: string) {
    const [name, seq] = cursor.split('#');
    if (live.lost.delete(name ?? '')) return { fetchAgain: true, reason: 'gap' };
    const frames = (live.history.get(name ?? '') ?? []).filter((frame) => frame.seq > Number(seq));
    return { fetchAgain: false, notices: frames, cursor: frames.at(-1)?.cursor ?? cursor };
  }

  /** Starts an email code: the code screen, the same whether or not a code was sent. */
  function codeScreen(purpose: 'sign-in' | 'sign-up' | 'reset', email: string, challenge: string | null, send: boolean, request?: SignInRequest, signUp?: { password: string | null; firstName: string | null; lastName: string | null; workspace: string | boolean | null }): Response {
    const handle = secret();
    const code = send ? newCode() : null;
    emailFlows.set(handle, { purpose, email, challenge, code, tries: 0, sentAt: now(), expiresAt: now() + 600_000, ...(request === undefined ? {} : { request }), ...(signUp === undefined ? {} : { signUp }), verified: false });
    if (code !== null) sentCodes.push({ to: email, purpose, code });
    return json(202, { next: 'verify_code', flow: handle, email: maskEmail(email), expires_in: 600, resend_in: 60 }, { 'cache-control': 'no-store' });
  }

  /** A typed email code, checked as Bridge does: five tries, 10 minutes, on the device that asked. The flow, or why not. */
  async function checkCode(body: Record<string, unknown>, purpose: string, needsDevice: boolean): Promise<Response | { handle: string; flow: NonNullable<ReturnType<typeof emailFlows.get>> }> {
    const handle = String(body['flow']);
    const flow = emailFlows.get(handle);
    if (flow === undefined || flow.purpose !== purpose) return oauth(400, 'flow_expired', { error_description: 'This has expired. Start again.' });
    if (needsDevice) {
      const presented = typeof body['code_verifier'] === 'string' ? await s256(body['code_verifier']) : null;
      if (presented !== flow.challenge) return oauth(400, 'wrong_device', { error_description: 'Type the code on the device you asked for it on.' });
    }
    if (flow.verified && body['code'] === undefined) return { handle, flow };
    if (flow.tries >= 5 || flow.expiresAt <= now()) return oauth(400, 'code_expired', { error_description: 'The code has expired or was tried too many times. Ask for a new one.' });
    flow.tries += 1;
    if (flow.code === null || String(body['code']) !== flow.code) {
      const left = 5 - flow.tries;
      return oauth(400, 'wrong_code', { error_description: left > 0 ? `Wrong code, ${String(left)} ${left === 1 ? 'try' : 'tries'} left.` : 'Wrong code. It was tried too many times: ask for a new one.', tries_left: left });
    }
    flow.verified = true;
    return { handle, flow };
  }

  /** The email-code routes: a sign-in's, a sign-up's and forgot password's, with their new codes. Null for any other route. */
  async function emailCodeRoute(route: string, body: Record<string, unknown>): Promise<Response | null> {
    const resend = (purpose: string) => {
      const flow = emailFlows.get(String(body['flow']));
      if (flow === undefined || flow.purpose !== purpose) return oauth(400, 'flow_expired');
      const wait = Math.ceil((flow.sentAt + 60_000 - now()) / 1000);
      if (wait > 0) return oauth(429, 'too_soon', { error_description: `You can ask for a new code in ${String(wait)} seconds.`, retry_after: wait });
      flow.sentAt = now();
      flow.tries = 0;
      flow.expiresAt = now() + 600_000;
      if (flow.code !== null) {
        flow.code = newCode();
        sentCodes.push({ to: flow.email, purpose, code: flow.code });
      }
      return json(202, { next: 'verify_code', flow: String(body['flow']), email: maskEmail(flow.email), expires_in: 600, resend_in: 60 });
    };
    if (route === '/email-code') {
      if (!methods.includes('magicLink')) return oauth(403, 'method_disabled');
      if (emailConfirmation !== 'code') return oauth(403, 'method_disabled', { error_description: 'The app sends sign-in links, not codes.' });
      if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string') return oauth(400, 'invalid_request');
      const request = openRequest(body);
      if (request instanceof Response) return request;
      const email = String(body['email']).toLowerCase();
      return codeScreen('sign-in', email, body['code_challenge'], [...people.values()].some((each) => each.email === email), request);
    }
    if (route === '/email-code/resend') return resend('sign-in');
    if (route === '/sign-up/resend') return resend('sign-up');
    if (route === '/password/forgot/resend') return resend('reset');
    if (route === '/email-code/verify') {
      const checked = await checkCode(body, 'sign-in', true);
      if (checked instanceof Response) return checked;
      emailFlows.delete(checked.handle);
      const person = [...people.values()].find((each) => each.email === checked.flow.email) as FakePerson;
      if (checked.flow.request !== undefined) {
        if (checked.flow.request.used) return oauth(400, 'invalid_request_uri');
        checked.flow.request.used = true;
      }
      return toWorkspace(person, checked.flow.request?.challenge ?? (checked.flow.challenge as string), null, checked.flow.request, false, { amr: 'email', device: body['device'] });
    }
    // Passkey first at sign-up: the new account's passkey, once the code was right; any answer makes it, with no password.
    if (route === '/sign-up/code/passkey/options' || route === '/sign-up/code/passkey') {
      if (!methods.includes('passkeys')) return oauth(403, 'method_disabled');
      const checked = await checkCode({ ...body, code: undefined }, 'sign-up', true);
      if (checked instanceof Response) return checked;
      if (!checked.flow.verified) return oauth(400, 'flow_expired', { error_description: 'This has expired. Start again.' });
      const pending = checked.flow.signUp;
      if (pending === undefined) return oauth(400, 'invalid_link');
      if (route.endsWith('/options')) return json(200, { options: { challenge: secret(), rp: { id: 'acme.test', name: 'Acme' }, user: { id: secret(), name: checked.flow.email, displayName: checked.flow.email } } }, { 'cache-control': 'no-store' });
      if (typeof body['response'] !== 'object' || body['response'] === null) return oauth(400, 'passkey_refused');
      emailFlows.delete(checked.handle);
      const workspaces = pending.workspace === null ? [] : [{ id: id('ws'), name: typeof pending.workspace === 'string' ? pending.workspace : '', role: 'OWNER' }];
      const person = addPerson({ email: checked.flow.email, password: secret(), firstName: pending.firstName, lastName: pending.lastName, workspaces });
      if (checked.flow.request !== undefined) checked.flow.request.used = true;
      return toWorkspace(person, checked.flow.request?.challenge ?? (checked.flow.challenge as string), workspaces[0]?.id ?? null, checked.flow.request, false, { amr: 'email' });
    }
    if (route === '/sign-up/code') {
      const checked = await checkCode(body, 'sign-up', true);
      if (checked instanceof Response) return checked;
      const pending = checked.flow.signUp;
      if (pending === undefined) return oauth(400, 'invalid_link');
      if (body['passkey_first'] === true && methods.includes('passkeys') && pending.password === null && typeof body['password'] !== 'string') {
        return oauth(400, 'passkey_offered', { error_description: 'Create a passkey to finish signing up.', verified: true, passkey: true, password: methods.includes('password') ? { minLength: 8, maxLength: 128 } : null });
      }
      let password = pending.password;
      if (password === null && methods.includes('password')) {
        if (typeof body['password'] !== 'string') return oauth(400, 'password_required', { error_description: 'Choose a password to finish signing up.', verified: true, password: { minLength: 8, maxLength: 128 } });
        if ([...body['password']].length < 8) return oauth(400, 'password_rules', { error_description: 'Use at least 8 characters.', failed: ['minLength'] });
        const leakedLater = leakedRefusal(body['password'], body['acceptLeaked']);
        if (leakedLater !== null) return leakedLater;
        password = body['password'];
      }
      emailFlows.delete(checked.handle);
      const workspaces = pending.workspace === null ? [] : [{ id: id('ws'), name: typeof pending.workspace === 'string' ? pending.workspace : '', role: 'OWNER' }];
      const person = addPerson({ email: checked.flow.email, password: password ?? secret(), firstName: pending.firstName, lastName: pending.lastName, workspaces });
      if (checked.flow.request !== undefined) checked.flow.request.used = true;
      return toWorkspace(person, checked.flow.request?.challenge ?? (checked.flow.challenge as string), workspaces[0]?.id ?? null, checked.flow.request, false, { amr: 'email' });
    }
    if (route === '/password/forgot/verify') {
      const checked = await checkCode(body, 'reset', false);
      if (checked instanceof Response) return checked;
      emailFlows.delete(checked.handle);
      const token = secret();
      links.set(token, { purpose: 'reset', email: checked.flow.email });
      return json(200, { next: 'reset_password', token, expires_in: 600 }, { 'cache-control': 'no-store' });
    }
    return null;
  }

  /** The second step with its ways: a code, a recovery code, another way, an authenticator app set up on the way, a new code. */
  async function secondStepWays(route: string, handle: string, step: NonNullable<ReturnType<typeof secondSteps.get>>, person: FakePerson, body: Record<string, unknown>): Promise<Response> {
    if (route === '/second-step/method') {
      const chosen = String(body['method']);
      if (!usableWays(person, step.amr ?? 'pwd').includes(chosen)) return oauth(400, 'method_not_allowed');
      return askWay(handle, person, chosen);
    }
    if (route === '/second-step/setup') {
      if (body['method'] === 'totp') {
        if (!mfaMethods.includes('totp')) return oauth(400, 'method_not_allowed');
        step.settingUpTotp = true;
        step.method = 'totp';
        authenticator.set(person.id, newCode());
        return json(200, { next: 'second_step', flow: handle, method: 'totp', setup: { secret: 'JBSW Y3DP EHPK 3PXP', uri: `otpauth://totp/Fake:${encodeURIComponent(person.email)}?secret=JBSWY3DPEHPK3PXP&issuer=Fake` } });
      }
      const phone = String(body['phone']).replace(/[\s\-().]/g, '');
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) return oauth(400, 'invalid_phone', { error_description: 'Enter your phone number with its country code, such as +46 70 123 45 67.' });
      step.settingUp = phone;
      step.method = 'sms';
      return textCode(handle, phone);
    }
    if (route === '/second-step/resend') {
      if (step.method === 'totp') return oauth(400, 'invalid_request', { error_description: 'An authenticator app makes its own codes: open it for the current one.' });
      if (step.method === 'email') {
        const wait = Math.ceil(((step.sentAt ?? 0) + 60_000 - now()) / 1000);
        if (wait > 0) return oauth(429, 'too_soon', { error_description: `You can ask for a new code in ${String(wait)} seconds.`, retry_after: wait });
        return askWay(handle, person, 'email');
      }
      return textCode(handle, step.settingUp ?? person.phone ?? '');
    }
    if (route === '/second-step/reset') return oauth(400, 'invalid_request');
    const extras: Record<string, unknown> = {};
    if (typeof body['recovery_code'] === 'string') {
      const left = recoveryCodes.get(person.id) ?? [];
      if (!left.includes(body['recovery_code'])) return oauth(400, 'wrong_recovery_code', { error_description: 'That recovery code is not right, or it was used already.' });
      recoveryCodes.set(person.id, left.filter((each) => each !== body['recovery_code']));
      extras['recovery_codes_left'] = left.length - 1;
    } else {
      if (step.tries >= 5) return oauth(400, 'code_expired', { error_description: 'The code has expired or was tried too many times. Ask for a new one.' });
      step.tries += 1;
      const expected = step.method === 'totp' ? (authenticator.get(person.id) ?? null) : step.code;
      if (expected === null || body['code'] !== expected) return oauth(400, 'wrong_code', { error_description: 'The code is not right.', tries_left: 5 - step.tries });
      if (step.settingUpTotp === true) {
        person.totp = true;
        firstWay.set(person.id, 'totp');
      }
      if (step.settingUp !== null) {
        person.phone = step.settingUp;
        firstWay.set(person.id, 'sms');
      }
      if (step.settingUpTotp === true || step.settingUp !== null) {
        const recovery = giveRecovery(person);
        if (recovery !== null) extras['recovery_codes'] = recovery;
      }
    }
    if (body['remember'] === true && rememberDays > 0) {
      const device = secret() + secret();
      devices.set(person.id, new Set([...(devices.get(person.id) ?? []), device]));
      Object.assign(extras, { remember_device: device, remember_days: rememberDays });
    }
    secondSteps.delete(handle);
    const answer = toWorkspace(person, step.challenge, step.workspace, step.request, true);
    return json(answer.status, { ...((await answer.json()) as object), ...extras });
  }

  async function handle(method: string, url: URL, headers: Headers, body: Record<string, unknown>): Promise<Response> {
    const path = url.pathname;
    if (method === 'GET' && path === `/identity-access/apps/${appId}/.well-known/openid-configuration`) return json(200, metadata());

    if (path.startsWith(`/v2/identity-access/apps/${appId}/`)) {
      const route = path.slice(`/v2/identity-access/apps/${appId}`.length);
      if (route === '/sign-in') {
        if (typeof body['flow'] === 'string') {
          const flow = flows.get(body['flow']);
          flows.delete(body['flow']);
          if (flow === undefined) return oauth(400, 'flow_expired');
          return toWorkspace(people.get(flow.user) as FakePerson, flow.challenge, String(body['workspace']), flow.request, false, { device: body['device'] });
        }
        const request = openRequest(body);
        if (request instanceof Response) return request;
        if (request === undefined && (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string')) return oauth(400, 'invalid_request');
        if (request !== undefined && (body['code_challenge'] !== undefined || body['redirect_uri'] !== undefined)) return oauth(400, 'invalid_request');
        const person = [...people.values()].find((each) => each.email === String(body['email']).toLowerCase());
        if (person === undefined || person.password !== body['password']) return oauth(400, 'wrong_credentials');
        if (security.suspended.has(person.id)) return suspendedRefusal();
        const leaked = security.leaked.has(person.password ?? '');
        if (leaked && security.leakedMode === 'refuse') return oauth(403, 'password_change_required', { reason: 'leaked_password', error_description: 'This password has appeared in a public data leak. Set a new one with the recovery link.' });
        const broken = mustChange.get(person.email);
        if (broken !== undefined) {
          // The password is right, but no longer enough: no code, a link to choose a new one, and the request not spent.
          const token = secret();
          links.set(token, { purpose: 'reset', email: person.email });
          sentLinks.push({ to: person.email, purpose: 'reset-password', token });
          return oauth(403, 'password_change_required', { error_description: "This app's password rules changed and your password no longer meets them. A link to choose a new one was sent to your address.", failed: broken, next: 'reset_password' });
        }
        if (expiredPasswords.has(person.email)) {
          const token = secret();
          links.set(token, { purpose: 'reset', email: person.email });
          sentLinks.push({ to: person.email, purpose: 'reset-password', token });
          return oauth(403, 'password_change_required', { reason: 'expired', error_description: "Your password has expired. We've sent you a link to choose a new one.", failed: [], next: 'reset_password' });
        }
        if (request !== undefined) request.used = true;
        const reply = toWorkspace(person, request?.challenge ?? String(body['code_challenge']), typeof body['workspace'] === 'string' ? body['workspace'] : null, request, false, { amr: 'pwd', device: body['device'] });
        return leaked ? withFields(reply, { password_leaked: true }) : reply;
      }
      if (route === '/sign-in-requests' && returns.length > 0) {
        if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body['code_challenge'])) return oauth(400, 'invalid_request');
        if (typeof body['state'] !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(body['state'])) return oauth(400, 'invalid_request');
        if (!isReturn(body['redirect_uri'])) return oauth(400, 'invalid_request', { error_description: "redirect_uri is not one of the app's registered sign-in returns." });
        const id = secret();
        signInRequests.set(id, { challenge: body['code_challenge'], redirectUri: body['redirect_uri'], state: body['state'], linkAddress: typeof body['link_address'] === 'string' ? body['link_address'] : `${origin}/sign-in/${appId}/`, expiresAt: now() + 10 * 60 * 1000, used: false });
        return json(201, { request: id, expires_in: 600 });
      }
      if (route === '/sign-in-options/passkey-files' && method === 'GET') return json(200, passkeyFiles);
      if (route === '/sign-in-options' && method === 'GET') {
        let signOut: { readonly page: string | null; readonly origins: readonly string[] } | undefined;
        try {
          signOut = typeof options.signOut === 'function' ? await options.signOut() : options.signOut;
        } catch {
          return json(503, { error: 'temporarily_unavailable', error_description: "The app's settings could not be read right now." });
        }
        return json(200, {
          app: { id: appId },
          signUp: true,
          methods,
          social,
          ...(options.signUpNotice === undefined ? {} : { signUpNotice: options.signUpNotice }),
          ...(options.emailConfirmation === undefined ? {} : { emailConfirmation }),
          ...(mfa === undefined ? {} : { secondStep: { on: true, methods: mfaMethods, rememberDeviceDays: rememberDays } }),
          ...(methods.includes('password') ? { password: { minLength: 8, maxLength: 128 } } : {}),
          ...(methods.includes('passkeys') ? { passkeyOffer } : {}),
          ...(options.signIn === undefined ? {} : { signIn: options.signIn }),
          ...(security.botCheckSiteKey === null ? {} : { botCheck: { provider: 'turnstile', siteKey: security.botCheckSiteKey } }),
          ...(security.supportContact === null ? {} : { supportContact: security.supportContact }),
          ...(signOut === undefined ? {} : { signOut }),
        });
      }
      if (route === '/social/start') {
        const provider = String(body['provider']);
        if (!social.includes(provider)) return oauth(403, 'method_disabled');
        const request = openRequest(body);
        if (request instanceof Response) return request;
        if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string' || typeof body['return_page'] !== 'string') return oauth(400, 'invalid_request');
        const state = secret();
        socialStates.set(state, { provider, intent: body['intent'] === 'sign-up' ? 'sign-up' : 'sign-in', challenge: body['code_challenge'], returnPage: body['return_page'], ...(request === undefined ? {} : { request }), used: false });
        return json(200, { url: `${origin}/provider/${provider}/authorize?state=${state}` }, { 'cache-control': 'no-store' });
      }
      if (route === '/social/finish') {
        const state = socialStates.get(String(body['state']));
        const said = socialCodes.get(String(body['code']));
        if (state === undefined || state.used || said === undefined || said.state !== String(body['state'])) return oauth(400, 'invalid_link');
        const presented = typeof body['code_verifier'] === 'string' ? await s256(body['code_verifier']) : null;
        if (presented !== state.challenge) return oauth(400, 'wrong_device', { error_description: 'Finish signing in in the browser you started in.' });
        state.used = true;
        if (said.unconfirmed) {
          // A provider that gives an address without saying it confirmed it (Facebook): never linked to an account that holds it, and a
          // sign-up is proved by Bridge's own link first, which only this device's verifier finishes.
          // An address that has an account is never linked: it is answered as a password sign-up answers it (the same step, and the
          // email says the account exists), so nothing tells the page which it is.
          // Link required: either way the answer carries a handle; only one for an address with an account links anything.
          const holder = [...people.values()].find((each) => each.email === said.email) ?? null;
          const link = secret();
          waitingLinks.set(link, { person: holder?.id ?? null, provider: state.provider, challenge: state.challenge, used: false });
          // An app set to codes: Bridge's own code instead of its link, typed on the page the provider came back to. The
          // provider proved nothing, so no password is asked after it (the sign-up's password stands in, as the provider's own way in).
          if (emailConfirmation === 'code') {
            if (holder === null && state.intent !== 'sign-up') return oauth(400, 'no_account', { error_description: 'There is no account for this address yet. Sign up first.' });
            if (holder !== null) sentLinks.push({ to: said.email, purpose: 'account-exists', token: '' });
            const screen = codeScreen('sign-up', said.email, state.challenge, holder === null, state.request, holder === null ? { password: secret(), firstName: null, lastName: null, workspace: null } : undefined);
            return json(202, { ...((await screen.json()) as Record<string, unknown>), email: said.email, link }, { 'cache-control': 'no-store' });
          }
          if (holder !== null) {
            sentLinks.push({ to: said.email, purpose: 'account-exists', token: '' });
            return json(202, { next: 'verify_email', email: said.email, link });
          }
          if (state.intent !== 'sign-up') return oauth(400, 'no_account', { error_description: 'There is no account for this address yet. Sign up first.' });
          const token = secret();
          links.set(token, { purpose: 'sign-up', email: said.email, challenge: state.challenge, ...(state.request === undefined ? {} : { request: state.request }), signUp: { password: secret(), firstName: null, lastName: null, workspace: null } });
          sentLinks.push({ to: said.email, purpose: 'verify-sign-up', token });
          return json(202, { next: 'verify_email', email: said.email, link });
        }
        if (!said.verified) return oauth(400, 'email_not_verified', { error_description: "Your account's email address is not verified there." });
        let person = [...people.values()].find((each) => each.email === said.email);
        if (person === undefined) {
          if (state.intent !== 'sign-up') return oauth(400, 'no_account', { error_description: 'There is no account for this address yet. Sign up first.' });
          person = addPerson({ email: said.email, password: secret(), workspaces: [{ id: id('ws'), name: `${said.email}'s workspace`, role: 'OWNER' }] });
        }
        if (state.request !== undefined) state.request.used = true;
        return toWorkspace(person, state.request?.challenge ?? state.challenge, null, state.request, false, { amr: 'fed', device: body['device'] });
      }
      if (route.startsWith('/second-step')) {
        const handle = String(body['flow']);
        const step = secondSteps.get(handle);
        if (step === undefined) return oauth(400, 'flow_expired');
        const person = people.get(step.user) as FakePerson;
        if (mfa !== undefined) return secondStepWays(route, handle, step, person, body);
        if (route === '/second-step/setup') {
          const phone = String(body['phone']).replace(/[\s\-().]/g, '');
          if (!/^\+[1-9]\d{6,14}$/.test(phone)) return oauth(400, 'invalid_phone', { error_description: 'Enter your phone number with its country code, such as +46 70 123 45 67.' });
          step.settingUp = phone;
          return textCode(handle, phone);
        }
        if (route === '/second-step/resend') return textCode(handle, step.settingUp ?? person.phone ?? '');
        if (route === '/second-step/reset') {
          if (body['backup_code'] !== 'BACK-UPCO-DE12') return oauth(400, 'wrong_backup_code', { error_description: 'The backup code is not right.' });
          person.phone = null;
          return json(200, { next: 'second_step_setup', flow: handle });
        }
        if (step.code === null || step.tries >= 5) return oauth(400, 'code_expired', { error_description: 'The code has expired or was tried too many times. Ask for a new one.' });
        step.tries += 1;
        if (body['code'] !== step.code) return oauth(400, 'wrong_code', { error_description: 'The code is not right.', tries_left: 5 - step.tries });
        secondSteps.delete(handle);
        const setUp = step.settingUp !== null;
        if (setUp) person.phone = step.settingUp;
        const answer = toWorkspace(person, step.challenge, step.workspace, step.request, true);
        if (!setUp) return answer;
        return json(answer.status, { ...((await answer.json()) as object), backup_code: 'BACK-UPCO-DE12' });
      }
      if (route === '/magic-link') {
        if (!methods.includes('magicLink')) return oauth(403, 'method_disabled');
        const request = openRequest(body);
        if (request instanceof Response) return request;
        // The asking device's challenge, on a sign-in request too: it binds the link to that device.
        if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string') return oauth(400, 'invalid_request');
        const email = String(body['email']).toLowerCase();
        if ([...people.values()].some((each) => each.email === email)) {
          // Only the newest link of an address works.
          for (const [token, link] of links) if (link.purpose === 'magic-link' && link.email === email) links.delete(token);
          const token = secret();
          links.set(token, { purpose: 'magic-link', email, challenge: String(body['code_challenge']), ...(request === undefined ? {} : { request }), expiresAt: now() + 15 * 60 * 1000 });
          sentLinks.push({ to: email, purpose: 'magic-link', token, ...screenLanguage(body) });
        }
        return json(202, { next: 'verify_email' });
      }
      if (route === '/magic-link/verify') {
        const link = links.get(String(body['token']));
        // A link to confirm it is you: on the device that asked, it renews its session and makes none.
        if (link?.purpose === 'recheck' && (link.expiresAt ?? 0) > now()) {
          const presented = typeof body['code_verifier'] === 'string' ? await s256(body['code_verifier']) : null;
          if (presented !== link.challenge) return oauth(400, 'wrong_device', { error_description: 'Open the link on the device you asked for it on.' });
          links.delete(String(body['token']));
          const renewed = sessions.get(link.session as string);
          if (renewed === undefined || renewed.ended) return oauth(400, 'invalid_link');
          renewed.authTime = confirmedAuthTime(renewed.id);
          return json(200, { rechecked: true }, { 'cache-control': 'no-store' });
        }
        if (link?.purpose !== 'magic-link' || (link.expiresAt ?? 0) <= now()) return oauth(400, 'invalid_link');
        // Only the device that asked opens it; a link sent on a sign-in request also opens with that request's app's verifier.
        const presented = typeof body['code_verifier'] === 'string' ? await s256(body['code_verifier']) : null;
        if (presented === null || (presented !== link.challenge && presented !== link.request?.challenge)) return oauth(400, 'wrong_device', { error_description: 'Open the link on the device you asked for it on.' });
        if (link.request?.used === true) return oauth(400, 'invalid_request_uri', { error_description: 'The sign-in request has expired or was already used.' });
        links.delete(String(body['token']));
        if (link.request !== undefined) link.request.used = true;
        const person = [...people.values()].find((each) => each.email === link.email) as FakePerson;
        return toWorkspace(person, link.request?.challenge ?? (link.challenge as string), null, link.request, false, { amr: 'email', device: body['device'] });
      }
      const coded = await emailCodeRoute(route, body);
      if (coded !== null) return coded;
      if (route.startsWith('/passkeys/') && !methods.includes('passkeys')) return oauth(403, 'method_disabled', { error_description: 'The app does not offer passkey sign-in.' });
      if (route === '/passkeys/sign-in/options') {
        if (options.passkeysBelongTo !== undefined && headers.get('origin') === origin) {
          return oauth(409, 'passkey_on_app_page', { error_description: "Passkeys belong to the app's own domain. Continue on the app's sign-in page.", sign_in_url: options.passkeysBelongTo });
        }
        const request = openRequest(body);
        if (request instanceof Response) return request;
        if (request === undefined && (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string')) return oauth(400, 'invalid_request');
        return passkeyOptions('sign-in', { pkce: request?.challenge ?? String(body['code_challenge']), email: typeof body['email'] === 'string' ? body['email'].toLowerCase() : null, ...(request === undefined ? {} : { request }) });
      }
      if (route === '/passkeys/sign-in') {
        const record = spentChallenge(body['response'], 'sign-in');
        if (record === null) return oauth(400, 'invalid_challenge', { error_description: 'The passkey request expired or was used already. Start again.' });
        const passkey = passkeys.get(String((body['response'] as { id?: unknown }).id));
        if (passkey === undefined) return oauth(400, 'unknown_passkey', { error_description: 'This passkey is not registered for the app.' });
        const person = people.get(passkey.user) as FakePerson;
        if (record.email != null && record.email !== person.email) return oauth(400, 'passkey_refused', { error_description: 'The passkey could not be verified.' });
        passkey.lastUsedAt = new Date(now()).toISOString();
        if (record.request?.used === true) return oauth(400, 'invalid_request_uri');
        if (record.request !== undefined) record.request.used = true;
        return toWorkspace(person, record.pkce as string, typeof body['workspace'] === 'string' ? body['workspace'] : null, record.request, false, { amr: 'pop', device: body['device'] });
      }
      if (route === '/passkeys/setup-link') {
        const email = String(body['email']).toLowerCase();
        if ([...people.values()].some((each) => each.email === email)) {
          const token = secret();
          links.set(token, { purpose: 'passkey-setup', email, challenge: String(body['code_challenge']), expiresAt: now() + 24 * 3600 * 1000 });
          sentLinks.push({ to: email, purpose: 'passkey-setup', token, ...screenLanguage(body) });
        }
        return json(202, { next: 'verify_email' });
      }
      if (route === '/passkeys/setup/options' || route === '/passkeys/setup') {
        const link = links.get(String(body['token']));
        if (link?.purpose !== 'passkey-setup' || (link.expiresAt ?? 0) <= now()) return oauth(400, 'invalid_link');
        if (typeof body['code_verifier'] !== 'string' || (await s256(body['code_verifier'])) !== link.challenge) return oauth(400, 'wrong_device', { error_description: 'Open the link on the device you asked for it on.' });
        const person = [...people.values()].find((each) => each.email === link.email) as FakePerson;
        if (route === '/passkeys/setup/options') return passkeyOptions('register', { user: person.id, link: String(body['token']) });
        const record = spentChallenge(body['response'], 'register');
        if (record?.link !== body['token']) return oauth(400, 'invalid_challenge');
        const kept = keepPasskey(body['response'], person.id, body['name']);
        if (kept instanceof Response) return kept;
        links.delete(String(body['token']));
        // After a reset: one passkey, and nobody signed in.
        if (link.afterReset === true) return json(201, { done: true, passkey: passkeyView({ ...(passkeys.get(kept.id) as { id: string; name: string; createdAt: string; lastUsedAt: string | null }), user: person.id }) });
        return toWorkspace(person, link.challenge as string, null);
      }
      if (route === '/token') {
        if (body['grant_type'] === 'authorization_code') {
          const code = codes.get(String(body['code']));
          if (code === undefined || code.used || (await s256(String(body['code_verifier']))) !== code.challenge || (code.redirectUri !== undefined && body['redirect_uri'] !== code.redirectUri)) {
            if (code?.used && code.session !== null) endSession(code.session);
            return oauth(400, 'invalid_grant', { error_description: 'The code is not valid.' });
          }
          code.used = true;
          const session: Session = { id: id('ses'), user: code.user, workspace: code.workspace, ended: false, authTime: now() };
          sessions.set(session.id, session);
          code.session = session.id;
          return issueTokens(session);
        }
        if (body['grant_type'] === 'refresh_token') {
          const record = refreshTokens.get(String(body['refresh_token']));
          const session = record === undefined ? undefined : sessions.get(record.session);
          if (record === undefined || session === undefined || session.ended) return oauth(400, 'invalid_grant', { error_description: 'The session has ended; sign in again.' });
          if (security.suspended.has(session.user)) return suspendedRefusal();
          if (record.rotatedAt !== null && now() - record.rotatedAt > graceMs) {
            endSession(session.id);
            return oauth(400, 'invalid_grant', { error_description: 'The refresh token was already used; the session has ended.' });
          }
          if (typeof body['workspace'] === 'string') {
            const person = people.get(session.user) as FakePerson;
            if (!person.workspaces.some((each) => each.id === body['workspace'])) return oauth(403, 'access_denied', { reason: 'not_a_member' });
            session.workspace = body['workspace'];
          }
          record.rotatedAt ??= now();
          return issueTokens(session);
        }
        return oauth(400, 'unsupported_grant_type');
      }
      if (route === '/revoke') {
        const record = refreshTokens.get(String(body['token']));
        if (record !== undefined) endSession(record.session);
        return json(200, {});
      }
      if (route === '/links/preview' && method === 'POST') {
        const token = String(body['token']);
        const link = links.get(token);
        if (link === undefined) return json(200, { state: spentTokens.has(token) ? 'used' : 'expired' });
        if (link.expiresAt !== undefined && link.expiresAt <= now()) return json(200, { state: 'expired' });
        const step = { 'sign-up': 'verify-email', reset: 'reset-password', 'magic-link': 'magic-link', 'passkey-setup': 'passkey-setup', recheck: 'magic-link' }[link.purpose];
        return json(200, { state: 'open', step });
      }
      if (route === '/invites/preview' && method === 'POST') {
        const found = inviteFor(body['token']);
        if (typeof found === 'string') return json(200, { state: found === 'invite_revoked' ? 'revoked' : found === 'invite_used' ? 'used' : 'expired' });
        return json(200, { state: 'open', workspace: { name: found.workspace.name, logo: null }, account: [...people.values()].some((each) => each.email === found.email) });
      }
      if (route === '/sign-up' && body['invite'] !== undefined) {
        if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string') return oauth(400, 'invalid_request');
        if (body['workspace'] !== undefined) return oauth(400, 'invalid_request', { error_description: 'A sign-up from an invite joins the inviting workspace, and makes none of its own.' });
        const found = inviteFor(body['invite']);
        if (typeof found === 'string') return inviteRefused(found);
        if (body['email'] !== undefined && String(body['email']).toLowerCase() !== found.email) return oauth(403, 'invite_for_another_address', { error_description: 'This invite is for another email address.' });
        if ([...people.values()].some((each) => each.email === found.email)) return oauth(409, 'account_exists', { error_description: 'This address has an account already: sign in, then accept the invite.' });
        const leakedInvite = leakedRefusal(body['password'], body['acceptLeaked']);
        if (leakedInvite !== null) return leakedInvite;
        const person = addPerson({ email: found.email, password: String(body['password']), firstName: (body['firstName'] as string) ?? null, lastName: (body['lastName'] as string) ?? null });
        join(person, found);
        return toWorkspace(person, body['code_challenge'], found.workspace.id);
      }
      if (route === '/sign-up' && emailConfirmation === 'code') {
        const email = String(body['email']).toLowerCase();
        const request = openRequest(body);
        if (request instanceof Response) return request;
        const exists = [...people.values()].some((each) => each.email === email);
        return codeScreen('sign-up', email, String(body['code_challenge']), !exists, request, exists ? undefined : { password: typeof body['password'] === 'string' ? body['password'] : null, firstName: (body['firstName'] as string) ?? null, lastName: (body['lastName'] as string) ?? null, workspace: (body['workspace'] as string | boolean) ?? null });
      }
      if (route === '/password/forgot' && emailConfirmation === 'code') {
        const email = String(body['email']).toLowerCase();
        return codeScreen('reset', email, null, [...people.values()].some((each) => each.email === email));
      }
      if (route === '/sign-up') {
        const email = String(body['email']).toLowerCase();
        const token = secret();
        const request = openRequest(body);
        if (request instanceof Response) return request;
        // Login security, in the order Bridge checks: the bot check, the password, the domain, sign-up protection.
        if (security.botCheckSiteKey !== null && (typeof body['turnstileToken'] !== 'string' || body['turnstileToken'] === '' || body['turnstileToken'] === 'fail')) return oauth(400, 'bot_check_failed', { error_description: 'We could not check that you are a person. Please try again.' });
        const leaked = leakedRefusal(body['password'], body['acceptLeaked']);
        if (leaked !== null) return leaked;
        if (security.blockedDomains.has(domainOf(email))) return oauth(403, 'access_denied', { reason: 'domain_blocked' });
        if (security.throwaway.has(domainOf(email))) return oauth(400, 'permanent_email_required', { error_description: 'Please use a permanent email address.' });
        const signUp = { password: String(body['password']), firstName: (body['firstName'] as string) ?? null, lastName: (body['lastName'] as string) ?? null, workspace: (body['workspace'] as string | boolean) ?? null };
        const existing = [...people.values()].find((each) => each.email === email);
        if (existing === undefined) {
          links.set(token, { purpose: 'sign-up', email, challenge: String(body['code_challenge']), ...(request === undefined ? {} : { request }), signUp });
          sentLinks.push({ to: email, purpose: 'verify-sign-up', token, ...screenLanguage(body) });
        } else if (security.workspaceLimit !== null) {
          // With a workspace limit set: the address is proved first, then a workspace is added below the limit, or the person is signed in at it.
          links.set(token, { purpose: 'sign-up', email, challenge: String(body['code_challenge']), ...(request === undefined ? {} : { request }), signUp: { ...signUp, existing: existing.id } });
          sentLinks.push({ to: email, purpose: 'verify-sign-up', token, ...screenLanguage(body) });
        } else {
          sentLinks.push({ to: email, purpose: 'account-exists', token: '' });
        }
        return json(202, { next: 'verify_email' });
      }
      if (route === '/sign-up/verify') {
        const link = links.get(String(body['token']));
        if (link?.purpose !== 'sign-up' || link.signUp === undefined) return oauth(400, 'invalid_link');
        if (typeof body['code_verifier'] !== 'string' || (await s256(body['code_verifier'])) !== link.challenge) return oauth(400, 'wrong_device', { error_description: 'This link finishes the sign-up only in the browser where it was started. Open it there, or sign up again here.' });
        if (link.request?.used === true) return oauth(400, 'invalid_request_uri');
        links.delete(String(body['token']));
        if (link.request !== undefined) link.request.used = true;
        const existing = link.signUp.existing === undefined ? undefined : people.get(link.signUp.existing);
        if (existing !== undefined) {
          // A repeat sign-up: the password is never changed by it.
          const own = existing.workspaces.filter((each) => each.role === 'OWNER').length;
          if (security.workspaceLimit !== null && own >= security.workspaceLimit) return withFields(toWorkspace(existing, link.challenge as string, null, link.request), { already_have_account: true });
          const added = { id: id('ws'), name: typeof link.signUp.workspace === 'string' ? link.signUp.workspace : '', role: 'OWNER' };
          existing.workspaces.push(added);
          return toWorkspace(existing, link.challenge as string, added.id, link.request);
        }
        const workspaces = link.signUp.workspace === null ? [] : [{ id: id('ws'), name: typeof link.signUp.workspace === 'string' ? link.signUp.workspace : '', role: 'OWNER' }];
        const person = addPerson({ email: link.email, password: link.signUp.password, firstName: link.signUp.firstName, lastName: link.signUp.lastName, workspaces });
        return toWorkspace(person, link.challenge as string, workspaces[0]?.id ?? null, link.request);
      }
      if (route === '/password/forgot') {
        const email = String(body['email']).toLowerCase();
        if ([...people.values()].some((each) => each.email === email)) {
          const token = secret();
          links.set(token, { purpose: 'reset', email });
          sentLinks.push({ to: email, purpose: 'reset-password', token, ...screenLanguage(body) });
        }
        return json(202, { next: 'verify_email' });
      }
      if (route === '/password') {
        const link = links.get(String(body['token']));
        if (link?.purpose !== 'reset') return oauth(400, 'invalid_link');
        const leakedReset = leakedRefusal(body['password'], body['acceptLeaked']);
        if (leakedReset !== null) return leakedReset;
        links.delete(String(body['token']));
        const person = [...people.values()].find((each) => each.email === link.email) as FakePerson;
        previousPasswords.set(person.id, [...(person.password === null ? [] : [person.password]), ...(previousPasswords.get(person.id) ?? [])]);
        person.password = String(body['password']);
        mustChange.delete(person.email);
        expiredPasswords.delete(person.email);
        for (const session of sessions.values()) if (session.user === person.id) endSession(session.id);
        // A reset that named this browser's challenge hands back a pass for one passkey here, when one would be offered.
        if (typeof body['code_challenge'] === 'string' && offerFor(person.id).offer) {
          const pass = secret();
          links.set(pass, { purpose: 'passkey-setup', email: person.email, challenge: body['code_challenge'], expiresAt: now() + 10 * 60 * 1000, afterReset: true });
          return json(200, { done: true, passkeyPass: pass });
        }
        return json(200, { done: true });
      }
      if (route === '/email-change/confirm' || route === '/email-change/revert') {
        const token = String(body['token'] ?? '');
        const link = emailChange.links.get(token);
        const kind = route === '/email-change/confirm' ? 'confirm' : 'revert';
        if (link === undefined || link.kind !== kind || link.expiresAt <= now()) return oauth(400, 'invalid_link', { error_description: 'This link is not valid any more.' });
        emailChange.links.delete(token);
        const person = people.get(link.user) as FakePerson;
        if (kind === 'revert') {
          // "This wasn't me": the old address back, every device signed out, a link to set a new password.
          person.email = link.from as string;
          emailChange.pending.delete(person.id);
          for (const session of sessions.values()) if (session.user === person.id) endSession(session.id);
          for (const each of accessTokens.values()) if (each.user === person.id) each.refused = true;
          const reset = secret();
          links.set(reset, { purpose: 'reset', email: person.email });
          sentLinks.push({ to: person.email, purpose: 'reset-password', token: reset });
          emailChange.notices.push({ to: person.email, kind: 'reverted', newEmail: person.email });
          return json(200, { next: 'reset_password' });
        }
        const waiting = emailChange.pending.get(person.id);
        if (waiting === undefined || waiting.stage !== link.stage) return oauth(400, 'invalid_link');
        if (waiting.stage === 'current') {
          waiting.stage = 'new';
          // A taken address gets nothing; the person is told the same either way.
          if (waiting.usable) {
            const next = secret();
            emailChange.links.set(next, { kind: 'confirm', user: person.id, stage: 'new', expiresAt: waiting.expiresAt });
            sentLinks.push({ to: waiting.to, purpose: 'email-change', token: next });
          }
          return json(200, { next: 'confirm_new' });
        }
        emailChange.pending.delete(person.id);
        if ([...people.values()].some((each) => each.id !== person.id && each.email === waiting.to)) return oauth(400, 'invalid_link');
        person.email = waiting.to;
        const revert = secret();
        emailChange.links.set(revert, { kind: 'revert', user: person.id, from: waiting.from, to: waiting.to, expiresAt: now() + 7 * 24 * 3600 * 1000 });
        sentLinks.push({ to: waiting.from, purpose: 'email-revert', token: revert });
        emailChange.notices.push({ to: waiting.from, kind: 'changed', newEmail: waiting.to });
        return json(200, { done: true, email: person.email });
      }
      return problem(404, 'not-found', 'No such route.');
    }

    if (method === 'POST' && path === '/v2/identity-access/sign-out') {
      const who = personOf(headers);
      if (who === null) return unauthorized();
      endSession(who.session.id);
      return json(200, { ended: true });
    }

    if (path === `/v2/live/apps/${appId}/connection`) return json(200, { kind: 'appsync-events', endpoint: 'wss://live.bridge.test/event/realtime', host: 'live-http.bridge.test', region: 'test-1' });
    if (path === `/v2/live/apps/${appId}/channels`) return json(200, { channels: channelsFor(null) });
    if (path === `/v2/live/apps/${appId}/history`) return json(200, historyFrom(url.searchParams.get('cursor') ?? `/app/${appId}#0`));
    if (method === 'POST' && path === `/v2/flags/apps/${appId}/ofrep/v1/evaluate/flags`) return json(200, { flags: visitorFlags }, { etag: `"v${String(flagsRevision)}"` });

    if (method === 'POST' && path === '/v2/billing/usage') {
      if (headers.get('x-api-key') === null) return problem(401, 'credential-missing', 'This route needs a token or a key.');
      const reports = (body['reports'] as unknown[]) ?? [];
      usage.push(...reports);
      return json(201, { counted: reports.length, deduped: 0, outcomes: [] });
    }

    // Everything below is for a signed-in person.
    const who = personOf(headers);
    if (who === null) return unauthorized();
    const { person, session } = who;
    if (recentOnly.has(`${method} ${path}`) && now() - who.authTime > recentMs) return problem(401, 'identity-recheck', 'Sign in again to confirm it is you.');
    if (path === '/v2/identity-access/recheck' && method === 'POST') {
      const confirmed = () => {
        const open = sessions.get(session.id);
        if (open !== undefined) open.authTime = confirmedAuthTime(open.id);
        return new Response(null, { status: 204 });
      };
      if (typeof body['password'] === 'string') {
        if (!methods.includes('password')) return oauth(403, 'method_disabled');
        return body['password'] === person.password ? confirmed() : oauth(400, 'wrong_credentials');
      }
      const record = spentChallenge(body['passkey'], 'recheck');
      if (record?.user !== person.id) return oauth(400, 'invalid_challenge', { error_description: 'The passkey request expired or was used already. Start again.' });
      const passkey = passkeys.get(String((body['passkey'] as { id?: unknown } | null)?.id));
      if (passkey?.user !== person.id) return oauth(400, 'unknown_passkey', { error_description: 'This passkey is not registered for the app.' });
      passkey.lastUsedAt = new Date(now()).toISOString();
      return confirmed();
    }
    if (path === '/v2/identity-access/recheck/passkey-options' && method === 'POST') {
      if (!methods.includes('passkeys')) return oauth(403, 'method_disabled');
      if (![...passkeys.values()].some((each) => each.user === person.id)) return oauth(409, 'no_passkey', { error_description: 'You have no passkey for the app yet. Confirm it is you another way.' });
      return passkeyOptions('recheck', { user: person.id });
    }
    if (path === '/v2/identity-access/recheck/email' && method === 'POST') {
      if (!methods.includes('magicLink')) return oauth(403, 'method_disabled');
      if (body['code_challenge_method'] !== 'S256' || typeof body['code_challenge'] !== 'string') return oauth(400, 'invalid_request');
      const token = secret();
      links.set(token, { purpose: 'recheck', email: person.email, challenge: body['code_challenge'], session: session.id, expiresAt: now() + 15 * 60 * 1000 });
      sentLinks.push({ to: person.email, purpose: 'magic-link', token });
      return json(202, { next: 'verify_email' });
    }
    if (path === '/v2/identity-access/password/change' && method === 'POST') {
      if (body['current'] !== undefined) {
        if (body['current'] !== person.password) return oauth(400, 'wrong_password', { error_description: 'Your current password is not right.' });
      } else if (now() - who.authTime > 600_000) {
        return oauth(403, 'insufficient_user_authentication', { error_description: 'Sign in again to change your password.', max_age: 600 });
      }
      const chosen = String(body['password'] ?? '');
      if ([...chosen].length < 8) return oauth(400, 'password_rules', { error_description: 'Use at least 8 characters.', failed: ['minLength'] });
      if (chosen === person.password || (previousPasswords.get(person.id) ?? []).includes(chosen)) return oauth(400, 'password_rules', { error_description: "You've used this password recently. Choose a different one.", failed: ['history'] });
      previousPasswords.set(person.id, [...(person.password === null ? [] : [person.password]), ...(previousPasswords.get(person.id) ?? [])]);
      person.password = chosen;
      expiredPasswords.delete(person.email);
      for (const other of sessions.values()) if (other.user === person.id && other.id !== session.id) endSession(other.id);
      return json(200, { done: true });
    }
    if (path.startsWith('/v2/identity-access/second-step') && mfa !== undefined) {
      const rest = path.slice('/v2/identity-access/second-step'.length);
      const pending = pendingSecurity.get(person.id) ?? {};
      if (rest === '' && method === 'GET') return json(200, securityView(person));
      if (rest === '' && method === 'PATCH') {
        if (body['first'] !== undefined) {
          if (!usableWays(person, 'pwd').includes(String(body['first']))) return oauth(400, 'method_not_allowed');
          firstWay.set(person.id, String(body['first']));
        }
        if (body['on'] !== undefined) {
          if (body['on'] === true && usableWays(person, 'pwd').length === 0) return oauth(400, 'set_up_first', { error_description: 'Set up an authenticator app or a phone first.', methods: mfaMethods.filter((each) => each !== 'email') });
          person.mfaSelf = body['on'] === true;
        }
        return json(200, securityView(person));
      }
      if (rest === '/totp' && method === 'POST') {
        if (!mfaMethods.includes('totp')) return oauth(400, 'method_not_allowed');
        pendingSecurity.set(person.id, { ...pending, totp: true });
        authenticator.set(person.id, newCode());
        return json(200, { secret: 'JBSW Y3DP EHPK 3PXP', uri: `otpauth://totp/Fake:${encodeURIComponent(person.email)}?secret=JBSWY3DPEHPK3PXP&issuer=Fake`, expires_in: 600 });
      }
      if (rest === '/totp/confirm' && method === 'POST') {
        if (pending.totp !== true) return oauth(400, 'code_expired');
        if (body['code'] !== authenticator.get(person.id)) return oauth(400, 'wrong_code', { error_description: 'The code is not right.' });
        person.totp = true;
        firstWay.set(person.id, 'totp');
        pendingSecurity.delete(person.id);
        const recovery = giveRecovery(person);
        return json(200, { ...securityView(person), ...(recovery === null ? {} : { recovery_codes: recovery }) });
      }
      if (rest === '/sms' && method === 'POST') {
        if (!mfaMethods.includes('sms')) return oauth(400, 'method_not_allowed');
        const phone = String(body['phone'] ?? '').replace(/[\s\-().]/g, '');
        if (!/^\+[1-9]\d{6,14}$/.test(phone)) return oauth(400, 'invalid_phone', { error_description: 'Enter your phone number with its country code, such as +46 70 123 45 67.' });
        const code = newCode();
        sentTexts.push({ to: phone, code });
        pendingSecurity.set(person.id, { ...pending, phone, code });
        return json(200, { phone: `${phone.slice(0, 3)} •••• ${phone.slice(-2)}`, sent: true, expires_in: 600 });
      }
      if (rest === '/sms/confirm' && method === 'POST') {
        if (pending.phone === undefined) return oauth(400, 'code_expired');
        if (body['code'] !== pending.code) return oauth(400, 'wrong_code', { error_description: 'The code is not right.', tries_left: 4 });
        person.phone = pending.phone;
        firstWay.set(person.id, 'sms');
        pendingSecurity.delete(person.id);
        const recovery = giveRecovery(person);
        return json(200, { ...securityView(person), ...(recovery === null ? {} : { recovery_codes: recovery }) });
      }
      if (rest === '/recovery-codes' && method === 'POST') {
        if (person.totp !== true && typeof person.phone !== 'string') return oauth(400, 'set_up_first');
        recoveryCodes.delete(person.id);
        return json(200, { recovery_codes: giveRecovery(person) });
      }
      if (rest === '/devices' && method === 'DELETE') {
        devices.delete(person.id);
        return new Response(null, { status: 204 });
      }
      if ((rest === '/totp' || rest === '/sms') && method === 'DELETE') {
        if (rest === '/totp' && person.totp === true) person.totp = false;
        else if (rest === '/sms' && typeof person.phone === 'string') person.phone = null;
        else return problem(404, 'not-found', '');
        if (firstWay.get(person.id) === rest.slice(1)) firstWay.delete(person.id);
        return json(200, securityView(person));
      }
    }
    const forced = forcedAnswers.get(path);
    if (forced !== undefined) return json(forced.status, forced.body);
    const workspaceRequired = () => (session.workspace === null ? problem(403, 'workspace-required', 'Choose a workspace first.') : null);

    if (path === '/v2/identity-access/passkeys' && method === 'GET') return json(200, [...passkeys.values()].filter((each) => each.user === person.id).reverse().map(passkeyView));
    if (path === '/v2/identity-access/passkeys/options' && method === 'POST') {
      if (!methods.includes('passkeys')) return oauth(403, 'method_disabled');
      if (body['automatic'] === true && !offerFor(person.id).automatic) return oauth(409, 'no_automatic_passkey');
      return passkeyOptions('register', { user: person.id });
    }
    if (path === '/v2/identity-access/passkeys/offer' && method === 'GET') return json(200, offerFor(person.id));
    if (path === '/v2/identity-access/password' && method === 'GET') {
      const has = [...passkeys.values()].some((each) => each.user === person.id);
      return json(200, person.password === null ? { set: false, removable: false } : has ? { set: true, removable: true } : { set: true, removable: false, why: 'no_passkey' });
    }
    if (path === '/v2/identity-access/password' && method === 'DELETE') {
      if (person.password === null) return oauth(409, 'no_password');
      if (![...passkeys.values()].some((each) => each.user === person.id)) return oauth(409, 'no_passkey', { error_description: 'Add a passkey first.' });
      person.password = null;
      for (const other of sessions.values()) if (other.user === person.id && other.id !== session.id) endSession(other.id);
      return json(200, { done: true });
    }
    if (path === '/v2/identity-access/passkeys/offer' && method === 'POST') {
      if (body['action'] !== 'later' && body['action'] !== 'never') return oauth(400, 'invalid_request');
      offerAnswers.set(person.id, body['action'] === 'never' ? { until: 0, never: true } : { until: now() + 30 * 24 * 3600 * 1000, never: offerAnswers.get(person.id)?.never === true });
      return json(200, { done: true });
    }
    if (path === '/v2/identity-access/passkeys' && method === 'POST') {
      const record = spentChallenge(body['response'], 'register');
      if (record?.user !== person.id || record.link !== undefined) return oauth(400, 'invalid_challenge');
      const kept = keepPasskey(body['response'], person.id, body['name']);
      return kept instanceof Response ? kept : json(201, passkeyView(passkeys.get(kept.id) as { id: string; name: string; createdAt: string; lastUsedAt: string | null }));
    }
    if (path === '/v2/identity-access/social/link' && method === 'POST') {
      const waiting = waitingLinks.get(String(body['link']));
      const presented = typeof body['code_verifier'] === 'string' ? await s256(body['code_verifier']) : null;
      if (waiting === undefined || waiting.used || waiting.person !== person.id || presented !== waiting.challenge) return oauth(400, 'invalid_link', { error_description: 'This link to connect your account has expired or was already used.' });
      waiting.used = true;
      linked.set(person.id, [...(linked.get(person.id) ?? []), waiting.provider]);
      const names: Record<string, string> = { google: 'Google', linkedin: 'LinkedIn', facebook: 'Facebook', github: 'GitHub', azure: 'Microsoft' };
      return json(200, { linked: waiting.provider, name: names[waiting.provider] ?? waiting.provider });
    }
    const passkeyMatch = path.match(/^\/v2\/identity-access\/passkeys\/([^/]+)$/);
    if (passkeyMatch !== null && method === 'PATCH') {
      const found = passkeys.get(decodeURIComponent(passkeyMatch[1] as string));
      if (found?.user !== person.id) return problem(404, 'not-found', '');
      if (typeof body['name'] !== 'string' || body['name'].trim() === '' || body['name'].length > 64) return problem(400, 'invalid', 'name is 1 to 64 characters.');
      found.name = body['name'].trim();
      return json(200, passkeyView(found));
    }
    if (passkeyMatch !== null && method === 'DELETE') {
      const found = passkeys.get(decodeURIComponent(passkeyMatch[1] as string));
      if (found?.user !== person.id) return problem(404, 'not-found', '');
      const mine = [...passkeys.values()].filter((each) => each.user === person.id);
      if (mine.length === 1 && !methods.includes('password') && !methods.includes('magicLink')) return oauth(409, 'last_sign_in_method', { error_description: 'This passkey is the only way left to sign in. Add another first.' });
      passkeys.delete(found.id);
      return new Response(null, { status: 204 });
    }
    if (path === '/v2/identity-access/me/login' && method === 'GET') {
      const waiting = emailChange.pending.get(person.id);
      const open = waiting !== undefined && waiting.expiresAt > now() ? waiting : null;
      return json(200, {
        email: person.email,
        emailChangeable: (person.managedBy ?? null) === null,
        managedBy: person.managedBy ?? null,
        pendingChange: open === null ? null : { newEmail: open.to, stage: open.stage, expiresAt: new Date(open.expiresAt).toISOString() },
      });
    }
    if (path === '/v2/identity-access/me/email-change' && method === 'POST') {
      if (now() - who.authTime > emailChange.recentMs) return problem(401, 'identity-recheck', 'Sign in again to confirm it is you.');
      if ((person.managedBy ?? null) !== null) return oauth(409, 'managed_by_provider', { provider: person.managedBy, error_description: 'This address is managed by the provider you sign in with.' });
      const to = String(body['email'] ?? '').trim().toLowerCase();
      if (!EMAIL.test(to) || to === person.email) return problem(400, 'invalid', 'Enter a new, valid email address.');
      const taken = [...people.values()].some((each) => each.email === to);
      const expiresAt = now() + 24 * 3600 * 1000;
      for (const [token, link] of emailChange.links) if (link.kind === 'confirm' && link.user === person.id) emailChange.links.delete(token);
      emailChange.pending.set(person.id, { user: person.id, from: person.email, to, stage: 'current', expiresAt, usable: !taken });
      const token = secret();
      emailChange.links.set(token, { kind: 'confirm', user: person.id, stage: 'current', expiresAt });
      sentLinks.push({ to: person.email, purpose: 'email-change', token });
      return json(202, { next: 'confirm_current' });
    }
    if (path === '/v2/identity-access/me/email-change' && method === 'DELETE') {
      emailChange.pending.delete(person.id);
      for (const [token, link] of emailChange.links) if (link.kind === 'confirm' && link.user === person.id) emailChange.links.delete(token);
      return new Response(null, { status: 204 });
    }
    if (path === '/v2/accounts/me' && method === 'GET') {
      return json(200, { id: person.id, email: person.email, firstName: person.firstName, lastName: person.lastName, phoneNumber: person.phoneNumber ?? null, language: person.language ?? null, ...(person.customFields === undefined ? {} : { customFields: profileFieldsOf(person.customFields) }), onboarded: false, consentsToPrivacyPolicy: false, suspended: false, workspaces: person.workspaces.map((each) => ({ id: each.id, name: each.name, logo: null, member: `mem-${each.id}`, role: each.role, status: 'active' })) });
    }
    if (path === '/v2/accounts/me' && method === 'PATCH') {
      if (typeof body['firstName'] === 'string') person.firstName = body['firstName'];
      if (typeof body['lastName'] === 'string') person.lastName = body['lastName'];
      if (typeof body['phoneNumber'] === 'string') person.phoneNumber = body['phoneNumber'];
      if (body['language'] !== undefined) {
        const languages = ['en', 'da', 'de', 'es', 'fi', 'fr', 'it', 'nb', 'nl', 'pl', 'pt', 'sv'];
        if (body['language'] !== null && !languages.includes(String(body['language']))) return problem(400, 'invalid', 'language is one of the screen languages.');
        person.language = body['language'] as string | null;
      }
      if (body['customFields'] !== undefined) {
        // As Bridge does: every value checked by its field's rules first, each problem by its field, and nothing written while any is refused.
        if (!Array.isArray(body['customFields'])) return problem(400, 'bad-request', 'customFields is a list of at most 100 custom field values.');
        const given = body['customFields'] as { label?: unknown; value?: unknown }[];
        const problems = given.flatMap((each) => {
          const label = String(each.label);
          const field = person.customFields?.find((one) => one.label === label);
          if (field === undefined) return [{ label, message: `${label} is not one of the app's custom fields.` }];
          if (field.editable === false) return [{ label, message: `${field.userLabel ?? field.label} cannot be changed here.` }];
          return fieldValueFits(field, String(each.value ?? '')) ? [] : [{ label, message: `${field.userLabel ?? field.label} must be ${field.type === 'regex' ? "in the field's pattern" : `a valid ${field.type}`}.` }];
        });
        if (problems.length > 0) return json(400, { type: 'urn:bridge:problem:bad-request', title: 'bad-request', status: 400, detail: problems.map((each) => each.message).join(' '), fields: problems }, { 'content-type': 'application/problem+json' });
        for (const each of given) {
          const field = person.customFields?.find((one) => one.label === String(each.label));
          if (field !== undefined) field.value = String(each.value ?? '');
        }
      }
      return json(200, { id: person.id, email: person.email, firstName: person.firstName, lastName: person.lastName, phoneNumber: person.phoneNumber ?? null, language: person.language ?? null, ...(person.customFields === undefined ? {} : { customFields: profileFieldsOf(person.customFields) }) });
    }
    if (path.startsWith('/v2/accounts/me/memberships/') && method === 'DELETE') {
      // As Bridge: only the workspace the token is for; its only Owner is refused.
      const named = decodeURIComponent(path.slice('/v2/accounts/me/memberships/'.length));
      if (session.workspace === null || named !== session.workspace) return problem(403, 'forbidden', 'You can remove your user only from the workspace you are signed in to.');
      const here = person.workspaces.find((each) => each.id === named);
      if (here === undefined) return problem(404, 'not-found', 'Not found.');
      const owners = [...people.values()].filter((each) => each.workspaces.some((w) => w.id === named && w.role === 'OWNER'));
      if (here.role === 'OWNER' && owners.length === 1) return problem(409, 'always-an-owner', `You are the only Owner of ${here.name}. Make someone else Owner first, then remove your user.`);
      person.workspaces.splice(person.workspaces.indexOf(here), 1);
      return json(200, { removed: true, workspace: named, member: `mem-${person.id}` });
    }
    if ((path === '/v2/accounts/workspace' && method === 'GET') || (path === '/v2/accounts/workspace/restore' && method === 'POST')) {
      // As Bridge: the workspace the token is for, with its state; any Owner restores it while it waits to be deleted.
      const refused = workspaceRequired();
      if (refused !== null) return refused;
      const here = person.workspaces.find((each) => each.id === session.workspace);
      if (here === undefined) return problem(404, 'not-found', 'Not found.');
      if (method === 'POST') {
        if (here.role !== 'OWNER') return problem(403, 'forbidden', 'This needs the privilege workspace:delete.');
        if (!deletionScheduled.has(here.id)) return problem(409, 'conflict', 'This workspace is not waiting to be deleted.');
        deletionScheduled.delete(here.id);
      }
      const deleteAt = deletionScheduled.get(here.id) ?? null;
      return json(200, { id: here.id, name: here.name, logo: null, locale: 'en', metadata: {}, onboarded: true, state: deleteAt === null ? 'active' : 'deletion_scheduled', deleteAt, joinRole: null, createdAt: null });
    }
    if (path === '/v2/accounts/workspaces' && method === 'POST') {
      const made = { id: id('ws'), name: String(body['name'] ?? ''), role: 'OWNER' };
      person.workspaces.push(made);
      return json(201, { id: made.id, name: made.name, logo: null, state: 'active' });
    }
    if (path === '/v2/accounts/members' && method === 'GET') {
      return workspaceRequired() ?? json(200, [...people.values()].filter((each) => each.workspaces.some((w) => w.id === session.workspace)).map((each) => ({ id: `mem-${each.id}`, user: { id: each.id, email: each.email, firstName: each.firstName, lastName: each.lastName }, role: each.workspaces.find((w) => w.id === session.workspace)?.role, teams: [], status: 'active', customParams: {}, ownerOffered: false, lastSignIn: null, joinedAt: null })));
    }
    if (path === '/v2/events-and-logs/audit' && method === 'GET') {
      // As Bridge: Owner and Admin (audit:read) read their workspace, anyone else their own activity.
      const role = person.workspaces.find((w) => w.id === session.workspace)?.role;
      const whole = session.workspace !== null && (role === 'OWNER' || role === 'ADMIN');
      const search = url.searchParams.get('search') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? '50');
      const start = Number(url.searchParams.get('cursor') ?? '0');
      const people = (url.searchParams.get('people') ?? '').split(',').filter((each) => each !== '');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const matching = [...activity]
        .reverse()
        .filter((each) => (whole ? each.workspaceId === session.workspace : each.userId === person.id))
        .filter((each) => search === '' || each.type.startsWith(search) || each.userId === search || each.workspaceId === search || each.data['email'] === search)
        .filter((each) => people.length === 0 || (each.userId !== null && people.includes(each.userId)) || (each.actor?.id != null && people.includes(each.actor.id)))
        .filter((each) => (from === null || Date.parse(each.time) >= Date.parse(from)) && (to === null || Date.parse(each.time) <= Date.parse(to)));
      const page = matching.slice(start, start + limit);
      return json(200, { events: page, next: start + limit < matching.length ? String(start + limit) : null, scope: whole ? 'workspace' : 'own' });
    }
    if (path === '/v2/identity-access/invites/accept' && method === 'POST') {
      const found = inviteFor(body['token']);
      if (typeof found === 'string') return inviteRefused(found);
      if (found.email !== person.email) return oauth(403, 'invite_for_another_address', { error_description: 'This invite is for another email address.' });
      if (person.workspaces.some((each) => each.id === found.workspace.id)) return oauth(409, 'already_member', { error_description: 'You are a member of this workspace already.' });
      join(person, found);
      return json(200, { workspace: { id: found.workspace.id, name: found.workspace.name }, member: { id: `mem-${person.id}`, role: found.role } });
    }
    const here = () => invites.filter((each) => each.workspace.id === session.workspace);
    if (path === '/v2/accounts/invites' && method === 'GET') return workspaceRequired() ?? json(200, here().filter((each) => each.state === 'open').map(inviteView));
    if (path === '/v2/accounts/invites' && method === 'POST') {
      const required = workspaceRequired();
      if (required !== null) return required;
      const role = String(body['role'] ?? 'MEMBER');
      if (role === 'OWNER') return problem(409, 'granting-owner', 'Invite people with another role; an Owner then offers them the Owner role.');
      const email = String(body['email']).toLowerCase();
      if ([...people.values()].some((each) => each.email === email && each.workspaces.some((w) => w.id === session.workspace))) return problem(409, 'invites', 'This person is a member already.');
      const membership = person.workspaces.find((each) => each.id === session.workspace) as { id: string; name: string };
      return json(201, inviteView(makeInvite(email, { id: membership.id, name: membership.name }, role, person.id)));
    }
    const inviteMatch = path.match(/^\/v2\/accounts\/invites\/([^/]+)$/);
    if (inviteMatch !== null && method === 'DELETE') {
      const found = here().find((each) => each.id === inviteMatch[1] && each.state === 'open');
      if (found === undefined) return problem(404, 'not-found', '');
      found.state = 'revoked';
      return json(200, { revoked: true });
    }
    if (path === '/v2/accounts/roles' && method === 'GET') return json(200, [{ key: 'OWNER', name: 'Owner', privileges: [] }, { key: 'MEMBER', name: 'Member', privileges: [] }].filter((role) => url.searchParams.get('assignable') !== 'true' || role.key !== 'OWNER'));
    // The fake's people may assign Member; Owner only an Owner, as Bridge says it.
    if (path === '/v2/accounts/assignable-roles' && method === 'GET') {
      const owner = person.workspaces.find((w) => w.id === session.workspace)?.role === 'OWNER';
      const memberId = url.searchParams.get('memberId');
      const self = memberId === `mem-${session.user}`;
      const no = (reason: string) => ({ assignable: false, reason, reasonWithKeys: reason, missing: [] });
      const yes = { assignable: true, reason: null, reasonWithKeys: null, missing: [] };
      // For one member, what the person may do to them; only an Owner acts on an Owner, nobody on themselves.
      const target = memberId === null ? undefined : people.get(memberId.replace(/^mem-/, ''))?.workspaces.find((w) => w.id === session.workspace);
      const onOwner = target?.role === 'OWNER' && !owner ? 'Only an Owner can change, suspend or remove an Owner' : null;
      const act = (reason: string | null) => (reason === null ? { allowed: true, reason: null, reasonWithKeys: null } : { allowed: false, reason, reasonWithKeys: reason });
      const actions = memberId === null ? undefined : self
        ? { role: act("You can't change your own role"), suspend: act("You can't suspend or resume yourself"), remove: act('To remove yourself, use Leave workspace') }
        : { role: act(onOwner), suspend: act(onOwner), remove: act(onOwner) };
      return json(200, {
        roles: [
          { key: 'OWNER', name: 'Owner', ...(self ? no("You can't change your own role") : onOwner !== null ? no(onOwner) : owner ? yes : no('Only an Owner can make someone Owner')) },
          { key: 'MEMBER', name: 'Member', ...(self ? no("You can't change your own role") : onOwner !== null ? no(onOwner) : yes) },
        ],
        ...(actions === undefined ? {} : { actions }),
      });
    }

    if (path === '/v2/flags/ofrep/v1/evaluate/flags' && method === 'POST') {
      const etag = `"r${String(flagsRevision)}:${person.id}:${session.workspace ?? ''}"`;
      if (headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
      return json(200, { flags: flagResults }, { etag });
    }

    if (path === '/v2/billing/plans' && method === 'GET') return json(200, plans);
    if (path === '/v2/billing/payer' && method === 'GET') return workspaceRequired() ?? json(200, facts);
    // The lock is read by every person of the workspace, whatever their role: only the gate, nothing of the payment.
    if (path === '/v2/billing/payer/gate' && method === 'GET') {
      const { locked, access, status, cancelAtPeriodEnd, trialEnd, retry } = facts;
      return workspaceRequired() ?? json(200, { locked, access, status, cancelAtPeriodEnd, trialEnd, retry: retry ?? null });
    }
    if (path === '/v2/billing/payer/usage' && method === 'GET') return json(200, { periodStart: new Date(now()).toISOString(), periodEnd: new Date(now() + 30 * 86_400_000).toISOString(), metrics: [] });
    const quotaRead = path.match(/^\/v2\/billing\/usage\/quota\/([^/]+)$/);
    if (quotaRead !== null && method === 'GET') {
      const metric = decodeURIComponent(quotaRead[1]!);
      quotaReads.push(metric);
      return workspaceRequired() ?? json(200, quotas.get(metric) ?? null);
    }
    if (path === '/v2/billing/payer/plan' && method === 'POST') {
      const plan = plans.find((each) => each['key'] === body['plan']);
      if (plan === undefined) return problem(400, 'bad-request', 'No such plan.');
      const returnUrl = typeof body['returnUrl'] === 'string' ? body['returnUrl'] : null;
      planChoices.push({ plan: String(plan['key']), returnUrl });
      const held = facts['plan'] as { key: string } | null;
      const waitingNow = facts['waiting'] as { plan: string; waitsFor: string } | null;
      // The plan the person holds, asked for again while a downgrade waits for the period's end: kept, the change dropped.
      if (held?.key === plan['key'] && waitingNow?.waitsFor === 'period_end' && body['currency'] === undefined && body['interval'] === undefined) {
        facts = { ...facts, waiting: null };
        return json(200, { status: 'changed' });
      }
      if (held?.key === plan['key']) return problem(409, 'conflict', 'The payer is on this plan already.');
      const heldPlan = held === null ? undefined : plans.find((each) => each['key'] === held.key);
      const paying = heldPlan !== undefined && heldPlan['free'] !== true;
      const amountOf = (each: Record<string, unknown>) => ((each['prices'] as { amount: number }[] | undefined)?.[0]?.amount ?? 0);
      const periodEnd = typeof facts['periodEnd'] === 'string' ? (facts['periodEnd'] as string) : new Date(now() + 30 * 86_400_000).toISOString();
      if (paying && (plan['free'] === true || amountOf(plan) < amountOf(heldPlan))) {
        facts = { ...facts, waiting: { plan: plan['key'], waitsFor: 'period_end', at: periodEnd } };
        return json(200, { status: 'scheduled' });
      }
      if (plan['free'] === true) {
        facts = { ...facts, plan: { key: plan['key'], name: plan['name'] }, status: 'active', access: 'ok' };
        return json(200, { status: 'changed' });
      }
      // The payment provider runs the paid subscription: a dearer plan is charged now, and applies once paid.
      if (paying) {
        facts = { ...facts, waiting: { plan: plan['key'], waitsFor: 'payment', at: null } };
        return json(200, { status: 'waiting_for_payment' });
      }
      if (checkoutOrigins !== null) {
        if (returnUrl === null) return problem(409, 'conflict', 'no-return-url: Billing was not told where the payer comes back to after checkout.');
        const origin = (() => { try { return new URL(returnUrl).origin; } catch { return null; } })();
        if (origin === null || !checkoutOrigins.includes(origin)) return problem(409, 'conflict', `return-url-not-registered: ${origin ?? returnUrl} is not one of the app's registered browser origins, so a payer is not sent back to it.`);
      }
      const checkout = `cs_${secret()}`;
      checkouts.add(checkout);
      facts = { ...facts, waiting: { plan: plan['key'], waitsFor: 'payment', at: null } };
      return json(200, { status: 'payment_required', checkout: { session: checkout, url: `https://checkout.bridge.test/${checkout}` } });
    }
    // Bridge reads the subscription from the payment provider again; here the facts are what they are.
    if (path === '/v2/billing/payer/refresh' && method === 'POST') return workspaceRequired() ?? json(200, facts);
    const confirm = path.match(/^\/v2\/billing\/payer\/checkouts\/([^/]+)\/confirm$/);
    if (confirm !== null && method === 'POST') {
      if (!checkouts.has(confirm[1] as string)) return problem(404, 'not-found', '');
      const waiting = facts['waiting'] as { plan: string } | null;
      const plan = plans.find((each) => each['key'] === waiting?.plan);
      facts = { ...facts, plan: plan === undefined ? null : { key: plan['key'], name: plan['name'] }, status: 'active', access: 'ok', waiting: null };
      return json(200, facts);
    }
    if (path === '/v2/billing/products' && method === 'GET') return json(200, addons);
    const addonAt = /^\/v2\/billing\/payer\/addons\/([^/]+)$/.exec(path);
    if (addonAt !== null && method === 'PUT') {
      const key = decodeURIComponent(addonAt[1] ?? '');
      const given = (body ?? {}) as { quantity?: number; returnUrl?: string };
      const offered = addons.find((each) => each['key'] === key);
      if (offered === undefined) return problem(404, 'not-found', '');
      const quantity = given.quantity ?? 1;
      addonChanges.push({ product: key, quantity, returnUrl: given.returnUrl ?? null });
      const held = ((facts['addons'] as Record<string, unknown>[] | undefined) ?? []).filter((each) => each['key'] !== key);
      // An add: held now. A remove: held until the end of the period, as a paid add-on is.
      facts = { ...facts, addons: [...held, { key, name: offered['name'], quantity: quantity === 0 ? 1 : quantity, endsAtPeriodEnd: quantity === 0 }] };
      return json(200, { status: quantity === 0 ? 'scheduled' : 'changed' });
    }
    if (path === '/v2/billing/invoices' && method === 'GET') return json(200, invoices);
    if (path === '/v2/billing/payer/next-invoice' && method === 'GET') return json(200, nextInvoice);
    const invoiceAt = /^\/v2\/billing\/invoices\/([^/]+)$/.exec(path);
    if (invoiceAt !== null && method === 'GET') {
      const found = invoices.find((each) => each['id'] === invoiceAt[1]);
      return found === undefined ? problem(404, 'not-found', '') : json(200, found);
    }
    if (path === '/v2/billing/payer/details' && method === 'GET') return json(200, details);
    if (path === '/v2/billing/payer' && method === 'PATCH') {
      details = { ...details, ...(body as Record<string, unknown>) };
      return json(200, details);
    }
    if (path === '/v2/billing/payer/card-setup' && method === 'POST') {
      cardSetups.push(((body ?? {}) as { returnUrl?: string }).returnUrl ?? null);
      return json(200, { url: 'https://cards.bridge.test/setup' });
    }
    if (path === '/v2/billing/payer/portal' && method === 'GET') {
      portalReturns.push(url.searchParams.get('returnUrl'));
      return json(200, { url: 'https://portal.bridge.test/session' });
    }

    if (path === '/v2/live/channels' && method === 'GET') return json(200, { channels: channelsFor(who) });
    if (path === '/v2/live/history' && method === 'GET') return json(200, historyFrom(url.searchParams.get('cursor') ?? ''));

    return problem(404, 'not-found', 'No such route.');
  }

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const raw = await request.text();
    let body: Record<string, unknown> = {};
    try {
      body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
    } catch {
      return problem(400, 'bad-request', 'The body is not JSON.');
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => (headers[name] = value));
    requests.push({ method: request.method, path: url.pathname + url.search, headers, body: raw === '' ? undefined : body });
    return handle(request.method, url, request.headers, body);
  }) as typeof fetch;

  function addPerson(person: {
    email: string;
    password: string;
    firstName?: string | null;
    lastName?: string | null;
    phone?: string | null;
    language?: string | null;
    managedBy?: string | null;
    customFields?: FakePerson['customFields'];
    totp?: boolean;
    mfaSelf?: boolean;
    workspaces?: { id: string; name: string; role?: string; mfa?: boolean; privileges?: string[] }[];
  }): FakePerson {
    const made: FakePerson = {
      id: id('usr'),
      email: person.email.toLowerCase(),
      password: person.password,
      firstName: person.firstName ?? null,
      lastName: person.lastName ?? null,
      workspaces: (person.workspaces ?? []).map((each) => ({ id: each.id, name: each.name, role: each.role ?? 'MEMBER', ...(each.mfa === true ? { mfa: true } : {}), ...(each.privileges === undefined ? {} : { privileges: [...each.privileges] }) })),
      phone: person.phone ?? null,
      ...(person.language === undefined ? {} : { language: person.language }),
      ...(person.managedBy === undefined ? {} : { managedBy: person.managedBy }),
      ...(person.customFields === undefined ? {} : { customFields: person.customFields.map((each) => ({ ...each })) }),
      ...(person.totp === true ? { totp: true } : {}),
      ...(person.mfaSelf === true ? { mfaSelf: true } : {}),
    };
    people.set(made.id, made);
    return made;
  }

  /** Makes a socket factory that speaks Live's socket protocol and delivers what `publish` sends. */
  const websocket = (url: string, protocols: string[]): FakeSocket => {
    const socket: FakeSocket = {
      url,
      protocols,
      sent: [],
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data: string) {
        const message = JSON.parse(data) as { type: string; id?: string; channel?: string; authorization?: { Authorization?: string } };
        socket.sent.push(message);
        const reply = (value: unknown) => queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(value) }));
        if (message.type === 'connection_init') reply({ type: 'connection_ack', connectionTimeoutMs: 300_000 });
        if (message.type === 'subscribe' && message.id !== undefined && message.channel !== undefined) {
          const token = message.authorization?.Authorization?.replace(/^Bearer /, '') ?? '';
          const who = token === 'anonymous' ? null : personOf(new Headers({ authorization: `Bearer ${token}` }));
          if (!channelsFor(who).some((channel) => channel.name === message.channel)) {
            reply({ type: 'subscribe_error', id: message.id, errors: [{ errorType: 'UnauthorizedException' }] });
            return;
          }
          const map = live.subscribed.get(socket) ?? new Map<string, string>();
          map.set(message.channel, message.id);
          live.subscribed.set(socket, map);
          reply({ type: 'subscribe_success', id: message.id });
        }
      },
      close() {
        live.sockets.splice(live.sockets.indexOf(socket), 1);
        live.subscribed.delete(socket);
        queueMicrotask(() => socket.onclose?.());
      },
    };
    live.sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket;
  };

  return {
    issuer,
    appId,
    fetch: fakeFetch,
    websocket,
    requests,
    addPerson,
    /**
     * The person at a social provider: answers the provider's address from `social.start` as the provider would after
     * they signed in there, with the fragment the app's page gets back (`#bridge=social&state=…&code=…`).
     */
    /** The providers linked to a person by a waiting link, in order. */
    linkedProviders(email: string): readonly string[] {
      const person = [...people.values()].find((each) => each.email === email.toLowerCase());
      return person === undefined ? [] : (linked.get(person.id) ?? []);
    },
    socialReturn(url: string, person: { email: string; verified?: boolean; unconfirmed?: boolean }): string {
      const state = String(new URL(url).searchParams.get('state'));
      const found = socialStates.get(state);
      if (found === undefined) throw new Error('No social sign-in started with this address.');
      const code = secret();
      socialCodes.set(code, { email: person.email.toLowerCase(), verified: person.verified !== false, unconfirmed: person.unconfirmed === true, state });
      return `${found.returnPage}#${new URLSearchParams({ bridge: 'social', state, code }).toString()}`;
    },
    /** Schedules a workspace's deletion, as its Owner's delete does on Bridge: tokens issued from now on say `deletion_scheduled`. */
    scheduleDeletion(workspaceId: string, deleteAt = new Date(now() + 30 * 24 * 3600 * 1000).toISOString()): void {
      deletionScheduled.set(workspaceId, deleteAt);
    },
    /** The last second-step code texted to a number, or null. The backup code every setup gives is `BACK-UPCO-DE12`. */
    lastText: (to: string): string | null => [...sentTexts].reverse().find((each) => each.to === to)?.code ?? null,
    /**
     * Changing the address: the notices sent to an old address ("Your email was changed", with "This wasn't me"),
     * and the admin's change for someone who lost their inbox, which tells both addresses.
     */
    emailChangeNotices: emailChange.notices,
    /** Takes the email change's routes out of the metadata, as an issuer that predates them. */
    withoutEmailChange(): void {
      emailChange.offered = false;
    },
    /** How recent a sign-in an email change wants. @default 10 minutes */
    emailChangeWantsSignInWithin(ms: number): void {
      emailChange.recentMs = ms;
    },
    /** As the app's admin does for someone who lost their inbox: the address changes at once, and both are told. */
    adminChangeEmail(email: string, to: string): void {
      const found = [...people.values()].find((each) => each.email === email.toLowerCase());
      if (found === undefined) throw new Error(`No person ${email}.`);
      const from = found.email;
      found.email = to.toLowerCase();
      emailChange.pending.delete(found.id);
      emailChange.notices.push({ to: from, kind: 'admin-changed', newEmail: found.email }, { to: found.email, kind: 'admin-changed', newEmail: found.email });
    },
    /** The last code emailed to an address (`sign-in`, `sign-up`, `reset`, `second-step`; any when left out), or null. */
    lastCode: (to: string, purpose?: string): string | null => [...sentCodes].reverse().find((each) => each.to === to.toLowerCase() && (purpose === undefined || each.purpose === purpose))?.code ?? null,
    /** The code a person's authenticator app shows now (with `mfa`), once one is set up or being set up; null before. */
    authenticatorCode(email: string): string | null {
      const person = [...people.values()].find((each) => each.email === email.toLowerCase());
      if (person === undefined) return null;
      if (person.totp === true && !authenticator.has(person.id)) authenticator.set(person.id, newCode());
      return authenticator.get(person.id) ?? null;
    },
    /** A person's recovery codes that still work (with `mfa`). */
    recoveryCodes: (email: string): readonly string[] => recoveryCodes.get([...people.values()].find((each) => each.email === email.toLowerCase())?.id ?? '') ?? [],
    /** From now on a person's password is refused as expired: 403 `password_change_required` (`expired`), with a link sent. */
    expirePassword(email: string): void {
      expiredPasswords.add(email.toLowerCase());
    },
    /** The person, by email. */
    person: (email: string) => [...people.values()].find((each) => each.email === email.toLowerCase()),
    /**
     * Login security: these passwords are "in a public leak". `warn` signs in with `password_leaked: true`
     * and takes a new one once confirmed (`acceptLeaked`); `refuse` answers `password_change_required` at sign-in and
     * refuses it as a new password.
     */
    leakPasswords(passwords: readonly string[], mode: 'warn' | 'refuse' = 'warn'): void {
      security.leaked.clear();
      for (const each of passwords) security.leaked.add(each);
      security.leakedMode = mode;
    },
    /**
     * Suspends the person across the app, as its owner would: their tokens are refused at once, renewing
     * and signing in answer `access_denied` with `user_suspended`.
     */
    suspend(email: string): void {
      const found = [...people.values()].find((each) => each.email === email.toLowerCase());
      if (found === undefined) throw new Error(`No person ${email}.`);
      security.suspended.add(found.id);
      for (const each of accessTokens.values()) if (each.user === found.id) each.refused = true;
    },
    resume(email: string): void {
      const found = [...people.values()].find((each) => each.email === email.toLowerCase());
      if (found !== undefined) security.suspended.delete(found.id);
    },
    /** Blocks sign-ups from an email domain: refused at the first step, before any email, with `domain_blocked`. */
    blockDomain(domain: string, blocked = true): void {
      if (blocked) security.blockedDomains.add(domain.toLowerCase());
      else security.blockedDomains.delete(domain.toLowerCase());
    },
    /** Sign-up protection on Block refuses this domain as a throwaway one: `permanent_email_required`. */
    markThrowaway(domain: string): void {
      security.throwaway.add(domain.toLowerCase());
    },
    /**
     * The invisible bot check on Block: sign-in options carry `botCheck` with this site key, and a sign-up
     * of one's own without a `turnstileToken` (or with `fail`) answers `bot_check_failed`. `null` turns it off.
     */
    requireBotCheck(siteKey: string | null): void {
      security.botCheckSiteKey = siteKey;
    },
    /** The app's support contact, as sign-in options serve it: an email address or an https address; `null` for none. */
    setSupportContact(contact: string | null): void {
      security.supportContact = contact;
    },
    /**
     * "Workspaces one person can create": with a number set, signing up again with an address that has an
     * account sends the sign-up link, and opening it adds a workspace below the limit, or signs in with
     * `already_have_account: true` at it. `null`: today's "account exists" email.
     */
    setWorkspaceLimit(limit: number | null): void {
      security.workspaceLimit = limit;
    },
    /**
     * The last email link sent to an address for a purpose (`verify-sign-up`,
     * `reset-password`, `invite-new`, `invite-existing`; `invite` for either
     * invite), or null.
     */
    lastLink(to: string, purpose: string): string | null {
      const matches = (sent: string) => sent === purpose || (purpose === 'invite' && sent.startsWith('invite-'));
      return [...sentLinks].reverse().find((each) => each.to === to.toLowerCase() && matches(each.purpose))?.token ?? null;
    },
    /**
     * Invites an address into a workspace, as a member who may invite would,
     * and returns the link's token. Sending again to the same address gives a
     * new token, and the old one stops working.
     */
    invite(email: string, workspace: { id: string; name: string }, role = 'MEMBER'): string {
      return makeInvite(email, workspace, role, null).token;
    },
    /** The invites, as the workspace's list shows them, with every state. */
    invites: () => invites.map(inviteView),
    /** Makes an address's invites out of date, as if their 30 days had passed. */
    expireInvites(email: string): void {
      for (const each of invites) if (each.email === email.toLowerCase()) each.expiresAt = new Date(now() - 1000).toISOString();
    },
    sentLinks,
    /**
     * Every session, and every token already given, signed in an hour ago:
     * routes in `recheck` refuse them until the person confirms it is them.
     * The tokens already given keep the sign-in time they carry; a
     * confirmation is always later than it, as it is on Bridge.
     */
    signedInLongAgo(): void {
      const then = now() - 3_600_000;
      for (const each of sessions.values()) each.authTime = then;
      for (const each of accessTokens.values()) each.authTime = then;
    },
    /**
     * Refuses every access token given so far, as Bridge does once a
     * workspace's plan or a person's role changes: calls and joins with one
     * answer 401 until the SDK renews it. Refresh tokens keep working.
     */
    refuseTokensSoFar(): void {
      for (const each of accessTokens.values()) each.refused = true;
    },
    /**
     * Refuses every access token given so far and every one given in the next
     * `ms`, as Bridge does after a lock: its revocation entry covers tokens
     * issued until a little after the lock (for clock skew), so a token
     * renewed at once is refused as well. Refresh tokens keep working.
     */
    refuseTokensFor(ms: number): void {
      for (const each of accessTokens.values()) each.refused = true;
      refuseGivenBefore = now() + ms;
    },
    /** Sets the signed-in results of every flag: `{ key: value }` or full OFREP results. */
    setFlags(results: Record<string, unknown>, visitor: Record<string, unknown> = {}): void {
      const shape = (entries: Record<string, unknown>) => Object.entries(entries).map(([key, value]) => (value !== null && typeof value === 'object' && 'reason' in (value as object) ? { key, ...(value as object) } : { key, value, reason: 'TARGETING_MATCH', variant: String(value), metadata: {} }));
      flagResults = shape(results);
      visitorFlags = shape(visitor);
      flagsRevision += 1;
    },
    /** Records an entry in the fake's audit log; the newest is added last. */
    addActivity(entry: { type: string; userId: string | null; workspaceId: string | null; actor?: { kind: string; id: string | null } | null; data?: Record<string, unknown>; at?: string }): void {
      const at = entry.at ?? new Date(now()).toISOString();
      activity.push({ id: id('evt'), type: entry.type, time: at, occurredAt: at, workspaceId: entry.workspaceId, userId: entry.userId, actor: entry.actor === undefined ? (entry.userId === null ? { kind: 'service', id: 'accounts' } : { kind: 'person', id: entry.userId }) : entry.actor, subject: null, data: entry.data ?? {} });
    },
    setPlans(given: Record<string, unknown>[]): void {
      plans = given;
    },
    setFacts(given: Record<string, unknown>): void {
      facts = { ...facts, ...given };
    },
    /** Every plan the person chose, with the return address the call carried. */
    planChoices,
    /** The return address each billing portal call carried (null: none). */
    portalReturns,
    /** The passkey association files Bridge answers for the app's registered native apps. */
    setPasskeyFiles(given: Record<string, unknown>): void {
      passkeyFiles = { ...given };
    },
    /** What this period's invoice comes to so far, as Bridge answers it (null: nothing is billed). */
    setNextInvoice(given: Record<string, unknown> | null): void {
      nextInvoice = given === null ? null : { ...given };
    },
    /** The workspace's invoices, as Bridge answers them. */
    setInvoices(given: readonly Record<string, unknown>[]): void {
      invoices = [...given];
    },
    /** The workspace's billing details, as Bridge answers them; a PATCH changes them. */
    setBillingDetails(given: Record<string, unknown>): void {
      details = { ...details, ...given };
    },
    /** The return address each card page call carried. */
    cardSetups,
    /** The add-ons on offer, as Bridge answers them. */
    setAddons(given: readonly Record<string, unknown>[]): void {
      addons = [...given];
    },
    /** Each add-on added (quantity 1) or taken off (0), with the return address it carried. */
    addonChanges,
    /** Makes a checkout need a return address on one of these origins, as Bridge does (`null`: none is checked). */
    requireCheckoutReturnOn(origins: readonly string[] | null): void {
      checkoutOrigins = origins === null ? null : [...origins];
    },
    /** The payment for the plan the person is waiting for goes through: they are on it. */
    settlePayment(): void {
      const waiting = facts['waiting'] as { plan: string } | null;
      const plan = plans.find((each) => each['key'] === waiting?.plan);
      if (plan === undefined) return;
      facts = { ...facts, plan: { key: plan['key'], name: plan['name'] }, status: 'active', access: 'ok', waiting: null };
    },
    /** The payment for the plan the person is waiting for fails: the subscription is past due. */
    failPayment(): void {
      facts = { ...facts, status: 'past_due', access: 'payment_due' };
    },
    /** Answers every call of a path (such as `/v2/billing/payer/plan`) with this status and body, until `null` clears it. */
    answerWith(path: string, status: number | null, body: unknown = {}): void {
      if (status === null) forcedAnswers.delete(path);
      else forcedAnswers.set(path, { status, body });
    },
    usage,
    /** Sets what the quota read answers for a metric (`null`: the plan sets no limit on it). */
    setQuota(metric: string, read: object | null): void {
      quotas.set(metric, read);
    },
    /** The metrics the quota read was asked for, in order. */
    quotaReads,
    /** Ends a session as Bridge would: its refresh tokens stop working at once. */
    endSession,
    /** Marks every passkey made so far as made for another domain than the app's own: the list says `usable: false`. */
    retirePasskeys(): void {
      for (const passkey of passkeys.values()) passkey.usable = false;
    },
    /** From now on a person's password is refused as breaking the app's rules: 403 `password_change_required`, with a link sent. */
    requirePasswordChange(email: string, failed: readonly string[] = ['minLength']): void {
      mustChange.set(email.toLowerCase(), failed);
    },
    sessions: () => [...sessions.values()],
    /** Turns the Live connection endpoint off, as an issuer that does not offer it yet. */
    withoutLiveConnection(): void {
      live.offered = false;
    },
    /** Sends a notice on a channel, by its name: to every socket that joined it, and into its history. */
    publish(channel: string, notice: { type: string; record?: string | null; workspace?: string | null }): void {
      const frames = live.history.get(channel) ?? [];
      const seq = (frames.at(-1)?.seq ?? 0) + 1;
      const frame: LiveFrame = { seq, cursor: `${channel}#${String(seq)}`, notice: { type: notice.type, record: notice.record ?? null, version: null, time: new Date(now()).toISOString(), workspace: notice.workspace ?? null } };
      frames.push(frame);
      live.history.set(channel, frames);
      for (const [socket, map] of live.subscribed) {
        const subscription = map.get(channel);
        if (subscription !== undefined) queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ type: 'data', id: subscription, event: [JSON.stringify(frame)] }) }));
      }
    },
    /** Puts a notice into a channel's history without sending it, as if the socket missed it. */
    publishSilently(channel: string, notice: { type: string }): void {
      const frames = live.history.get(channel) ?? [];
      const seq = (frames.at(-1)?.seq ?? 0) + 1;
      frames.push({ seq, cursor: `${channel}#${String(seq)}`, notice: { type: notice.type, record: null, version: null, time: new Date(now()).toISOString(), workspace: null } });
      live.history.set(channel, frames);
    },
    /** Sends something on a channel that is not a notice this SDK can read (a newer shape, or garbage), as a newer Bridge might. */
    sendUnreadable(channel: string, event: unknown): void {
      for (const [socket, map] of live.subscribed) {
        const subscription = map.get(channel);
        if (subscription !== undefined) queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ type: 'data', id: subscription, event: [typeof event === 'string' ? event : JSON.stringify(event)] }) }));
      }
    },
    /** Makes the next history read of a channel answer that it cannot fill the gap. */
    loseHistory(channel: string): void {
      live.lost.add(channel);
    },
    sockets: live.sockets,
  };
}

export type FakeIssuer = ReturnType<typeof createFakeIssuer>;

/**
 * A stand-in for the browser's passkey dialog, for tests: pass it as
 * `webauthn` to `createBridge`. It makes a passkey on `create` and answers
 * `get` with the newest one it made (or the one `use` picked), the way a
 * person picking their passkey would. `cancelNext()` makes the next
 * ceremony fail as a closed dialog does. It signs nothing: use it with the
 * fake issuer, never against Bridge.
 */
export function fakeWebAuthn(options: { supported?: boolean; autofill?: boolean; automatic?: boolean } = {}) {
  /** How each passkey was made: `true` for one the browser made on its own (conditional create). */
  const automaticallyMade: boolean[] = [];
  const made: string[] = [];
  /** What the page told the browser through the Signal API, in order. */
  const signals: { kind: 'unknown' | 'accepted' | 'details'; rpId: string; credentialId?: string; userId?: string; ids?: readonly string[]; name?: string; displayName?: string }[] = [];
  let picked: string | null = null;
  let cancel = false;
  const client = (type: string, challenge: unknown) => base64url(JSON.stringify({ type, challenge, origin: 'http://localhost' }));
  const refuseIfCancelled = () => {
    if (!cancel) return;
    cancel = false;
    throw Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });
  };
  return {
    made,
    signals,
    signal: {
      unknownCredential: (rpId: string, credentialId: string) => Promise.resolve(void signals.push({ kind: 'unknown', rpId, credentialId })),
      allAcceptedCredentials: (rpId: string, userId: string, ids: readonly string[]) => Promise.resolve(void signals.push({ kind: 'accepted', rpId, userId, ids: [...ids] })),
      currentUserDetails: (rpId: string, userId: string, name: string, displayName: string) => Promise.resolve(void signals.push({ kind: 'details', rpId, userId, name, displayName })),
    },
    supported: () => options.supported ?? true,
    autofillSupported: () => Promise.resolve(options.autofill ?? true),
    automaticSupported: () => Promise.resolve(options.automatic ?? false),
    automaticallyMade,
    create(given: Record<string, unknown>, automatic = false): Promise<Record<string, unknown>> {
      refuseIfCancelled();
      const id = secret();
      made.push(id);
      automaticallyMade.push(automatic);
      return Promise.resolve({ id, rawId: id, type: 'public-key', response: { clientDataJSON: client('webauthn.create', given['challenge']), attestationObject: 'fake' }, clientExtensionResults: {} });
    },
    get(given: Record<string, unknown>): Promise<Record<string, unknown>> {
      refuseIfCancelled();
      const id = picked ?? made.at(-1);
      if (id === undefined) return Promise.reject(Object.assign(new Error('No passkey on this device.'), { name: 'NotAllowedError' }));
      return Promise.resolve({ id, rawId: id, type: 'public-key', response: { clientDataJSON: client('webauthn.get', given['challenge']), authenticatorData: 'fake', signature: 'fake' }, clientExtensionResults: {} });
    },
    cancel(): void {},
    /** The next ceremony fails as if the person closed the dialog. */
    cancelNext(): void {
      cancel = true;
    },
    /** Answers sign-ins with this passkey (a credential id from `made`), as a person picking it would. */
    use(id: string): void {
      picked = id;
    },
  };
}
