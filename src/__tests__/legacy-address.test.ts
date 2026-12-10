import { describe, expect, it } from 'vitest';
import { bridgeApiRoot, legacyApiBase, LEGACY_PATH, PRODUCTION_API_BASE_URL } from '../api-address.js';
import { bridgeIssuerFor, discoveryUrlFor } from '../bridge-discovery.js';
import { resolveConfig } from '../config.js';
import { MemoryAdapter } from '../token-storage.js';

// TBP-1279 (owner, 10 Dec 2026): Bridge 2027 owns api.thebridge.dev; the old API is api.thebridge.dev/legacy. This 0.x
// package calls today's paths under /legacy, and Bridge 2027's own (discovery, /v2) at the root.

describe('the old API under /legacy (TBP-1279)', () => {
  it('puts today\'s paths under /legacy, whatever form of the address the app gives', () => {
    expect(LEGACY_PATH).toBe('/legacy');
    for (const given of ['https://api.thebridge.dev', 'https://api.thebridge.dev/', 'https://api.thebridge.dev/legacy', 'https://api.thebridge.dev/legacy/']) {
      expect(legacyApiBase(given), given).toBe('https://api.thebridge.dev/legacy');
      expect(bridgeApiRoot(given), given).toBe('https://api.thebridge.dev');
    }
    expect(legacyApiBase('https://api-stage.thebridge.dev')).toBe('https://api-stage.thebridge.dev/legacy');
  });

  it('resolves the default and a given address to /legacy, and the sign-in steps under it', () => {
    const storage = new MemoryAdapter();
    expect(resolveConfig({ appId: 'a1', storage }).apiBaseUrl).toBe(`${PRODUCTION_API_BASE_URL}/legacy`);
    expect(resolveConfig({ appId: 'a1', storage }).authBaseUrl).toBe('https://api.thebridge.dev/legacy/auth');
    expect(resolveConfig({ appId: 'a1', storage, apiBaseUrl: 'https://api-stage.thebridge.dev' }).apiBaseUrl).toBe('https://api-stage.thebridge.dev/legacy');
  });

  it('keeps Bridge 2027\'s discovery at the root, also from a /legacy address', () => {
    for (const given of ['https://api.thebridge.dev', 'https://api.thebridge.dev/legacy']) {
      expect(bridgeIssuerFor(given, 'a1')).toBe('https://api.thebridge.dev/identity-access/apps/a1');
      expect(discoveryUrlFor(given, 'a1')).toBe('https://api.thebridge.dev/identity-access/apps/a1/.well-known/openid-configuration');
    }
  });
});
