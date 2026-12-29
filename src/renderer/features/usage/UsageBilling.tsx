import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { attachCatalogInfo } from '@/config/services/modelDiscoveryService';
import { formatTokens } from '@/utils/formatTokens';
import { classify, summarize, type LedgerRow, type Prices } from './summary';

async function load(range: string) {
  const toMs = Date.now();
  const fromMs = toMs - Number.parseInt(range, 10) * 86400000;
  const rows = await invoke<LedgerRow[]>('cmd_usage_ledger_rows', { fromMs, toMs });
  const requests = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.providerId || classify(row) !== 'api' || row.costUsd != null) continue;
    const models = requests.get(row.providerId) ?? new Set<string>();
    models.add(row.model);
    requests.set(row.providerId, models);
  }
  const prices: Prices = new Map();
  await Promise.all(Array.from(requests, async ([provider, ids]) => {
    const models = await attachCatalogInfo(provider, Array.from(ids, id => ({ id })));
    prices.set(provider, new Map(models.flatMap(({ id, catalog }) =>
      catalog?.match === 'exact' && catalog.pricing ? [[id, catalog.pricing] as const] : [])));
  }));
  return rows.length ? summarize(rows, prices) : null;
}

function money(value?: number) {
  if (value == null) return '—';
  if (value > 0 && value < 0.01) return '<$0.01';
  return '$' + value.toFixed(2);
}

export function UsageBilling({ range }: { range: string }) {
  const { t } = useTranslation('settings', { keyPrefix: 'usageBilling' });
  const [summary, setSummary] = useState<ReturnType<typeof summarize> | null | 'error'>();
  useEffect(() => {
    let cancelled = false;
    load(range).then(result => {
      if (!cancelled) setSummary(result);
    }).catch(() => {
      if (!cancelled) setSummary('error');
    });
    return () => { cancelled = true; };
  }, [range]);

  if (!summary || summary === 'error') {
    return <div className="rounded-lg border border-[var(--line)] p-4 text-sm text-[var(--ink)]">
      {summary === 'error' ? t('error') : summary === null ? t('empty') : t('loading')}
    </div>;
  }
  const { api, quota, usd, runtimes, hit, unpriced, unknown } = summary;
  const details = (tokens: typeof api) => (
    <>
      <Line label={t('input')} value={formatTokens(tokens.input)} />
      <Line label={t('output')} value={formatTokens(tokens.output)} />
      <Line label={t('read')} value={formatTokens(tokens.cacheRead)} />
      <Line label={t('write')} value={formatTokens(tokens.cacheWrite)} />
      {tokens.thinking > 0 && <Line label={t('thinking')} value={formatTokens(tokens.thinking)} />}
    </>
  );
  const card = 'min-w-0 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] p-3 @min-[700px]:p-4';
  const value = 'my-2 text-xl font-semibold';
  return (
    <div data-usage-billing="" className="grid gap-3 text-sm text-[var(--ink)] tabular-nums grid-cols-1 @min-[560px]:grid-cols-3">
      <section className={card}>
        <h3 className="font-medium">{t('api')}</h3>
        <div className={value}>{money(usd)}</div>
        <Line label="Tokens" value={formatTokens(api.total)} />
        {details(api)}
        {unpriced > 0 && usd != null && <div className="text-xs">{t('partial')}</div>}
        {unpriced > 0 && <Line label={t('unpriced')} value={t('rows', { count: unpriced })} />}
      </section>
      <section className={card}>
        <h3 className="font-medium">{t('quota')}</h3>
        <div className={value}>{formatTokens(quota.total)} Tokens</div>
        <div className="py-0.5 text-xs">{t('excluded')}</div>
        {details(quota)}
      </section>
      <section className={card}>
        <h3 className="font-medium">{t('health')}</h3>
        <div className={value}>{hit == null ? '—' : (hit * 100).toFixed(1) + '%'} <span className="text-xs font-normal">{t('read')}</span></div>
        <div className="py-0.5 text-xs">{t('runtime')}</div>
        {Array.from(runtimes, ([runtime, total]) => <Line key={runtime} label={runtime} value={formatTokens(total)} />)}
        {unknown > 0 && <Line label={t('unknown')} value={t('rows', { count: unknown })} />}
      </section>
    </div>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-2 py-0.5 text-xs">
    <span className="[overflow-wrap:anywhere]">{label}</span><span>{value}</span>
  </div>;
}
