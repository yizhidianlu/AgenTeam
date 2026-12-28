
export type MemoryOwner = 'user' | `team:${string}`
export type MemoryFeed = 'record' | 'plaud'
export type MemoryCategory = 'long_term' | 'topic' | 'journal' | 'profile' | 'note' | 'episode' | 'fact'
export interface MemoryView {
  id: string
  origin: 'profile' | 'team_file' | 'catalog'
  owner: MemoryOwner | `agent_private:${string}` | null
  title: string
  text: string
  category: MemoryCategory
  state: 'active' | 'pending' | 'conflict'
  revision?: string
  teamName?: string
  workspaceId?: string
  path?: string
  locked?: boolean
  lockedText?: string | null
  currentDiskText?: string
  evidenceRemoved?: boolean
  feed?: string
}
export interface MemoryCandidate {
  id: string
  text: string
  status: 'pending'
  proposedOwner: null
  flags: ('suspicious' | 'conflict')[]
  duplicateOf: string | null
  normHash: string
}
export interface MemoryImportResult {
  added: number
  items: MemoryCandidate[]
  filteredSensitiveCount: number
  failures: string[]
}
export interface SourceGrant { teamIds: string[], revision: number }
export interface MemoryPage { items: MemoryView[], total: number, nextCursor: string | null }
export interface MemoryStartup {
  assembledInstructions: string
  startupBlocks: { path: string, content: string, description: string }[]
}
export interface MemoryForgetImpact {
  invalidatedCount: number
  lockedRetainedCount: number
}

export interface MemoryForgetResult extends MemoryForgetImpact {
  ok: true
  affected: number
  preservedLocked: number
}

export interface MemoryExternalSource<T extends MemoryFeed = MemoryFeed> {
  sourceId: T
  authorized: boolean
  readableCount: number
  viaKnowledgeBases: { id: string, name: string }[]
}

export interface MemoryAiView extends MemoryStartup {
  startupRead: MemoryStartup
  searchable: {
    topics: MemoryView[]
    journals: MemoryView[]
    catalog: { id: string, kind: string, feed: string }[]
    boundKnowledgeBases: { id: string, name: string, readySourceCount: number, includedFeeds: string[] }[]
    externalSources: [MemoryExternalSource<'plaud'>, MemoryExternalSource<'record'>]
  }
}
export type MemoryRequest =
  | { action: 'bootstrap' }
  | { action: 'forget_impact', id: string }
  | { action: 'resolve_conflict', identity: string, version: number, expected: string, resolution: 'keep_locked' | 'accept_external' | 'merge', text?: string }
  | { action: 'file_lock_receipts' }
  | { action: 'copy_to_team', id: string, targetWorkspaceId: string, revision: string }
  | { action: 'resolve_conflict', id: string, revision: string, resolution: 'keep_locked' | 'accept_external' | 'merge', text?: string }
  | { action: 'views', owner?: MemoryOwner | 'all', origin?: MemoryView['origin'] | 'all', category?: MemoryCategory | 'all', feed?: MemoryFeed, query?: string, cursor?: string, limit?: number }
  | { action: 'ai_view', workspaceId: string }
  | { action: 'external_prompt_template' | 'candidates_list' | 'source_grants' }
  | { action: 'set_source_grant', sourceId: MemoryFeed, teamIds: string[] }
  | ({ action: 'external_preview' | 'external_stage' } & ({ text: string, format?: 'json' | 'md' } | { zipBase64: string } | { filePath: string }))
  | { action: 'candidate_approve' | 'approve', id: string, owner: MemoryOwner, confirmSuspicious?: boolean }
  | { action: 'candidate_batch_approve', ids: string[], owner: MemoryOwner }
  | { action: 'candidate_dismiss' | 'dismiss' | 'forget', id: string, revision?: string }
  | { action: 'edit' | 'merge', id: string, revision?: string, text: string, locked?: boolean }
  | { action: 'lock', id: string, revision?: string, locked: boolean }
  | { action: 'edit' | 'merge' | 'lock' | 'rollback' | 'resume', identity: string, version: number, expected: string, section?: string, text?: string, locked?: boolean }
  | { action: 'rollback', round: string, id?: string }

export function canBatchApprove(items: MemoryCandidate[]): boolean {
  return items.length > 0 && items.every(item => !item.duplicateOf && !item.flags.length)
}
