import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import type { Provider } from '@/config/types';
import { OrgLlmProviderCard } from './OrgLlmProviderCard';

function orgProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    vendor: 'DeepSeek',
    cloudProvider: '组织',
    type: 'api',
    primaryModel: 'deepseek-chat',
    isBuiltin: false,
    config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
    authType: 'api_key',
    apiProtocol: 'anthropic',
    models: [
      { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
    ],
    managedBy: 'hub-org-llm',
    orgSlug: 'eentmzk',
    orgQuota: {
      day: '2026-12-08',
      currency: 'CNY',
      memberDailyUsedPct: 12.4,
      exhausted: false,
      exhaustedScope: null,
    },
    ...overrides,
  };
}

describe('OrgLlmProviderCard', () => {
  it.each([
    ['zh-CN', '海外模型 · 今日', '国产模型 · 今日'],
    ['en-US', 'Global · Day', 'Domestic · Day'],
  ])('localizes unlabeled buckets in the %s compact card', async (language, overseas, domestic) => {
    await i18n.changeLanguage(language);
    const buckets = ['overseas_premium', '__other__'].map(groupKey => ({
      groupKey, period: 'day' as const, usedPoints: 20, capPoints: 100, remainingPoints: 80, usedPct: 20,
    }));
    render(<OrgLlmProviderCard provider={orgProvider({
      orgQuota: { ...orgProvider().orgQuota!, pointsPerCny: 100, buckets },
    })} />);
    expect(screen.getByText(overseas)).toBeVisible();
    expect(screen.getByText(domestic)).toBeVisible();
  });

  it('shows the sanitized server label for unknown buckets', () => {
    const { container } = render(<OrgLlmProviderCard provider={orgProvider({
      orgQuota: { ...orgProvider().orgQuota!, pointsPerCny: 100, buckets: [{
        groupKey: 'custom', label: '自定义 ¥120 120 元 CNY 120 (ZenMux)', period: 'day',
        usedPoints: 20, capPoints: 100, remainingPoints: 80, usedPct: 20,
      }] },
    })} />);
    expect(screen.getByText('自定义 · 今日')).toBeVisible();
    expect(container.innerHTML).not.toMatch(/ZenMux|CNY|¥|元/i);
  });

  it('shows points and refresh without routing or currency data', () => {
    const { container } = render(<OrgLlmProviderCard provider={orgProvider({
      orgQuota: { ...orgProvider().orgQuota!, pointsPerCny: 100, buckets: [{
        groupKey: 'overseas_premium', label: '服务端名称 (ZenMux)', period: 'day',
        usedPoints: 6800, capPoints: 8000, remainingPoints: 1200, usedPct: 85, exhausted: false,
      }] },
    })} />);
    expect(container).toHaveTextContent('海外模型 · 今日');
    expect(container.querySelector('.org-compact strong')).toHaveTextContent('余 1,200');
    expect(container).toHaveTextContent('余 1,200 / 8,000 积分');
    expect(container.innerHTML).not.toMatch(/ZenMux|CNY|¥|元/i);
    expect(container.textContent).not.toContain('%');
    for (const element of container.querySelectorAll('[aria-label], [title]')) {
      expect(element.getAttribute('aria-label') ?? '').not.toContain('%');
      expect(element.getAttribute('title') ?? '').not.toContain('%');
    }
    expect(screen.getByRole('button', { name: '刷新积分' })).toBeVisible();
  });

  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders the minimal read-only card: title, quota pill, models and one usage line', () => {
    const { container } = render(<OrgLlmProviderCard provider={orgProvider()} />);

    expect(screen.getByText('EENT 麻醉科')).toBeVisible();
    expect(screen.getByText('组织配额')).toBeVisible();
    expect(screen.getByText('DeepSeek Chat')).toBeVisible();
    expect(screen.getByText('今日已用 12%')).toBeVisible();
    expect(container.querySelector('[data-org-quota-state="available"]')).not.toBeNull();
    // No API-key input and no manage affordance on a read-only organization card.
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    const card = container.querySelector('[data-org-llm-provider="org:eentmzk"]') as HTMLElement;
    expect(card.className).not.toContain('justify-between');
  });

  it('shows the warning state when the organization quota is exhausted', () => {
    const { container } = render(
      <OrgLlmProviderCard
        provider={orgProvider({
          orgQuota: {
            day: '2026-12-08',
            currency: 'CNY',
            memberDailyUsedPct: 100,
            exhausted: true,
            exhaustedScope: 'member_daily',
          },
        })}
      />,
    );

    expect(screen.getByText('今日额度已用完')).toBeVisible();
    expect(container.querySelector('[data-org-quota-state="exhausted"]')).not.toBeNull();
  });

  it('renders multiple models on a single truncated line with count badge and shows — when quota pct is missing', () => {
    const { container } = render(
      <OrgLlmProviderCard
        provider={orgProvider({
          models: [
            { model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' },
            { model: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro', modelSeries: 'deepseek' },
          ],
          orgQuota: undefined,
        })}
      />,
    );

    const summary = screen.getByText('DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(summary).toHaveAttribute('title', 'DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(summary.className).toContain('truncate');
    expect(screen.getByText('2 模型')).toBeVisible();
    expect(screen.getByText('—')).toBeVisible();
    expect(screen.queryByText('今日已用 0%')).not.toBeInTheDocument();
    expect(container.querySelector('button')).toBeNull();
  });
});
