import { afterEach, describe, expect, it, vi } from 'vitest';

const managementApiMock = vi.fn();
const activityTokenMock = vi.fn(() => 'test-session-activity-token');

vi.mock('../utils/management-api-client', () => ({
  managementApi: (...args: unknown[]) => managementApiMock(...args),
}));

vi.mock('../session-engine/activity-reporter', () => ({
  currentSessionActivityToken: () => activityTokenMock(),
}));

import {
  __configureUsageReporterForTests,
  __flushUsageReportsForTests,
  __getUsageReporterStatsForTests,
  __resetUsageReporterForTests,
  buildTurnModelUsage,
  reportTurnUsage,
  successfulTurnUsageReport,
  terminalTurnUsageReport,
} from './usage-reporter';

afterEach(async () => {
  await __flushUsageReportsForTests();
  __resetUsageReporterForTests();
  managementApiMock.mockReset();
  activityTokenMock.mockReturnValue('test-session-activity-token');
});

describe('successfulTurnUsageReport', () => {
  const base = {
    completedAt: '2026-12-01T10:00:00.000Z',
    turnId: 'turn-1',
    runtime: 'builtin',
    providerId: 'anthropic-sub',
    source: 'builtin-sdk-result' as const,
    usage: { model: 'claude-x', inputTokens: 0, outputTokens: 5 },
  };

  it('records only turns the adapter classified as successful', () => {
    expect(successfulTurnUsageReport({ ...base, succeeded: true })).toMatchObject({
      turnId: 'turn-1', providerId: 'anthropic-sub', completedAtMs: Date.parse(base.completedAt),
    });
    expect(successfulTurnUsageReport({ ...base, succeeded: false })).toBeNull();
    // idle without a completion instant is not success
    expect(successfulTurnUsageReport({ ...base, succeeded: true, completedAt: undefined })).toBeNull();
    expect(successfulTurnUsageReport({ ...base, succeeded: true, turnId: null })).toBeNull();
  });

  it('keeps an explicit 0 as 0 and never invents missing fields', () => {
    const [row] = successfulTurnUsageReport({ ...base, succeeded: true })!.models;
    expect(row).toEqual({ model: 'claude-x', inputTokens: 0, outputTokens: 5 });
    expect('cacheReadTokens' in row).toBe(false);
  });

  it('prefers the per-model breakdown and maps cache creation to cache write', () => {
    expect(buildTurnModelUsage({
      inputTokens: 9, outputTokens: 9,
      modelUsage: {
        'claude-a': { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 3 },
        'claude-b': { inputTokens: 4, outputTokens: 5 },
      },
    })).toEqual([
      { model: 'claude-a', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 3 },
      { model: 'claude-b', inputTokens: 4, outputTokens: 5 },
    ]);
    expect(buildTurnModelUsage({ inputTokens: 1, outputTokens: 1 })).toEqual([]);
  });

  it('records failed and compaction terminals with their status', () => {
    const failed = terminalTurnUsageReport({
      ...base,
      status: 'failed',
      completedAt: '2026-12-01T10:00:05.000Z',
    });
    expect(failed).toMatchObject({
      status: 'failed',
      turnId: 'turn-1',
      completedAtMs: Date.parse('2026-12-01T10:00:05.000Z'),
    });
    expect(terminalTurnUsageReport({
      ...base,
      status: 'aborted',
      turnId: null,
    })).toBeNull();
    expect(terminalTurnUsageReport({
      ...base,
      status: 'compaction',
    })?.status).toBe('compaction');
  });

  it('subtracts Codex cached input before ledger pricing and keeps thinking separate', () => {
    expect(buildTurnModelUsage({
      model: 'gpt-5.3-codex',
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 40,
      thinkingTokens: 7,
    }, undefined, 'codex')).toEqual([{
      model: 'gpt-5.3-codex',
      inputTokens: 60,
      outputTokens: 5,
      cacheReadTokens: 40,
      thinkingTokens: 7,
    }]);

    // Anthropic inputTokens are already non-cached.
    expect(buildTurnModelUsage({
      model: 'claude-x',
      inputTokens: 100,
      cacheReadTokens: 40,
    }, undefined, 'builtin')).toEqual([{
      model: 'claude-x',
      inputTokens: 100,
      cacheReadTokens: 40,
    }]);

    const [normalized] = successfulTurnUsageReport({
      ...base,
      runtime: 'codex',
      succeeded: true,
      usage: {
        model: 'gpt-5.3-codex',
        inputTokens: 100,
        outputTokens: 5,
        cacheReadTokens: 40,
      },
    })!.models;
    expect(normalized).toMatchObject({ inputTokens: 60, cacheReadTokens: 40 });
  });

  it('report payload carries only ids and numbers', () => {
    const report = successfulTurnUsageReport({ ...base, succeeded: true })!;
    const text = JSON.stringify(report);
    expect(Object.keys(report).sort()).toEqual(['completedAtMs', 'models', 'providerId', 'runtime', 'source', 'status', 'turnId']);
    expect(text).not.toMatch(/key|token"|secret|bearer|authorization/i);
  });

  it('refuses to fabricate a zero ledger row when usage is marked unconfirmedLedgerUsage (P1-A)', () => {
    const report = terminalTurnUsageReport({
      ...base,
      status: 'completed',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        model: undefined,
        modelUsage: undefined,
        unconfirmedLedgerUsage: true,
      } as Parameters<typeof terminalTurnUsageReport>[0]['usage'],
      fallbackModel: 'claude-sonnet-4-6',
    });
    expect(report).toBeNull();
  });
});

it.each(['builtin', 'claude-code', 'antigravity', 'codex'])('prices cache once for %s', runtime => {
  const usage = { inputTokens: runtime === 'codex' ? 12000 : 1000, cacheReadTokens: 4000, cacheCreationTokens: 7000 };
  expect(buildTurnModelUsage({ modelUsage: { m: usage } }, undefined, runtime))
    .toEqual([{ model: 'm', inputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 7000 }]);
});

describe('reportTurnUsage bounded idempotent retry (#145-W0A)', () => {
  const sampleReport = {
    turnId: 'turn-retry-1',
    runtime: 'builtin',
    providerId: 'anthropic-sub',
    completedAtMs: 1_760_000_000_000,
    source: 'builtin-sdk-result' as const,
    status: 'completed' as const,
    models: [{ model: 'claude-x', inputTokens: 100, outputTokens: 20 }],
  };

  it('retries transient failures up to bounded limit and delivers idempotent payload', async () => {
    __configureUsageReporterForTests({ maxRetries: 3, baseRetryDelayMs: 1 });
    managementApiMock
      .mockResolvedValueOnce({ ok: false, error: 'Management API 503 Service Unavailable' })
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ ok: true });

    reportTurnUsage(sampleReport);
    await __flushUsageReportsForTests();

    expect(managementApiMock).toHaveBeenCalledTimes(3);
    for (const call of managementApiMock.mock.calls) {
      expect(call[0]).toBe('/api/usage/turn');
      expect(call[1]).toBe('POST');
      expect(Object.keys(call[2] as Record<string, unknown>).sort()).toEqual([
        'completedAtMs',
        'models',
        'providerId',
        'runtime',
        'source',
        'status',
        'turnId',
      ]);
    }
  });

  it('does not retry non-retryable 400 validation rejections', async () => {
    __configureUsageReporterForTests({ maxRetries: 3, baseRetryDelayMs: 1 });
    managementApiMock.mockResolvedValueOnce({
      ok: false,
      code: 'INPUT_VALIDATION_ERROR',
      error: 'Invalid input: unknown field',
    });

    reportTurnUsage({ ...sampleReport, turnId: 'turn-400' });
    await __flushUsageReportsForTests();

    expect(managementApiMock).toHaveBeenCalledTimes(1);
  });

  it('bounds memory by dropping oldest queued reports when maxQueueSize is exceeded', async () => {
    __configureUsageReporterForTests({ maxRetries: 0, baseRetryDelayMs: 1, maxQueueSize: 2 });
    let releaseFirst!: () => void;
    const firstPending = new Promise<Record<string, unknown>>((resolve) => {
      releaseFirst = () => resolve({ ok: true });
    });
    managementApiMock
      .mockReturnValueOnce(firstPending)
      .mockResolvedValue({ ok: true });

    // Start first report in flight, then enqueue 3 more while queue cap is 2 so 1 oldest queued item is dropped.
    reportTurnUsage({ ...sampleReport, turnId: 'turn-q-1' });
    await Promise.resolve();
    reportTurnUsage({ ...sampleReport, turnId: 'turn-q-2' });
    reportTurnUsage({ ...sampleReport, turnId: 'turn-q-3' });
    reportTurnUsage({ ...sampleReport, turnId: 'turn-q-4' });

    releaseFirst();
    await __flushUsageReportsForTests();

    expect(__getUsageReporterStatsForTests().droppedCount).toBe(1);
    const deliveredTurnIds = managementApiMock.mock.calls.map((c) => (c[2] as { turnId: string }).turnId);
    expect(deliveredTurnIds).toEqual(['turn-q-1', 'turn-q-3', 'turn-q-4']);
  });
});
