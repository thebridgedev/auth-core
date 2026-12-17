import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock all service modules
vi.mock('../http.js', () => ({
  httpFetch: vi.fn(),
}));

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(),
  errors: {
    JWTExpired: class extends Error {},
    JWTInvalid: class extends Error {},
    JWKSNoMatchingKey: class extends Error {},
  },
}));

import { BridgeAuth } from '../bridge-auth.js';
import { MemoryAdapter } from '../token-storage.js';
import { httpFetch } from '../http.js';
import { jwtVerify } from 'jose';

const mockHttpFetch = httpFetch as ReturnType<typeof vi.fn>;
const mockJwtVerify = jwtVerify as ReturnType<typeof vi.fn>;

function makeConfig() {
  return {
    appId: 'test-app',
    apiBaseUrl: 'https://api.test.com',
    hostedUrl: 'https://hosted.test.com',
    callbackUrl: 'https://myapp.com/callback',
    storage: new MemoryAdapter(),
    debug: false,
  };
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify(payload));
  return `${header}.${body}.signature`;
}

describe('BridgeAuth', () => {
  let auth: BridgeAuth;

  beforeEach(() => {
    vi.clearAllMocks();
    auth = new BridgeAuth(makeConfig());
  });

  describe('constructor', () => {
    it('starts unauthenticated', () => {
      expect(auth.isAuthenticated()).toBe(false);
      expect(auth.getAuthState()).toBe('unauthenticated');
      expect(auth.getTokens()).toBeNull();
    });

    it('restores tokens from storage', () => {
      const storage = new MemoryAdapter();
      storage.set('bridge_tokens:test-app', JSON.stringify({
        accessToken: makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: 'rt',
        idToken: 'idt',
      }));
      const a = new BridgeAuth({ ...makeConfig(), storage });
      expect(a.isAuthenticated()).toBe(true);
      expect(a.getAuthState()).toBe('authenticated');
      a.destroy();
    });
  });

  describe('OAuth flow', () => {
    it('createLoginUrl builds correct URL', () => {
      const url = auth.createLoginUrl();
      expect(url).toContain('https://hosted.test.com/auth/login/test-app');
      expect(url).toContain('redirectUri=');
    });

    it('createLoginUrl with custom redirectUri', () => {
      const url = auth.createLoginUrl({ redirectUri: 'https://other.com/cb' });
      expect(url).toContain(encodeURIComponent('https://other.com/cb'));
    });

    it('createSignupUrl builds correct URL', () => {
      const url = auth.createSignupUrl();
      expect(url).toContain('https://hosted.test.com/auth/signup/test-app');
      expect(url).toContain('redirectUri=');
    });

    it('createSignupUrl with custom redirectUri', () => {
      const url = auth.createSignupUrl({ redirectUri: 'https://other.com/cb' });
      expect(url).toContain(encodeURIComponent('https://other.com/cb'));
    });

    it('createSignupUrl carries plan preselection params through to the URL', () => {
      const url = auth.createSignupUrl({
        signupPlan: 'pro',
        signupCurrency: 'usd',
        signupRecurrenceInterval: 'month',
      });
      const params = new URL(url).searchParams;
      expect(params.get('signupPlan')).toBe('pro');
      expect(params.get('signupCurrency')).toBe('usd');
      expect(params.get('signupRecurrenceInterval')).toBe('month');
    });

    it('createSignupUrl forwards its options to AuthService', () => {
      const { authService } = auth as unknown as {
        authService: { createSignupUrl: (opts?: Record<string, string>) => string };
      };
      const spy = vi.spyOn(authService, 'createSignupUrl');
      const options = {
        redirectUri: 'https://other.com/cb',
        signupPlan: 'pro',
        signupCurrency: 'usd',
        signupRecurrenceInterval: 'month',
      };

      auth.createSignupUrl(options);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(options);
    });

    it('createSignupUrl defaults to an empty options object when called with no arguments', () => {
      const { authService } = auth as unknown as {
        authService: { createSignupUrl: (opts?: Record<string, string>) => string };
      };
      const spy = vi.spyOn(authService, 'createSignupUrl');

      auth.createSignupUrl();

      expect(spy).toHaveBeenCalledWith({});
    });

    it('handleCallback exchanges code and stores tokens', async () => {
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });

      const tokens = await auth.handleCallback('test-code');
      expect(tokens).toEqual({
        accessToken: 'at',
        refreshToken: 'rt',
        idToken: 'idt',
      });
      expect(auth.isAuthenticated()).toBe(true);
      expect(auth.getAuthState()).toBe('authenticated');
    });

    it('refreshTokens returns null when no tokens', async () => {
      const result = await auth.refreshTokens();
      expect(result).toBeNull();
    });

    it('refreshTokens calls refresh endpoint', async () => {
      // First set tokens
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at1',
        refresh_token: 'rt1',
        id_token: 'idt1',
      });
      await auth.handleCallback('code');

      // Then refresh
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at2',
        refresh_token: 'rt2',
        id_token: 'idt2',
      });
      const newTokens = await auth.refreshTokens();
      expect(newTokens).toEqual({
        accessToken: 'at2',
        refreshToken: 'rt2',
        idToken: 'idt2',
      });
    });

    // TBP-700 — a refresh that started before a server-side change can carry
    // the old claims. A caller asking "what is the server's state now" must
    // get a token minted after it asked, not one it happened to join.
    describe('refreshTokens({ fresh: true })', () => {
      async function signedIn() {
        mockHttpFetch.mockResolvedValueOnce({ access_token: 'at1', refresh_token: 'rt1', id_token: 'idt1' });
        await auth.handleCallback('code');
      }
      // Each refresh request resolves only when the test says so, in order.
      function deferredRefreshes() {
        const releases: Array<(t: string) => void> = [];
        mockHttpFetch.mockImplementation(
          () =>
            new Promise((resolve) => {
              releases.push((t) => resolve({ access_token: t, refresh_token: `r-${t}`, id_token: 'idt' }));
            }),
        );
        return releases;
      }

      it('a plain call joins the refresh already in flight — one request', async () => {
        await signedIn();
        const releases = deferredRefreshes();
        const earlier = auth.refreshTokens();
        const joined = auth.refreshTokens();
        releases[0]('at-early');
        await expect(joined).resolves.toMatchObject({ accessToken: 'at-early' });
        await earlier;
        expect(releases).toHaveLength(1);
      });

      it('waits for the earlier refresh, then mints a new token', async () => {
        await signedIn();
        const releases = deferredRefreshes();
        const earlier = auth.refreshTokens();
        const fresh = auth.refreshTokens({ fresh: true });
        releases[0]('at-early'); // minted before the change the caller cares about
        await expect(earlier).resolves.toMatchObject({ accessToken: 'at-early' });
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases[1]('at-after');
        await expect(fresh).resolves.toMatchObject({ accessToken: 'at-after' });
        expect(auth.getTokens()?.accessToken).toBe('at-after');
      });

      it('with nothing in flight it is an ordinary refresh', async () => {
        await signedIn();
        const releases = deferredRefreshes();
        const fresh = auth.refreshTokens({ fresh: true });
        await vi.waitFor(() => expect(releases).toHaveLength(1));
        releases[0]('at2');
        await expect(fresh).resolves.toMatchObject({ accessToken: 'at2' });
      });

      it('a failed earlier refresh does not fail the fresh one', async () => {
        await signedIn();
        let call = 0;
        let rejectFirst!: (e: Error) => void;
        mockHttpFetch.mockImplementation(() => {
          call += 1;
          if (call === 1) return new Promise((_, reject) => { rejectFirst = reject; });
          return Promise.resolve({ access_token: 'at-after', refresh_token: 'r2', id_token: 'idt' });
        });
        const earlier = auth.refreshTokens();
        const fresh = auth.refreshTokens({ fresh: true });
        rejectFirst(new Error('network'));
        await expect(earlier).resolves.toBeNull();
        await expect(fresh).resolves.toMatchObject({ accessToken: 'at-after' });
      });

      // TBP-747 — a REST 401 TOKEN_VERSION_STALE must be retried with a token
      // minted after the 401, never with one from a refresh that was already
      // in flight: that one may predate the tokenVersion bump and fail again
      // (stage 2026-09-28, a new user's first request after sign-in).
      it('the stale-token retry never reuses a refresh that started before the 401', async () => {
        await signedIn();
        const releases = deferredRefreshes();
        const earlier = auth.refreshTokens(); // e.g. the per-connect reconcile
        const onStale = (auth as unknown as { _onTokenStale(): () => Promise<string | null> })._onTokenStale();
        const retryToken = onStale();
        releases[0]('at-pre-bump');
        await earlier;
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases[1]('at-post-bump');
        await expect(retryToken).resolves.toBe('at-post-bump');
      });
    });
  });

  describe('Direct auth (SDK mode)', () => {
    it('getAuthConfig calls credentialsConfig endpoint', async () => {
      mockHttpFetch.mockResolvedValueOnce({
        hasPassword: true,
        hasPasskeys: false,
        federationConnections: [],
      });

      const result = await auth.getAuthConfig('user@test.com');
      expect(result.hasPassword).toBe(true);
      expect(mockHttpFetch).toHaveBeenCalledWith(
        'https://api.test.com/legacy/auth/credentialsConfig',
        expect.objectContaining({
          method: 'POST',
          body: { username: 'user@test.com', mode: 'sdk', appId: 'test-app' },
        }),
        expect.anything(),
      );
    });

    it('authenticate with single tenant auto-completes', async () => {
      // authenticate returns single tenant + COMPLETED
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess1',
        expires: 3600,
        mfaState: 'COMPLETED',
        tenantUsers: [{ id: 'tu1', username: 'user', fullName: 'User', tenant: { id: 't1', name: 'T', logo: '' } }],
      });

      // selectTenant auto-called
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });

      const result = await auth.authenticate('user@test.com', 'pass');
      expect(result.session).toBe('sess1');
      expect(auth.isAuthenticated()).toBe(true);
      expect(auth.getAuthState()).toBe('authenticated');
    });

    it('authenticate with MFA required transitions to mfa-required', async () => {
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess1',
        expires: 3600,
        mfaState: 'REQUIRED',
        tenantUsers: [{ id: 'tu1', username: 'user', fullName: 'User', tenant: { id: 't1', name: 'T', logo: '' } }],
      });

      await auth.authenticate('user@test.com', 'pass');
      expect(auth.getAuthState()).toBe('mfa-required');
      expect(auth.isAuthenticated()).toBe(false);
    });

    it('authenticate with multiple tenants transitions to tenant-selection', async () => {
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess1',
        expires: 3600,
        mfaState: 'COMPLETED',
        tenantUsers: [
          { id: 'tu1', username: 'u1', fullName: 'U1', tenant: { id: 't1', name: 'T1', logo: '' } },
          { id: 'tu2', username: 'u2', fullName: 'U2', tenant: { id: 't2', name: 'T2', logo: '' } },
        ],
      });

      await auth.authenticate('user@test.com', 'pass');
      expect(auth.getAuthState()).toBe('tenant-selection');
      expect(auth.getTenantUsers()).toHaveLength(2);
    });

    it('verifyMfa completes MFA and auto-selects single tenant', async () => {
      // First authenticate with MFA required
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess1',
        expires: 3600,
        mfaState: 'REQUIRED',
        tenantUsers: [{ id: 'tu1', username: 'u', fullName: 'U', tenant: { id: 't1', name: 'T', logo: '' } }],
      });
      await auth.authenticate('u@test.com', 'p');

      // MFA commit
      mockHttpFetch.mockResolvedValueOnce({ session: 'sess2', expires: 3600, mfaState: 'COMPLETED' });
      // Auto select tenant
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });

      await auth.verifyMfa('123456');
      expect(auth.isAuthenticated()).toBe(true);
      expect(auth.getAuthState()).toBe('authenticated');
    });

    it('selectTenant exchanges session for tokens', async () => {
      // Authenticate with multiple tenants
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess1',
        expires: 3600,
        mfaState: 'COMPLETED',
        tenantUsers: [
          { id: 'tu1', username: 'u1', fullName: 'U1', tenant: { id: 't1', name: 'T1', logo: '' } },
          { id: 'tu2', username: 'u2', fullName: 'U2', tenant: { id: 't2', name: 'T2', logo: '' } },
        ],
      });
      await auth.authenticate('u@test.com', 'p');

      // Select tenant
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });

      const tokens = await auth.selectTenant('tu2');
      expect(tokens.accessToken).toBe('at');
      expect(auth.isAuthenticated()).toBe(true);
    });

    it('verifyMfa throws when no active session', async () => {
      await expect(auth.verifyMfa('123')).rejects.toThrow('No active session');
    });

    it('setupMfa stores the session returned by startMfaUserSetup', async () => {
      // First authenticate with MFA setup required
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-initial',
        expires: 3600,
        mfaState: 'SETUP',
        tenantUsers: [{ id: 'tu1', username: 'u', fullName: 'U', tenant: { id: 't1', name: 'T', logo: '' } }],
      });
      await auth.authenticate('u@test.com', 'p');
      expect(auth.getAuthState()).toBe('mfa-setup-required');

      // startMfaUserSetup returns a new session (with codeHash embedded server-side)
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-with-code-hash',
        expires: 3600,
        mfaState: 'SETUP',
      });

      await auth.setupMfa('+15551234567');

      // The critical assertion: the session on subsequent calls must be the
      // one just returned, not the initial one from authenticate().
      // Verified indirectly by checking confirmMfaSetup sends the right session.
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-final', expires: 3600, mfaState: 'COMPLETED', backupCode: 'BCUP',
      });

      await auth.confirmMfaSetup('123456');

      const finishCall = mockHttpFetch.mock.calls.find(
        ([url]: any[]) => typeof url === 'string' && url.includes('/finishMfaUserSetup'),
      );
      expect(finishCall).toBeTruthy();
      expect(finishCall![1].body).toMatchObject({ session: 'sess-with-code-hash' });
    });

    it('confirmMfaSetup returns backupCode but stays in mfa-setup-required (UI shows backup code)', async () => {
      // Authenticate with MFA setup required
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-initial',
        expires: 3600,
        mfaState: 'SETUP',
        tenantUsers: [{ id: 'tu1', username: 'u', fullName: 'U', tenant: { id: 't1', name: 'T', logo: '' } }],
      });
      await auth.authenticate('u@test.com', 'p');

      // finishMfaUserSetup returns backupCode + session advanced to COMPLETED on server
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-final',
        expires: 3600,
        mfaState: 'COMPLETED',
        backupCode: 'BACKUP-CODE-XYZ',
      });

      const result = await auth.confirmMfaSetup('123456');

      // UI state must stay so MfaSetup component can display the backup code.
      expect(auth.getAuthState()).toBe('mfa-setup-required');
      expect(result.backupCode).toBe('BACKUP-CODE-XYZ');
      expect(auth.isAuthenticated()).toBe(false);
    });

    it('completeMfaSetup auto-selects tenant and transitions to authenticated', async () => {
      // Set up state: authenticate → confirm MFA (updates session, stays in setup)
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-initial',
        expires: 3600,
        mfaState: 'SETUP',
        tenantUsers: [{ id: 'tu1', username: 'u', fullName: 'U', tenant: { id: 't1', name: 'T', logo: '' } }],
      });
      await auth.authenticate('u@test.com', 'p');

      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-post-confirm',
        expires: 3600,
        mfaState: 'COMPLETED',
        backupCode: 'B',
      });
      await auth.confirmMfaSetup('123456');
      expect(auth.getAuthState()).toBe('mfa-setup-required');

      // Auto-select tenant token exchange
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });

      await auth.completeMfaSetup();

      expect(auth.isAuthenticated()).toBe(true);
      expect(auth.getAuthState()).toBe('authenticated');

      // selectTenant must have been called with the session from confirmMfaSetup, not initial
      const selectCall = mockHttpFetch.mock.calls.find(
        ([url]: any[]) => typeof url === 'string' && url.includes('/token/direct'),
      );
      expect(selectCall).toBeTruthy();
      expect(selectCall![1].body).toMatchObject({ session: 'sess-post-confirm' });
    });

    it('resetMfa transitions state from mfa-required to mfa-setup-required', async () => {
      // Authenticate with MFA required
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-challenge',
        expires: 3600,
        mfaState: 'REQUIRED',
        tenantUsers: [{ id: 'tu1', username: 'u', fullName: 'U', tenant: { id: 't1', name: 'T', logo: '' } }],
      });
      await auth.authenticate('u@test.com', 'p');
      expect(auth.getAuthState()).toBe('mfa-required');

      // resetUserMfaSetup returns a new session with mfaState=SETUP
      mockHttpFetch.mockResolvedValueOnce({
        session: 'sess-after-reset',
        expires: 3600,
        mfaState: 'SETUP',
      });

      await auth.resetMfa('BACKUP-CODE');

      expect(auth.getAuthState()).toBe('mfa-setup-required');
    });

    it('selectTenant throws when no active session', async () => {
      await expect(auth.selectTenant('tu1')).rejects.toThrow('No active session');
    });

    // Regression: BridgeAuth.sendMagicLink took no options and dropped the
    // caller's successUrl on the floor, so the emailed link always fell back to
    // Bridge's hosted magic-link route — which an SDK app does not serve.
    // These assert the facade actually threads options through to DirectAuth.
    // (TBP-682, 2026-09-20)
    it('sendMagicLink forwards options.successUrl through to DirectAuth', async () => {
      mockHttpFetch.mockResolvedValueOnce({ success: true });

      await auth.sendMagicLink('user@test.com', { successUrl: 'https://myapp.com/login' });

      expect(mockHttpFetch).toHaveBeenCalledWith(
        'https://api.test.com/legacy/auth/magic-link',
        expect.objectContaining({
          method: 'POST',
          body: {
            username: 'user@test.com',
            mode: 'sdk',
            appId: 'test-app',
            successUrl: 'https://myapp.com/login',
            code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
            code_challenge_method: 'S256',
          },
        }),
        expect.anything(),
      );
    });

    it('sendMagicLink lets DirectAuth default successUrl to the current page', async () => {
      vi.stubGlobal('location', {
        origin: 'https://myapp.com',
        pathname: '/login',
        search: '?redirect=%2Fdashboard',
        hash: '#top',
      });
      mockHttpFetch.mockResolvedValueOnce({ success: true });

      try {
        await auth.sendMagicLink('user@test.com');
      } finally {
        vi.unstubAllGlobals();
      }

      const [, opts] = mockHttpFetch.mock.calls[0];
      expect(opts.body).toEqual({
        username: 'user@test.com',
        mode: 'sdk',
        appId: 'test-app',
        successUrl: 'https://myapp.com/login',
        code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        code_challenge_method: 'S256',
      });
    });
  });

  describe('Profile', () => {
    it('getProfile returns null when no tokens', async () => {
      const profile = await auth.getProfile();
      expect(profile).toBeNull();
    });

    it('getProfile verifies and transforms idToken', async () => {
      // Set up tokens
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: makeJwt({
          sub: 'u1',
          preferred_username: 'testuser',
          email: 'test@test.com',
          email_verified: true,
          name: 'Test User',
        }),
      });
      await auth.handleCallback('code');

      mockJwtVerify.mockResolvedValueOnce({
        payload: {
          sub: 'u1',
          preferred_username: 'testuser',
          email: 'test@test.com',
          email_verified: true,
          name: 'Test User',
        },
      });
      mockHttpFetch.mockResolvedValueOnce([]); // the workspace list (no multi_tenant claim)

      const profile = await auth.getProfile();
      expect(profile).toMatchObject({
        id: 'u1',
        username: 'testuser',
        email: 'test@test.com',
      });
    });
  });

  describe('Profile: several workspaces on Bridge 2027', () => {
    async function signedIn(claims: Record<string, unknown>) {
      mockHttpFetch.mockResolvedValueOnce({ access_token: 'at', refresh_token: 'rt', id_token: makeJwt({ sub: 'u1', ...claims }) });
      await auth.handleCallback('code');
      mockJwtVerify.mockResolvedValue({ payload: { sub: 'u1', ...claims } });
    }

    it('reads the workspace list when the ID token has no multi_tenant', async () => {
      await signedIn({});
      mockHttpFetch.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
      expect((await auth.getProfile())?.multiTenantAccess).toBe(true);
      expect(String(mockHttpFetch.mock.calls.at(-1)?.[0])).toContain('/token/workspace-list');
    });

    it('one workspace means no switching', async () => {
      await signedIn({});
      mockHttpFetch.mockResolvedValueOnce([{ id: 'a' }]);
      expect((await auth.getProfile())?.multiTenantAccess).toBe(false);
    });

    it('asks once per access token', async () => {
      await signedIn({});
      mockHttpFetch.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
      await auth.getProfile();
      const calls = mockHttpFetch.mock.calls.length;
      expect((await auth.getProfile())?.multiTenantAccess).toBe(true);
      expect(mockHttpFetch.mock.calls.length).toBe(calls);
    });

    it('keeps the claim when Bridge sends it, without asking', async () => {
      await signedIn({ multi_tenant: true });
      const calls = mockHttpFetch.mock.calls.length;
      expect((await auth.getProfile())?.multiTenantAccess).toBe(true);
      expect(mockHttpFetch.mock.calls.length).toBe(calls);
    });

    it('a list that cannot be read leaves it unknown', async () => {
      await signedIn({});
      mockHttpFetch.mockRejectedValueOnce(new Error('down'));
      expect((await auth.getProfile())?.multiTenantAccess).toBeUndefined();
    });
  });

  describe('Feature flags', () => {
    it('loadFeatureFlags fetches and returns flags', async () => {
      mockHttpFetch
        .mockResolvedValueOnce({ access_token: 'at', refresh_token: 'rt', id_token: 'idt' }) // handleCallback
        .mockResolvedValueOnce({
          flags: [
            { flag: 'feat1', evaluation: { enabled: true } },
            { flag: 'feat2', evaluation: { enabled: false } },
          ],
        });

      await auth.handleCallback('code');
      const flags = await auth.loadFeatureFlags();
      expect(flags).toEqual({ feat1: true, feat2: false });
    });

    it('isFeatureEnabled returns cached value', async () => {
      mockHttpFetch
        .mockResolvedValueOnce({ access_token: 'at', refresh_token: 'rt', id_token: 'idt' })
        .mockResolvedValueOnce({
          flags: [{ flag: 'feat1', evaluation: { enabled: true } }],
        });

      await auth.handleCallback('code');
      await auth.loadFeatureFlags();
      const enabled = await auth.isFeatureEnabled('feat1');
      expect(enabled).toBe(true);
    });
  });

  describe('Route guard', () => {
    it('creates a working route guard', () => {
      const guard = auth.createRouteGuard({
        rules: [{ match: '/public', public: true }],
        defaultAccess: 'protected',
      });
      expect(guard.isPublicRoute('/public')).toBe(true);
      expect(guard.isProtectedRoute('/dashboard')).toBe(true);
      expect(guard.shouldRedirectToLogin('/dashboard')).toBe(true);
      expect(guard.shouldRedirectToLogin('/public')).toBe(false);
    });
  });

  describe('Events', () => {
    it('emits auth:login on handleCallback', async () => {
      const handler = vi.fn();
      auth.on('auth:login', handler);

      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });
      await auth.handleCallback('code');

      expect(handler).toHaveBeenCalledWith({
        accessToken: 'at',
        refreshToken: 'rt',
        idToken: 'idt',
      });
    });

    it('on() returns unsubscribe function', async () => {
      const handler = vi.fn();
      const unsub = auth.on('auth:login', handler);
      unsub();

      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });
      await auth.handleCallback('code');

      expect(handler).not.toHaveBeenCalled();
    });

    it('emits auth:state-change on transitions', async () => {
      const states: string[] = [];
      auth.on('auth:state-change', (s) => states.push(s));

      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });
      await auth.handleCallback('code');

      expect(states).toContain('authenticated');
    });
  });

  describe('destroy', () => {
    it('cleans up without errors', () => {
      expect(() => auth.destroy()).not.toThrow();
    });
  });

  // Regression: startCheckout forwarded relative successUrl/cancelUrl unchanged to the API,
  // which caused Stripe checkout.sessions.create to reject with 400 "Not a valid URL".
  // The fix normalizes relative paths against window.location.origin. (2026-04-15)
  describe('startCheckout URL normalization', () => {
    const priceOffer = { amount: 50, currency: 'EUR', recurrenceInterval: 'month' } as any;

    // Helper: stub window.location.origin and return the captured checkout body.
    async function captureCheckoutBody(
      origin: string | undefined,
      successUrl: string,
      cancelUrl: string,
    ) {
      // Authenticate so startCheckout has an access token
      mockHttpFetch.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: 'idt',
      });
      await auth.handleCallback('code');

      // Stub window before the call
      const originalWindow = (globalThis as any).window;
      if (origin === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = { location: { origin } };
      }

      // Return a valid CheckoutSession from the checkout endpoint
      mockHttpFetch.mockResolvedValueOnce({ sessionId: 'cs_1', publicKey: 'pk_1' });

      try {
        await auth.startCheckout('premium', priceOffer, { successUrl, cancelUrl });
      } finally {
        // Restore window
        if (originalWindow === undefined) {
          delete (globalThis as any).window;
        } else {
          (globalThis as any).window = originalWindow;
        }
      }

      const checkoutCall = mockHttpFetch.mock.calls.find(
        ([url]: any[]) => typeof url === 'string' && url.includes('/account/subscription/checkout'),
      );
      expect(checkoutCall).toBeTruthy();
      return checkoutCall![1].body as { successUrl: string; cancelUrl: string; planKey: string };
    }

    it('resolves relative paths against window.location.origin', async () => {
      const body = await captureCheckoutBody('http://localhost:3023', '/plan', '/plan');
      expect(body.successUrl).toBe('http://localhost:3023/plan');
      expect(body.cancelUrl).toBe('http://localhost:3023/plan');
      expect(body.planKey).toBe('premium');
    });

    it('passes absolute URLs through unchanged (no double-prepending)', async () => {
      const body = await captureCheckoutBody(
        'http://localhost:3023',
        'https://admin.example.com/plan',
        'https://admin.example.com/plan',
      );
      expect(body.successUrl).toBe('https://admin.example.com/plan');
      expect(body.cancelUrl).toBe('https://admin.example.com/plan');
    });

    it('does not throw when window is undefined (SSR), leaves relative paths untouched', async () => {
      const body = await captureCheckoutBody(undefined, '/plan', '/cancel');
      // No origin available → fallback leaves inputs as-is
      expect(body.successUrl).toBe('/plan');
      expect(body.cancelUrl).toBe('/cancel');
    });

    it('falls back to original value when new URL throws on malformed input', async () => {
      // An absolute-looking URL with an invalid IPv6-style host makes
      // new URL(u, origin) throw. The catch block must swallow the error
      // and return the original string unchanged.
      const malformed = 'http://[invalid';
      // Sanity check that this input actually throws so the catch branch is exercised.
      expect(() => new URL(malformed, 'http://localhost:3023')).toThrow();

      const body = await captureCheckoutBody('http://localhost:3023', malformed, '/plan');
      expect(body.successUrl).toBe(malformed);
      // /plan is still resolved normally
      expect(body.cancelUrl).toBe('http://localhost:3023/plan');
    });
  });

  describe('logout()', () => {
    it('redirects to hosted portal when no redirectTo provided', async () => {
      let href = '';
      Object.defineProperty(globalThis, 'window', {
        value: { location: { get href() { return href; }, set href(v: string) { href = v; } } },
        writable: true,
        configurable: true,
      });
      await auth.logout();
      expect(href).toBe('https://hosted.test.com/auth/login/test-app');
    });

    it('redirects to redirectTo when provided', async () => {
      let href = '';
      Object.defineProperty(globalThis, 'window', {
        value: { location: { get href() { return href; }, set href(v: string) { href = v; } } },
        writable: true,
        configurable: true,
      });
      await auth.logout({ redirectTo: '/auth/login' });
      expect(href).toBe('/auth/login');
    });
  });

  // TBP-369: framework-agnostic bootstrap logic extracted from bridge-svelte.
  describe('confirmStripeCheckout()', () => {
    it('POSTs sessionId + appId to /v1/account/stripe/confirm-checkout and refreshes tokens on success', async () => {
      const refreshSpy = vi.spyOn(auth, 'refreshTokens').mockResolvedValue(null);
      const customFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);

      await auth.confirmStripeCheckout('cs_123', customFetch as unknown as typeof fetch);

      expect(customFetch).toHaveBeenCalledWith(
        'https://api.test.com/legacy/v1/account/stripe/confirm-checkout',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 'cs_123', appId: 'test-app' }),
        }),
      );
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it('throws and does NOT refresh tokens on a non-OK response', async () => {
      const refreshSpy = vi.spyOn(auth, 'refreshTokens').mockResolvedValue(null);
      const customFetch = vi.fn().mockResolvedValue({ ok: false, status: 500 } as Response);

      await expect(
        auth.confirmStripeCheckout('cs_err', customFetch as unknown as typeof fetch),
      ).rejects.toThrow(/confirm-checkout failed: 500/);
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('propagates a network error and does NOT refresh tokens', async () => {
      const refreshSpy = vi.spyOn(auth, 'refreshTokens').mockResolvedValue(null);
      const customFetch = vi.fn().mockRejectedValue(new Error('network down'));

      await expect(
        auth.confirmStripeCheckout('cs_net', customFetch as unknown as typeof fetch),
      ).rejects.toThrow(/network down/);
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('falls back to global fetch when no customFetch is provided', async () => {
      const refreshSpy = vi.spyOn(auth, 'refreshTokens').mockResolvedValue(null);
      const originalFetch = globalThis.fetch;
      const globalFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
      globalThis.fetch = globalFetch as unknown as typeof fetch;
      try {
        await auth.confirmStripeCheckout('cs_global');
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(globalFetch).toHaveBeenCalledWith(
        'https://api.test.com/legacy/v1/account/stripe/confirm-checkout',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('shouldRedirectToPaywall()', () => {
    it('returns true when authenticated, shouldSelectPlan is true, and not opted out', async () => {
      vi.spyOn(auth, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(auth, 'getSubscriptionStatus').mockResolvedValue({
        shouldSelectPlan: true,
        paymentsAutoRedirect: true,
      } as any);
      expect(await auth.shouldRedirectToPaywall()).toBe(true);
    });

    it('returns false when shouldSelectPlan is false', async () => {
      vi.spyOn(auth, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(auth, 'getSubscriptionStatus').mockResolvedValue({
        shouldSelectPlan: false,
        paymentsAutoRedirect: true,
      } as any);
      expect(await auth.shouldRedirectToPaywall()).toBe(false);
    });

    it('returns false when the app opted out via paymentsAutoRedirect: false', async () => {
      vi.spyOn(auth, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(auth, 'getSubscriptionStatus').mockResolvedValue({
        shouldSelectPlan: true,
        paymentsAutoRedirect: false,
      } as any);
      expect(await auth.shouldRedirectToPaywall()).toBe(false);
    });

    it('returns false (and does not fetch status) when not authenticated', async () => {
      vi.spyOn(auth, 'isAuthenticated').mockReturnValue(false);
      const statusSpy = vi.spyOn(auth, 'getSubscriptionStatus');
      expect(await auth.shouldRedirectToPaywall()).toBe(false);
      expect(statusSpy).not.toHaveBeenCalled();
    });

    it('returns false when status fields are missing', async () => {
      vi.spyOn(auth, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(auth, 'getSubscriptionStatus').mockResolvedValue({} as any);
      expect(await auth.shouldRedirectToPaywall()).toBe(false);
    });

    // TBP-368 — claim-driven decision: when the access token carries the
    // shouldSelectPlan claim, no status API call is made at all.
    describe('claim-driven (TBP-368)', () => {
      let originalWindow: unknown;
      beforeEach(() => {
        // Constructing BridgeAuth with a storage adapter installs a window
        // 'storage' listener; give it a working stub regardless of what
        // earlier tests left behind.
        originalWindow = (globalThis as any).window;
        (globalThis as any).window = {
          addEventListener: () => {},
          removeEventListener: () => {},
          location: { origin: 'https://app.test.com' },
        };
      });
      afterEach(() => {
        (globalThis as any).window = originalWindow;
      });

      function authWithClaims(claims: Record<string, unknown>): BridgeAuth {
        const storage = new MemoryAdapter();
        storage.set('bridge_tokens:test-app', JSON.stringify({
          accessToken: makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'u1', ...claims }),
          refreshToken: 'rt',
        }));
        return new BridgeAuth({ ...makeConfig(), storage });
      }

      it('decides from JWT claims without calling getSubscriptionStatus (claim true)', async () => {
        const a = authWithClaims({ shouldSelectPlan: true, paymentsAutoRedirect: true });
        const statusSpy = vi.spyOn(a, 'getSubscriptionStatus');
        expect(await a.shouldRedirectToPaywall()).toBe(true);
        expect(statusSpy).not.toHaveBeenCalled();
        a.destroy();
      });

      it('decides from JWT claims without calling getSubscriptionStatus (claim false)', async () => {
        const a = authWithClaims({ shouldSelectPlan: false });
        const statusSpy = vi.spyOn(a, 'getSubscriptionStatus');
        expect(await a.shouldRedirectToPaywall()).toBe(false);
        expect(statusSpy).not.toHaveBeenCalled();
        a.destroy();
      });

      it('honors the paymentsAutoRedirect opt-out claim', async () => {
        const a = authWithClaims({ shouldSelectPlan: true, paymentsAutoRedirect: false });
        expect(await a.shouldRedirectToPaywall()).toBe(false);
        a.destroy();
      });

      it('falls back to the status endpoint for legacy tokens without the claim', async () => {
        const a = authWithClaims({});
        const statusSpy = vi.spyOn(a, 'getSubscriptionStatus').mockResolvedValue({
          shouldSelectPlan: true,
          paymentsAutoRedirect: true,
        } as any);
        expect(await a.shouldRedirectToPaywall()).toBe(true);
        expect(statusSpy).toHaveBeenCalledTimes(1);
        a.destroy();
      });
    });
  });

  // TBP-367 — typed payment claims straight off the access token.
  describe('getPaymentClaims()', () => {
    let originalWindow: unknown;
    beforeEach(() => {
      originalWindow = (globalThis as any).window;
      (globalThis as any).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        location: { origin: 'https://app.test.com' },
      };
    });
    afterEach(() => {
      (globalThis as any).window = originalWindow;
    });

    function authWithToken(claims: Record<string, unknown>): BridgeAuth {
      const storage = new MemoryAdapter();
      storage.set('bridge_tokens:test-app', JSON.stringify({
        accessToken: makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'u1', ...claims }),
        refreshToken: 'rt',
      }));
      return new BridgeAuth({ ...makeConfig(), storage });
    }

    it('returns null when unauthenticated', () => {
      expect(auth.getPaymentClaims()).toBeNull();
    });

    it('returns the typed payment claims without any network call', () => {
      const a = authWithToken({
        plan: 'starter',
        trial: true,
        shouldSelectPlan: false,
        shouldSetupPayments: false,
        paymentsAutoRedirect: true,
      });
      expect(a.getPaymentClaims()).toEqual({
        plan: 'starter',
        trial: true,
        shouldSelectPlan: false,
        shouldSetupPayments: false,
        paymentsAutoRedirect: true,
      });
      a.destroy();
    });

    it('leaves claims minted before a field existed as undefined', () => {
      const a = authWithToken({ plan: 'growth' });
      const claims = a.getPaymentClaims();
      expect(claims?.plan).toBe('growth');
      expect(claims?.shouldSelectPlan).toBeUndefined();
      expect(claims?.paymentsAutoRedirect).toBeUndefined();
      a.destroy();
    });

    it('ignores wrongly-typed claim values', () => {
      const a = authWithToken({ plan: 42, trial: 'yes', shouldSelectPlan: 'true' });
      const claims = a.getPaymentClaims();
      expect(claims?.plan).toBeUndefined();
      expect(claims?.trial).toBeUndefined();
      expect(claims?.shouldSelectPlan).toBeUndefined();
      a.destroy();
    });
  });
});
