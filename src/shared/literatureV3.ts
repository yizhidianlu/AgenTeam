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

// ─── Stage B (#137-B): Federated Union Search, 4-Layer Adapters, Institution, Zotero & KB ───

export type LiteratureVersionKind = 'published' | 'accepted_manuscript' | 'preprint';

export interface LiteratureRetractionNotice {
  doi?: string;
  type: string;
  label?: string;
  updatedAt?: string;
}

export interface LiteratureRetractionAlert {
  isRetracted: boolean;
  hasCorrection: boolean;
  updateTypes: string[];
  notices: LiteratureRetractionNotice[];
}

export interface LiteraturePaperMetrics {
  citedByCount?: number;
  isOa?: boolean;
  oaStatus?: string;
  venueType?: string;
}

export type LiteratureSearchSourceStatusKind = 'ok' | 'rate_limited' | 'error' | 'skipped';

export interface LiteratureSearchSourceStatus {
  source: string;
  status: LiteratureSearchSourceStatusKind;
  count: number;
  retryAfterSeconds?: number;
  warningMessage?: string;
  nextCursor?: string;
}

export interface LiteratureSourceRecordRef {
  source: string;
  recordId: string;
  url?: string;
}

export interface LiteratureSearchCandidate {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  journal?: string;
  publisher?: string;
  abstract?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  landingUrl?: string;
  oaPdfUrls: string[];
  linkOutUrls?: string[];
  sourceArchiveUrl?: string;
  versionKind?: LiteratureVersionKind;
  sourceRecords: LiteratureSourceRecordRef[];
  retractionAlert?: LiteratureRetractionAlert;
  metrics?: LiteraturePaperMetrics;
}

export interface LiteratureSearchResponse {
  query: string;
  discipline: string;
  queriedSources: string[];
  sourceStatuses: LiteratureSearchSourceStatus[];
  partial: boolean;
  rateLimited: boolean;
  retryAfterSeconds?: number;
  warningMessage?: string;
  nextCursor?: string;
  total: number;
  results: LiteratureSearchCandidate[];
}

export type LiteratureAdapterEngineKind =
  | 'pmc_jats_xml'
  | 'arxiv_repository'
  | 'direct_oa_http'
  | 'official_tdm_api'
  | 'playwright_visible_institution'
  | 'visible_human_click_handoff'
  | 'external_browser_manual_claim';

export interface LiteratureJournalOverride {
  journalPattern: string;
  displayName: string;
  isGoldOa?: boolean;
  pdfPathHint?: string;
}

export interface LiteratureAdapterResolution {
  engine: LiteratureAdapterEngineKind;
  platformId: string;
  platformName: string;
  publisherId: string;
  rateLimitBucket: string;
  logicalHost: string;
  networkHost: string;
  isProxied: boolean;
  capabilities: LiteraturePlatformCapabilities;
  journalOverride?: LiteratureJournalOverride;
  planSteps: LiteratureAdapterEngineKind[];
}

export interface LiteratureZoteroStatus {
  running: boolean;
  connectorAvailable: boolean;
  localApiEnabled: boolean;
  version?: string;
}

export interface LiteratureZoteroItem {
  key: string;
  itemType: string;
  title: string;
  doi?: string;
  date?: string;
  creators: string[];
  localPdfPaths?: string[];
}
