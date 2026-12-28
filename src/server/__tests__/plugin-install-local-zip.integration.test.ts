import AdmZip from 'adm-zip';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectPluginSource, installPlugin, listInstalledPlugins } from '../plugins/store';

describe('local plugin zip installation', () => {
  let home: string;
  let plugins: string;
  const manifest = '.claude-plugin/plugin.json';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plugin-zip-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    plugins = join(home, '.agenteam', 'plugins');
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(home, '.agenteam', 'config.json'), '{}');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function addPlugin(zip: AdmZip, prefix: string, name: string) {
    zip.addFile(prefix + manifest, Buffer.from(JSON.stringify({ name, version: '1.0.0' })));
  }

  function checkInstalled(name: string) {
    expect(listInstalledPlugins().map(p => p.name)).toContain(name);
    expect(JSON.parse(readFileSync(join(plugins, name, manifest), 'utf8')).name).toBe(name);
  }

  it.each([
    ['wrapped.zip', 'scientific-writing-skills-1.1.0/', false],
    ['minimal.zip', '', false],
    ['MyPlugin.ZIP', '', false],
    ['my plugin.zip', '', true],
  ] as const)('inspects and installs %s without changing the archive', async (file, prefix, url) => {
    const zip = new AdmZip();
    addPlugin(zip, prefix, 'writer');
    const skill = 'skills/writer/SKILL.md';
    if (prefix) zip.addFile(prefix + skill, Buffer.from('# Writer'));
    const path = join(plugins, file);
    const bytes = zip.toBuffer();
    writeFileSync(path, bytes);
    const input = url ? pathToFileURL(path).href : path;
    expect(await inspectPluginSource(input)).toMatchObject({ mode: 'plugin', manifest: { name: 'writer' } });
    await installPlugin(input);
    checkInstalled('writer');
    if (prefix) expect(readFileSync(join(plugins, 'writer', skill), 'utf8')).toBe('# Writer');
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('installs both inspected candidates by subPath', async () => {
    const path = join(home, 'bundle.zip');
    const zip = new AdmZip();
    const candidates = ['alpha', 'beta'].map(name => ({
      rootPath: 'plugins/' + name, manifest: { name },
    }));
    for (const candidate of candidates) {
      addPlugin(zip, 'bundle-1.0.0/' + candidate.rootPath + '/', candidate.manifest.name);
    }
    zip.writeZip(path);
    expect(await inspectPluginSource(path)).toMatchObject({ mode: 'multi-plugin', candidates });
    for (const candidate of candidates) {
      await installPlugin(path, { subPath: candidate.rootPath });
      checkInstalled(candidate.manifest.name);
    }
  });
});
