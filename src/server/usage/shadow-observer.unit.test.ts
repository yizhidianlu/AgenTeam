import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __clearUsageShadowObservationsForTests,
  __flushUsageShadowWritesForTests,
  getRecentUsageShadowObservations,
  recordUsageShadowObservation,
} from './shadow-observer';

const originalObserveEnv = process.env.AGENTEAM_USAGE_SHADOW_OBSERVE;
const originalPathEnv = process.env.AGENTEAM_USAGE_SHADOW_PATH;
const tempDirs: string[] = [];

afterEach(async () => {
  await __flushUsageShadowWritesForTests();
  __clearUsageShadowObservationsForTests();
  if (originalObserveEnv === undefined) delete process.env.AGENTEAM_USAGE_SHADOW_OBSERVE;
  else process.env.AGENTEAM_USAGE_SHADOW_OBSERVE = originalObserveEnv;
  if (originalPathEnv === undefined) delete process.env.AGENTEAM_USAGE_SHADOW_PATH;
  else process.env.AGENTEAM_USAGE_SHADOW_PATH = originalPathEnv;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('usage shadow observer (#145-W0A)', () => {
  it('performs zero disk I/O by default and retains a bounded 64-entry ring buffer', async () => {
    delete process.env.AGENTEAM_USAGE_SHADOW_OBSERVE;
    delete process.env.AGENTEAM_USAGE_SHADOW_PATH;

    for (let i = 0; i < 70; i++) {
      recordUsageShadowObservation({
        sessionId: 'sess-1',
        turnId: `turn-${i}`,
        runtime: 'builtin',
        status: 'completed',
        source: 'builtin-sdk-result',
        granularity: 'cumulative_delta',
        completeness: 'complete',
        reportedModels: [{ model: 'claude-x', inputTokens: 10, outputTokens: 5 }],
      });
    }

    const recent = getRecentUsageShadowObservations();
    expect(recent).toHaveLength(64);
    expect(recent[0]?.turnId).toBe('turn-6');
    expect(recent[63]?.turnId).toBe('turn-69');
  });

  it('writes sanitized shadow JSONL with comparison diffs when explicitly enabled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenteam-shadow-test-'));
    tempDirs.push(tmpDir);
    const shadowFile = path.join(tmpDir, 'shadow.jsonl');
    process.env.AGENTEAM_USAGE_SHADOW_PATH = shadowFile;

    recordUsageShadowObservation({
      sessionId: 'sess-shadow',
      turnId: 'turn-shadow-1',
      runtime: 'builtin',
      providerId: 'anthropic-sub',
      status: 'completed',
      source: 'builtin-sdk-result',
      granularity: 'per_message_delta',
      completeness: 'partial',
      reportedModels: [{ model: 'claude-x', inputTokens: 80, outputTokens: 15 }],
      shadowComparison: {
        cumulativeDelta: { 'claude-x': { inputTokens: 200, outputTokens: 40 } },
        perMessageDelta: { 'claude-x': { inputTokens: 80, outputTokens: 15 } },
        regressedModels: ['claude-x'],
      },
    });

    await __flushUsageShadowWritesForTests();

    const lines = fs.readFileSync(shadowFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      sessionId: 'sess-shadow',
      turnId: 'turn-shadow-1',
      runtime: 'builtin',
      granularity: 'per_message_delta',
      completeness: 'partial',
      shadowComparison: {
        diffInputTokens: 120,
        diffOutputTokens: 25,
        regressedModels: ['claude-x'],
      },
    });
  });
});
