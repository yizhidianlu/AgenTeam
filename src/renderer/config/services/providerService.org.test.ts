import { expect, it, vi } from 'vitest';
import { loadCustomProviders } from './providerService';

vi.mock('./configStore', () => ({
  isBrowserDevMode: () => false, ensureConfigDir: async () => {}, getConfigDir: async () => '/fixtures',
  PROVIDERS_DIR: 'providers',
}));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: async () => true, readDir: async () => [{ isFile: true, name: 'org-llm__a.json' }],
  readTextFile: async () => { throw Error('projection unavailable'); },
}));

it('does not verify an empty directory when an organization file could not be read', async () => {
  await expect(loadCustomProviders(true)).rejects.toThrow('projection unavailable');
});
