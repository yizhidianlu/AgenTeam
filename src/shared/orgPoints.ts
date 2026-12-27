import type { OrgQuotaBucket, Provider } from './config-types';

const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const formatPoints = (points: number) => integer.format(points);
export const safeLabel = (label = '') =>
  label.replace(/[(（]\s*ZenMux\s*[)）]|ZenMux/gi, '').trim();

function bucketLabel(label?: string) {
  return safeLabel(label)
    .replace(/(?:[¥￥]|CNY)\s*\d[\d,]*(?:\.\d+)?(?:\s*元)?|\d[\d,]*(?:\.\d+)?\s*(?:元|CNY|[¥￥])/gi, '')
    .trim();
}

export function isOrgPoolExhausted(scope?: string | null) {
  return ['org', 'team_daily', 'team_monthly', 'group'].includes(scope ?? '');
}

export function countdown(reset?: string, now = Date.now()) {
  const date = new Date(reset ?? '');
  const ms = date.getTime() - now;
  if (!(ms > 0)) return;
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return ms < 3600000
    ? { time, minutes: Math.ceil(ms / 60000) }
    : { time, hours: Math.floor(ms / 3600000) };
}

function limitedRow(bucket: OrgQuotaBucket) {
  const { period, usedPoints: used, capPoints: cap, remainingPoints: left } = bucket;
  if (!period || !cap || cap <= 0 || used == null || left == null) return [];
  const percent = bucket.usedPct ?? (100 * used / cap);
  const empty = !!bucket.exhausted || left <= 0;
  const level = empty || percent >= 95 ? 'critical' : percent >= 80 ? 'warning' : 'steady';
  const group = bucket.groupKey;
  const name = group === 'overseas_premium' ? 'premium' : group === '__other__' ? 'other' : undefined;
  return [{ period, group, name, label: bucketLabel(bucket.label), used, cap, left, percent, empty, level } as const];
}

export type PointRow = ReturnType<typeof limitedRow>[number];
export type Points = NonNullable<ReturnType<typeof orgPoints>>;

export function orgPoints(provider?: Provider | null, modelId?: string) {
  const q = provider?.orgQuota;
  if (!provider?.id.startsWith('org:') || !q?.pointsPerCny) return;
  const buckets = (q.buckets ?? []).filter(b => b.groupKey).flatMap(limitedRow);
  const totals = [
    ...limitedRow({ period: 'day', usedPoints: q.memberDailyUsedPoints, capPoints: q.memberDailyCapPoints,
      remainingPoints: q.memberDailyRemainingPoints, usedPct: q.memberDailyUsedPct,
      exhausted: q.exhaustedScope === 'member_daily' }),
    ...limitedRow({ period: 'month', usedPoints: q.memberMonthlyUsedPoints, capPoints: q.memberMonthlyCapPoints,
      remainingPoints: q.memberMonthlyRemainingPoints, exhausted: q.exhaustedScope === 'member_monthly' }),
  ];
  const rows = buckets.length ? buckets : totals;
  const pool = isOrgPoolExhausted(q.exhaustedScope);
  if (!rows.length && !pool) return;
  const models = provider.models;
  const key = models.find(m => m.model === (modelId ?? provider.primaryModel))?.quotaGroupKey;
  const matched = buckets.filter(b => b.group === key);
  const descending = (a: PointRow, b: PointRow) => Number(b.empty) - Number(a.empty) || b.percent - a.percent;
  const current = [...matched, ...totals].sort(descending)[0];
  const panel = current && !rows.includes(current) ? [...rows, current] : rows;
  const highest = [...rows].sort(descending).slice(0, 2);
  const compact = rows.length > 2 ? rows.filter(row => highest.includes(row)) : rows;
  const empty = matched.find(b => b.empty);
  const alternative = empty && !pool && !totals.some(t => t.empty) && !q.exhaustedScope?.startsWith('member_')
    ? models.find(m => {
        if (!m.quotaGroupKey || m.quotaGroupKey === key) return false;
        const limits = buckets.filter(b => b.group === m.quotaGroupKey);
        return limits.length > 0 && limits.every(b => !b.empty);
      }) : undefined;
  return {
    org: safeLabel(provider.name), observedAt: q.observedAt, reset: q.resetsAt,
    pool, rows, panel, compact, current, empty, alternative,
    daily: buckets.length ? totals.find(t => t.period === 'day') : undefined,
    level: pool && (!current || current.level === 'steady') ? 'warning' as const : current?.level,
  };
}
