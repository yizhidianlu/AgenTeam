import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { macNativePathPolicy, shouldSignManagedCodexPackage } from './package-managed-codex-policy.js';

const flag = '--allow-unsigned-macos-helpers';
const platform = 'darwin-arm64';
const argv = ['--platforms', platform, flag];

test('publish workflow opts into helper fallback only', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish-managed-codex.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes('EXTRA_ARGS+=(--allow-unsigned-macos-helpers)'));
  assert.doesNotMatch(workflow, /--allow-unsigned(?!-macos-helpers)/);
});

test('helper fallback still rejects a version override at the CLI', () => {
  const result = childProcess.spawnSync(process.execPath, [
    'scripts/package-managed-codex-runtime.mjs', ...argv, '--codex-version', '0.0.0',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must use locked version/);
});
import { parseArgs, prepareMacHelperSigning, signFile } from './package-managed-codex-runtime.mjs';

test('helper fallback requires component signatures for both files', (t) => {
  const args = parseArgs(argv);
  assert.equal(shouldSignManagedCodexPackage(args), true);
  assert.equal(shouldSignManagedCodexPackage(parseArgs([...argv.slice(0, 2), '--allow-unsigned'])), false);
  const key = process.env.AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY;
  delete process.env.AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY;
  t.after(() => {
    if (key !== undefined) process.env.AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY = key;
  });
  for (const label of ['artifact', 'manifest']) {
    assert.throws(() => signFile('unused', args.allowUnsigned, label), /AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY is required/);
  }
});

test('only unsigned rg gets ad-hoc signing, with Developer ID preferred', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-helper-'));
  const [rg] = macNativePathPolicy(platform).helperPaths;
  const path = join(dir, rg);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  const host = Object.getOwnPropertyDescriptor(process, 'platform');
  const env = process.env;
  const spawn = childProcess.spawnSync;
  t.after(() => {
    Object.defineProperty(process, 'platform', host);
    process.env = env;
    childProcess.spawnSync = spawn;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env = {};
  let details;
  const signs = [];
  childProcess.spawnSync = (command, args) => {
    assert.equal(command, '/usr/bin/codesign');
    assert.equal(args.at(-1), path);
    if (args[0] === '--force') {
      signs.push(args[2]);
      details = args[2] === '-' ? 'TeamIdentifier=not set' : 'TeamIdentifier=ABCDEFGHIJ\nAuthority=' + args[2];
    }
    return details ? { status: 0, stderr: details } : { status: 1, stderr: 'code object is not signed at all' };
  };
  syncBuiltinESMExports();
  const prepare = (enabled) => prepareMacHelperSigning(platform, dir, enabled).preparations[0].action;
  assert.throws(() => prepare(false), /APPLE_SIGNING_IDENTITY/);
  const enabled = parseArgs(argv).allowUnsignedMacosHelpers;
  assert.equal(prepare(enabled), 'added-local-ad-hoc-signature');
  assert.equal(prepare(enabled), 'preserved-upstream-ad-hoc-signature');
  details = 'TeamIdentifier=2DC432GLL2\nAuthority=Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)';
  assert.equal(prepare(enabled), 'preserved-upstream-openai-signature');
  details = 'TeamIdentifier=OTHER';
  assert.throws(() => prepare(enabled), /Team ID mismatch/);
  details = undefined;
  process.env.APPLE_SIGNING_IDENTITY = 'Developer ID Application: Example (ABCDEFGHIJ)';
  assert.equal(prepare(enabled), 'added-agenteam-developer-id-signature');
  assert.deepEqual(signs, ['-', process.env.APPLE_SIGNING_IDENTITY]);
});
