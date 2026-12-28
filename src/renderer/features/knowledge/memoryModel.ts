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
export async function loadMemory() {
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
  const teams = new Map<string, string>();
  for (const p of profiles.profiles)
    for (const id of p.workspaceIds ?? []) teams.set('team:' + id, p.teamName || id);
  for (const row of rows)
    if (row.workspaceId && row.teamName) teams.set('team:' + row.workspaceId, row.teamName);
  return {
    rows,
    catalog: catalog.items,
    ...profiles,
    teams: Array.from(teams, ([value, label]) => ({ value, label })),
    candidates: candidates.items,
    privacy,
    feeds,
    access,
  };
}
export type Data = Awaited<ReturnType<typeof loadMemory>>;
export const sources: Record<string, string> = {
  all: 'all',
  plaud: 'plaud',
  record: 'record',
  work: 'work',
  personal: 'personal',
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
