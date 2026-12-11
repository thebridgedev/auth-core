// @vitest-environment node
//
// The server session's code reaches no Node built-in: bundled the way an edge bundler does it (no Node platform, the
// edge conditions), the session and its sealing build, and a bundle that imports `node:crypto` would not.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

it.each([['src/server/session.ts'], ['src/server/session-seal.ts'], ['src/server/index.ts']])('%s bundles for the edge without Node built-ins', async (file) => {
  const result = await build({
    entryPoints: [resolve(root, file)],
    bundle: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
    platform: 'neutral',
    conditions: ['edge-light', 'worker', 'browser', 'import', 'module', 'default'],
    mainFields: ['module', 'main'],
    target: 'es2022',
  });
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs.some((input) => input.startsWith('node:'))).toBe(false);
  const text = result.outputFiles.map((output) => output.text).join('\n');
  expect(text).not.toMatch(/from ["']node:|require\(["'](node:)?crypto["']\)/);
});
