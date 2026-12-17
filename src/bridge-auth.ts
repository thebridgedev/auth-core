import { AuthService } from './auth-service.js';
import { AuthStateManager } from './auth-state.js';
import { resolveConfig } from './config.js';
import { DirectAuthService } from './direct-auth.js';
import { EventEmitter } from './event-emitter.js';
import { FeatureFlagService } from './feature-flag-service.js';
import { createLogger } from './logger.js';
import { PlanService } from './plan-service.js';
import { ProfileService } from './profile-service.js';
import { ApiTokenService } from './api-token-service.js';
import { TeamService } from './team-service.js';
import { createRouteGuard } from './route-guard.js';
import { SsoPopupManager } from './sso-popup.js';
import { TokenManager } from './token-manager.js';
import { httpFetch } from './http.js';
import { getTenantId, decodeJwtPayload } from './token-utils.js';
import type { AuthJwtClaims } from './flags/attribute-providers.js';
import type { FlagOffReason } from './flags/evaluator.js';
import { UsageReporter, type QueueStatus } from './usage/usage-reporter.js';
import { reconcileQuotasAfterReport } from './billing/use-bridge.js';
import { openInviteLink } from './magic-link-url.js';
import type {
  AppConfig,
  AuthConfigResponse,
  AuthResult,
  AuthState,
  BridgeAuthConfig,
  EmailLinkResult,
  InvitePreview,
  BridgeAuthEventName,
  BridgeAuthEvents,
  CheckoutSession,
  CurrentUser,
  PaymentClaims,
  MagicLinkResult,
  MfaResult,
  PasskeyAuthOptions,
  PasskeyRegistrationOptions,
  PasskeyVerificationResult,
  Plan,
  PriceOfferSdk,
  Profile,
  ResolvedConfig,
  RouteGuard,
  RouteGuardConfig,
  SignupResult,
  SsoOptions,
  SsoResult,
  SubscriptionStatus,
  TenantUser,
  TokenSet,
  Workspace,
} from './types.js';

export class BridgeAuth {
  private readonly config: ResolvedConfig;
  private readonly emitter: EventEmitter;
  private readonly authService: AuthService;
  private readonly directAuth: DirectAuthService;
  private readonly tokenManager: TokenManager;
  private readonly profileService: ProfileService;
  private readonly featureFlags: FeatureFlagService;
  private readonly planService: PlanService;
  private readonly teamService: TeamService;
  private readonly apiTokenService: ApiTokenService;
  private readonly ssoPopup: SsoPopupManager;
  private readonly stateManager: AuthStateManager;
  private readonly logger: ReturnType<typeof createLogger>;
  private _usageReporter?: UsageReporter;

  constructor(config: BridgeAuthConfig) {
    this.config = resolveConfig(config);
    this.logger = createLogger(this.config.debug);
    this.emitter = new EventEmitter();

    this.authService = new AuthService(this.config, this.logger);
    this.directAuth = new DirectAuthService(this.config, this.logger);
    this.profileService = new ProfileService(this.config, this.logger);
    this.ssoPopup = new SsoPopupManager(this.config, this.logger);

    this.stateManager = new AuthStateManager(this.logger, (state) => {
      this.emitter.emit('auth:state-change', state);
    });

    this.tokenManager = new TokenManager(
      this.config.appId,
      this.config.storage,
      (rt) => this.authService.refreshToken(rt),
      this.logger,
      (tokens) => {
        if (tokens) {
          this.emitter.emit('auth:token-refreshed', tokens);
        } else {
          this.stateManager.onLogout();
          this.emitter.emit('auth:logout', undefined);
        }
      },
      (payload) => this.emitter.emit('auth:session-stale', payload),
    );

    this.featureFlags = new FeatureFlagService(
      this.config,
      () => this.tokenManager.getTokens(),
      this.logger,
      () => this.emitter.emit('flags:loaded', undefined),
    );

    this.planService = new PlanService(
      this.config,
      () => this.tokenManager.getTokens(),
      this.logger,
    );

    this.teamService = new TeamService(
      this.config,
      () => this.tokenManager.getTokens(),
      this.logger,
    );

    this.apiTokenService = new ApiTokenService(
      this.config,
      () => this.tokenManager.getTokens(),
      this.logger,
    );

    // If tokens already loaded from storage, set state to authenticated
    if (this.tokenManager.isAuthenticated()) {
      this.stateManager.onAuthenticated();
    }

    // Start auto-refresh if we have tokens
    this.tokenManager.startAutoRefresh();
  }

  // --- OAuth flow ---

  createLoginUrl(options?: { redirectUri?: string }): string {
    return this.authService.createLoginUrl(options);
  }

  async login(options?: { redirectUri?: string }): Promise<void> {
    const url = this.createLoginUrl(options);
    window.location.href = url;
  }

  /** Silently clear tokens without emitting events or redirecting. Used to wipe stale tokens before showing a login page. */
  clearSession(): void {
    this.tokenManager.clearTokens();
  }

  /**
   * Read-only accessor for SDK plumbing (Billing 2.0 `useBridge().subscription.mount(...)`
   * needs `apiBaseUrl + accessToken + appId`). Returns `accessToken: null` when
   * not authenticated; callers should handle that explicitly.
   */
  getApiContext(): { apiBaseUrl: string; appId: string; accessToken: string | null } {
    return {
      apiBaseUrl: this.config.apiBaseUrl,
      appId: this.config.appId,
      accessToken: this.tokenManager.getTokens()?.accessToken ?? null,
    };
  }

  async logout(options?: { redirectTo?: string }): Promise<void> {
    this.tokenManager.clearTokens();
    this.stateManager.onLogout();
    this.emitter.emit('auth:logout', undefined);
    window.location.href = options?.redirectTo ?? this.authService.createLogoutUrl();
  }

  async handleCallback(code: string): Promise<TokenSet> {
    const tokens = await this.authService.exchangeCode(code);
    this.tokenManager.setTokens(tokens);
    this.stateManager.onAuthenticated();
    this.emitter.emit('auth:login', tokens);
    return tokens;
  }

  /**
   * TBP-125: redeem a single-use cloud-views session ticket for SDK tokens and
   * establish an authenticated session (mirrors handleCallback's lifecycle —
   * stores tokens, transitions auth state, emits auth:login). Called by
   * cloud-views' /cli/authorize page when it receives `?cv_session=…`.
   */
  async redeemCloudViewsSession(ticket: string): Promise<TokenSet> {
    const tokens = await this.authService.exchangeCloudViewsSession(ticket);
    this.tokenManager.setTokens(tokens);
    this.stateManager.onAuthenticated();
    this.emitter.emit('auth:login', tokens);
    return tokens;
  }

  async getCodeFromToken(redirectUri?: string): Promise<string> {
    const tokens = this.tokenManager.getTokens();
    if (!tokens?.accessToken) throw new Error('Not authenticated');
    return this.authService.getCodeFromToken(tokens.accessToken, redirectUri);
  }

  // Dedup gate: if a refresh is already in flight, return the same promise
  // rather than firing a second HTTP call with the same single-use rotating
  // refresh token. Concurrent callers (WebSocket user.state_changed + a stale
  // response arriving simultaneously) coalesce into one POST /auth/token call.
  private _refreshInFlight: Promise<TokenSet | null> | null = null;

  /**
   * Mint new tokens from the current session. Concurrent calls share one
   * request.
   *
   * `fresh: true` (TBP-700) never joins a refresh that started BEFORE this
   * call: it waits for that one, then mints again (or joins a refresh that
   * started after this call). A joined refresh may have been minted before a
   * server-side change the caller needs to see — e.g. a role change published
   * while the realtime socket was being replaced — so a caller asking "what
   * is the server's state NOW" cannot use its answer.
   */
  async refreshTokens(options?: { fresh?: boolean }): Promise<TokenSet | null> {
    if (this._refreshInFlight && options?.fresh) {
      await this._refreshInFlight.catch(() => null);
      return this.refreshTokens();
    }
    if (this._refreshInFlight) return this._refreshInFlight;
    this._refreshInFlight = this._doRefresh().finally(() => {
      this._refreshInFlight = null;
    });
    return this._refreshInFlight;
  }

  private async _doRefresh(): Promise<TokenSet | null> {
    const tokens = this.tokenManager.getTokens();
    if (!tokens?.refreshToken) return null;
    const newTokens = await this.authService.refreshToken(tokens.refreshToken);
    if (newTokens) this.tokenManager.setTokens(newTokens);
    return newTokens ?? null;
  }

  // --- Direct auth (SDK mode) ---

  async getAuthConfig(email: string): Promise<AuthConfigResponse> {
    return this.directAuth.getCredentialsConfig(email);
  }

  async authenticate(email: string, password: string): Promise<AuthResult> {
    const result = await this.directAuth.authenticate(email, password);
    this.stateManager.onCredentialsValidated(
      result.session,
      result.expires,
      result.mfaState,
      result.tenantUsers,
    );

    // Auto-select tenant if only one and MFA is not pending
    const mfaReady = result.mfaState === 'COMPLETED' || result.mfaState === 'DISABLED';
    if (mfaReady && result.tenantUsers.length === 1) {
      await this.finishSingleTenantSignIn(result.session, result.tenantUsers[0].id);
    }

    return result;
  }

  /**
   * The token exchange that ends a single-tenant sign-in (password, magic
   * link, passkey, and the MFA steps). If it fails, the sign-in is over: the
   * state goes back to `unauthenticated` before the error propagates.
   *
   * TBP-669 — the exchange used to leave the state at `credentials-validated`
   * when it threw. Nothing moves on from there, so a sign-in form keyed on the
   * state kept showing "Signing in…" forever and never rendered the error. On
   * stage, a magic-link sign-in from an origin missing from the app's allowed
   * origins did exactly that: the link was accepted, `token/direct` answered
   * 403 "Origin not allowed", and the form hung.
   */
  private async finishSingleTenantSignIn(session: string, tenantUserId: string): Promise<void> {
    let tokens: TokenSet;
    try {
      tokens = await this.directAuth.selectTenant(session, tenantUserId);
    } catch (err) {
      this.stateManager.reset();
      throw err;
    }
    this.tokenManager.setTokens(tokens);
    this.stateManager.onAuthenticated();
    this.emitter.emit('auth:login', tokens);
  }

  async verifyMfa(code: string): Promise<MfaResult> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call authenticate() first.');
    const result = await this.directAuth.commitMfaCode(code, session);
    this.stateManager.onMfaStateChanged(result.session, result.expires, result.mfaState);

    // Auto-select tenant if only one and MFA is done
    const mfaDone = result.mfaState === 'COMPLETED' || result.mfaState === 'DISABLED';
    const tenantUsers = this.stateManager.getTenantUsers();
    if (mfaDone && tenantUsers.length === 1) {
      await this.finishSingleTenantSignIn(result.session, tenantUsers[0].id);
    }

    return result;
  }

  async resendMfaCode(): Promise<MfaResult> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call authenticate() first.');
    const result = await this.directAuth.resendMfaCode(session);
    this.stateManager.onMfaStateChanged(result.session, result.expires, result.mfaState);
    return result;
  }

  async setupMfa(phoneNumber: string): Promise<MfaResult> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call authenticate() first.');
    const result = await this.directAuth.startMfaUserSetup(phoneNumber, session);
    this.stateManager.onMfaStateChanged(result.session, result.expires, result.mfaState);
    return result;
  }

  async confirmMfaSetup(code: string): Promise<MfaResult> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call authenticate() first.');
    const result = await this.directAuth.finishMfaUserSetup(code, session);
    // Session is advanced to MFA=COMPLETED on the server, but we intentionally
    // do NOT transition UI state here — the MfaSetup component needs to stay
    // mounted to display the backup code. Call completeMfaSetup() after the
    // user acknowledges the backup code to finalize auth.
    this.stateManager.updateSession(result.session, result.expires);
    return result;
  }

  /**
   * Finalize MFA setup after the user has seen and saved their backup code.
   * Transitions from mfa-setup-required → tenant-selection (multi-tenant) or
   * straight through to authenticated (single-tenant auto-select).
   */
  async completeMfaSetup(): Promise<void> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call confirmMfaSetup() first.');
    const tenantUsers = this.stateManager.getTenantUsers();
    if (tenantUsers.length === 1) {
      await this.finishSingleTenantSignIn(session, tenantUsers[0].id);
    } else {
      // Multi-tenant: mark MFA as complete so LoginForm renders TenantSelector
      const expires = this.stateManager.getSessionExpires() ?? 0;
      this.stateManager.onMfaStateChanged(session, expires, 'COMPLETED');
    }
  }

  async resetMfa(backupCode: string): Promise<MfaResult> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session. Call authenticate() first.');
    const result = await this.directAuth.resetUserMfaSetup(backupCode, session);
    this.stateManager.onMfaStateChanged(result.session, result.expires, result.mfaState);
    return result;
  }

  /** Returns the list of workspaces (tenants) the user has access to during login, or fetches from API post-login. */
  async getWorkspaces(): Promise<Workspace[]> {
    // During login flow, tenantUsers are available in state
    const stateTenants = this.stateManager.getTenantUsers();
    if (stateTenants.length > 0) {
      return stateTenants;
    }
    // Post-login: fetch from API using the access token
    const tokens = this.tokenManager.getTokens();
    if (!tokens?.accessToken) return [];
    return this.directAuth.listWorkspaces(tokens.accessToken);
  }

  /** tenantUserId of the workspace this tab booted in. Use to revert after a cross-tab race
   *  (e.g. inside a session-stale handler: `await bridge.switchWorkspace(bridge.getBootTenantUserId()!)`). */
  getBootTenantUserId(): string | null {
    return this.tokenManager.getBootTenantUserId();
  }

  /** Switch to a different workspace. Issues new tokens scoped to the target tenant. */
  async switchWorkspace(targetTenantUserId: string): Promise<TokenSet> {
    const tokens = this.tokenManager.getTokens();
    if (!tokens?.accessToken) throw new Error('Not authenticated.');
    const newTokens = await this.directAuth.switchWorkspace(tokens.accessToken, targetTenantUserId, tokens.refreshToken);
    this.tokenManager.setTokens(newTokens);
    this.emitter.emit('auth:workspace-changed', newTokens);
    // Ensure profile store reflects the new workspace before callers proceed
    await this.getProfile();
    return newTokens;
  }

  async selectTenant(tenantUserId: string): Promise<TokenSet> {
    const session = this.stateManager.getSession();
    if (!session) throw new Error('No active session.');
    const tokens = await this.directAuth.selectTenant(session, tenantUserId);
    this.tokenManager.setTokens(tokens);
    this.stateManager.onAuthenticated();
    this.emitter.emit('auth:login', tokens);
    return tokens;
  }

  // --- Bridge 2027 email links: finishing a sign-up, accepting an invite ---

  private signedIn(tokens: TokenSet): void {
    this.tokenManager.setTokens(tokens);
    this.stateManager.onAuthenticated();
    this.emitter.emit('auth:login', tokens);
  }

  /** Finish a sign-up from its email link (`#bridge=verify-email`) with the chosen password; signs in. */
  async finishSignUp(token: string, password: string): Promise<EmailLinkResult> {
    const result = await this.directAuth.finishSignUp(token, password);
    if (result.tokens) this.signedIn(result.tokens);
    return result;
  }

  /** What an invite link is for: its workspace, and whether the invited address has an account. */
  previewInvite(token: string): Promise<InvitePreview> {
    return this.directAuth.previewInvite(token);
  }

  /**
   * Accept an invite. Signed in: joins and moves to that workspace. Not signed in: makes the
   * account with `details` (password, names) and signs in to that workspace.
   */
  async acceptInvite(token: string, details?: { password: string; firstName?: string; lastName?: string }): Promise<EmailLinkResult> {
    const current = this.tokenManager.getTokens();
    if (current?.accessToken) {
      const joined = await this.directAuth.acceptInviteSignedIn(token, current.accessToken);
      const target = (await this.directAuth.listWorkspaces(current.accessToken)).find((w) => w.tenant?.id === joined.workspace.id);
      const tokens = await this.switchWorkspace(target?.id ?? joined.member.id);
      return { tokens };
    }
    if (!details) throw new Error('Accepting an invite without an account needs a password.');
    const result = await this.directAuth.acceptInviteAsNew(token, details);
    if (result.tokens) this.signedIn(result.tokens);
    return result;
  }

  // --- Signup ---

  async signup(
    email: string,
    firstName: string,
    lastName: string,
    options?: { plan?: string; currency?: string; recurrenceInterval?: string },
  ): Promise<SignupResult> {
    return this.directAuth.signup(email, firstName, lastName, options);
  }

  /**
   * TBP-36 — hosted signup URL, mirroring {@link createLoginUrl}.
   */
  createSignupUrl(options: {
    redirectUri?: string;
    signupPlan?: string;
    signupCurrency?: string;
    signupRecurrenceInterval?: string;
  } = {}): string {
    return this.authService.createSignupUrl(options);
  }

  // --- Magic link ---

  /**
   * Sends a magic-link email. By default the link returns to the current page,
   * which is where the SDK login component redeems it (TBP-682); pass
   * `successUrl` to send it elsewhere. The URL must be one of the app's allowed
   * origins.
   */
  async sendMagicLink(email: string, options?: { successUrl?: string }): Promise<MagicLinkResult> {
    return this.directAuth.sendMagicLink(email, options);
  }

  async authenticateWithMagicLinkToken(token: string): Promise<AuthResult> {
    const result = await this.directAuth.authenticateWithMagicLinkToken(token);
    this.stateManager.onCredentialsValidated(
      result.session,
      result.expires,
      result.mfaState,
      result.tenantUsers,
    );

    const mfaReady = result.mfaState === 'COMPLETED' || result.mfaState === 'DISABLED';
    if (mfaReady && result.tenantUsers.length === 1) {
      await this.finishSingleTenantSignIn(result.session, result.tenantUsers[0].id);
    }

    return result;
  }

  // --- Password reset ---

  async sendResetPasswordLink(email: string): Promise<void> {
    return this.directAuth.sendResetPasswordLink(email);
  }

  async updatePassword(token: string, password: string): Promise<void> {
    return this.directAuth.updatePassword(token, password);
  }

  // --- Passkeys: authentication ---

  async getPasskeyAuthOptions(): Promise<PasskeyAuthOptions> {
    return this.directAuth.passkeysAuthenticationOptions();
  }

  async authenticateWithPasskey(response: any): Promise<AuthResult> {
    const result = await this.directAuth.passkeysAuthenticate(response);
    this.stateManager.onCredentialsValidated(
      result.session,
      result.expires,
      result.mfaState,
      result.tenantUsers,
    );

    // Auto-select tenant if only one and MFA is not pending
    const mfaReady = result.mfaState === 'COMPLETED' || result.mfaState === 'DISABLED';
    if (mfaReady && result.tenantUsers.length === 1) {
      await this.finishSingleTenantSignIn(result.session, result.tenantUsers[0].id);
    }

    return result;
  }

  // --- Passkeys: setup ---

  async requestPasskeySetupLink(email: string): Promise<{ success: boolean }> {
    return this.directAuth.requestPasskeySetupLink(email);
  }

  async getPasskeyRegistrationOptions(token: string): Promise<PasskeyRegistrationOptions> {
    return this.directAuth.getPasskeyRegistrationOptions(token);
  }

  async verifyPasskeyRegistration(credential: any, token: string): Promise<PasskeyVerificationResult> {
    return this.directAuth.verifyPasskeyRegistration(credential, token);
  }

  // --- SSO ---

  async startSsoLogin(provider: string, opts?: SsoOptions): Promise<SsoResult> {
    return this.ssoPopup.startSsoLogin(provider, opts);
  }

  // --- Profile ---

  /** One workspace-list read per access token; undefined when it can't be read. */
  private workspaceCount: { accessToken: string; many: Promise<boolean | undefined> } | null = null;

  private hasManyWorkspaces(accessToken: string): Promise<boolean | undefined> {
    if (this.workspaceCount?.accessToken !== accessToken) {
      // The profile never waits long on it: no answer in 5 s leaves it unknown.
      const read = Promise.resolve()
        .then(() => this.directAuth.listWorkspaces(accessToken))
        .then((list) => (Array.isArray(list) ? list.length > 1 : undefined))
        .catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 5000); });
      const many = Promise.race([read, late]).finally(() => clearTimeout(timer));
      this.workspaceCount = { accessToken, many };
    }
    return this.workspaceCount.many;
  }

  async getProfile(): Promise<Profile | null> {
    const tokens = this.tokenManager.getTokens();
    if (!tokens?.idToken) return null;
    let profile = await this.profileService.verifyAndDecode(tokens.idToken);
    // TBP-918: Bridge 2027's ID token names no workspace; the access token's `tid` does.
    if (profile && !profile.tenant) {
      const tid = getTenantId(tokens.accessToken);
      if (tid) profile = { ...profile, tenant: { id: tid, name: '' } };
    }
    // Bridge 2027's ID token has no `multi_tenant` either: the workspace list says it.
    if (profile && profile.multiTenantAccess === undefined) {
      const many = await this.hasManyWorkspaces(tokens.accessToken);
      if (many !== undefined) profile = { ...profile, multiTenantAccess: many };
    }
    this.emitter.emit('auth:profile', profile);
    return profile;
  }

  /**
   * Synchronously read identity (id/email/role/tenantId/plan) from the current
   * access-token claims. Returns `null` when not authenticated. This is the
   * only client-side source of the RBAC `role` and tenant `plan` — neither is
   * carried by {@link Profile}/{@link getProfile} (which decode the idToken).
   *
   * Claims are decoded, not signature-verified — the token is server-signed and
   * validated on every API call, so this is safe for display/UI gating, but
   * authorization decisions stay server-enforced. Framework SDKs use this as
   * the static fallback when the live `session.snapshot` channel is not active.
   */
  getCurrentUser(): CurrentUser | null {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) return null;
    const claims = decodeJwtPayload(token) as AuthJwtClaims | null;
    if (!claims || typeof claims.sub !== 'string') return null;
    // TBP-918: Bridge 2027 names the Member `mid` (today's `sub`).
    const mid = (claims as { mid?: unknown }).mid;
    return {
      id: typeof mid === 'string' ? mid : claims.sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      role: typeof claims.role === 'string' ? claims.role : undefined,
      tenantId: typeof claims.tid === 'string' ? claims.tid : undefined,
      plan: typeof claims.plan === 'string' ? claims.plan : undefined,
    };
  }

  /**
   * TBP-367 — synchronously read the payment/subscription claims (`plan`,
   * `trial`, `shouldSelectPlan`, `shouldSetupPayments`, `paymentsAutoRedirect`)
   * from the current access token. Returns `null` when not authenticated.
   *
   * Zero network: this is the instant sibling of {@link getSubscriptionStatus}
   * for UI gating (paywall triggers, plan badges, trial banners). Claims are
   * decoded, not signature-verified — billing enforcement stays server-side.
   * Fields minted after the token was issued are `undefined`; call
   * {@link getSubscriptionStatus} (or {@link refreshTokens} first) when a
   * definitive answer is required.
   */
  getPaymentClaims(): PaymentClaims | null {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) return null;
    const claims = decodeJwtPayload(token) as (AuthJwtClaims & {
      trial?: unknown;
      shouldSelectPlan?: unknown;
      shouldSetupPayments?: unknown;
      paymentsAutoRedirect?: unknown;
    }) | null;
    if (!claims) return null;
    return {
      plan: typeof claims.plan === 'string' ? claims.plan : undefined,
      trial: typeof claims.trial === 'boolean' ? claims.trial : undefined,
      shouldSelectPlan: typeof claims.shouldSelectPlan === 'boolean' ? claims.shouldSelectPlan : undefined,
      shouldSetupPayments: typeof claims.shouldSetupPayments === 'boolean' ? claims.shouldSetupPayments : undefined,
      paymentsAutoRedirect: typeof claims.paymentsAutoRedirect === 'boolean' ? claims.paymentsAutoRedirect : undefined,
    };
  }

  // --- Feature flags ---

  async isFeatureEnabled(flag: string, opts?: { forceLive?: boolean }): Promise<boolean> {
    return this.featureFlags.isEnabled(flag, opts?.forceLive);
  }

  async loadFeatureFlags(): Promise<Record<string, boolean>> {
    return this.featureFlags.loadAll();
  }

  /**
   * Invalidate the route-guard flag cache (TBP-575). Framework SDKs call this
   * when a realtime flag change arrives so the next route evaluation reflects
   * it instead of serving a verdict up to 5 minutes stale.
   */
  invalidateFeatureFlagCache(): void {
    this.featureFlags.invalidate();
  }

  /**
   * The server's flag verdicts for the signed-in person on Bridge 2027, from the
   * last `loadFeatureFlags()` / `isFeatureEnabled()` read; null on today's
   * bridge-api, when signed out, or when they were read for another token.
   * Bridge 2027's tokens carry no plan, so a framework SDK serves these instead
   * of evaluating plan rules against the token's claims. `flags:loaded` fires
   * after every read.
   */
  getServerFeatureFlags(): Record<string, { enabled: boolean; reason?: FlagOffReason; feature?: string }> | null {
    return this.featureFlags.getServerVerdicts();
  }

  // --- App config ---

  async getAppConfig(): Promise<AppConfig> {
    const url = `${this.config.apiBaseUrl}/account/auth/app-config`;
    return httpFetch<AppConfig>(url, {
      method: 'GET',
      headers: { 'x-app-id': this.config.appId },
    }, this.logger);
  }

  // --- Plans & Subscription ---

  async redirectToPlanSelection(): Promise<void> {
    return this.planService.redirectToPlanSelection();
  }

  async setSecurityCookie(): Promise<void> {
    return this.planService.setSecurityCookie();
  }

  async getSubscriptionStatus(): Promise<SubscriptionStatus> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');

    // If returning from Stripe Checkout (success_url includes ?session_id=),
    // trigger a server-side sync that sets billing IDs + plan from the
    // completed checkout session. This ensures the subsequent status fetch
    // returns shouldSelectPlan: false. Works in all environments, including
    // local dev where Stripe webhooks are not forwarded.
    // Check both URL params (direct return) and sessionStorage (in case a
    // framework redirect already stripped the param from the URL).
    if (typeof window !== 'undefined') {
      const pageUrl = new URL(window.location.href);
      let sessionId = pageUrl.searchParams.get('session_id');
      if (sessionId) {
        pageUrl.searchParams.delete('session_id');
        history.replaceState({}, '', pageUrl.toString());
      } else if (typeof sessionStorage !== 'undefined') {
        sessionId = sessionStorage.getItem('bridge_checkout_session_id');
      }
      if (sessionId) {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('bridge_checkout_session_id');
        }
        const syncUrl = `${this.config.apiBaseUrl}/account/stripe/checkoutSession/${sessionId}/metadata`;
        await httpFetch(syncUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
          onTokenStale: this._onTokenStale(),
        }, this.logger).catch(() => {});
      }
    }

    const url = `${this.config.apiBaseUrl}/account/subscription/status`;
    return httpFetch<SubscriptionStatus>(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
  }

  async getPlans(): Promise<Plan[]> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');
    const url = `${this.config.apiBaseUrl}/account/subscription/plans`;
    return httpFetch<Plan[]>(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
  }

  async selectFreePlan(planKey: string): Promise<void> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');
    const url = `${this.config.apiBaseUrl}/account/subscription/select`;
    await httpFetch<void>(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      body: { planKey },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
  }

  async startCheckout(planKey: string, priceOffer: PriceOfferSdk, options: { successUrl: string; cancelUrl: string }): Promise<CheckoutSession> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');
    const url = `${this.config.apiBaseUrl}/account/subscription/checkout`;
    // Stripe requires absolute URLs for success_url / cancel_url. Callers often pass
    // relative paths (e.g. "/plan"); resolve them against the current browser origin.
    const origin = typeof window !== 'undefined' ? window.location.origin : undefined;
    const toAbsolute = (u: string): string => {
      if (!origin) return u;
      try { return new URL(u, origin).toString(); } catch { return u; }
    };
    const successUrl = toAbsolute(options.successUrl);
    const cancelUrl = toAbsolute(options.cancelUrl);
    return httpFetch<CheckoutSession>(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      body: { planKey, priceOffer, successUrl, cancelUrl },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
  }

  async changePlan(planKey: string, priceOffer: PriceOfferSdk): Promise<void> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');
    const url = `${this.config.apiBaseUrl}/account/subscription/change`;
    await httpFetch<void>(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      body: { planKey, priceOffer },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
  }

  /**
   * TBP-369: Framework-agnostic Stripe Checkout confirmation. Verifies a completed
   * Checkout session with bridge-api (the server calls Stripe directly), then refreshes
   * tokens so the new JWT reflects the updated plan (e.g. `shouldSelectPlan: false`).
   *
   * Extracted from bridge-svelte's BridgeBootstrap so every plugin port can reuse it
   * instead of re-implementing the same HTTP + token-refresh logic. Throws on a non-OK
   * response or network error — the caller owns the redirect / error UX.
   *
   * Note: this endpoint takes no auth header (the session id is the proof) and lives
   * under `/v1/account/...`, unlike the `/account/...` subscription endpoints — so it
   * uses raw `fetch` rather than the authenticated `httpFetch` helper, which also lets
   * callers forward an SSR-aware `customFetch` (e.g. SvelteKit's `fetch`).
   *
   * @param sessionId   Stripe Checkout session id (from the success_url's `?session_id=`).
   * @param customFetch Optional fetch to forward (e.g. SvelteKit's load-function `fetch`).
   */
  async confirmStripeCheckout(sessionId: string, customFetch?: typeof fetch): Promise<void> {
    const url = `${this.config.apiBaseUrl}/v1/account/stripe/confirm-checkout`;
    const res = await (customFetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, appId: this.config.appId }),
    });
    if (!res.ok) {
      throw new Error(`confirm-checkout failed: ${res.status}`);
    }
    await this.refreshTokens();
  }

  /**
   * TBP-369: Decide whether the current tenant should be redirected to the plan-selection
   * paywall. Returns true only when authenticated AND the tenant requires plan selection
   * (`shouldSelectPlan === true`) AND the app has not opted out of the native gate
   * (`paymentsAutoRedirect !== false`).
   *
   * TBP-368: the decision is JWT-claim-driven — `shouldSelectPlan` and
   * `paymentsAutoRedirect` are read straight off the access token (zero network on the
   * hot bootstrap path). Only tokens minted before those claims existed fall back to the
   * `getSubscriptionStatus()` REST call.
   *
   * The caller owns the actual redirect and any route/config checks (paywallRoute, current
   * path) — this method only encapsulates the framework-agnostic decision so every plugin
   * port shares one source of truth for the paywall trigger.
   */
  async shouldRedirectToPaywall(): Promise<boolean> {
    if (!this.isAuthenticated()) return false;

    const claims = this.getPaymentClaims();
    if (typeof claims?.shouldSelectPlan === 'boolean') {
      return claims.shouldSelectPlan === true && claims.paymentsAutoRedirect !== false;
    }

    // Legacy token without the claim — fall back to the status endpoint.
    const status = await this.getSubscriptionStatus();
    return status?.shouldSelectPlan === true && status?.paymentsAutoRedirect !== false;
  }

  /**
   * Fetch a one-time Stripe billing-portal URL for the current workspace, where the
   * user can update payment details, change plan, or cancel. Redirect the browser to
   * the returned URL. The session is short-lived, so call this at click time rather
   * than caching the result. (TBP-471)
   */
  async getBillingPortalUrl(): Promise<string> {
    const token = this.tokenManager.getTokens()?.accessToken;
    if (!token) throw new Error('Not authenticated');
    const url = `${this.config.apiBaseUrl}/account/subscription/portal`;
    const { portalUrl } = await httpFetch<{ portalUrl: string }>(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'x-app-id': this.config.appId },
      onTokenStale: this._onTokenStale(),
    }, this.logger);
    return portalUrl;
  }

  /**
   * Whether the current user may manage billing (change plan, update payment,
   * open the portal). v1 policy: the workspace owner only. The `OWNER` role key
   * is immutable server-side, so it is the one stable signal even though role
   * display names are customizable. Follow-up (TBP-477): switch to a
   * `BILLING_MANAGE` privilege the owner holds by default and can delegate.
   * Centralized here so every SDK's billing components share one policy.
   */
  canManageBilling(): boolean {
    return this.getCurrentUser()?.role === 'OWNER';
  }

  // --- Team management ---

  get team(): TeamService {
    return this.teamService;
  }

  /**
   * TBP-762 — the handler to pass as `onTokenStale` to a billing or quota
   * read made outside this class (`fetchBillingState`, `subscription.mount`,
   * `quota.configure`): on `401 TOKEN_VERSION_STALE` it mints a fresh token
   * and the read is retried once, instead of failing until a reload.
   */
  tokenStaleHandler(): () => Promise<string | null> {
    return this._onTokenStale();
  }

  // Returns the onTokenStale callback for authenticated httpFetch calls.
  // When a REST 401 TOKEN_VERSION_STALE is detected, httpFetch calls this to
  // get a fresh token and retry once. `fresh: true` (TBP-747): the server has
  // just said our tokenVersion is behind, so a refresh already in flight
  // (per-connect reconcile, WebSocket user.state_changed) may have been
  // minted before the bump — retrying with it fails again. `fresh` waits for
  // it and mints a new one, or joins a refresh that started after this call.
  private _onTokenStale(): () => Promise<string | null> {
    return async () => {
      const t = await this.refreshTokens({ fresh: true });
      return t?.accessToken ?? null;
    };
  }

  // --- API token management ---

  get apiTokens(): ApiTokenService {
    return this.apiTokenService;
  }

  // --- Usage reporting (Billing 2.0 US-10 / TBP-262) ---

  /**
   * `bridge.usage.report(metric, value?, idempotencyKey?)` — fire-and-forget
   * usage event emitter for counters. `bridge.usage.set(metric, value)`
   * (TBP-699) records a gauge's current absolute value and resolves once
   * stored. Events are batched (default 10 events / 1s) and
   * POSTed to `${apiBaseUrl}/usage/ingest` with the current access token.
   *
   * Events are persisted via a `DurableStorage` layer (IndexedDB in browser,
   * JSONL on disk in Node) so a process crash or page navigation cannot lose
   * events accepted into `report()`. On next init the reporter hydrates and
   * replays unsent events with their original idempotency keys.
   *
   * `getQueueStatus()` returns the current queue depth, retry count, and
   * last-flush observability for dev-facing monitoring.
   *
   * Lazily constructs the underlying `UsageReporter` on first access so apps
   * that never call `bridge.usage.report(...)` pay no cost.
   */
  get usage(): {
    report: (metric: string, value?: number, idempotencyKey?: string) => void;
    /** TBP-699 — set a gauge's current absolute value (see UsageReporter.set). */
    set: (metric: string, value: number) => Promise<void>;
    getQueueStatus: () => Promise<QueueStatus>;
  } {
    if (!this._usageReporter) {
      this._usageReporter = new UsageReporter({
        apiBaseUrl: this.config.apiBaseUrl,
        getAccessToken: () => this.tokenManager.getTokens()?.accessToken ?? null,
        logger: this.logger,
        // TBP-700 — the page that reported must see its own usage even when
        // the live push for it is lost.
        onAccepted: reconcileQuotasAfterReport,
      });
    }
    const reporter = this._usageReporter;
    return {
      report: (metric: string, value: number = 1, idempotencyKey?: string) =>
        reporter.report(metric, value, idempotencyKey),
      set: (metric: string, value: number) => reporter.set(metric, value),
      getQueueStatus: () => reporter.getQueueStatus(),
    };
  }

  // --- Email links ---

  /**
   * When the page was opened with Bridge 2027's invite link, hands it to Bridge's hosted
   * page for this app, which accepts it. Answers whether the browser is on its way there.
   */
  openInviteLink(): Promise<boolean> {
    return openInviteLink(this.config.apiBaseUrl, this.config.appId);
  }

  // --- Route guard ---

  createRouteGuard(config: RouteGuardConfig): RouteGuard {
    return createRouteGuard(
      config,
      this.config,
      () => this.tokenManager.isAuthenticated(),
      (opts) => this.createLoginUrl(opts),
      this.featureFlags,
      this.logger,
    );
  }

  // --- Token access + state ---

  getTokens(): TokenSet | null {
    return this.tokenManager.getTokens();
  }

  isAuthenticated(): boolean {
    return this.tokenManager.isAuthenticated();
  }

  getAuthState(): AuthState {
    return this.stateManager.getState();
  }

  getTenantUsers() {
    return this.stateManager.getTenantUsers();
  }

  // --- Debug ---

  get debugEnabled(): boolean {
    return this.config.debug;
  }

  // --- Events ---

  on<E extends BridgeAuthEventName>(event: E, handler: (data: BridgeAuthEvents[E]) => void): () => void {
    return this.emitter.on(event, handler);
  }

  // --- Lifecycle ---

  destroy(): void {
    this.tokenManager.destroy();
    this.ssoPopup.close();
    this.emitter.removeAllListeners();
    this._usageReporter?.shutdown();
  }
}
