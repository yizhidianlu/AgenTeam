import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';

import CustomSelect from '@/components/CustomSelect';
import {
  ArrowLeftIcon,
  FolderIcon,
  ListChecksIcon,
  NotebookIcon,
  SearchIcon,
  SettingsIcon,
  UploadIcon,
} from '@/components/icons';
import { useToast } from '@/components/Toast';
import { useConfigDataOptional } from '@/config/useConfigData';

import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
import KnowledgeOrganizeTab from './KnowledgeOrganizeTab';
import KnowledgeSearchTab from './KnowledgeSearchTab';
import KnowledgeSettingsTab from './KnowledgeSettingsTab';
import KnowledgeSourcesTab from './KnowledgeSourcesTab';
import KnowledgeWikiTab from './KnowledgeWikiTab';
import SourceDetailDrawer from './SourceDetailDrawer';
import type {
  KnowledgeBaseRecord,
  KnowledgeChangeEvent,
  KnowledgeSourceView,
  KnowledgeTeamBindingsResponse,
  OrganizePlan,
} from './types';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

export type KnowledgeDetailTab = 'sources' | 'search' | 'wiki' | 'organize' | 'settings';

interface DrawerState {
  sourceId: string;
  initialTab: 'metadata' | 'chunks';
  highlightChunkId?: string;
}

interface KnowledgeDetailProps {
  embedded?: boolean;
  initialTab?: KnowledgeDetailTab;
  bindings?: React.ReactNode;
  kbId: string;
  initialBase?: KnowledgeBaseRecord;
  isActive: boolean;
  onBack: () => void;
  onDeleted: () => void;
}

export default function KnowledgeDetail({
  kbId,
  initialBase,
  embedded = false,
  initialTab = 'sources',
  bindings,
  isActive,
  onBack,
  onDeleted,
}: KnowledgeDetailProps) {
  const { t } = useTranslation('launcher');
  const config = useConfigDataOptional();
  const toast = useToast();
  const toastRef = useRef(toast);
  useLayoutEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const onBackRef = useRef(onBack);
  useLayoutEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);

  const [tab, setTab] = useState<KnowledgeDetailTab>(initialTab);
  const [kb, setKb] = useState<KnowledgeBaseRecord | null>(initialBase ?? null);
  const [sources, setSources] = useState<KnowledgeSourceView[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [organizePlans, setOrganizePlans] = useState<OrganizePlan[]>([]);
  const [teamBindings, setTeamBindings] = useState<KnowledgeTeamBindingsResponse | null>(null);
  const [teamModalOpen, setTeamModalOpen] = useState(false);
  const [draftWorkspaceIds, setDraftWorkspaceIds] = useState<string[]>([]);
  const [savingTeams, setSavingTeams] = useState(false);
  const [pendingWidenWorkspaceIds, setPendingWidenWorkspaceIds] = useState<string[] | null>(null);
  const [extractDraft, setExtractDraft] = useState<{
    sourceId: string;
    chunkId?: string;
    text: string;
    owner: string;
  } | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [drawer, setDrawer] = useState<DrawerState | null>(null);

  const mounted = useRef(false);
  const loadSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [hasWiki, setHasWiki] = useState(false);
  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [bases, sourceList, categoryList, planList, wikiPages, bindingsRes] = await Promise.all([
        knowledgeClient.list(),
        knowledgeClient.listSourceViews(kbId),
        knowledgeClient.listCategories(kbId),
        knowledgeClient.listOrganizePlans(kbId).catch(() => [] as OrganizePlan[]),
        embedded ? knowledgeClient.listWikiPages(kbId).catch(() => []) : [],
        knowledgeClient.getTeamBindings(kbId).catch(() => null),
      ]);
      if (!mounted.current || loadSeq.current !== seq) return;
      const found = bases.find((item) => item.id === kbId) ?? null;
      if (!found) {
        onBackRef.current();
        return;
      }
      setHasWiki(!!wikiPages?.length);
      setKb(found);
      setSources(sourceList);
      setCategories(categoryList);
      setOrganizePlans(Array.isArray(planList) ? planList : []);
      if (bindingsRes && Array.isArray(bindingsRes.teams)) {
        setTeamBindings(bindingsRes);
      }
      setLoadFailed(false);
      setLoading(false);
    } catch {
      if (mounted.current && loadSeq.current === seq) {
        setLoadFailed(true);
        setLoading(false);
      }
    }
  }, [kbId, embedded]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleStoreEvent = useCallback(
    (event: KnowledgeChangeEvent) => {
      if (event.kind === 'kb-removed' && event.kbId === kbId) {
        onBackRef.current();
        return;
      }
      void reload();
    },
    [kbId, reload],
  );
  useKnowledgeChangeSubscription(handleStoreEvent, kbId);

  const handleImportPaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0 || importing) return;
      setImporting(true);
      try {
        const outcomes = await knowledgeClient.importFiles(kbId, paths);
        if (!mounted.current) return;
        let accepted = 0;
        let duplicates = 0;
        let rejected = 0;
        for (const item of outcomes) {
          if (item.outcome === 'accepted') {
            if (item.receipt.duplicate) duplicates += 1;
            else accepted += 1;
          } else {
            rejected += 1;
          }
        }
        if (accepted > 0) {
          toastRef.current.success(t('knowledge.detail.importAccepted', { count: accepted }));
        }
        if (duplicates > 0) {
          toastRef.current.info(t('knowledge.detail.importDuplicates', { count: duplicates }));
        }
        if (rejected > 0) {
          toastRef.current.error(t('knowledge.detail.importRejected', { count: rejected }));
        }
        await reload();
      } catch (error) {
        toastRef.current.error(
          t(`knowledge.errors.${knowledgeErrorCode(error)}`, {
            defaultValue: t('knowledge.errors.unknown'),
          }),
        );
      } finally {
        if (mounted.current) setImporting(false);
      }
    },
    [importing, kbId, reload, t],
  );

  const handlePickFiles = useCallback(async () => {
    try {
      const selected = await openFileDialog({
        multiple: true,
        directory: false,
        title: t('knowledge.detail.importDialogTitle'),
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length > 0) {
        await handleImportPaths(paths);
      }
    } catch {
      toastRef.current.error(t('knowledge.errors.unknown'));
    }
  }, [handleImportPaths, t]);

  const drawerSource = useMemo(
    () => (drawer ? (sources.find((s) => s.id === drawer.sourceId) ?? null) : null),
    [drawer, sources],
  );

  const pendingOrganizeCount = useMemo(
    () => organizePlans.filter((plan) => plan.status === 'pending_review').length,
    [organizePlans],
  );

  const [menu, setMenu] = useState<'add' | 'options' | 'url' | null>(null);
  const [working, setWorking] = useState(false);
  const tools = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    function dismiss() {
      setMenu(null);
      trigger.current?.focus();
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        dismiss();
      }
    }
    function outside(e: PointerEvent) {
      if (!tools.current?.contains(e.target as Node)) dismiss();
    }
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', outside);
    };
  }, [menu]);
  async function perform(fn: () => Promise<void>) {
    setMenu(null);
    trigger.current?.focus();
    setWorking(true);
    try {
      await fn();
      await reload();
    } catch (error) {
      toastRef.current.error(
        t('knowledge.errors.' + knowledgeErrorCode(error), { defaultValue: t('knowledge.errors.unknown') }),
      );
    } finally {
      setWorking(false);
    }
  }
  async function attach() {
    const path = await openFileDialog({
      directory: true,
      multiple: false,
      title: t('knowledge.settings.linkedFoldersAddDialog'),
    });
    if (typeof path === 'string') await knowledgeClient.addLinkedFolder(kbId, path);
  }
  async function scan() {
    const folders = kb?.linkedFolders ?? [];
    if (!folders.length) {
      toastRef.current.info(t('knowledge.settings.linkedFoldersEmpty'));
      return;
    }
    for (const folder of folders) await knowledgeClient.scanLinkedFolder(kbId, folder.path);
  }
  const ownerOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: 'user', label: t('memory.ui.user') },
    ];
    const seen = new Set<string>(['user']);
    for (const team of teamBindings?.teams ?? []) {
      const value = `team:${team.workspaceId}`;
      if (!seen.has(value)) {
        seen.add(value);
        opts.push({ value, label: team.teamName });
      }
    }
    for (const project of config?.projects ?? []) {
      const value = `team:${project.id}`;
      if (!seen.has(value)) {
        seen.add(value);
        const agentName = config?.config.agents?.find((a) => a.id === project.agentId)?.name;
        opts.push({ value, label: agentName || project.name });
      }
    }
    return opts;
  }, [teamBindings, config, t]);

  async function saveTeamBindings(workspaceIds: string[], confirmWidenScope: boolean) {
    setSavingTeams(true);
    try {
      const res = await knowledgeClient.setTeamBindings(kbId, {
        workspaceIds,
        confirmWidenScope,
      });
      if (!mounted.current) return;
      if (res && Array.isArray(res.teams)) {
        setTeamBindings(res);
      }
      setTeamModalOpen(false);
      setPendingWidenWorkspaceIds(null);
      toastRef.current.success(t('memory.ui.next'));
    } catch (error) {
      if (!mounted.current) return;
      const code = knowledgeErrorCode(error);
      if (code === 'KB_ACCESS_DENIED' && !confirmWidenScope) {
        setPendingWidenWorkspaceIds(workspaceIds);
        return;
      }
      toastRef.current.error(
        t(`knowledge.errors.${code}`, { defaultValue: t('knowledge.errors.unknown') }),
      );
    } finally {
      if (mounted.current) setSavingTeams(false);
    }
  }

  async function submitExtractToMemory() {
    if (!extractDraft || !extractDraft.text.trim() || extracting) return;
    setExtracting(true);
    try {
      await knowledgeClient.extractToMemory({
        kbId,
        sourceId: extractDraft.sourceId,
        ...(extractDraft.chunkId ? { chunkId: extractDraft.chunkId } : {}),
        proposedText: extractDraft.text.trim(),
        proposedOwner: extractDraft.owner,
      });
      if (!mounted.current) return;
      setExtractDraft(null);
      toastRef.current.success(t('memory.ui.kbExtractSuccess'));
    } catch (error) {
      if (!mounted.current) return;
      toastRef.current.error(
        t(`knowledge.errors.${knowledgeErrorCode(error)}`, {
          defaultValue: t('knowledge.errors.unknown'),
        }),
      );
    } finally {
      if (mounted.current) setExtracting(false);
    }
  }

  const tabs: Array<{
    id: KnowledgeDetailTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    {
      id: 'sources',
      label: t('knowledge.detail.tabs.sources'),
      icon: <FolderIcon className="h-3.5 w-3.5" />,
    },
    { id: 'search', label: t('knowledge.detail.tabs.search'), icon: <SearchIcon className="h-3.5 w-3.5" /> },
    {
      id: 'wiki',
      label: t('knowledge.detail.tabs.wiki'),
      icon: <NotebookIcon className="h-3.5 w-3.5" />,
      badge: kb?.pendingCategories.length || undefined,
    },
    {
      id: 'organize',
      label: t('knowledge.detail.tabs.organize'),
      icon: <ListChecksIcon className="h-3.5 w-3.5" />,
      badge: pendingOrganizeCount || undefined,
    },
    {
      id: 'settings',
      label: t('knowledge.detail.tabs.settings'),
      icon: <SettingsIcon className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <div
      className="kb-detail-container mx-auto flex h-full w-full max-w-[1248px] min-h-0 flex-col px-4 py-4 sm:px-6 sm:py-5"
      data-testid="knowledge-detail"
    >
      {/* Top overview hero card */}
      <div className="mcard hero-card shrink-0">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {!embedded && (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-sm text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                <ArrowLeftIcon className="h-4 w-4" />
                <span>{t('knowledge.detail.back')}</span>
              </button>
            )}
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base font-semibold text-[var(--ink)]">{kb?.name ?? kbId}</h1>
              {!embedded && kb?.description && (
                <p className="truncate text-xs text-[var(--ink-muted)]">{kb.description}</p>
              )}
            </div>
          </div>

          {embedded ? (
            <div ref={tools} className="relative flex gap-1.5">
              {(['add', 'options'] as const).map((id) => (
                <button
                  key={id}
                  className={id === 'add' ? 'btn sm pri' : 'ib sm'}
                  disabled={working || importing}
                  aria-expanded={menu === id}
                  aria-label={t('memory.ui.' + id)}
                  onClick={(e) => {
                    trigger.current = e.currentTarget;
                    setMenu(menu === id ? null : id);
                  }}
                >
                  {id === 'add' ? (
                    <>
                      <span>{t('memory.ui.add')}</span> ▾
                    </>
                  ) : (
                    '⋯'
                  )}
                </button>
              ))}
              {menu && (
                <div className="mem-menu max-h-64">
                  {menu === 'add' ? (
                    <>
                      <button
                        onClick={() => {
                          setMenu(null);
                          void handlePickFiles();
                        }}
                      >
                        {t('memory.ui.files')}
                      </button>
                      <button onClick={() => void perform(attach)}>{t('memory.ui.folder')}</button>
                      <button onClick={() => setMenu('url')}>{t('memory.ui.url')}</button>
                    </>
                  ) : menu === 'url' ? (
                    <form
                      className="w-52 p-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const url = String(new FormData(e.currentTarget).get('url')).trim();
                        void perform(async () => {
                          const result = await knowledgeClient.importUrl(kbId, url);
                          if (result.outcome === 'rejected') throw result.error;
                          setTab('sources');
                        });
                      }}
                    >
                      <input
                        className="inp w-full text-sm"
                        aria-label={t('memory.ui.url')}
                        name="url"
                        type="url"
                        required
                        autoFocus
                        placeholder={t('memory.ui.url')}
                      />
                      <button className="btn sm pri mt-2 w-full">{t('memory.ui.add')}</button>
                    </form>
                  ) : (
                    <>
                      <button onClick={() => void perform(scan)}>{t('memory.ui.scan')}</button>
                      {tabs
                        .slice(2)
                        .filter((item) => item.id !== 'wiki' || hasWiki)
                        .map((item) => (
                          <button
                            key={item.id}
                            onClick={() => {
                              setTab(item.id);
                              setMenu(null);
                              trigger.current?.focus();
                            }}
                          >
                            {item.id === 'organize' ? t('memory.ui.plans') : item.label}
                          </button>
                        ))}
                    </>
                  )}
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={importing}
              onClick={() => void handlePickFiles()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
            >
              <UploadIcon className="h-4 w-4" />
              {importing ? t('knowledge.detail.importing') : t('knowledge.detail.importFiles')}
            </button>
          )}
        </div>

        {bindings ??
          (teamBindings && (
            <div className="hero-meta-bar" data-testid="kb-team-bindings-bar">
              <span>{t('memory.ui.useTeams')}</span>
              {teamBindings.teams.filter((item) => item.bound).length > 0 ? (
                teamBindings.teams
                  .filter((item) => item.bound)
                  .map((item) => (
                    <span className="team-pill" key={item.workspaceId}>
                      {item.teamName}
                    </span>
                  ))
              ) : (
                <span className="mut">{t('memory.ui.kbNoBindings')}</span>
              )}
              <button
                type="button"
                className="btn sm ml-auto"
                onClick={() => {
                  setDraftWorkspaceIds(
                    teamBindings.teams.filter((item) => item.bound).map((item) => item.workspaceId),
                  );
                  setTeamModalOpen(true);
                }}
              >
                {t('memory.ui.manageTeams')}
              </button>
            </div>
          ))}
        <div
          role="tablist"
          aria-label={t('knowledge.detail.tabsLabel')}
          className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--line)] pt-2.5"
        >
          {(embedded ? tabs.slice(0, 2) : tabs).map((item) => {
            const selected = item.id === tab;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                  selected
                    ? 'bg-[var(--selected-bg)] text-[var(--ink)]'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span className="rounded-full bg-[var(--warning-bg)] px-1.5 text-xs text-[var(--warning)]">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab content */}
      <div className="mt-4 flex min-h-0 flex-1 flex-col overflow-hidden">
        {loadFailed ? (
          <div
            role="alert"
            className="rounded-xl border border-[var(--line)] p-6 text-center text-sm text-[var(--ink-muted)]"
          >
            <p>{t('knowledge.loadFailed')}</p>
            <button
              type="button"
              onClick={() => void reload()}
              className="mt-3 rounded-lg bg-[var(--button-secondary-bg)] px-3 py-1.5 text-[var(--button-secondary-text)]"
            >
              {t('knowledge.retry')}
            </button>
          </div>
        ) : !kb ? (
          <p className="py-10 text-center text-sm text-[var(--ink-muted)]" role="status">
            {t('knowledge.loading')}
          </p>
        ) : tab === 'sources' ? (
          <KnowledgeSourcesTab
            kbId={kbId}
            isActive={isActive}
            sources={sources}
            approvedCategories={categories}
            loading={loading}
            onImportPaths={handleImportPaths}
            onPickFiles={handlePickFiles}
            onSelectSource={(source) => setDrawer({ sourceId: source.id, initialTab: 'metadata' })}
            onMutated={reload}
          />
        ) : tab === 'search' ? (
          <KnowledgeSearchTab
            kbId={kbId}
            approvedCategories={categories}
            onInspectHit={(sourceId, chunkId) =>
              setDrawer({ sourceId, initialTab: 'chunks', highlightChunkId: chunkId })
            }
            onExtractHit={(hit) =>
              setExtractDraft({
                sourceId: hit.sourceId,
                chunkId: hit.chunkId,
                text: hit.snippet,
                owner: 'user',
              })
            }
          />
        ) : tab === 'wiki' ? (
          <KnowledgeWikiTab kb={kb} onMutated={reload} />
        ) : tab === 'organize' ? (
          <KnowledgeOrganizeTab kb={kb} plans={organizePlans} loading={loading} onReload={reload} />
        ) : (
          <KnowledgeSettingsTab kb={kb} onMutated={reload} onDeleted={onDeleted} />
        )}
      </div>

      {drawer && drawerSource && (
        <SourceDetailDrawer
          kbId={kbId}
          source={drawerSource}
          approvedCategories={categories}
          initialTab={drawer.initialTab}
          highlightChunkId={drawer.highlightChunkId}
          onExtractToMemory={(draft) =>
            setExtractDraft({
              sourceId: draft.sourceId,
              chunkId: draft.chunkId,
              text: draft.text,
              owner: 'user',
            })
          }
          onClose={() => setDrawer(null)}
          onMutated={reload}
        />
      )}

      {teamModalOpen && teamBindings && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t('memory.ui.manageTeams')}
        >
          <div className="mcard w-full max-w-md space-y-3 bg-[var(--paper-elevated)] p-5 shadow-xl">
            <h2 className="text-base font-semibold text-[var(--ink)]">{t('memory.ui.manageTeams')}</h2>
            <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
              {teamBindings.teams.length === 0 ? (
                <p className="mut text-xs">{t('memory.ui.noTeams')}</p>
              ) : (
                teamBindings.teams.map((team) => {
                  const checked = draftWorkspaceIds.includes(team.workspaceId);
                  return (
                    <label
                      key={team.workspaceId}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2 text-sm text-[var(--ink)]"
                    >
                      <span className="truncate">{team.teamName}</span>
                      <input
                        type="checkbox"
                        aria-label={team.teamName}
                        checked={checked}
                        onChange={(e) =>
                          setDraftWorkspaceIds((prev) =>
                            e.target.checked
                              ? [...prev, team.workspaceId]
                              : prev.filter((id) => id !== team.workspaceId),
                          )
                        }
                      />
                    </label>
                  );
                })
              )}
            </div>
            <p className="mut text-xs">{t('memory.ui.next')}</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn sm"
                disabled={savingTeams}
                onClick={() => setTeamModalOpen(false)}
              >
                {t('memory.ui.cancel')}
              </button>
              <button
                type="button"
                className="btn sm pri"
                disabled={savingTeams}
                onClick={() => void saveTeamBindings(draftWorkspaceIds, false)}
              >
                {t('memory.ui.saveTeams')}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingWidenWorkspaceIds && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t('memory.ui.widenScopeTitle')}
        >
          <div className="mcard w-full max-w-md space-y-3 bg-[var(--paper-elevated)] p-5 shadow-xl">
            <h2 className="text-base font-semibold text-[var(--ink)]">{t('memory.ui.widenScopeTitle')}</h2>
            <p className="text-sm text-[var(--ink-secondary)]">{t('memory.ui.widenScopeDesc')}</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn sm"
                disabled={savingTeams}
                onClick={() => setPendingWidenWorkspaceIds(null)}
              >
                {t('memory.ui.cancel')}
              </button>
              <button
                type="button"
                className="btn sm pri"
                disabled={savingTeams}
                onClick={() => void saveTeamBindings(pendingWidenWorkspaceIds, true)}
              >
                {t('memory.ui.widenScopeConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {extractDraft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t('memory.ui.extractToMemory')}
        >
          <div className="mcard w-full max-w-lg space-y-3 bg-[var(--paper-elevated)] p-5 shadow-xl">
            <h2 className="text-base font-semibold text-[var(--ink)]">
              {t('memory.ui.extractToMemory')}
            </h2>
            <p className="font-mono text-xs text-[var(--ink-muted)]">
              kb://{kbId}/{extractDraft.sourceId}
            </p>
            <textarea
              rows={4}
              value={extractDraft.text}
              onChange={(e) =>
                setExtractDraft((prev) => (prev ? { ...prev, text: e.target.value } : null))
              }
              className="w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            />
            <div className="flex items-center justify-between gap-3">
              <CustomSelect
                ariaLabel={t('memory.ui.chooseOwner')}
                value={extractDraft.owner}
                options={ownerOptions}
                onChange={(owner) =>
                  setExtractDraft((prev) => (prev ? { ...prev, owner } : null))
                }
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn sm"
                  disabled={extracting}
                  onClick={() => setExtractDraft(null)}
                >
                  {t('memory.ui.cancel')}
                </button>
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={extracting || !extractDraft.text.trim()}
                  onClick={() => void submitExtractToMemory()}
                >
                  {t('memory.ui.stage')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
