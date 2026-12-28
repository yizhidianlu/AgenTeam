import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import AdmZip from 'adm-zip';
import { pathToFileURL } from 'node:url';
import { fetchPluginTree } from './fetcher';

describe('fetchPluginTree local compatibility', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agenteam-plugin-source-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function linkFile(target: string, link: string) {
    try {
      symlinkSync(target, link);
    } catch (error) {
      // Windows without Developer Mode permits junctions but not file symlinks.
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      symlinkSync(root, link, 'junction');
    }
  }

  function fetchLocal(absolutePath: string) {
    return fetchPluginTree({
      kind: 'local', absolutePath, displayName: absolutePath, sourceUrl: pathToFileURL(absolutePath).href,
    });
  }

  it.each(['test.txt', 'test.tar.gz', 'test.skill', 'test'])('rejects %s', async name => {
    const path = join(root, name);
    writeFileSync(path, 'test');
    await expect(fetchLocal(path)).rejects.toMatchObject({
      name: 'PluginFetchError', statusCode: 400, message: expect.stringContaining('.zip'),
    });
  });

  it('rejects a symlink to a zip', async () => {
    const zip = new AdmZip();
    zip.addFile('.claude-plugin/plugin.json', Buffer.from('{"name":"test"}'));
    zip.writeZip(join(root, 'real.zip'));
    const link = join(root, 'link.zip');
    linkFile(join(root, 'real.zip'), link);
    await expect(fetchLocal(link)).rejects.toMatchObject({
      name: 'PluginFetchError', statusCode: 400, message: expect.stringContaining('symlink/junction'),
    });
  });

  it('reports invalid archives and traversal as 422', async () => {
    const path = join(root, 'invalid.zip');
    const zip = new AdmZip();
    zip.addFile('ok/evil', Buffer.from('x'));
    // Patch both headers after serialization to bypass AdmZip filename normalization.
    const unsafe = Buffer.from(zip.toBuffer().toString('latin1').replaceAll('ok/evil', '../evil'), 'latin1');
    for (const bytes of [Buffer.from('corrupt'), unsafe]) {
      writeFileSync(path, bytes);
      await expect(fetchLocal(path)).rejects.toMatchObject({ name: 'PluginFetchError', statusCode: 422 });
    }
  });

  it('preserves the marketplace directory and canonical source URL', async () => {
    const path = join(root, 'my marketplace.zip');
    const zip = new AdmZip();
    zip.addFile('.claude-plugin/marketplace.json', Buffer.from('{}'));
    zip.writeZip(path);
    const tree = await fetchLocal(path);
    expect(tree.sourceUrl).toBe(pathToFileURL(path).href);
    expect([...tree.files.keys()]).toEqual(['.claude-plugin/marketplace.json']);
  });

  it('reuses the bounded local reader while preserving symlink-skip semantics', async () => {
    writeFileSync(join(root, 'plugin.json'), '{}');
    linkFile(join(root, 'plugin.json'), join(root, '.hidden-link'));

    const tree = await fetchPluginTree({
      kind: 'local',
      displayName: root,
      absolutePath: root,
      sourceUrl: `file://${root}`,
    });

    expect([...tree.files.keys()]).toEqual(['plugin.json']);
  });

  it('translates local reader failures into PluginFetchError status codes', async () => {
    await expect(fetchPluginTree({
      kind: 'local',
      displayName: join(root, 'missing.zip'),
      absolutePath: join(root, 'missing.zip'),
      sourceUrl: `file://${join(root, 'missing.zip')}`,
    })).rejects.toMatchObject({ name: 'PluginFetchError', statusCode: 404 });
  });
});
