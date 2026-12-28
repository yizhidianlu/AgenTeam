import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  apiGetJson: vi.fn(),
  apiPostJson: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  apiGetJson: (...args: unknown[]) => mocks.apiGetJson(...args),
  apiPostJson: (...args: unknown[]) => mocks.apiPostJson(...args),
}));

import {
  claimLiteratureJobFile,
  clearInstitutionSession,
  fetchInstitutionSession,
  fetchZoteroStatus,
  openInstitutionExternal,
  openInstitutionLogin,
  prepareLiteratureKb,
  resolveInstitutionAccess,
  resumeLiteratureJob,
  saveLiteratureToZotero,
} from './literatureV3';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('literatureV3 Sidecar API client contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apiGetJson.mockResolvedValue({ success: true });
    mocks.apiPostJson.mockResolvedValue({ success: true });
    mocks.apiFetch.mockResolvedValue(mockJsonResponse({ success: true }));
  });

  it('fetches and clears institution session with optional schoolId', async () => {
    await fetchInstitutionSession();
    expect(mocks.apiGetJson).toHaveBeenLastCalledWith('/api/plugins/literature/institution/session');

    await fetchInstitutionSession('pku edu');
    expect(mocks.apiGetJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/institution/session?schoolId=pku+edu',
    );

    await clearInstitutionSession('pku');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/institution/session/clear',
      { schoolId: 'pku' },
    );

    await clearInstitutionSession();
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/institution/session/clear',
      {},
    );
  });

  it('parses 200 and 503 BROWSER_KERNEL_UNAVAILABLE responses on openInstitutionLogin', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse({
        success: true,
        schoolId: 'pku',
        engine: 'system_chrome',
        profileDir: '/tmp/pku',
      }),
    );
    const okResp = await openInstitutionLogin({
      schoolId: 'pku',
      persistence: 'ephemeral',
      loginUrl: 'https://lib.pku.edu.cn',
    });
    expect(okResp).toEqual({
      success: true,
      schoolId: 'pku',
      engine: 'system_chrome',
      profileDir: '/tmp/pku',
    });

    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse(
        {
          success: false,
          code: 'BROWSER_KERNEL_UNAVAILABLE',
          error: 'No browser kernel found',
        },
        503,
      ),
    );
    const errResp = await openInstitutionLogin({ schoolId: 'pku' });
    expect(errResp.success).toBe(false);
    expect(errResp.code).toBe('BROWSER_KERNEL_UNAVAILABLE');
    expect(errResp.status).toBe(503);
  });

  it('calls open-external and resolve-access with real backend routes', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse({
        success: true,
        url: 'https://www.cnki.net/kcms/detail/1',
        opened: false,
      }),
    );
    const ext = await openInstitutionExternal('https://www.cnki.net/kcms/detail/1');
    expect(ext).toEqual({
      success: true,
      url: 'https://www.cnki.net/kcms/detail/1',
      opened: false,
    });

    await resolveInstitutionAccess({
      landingUrl: 'https://www.nature.com/articles/s1',
      doi: '10.1038/s1',
    });
    expect(mocks.apiPostJson).toHaveBeenCalledWith(
      '/api/plugins/literature/institution/resolve-access',
      { landingUrl: 'https://www.nature.com/articles/s1', doi: '10.1038/s1' },
    );
    const lastPayload = mocks.apiPostJson.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(lastPayload).not.toHaveProperty('targetUrl');
  });

  it('probes Zotero status, saves to Zotero, and prepares KB', async () => {
    await fetchZoteroStatus();
    expect(mocks.apiGetJson).toHaveBeenCalledWith('/api/plugins/literature/zotero/status');

    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse({ success: true, ok: true, savedCount: 2, status: 201 }),
    );
    const saved = await saveLiteratureToZotero({
      workspace: 'C:/ws',
      identifiers: ['smith2024'],
    });
    expect(saved.success).toBe(true);
    expect(saved.savedCount).toBe(2);

    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse({ success: true, items: [{ bibKey: 'smith2024' }], skipped: [] }),
    );
    const kb = await prepareLiteratureKb({
      workspace: 'C:/ws',
      identifiers: ['smith2024'],
      execute: true,
    });
    expect(kb.success).toBe(true);
    expect(kb.items).toHaveLength(1);
  });

  it('claims local file using filePath and surfaces 422 quarantine details without throwing', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      mockJsonResponse(
        {
          success: false,
          failureCode: 'content_mismatch',
          quarantinePath: 'C:/ws/papers/_quarantine/wrong.pdf',
          error: 'DOI mismatch',
        },
        422,
      ),
    );
    const res = await claimLiteratureJobFile('job/1', 'item-1', 'C:/Downloads/wrong.pdf');
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      '/api/plugins/literature/jobs/job%2F1/claim-file',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ itemId: 'item-1', filePath: 'C:/Downloads/wrong.pdf' }),
      }),
    );
    expect(res.success).toBe(false);
    expect(res.status).toBe(422);
    expect(res.failureCode).toBe('content_mismatch');
    expect(res.quarantinePath).toBe('C:/ws/papers/_quarantine/wrong.pdf');
  });

  it('supports skipLoginNeeded on resumeLiteratureJob', async () => {
    await resumeLiteratureJob('job-1', {
      includeLoginNeeded: false,
      includeRateLimited: true,
      skipLoginNeeded: true,
    });
    expect(mocks.apiPostJson).toHaveBeenCalledWith('/api/plugins/literature/jobs/job-1/resume', {
      includeLoginNeeded: false,
      includeRateLimited: true,
      skipLoginNeeded: true,
    });
  });
});
