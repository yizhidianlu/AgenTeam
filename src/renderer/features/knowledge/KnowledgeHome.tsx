import { patchAgentConfig } from '@/config/services/agentConfigService';
import { curatorAgentOptions } from './curatorAgentOptions';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { BookIcon, PlusIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';

import { resolveDefaultCuratorAgentId } from './curatorAgentOptions';
import KnowledgeDetail, { type KnowledgeDetailTab } from './KnowledgeDetail';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
import KnowledgeStream from './KnowledgeStream';
import type { KnowledgeBaseRecord } from './types';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

interface KnowledgeHomeProps {
  isActive?: boolean;
  embedded?: boolean;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  sheet?: boolean;
  closeSheet?: () => void;
}

/**
 * Knowledge landing (the knowledge stream) & in-page detail host. The Rust Store is the only authority:
 * every mutation or `knowledge:changed` event refetches instead of patching a local copy.
 */
export default function KnowledgeHome({
  isActive = true,
  embedded,
  selected,
  onSelect,
  sheet,
  closeSheet,
}: KnowledgeHomeProps) {
  const { t, i18n } = useTranslation('launcher');
  const { config, projects, refreshConfig } = useConfig();
  const toast = useToast();
  const toastRef = useRef(toast);
  useLayoutEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const [localId, setLocalId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<KnowledgeDetailTab>('sources');
  const selectedKbId = embedded ? selected : localId;
  const setSelectedKbId = onSelect ?? setLocalId;
  const [bases, setBases] = useState<KnowledgeBaseRecord[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);

  const mounted = useRef(false);
  const loadSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const list = await knowledgeClient.list();
      if (!mounted.current || loadSeq.current !== seq) return;
      setLoadFailed(false);
      setBases(list);
    } catch {
      if (mounted.current && loadSeq.current === seq) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useKnowledgeChangeSubscription(() => {
    void reload();
  });

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const defaultCuratorAgentId = resolveDefaultCuratorAgentId(
        projects,
        config.agents ?? [],
        config.defaultWorkspacePath,
      );
      const baseInput = {
        name: trimmed,
        description: description.trim() || undefined,
        locale: i18n.language,
      };
      try {
        await knowledgeClient.create(
          defaultCuratorAgentId ? { ...baseInput, curatorAgentId: defaultCuratorAgentId } : baseInput,
        );
      } catch (error) {
        // Default curator binding must never block library creation; fall back to unbound Manual.
        if (defaultCuratorAgentId && knowledgeErrorCode(error) === 'KB_INVALID_INPUT') {
          await knowledgeClient.create(baseInput);
        } else {
          throw error;
        }
      }
      if (!mounted.current) return;
      setCreating(false);
      setName('');
      setDescription('');
      await reload();
    } catch (error) {
      toastRef.current.error(
        t(`knowledge.errors.${knowledgeErrorCode(error)}`, {
          defaultValue: t('knowledge.errors.unknown'),
        }),
      );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  function detail(id: string, bindings?: React.ReactNode) {
    const initialBase = bases?.find((base) => base.id === id);
    return (
      <KnowledgeDetail
        key={id + ':' + detailTab}
        kbId={id}
        embedded={embedded}
        initialTab={detailTab}
        bindings={bindings}
        initialBase={initialBase}
        isActive={isActive}
        onBack={() => {
          setSelectedKbId(null);
          void reload();
        }}
        onDeleted={() => {
          setSelectedKbId(null);
          void reload();
        }}
      />
    );
  }

  if (!embedded && selectedKbId) return detail(selectedKbId);

  const createForm = creating ? (
    <form
      className="mb-5 space-y-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={t('knowledge.namePlaceholder')}
        aria-label={t('knowledge.nameLabel')}
        maxLength={80}
        className="h-10 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
      />
      <textarea
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        placeholder={t('knowledge.descriptionPlaceholder')}
        aria-label={t('knowledge.descriptionLabel')}
        rows={2}
        className="w-full resize-none rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            setCreating(false);
            setName('');
            setDescription('');
          }}
          className="rounded-lg px-3 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
        >
          {t('knowledge.cancel')}
        </button>
        <button
          type="submit"
          disabled={!name.trim() || busy}
          className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
        >
          {t('knowledge.createConfirm')}
        </button>
      </div>
    </form>
  ) : undefined;

  if (embedded) {
    const current = selectedKbId ? bases?.find((b) => b.id === selectedKbId) : undefined;
    const agents = config.agents ?? [];
    const available = curatorAgentOptions(projects, agents, '');
    const openBase = (id: string, nextTab: KnowledgeDetailTab = 'sources') => {
      setCreating(false);
      setDetailTab(nextTab);
      setSelectedKbId(id);
      closeSheet?.();
    };

    return (
      <>
        <aside className={`sub-nav${sheet ? ' is-open' : ''}`}>
          <h3 className="sub-grp">{t('memory.ui.bases')}</h3>
          <button
            className="sub-item"
            aria-pressed={!creating && !current}
            onClick={() => {
              setCreating(false);
              setSelectedKbId(null);
              closeSheet?.();
            }}
          >
            <span className="truncate">{t('memory.ui.allBases')}</span>
            {bases && <small className="sub-cnt">{bases.length}</small>}
          </button>
          {bases?.map((base) => (
            <button
              className="sub-item"
              key={base.id}
              aria-pressed={!creating && current?.id === base.id}
              onClick={() => openBase(base.id, 'sources')}
            >
              <span className="truncate">{base.name}</span>
            </button>
          ))}
          <button
            className="sub-item act-link"
            onClick={() => {
              setCreating(true);
              closeSheet?.();
            }}
          >
            <PlusIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('knowledge.create')}</span>
          </button>
        </aside>
        <main className="mem-main flex min-w-0 flex-1 flex-col">
          {creating ? (
            <div className="mem-scroll">
              <div className="mem-wrap mem-reader w-full">{createForm}</div>
            </div>
          ) : loadFailed ? (
            <div className="mem-scroll">
              <div className="mem-wrap">
                <div className="mcard empty-card compact">
                  <p className="empty-title">{t('knowledge.loadFailed')}</p>
                  <button className="btn sm" onClick={() => void reload()}>
                    {t('knowledge.retry')}
                  </button>
                </div>
              </div>
            </div>
          ) : current ? (
            detail(
              current.id,
              <div className="mem-bindings flex max-h-24 shrink-0 flex-wrap items-center gap-2 overflow-auto py-1 text-xs">
                <span>{t('memory.ui.useTeams')}</span>
                {available.map((team) => {
                  const ids = agents.find((agent) => agent.id === team.id)?.knowledgeBaseIds ?? [];
                  const bound = ids.includes(current.id);
                  return (
                    <button
                      key={team.id}
                      aria-pressed={bound}
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await patchAgentConfig(team.id, {
                            knowledgeBaseIds: bound
                              ? ids.filter((id) => id !== current.id)
                              : [...ids, current.id],
                          });
                          await refreshConfig();
                        } catch {
                          toast.error(t('knowledge.errors.unknown'));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {team.name}
                    </button>
                  );
                })}
                <span className="mut text-xs">{t('memory.ui.next')}</span>
              </div>,
            )
          ) : bases && bases.length > 0 ? (
            <div className="mem-scroll">
              <div className="mem-wrap">
                <div className="mcard toolbar-card">
                  <h2>{t('memory.ui.allBases')}</h2>
                  <span className="chip-tag ro num">{bases.length}</span>
                  <div className="sp" />
                  <button type="button" className="btn sm pri" onClick={() => setCreating(true)}>
                    <PlusIcon className="h-3.5 w-3.5" />
                    {t('knowledge.create')}
                  </button>
                </div>
                <div className="kb-grid">
                  {bases.map((base) => {
                    const boundTeams = available.filter((team) =>
                      (agents.find((agent) => agent.id === team.id)?.knowledgeBaseIds ?? []).includes(
                        base.id,
                      ),
                    );
                    const folderCount = base.linkedFolders?.length ?? 0;
                    return (
                      <article
                        key={base.id}
                        data-testid="kb-grid-card"
                        className="mcard interactive kb-card"
                      >
                        <div className="kb-card-hd">
                          <span className="hero-glyph">
                            <BookIcon className="h-5 w-5" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              className="kb-card-title ell block w-full"
                              onClick={() => openBase(base.id, 'sources')}
                            >
                              {base.name}
                            </button>
                            <div className="kb-card-stats mt-1">
                              {/* KnowledgeBaseRecord has no separate readiness field; listed bases are treated as ready. */}
                              <span className="chip-tag ok">{t('memory.ui.kbReady')}</span>
                              {folderCount > 0 && (
                                <span className="num">
                                  {t('memory.ui.kbFoldersCount', { count: folderCount })}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        {base.description && (
                          <p className="mem-card-desc clamp2">{base.description}</p>
                        )}
                        <div className="kb-card-teams">
                          {boundTeams.length > 0 ? (
                            boundTeams.map((team) => (
                              <span className="team-pill" key={team.id}>
                                {team.name}
                              </span>
                            ))
                          ) : (
                            <span className="mut text-xs">{t('memory.ui.kbNoBindings')}</span>
                          )}
                        </div>
                        <div className="kb-card-ft">
                          <span className="mut text-xs">
                            {base.curationMode === 'auto'
                              ? t('knowledge.curation.auto')
                              : base.curationMode === 'off'
                                ? t('knowledge.curation.off')
                                : t('knowledge.curation.manual')}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => openBase(base.id, 'search')}
                            >
                              {t('knowledge.detail.tabs.search')}
                            </button>
                            <button
                              type="button"
                              className="btn sm pri"
                              onClick={() => openBase(base.id, 'sources')}
                            >
                              {t('knowledge.detail.tabs.sources')}
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            bases && (
              <div className="mem-scroll">
                <div className="mem-wrap">
                  <div className="mcard empty-card compact">
                    <span className="empty-glyph">
                      <BookIcon className="h-5 w-5" />
                    </span>
                    <p className="empty-title">{t('knowledge.stream.empty')}</p>
                    <button className="btn sm pri" onClick={() => setCreating(true)}>
                      {t('knowledge.create')}
                    </button>
                  </div>
                </div>
              </div>
            )
          )}
        </main>
      </>
    );
  }

  return (
    <div className="h-full min-h-0 w-full" data-testid="knowledge-libraries">
      <KnowledgeStream
        bases={bases}
        basesFailed={loadFailed}
        onRetryBases={() => void reload()}
        onOpenKb={setSelectedKbId}
        onCreateKb={() => setCreating(true)}
        createForm={createForm}
      />
    </div>
  );
}
