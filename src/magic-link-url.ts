/**
 * TBP-918 — the sign-in link's token, taken from the page's address and removed
 * from it (so a reload or a shared link cannot replay it).
 *
 * Today's bridge-api sends the link back as `?bridge_magic_link_token=<token>`;
 * Bridge 2027 sends `#bridge=magic-link&token=<token>`, in the fragment, which
 * never reaches a server. Both are read. Null outside a browser or when the
 * address carries no token.
 */
export function takeMagicLinkToken(): string | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  let token = params.get('bridge_magic_link_token');
  let keptHash = '';
  if (token) {
    params.delete('bridge_magic_link_token');
  } else {
    const fragment = new URLSearchParams((hash ?? '').replace(/^#/, ''));
    if (fragment.get('bridge') === 'magic-link') token = fragment.get('token');
    if (!token) return null;
  }
  if (!token) return null;
  const rest = params.toString();
  window.history.replaceState({}, '', pathname + (rest ? `?${rest}` : '') + keptHash);
  return token;
}
