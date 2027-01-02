import { expect, it, vi } from 'vitest';

import type { Project } from '@/config/types';

const state = vi.hoisted(() => ({
  projects: [] as Project[],
  archive: null as unknown,
  writes: 0,
  archiveWrites: 0,
}));

vi.mock('@/config/services/configStore', () => ({
  isBrowserDevMode: () => false,
  withProjectsLock: <T>(fn: () => Promise<T>) => fn(),
  ensureConfigDir: async () => undefined,
  getConfigDir: async () => '/cfg',
  PROJECTS_FILE: 'projects.json',
  safeLoadJson: async (path: string, validate?: (data: unknown) => boolean) => {
    const data = path.endsWith('removed-project-identities.json') ? state.archive : state.projects;
    if (data === null || data === undefined) return null;
    if (validate && !validate(data)) return null;
    return structuredClone(data);
  },
  safeWriteJson: async (path: string, data: unknown) => {
    if (path.endsWith('removed-project-identities.json')) {
      state.archiveWrites += 1;
      state.archive = structuredClone(data);
      return;
    }
    state.writes += 1;
    state.projects = structuredClone(data) as Project[];
  },
}));

vi.mock('@/config/services/configEvents', () => ({ notifyConfigChanged: vi.fn() }));

vi.mock('@/utils/browserMock', () => ({
  mockLoadProjects: vi.fn(() => []),
  mockSaveProjects: vi.fn(),
  mockAddProject: vi.fn(),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
  basename: async (path: string) => path.split('/').filter(Boolean).pop() ?? '',
}));

import { patchProject, loadProjects } from '@/config/services/projectService';
it('round trips the read-only flag without rewriting project metadata', async () => {
  const project = {
    name: 'legacy',
    id: 'old',
    path: '/old',
    templateId: 'atmer',
    lastOpened: '2026-01-01T00:00:00.000Z',
    providerId: null,
    permissionMode: null,
  };
  state.projects = [project];
  await patchProject('old', { peerReviewReadOnlyAdapted: true });
  expect(await loadProjects()).toMatchObject([{ ...project, peerReviewReadOnlyAdapted: true }]);
});
