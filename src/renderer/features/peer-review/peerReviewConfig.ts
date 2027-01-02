import { useSyncExternalStore } from 'react';

import {
  resolveAdvisoryProjectAdaptationMode,
  isModeratorSeat,
} from '../../../shared/advisoryTeamPolicy';
import {
  buildPeerReviewSeatSpecs,
  type PeerReviewSeatSnapshotResult,
  type SessionTargetSource,
} from '../../../shared/employeeEffectiveTarget';
import type {
  PeerReviewRoundMode,
  PeerReviewRun,
  PeerReviewSeatSpec,
} from '../../../shared/types/peer-review';
import type { RuntimeType } from '../../../shared/types/runtime';

import type { EmployeeRecord } from '@/config/services/employeeService';
import type { AgentConfig } from '../../../shared/types/agent';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { isProjectActiveForUser, type Project } from '../../../shared/config-types';
import type { Message } from '@/types/chat';

import { isPeerReviewExecuting } from './peerReviewRunStore';

export interface PeerReviewPreferences {
  linkedTeamId: string | null;
  roundMode: PeerReviewRoundMode;
  pinned: boolean;
  seatsByTeam?: Record<string, string[]>;
}

const STORAGE_KEY = 'agenteam.peerReview.preferences.v1';

const DEFAULT_PREFERENCES: PeerReviewPreferences = {
  linkedTeamId: null,
  roundMode: 'two_round',
  pinned: false,
};

const listeners = new Set<() => void>();
let cachedPrefs: PeerReviewPreferences = readStoredPreferences();

function readStoredPreferences(): PeerReviewPreferences {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<PeerReviewPreferences>;
    return {
      linkedTeamId:
        typeof parsed.linkedTeamId === 'string' && parsed.linkedTeamId.trim()
          ? parsed.linkedTeamId.trim()
          : null,
      roundMode: parsed.roundMode === 'one_round' ? 'one_round' : 'two_round',
      pinned: parsed.pinned === true,
      seatsByTeam: Object.fromEntries(Object.entries(parsed.seatsByTeam ?? {}).filter(([, ids]) =>
        Array.isArray(ids) && ids.every(id => typeof id === 'string'))),
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function writeStoredPreferences(next: PeerReviewPreferences): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  cachedPrefs = next;
  for (const listener of [...listeners]) {
    listener();
  }
  return true;
}

export function getPeerReviewPreferences(): PeerReviewPreferences {
  return cachedPrefs;
}

export function updatePeerReviewPreferences(patch: Partial<PeerReviewPreferences>): PeerReviewPreferences {
  persistPeerReviewPreferences(patch);
  return cachedPrefs;
}

export function persistPeerReviewPreferences(
  patch: Partial<PeerReviewPreferences>,
): boolean {
  const next: PeerReviewPreferences = {
    linkedTeamId:
      patch.linkedTeamId !== undefined ? patch.linkedTeamId : cachedPrefs.linkedTeamId,
    roundMode: patch.roundMode ?? cachedPrefs.roundMode,
    seatsByTeam: patch.seatsByTeam ?? cachedPrefs.seatsByTeam,
    pinned: patch.pinned !== undefined ? patch.pinned : cachedPrefs.pinned,
  };
  return writeStoredPreferences(next);
}

/** Test helper: reset in-memory & storage preferences. */
export function resetPeerReviewPreferencesForTest(): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  cachedPrefs = { ...DEFAULT_PREFERENCES };
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePeerReviewPreferences(): PeerReviewPreferences {
  return useSyncExternalStore(subscribePreferences, getPeerReviewPreferences);
}

/** Total model calls for a peer review run: seats * rounds + 1 synthesis call. */
export function estimatePeerReviewCalls(
  seatCount: number,
  roundMode: PeerReviewRoundMode,
): number {
  const rounds = roundMode === 'two_round' ? 2 : 1;
  return Math.max(0, seatCount) * rounds + 1;
}

export interface AdvisoryTeamCandidate {
  teamId: string;
  projectId: string;
  name: string;
  workspacePath: string;
  isAdvisoryTemplate: boolean;
  employees: EmployeeRecord[];
  moderatorEmployee: EmployeeRecord | null;
  snapshot: PeerReviewSeatSnapshotResult;
}

function matchesTeamIdentity(
  employee: EmployeeRecord,
  teamIds: ReadonlySet<string>,
): boolean {
  return teamIds.has(employee.teamAgentId);
}

/**
 * Resolves existing teams that can be explicitly linked as an advisory panel
 * without touching any soul or rule files on disk. Moderator seats are excluded
 * from voting seats by default via `buildPeerReviewSeatSpecs`.
 */
export function resolveAdvisoryTeamCandidates(params: {
  projects: readonly Project[];
  agents: readonly AgentConfig[];
  employees: readonly EmployeeRecord[];
  activeSessionsById?: ReadonlyMap<string, SessionTargetSource> | Record<string, SessionTargetSource>;
}): AdvisoryTeamCandidate[] {
  const projects: readonly Project[] = Array.isArray(params.projects) ? params.projects : [];
  const agents: readonly AgentConfig[] = Array.isArray(params.agents) ? params.agents : [];
  const employees: readonly EmployeeRecord[] = Array.isArray(params.employees) ? params.employees : [];
  const sessions = params.activeSessionsById;
  const activeSessionsById = sessions && typeof sessions === 'object' && !Array.isArray(sessions)
    ? sessions : undefined;
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const candidates: AdvisoryTeamCandidate[] = [];

  for (const project of projects) {
    const mode = resolveAdvisoryProjectAdaptationMode(project);
    if (!mode) continue;
    const agent =
      (project.agentId ? agentsById.get(project.agentId) : undefined) ??
      agentsById.get(project.id);
    const teamId = agent?.id ?? project.agentId ?? project.id;
    const identitySet = new Set<string>([project.id, teamId]);
    if (project.agentId) identitySet.add(project.agentId);

    const teamEmployees = employees.filter((emp) => matchesTeamIdentity(emp, identitySet));

    const snapshot = buildPeerReviewSeatSpecs({
      employees: teamEmployees.map(e => ({ ...e, isCoordinator: isLeaderEmployee(e) })),
      activeSessionsById,
      teamDefaultRuntime: (agent?.runtime ?? 'builtin') as RuntimeType,
      teamDefaultProviderId: agent?.providerId ?? project.providerId ?? null,
      teamDefaultModel: agent?.model ?? project.model ?? null,
    });

    const moderatorEmployee = teamEmployees.find(isLeaderEmployee) ?? teamEmployees.find(isModeratorSeat) ?? null;
    candidates.push({
      teamId,
      projectId: project.id,
      name: project.displayName || project.name,
      workspacePath: project.path,
      isAdvisoryTemplate: mode === 'advisory_template',
      employees: teamEmployees,
      moderatorEmployee,
      snapshot,
    });
  }

  return candidates.sort((a, b) => a.name.localeCompare(b.name));
}

export function buildSynthesizerSeat(params: {
  candidate: AdvisoryTeamCandidate;
  fallbackRuntime?: string;
  fallbackProviderId?: string | null;
  fallbackModelId?: string | null;
  fallbackReasoningEffort?: string | null;
  fallbackName: string;
}): PeerReviewSeatSpec {
  const {
    candidate,
    fallbackRuntime,
    fallbackProviderId,
    fallbackModelId,
    fallbackReasoningEffort,
    fallbackName,
  } = params;
  const mod = candidate.moderatorEmployee;
  if (mod) {
    const target = mod.defaultTarget;
    const hasExplicitTarget = Boolean(
      target?.model?.trim() ||
        target?.providerId?.trim() ||
        (target?.runtime?.trim() && target.runtime.trim() !== 'builtin'),
    );
    const rawEffort = target?.reasoningEffort?.trim();
    const normalizedEffort = rawEffort && rawEffort !== 'default' ? rawEffort : null;
    return {
      seatId: mod.id,
      employeeId: mod.id,
      displayName: mod.name,
      runtime: target?.runtime?.trim() || fallbackRuntime || 'builtin',
      providerId: hasExplicitTarget
        ? (target?.providerId?.trim() || null)
        : (target?.providerId?.trim() || fallbackProviderId || null),
      modelId: hasExplicitTarget
        ? (target?.model?.trim() || null)
        : (target?.model?.trim() || fallbackModelId || null),
      reasoningEffort: hasExplicitTarget
        ? normalizedEffort
        : (normalizedEffort ?? fallbackReasoningEffort ?? null),
      votingEnabled: false,
      roleLabel: mod.roleTitle ?? null,
    };
  }
  return {
    seatId: `synthesizer-${candidate.teamId}`,
    employeeId: candidate.snapshot.seats[0]?.employeeId ?? candidate.teamId,
    displayName: fallbackName,
    runtime: fallbackRuntime ?? 'builtin',
    providerId: fallbackProviderId ?? null,
    modelId: fallbackModelId ?? null,
    reasoningEffort: fallbackReasoningEffort ?? null,
    votingEnabled: false,
    roleLabel: null,
  };
}

/**
 * Builds a bounded context packet for peer-review seats from recent transcript
 * messages plus the new user question. Paths are normalized to forward slashes
 * per ISS-041 D4-A.
 */
export function buildPeerReviewContextPacket(
  userPrompt: string,
  messages: readonly Pick<Message, 'role' | 'content'>[],
  maxHistoryChars = 6000,
): string {
  const recentLines: string[] = [];
  let usedChars = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const raw =
      typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? msg.content
              .filter((block) => block.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text?.trim() ?? '')
              .filter(Boolean)
              .join('\n')
          : '';
    if (!raw || /<(?:system-reminder|agenteam-session-event)\b/i.test(raw)) continue;
    const prefix = msg.role === 'user' ? 'User' : 'Assistant';
    const entry = `${prefix}: ${raw}`;
    if (usedChars + entry.length > maxHistoryChars) {
      if (recentLines.length === 0) {
        recentLines.unshift(entry.slice(0, maxHistoryChars));
      }
      break;
    }
    recentLines.unshift(entry);
    usedChars += entry.length;
  }

  const sections: string[] = [];
  if (recentLines.length > 0) {
    sections.push(`## Recent Conversation Context\n${recentLines.join('\n\n')}`);
  }
  sections.push(`## Current Question for Peer Review\n${userPrompt.trim()}`);
  return sections.join('\n\n');
}

export type PeerReviewStopAction = 'stop_main_turn' | 'cancel_peer_review' | 'none';

/**
 * ISS-041 D2-A:
 * - When the main model is actively running a concurrent turn, Stop ONLY stops
 *   the main model turn and never kills a background peer review.
 * - When the main model is idle while waiting for an executing peer review,
 *   Stop cascades to cancel the executing peer review.
 */
export function resolvePeerReviewStopAction(params: {
  isMainTurnBusy: boolean;
  activeExecutingRun: PeerReviewRun | null | undefined;
}): PeerReviewStopAction {
  if (params.isMainTurnBusy) {
    return 'stop_main_turn';
  }
  if (params.activeExecutingRun && isPeerReviewExecuting(params.activeExecutingRun)) {
    return 'cancel_peer_review';
  }
  return 'none';
}

import { ALLOWED_IMAGE_MIME_TYPES, USER_IMAGE_ATTACHMENT_MAX_BYTES, USER_IMAGE_ATTACHMENT_MAX_COUNT } from '../../../shared/fileTypes';
import type { ImageAttachment } from '@/components/chat-input/types';

export function attachmentSignature(images: ImageAttachment[] = [], text = '') {
  return JSON.stringify([images.map(i => [i.id, i.relativePath, i.file?.lastModified, i.sizeBytes ?? i.file?.size]),
    text.match(/(?:^|\s)@(?:"[^"]+"|\S+)/g)]);
}

export function reviewVisionSummary(seats: PeerReviewSeatSpec[], supports: (s: PeerReviewSeatSpec) => boolean) {
  const unsupported = seats.filter(s => !supports(s));
  return { supported: seats.length > 0 && !unsupported.length, unsupported };
}

export type PeerReviewSendCheck =
  | { kind: 'passthrough' }
  | { kind: 'reject'; reasonKey: 'peerReview.toggle.attachments' | 'peerReview.toggle.busy' }
  | { kind: 'start_review' };

/**
 * Determines whether sending a composer message should launch a peer review.
 * Decision turns (`isDecisionTurn: true`) NEVER re-trigger a new review.
 */
export function evaluatePeerReviewSend(params: {
  armed: boolean;
  isDecisionTurn?: boolean;
  hasAttachments: boolean;
  images?: ImageAttachment[];
  activeExecutingRun: PeerReviewRun | null | undefined;
}): PeerReviewSendCheck {
  if (!params.armed || params.isDecisionTurn) {
    return { kind: 'passthrough' };
  }
  if (params.activeExecutingRun && isPeerReviewExecuting(params.activeExecutingRun)) {
    return { kind: 'reject', reasonKey: 'peerReview.toggle.busy' };
  }
  const images = params.images ?? [];
  if ((params.hasAttachments && !images.length) || images.length > USER_IMAGE_ATTACHMENT_MAX_COUNT ||
      images.some(i => !ALLOWED_IMAGE_MIME_TYPES.includes(i.mimeType ?? i.file?.type) ||
        (i.sizeBytes ?? i.file.size) > USER_IMAGE_ATTACHMENT_MAX_BYTES) ||
      images.reduce((sum, i) => sum + (i.sizeBytes ?? i.file.size), 0) > 32 * 1024 ** 2) {
    return { kind: 'reject', reasonKey: 'peerReview.toggle.attachments' };
  }
  return { kind: 'start_review' };
}

export function otherReviewTeams(projects: readonly Project[] | undefined, query = ''): Project[] {
  if (!Array.isArray(projects)) return [];
  const q = query.trim().toLowerCase();
  return projects.filter((p: Project) => isProjectActiveForUser(p) && !resolveAdvisoryProjectAdaptationMode(p)
    && (p.name.toLowerCase().includes(q) || p.displayName?.toLowerCase().includes(q)));
}

export function usableSeat(seat: Pick<PeerReviewSeatSpec, 'runtime'|'providerId'|'modelId'>) {
  return seat.runtime !== 'builtin' || !!(seat.providerId?.trim() && seat.modelId?.trim());
}

export function usableReviewIds(team: AdvisoryTeamCandidate) {
  return team.snapshot.seats.filter(usableSeat).map(s=>s.employeeId);
}

export function selectedReviewIds(team: AdvisoryTeamCandidate) {
  const saved = cachedPrefs.seatsByTeam?.[team.teamId];
  const usable = usableReviewIds(team);
  if (!Array.isArray(saved)) return usable;
  return team.employees.filter(e => {
    if (!saved.includes(e.id) || e.id === team.moderatorEmployee?.id) return false;
    if (usable.includes(e.id)) return true;
    const target = e.defaultTarget;
    return team.snapshot.excludedModeratorIds.includes(e.id) && usableSeat({
      runtime:target?.runtime ?? 'builtin', providerId:target?.providerId ?? null, modelId:target?.model ?? null
    });
  }).map(e=>e.id);
}
