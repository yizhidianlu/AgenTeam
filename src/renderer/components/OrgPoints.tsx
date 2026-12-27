import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshIcon } from '@/components/icons';
import type { Provider } from '@/config/types';
import { countdown, formatPoints, orgPoints, safeLabel, type Points, type PointRow } from '../../shared/orgPoints';
import './usage-panel.css';

function usePointText() {
  const { t } = useTranslation('app');
  const name = (row: PointRow) => row.name ? t(`orgPoints.${row.name}`) : row.label;
  const period = (row: PointRow) => t(`orgPoints.${row.period}`);
  return { t, name, period };
}

function Rows({ points, mode }: { points: Points; mode: 'panel' | 'compact' | 'rows' }) {
  const { t, name, period } = usePointText();
  return (
    <ul className={`org-points org-${mode} tabular-nums`}>
      {points[mode].map(row => {
        const active = mode === 'panel' && points.current === row;
        const short = mode === 'compact' && row.period === 'day' &&
          !points.rows.some(other => other.group === row.group && other.period === 'month');
        const title = row.group
          ? short ? name(row) : `${name(row)} · ${period(row)}`
          : t(row.period === 'day' ? 'orgPoints.daily' : 'orgPoints.monthly');
        const values = { used: formatPoints(row.used), cap: formatPoints(row.cap), left: formatPoints(row.left) };
        return (
          <li key={JSON.stringify([row.group, row.period])} data-level={row.level} aria-current={active || undefined}>
            <span>{title}</span>
            <span className="ml-auto whitespace-nowrap text-xs text-[var(--level-text)]">
              {mode === 'panel' ? t('orgPoints.balance', values) : t('orgPoints.remaining', values)}
            </span>
            <div className="usage-bar" aria-hidden="true">
              <i style={{ width: Math.min(100, Math.max(0, row.percent)) + '%' }} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function PointRefresh({ points, panel = false, summary = false }: { points: Points; panel?: boolean; summary?: boolean }) {
  const { t } = useTranslation('app');
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  async function sync(force: boolean) {
    setState('busy');
    try {
      const { syncHubLlmCatalog } = await import('@/config/services/hubAccountService');
      await syncHubLlmCatalog(force);
      setState('idle');
    } catch {
      setState('failed');
    }
  }
  useEffect(() => { if (panel) void sync(false); }, [panel]);
  const age = points.observedAt == null ? undefined : Math.max(0, Math.floor((Date.now() - points.observedAt) / 60000));
  const status = state === 'failed' ? t('orgPoints.failed') : state === 'busy' ? t('orgPoints.busy')
    : age === undefined ? '' : age ? t('orgPoints.ago', { age }) : t('orgPoints.now');
  const reset = countdown(points.reset);
  return <>
    {panel || summary ? <>
      {panel && <b className="min-w-0 truncate">{points.org}</b>}
      <span className="usage-muted mr-auto shrink-0">
        {summary && state !== 'idle' ? status : reset && (reset.hours ? t('orgPoints.hours', reset) : t('orgPoints.minutes', reset))}
      </span>
    </> : <span role="status" className="order-first mr-1 text-xs text-[var(--usage-muted)]">{points.pool && state === 'idle' ? t('orgPoints.pool') : status}</span>}
    <button type="button" title={status} aria-label={t('orgPoints.refresh')} aria-busy={state === 'busy'}
      className={`flex shrink-0 items-center justify-center rounded-lg hover:bg-[var(--hover-bg)] ${panel ? 'size-7' : 'size-8'}`}
      onClick={() => { if (state !== 'busy') void sync(true); }}>
      <RefreshIcon className={`${panel ? 'size-3.5' : 'size-4'} ${state === 'busy' ? 'animate-spin' : ''}`} />
    </button>
    {panel && state === 'failed' && <span role="status" className="usage-muted w-full">
      {age === undefined ? status : t('orgPoints.stale', { age })}
    </span>}
  </>;
}

export function PointsPanel({ points, onSwitch }: { points: Points; onSwitch?: () => void }) {
  const { t, name, period } = usePointText();
  const { alternative, empty } = points;
  return (
    <section className="usage-quota" aria-label={t('orgPoints.title')}>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs">
        <PointRefresh points={points} panel />
      </div>
      {(points.pool || (alternative && empty && onSwitch)) && (
        <div role="status" className="-mx-2 mb-1.5 flex items-center gap-2.5 rounded-[9px] bg-[var(--usage-tint)] p-2">
          {points.pool ? <span className="text-[var(--usage-warning-text)]">{t('orgPoints.pool')}</span>
            : alternative && empty && <>
              <span>{t('orgPoints.switch', { name: name(empty), period: period(empty),
                model: safeLabel(alternative.modelName || alternative.model) })}</span>
              <button type="button" className="shrink-0 rounded-full border border-[var(--line-strong)] px-2.5 py-1 text-xs"
                onClick={onSwitch}>{t('subscriptionQuota.switchModelShort')}</button>
            </>}
        </div>
      )}
      <Rows points={points} mode="panel" />
    </section>
  );
}

export function CompactPoints({ points }: { points: Points }) {
  return <Rows points={points} mode="compact" />;
}

export function PointsSummary({ providers }: { providers: Provider[] }) {
  const { t } = useTranslation('app');
  const balances = providers.flatMap(provider => {
    const points = orgPoints(provider);
    return points ? [{ provider, points }] : [];
  });
  const sections = balances.map(({ provider, points }) => {
    return <section key={provider.id} className="mt-3">
      <div className="mb-2 flex flex-wrap justify-between gap-1 text-xs tabular-nums">
        <b className="truncate">{points.org}</b>
        {points.pool ? <span className="text-[var(--usage-warning-text)]">{t('orgPoints.pool')}</span>
          : points.daily && <span>{t('orgPoints.today', { left: formatPoints(points.daily.left) })}</span>}
      </div>
      <Rows points={points} mode="rows" />
    </section>;
  });
  return sections.length ? <section className="rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] p-4">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="mr-auto text-sm font-semibold">{t('orgPoints.title')}</h3>
      <PointRefresh points={balances[0].points} summary />
    </div>
    {sections}
  </section> : null;
}
