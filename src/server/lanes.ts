import { BridgeError } from '../core/errors.js';

/** An address's origin, or '' when it is not a URL. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * The app key goes only to the issuer's own origin: a lane of the revocation list that the issuer's metadata lists anywhere
 * else is a misconfigured issuer, refused before anything is fetched, so the key is never sent there.
 */
export function assertLanesAtIssuer(lanes: Readonly<Record<string, string>>, issuer: string): void {
  const origin = originOf(issuer);
  for (const [lane, url] of Object.entries(lanes)) {
    if (origin === '' || originOf(url) !== origin) {
      throw new BridgeError('misconfigured', `The issuer's metadata lists the "${lane}" lane of the revocation list on another origin than the issuer's; the app key is never sent there.`);
    }
  }
}
