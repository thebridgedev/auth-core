import { httpFetch } from './http.js';
import { pkceVerifier, randomValue, startPkce } from './pkce.js';
import type { Logger } from './logger.js';
import type { ResolvedConfig, TokenSet } from './types.js';

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  id_token: string;
}

export class AuthService {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly logger: Logger,
  ) {}

  createLoginUrl(options: { redirectUri?: string } = {}): string {
    const redirectUri = options.redirectUri ?? this.config.callbackUrl;
    const base = `${this.config.hostedUrl}/auth/login/${this.config.appId}`;
    const params = new URLSearchParams();
    if (redirectUri) params.set('redirectUri', redirectUri);
    this.addPkce(params);
    return `${base}?${params.toString()}`;
  }

  /**
   * TBP-918 — Bridge 2027 binds the hosted sign-in's code to the device that
   * started it (PKCE S256); {@link exchangeCode} sends the verifier. Today's
   * bridge-api ignores these parameters.
   */
  private addPkce(params: URLSearchParams): void {
    const { challenge, method } = startPkce(this.config.appId, 'login');
    params.set('code_challenge', challenge);
    params.set('code_challenge_method', method);
    if (!params.has('state')) params.set('state', randomValue());
  }

  /**
   * TBP-36 — hosted signup URL, mirroring {@link createLoginUrl}. Optional
   * plan preselection (`signupPlan` + currency/interval) is carried as URL
   * params that the hosted signup page applies at tenant creation.
   */
  createSignupUrl(options: {
    redirectUri?: string;
    signupPlan?: string;
    signupCurrency?: string;
    signupRecurrenceInterval?: string;
  } = {}): string {
    const redirectUri = options.redirectUri ?? this.config.callbackUrl;
    const base = `${this.config.hostedUrl}/auth/signup/${this.config.appId}`;
    const params = new URLSearchParams();
    if (redirectUri) params.set('redirectUri', redirectUri);
    if (options.signupPlan) params.set('signupPlan', options.signupPlan);
    if (options.signupCurrency) params.set('signupCurrency', options.signupCurrency);
    if (options.signupRecurrenceInterval) params.set('signupRecurrenceInterval', options.signupRecurrenceInterval);
    this.addPkce(params);
    return `${base}?${params.toString()}`;
  }

  createLogoutUrl(): string {
    return `${this.config.hostedUrl}/auth/login/${this.config.appId}`;
  }

  async exchangeCode(code: string): Promise<TokenSet> {
    const url = `${this.config.authBaseUrl}/token/code/${this.config.appId}`;
    const body: Record<string, string> = { code };
    const verifier = pkceVerifier(this.config.appId, 'login', true);
    if (verifier) body.code_verifier = verifier;

    if (this.config.callbackUrl) {
      body.redirect_uri = this.config.callbackUrl;
      body.redirectUri = this.config.callbackUrl;
    }

    const data = await httpFetch<TokenResponse>(url, {
      method: 'POST',
      body,
    }, this.logger);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
    };
  }

  /**
   * TBP-125: redeem a one-shot cloud-views session ticket (minted by bridge-api's
   * federated success path when oauthCtx.cli_flow is set) for SDK tokens. Used
   * exclusively from `/cli/authorize` after a federated CLI login round-trip.
   *
   * The ticket itself is the only credential — no Authorization header required.
   * Bridge-api validates signature, audience, expiry and single-use.
   */
  async exchangeCloudViewsSession(ticket: string): Promise<TokenSet> {
    const url = `${this.config.authBaseUrl}/token/cloudviews-session`;
    const data = await httpFetch<TokenResponse>(url, {
      method: 'POST',
      body: { ticket },
    }, this.logger);

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
    };
  }

  async getCodeFromToken(accessToken: string, redirectUri?: string): Promise<string> {
    const url = `${this.config.authBaseUrl}/token/code-from-token/${this.config.appId}`;
    const body: Record<string, string> = { accessToken };
    if (redirectUri) {
      body.redirectUri = redirectUri;
    }
    const data = await httpFetch<{ code: string }>(url, {
      method: 'POST',
      body,
    }, this.logger);
    return data.code;
  }

  async refreshToken(refreshTokenValue: string): Promise<TokenSet | null> {
    const url = `${this.config.authBaseUrl}/token`;

    try {
      const data = await httpFetch<TokenResponse>(url, {
        method: 'POST',
        body: {
          client_id: this.config.appId,
          grant_type: 'refresh_token',
          refresh_token: refreshTokenValue,
        },
      }, this.logger);

      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        idToken: data.id_token,
      };
    } catch (err) {
      this.logger.error('Failed to refresh token', err);
      return null;
    }
  }
}
