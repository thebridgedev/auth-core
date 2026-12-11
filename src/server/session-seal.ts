/**
 * Sealing the server sign-in session's cookies (server session design, 4.2). Internal to `/server`.
 *
 * - AES-256-GCM through Web Crypto only, so it runs on edge runtimes. No Node `crypto`.
 * - A new key for every sealed value: each value carries its own random 16-byte salt, and HKDF-SHA-256 turns the base
 *   secret and that salt (info `bridge-session v1`) into the AES key for that one value.
 * - A random 96-bit nonce. The additional authenticated data is the cookie's name and the issuer, so a value cannot be
 *   moved to another cookie, app or Bridge environment.
 * - Format: `v1.<salt>.<nonce>.<ciphertext>`, each part base64url.
 *
 * The base secrets are a list: the first seals, every one opens (rotation without signing everyone out). Without a list
 * of its own the app key is the one base secret, through its own HKDF label, so a new app key signs everyone out once.
 */

const VALUE_INFO = 'bridge-session v1';
const APP_KEY_INFO = 'bridge-session app-key v1';
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
/** A secret of its own must be at least this long: it is the only thing between a cookie and the refresh token in it. */
export const MIN_SECRET_LENGTH = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle(): SubtleCrypto {
  const found = (globalThis as { crypto?: Crypto }).crypto;
  if (found?.subtle === undefined || typeof found.getRandomValues !== 'function') {
    throw new Error('Web Crypto is not available in this runtime; the server session needs it to seal its cookies.');
  }
  return found.subtle;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return (globalThis as { crypto: Crypto }).crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** One base secret, ready for HKDF. */
export interface SealKey {
  readonly material: CryptoKey;
}

async function hkdfMaterial(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return subtle().importKey('raw', bytes, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

/** The base secrets, first to seal with. Each `secret` entry is used as given; the app key goes through its own label. */
export async function sealKeys(secrets: readonly string[] | null, appKey: string): Promise<readonly SealKey[]> {
  if (secrets !== null) return Promise.all(secrets.map(async (secret) => ({ material: await hkdfMaterial(encoder.encode(secret)) })));
  const fromKey = await hkdfMaterial(encoder.encode(appKey));
  const bits = await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(APP_KEY_INFO) }, fromKey, 256);
  return [{ material: await hkdfMaterial(new Uint8Array(bits)) }];
}

function valueKey(key: SealKey, salt: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(VALUE_INFO) }, key.material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

function additionalData(cookieName: string, issuer: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${cookieName}\n${issuer}`);
}

/** Seals `plain` for the cookie `cookieName` of `issuer`, with the first key. */
export async function seal(keys: readonly SealKey[], cookieName: string, issuer: string, plain: string): Promise<string> {
  const first = keys[0];
  if (first === undefined) throw new Error('No key to seal with.');
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const key = await valueKey(first, salt, 'encrypt');
  const sealed = await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: additionalData(cookieName, issuer) }, key, encoder.encode(plain));
  return `v1.${toBase64url(salt)}.${toBase64url(nonce)}.${toBase64url(new Uint8Array(sealed))}`;
}

/**
 * Opens a sealed value: the plain text and the index of the key that opened it (0 is the current one), or null when no
 * key opens it (tampered, another key, another cookie, another issuer, or not a sealed value at all).
 */
export async function open(keys: readonly SealKey[], cookieName: string, issuer: string, value: string): Promise<{ plain: string; keyIndex: number } | null> {
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const salt = fromBase64url(parts[1] as string);
  const nonce = fromBase64url(parts[2] as string);
  const sealed = fromBase64url(parts[3] as string);
  if (salt === null || nonce === null || sealed === null || salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || sealed.length < 16) return null;
  for (const [keyIndex, each] of keys.entries()) {
    try {
      const key = await valueKey(each, salt, 'decrypt');
      const plain = await subtle().decrypt({ name: 'AES-GCM', iv: nonce, additionalData: additionalData(cookieName, issuer) }, key, sealed);
      return { plain: decoder.decode(plain), keyIndex };
    } catch {
      // Not this key: try the next.
    }
  }
  return null;
}

/** The first 8 hex characters of SHA-256 of the app id: the `<h>` in the cookie names. */
export async function appHash(appId: string): Promise<string> {
  const digest = new Uint8Array(await subtle().digest('SHA-256', encoder.encode(appId)));
  let hex = '';
  for (const byte of digest.slice(0, 4)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** SHA-256 of a value, base64url: to compare two secrets in a time that does not depend on where they differ. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(async (value) => new Uint8Array(await subtle().digest('SHA-256', encoder.encode(value)))));
  let diff = 0;
  for (let i = 0; i < (x as Uint8Array).length; i += 1) diff |= (x as Uint8Array)[i]! ^ (y as Uint8Array)[i]!;
  return diff === 0;
}
