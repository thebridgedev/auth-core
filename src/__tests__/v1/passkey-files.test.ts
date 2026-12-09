import { describe, expect, it } from 'vitest';
import { createBridgeServer } from '../../server/index.js';
import { passkeyFilesOf } from '../../server/passkey-files.js';
import { createFakeIssuer } from '../../testing/index.js';

/** The passkey association files (TBP-1247): read from Bridge's public route, without the app key, and read strictly. */

const ORIGIN = 'https://bridge.test';
const APP = 'app-1';
const ISSUER = `${ORIGIN}/identity-access/apps/${APP}`;
const FILES = {
  rpId: 'acme.io',
  appleAppSiteAssociation: { webcredentials: { apps: ['ABCDE12345.io.acme.app'] } },
  assetLinks: [{ relation: ['delegate_permission/common.get_login_creds'], target: { namespace: 'android_app', package_name: 'io.acme.app', sha256_cert_fingerprints: ['AB:CD'] } }],
};

function serverAnswering(answer: () => Response, appKey?: string) {
  const requests: Request[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        bridge_app: APP,
        bridge_endpoints: { '2': { sign_in: `${ORIGIN}/v2/identity-access/apps/${APP}/sign-in`, token: `${ORIGIN}/v2/identity-access/apps/${APP}/token`, accounts: `${ORIGIN}/v2/accounts`, sign_in_options: `${ORIGIN}/v2/identity-access/apps/${APP}/sign-in-options` } },
      });
    }
    if (request.url === `${ORIGIN}/v2/identity-access/apps/${APP}/sign-in-options/passkey-files`) return answer();
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const server = createBridgeServer({ issuer: ISSUER, fetch: fetchFn, ...(appKey === undefined ? {} : { appKey }) });
  server.ready.catch(() => undefined);
  return { server, requests };
}

describe('server.passkeyFiles', () => {
  it('reads both files from the public route next to the sign-in options, with no app key sent', async () => {
    const { server, requests } = serverAnswering(() => Response.json(FILES), 'app-key-1');
    expect(await server.passkeyFiles()).toEqual(FILES);
    const asked = requests.find((each) => each.url.endsWith('/passkey-files'));
    expect(asked?.method).toBe('GET');
    expect(asked?.headers.get('x-api-key')).toBeNull();
    expect(asked?.headers.get('authorization')).toBeNull();
    await server.close();
  });

  it('works without an app key', async () => {
    const { server } = serverAnswering(() => Response.json({ ...FILES, assetLinks: null }));
    expect(await server.passkeyFiles()).toEqual({ ...FILES, assetLinks: null });
    await server.close();
  });

  it('throws when Bridge cannot answer', async () => {
    const { server } = serverAnswering(() => new Response(null, { status: 503 }));
    await expect(server.passkeyFiles()).rejects.toThrow();
    await server.close();
  });
});

describe('passkeyFilesOf: an answer of another shape is no file', () => {
  it('keeps exactly the shape Bridge builds', () => {
    expect(passkeyFilesOf(FILES)).toEqual(FILES);
  });

  it('nothing to serve without a domain, or with neither file', () => {
    const none = { rpId: null, appleAppSiteAssociation: null, assetLinks: null };
    expect(passkeyFilesOf(null)).toEqual(none);
    expect(passkeyFilesOf([])).toEqual(none);
    expect(passkeyFilesOf({ ...FILES, rpId: null })).toEqual(none);
    expect(passkeyFilesOf({ rpId: 'acme.io', appleAppSiteAssociation: null, assetLinks: null })).toEqual(none);
  });

  it('drops a malformed file, never half of one', () => {
    expect(passkeyFilesOf({ ...FILES, appleAppSiteAssociation: { webcredentials: { apps: [1] } } })).toEqual({ ...FILES, appleAppSiteAssociation: null });
    expect(passkeyFilesOf({ ...FILES, appleAppSiteAssociation: { webcredentials: { apps: [] } } })).toEqual({ ...FILES, appleAppSiteAssociation: null });
    expect(passkeyFilesOf({ ...FILES, assetLinks: [...FILES.assetLinks, { relation: [], target: { namespace: 'web', site: 'x' } }] })).toEqual({ ...FILES, assetLinks: null });
    expect(passkeyFilesOf({ ...FILES, assetLinks: { not: 'a list' } })).toEqual({ ...FILES, assetLinks: null });
  });

  it('keeps nothing extra Bridge might send', () => {
    const read = passkeyFilesOf({ ...FILES, extra: 'x', appleAppSiteAssociation: { webcredentials: { apps: ['A.b.c'] }, applinks: {} } });
    expect(Object.keys(read).sort()).toEqual(['appleAppSiteAssociation', 'assetLinks', 'rpId']);
    expect(read.appleAppSiteAssociation).toEqual({ webcredentials: { apps: ['A.b.c'] } });
  });
});

describe('the fake issuer answers the passkey files', () => {
  it('none by default, the ones set with setPasskeyFiles after', async () => {
    const issuer = createFakeIssuer();
    const server = createBridgeServer({ issuer: issuer.issuer, fetch: issuer.fetch });
    server.ready.catch(() => undefined);
    expect(await server.passkeyFiles()).toEqual({ rpId: null, appleAppSiteAssociation: null, assetLinks: null });
    issuer.setPasskeyFiles(FILES);
    expect(await server.passkeyFiles()).toEqual(FILES);
    await server.close();
  });
});
