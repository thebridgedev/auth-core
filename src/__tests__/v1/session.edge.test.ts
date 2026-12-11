// @vitest-environment edge-runtime
//
// The server sign-in session at the edge (Vercel's Edge runtime, Next.js 15 middleware): sealing, opening and the cookie
// names run on Web Crypto alone, with no Node built-ins in reach.
import { expect, it } from 'vitest';
import { appHash, open, seal, sealKeys } from '../../server/session-seal.js';

it('runs in an edge runtime', () => {
  expect(typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime).toBe('string');
});

it('seals and opens a cookie with Web Crypto only, with a secret list', async () => {
  const fromKey = await sealKeys(['k'.repeat(40)]);
  const sealed = await seal(fromKey, '__Host-bridge-rt-12345678', 'https://bridge.test/identity-access/apps/app-acme', 'refresh-token');
  expect(await open(fromKey, '__Host-bridge-rt-12345678', 'https://bridge.test/identity-access/apps/app-acme', sealed)).toEqual({ plain: 'refresh-token', keyIndex: 0 });
  const list = await sealKeys(['n'.repeat(40), 'o'.repeat(40)]);
  const older = await seal(await sealKeys(['o'.repeat(40)]), 'c', 'i', 'v');
  expect(await open(list, 'c', 'i', older)).toEqual({ plain: 'v', keyIndex: 1 });
  expect(await appHash('app-acme')).toMatch(/^[0-9a-f]{8}$/);
});
