import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveAgy } from './antigravity';

it('finds the new official installation without a PATH change', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-path-'));
  try {
    const env = { LOCALAPPDATA: root, Path: '', PATH: '' };
    expect(resolveAgy(env, root)).toBe('agy');
    const dir = join(root, process.platform === 'win32' ? 'agy' : '.local', 'bin');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    writeFileSync(file, 'test', { mode: 0o700 });
    expect(resolveAgy(env, root)).toBe(file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
