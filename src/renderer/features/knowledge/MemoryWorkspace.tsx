import { memoryCurator } from './memoryCurator';
import { useConfigDataOptional } from '@/config/useConfigData';
import { isProjectActiveForUser } from '../../../shared/config-types';
import { useEffect, useState, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { KNOWLEDGE_ERROR_CODES } from '../../../shared/knowledge';
import { Panel } from './MemoryCenter';
import KnowledgeHome from './KnowledgeHome';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';
import { takeTarget } from './memoryNavigation';
import {
  center,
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

const tabs = ['智能体记忆', '用户知识库', '外部插件'];
const menus = ['最近变更', '保险箱', '自动整理', '导出'];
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
  const [filter, setFilter] = useState('全部');
  const [category, setCategory] = useState('全部');
  const [snapshot, set] = useState<Data>();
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
  const root = useRef<HTMLDivElement>(null);
  const targets = useRef(new Map<string, HTMLElement>());
  const query = queries[tab];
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
      if (seq === generation.current) {
        const code = e && typeof e === 'object' && 'code' in e ? e.code : e;
        console.warn('[MemoryCenter]', KNOWLEDGE_ERROR_CODES.find((c) => c === code) ?? 'unknown');
        fail(true);
        set(undefined);
      }
    }
  }, []);
  useEffect(() => {
    if (!isActive) return;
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
      window.removeEventListener('open-team-memory', jump);
    };
  }, [refresh, isActive]);
  useKnowledgeChangeSubscription(() => {
    if (isActive) void refresh();
  });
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
        setFilter('外部 AI');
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
      const key = date ? new Date(date).toLocaleDateString() : '其他';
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
        {r.locked && <span aria-label="已锁定">🔒</span>}
        <p className="line-clamp-2">{r.text}</p>
        <small>{r.path || sources[r.feed ?? ''] || '编目'}</small>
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
              {label}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        {data?.privacy.locked && (
          <button className="mem-lock" onClick={() => dialog('保险箱')}>
            保险箱已锁定
          </button>
        )}
        <input
          type="search"
          aria-label="搜索"
          placeholder="搜索"
          value={query}
          onChange={(e) => {
            reset();
            update(e.target.value);
          }}
        />
        <div className="mem-more relative">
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
                  {m}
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
        ) : (
          data && (
            <>
              {!query && (
                <aside className={sheet ? 'is-open' : ''}>
                  {tab === 0 ? (
                    <>
                      {rail('pending', '待确认', pending)}
                      {rail('user', '我')}
                      <h3>团队</h3>
                      {data.teams.map((x) =>
                        rail(
                          x.value,
                          x.label,
                          data.rows.filter((r) => r.owner === x.value && r.origin !== 'profile').length,
                        ),
                      )}
                      <h3>其他 AI</h3>
                      {rail('archive', '导入记录', data.candidates.length)}
                      <button onClick={() => dialog('import')}>＋ 导入</button>
                    </>
                  ) : (
                    Object.entries(sources).map(([id, label]) => rail(id, label))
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
                          <h2>其他 AI</h2>
                          {data.privacy.locked && (
                            <button onClick={() => dialog('保险箱')}>解锁保险箱后搜索原文</button>
                          )}
                          <input
                            type="search"
                            disabled={data.privacy.locked}
                            placeholder="搜索原文"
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
                            <h2>
                              <Avatar id={owner.slice(5)} />
                              {team?.label}
                            </h2>
                            <button onClick={() => side('ai')}>AI 视角</button>
                            <button onClick={() => dialog('new')}>新建记忆</button>
                          </div>
                          <div className="mem-pills">
                            {['全部', '长期', '专题', '项目结论'].map((c) => (
                              <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)}>
                                {c}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      {owner !== 'archive' &&
                        ['长期', '专题', '项目结论'].map((c) => {
                          const items = rows.filter(
                            (r) =>
                              r.category !== 'journal' &&
                              (r.category === 'long_term'
                                ? '长期'
                                : r.category === 'topic'
                                  ? '专题'
                                  : '项目结论') === c,
                          );
                          return (
                            items.length > 0 &&
                            (owner === 'user' || category === '全部' || category === c) && (
                              <section key={c}>
                                <h2>{c === '长期' ? '长期记忆' : c}</h2>
                                {items.map(entry)}
                              </section>
                            )
                          );
                        })}
                      {!!journals.length && (
                        <details>
                          <summary>日志 · 只读</summary>
                          {journals.map(entry)}
                        </details>
                      )}
                    </>
                  )}
                </div>
              </main>
              {drawer && (
                <>
                  <button aria-label="关闭遮罩" className="scrim" onClick={escape} />
                  <div className="drawer">
                    <button
                      className="float-right"
                      aria-label="关闭"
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
                        <Grants data={data} source={source} run={run} />
                        <Panel tab="privacy" source={source} onUpdated={refresh} />
                      </>
                    ) : drawer === 'excerpt' ? (
                      <p>{excerpt}</p>
                    ) : (
                      detail && (
                        <>
                          <h2>{detail.title}</h2>
                          <small>
                            {detail.path} · {detail.teamName || detail.owner}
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
                            <button onClick={() => merge(detail)}>对照合并</button>
                          ) : detail.category === 'journal' ||
                            detail.origin === 'profile' ||
                            detail.state === 'pending' ? (
                            <small>只读</small>
                          ) : (
                            <>
                              {detail.locked && <small>已锁定 · 整轮撤销时保留</small>}
                              {isFeed(detail) ? (
                                <FeedActions row={detail} run={run} />
                              ) : (
                                <>
                                  <button onClick={() => dialog('edit')}>编辑</button>
                                  <button
                                    onClick={() =>
                                      void run(() =>
                                        center('lock', {
                                          id: detail.id,
                                          revision: detail.revision,
                                          locked: !detail.locked,
                                        }),
                                      )
                                    }
                                  >
                                    {detail.locked ? '解锁' : '锁定'}
                                  </button>
                                </>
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
                                    忘掉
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
          )
        )}
      </div>
      {modal && (
        <div className="mem-overlay">
          <div role="dialog" aria-modal="true" className="mem-dialog">
            <button autoFocus className="float-right" aria-label="关闭" onClick={escape}>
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
                  item={detail}
                  run={run}
                  teams={data?.teams ?? []}
                />
              ) : modal === 'forget' && detail && impact ? (
                <>
                  <p>
                    {impact.invalidatedCount} 条依据此内容的记忆会一并失效，保留 {impact.lockedRetainedCount}{' '}
                    条锁定项
                  </p>
                  <button
                    onClick={() =>
                      void run(() =>
                        center('forget', {
                          id: detail.id,
                          revision: detail.revision,
                        }),
                      )
                    }
                  >
                    确认忘掉
                  </button>
                </>
              ) : (
                <>
                  <h2>{modal}</h2>
                  {modal === '最近变更' &&
                    data?.catalog
                      .filter((c) => c.state === 'archived' && c.restorable)
                      .map((c) => (
                        <article key={c.id}>
                          {c.title}
                          <button onClick={() => void run(() => memoryCurator.restore(c.id))}>恢复</button>
                        </article>
                      ))}
                  {modal === '导出' ? (
                    ['Markdown', '提示词块', 'JSON'].map((f) => (
                      <button key={f} onClick={() => data && exportRows(data, f)}>
                        {f}
                      </button>
                    ))
                  ) : (
                    <Panel
                      policy={modal === '自动整理'}
                      tab={modal === '保险箱' ? 'privacy' : 'activity'}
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
