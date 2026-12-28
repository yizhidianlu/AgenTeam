import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { getMailSettings, type MailSettingsState } from '@/config/services/mailAccountService';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { useConfigDataOptional } from '@/config/useConfigData';
import { useEffect, useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import {
  center,
  profile,
  sections,
  sources,
  type AI,
  type Data,
  type Row,
  type Run,
  type Team,
} from './memoryModel';
import { plugins, openMailGrants } from './memoryNavigation';
import { knowledgeClient } from './knowledgeClient';
export function Avatar({ id }: { id?: string }) {
  const config = useConfigDataOptional();
  return (
    <WorkspaceIcon
      icon={config?.projects.find((p) => p.id === id)?.icon}
      size={22}
      className="mr-2 shrink-0"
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
  return (
    <>
      <h2>{t('memory.ui.me')}</h2>
      {p &&
        Object.entries(sections).map(([k, title]) => {
          const locked = p.lockedSections?.includes(k) ?? false;
          return (
            <article className="group" key={k}>
              <div className="flex items-center justify-between">
                <strong>{t('memory.ui.' + title)}</strong>
                {!p.conflict && !p.rolledBack && (
                  <div className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      onClick={() => void run(() => profile(p, 'lock', { section: k, locked: !locked }))}
                    >
                      {locked ? t('memory.ui.unlock') : t('memory.ui.lock')}
                    </button>
                    <button onClick={() => edit(k)}>{t('memory.ui.edit')}</button>
                  </div>
                )}
              </div>
              {editing === k ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const text = new FormData(e.currentTarget).get('text');
                    void run(() => profile(p, 'edit', { section: k, text, locked }));
                  }}
                >
                  <textarea autoFocus name="text" defaultValue={p.sections[k]} />
                  <button>{t('memory.ui.save')}</button>
                  <button type="button" onClick={() => edit('')}>
                    {t('memory.ui.cancel')}
                  </button>
                </form>
              ) : (
                <p>{p.sections[k] || '—'}</p>
              )}
            </article>
          );
        })}
      <h2>{t('memory.ui.copies')}</h2>
      {data.profiles
        .filter((x) => !x.global)
        .map((x) => (
          <details key={x.identity}>
            <summary className="mem-copy">
              <span aria-hidden="true">▸</span>
              <Avatar id={x.workspaceIds?.[0]} />
              <span className="truncate">{x.teamName}</span>
              <code>03-USER.md</code>
              <small>{t('memory.ui.copy')}</small>
            </summary>
            <p>{x.body}</p>
          </details>
        ))}
    </>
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
      <h2>{t('memory.ui.ai')}</h2>
      <small>{t('memory.ui.effective')}</small>
      {error && <p role="alert">{t('memory.ui.loadError')}</p>}
      <h2>{t('memory.ui.startup')}</h2>
      {ai?.startupBlocks.map((b) => (
        <article key={b.path}>
          <small>{b.path}</small>
          <p>{b.content}</p>
        </article>
      ))}
      {s && (
        <>
          <h2>{t('memory.ui.onDemand')}</h2>
          <p>
            {t('memory.ui.summary', {
              topics: s.topics.length,
              journals: s.journals.length,
              catalog: s.catalog.length,
            })}
          </p>
          <p>
            {t('memory.ui.bound')} {s.boundKnowledgeBases.length}
          </p>
          {s.boundKnowledgeBases.map((b, i) => (
            <p key={i}>
              {b.name} · {b.readySourceCount}
            </p>
          ))}
          {s.externalSources.map((f) => (
            <article key={f.sourceId}>
              {t('memory.ui.' + sources[f.sourceId])} ·{' '}
              {f.authorized ? t('memory.ui.authorized') : t('memory.ui.denied')} ·{' '}
              {f.authorized ? f.readableCount : 0}
              {f.viaKnowledgeBases?.map((k) => (
                <p key={k.name}>
                  {t('memory.ui.via')} · {k.name}
                </p>
              ))}
            </article>
          ))}
        </>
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
    <>
      <h2>{t('memory.ui.edit')}</h2>
      <p>
        {t('memory.ui.owner')} ·{' '}
        {item.teamName ||
          teams.find((t) => t.value === item.owner)?.label ||
          item.owner ||
          t('memory.ui.library')}
      </p>
      {file ? (
        <>
          <CustomSelect
            value={target}
            placeholder={t('memory.ui.chooseTeam')}
            options={teams.filter((t) => t.value !== item.owner)}
            onChange={copy}
          />
          <button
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
        </>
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
      <textarea value={text} onChange={(e) => set(e.target.value)} />
      <label>
        <input type="checkbox" checked={locked} onChange={(e) => lock(e.target.checked)} />
        {t('memory.ui.lock')}
      </label>
      <button
        className="mem-primary"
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
    </>
  );
}
export function FeedHeader({
  data,
  source,
  settings,
  run,
}: {
  data: Data;
  source: string;
  settings: () => void;
  run: Run;
}) {
  const { t } = useTranslation('launcher');
  const f = data.feeds.find((x) => x.id === source);
  const allowed = data.access.grants[source]?.teamIds ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2>{t('memory.ui.' + sources[source])}</h2>
        {f && (
          <>
            <span className="text-xs">
              <i
                className="sdot"
                style={{
                  background: f.enabled ? 'var(--success)' : 'var(--ink-subtle)',
                }}
              />
              {f.enabled ? t('memory.ui.flow') : t('memory.ui.paused')}
            </span>
            <button onClick={() => void run(() => knowledgeClient.setFeedEnabled(f.id, !f.enabled))}>
              {f.enabled ? t('memory.ui.pause') : t('memory.ui.resume')}
            </button>
            <button onClick={settings}>
              <span aria-hidden="true">⚙ </span>
              {t('memory.ui.settings')}
            </button>
          </>
        )}
      </div>
      {f && (
        <small>
          {t('memory.ui.canSearch')} ·{' '}
          {allowed.length
            ? data.teams
                .filter((t) => allowed.includes(t.value.slice(5)))
                .map((t) => (
                  <span className="mem-pill" key={t.value}>
                    {t.label}
                  </span>
                ))
            : t('memory.ui.noTeams')}
        </small>
      )}
    </>
  );
}
export function Grants({ data, source, run }: { data: Data; source: string; run: Run }) {
  const { t } = useTranslation('launcher');
  const allowed = data.access.grants[source]?.teamIds ?? [];
  return (
    <>
      <h2>{t('memory.ui.settings')}</h2>
      {data.teams.map((team) => {
        const id = team.value.slice(5),
          checked = allowed.includes(id);
        return (
          <article key={id} className="mem-grant">
            {team.label}
            <button
              className="settings-switch"
              role="switch"
              aria-label={team.label}
              aria-checked={checked}
              onClick={() =>
                void run(() =>
                  center('set_source_grant', {
                    sourceId: source,
                    teamIds: checked ? allowed.filter((i) => i !== id) : [...allowed, id],
                  }),
                )
              }
            >
              <span />
            </button>
          </article>
        );
      })}
      {data.access.knowledgeBases
        ?.filter((b) => b.includedFeeds.includes(source))
        .map((b) => (
          <p key={b.name}>{t('memory.ui.granted', { name: b.name, teams: b.teamIds.length })}</p>
        ))}
      <button onClick={plugins}>{t('memory.ui.connection')}</button>
    </>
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
    <>
      <button aria-pressed={!all} onClick={() => toggle(false)}>
        {t('memory.ui.current')} ({groups[tab].length})
      </button>
      <button aria-pressed={all} onClick={() => toggle(true)}>
        {t('memory.ui.all')} ({groups.reduce((n, g) => n + g.length, 0)})
      </button>
      {groups.map(
        (group, i) =>
          (all || tab === i) && (
            <section key={i}>
              <h2>{[t('memory.ui.agent'), t('memory.ui.bases'), t('memory.ui.plugins')][i]}</h2>
              {failed && i === 1 && t('memory.ui.searchError')}
              {group.map((r, j) => (
                <article key={j}>
                  {'snippet' in r ? (
                    <>
                      <strong>{r.title}</strong>
                      <p>{r.snippet}</p>
                      <small>{r.reference}</small>
                    </>
                  ) : (
                    <button onClick={() => inspect(r)}>{r.title}</button>
                  )}
                </article>
              ))}
            </section>
          ),
      )}
    </>
  );
}

export function MailView({ source }: { source: string }) {
  const { t } = useTranslation('launcher');
  const [state, set] = useState<MailSettingsState>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void getMailSettings().then(
      (s) => {
        if (active) set(s);
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const [mapping, map] = useState<Record<string, string>>({});
  const accounts = state?.accounts ?? [];
  const account = accounts.find((a) => a.name === mapping[source]);

  return (
    <>
      <p>{t('memory.ui.direct')}</p>
      {accounts.length > 0 && (
        <CustomSelect
          ariaLabel={t('memory.ui.account')}
          placeholder={t('memory.ui.account')}
          options={accounts.map((a) => ({ value: a.name, label: a.name }))}
          value={account?.name ?? ''}
          onChange={(name) => map({ ...mapping, [source]: name })}
        />
      )}
      <small>
        {failed
          ? t('memory.ui.unavailable')
          : !state
            ? t('memory.ui.loading')
            : !account && accounts.length
              ? null
              : account?.reauthorizationRequired
                ? t('memory.ui.reauth')
                : account?.enabled
                  ? t('memory.ui.enabled')
                  : t('memory.ui.disabled')}
      </small>
      <button onClick={plugins}>{t('memory.ui.pluginCenter')}</button>
      {state?.accessPolicy && (
        <p>
          {t('memory.ui.delegation')} ·{' '}
          {state.accessPolicy.allowSameTeamDelegation ? t('memory.ui.allowed') : t('memory.ui.off')}
        </p>
      )}
      <button onClick={openMailGrants}>{t('memory.ui.grants')}</button>
      <h2>{t('memory.ui.saved')} 0</h2>
    </>
  );
}
export function FeedActions({ row, run }: { row: Row; run: Run }) {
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
          onChange={(v) => void run(() => knowledgeClient.pinSource(v, row.id))}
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
    <>
      <h2>
        {t('memory.ui.new')} · {team?.label}
      </h2>
      <textarea aria-label={t('memory.ui.new')} value={text} onChange={(e) => set(e.target.value)} />
      <button
        disabled={!text.trim() || !team}
        onClick={async () => {
          const preview = await center<import('./memoryModel').Preview>('external_preview', { text }).catch(
            () => undefined,
          );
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
            const staged = await center<import('./memoryModel').Preview>('external_stage', { text });
            const created = staged.items[0];
            if (!created || created.id !== item.id || created.duplicateOf || created.flags.length)
              throw Error();
            await center('candidate_approve', { id: created.id, owner: team?.value });
          });
        }}
      >
        {t('memory.ui.saveTeam')}
      </button>
      <p role="status">{message}</p>
    </>
  );
}

export function Original({ kb, id, revision }: { kb: string; id: string; revision: string }) {
  const { t } = useTranslation('launcher');
  const [raw, set] = useState<string>();
  const [failed, fail] = useState(false);
  return (
    <>
      <button
        onClick={async () => {
          try {
            const text = await invoke<string | null>('memory_vault_read', { kb, source: id, revision });
            if (text === null) fail(true);
            else set(text);
          } catch {
            fail(true);
          }
        }}
      >
        {t('memory.ui.original')}
      </button>
      {failed && <small>{t('memory.ui.noRaw')}</small>}
      {raw && <p>{raw}</p>}
    </>
  );
}
