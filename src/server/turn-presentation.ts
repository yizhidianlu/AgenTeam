import { createHash, randomUUID } from 'node:crypto';
import type {
  SessionMessage,
  TurnPresentation,
  TurnPresentationAudience,
  TurnPresentationTriggerKind,
} from '../shared/types/session-message';
import type { PendingInboxMessage } from './inbox/types';

/**
 * Core host-side TurnPresentation policy module (#232 A+).
 *
 * Security & visibility invariants (nier-review-232):
 * 1. Only trusted, unambiguous internal cross-session coordination events may
 *    be tagged `audience: 'internal'`. Anything unknown, external-cli, task,
 *    goal, meeting, channel handoff, peer review, or legacy history fails
 *    visible (`undefined` or `audience: 'user'`).
 * 2. Desktop folding is completely decoupled from upstream reply delivery.
 *    This module NEVER injects `<NO_REPLY>` or alters `replyBack` semantics.
 * 3. Audience is monotonic within a turn: a human turn (or a turn already
 *    marked `audience: 'user'`) can NEVER be downgraded to `'internal'` when
 *    a queued internal inbox event joins the running turn.
 * 4. Explicit user notifications (`notify_user`), human-facing matter terminal
 *    safeguards, interactive prompts, and terminal errors/stops always stay
 *    visible (`audience: 'user'`).
 */

export interface FinalTurnPresentationOutcome {
  /** Turn terminal status when non-complete (error/stopped forces visible). */
  terminalStatus?: 'complete' | 'stopped' | 'error';
  /** Set when the turn explicitly called host `notify_user` or equivalent. */
  explicitUserPromotion?: boolean;
  /** Host safeguard: turn settles/blocks/needs-decision on a human matter. */
  matterTerminalVisible?: boolean;
  /** Turn surfaced an interactive user card (AskUserQuestion / ExitPlanMode / PeerReview). */
  hadUserInteraction?: boolean;
  /** Turn encountered an error or needs_check condition. */
  hadError?: boolean;
}

export interface UserVisibleNotificationInput {
  text: string;
  turnId?: string;
  triggerKind?: TurnPresentationTriggerKind;
  triggerEventId?: string;
  messageId?: string;
  timestamp?: string;
}

export interface UserNotificationDeduper {
  /**
   * Claim a deduplication slot for a host-level `notify_user` call.
   * Returns `true` if this is the first emission (caller should persist/broadcast),
   * or `false` if an identical notification was already emitted in this turn.
   */
  claim(
    sessionId: string,
    turnId: string | undefined,
    text: string,
    dedupeKey?: string,
  ): boolean;
  clearTurn(sessionId: string, turnId: string): void;
  clearSession(sessionId: string): void;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeTurnPresentation(
  raw: TurnPresentation | null | undefined,
): TurnPresentation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const triggerKind: TurnPresentationTriggerKind | undefined =
    raw.triggerKind === 'session_request' || raw.triggerKind === 'session_result'
      ? raw.triggerKind
      : undefined;
  const triggerEventId = nonEmptyString(raw.triggerEventId);
  const audience: TurnPresentationAudience | undefined =
    raw.audience === 'internal' || raw.audience === 'user'
      ? raw.audience
      : undefined;
  if (!triggerKind && !triggerEventId && !audience) return undefined;
  return {
    ...(triggerKind ? { triggerKind } : {}),
    ...(triggerEventId ? { triggerEventId } : {}),
    ...(audience ? { audience } : {}),
  };
}

export function isTurnPresentationFoldable(
  presentation: TurnPresentation | null | undefined,
): boolean {
  return Boolean(
    presentation
    && presentation.audience === 'internal'
    && (presentation.triggerKind === 'session_request'
      || presentation.triggerKind === 'session_result'),
  );
}

/**
 * Classify a single drained inbox message into an optional `TurnPresentation`.
 * Returns `undefined` for non-coordination events (external-cli, task, goal,
 * channel handoff, peer review, queued human message, network resume, etc.)
 * so those preserve their original desktop visibility.
 */
export function classifyInboxTurnPresentation(
  msg: PendingInboxMessage,
): TurnPresentation | undefined {
  if (!msg || typeof msg !== 'object') return undefined;

  // Peer-review dispatches render their own dedicated cards / isolated sessions.
  if (typeof msg.messageId === 'string' && msg.messageId.startsWith('review-')) {
    return undefined;
  }

  // Goal-dependent deliveries fail visible in phase 1 (nier-review-232 §2).
  if (msg.hasGoalDependency === true) {
    return undefined;
  }

  const event = msg.sessionEvent;
  if (event) {
    switch (event.type) {
      case 'task.result':
      case 'task.comment':
      case 'network.resume':
      case 'network.return_unavailable':
      case 'queued.message':
      case 'space.issue_delivery':
        return undefined;

      case 'send.request': {
        if (msg.sourceKind === 'external-cli' || event.sourceKind === 'external-cli') {
          return undefined;
        }
        if (event.channelHandoff) {
          return undefined;
        }
        const sourceSessionId = nonEmptyString(event.sourceSessionId) ?? nonEmptyString(msg.fromSessionId);
        if (!sourceSessionId) {
          return undefined;
        }
        const eventId = nonEmptyString(event.eventId) ?? nonEmptyString(msg.messageId);
        return {
          triggerKind: 'session_request',
          ...(eventId ? { triggerEventId: eventId } : {}),
          audience: msg.urgentOrError === true ? 'user' : 'internal',
        };
      }

      case 'send.result': {
        const sourceSessionId = nonEmptyString(event.sourceSessionId) ?? nonEmptyString(msg.fromSessionId);
        if (!sourceSessionId) {
          return undefined;
        }
        const eventId = nonEmptyString(event.eventId) ?? nonEmptyString(msg.messageId);
        const isErrorResult =
          event.status === 'error'
          || msg.urgentOrError === true
          || Boolean(event.errorCode)
          || Boolean(event.stalledCode)
          || event.terminalStatus === 'error'
          || event.terminalStatus === 'stopped';
        return {
          triggerKind: 'session_result',
          ...(eventId ? { triggerEventId: eventId } : {}),
          audience: isErrorResult ? 'user' : 'internal',
        };
      }

      case 'watch.already_idle':
      case 'watch.completed':
      case 'watch.error': {
        const sourceSessionId = nonEmptyString(event.sourceSessionId) ?? nonEmptyString(msg.fromSessionId);
        if (!sourceSessionId) {
          return undefined;
        }
        const eventId = nonEmptyString(event.eventId) ?? nonEmptyString(msg.messageId);
        const isErrorWatch =
          event.type === 'watch.error'
          || msg.urgentOrError === true
          || event.terminalStatus === 'error'
          || event.terminalStatus === 'stopped';
        return {
          triggerKind: 'session_result',
          ...(eventId ? { triggerEventId: eventId } : {}),
          audience: isErrorWatch ? 'user' : 'internal',
        };
      }
    }
  }

  // Legacy inbox messages without structured `sessionEvent`.
  if (msg.sourceKind === 'external-cli') {
    return undefined;
  }
  const sourceSessionId = nonEmptyString(msg.fromSessionId);
  if (!sourceSessionId) {
    return undefined;
  }
  const eventId = nonEmptyString(msg.messageId);

  if (msg.kind === 'reply') {
    const isErrorText = typeof msg.text === 'string' && msg.text.startsWith('[ERROR ');
    return {
      triggerKind: 'session_result',
      ...(eventId ? { triggerEventId: eventId } : {}),
      audience: isErrorText || msg.urgentOrError === true ? 'user' : 'internal',
    };
  }

  if (msg.kind === 'request' || msg.kind === undefined) {
    return {
      triggerKind: 'session_request',
      ...(eventId ? { triggerEventId: eventId } : {}),
      audience: msg.urgentOrError === true ? 'user' : 'internal',
    };
  }

  // Legacy untyped 'event' (fallback watch.error): fail visible.
  return undefined;
}

/**
 * Aggregate presentation for a coalesced passive batch.
 * Only remains `'internal'` when EVERY message in the batch is trusted `'internal'`.
 */
export function classifyCoalescedInboxTurnPresentation(
  messages: readonly PendingInboxMessage[],
): TurnPresentation | undefined {
  if (messages.length === 0) return undefined;
  let first: TurnPresentation | undefined;
  for (const msg of messages) {
    const classified = classifyInboxTurnPresentation(msg);
    if (!classified) return undefined;
    if (!first) first = classified;
    if (classified.audience !== 'internal') {
      return {
        ...first,
        audience: 'user',
      };
    }
  }
  return first;
}

/**
 * Merge presentation metadata when a queued inbox event joins an already
 * running turn (`joinsCurrentTurn: true`).
 *
 * Monotonicity invariant:
 * - If the active turn is a human turn (`currentIsHumanTurn === true`) or has
 *   no internal presentation (`current === undefined`), NEVER downgrade it to
 *   `'internal'`.
 * - If the active turn is already `audience: 'user'`, it stays `'user'`.
 * - If the active turn is `'internal'` and an incoming event is `'user'` or
 *   unclassified (`undefined`), promote the turn to `'user'`.
 */
export function mergeJoinedTurnPresentation(
  current: TurnPresentation | undefined,
  incoming: TurnPresentation | undefined,
  currentIsHumanTurn: boolean,
): TurnPresentation | undefined {
  if (currentIsHumanTurn) {
    return current?.audience === 'user' ? { ...current } : undefined;
  }
  if (!current) {
    return undefined;
  }
  if (current.audience === 'user') {
    return { ...current };
  }
  if (!incoming || incoming.audience !== 'internal') {
    return {
      ...current,
      audience: 'user',
    };
  }
  return { ...current };
}

/**
 * Resolve final assistant message `TurnPresentation` at turn settlement.
 * Any terminal error/stop, explicit user promotion, matter visibility safeguard,
 * or user interaction card promotes an `'internal'` turn to `'user'`.
 */
export function resolveFinalTurnPresentation(
  base: TurnPresentation | undefined,
  outcome: FinalTurnPresentationOutcome,
): TurnPresentation | undefined {
  const normalized = normalizeTurnPresentation(base);
  if (!normalized) return undefined;

  const mustPromoteToUser =
    outcome.explicitUserPromotion === true
    || outcome.matterTerminalVisible === true
    || outcome.hadUserInteraction === true
    || outcome.hadError === true
    || outcome.terminalStatus === 'error'
    || outcome.terminalStatus === 'stopped';

  if (mustPromoteToUser) {
    return {
      ...normalized,
      audience: 'user',
    };
  }
  return normalized;
}

/**
 * Build an independent, durable, searchable user-visible assistant message
 * produced by the host `notify_user` explicit penetration channel.
 */
export function buildUserVisibleNotificationMessage(
  input: UserVisibleNotificationInput,
): SessionMessage {
  const text = input.text.trim();
  const presentation: TurnPresentation = {
    ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
    ...(input.triggerEventId ? { triggerEventId: input.triggerEventId } : {}),
    audience: 'user',
  };
  return {
    id: input.messageId ?? `notify-user-${randomUUID()}`,
    role: 'assistant',
    content: text,
    timestamp: input.timestamp ?? new Date().toISOString(),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    transcriptState: 'complete',
    presentation,
  };
}

/**
 * Host-owned deduplication registry for `notify_user` calls so repeated model
 * invocations within the same turn never spam duplicate user-visible messages.
 */
export function createUserNotificationDeduper(): UserNotificationDeduper {
  const bySession = new Map<string, Map<string, Set<string>>>();

  return {
    claim(sessionId, turnId, text, dedupeKey) {
      const normalizedText = text.trim();
      if (!normalizedText) return false;
      const turnBucket = turnId?.trim() || '__idle__';
      const key = dedupeKey?.trim()
        ? `key:${dedupeKey.trim()}`
        : `sha:${createHash('sha256').update(normalizedText).digest('hex').slice(0, 24)}`;

      let sessionMap = bySession.get(sessionId);
      if (!sessionMap) {
        sessionMap = new Map();
        bySession.set(sessionId, sessionMap);
      }
      let turnSet = sessionMap.get(turnBucket);
      if (!turnSet) {
        turnSet = new Set();
        sessionMap.set(turnBucket, turnSet);
      }
      if (turnSet.has(key)) return false;
      turnSet.add(key);
      return true;
    },
    clearTurn(sessionId, turnId) {
      bySession.get(sessionId)?.delete(turnId.trim() || '__idle__');
    },
    clearSession(sessionId) {
      bySession.delete(sessionId);
    },
  };
}

export const defaultUserNotificationDeduper = createUserNotificationDeduper();
