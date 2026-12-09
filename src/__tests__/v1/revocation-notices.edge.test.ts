// @vitest-environment edge-runtime
//
// At the edge (Vercel's Edge runtime, Next.js middleware), a function lives for one request: createBridgeServer never
// holds a connection to Live there, and follows the revocation list by polling, whatever `revocationUpdates` says.
import { expect, it } from 'vitest';
import { canHoldConnection } from '../../server/revocation-notices.js';

it('holds no connection in an edge runtime: the list is polled', () => {
  expect(typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime).toBe('string');
  expect(canHoldConnection()).toBe(false);
  expect(canHoldConnection({})).toBe(false);
});
