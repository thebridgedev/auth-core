import { sharedDiscovery } from './bridge-discovery.js';

/**
 * Tokens from Bridge's email links, taken from the page's address and removed
 * from it (so a reload or a shared link cannot replay them).
 *
 * Bridge 2027 sends every email link as `<email-links address>#bridge=<kind>&token=<token>`,
 * in the fragment, which never reaches a server. Null outside a browser, or when
 * the address carries no link of that kind (the address is then left alone).
 */
export type EmailLinkKind = 'magic-link' | 'reset-password' | 'invite' | 'verify-email';

/**
 * The email link the page opened with, kept from the moment this package loads.
 *
 * Bridge 2027 opens every email link on the app's main address, its home page. An
 * app's own redirects (home → its start page → sign-in) drop the fragment before
 * the sign-in form mounts, so the form would find nothing in the address. The link
 * is kept here, read once, so an upgrading app needs no setting and no code of its own.
 */
let opened: { kind: string; token: string } | null = linkIn(currentHash());

function currentHash(): string {
  return typeof window === 'undefined' || !window.location ? '' : (window.location.hash ?? '');
}

function linkIn(hash: string): { kind: string; token: string } | null {
  const fragment = new URLSearchParams(hash.replace(/^#/, ''));
  const kind = fragment.get('bridge');
  const token = fragment.get('token');
  return kind && token ? { kind, token } : null;
}

export function takeEmailLinkToken(kind: EmailLinkKind): string | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const { pathname, search } = window.location;
  const here = linkIn(currentHash());
  if (here?.kind === kind) {
    window.history.replaceState({}, '', pathname + search);
    if (opened?.token === here.token) opened = null;
    return here.token;
  }
  // The address lost the link on the way here: the one the page opened with.
  if (opened?.kind === kind) {
    const { token } = opened;
    opened = null;
    return token;
  }
  return null;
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

/**
 * Bridge 2027's invite link, handed to Bridge's hosted page, which signs the person
 * up or in and accepts the invite (the 0.x packages have no invite screen). The page
 * is the one Bridge's discovery names for the app, so the app sets nothing. Answers
 * whether the browser is on its way there.
 */
export async function openInviteLink(apiBaseUrl: string, appId: string): Promise<boolean> {
  if (typeof window === 'undefined' || !window.location) return false;
  const token = takeEmailLinkToken('invite');
  if (!token) return false;
  const page = (await sharedDiscovery.get(apiBaseUrl, appId))?.sign_in_page;
  if (!page) {
    console.error('[bridge] An invite link was opened, but Bridge names no sign-in page for this app to accept it on.');
    return false;
  }
  window.location.replace(`${page.split('#')[0]}#${new URLSearchParams({ bridge: 'invite', token }).toString()}`);
  return true;
}
