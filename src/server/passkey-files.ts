/**
 * The passkey association files. Passkeys belong to the app's main domain, in its own iPhone and Android apps
 * as on the web, and the platforms let an app use them only when that domain vouches for it with two files: Apple's
 * `/.well-known/apple-app-site-association` (`webcredentials`) and Android's `/.well-known/assetlinks.json`
 * (`get_login_creds`). Bridge builds both from the native apps the developer registered, and answers them on a public,
 * app-scoped route that holds nothing beyond what the files publish, so a web server can serve them without the app key.
 */

/** Apple's `apple-app-site-association`, as Bridge builds it: the App IDs (`<team ID>.<bundle ID>`) that may use the passkeys. */
export interface AppleAppSiteAssociation {
  readonly webcredentials: { readonly apps: readonly string[] };
}

/** One statement of Android's `assetlinks.json`: a package, and its signing certificates, that may use the passkeys. */
export interface AssetLink {
  readonly relation: readonly string[];
  readonly target: { readonly namespace: 'android_app'; readonly package_name: string; readonly sha256_cert_fingerprints: readonly string[] };
}

/** The two files with their exact contents, and the domain they are served on. */
export interface PasskeyFiles {
  /** The passkeys' domain, where both files are served; null while there is nothing to serve. */
  readonly rpId: string | null;
  /** `/.well-known/apple-app-site-association`; null while no iPhone or iPad app is registered. */
  readonly appleAppSiteAssociation: AppleAppSiteAssociation | null;
  /** `/.well-known/assetlinks.json`; null while no Android app is registered. */
  readonly assetLinks: readonly AssetLink[] | null;
}

const NONE: PasskeyFiles = Object.freeze({ rpId: null, appleAppSiteAssociation: null, assetLinks: null });

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((each) => typeof each === 'string');
}

function associationOf(value: unknown): AppleAppSiteAssociation | null {
  const apps = (value as { webcredentials?: { apps?: unknown } } | null)?.webcredentials?.apps;
  return strings(apps) && apps.length > 0 ? { webcredentials: { apps: [...apps] } } : null;
}

function assetLinksOf(value: unknown): AssetLink[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const links: AssetLink[] = [];
  for (const each of value) {
    const relation = (each as { relation?: unknown } | null)?.relation;
    const target = (each as { target?: Record<string, unknown> } | null)?.target;
    if (!strings(relation) || target === undefined || target === null || target['namespace'] !== 'android_app') return null;
    const name = target['package_name'];
    const fingerprints = target['sha256_cert_fingerprints'];
    if (typeof name !== 'string' || !strings(fingerprints)) return null;
    links.push({ relation: [...relation], target: { namespace: 'android_app', package_name: name, sha256_cert_fingerprints: [...fingerprints] } });
  }
  return links;
}

/** Bridge's answer read strictly: a file whose shape is not the one Bridge builds is no file, never served half right. */
export function passkeyFilesOf(body: unknown): PasskeyFiles {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return NONE;
  const given = body as Record<string, unknown>;
  const rpId = typeof given['rpId'] === 'string' && given['rpId'] !== '' ? given['rpId'] : null;
  if (rpId === null) return NONE;
  const appleAppSiteAssociation = associationOf(given['appleAppSiteAssociation']);
  const assetLinks = assetLinksOf(given['assetLinks']);
  return appleAppSiteAssociation === null && assetLinks === null ? NONE : { rpId, appleAppSiteAssociation, assetLinks };
}
