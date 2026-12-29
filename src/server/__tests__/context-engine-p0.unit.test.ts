import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  lookupProviderModelAutoCompactWindow,
  resolveCostAwareCompactWindow,
  __resetModelCapabilityCacheForTests,
} from '../utils/model-capabilities';
import {
  attachContinuationHandoff,
  attachContinuationHandoffToMessage,
  markContinuationHandoffInjected,
  resetContinuationHandoffMemo,
} from '../session-engine/continuation-handoff';
import {
  buildOfflineHandoffPacket,
  MAX_HANDOFF_PACKET_BYTES,
  truncateUtf8Bytes,
  validateCustomHandoffPacket,
  validateHandoffEligibility,
} from '../session-engine/handoff-packet';
import {
  handleHandoffCreateRequest,
  handleHandoffPreviewRequest,
} from '../session-engine/handoff-routes';
import { queryFacade } from '../session-engine/selector';
import type { SessionEngine } from '../session-engine/types';
import {
  applyAntigravityAutoCompactOverrideEnv,
  normalizeAntigravityAutoCompactOverride,
} from '../runtimes/antigravity';
import { CodexRuntime } from '../runtimes/codex';
import type { UnifiedEvent } from '../runtimes/types';
import {
  __computeAgyWarmKeyForTests,
  __settleExternalCompactionUsageForTests,
} from '../runtimes/external-session';
import {
  getLastPersistedRuntimeUsageTotals,
  setLastPersistedRuntimeUsageTotals,
} from '../runtimes/external-session/transcript-persistence';
import { setExternalCurrentTurnUsage } from '../runtimes/external-session/turn-lifecycle';
import { classifySidecarRequest } from '../sidecar-composition';
import type { SessionData, SessionMessage, SessionMetadata } from '../types/session';

/**
 * #154-P0 (ISS-050 Phase 0) complete verification suite:
 * 1. Explicit [1m] model tag auto-compact window must not be locked at 200K.
 * 2. Unified 3-entry (desktop / IM / inbox) continuation handoff injection + packet support.
 * 3. Codex compaction control turn isolated usage accounting (no double-counting into next turn).
 * 4. Antigravity AGY_CLI_AUTO_COMPACT_OVERRIDE probe (off by default, validated, in warm key).
 * 5. Offline 0-LLM handoff preview & creation helpers + sidecar composition routing.
 */
describe('#154-P0 ISS-050 Phase 0 context engine', () => {
  beforeEach(() => {
    __resetModelCapabilityCacheForTests();
    resetContinuationHandoffMemo();
    setExternalCurrentTurnUsage(null);
    setLastPersistedRuntimeUsageTotals(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setExternalCurrentTurnUsage(null);
    setLastPersistedRuntimeUsageTotals(null);
  });

  describe('1. explicit 1M auto-compact window', () => {
    it('does not lock explicit [1m] tagged models to the 200K soft cap', () => {
      expect(lookupProviderModelAutoCompactWindow('claude-opus-4-6[1m]', 'anthropic-sub')).toBe(1_000_000);
      expect(lookupProviderModelAutoCompactWindow('claude-sonnet-4-6[1m]', 'anthropic-sub')).toBe(1_000_000);
      expect(lookupProviderModelAutoCompactWindow('claude-opus-4-7[1m]', 'anthropic-sub')).toBe(1_000_000);
      expect(lookupProviderModelAutoCompactWindow('custom-unknown-model[1M]', 'anthropic-sub')).toBe(1_000_000);
    });

    it('keeps non-[1m] bundled 1M presets soft-capped at 200K and bare 200K models at 200K', () => {
      expect(lookupProviderModelAutoCompactWindow('claude-opus-4-7', 'anthropic-sub')).toBe(200_000);
      expect(lookupProviderModelAutoCompactWindow('claude-opus-4-6', 'anthropic-sub')).toBe(200_000);
      expect(resolveCostAwareCompactWindow({
        contextLength: 1_000_000,
        contextLengthSource: 'preset',
      })).toBe(200_000);
      expect(resolveCostAwareCompactWindow({
        contextLength: 200_000,
        contextLengthSource: 'preset',
        rawModelId: 'claude-sonnet-4-6[1m]',
      })).toBe(1_000_000);
      expect(resolveCostAwareCompactWindow({
        contextLength: 200_000,
        contextLengthSource: 'preset',
        rawModelId: 'claude-sonnet-4-6[1m]',
        explicitEnvWindow: 600_000,
      })).toBe(600_000);
    });
  });

  describe('2. unified 3-entry continuation handoff', () => {
    function buildFixture(packet?: string) {
      const origMeta: SessionMetadata = {
        id: 'orig-1',
        agentDir: '/tmp/ws',
        title: '原会话',
        createdAt: '2026-12-29T00:00:00.000Z',
        lastActiveAt: '2026-12-29T00:05:00.000Z',
        runtime: 'builtin',
        model: 'claude-opus-4-6',
      };
      const nextMeta: SessionMetadata = {
        id: 'next-1',
        agentDir: '/tmp/ws',
        title: '接力会话',
        createdAt: '2026-12-29T00:06:00.000Z',
        lastActiveAt: '2026-12-29T00:06:00.000Z',
        continuationOf: { sessionId: 'orig-1', at: '2026-12-29T00:06:00.000Z' },
        ...(packet ? { handoffPacketMarkdown: packet } : {}),
      };
      const metaMap = new Map<string, SessionMetadata>([
        ['orig-1', origMeta],
        ['next-1', nextMeta],
      ]);
      const dataMap = new Map<string, SessionData>([
        ['orig-1', {
          ...origMeta,
          messages: [
            { id: 'm1', role: 'user', content: '帮我修一下 1M 自动压缩', timestamp: '2026-12-29T00:01:00.000Z' },
            { id: 'm2', role: 'assistant', content: '已定位到 model-capabilities.ts', timestamp: '2026-12-29T00:02:00.000Z' },
          ],
        }],
        ['next-1', { ...nextMeta, messages: [] }],
      ]);
      return {
        deps: {
          getMetadata: (id: string) => metaMap.get(id) ?? null,
          getData: async (id: string) => dataMap.get(id) ?? null,
        },
        dataMap,
      };
    }

    it('prefers persisted handoffPacketMarkdown on desktop and falls back to excerpt when absent', async () => {
      const packet = '# 会话接力状态包\n- 当前进展：已完成红灯测试';
      const { deps } = buildFixture(packet);

      const desktop = await attachContinuationHandoff(
        { sessionId: 'next-1', workspacePath: '/tmp/ws', text: '继续执行' } as Parameters<typeof attachContinuationHandoff>[0],
        deps,
      );
      expect(desktop.queryPrimaryContext).toMatchObject({
        kind: 'provider-handoff',
        input: {
          previousSessionId: 'orig-1',
          excerpt: packet,
        },
      });

      resetContinuationHandoffMemo();
      const { deps: fallbackDeps } = buildFixture(undefined);
      const desktopFallback = await attachContinuationHandoff(
        { sessionId: 'next-1', workspacePath: '/tmp/ws', text: '继续执行' } as Parameters<typeof attachContinuationHandoff>[0],
        fallbackDeps,
      );
      expect(desktopFallback.queryPrimaryContext).toMatchObject({
        kind: 'provider-handoff',
        input: {
          previousSessionId: 'orig-1',
          excerpt: expect.stringContaining('已定位到 model-capabilities.ts'),
        },
      });
    });

    it('injects once for IM/Inbox messages and prevents duplicate injection on subsequent turns', async () => {
      const packet = '# 会话接力状态包\n- 待办：跑完门禁';
      const { deps } = buildFixture(packet);

      const first = await attachContinuationHandoffToMessage('next-1', '请继续', deps);
      expect(first.injected).toBe(true);
      expect(first.text).toContain('<PROVIDER_HANDOFF>');
      expect(first.text).toContain('orig-1');
      expect(first.text).toContain('待办：跑完门禁');
      expect(first.text.endsWith('请继续')).toBe(true);

      // Already-tagged message never double-injects
      const alreadyTagged = await attachContinuationHandoffToMessage('next-1', first.text, deps);
      expect(alreadyTagged.injected).toBe(false);
      expect(alreadyTagged.text).toBe(first.text);

      // After marking admitted, next message in same session skips injection
      const persisted: Array<{ id: string; at: string }> = [];
      markContinuationHandoffInjected('next-1', async (id, patch) => {
        persisted.push({ id, at: patch.continuationHandoffInjectedAt });
      });
      await Promise.resolve();
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.id).toBe('next-1');

      const second = await attachContinuationHandoffToMessage('next-1', '第二条消息', deps);
      expect(second.injected).toBe(false);
      expect(second.text).toBe('第二条消息');

      // Simulated process restart: even after clearing in-memory memo, persisted continuationHandoffInjectedAt blocks re-injection
      resetContinuationHandoffMemo();
      const persistedMeta: SessionMetadata = {
        id: 'next-restarted',
        agentDir: '/tmp/ws',
        title: '重启后接力会话',
        createdAt: '2026-12-29T00:06:00.000Z',
        lastActiveAt: '2026-12-29T00:06:00.000Z',
        continuationOf: { sessionId: 'orig-1', at: '2026-12-29T00:06:00.000Z' },
        handoffPacketMarkdown: packet,
        continuationHandoffInjectedAt: '2026-12-29T00:07:00.000Z',
      };
      const afterRestart = await attachContinuationHandoffToMessage('next-restarted', '重启后的消息', {
        getMetadata: (id) => (id === 'next-restarted' ? persistedMeta : null),
        getData: async (id) => (id === 'next-restarted' ? { ...persistedMeta, messages: [] } : null),
      });
      expect(afterRestart.injected).toBe(false);
      expect(afterRestart.text).toBe('重启后的消息');
    });

    it('queryFacade marks handoff only after successful admission across desktop, IM, and inbox entrypoints', async () => {
      const desktopMock = vi.fn()
        .mockResolvedValueOnce({ success: false, error: 'busy' })
        .mockResolvedValueOnce({ success: true });
      const imMock = vi.fn()
        .mockResolvedValueOnce({ success: false, error: 'busy' })
        .mockResolvedValueOnce({ success: true });
      const inboxMock = vi.fn()
        .mockResolvedValueOnce({ queued: false, error: 'queue full' })
        .mockResolvedValueOnce({ queued: true });

      const stubEngine = {
        sendDesktopMessage: desktopMock,
        enqueueImMessage: imMock,
        enqueueInboxMessage: inboxMock,
      } as unknown as SessionEngine;

      const wrapped = queryFacade(stubEngine);

      const d1 = await wrapped.sendDesktopMessage({ sessionId: 'non-cont-d', workspacePath: '/tmp/ws', text: 'hi' } as Parameters<SessionEngine['sendDesktopMessage']>[0]);
      const d2 = await wrapped.sendDesktopMessage({ sessionId: 'non-cont-d', workspacePath: '/tmp/ws', text: 'hi2' } as Parameters<SessionEngine['sendDesktopMessage']>[0]);
      expect(d1.success).toBe(false);
      expect(d2.success).toBe(true);
      expect(desktopMock).toHaveBeenCalledTimes(2);

      const i1 = await wrapped.enqueueImMessage({ sessionId: 'non-cont-i', workspacePath: '/tmp/ws', message: 'im1' } as Parameters<SessionEngine['enqueueImMessage']>[0]);
      const i2 = await wrapped.enqueueImMessage({ sessionId: 'non-cont-i', workspacePath: '/tmp/ws', message: 'im2' } as Parameters<SessionEngine['enqueueImMessage']>[0]);
      expect(i1.success).toBe(false);
      expect(i2.success).toBe(true);
      expect(imMock).toHaveBeenCalledTimes(2);

      const b1 = await wrapped.enqueueInboxMessage({ sessionId: 'non-cont-b', workspacePath: '/tmp/ws', text: 'inbox1' } as Parameters<SessionEngine['enqueueInboxMessage']>[0]);
      const b2 = await wrapped.enqueueInboxMessage({ sessionId: 'non-cont-b', workspacePath: '/tmp/ws', text: 'inbox2' } as Parameters<SessionEngine['enqueueInboxMessage']>[0]);
      expect(b1.queued).toBe(false);
      expect(b2.queued).toBe(true);
      expect(inboxMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('3. Codex compaction control turn isolated usage accounting', () => {
    it('settles compaction usage with status=compaction and advances running_total baseline to prevent double counting', () => {
      // Pre-compaction cumulative baseline from earlier normal turns
      setLastPersistedRuntimeUsageTotals({
        inputTokens: 100_000,
        outputTokens: 5_000,
        cacheReadTokens: 80_000,
        model: 'gpt-5.4',
      });

      // Codex emits updated running_total during native compaction turn (+20k input, +2k output)
      setExternalCurrentTurnUsage({
        inputTokens: 120_000,
        outputTokens: 7_000,
        cacheReadTokens: 90_000,
        model: 'gpt-5.4',
        semantics: 'running_total',
      });

      const settled = __settleExternalCompactionUsageForTests();
      expect(settled.report).not.toBeNull();
      expect(settled.report?.status).toBe('compaction');
      expect(settled.report?.turnId).toMatch(/^codex-compact-/);
      // Compaction turn delta only: 20k input, 2k output, 10k cacheRead
      expect(settled.usage?.inputTokens).toBe(20_000);
      expect(settled.usage?.outputTokens).toBe(2_000);
      expect(settled.usage?.cacheReadTokens).toBe(10_000);

      // Baseline is now anchored at 120k/7k/90k so the next normal turn will not re-bill compaction tokens
      expect(getLastPersistedRuntimeUsageTotals()).toMatchObject({
        inputTokens: 120_000,
        outputTokens: 7_000,
        cacheReadTokens: 90_000,
      });
    });

    it('captures rawResponse/completed exact usage during Codex native compact turn and advances baseline without double counting', async () => {
      const runtime = new CodexRuntime();
      const rpc = { call: vi.fn(async () => ({})) };
      const codexProc = {
        exited: false,
        runtimeSource: 'managed-provider',
        threadId: 'thread-compact-p1',
        currentTurnId: '',
        compactControl: null,
        activeRootTurnAdmission: null,
        exactUsageByTurn: new Map(),
        rpc,
      };
      const emitted: UnifiedEvent[] = [];
      const parseNotification = (method: string, params: unknown) =>
        (
          runtime as unknown as {
            parseNotification(
              proc: typeof codexProc,
              notificationMethod: string,
              notificationParams: unknown,
              asyncEmit: (ev: UnifiedEvent) => void,
            ): UnifiedEvent | UnifiedEvent[] | null;
          }
        ).parseNotification(codexProc, method, params, (ev) => {
          emitted.push(ev);
        });

      // Pre-compaction baseline from earlier normal turns
      setLastPersistedRuntimeUsageTotals({
        inputTokens: 100_000,
        outputTokens: 5_000,
        cacheReadTokens: 80_000,
        cacheCreationTokens: 0,
        model: 'gpt-5.4',
      });

      const compactPromise = runtime.compactContext(
        codexProc as unknown as import('../runtimes/types').RuntimeProcess,
      );
      await vi.waitFor(() =>
        expect(rpc.call).toHaveBeenCalledWith('thread/compact/start', { threadId: 'thread-compact-p1' }, 15_000),
      );

      expect(parseNotification('turn/started', {
        threadId: 'thread-compact-p1',
        turn: { id: 'compact-turn-p1', status: 'inProgress' },
      })).toBeNull();

      // Only rawResponse/completed arrives (no thread/tokenUsage/updated)
      expect(parseNotification('rawResponse/completed', {
        threadId: 'thread-compact-p1',
        turnId: 'compact-turn-p1',
        responseId: 'resp-compact-1',
        usage: {
          inputTokens: 15_000,
          outputTokens: 1_200,
          cachedInputTokens: 10_000,
          cacheWriteInputTokens: 0,
          reasoningOutputTokens: 300,
        },
      })).toBeNull();

      expect(parseNotification('turn/completed', {
        threadId: 'thread-compact-p1',
        turn: { id: 'compact-turn-p1', status: 'completed', error: null },
      })).toBeNull();

      await expect(compactPromise).resolves.toBeUndefined();

      // CodexRuntime must emit delta usage for the compaction control turn
      const usageEvent = emitted.find((e): e is Extract<UnifiedEvent, { kind: 'usage' }> => e.kind === 'usage');
      expect(usageEvent).toBeDefined();
      expect(usageEvent?.semantics).toBe('delta');
      expect(usageEvent?.inputTokens).toBe(15_000);
      expect(usageEvent?.outputTokens).toBe(1_200);
      expect(usageEvent?.cacheReadTokens).toBe(10_000);

      // Feed emitted usage into external-session compaction settlement
      setExternalCurrentTurnUsage({
        inputTokens: usageEvent!.inputTokens,
        outputTokens: usageEvent!.outputTokens,
        cacheReadTokens: usageEvent!.cacheReadTokens,
        cacheCreationTokens: usageEvent!.cacheCreationTokens,
        thinkingTokens: usageEvent!.thinkingTokens,
        model: 'gpt-5.4',
        semantics: usageEvent!.semantics,
      });

      const settled = __settleExternalCompactionUsageForTests();
      expect(settled.report?.status).toBe('compaction');
      expect(settled.usage?.inputTokens).toBe(15_000);
      expect(settled.usage?.outputTokens).toBe(1_200);
      // Cumulative baseline advanced from 100k/5k/80k → 115k/6.2k/90k
      expect(getLastPersistedRuntimeUsageTotals()).toMatchObject({
        inputTokens: 115_000,
        outputTokens: 6_200,
        cacheReadTokens: 90_000,
      });
    });

    it('does not emit a 0-token phantom compaction ledger row when no usage notification or zero tokens arrived', () => {
      setLastPersistedRuntimeUsageTotals({
        inputTokens: 50_000,
        outputTokens: 2_000,
        model: 'gpt-5.4',
      });
      setExternalCurrentTurnUsage(null);

      const settledNull = __settleExternalCompactionUsageForTests();
      expect(settledNull.report).toBeNull();
      expect(settledNull.usage).toBeUndefined();

      // Even if a usage object carries only a model name (0 tokens), never emit a phantom compaction row
      setExternalCurrentTurnUsage({ model: 'gpt-5.4', semantics: 'delta' });
      const settledZero = __settleExternalCompactionUsageForTests();
      expect(settledZero.report).toBeNull();
      expect(settledZero.usage).toBeUndefined();

      // Baseline remains untouched
      expect(getLastPersistedRuntimeUsageTotals()).toMatchObject({
        inputTokens: 50_000,
        outputTokens: 2_000,
      });
    });
  });

  describe('4. Antigravity AGY_CLI_AUTO_COMPACT_OVERRIDE probe', () => {
    it('stays off by default, accepts positive integers, and filters invalid values', () => {
      expect(normalizeAntigravityAutoCompactOverride(undefined)).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('')).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('   ')).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('256000')).toBe('256000');
      expect(normalizeAntigravityAutoCompactOverride(' 200000 ')).toBe('200000');
      expect(normalizeAntigravityAutoCompactOverride('0')).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('-100')).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('abc')).toBeUndefined();
      expect(normalizeAntigravityAutoCompactOverride('123.45')).toBeUndefined();

      const envDefault = applyAntigravityAutoCompactOverrideEnv(
        { PATH: '/usr/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: 'invalid' },
        {},
      );
      expect(envDefault.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBeUndefined();

      const envValid = applyAntigravityAutoCompactOverrideEnv(
        { PATH: '/usr/bin' },
        { AGY_CLI_AUTO_COMPACT_OVERRIDE: '256000' },
      );
      expect(envValid.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('256000');
    });

    it('produces distinct agyWarmKey values for distinct valid AGY_CLI_AUTO_COMPACT_OVERRIDE thresholds', () => {
      const scenario = { type: 'desktop' as const };
      vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', '');
      const keyOff = __computeAgyWarmKeyForTests('sess-warm', '/tmp/ws', scenario, 'gemini-4-neon', 'auto', 'medium', 'rev-1', undefined);

      vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', '256000');
      const key256k = __computeAgyWarmKeyForTests('sess-warm', '/tmp/ws', scenario, 'gemini-4-neon', 'auto', 'medium', 'rev-1', undefined);

      vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', '200000');
      const key200k = __computeAgyWarmKeyForTests('sess-warm', '/tmp/ws', scenario, 'gemini-4-neon', 'auto', 'medium', 'rev-1', undefined);

      expect(keyOff).not.toBe(key256k);
      expect(key256k).not.toBe(key200k);
      expect(keyOff).not.toBe(key200k);
    });
  });

  describe('5. Offline 0-LLM handoff endpoints & sidecar composition', () => {
    it('classifies GET /api/sessions/:id/handoff-preview and POST /api/sessions/:id/handoff as session', () => {
      expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/sessions/sess-1/handoff-preview', { method: 'GET' })))
        .toBe('session');
      expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/sessions/sess-1/handoff', { method: 'POST' })))
        .toBe('session');
    });

    it('validates desktop vs IM/employee handoff eligibility and packet byte ceiling', () => {
      const baseMeta: SessionMetadata = {
        id: 'sess-desktop',
        agentDir: '/tmp/ws',
        title: '桌面会话',
        createdAt: '2026-12-29T00:00:00.000Z',
        lastActiveAt: '2026-12-29T00:05:00.000Z',
        origin: { kind: 'desktop', surface: 'new_chat_button' },
      };
      expect(validateHandoffEligibility(baseMeta)).toEqual({ allowed: true });

      expect(validateHandoffEligibility({
        ...baseMeta,
        origin: { kind: 'agent-channel', surface: 'unknown' },
      })).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

      expect(validateHandoffEligibility({
        ...baseMeta,
        source: 'telegram_private',
      })).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

      expect(validateHandoffEligibility({
        ...baseMeta,
        employeeId: 'emp-123',
      })).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

      expect(validateHandoffEligibility(baseMeta, { boundEmployeeId: 'emp-456' }))
        .toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

      expect(validateCustomHandoffPacket('a'.repeat(MAX_HANDOFF_PACKET_BYTES)).ok).toBe(true);
      expect(validateCustomHandoffPacket('a'.repeat(MAX_HANDOFF_PACKET_BYTES + 1))).toMatchObject({
        ok: false,
        code: 'PACKET_TOO_LARGE',
      });
    });

    it('builds deterministic 0-LLM packet bounded to <= 4096 UTF-8 bytes without splitting multi-byte chars', () => {
      const meta: SessionMetadata = {
        id: 'sess-long',
        agentDir: '/tmp/ws',
        title: '超长中文与Emoji测试🚀',
        createdAt: '2026-12-29T00:00:00.000Z',
        lastActiveAt: '2026-12-29T00:10:00.000Z',
        runtime: 'builtin',
        model: 'claude-opus-4-6[1m]',
      };
      const messages: SessionMessage[] = [
        {
          id: 'u1',
          role: 'user',
          content: '请检查 src/server/utils/model-capabilities.ts 和 src/server/runtimes/codex.ts\n- [ ] 补齐 Codex compact 归账\nTODO: 验证 UTF-8 截断',
          timestamp: '2026-12-29T00:01:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          content: `已修改完成。${'中文内容与火箭🚀'.repeat(400)}`,
          timestamp: '2026-12-29T00:02:00.000Z',
        },
      ];

      const packet = buildOfflineHandoffPacket(meta, messages);
      expect(packet.sessionId).toBe('sess-long');
      expect(packet.title).toBe('超长中文与Emoji测试🚀');
      expect(packet.messageCount).toBe(2);
      expect(packet.packetBytes).toBe(Buffer.byteLength(packet.packetMarkdown, 'utf8'));
      expect(packet.packetBytes).toBeLessThanOrEqual(MAX_HANDOFF_PACKET_BYTES);
      expect(packet.packetMarkdown).toContain('src/server/utils/model-capabilities.ts');
      expect(packet.packetMarkdown).toContain('补齐 Codex compact 归账');
      expect(packet.packetMarkdown).not.toContain('\uFFFD');

      // Explicit truncation boundary check on dense multi-byte text
      const dense = '汉🚀'.repeat(1000);
      const truncated = truncateUtf8Bytes(dense, MAX_HANDOFF_PACKET_BYTES);
      expect(truncated.truncated).toBe(true);
      expect(truncated.bytes).toBeLessThanOrEqual(MAX_HANDOFF_PACKET_BYTES);
      expect(truncated.bytes).toBe(Buffer.byteLength(truncated.text, 'utf8'));
      expect(truncated.text).not.toContain('\uFFFD');
    });

    it('handles HTTP status codes & payloads for handoff-preview and handoff routes (200/404/400/503)', async () => {
      const desktopSession: SessionData = {
        id: 'sess-ok',
        agentDir: '/tmp/ws',
        title: '桌面任务',
        createdAt: '2026-12-29T00:00:00.000Z',
        lastActiveAt: '2026-12-29T00:05:00.000Z',
        origin: { kind: 'desktop', surface: 'new_chat_button' },
        runtime: 'builtin',
        model: 'claude-opus-4-6[1m]',
        messages: [
          { id: 'm1', role: 'user', content: '修改 src/server/index.ts', timestamp: '2026-12-29T00:01:00.000Z' },
        ],
      };
      const imSession: SessionData = {
        ...desktopSession,
        id: 'sess-im',
        origin: { kind: 'agent-channel', surface: 'unknown' },
      };
      const store = new Map<string, SessionData>([
        ['sess-ok', desktopSession],
        ['sess-im', imSession],
      ]);

      const previewDeps = {
        getSessionData: async (id: string) => store.get(id) ?? null,
        isHistoryVisibleSession: () => true,
        findBoundEmployeeId: async () => undefined,
      };

      // Malformed URI -> 400 Invalid session ID (never 500)
      expect(await handleHandoffPreviewRequest('%E0%A4%A', previewDeps)).toEqual({
        status: 400,
        body: { success: false, error: 'Invalid session ID.' },
      });
      // Missing session -> 404
      expect(await handleHandoffPreviewRequest('missing', previewDeps)).toEqual({
        status: 404,
        body: { success: false, error: 'Session not found.' },
      });
      // IM session -> 400 HANDOFF_UNSUPPORTED
      expect(await handleHandoffPreviewRequest('sess-im', previewDeps)).toMatchObject({
        status: 400,
        body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
      });
      // Desktop session -> 200
      const okPreview = await handleHandoffPreviewRequest('sess-ok', previewDeps);
      expect(okPreview.status).toBe(200);
      expect(okPreview.body).toMatchObject({
        success: true,
        sessionId: 'sess-ok',
        title: '桌面任务',
        messageCount: 1,
      });

      const createdSnapshots: Array<Partial<SessionMetadata>> = [];
      const rolledBack: string[] = [];
      const createDeps = {
        ...previewDeps,
        continuationBirthFields: (pred: SessionMetadata, at: string) => ({
          continuationOf: { sessionId: pred.id, at },
          title: pred.title,
        }),
        createSession: async (_dir: string, snapshot: Partial<SessionMetadata>) => {
          createdSnapshots.push(snapshot);
          return {
            ...desktopSession,
            id: 'sess-new-1',
            ...snapshot,
          };
        },
        publishSessionForHandoff: async () => true,
        deleteSessionOnRollback: (id: string) => rolledBack.push(id),
        nowIso: () => '2026-12-29T08:00:00.000Z',
      };

      // Malformed URI / invalid JSON / PACKET_TOO_LARGE
      expect((await handleHandoffCreateRequest('%E0%A4%A', '{}', createDeps)).status).toBe(400);
      expect(await handleHandoffCreateRequest('sess-ok', '{bad-json', createDeps)).toEqual({
        status: 400,
        body: { success: false, error: 'Invalid JSON payload.' },
      });
      expect(await handleHandoffCreateRequest('sess-ok', JSON.stringify({ packetMarkdown: 'x'.repeat(4097) }), createDeps)).toMatchObject({
        status: 400,
        body: { success: false, code: 'PACKET_TOO_LARGE' },
      });

      // Success 200
      const okCreate = await handleHandoffCreateRequest('sess-ok', JSON.stringify({ packetMarkdown: '# 自定义包' }), createDeps);
      expect(okCreate).toEqual({
        status: 200,
        body: {
          success: true,
          sourceSessionId: 'sess-ok',
          newSessionId: 'sess-new-1',
          continuationOf: { sessionId: 'sess-ok', at: '2026-12-29T08:00:00.000Z' },
        },
      });
      expect(createdSnapshots[0]?.handoffPacketMarkdown).toBe('# 自定义包');

      // Publish failure -> 503 + rollback
      const failCreate = await handleHandoffCreateRequest('sess-ok', '{}', {
        ...createDeps,
        publishSessionForHandoff: async () => false,
      });
      expect(failCreate.status).toBe(503);
      expect(rolledBack).toEqual(['sess-new-1']);
    });
  });
});
