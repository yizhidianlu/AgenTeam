import { memoryCurator } from './memoryCurator';
import { useConfigDataOptional } from '@/config/useConfigData';
import { isProjectActiveForUser } from '../../../shared/config-types';
import { useEffect, useState, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { KNOWLEDGE_ERROR_CODES } from '../../../shared/knowledge';
import { Panel } from './MemoryPanel';
import KnowledgeHome from './KnowledgeHome';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';
import { takeTarget } from './memoryNavigation';
import {
  center,
  clearMemoryCache,
  getCachedMemory,
  isFeed,
  loadMemory,
  sources,
  type Data,
  type Profile,
  type Row,
  type Run,
} from './memoryModel';
import {
  Original,
  MailView,
  NewEntry,
  FeedActions,
  AiView,
  Avatar,
  EditEntry,
  FeedHeader,
  Grants,
  Me,
  SearchResults,
} from './MemoryViews';
import { ImportWizard, Merge, Review, conflicts, queue } from './MemoryReview';
import './memory.css';

const tabs = ['agent', 'bases', 'plugins'];
const menus = ['recent', 'vault', 'auto', 'export'];
function exportRows(data: Data, format: string) {
  const rows = data.rows
    .filter(
      (r) =>
        r.state === 'active' &&
        !isFeed(r) &&
        ['long_term', 'topic', 'fact', 'note', 'profile'].includes(r.category),
    )
    .map(({ title, text }) => ({ title, text }));
  const content =
    format === 'JSON'
      ? JSON.stringify(rows, null, 2)
      : rows.map((r) => (format === 'Markdown' ? '## ' + r.title + '\n\n' + r.text : r.text)).join('\n\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  a.download = 'memory.' + (format === 'JSON' ? 'json' : format === 'Markdown' ? 'md' : 'txt');
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export default function MemoryWorkspace({ isActive = true }: { isActive?: boolean }) {
  const { t } = useTranslation('launcher');
  const [tab, setTab] = useState(0);
  const [owner, select] = useState('pending');
  const [source, choose] = useState('all');
  const [filter, setFilter] = useState('all');
  const [category, setCategory] = useState('all');
  const [snapshot, set] = useState<Data | undefined>(() => getCachedMemory());
  const config = useConfigDataOptional();
  const data = snapshot && { ...snapshot, teams: [...snapshot.teams] };
  if (data && config) {
    const teams = new Map(data.teams.map((t) => [t.value, t]));
    for (const project of config.projects.filter(isProjectActiveForUser)) {
      const agent = config.config.agents?.find((a) => a.id === project.agentId);
      const value = 'team:' + project.id;
      if (agent) teams.set(value, { value, label: agent.name });
    }
    data.teams = [...teams.values()];
  }
  const [kb, setKb] = useState<string | null>(null);
  const [archiveQuery, filterArchive] = useState('');
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  const [menu, toggle] = useState(false);
  const [sheet, expand] = useState(false);
  const [queries, search] = useState(['', '', '']);
  const [modal, open] = useState('');
  const [drawer, show] = useState('');
  const [editing, edit] = useState('');
  const [detail, focus] = useState<Row>();
  const [conflict, compare] = useState<Profile | Row>();
  const [impact, counts] = useState<{
    invalidatedCount: number;
    lockedRetainedCount: number;
  }>();
  const [excerpt, view] = useState('');
  const generation = useRef(0);
  const inFlight = useRef(false);
  const trailing = useRef(false);
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const root = useRef<HTMLDivElement>(null);
  const targets = useRef(new Map<string, HTMLElement>());
  const query = queries[tab];
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      if (!more.current?.contains(event.target as Node)) {
        toggle(false);
        more.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [menu]);
  function remember(key: string) {
    if (document.activeElement instanceof HTMLElement) targets.current.set(key, document.activeElement);
  }
  function restore(key: string) {
    requestAnimationFrame(() => targets.current.get(key)?.focus());
  }
  function dialog(name: string) {
    remember('modal');
    open(name);
  }
  function side(name: string) {
    remember('drawer');
    show(name);
  }
  function inspect(r: Row) {
    focus(r);
    side('detail');
  }
  function merge(item: Row | Profile) {
    compare(item);
    dialog('merge');
  }
  function reset() {
    focus(undefined);
    view('');
    compare(undefined);
    counts(undefined);
    show('');
    open('');
    edit('');
    toggle(false);
    expand(false);
  }
  function update(value: string) {
    search(queries.map((q, i) => (i === tab ? value : q)));
  }
  const refresh = useCallback(async () => {
    const seq = ++generation.current;
    inFlight.current = true;
    try {
      const next = await loadMemory();
      if (seq === generation.current) {
        set(next);
        fail(false);
        window.dispatchEvent(
          new CustomEvent('memory-count', {
            detail: queue(next).length + conflicts(next).length,
          }),
        );
      }
    } catch (e) {
      clearMemoryCache();
      if (seq === generation.current) {
        const code = e && typeof e === 'object' && 'code' in e ? e.code : e;
        console.warn('[MemoryCenter]', KNOWLEDGE_ERROR_CODES.find((c) => c === code) ?? 'unknown');
        fail(true);
        set(undefined);
      }
    } finally {
      if (seq === generation.current) {
        inFlight.current = false;
        if (trailing.current && activeRef.current) {
          trailing.current = false;
          void refresh();
        }
      }
    }
  }, []);
  useEffect(() => {
    const onVaultChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ locked?: boolean }>).detail;
      if (detail?.locked) {
        generation.current += 1;
        inFlight.current = false;
        trailing.current = false;
        clearMemoryCache();
        set((prev) =>
          prev ? { ...prev, privacy: { ...prev.privacy, locked: true } } : undefined,
        );
      }
    };
    window.addEventListener('memory-vault-changed', onVaultChanged);
    return () => window.removeEventListener('memory-vault-changed', onVaultChanged);
  }, []);
  useEffect(() => {
    if (!isActive) {
      trailing.current = false;
      return;
    }
    function jump() {
      const id = takeTarget();
      if (id) {
        reset();
        select('team:' + id);
        setTab(0);
        search(['', '', '']);
      }
    }
    const token = generation;
    jump();
    void refresh();
    window.addEventListener('open-team-memory', jump);
    return () => {
      token.current++;
      inFlight.current = false;
      trailing.current = false;
      window.removeEventListener('open-team-memory', jump);
    };
  }, [refresh, isActive]);
  useKnowledgeChangeSubscription(() => {
    if (!isActive) return;
    if (inFlight.current) {
      trailing.current = true;
      return;
    }
    void refresh();
  });
  // Grant switches must stay focusable while saving. The general runner makes
  // the workspace inert and closes the drawer after a successful mutation.
  const savingGrant = useRef(false);
  const runGrant: Run = async (task) => {
    if (busy || savingGrant.current) return;
    savingGrant.current = true;
    try {
      await task();
      await refresh();
    } catch {
      await refresh();
      fail(true);
    } finally {
      savingGrant.current = false;
    }
  };
  const run: Run = async (task) => {
    if (busy) return;
    wait(true);
    try {
      await task();
      if (modal) restore('modal');
      else if (editing) restore('editing');
      else if (drawer) restore('drawer');
      if (modal === 'import') {
        select('pending');
        setFilter('external');
      }
      reset();
      await refresh();
    } catch {
      await refresh();
      fail(true);
    } finally {
      wait(false);
    }
  };
  function escape() {
    if (menu) {
      toggle(false);
      restore('menu');
    } else if (modal) {
      open('');
      restore('modal');
    } else if (editing) {
      edit('');
      restore('editing');
    } else if (drawer) {
      show('');
      restore('drawer');
    } else if (sheet) expand(false);
    else if (query) {
      update('');
      root.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus();
    }
  }
  const team = data?.teams.find((x) => x.value === owner);
  const rows =
    data?.rows.filter(
      (r) => r.origin !== 'profile' && r.state !== 'pending' && !isFeed(r) && r.owner === owner,
    ) ?? [];
  const journals = rows.filter((r) => r.category === 'journal');
  const meta = data?.catalog.find((c) => c.id === detail?.id);
  function feedRows(model: Data) {
    const dates = new Map(model.catalog.map((c) => [c.id, c.at ?? 0]));
    const groups = new Map<string, Row[]>();
    for (const r of model.rows
      .filter((r) => isFeed(r) && (source === 'all' || r.feed === source))
      .sort((a, b) => (dates.get(b.id) ?? 0) - (dates.get(a.id) ?? 0))) {
      const date = dates.get(r.id);
      const key = date ? new Date(date).toLocaleDateString() : t('memory.ui.other');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)?.push(r);
    }
    return Array.from(groups, ([day, items]) => (
      <section key={day}>
        <h3>{day}</h3>
        {items.map(entry)}
      </section>
    ));
  }
  const pending = data ? queue(data).length + conflicts(data).length : 0;
  function entry(r: Row) {
    return (
      <button className="mem-entry" key={r.id} onClick={() => inspect(r)}>
        <strong>{r.title}</strong>
        {r.locked && <span aria-label={t('memory.ui.locked')}>🔒</span>}
        <p className="line-clamp-2">{r.text}</p>
        <small>
          {r.path || (r.feed && sources[r.feed] ? t('memory.ui.' + sources[r.feed]) : t('memory.ui.catalog'))}
        </small>
      </button>
    );
  }
  const rail = (id: string, label: string, count?: number) => (
    <button
      key={id}
      aria-pressed={(tab === 0 ? owner : source) === id}
      onClick={() => {
        reset();
        if (tab === 0) select(id);
        else choose(id);
      }}
    >
      {id.startsWith('team:') && <Avatar id={id.slice(5)} />}
      <span className="truncate">{label}</span>
      {count !== undefined && <small className={id === 'pending' && count ? 'mem-badge' : ''}>{count}</small>}
    </button>
  );
  const alert = error && (
    <div role="alert" className="flex gap-3 p-3 text-[var(--error)]">
      {t('memory.failed')}
      <button className="border" onClick={() => void refresh()}>
        {t('memory.retry')}
      </button>
    </div>
  );
  return (
    <div
      ref={root}
      data-testid="knowledge-home"
      className="mem-root text-sm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
          e.stopPropagation();
          escape();
        }
      }}
      onClickCapture={(e) => {
        if (menu && !(e.target as Element).closest('.mem-more')) toggle(false);
      }}
    >
      <header className="mem-head" inert={!!modal || busy}>
        <button className="sm:hidden" onClick={() => expand(!sheet)}>
          ☰
        </button>
        <h1 className="text-base font-semibold">{t('memory.title')}</h1>
        <div role="tablist" className="seg3">
          {tabs.map((label, i) => (
            <button
              key={label}
              role="tab"
              tabIndex={tab === i ? 0 : -1}
              aria-selected={tab === i}
              onClick={() => {
                reset();
                setTab(i);
              }}
              onKeyDown={(e) => {
                const next = (
                  {
                    ArrowLeft: (i + 2) % 3,
                    ArrowRight: (i + 1) % 3,
                    Home: 0,
                    End: 2,
                  } as Record<string, number>
                )[e.key];
                if (next !== undefined) {
                  e.preventDefault();
                  const el = e.currentTarget.parentElement?.children[next] as HTMLElement;
                  el.focus();
                  el.click();
                }
              }}
            >
              {t('memory.ui.' + label)}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        {data?.privacy.locked && (
          <button className="mem-lock" onClick={() => dialog('vault')}>
            {t('memory.ui.vaultLocked')}
          </button>
        )}
        <input
          type="search"
          aria-label={t('memory.ui.search')}
          placeholder={t('memory.ui.search')}
          value={query}
          onChange={(e) => {
            reset();
            update(e.target.value);
          }}
        />
        <div ref={more} className="mem-more relative">
          <button
            aria-expanded={menu}
            onClick={() => {
              remember('menu');
              toggle(!menu);
            }}
          >
            ⋯
          </button>
          {menu && (
            <div className="mem-menu">
              {menus.map((m) => (
                <button
                  key={m}
                  onClick={() => {
                    toggle(false);
                    open(m);
                    const target = targets.current.get('menu');
                    if (target) targets.current.set('modal', target);
                  }}
                >
                  {t('memory.ui.' + m)}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>
      {!modal && alert}
      <div className="mem-cols" inert={!!modal || busy}>
        {tab === 1 && !query ? (
          <KnowledgeHome
            isActive={isActive}
            embedded
            selected={kb}
            onSelect={setKb}
            sheet={sheet}
            closeSheet={() => expand(false)}
          />
        ) : data ? (
          <>
              {!query && (
                <aside className={sheet ? 'is-open' : ''}>
                  {tab === 0 ? (
                    <>
                      {rail('pending', t('memory.ui.pending'), pending)}
                      {rail('user', t('memory.ui.me'))}
                      <h3>{t('memory.ui.teams')}</h3>
                      {data.teams.map((x) =>
                        rail(
                          x.value,
                          x.label,
                          data.rows.filter((r) => r.owner === x.value && r.origin !== 'profile').length,
                        ),
                      )}
                      <h3>{t('memory.ui.others')}</h3>
                      {rail('archive', t('memory.ui.imports'), data.candidates.length)}
                      <button onClick={() => dialog('import')}>{t('memory.ui.import')}</button>
                    </>
                  ) : (
                    Object.entries(sources).map(([id, label]) => rail(id, t('memory.ui.' + label)))
                  )}
                </aside>
              )}
              <main>
                <div className="mem-reader">
                  {query ? (
                    <SearchResults key={tab + query} data={data} tab={tab} query={query} inspect={inspect} />
                  ) : tab === 2 ? (
                    <>
                      <FeedHeader source={source} data={data} settings={() => side('settings')} run={run} />
                      {['work', 'personal'].includes(source) ? <MailView source={source} /> : feedRows(data)}
                    </>
                  ) : owner === 'pending' ? (
                    <Review
                      data={data}
                      run={run}
                      filter={filter}
                      setFilter={setFilter}
                      merge={merge}
                      inspect={(text) => {
                        view(text);
                        side('excerpt');
                      }}
                    />
                  ) : (
                    <>
                      {owner === 'user' ? (
                        <Me
                          data={data}
                          run={run}
                          editing={editing}
                          edit={(key) => {
                            remember('editing');
                            edit(key);
                          }}
                        />
                      ) : owner === 'archive' ? (
                        <>
                          <h2>{t('memory.ui.others')}</h2>
                          {data.privacy.locked && (
                            <button onClick={() => dialog('vault')}>{t('memory.ui.unlockSearch')}</button>
                          )}
                          <input
                            type="search"
                            disabled={data.privacy.locked}
                            placeholder={t('memory.ui.searchRaw')}
                            value={archiveQuery}
                            onChange={(e) => filterArchive(e.target.value)}
                          />
                          {data.candidates
                            .filter((c) => !data.privacy.locked && c.text.includes(archiveQuery))
                            .map((c) => (
                              <article key={c.id}>{c.text}</article>
                            ))}
                        </>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-3">
                            <h2 className="mem-team-heading">
                              <Avatar id={owner.slice(5)} />
                              {team?.label}
                            </h2>
                            <button className="mem-secondary" onClick={() => side('ai')}>
                              {t('memory.ui.ai')}
                            </button>
                            <button className="mem-primary" onClick={() => dialog('new')}>
                              {t('memory.ui.new')}
                            </button>
                          </div>
                          <div className="mem-pills">
                            {['all', 'long', 'topics', 'conclusions'].map((c) => (
                              <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)}>
                                {t('memory.ui.' + c)}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      {owner !== 'archive' &&
                        ['long', 'topics', 'conclusions'].map((c) => {
                          const items = rows.filter(
                            (r) =>
                              r.category !== 'journal' &&
                              (r.category === 'long_term'
                                ? 'long'
                                : r.category === 'topic'
                                  ? 'topics'
                                  : 'conclusions') === c,
                          );
                          return (
                            items.length > 0 &&
                            (owner === 'user' || category === 'all' || category === c) && (
                              <section key={c}>
                                <h2>{c === 'long' ? t('memory.ui.longTitle') : t('memory.ui.' + c)}</h2>
                                {items.map(entry)}
                              </section>
                            )
                          );
                        })}
                      {!!journals.length && (
                        <details>
                          <summary>{t('memory.ui.journals')}</summary>
                          {journals.map(entry)}
                        </details>
                      )}
                    </>
                  )}
                </div>
              </main>
              {drawer && (
                <>
                  <button aria-label={t('memory.ui.scrim')} className="scrim" onClick={escape} />
                  <div className="drawer">
                    <button
                      className="float-right"
                      aria-label={t('memory.ui.close')}
                      onClick={() => {
                        show('');
                        restore('drawer');
                      }}
                    >
                      ×
                    </button>
                    {drawer === 'ai' ? (
                      <AiView id={owner.slice(5)} />
                    ) : drawer === 'settings' ? (
                      <>
                        <Grants data={data} source={source} run={runGrant} />
                        <Panel tab="privacy" source={source} onUpdated={refresh} />
                      </>
                    ) : drawer === 'excerpt' ? (
                      <p>{excerpt}</p>
                    ) : (
                      detail && (
                        <>
                          <h2>{detail.title}</h2>
                          <small>
                            {[
                              detail.path,
                              detail.teamName ||
                                data.teams.find((t) => t.value === detail.owner)?.label ||
                                (detail.owner === 'user' ? t('memory.ui.me') : undefined),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </small>
                          <p>{detail.text}</p>
                          {meta?.kb && meta.revision && !data.privacy.locked && (
                            <Original
                              key={meta.id + meta.revision}
                              id={meta.id}
                              kb={meta.kb}
                              revision={meta.revision}
                            />
                          )}
                          {detail.state === 'conflict' ? (
                            <button onClick={() => merge(detail)}>{t('memory.ui.compare')}</button>
                          ) : detail.category === 'journal' ||
                            detail.origin === 'profile' ||
                            detail.state === 'pending' ? (
                            <small>{t('memory.ui.readonly')}</small>
                          ) : (
                            <>
                              {detail.locked && <small>{t('memory.ui.retain')}</small>}
                              {isFeed(detail) ? (
                                <FeedActions row={detail} run={run} />
                              ) : (
                                (detail.origin === 'team_file' || meta?.editable) && (
                                  <>
                                    <button onClick={() => dialog('edit')}>{t('memory.ui.edit')}</button>
                                    <button
                                      onClick={() =>
                                        void run(() =>
                                          center('lock', {
                                            id: detail.id,
                                            revision: meta?.revision ?? detail.revision,
                                            locked: !detail.locked,
                                          }),
                                        )
                                      }
                                    >
                                      {detail.locked ? t('memory.ui.unlock') : t('memory.ui.lock')}
                                    </button>
                                  </>
                                )
                              )}
                              {(detail.origin === 'team_file' || meta?.removable) && (
                                <details>
                                  <summary>⋯</summary>
                                  <button
                                    className="text-[var(--error)]"
                                    data-id={detail.id}
                                    onClick={async (e) => {
                                      const eTarget = e.currentTarget;
                                      try {
                                        const result = await center<{
                                          invalidatedCount: number;
                                          lockedRetainedCount: number;
                                        }>('forget_impact', { id: detail.id });
                                        if (
                                          !root.current?.contains(eTarget) ||
                                          eTarget.dataset.id !== detail.id
                                        )
                                          return;
                                        counts(result);
                                        dialog('forget');
                                      } catch {
                                        fail(true);
                                      }
                                    }}
                                  >
                                    {t('memory.ui.forget')}
                                  </button>
                                </details>
                              )}
                            </>
                          )}
                        </>
                      )
                    )}
                  </div>
                </>
              )}
          </>
        ) : !error ? (
          <>
            {!query && (
              <aside className="mem-skeleton-rail" aria-hidden="true">
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item mem-skel-short" />
                <div className="mem-skel mem-skel-section" />
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item mem-skel-short" />
              </aside>
            )}
            <main data-testid="memory-skeleton" aria-busy="true">
              <div className="mem-reader mem-skeleton-body" aria-hidden="true">
                <div className="mem-skel mem-skel-title" />
                <div className="mem-skel-card">
                  <div className="mem-skel mem-skel-line-lg" />
                  <div className="mem-skel mem-skel-line" />
                  <div className="mem-skel mem-skel-line-sm" />
                </div>
                <div className="mem-skel-card">
                  <div className="mem-skel mem-skel-line-lg" />
                  <div className="mem-skel mem-skel-line" />
                  <div className="mem-skel mem-skel-line-sm" />
                </div>
                <div className="mem-skel-card">
                  <div className="mem-skel mem-skel-line-lg" />
                  <div className="mem-skel mem-skel-line" />
                </div>
              </div>
            </main>
          </>
        ) : null}
      </div>
      {modal && (
        <div className="mem-overlay">
          <div role="dialog" aria-modal="true" className="mem-dialog">
            <button autoFocus className="float-right" aria-label={t('memory.ui.close')} onClick={escape}>
              ×
            </button>
            {alert}
            <fieldset disabled={busy}>
              {modal === 'new' ? (
                <NewEntry run={run} team={team} />
              ) : modal === 'import' ? (
                <ImportWizard run={run} />
              ) : modal === 'merge' && conflict ? (
                <Merge item={conflict} run={run} />
              ) : modal === 'edit' && detail ? (
                <EditEntry
                  canChangeScope={!!meta?.editable}
                  item={{ ...detail, revision: meta?.revision ?? detail.revision }}
                  run={run}
                  teams={data?.teams ?? []}
                />
              ) : modal === 'forget' && detail && impact ? (
                <>
                  <p>
                    {t('memory.ui.impact', {
                      affected: impact.invalidatedCount,
                      locked: impact.lockedRetainedCount,
                    })}
                  </p>
                  <button
                    onClick={() =>
                      void run(() =>
                        center('forget', {
                          id: detail.id,
                          revision: meta?.revision ?? detail.revision,
                        }),
                      )
                    }
                  >
                    {t('memory.ui.confirmForget')}
                  </button>
                </>
              ) : (
                <>
                  <h2>{t('memory.ui.' + modal)}</h2>
                  {modal === 'recent' &&
                    data?.catalog
                      .filter((c) => c.state === 'archived' && c.restorable)
                      .map((c) => (
                        <article key={c.id}>
                          {c.title}
                          <button onClick={() => void run(() => memoryCurator.restore(c.id))}>
                            {t('memory.ui.restore')}
                          </button>
                        </article>
                      ))}
                  {modal === 'export' ? (
                    ['Markdown', 'prompt', 'JSON'].map((f) => (
                      <button key={f} onClick={() => data && exportRows(data, f)}>
                        {f === 'prompt' ? t('memory.ui.prompt') : f}
                      </button>
                    ))
                  ) : (
                    <Panel
                      policy={modal === 'auto'}
                      tab={modal === 'vault' ? 'privacy' : 'activity'}
                      onUpdated={refresh}
                    />
                  )}
                </>
              )}
            </fieldset>
          </div>
        </div>
      )}
    </div>
  );
}
