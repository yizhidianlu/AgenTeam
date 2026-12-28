import { apiFetch, apiGetJson, apiPostJson } from '@/api/apiFetch';
import type {
  LiteratureFailureCode,
  LiteratureJobCounts,
  LiteratureJobRecord,
} from '../../shared/literatureV2';
import type {
  LiteratureBrowserEngineKind,
  LiteratureInstitutionSessionStatus,
  LiteratureSessionPersistenceMode,
  LiteratureZoteroItem,
  LiteratureZoteroStatus,
} from '../../shared/literatureV3';
import type { LiteratureJobActionResponse, LiteratureResumeJobOptions } from './literatureV2';

export interface LiteratureInstitutionSessionResponse {
  success: boolean;
  session?: LiteratureInstitutionSessionStatus;
  error?: string;
}

export interface LiteratureClearInstitutionSessionResponse {
  success: boolean;
  clearedSchools?: string[];
  authEpochs?: Record<string, number>;
  error?: string;
}

export interface OpenInstitutionLoginInput {
  schoolId?: string;
  persistence?: LiteratureSessionPersistenceMode;
  batchSessionId?: string;
  loginUrl?: string;
}

export interface OpenInstitutionLoginResponse {
  success: boolean;
  schoolId?: string;
  engine?: LiteratureBrowserEngineKind;
  profileDir?: string;
  code?: 'BROWSER_KERNEL_UNAVAILABLE' | string;
  error?: string;
  status?: number;
}

export interface OpenInstitutionExternalResponse {
  success: boolean;
  url?: string;
  opened?: boolean;
  error?: string;
  status?: number;
}

/**
 * Aligned 1:1 with backend `ResolveInstitutionAccessInput`
 * (`src/server/plugins/literature-institution.ts:267-277`).
 */
export interface ResolveInstitutionAccessRequest {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  title?: string;
  journal?: string;
  year?: number | string | null;
  authors?: string[];
  publisher?: string;
  landingUrl?: string;
}

export interface ResolveInstitutionAccessResponse {
  success: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface LiteratureZoteroStatusResponse extends LiteratureZoteroStatus {
  success: boolean;
  error?: string;
}

export interface LiteratureZoteroItemsResponse {
  success: boolean;
  available?: boolean;
  items?: LiteratureZoteroItem[];
  error?: string;
}

export interface SaveLiteratureToZoteroResponse {
  success: boolean;
  ok?: boolean;
  savedCount?: number;
  status?: number;
  error?: string;
}

export interface LiteratureKbPreparedItem {
  bibKey: string;
  title: string;
  filePath: string;
  alreadyIngested: boolean;
  kbSourceRef?: string;
  ingestedSourceRef?: string;
}

export interface PrepareLiteratureKbResponse {
  success: boolean;
  items?: LiteratureKbPreparedItem[];
  skipped?: Array<{ bibKey: string; reason: string }>;
  error?: string;
  status?: number;
}

export interface ClaimLiteratureJobFileResponse {
  success: boolean;
  status?: number;
  claim?: {
    ok: boolean;
    reason?: string;
    failureCode?: LiteratureFailureCode;
    quarantinePath?: string;
  };
  failureCode?: LiteratureFailureCode;
  quarantinePath?: string;
  error?: string;
  job?: LiteratureJobRecord;
  counts?: LiteratureJobCounts;
}

async function parseJsonSafe<T>(resp: Response): Promise<T> {
  try {
    return (await resp.json()) as T;
  } catch {
    return { success: false, error: `HTTP ${resp.status}` } as T;
  }
}

export async function fetchInstitutionSession(
  schoolId?: string,
): Promise<LiteratureInstitutionSessionResponse> {
  const trimmed = schoolId?.trim();
  const endpoint = trimmed
    ? `/api/plugins/literature/institution/session?${new URLSearchParams({ schoolId: trimmed }).toString()}`
    : '/api/plugins/literature/institution/session';
  return apiGetJson<LiteratureInstitutionSessionResponse>(endpoint);
}

export async function clearInstitutionSession(
  schoolId?: string,
): Promise<LiteratureClearInstitutionSessionResponse> {
  const trimmed = schoolId?.trim();
  return apiPostJson<LiteratureClearInstitutionSessionResponse>(
    '/api/plugins/literature/institution/session/clear',
    trimmed ? { schoolId: trimmed } : {},
  );
}

export async function openInstitutionLogin(
  input: OpenInstitutionLoginInput = {},
): Promise<OpenInstitutionLoginResponse> {
  const resp = await apiFetch('/api/plugins/literature/institution/open-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await parseJsonSafe<OpenInstitutionLoginResponse>(resp);
  return resp.ok ? data : { ...data, success: false, status: resp.status };
}

export async function openInstitutionExternal(
  url: string,
): Promise<OpenInstitutionExternalResponse> {
  const resp = await apiFetch('/api/plugins/literature/institution/open-external', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const data = await parseJsonSafe<OpenInstitutionExternalResponse>(resp);
  return resp.ok ? data : { ...data, success: false, status: resp.status };
}

export async function resolveInstitutionAccess(
  input: ResolveInstitutionAccessRequest,
): Promise<ResolveInstitutionAccessResponse> {
  return apiPostJson<ResolveInstitutionAccessResponse>(
    '/api/plugins/literature/institution/resolve-access',
    input,
  );
}

export async function fetchZoteroStatus(): Promise<LiteratureZoteroStatusResponse> {
  return apiGetJson<LiteratureZoteroStatusResponse>('/api/plugins/literature/zotero/status');
}

export async function saveLiteratureToZotero(input: {
  workspace: string;
  identifiers?: string[];
}): Promise<SaveLiteratureToZoteroResponse> {
  const resp = await apiFetch('/api/plugins/literature/zotero/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await parseJsonSafe<SaveLiteratureToZoteroResponse>(resp);
  return resp.ok ? data : { ...data, success: false, status: resp.status };
}

export async function prepareLiteratureKb(input: {
  workspace: string;
  identifiers?: string[];
  execute?: boolean;
  sessionSidecarUrl?: string;
}): Promise<PrepareLiteratureKbResponse> {
  const resp = await apiFetch('/api/plugins/literature/kb/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await parseJsonSafe<PrepareLiteratureKbResponse>(resp);
  return resp.ok ? data : { ...data, success: false, status: resp.status };
}

export async function claimLiteratureJobFile(
  jobId: string,
  itemId: string,
  filePath: string,
): Promise<ClaimLiteratureJobFileResponse> {
  const resp = await apiFetch(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/claim-file`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId, filePath }),
    },
  );
  const data = await parseJsonSafe<ClaimLiteratureJobFileResponse>(resp);
  return resp.ok
    ? { ...data, status: resp.status }
    : { ...data, success: false, status: resp.status };
}

export async function resumeLiteratureJob(
  jobId: string,
  options?: LiteratureResumeJobOptions,
): Promise<LiteratureJobActionResponse> {
  const body: LiteratureResumeJobOptions = {
    ...(options?.publisher ? { publisher: options.publisher } : {}),
    ...(options?.includeLoginNeeded !== undefined
      ? { includeLoginNeeded: options.includeLoginNeeded }
      : {}),
    ...(options?.includeRateLimited !== undefined
      ? { includeRateLimited: options.includeRateLimited }
      : {}),
    ...(options?.skipLoginNeeded !== undefined
      ? { skipLoginNeeded: options.skipLoginNeeded }
      : {}),
  };
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/resume`,
    body,
  );
}
