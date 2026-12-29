import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import CustomSelect from '@/components/CustomSelect';
import {
  BookIcon,
  CalendarIcon,
  DocumentIcon,
  FolderIcon,
  FolderPlusIcon,
  MailIcon,
  MicIcon,
  NotebookIcon,
  RefreshIcon,
  TrashIcon,
  UploadIcon,
} from '@/components/icons';
import {
  memoryWave3Client,
  memoryWave3ErrorText,
  type Data,
  type SourceEffectiveStatus,
  type SourceImportResult,
  type SourceImportSourceId,
  type SourceSetting,
  type WatchedFolderConfig,
  type WatchedFolderSourceKind,
} from './memoryModel';

const IMPORTABLE_SOURCES: Record<SourceImportSourceId, string[]> = {
  calendar: ['ics'],
  readwise: ['csv', 'json', 'md', 'zip'],
  notion: ['md', 'csv', 'zip'],
  local_folder: ['md', 'txt', 'csv', 'json', 'ics', 'zip'],
};

function isImportableSource(id: string): id is SourceImportSourceId {
  return id in IMPORTABLE_SOURCES;
}

function sourceIcon(setting: SourceSetting) {
  switch (setting.icon || setting.id) {
    case 'mic':
    case 'plaud':
      return <MicIcon className="h-4 w-4" />;
    case 'mail':
      return <MailIcon className="h-4 w-4" />;
    case 'calendar':
      return <CalendarIcon className="h-4 w-4" />;
    case 'book-open':
    case 'readwise':
      return <BookIcon className="h-4 w-4" />;
    case 'file-text':
    case 'notion':
      return <DocumentIcon className="h-4 w-4" />;
    case 'folder':
    case 'local_folder':
      return <FolderIcon className="h-4 w-4" />;
    default:
      return <NotebookIcon className="h-4 w-4" />;
  }
}

function statusDotClass(status: SourceEffectiveStatus): 'ok' | 'warn' | 'off' {
  if (status === 'flowing' || status === 'connected') return 'ok';
  if (status === 'paused' || status === 'reauthorization_required') return 'warn';
  return 'off';
}

function statusChipClass(status: SourceEffectiveStatus): string {
  if (status === 'flowing' || status === 'connected') return 'chip-tag ok';
  if (status === 'paused' || status === 'reauthorization_required') return 'chip-tag warn';
  return 'chip-tag';
}

function statusLabel(status: SourceEffectiveStatus, t: (k: string) => string): string {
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

function watchedKindLabel(kind: string, t: (k: string) => string): string {
  switch (kind) {
    case 'auto':
      return t('memory.ui.wFolderKindAuto');
    case 'local_folder':
      return t('memory.ui.wFolderKindLocal');
    case 'calendar':
      return t('memory.ui.wFolderKindCalendar');
    case 'readwise':
      return 'Readwise';
    case 'notion':
      return 'Notion';
    default:
      return t('memory.ui.wFolderKindAuto');
  }
}

function basenameOf(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

export function OfficialSourcesSection({
  data,
  onSelectSource,
  onChanged,
}: {
  data: Data;
  onSelectSource?: (id: string) => void;
  onChanged?: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [importingId, setImportingId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, SourceImportResult>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (!data.sourceSettings.length) return null;

  async function handleImport(sourceId: SourceImportSourceId) {
    if (importingId) return;
    setErrors((prev) => ({ ...prev, [sourceId]: '' }));
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: sourceId, extensions: IMPORTABLE_SOURCES[sourceId] }],
      });
      if (typeof selected !== 'string' || !selected.trim()) return;
      setImportingId(sourceId);
      const res = await memoryWave3Client.sourceImport({
        sourceId,
        filePath: selected,
        fileName: basenameOf(selected),
      });
      setResults((prev) => ({ ...prev, [sourceId]: res }));
      if (onChanged) await onChanged();
    } catch (err) {
      setErrors((prev) => ({ ...prev, [sourceId]: memoryWave3ErrorText(err, t) }));
    } finally {
      setImportingId(null);
    }
  }

  return (
    <section className="sec-block" data-testid="official-sources-grid">
      <div className="sec-hd">
        <h3>
          {t('memory.ui.officialSourcesTitle')}{' '}
          <span className="cnt">{data.sourceSettings.length}</span>
        </h3>
      </div>
      <div className="plug-overview-grid">
        {data.sourceSettings.map((setting) => {
          const importable = isImportableSource(setting.id);
          const navigable =
            setting.id === 'plaud' || setting.id === 'record' || setting.id === 'mail';
          const result = results[setting.id];
          const errMsg = errors[setting.id];
          return (
            <article className="mcard flex flex-col gap-2.5" key={setting.id}>
              <div className="flex items-center gap-2.5">
                <span className="hero-glyph">{sourceIcon(setting)}</span>
                <div className="min-w-0 flex-1">
                  <div className="acct-name truncate">{setting.name}</div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                    <span className="chip-tag ro">
                      {setting.mode === 'live'
                        ? t('memory.ui.sourceModeLive')
                        : t('memory.ui.sourceModeArchive')}
                    </span>
                    {setting.version && (
                      <span className="mut text-xs num">v{setting.version}</span>
                    )}
                  </div>
                </div>
                <span className={statusChipClass(setting.effectiveStatus)}>
                  <i className={`sdot ${statusDotClass(setting.effectiveStatus)}`} />
                  {statusLabel(setting.effectiveStatus, t)}
                </span>
              </div>

              {setting.complianceNote && (
                <p className="mut text-xs">{setting.complianceNote}</p>
              )}

              {result && (
                <div
                  data-testid={`source-import-result-${setting.id}`}
                  role="status"
                  className="mcard compact text-xs sec-ink num"
                >
                  {t('memory.ui.sourceImportStats', {
                    added: result.added,
                    updated: result.updated,
                    unchanged: result.unchanged,
                  })}
                  {result.diagnostics.length > 0 && (
                    <div className="mut mt-1">
                      {t('memory.ui.sourceImportDiagnostics', {
                        count: result.diagnostics.length,
                      })}
                    </div>
                  )}
                </div>
              )}

              {errMsg && (
                <p role="alert" className="text-xs err-ink">
                  {errMsg}
                </p>
              )}

              <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-1">
                {navigable && onSelectSource && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onSelectSource(setting.id)}
                  >
                    {t('memory.ui.view')}
                  </button>
                )}
                {importable && (
                  <button
                    type="button"
                    data-testid={`source-import-btn-${setting.id}`}
                    className="btn sm pri"
                    disabled={importingId === setting.id}
                    onClick={() => void handleImport(setting.id as SourceImportSourceId)}
                  >
                    <UploadIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    {importingId === setting.id
                      ? t('memory.ui.loading')
                      : t('memory.ui.sourceImportBtn')}
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

export function WatchedFoldersSection({
  data,
  onChanged,
}: {
  data: Data;
  onChanged?: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [folders, setFolders] = useState<WatchedFolderConfig[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  const [addOpen, setAddOpen] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [kindInput, setKindInput] = useState<WatchedFolderSourceKind>('auto');
  const [scanImmediately, setScanImmediately] = useState(true);
  const [busy, setBusy] = useState(false);

  const [removingId, setRemovingId] = useState<string | null>(null);
  const [retainArchived, setRetainArchived] = useState(true);

  const loadFolders = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await memoryWave3Client.watchedFolderList();
      setFolders(Array.isArray(res?.folders) ? res.folders : []);
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  async function pickDirectory() {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (typeof selected === 'string' && selected.trim()) {
        setPathInput(selected);
        if (!labelInput.trim()) {
          setLabelInput(basenameOf(selected));
        }
      }
    } catch {
      setErrorMsg(t('memory.failed'));
    }
  }

  async function handleAdd() {
    const trimmedPath = pathInput.trim();
    if (!trimmedPath || busy) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await memoryWave3Client.watchedFolderAdd({
        path: trimmedPath,
        label: labelInput.trim() || undefined,
        sourceKind: kindInput,
        scanImmediately,
      });
      if (res?.folder) {
        setFolders((prev) => [
          ...prev.filter((f) => f.folderId !== res.folder.folderId),
          res.folder,
        ]);
      }
      setAddOpen(false);
      setPathInput('');
      setLabelInput('');
      setKindInput('auto');
      setStatusMsg(
        res?.scan
          ? t('memory.ui.wFolderScanDone', {
              added: res.scan.added,
              updated: res.scan.updated,
              unchanged: res.scan.unchanged,
            })
          : t('memory.ui.saved'),
      );
      if (onChanged) await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggle(folder: WatchedFolderConfig) {
    if (busy) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await memoryWave3Client.watchedFolderSetEnabled(
        folder.folderId,
        !folder.enabled,
      );
      if (res?.folder) {
        setFolders((prev) =>
          prev.map((f) => (f.folderId === folder.folderId ? res.folder : f)),
        );
      }
      if (onChanged) await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function handleScan(folderId?: string) {
    if (busy) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await memoryWave3Client.watchedFolderScan(folderId);
      setStatusMsg(
        t('memory.ui.wFolderScanDone', {
          added: res?.added ?? 0,
          updated: res?.updated ?? 0,
          unchanged: res?.unchanged ?? 0,
        }),
      );
      await loadFolders();
      if (onChanged) await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmRemove(folderId: string) {
    if (busy) return;
    setBusy(true);
    setErrorMsg('');
    try {
      await memoryWave3Client.watchedFolderRemove(folderId, retainArchived);
      setFolders((prev) => prev.filter((f) => f.folderId !== folderId));
      setRemovingId(null);
      setRetainArchived(true);
      setStatusMsg(t('memory.ui.wFolderRemovedNotice'));
      if (onChanged) await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  const totalCount = folders.length || data.watchedFoldersSummary.totalFolders;

  return (
    <section className="sec-block" data-testid="watched-folders-section">
      <div className="sec-hd">
        <h3>
          {t('memory.ui.wFolderTitle')} <span className="cnt">{totalCount}</span>
        </h3>
        <div className="sp flex-1" />
        <button
          type="button"
          className="btn sm"
          disabled={busy || folders.length === 0}
          onClick={() => void handleScan(undefined)}
        >
          <RefreshIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('memory.ui.wFolderScanAll')}
        </button>
        <button
          type="button"
          data-testid="watched-folder-add-open"
          className="btn sm pri"
          onClick={() => setAddOpen((prev) => !prev)}
        >
          <FolderPlusIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('memory.ui.wFolderAddBtn')}
        </button>
      </div>

      {errorMsg && (
        <div role="alert" className="mcard compact err-accent text-xs err-ink">
          {errorMsg}
        </div>
      )}
      {statusMsg && (
        <div role="status" className="mcard compact text-xs sec-ink num">
          {statusMsg}
        </div>
      )}

      {addOpen && (
        <div className="mcard flex flex-col gap-3" data-testid="watched-folder-add-form">
          <div className="flex flex-wrap items-center gap-2">
            <input
              data-testid="watched-folder-path-input"
              className="inp flex-1 min-w-[200px]"
              placeholder={t('memory.ui.wFolderPathPlaceholder')}
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
            />
            <button type="button" className="btn sm" onClick={() => void pickDirectory()}>
              {t('memory.ui.wFolderChooseDir')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              data-testid="watched-folder-label-input"
              className="inp flex-1 min-w-[160px]"
              placeholder={t('memory.ui.wFolderLabelPlaceholder')}
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
            />
            <CustomSelect
              ariaLabel={t('memory.ui.wFolderKindLabel')}
              value={kindInput}
              options={[
                { value: 'auto', label: t('memory.ui.wFolderKindAuto') },
                { value: 'local_folder', label: t('memory.ui.wFolderKindLocal') },
                { value: 'calendar', label: t('memory.ui.wFolderKindCalendar') },
                { value: 'readwise', label: 'Readwise' },
                { value: 'notion', label: 'Notion' },
              ]}
              onChange={(v) => setKindInput(v as WatchedFolderSourceKind)}
            />
            <label className="mem-privacy-pill">
              <input
                type="checkbox"
                checked={scanImmediately}
                onChange={(e) => setScanImmediately(e.target.checked)}
              />
              {t('memory.ui.wFolderScanImmediately')}
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn sm" onClick={() => setAddOpen(false)}>
              {t('memory.ui.cancel')}
            </button>
            <button
              type="button"
              data-testid="watched-folder-add-submit"
              className="btn sm pri"
              disabled={!pathInput.trim() || busy}
              onClick={() => void handleAdd()}
            >
              {t('memory.ui.add')}
            </button>
          </div>
        </div>
      )}

      {loading && folders.length === 0 ? (
        <p className="mut text-xs">{t('memory.ui.loading')}</p>
      ) : folders.length === 0 ? (
        <div className="mcard empty-card compact">
          <span className="empty-glyph">
            <FolderIcon className="h-5 w-5" />
          </span>
          <p className="empty-title">{t('memory.ui.wFolderEmpty')}</p>
          <p className="empty-sub">{t('memory.ui.wFolderEmptyHint')}</p>
        </div>
      ) : (
        <div className="card-stack">
          {folders.map((folder) => (
            <article className="mcard compact flex flex-col gap-2" key={folder.folderId}>
              <div className="flex flex-wrap items-center gap-2">
                <FolderIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                <strong className="text-sm font-semibold truncate">{folder.label}</strong>
                <span className="chip-tag ro">{watchedKindLabel(folder.sourceKind, t)}</span>
                <span className={folder.enabled ? 'chip-tag ok' : 'chip-tag'}>
                  {folder.enabled ? t('memory.ui.enabled') : t('memory.ui.paused')}
                </span>
                <div className="sp flex-1" />
                <button
                  type="button"
                  data-testid={`watched-folder-toggle-${folder.folderId}`}
                  className="settings-switch"
                  role="switch"
                  aria-label={folder.label}
                  aria-checked={folder.enabled}
                  disabled={busy}
                  onClick={() => void handleToggle(folder)}
                >
                  <span />
                </button>
                <button
                  type="button"
                  data-testid={`watched-folder-scan-${folder.folderId}`}
                  className="btn sm"
                  disabled={busy}
                  onClick={() => void handleScan(folder.folderId)}
                >
                  {t('memory.ui.wFolderScanNow')}
                </button>
                <button
                  type="button"
                  data-testid={`watched-folder-remove-${folder.folderId}`}
                  className="ib sm dan"
                  aria-label={t('memory.ui.wFolderRemoveBtn')}
                  disabled={busy}
                  onClick={() => {
                    setRemovingId(folder.folderId);
                    setRetainArchived(true);
                  }}
                >
                  <TrashIcon className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs mut num">
                <span className="mem-card-src">{folder.path}</span>
                <span>{t('memory.ui.wFolderFileCount', { count: folder.fileCount })}</span>
                {folder.lastScanAtMs && (
                  <span>
                    {t('memory.ui.wFolderLastScan', {
                      time: new Date(folder.lastScanAtMs).toLocaleString(),
                    })}
                  </span>
                )}
              </div>

              {removingId === folder.folderId && (
                <div className="mcard compact err-accent flex flex-col gap-2 mt-1">
                  <p className="sec-ink text-xs">{t('memory.ui.wFolderRemoveConfirmDesc')}</p>
                  <label className="inline-flex items-center gap-2 text-xs sec-ink">
                    <input
                      type="checkbox"
                      checked={retainArchived}
                      onChange={(e) => setRetainArchived(e.target.checked)}
                    />
                    {t('memory.ui.wFolderRetainArchived')}
                  </label>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setRemovingId(null)}
                    >
                      {t('memory.ui.cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="watched-folder-remove-confirm"
                      className="btn sm pri"
                      disabled={busy}
                      onClick={() => void handleConfirmRemove(folder.folderId)}
                    >
                      {t('memory.ui.wFolderRemoveConfirmBtn')}
                    </button>
                  </div>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
