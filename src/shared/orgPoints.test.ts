import { describe, expect, it } from 'vitest';
import type { Provider, OrgQuotaBucket } from './config-types';
import { countdown, formatPoints, isOrgPoolExhausted, orgPoints, safeLabel } from './orgPoints';

const bucket = (groupKey: string, usedPct: number, period: 'day' | 'month' = 'day'): OrgQuotaBucket => ({
  groupKey, usedPct, period, usedPoints: usedPct, capPoints: 100, remainingPoints: 100 - usedPct,
});

function provider(...buckets: OrgQuotaBucket[]) {
  return {
    id: 'org:test', name: 'Team', primaryModel: 'a',
    models: ['a', 'b', 'c'].map(model => ({ model, quotaGroupKey: model })),
    orgQuota: { pointsPerCny: 100, buckets, memberDailyUsedPct: 99 },
  } as Provider;
}

describe('member points', () => {
  it.each(['org', 'team_daily', 'team_monthly', 'group'])('recognizes %s', scope => {
    const p = provider(bucket('a', 10));
    p.orgQuota!.exhaustedScope = scope;
    expect(orgPoints(p)?.level).toBe('warning');
  });
  it.each(['member_daily', 'member_monthly'])( 'excludes %s', scope => {
    expect(isOrgPoolExhausted(scope)).toBe(false);
  });
  it('maps unlabeled known buckets to translation keys', () => {
    const points = orgPoints(provider(bucket('overseas_premium', 10), bucket('__other__', 20)));
    expect(points?.rows.map(row => row.name)).toEqual(['premium', 'other']);
  });

  it('orders compact rows by pressure only on overflow and follows the selected model', () => {
    const p = provider(bucket('a', 79), bucket('b', 95), bucket('a', 80, 'month'));
    expect(orgPoints(p)?.level).toBe('warning');
    expect(orgPoints(p)?.current.period).toBe('month');
    expect(orgPoints(p)?.compact.map(b => b.percent)).toEqual([95, 80]);
    expect(orgPoints(p)?.panel.map(b => b.percent)).toEqual([79, 95, 80]);
    expect(orgPoints(p, 'b')?.level).toBe('critical');
    expect(orgPoints(p, 'A')?.current).toBeUndefined();
  });
  it('appends a tighter total without computing remaining points', () => {
    const p = provider(bucket('a', 30));
    Object.assign(p.orgQuota!, { memberDailyUsedPoints: 99, memberDailyCapPoints: 100, memberDailyRemainingPoints: 3 });
    expect(orgPoints(p)?.panel[1]).toMatchObject({ left: 3, percent: 99 });
    expect(orgPoints(p)?.current.group).toBeUndefined();
    Object.assign(p.orgQuota!, { memberDailyCapPoints: 0, memberMonthlyUsedPoints: 3,
      memberMonthlyCapPoints: 4, memberMonthlyRemainingPoints: 1 });
    expect(orgPoints(p)?.current).toMatchObject({ period: 'month', percent: 75 });
  });
  it('omits unlimited limits and legacy projections', () => {
    expect(orgPoints(provider({ ...bucket('a', 80), capPoints: 0 }))).toBeUndefined();
    const p = provider(bucket('a', 80));
    delete p.orgQuota!.pointsPerCny;
    expect(orgPoints(p)).toBeUndefined();
  });
  it('requires an available alternative across both periods', () => {
    const p = provider({ ...bucket('a', 60), exhausted: true });
    expect(orgPoints(p)?.level).toBe('critical');
    expect(orgPoints(p)?.alternative).toBeUndefined();
    p.orgQuota!.buckets!.push(bucket('b', 5), bucket('b', 100, 'month'), bucket('c', 20));
    expect(orgPoints(p)?.alternative?.model).toBe('c');
    expect(orgPoints(p, 'c')?.level).toBe('steady');
    p.orgQuota!.exhaustedScope = 'team_daily';
    expect(orgPoints(p)?.alternative).toBeUndefined();
  });
  it('keeps names intact and strips routing and legacy amounts from bucket labels', () => {
    const p = provider({ ...bucket('a', 10), label: '混元 ¥120 120 元 CNY 120 (ZenMux)' });
    p.name = '元智科技研究院';
    expect(orgPoints(p)?.org).toBe('元智科技研究院');
    expect(safeLabel('腾讯混元 T2')).toBe('腾讯混元 T2');
    expect(safeLabel('海外模型 (ZenMux)')).toBe('海外模型');
    expect(orgPoints(p)?.rows[0].label).toBe('混元');
  });
  it('prioritizes explicit exhaustion over a higher percentage', () => {
    const points = orgPoints(provider({ ...bucket('a', 1), exhausted: true }, bucket('a', 90, 'month'), bucket('b', 95)));
    expect(points?.current.empty).toBe(true);
    expect(points?.compact.map(row => row.percent)).toEqual([1, 95]);
  });
  it('uses the local reset clock and integer points', () => {
    const now = Date.parse('2026-12-26T15:35:00Z');
    expect(countdown('2026-12-27T00:00:00+08:00', now)).toEqual(countdown('2026-12-26T16:00:00Z', now));
    expect(countdown('2026-12-27T00:00:00+08:00', now)?.minutes).toBe(25);
    expect(countdown(undefined, now)).toBeUndefined();
    expect(formatPoints(123456.1)).toBe('123,456');
    expect(safeLabel('A (ZenMux)')).toBe('A');
  });
});
