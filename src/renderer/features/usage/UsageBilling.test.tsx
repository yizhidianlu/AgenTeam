import { i18n } from '@/i18n';
import type { Provider } from '@/config/types';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import UsageStatsPanel from '@/components/UsageStatsPanel';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/config/services/providerService', () => ({ getAllProviders: async () => [] }));
vi.mock('@/api/sessionClient', () => ({ getGlobalStats: async () => ({ summary: {
  totalInputTokens: 10, totalOutputTokens: 10, totalCacheCreationTokens: 0, totalCacheReadTokens: 0,
  turnCount: 1, humanQueryCount: 1,
}, daily: [], byModel: {} }) }));
vi.mock('@/config/services/modelDiscoveryService', () => ({
  attachCatalogInfo: async () => [{ id: 'm', catalog: { match: 'exact', pricing: { input: 2 } } }],
}));

it('renders only metered estimates alongside quota and runtime cards', async () => {
  const row = { runtime: 'builtin', providerId: 'deepseek', inputTokens: 1000000, model: 'm' };
  invoke.mockResolvedValue([row, { ...row, providerId: 'org:a', costUsd: 99 }]);
  render(<UsageStatsPanel />);
  expect(await screen.findByText('按量估算（API）')).toBeVisible();
  expect(await screen.findByText('$2.00')).toBeVisible();
  expect(screen.getByText('订阅与官方额度')).toBeVisible();
  expect(screen.getByText('缓存与明细')).toBeVisible();
  expect(invoke).toHaveBeenCalledWith('cmd_usage_ledger_rows', {
    fromMs: expect.any(Number), toMs: expect.any(Number),
  });
  const { fromMs, toMs } = invoke.mock.calls[0][1];
  expect(toMs - fromMs).toBe(30 * 86400000);
  expect(screen.queryByText(/\$99|\$101|实付|总花费/)).toBeNull();
});

it('shows missing prices without inventing a zero bill', async () => {
  invoke.mockResolvedValue([{ runtime: 'builtin', providerId: 'deepseek', inputTokens: 4, model: 'missing' }]);
  render(<UsageStatsPanel />);
  expect(await screen.findByText('未定价')).toBeVisible();
  expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  expect(screen.queryByText('$0.00')).toBeNull();
});

it('does not recategorize an unknown historical channel from current API settings', async () => {
  invoke.mockResolvedValue([{ runtime: 'builtin', providerId: 'reused', inputTokens: 1000000, model: 'm' }]);
  render(<UsageStatsPanel providers={[{ id: 'reused', type: 'api' } as Provider]} />);
  await screen.findByText('按量估算（API）');
  expect(screen.queryByText('$2.00')).toBeNull();
  expect(screen.getByText('1.0M Tokens')).toBeVisible();
});

it('marks partial estimates and counts unpriced records', async () => {
  const row = { runtime: 'builtin', providerId: 'deepseek', inputTokens: 1000000, model: 'm' };
  invoke.mockResolvedValue([row, { ...row, model: 'missing' }]);
  render(<UsageStatsPanel />);
  expect(await screen.findByText('部分估算')).toBeVisible();
  expect(screen.getByText('$2.00')).toBeVisible();
  expect(screen.getByText('1 条')).toBeVisible();
});

it('shows an empty ledger', async () => {
  invoke.mockResolvedValue([]);
  render(<UsageStatsPanel />);
  expect(await screen.findByText('暂无账本明细')).toBeVisible();
});

it('distinguishes ledger failure from no usage', async () => {
  invoke.mockRejectedValue(new Error('offline'));
  render(<UsageStatsPanel />);
  expect(await screen.findByText('账本明细加载失败')).toBeVisible();
});

it('uses English row counts for missing prices and unknown channels', async () => {
  const original = i18n.language;
  await i18n.changeLanguage('en-US');
  try {
    const row = { runtime: 'builtin', providerId: 'deepseek', inputTokens: 100, model: 'missing' };
    invoke.mockResolvedValue([row, row, { ...row, providerId: 'google' }]);
    render(<UsageStatsPanel />);
    expect(await screen.findByText('API estimate')).toBeVisible();
    expect(screen.getByText('2 rows')).toBeVisible();
    expect(screen.getByText('1 row')).toBeVisible();
  } finally {
    await i18n.changeLanguage(original);
  }
});
