import { getSessionData, getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import { projectSessionTextMessage, type SessionTextMessage } from '../session-text-message';
import { buildContinuationExcerpt } from '../../shared/sessionContinuation';
import {
  buildProviderHandoffReminder,
  PROVIDER_HANDOFF_TAG,
  type ProviderHandoffReminderInput,
} from '../../shared/systemReminder';
import type { DesktopPrimaryContext } from '../../shared/agentMentions';
import type { DesktopMessageRequest } from './types';
import { MAX_HANDOFF_PACKET_BYTES, truncateUtf8Bytes } from './handoff-packet';

/** Continuations whose handoff turn already injected or produced a reply (process-local memo). */
const settled = new Set<string>();

export type HandoffDeps = {
  getMetadata: typeof getSessionMetadata;
  getData: typeof getSessionData;
};

const defaultDeps: HandoffDeps = { getMetadata: getSessionMetadata, getData: getSessionData };

/**
 * Shared single-source continuation handoff resolver for all three message
 * entrypoints (Desktop, IM, and Session Inbox).
 *
 * Returns `null` when the session is not a continuation, already settled, or
 * already has a persisted assistant reply. Prefers a bounded offline
 * `handoffPacketMarkdown` registered via `POST /api/sessions/:id/handoff` and
 * falls back to `buildContinuationExcerpt` from the predecessor transcript.
 */
export async function resolveContinuationHandoffContext(
  sessionId: string,
  visibleUserMessage: string,
  deps: HandoffDeps = defaultDeps,
): Promise<Extract<DesktopPrimaryContext, { kind: 'provider-handoff' }> | null> {
  if (settled.has(sessionId)) return null;
  const meta = deps.getMetadata(sessionId);
  const predecessorId = meta?.continuationOf?.sessionId;
  if (!meta || !predecessorId) return null;
  if (meta.continuationHandoffInjectedAt) {
    settled.add(sessionId);
    return null;
  }

  const own = await deps.getData(sessionId);
  if (own?.messages.some((message) => message.role === 'assistant')) {
    settled.add(sessionId);
    return null;
  }

  const predecessor = deps.getMetadata(predecessorId);
  const persistedPacket = meta.handoffPacketMarkdown?.trim();

  let excerptText: string | undefined;
  let excerptOmittedEarlier = false;

  if (persistedPacket) {
    excerptText = truncateUtf8Bytes(persistedPacket, MAX_HANDOFF_PACKET_BYTES).text;
  } else {
    try {
      const data = predecessor ? await deps.getData(predecessorId) : null;
      const projected = (data?.messages ?? [])
        .map(projectSessionTextMessage)
        .filter((message): message is SessionTextMessage => message !== null);
      if (projected.length) {
        const excerpt = buildContinuationExcerpt(projected);
        excerptText = excerpt.text;
        excerptOmittedEarlier = excerpt.omittedEarlier;
      }
    } catch (error) {
      // An unreadable predecessor degrades to the read-on-demand instruction.
      console.warn(`[continuation] predecessor ${predecessorId} excerpt unavailable:`, error);
    }
  }

  const input: ProviderHandoffReminderInput = {
    previousSessionId: predecessorId,
    ...(predecessor?.providerId || predecessor?.runtime
      ? { previousProviderName: predecessor.providerId ?? predecessor.runtime }
      : {}),
    ...(predecessor?.model ? { previousModel: predecessor.model } : {}),
    ...(excerptText
      ? { excerpt: excerptText, ...(excerptOmittedEarlier ? { excerptOmittedEarlier: true } : {}) }
      : {}),
    visibleUserMessage,
  };

  return { kind: 'provider-handoff', input };
}

/**
 * The first desktop turn of a continuation carries the provider-handoff
 * context until the continuation has an assistant reply or has already been
 * admitted. The composed context is stored with the query, so Retry replays it.
 */
export async function attachContinuationHandoff(
  request: DesktopMessageRequest,
  deps: HandoffDeps = defaultDeps,
): Promise<DesktopMessageRequest> {
  if (request.queryPrimaryContext || settled.has(request.sessionId)) return request;
  const context = await resolveContinuationHandoffContext(request.sessionId, request.text, deps);
  if (!context) return request;
  return { ...request, queryPrimaryContext: context };
}

/**
 * Shared one-shot first-turn continuation handoff injector for IM and Session
 * Inbox entrypoints. Prepends the `<system-reminder><PROVIDER_HANDOFF>`
 * envelope to the first user message so the static system-prompt cache prefix
 * stays untouched across turns.
 */
export async function attachContinuationHandoffToMessage(
  sessionId: string,
  message: string,
  deps: HandoffDeps = defaultDeps,
): Promise<{ text: string; injected: boolean }> {
  if (settled.has(sessionId) || message.includes(`<${PROVIDER_HANDOFF_TAG}>`)) {
    return { text: message, injected: false };
  }
  const context = await resolveContinuationHandoffContext(sessionId, message, deps);
  if (!context) return { text: message, injected: false };
  return {
    text: buildProviderHandoffReminder(context.input),
    injected: true,
  };
}

/**
 * Mark a continuation session's one-shot handoff as admitted so back-to-back
 * turns (and restarts before the first assistant reply lands) never double-inject.
 */
export function markContinuationHandoffInjected(
  sessionId: string,
  persist: (id: string, patch: { continuationHandoffInjectedAt: string }) => Promise<unknown> = updateSessionMetadata,
): void {
  if (!sessionId) return;
  settled.add(sessionId);
  void Promise.resolve()
    .then(() => persist(sessionId, { continuationHandoffInjectedAt: new Date().toISOString() }))
    .catch(() => undefined);
}

/** Test-only reset of the process-local memo. */
export function resetContinuationHandoffMemo(): void {
  settled.clear();
}
