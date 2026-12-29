import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CustomSelect from '@/components/CustomSelect';
import { LockIcon, MailIcon, SearchIcon, TrashIcon } from '@/components/icons';
import {
  getMailSettings,
  type MailSettingsAccount,
  type MailSettingsState,
} from '@/config/services/mailAccountService';
import gmailLogo from '@/plugin-marketplace/plugins/google-gmail/assets/logo.svg';
import qqLogo from '@/components/ImSettings/assets/qqbot.svg';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
import {
  center,
  memoryWave3Client,
  memoryWave3ErrorText,
  type CollectedMailDetail,
  type CollectedMailItem,
  type CollectedMailSearchHit,
  type Data,
  type MailLiveSearchItem,
  type Team,
} from './memoryModel';
import { openMailGrants, plugins } from './memoryNavigation';

function MailProviderLogo({ provider }: { provider: MailSettingsAccount['provider'] }) {
  if (provider === 'gmail') {
    return <img src={gmailLogo} alt="" width={20} height={20} />;
  }
  if (provider === 'qq') {
    return <img src={qqLogo} alt="" width={20} height={20} />;
  }
  return <MailIcon className="h-5 w-5" />;
}

function formatMailDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleDateString();
}

export function MailView({
  mailState,
  mailFailed = false,
  data,
  selectedCollectedId,
  onInspectCollected,
  onUnlockVault,
  onChanged,
}: {
  mailState?: MailSettingsState;
  mailFailed?: boolean;
  data?: Data;
  selectedCollectedId?: string;
  onInspectCollected?: (item: CollectedMailItem) => void;
  onUnlockVault?: () => void;
  onChanged?: () => Promise<void>;
} = {}) {
  const { t } = useTranslation('launcher');
  const [localState, setLocalState] = useState<MailSettingsState>();
  const [localFailed, setLocalFailed] = useState(false);

  const [subView, setSubView] = useState<'live' | 'collected'>('live');
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [liveQuery, setLiveQuery] = useState('');
  const [windowDays, setWindowDays] = useState<number>(30);
  const [unseenOnly, setUnseenOnly] = useState(false);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveSearched, setLiveSearched] = useState(false);
  const [liveItems, setLiveItems] = useState<MailLiveSearchItem[]>([]);
  const [liveError, setLiveError] = useState('');
  const [liveNotice, setLiveNotice] = useState('');
  const [collectingUid, setCollectingUid] = useState<string | null>(null);

  const [collectedItems, setCollectedItems] = useState<CollectedMailItem[]>([]);
  const [collectedTotal, setCollectedTotal] = useState<number>(
    data?.collectedMailSummary.totalCollected ?? 0,
  );
  const [collectedLoaded, setCollectedLoaded] = useState(false);
  const [collectedLoading, setCollectedLoading] = useState(false);
  const [collectedQuery, setCollectedQuery] = useState('');
  const [collectedHits, setCollectedHits] = useState<CollectedMailSearchHit[] | null>(null);
  const [collectedError, setCollectedError] = useState('');

  useEffect(() => {
    if (data?.collectedMailSummary) {
      setCollectedTotal(data.collectedMailSummary.totalCollected);
    }
  }, [data?.collectedMailSummary]);

  useEffect(() => {
    if (mailState !== undefined || mailFailed) return;
    let active = true;
    void getMailSettings().then(
      (s) => {
        if (active) setLocalState(s);
      },
      () => {
        if (active) setLocalFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [mailState, mailFailed]);

  const state = mailState ?? localState;
  const failed = mailFailed || localFailed;
  const accounts = state?.accounts ?? [];
  const enabledAccounts = accounts.filter((a) => a.enabled && !a.reauthorizationRequired);
  const enabledCount = enabledAccounts.length;
  const reauthCount = accounts.filter((a) => a.reauthorizationRequired).length;
  const activeTaskCount =
    state?.authorizedTaskViews?.filter((task) => task.status === 'active').length ?? 0;

  const mailSetting = data?.sourceSettings.find((s) => s.id === 'mail');
  const pluginDisabled = mailSetting?.effectiveStatus === 'plugin_disabled';
  const canLiveSearch = !failed && !pluginDisabled && enabledCount > 0;
  const mailResolved = state !== undefined || failed || pluginDisabled;

  useEffect(() => {
    if (mailResolved && !canLiveSearch && subView === 'live') {
      setSubView('collected');
    }
  }, [mailResolved, canLiveSearch, subView]);

  const loadCollected = useCallback(async () => {
    setCollectedLoading(true);
    setCollectedError('');
    try {
      const res = await memoryWave3Client.mailListCollected({
        account: accountFilter === 'all' ? 'all' : accountFilter,
        limit: 50,
      });
      const list = Array.isArray(res?.items) ? res.items : [];
      setCollectedItems(list);
      setCollectedTotal(typeof res?.total === 'number' ? res.total : list.length);
      setCollectedLoaded(true);
    } catch (err) {
      setCollectedError(
        knowledgeErrorCode(err) === 'KB_ACCESS_DENIED'
          ? t('memory.ui.mailLockedHint')
          : memoryWave3ErrorText(err, t),
      );
    } finally {
      setCollectedLoading(false);
    }
  }, [accountFilter, t]);

  useEffect(() => {
    if (subView !== 'collected') return;
    void loadCollected();
  }, [subView, loadCollected]);

  useEffect(() => {
    if (subView !== 'collected') return;
    const trimmed = collectedQuery.trim();
    if (!trimmed) {
      setCollectedHits(null);
      return;
    }
    let active = true;
    const timer = setTimeout(async () => {
      setCollectedError('');
      try {
        const res = await memoryWave3Client.mailSearchCollected({
          query: trimmed,
          account: accountFilter === 'all' ? 'all' : accountFilter,
          limit: 30,
        });
        if (active) {
          setCollectedHits(Array.isArray(res?.items) ? res.items : []);
        }
      } catch (err) {
        if (active) {
          setCollectedHits([]);
          setCollectedError(
            knowledgeErrorCode(err) === 'KB_ACCESS_DENIED'
              ? t('memory.ui.mailLockedHint')
              : memoryWave3ErrorText(err, t),
          );
        }
      }
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [subView, collectedQuery, accountFilter, t]);

  async function handleLiveSearch() {
    if (!canLiveSearch || liveLoading) return;
    setLiveLoading(true);
    setLiveError('');
    setLiveNotice('');
    try {
      const res = await memoryWave3Client.mailLiveSearch({
        account: accountFilter === 'all' ? undefined : accountFilter,
        query: liveQuery.trim() || undefined,
        windowDays,
        unseenOnly,
        limit: 30,
      });
      setLiveItems(Array.isArray(res?.items) ? res.items : []);
      setLiveSearched(true);
      setSubView('live');
    } catch (err) {
      setLiveError(memoryWave3ErrorText(err, t));
    } finally {
      setLiveLoading(false);
    }
  }

  async function handleCollect(item: MailLiveSearchItem) {
    const key = `${item.account}:${item.mailbox}:${item.uid}`;
    if (collectingUid || item.collected) return;
    setCollectingUid(key);
    setLiveError('');
    setLiveNotice('');
    try {
      const res = await memoryWave3Client.mailCollect({
        account: item.account,
        mailbox: item.mailbox,
        uid: item.uid,
        uidValidity: item.uidValidity,
      });
      const collected = res?.item;
      setLiveItems((prev) =>
        prev.map((row) =>
          row.account === item.account && row.mailbox === item.mailbox && row.uid === item.uid
            ? { ...row, collected: true, collectedId: collected?.collectedId ?? row.collectedId }
            : row,
        ),
      );
      if (!res?.alreadyCollected) {
        setCollectedTotal((n) => n + 1);
      }
      setLiveNotice(
        res?.alreadyCollected
          ? t('memory.ui.mailAlreadyCollected')
          : t('memory.ui.mailCollectSuccess'),
      );
      if (collectedLoaded) {
        void loadCollected();
      }
      if (onChanged) await onChanged();
    } catch (err) {
      setLiveError(
        knowledgeErrorCode(err) === 'KB_ACCESS_DENIED'
          ? t('memory.ui.mailLockedHint')
          : memoryWave3ErrorText(err, t),
      );
    } finally {
      setCollectingUid(null);
    }
  }

  const accountOptions = [
    { value: 'all', label: t('memory.ui.mailAllAccounts') },
    ...accounts.map((a) => ({ value: a.name, label: a.name })),
  ];

  const windowOptions = [7, 30, 90].map((d) => ({
    value: String(d),
    label: t('memory.ui.mailWindowDays', { days: d }),
  }));

  return (
    <div className="sec-block" data-testid="mail-merged-view">
      {/* 1. Connection & authorization overview card */}
      <section className="mcard hero-card">
        <div className="hero-top">
          <span className="hero-glyph">
            <MailIcon className="h-5 w-5" />
          </span>
          <div className="hero-title-blk">
            <h2>{t('memory.ui.mail')}</h2>
            {failed ? (
              <span className="chip-tag err">{t('memory.ui.unavailable')}</span>
            ) : pluginDisabled ? (
              <span className="chip-tag">{t('memory.ui.disabled')}</span>
            ) : !state ? (
              <span className="chip-tag">{t('memory.ui.loading')}</span>
            ) : (
              <>
                {enabledCount === 0 && reauthCount === 0 && (
                  <span className="chip-tag">{t('memory.ui.mailNotConnected')}</span>
                )}
                {enabledCount > 0 && (
                  <span className="chip-tag ok num">
                    <i className="sdot ok" />
                    {t('memory.ui.mailAvailableCount', { count: enabledCount })}
                  </span>
                )}
                {reauthCount > 0 && (
                  <span className="chip-tag warn num">
                    <i className="sdot warn" />
                    {t('memory.ui.mailReauthCount', { count: reauthCount })}
                  </span>
                )}
              </>
            )}
            <span className="chip-tag ro">{t('memory.ui.direct')}</span>
          </div>
          <div className="hero-actions">
            <button type="button" className="btn sm" onClick={openMailGrants}>
              {t('memory.ui.grants')}
            </button>
            <button type="button" className="btn sm" onClick={plugins}>
              {t('memory.ui.pluginCenter')}
            </button>
          </div>
        </div>
        {state?.accessPolicy && (
          <div className="hero-meta-bar">
            <span>
              {t('memory.ui.delegation')} ·{' '}
              <strong>
                {state.accessPolicy.allowSameTeamDelegation
                  ? t('memory.ui.allowed')
                  : t('memory.ui.off')}
              </strong>
            </span>
            <span>·</span>
            <span>
              {t('memory.ui.mailPrivateIm')} ·{' '}
              <strong>
                {state.accessPolicy.allowPrivateIm ? t('memory.ui.allowed') : t('memory.ui.off')}
              </strong>
            </span>
            <span>·</span>
            <span className="num">
              {t('memory.ui.mailTasksAuthorized', { count: activeTaskCount })}
            </span>
          </div>
        )}
      </section>

      {/* 2. Connected multi-mailbox account cards */}
      <section className="sec-block">
        <div className="sec-hd">
          <h3>
            {t('memory.ui.mailAccounts')} <span className="cnt">{accounts.length}</span>
          </h3>
        </div>
        {accounts.length > 0 && !pluginDisabled ? (
          <div className="acct-grid">
            {accounts.map((acc) => {
              const statusClass = acc.reauthorizationRequired
                ? 'warn'
                : acc.enabled
                  ? 'ok'
                  : '';
              const statusText = acc.reauthorizationRequired
                ? t('memory.ui.reauth')
                : acc.enabled
                  ? t('memory.ui.enabled')
                  : t('memory.ui.disabled');
              const isSelected = accountFilter === acc.name;
              return (
                <article
                  key={`${acc.provider}:${acc.address}:${acc.name}`}
                  className={`mcard interactive acct-card${acc.reauthorizationRequired ? ' warn-accent' : ''}${isSelected ? ' is-selected' : ''}`}
                  onClick={() =>
                    setAccountFilter((prev) => (prev === acc.name ? 'all' : acc.name))
                  }
                >
                  <div className="acct-top">
                    <span className="acct-logo">
                      <MailProviderLogo provider={acc.provider} />
                    </span>
                    <div className="acct-info">
                      <span className="acct-name ell">{acc.name}</span>
                      <span className="acct-addr ell">{acc.address}</span>
                    </div>
                    <span className={`chip-tag${statusClass ? ` ${statusClass}` : ''}`}>
                      {statusText}
                    </span>
                  </div>
                  <div className="acct-foot">
                    <span>
                      {acc.auth === 'oauth'
                        ? t('memory.ui.mailAuthOauth')
                        : t('memory.ui.mailAuthPassword')}
                    </span>
                    {state?.accessPolicy && (
                      <>
                        <span>·</span>
                        <span>
                          {t('memory.ui.delegation')}{' '}
                          {state.accessPolicy.allowSameTeamDelegation
                            ? t('memory.ui.allowed')
                            : t('memory.ui.off')}
                        </span>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="mcard empty-card compact" data-testid="mail-accounts-empty">
            <span className="empty-glyph">
              <MailIcon className="h-5 w-5" />
            </span>
            <p className="empty-title">
              {pluginDisabled ? t('memory.ui.mailPluginDisabled') : t('memory.ui.mailNoAccounts')}
            </p>
            <p className="empty-sub">{t('memory.ui.mailNoAccountsHint')}</p>
            <button type="button" className="btn sm pri" onClick={plugins}>
              {t('memory.ui.pluginCenter')}
            </button>
          </div>
        )}
      </section>

      {/* 3. Manual live server search bar */}
      {canLiveSearch && (
        <section className="mcard compact flex flex-col gap-2.5" data-testid="mail-live-search-card">
          <div className="flex flex-wrap items-center gap-2">
            <CustomSelect
              ariaLabel={t('memory.ui.account')}
              value={accountFilter}
              options={accountOptions}
              onChange={setAccountFilter}
            />
            <div className="relative flex-1 min-w-[180px]">
              <SearchIcon
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
              <input
                data-testid="mail-live-query"
                className="inp inp-srch"
                type="search"
                aria-label={t('memory.ui.mailLiveQueryPlaceholder')}
                placeholder={t('memory.ui.mailLiveQueryPlaceholder')}
                value={liveQuery}
                onChange={(e) => setLiveQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleLiveSearch();
                  }
                }}
              />
            </div>
            <CustomSelect
              ariaLabel={t('memory.ui.mailWindowLabel')}
              value={String(windowDays)}
              options={windowOptions}
              onChange={(v) => setWindowDays(Number(v))}
            />
            <label className="mem-privacy-pill">
              <input
                data-testid="mail-live-unseen-toggle"
                type="checkbox"
                checked={unseenOnly}
                onChange={(e) => setUnseenOnly(e.target.checked)}
              />
              {t('memory.ui.mailUnseenOnly')}
            </label>
            <button
              type="button"
              data-testid="mail-live-search-btn"
              className="btn sm pri"
              disabled={liveLoading}
              onClick={() => void handleLiveSearch()}
            >
              {liveLoading ? t('memory.ui.loading') : t('memory.ui.mailLiveSearchBtn')}
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="mut">{t('memory.ui.mailLiveStatusHint')}</span>
            {liveNotice && <span role="status" className="sec-ink">{liveNotice}</span>}
          </div>
          {liveError && (
            <div role="alert" className="flex items-center justify-between gap-2 text-xs err-ink">
              <span>{liveError}</span>
              {liveError === t('memory.ui.mailLockedHint') && onUnlockVault && (
                <button type="button" className="btn sm" onClick={onUnlockVault}>
                  <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('memory.unlock')}
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {/* 4. Dual view switcher: Live results | Collected mails */}
      <section className="sec-block">
        <div className="sec-hd">
          <div className="pills" role="tablist">
            <button
              type="button"
              role="tab"
              data-testid="mail-view-tab-live"
              className="pill"
              disabled={!canLiveSearch}
              aria-selected={subView === 'live'}
              aria-pressed={subView === 'live'}
              onClick={() => setSubView('live')}
            >
              {t('memory.ui.mailLiveTab')}
              {liveSearched && <span className="chip-tag ro num">{liveItems.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mail-view-tab-collected"
              className="pill"
              aria-selected={subView === 'collected'}
              aria-pressed={subView === 'collected'}
              onClick={() => setSubView('collected')}
            >
              {t('memory.ui.mailCollectedTab')}
              <span className="chip-tag ro num">{collectedTotal}</span>
            </button>
          </div>
        </div>

        {subView === 'live' && canLiveSearch ? (
          !liveSearched ? (
            <div className="mcard empty-card compact" data-testid="mail-live-idle">
              <span className="empty-glyph">
                <SearchIcon className="h-5 w-5" />
              </span>
              <p className="empty-title">{t('memory.ui.mailLiveIdleTitle')}</p>
              <p className="empty-sub">{t('memory.ui.mailLiveStatusHint')}</p>
            </div>
          ) : liveItems.length === 0 ? (
            <div className="mcard empty-card compact">
              <p className="empty-title">{t('memory.empty')}</p>
            </div>
          ) : (
            <div className="card-stack">
              {liveItems.map((item) => {
                const key = `${item.account}:${item.mailbox}:${item.uid}`;
                const busyThis = collectingUid === key;
                return (
                  <article className="mcard compact item-card" key={key}>
                    <div className="item-card-hd">
                      {item.unread && (
                        <span className="chip-tag warn">{t('memory.ui.mailUnread')}</span>
                      )}
                      <span className="item-card-title ell">{item.subject || '—'}</span>
                      <span className="chip-tag ro">{item.account}</span>
                      {item.collected ? (
                        <span className="chip-tag ok">{t('memory.ui.saved')}</span>
                      ) : (
                        <button
                          type="button"
                          data-testid={`mail-collect-btn-${item.uid}`}
                          className="btn sm pri"
                          disabled={busyThis}
                          onClick={() => void handleCollect(item)}
                        >
                          {t('memory.ui.mailCollectBtn')}
                        </button>
                      )}
                    </div>
                    <div className="item-card-ft num">
                      <span className="ell">{item.from}</span>
                      <span>·</span>
                      <span>{formatMailDate(item.dateMs)}</span>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        ) : (
          <div className="sec-block">
            <div className="relative">
              <SearchIcon
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
              <input
                data-testid="mail-collected-search"
                className="inp inp-srch"
                type="search"
                aria-label={t('memory.ui.mailCollectedSearchPlaceholder')}
                placeholder={t('memory.ui.mailCollectedSearchPlaceholder')}
                value={collectedQuery}
                onChange={(e) => setCollectedQuery(e.target.value)}
              />
            </div>

            {collectedError && (
              <div role="alert" className="mcard compact err-accent flex items-center justify-between gap-2 text-xs err-ink">
                <span>{collectedError}</span>
                {collectedError === t('memory.ui.mailLockedHint') && onUnlockVault && (
                  <button type="button" className="btn sm" onClick={onUnlockVault}>
                    <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('memory.unlock')}
                  </button>
                )}
              </div>
            )}

            {collectedHits !== null ? (
              collectedHits.length === 0 ? (
                <div className="mcard empty-card compact">
                  <p className="empty-title">{t('memory.empty')}</p>
                </div>
              ) : (
                <div className="card-stack">
                  {collectedHits.map((hit) => {
                    const matched = collectedItems.find((c) => c.collectedId === hit.collectedId);
                    const synthetic: CollectedMailItem = matched ?? {
                      collectedId: hit.collectedId,
                      account: hit.account,
                      mailbox: 'INBOX',
                      uid: 0,
                      uidValidity: 0,
                      remoteId: '',
                      subject: hit.subject,
                      from: hit.from,
                      dateMs: hit.dateMs,
                      collectedAtMs: hit.dateMs,
                      attachmentCount: 0,
                      poolSourceId: '',
                      selfOnly: false,
                      untrusted: true,
                    };
                    return (
                      <article
                        className={`mcard interactive item-card${selectedCollectedId === hit.collectedId ? ' is-selected' : ''}`}
                        key={hit.collectedId}
                      >
                        <div className="item-card-hd">
                          <span className="chip-tag ro">{hit.account}</span>
                          <button
                            type="button"
                            className="item-card-title stretch ell"
                            onClick={() => onInspectCollected?.(synthetic)}
                          >
                            {hit.subject}
                          </button>
                        </div>
                        <p className="mem-card-desc clamp2">{hit.snippet}</p>
                        <div className="item-card-ft num">
                          <span className="ell">{hit.from}</span>
                          <span>·</span>
                          <span>{formatMailDate(hit.dateMs)}</span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )
            ) : collectedLoading && collectedItems.length === 0 ? (
              <p className="mut text-xs">{t('memory.ui.loading')}</p>
            ) : collectedItems.length === 0 ? (
              <div className="mcard empty-card compact" data-testid="mail-saved-empty">
                <span className="empty-glyph">
                  <MailIcon className="h-5 w-5" />
                </span>
                <p className="empty-title">{t('memory.ui.mailSavedEmpty')}</p>
                <p className="empty-sub">{t('memory.ui.mailSavedEmptyHint')}</p>
              </div>
            ) : (
              <div className="card-stack">
                {collectedItems.map((item) => (
                  <article
                    className={`mcard interactive item-card${selectedCollectedId === item.collectedId ? ' is-selected' : ''}`}
                    key={item.collectedId}
                  >
                    <div className="item-card-hd">
                      <span className="chip-tag ro">{item.account}</span>
                      <button
                        type="button"
                        className="item-card-title stretch ell"
                        onClick={() => onInspectCollected?.(item)}
                      >
                        {item.subject}
                      </button>
                      {item.selfOnly && (
                        <span className="chip-tag ro">{t('memory.ui.private')}</span>
                      )}
                    </div>
                    <div className="item-card-ft num">
                      <span className="ell">{item.from}</span>
                      <span>·</span>
                      <span>{formatMailDate(item.dateMs)}</span>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

export function CollectedMailDetailDrawerBody({
  item,
  locked,
  teams,
  onUnlockVault,
  onWidenScope,
  onUncollected,
  onChanged,
}: {
  item: CollectedMailItem;
  locked: boolean;
  teams: Team[];
  onUnlockVault: () => void;
  onWidenScope: (retry: () => Promise<unknown>) => void;
  onUncollected: (collectedId: string) => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [detail, setDetail] = useState<CollectedMailDetail | null>(null);
  const [loading, setLoading] = useState(!locked);
  const [denied, setDenied] = useState(locked);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [selfOnly, setSelfOnly] = useState(item.selfOnly);
  const [pinOpen, setPinOpen] = useState(false);
  const [kbs, setKbs] = useState<Array<{ id: string; name: string }>>([]);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractOwner, setExtractOwner] = useState('user');
  const [extractText, setExtractText] = useState('');
  const [confirmUncollect, setConfirmUncollect] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelfOnly(item.selfOnly);
    setConfirmUncollect(false);
    setExtractOpen(false);
    setPinOpen(false);
    setStatusMsg('');
    setErrorMsg('');
    if (locked) {
      setDenied(true);
      setLoading(false);
      setDetail(null);
      return;
    }
    let active = true;
    setLoading(true);
    setDenied(false);
    void memoryWave3Client.mailGetCollected(item.collectedId).then(
      (res) => {
        if (!active) return;
        setDetail(res);
        setSelfOnly(Boolean(res.selfOnly));
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        if (knowledgeErrorCode(err) === 'KB_ACCESS_DENIED') {
          setDenied(true);
        } else {
          setErrorMsg(memoryWave3ErrorText(err, t));
        }
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [item.collectedId, item.selfOnly, locked, t]);

  const poolSourceId = detail?.poolSourceId || item.poolSourceId;

  async function toggleSelfOnly() {
    if (!poolSourceId || busy) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    const next = !selfOnly;
    try {
      await center('source_item_set_visibility', {
        id: poolSourceId,
        visibility: next ? 'self_only' : 'follow_source',
      });
      setSelfOnly(next);
      setStatusMsg(t('memory.ui.saved'));
      await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function openPinPicker() {
    setPinOpen((prev) => !prev);
    if (kbs.length > 0) return;
    try {
      const list = await knowledgeClient.list();
      setKbs(list.map((b) => ({ id: b.id, name: b.name })));
    } catch {
      setErrorMsg(t('memory.ui.kbError'));
    }
  }

  async function handlePinToKb(kbId: string) {
    if (!poolSourceId || busy) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await knowledgeClient.pinSource(kbId, poolSourceId);
      setPinOpen(false);
      setStatusMsg(t('memory.ui.mailPinSuccess'));
      await onChanged();
    } catch (err) {
      if (knowledgeErrorCode(err) === 'KB_ACCESS_DENIED') {
        onWidenScope(async () => {
          await knowledgeClient.pinSource(kbId, poolSourceId, true);
          setPinOpen(false);
          setStatusMsg(t('memory.ui.mailPinSuccess'));
        });
      } else {
        setErrorMsg(memoryWave3ErrorText(err, t));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleExtractSubmit() {
    const text = extractText.trim();
    if (!text || busy) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await center<{ candidate?: { flags?: string[] } }>('mail_extract_to_memory', {
        collectedId: item.collectedId,
        proposedText: text,
        proposedOwner: extractOwner,
      });
      const flags = res?.candidate?.flags ?? [];
      setExtractOpen(false);
      setExtractText('');
      setStatusMsg(
        flags.length > 0
          ? t('memory.ui.mailExtractSuspiciousNotice')
          : t('memory.ui.kbExtractSuccess'),
      );
      await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmUncollect() {
    if (busy) return;
    setBusy(true);
    setErrorMsg('');
    try {
      await memoryWave3Client.mailUncollect(item.collectedId);
      onUncollected(item.collectedId);
      await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  if (denied) {
    return (
      <div className="d-card" data-testid="mail-detail-locked-guide">
        <p className="sec-ink text-xs">{t('memory.ui.mailLockedHint')}</p>
        <button type="button" className="btn sm self-start" onClick={onUnlockVault}>
          <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('memory.unlock')}
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="d-card">
        <p className="mut text-xs">{t('memory.ui.loading')}</p>
      </div>
    );
  }

  return (
    <>
      <div className="d-card">
        <div className="d-card-hd">
          <span>{t('memory.ui.contentCard')}</span>
          <span className="chip-tag ro">{t('memory.ui.mailUntrustedBadge')}</span>
        </div>
        <dl className="d-kv">
          <dt>{t('memory.ui.mailFrom')}</dt>
          <dd>{detail?.from ?? item.from}</dd>
          {detail?.to && (
            <>
              <dt>{t('memory.ui.mailTo')}</dt>
              <dd>{detail.to}</dd>
            </>
          )}
          {detail?.cc && (
            <>
              <dt>{t('memory.ui.mailCc')}</dt>
              <dd>{detail.cc}</dd>
            </>
          )}
          <dt>{t('memory.ui.mailDate')}</dt>
          <dd className="num">{formatMailDate(detail?.dateMs ?? item.dateMs)}</dd>
        </dl>
        <p className="d-prose">{detail?.text || '—'}</p>
        {detail?.attachments && detail.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {detail.attachments.map((att, idx) => (
              <span className="chip-tag ro" key={idx}>
                {att.fileName || att.name || t('memory.ui.files')}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="d-card">
        <div className="d-card-hd">
          <span>{t('memory.ui.mailActionsTitle')}</span>
        </div>
        {errorMsg && (
          <p role="alert" className="text-xs err-ink">
            {errorMsg}
          </p>
        )}
        {statusMsg && (
          <p role="status" className="text-xs sec-ink">
            {statusMsg}
          </p>
        )}
        {poolSourceId && (
          <article className="mem-grant set-row">
            <span>{t('memory.ui.private')}</span>
            <button
              type="button"
              data-testid="mail-collected-self-only"
              className="settings-switch"
              role="switch"
              aria-label={t('memory.ui.private')}
              aria-checked={selfOnly}
              disabled={busy}
              onClick={() => void toggleSelfOnly()}
            >
              <span />
            </button>
          </article>
        )}

        <div className="flex flex-wrap gap-2">
          {poolSourceId && (
            <button
              type="button"
              data-testid="mail-collected-pin-trigger"
              className="btn sm"
              disabled={busy}
              onClick={() => void openPinPicker()}
            >
              {t('memory.ui.pin')}
            </button>
          )}
          <button
            type="button"
            data-testid="mail-collected-extract-toggle"
            className="btn sm"
            disabled={busy}
            onClick={() => setExtractOpen((prev) => !prev)}
          >
            {t('memory.ui.extractToMemory')}
          </button>
          <button
            type="button"
            data-testid="mail-collected-uncollect-btn"
            className="btn sm"
            disabled={busy}
            onClick={() => setConfirmUncollect((prev) => !prev)}
          >
            <TrashIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('memory.ui.mailUncollect')}
          </button>
        </div>

        {pinOpen && (
          <div className="mcard compact flex flex-col gap-1.5">
            {kbs.length === 0 ? (
              <span className="mut text-xs">{t('memory.empty')}</span>
            ) : (
              kbs.map((kb) => (
                <button
                  type="button"
                  key={kb.id}
                  className="btn sm justify-start"
                  onClick={() => void handlePinToKb(kb.id)}
                >
                  {kb.name}
                </button>
              ))
            )}
          </div>
        )}

        {extractOpen && (
          <div className="mcard compact flex flex-col gap-2">
            <CustomSelect
              ariaLabel={t('memory.ui.chooseOwner')}
              value={extractOwner}
              options={[{ value: 'user', label: t('memory.ui.user') }, ...teams]}
              onChange={setExtractOwner}
            />
            <textarea
              data-testid="mail-collected-extract-text"
              className="inp"
              placeholder={t('memory.ui.mailExtractPlaceholder')}
              value={extractText}
              onChange={(e) => setExtractText(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <button type="button" className="btn sm" onClick={() => setExtractOpen(false)}>
                {t('memory.ui.cancel')}
              </button>
              <button
                type="button"
                data-testid="mail-collected-extract-submit"
                className="btn sm pri"
                disabled={!extractText.trim() || busy}
                onClick={() => void handleExtractSubmit()}
              >
                {t('memory.ui.save')}
              </button>
            </div>
          </div>
        )}

        {confirmUncollect && (
          <div className="mcard compact err-accent flex flex-col gap-2">
            <p className="sec-ink text-xs">{t('memory.ui.mailUncollectConfirmDesc')}</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn sm"
                onClick={() => setConfirmUncollect(false)}
              >
                {t('memory.ui.cancel')}
              </button>
              <button
                type="button"
                data-testid="mail-collected-uncollect-confirm"
                className="btn sm pri"
                disabled={busy}
                onClick={() => void handleConfirmUncollect()}
              >
                {t('memory.ui.mailUncollectConfirmBtn')}
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
