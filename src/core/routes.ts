/**
 * Every Bridge endpoint this SDK calls, in one table.
 *
 * A route names one of the issuer's published endpoints (`at`, a key of
 * `bridge_endpoints["2"]` in the issuer's metadata) and what goes after it.
 * The SDK never builds an address from a base URL and an app id: the issuer
 * says where each endpoint is, and the SDK appends only the route's own path.
 *
 * `contract` is the same route as Bridge's API contract writes it, for the
 * contract test, which checks that every route here is one Bridge promises
 * at version 2. A route marked `pending` is one Bridge does not serve yet;
 * the SDK refuses it with `not-offered` until the issuer lists it.
 */

/** The version of Bridge's public API this SDK speaks. Every call is pinned to it. */
export const API_VERSION = '2';

/** The issuer's published endpoints, as `bridge_endpoints["2"]` names them. */
export type EndpointName =
  | 'sign_in'
  | 'token'
  | 'revoke'
  | 'introspect'
  | 'jwks'
  | 'sign_up'
  | 'sign_up_verify'
  | 'password_forgot'
  | 'password'
  | 'sign_out'
  | 'sessions'
  | 'sign_in_options'
  | 'sign_in_requests'
  | 'magic_link'
  | 'magic_link_verify'
  | 'email_code'
  | 'email_code_verify'
  | 'sign_up_code'
  | 'password_forgot_verify'
  | 'security'
  | 'password_change'
  | 'passkey_sign_in_options'
  | 'passkey_sign_in'
  | 'passkey_setup_link'
  | 'passkey_setup_options'
  | 'passkey_setup'
  | 'passkeys'
  | 'account_password'
  | 'social_start'
  | 'social_finish'
  | 'social_link'
  | 'company_login_start'
  | 'company_login_finish'
  | 'second_step'
  | 'recheck'
  | 'me_login'
  | 'email_change'
  | 'email_change_confirm'
  | 'email_change_revert'
  | 'invites'
  | 'invite_preview'
  | 'links_preview'
  | 'accounts'
  | 'billing'
  | 'flags'
  | 'flags_visitor'
  | 'live'
  | 'live_visitor'
  | 'live_connection'
  | 'packages_seen'
  | 'events_and_logs'
  | 'approval_requests'
  | 'approvals'
  | 'approval_sign_in'
  | 'device_authorization'
  | 'device_request'
  | 'sign_in_request_approval';

/** Where each endpoint is in Bridge's API contract. */
export const CONTRACT_PATHS: Readonly<Record<EndpointName, string>> = {
  sign_in: '/v2/identity-access/apps/{appId}/sign-in',
  token: '/v2/identity-access/apps/{appId}/token',
  revoke: '/v2/identity-access/apps/{appId}/revoke',
  introspect: '/v2/identity-access/apps/{appId}/introspect',
  jwks: '/v2/identity-access/apps/{appId}/jwks.json',
  sign_up: '/v2/identity-access/apps/{appId}/sign-up',
  sign_up_verify: '/v2/identity-access/apps/{appId}/sign-up/verify',
  password_forgot: '/v2/identity-access/apps/{appId}/password/forgot',
  password: '/v2/identity-access/apps/{appId}/password',
  sign_out: '/v2/identity-access/sign-out',
  sessions: '/v2/identity-access/sessions',
  sign_in_options: '/v2/identity-access/apps/{appId}/sign-in-options',
  sign_in_requests: '/v2/identity-access/apps/{appId}/sign-in-requests',
  magic_link: '/v2/identity-access/apps/{appId}/magic-link',
  magic_link_verify: '/v2/identity-access/apps/{appId}/magic-link/verify',
  email_code: '/v2/identity-access/apps/{appId}/email-code',
  email_code_verify: '/v2/identity-access/apps/{appId}/email-code/verify',
  sign_up_code: '/v2/identity-access/apps/{appId}/sign-up/code',
  password_forgot_verify: '/v2/identity-access/apps/{appId}/password/forgot/verify',
  security: '/v2/identity-access/second-step',
  password_change: '/v2/identity-access/password/change',
  passkey_sign_in_options: '/v2/identity-access/apps/{appId}/passkeys/sign-in/options',
  passkey_sign_in: '/v2/identity-access/apps/{appId}/passkeys/sign-in',
  passkey_setup_link: '/v2/identity-access/apps/{appId}/passkeys/setup-link',
  passkey_setup_options: '/v2/identity-access/apps/{appId}/passkeys/setup/options',
  passkey_setup: '/v2/identity-access/apps/{appId}/passkeys/setup',
  passkeys: '/v2/identity-access/passkeys',
  account_password: '/v2/identity-access/password',
  social_start: '/v2/identity-access/apps/{appId}/social/start',
  social_finish: '/v2/identity-access/apps/{appId}/social/finish',
  social_link: '/v2/identity-access/social/link',
  company_login_start: '/v2/identity-access/apps/{appId}/company-login/start',
  company_login_finish: '/v2/identity-access/apps/{appId}/company-login/finish',
  second_step: '/v2/identity-access/apps/{appId}/second-step',
  recheck: '/v2/identity-access/recheck',
  me_login: '/v2/identity-access/me/login',
  email_change: '/v2/identity-access/me/email-change',
  email_change_confirm: '/v2/identity-access/apps/{appId}/email-change/confirm',
  email_change_revert: '/v2/identity-access/apps/{appId}/email-change/revert',
  invites: '/v2/identity-access/invites',
  invite_preview: '/v2/identity-access/apps/{appId}/invites/preview',
  links_preview: '/v2/identity-access/apps/{appId}/links/preview',
  accounts: '/v2/accounts',
  billing: '/v2/billing',
  flags: '/v2/flags',
  flags_visitor: '/v2/flags/apps/{appId}',
  live: '/v2/live',
  live_visitor: '/v2/live/apps/{appId}',
  live_connection: '/v2/live/apps/{appId}/connection',
  packages_seen: '/v2/app-registry/packages-seen',
  events_and_logs: '/v2/events-and-logs',
  approval_requests: '/v2/identity-access/approval-requests',
  approvals: '/v2/identity-access/approvals',
  approval_sign_in: '/v2/identity-access/apps/{appId}/approval-requests/sign-in',
  device_authorization: '/v2/identity-access/apps/{appId}/device-authorization',
  device_request: '/v2/identity-access/apps/{appId}/device/request',
  sign_in_request_approval: '/v2/identity-access/sign-in-requests/approve',
};

export interface Route {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly at: EndpointName;
  /** What goes after the endpoint's address, with `{name}` for each parameter. */
  readonly path: string;
  /** Set while Bridge does not serve this route yet: what it is waiting for. */
  readonly pending?: string;
}

function route(method: Route['method'], at: EndpointName, path = '', pending?: string): Route {
  return pending === undefined ? { method, at, path } : { method, at, path, pending };
}

export const ROUTES = {
  // Identity and Access: before a token.
  signIn: route('POST', 'sign_in'),
  token: route('POST', 'token'),
  revoke: route('POST', 'revoke'),
  introspect: route('POST', 'introspect'),
  jwks: route('GET', 'jwks'),
  signUp: route('POST', 'sign_up'),
  signUpVerify: route('POST', 'sign_up_verify'),
  passwordForgot: route('POST', 'password_forgot'),
  passwordSet: route('POST', 'password'),
  // A new password as it is typed: the leaked suffixes under its SHA-1's first five characters.
  passwordLeakRange: route('POST', 'password', '/leak-range'),
  signInOptions: route('GET', 'sign_in_options'),
  signInRequest: route('POST', 'sign_in_requests'),
  magicLink: route('POST', 'magic_link'),
  magicLinkVerify: route('POST', 'magic_link_verify'),
  passkeySignInOptions: route('POST', 'passkey_sign_in_options'),
  passkeySignIn: route('POST', 'passkey_sign_in'),
  passkeySetupLink: route('POST', 'passkey_setup_link'),
  passkeySetupOptions: route('POST', 'passkey_setup_options'),
  passkeySetup: route('POST', 'passkey_setup'),
  invitePreview: route('POST', 'invite_preview'),
  // What an email link is, without using it: the one-button page asks this before anything is spent.
  linksPreview: route('POST', 'links_preview'),
  // Social sign-in: the provider's address to go to, then the provider's answer finished on this page.
  socialStart: route('POST', 'social_start'),
  socialFinish: route('POST', 'social_finish'),
  // Link required: signed in the way they already do, the person links the provider they tried first.
  socialLink: route('POST', 'social_link'),
  // Company login: "Sign in with SSO" by work email, then the company's answer finished on this page.
  companyLoginStart: route('POST', 'company_login_start'),
  companyLoginFinish: route('POST', 'company_login_finish'),
  // The text-message second step: the code, a phone number to set up, a new code, or the backup code's reset.
  secondStep: route('POST', 'second_step'),
  secondStepSetup: route('POST', 'second_step', '/setup'),
  secondStepResend: route('POST', 'second_step', '/resend'),
  secondStepReset: route('POST', 'second_step', '/reset'),
  // Email codes: a sign-in's code, a sign-up's code and forgot password's code, each with a new one after 60 s.
  emailCode: route('POST', 'email_code'),
  emailCodeVerify: route('POST', 'email_code_verify'),
  emailCodeResend: route('POST', 'email_code', '/resend'),
  signUpCode: route('POST', 'sign_up_code'),
  // Passkey first at sign-up: once the code was right, the new account's passkey, made on this device.
  signUpPasskeyOptions: route('POST', 'sign_up_code', '/passkey/options'),
  signUpPasskey: route('POST', 'sign_up_code', '/passkey'),
  signUpResend: route('POST', 'sign_up', '/resend'),
  passwordForgotVerify: route('POST', 'password_forgot_verify'),
  passwordForgotResend: route('POST', 'password_forgot', '/resend'),
  // The second step's other ways: "Use another way".
  secondStepMethod: route('POST', 'second_step', '/method'),

  // Identity and Access: the signed-in person accepts an invite.
  inviteAccept: route('POST', 'invites', '/accept'),

  // Identity and Access: the signed-in person.
  signOut: route('POST', 'sign_out'),
  // Confirming it is you: a password or a passkey's answer, a passkey's options, or a link to the person's address.
  recheck: route('POST', 'recheck'),
  recheckPasskeyOptions: route('POST', 'recheck', '/passkey-options'),
  recheckEmail: route('POST', 'recheck', '/email'),
  sessions: route('GET', 'sessions'),
  sessionEnd: route('DELETE', 'sessions', '/{sessionId}'),
  // Sign-in on a device such as a TV, on the short-code sign-in (RFC 8628): the device asks for a code with its
  // name; the app's own page opens the code the person typed, and the person approves it in their own session.
  deviceAuthorization: route('POST', 'device_authorization'),
  deviceRequest: route('POST', 'device_request'),
  signInRequestApproval: route('POST', 'sign_in_request_approval'),
  // Events and logs: the audit log the person may read (their workspace's, or their own activity).
  activity: route('GET', 'events_and_logs', '/audit'),
  passkeys: route('GET', 'passkeys'),
  passkeyOptions: route('POST', 'passkeys', '/options'),
  passkeyAdd: route('POST', 'passkeys'),
  passkeyRemove: route('DELETE', 'passkeys', '/{passkeyId}'),
  // Changing the sign-in address: the person's login, a change asked for, and its cancel; then the links in
  // the two inboxes, and the "This wasn't me" in the notice to the old address, which need no session.
  myLogin: route('GET', 'me_login', '', 'changing the email address'),
  emailChangeStart: route('POST', 'email_change', '', 'changing the email address'),
  emailChangeCancel: route('DELETE', 'email_change', '', 'changing the email address'),
  emailChangeConfirm: route('POST', 'email_change_confirm', '', 'changing the email address'),
  emailChangeRevert: route('POST', 'email_change_revert', '', 'changing the email address'),
  passkeyRename: route('PATCH', 'passkeys', '/{passkeyId}'),
  // Two-step verification, for the Security settings: what is set up, an authenticator app, a phone,
  // which is used first, on for oneself, removing one, new recovery codes, forgetting remembered devices.
  security: route('GET', 'security'),
  securityChange: route('PATCH', 'security'),
  securityTotp: route('POST', 'security', '/totp'),
  securityTotpConfirm: route('POST', 'security', '/totp/confirm'),
  securitySms: route('POST', 'security', '/sms'),
  securitySmsConfirm: route('POST', 'security', '/sms/confirm'),
  securityRemove: route('DELETE', 'security', '/{method}'),
  securityRecoveryCodes: route('POST', 'security', '/recovery-codes'),
  securityForgetDevices: route('DELETE', 'security', '/devices'),
  // Changing the password while signed in.
  passwordChange: route('POST', 'password_change'),
  // The passkey offer: whether to offer one now, and the person's answer (Not now, Don't ask again).
  passkeyOffer: route('GET', 'passkeys', '/offer'),
  passkeyOfferAnswer: route('POST', 'passkeys', '/offer'),
  // The signed-in person's own password: whether it may go, and removing it.
  accountPassword: route('GET', 'account_password'),
  accountPasswordRemove: route('DELETE', 'account_password'),

  // Agents ask the person to approve an action: the app's server asks, polls and redeems with its key; the
  // signed-in person lists theirs and answers.
  approvalRequest: route('POST', 'approval_requests'),
  approvalPoll: route('POST', 'approval_requests', '/poll'),
  approvalRedeem: route('POST', 'approval_requests', '/redeem'),
  approvals: route('GET', 'approvals'),
  approvalAnswer: route('POST', 'approvals', '/{approvalId}'),
  // The hosted page's step from an approval's email link: a sign-in request back to the page's approve/ step.
  approvalSignIn: route('POST', 'approval_sign_in'),

  // Accounts.
  me: route('GET', 'accounts', '/me'),
  // The app's user fields its sign-up form asks: open to anyone, nothing about anyone.
  signUpFields: route('GET', 'accounts', '/apps/{appId}/custom-fields'),
  meUpdate: route('PATCH', 'accounts', '/me'),
  meDelete: route('DELETE', 'accounts', '/me'),
  // The person removes their own user from the workspace they are signed in to.
  workspaceLeave: route('DELETE', 'accounts', '/me/memberships/{workspaceId}'),
  workspaces: route('GET', 'accounts', '/workspaces'),
  workspaceCreate: route('POST', 'accounts', '/workspaces'),
  workspace: route('GET', 'accounts', '/workspace'),
  workspaceUpdate: route('PATCH', 'accounts', '/workspace'),
  // An Owner restores the workspace while it waits to be deleted.
  workspaceRestore: route('POST', 'accounts', '/workspace/restore'),
  members: route('GET', 'accounts', '/members'),
  member: route('GET', 'accounts', '/members/{memberId}'),
  memberUpdate: route('PATCH', 'accounts', '/members/{memberId}'),
  memberRemove: route('DELETE', 'accounts', '/members/{memberId}'),
  memberDeletionPreview: route('GET', 'accounts', '/members/{memberId}/deletion-preview'),
  invites: route('GET', 'accounts', '/invites'),
  inviteCreate: route('POST', 'accounts', '/invites'),
  inviteRevoke: route('DELETE', 'accounts', '/invites/{inviteId}'),
  roles: route('GET', 'accounts', '/roles'),
  // Which roles the person may assign, and why not.
  assignableRoles: route('GET', 'accounts', '/assignable-roles'),

  // Billing: the payer, the signed-in person's workspace.
  plans: route('GET', 'billing', '/plans'),
  payer: route('GET', 'billing', '/payer'),
  // Whether the workspace is locked for payment: any person of it, whatever their role.
  payerGate: route('GET', 'billing', '/payer/gate'),
  payerUsage: route('GET', 'billing', '/payer/usage'),
  // What this period's invoice comes to so far: the workspace's billing people (`billing:read`).
  nextInvoice: route('GET', 'billing', '/payer/next-invoice'),
  payerPlan: route('POST', 'billing', '/payer/plan'),
  payerTrial: route('POST', 'billing', '/payer/trial'),
  payerCancel: route('POST', 'billing', '/payer/cancel'),
  payerReactivate: route('POST', 'billing', '/payer/reactivate'),
  payerRefresh: route('POST', 'billing', '/payer/refresh'),
  checkoutConfirm: route('POST', 'billing', '/payer/checkouts/{session}/confirm'),
  portal: route('GET', 'billing', '/payer/portal'),
  // The add-ons on offer, and one added to or taken off the workspace's plan.
  addons: route('GET', 'billing', '/products'),
  payerAddon: route('PUT', 'billing', '/payer/addons/{product}'),
  // The workspace's invoices and the buyer's details on them, and the provider's page to add a card.
  invoices: route('GET', 'billing', '/invoices'),
  invoice: route('GET', 'billing', '/invoices/{id}'),
  payerDetails: route('GET', 'billing', '/payer/details'),
  payerUpdate: route('PATCH', 'billing', '/payer'),
  cardSetup: route('POST', 'billing', '/payer/card-setup'),
  // The app's server: "count this", and strict limits (hold a unit before an action, confirm it, or give it back).
  usageReport: route('POST', 'billing', '/usage'),
  usageHold: route('POST', 'billing', '/usage/holds'),
  usageHoldConfirm: route('POST', 'billing', '/usage/holds/{holdId}/confirm'),
  usageHoldGiveBack: route('DELETE', 'billing', '/usage/holds/{holdId}'),
  // One metric's quota: the signed-in person's workspace, or the app's server naming the workspace.
  usageQuota: route('GET', 'billing', '/usage/quota/{metric}'),

  // Flags, over OFREP: results only, never rules.
  flagsEvaluate: route('POST', 'flags', '/ofrep/v1/evaluate/flags'),
  flagEvaluate: route('POST', 'flags', '/ofrep/v1/evaluate/flags/{key}'),
  flagsVisitorEvaluate: route('POST', 'flags_visitor', '/ofrep/v1/evaluate/flags'),
  // From the app's server, with its key: keys the app asked for that Bridge gave no result for, so they show in the
  // dashboard as found in code.
  flagsReport: route('POST', 'flags', '/discoveries'),

  // Live.
  liveChannels: route('GET', 'live', '/channels'),
  liveHistory: route('GET', 'live', '/history'),
  liveVisitorChannels: route('GET', 'live_visitor', '/channels'),
  liveVisitorHistory: route('GET', 'live_visitor', '/history'),
  liveConnection: route('GET', 'live_connection'),
  // From the app's server, with its key: a join ticket for the app's server channel, where Bridge says when the app's
  // revocation list changed. The key goes only here; the ticket alone goes to Live.
  liveServerTicket: route('POST', 'live', '/server-ticket'),
  // Which Bridge package and version runs: said once each time the client starts, with the person's token. Information only.
  packageSeen: route('POST', 'packages_seen'),
  // The passkey association files for the app's registered native apps: public, next to the sign-in options.
  passkeyFiles: route('GET', 'sign_in_options', '/passkey-files'),
} as const satisfies Readonly<Record<string, Route>>;

export type RouteName = keyof typeof ROUTES;

/** The revocation list's lanes a server follows, each served by its own part of Bridge. */
export const REVOCATION_LANES = ['identity-access', 'accounts', 'billing', 'app-registry'] as const;
export type RevocationLane = (typeof REVOCATION_LANES)[number];

/** Each lane as Bridge's API contract writes it. */
export const LANE_CONTRACT_PATHS: Readonly<Record<RevocationLane, string>> = {
  'identity-access': '/v2/identity-access/apps/{appId}/revocations/{lane}',
  accounts: '/v2/accounts/apps/{appId}/revocations/{lane}',
  billing: '/v2/billing/apps/{appId}/revocations/{lane}',
  'app-registry': '/v2/app-registry/apps/{appId}/revocations/{lane}',
};

/** Fills a route's `{name}` parameters, each encoded. */
export function fillPath(path: string, params: Readonly<Record<string, string>> = {}): string {
  return path.replace(/\{([a-zA-Z]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === '') throw new TypeError(`The route needs "${name}".`);
    return encodeURIComponent(value);
  });
}
