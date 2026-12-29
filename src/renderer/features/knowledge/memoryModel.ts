import { invoke } from '@tauri-apps/api/core';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
export type Profile = {
  identity: string;
  global: boolean;
  teamName?: string;
  workspaceIds?: string[];
  body: string;
  version: number;
  expected: string;
  sections: Record<string, string>;
  lockedSections?: string[];
  conflict?: string;
  external?: string;
  rolledBack?: boolean;
};
export type Catalog = {
  id: string;
  state: string;
  title: string;
  scope?: string;
  removable?: boolean;
  editable?: boolean;
  restorable?: boolean;
  at?: number;
  kb?: string;
  revision?: string;
};
export type EvidenceStatus = 'ok' | 'original_missing' | 'evidence_changed' | 'source_removed';

export type Row = {
  id: string;
  title: string;
  text: string;
  origin: string;
  owner?: string;
  category: string;
  state: string;
  path?: string;
  locked?: boolean;
  lockedText?: string;
  revision?: string;
  feed?: string;
  workspaceId?: string;
  teamName?: string;
  evidenceRefs?: string[];
  evidenceStatus?: EvidenceStatus;
  selfOnly?: boolean;
};

export type ArchiveSummary = {
  totalConversations: number;
  platformCounts: Record<string, number>;
};

export type SourceSettingViaKb = {
  id: string;
  name: string;
  teamIds: string[];
  teamNames: string[];
};

export type SourceEffectiveStatus =
  | 'flowing'
  | 'connected'
  | 'paused'
  | 'plugin_disabled'
  | 'reauthorization_required'
  | 'disconnected';

export type SourceSetting = {
  id: string;
  name: string;
  mode: 'archive' | 'live' | string;
  kind: string;
  delivery: string;
  permissions: string[];
  limits?: { maxBytes: number; maxItems: number };
  deletionPolicy?: string;
  effectiveStatus: SourceEffectiveStatus;
  statusReason: string;
  actionTarget: 'plugin_center' | 'memory_external' | 'team_settings' | string;
  enabled: boolean;
  teamIds: string[];
  revision: number;
  retentionDays: number;
  redactionFields: string[];
  viaKnowledgeBases: SourceSettingViaKb[];
  teamAccessReadOnly: boolean;
  version?: string;
  icon?: string;
  identity?: { externalIdField: string; revisionStrategy: string };
  complianceNote?: string | null;
};

export type CollectedMailSummary = {
  totalCollected: number;
  accountCounts: Record<string, number>;
};

export type WatchedFoldersSummary = {
  totalFolders: number;
  enabledFolders: number;
};

export type ReviewSummary = {
  globalReviewIntervalDays: number | null;
  scheduledItemCount: number;
  dueScheduledCount: number;
};

export type MailLiveSearchRequest = {
  account?: string;
  mailbox?: string;
  query?: string;
  terms?: string[];
  windowDays?: number;
  sinceMs?: number;
  unseenOnly?: boolean;
  limit?: number;
};

export type MailLiveSearchAccountStatus = {
  account: string;
  mailbox: string;
  uidValidity: number;
  count: number;
  error: string | null;
};

export type MailLiveSearchItem = {
  account: string;
  mailbox: string;
  uid: number;
  uidValidity: number;
  remoteId: string;
  subject: string;
  from: string;
  dateMs: number;
  unread: boolean;
  collected: boolean;
  collectedId: string | null;
  untrusted: boolean;
};

export type MailLiveSearchResult = {
  accounts: MailLiveSearchAccountStatus[];
  items: MailLiveSearchItem[];
  total: number;
  untrusted: boolean;
};

export type MailCollectRequest = {
  account: string;
  mailbox: string;
  uid: number;
  uidValidity: number;
};

export type CollectedMailItem = {
  collectedId: string;
  account: string;
  mailbox: string;
  uid: number;
  uidValidity: number;
  remoteId: string;
  subject: string;
  from: string;
  dateMs: number;
  collectedAtMs: number;
  attachmentCount: number;
  poolSourceId: string;
  selfOnly: boolean;
  untrusted: boolean;
};

export type MailCollectResult = {
  alreadyCollected: boolean;
  item: CollectedMailItem;
};

export type CollectedMailListRequest = {
  account?: string;
  fromMs?: number;
  toMs?: number;
  cursor?: string | null;
  limit?: number;
};

export type CollectedMailListResult = {
  items: CollectedMailItem[];
  nextCursor: string | null;
  total: number;
};

export type CollectedMailAttachment = {
  fileName?: string;
  name?: string;
  contentType?: string;
  sizeBytes?: number;
};

export type CollectedMailDetail = CollectedMailItem & {
  to?: string;
  cc?: string;
  replyTo?: string;
  text: string;
  attachments?: CollectedMailAttachment[];
  untrustedWrapper?: string;
};

export type CollectedMailSearchRequest = {
  query: string;
  account?: string;
  limit?: number;
};

export type CollectedMailSearchHit = {
  collectedId: string;
  account: string;
  subject: string;
  from: string;
  dateMs: number;
  snippet: string;
  untrusted: boolean;
};

export type CollectedMailSearchResult = {
  items: CollectedMailSearchHit[];
  total: number;
};

export type MailUncollectResult = {
  collectedId: string;
  uncollected: boolean;
};

export type WatchedFolderSourceKind =
  | 'auto'
  | 'local_folder'
  | 'calendar'
  | 'readwise'
  | 'notion';

export type WatchedFolderConfig = {
  folderId: string;
  path: string;
  pathKey: string;
  label: string;
  sourceKind: WatchedFolderSourceKind | string;
  enabled: boolean;
  createdAtMs: number;
  lastScanAtMs: number | null;
  fileCount: number;
};

export type WatchedFolderAddRequest = {
  path: string;
  label?: string;
  sourceKind?: WatchedFolderSourceKind;
  scanImmediately?: boolean;
};

export type WatchedFolderScanResult = {
  added: number;
  updated: number;
  unchanged: number;
  skipped: number;
  removed: number;
  folders: WatchedFolderConfig[];
};

export type WatchedFolderAddResult = {
  folder: WatchedFolderConfig;
  scan?: WatchedFolderScanResult | null;
};

export type WatchedFolderListResult = {
  folders: WatchedFolderConfig[];
  total: number;
};

export type WatchedFolderRemoveResult = {
  folderId: string;
  removed: boolean;
  retainArchived: boolean;
  purgedSources: number;
};

export type SourceImportSourceId = 'calendar' | 'readwise' | 'notion' | 'local_folder';

export type SourceImportRequest = {
  sourceId: SourceImportSourceId;
  filePath?: string;
  zipBase64?: string;
  text?: string;
  fileName?: string;
};

export type SourceImportDiagnostic = {
  code?: string;
  fileName?: string;
  reason?: string;
  message?: string;
};

export type SourceImportResult = {
  sourceId: string;
  added: number;
  updated: number;
  unchanged: number;
  total: number;
  sourceIds: string[];
  diagnostics: Array<string | SourceImportDiagnostic>;
};

export type EvidenceAuditReason =
  | 'original_missing'
  | 'evidence_changed'
  | 'review_due'
  | 'source_removed';

export type ReviewScheduleItem = {
  intervalDays: number;
  lastReviewedAtMs: number | null;
  nextReviewAtMs: number | null;
};

export type ReviewSchedule = {
  globalReviewIntervalDays: number | null;
  items: Record<string, ReviewScheduleItem>;
};

export type SetReviewScheduleRequest = {
  globalReviewIntervalDays?: number | null;
  entryId?: string;
  intervalDays?: number | null;
};

export type EvidenceAuditRequest = {
  owner?: string;
  reason?: 'all' | EvidenceAuditReason;
};

export type EvidenceAuditItem = {
  id: string;
  title: string;
  owner: string;
  status: string;
  reasons: EvidenceAuditReason[];
  evidenceRefs: string[];
  lastReviewedAtMs: number | null;
  nextReviewAtMs: number | null;
};

export type EvidenceAuditCounts = {
  totalScanned: number;
  needsAttention: number;
  originalMissing: number;
  evidenceChanged: number;
  reviewDue: number;
  sourceRemoved: number;
};

export type EvidenceAuditResult = {
  items: EvidenceAuditItem[];
  counts: EvidenceAuditCounts;
};

export type ConfirmEvidenceReviewResult = {
  id: string;
  decision: 'keep_valid';
  status: string;
  evidenceRefs: string[];
  lastReviewedAtMs: number | null;
  nextReviewAtMs: number | null;
};

export const memoryWave3Client = {
  mailLiveSearch: (request: MailLiveSearchRequest = {}) =>
    invoke<MailLiveSearchResult>('cmd_memory_mail_live_search', { request }),
  mailCollect: (request: MailCollectRequest) =>
    invoke<MailCollectResult>('cmd_memory_mail_collect', { request }),
  mailListCollected: (request: CollectedMailListRequest = {}) =>
    invoke<CollectedMailListResult>('cmd_memory_mail_list_collected', { request }),
  mailGetCollected: (collectedId: string) =>
    invoke<CollectedMailDetail>('cmd_memory_mail_get_collected', { collectedId }),
  mailSearchCollected: (request: CollectedMailSearchRequest) =>
    invoke<CollectedMailSearchResult>('cmd_memory_mail_search_collected', { request }),
  mailUncollect: (collectedId: string) =>
    invoke<MailUncollectResult>('cmd_memory_mail_uncollect', { collectedId }),
  watchedFolderAdd: (request: WatchedFolderAddRequest) =>
    invoke<WatchedFolderAddResult>('cmd_memory_watched_folder_add', { request }),
  watchedFolderList: () =>
    invoke<WatchedFolderListResult>('cmd_memory_watched_folder_list'),
  watchedFolderSetEnabled: (folderId: string, enabled: boolean) =>
    invoke<{ folder: WatchedFolderConfig }>('cmd_memory_watched_folder_set_enabled', {
      folderId,
      enabled,
    }),
  watchedFolderScan: (folderId?: string) =>
    invoke<WatchedFolderScanResult>(
      'cmd_memory_watched_folder_scan',
      folderId ? { folderId } : {},
    ),
  watchedFolderRemove: (folderId: string, retainArchived = true) =>
    invoke<WatchedFolderRemoveResult>('cmd_memory_watched_folder_remove', {
      folderId,
      retainArchived,
    }),
  sourceImport: (request: SourceImportRequest) =>
    invoke<SourceImportResult>('cmd_memory_source_import', { request }),
  evidenceAudit: (request: EvidenceAuditRequest = {}) =>
    invoke<EvidenceAuditResult>('cmd_memory_evidence_audit', { request }),
  getReviewSchedule: () =>
    invoke<ReviewSchedule>('cmd_memory_get_review_schedule'),
  setReviewSchedule: (request: SetReviewScheduleRequest) =>
    invoke<ReviewSchedule>('cmd_memory_set_review_schedule', { request }),
  confirmEvidenceReview: (id: string, decision: 'keep_valid' = 'keep_valid') =>
    invoke<ConfirmEvidenceReviewResult>('cmd_memory_confirm_evidence_review', {
      request: { id, decision },
    }),
};

export function memoryWave3ErrorText(err: unknown, t: (key: string) => string): string {
  const code = knowledgeErrorCode(err);
  switch (code) {
    case 'KB_INVALID_INPUT':
      return t('memory.ui.w3ErrInvalidInput');
    case 'KB_ACCESS_DENIED':
      return t('memory.ui.w3ErrAccessDenied');
    case 'KB_NOT_FOUND':
      return t('memory.ui.w3ErrNotFound');
    case 'KB_LIMIT_EXCEEDED':
      return t('memory.ui.w3ErrLimitExceeded');
    case 'KB_STORE_UNAVAILABLE':
      return t('memory.ui.w3ErrStoreUnavailable');
    default:
      return t('memory.failed');
  }
}

export type SourceSettingUpdateResult = {
  source: SourceSetting;
  revokedTeamIds: string[];
  activeSessionNoticeRequired: boolean;
};

export type ExternalArchiveConversation = {
  archiveId: string;
  platform: string;
  title: string;
  startedAtMs: number;
  updatedAtMs: number;
  messageCount: number;
  extractedAtMs?: number | null;
};

export type ExternalArchiveDiagnostic = {
  code: string;
  fileName?: string;
  reason?: string;
};

export type ExternalArchiveImportPreview = {
  previewOnly: true;
  conversations: ExternalArchiveConversation[];
  diagnostics: ExternalArchiveDiagnostic[];
};

export type ExternalArchiveImportResult = {
  importId: string;
  addedConversations: number;
  updatedConversations: number;
  unchangedConversations: number;
  totalConversations: number;
  archiveIds: string[];
  diagnostics: ExternalArchiveDiagnostic[];
};

export type ExternalArchiveListResult = {
  items: ExternalArchiveConversation[];
  nextCursor?: string | null;
  total: number;
  platformCounts: Record<string, number>;
};

export type ExternalArchiveMessage = {
  id: string;
  role: string;
  text: string;
  createdAtMs?: number;
};

export type ExternalArchiveDetail = {
  archiveId: string;
  platform: string;
  title: string;
  redactedTitle?: string;
  startedAtMs: number;
  updatedAtMs: number;
  messageCount: number;
  extractedAtMs?: number | null;
  messages: ExternalArchiveMessage[];
  untrustedWrapper?: string;
};

export type ExternalArchiveSearchHit = {
  archiveId: string;
  platform: string;
  title: string;
  startedAtMs: number;
  messageIndex: number;
  role: string;
  snippet: string;
};

export type ExternalArchiveSearchResult = {
  items: ExternalArchiveSearchHit[];
  total: number;
};

export type ExternalArchiveExtractDryRun = {
  dryRun: true;
  conversationCount: number;
  messageCount: number;
  estimatedTokens: number;
  maxCandidates: number;
  modelInfo?: string;
};

export type ExternalArchiveExtractResult = {
  dryRun: false;
  extractedCount: number;
  filteredSensitiveCount: number;
  suspiciousCount: number;
  items: Candidate[];
};

export type MemoryExportResult = {
  format: 'markdown' | 'prompt' | 'json';
  exportedAtMs: number;
  itemCount: number;
  rawChatCount: number;
  content: string;
  excludedSensitiveCount?: number;
  redactedCount?: number;
  schemaVersion?: string;
  bundle?: unknown;
};

export type AutoRoundUndoReceipt = {
  roundId: string;
  undoneBlocks: number;
  skippedUserLocked: string[];
  skippedExternalEdits: string[];
  conflicts: string[];
  at: number;
};

export type AutoRoundItem = {
  roundId: string;
  workspaceId: string;
  teamName: string;
  kind: 'memory_auto_update' | 'memory_gardener' | 'memory_molt' | string;
  startedAt: number;
  finishedAt?: number;
  addedCount: number;
  updatedCount: number;
  restoredLocks: number;
  undone: boolean;
  undoReceipt?: AutoRoundUndoReceipt | null;
};
export type Candidate = {
  id: string;
  text: string;
  flags: string[];
  duplicateOf?: string;
};
export type Preview = {
  items: Candidate[];
  filteredSensitiveCount: number;
  failures: string[];
};
export type Request = Record<string, unknown>;
export type Run = (task: () => Promise<unknown>) => Promise<void>;
export type Team = { value: string; label: string };
export type AI = {
  startupBlocks: { path: string; content: string }[];
  searchable: {
    topics: unknown[];
    journals: unknown[];
    catalog: unknown[];
    boundKnowledgeBases: { name: string; readySourceCount: number }[];
    externalSources: {
      sourceId: string;
      authorized: boolean;
      readableCount: number;
      viaKnowledgeBases?: { name: string }[];
    }[];
  };
};
export function center<T = unknown>(action: string, fields: Request = {}) {
  return invoke<T>('memory_center', { request: { action, ...fields } });
}
export function profile(p: Profile, action: string, fields: Request = {}) {
  return invoke('memory_profiles', {
    request: {
      action,
      version: p.version,
      identity: p.identity,
      expected: p.expected,
      ...fields,
    },
  });
}
async function views() {
  const rows: Row[] = [];
  let cursor: string | undefined;
  do {
    const page: { items: Row[]; nextCursor?: string } = await center('views', {
      cursor,
      limit: 50,
    });
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}
type BootstrapPayload = {
  rows: Row[];
  profiles: Profile[];
  proposals: { section: string; operationId: string; text: string }[];
  candidates: Candidate[] | Preview;
  privacy: { locked: boolean };
  feeds: Awaited<ReturnType<typeof knowledgeClient.listFeeds>>;
  access: {
    grants: Record<string, { teamIds: string[] }>;
    knowledgeBases?: {
      name: string;
      includedFeeds: string[];
      teamIds: string[];
    }[];
  };
  catalog: Catalog[];
  archiveSummary?: ArchiveSummary;
  sourceSettings?: SourceSetting[];
  collectedMailSummary?: CollectedMailSummary;
  watchedFoldersSummary?: WatchedFoldersSummary;
  reviewSummary?: ReviewSummary;
};

function isBootstrapPayload(res: unknown): res is BootstrapPayload {
  if (!res || typeof res !== 'object') return false;
  const v = res as Record<string, unknown>;
  return (
    Array.isArray(v.rows) &&
    Array.isArray(v.profiles) &&
    Array.isArray(v.catalog) &&
    !!v.privacy &&
    typeof v.privacy === 'object'
  );
}

function buildMemoryData(
  rows: Row[],
  profiles: {
    profiles: Profile[];
    proposals: { section: string; operationId: string; text: string }[];
  },
  candidates: Candidate[],
  privacy: { locked: boolean },
  feeds: Awaited<ReturnType<typeof knowledgeClient.listFeeds>>,
  access: {
    grants: Record<string, { teamIds: string[] }>;
    knowledgeBases?: {
      name: string;
      includedFeeds: string[];
      teamIds: string[];
    }[];
  },
  catalog: Catalog[],
  archiveSummary: ArchiveSummary = { totalConversations: 0, platformCounts: {} },
  sourceSettings: SourceSetting[] = [],
  collectedMailSummary: CollectedMailSummary = { totalCollected: 0, accountCounts: {} },
  watchedFoldersSummary: WatchedFoldersSummary = { totalFolders: 0, enabledFolders: 0 },
  reviewSummary: ReviewSummary = {
    globalReviewIntervalDays: null,
    scheduledItemCount: 0,
    dueScheduledCount: 0,
  },
) {
  const teams = new Map<string, string>();
  for (const p of profiles.profiles)
    for (const id of p.workspaceIds ?? []) teams.set('team:' + id, p.teamName || id);
  for (const row of rows)
    if (row.workspaceId && row.teamName) teams.set('team:' + row.workspaceId, row.teamName);
  return {
    rows,
    catalog,
    ...profiles,
    teams: Array.from(teams, ([value, label]) => ({ value, label })),
    candidates,
    privacy,
    feeds,
    access,
    archiveSummary,
    sourceSettings,
    collectedMailSummary,
    watchedFoldersSummary,
    reviewSummary,
  };
}

let cachedMemory: ReturnType<typeof buildMemoryData> | undefined;
let vaultEpoch = 0;

export function getCachedMemory(): Data | undefined {
  return cachedMemory;
}

export function clearMemoryCache(): void {
  vaultEpoch += 1;
  cachedMemory = undefined;
}

export async function lockMemoryVault(password: string | null): Promise<boolean> {
  clearMemoryCache();
  const locked = password === null;
  if (locked) {
    window.dispatchEvent(new CustomEvent('memory-vault-changed', { detail: { locked: true } }));
  }
  try {
    return await invoke<boolean>('memory_vault_lock', { password });
  } finally {
    clearMemoryCache();
    window.dispatchEvent(new CustomEvent('memory-vault-changed', { detail: { locked } }));
  }
}

export async function loadMemory() {
  const epoch = vaultEpoch;
  try {
    const boot = await center<unknown>('bootstrap');
    if (isBootstrapPayload(boot)) {
      const candidates = Array.isArray(boot.candidates)
        ? boot.candidates
        : boot.candidates?.items ?? [];
      const data = buildMemoryData(
        boot.rows,
        {
          profiles: boot.profiles,
          proposals: Array.isArray(boot.proposals) ? boot.proposals : [],
        },
        candidates,
        boot.privacy,
        Array.isArray(boot.feeds) ? boot.feeds : [],
        boot.access ?? { grants: {} },
        boot.catalog,
        boot.archiveSummary ?? { totalConversations: 0, platformCounts: {} },
        Array.isArray(boot.sourceSettings) ? boot.sourceSettings : [],
        boot.collectedMailSummary ?? { totalCollected: 0, accountCounts: {} },
        boot.watchedFoldersSummary ?? { totalFolders: 0, enabledFolders: 0 },
        boot.reviewSummary ?? {
          globalReviewIntervalDays: null,
          scheduledItemCount: 0,
          dueScheduledCount: 0,
        },
      );
      if (epoch === vaultEpoch) {
        cachedMemory = data;
      }
      return data;
    }
  } catch (e) {
    if (knowledgeErrorCode(e) !== 'KB_INVALID_INPUT') {
      throw e;
    }
  }
  const [rows, profiles, candidates, privacy, feeds, access, catalog] = await Promise.all([
    views(),
    invoke<{
      profiles: Profile[];
      proposals: { section: string; operationId: string; text: string }[];
    }>('memory_profiles', { request: {} }),
    center<Preview>('candidates_list'),
    center<{ locked: boolean }>('privacy'),
    knowledgeClient.listFeeds(),
    center<{
      grants: Record<string, { teamIds: string[] }>;
      knowledgeBases?: {
        name: string;
        includedFeeds: string[];
        teamIds: string[];
      }[];
    }>('source_grants'),
    center<{ items: Catalog[] }>('list'),
  ]);
  const data = buildMemoryData(
    rows,
    profiles,
    candidates.items,
    privacy,
    feeds,
    access,
    catalog.items,
  );
  if (epoch === vaultEpoch) {
    cachedMemory = data;
  }
  return data;
}
export type Data = Awaited<ReturnType<typeof loadMemory>>;
export const sources: Record<string, string> = {
  all: 'all',
  plaud: 'plaud',
  record: 'record',
  mail: 'mail',
};
export const sections: Record<string, string> = {
  basic: 'basic',
  background: 'background',
  communication: 'communication',
  working_style: 'workingStyle',
  preferences: 'preferences',
  writing_style: 'writingStyle',
  observations: 'observations',
  sources: 'sources',
};
export function isFeed(row: Row) {
  return row.feed === 'plaud' || row.feed === 'record';
}
