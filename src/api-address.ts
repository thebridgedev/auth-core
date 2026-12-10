/**
 * Bridge's API address for this 0.x package: the one place it is named (TBP-918, TBP-1279). Every default in the
 * package reads it; a developer's own `apiBaseUrl` always wins.
 */
export const PRODUCTION_API_BASE_URL = 'https://api.thebridge.dev';

/**
 * Where the old API answers on Bridge 2027 (TBP-1279, owner's decision of 10 Dec 2026): `<api>/legacy/...`. The API's
 * root is Bridge 2027's own API only.
 */
export const LEGACY_PATH = '/legacy';

/**
 * Bridge 2027's own API, for its paths (`/v2/...`, `/identity-access/apps/<app>` discovery): the API address without a
 * trailing slash or `/legacy`. `https://api.thebridge.dev` and `https://api.thebridge.dev/legacy` both give
 * `https://api.thebridge.dev`.
 */
export function bridgeApiRoot(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.replace(/\/+$/, '');
  return trimmed.endsWith(LEGACY_PATH) ? trimmed.slice(0, -LEGACY_PATH.length) : trimmed;
}

/**
 * The old API's address, for today's paths (`/auth/token`, `/account/...`, `/cloud-views/...`, `/usage/...`): the API's
 * root plus `/legacy`, whether or not the address given already ends in it. An app that sets
 * `https://api.thebridge.dev` itself gets `https://api.thebridge.dev/legacy` too.
 */
export function legacyApiBase(apiBaseUrl: string): string {
  return `${bridgeApiRoot(apiBaseUrl)}${LEGACY_PATH}`;
}
