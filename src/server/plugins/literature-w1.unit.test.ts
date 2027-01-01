import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as management from '../utils/management-api-client';
import * as paths from '../utils/project-user-config-sync';
import * as executor from './literature-executor';
import { LiteratureBrowserEngineManager, resolveInstitutionProfileDir } from './literature-browser';
import { readLiteratureConfig, writeLiteratureConfig } from './literature-config';
import { getGlobalLiteratureJobQueue, LiteratureJobQueueService } from './literature-queue';
import { handleLiteratureRoutes } from './literature-routes';
import { closeAllLiteratureSqliteStores, getLiteratureSqliteStore } from './literature-sqlite';

let userDir: string;
beforeEach(() => {
  userDir = mkdtempSync(join(tmpdir(), 'lit-w1-'));
  vi.spyOn(paths, 'getAgenTeamUserDir').mockReturnValue(userDir);
  vi.spyOn(management, 'managementApi').mockResolvedValue({ ok: true, port: 41002, origin: 'http://127.0.0.1:41002' });
  vi.stubEnv('AGENTEAM_GLOBAL_SIDECAR_URL', 'http://localhost:41003');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeAllLiteratureSqliteStores();
  rmSync(userDir, { recursive: true, force: true });
});

const url = new URL('http://127.0.0.1:41000/api/plugins/literature/search');
function forward(fetchImpl: typeof fetch, globalSidecarUrl?: string, method = 'POST') {
  return handleLiteratureRoutes(new Request(url, { method }), url, {
    userDir, isGlobalExecutor: false, fetchImpl, globalSidecarUrl,
  });
}

it('refreshes a stale port once on refused connect and uses live management when missing', async () => {
  const send = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('fetch failed', {
    cause: { code: 'ECONNREFUSED' },
  })).mockResolvedValue(new Response('ok'));
  writeFileSync(join(userDir, 'sidecar.port'), '41001');
  expect((await forward(send))?.status).toBe(200);
  rmSync(join(userDir, 'sidecar.port'));
  send.mockResolvedValue(new Response('ok'));
  await forward(send);
  expect(send.mock.calls.map(([target]) => new URL(String(target)).port)).toEqual(['41001', '41002', '41002']);
  expect(management.managementApi).toHaveBeenCalledWith('/api/internal/literature/global-sidecar', 'GET', undefined, expect.anything());
});

it.each(['https://example.org:9999', 'http://localhost:41000'])('rejects unsafe candidate %s', async candidate => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
  await forward(send, candidate);
  expect(send.mock.calls[0][0]).toBe('http://127.0.0.1:41002/api/plugins/literature/search');
});

it('retries a GET on a new port only once after a timeout', async () => {
  const send = vi.fn<typeof fetch>().mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
  expect((await forward(send, 'http://localhost:41001', 'GET'))?.status).toBe(503);
  expect(send.mock.calls.map(([target]) => new URL(String(target)).port)).toEqual(['41001', '41002']);
});

it('falls back to the environment only when management is unavailable', async () => {
  vi.mocked(management.managementApi).mockResolvedValue({ ok: false });
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
  await forward(send);
  expect(send.mock.calls[0][0]).toBe('http://localhost:41003/api/plugins/literature/search');
  expect(send.mock.calls[0][1]?.redirect).toBe('manual');
});

it.each(['timeout', '5xx'])('does not replay a POST after %s', async failure => {
  const send = vi.fn<typeof fetch>();
  if (failure === 'timeout') send.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
  else send.mockResolvedValue(new Response('busy', { status: 502 }));
  expect((await forward(send, 'http://localhost:41001'))?.status).toBe(failure === 'timeout' ? 503 : 502);
  expect(send).toHaveBeenCalledTimes(1);
});

it('isolates Chinese profiles, epochs and batch sessions', () => {
  const sqlite = getLiteratureSqliteStore(userDir);
  const manager = new LiteratureBrowserEngineManager({ userDir, sqlite });
  const profile = (school: string) => resolveInstitutionProfileDir(userDir, school, 'system_chrome');
  const epoch = manager.markSessionAuthenticated('北京大学', 'system_chrome');
  const configure = (schoolName: string, sessionPersistence = 'shared') =>
    writeLiteratureConfig({ institution: { schoolName, sessionPersistence } }, userDir).browserSessionReady;
  expect(configure('北京大学')).toBe(true);
  expect(configure('清华大学')).toBe(false);
  expect(configure('北京大学', 'ephemeral')).toBe(false);
  expect(manager.getSessionStatus('北京大学', undefined, 'ephemeral').sessionReady).toBe(false);
  expect(profile('北京大学')).not.toBe(profile('清华大学'));
  const key = (name: string) => profile(name).split(/[\\/]/).at(-2)!;
  expect(key('北京大学')).toMatch(/^school-[0-9a-f]{12}$/);
  expect(sqlite.getInstitutionAuthEpoch(key('北京大学'))).toBe(epoch);
  expect(sqlite.getInstitutionAuthEpoch(key('清华大学'))).toBeLessThan(epoch);
  const batch = (name: string) => resolveInstitutionProfileDir(userDir, name, 'system_chrome', {
    persistence: 'ephemeral', batchSessionId: 'same',
  });
  expect(batch('北京大学')).not.toBe(batch('清华大学'));
  expect(batch('北京大学')).not.toBe(profile('北京大学'));
});

it('passes the resolved root and queue store to the production executor', async () => {
  const factory = vi.spyOn(executor, 'createProductionLiteratureItemExecutor');
  await getGlobalLiteratureJobQueue().flushPersistence();
  expect(factory.mock.calls[0][0]?.userDir).toBe(userDir);
  expect(factory.mock.calls[0][0]?.sqlite).toBe(getLiteratureSqliteStore(userDir));
});

it('resume requeues without certifying a shared session', async () => {
  const jobQueue = new LiteratureJobQueueService({ userDir });
  const { job } = await jobQueue.createJob({
    kind: 'batch', workspaceDir: userDir, items: [{ rawQuery: 'paper', requiresInstitutionLogin: true }],
  });
  const endpoint = new URL('/api/plugins/literature/jobs/' + job.jobId + '/resume', url);
  const response = await handleLiteratureRoutes(new Request(endpoint, { method: 'POST', body: '{}' }), endpoint, { userDir, jobQueue });
  expect(response?.status).toBe(200);
  expect(jobQueue.getJob(job.jobId)?.job.items[0].status).toBe('queued');
  expect(readLiteratureConfig(userDir).browserSessionReady).toBe(false);
});
