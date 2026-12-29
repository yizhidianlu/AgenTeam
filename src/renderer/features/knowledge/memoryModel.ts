import { invoke } from '@tauri-apps/api/core';
import { knowledgeClient } from './knowledgeClient';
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
};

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
      );
      if (epoch === vaultEpoch) {
        cachedMemory = data;
      }
      return data;
    }
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
    if (code !== 'KB_INVALID_INPUT') {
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
