import { display, Reading, parseDisplay, visible } from './memoryDisplay';
import { Me, TeamReading } from './MemoryProfile';
import { memoryCurator } from './memoryCurator';
import { useConfigDataOptional } from '@/config/useConfigData';
import { isProjectActiveForUser } from '../../../shared/config-types';
import { useEffect, useState, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { KNOWLEDGE_ERROR_CODES } from '../../../shared/knowledge';
import { copyPlainText } from '@/utils/clipboard';
import { getMailSettings, type MailSettingsState } from '@/config/services/mailAccountService';
import {
  CloseIcon,
  CopyIcon,
  EditIcon,
  LockIcon,
  LockOpenIcon,
  MoreIcon,
  SearchIcon,
  TrashIcon,
} from '@/components/icons';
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
  type CollectedMailItem,
  type Data,
  type EvidenceStatus,
  type ExternalArchiveConversation,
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
  SearchResults,
} from './MemoryViews';
import { CollectedMailDetailDrawerBody } from './MemoryMailView';
import { OfficialSourcesSection, WatchedFoldersSection } from './MemorySourcesSection';
import { EntryReviewScheduleCard, EvidenceReviewSection } from './MemoryEvidenceReview';
import {
  ExternalArchiveDetailDrawerBody,
  ExternalArchiveView,
  MemoryExportModal,
} from './MemoryExternalArchive';
import { ImportWizard, Merge, Review, conflicts, queue } from './MemoryReview';
import './memory.css';

const tabs = ['agent', 'bases', 'plugins'];
const menus = ['recent', 'vault', 'auto', 'export'];

function evidenceBadgeMeta(
  status: EvidenceStatus | undefined,
  t: (k: string) => string,
): { label: string; className: string } | null {
  if (!status || status === 'ok') return null;
  if (status === 'source_removed') {
    return { label: t('memory.ui.evidenceSourceRemoved'), className: 'chip-tag err' };
  }
  if (status === 'original_missing') {
    return { label: t('memory.ui.evidenceOriginalMissing'), className: 'chip-tag warn' };
  }
  return { label: t('memory.ui.evidenceChanged'), className: 'chip-tag warn' };
}

export default function MemoryWorkspace({ isActive = true }: { isActive?: boolean }) {
  const { t } = useTranslation('launcher');
  const [tab, setTab] = useState(0);
  const [owner, select] = useState('all');
  const [source, choose] = useState('all');
  const [filter, setFilter] = useState('all');
  const [category, setCategory] = useState('all');
  const [snapshot, set] = useState<Data | undefined>(() => getCachedMemory());
  const config = useConfigDataOptional();
  const data = snapshot && { ...snapshot, teams: [...snapshot.teams] };
  if (data && config) {
    const teams = new Map(data.teams.map((item) => [item.value, item]));
    for (const project of config.projects.filter(isProjectActiveForUser)) {
      const agent = config.config.agents?.find((a) => a.id === project.agentId);
      const value = 'team:' + project.id;
      if (agent) teams.set(value, { value, label: agent.name });
    }
    data.teams = [...teams.values()];
  }
  const [kb, setKb] = useState<string | null>(null);
  const [archiveDetail, setArchiveDetail] = useState<ExternalArchiveConversation | null>(null);
  const [collectedMailDetail, setCollectedMailDetail] = useState<CollectedMailItem | null>(null);
  const [exportArchiveIds, setExportArchiveIds] = useState<string[]>([]);
  const [widenScopeRetry, setWidenScopeRetry] = useState<(() => Promise<unknown>) | null>(null);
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
  const [mailState, setMailState] = useState<MailSettingsState>();
  const [mailFailed, setMailFailed] = useState(false);
  const mailLoadedRef = useRef(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const trailing = useRef(false);
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const root = useRef<HTMLDivElement>(null);
  const targets = useRef(new Map<string, HTMLElement>());
  const [copyProfile, setCopyProfile] = useState<Profile>();
  const [limit, setLimit] = useState(24);
  const [writing, setWriting] = useState(false);
  const dirty = useRef(false);
  const markDirty = useCallback((v: boolean) => {
    dirty.current = v;
  }, []);
  const [discard, setDiscard] = useState<() => void>();
  const guard = useCallback((next: () => void) => {
    if (!dirty.current) {
      next();
      return;
    }
    setDiscard(() => () => {
      dirty.current = false;
      setDiscard(undefined);
      next();
    });
  }, []);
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
    setWriting(false);
    focus(r);
    side('detail');
  }
  function merge(item: Row | Profile) {
    compare(item);
    dialog('merge');
  }
  function reset() {
    dirty.current = false;
    setWriting(false);
    setDiscard(undefined);
    setCopyProfile(undefined);
    focus(undefined);
    setArchiveDetail(null);
    setCollectedMailDetail(null);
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
      const detailPayload = (event as CustomEvent<{ locked?: boolean }>).detail;
      if (detailPayload?.locked) {
        generation.current += 1;
        inFlight.current = false;
        trailing.current = false;
        clearMemoryCache();
        set((prev) => (prev ? { ...prev, privacy: { ...prev.privacy, locked: true } } : undefined));
      }
    };
    window.addEventListener('memory-vault-changed', onVaultChanged);
    return () => window.removeEventListener('memory-vault-changed', onVaultChanged);
  }, []);

  const activated = useRef(false);
  useEffect(() => {
    if (!isActive) {
      activated.current = false;
      trailing.current = false;
      return;
    }
    function jump() {
      const id = takeTarget();
      guard(() => {
        reset();
        select(id ? 'team:' + id : 'all');
        setCategory('all');
        setFilter('all');
        setLimit(24);
        setTab(0);
        search(['', '', '']);
      });
    }
    const token = generation;
    // Strict Mode replays effects after the one-shot target has already been consumed.
    if (!activated.current) jump();
    activated.current = true;
    void refresh();
    window.addEventListener('open-team-memory', jump);
    return () => {
      token.current++;
      inFlight.current = false;
      trailing.current = false;
      window.removeEventListener('open-team-memory', jump);
    };
  }, [refresh, isActive, guard]);

  useEffect(() => {
    if (tab !== 2 || mailLoadedRef.current) return;
    let active = true;
    mailLoadedRef.current = true;
    void getMailSettings().then(
      (s) => {
        if (active) {
          setMailState(s);
          setMailFailed(false);
        }
      },
      () => {
        if (active) setMailFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [tab]);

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

  const importDestinationRef = useRef<'pending' | 'archive'>('pending');
  const run: Run = async (task) => {
    if (busy) return;
    wait(true);
    try {
      const currentModal = modal;
      await task();
      if (writing) restore('drawer');
      else if (currentModal) restore('modal');
      else if (editing) restore('editing');
      else if (drawer) restore('drawer');
      if (currentModal === 'import') {
        if (importDestinationRef.current === 'archive') {
          select('archive');
        } else {
          select('pending');
          setFilter('external');
        }
        importDestinationRef.current = 'pending';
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

  function requestWidenScope(retry: () => Promise<unknown>) {
    setWidenScopeRetry(() => retry);
  }

  function escape() {
    if (discard) {
      setDiscard(undefined);
      requestAnimationFrame(() =>
        root.current
          ?.querySelector<HTMLTextAreaElement>(
            'textarea[autofocus], .entry-editor textarea, .prof-card.editing textarea',
          )
          ?.focus(),
      );
      return;
    }
    if (widenScopeRetry) {
      setWidenScopeRetry(null);
      return;
    }
    const options = root.current?.querySelector<HTMLDetailsElement>('.d-ft details[open]');
    if (!modal && options) {
      options.open = false;
      options.querySelector('summary')?.focus();
      return;
    }
    guard(() => {
      if (writing && !modal) {
        setWriting(false);
        restore('editing');
        return;
      }
      closeLayer();
    });
  }
  function closeLayer() {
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
  const allActiveRows = Array.from(
    new Map(
      (data?.rows ?? [])
        .filter((r) => r.origin !== 'profile' && r.state !== 'pending' && !isFeed(r))
        .map((r) => [r.id, r]),
    ).values(),
  );
  const effectiveMemoryRows = allActiveRows.filter((r) => r.category !== 'journal');
  const rows = owner === 'all' ? allActiveRows : allActiveRows.filter((r) => r.owner === owner);
  function categoryKey(r: Row) {
    return r.category === 'long_term' ? 'long' : r.category === 'topic' ? 'topics' : 'conclusions';
  }
  const filtered = rows.filter(
    (r) =>
      r.category !== 'journal' && (category === 'all' || owner === 'user' || categoryKey(r) === category),
  );
  const journals = rows.filter((r) => r.category === 'journal');
  const meta = data?.catalog.find((c) => c.id === detail?.id);

  function categoryLabel(r: Row) {
    if (r.category === 'long_term') return t('memory.ui.long');
    if (r.category === 'topic') return t('memory.ui.topics');
    if (r.category === 'journal') return t('memory.ui.journals');
    if (r.feed && sources[r.feed]) return t('memory.ui.' + sources[r.feed]);
    return t('memory.ui.conclusions');
  }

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
    if (groups.size === 0) {
      return (
        <div className="mcard empty-card compact">
          <p className="empty-title">{t('memory.ui.noFeedItems')}</p>
          <p className="empty-sub">{t('memory.ui.noFeedItemsHint')}</p>
        </div>
      );
    }
    return Array.from(groups, ([day, items]) => (
      <section className="sec-block" key={day}>
        <div className="sec-hd">
          <h3>
            {day} <span className="cnt">{items.length}</span>
          </h3>
        </div>
        <div className="card-stack">{items.map(feedCard)}</div>
      </section>
    ));
  }

  const pending = data ? queue(data).length + conflicts(data).length : 0;

  function feedCard(r: Row) {
    const isSelected = drawer === 'detail' && detail?.id === r.id;
    const sourceText =
      (r.path && visible(parseDisplay(r.path, t))) ||
      (r.feed && sources[r.feed] ? t('memory.ui.' + sources[r.feed]) : t('memory.ui.catalog'));
    return (
      <article className={`mcard interactive item-card${isSelected ? ' is-selected' : ''}`} key={r.id}>
        <div className="item-card-hd">
          <span className="chip-tag">{categoryLabel(r)}</span>
          <button type="button" className="item-card-title stretch ell" onClick={() => inspect(r)}>
            {display(r, t).title}
          </button>
          {r.locked && (
            <span className="chip-tag ro" aria-label={t('memory.ui.locked')}>
              <LockIcon className="h-3 w-3" />
            </span>
          )}
        </div>
        <p className="mem-card-desc clamp2">{display(r, t).summary}</p>
        <div className="item-card-ft">
          <span className="mem-card-src">{sourceText}</span>
        </div>
      </article>
    );
  }

  async function requestForget(targetRow: Row, triggerEl: HTMLElement) {
    try {
      const result = await center<{
        invalidatedCount: number;
        lockedRetainedCount: number;
      }>('forget_impact', { id: targetRow.id });
      if (!root.current?.contains(triggerEl) || triggerEl.dataset.id !== targetRow.id) return;
      focus(targetRow);
      counts(result);
      dialog('forget');
    } catch {
      fail(true);
    }
  }

  function memoryCard(r: Row) {
    const isSelected = drawer === 'detail' && detail?.id === r.id;
    const rowMeta = data?.catalog.find((c) => c.id === r.id);
    const isReadonlyRow =
      r.category === 'journal' || r.origin === 'profile' || r.state === 'pending' || r.state === 'conflict';
    const canEdit = !isReadonlyRow && !isFeed(r) && (r.origin === 'team_file' || !!rowMeta?.editable);
    const canRemove = !isReadonlyRow && (r.origin === 'team_file' || !!rowMeta?.removable);
    const ownerLabel =
      data?.teams.find((x) => x.value === r.owner)?.label ??
      (r.owner === 'user' ? t('memory.ui.me') : r.teamName);
    const lockLabel = r.locked ? t('memory.ui.unlock') : t('memory.ui.lock');
    const evBadge = evidenceBadgeMeta(r.evidenceStatus, t);
    const { title, summary } = display(r, t);
    return (
      <article className={'mcard interactive mem-card' + (isSelected ? ' is-selected' : '')} key={r.id}>
        <div className="x-top">
          <button
            type="button"
            className="mem-card-title-btn"
            onClick={(e) => {
              e.currentTarget.focus();
              inspect(r);
            }}
          >
            <span className="clamp2">{title}</span>
          </button>
          {r.teamName && r.teamName !== ownerLabel && (
            <span className="chip-tag ell">{t('memory.ui.rowFrom', { name: r.teamName })}</span>
          )}
          {r.locked && (
            <span role="img" className="x-lock" aria-label={t('memory.ui.locked')}>
              <LockIcon className="h-3.5 w-3.5" />
            </span>
          )}
        </div>
        <p className="mem-card-desc x-sum">{summary}</p>
        {evBadge && <span className={evBadge.className}>{evBadge.label}</span>}
        <div className="mem-card-foot">
          <span className="x-team">
            <Avatar id={r.owner?.slice(5)} size={16} />
            <span className="ell">{ownerLabel ?? t('memory.ui.library')}</span>
          </span>
          <span className="x-dot">{categoryLabel(r)}</span>
          {!!rowMeta?.at && <time className="x-dot">{new Date(rowMeta.at).toLocaleDateString()}</time>}
          <div className="card-hover-acts x-acts">
            {canEdit && (
              <>
                <button
                  type="button"
                  className="ib xs"
                  aria-label={`${t('memory.ui.edit')} ${title}`}
                  title={t('memory.ui.edit')}
                  onClick={(e) => {
                    e.stopPropagation();
                    focus(r);
                    dialog('edit');
                  }}
                >
                  <EditIcon className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="ib xs"
                  aria-label={`${lockLabel} ${title}`}
                  title={lockLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    void run(() =>
                      center('lock', {
                        id: r.id,
                        revision: rowMeta?.revision ?? r.revision,
                        locked: !r.locked,
                      }),
                    );
                  }}
                >
                  {r.locked ? <LockOpenIcon className="h-3.5 w-3.5" /> : <LockIcon className="h-3.5 w-3.5" />}
                </button>
              </>
            )}
            <button
              type="button"
              className="ib xs"
              aria-label={`${t('memory.ui.copyContent')} ${title}`}
              title={t('memory.ui.copyContent')}
              onClick={(e) => {
                e.stopPropagation();
                void copyPlainText(r.text);
              }}
            >
              <CopyIcon className="h-3.5 w-3.5" />
            </button>
            {canRemove && (
              <button
                type="button"
                className="ib xs dan"
                data-id={r.id}
                aria-label={`${t('memory.ui.forget')} ${title}`}
                title={t('memory.ui.forget')}
                onClick={(e) => {
                  e.stopPropagation();
                  void requestForget(r, e.currentTarget);
                }}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </article>
    );
  }

  const rail = (id: string, label: string, count?: number) => (
    <button
      key={id}
      className="sub-item"
      aria-pressed={(tab === 0 ? owner : source) === id}
      onClick={() => {
        reset();
        if (tab === 0) {
          select(id);
          setLimit(24);
          setCategory('all');
        } else choose(id);
      }}
    >
      {id.startsWith('team:') && <Avatar id={id.slice(5)} />}
      <span className="truncate">{label}</span>
      {count !== undefined && (
        <small className={id === 'pending' && count ? 'mem-badge badge-warm' : 'sub-cnt'}>{count}</small>
      )}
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

  const detailOwnerLabel =
    detail &&
    (data?.teams.find((x) => x.value === detail.owner)?.label ||
      detail.teamName ||
      (detail.owner === 'user' ? t('memory.ui.me') : t('memory.ui.library')));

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
        const target = (e.target as Element).closest<HTMLElement>('button,summary');
        if (
          dirty.current &&
          target &&
          !target.closest('.discard-dialog,[data-save],.prof-card.editing,.entry-editor')
        ) {
          e.preventDefault();
          e.stopPropagation();
          guard(() => {
            setWriting(false);
            edit('');
            target.click();
          });
          return;
        }
        if (menu && !(e.target as Element).closest('.mem-more')) toggle(false);
      }}
    >
      <header className="mem-head" inert={!!modal || busy || !!discard}>
        <button
          type="button"
          className="ib sm mem-menu-btn"
          aria-label={t('memory.ui.options')}
          onClick={() => expand(!sheet)}
        >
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
        <div className="sp flex-1" />
        {data?.privacy.locked && (
          <button className="mem-lock vault-pill" onClick={() => dialog('vault')}>
            <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('memory.ui.vaultLocked')}
          </button>
        )}
        <div className="srch">
          <SearchIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <input
            type="search"
            aria-label={t('memory.ui.search')}
            placeholder={t('memory.ui.search')}
            value={query}
            onChange={(e) => {
              const value = e.target.value;
              guard(() => {
                reset();
                update(value);
              });
            }}
          />
        </div>
        <div ref={more} className="mem-more relative">
          <button
            className="ib"
            aria-expanded={menu}
            aria-label={t('memory.ui.options')}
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
      <div className="mem-cols" inert={!!modal || busy || !!discard}>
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
              <aside className={`sub-nav${sheet ? ' is-open' : ''}`}>
                {tab === 0 ? (
                  <>
                    {rail('all', t('memory.ui.all'), effectiveMemoryRows.length)}
                    {rail('pending', t('memory.ui.pending'), pending)}
                    {rail('user', t('memory.ui.me'))}
                    <div className="sub-sep" />
                    {data.teams.map((x) =>
                      rail(x.value, x.label, effectiveMemoryRows.filter((r) => r.owner === x.value).length),
                    )}
                    <div className="sub-sep" />
                    {rail('archive', t('memory.ui.others'), data.archiveSummary.totalConversations)}
                    <button className="sub-item act-link" onClick={() => dialog('import')}>
                      {t('memory.ui.import')}
                    </button>
                  </>
                ) : (
                  Object.entries(sources).map(([id, label]) => rail(id, t('memory.ui.' + label)))
                )}
              </aside>
            )}
            <main className="mem-main">
              <div className="mem-scroll">
                <div className="mem-wrap mem-reader">
                  {query ? (
                    <SearchResults key={tab + query} data={data} tab={tab} query={query} inspect={inspect} />
                  ) : tab === 2 ? (
                    <>
                      <FeedHeader
                        source={source}
                        data={data}
                        mailState={mailState}
                        settings={() => side('settings')}
                        run={run}
                        onSelectSource={(next) => {
                          reset();
                          choose(next);
                        }}
                      />
                      {source === 'mail' ? (
                        <MailView
                          mailState={mailState}
                          mailFailed={mailFailed}
                          data={data}
                          selectedCollectedId={
                            drawer === 'collectedMail' ? collectedMailDetail?.collectedId : undefined
                          }
                          onInspectCollected={(item) => {
                            setCollectedMailDetail(item);
                            side('collectedMail');
                          }}
                          onUnlockVault={() => dialog('vault')}
                          onChanged={refresh}
                        />
                      ) : (
                        <>
                          {source === 'all' && (
                            <>
                              <OfficialSourcesSection
                                data={data}
                                onSelectSource={(next) => {
                                  reset();
                                  choose(next);
                                }}
                                onChanged={refresh}
                              />
                              <WatchedFoldersSection data={data} onChanged={refresh} />
                            </>
                          )}
                          {feedRows(data)}
                        </>
                      )}
                    </>
                  ) : owner === 'pending' ? (
                    <Review
                      data={data}
                      run={run}
                      filter={filter}
                      setFilter={setFilter}
                      merge={merge}
                      onWidenScope={requestWidenScope}
                      inspect={(text) => {
                        view(text);
                        side('excerpt');
                      }}
                    />
                  ) : (
                    <>
                      {owner === 'user' ? (
                        <Me
                          dirty={markDirty}
                          retry={refresh}
                          merge={merge}
                          inspect={(p) => {
                            setCopyProfile(p);
                            side('profile');
                          }}
                          data={data}
                          run={run}
                          editing={editing}
                          edit={(key) => {
                            guard(() => {
                              remember('editing');
                              edit(key);
                            });
                          }}
                        />
                      ) : owner === 'archive' ? (
                        <ExternalArchiveView
                          data={data}
                          selectedArchiveId={drawer === 'archive' ? archiveDetail?.archiveId : undefined}
                          onInspectArchive={(conv) => {
                            setArchiveDetail(conv);
                            side('archive');
                          }}
                          onUnlockVault={() => dialog('vault')}
                          onOpenExport={(ids) => {
                            setExportArchiveIds(ids);
                            dialog('export');
                          }}
                          onExtracted={refresh}
                          onDeleted={refresh}
                        />
                      ) : owner === 'all' ? (
                        <div className="mcard toolbar-card">
                          <h2>{t('memory.ui.all')}</h2>
                          <span className="chip-tag ro num">{effectiveMemoryRows.length}</span>
                          <div className="sp" />
                          <div className="pills mem-pills">
                            {['all', 'long', 'topics', 'conclusions'].map((c) => (
                              <button
                                className="pill"
                                key={c}
                                aria-pressed={category === c}
                                onClick={() => {
                                  setCategory(c);
                                  setLimit(24);
                                }}
                              >
                                {t('memory.ui.' + c)}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="mcard toolbar-card">
                          <h2 className="mem-team-heading">
                            <Avatar id={owner.slice(5)} />
                            {team?.label}
                          </h2>
                          <button className="btn sm mem-secondary" onClick={() => side('ai')}>
                            {t('memory.ui.ai')}
                          </button>
                          <button className="btn sm pri mem-primary" onClick={() => dialog('new')}>
                            {t('memory.ui.new')}
                          </button>
                          <div className="toolbar-divider" />
                          <div className="pills mem-pills">
                            {['all', 'long', 'topics', 'conclusions'].map((c) => (
                              <button
                                className="pill"
                                key={c}
                                aria-pressed={category === c}
                                onClick={() => {
                                  setCategory(c);
                                  setLimit(24);
                                }}
                              >
                                {t('memory.ui.' + c)}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      {(owner === 'all' || owner.startsWith('team:')) && (
                        <EvidenceReviewSection
                          data={data}
                          scopeOwner={owner}
                          onEditItem={(id) => {
                            const target = data.rows.find((r) => r.id === id);
                            if (target) {
                              focus(target);
                              dialog('edit');
                            }
                          }}
                          onForgetItem={(id, triggerEl) => {
                            const target = data.rows.find((r) => r.id === id);
                            if (target) {
                              void requestForget(target, triggerEl);
                            }
                          }}
                          onChanged={refresh}
                        />
                      )}
                      {owner !== 'archive' &&
                        ['long', 'topics', 'conclusions'].map((c) => {
                          const items = filtered.filter((r) => categoryKey(r) === c);
                          return (
                            items.length > 0 &&
                            (owner === 'user' || category === 'all' || category === c) && (
                              <section className="sec-block" key={c}>
                                <div className="sec-hd">
                                  <h3>
                                    {c === 'long' ? t('memory.ui.longTitle') : t('memory.ui.' + c)}{' '}
                                    <span className="cnt">{items.length}</span>
                                  </h3>
                                  <div className="flex-1" />
                                  {category === 'all' && owner !== 'user' && items.length > 6 && (
                                    <button
                                      className="x-link"
                                      onClick={() => {
                                        setCategory(c);
                                        setLimit(24);
                                      }}
                                    >
                                      {t('memory.ui.showCategory')}
                                    </button>
                                  )}
                                </div>
                                <div className="mem-card-grid">
                                  {items
                                    .slice(
                                      0,
                                      owner === 'user' ? items.length : category === 'all' ? 6 : limit,
                                    )
                                    .map(memoryCard)}
                                </div>
                              </section>
                            )
                          );
                        })}
                      {owner !== 'archive' &&
                        owner !== 'user' &&
                        category !== 'all' &&
                        filtered.length > limit && (
                          <button className="btn" onClick={() => setLimit(limit + 24)}>
                            {t('memory.ui.moreRows')}
                          </button>
                        )}
                      {!!journals.length && (
                        <details className="sec-block">
                          <summary className="fold-btn">
                            {t('memory.ui.journals')} <span className="cnt">{journals.length}</span>
                          </summary>
                          <div className="mem-card-grid mt-2">{journals.map(memoryCard)}</div>
                        </details>
                      )}
                    </>
                  )}
                </div>
              </div>
            </main>
            {drawer && (
              <>
                <button aria-label={t('memory.ui.scrim')} className="scrim" onClick={escape} />
                <div className="drawer in" role="region" aria-label={t('memory.ui.contentCard')}>
                  <div className="d-hd">
                    <div className="d-top">
                      {drawer === 'detail' && detail && (
                        <span className="chip-tag">{categoryLabel(detail)}</span>
                      )}
                      {drawer === 'detail' && detail?.locked && (
                        <span className="chip-tag ro">{t('memory.ui.locked')}</span>
                      )}
                      <div className="flex-1" />
                      <button
                        autoFocus
                        className="ib sm"
                        aria-label={t('memory.ui.close')}
                        onClick={() => {
                          guard(() => {
                            setWriting(false);
                            show('');
                            restore('drawer');
                          });
                        }}
                      >
                        <CloseIcon className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                    <h3>
                      {drawer === 'ai'
                        ? t('memory.ui.ai')
                        : drawer === 'settings'
                          ? t('memory.ui.settings')
                          : drawer === 'excerpt'
                            ? t('memory.ui.view')
                            : drawer === 'archive'
                              ? archiveDetail?.title
                              : drawer === 'collectedMail'
                                ? collectedMailDetail?.subject
                                : drawer === 'profile'
                                  ? copyProfile?.teamName
                                  : detail
                                    ? display(detail, t).title
                                    : null}
                    </h3>
                  </div>

                  <div className={writing ? 'entry-editor drawer-editor' : 'd-bd'}>
                    {drawer === 'profile' && copyProfile ? (
                      <TeamReading item={copyProfile} />
                    ) : writing && detail ? (
                      <EditEntry
                        key={detail.id}
                        drawer
                        dirty={markDirty}
                        cancel={escape}
                        canChangeScope={!!meta?.editable}
                        item={detail}
                        teams={data.teams}
                        run={run}
                      />
                    ) : drawer === 'ai' ? (
                      <AiView id={owner.slice(5)} />
                    ) : drawer === 'settings' ? (
                      <>
                        <Grants data={data} source={source} run={runGrant} />
                        {!data.sourceSettings.some((s) => s.id === source) && (
                          <div className="d-card">
                            <Panel tab="privacy" source={source} onUpdated={refresh} />
                          </div>
                        )}
                      </>
                    ) : drawer === 'excerpt' ? (
                      <div className="d-card">
                        <Reading tree={parseDisplay(excerpt, t)} />
                      </div>
                    ) : drawer === 'archive' && archiveDetail ? (
                      <ExternalArchiveDetailDrawerBody
                        archiveId={archiveDetail.archiveId}
                        locked={data.privacy.locked}
                        onUnlockVault={() => dialog('vault')}
                      />
                    ) : drawer === 'collectedMail' && collectedMailDetail ? (
                      <CollectedMailDetailDrawerBody
                        item={collectedMailDetail}
                        locked={data.privacy.locked}
                        teams={data.teams}
                        onUnlockVault={() => dialog('vault')}
                        onWidenScope={requestWidenScope}
                        onUncollected={() => {
                          setCollectedMailDetail(null);
                          show('');
                        }}
                        onChanged={refresh}
                      />
                    ) : (
                      detail && (
                        <>
                          <div className="d-card">
                            <div className="d-card-hd">
                              <span>{t('memory.ui.contentCard')}</span>
                              {(() => {
                                const badge = evidenceBadgeMeta(detail.evidenceStatus, t);
                                return badge ? <span className={badge.className}>{badge.label}</span> : null;
                              })()}
                            </div>
                            <Reading tree={display(detail, t).tree} />
                            {meta?.kb && meta.revision && !data.privacy.locked && (
                              <Original
                                key={meta.id + meta.revision}
                                id={meta.id}
                                kb={meta.kb}
                                revision={meta.revision}
                              />
                            )}
                          </div>

                          {detail.evidenceRefs && detail.evidenceRefs.length > 0 && (
                            <div className="d-card">
                              <div className="d-card-hd">
                                <span>{t('memory.evidence')}</span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {detail.evidenceRefs.map((ref) => (
                                  <code className="chip-tag ro" key={ref}>
                                    {ref}
                                  </code>
                                ))}
                              </div>
                            </div>
                          )}

                          {isFeed(detail) && (
                            <div className="d-card">
                              <div className="d-card-hd">
                                <span>{t('memory.visibility')}</span>
                              </div>
                              <article className="mem-grant set-row">
                                <span>{t('memory.ui.private')}</span>
                                <button
                                  type="button"
                                  className="settings-switch"
                                  role="switch"
                                  aria-label={t('memory.ui.private')}
                                  aria-checked={Boolean(detail.selfOnly)}
                                  onClick={() =>
                                    void runGrant(async () => {
                                      const nextSelfOnly = !detail.selfOnly;
                                      await center('source_item_set_visibility', {
                                        id: detail.id,
                                        visibility: nextSelfOnly ? 'self_only' : 'follow_source',
                                      });
                                      focus((prev) =>
                                        prev && prev.id === detail.id
                                          ? { ...prev, selfOnly: nextSelfOnly }
                                          : prev,
                                      );
                                    })
                                  }
                                >
                                  <span />
                                </button>
                              </article>
                            </div>
                          )}

                          <div className="d-card">
                            <div className="d-card-hd">
                              <span>{t('memory.ui.metaCard')}</span>
                            </div>
                            <dl className="d-kv">
                              <dt>{t('memory.ui.owner')}</dt>
                              <dd>{detailOwnerLabel}</dd>
                              <dt>{t('memory.ui.sourceLabel')}</dt>
                              <dd>{detail.teamName || detailOwnerLabel}</dd>
                              <dt>{t('memory.ui.rowType')}</dt>
                              <dd>{categoryLabel(detail)}</dd>
                              <dt>{t('memory.ui.rowUpdate')}</dt>
                              <dd>{meta?.at ? new Date(meta.at).toLocaleString() : '—'}</dd>
                              <dt>{t('memory.ui.lockStatus')}</dt>
                              <dd>{detail.locked ? t('memory.ui.retain') : t('memory.ui.unlockedStatus')}</dd>
                            </dl>
                          </div>

                          {!isFeed(detail) &&
                            detail.origin !== 'profile' &&
                            detail.category !== 'journal' &&
                            detail.state !== 'pending' && (
                              <EntryReviewScheduleCard entryId={detail.id} onChanged={refresh} />
                            )}

                          {(detail.category === 'journal' ||
                            detail.origin === 'profile' ||
                            detail.state === 'pending' ||
                            detail.revision) && (
                            <div className="d-card">
                              <div className="d-card-hd">
                                <span>{t('memory.ui.historyCard')}</span>
                              </div>
                              <ul className="d-hist">
                                {detail.revision && (
                                  <li>
                                    <span className="ht">rev</span>
                                    <span className="mem-card-src">{detail.revision}</span>
                                  </li>
                                )}
                                {(detail.category === 'journal' ||
                                  detail.origin === 'profile' ||
                                  detail.state === 'pending') && (
                                  <li>
                                    <span>{t('memory.ui.readonly')}</span>
                                  </li>
                                )}
                              </ul>
                            </div>
                          )}
                        </>
                      )
                    )}
                  </div>

                  {!writing && drawer === 'detail' && detail && (
                    <div className="d-ft">
                      {detail.state === 'conflict' ? (
                        <button className="btn pri" onClick={() => merge(detail)}>
                          {t('memory.ui.compare')}
                        </button>
                      ) : detail.category === 'journal' ||
                        detail.origin === 'profile' ||
                        detail.state === 'pending' ? (
                        <small className="mut">{t('memory.ui.readonly')}</small>
                      ) : (
                        <>
                          {isFeed(detail) ? (
                            <FeedActions row={detail} run={run} onWidenScope={requestWidenScope} />
                          ) : (
                            (detail.origin === 'team_file' || meta?.editable) && (
                              <>
                                <button
                                  className="btn pri"
                                  onClick={() => {
                                    remember('editing');
                                    setWriting(true);
                                  }}
                                >
                                  {t('memory.ui.edit')}
                                </button>
                                <button
                                  className="btn"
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
                            <details className="relative">
                              <summary className="ib sm" aria-label={t('memory.ui.options')}>
                                <MoreIcon className="h-4 w-4" aria-hidden="true" />
                                <span className="sr-only">⋯</span>
                              </summary>
                              <div className="mem-menu mem-menu-up">
                                <button
                                  className="dan"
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
                              </div>
                            </details>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </>
        ) : !error ? (
          <>
            {!query && (
              <aside className="sub-nav mem-skeleton-rail" aria-hidden="true">
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item mem-skel-short" />
                <div className="mem-skel mem-skel-section" />
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item" />
                <div className="mem-skel mem-skel-item mem-skel-short" />
              </aside>
            )}
            <main className="mem-main" data-testid="memory-skeleton" aria-busy="true">
              <div className="mem-scroll">
                <div className="mem-wrap mem-reader mem-skeleton-body" aria-hidden="true">
                  <div className="mcard toolbar-card">
                    <div className="mem-skel mem-skel-title" />
                  </div>
                  <div className="mem-card-grid">
                    <div className="mcard mem-skel-card">
                      <div className="mem-skel mem-skel-line-lg" />
                      <div className="mem-skel mem-skel-line" />
                      <div className="mem-skel mem-skel-line-sm" />
                    </div>
                    <div className="mcard mem-skel-card">
                      <div className="mem-skel mem-skel-line-lg" />
                      <div className="mem-skel mem-skel-line" />
                      <div className="mem-skel mem-skel-line-sm" />
                    </div>
                    <div className="mcard mem-skel-card">
                      <div className="mem-skel mem-skel-line-lg" />
                      <div className="mem-skel mem-skel-line" />
                      <div className="mem-skel mem-skel-line-sm" />
                    </div>
                  </div>
                </div>
              </div>
            </main>
          </>
        ) : null}
      </div>
      {discard && (
        <div className="mem-overlay discard-dialog" role="alertdialog" aria-modal="true">
          <div className="mem-dialog">
            <h2>{t('memory.ui.unsavedEdit')}</h2>
            <div className="flex justify-end gap-2">
              <button autoFocus className="btn" onClick={escape}>
                {t('memory.ui.cancel')}
              </button>
              <button className="btn pri" onClick={discard}>
                {t('memory.ui.discardEdit')}
              </button>
            </div>
          </div>
        </div>
      )}
      {modal && (
        <div className="mem-overlay" inert={!!discard}>
          <div role="dialog" aria-modal="true" className="mem-dialog">
            <button
              autoFocus
              className="ib sm float-right"
              aria-label={t('memory.ui.close')}
              onClick={escape}
            >
              ×
            </button>
            {alert}
            <fieldset disabled={busy}>
              {modal === 'new' ? (
                <NewEntry run={run} team={team} />
              ) : modal === 'import' ? (
                <ImportWizard
                  run={run}
                  onArchiveImported={() => {
                    importDestinationRef.current = 'archive';
                  }}
                />
              ) : modal === 'merge' && conflict ? (
                <Merge item={conflict} run={run} />
              ) : modal === 'edit' && detail ? (
                <EditEntry
                  dirty={markDirty}
                  cancel={escape}
                  canChangeScope={!!meta?.editable}
                  item={{ ...detail, revision: meta?.revision ?? detail.revision }}
                  run={run}
                  teams={data?.teams ?? []}
                />
              ) : modal === 'forget' && detail && impact ? (
                <div className="flex flex-col gap-3">
                  <p className="d-prose">
                    {t('memory.ui.impact', {
                      affected: impact.invalidatedCount,
                      locked: impact.lockedRetainedCount,
                    })}
                  </p>
                  <div className="flex justify-end">
                    <button
                      className="btn pri"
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
                  </div>
                </div>
              ) : (
                <>
                  <h2>{t('memory.ui.' + modal)}</h2>
                  {modal === 'recent' &&
                    data?.catalog
                      .filter((c) => c.state === 'archived' && c.restorable)
                      .map((c) => (
                        <article
                          className="mcard compact mb-2 flex items-center justify-between gap-2"
                          key={c.id}
                        >
                          <span>{c.title}</span>
                          <button
                            className="btn sm"
                            onClick={() => void run(() => memoryCurator.restore(c.id))}
                          >
                            {t('memory.ui.restore')}
                          </button>
                        </article>
                      ))}
                  {modal === 'export' && data ? (
                    <MemoryExportModal
                      data={data}
                      initialArchiveIds={exportArchiveIds}
                      run={run}
                      onImported={() => {
                        select('pending');
                        setFilter('external');
                      }}
                    />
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
      {widenScopeRetry && (
        <div className="mem-overlay">
          <div role="dialog" aria-modal="true" className="mem-dialog">
            <h2>{t('memory.ui.widenScopeTitle')}</h2>
            <p className="d-prose mb-4">{t('memory.ui.widenScopeDesc')}</p>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn sm" onClick={() => setWidenScopeRetry(null)}>
                {t('memory.ui.cancel')}
              </button>
              <button
                type="button"
                className="btn sm pri"
                onClick={() => {
                  const task = widenScopeRetry;
                  setWidenScopeRetry(null);
                  void (async () => {
                    wait(true);
                    try {
                      await task();
                      await refresh();
                    } catch {
                      await refresh();
                      fail(true);
                    } finally {
                      wait(false);
                    }
                  })();
                }}
              >
                {t('memory.ui.widenScopeConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
