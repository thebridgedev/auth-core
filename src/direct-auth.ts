import { httpFetch } from './http.js';
import { pkceVerifier, startPkce, type PkceFlow } from './pkce.js';
import { sharedDiscovery } from './bridge-discovery.js';
import type { Logger } from './logger.js';
import type {
  AuthConfigResponse,
  AuthResult,
  MagicLinkResult,
  MfaResult,
  PasskeyAuthOptions,
  PasskeyRegistrationOptions,
  PasskeyVerificationResult,
  EmailLinkResult,
  InvitePreview,
  ResolvedConfig,
  SignupResult,
  TokenSet,
  Workspace,
} from './types.js';

/**
 * The current page without query or fragment, or undefined outside a browser
 * (a server-side caller has no page to return to, so Bridge falls back to the
 * hosted magic-link route).
 */
function currentPageUrl(): string | undefined {
  const loc = typeof globalThis !== 'undefined'
    ? (globalThis as { location?: { origin?: string; pathname?: string } }).location
    : undefined;
  if (!loc?.origin || typeof loc.pathname !== 'string') return undefined;
  return `${loc.origin}${loc.pathname}`;
}

interface DirectTokenResponse {
  access_token: string;
  refresh_token: string;
  id_token: string;
  token_type: string;
  expires_in: number;
  user_profile?: Record<string, unknown>;
}

export class DirectAuthService {
  // Captured from the most recent options call and re-attached on the matching
  // verify call — SDK mode has no cookie to carry the WebAuthn challenge, and
  // @simplewebauthn/browser's start*() calls don't forward unrelated fields
  // from the options object they're given, so this has to be threaded manually.
  private _authChallengeToken: string | undefined;
  private _registrationChallengeToken: string | undefined;

  constructor(
    private readonly config: ResolvedConfig,
    private readonly logger: Logger,
  ) {}

  async getCredentialsConfig(email: string): Promise<AuthConfigResponse> {
    const url = `${this.config.authBaseUrl}/credentialsConfig`;
    return httpFetch<AuthConfigResponse>(url, {
      method: 'POST',
      body: { username: email, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async authenticate(email: string, password: string): Promise<AuthResult> {
    const url = `${this.config.authBaseUrl}/authenticate`;
    return httpFetch<AuthResult>(url, {
      method: 'POST',
      body: { username: email, password, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async commitMfaCode(mfaCode: string, session: string): Promise<MfaResult> {
    const url = `${this.config.authBaseUrl}/commitMfaCode`;
    return httpFetch<MfaResult>(url, {
      method: 'POST',
      body: { mfaCode, session, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async resendMfaCode(session: string): Promise<MfaResult> {
    const url = `${this.config.authBaseUrl}/resendMfaCode`;
    return httpFetch<MfaResult>(url, {
      method: 'POST',
      body: { session, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async startMfaUserSetup(phoneNumber: string, session: string): Promise<MfaResult> {
    const url = `${this.config.authBaseUrl}/startMfaUserSetup`;
    return httpFetch<MfaResult>(url, {
      method: 'POST',
      body: { phoneNumber, session, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async finishMfaUserSetup(mfaCode: string, session: string): Promise<MfaResult> {
    const url = `${this.config.authBaseUrl}/finishMfaUserSetup`;
    return httpFetch<MfaResult>(url, {
      method: 'POST',
      body: { mfaCode, session, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async resetUserMfaSetup(backupCode: string, session: string): Promise<MfaResult> {
    const url = `${this.config.authBaseUrl}/resetUserMfaSetup`;
    return httpFetch<MfaResult>(url, {
      method: 'POST',
      body: { backupCode, session, mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  async selectTenant(session: string, tenantUserId: string): Promise<TokenSet> {
    const url = `${this.config.authBaseUrl}/token/direct`;
    const data = await httpFetch<DirectTokenResponse>(url, {
      method: 'POST',
      body: {
        session,
        tenantUserId,
        appId: this.config.appId,
        scope: 'openid profile email onboarding tenant',
        mode: 'sdk',
      },
    }, this.logger);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
    };
  }

  // --- Workspace listing & switching ---

  async listWorkspaces(accessToken: string): Promise<Workspace[]> {
    const url = `${this.config.authBaseUrl}/token/workspace-list`;
    return httpFetch<Workspace[]>(url, {
      method: 'POST',
      body: { accessToken },
    }, this.logger);
  }

  /**
   * TBP-918 — Bridge 2027 switches workspace on the session's refresh token, so
   * it is sent too when known; today's bridge-api ignores it.
   */
  async switchWorkspace(accessToken: string, targetTenantUserId: string, refreshToken?: string): Promise<TokenSet> {
    const url = `${this.config.authBaseUrl}/token/workspace-switch`;
    const data = await httpFetch<DirectTokenResponse>(url, {
      method: 'POST',
      body: { accessToken, targetTenantUserId, client_id: this.config.appId, ...(refreshToken ? { refresh_token: refreshToken } : {}) },
    }, this.logger);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
    };
  }

  // --- Signup ---

  async signup(
    email: string,
    firstName: string,
    lastName: string,
    options?: { plan?: string; currency?: string; recurrenceInterval?: string },
  ): Promise<SignupResult> {
    const url = `${this.config.authBaseUrl}/signup`;
    return httpFetch<SignupResult>(url, {
      method: 'POST',
      body: {
        email,
        firstName,
        lastName,
        appId: this.config.appId,
        mode: 'sdk',
        // Bridge 2027 binds the sign-up to this device: the email's link is finished here (S256).
        ...this.challenge('signup'),
        // TBP-36 — plan-specific signup links apply the plan at tenant creation.
        ...(options?.plan ? { plan: options.plan } : {}),
        ...(options?.currency ? { currency: options.currency } : {}),
        ...(options?.recurrenceInterval ? { recurrenceInterval: options.recurrenceInterval } : {}),
      },
    }, this.logger);
  }

  // --- Bridge 2027 email-link steps (public /v2 routes; /legacy has none) ---

  /** Bridge 2027's own routes for this app, from its discovery document. */
  private async v2(): Promise<{ app: string; root: string }> {
    const tokenEndpoint = (await sharedDiscovery.get(this.config.apiBaseUrl, this.config.appId))?.token_endpoint;
    const at = tokenEndpoint?.indexOf('/v2/') ?? -1;
    if (!tokenEndpoint || at < 0) throw new Error('Bridge names no Bridge 2027 routes for this app, so this email link cannot be finished here.');
    return { app: tokenEndpoint.replace(/\/token$/, ''), root: tokenEndpoint.slice(0, at) };
  }

  /** Trade a Bridge 2027 code for tokens, with the verifier of the flow that asked for it. */
  private async tradeCode(code: string, flow: 'signup' | 'invite'): Promise<TokenSet> {
    const data = await httpFetch<DirectTokenResponse>(`${this.config.authBaseUrl}/token/code/${this.config.appId}`, {
      method: 'POST',
      body: { code, ...this.verifier(flow, true) },
    }, this.logger);
    return { accessToken: data.access_token, refreshToken: data.refresh_token, idToken: data.id_token };
  }

  /**
   * The sign-up email's link (`#bridge=verify-email&token=…`), finished on the device that
   * signed up, with the password chosen there. Tokens, or the next step Bridge asks for.
   */
  async finishSignUp(token: string, password: string): Promise<EmailLinkResult> {
    const { app } = await this.v2();
    const answer = await httpFetch<{ code?: string; next?: string }>(`${app}/sign-up/verify`, {
      method: 'POST',
      body: { token, password, ...this.verifier('signup') },
    }, this.logger);
    if (answer?.code) return { tokens: await this.tradeCode(answer.code, 'signup') };
    return { next: answer?.next ?? 'unknown' };
  }

  /** What an invite link is for, before anything is accepted. */
  async previewInvite(token: string): Promise<InvitePreview> {
    const { app } = await this.v2();
    return httpFetch<InvitePreview>(`${app}/invites/preview`, { method: 'POST', body: { token } }, this.logger);
  }

  /** A new person accepts an invite: their account is made and they are signed in to that workspace. */
  async acceptInviteAsNew(token: string, details: { password: string; firstName?: string; lastName?: string }): Promise<EmailLinkResult> {
    const { app } = await this.v2();
    const answer = await httpFetch<{ code?: string; next?: string }>(`${app}/sign-up`, {
      method: 'POST',
      body: {
        invite: token,
        password: details.password,
        ...(details.firstName ? { firstName: details.firstName } : {}),
        ...(details.lastName ? { lastName: details.lastName } : {}),
        ...this.challenge('invite'),
      },
    }, this.logger);
    if (answer?.code) return { tokens: await this.tradeCode(answer.code, 'invite') };
    return { next: answer?.next ?? 'unknown' };
  }

  /** Someone already signed in accepts an invite to another workspace. */
  async acceptInviteSignedIn(token: string, accessToken: string): Promise<{ workspace: { id: string; name: string }; member: { id: string; role: string } }> {
    const { root } = await this.v2();
    return httpFetch(`${root}/v2/identity-access/invites/accept`, {
      method: 'POST',
      body: { token },
      headers: { Authorization: `Bearer ${accessToken}` },
    }, this.logger);
  }

  // --- Magic link ---

  /**
   * TBP-682: the emailed link has to come back to the page that redeems it.
   * `successUrl` tells Bridge where that is; without it the email points at the
   * hosted magic-link route, which an SDK app does not serve — so every link
   * 404s. Defaults to the current page (no query, no fragment), which is where
   * the login component reads `bridge_magic_link_token` on mount.
   *
   * The URL must be one of the app's allowed origins or Bridge rejects the
   * request — the token in that email signs the user in, so it cannot be sent
   * to an address the app does not own.
   */
  async sendMagicLink(email: string, options?: { successUrl?: string }): Promise<MagicLinkResult> {
    const url = `${this.config.authBaseUrl}/magic-link`;
    const successUrl = options?.successUrl ?? currentPageUrl();
    return httpFetch<MagicLinkResult>(url, {
      method: 'POST',
      body: {
        username: email,
        mode: 'sdk',
        appId: this.config.appId,
        ...(successUrl ? { successUrl } : {}),
        // TBP-918: Bridge 2027 binds the link to this device (PKCE S256).
        ...this.challenge('magic-link'),
      },
    }, this.logger);
  }

  private challenge(flow: Exclude<PkceFlow, 'login'>): { code_challenge: string; code_challenge_method: 'S256' } {
    const { challenge, method } = startPkce(this.config.appId, flow);
    return { code_challenge: challenge, code_challenge_method: method };
  }

  private verifier(flow: Exclude<PkceFlow, 'login'>, use = false): { code_verifier?: string } {
    const verifier = pkceVerifier(this.config.appId, flow, use);
    return verifier ? { code_verifier: verifier } : {};
  }

  async authenticateWithMagicLinkToken(token: string): Promise<AuthResult> {
    const url = `${this.config.authBaseUrl}/magic-link/authenticate`;
    return httpFetch<AuthResult>(url, {
      method: 'POST',
      body: { token, appId: this.config.appId, ...this.verifier('magic-link', true) },
      headers: { 'x-app-id': this.config.appId },
    }, this.logger);
  }

  // --- Password reset ---

  async sendResetPasswordLink(email: string): Promise<void> {
    const url = `${this.config.apiBaseUrl}/auth/password`;
    await httpFetch<any>(url, {
      method: 'POST',
      body: { username: email },
      headers: { 'x-app-id': this.config.appId },
    }, this.logger);
  }

  async updatePassword(token: string, password: string): Promise<void> {
    const url = `${this.config.apiBaseUrl}/auth/password`;
    await httpFetch<any>(url, {
      method: 'PUT',
      body: { token, password },
      headers: { 'x-app-id': this.config.appId },
    }, this.logger);
  }

  // --- Passkeys: authentication ---

  async passkeysAuthenticationOptions(): Promise<PasskeyAuthOptions> {
    const url = `${this.config.authBaseUrl}/passkeys/authentication-options`;
    const options = await httpFetch<PasskeyAuthOptions>(url, {
      method: 'GET',
      headers: { 'x-app-id': this.config.appId },
    }, this.logger);
    this._authChallengeToken = typeof options?.sdkChallengeToken === 'string' ? options.sdkChallengeToken : undefined;
    return options;
  }

  async passkeysAuthenticate(response: any): Promise<AuthResult> {
    const url = `${this.config.authBaseUrl}/passkeys/verify-authentication`;
    const sdkChallengeToken = this._authChallengeToken;
    this._authChallengeToken = undefined;
    return httpFetch<AuthResult>(url, {
      method: 'POST',
      body: { ...response, ...(sdkChallengeToken ? { sdkChallengeToken } : {}), mode: 'sdk', appId: this.config.appId },
    }, this.logger);
  }

  // --- Passkeys: registration ---

  async requestPasskeySetupLink(email: string): Promise<{ success: boolean }> {
    const url = `${this.config.authBaseUrl}/passkeys/request-setup-link`;
    return httpFetch<{ success: boolean }>(url, {
      method: 'POST',
      body: { username: email, mode: 'sdk', appId: this.config.appId, ...this.challenge('passkey-setup') },
    }, this.logger);
  }

  async getPasskeyRegistrationOptions(token: string): Promise<PasskeyRegistrationOptions> {
    // TBP-918: the PKCE verifier is a secret, so it never goes in the URL. Bridge
    // 2027 (which publishes the app's discovery document) is asked with a POST
    // carrying it in the body; today's bridge-api keeps today's GET, which needs none.
    const pending = pkceVerifier(this.config.appId, 'passkey-setup');
    const verifier = pending && (await sharedDiscovery.get(this.config.apiBaseUrl, this.config.appId)) ? pending : undefined;
    const options = verifier
      ? await httpFetch<PasskeyRegistrationOptions>(`${this.config.authBaseUrl}/passkeys/registration-options`, {
          method: 'POST',
          headers: { 'x-app-id': this.config.appId },
          body: { passkeySetupToken: token, code_verifier: verifier, appId: this.config.appId },
        }, this.logger)
      : await httpFetch<PasskeyRegistrationOptions>(
          `${this.config.authBaseUrl}/passkeys/registration-options?passkeySetupToken=${encodeURIComponent(token)}`,
          { method: 'GET', headers: { 'x-app-id': this.config.appId } },
          this.logger,
        );
    this._registrationChallengeToken = typeof options?.sdkChallengeToken === 'string' ? options.sdkChallengeToken : undefined;
    return options;
  }

  async verifyPasskeyRegistration(credential: any, token: string): Promise<PasskeyVerificationResult> {
    const url = `${this.config.authBaseUrl}/passkeys/verify-registration?passkeySetupToken=${encodeURIComponent(token)}`;
    const sdkChallengeToken = this._registrationChallengeToken;
    this._registrationChallengeToken = undefined;
    return httpFetch<PasskeyVerificationResult>(url, {
      method: 'POST',
      body: { ...credential, ...(sdkChallengeToken ? { sdkChallengeToken } : {}), appId: this.config.appId, ...this.verifier('passkey-setup', true) },
    }, this.logger);
  }
}
