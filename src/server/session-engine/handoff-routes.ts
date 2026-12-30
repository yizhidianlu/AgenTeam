import type { SessionData, SessionMetadata } from '../types/session';
import {
  isFixedEmployeeRecord,
  type FixedEmployeeCandidate,
} from '../../shared/activeEmployee';
import {
  buildOfflineHandoffPacket,
  isHandoffRuntimeStateActive,
  validateCustomHandoffPacket,
  validateHandoffEligibility,
  type HandoffRuntimeState,
} from './handoff-packet';

export interface HandoffRouteResult {
  status: number;
  body: Record<string, unknown>;
}

export interface HandoffRuntimeEngineLike {
  getRuntimeIdentity: () => { sessionId: string; boundSessionId?: string };
  getLiveSessionState: () => {
    sessionState?: string | null;
    isBusy?: boolean;
    waitingForUser?: boolean;
    hasBackgroundWork?: boolean;
  };
  getQueuedWorkSnapshot?: () => readonly unknown[];
}

export type HandoffRemoteActivityQuery = (
  sessionId: string,
) => Promise<HandoffRuntimeState | undefined>;

/**
 * Resolves the live runtime state of `targetSessionId` for offline handoff
 * eligibility checks.
 * - Same-tab Sidecar: reads directly from the local SessionEngine when
 *   `identity.sessionId` or `identity.boundSessionId` matches.
 * - Cross-tab Sidecar: falls back to an optional lightweight read-only
 *   management query when the target session is hosted elsewhere.
 */
export async function resolveHandoffRuntimeState(
  targetSessionId: string,
  engine: HandoffRuntimeEngineLike,
  queryRemoteActivity?: HandoffRemoteActivityQuery,
): Promise<HandoffRuntimeState | undefined> {
  const normalizedTarget = targetSessionId.trim();
  if (!normalizedTarget) return undefined;

  const identity = engine.getRuntimeIdentity();
  if (
    identity.sessionId === normalizedTarget
    || identity.boundSessionId === normalizedTarget
  ) {
    const live = engine.getLiveSessionState();
    const queued = engine.getQueuedWorkSnapshot?.();
    return {
      sessionState: live.sessionState,
      isBusy: live.isBusy === true,
      waitingForUser: live.waitingForUser === true,
      hasBackgroundWork: live.hasBackgroundWork === true,
      hasQueuedWork: Array.isArray(queued) && queued.length > 0,
    };
  }

  if (queryRemoteActivity) {
    try {
      return await queryRemoteActivity(normalizedTarget);
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Creates a lightweight read-only remote activity query backed by the Rust
 * management API (`/api/session/text-page` with `projection: 'activity'`).
 * Safely degrades to `undefined` when no management host is active.
 */
export function createManagementSessionActivityQuery(
  callManagementApi: (
    path: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => Promise<Record<string, unknown>>,
  isAvailable: () => boolean,
): HandoffRemoteActivityQuery {
  return async (sessionId: string) => {
    if (!isAvailable()) return undefined;
    try {
      const result = await callManagementApi(
        '/api/session/text-page',
        'POST',
        { sessionId, projection: 'activity' },
        { timeoutMs: 5_000 },
      );
      if (result.ok === false) {
        if (result.code === 'session_owner_starting') {
          return { sessionState: 'starting', isBusy: true };
        }
        if (
          result.code === 'session_owner_unavailable'
          || result.code === 'session_not_found'
        ) {
          return { sessionState: 'idle', isBusy: false };
        }
        return undefined;
      }
      if (result.ok === true && result.active === false) {
        return { sessionState: 'idle', isBusy: false };
      }
      if (result.ok === true && result.active === true) {
        const response = result.result as
          | { success?: boolean; session?: { state?: unknown } }
          | undefined;
        const st = response?.session?.state;
        if (response?.success === true && typeof st === 'string' && st.trim().length > 0) {
          return {
            sessionState: st,
            isBusy: isHandoffRuntimeStateActive({ sessionState: st }),
          };
        }
        // Active sidecar returned an invalid/failed inner response: fail closed.
        return { sessionState: 'running', isBusy: true };
      }
    } catch {
      // Safe degrade when management host is unavailable or times out.
    }
    return undefined;
  };
}

export interface HandoffPreviewRouteDeps {
  getSessionData: (sessionId: string) => Promise<SessionData | null>;
  isHistoryVisibleSession: (session: SessionMetadata) => boolean;
  findBoundEmployeeId: (sessionId: string, meta?: SessionMetadata) => Promise<string | undefined>;
  employeeIdVerified?: boolean;
  getSessionRuntimeState?: (
    sessionId: string,
  ) => Promise<HandoffRuntimeState | undefined> | HandoffRuntimeState | undefined;
}

/**
 * Resolves whether a session is bound to a true fixed employee desk (as opposed
 * to an auto-promoted ordinary desktop session or its continuation chain).
 */
export function resolveBoundFixedEmployeeId(
  session: SessionMetadata,
  lookup: {
    findByActiveSessionId: (sessionId: string) => FixedEmployeeCandidate | undefined;
    getById: (employeeId: string) => FixedEmployeeCandidate | undefined;
  },
): string | undefined {
  const byActive = lookup.findByActiveSessionId(session.id);
  if (byActive && isFixedEmployeeRecord(byActive)) {
    return byActive.id;
  }

  const rawMetaEmpId = session.employeeId?.trim();
  if (!rawMetaEmpId) return undefined;

  const byMeta = lookup.getById(rawMetaEmpId);
  if (byMeta) {
    return isFixedEmployeeRecord(byMeta) ? byMeta.id : undefined;
  }

  if (
    rawMetaEmpId.startsWith('emp-')
    || (
      rawMetaEmpId !== session.id.trim()
      && rawMetaEmpId !== session.continuationOf?.sessionId?.trim()
    )
  ) {
    return rawMetaEmpId;
  }
  return undefined;
}

export interface HandoffCreateRouteDeps extends HandoffPreviewRouteDeps {
  continuationBirthFields: (
    predecessor: SessionMetadata,
    atIso: string,
  ) => Partial<SessionMetadata>;
  createSession: (
    agentDir: string,
    snapshot: Partial<SessionMetadata>,
  ) => Promise<SessionMetadata>;
  publishSessionForHandoff: (sessionId: string) => Promise<boolean>;
  deleteSessionOnRollback: (sessionId: string) => void;
  nowIso?: () => string;
}

function decodeSessionIdParam(rawEncodedId: string): { ok: true; sessionId: string } | { ok: false; result: HandoffRouteResult } {
  try {
    const sessionId = decodeURIComponent(rawEncodedId);
    if (!sessionId.trim()) {
      return { ok: false, result: { status: 400, body: { success: false, error: 'Invalid session ID.' } } };
    }
    return { ok: true, sessionId };
  } catch {
    return { ok: false, result: { status: 400, body: { success: false, error: 'Invalid session ID.' } } };
  }
}

/**
 * Pure route handler for `GET /api/sessions/:id/handoff-preview`.
 * 0 LLM calls; strictly read-only on the source session.
 */
export async function handleHandoffPreviewRequest(
  rawEncodedSessionId: string,
  deps: HandoffPreviewRouteDeps,
): Promise<HandoffRouteResult> {
  const decoded = decodeSessionIdParam(rawEncodedSessionId);
  if (!decoded.ok) return decoded.result;

  const sourceData = await deps.getSessionData(decoded.sessionId);
  if (!sourceData || !deps.isHistoryVisibleSession(sourceData)) {
    return { status: 404, body: { success: false, error: 'Session not found.' } };
  }

  const boundEmployeeId = await deps.findBoundEmployeeId(sourceData.id, sourceData);
  const runtimeState = await deps.getSessionRuntimeState?.(sourceData.id);
  const eligibility = validateHandoffEligibility(sourceData, {
    boundEmployeeId,
    employeeIdVerified: deps.employeeIdVerified,
    sessionState: runtimeState?.sessionState,
    isBusy: runtimeState?.isBusy,
    waitingForUser: runtimeState?.waitingForUser,
    hasBackgroundWork: runtimeState?.hasBackgroundWork,
    hasQueuedWork: runtimeState?.hasQueuedWork,
  });
  if (!eligibility.allowed) {
    return {
      status: 400,
      body: {
        success: false,
        code: eligibility.code ?? 'HANDOFF_UNSUPPORTED',
        error: eligibility.error ?? 'Session does not support offline handoff.',
      },
    };
  }

  const packet = buildOfflineHandoffPacket(sourceData, sourceData.messages ?? []);
  return {
    status: 200,
    body: {
      success: true,
      ...packet,
    },
  };
}

/**
 * Pure route handler for `POST /api/sessions/:id/handoff`.
 * Creates a continuation session with the bounded 0-LLM state packet while
 * leaving the source session 100% read-only and unmodified.
 */
export async function handleHandoffCreateRequest(
  rawEncodedSessionId: string,
  rawBodyText: string,
  deps: HandoffCreateRouteDeps,
): Promise<HandoffRouteResult> {
  const decoded = decodeSessionIdParam(rawEncodedSessionId);
  if (!decoded.ok) return decoded.result;

  let body: { packetMarkdown?: unknown } = {};
  if (rawBodyText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawBodyText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 400, body: { success: false, error: 'Invalid JSON payload.' } };
      }
      body = parsed as { packetMarkdown?: unknown };
    } catch {
      return { status: 400, body: { success: false, error: 'Invalid JSON payload.' } };
    }
  }

  const sourceData = await deps.getSessionData(decoded.sessionId);
  if (!sourceData || !deps.isHistoryVisibleSession(sourceData)) {
    return { status: 404, body: { success: false, error: 'Session not found.' } };
  }

  const boundEmployeeId = await deps.findBoundEmployeeId(sourceData.id, sourceData);
  const runtimeState = await deps.getSessionRuntimeState?.(sourceData.id);
  const eligibility = validateHandoffEligibility(sourceData, {
    boundEmployeeId,
    employeeIdVerified: deps.employeeIdVerified,
    sessionState: runtimeState?.sessionState,
    isBusy: runtimeState?.isBusy,
    waitingForUser: runtimeState?.waitingForUser,
    hasBackgroundWork: runtimeState?.hasBackgroundWork,
    hasQueuedWork: runtimeState?.hasQueuedWork,
  });
  if (!eligibility.allowed) {
    return {
      status: 400,
      body: {
        success: false,
        code: eligibility.code ?? 'HANDOFF_UNSUPPORTED',
        error: eligibility.error ?? 'Session does not support offline handoff.',
      },
    };
  }

  let resolvedPacketMarkdown: string;
  if (body.packetMarkdown !== undefined && body.packetMarkdown !== null) {
    if (typeof body.packetMarkdown !== 'string') {
      return { status: 400, body: { success: false, error: 'packetMarkdown must be a string.' } };
    }
    const customPacket = body.packetMarkdown.trim();
    if (customPacket.length > 0) {
      const check = validateCustomHandoffPacket(customPacket);
      if (!check.ok) {
        return {
          status: 400,
          body: {
            success: false,
            code: check.code ?? 'PACKET_TOO_LARGE',
            error: check.error ?? 'Handoff packet exceeds maximum size.',
          },
        };
      }
      resolvedPacketMarkdown = customPacket;
    } else {
      resolvedPacketMarkdown = buildOfflineHandoffPacket(sourceData, sourceData.messages ?? []).packetMarkdown;
    }
  } else {
    resolvedPacketMarkdown = buildOfflineHandoffPacket(sourceData, sourceData.messages ?? []).packetMarkdown;
  }

  const nowIso = (deps.nowIso ?? (() => new Date().toISOString()))();
  const continuationOf = { sessionId: sourceData.id, at: nowIso };
  const handoffSnapshot: Partial<SessionMetadata> = {
    ...deps.continuationBirthFields(sourceData, nowIso),
    continuationOf,
    handoffPacketMarkdown: resolvedPacketMarkdown,
    origin: sourceData.origin ?? { kind: 'desktop', surface: 'unknown' },
    configSnapshotAt: nowIso,
    ...(sourceData.runtime ? { runtime: sourceData.runtime } : {}),
    ...(sourceData.runtimeSource ? { runtimeSource: sourceData.runtimeSource } : {}),
    ...(sourceData.runtimeBinding ? { runtimeBinding: sourceData.runtimeBinding } : {}),
    ...(sourceData.providerId ? { providerId: sourceData.providerId } : {}),
    ...(sourceData.providerRoute ? { providerRoute: sourceData.providerRoute } : {}),
    ...(sourceData.providerExecutionIdentity ? { providerExecutionIdentity: sourceData.providerExecutionIdentity } : {}),
    ...(sourceData.providerEnvJson ? { providerEnvJson: sourceData.providerEnvJson } : {}),
    ...(sourceData.model ? { model: sourceData.model } : {}),
    ...(sourceData.permissionMode ? { permissionMode: sourceData.permissionMode } : {}),
    ...(sourceData.reasoningEffort !== undefined ? { reasoningEffort: sourceData.reasoningEffort } : {}),
    ...(sourceData.codexFastMode !== undefined ? { codexFastMode: sourceData.codexFastMode } : {}),
    ...(sourceData.mcpEnabledServers ? { mcpEnabledServers: [...sourceData.mcpEnabledServers] } : {}),
    ...(sourceData.enabledPluginIds ? { enabledPluginIds: [...sourceData.enabledPluginIds] } : {}),
    ...(sourceData.enabledOfficialToolIds ? { enabledOfficialToolIds: [...sourceData.enabledOfficialToolIds] } : {}),
    ...(sourceData.pluginOverrides ? { pluginOverrides: sourceData.pluginOverrides } : {}),
    ...(sourceData.knowledgeBaseIds ? { knowledgeBaseIds: [...sourceData.knowledgeBaseIds] } : {}),
  };

  const newSession = await deps.createSession(sourceData.agentDir, handoffSnapshot);
  if (!(await deps.publishSessionForHandoff(newSession.id))) {
    deps.deleteSessionOnRollback(newSession.id);
    return {
      status: 503,
      body: { success: false, error: 'Unable to publish the new Session target.' },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      sourceSessionId: sourceData.id,
      newSessionId: newSession.id,
      continuationOf,
    },
  };
}
