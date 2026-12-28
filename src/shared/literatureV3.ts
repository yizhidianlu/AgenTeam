/**
 * Shared contracts for Literature v3 Stage A (#137-A):
 * - 8+1 access state machine (`LiteratureAccessState`)
 * - 5-tier platform capability matrix (`LiteraturePlatformCapabilities`)
 * - 1B browser engine probe & 2B institution session contracts
 * - Supplement manifest & source attempt telemetry contracts
 * - OpenAlex >50 DOI batch resolution contract
 */

export const LITERATURE_ACCESS_STATES = [
  'AUTH_REQUIRED',
  'AUTH_EXPIRED',
  'NOT_ENTITLED',
  'READ_ONLY',
  'CHALLENGE_REQUIRED',
  'POLICY_RESTRICTED',
  'RATE_LIMITED',
  'VERIFIED',
  'NEEDS_REVIEW',
] as const;

export type LiteratureAccessState = (typeof LITERATURE_ACCESS_STATES)[number];

export interface LiteraturePlatformCapabilities {
  platformId: string;
  discover: boolean;
  read: boolean;
  download: boolean;
  automatedDownload: boolean;
  bulkDownload: boolean;
  requiresVisibleHumanClick?: boolean;
  reason?: string;
}

export type LiteratureBrowserEngineKind =
  | 'system_chrome'
  | 'system_edge'
  | 'managed_chromium';

export type LiteratureBrowserEnginePreference =
  | 'auto'
  | LiteratureBrowserEngineKind;

export interface LiteratureBrowserEngineProbe {
  engine: LiteratureBrowserEngineKind;
  available: boolean;
  executablePath?: string;
  source: 'system' | 'managed';
  reason?: string;
}

export interface LiteratureBrowserProbeSummary {
  selected: LiteratureBrowserEngineProbe | null;
  probes: LiteratureBrowserEngineProbe[];
  errorCode?: 'BROWSER_KERNEL_UNAVAILABLE';
  errorMessage?: string;
}

export type LiteratureSessionPersistenceMode = 'shared' | 'ephemeral';

export interface LiteratureInstitutionSessionStatus {
  schoolId: string;
  authEpoch: number;
  sessionReady: boolean;
  activeContextOpen: boolean;
  persistence: LiteratureSessionPersistenceMode;
  activeEngine?: LiteratureBrowserEngineKind;
  profileDir?: string;
  availableEngines: LiteratureBrowserEngineProbe[];
  legacyProfileDetected?: boolean;
}

export interface LiteratureSupplementRecord {
  fileName: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  mimeType?: string;
  sourceUrl?: string;
  addedAt: string;
}

export interface LiteratureSupplementManifest {
  version: number;
  paperStem: string;
  updatedAt: string;
  supplements: LiteratureSupplementRecord[];
}

export type LiteratureSourceAttemptStage =
  | 'pmc_jats'
  | 'open_access'
  | 'publisher_tdm'
  | 'institution_browser'
  | 'manual_claim';

export interface LiteratureSourceAttemptRecord {
  id?: number;
  jobId: string;
  itemId: string;
  stage: LiteratureSourceAttemptStage;
  sourceName: string;
  authEpoch: number;
  httpStatus?: number | null;
  accessState?: LiteratureAccessState | null;
  outcome: 'succeeded' | 'failed' | 'skipped' | 'rate_limited' | 'challenge' | 'auth_needed';
  reason?: string;
  attemptedAt: string;
}

export interface LiteratureBatchResolvedWork {
  inputDoi: string;
  doi: string;
  title?: string;
  year?: number | null;
  authors: string[];
  journal?: string;
  publisher?: string;
  pmid?: string;
  pmcid?: string;
  landingUrl?: string;
  oaPdfUrls: string[];
}

export interface LiteratureBatchResolveFailure {
  batchIndex: number;
  offset: number;
  count: number;
  status: number;
  retryAfterSeconds?: number;
  error: string;
}

export interface LiteratureBatchResolveResult {
  totalRequested: number;
  batchCount: number;
  partial: boolean;
  rateLimited: boolean;
  retryAfterSeconds?: number;
  retryAfterIso?: string;
  resumeFromOffset?: number;
  resolved: LiteratureBatchResolvedWork[];
  unresolved: string[];
  unqueriedDois: string[];
  failedBatches: LiteratureBatchResolveFailure[];
  warningMessage?: string;
}
