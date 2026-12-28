import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalTreeReadError, readLocalDirectoryTree } from './local-tree-reader';
import { SKILL_PACKAGE_LIMITS } from './tarball-fetcher';

describe('readLocalDirectoryTree', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agenteam-local-skill-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('snapshots ordinary files and omits private/noise entries including __pycache__', () => {
    writeFileSync(join(root, 'SKILL.md'), '---\nname: private\n---\n');
    writeFileSync(join(root, 'script.ts'), 'export {};');
    writeFileSync(join(root, '.env'), 'TOKEN=secret');
    writeFileSync(join(root, '.DS_Store'), 'junk');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'private');
    mkdirSync(join(root, '__pycache__'));
    writeFileSync(join(root, '__pycache__', 'mod.cpython-312.pyc'), 'bytecode');
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};');
    mkdirSync(join(root, '.claude-plugin'));
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), '{}');
    writeFileSync(join(root, '.mcp.json'), '{}');
    writeFileSync(join(root, '.lsp.json'), '{}');

    const tree = readLocalDirectoryTree(root);

    expect([...tree.files.keys()].sort()).toEqual([
      '.claude-plugin/plugin.json',
      '.lsp.json',
      '.mcp.json',
      'SKILL.md',
      'script.ts',
    ]);
    expect(tree.sourceUrl).toMatch(/^file:/);
  });

  it('rejects a symlink source root and an internal symlink for Skills', () => {
    const linkedRoot = `${root}-link`;
    symlinkSync(root, linkedRoot, 'dir');
    writeFileSync(join(root, 'SKILL.md'), 'skill');
    try {
      expect(() => readLocalDirectoryTree(linkedRoot)).toThrow(LocalTreeReadError);
      symlinkSync(join(root, 'SKILL.md'), join(root, 'linked.md'));
      expect(() => readLocalDirectoryTree(root)).toThrow(/symlink\/junction/);
    } finally {
      rmSync(linkedRoot, { recursive: true, force: true });
    }
  });

  it('retains the Plugin reader historical policy of skipping internal symlinks', () => {
    writeFileSync(join(root, 'SKILL.md'), 'skill');
    symlinkSync(join(root, 'SKILL.md'), join(root, '.hidden-link'));

    const tree = readLocalDirectoryTree(root, { symlinkPolicy: 'skip' });

    expect([...tree.files.keys()]).toEqual(['SKILL.md']);
  });

  it('rejects a filtered hidden symlink before applying the noise filter for Skills', () => {
    writeFileSync(join(root, 'SKILL.md'), 'skill');
    symlinkSync(join(root, 'SKILL.md'), join(root, '.hidden-link'));

    expect(() => readLocalDirectoryTree(root)).toThrow(/symlink\/junction/);
  });

  it('enforces the shared per-file limit before reading the payload', () => {
    writeFileSync(
      join(root, 'SKILL.md'),
      Buffer.alloc(SKILL_PACKAGE_LIMITS.maxFileBytes + 1),
    );

    expect(() => readLocalDirectoryTree(root)).toThrow(/文件过大/);
  });

  it('enforces maxFiles after skipping __pycache__ and other ignored directories', () => {
    writeFileSync(join(root, 'SKILL.md'), 'skill');
    writeFileSync(join(root, 'index.ts'), 'export {};');
    mkdirSync(join(root, '__pycache__'));
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(root, '__pycache__', `cache-${i}.pyc`), 'pyc');
    }
    mkdirSync(join(root, 'node_modules'));
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(join(root, 'node_modules', `dep-${i}.js`), 'js');
    }

    const tightLimits = { ...SKILL_PACKAGE_LIMITS, maxFiles: 2 };
    const tree = readLocalDirectoryTree(root, { limits: tightLimits });
    expect([...tree.files.keys()].sort()).toEqual(['SKILL.md', 'index.ts']);

    writeFileSync(join(root, 'extra.ts'), 'export const x = 1;');
    let caught: unknown;
    try {
      readLocalDirectoryTree(root, { limits: tightLimits });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LocalTreeReadError);
    expect(caught).toMatchObject({ statusCode: 413 });
    expect((caught as Error).message).toMatch(/文件数过多/);
  });
});
