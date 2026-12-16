/**
 * Tokens from Bridge's email links, taken from the page's address and removed
 * from it (so a reload or a shared link cannot replay them).
 *
 * Bridge 2027 sends every email link as `<email-links address>#bridge=<kind>&token=<token>`,
 * in the fragment, which never reaches a server. Null outside a browser, or when
 * the address carries no link of that kind (the address is then left alone).
 */
export type EmailLinkKind = 'magic-link' | 'reset-password';

export function takeEmailLinkToken(kind: EmailLinkKind): string | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const { pathname, search, hash } = window.location;
  const fragment = new URLSearchParams((hash ?? '').replace(/^#/, ''));
  if (fragment.get('bridge') !== kind) return null;
  const token = fragment.get('token');
  if (!token) return null;
  window.history.replaceState({}, '', pathname + search);
  return token;
}

/**
 * TBP-918 — the sign-in link's token. Today's bridge-api sends it back as
 * `?bridge_magic_link_token=<token>`; Bridge 2027 sends `#bridge=magic-link&token=<token>`.
 * Both are read.
 */
export function takeMagicLinkToken(): string | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const { pathname, search } = window.location;
  const params = new URLSearchParams(search);
  const token = params.get('bridge_magic_link_token');
  if (!token) return takeEmailLinkToken('magic-link');
  params.delete('bridge_magic_link_token');
  const rest = params.toString();
  window.history.replaceState({}, '', pathname + (rest ? `?${rest}` : ''));
  return token;
}
