import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSanitizedAcpUsageProbeRecord,
  isAcpUsageProbeEnabled,
  maybeRecordAcpUsageProbe,
} from './antigravity';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity ACP raw usage probe (#145-W0A)', () => {
  it('is disabled by default and writes nothing to disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenteam-acp-probe-off-'));
    tempDirs.push(tmpDir);
    const probePath = path.join(tmpDir, 'probe.jsonl');

    const env: NodeJS.ProcessEnv = {};
    expect(isAcpUsageProbeEnabled(env)).toBe(false);

    const record = await maybeRecordAcpUsageProbe({
      model: 'gemini-3-pro',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      stopReason: 'end_turn',
      rawUsage: { inputTokens: 100, outputTokens: 40, thoughtTokens: 15 },
      emittedUsage: { inputTokens: 100, outputTokens: 55, thinkingTokens: 15 },
    }, env);

    expect(record).toBeNull();
    expect(fs.existsSync(probePath)).toBe(false);
  });

  it('writes strictly whitelisted numeric fields and strips injected sensitive keys when enabled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenteam-acp-probe-on-'));
    tempDirs.push(tmpDir);
    const probePath = path.join(tmpDir, 'probe.jsonl');

    const env: NodeJS.ProcessEnv = {
      AGENTEAM_DEBUG_ACP_USAGE: '1',
      AGENTEAM_DEBUG_ACP_USAGE_PATH: probePath,
    };
    expect(isAcpUsageProbeEnabled(env)).toBe(true);

    const record = await maybeRecordAcpUsageProbe({
      cliVersion: '0.1.0-test',
      model: 'gemini-3-pro',
      sessionId: 'sess-acp-1',
      turnId: 'turn-acp-1',
      stopReason: 'end_turn',
      rawUsage: {
        inputTokens: 1200,
        outputTokens: 300,
        thoughtTokens: 180,
        cachedReadTokens: 600,
        totalTokens: 1680,
        prompt: 'TOP SECRET USER PROMPT',
        text: 'TOP SECRET ASSISTANT REPLY',
        apiKey: 'sk-super-secret-key',
        token: 'bearer-secret-token',
      },
      emittedUsage: {
        inputTokens: 1200,
        outputTokens: 480,
        thinkingTokens: 180,
        cacheReadTokens: 600,
      },
    }, env);

    expect(record).not.toBeNull();
    const rawText = fs.readFileSync(probePath, 'utf8').trim();
    expect(rawText).not.toContain('TOP SECRET');
    expect(rawText).not.toContain('sk-super-secret');
    expect(rawText).not.toContain('bearer-secret');
    expect(rawText).not.toContain('apiKey');
    expect(rawText).not.toContain('"prompt"');
    expect(rawText).not.toContain('"text"');
    expect(rawText).not.toContain('"token"');

    const parsed = JSON.parse(rawText) as ReturnType<typeof buildSanitizedAcpUsageProbeRecord>;
    expect(parsed).toMatchObject({
      cliVersion: '0.1.0-test',
      model: 'gemini-3-pro',
      sessionId: 'sess-acp-1',
      turnId: 'turn-acp-1',
      stopReason: 'end_turn',
      rawUsage: {
        inputTokens: 1200,
        outputTokens: 300,
        thoughtTokens: 180,
        cachedReadTokens: 600,
        totalTokens: 1680,
      },
      emittedUsage: {
        inputTokens: 1200,
        outputTokens: 480,
        thinkingTokens: 180,
        cacheReadTokens: 600,
      },
    });
    expect(parsed.rawUsageKeys).toEqual([
      'inputTokens',
      'outputTokens',
      'thoughtTokens',
      'cachedReadTokens',
      'totalTokens',
    ]);
  });
});
