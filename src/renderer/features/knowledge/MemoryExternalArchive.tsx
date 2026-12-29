import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CustomSelect from '@/components/CustomSelect';
import { LockIcon, SearchIcon, TrashIcon } from '@/components/icons';
import { copyPlainText } from '@/utils/clipboard';
import { knowledgeErrorCode } from './knowledgeClient';
import {
  center,
  type Data,
  type ExternalArchiveConversation,
  type ExternalArchiveDetail,
  type ExternalArchiveExtractDryRun,
  type ExternalArchiveExtractResult,
  type ExternalArchiveListResult,
  type ExternalArchiveSearchHit,
  type ExternalArchiveSearchResult,
  type MemoryExportResult,
  type Run,
} from './memoryModel';

const MAX_EXTRACT_CONVERSATIONS = 20;
const ARCHIVE_PLATFORMS = ['all', 'chatgpt', 'claude', 'chat_memo'] as const;

export function platformDisplayName(platform: string, t: (key: string) => string): string {
  switch (platform) {
    case 'all':
      return t('memory.ui.all');
    case 'chatgpt':
      return 'ChatGPT';
    case 'claude':
      return 'Claude';
    case 'chat_memo':
      return 'Chat Memo';
    case 'deepseek':
      return 'DeepSeek';
    default:
      return platform;
  }
}

function archiveRoleLabel(role: string, t: (key: string) => string): string {
  const normalized = role.trim().toLowerCase();
  if (normalized === 'user' || normalized === 'human') return t('memory.ui.roleUser');
  if (normalized === 'assistant' || normalized === 'model') return t('memory.ui.roleAssistant');
  return role;
}

export function ExternalArchiveView({
  data,
  selectedArchiveId,
  onInspectArchive,
  onUnlockVault,
  onOpenExport,
  onExtracted,
  onDeleted,
}: {
  data: Data;
  selectedArchiveId?: string;
  onInspectArchive: (conv: ExternalArchiveConversation) => void;
  onUnlockVault: () => void;
  onOpenExport: (archiveIds: string[]) => void;
  onExtracted: () => Promise<void>;
  onDeleted: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [platform, setPlatform] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ExternalArchiveConversation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [searchHits, setSearchHits] = useState<ExternalArchiveSearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');
  const [extractDryRun, setExtractDryRun] = useState<ExternalArchiveExtractDryRun | null>(null);
  const [extractBusy, setExtractBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const loadSeq = useRef(0);

  const loadList = useCallback(
    async (cursor?: string | null) => {
      const seq = ++loadSeq.current;
      setLoading(true);
      setErrorMsg('');
      try {
        const res = await center<ExternalArchiveListResult>('external_archive_list', {
          platform,
          cursor: cursor ?? null,
          limit: 20,
        });
        if (loadSeq.current !== seq) return;
        const list = Array.isArray(res?.items) ? res.items : [];
        setItems((prev) => (cursor ? [...prev, ...list] : list));
        setNextCursor(res?.nextCursor ?? null);
      } catch (err) {
        if (loadSeq.current !== seq) return;
        const code = knowledgeErrorCode(err);
        setErrorMsg(
          code === 'KB_ACCESS_DENIED' ? t('memory.ui.archiveLockedHint') : t('memory.ui.loadError'),
        );
      } finally {
        if (loadSeq.current === seq) setLoading(false);
      }
    },
    [platform, t],
  );

  useEffect(() => {
    if (data.privacy.locked) return;
    void loadList(null);
  }, [loadList, data.privacy.locked]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || data.privacy.locked) {
      return;
    }
    let active = true;
    const timer = setTimeout(async () => {
      setSearching(true);
      setErrorMsg('');
      try {
        const res = await center<ExternalArchiveSearchResult>('external_archive_search', {
          query: trimmed,
          platform,
          limit: 20,
        });
        if (active) {
          setSearchHits(Array.isArray(res?.items) ? res.items : []);
        }
      } catch (err) {
        if (active) {
          const code = knowledgeErrorCode(err);
          setErrorMsg(
            code === 'KB_ACCESS_DENIED'
              ? t('memory.ui.archiveLockedHint')
              : t('memory.ui.searchError'),
          );
          setSearchHits([]);
        }
      } finally {
        if (active) setSearching(false);
      }
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, platform, data.privacy.locked, t]);

  const visibleItems = data.privacy.locked ? [] : items;
  const visibleSearchHits = !query.trim() || data.privacy.locked ? null : searchHits;

  function toggleSelect(id: string, checked: boolean) {
    setErrorMsg('');
    if (checked) {
      if (selectedIds.length >= MAX_EXTRACT_CONVERSATIONS) {
        setErrorMsg(t('memory.ui.archiveLimitReached', { max: MAX_EXTRACT_CONVERSATIONS }));
        return;
      }
      setSelectedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    } else {
      setSelectedIds((prev) => prev.filter((item) => item !== id));
    }
  }

  async function startExtractDryRun() {
    if (!selectedIds.length || extractBusy) return;
    setExtractBusy(true);
    setErrorMsg('');
    setNoticeMsg('');
    try {
      const res = await center<ExternalArchiveExtractDryRun>('external_archive_extract', {
        conversationIds: selectedIds,
        dryRun: true,
      });
      setExtractDryRun(res);
    } catch (err) {
      const code = knowledgeErrorCode(err);
      setErrorMsg(
        code === 'KB_LIMIT_EXCEEDED'
          ? t('memory.ui.archiveLimitReached', { max: MAX_EXTRACT_CONVERSATIONS })
          : code === 'KB_ACCESS_DENIED'
            ? t('memory.ui.archiveLockedHint')
            : t('memory.failed'),
      );
    } finally {
      setExtractBusy(false);
    }
  }

  async function confirmExtract() {
    if (!selectedIds.length || extractBusy) return;
    setExtractBusy(true);
    setErrorMsg('');
    try {
      const res = await center<ExternalArchiveExtractResult>('external_archive_extract', {
        conversationIds: selectedIds,
        dryRun: false,
      });
      setExtractDryRun(null);
      setSelectedIds([]);
      setNoticeMsg(
        t('memory.ui.archiveExtractDone', {
          count: res?.extractedCount ?? 0,
          filtered: res?.filteredSensitiveCount ?? 0,
          suspicious: res?.suspiciousCount ?? 0,
        }),
      );
      await loadList(null);
      await onExtracted();
    } catch (err) {
      const code = knowledgeErrorCode(err);
      setErrorMsg(
        code === 'KB_ACCESS_DENIED' ? t('memory.ui.archiveLockedHint') : t('memory.failed'),
      );
    } finally {
      setExtractBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!selectedIds.length || deleteBusy) return;
    setDeleteBusy(true);
    setErrorMsg('');
    try {
      const res = await center<{ deletedCount: number; remainingConversations: number }>(
        'external_archive_delete',
        { archiveIds: selectedIds },
      );
      setConfirmDelete(false);
      setSelectedIds([]);
      setNoticeMsg(t('memory.ui.archiveDeletedNotice', { count: res?.deletedCount ?? 0 }));
      await loadList(null);
      await onDeleted();
    } catch {
      setErrorMsg(t('memory.failed'));
    } finally {
      setDeleteBusy(false);
    }
  }

  const totalCount = data.archiveSummary.totalConversations;

  return (
    <div className="sec-block" data-testid="external-archive-view">
      <div className="mcard toolbar-card">
        <h2>{t('memory.ui.others')}</h2>
        <span className="chip-tag ro num">{totalCount}</span>
        <div className="sp" />
        <div className="pills mem-pills">
          {ARCHIVE_PLATFORMS.map((p) => (
            <button
              key={p}
              type="button"
              className="pill"
              aria-pressed={platform === p}
              onClick={() => {
                setPlatform(p);
                setSelectedIds([]);
              }}
            >
              {platformDisplayName(p, t)}
            </button>
          ))}
        </div>
      </div>

      <div className="mcard compact flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <SearchIcon
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
            <input
              className="inp inp-srch"
              type="search"
              disabled={data.privacy.locked}
              aria-label={t('memory.ui.searchRaw')}
              placeholder={
                data.privacy.locked
                  ? t('memory.ui.archiveLockedSearchPlaceholder')
                  : t('memory.ui.searchRaw')
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {data.privacy.locked && (
            <button type="button" className="btn sm" onClick={onUnlockVault}>
              <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('memory.ui.unlockSearch')}
            </button>
          )}
        </div>
        {data.privacy.locked && (
          <p className="mut text-xs" role="status">
            {t('memory.ui.archiveLockedHint')}
          </p>
        )}
      </div>

      {errorMsg && (
        <div role="alert" className="mcard compact err-accent text-xs text-[var(--error)]">
          {errorMsg}
        </div>
      )}
      {noticeMsg && (
        <div role="status" className="mcard compact text-xs text-[var(--ink-secondary)]">
          {noticeMsg}
        </div>
      )}

      {selectedIds.length > 0 && (
        <div className="batch-bar" data-testid="archive-batch-bar">
          <span className="text-xs font-medium num">
            {t('memory.ui.archiveSelectedCount', {
              count: selectedIds.length,
              max: MAX_EXTRACT_CONVERSATIONS,
            })}
          </span>
          <div className="sp flex-1" />
          <button
            type="button"
            className="btn sm pri"
            disabled={extractBusy || data.privacy.locked}
            onClick={() => void startExtractDryRun()}
          >
            {t('memory.ui.extractToMemory')}
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => onOpenExport(selectedIds)}
          >
            {t('memory.ui.exportSelected')}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={deleteBusy}
            onClick={() => setConfirmDelete(true)}
          >
            <TrashIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('memory.ui.deleteArchive')}
          </button>
        </div>
      )}

      {extractDryRun && (
        <div
          className="mcard warm-accent flex flex-col gap-2.5"
          role="dialog"
          aria-label={t('memory.ui.extractConfirmTitle')}
        >
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm font-semibold">{t('memory.ui.extractConfirmTitle')}</strong>
          </div>
          <p className="sec-ink text-xs num">
            {t('memory.ui.extractDryRunSummary', {
              conversations: extractDryRun.conversationCount,
              messages: extractDryRun.messageCount,
              tokens: extractDryRun.estimatedTokens,
              maxCandidates: extractDryRun.maxCandidates,
            })}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn sm"
              disabled={extractBusy}
              onClick={() => setExtractDryRun(null)}
            >
              {t('memory.ui.cancel')}
            </button>
            <button
              type="button"
              className="btn sm pri"
              disabled={extractBusy}
              onClick={() => void confirmExtract()}
            >
              {t('memory.ui.confirmExtract')}
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div
          className="mcard err-accent flex flex-col gap-2.5"
          role="dialog"
          aria-label={t('memory.ui.deleteArchive')}
        >
          <strong className="text-sm font-semibold">{t('memory.ui.deleteArchiveConfirmTitle')}</strong>
          <p className="sec-ink text-xs">
            {t('memory.ui.deleteArchiveConfirmDesc', { count: selectedIds.length })}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn sm"
              disabled={deleteBusy}
              onClick={() => setConfirmDelete(false)}
            >
              {t('memory.ui.cancel')}
            </button>
            <button
              type="button"
              className="btn sm pri"
              disabled={deleteBusy}
              onClick={() => void handleConfirmDelete()}
            >
              {t('memory.ui.confirmDelete')}
            </button>
          </div>
        </div>
      )}

      {visibleSearchHits !== null ? (
        <div className="card-stack">
          {searching ? (
            <p className="mut text-xs">{t('memory.ui.loading')}</p>
          ) : visibleSearchHits.length === 0 ? (
            <div className="mcard empty-card compact">
              <p className="empty-title">{t('memory.empty')}</p>
            </div>
          ) : (
            visibleSearchHits.map((hit, idx) => (
              <article
                className={`mcard interactive item-card${
                  selectedArchiveId === hit.archiveId ? ' is-selected' : ''
                }`}
                key={`${hit.archiveId}-${hit.messageIndex}-${idx}`}
              >
                <div className="item-card-hd">
                  <span className="chip-tag">{platformDisplayName(hit.platform, t)}</span>
                  <button
                    type="button"
                    className="item-card-title stretch ell"
                    onClick={() =>
                      onInspectArchive({
                        archiveId: hit.archiveId,
                        platform: hit.platform,
                        title: hit.title,
                        startedAtMs: hit.startedAtMs,
                        updatedAtMs: hit.startedAtMs,
                        messageCount: 1,
                      })
                    }
                  >
                    {hit.title}
                  </button>
                </div>
                <p className="mem-card-desc clamp2">{hit.snippet}</p>
              </article>
            ))
          )}
        </div>
      ) : loading && visibleItems.length === 0 ? (
        <p className="mut text-xs">{t('memory.ui.loading')}</p>
      ) : visibleItems.length === 0 ? (
        <div className="mcard empty-card compact">
          <p className="empty-title">{t('memory.ui.archiveEmpty')}</p>
          <p className="empty-sub">{t('memory.ui.archiveEmptyHint')}</p>
        </div>
      ) : (
        <div className="card-stack">
          {visibleItems.map((conv) => {
            const checked = selectedIds.includes(conv.archiveId);
            const atLimit = !checked && selectedIds.length >= MAX_EXTRACT_CONVERSATIONS;
            const isSelected = selectedArchiveId === conv.archiveId;
            return (
              <article
                className={`mcard interactive item-card${isSelected ? ' is-selected' : ''}`}
                key={conv.archiveId}
              >
                <div className="item-card-hd">
                  <input
                    className="cand-chk"
                    type="checkbox"
                    disabled={atLimit}
                    aria-label={`${t('memory.ui.select')} ${conv.title}`}
                    checked={checked}
                    onChange={(e) => toggleSelect(conv.archiveId, e.target.checked)}
                  />
                  <span className="chip-tag">{platformDisplayName(conv.platform, t)}</span>
                  <button
                    type="button"
                    className="item-card-title stretch ell"
                    onClick={() => onInspectArchive(conv)}
                  >
                    {conv.title}
                  </button>
                  {conv.extractedAtMs && (
                    <span className="chip-tag ok">{t('memory.ui.archiveExtracted')}</span>
                  )}
                </div>
                <div className="item-card-ft num">
                  <span>{t('memory.ui.archiveMessagesCount', { count: conv.messageCount })}</span>
                  {conv.startedAtMs > 0 && (
                    <>
                      <span>·</span>
                      <span>{new Date(conv.startedAtMs).toLocaleDateString()}</span>
                    </>
                  )}
                </div>
              </article>
            );
          })}
          {nextCursor && (
            <button
              type="button"
              className="btn sm self-center"
              disabled={loading}
              onClick={() => void loadList(nextCursor)}
            >
              {t('memory.ui.loadMore')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ExternalArchiveDetailDrawerBody({
  archiveId,
  locked,
  onUnlockVault,
}: {
  archiveId: string;
  locked: boolean;
  onUnlockVault: () => void;
}) {
  const { t } = useTranslation('launcher');
  const [state, setState] = useState<{
    archiveId: string;
    detail: ExternalArchiveDetail | null;
    denied: boolean;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (locked) return;
    let active = true;
    void center<ExternalArchiveDetail>('external_archive_get', { archiveId }).then(
      (res) => {
        if (active) {
          setState({ archiveId, detail: res, denied: false, failed: false });
        }
      },
      (err) => {
        if (!active) return;
        const code = knowledgeErrorCode(err);
        setState({
          archiveId,
          detail: null,
          denied: code === 'KB_ACCESS_DENIED',
          failed: code !== 'KB_ACCESS_DENIED',
        });
      },
    );
    return () => {
      active = false;
    };
  }, [archiveId, locked]);

  const current = state?.archiveId === archiveId ? state : null;

  if (locked || current?.denied) {
    return (
      <div className="d-card">
        <p className="sec-ink text-xs">{t('memory.ui.archiveLockedHint')}</p>
        <button type="button" className="btn sm self-start" onClick={onUnlockVault}>
          <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('memory.ui.unlockSearch')}
        </button>
      </div>
    );
  }
  if (!current) {
    return (
      <div className="d-card">
        <p className="mut text-xs">{t('memory.ui.loading')}</p>
      </div>
    );
  }
  if (current.failed || !current.detail) {
    return (
      <div className="d-card">
        <p className="text-xs text-[var(--error)]">{t('memory.ui.loadError')}</p>
      </div>
    );
  }
  const detail = current.detail;

  return (
    <>
      <div className="d-card">
        <div className="d-card-hd">
          <span>{platformDisplayName(detail.platform, t)}</span>
          <span className="num">{t('memory.ui.archiveMessagesCount', { count: detail.messageCount })}</span>
        </div>
        <div className="flex flex-col gap-2">
          {detail.messages.map((msg) => (
            <article className="mcard compact flex flex-col gap-1" key={msg.id}>
              <span className="mut text-xs font-medium">{archiveRoleLabel(msg.role, t)}</span>
              <p className="d-prose">{msg.text}</p>
            </article>
          ))}
        </div>
      </div>
    </>
  );
}

export function MemoryExportModal({
  data,
  initialArchiveIds = [],
  run,
  onImported,
}: {
  data: Data;
  initialArchiveIds?: string[];
  run: Run;
  onImported: () => void;
}) {
  const { t } = useTranslation('launcher');
  const [owner, setOwner] = useState('all');
  const [includeRawChats, setIncludeRawChats] = useState(false);
  const [result, setResult] = useState<MemoryExportResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [bundleText, setBundleText] = useState('');
  const [showReimport, setShowReimport] = useState(false);

  const ownerOptions = [
    { value: 'all', label: t('memory.ui.all') },
    { value: 'user', label: t('memory.ui.user') },
    ...data.teams,
  ];

  async function generate(format: 'markdown' | 'prompt' | 'json') {
    setLoading(true);
    setStatusMsg('');
    try {
      const res = await center<MemoryExportResult>('memory_export', {
        format,
        owner,
        includeRawChats,
        archiveIds: includeRawChats && initialArchiveIds.length ? initialArchiveIds : undefined,
        includeRawMail: false,
      });
      setResult(res);
    } catch {
      setStatusMsg(t('memory.failed'));
    } finally {
      setLoading(false);
    }
  }

  function downloadExport(res: MemoryExportResult) {
    const ext = res.format === 'json' ? 'json' : res.format === 'markdown' ? 'md' : 'txt';
    const content =
      res.format === 'json' && res.bundle
        ? JSON.stringify(res.bundle, null, 2)
        : res.content;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
    a.download = `agenteam-memory.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function handleCopy(res: MemoryExportResult) {
    const content =
      res.format === 'json' && res.bundle
        ? JSON.stringify(res.bundle, null, 2)
        : res.content;
    await copyPlainText(content);
    setStatusMsg(t('memory.ui.copied'));
  }

  async function handleImportBundle() {
    setStatusMsg('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(bundleText);
    } catch {
      setStatusMsg(t('memory.ui.readError'));
      return;
    }
    await run(async () => {
      await center('memory_import_export_bundle', { bundle: parsed });
      onImported();
    });
  }

  const previewText =
    result && result.format === 'json' && result.bundle
      ? JSON.stringify(result.bundle, null, 2)
      : result?.content ?? '';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <CustomSelect
          ariaLabel={t('memory.ui.owner')}
          value={owner}
          options={ownerOptions}
          onChange={setOwner}
        />
        <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
          <input
            type="checkbox"
            checked={includeRawChats}
            onChange={(e) => setIncludeRawChats(e.target.checked)}
          />
          {t('memory.ui.exportIncludeRawChats')}
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          onClick={() => void generate('markdown')}
        >
          Markdown
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          onClick={() => void generate('prompt')}
        >
          {t('memory.ui.prompt')}
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          onClick={() => void generate('json')}
        >
          JSON
        </button>
        <div className="sp flex-1" />
        <button
          type="button"
          className="btn sm gho"
          onClick={() => setShowReimport((prev) => !prev)}
        >
          {t('memory.ui.importExportBundle')}
        </button>
      </div>

      {result && (
        <div className="mcard compact flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)] num">
            <span>
              {t('memory.ui.exportPreviewSummary', {
                items: result.itemCount,
                rawChats: result.rawChatCount,
              })}
              {result.schemaVersion ? ` · ${result.schemaVersion}` : ''}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleCopy(result)}
              >
                {t('memory.ui.copyContent')}
              </button>
              <button
                type="button"
                className="btn sm pri"
                onClick={() => downloadExport(result)}
              >
                {t('memory.ui.download')}
              </button>
            </div>
          </div>
          <pre className="aiv-code max-h-60 overflow-auto">{previewText}</pre>
        </div>
      )}

      {showReimport && (
        <div className="mcard compact flex flex-col gap-2">
          <label className="text-xs font-medium text-[var(--ink-secondary)]">
            {t('memory.ui.importExportBundleLabel')}
          </label>
          <textarea
            className="inp"
            placeholder="agenteam.memory.export.v1 JSON"
            value={bundleText}
            onChange={(e) => setBundleText(e.target.value)}
          />
          <div className="flex justify-end">
            <button
              type="button"
              className="btn sm pri"
              disabled={!bundleText.trim()}
              onClick={() => void handleImportBundle()}
            >
              {t('memory.ui.stage')}
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <p role="status" className="mut text-xs">
          {statusMsg}
        </p>
      )}
    </div>
  );
}
