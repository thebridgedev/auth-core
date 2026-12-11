import { VERSION } from '../version.js';

/** A Bridge package and its version, as a client names it to Bridge in `Bridge-Client`. */
export interface PackageSeen {
  readonly name: string;
  readonly version: string;
}

/** At most this many packages in `Bridge-Client`: the plugin and auth-core, with room for a layer between. */
const MAX_PACKAGES = 4;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const VERSION_TEXT = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,59}$/;

/**
 * The value of `Bridge-Client`: the packages built on auth-core that the client names, once each, outermost
 * first, then auth-core itself, such as `bridge-svelte/1.0.0-alpha.39 auth-core/1.0.0-alpha.34`. A name or version that
 * Bridge would not read is left out.
 */
export function clientHeaderValue(named: readonly PackageSeen[] | undefined): string {
  const said: string[] = [];
  const seen = new Set<string>(['auth-core']);
  for (const each of named ?? []) {
    if (seen.has(each.name) || !NAME.test(each.name) || !VERSION_TEXT.test(each.version)) continue;
    seen.add(each.name);
    said.push(`${each.name}/${each.version}`);
  }
  return [...said.slice(0, MAX_PACKAGES - 1), `auth-core/${VERSION}`].join(' ');
}
