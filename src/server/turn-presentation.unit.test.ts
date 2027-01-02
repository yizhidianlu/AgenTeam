import { describe, expect, it, vi } from 'vitest';
import { handleInboxDrain, type InboxInjector } from './inbox/drain-handler';
import type { PendingInboxMessage } from './inbox/types';
import {
  messageWireToSessionMessage,
  sessionMessageToMessageWire,
} from './builtin-session/message-codec';
import type { MessageWire } from './builtin-session/types';
import {
  fromStoredTranscriptMessage,
  toStoredTranscriptMessage,
} from '../shared/sessionTranscript';
import type { SessionMessage } from '../shared/types/session-message';
import {
  buildUserVisibleNotificationMessage,
  classifyCoalescedInboxTurnPresentation,
  classifyInboxTurnPresentation,
  createUserNotificationDeduper,
  mergeJoinedTurnPresentation,
  resolveFinalTurnPresentation,
} from './turn-presentation';
import {
  consumePendingInboxInput,
  getCurrentTurnPresentation,
  isCurrentTurnExplicitlyPromotedToUser,
  promoteCurrentTurnToUser,
  pushPendingOutputOwner,
  resetTurnForTest,
  setCurrentTurnPresentation,
  setCurrentTurnSourceItem,
  takeCurrentTurnInboxMetas,
} from './builtin-session/turn';
import type { MessageQueueItem } from './builtin-session/types';

function makeSendRequest(overrides: Partial<PendingInboxMessage> = {}): PendingInboxMessage {
  return {
    messageId: 'req-001',
    sourceKind: 'internal-session',
    fromSessionId: 'lead-session',
    fromLabel: '平台与生态助理',
    toSessionId: 'worker-session',
    text: '请完成 Wave 1 契约实现并汇报结果',
    replyBack: true,
    timestampMs: 1_767_366_000_000,
    kind: 'request',
    sessionEvent: {
      version: 1,
      type: 'send.request',
      eventId: 'req-001',
      sourceSessionId: 'lead-session',
      sourceKind: 'internal-session',
      sourceLabel: '平台与生态助理',
      targetSessionId: 'worker-session',
      sourceNotification: 'auto',
      createdAt: '2027-01-02T15:00:00.000Z',
      payload: '请完成 Wave 1 契约实现并汇报结果',
    },
    ...overrides,
  };
}

describe('#232-W1 TurnPresentation contract & server foundation', () => {
  it('1. marks trusted internal send.request as internal without injecting <NO_REPLY> or breaking replyBack', async () => {
    const calls: Array<Parameters<InboxInjector>> = [];
    const injector: InboxInjector = vi.fn<InboxInjector>(async (text, inboxMeta, options) => {
      calls.push([text, inboxMeta, options]);
      return { queued: false };
    });

    const msg = makeSendRequest();
    const res = await handleInboxDrain([msg], injector, { coalescer: null });

    expect(res.accepted).toBe(true);
    expect(calls).toHaveLength(1);
    const [prompt, meta, options] = calls[0]!;
    expect(prompt).not.toContain('<NO_REPLY>');
    expect(meta?.replyBack).toBe(true);
    expect(meta?.originalMessageId).toBe('req-001');
    expect(options?.turnPresentation).toEqual({
      triggerKind: 'session_request',
      triggerEventId: 'req-001',
      audience: 'internal',
    });
  });

  it('1b. fails visible (never marks internal) for external-cli, task.result, and error send.result', () => {
    const extCli = makeSendRequest({
      messageId: 'cli-001',
      sourceKind: 'external-cli',
      fromSessionId: undefined,
      replyBack: false,
      sessionEvent: {
        version: 1,
        type: 'send.request',
        eventId: 'cli-001',
        sourceKind: 'external-cli',
        targetSessionId: 'worker-session',
        sourceNotification: 'none',
        createdAt: '2027-01-02T15:00:00.000Z',
        payload: 'external cli command',
      },
    });
    expect(classifyInboxTurnPresentation(extCli)).toBeUndefined();

    const taskResult: PendingInboxMessage = {
      messageId: 'task-att-1',
      fromLabel: 'Task',
      toSessionId: 'lead-session',
      text: 'Task finished',
      replyBack: false,
      kind: 'event',
      sessionEvent: {
        version: 1,
        type: 'task.result',
        eventId: 'task-att-1',
        taskId: 'task-1',
        deliveryId: 'del-1',
        attemptId: 'task-att-1',
        targetSessionId: 'lead-session',
        target: { kind: 'session', sessionId: 'lead-session' },
        title: 'Nightly check',
        payload: 'All green',
        statusOnly: false,
        sameSession: true,
        createdAt: '2027-01-02T15:00:00.000Z',
      },
    };
    expect(classifyInboxTurnPresentation(taskResult)).toBeUndefined();

    const errorResult: PendingInboxMessage = {
      messageId: 'res-err-1',
      fromSessionId: 'worker-session',
      fromLabel: '研发一号',
      toSessionId: 'lead-session',
      text: '[ERROR] build failed',
      replyBack: false,
      kind: 'reply',
      sessionEvent: {
        version: 1,
        type: 'send.result',
        eventId: 'res-err-1',
        sourceSessionId: 'worker-session',
        sourceLabel: '研发一号',
        targetSessionId: 'lead-session',
        status: 'error',
        terminalReason: 'error',
        createdAt: '2027-01-02T15:00:00.000Z',
        payload: '[ERROR] build failed',
      },
    };
    expect(classifyInboxTurnPresentation(errorResult)).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-err-1',
      audience: 'user',
    });
  });

  it('2. never folds an active human turn when a queued internal inbox event joins it', () => {
    const incomingInternal = {
      triggerKind: 'session_result' as const,
      triggerEventId: 'res-002',
      audience: 'internal' as const,
    };

    // Human turn has no presentation (undefined) -> must stay undefined (visible)
    expect(mergeJoinedTurnPresentation(undefined, incomingInternal, true)).toBeUndefined();

    // Human turn explicitly marked user -> must stay user
    expect(
      mergeJoinedTurnPresentation({ audience: 'user' }, incomingInternal, true),
    ).toEqual({ audience: 'user' });

    // Pure internal turn joined by another internal event -> remains internal
    const existingInternal = {
      triggerKind: 'session_request' as const,
      triggerEventId: 'req-001',
      audience: 'internal' as const,
    };
    expect(
      mergeJoinedTurnPresentation(existingInternal, incomingInternal, false),
    ).toEqual(existingInternal);

    // Pure internal turn joined by an error/user-visible event -> promotes to user
    expect(
      mergeJoinedTurnPresentation(
        existingInternal,
        { triggerKind: 'session_result', triggerEventId: 'res-err', audience: 'user' },
        false,
      ),
    ).toEqual({
      triggerKind: 'session_request',
      triggerEventId: 'req-001',
      audience: 'user',
    });
  });

  it('3. promotes explicit notify_user / matter delivery / terminal error to user audience and deduplicates notifications', () => {
    const baseInternal = {
      triggerKind: 'session_result' as const,
      triggerEventId: 'res-003',
      audience: 'internal' as const,
    };

    // Explicit user notification or matter terminal safeguard promotes to user
    expect(
      resolveFinalTurnPresentation(baseInternal, {
        explicitUserPromotion: true,
      }),
    ).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-003',
      audience: 'user',
    });

    expect(
      resolveFinalTurnPresentation(baseInternal, {
        matterTerminalVisible: true,
      }),
    ).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-003',
      audience: 'user',
    });

    expect(
      resolveFinalTurnPresentation(baseInternal, {
        terminalStatus: 'error',
      }),
    ).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-003',
      audience: 'user',
    });

    // Normal internal completion stays internal
    expect(resolveFinalTurnPresentation(baseInternal, {})).toEqual(baseInternal);

    // Host-level deduplication for notify_user
    const deduper = createUserNotificationDeduper();
    expect(deduper.claim('sess-1', 'turn-1', '最终报告已就绪', undefined)).toBe(true);
    expect(deduper.claim('sess-1', 'turn-1', '最终报告已就绪', undefined)).toBe(false);
    expect(deduper.claim('sess-1', 'turn-1', '不同内容', 'key-1')).toBe(true);
    expect(deduper.claim('sess-1', 'turn-1', '再次重复', 'key-1')).toBe(false);
  });

  it('4. preserves zero-regression backward compatibility for legacy messages without presentation or terminal fields', () => {
    const legacy: SessionMessage = {
      id: 'legacy-1',
      role: 'assistant',
      content: 'legacy response text',
      timestamp: '2026-12-01T00:00:00.000Z',
    };

    const transcript = toStoredTranscriptMessage(fromStoredTranscriptMessage(legacy));
    const wire = sessionMessageToMessageWire(transcript);
    const roundTripped = messageWireToSessionMessage(wire);

    expect(roundTripped.presentation).toBeUndefined();
    expect(roundTripped.terminalStatus).toBeUndefined();
    expect(roundTripped.completionState).toBeUndefined();
    expect(roundTripped.content).toBe('legacy response text');
  });

  it('5. round-trips terminalStatus, completionState, and presentation across codec and transcript projection', () => {
    const wire: MessageWire = {
      id: 'msg-term-1',
      role: 'assistant',
      content: 'partial output before error',
      timestamp: '2027-01-02T15:05:00.000Z',
      turnId: 'turn-err-1',
      transcriptState: 'interrupted',
      completionState: 'partial',
      terminalStatus: 'error',
      presentation: {
        triggerKind: 'session_request',
        triggerEventId: 'req-001',
        audience: 'user',
      },
    };

    const stored = messageWireToSessionMessage(wire);
    expect(stored.completionState).toBe('partial');
    expect(stored.terminalStatus).toBe('error');
    expect(stored.presentation).toEqual(wire.presentation);

    const projected = toStoredTranscriptMessage(fromStoredTranscriptMessage(stored));
    const restoredWire = sessionMessageToMessageWire(projected);
    expect(restoredWire.completionState).toBe('partial');
    expect(restoredWire.terminalStatus).toBe('error');
    expect(restoredWire.presentation).toEqual(wire.presentation);
  });

  it('6. builtin turn state: queued internal inbox joining a human turn keeps human turn visible while still preserving inboxMeta for replyBack', () => {
    resetTurnForTest();
    const humanItem = {
      id: 'human-q-1',
      message: { role: 'user' as const, content: '请帮我总结今天的进展' },
      messageText: '请帮我总结今天的进展',
      wasQueued: false,
      resolve: () => {},
      channelDelivery: { user: 'session-binding' as const, assistant: 'session-binding' as const },
    } satisfies MessageQueueItem;
    const queuedInboxItem = {
      id: 'inbox-q-2',
      message: { role: 'user' as const, content: 'internal ping' },
      messageText: 'internal ping',
      wasQueued: true,
      resolve: () => {},
      inputSource: 'inbox' as const,
      inboxMeta: {
        fromSessionId: 'lead-session',
        fromLabel: '平台与生态助理',
        replyBack: true,
        originalMessageId: 'req-joined-1',
        originalSnippet: 'internal ping',
      },
      turnPresentation: {
        triggerKind: 'session_request' as const,
        triggerEventId: 'req-joined-1',
        audience: 'internal' as const,
      },
      channelDelivery: { user: 'none' as const, assistant: 'none' as const },
    } satisfies MessageQueueItem;

    setCurrentTurnSourceItem(humanItem);
    setCurrentTurnPresentation(undefined);
    pushPendingOutputOwner({
      queueId: humanItem.id,
      sourceItem: humanItem,
      requestId: null,
      assistantChannelDelivery: 'session-binding',
      channelSessionId: 'sess-1',
    });
    pushPendingOutputOwner({
      queueId: queuedInboxItem.id,
      sourceItem: queuedInboxItem,
      requestId: null,
      assistantChannelDelivery: 'none',
      channelSessionId: 'sess-1',
    });

    const startedNewTurn = consumePendingInboxInput(queuedInboxItem.id, true);
    expect(startedNewTurn).toBe(false);
    // Human turn MUST NOT be folded!
    expect(getCurrentTurnPresentation()).toBeUndefined();
    // Upstream replyBack metadata MUST still be preserved!
    expect(takeCurrentTurnInboxMetas()).toHaveLength(1);

    // Explicit notify_user promotion on an internal turn upgrades to user
    setCurrentTurnPresentation({
      triggerKind: 'session_result',
      triggerEventId: 'res-009',
      audience: 'internal',
    });
    promoteCurrentTurnToUser();
    expect(isCurrentTurnExplicitlyPromotedToUser()).toBe(true);
    expect(getCurrentTurnPresentation()).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-009',
      audience: 'user',
    });

    const notifyMsg = buildUserVisibleNotificationMessage({
      text: '最终成果已交付，请查收。',
      turnId: 'turn-9',
      triggerKind: 'session_result',
      triggerEventId: 'res-009',
    });
    expect(notifyMsg.role).toBe('assistant');
    expect(notifyMsg.presentation).toEqual({
      triggerKind: 'session_result',
      triggerEventId: 'res-009',
      audience: 'user',
    });

    // Coalesced batch with mixed error falls back to user
    const okResult: PendingInboxMessage = {
      messageId: 'r-ok',
      fromSessionId: 'w1',
      fromLabel: 'W1',
      toSessionId: 'lead',
      text: 'ok',
      replyBack: false,
      kind: 'reply',
      sessionEvent: {
        version: 1,
        type: 'send.result',
        eventId: 'r-ok',
        sourceSessionId: 'w1',
        sourceLabel: 'W1',
        targetSessionId: 'lead',
        status: 'ok',
        createdAt: '2027-01-02T15:00:00.000Z',
        payload: 'ok',
      },
    };
    const errResult: PendingInboxMessage = {
      ...okResult,
      messageId: 'r-err',
      sessionEvent: {
        ...(okResult.sessionEvent as Extract<NonNullable<PendingInboxMessage['sessionEvent']>, { type: 'send.result' }>),
        eventId: 'r-err',
        status: 'error',
      },
    };
    expect(classifyCoalescedInboxTurnPresentation([okResult])?.audience).toBe('internal');
    expect(classifyCoalescedInboxTurnPresentation([okResult, errResult])?.audience).toBe('user');
  });
});
