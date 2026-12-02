import { VERSION } from '../version.js';

/** A Bridge package and its version, as a client says it to Bridge (`packages_seen`). */
export interface PackageSeen {
  readonly name: string;
  readonly version: string;
}

/**
 * The packages a client says it runs: the packages built on auth-core that it names, once each, or auth-core itself when it
 * names none. auth-core that came in through a plugin (bridge-svelte, bridge-nestjs) is the plugin's part, not a package the
 * app chose, so it is not said beside it.
 */
export function packagesToSay(named: readonly PackageSeen[] | undefined): PackageSeen[] {
  const said: PackageSeen[] = [];
  const seen = new Set<string>();
  for (const each of named ?? []) {
    if (each.name === 'auth-core' || seen.has(each.name)) continue;
    seen.add(each.name);
    said.push({ name: each.name, version: each.version });
  }
  return said.length > 0 ? said : [{ name: 'auth-core', version: VERSION }];
}
