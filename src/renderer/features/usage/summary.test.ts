import { describe, expect, it } from 'vitest';
import { summarize } from './summary';

const api = { runtime: 'builtin', providerId: 'deepseek', model: 'm', inputTokens: 100, costUsd: 2 };

describe('usage ledger', () => {
  it('keeps quotas out of the API estimate even with a supplied cost', () => {
    const summary = summarize([api, ...['org:a', 'codex-sub', 'anthropic-sub', 'xai-sub', 'custom'].map(providerId => ({ ...api, providerId })),
      { ...api, runtime: 'antigravity' }, { ...api, runtime: 'codex', providerId: null }]);
    expect(summary.usd).toBe(2);
    expect(summary.quota.input).toBe(700);
    expect(summary.api.input).toBe(100);
  });

  it('distinguishes unknown prices from zero and excludes unknown channels', () => {
    expect(summarize([{ ...api, costUsd: 0 }]).usd).toBe(0);
    const result = summarize([{ ...api, costUsd: undefined }, { ...api, providerId: 'deleted' }]);
    expect(result.usd).toBeUndefined();
    expect(result.unpriced).toBe(1);
    expect(result.quota.input).toBe(100);
    expect(result.unknown).toBe(1);
  });

  it('counts cache reads once in the input mix and groups by runtime', () => {
    const result = summarize([{ ...api, runtime: 'claude-code', cacheReadTokens: 200, cacheWriteTokens: 100 }]);
    expect(result.hit).toBe(0.5);
    expect(result.runtimes.get('claude-code')).toBe(400);
  });
});

it('keeps API-key plans in quota and distinguishes metered siblings', () => {
  const rows = ['moonshot-coding', 'zhipu', 'volcengine', 'xiaomi-mimo-token-plan', 'aliyun-bailian-coding',
    'volcengine-api', 'zhipu-ai', 'xiaomi-mimo', 'moonshot'].map(providerId => ({ ...api, providerId }));
  expect(summarize(rows)).toMatchObject({ usd: 8, quota: { input: 500 }, unknown: 0 });
});

it('requires every consumed price and applies input tiers and cache rates', () => {
  const row = { ...api, costUsd: null, cacheReadTokens: 300, cacheWriteTokens: 100 };
  const prices = new Map([['deepseek', new Map([['m', {
    source: 'custom' as const, input: 2, cacheRead: 1, cacheWrite: 5, tiers: [{ aboveInputTokens: 400, input: 4 }],
  }]])]]);
  expect(summarize([row], prices).usd).toBeCloseTo(0.0012, 7);
  expect(summarize([{ ...row, outputTokens: 1 }], prices).usd).toBeUndefined();
});

it('keeps non-preset aliases out of the API bucket even when cost is supplied', () => {
  const rows = ['openai', 'anthropic', 'google', 'gemini', 'anthropic-api', 'google-gemini']
    .map(providerId => ({ ...api, providerId }));
  expect(summarize(rows)).toMatchObject({ unknown: 4, quota: { input: 400 }, api: { input: 200 }, usd: 4 });
});

it('does not flag zero usage as missing a price', () => {
  const empty = { ...api, inputTokens: 0, outputTokens: 0, costUsd: null };
  expect(summarize([empty])).toMatchObject({ unpriced: 0, usd: undefined });
});
