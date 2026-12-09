import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AuthService } from '../auth-service.js';
import type { Logger } from '../logger.js';
import type { ResolvedConfig } from '../types.js';

// ---------------------------------------------------------------------------
// Mock httpFetch
// ---------------------------------------------------------------------------

vi.mock('../http.js', () => ({
  httpFetch: vi.fn(),
}));

import { httpFetch } from '../http.js';

const mockHttpFetch = httpFetch as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BASE_CONFIG: ResolvedConfig = {
  appId: 'app1',
  apiBaseUrl: 'https://api.example.com',
  hostedUrl: 'https://hosted.example.com',
  authBaseUrl: 'https://api.example.com/auth',
  callbackUrl: 'https://myapp.com/callback',
  defaultRedirectRoute: '/',
  loginRoute: '/login',
  teamManagementUrl: 'https://team.example.com',
  storage: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
  debug: false,
};

const logger: Logger = {
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

// TBP-918: the hosted URLs carry PKCE (code_challenge, code_challenge_method,
// state), random each time; these tests read the rest of the URL without them,
// and the PKCE test below reads them.
const PKCE_PARAMS = new Set(["code_challenge", "code_challenge_method", "state"]);
function withoutPkce(url: string): string {
  const [base, query = ""] = url.split("?", 2);
  const kept = query.split("&").filter((part) => part !== "" && !PKCE_PARAMS.has(part.split("=", 1)[0] ?? ""));
  return kept.length > 0 ? `${base}?${kept.join("&")}` : (base ?? url);
}

function makeService(config: Partial<ResolvedConfig> = {}): AuthService {
  const service = new AuthService({ ...BASE_CONFIG, ...config }, logger);
  const login = service.createLoginUrl.bind(service);
  const signup = service.createSignupUrl.bind(service);
  service.createLoginUrl = (options) => withoutPkce(login(options));
  service.createSignupUrl = (options) => withoutPkce(signup(options));
  return service;
}

describe("AuthService PKCE for hosted sign-in (TBP-918)", () => {
  it("adds an S256 challenge and a state to the hosted URLs, and sends the verifier with the code once", async () => {
    const service = new AuthService({ ...BASE_CONFIG }, logger);
    const login = new URL(service.createLoginUrl());
    expect(login.searchParams.get("code_challenge_method")).toBe("S256");
    expect(login.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(login.searchParams.get("state")).toBeTruthy();
    expect(new URL(service.createSignupUrl()).searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    mockHttpFetch.mockResolvedValue({ access_token: "a", refresh_token: "r", id_token: "i" });
    await service.exchangeCode("C1");
    expect(mockHttpFetch.mock.calls.at(-1)?.[1].body.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await service.exchangeCode("C2");
    expect(mockHttpFetch.mock.calls.at(-1)?.[1].body.code_verifier).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AuthService', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // -------------------------------------------------------------------------
  // createLoginUrl
  // -------------------------------------------------------------------------

  describe('createLoginUrl', () => {
    it('uses the config callbackUrl as redirectUri when no option is passed', () => {
      const service = makeService();
      const url = service.createLoginUrl();
      expect(url).toBe(
        `https://hosted.example.com/auth/login/app1?redirectUri=${encodeURIComponent('https://myapp.com/callback')}`,
      );
    });

    it('uses the provided redirectUri option instead of the config callbackUrl', () => {
      const service = makeService();
      const url = service.createLoginUrl({ redirectUri: 'https://myapp.com/custom' });
      expect(url).toBe(
        `https://hosted.example.com/auth/login/app1?redirectUri=${encodeURIComponent('https://myapp.com/custom')}`,
      );
    });

    it('returns bare base URL when callbackUrl is empty and no option given', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createLoginUrl();
      expect(url).toBe('https://hosted.example.com/auth/login/app1');
    });

    it('returns bare base URL when redirectUri option is empty string', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createLoginUrl({ redirectUri: '' });
      expect(url).toBe('https://hosted.example.com/auth/login/app1');
    });

    it('uses the config callbackUrl when redirectUri option is undefined', () => {
      const service = makeService();
      const url = service.createLoginUrl({ redirectUri: undefined });
      expect(url).toContain(encodeURIComponent('https://myapp.com/callback'));
    });

    it('URL-encodes special characters in the redirect URI', () => {
      const service = makeService({ callbackUrl: 'https://myapp.com/path?foo=bar&baz=qux' });
      const url = service.createLoginUrl();
      expect(url).toContain(encodeURIComponent('https://myapp.com/path?foo=bar&baz=qux'));
    });
  });

  // -------------------------------------------------------------------------
  // createSignupUrl (TBP-36)
  // -------------------------------------------------------------------------

  describe('createSignupUrl', () => {
    it('uses the config callbackUrl as redirectUri when no option is passed', () => {
      const service = makeService();
      const url = service.createSignupUrl();
      expect(url).toBe(
        `https://hosted.example.com/auth/signup/app1?redirectUri=${encodeURIComponent('https://myapp.com/callback')}`,
      );
    });

    it('returns bare base URL when callbackUrl is empty and no options given', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl();
      expect(url).toBe('https://hosted.example.com/auth/signup/app1');
    });

    it('uses the provided redirectUri option instead of the config callbackUrl', () => {
      const service = makeService();
      const url = service.createSignupUrl({ redirectUri: 'https://myapp.com/custom' });
      expect(url).toBe(
        `https://hosted.example.com/auth/signup/app1?redirectUri=${encodeURIComponent('https://myapp.com/custom')}`,
      );
    });

    it('uses the config callbackUrl when redirectUri option is undefined', () => {
      const service = makeService();
      const url = service.createSignupUrl({ redirectUri: undefined });
      expect(url).toContain(encodeURIComponent('https://myapp.com/callback'));
    });

    it('returns bare base URL when redirectUri option is empty string', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({ redirectUri: '' });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1');
    });

    it('URL-encodes special characters in the redirect URI', () => {
      const service = makeService({ callbackUrl: 'https://myapp.com/path?foo=bar&baz=qux' });
      const url = service.createSignupUrl();
      expect(url).toContain(encodeURIComponent('https://myapp.com/path?foo=bar&baz=qux'));
    });

    it('uses the appId from config', () => {
      const service = makeService({ appId: 'other-app', callbackUrl: '' });
      expect(service.createSignupUrl()).toBe('https://hosted.example.com/auth/signup/other-app');
    });

    it('includes signupPlan when provided', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({ signupPlan: 'pro' });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1?signupPlan=pro');
    });

    it('includes signupCurrency when provided', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({ signupCurrency: 'usd' });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1?signupCurrency=usd');
    });

    it('includes signupRecurrenceInterval when provided', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({ signupRecurrenceInterval: 'month' });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1?signupRecurrenceInterval=month');
    });

    it('includes all options together', () => {
      const service = makeService();
      const url = service.createSignupUrl({
        redirectUri: 'https://myapp.com/welcome',
        signupPlan: 'pro',
        signupCurrency: 'usd',
        signupRecurrenceInterval: 'month',
      });
      expect(url).toBe(
        'https://hosted.example.com/auth/signup/app1' +
          `?redirectUri=${encodeURIComponent('https://myapp.com/welcome')}` +
          '&signupPlan=pro&signupCurrency=usd&signupRecurrenceInterval=month',
      );
    });

    it('URL-encodes plan option values', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({ signupPlan: 'pro plan&extra' });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1?signupPlan=pro+plan%26extra');
      expect(new URL(url).searchParams.get('signupPlan')).toBe('pro plan&extra');
    });

    it('omits plan params entirely when they are not passed', () => {
      const service = makeService();
      const url = service.createSignupUrl();
      expect(url).not.toContain('signupPlan');
      expect(url).not.toContain('signupCurrency');
      expect(url).not.toContain('signupRecurrenceInterval');
    });

    it('omits plan params rather than emitting empty values when passed empty strings', () => {
      const service = makeService();
      const url = service.createSignupUrl({
        signupPlan: '',
        signupCurrency: '',
        signupRecurrenceInterval: '',
      });
      expect(url).toBe(
        `https://hosted.example.com/auth/signup/app1?redirectUri=${encodeURIComponent('https://myapp.com/callback')}`,
      );
      expect(url).not.toContain('signupPlan=');
    });

    it('returns bare base URL when every option is empty', () => {
      const service = makeService({ callbackUrl: '' });
      const url = service.createSignupUrl({
        redirectUri: '',
        signupPlan: '',
        signupCurrency: '',
        signupRecurrenceInterval: '',
      });
      expect(url).toBe('https://hosted.example.com/auth/signup/app1');
    });

    it('mirrors createLoginUrl apart from the login/signup path segment', () => {
      const service = makeService();
      expect(service.createSignupUrl()).toBe(
        service.createLoginUrl().replace('/auth/login/', '/auth/signup/'),
      );
    });

    it('mirrors createLoginUrl when no redirectUri is resolvable', () => {
      const service = makeService({ callbackUrl: '' });
      expect(service.createSignupUrl()).toBe(
        service.createLoginUrl().replace('/auth/login/', '/auth/signup/'),
      );
    });
  });

  // -------------------------------------------------------------------------
  // createLogoutUrl
  // -------------------------------------------------------------------------

  describe('createLogoutUrl', () => {
    it('returns the correct logout URL', () => {
      const service = makeService();
      expect(service.createLogoutUrl()).toBe('https://hosted.example.com/auth/login/app1');
    });

    it('uses the appId from config', () => {
      const service = makeService({ appId: 'other-app' });
      expect(service.createLogoutUrl()).toBe('https://hosted.example.com/auth/login/other-app');
    });
  });

  // -------------------------------------------------------------------------
  // exchangeCode
  // -------------------------------------------------------------------------

  describe('exchangeCode', () => {
    it('POSTs to the correct endpoint', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'acc',
        refresh_token: 'ref',
        id_token: 'id',
      });

      const service = makeService();
      await service.exchangeCode('CODE123');

      const [url] = mockHttpFetch.mock.calls[0];
      expect(url).toBe('https://api.example.com/auth/token/code/app1');
    });

    it('sends code in the request body', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'acc',
        refresh_token: 'ref',
        id_token: 'id',
      });

      const service = makeService();
      await service.exchangeCode('MYCODE');

      const [, opts] = mockHttpFetch.mock.calls[0];
      expect(opts.method).toBe('POST');
      expect(opts.body).toMatchObject({ code: 'MYCODE' });
    });

    it('includes callbackUrl as redirect_uri and redirectUri in body when present', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'acc',
        refresh_token: 'ref',
        id_token: 'id',
      });

      const service = makeService();
      await service.exchangeCode('CODE');

      const [, opts] = mockHttpFetch.mock.calls[0];
      expect(opts.body).toMatchObject({
        redirect_uri: 'https://myapp.com/callback',
        redirectUri: 'https://myapp.com/callback',
      });
    });

    it('does not include redirect_uri in body when callbackUrl is empty', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'acc',
        refresh_token: 'ref',
        id_token: 'id',
      });

      const service = makeService({ callbackUrl: '' });
      await service.exchangeCode('CODE');

      const [, opts] = mockHttpFetch.mock.calls[0];
      expect(opts.body).not.toHaveProperty('redirect_uri');
      expect(opts.body).not.toHaveProperty('redirectUri');
    });

    it('maps snake_case response fields to camelCase TokenSet', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'ACCESS',
        refresh_token: 'REFRESH',
        id_token: 'ID',
      });

      const service = makeService();
      const tokens = await service.exchangeCode('CODE');

      expect(tokens).toEqual({
        accessToken: 'ACCESS',
        refreshToken: 'REFRESH',
        idToken: 'ID',
      });
    });
  });

  // -------------------------------------------------------------------------
  // refreshToken
  // -------------------------------------------------------------------------

  describe('refreshToken', () => {
    it('POSTs to /token with correct body', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'acc2',
        refresh_token: 'ref2',
        id_token: 'id2',
      });

      const service = makeService();
      await service.refreshToken('OLD_REFRESH');

      const [url, opts] = mockHttpFetch.mock.calls[0];
      expect(url).toBe('https://api.example.com/auth/token');
      expect(opts.method).toBe('POST');
      expect(opts.body).toEqual({
        client_id: 'app1',
        grant_type: 'refresh_token',
        refresh_token: 'OLD_REFRESH',
      });
    });

    it('maps response fields to camelCase TokenSet', async () => {
      mockHttpFetch.mockResolvedValue({
        access_token: 'A',
        refresh_token: 'R',
        id_token: 'I',
      });

      const service = makeService();
      const tokens = await service.refreshToken('rt');
      expect(tokens).toEqual({ accessToken: 'A', refreshToken: 'R', idToken: 'I' });
    });

    it('returns null when the request fails', async () => {
      mockHttpFetch.mockRejectedValue(new Error('Network error'));

      const service = makeService();
      const result = await service.refreshToken('bad-token');

      expect(result).toBeNull();
    });

    it('logs an error when the request fails', async () => {
      const err = new Error('500');
      mockHttpFetch.mockRejectedValue(err);

      const service = makeService();
      await service.refreshToken('rt');

      expect((logger.error as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
        'Failed to refresh token',
        err,
      );
    });
  });
});
