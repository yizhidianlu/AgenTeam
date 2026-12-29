import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { getMailSettings, type MailSettingsState } from '@/config/services/mailAccountService';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { useConfigDataOptional } from '@/config/useConfigData';
import { useEffect, useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import {
  LockIcon,
  MailIcon,
  MicIcon,
  NotebookIcon,
  SettingsIcon,
} from '@/components/icons';
import {
  center,
  isFeed,
  profile,
  sections,
  sources,
  type AI,
  type Data,
  type Row,
  type Run,
  type SourceEffectiveStatus,
  type SourceSetting,
  type SourceSettingUpdateResult,
  type Team,
} from './memoryModel';
import { plugins, openMailGrants } from './memoryNavigation';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';

function sourceStatusDotClass(status: SourceEffectiveStatus): 'ok' | 'warn' | 'off' {
  if (status === 'flowing' || status === 'connected') return 'ok';
  if (status === 'paused' || status === 'reauthorization_required') return 'warn';
  return 'off';
}

function sourceStatusChipClass(status: SourceEffectiveStatus): string {
  if (status === 'flowing' || status === 'connected') return 'chip-tag ok';
  if (status === 'paused' || status === 'reauthorization_required') return 'chip-tag warn';
  return 'chip-tag';
}

function sourceStatusLabel(status: SourceEffectiveStatus, t: (k: string) => string): string {
  switch (status) {
    case 'flowing':
      return t('memory.ui.flow');
    case 'connected':
      return t('memory.ui.statusConnected');
    case 'paused':
      return t('memory.ui.paused');
    case 'reauthorization_required':
      return t('memory.ui.reauth');
    case 'plugin_disabled':
      return t('memory.ui.disabled');
    default:
      return t('memory.ui.statusDisconnected');
  }
}

export { MailView } from './MemoryMailView';

export function Avatar({ id }: { id?: string }) {
  const config = useConfigDataOptional();
  return (
    <WorkspaceIcon
      icon={config?.projects.find((p) => p.id === id)?.icon}
      size={22}
      className="mr-1.5 shrink-0"
    />
  );
}

export function Me({
  data,
  edit,
  editing,
  run,
}: {
  data: Data;
  edit: (k: string) => void;
  editing: string;
  run: Run;
}) {
  const { t } = useTranslation('launcher');
  const p = data.profiles.find((x) => x.global);
  const copies = data.profiles.filter((x) => !x.global);

  return (
    <div className="sec-block">
      <div className="mcard toolbar-card">
        <h2>{t('memory.ui.me')}</h2>
      </div>
      {p && (
        <div className="prof-card-grid">
          {Object.entries(sections).map(([k, title]) => {
            const locked = p.lockedSections?.includes(k) ?? false;
            const isEditing = editing === k;
            return (
              <article className={`mcard prof-card group${isEditing ? ' editing' : ''}`} key={k}>
                <div className="prof-hd">
                  <h4>{t('memory.ui.' + title)}</h4>
                  {locked && (
                    <span className="chip-tag ro" aria-label={t('memory.ui.locked')}>
                      <LockIcon className="h-3 w-3" />
                      {t('memory.ui.locked')}
                    </span>
                  )}
                  {!p.conflict && !p.rolledBack && (
                    <div className="prof-act">
                      <button
                        className="btn sm gho"
                        onClick={() => void run(() => profile(p, 'lock', { section: k, locked: !locked }))}
                      >
                        {locked ? t('memory.ui.unlock') : t('memory.ui.lock')}
                      </button>
                      <button className="btn sm gho" onClick={() => edit(k)}>
                        {t('memory.ui.edit')}
                      </button>
                    </div>
                  )}
                </div>
                {isEditing ? (
                  <form
                    className="flex flex-col gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const text = new FormData(e.currentTarget).get('text');
                      void run(() => profile(p, 'edit', { section: k, text, locked }));
                    }}
                  >
                    <textarea className="inp" autoFocus name="text" defaultValue={p.sections[k]} />
                    <div className="flex justify-end gap-2">
                      <button className="btn sm" type="button" onClick={() => edit('')}>
                        {t('memory.ui.cancel')}
                      </button>
                      <button className="btn sm pri">{t('memory.ui.save')}</button>
                    </div>
                  </form>
                ) : (
                  <p className="prof-body">{p.sections[k] || '—'}</p>
                )}
              </article>
            );
          })}
        </div>
      )}
      {copies.length > 0 && (
        <section className="sec-block">
          <div className="sec-hd">
            <h3>
              {t('memory.ui.copies')} <span className="cnt">{copies.length}</span>
            </h3>
          </div>
          <div className="card-stack">
            {copies.map((x) => (
              <details className="mcard compact" key={x.identity}>
                <summary className="mem-copy">
                  <span aria-hidden="true">▸</span>
                  <Avatar id={x.workspaceIds?.[0]} />
                  <span className="truncate font-semibold">{x.teamName}</span>
                  <code className="chip-tag ro">03-USER.md</code>
                  <span className="mut text-xs">{t('memory.ui.copy')}</span>
                </summary>
                <p className="d-prose mt-2">{x.body || '—'}</p>
              </details>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function AiView({ id }: { id: string }) {
  const { t } = useTranslation('launcher');
  const [ai, set] = useState<AI>();
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void center<AI>('ai_view', { workspaceId: id }).then(
      (v) => {
        if (active) set(v);
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, [id]);
  const s = ai?.searchable;
  return (
    <>
      <div className="d-card">
        <div className="d-card-hd">
          <span>{t('memory.ui.ai')}</span>
          <span className="chip-tag ro">{t('memory.ui.effective')}</span>
        </div>
        {error && (
          <p role="alert" className="text-[var(--error)]">
            {t('memory.ui.loadError')}
          </p>
        )}
      </div>
      <div className="d-card">
        <div className="d-card-hd">
          <span>{t('memory.ui.startup')}</span>
        </div>
        {ai?.startupBlocks.map((b) => (
          <article className="flex flex-col gap-1.5" key={b.path}>
            <small className="mem-card-src">{b.path}</small>
            <p className="aiv-code">{b.content}</p>
          </article>
        ))}
      </div>
      {s && (
        <div className="d-card">
          <div className="d-card-hd">
            <span>{t('memory.ui.onDemand')}</span>
          </div>
          <p className="sec-ink text-xs num">
            {t('memory.ui.summary', {
              topics: s.topics.length,
              journals: s.journals.length,
              catalog: s.catalog.length,
            })}
          </p>
          <p className="sec-ink text-xs num">
            {t('memory.ui.bound')} {s.boundKnowledgeBases.length}
          </p>
          {s.boundKnowledgeBases.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {s.boundKnowledgeBases.map((b, i) => (
                <span className="team-pill num" key={i}>
                  {b.name} · {b.readySourceCount}
                </span>
              ))}
            </div>
          )}
          <div className="card-stack">
            {s.externalSources.map((f) => (
              <article className="mcard compact flex flex-col gap-1" key={f.sourceId}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">
                    {t('memory.ui.' + (sources[f.sourceId] ?? f.sourceId))} ·{' '}
                    {f.authorized ? t('memory.ui.authorized') : t('memory.ui.denied')} ·{' '}
                    {f.authorized ? f.readableCount : 0}
                  </span>
                </div>
                {f.viaKnowledgeBases?.map((k) => (
                  <p className="mut text-xs" key={k.name}>
                    {t('memory.ui.via')} · {k.name}
                  </p>
                ))}
              </article>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function EditEntry({
  item,
  run,
  teams,
  canChangeScope,
}: {
  item: Row;
  run: Run;
  teams: Team[];
  canChangeScope: boolean;
}) {
  const { t } = useTranslation('launcher');
  const [text, set] = useState(item.text);
  const [locked, lock] = useState(true);
  const [scope, change] = useState('');
  const [target, copy] = useState('');
  const file = item.origin === 'team_file';
  return (
    <div className="flex flex-col gap-3">
      <h2>{t('memory.ui.edit')}</h2>
      <p className="mut text-xs">
        {t('memory.ui.owner')} ·{' '}
        {item.teamName ||
          teams.find((t) => t.value === item.owner)?.label ||
          item.owner ||
          t('memory.ui.library')}
      </p>
      {file ? (
        <div className="flex flex-wrap items-center gap-2">
          <CustomSelect
            value={target}
            placeholder={t('memory.ui.chooseTeam')}
            options={teams.filter((t) => t.value !== item.owner)}
            onChange={copy}
          />
          <button
            className="btn sm"
            disabled={!target}
            onClick={() =>
              void run(() =>
                center('copy_to_team', {
                  id: item.id,
                  revision: item.revision,
                  targetWorkspaceId: target.slice(5),
                }),
              )
            }
          >
            {t('memory.ui.copyTeam')}
          </button>
        </div>
      ) : (
        canChangeScope && (
          <CustomSelect
            value={scope}
            onChange={change}
            placeholder={t('memory.ui.keepScope')}
            options={[
              { value: 'user', label: t('memory.ui.user') },
              { value: 'private', label: t('memory.ui.private') },
              { value: 'library', label: t('memory.ui.originalScope') },
            ]}
          />
        )
      )}
      <textarea className="inp" value={text} onChange={(e) => set(e.target.value)} />
      <div className="flex items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={locked} onChange={(e) => lock(e.target.checked)} />
          {t('memory.ui.lock')}
        </label>
        <button
          className="btn pri mem-primary"
          disabled={!text.trim()}
          onClick={() =>
            void run(async () => {
              await center('edit', {
                id: item.id,
                revision: item.revision,
                text,
                locked,
              });
              if (scope) await center('scope', { id: item.id, scope });
            })
          }
        >
          {t('memory.ui.save')}
        </button>
      </div>
    </div>
  );
}

export function FeedHeader({
  data,
  source,
  mailState,
  settings,
  run,
  onSelectSource,
}: {
  data: Data;
  source: string;
  mailState?: MailSettingsState;
  settings: () => void;
  run: Run;
  onSelectSource?: (next: string) => void;
}) {
  const { t } = useTranslation('launcher');
  const [fallbackMailCount, setFallbackMailCount] = useState<number | null>(null);
  useEffect(() => {
    if (source !== 'all' || mailState !== undefined) return;
    let active = true;
    void getMailSettings().then(
      (s) => {
        if (active) setFallbackMailCount(s?.accounts?.length ?? 0);
      },
      () => {
        if (active) setFallbackMailCount(null);
      },
    );
    return () => {
      active = false;
    };
  }, [source, mailState]);

  const mailCount = mailState !== undefined ? mailState.accounts.length : fallbackMailCount;

  if (source === 'mail') return null;

  const findSetting = (id: string): SourceSetting | undefined =>
    data.sourceSettings.find((s) => s.id === id);

  if (source === 'all') {
    const plaudFeed = data.feeds.find((x) => x.id === 'plaud');
    const recordFeed = data.feeds.find((x) => x.id === 'record');
    const plaudSetting = findSetting('plaud');
    const recordSetting = findSetting('record');
    const mailSetting = findSetting('mail');
    const plaudCount = data.rows.filter((r) => isFeed(r) && r.feed === 'plaud').length;
    const recordCount = data.rows.filter((r) => isFeed(r) && r.feed === 'record').length;
    const plaudStatus: SourceEffectiveStatus =
      plaudSetting?.effectiveStatus ?? (plaudFeed?.enabled ? 'flowing' : 'paused');
    const recordStatus: SourceEffectiveStatus =
      recordSetting?.effectiveStatus ?? (recordFeed ? (recordFeed.enabled ? 'flowing' : 'paused') : 'flowing');
    const mailStatus: SourceEffectiveStatus =
      mailSetting?.effectiveStatus ?? ((mailCount ?? 0) > 0 ? 'connected' : 'disconnected');
    const cards = [
      {
        id: 'plaud',
        title: t('memory.ui.plaud'),
        icon: <MicIcon className="h-4 w-4" />,
        effectiveStatus: plaudStatus,
        status: sourceStatusLabel(plaudStatus, t),
        actionTarget: plaudSetting?.actionTarget,
        meta: t('memory.ui.pluginCount', { count: plaudCount }),
      },
      {
        id: 'record',
        title: t('memory.ui.record'),
        icon: <NotebookIcon className="h-4 w-4" />,
        effectiveStatus: recordStatus,
        status: sourceStatusLabel(recordStatus, t),
        actionTarget: recordSetting?.actionTarget,
        meta: t('memory.ui.pluginCount', { count: recordCount }),
      },
      {
        id: 'mail',
        title: t('memory.ui.mail'),
        icon: <MailIcon className="h-4 w-4" />,
        effectiveStatus: mailStatus,
        status: mailSetting ? sourceStatusLabel(mailStatus, t) : t('memory.ui.direct'),
        actionTarget: mailSetting?.actionTarget ?? 'team_settings',
        meta: mailCount !== null ? t('memory.ui.mailSummary', { count: mailCount }) : t('memory.ui.mail'),
      },
    ];
    return (
      <section className="sec-block">
        <div className="sec-hd">
          <h3>{t('memory.ui.pluginOverview')}</h3>
        </div>
        <div className="plug-overview-grid">
          {cards.map((card) => (
            <button
              key={card.id}
              type="button"
              className="mcard interactive plug-ov-card"
              onClick={() => onSelectSource?.(card.id)}
            >
              <div className="flex items-center gap-2.5">
                <span className="hero-glyph">{card.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="acct-name truncate">{card.title}</div>
                  <div className="mut text-xs num">{card.meta}</div>
                </div>
                <span className={sourceStatusChipClass(card.effectiveStatus)}>
                  <i className={`sdot ${sourceStatusDotClass(card.effectiveStatus)}`} />
                  {card.status}
                </span>
              </div>
            </button>
          ))}
        </div>
      </section>
    );
  }

  const f = data.feeds.find((x) => x.id === source);
  const setting = findSetting(source);
  const effectiveStatus: SourceEffectiveStatus =
    setting?.effectiveStatus ?? (f?.enabled ? 'flowing' : 'paused');
  const enabled = setting ? setting.enabled : Boolean(f?.enabled);
  const allowed = setting?.teamIds ?? data.access.grants[source]?.teamIds ?? [];
  return (
    <section className="mcard hero-card">
      <div className="hero-top">
        <span className="hero-glyph">
          {source === 'plaud' ? <MicIcon className="h-5 w-5" /> : <NotebookIcon className="h-5 w-5" />}
        </span>
        <div className="hero-title-blk">
          <h2>{t('memory.ui.' + sources[source])}</h2>
          {(f || setting) && (
            <span className={sourceStatusChipClass(effectiveStatus)}>
              <i className={`sdot ${sourceStatusDotClass(effectiveStatus)}`} />
              {sourceStatusLabel(effectiveStatus, t)}
            </span>
          )}
        </div>
        {(f || setting) && (
          <div className="hero-actions">
            {setting?.actionTarget === 'plugin_center' && (
              <button type="button" className="btn sm" onClick={plugins}>
                {t('memory.ui.pluginCenter')}
              </button>
            )}
            {setting?.actionTarget === 'team_settings' && (
              <button type="button" className="btn sm" onClick={openMailGrants}>
                {t('memory.ui.grants')}
              </button>
            )}
            {f && (
              <button
                className="btn sm"
                onClick={() => void run(() => knowledgeClient.setFeedEnabled(f.id, !enabled))}
              >
                {enabled ? t('memory.ui.pause') : t('memory.ui.resume')}
              </button>
            )}
            <button className="btn sm" onClick={settings}>
              <SettingsIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('memory.ui.settings')}
            </button>
          </div>
        )}
      </div>
      {(f || setting) && (
        <div className="hero-meta-bar">
          <span>{t('memory.ui.canSearch')}</span>
          {allowed.length ? (
            data.teams
              .filter((team) => allowed.includes(team.value.slice(5)))
              .map((team) => (
                <span className="team-pill" key={team.value}>
                  {team.label}
                </span>
              ))
          ) : (
            <span className="mut">{t('memory.ui.noTeams')}</span>
          )}
        </div>
      )}
    </section>
  );
}

export function Grants({ data, source, run }: { data: Data; source: string; run: Run }) {
  const { t } = useTranslation('launcher');
  const [liveSetting, setLiveSetting] = useState<SourceSetting | undefined>(undefined);
  const [activeSessionNotice, setActiveSessionNotice] = useState(false);

  const fromData = data.sourceSettings.find((s) => s.id === source);
  const setting =
    liveSetting && liveSetting.id === source && liveSetting.revision >= (fromData?.revision ?? -1)
      ? liveSetting
      : fromData;
  const feed = data.feeds.find((f) => f.id === source);
  const enabled = setting ? setting.enabled : Boolean(feed?.enabled ?? true);
  const allowed = setting?.teamIds ?? data.access.grants[source]?.teamIds ?? [];
  const retentionDays = setting?.retentionDays ?? 0;
  const redactionFields = setting?.redactionFields ?? [];
  const viaKnowledgeBases = setting?.viaKnowledgeBases ?? [];

  async function updateSourceSetting(patch: {
    enabled?: boolean;
    teamIds?: string[];
    retentionDays?: number;
    redactionFields?: string[];
  }) {
    if (setting) {
      await run(async () => {
        const res = await center<SourceSettingUpdateResult>('source_settings_update', {
          sourceId: source,
          enabled: patch.enabled ?? enabled,
          teamIds: patch.teamIds ?? allowed,
          retentionDays: patch.retentionDays ?? retentionDays,
          redactionFields: patch.redactionFields ?? redactionFields,
        });
        if (res?.source) setLiveSetting(res.source);
        if (res?.activeSessionNoticeRequired) {
          setActiveSessionNotice(true);
        }
      });
      return;
    }
    if (patch.teamIds) {
      await run(() =>
        center('set_source_grant', {
          sourceId: source,
          teamIds: patch.teamIds,
        }),
      );
    } else if (patch.enabled !== undefined && feed) {
      await run(() => knowledgeClient.setFeedEnabled(feed.id, patch.enabled!));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="d-card">
        <div className="d-card-hd">
          <span>{t('memory.ui.settings')}</span>
          {setting && (
            <span className={sourceStatusChipClass(setting.effectiveStatus)}>
              <i className={`sdot ${sourceStatusDotClass(setting.effectiveStatus)}`} />
              {sourceStatusLabel(setting.effectiveStatus, t)}
            </span>
          )}
        </div>
        {setting && (
          <article className="mem-grant set-row">
            <span>{enabled ? t('memory.ui.flow') : t('memory.ui.paused')}</span>
            <button
              type="button"
              className="settings-switch"
              role="switch"
              aria-label={enabled ? t('memory.ui.pause') : t('memory.ui.resume')}
              aria-checked={enabled}
              onClick={() => void updateSourceSetting({ enabled: !enabled })}
            >
              <span />
            </button>
          </article>
        )}
        <div className="flex flex-col gap-2">
          {data.teams.map((team) => {
            const id = team.value.slice(5);
            const checked = allowed.includes(id);
            return (
              <article key={id} className="mem-grant set-row">
                <span className="truncate">{team.label}</span>
                <button
                  type="button"
                  className="settings-switch"
                  role="switch"
                  aria-label={team.label}
                  aria-checked={checked}
                  onClick={() =>
                    void updateSourceSetting({
                      teamIds: checked ? allowed.filter((i) => i !== id) : [...allowed, id],
                    })
                  }
                >
                  <span />
                </button>
              </article>
            );
          })}
        </div>
        {activeSessionNotice && (
          <p role="status" className="mcard compact warn-accent text-xs">
            {t('memory.ui.activeSessionRevokeNotice')}
          </p>
        )}
      </div>

      {setting && (
        <div className="d-card">
          <div className="d-card-hd">
            <span>{t('memory.retention')}</span>
          </div>
          <CustomSelect
            ariaLabel={t('memory.retention')}
            value={String(retentionDays)}
            options={[0, 7, 30, 90, 365].map((n) => ({
              value: String(n),
              label: n ? `${n} ${t('memory.days')}` : t('memory.forever'),
            }))}
            onChange={(days) => void updateSourceSetting({ retentionDays: Number(days) })}
          />
          <fieldset className="flex w-full flex-wrap gap-2 pt-1">
            <legend className="py-1 text-xs text-[var(--ink-muted)]">{t('memory.redact')}</legend>
            {['phone', 'email', 'address'].map((field) => (
              <label key={field} className="mem-privacy-pill">
                <input
                  type="checkbox"
                  checked={redactionFields.includes(field)}
                  onChange={(e) =>
                    void updateSourceSetting({
                      redactionFields: e.target.checked
                        ? [...redactionFields, field]
                        : redactionFields.filter((x) => x !== field),
                    })
                  }
                />{' '}
                {t('memory.' + field)}
              </label>
            ))}
          </fieldset>
        </div>
      )}

      {(viaKnowledgeBases.length > 0 ||
        (data.access.knowledgeBases?.some((b) => b.includedFeeds.includes(source)) ?? false)) && (
        <div className="d-card">
          <div className="d-card-hd">
            <span>{t('memory.ui.viaKnowledgeBasesTitle')}</span>
          </div>
          {viaKnowledgeBases.length > 0
            ? viaKnowledgeBases.map((kb) => (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs" key={kb.id}>
                  <span className="font-medium text-[var(--ink)]">{kb.name}</span>
                  <span className="mut">
                    {kb.teamNames.length > 0 ? kb.teamNames.join(' · ') : t('memory.ui.noTeams')}
                  </span>
                </div>
              ))
            : data.access.knowledgeBases
                ?.filter((b) => b.includedFeeds.includes(source))
                .map((b) => (
                  <p className="mut text-xs" key={b.name}>
                    {t('memory.ui.granted', { name: b.name, teams: b.teamIds.length })}
                  </p>
                ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn sm" onClick={plugins}>
          {t('memory.ui.connection')}
        </button>
        {setting?.actionTarget === 'team_settings' && (
          <button type="button" className="btn sm" onClick={openMailGrants}>
            {t('memory.ui.grants')}
          </button>
        )}
      </div>
    </div>
  );
}

export function SearchResults({
  data,
  query,
  tab,
  inspect,
}: {
  data: Data;
  query: string;
  tab: number;
  inspect: (r: Row) => void;
}) {
  const { t } = useTranslation('launcher');
  const [all, toggle] = useState(false);
  const [hits, set] = useState<Awaited<ReturnType<typeof knowledgeClient.search>>['hits']>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const ids = (await knowledgeClient.list()).map((b) => b.id);
        const result = ids.length ? (await knowledgeClient.search(ids, [query])).hits : [];
        if (active) set(result);
      } catch {
        if (active) fail(true);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);
  const matches = data.rows.filter((r) =>
    (r.title + ' ' + r.text).toLowerCase().includes(query.toLowerCase()),
  );
  const groups = [
    matches.filter((r) => !['plaud', 'record'].includes(r.feed ?? '')),
    hits,
    matches.filter((r) => ['plaud', 'record'].includes(r.feed ?? '')),
  ];
  return (
    <div className="sec-block">
      <div className="mcard toolbar-card">
        <div className="pills">
          <button className="pill" aria-pressed={!all} onClick={() => toggle(false)}>
            {t('memory.ui.current')} ({groups[tab].length})
          </button>
          <button className="pill" aria-pressed={all} onClick={() => toggle(true)}>
            {t('memory.ui.all')} ({groups.reduce((n, g) => n + g.length, 0)})
          </button>
        </div>
      </div>
      {groups.map(
        (group, i) =>
          (all || tab === i) && (
            <section className="sec-block" key={i}>
              <div className="sec-hd">
                <h3>
                  {[t('memory.ui.agent'), t('memory.ui.bases'), t('memory.ui.plugins')][i]}{' '}
                  <span className="cnt">{group.length}</span>
                </h3>
              </div>
              {failed && i === 1 && <p className="text-[var(--error)]">{t('memory.ui.searchError')}</p>}
              <div className="card-stack">
                {group.map((r, j) => (
                  <article className="mcard compact item-card" key={j}>
                    {'snippet' in r ? (
                      <>
                        <strong className="text-sm font-semibold">{r.title}</strong>
                        <p className="hit-snip">{r.snippet}</p>
                        <small className="mem-card-src">{r.reference}</small>
                      </>
                    ) : (
                      <button className="item-card-title stretch" onClick={() => inspect(r)}>
                        {r.title}
                      </button>
                    )}
                  </article>
                ))}
              </div>
            </section>
          ),
      )}
    </div>
  );
}

// MailView is implemented in ./MemoryMailView and re-exported above.

export function FeedActions({
  row,
  run,
  onWidenScope,
}: {
  row: Row;
  run: Run;
  onWidenScope?: (retry: () => Promise<unknown>) => void;
}) {
  const { t } = useTranslation('launcher');
  const [bases, set] = useState<Team[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void knowledgeClient.list().then(
      (bs) => {
        if (active) set(bs.map((b) => ({ value: b.id, label: b.name })));
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <>
      {failed ? (
        t('memory.ui.kbError')
      ) : (
        <CustomSelect
          value=""
          options={bases}
          placeholder={t('memory.ui.pin')}
          onChange={(v) =>
            void run(async () => {
              try {
                await knowledgeClient.pinSource(v, row.id);
              } catch (err) {
                if (knowledgeErrorCode(err) === 'KB_ACCESS_DENIED' && onWidenScope) {
                  onWidenScope(() => knowledgeClient.pinSource(v, row.id, true));
                  return;
                }
                throw err;
              }
            })
          }
        />
      )}
    </>
  );
}

export function NewEntry({ run, team }: { run: Run; team?: Team }) {
  const { t } = useTranslation('launcher');
  const [text, set] = useState('');
  const [message, report] = useState('');
  return (
    <div className="flex flex-col gap-3">
      <h2>
        {t('memory.ui.new')} · {team?.label}
      </h2>
      <textarea
        className="inp"
        aria-label={t('memory.ui.new')}
        value={text}
        onChange={(e) => set(e.target.value)}
      />
      <div className="flex items-center justify-between gap-2">
        <p role="status" className="mut text-xs">
          {message}
        </p>
        <button
          className="btn pri mem-primary"
          disabled={!text.trim() || !team}
          onClick={async () => {
            const preview = await center<import('./memoryModel').Preview>('external_preview', {
              text,
            }).catch(() => undefined);
            const item = preview?.items[0];
            if (
              !item ||
              preview?.items.length !== 1 ||
              item.duplicateOf ||
              item.flags.length ||
              preview.filteredSensitiveCount ||
              preview.failures.length
            ) {
              report(t('memory.ui.invalid'));
              return;
            }
            await run(async () => {
              const staged = await center<import('./memoryModel').Preview>('external_stage', {
                text,
              });
              const created = staged.items[0];
              if (!created || created.id !== item.id || created.duplicateOf || created.flags.length)
                throw Error();
              await center('candidate_approve', { id: created.id, owner: team?.value });
            });
          }}
        >
          {t('memory.ui.saveTeam')}
        </button>
      </div>
    </div>
  );
}

export function Original({ kb, id, revision }: { kb: string; id: string; revision: string }) {
  const { t } = useTranslation('launcher');
  const [raw, set] = useState<string>();
  const [failed, fail] = useState(false);
  return (
    <div className="mt-2 flex flex-col gap-2">
      <button
        className="btn sm self-start"
        onClick={async () => {
          try {
            const text = await invoke<string | null>('memory_vault_read', {
              kb,
              source: id,
              revision,
            });
            if (text === null) fail(true);
            else set(text);
          } catch {
            fail(true);
          }
        }}
      >
        {t('memory.ui.original')}
      </button>
      {failed && <small className="mut">{t('memory.ui.noRaw')}</small>}
      {raw && <p className="aiv-code">{raw}</p>}
    </div>
  );
}
