import type { FlagOffReason } from './flags/evaluator.js';
/** Bridge auth configuration */
export interface BridgeAuthConfig {
  /** Your Bridge application ID */
  appId: string;

  /** The URL to redirect to after successful login */
  callbackUrl?: string;

  /** Base URL for the Bridge API. All API endpoints are derived from this.
   *  @default 'https://api.thebridge.dev' */
  apiBaseUrl?: string;

  /** Base URL for the Bridge hosted UI (login page, plan selection, etc.).
   *  @default 'https://auth.thebridge.dev' */
  hostedUrl?: string;

  /** Route to redirect to after login. @default '/' */
  defaultRedirectRoute?: string;

  /** Route to redirect to when authentication fails. @default '/login' */
  loginRoute?: string;

  /** Token storage adapter. Defaults to localStorage (browser) or memory (SSR). */
  storage?: TokenStorage;

  /** Enable debug logging. @default false */
  debug?: boolean;
}

/** Resolved config with all defaults applied */
export interface ResolvedConfig extends Required<Omit<BridgeAuthConfig, 'storage'>> {
  /** Derived: apiBaseUrl + '/auth' */
  authBaseUrl: string;
  /** Derived: hostedUrl + '/user-management-portal/users' */
  teamManagementUrl: string;
  storage: TokenStorage;
}

/** Token set returned from auth endpoints */
export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  idToken: string;
}

/** ID token payload (JWT claims) */
export interface IDToken {
  sub: string;
  preferred_username: string;
  email: string;
  email_verified: boolean;
  name: string;
  family_name?: string;
  given_name?: string;
  locale?: string;
  onboarded?: boolean;
  multi_tenant?: boolean;
  tenant_id?: string;
  tenant_name?: string;
  tenant_locale?: string;
  tenant_logo?: string;
  tenant_onboarded?: boolean;
}

/** User profile derived from ID token */
export interface Profile {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  familyName?: string;
  givenName?: string;
  locale?: string;
  onboarded?: boolean;
  multiTenantAccess?: boolean;
  tenant?: {
    id: string;
    name: string;
    locale?: string;
    logo?: string;
    onboarded?: boolean;
  };
}

/**
 * Identity fields read directly from the access-token claims (`sub`/`role`/
 * `email`/`tid`/`plan`). Unlike {@link Profile} (derived from the idToken,
 * which carries no role) the access token is the only client-side source of
 * the user's RBAC `role` and tenant `plan`. Decoded, not signature-verified —
 * safe for display/UI; authorization stays server-enforced.
 */
export interface CurrentUser {
  /** User id (`sub` claim). */
  id: string;
  /** Email (`email` claim), when present. */
  email?: string;
  /** RBAC role (`role` claim), when present. */
  role?: string;
  /** Tenant id (`tid` claim), when present. */
  tenantId?: string;
  /** Tenant plan key (`plan` claim), when present. */
  plan?: string;
}

/**
 * TBP-367 — payment/subscription claims read directly from the access token,
 * without any API call. Decoded, not signature-verified — safe for UI gating
 * (paywall redirects, plan badges); billing enforcement stays server-side.
 * All fields are optional: tokens minted before a claim was introduced simply
 * lack it, and callers should fall back to `getSubscriptionStatus()`.
 */
export interface PaymentClaims {
  /** Tenant plan key (`plan` claim). */
  plan?: string;
  /** Tenant is trialing (`trial` claim). */
  trial?: boolean;
  /** Tenant must pick a plan now (`shouldSelectPlan` claim). */
  shouldSelectPlan?: boolean;
  /** Tenant must set up payments now (`shouldSetupPayments` claim). */
  shouldSetupPayments?: boolean;
  /** App-level opt-out of the SDK auto paywall redirect (`paymentsAutoRedirect` claim, TBP-368). */
  paymentsAutoRedirect?: boolean;
}

/** Auth state machine states */
export type AuthState =
  | 'unauthenticated'
  | 'credentials-validated'
  | 'mfa-required'
  | 'mfa-setup-required'
  | 'tenant-selection'
  | 'authenticated';

/** Response from credentialsConfig endpoint */
export interface AuthConfigResponse {
  hasPassword: boolean;
  hasPasskeys: boolean;
  federationConnections: FederationConnection[];
}

export interface FederationConnection {
  id: string;
  type: string;
  name: string;
}

/** Tenant user for tenant selection */
export interface TenantUser {
  id: string;
  username: string;
  fullName: string;
  tenant: {
    id: string;
    name: string;
    logo: string;
  };
}

/** Result from authenticate endpoint */
export interface AuthResult {
  session: string;
  expires: number;
  mfaState: string;
  tenantUsers: TenantUser[];
}

/** Result from MFA endpoints */
export interface MfaResult {
  session: string;
  expires: number;
  mfaState: string;
  backupCode?: string;
  qrCode?: string;
  phoneNumber?: string;
}

/**
 * SSO login options.
 *
 * `mode` selects the kickoff strategy:
 *  - `'redirect'` (default) — `window.location.assign` the current tab to the
 *    federation endpoint. The provider returns the user to your app via the
 *    normal OAuth callback chain. Recommended for most apps.
 *  - `'popup'` — `window.open` a popup and listen for a `postMessage` result.
 *    Useful for embedded widgets or flows that must not unload the host page.
 *    `width`/`height` apply only in this mode.
 */
export interface SsoOptions {
  provider?: string;
  mode?: 'redirect' | 'popup';
  width?: number;
  height?: number;
  /**
   * Callback URL the auth backend redirects to after the SSO round-trip
   * (must be in the app's allowedRedirectUris). Defaults to the configured
   * callbackUrl; if neither is set the backend falls back to the app's
   * defaultCallbackUri.
   */
  redirectUri?: string;
}

/** SSO popup result */
export interface SsoResult {
  type: 'auth_success' | 'auth_mfa_required' | 'auth_tenant_selection' | 'auth_error';
  session?: string;
  expires?: number;
  mfaState?: string;
  tenantUsers?: TenantUser[];
  tokens?: TokenSet;
  error?: string;
}

/** Route guard types */
export type FlagRequirement =
  | string
  | { any: string[] }
  | { all: string[] };

export interface RouteRule {
  match: string | RegExp;
  public?: boolean;
  featureFlag?: FlagRequirement;
  redirectTo?: string;
  /**
   * Billing 2.0 soft gate. `soft` (or omitted) lets the route render and relies
   * on the in-app notice; `hard` redirects a billing-locked workspace to its
   * recovery URL. Reads always pass — server enforcement of writes is separate.
   */
  billing?: 'soft' | 'hard';
}

export interface RouteGuardConfig {
  rules: RouteRule[];
  defaultAccess?: 'public' | 'protected';
  /**
   * Deep-link preservation for SDK mode (TBP-629).
   *
   * Without this the guard sends an unauthenticated visitor to the login route
   * and forgets what they asked for, so every protected deep link collapses to
   * `defaultRedirectRoute` after sign-in — silently, with no error.
   */
  returnTo?: ReturnToConfig;
}

export interface ReturnToConfig {
  /**
   * Default true. Set false to keep the pre-TBP-629 behaviour, where every
   * login lands on the app's default route regardless of what was asked for.
   */
  enabled?: boolean;
  /**
   * Query parameter carrying the attempted path. Defaults to `redirectUri`,
   * matching hosted mode rather than inventing a second vocabulary.
   */
  param?: string;
  /**
   * Paths that must never become a return target, in addition to the login
   * route itself (which the guard always excludes). Accepts the same
   * string-with-`*` or RegExp forms as `RouteRule.match`.
   *
   * The point is to stop a bounce through an auth screen coming back as
   * `?redirectUri=/auth/login`, which either loops or strands the visitor.
   */
  exclude?: (string | RegExp)[];
  /**
   * The app's login route, so the guard can exclude it from being its own
   * destination. Framework adapters pass this from their own config; consumers
   * of `createRouteGuard` directly can set it here.
   */
  loginRoute?: string;
}

export type NavigationDecision =
  | { type: 'allow' }
  | {
      type: 'login';
      loginUrl: string;
      /**
       * The path+query the visitor was turned away from, sanitized and safe to
       * navigate to, or undefined when there is nothing worth carrying (opted
       * out, excluded, or the attempt was not supplied). TBP-629.
       */
      returnTo?: string;
    }
  | {
      type: 'redirect';
      to: string;
      /**
       * TBP-756 — why a route's feature flag turned the visitor away, when the
       * server said. `plan` means an upgrade alone would open the route: an
       * adapter shows the upgrade dialog (redirecting first only when there is
       * no current page to stay on). Absent for billing-lock redirects and
       * when the reason is unknown.
       */
      reason?: FlagOffReason;
      /** TBP-756 — the route rule's flag whose reason this is. */
      flag?: string;
      /** TBP-756 — with `reason: 'plan'`, the plan feature the flag's rule asks for. */
      feature?: string;
    };

/** TBP-756 — a route restriction: where to send the visitor, and why. */
export interface RouteRestriction {
  to: string;
  reason?: FlagOffReason;
  flag?: string;
  feature?: string;
}

export interface RouteGuard {
  isPublicRoute(pathname: string): boolean;
  isProtectedRoute(pathname: string): boolean;
  shouldRedirectToLogin(pathname: string): boolean;
  checkRouteRestrictions(pathname: string): Promise<string | null>;
  /**
   * TBP-756 — `checkRouteRestrictions` with the reason: null when the route
   * is open, else where to send the visitor and, for a feature flag, why.
   */
  checkRouteRestriction(pathname: string): Promise<RouteRestriction | null>;
  getLoginRedirect(): string;
  /**
   * `attempted` is the full path+query the visitor asked for. Optional so the
   * existing single-argument callers keep working unchanged; supplying it is
   * what turns deep-link preservation on.
   */
  getNavigationDecision(pathname: string, attempted?: string): Promise<NavigationDecision>;
  /** Sanitized return target for a path, or null. Exposed for adapters. */
  resolveReturnTo(attempted: string | null | undefined): string | null;
}

/** Token storage interface — pluggable */
export interface TokenStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** App-level configuration (SSO providers, feature flags, etc.) */
export interface AppConfig {
  id: string;
  name: string;
  logo?: string;
  websiteUrl?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  onboardingFlow?: boolean;
  uiUrl?: string;
  emailSenderName?: string;
  emailSenderEmail?: string;
  paymentsEnabled?: boolean;
  mfa?: boolean;
  federationConnections?: FederationConnection[];
  passkeysEnabled?: boolean;
  magicLinkEnabled?: boolean;
  signupEnabled?: boolean;
  googleSsoEnabled?: boolean;
  azureSsoEnabled?: boolean;
}

/** Subscription status for the current tenant */
export interface SubscriptionStatus {
  paymentsEnabled: boolean;
  shouldSelectPlan: boolean;
  shouldSetupPayments: boolean;
  paymentFailed: boolean;
  /** When false, the app has opted out of the platform's native plan-selection gate.
   *  Consumers should not render a blocking plan selector; they may still render a custom one. */
  paymentsAutoRedirect: boolean;
  trial: boolean;
  /** The tenant's current plan. The REST endpoint returns the full Plan object; the JWT claim is a string key. */
  plan?: Plan | string;
}

/** A plan available for selection */
export interface Plan {
  key: string;
  name: string;
  description?: string;
  trial?: boolean;
  trialDays?: number;
  prices: PriceOfferSdk[];
  /**
   * TBP-275 — true when the plan requires payment: a paid base price OR metered
   * pricing (per-unit billing). PlanSelector routes such plans through checkout
   * (capturing a payment method) even when every base price is $0, so $0-base
   * metered plans don't bypass payment-method capture (US-C).
   */
  hasCost?: boolean;
  /**
   * TBP-755 — the features the plan includes, for the pricing table and the
   * upgrade dialog. Absent from APIs that predate it; treat as empty.
   */
  features?: Array<{ key: string; name: string }>;
}

/** Price offer for a plan */
export interface PriceOfferSdk {
  id: string;
  amount: number;
  currency: string;
  recurrenceInterval: 'month' | 'year' | 'week' | 'day';
}

/** Checkout session for Stripe */
export interface CheckoutSession {
  sessionId: string;
  publicKey: string;
  checkoutUrl: string | null;
}

/** Workspace (tenantUser) for workspace selection in SDK auth */
export interface Workspace {
  id: string;
  username: string;
  fullName: string;
  tenant: {
    id: string;
    name: string;
    logo: string;
  };
}

/** Payload for the cross-tab session-stale event.
 *  Fired when another tab on the same origin overwrites `bridge_tokens:<appId>` with
 *  a token whose `tid` claim differs from the one this tab booted with.
 *  Consumers should freeze writes and prompt the user to either reload
 *  (continue in the new workspace) or call `switchWorkspace(previousTenantUserId)`
 *  to revert to the workspace this tab was originally in.
 */
export interface SessionStalePayload {
  /** tid (tenantId) of the workspace this tab booted in. */
  previousTid: string;
  /** tid present in the just-overwritten tokens (the workspace another tab switched to). */
  currentTid: string;
  /** tenantUserId of the original workspace, suitable for `switchWorkspace(...)` to revert.
   *  May be null if the tab boot tokens are gone or malformed. */
  previousTenantUserId: string | null;
}

/** Events emitted by BridgeAuth */
export interface BridgeAuthEvents {
  'auth:login': TokenSet;
  'auth:logout': void;
  'auth:token-refreshed': TokenSet;
  'auth:token-refresh-failed': Error;
  'auth:state-change': AuthState;
  'auth:profile': Profile | null;
  'auth:error': Error;
  'auth:workspace-changed': TokenSet;
  'auth:session-stale': SessionStalePayload;
  /** The server's flag answers were read again (see `getServerFeatureFlags()`). */
  'flags:loaded': void;
}

export type BridgeAuthEventName = keyof BridgeAuthEvents;

// --- SDK auth additions ---

/** Result from signup endpoint */
export interface SignupResult {
  success: boolean;
  message?: string;
}

/** Result from magic link send */
export interface MagicLinkResult {
  expiresIn: number;
}

/** WebAuthn authentication options (PublicKeyCredentialRequestOptionsJSON) */
export interface PasskeyAuthOptions {
  [key: string]: any;
}

/** WebAuthn registration options (PublicKeyCredentialCreationOptionsJSON) */
export interface PasskeyRegistrationOptions {
  [key: string]: any;
}

/** Result from passkey registration verification */
export interface PasskeyVerificationResult {
  verified: boolean;
}

/** A Bridge 2027 email-link step finished: tokens, or the next step Bridge asks for (`workspace`, `second_step`). */
export type EmailLinkResult = { tokens: TokenSet; next?: undefined } | { tokens?: undefined; next: string };

/** What an invite link is for (Bridge 2027 `invites/preview`); it never names the invited address. */
export interface InvitePreview {
  state: 'open' | 'revoked' | 'used' | 'expired';
  workspace?: { name: string; logo?: string | null };
  /** Whether the invited address already has an account (then: sign in, then accept). */
  account?: boolean;
}
