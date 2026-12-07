/**
 * The guides reach the developer with the package: the MCP and CLI guide, its example and the agent guides are in
 * `files`, and the README links to the guide at an address anyone can open.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string; files: string[] };
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const GUIDE = 'learning/mcp-and-cli/mcp-and-cli.md';

describe('the guides ship with the package', () => {
  it('learning, examples and mcp are in files, and the guide is there', () => {
    expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'learning', 'examples', 'mcp', 'README.md']));
    expect(existsSync(join(ROOT, GUIDE))).toBe(true);
    expect(existsSync(join(ROOT, 'examples', 'mcp-cli-node', 'README.md'))).toBe(true);
  });

  it('the README links to the MCP and CLI guide at a public address, and names the CLI command', () => {
    // Bridge's public guides: one place, read live (the guides branch of bridge-cli).
    expect(readme).toContain(`https://github.com/thebridgedev/bridge-cli/blob/guides/v1/auth-core/${GUIDE}`);
    expect(readme).toContain('npx @nebulr-group/bridge-cli@alpha guide mcp-and-cli');
    for (const name of ['bridgeMcpGuard', 'bridgeMcpMiddleware', 'createBridgeCli']) expect(readme).toContain(name);
  });

  it('the guide installs the 1.0 line from the alpha tag, never latest (0.x)', () => {
    const guide = readFileSync(join(ROOT, GUIDE), 'utf8');
    for (const line of guide.split('\n').filter((each) => /npm (install|i) .*bridge-auth-core/.test(each))) expect(line).toContain('bridge-auth-core@alpha');
  });
});
