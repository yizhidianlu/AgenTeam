import type { CatalogModelPricing } from '@/config/services/modelDiscoveryService';
import { PRESET_PROVIDERS, type Provider } from '@/config/types';

export type Channel = Pick<Provider, 'id' | 'type' | 'orgQuota'>;
export interface LedgerRow {
  providerId?: string | null;
  model: string;
  runtime: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  thinkingTokens?: number | null;
  costUsd?: number | null;
}

// These presets use API credentials but draw from a plan balance.
const plans = new Set(['moonshot-coding', 'zhipu', 'xiaomi-mimo-token-plan', 'volcengine', 'aliyun-bailian-coding']);

export function classifier(providers: Channel[]) {
  const channels = new Map([...PRESET_PROVIDERS, ...providers].map(p => [p.id, p]));
  return ({ providerId, runtime }: LedgerRow) => {
    const channel = providerId ? channels.get(providerId) : undefined;
    if (runtime === 'antigravity' || (runtime === 'codex' && !providerId)
      || providerId?.startsWith('org:') || providerId === 'antigravity-cli'
      || ['anthropic-sub', 'codex-sub', 'xai-sub', 'antigravity-sub'].includes(providerId ?? '')
      || plans.has(providerId ?? '') || channel?.type === 'subscription' || channel?.orgQuota) return 'quota';
    return channel?.type === 'api' ? 'api' : 'unknown';
  };
}

export type Prices = Map<string, Map<string, CatalogModelPricing>>;

function counts(row: LedgerRow) {
  return {
    input: row.inputTokens, output: row.outputTokens, cacheRead: row.cacheReadTokens,
    cacheWrite: row.cacheWriteTokens, thinking: row.thinkingTokens,
  };
}

function estimate(row: LedgerRow, rates?: CatalogModelPricing) {
  if (row.costUsd != null && Number.isFinite(row.costUsd) && row.costUsd >= 0) return row.costUsd;
  if (!rates) return undefined;
  const context = (row.inputTokens ?? 0) + (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0);
  const tier = rates.tiers?.filter(t => context > t.aboveInputTokens)
    .sort((a, b) => b.aboveInputTokens - a.aboveInputTokens)[0];
  const prices = { ...rates, ...tier };
  let usd = 0;
  let priced = false;
  const tokens = counts(row);
  for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) {
    const n = tokens[key];
    if (n == null || n === 0) continue;
    const rate = prices[key === 'thinking' ? 'output' : key];
    if (rate == null || !Number.isFinite(rate) || rate < 0) return undefined;
    usd += n * rate / 1e6;
    priced = true;
  }
  return priced ? usd : undefined;
}

function bucket() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, total: 0 };
}

export function summarize(rows: LedgerRow[], providers: Channel[], prices: Prices = new Map()) {
  const classify = classifier(providers);
  const api = bucket();
  const quota = bucket();
  const runtimes = new Map<string, number>();
  let reads = 0;
  let context = 0;
  let usd: number | undefined;
  let unpriced = 0;
  let unknown = 0;
  for (const row of rows) {
    const channel = classify(row);
    const tokens = counts(row);
    const total = Object.values(tokens).reduce<number>((sum, value) => sum + (value ?? 0), 0);
    runtimes.set(row.runtime, (runtimes.get(row.runtime) ?? 0) + total);
    reads += tokens.cacheRead ?? 0;
    context += (tokens.input ?? 0) + (tokens.cacheWrite ?? 0);
    if (channel === 'unknown') {
      unknown++;
    }
    const target = channel === 'api' ? api : quota;
    target.total += total;
    for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) target[key] += tokens[key] ?? 0;
    if (channel === 'api') {
      const cost = estimate(row, prices.get(row.providerId!)?.get(row.model));
      if (cost == null) unpriced++;
      else usd = (usd ?? 0) + cost;
    }
  }
  return { api, quota, runtimes, hit: context + reads ? reads / (context + reads) : undefined, usd, unknown, unpriced };
}
