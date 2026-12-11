import { describe, expect, it } from 'vitest';
import { BridgeError } from '../../core/errors.js';
import { FlagSet } from '../../flags.js';
import { BridgeRefusal, requireCaller, type RequireDeps } from '../../server/require.js';
import { BACKEND_CREDENTIALS, CREDENTIAL_HEADERS, type Row } from '../conformance/backend-credentials.js';
import { bridgeFor, OPTIONS, person, type Caller } from './backend-stand-in.js';

/**
 * Naming table D3: `server.require` is the one server sign-in check. It decides as bridge-nestjs 1.0, the reference for
 * every backend, so it runs the same rows (TBP-412), copied unchanged from bridge-nestjs. Bridge stands in exactly as
 * in bridge-nestjs's test: what it answers for each credential is the row's; what `require` does with it is tested.
 */

/** The answer a server gives: the caller as JSON, or the refusal's own response. */
async function answer(row: Row): Promise<Response> {
  const request = { headers: { ...CREDENTIAL_HEADERS[row.credential] }, method: row.method ?? 'GET' };
  try {
    const { actor } = await requireCaller(bridgeFor(row), request, OPTIONS[row.route]);
    return Response.json({ caller: actor?.kind ?? null });
  } catch (error) {
    if (error instanceof BridgeRefusal) return error.response();
    throw error;
  }
}

describe('server.require (D3): the backend credentials reference (TBP-412)', () => {
  it.each(BACKEND_CREDENTIALS.map((row) => [row.line, row] as const))('%s', async (_line, row) => {
    const response = await answer(row);
    const body = (await response.json()) as Record<string, unknown>;
    expect({ status: response.status, code: body['code'] }).toEqual({ status: row.status, code: row.code ?? body['code'] });
    if (row.message !== undefined) expect(String(body['message'])).toContain(row.message);
    if (row.caller !== undefined) expect(body['caller']).toBe(row.caller);
    if (row.type !== undefined) expect(body['type']).toBe(row.type);
    if (row.flag !== undefined) expect(body['flag']).toBe(row.flag);
    for (const [name, part] of Object.entries(row.headers ?? {})) expect(String(response.headers.get(name))).toContain(part);
  });
});

describe('server.require: the refusal it throws', () => {
  it('is a BridgeError with the status, the code and a kind', async () => {
    const error = await requireCaller(bridgeFor({ line: '', credential: 'none', route: 'gated', status: 401 }), { headers: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BridgeRefusal);
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ kind: 'signed-out', status: 401, name: 'BridgeRefusal', headers: { 'WWW-Authenticate': 'Bearer' } });
  });

  it('refuses an accept value it does not know, rather than taking either', async () => {
    await expect(requireCaller(bridgeFor({ line: '', credential: 'person', route: 'gated', status: 200 }), { headers: CREDENTIAL_HEADERS.person }, { accept: 'both' as never })).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('reads the flags once, and a workspace check on a write is not asked again', async () => {
    let reads = 0;
    const checkedFlags = new FlagSet(new Map([['reports', { key: 'reports', value: true, reason: 'STATIC' }]]));
    const deps: RequireDeps<Caller> = {
      check: async () => ({ ok: true, actor: person, flags: checkedFlags }),
      forRequest: async () => {
        reads += 1;
        return checkedFlags;
      },
      forVisitor: async () => new FlagSet(),
    };
    const decided = await requireCaller(deps, { headers: CREDENTIAL_HEADERS.person, method: 'POST' }, { featureFlag: 'reports' });
    await decided.flags();
    expect(reads).toBe(0);
  });
});
