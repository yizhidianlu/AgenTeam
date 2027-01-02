import { digest } from './memoryDisplay';
import { CheckIcon } from '@/components/icons';
import { MemoryDiff } from './MemoryDiff';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import { open } from '@tauri-apps/plugin-dialog';
import { copyPlainText } from '@/utils/clipboard';
import {
  center,
  profile,
  sections,
  type Data,
  type ExternalArchiveImportPreview,
  type Preview,
  type Profile,
  type Row,
  type Run,
} from './memoryModel';
import { knowledgeErrorCode } from './knowledgeClient';
// Official provider marks from the bundled model-icons collection.
import claude from '@/assets/model-icons/claude-color.svg';
import deepseek from '@/assets/model-icons/deepseek-color.svg';
import gemini from '@/assets/model-icons/gemini-color.svg';
import doubao from '@/assets/model-icons/doubao-color.svg';
import qwen from '@/assets/model-icons/qwen-color.svg';
import openai from '@/assets/model-icons/openai.svg';

const models: Record<string, string> = {
  ChatGPT: openai,
  Claude: claude,
  'Chat Memo': '',
  DeepSeek: deepseek,
  Gemini: gemini,
  qwen: qwen,
  doubao: doubao,
  other: '',
};

const EXPORT_PACKAGE_PLATFORMS: Record<string, 'chatgpt' | 'claude' | 'chat_memo' | 'deepseek'> = {
  ChatGPT: 'chatgpt',
  Claude: 'claude',
  'Chat Memo': 'chat_memo',
  DeepSeek: 'deepseek',
};

function detectArchiveFormat(filePath: string): 'json' | 'md' {
  return filePath.toLowerCase().endsWith('.md') ? 'md' : 'json';
}

export function ImportWizard({ run, onArchiveImported }: { run: Run; onArchiveImported?: () => void }) {
  const { t } = useTranslation('launcher');
  const [source, choose] = useState('');
  const [mode, setMode] = useState<'paste' | 'archive'>('paste');
  const [text, set] = useState('');
  const [path, file] = useState('');
  const [preview, show] = useState<Preview>();
  const [archivePreview, setArchivePreview] = useState<ExternalArchiveImportPreview>();
  const [message, report] = useState('');
  const exportPlatform = EXPORT_PACKAGE_PLATFORMS[source];
  const input = path ? { filePath: path } : { text };
  const fresh = preview?.items.filter((i) => !i.duplicateOf) ?? [];
  const hasPreview = Boolean(preview || archivePreview);

  async function attempt(task: () => Promise<void>) {
    report('');
    try {
      await task();
    } catch (err) {
      const code = knowledgeErrorCode(err);
      if (code === 'KB_ACCESS_DENIED') report(t('memory.ui.archiveLockedHint'));
      else if (code === 'KB_LIMIT_EXCEEDED') report(t('knowledge.errors.KB_LIMIT_EXCEEDED'));
      else report(t('memory.ui.readError'));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="steps-bar">
        <span className={!source ? 'cur' : ''}>{t('memory.ui.choose')}</span>
        <span>→</span>
        <span className={source && !hasPreview ? 'cur' : ''}>{t('memory.ui.content')}</span>
        <span>→</span>
        <span className={hasPreview ? 'cur' : ''}>{t('memory.ui.previewTitle')}</span>
      </div>
      <h2>
        {!source ? t('memory.ui.choose') : !hasPreview ? t('memory.ui.content') : t('memory.ui.previewTitle')}
      </h2>
      {!source ? (
        <div className="src-grid">
          {Object.entries(models).map(([name, icon]) => (
            <button
              className="src-card"
              key={name}
              onClick={() => {
                choose(name);
                setMode('paste');
                file('');
                set('');
                show(undefined);
                setArchivePreview(undefined);
                report('');
              }}
            >
              {icon && <img width={22} height={22} alt="" src={icon} />}
              <span>{['qwen', 'doubao', 'other'].includes(name) ? t('memory.ui.' + name) : name}</span>
            </button>
          ))}
        </div>
      ) : archivePreview ? (
        <>
          <p className="mut text-xs num">
            {t('memory.ui.archiveImportPreviewStats', {
              count: archivePreview.conversations.length,
              diagnostics: archivePreview.diagnostics.length,
            })}
          </p>
          {archivePreview.diagnostics.length > 0 && (
            <div className="mcard compact warn-accent text-xs">
              {archivePreview.diagnostics.map((d, idx) => (
                <p key={idx}>
                  {d.code}
                  {d.fileName ? ` · ${d.fileName}` : ''}
                </p>
              ))}
            </div>
          )}
          <div className="card-stack max-h-64 overflow-y-auto">
            {archivePreview.conversations.map((conv) => (
              <article className="mcard compact" key={conv.archiveId}>
                <div className="flex items-center justify-between gap-2">
                  <strong className="truncate text-sm font-medium">{conv.title}</strong>
                  <span className="mut text-xs num">
                    {t('memory.ui.archiveMessagesCount', { count: conv.messageCount })}
                  </span>
                </div>
              </article>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <button className="btn sm" onClick={() => setArchivePreview(undefined)}>
              {t('memory.ui.back')}
            </button>
            <button
              disabled={!archivePreview.conversations.length || !exportPlatform}
              className="btn sm pri mem-primary"
              onClick={() =>
                void run(async () => {
                  await center('external_archive_import', {
                    ...(path
                      ? { filePath: path, format: detectArchiveFormat(path) }
                      : { text, format: 'json' }),
                    platform: exportPlatform,
                    previewOnly: false,
                  });
                  onArchiveImported?.();
                })
              }
            >
              {t('memory.ui.saveToArchive')}
            </button>
          </div>
        </>
      ) : preview ? (
        <>
          <p className="mut text-xs num">
            {t('memory.ui.stats', {
              added: fresh.length,
              duplicates: preview.items.length - fresh.length,
              unsafe: preview.items.filter((i) => i.flags.length).length,
              filtered: preview.filteredSensitiveCount ?? 0,
              errors: preview.failures?.length ?? 0,
            })}
          </p>
          <div className="card-stack">
            {preview.items.map((item, index) => (
              <article className={`mcard compact${item.flags.length > 0 ? ' err-accent' : ''}`} key={index}>
                <div className="flex flex-wrap items-center gap-2">
                  {item.flags.length > 0 && (
                    <span className="chip-tag err mem-warn">{t('memory.ui.suspicious')}</span>
                  )}
                  {item.duplicateOf && <span className="chip-tag">{t('memory.ui.duplicate')}</span>}
                </div>
                <p className="mt-1 text-sm">{item.text}</p>
              </article>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <button className="btn sm" onClick={() => show(undefined)}>
              {t('memory.ui.back')}
            </button>
            <button
              disabled={!fresh.length}
              className="btn sm pri mem-primary"
              onClick={() => void run(() => center('external_stage', input))}
            >
              {t('memory.ui.stage')}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="btn sm"
              onClick={() => {
                choose('');
                file('');
                set('');
                setMode('paste');
                report('');
              }}
            >
              {t('memory.ui.back')}
            </button>
            <span className="chip-tag ro">
              {['qwen', 'doubao', 'other'].includes(source) ? t('memory.ui.' + source) : source}
            </span>
            {exportPlatform && (
              <div className="pills mem-pills ml-auto" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'paste'}
                  aria-pressed={mode === 'paste'}
                  className="pill"
                  onClick={() => {
                    setMode('paste');
                    file('');
                    report('');
                  }}
                >
                  {t('memory.ui.paste')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'archive'}
                  aria-pressed={mode === 'archive'}
                  className="pill"
                  onClick={() => {
                    setMode('archive');
                    report('');
                  }}
                >
                  {t('memory.ui.file')}
                </button>
              </div>
            )}
          </div>
          {mode === 'archive' && exportPlatform ? (
            <>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    void attempt(async () => {
                      const p = await open({
                        multiple: false,
                        filters: [{ name: source, extensions: ['zip', 'json', 'md'] }],
                      });
                      if (typeof p === 'string') file(p);
                    })
                  }
                >
                  {t('memory.ui.chooseExportFile')}
                </button>
                {path && <span className="mem-card-src">{path}</span>}
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  className="btn pri mem-primary"
                  disabled={!path}
                  onClick={() =>
                    void attempt(async () =>
                      setArchivePreview(
                        await center<ExternalArchiveImportPreview>('external_archive_import', {
                          filePath: path,
                          format: detectArchiveFormat(path),
                          platform: exportPlatform,
                          previewOnly: true,
                        }),
                      ),
                    )
                  }
                >
                  {t('memory.ui.preview')}
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                className="btn sm self-start"
                onClick={() =>
                  void attempt(async () => {
                    await copyPlainText(await center<string>('external_prompt_template'));
                    report(t('memory.ui.copied'));
                  })
                }
              >
                {t('memory.ui.copyPrompt')}
              </button>
              <textarea
                className="inp"
                aria-label={t('memory.ui.paste')}
                placeholder={t('memory.ui.paste')}
                value={text}
                onChange={(e) => set(e.target.value)}
              />
              <div className="flex justify-end">
                <button
                  className="btn pri mem-primary"
                  disabled={!text.trim()}
                  onClick={() =>
                    void attempt(async () => show(await center<Preview>('external_preview', { text })))
                  }
                >
                  {t('memory.ui.preview')}
                </button>
              </div>
            </>
          )}
        </>
      )}
      {message && (
        <p role="status" className="mut text-xs">
          {message}
        </p>
      )}
    </div>
  );
}

export function queue(data: Data) {
  const global = data.profiles.find((p) => p.global);
  return [
    ...data.candidates.map((c) => ({
      id: c.id,
      text: c.text,
      kind: 'external',
      unsafe: c.flags.length > 0,
      decide: (yes: boolean, owner: string, confirmWidenScope?: boolean) =>
        center(yes ? 'candidate_approve' : 'candidate_dismiss', {
          id: c.id,
          owner,
          ...(confirmWidenScope ? { confirmWidenScope: true } : {}),
        }),
    })),
    ...data.rows
      .filter((r) => r.state === 'pending')
      .map((r) => ({
        id: r.id,
        text: r.text || r.title,
        kind: 'source',
        unsafe: false,
        decide: (yes: boolean, owner: string, confirmWidenScope?: boolean) =>
          center(yes ? 'approve' : 'dismiss', {
            id: r.id,
            owner,
            ...(confirmWidenScope ? { confirmWidenScope: true } : {}),
          }),
      })),
    ...(global && !global.rolledBack && !global.conflict
      ? data.proposals.map(({ operationId, section, text }) => ({
          id: operationId,
          text,
          section,
          kind: 'profile',
          unsafe: false,
          decide: (yes: boolean) =>
            profile(global, yes ? 'approve' : 'reject', {
              operationId,
              section,
            }),
        }))
      : []),
  ];
}

export function conflicts(data: Data) {
  return [...data.rows.filter((r) => r.state === 'conflict'), ...data.profiles.filter((p) => p.conflict)];
}

export function Review({
  data,
  run,
  merge,
  inspect,
  filter,
  setFilter,
  onWidenScope,
}: {
  data: Data;
  run: Run;
  merge: (r: Row | Profile) => void;
  inspect: (value: string) => void;
  filter: string;
  setFilter: (v: string) => void;
  onWidenScope?: (retry: () => Promise<unknown>) => void;
}) {
  const { t } = useTranslation('launcher');
  const [owners, assign] = useState<Record<string, string>>({});
  const [selected, select] = useState<string[]>([]);
  const candidates = queue(data);
  const pendingConflicts = conflicts(data);
  const total = candidates.length + pendingConflicts.length;
  const rows = candidates.filter((i) => filter === 'all' || filter === i.kind);
  const conflictItems = ['all', 'conflict'].includes(filter) ? pendingConflicts : [];

  const sourceById = new Map(data.rows.map((r) => [r.id, r.feed]));
  function optionsFor(i: (typeof rows)[number]) {
    const feed = i.kind === 'source' ? sourceById.get(i.id) : undefined;
    if (feed === 'record' || feed === 'plaud') {
      const allowed = data.access.grants[feed]?.teamIds ?? [];
      return data.teams.filter((team) => allowed.includes(team.value.slice(5)));
    }
    const user = { value: 'user', label: t('memory.ui.user') };
    return i.kind === 'profile' ? [user] : [user, ...data.teams];
  }
  const picked = rows.filter((i) => !i.unsafe && selected.includes(i.id));
  const valid = (i: (typeof rows)[number]) =>
    !i.unsafe && optionsFor(i).some((t) => t.value === owners[i.id]);

  return (
    <div className="sec-block">
      <div className="mcard toolbar-card">
        <h2>{t('memory.ui.pending')}</h2>
        <span className={total ? 'chip-tag warn num' : 'chip-tag ro num'}>{total}</span>
        <div className="sp" />
        {total > 0 && (
          <div className="pills mem-pills">
            {['all', 'profile', 'external', 'source', 'conflict'].map((k) => (
              <button className="pill" key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                {t('memory.ui.' + k)}
              </button>
            ))}
          </div>
        )}
      </div>

      {!rows.length && !conflictItems.length && (
        <section className="mcard empty-card">
          <span className="empty-glyph">
            <CheckIcon className="h-5 w-5" />
          </span>
          <p className="empty-title">{t(total ? 'memory.ui.noPendingMatch' : 'memory.ui.noPending')}</p>
        </section>
      )}
      <div className="card-stack">
        {rows.map((i) => {
          const { title, summary } = digest(i.text, '', t);
          return (
            <article className={`mcard cand-card ${i.unsafe ? 'err-accent' : 'warm-accent'}`} key={i.id}>
              <div className="cand-card-row">
                {i.unsafe ? (
                  <span className="chip-tag err mem-warn">{t('memory.ui.suspicious')}</span>
                ) : (
                  <input
                    className="cand-chk"
                    type="checkbox"
                    aria-label={t('memory.ui.select') + ' ' + title}
                    checked={selected.includes(i.id)}
                    onChange={(e) =>
                      select(e.target.checked ? [...selected, i.id] : selected.filter((id) => id !== i.id))
                    }
                  />
                )}
                <div className="min-w-0 flex-1">
                  <h4 className="font-semibold">
                    {'section' in i &&
                      typeof i.section === 'string' &&
                      t('memory.ui.' + sections[i.section]) + ' · '}
                    {title}
                  </h4>
                  {summary && <p className="mem-card-desc">{summary}</p>}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {!i.unsafe && (
                  <>
                    <div>
                      <CustomSelect
                        ariaLabel={t('memory.ui.chooseOwner')}
                        value={owners[i.id] ?? ''}
                        placeholder={
                          optionsFor(i).length ? t('memory.ui.chooseOwner') : t('memory.ui.grantFirst')
                        }
                        options={optionsFor(i)}
                        onChange={(v) => assign({ ...owners, [i.id]: v })}
                      />
                    </div>
                    <button
                      disabled={!valid(i)}
                      className="btn sm pri mem-primary"
                      onClick={() =>
                        void run(async () => {
                          try {
                            await i.decide(true, owners[i.id]);
                          } catch (err) {
                            if (knowledgeErrorCode(err) === 'KB_ACCESS_DENIED' && onWidenScope) {
                              onWidenScope(() => i.decide(true, owners[i.id], true));
                              return;
                            }
                            throw err;
                          }
                        })
                      }
                    >
                      {t('memory.ui.approve')}
                    </button>
                  </>
                )}
                <button className="btn sm" onClick={() => void run(() => i.decide(false, ''))}>
                  {t('memory.ui.dismiss')}
                </button>
                <button className="btn sm gho" onClick={() => inspect(i.text)}>
                  {t('memory.ui.view')}
                </button>
              </div>
            </article>
          );
        })}

        {conflictItems.map((c) => {
          const isProfile = 'identity' in c;
          const currentText = isProfile ? c.body : c.lockedText;
          const nextText = isProfile ? c.external : c.text;
          return (
            <article className="mcard cand-card warn-accent" key={isProfile ? c.identity : c.id}>
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-sm font-semibold">
                  {isProfile ? c.teamName || t('memory.ui.me') : c.title}
                </strong>
                <span className="chip-tag warn mem-warn">{t('memory.ui.hasConflict')}</span>
                <div className="sp" />
                <button className="btn sm pri" onClick={() => merge(c)}>
                  {t('memory.ui.compare')}
                </button>
              </div>
              <MemoryDiff compact current={currentText} incoming={nextText} />
            </article>
          );
        })}
      </div>

      {picked.length > 0 && (
        <div className="batch-bar">
          <span className="flex-1">{t('memory.ui.pickedCount', { count: picked.length })}</span>
          <button
            className="btn sm pri"
            disabled={!picked.every(valid)}
            onClick={() =>
              void run(async () => {
                const batches = new Map<string, string[]>();
                for (const i of picked) {
                  const owner = owners[i.id];
                  if (i.kind === 'external') batches.set(owner, [...(batches.get(owner) ?? []), i.id]);
                  else await i.decide(true, owner);
                }
                for (const [owner, ids] of batches) await center('candidate_batch_approve', { ids, owner });
                select([]);
              })
            }
          >
            {t('memory.ui.batch')}
          </button>
        </div>
      )}
    </div>
  );
}

export function Merge({ item, run }: { item: Profile | Row; run: Run }) {
  const { t } = useTranslation('launcher');
  const current = 'identity' in item ? item.body : item.lockedText;
  const next = 'identity' in item ? item.external : item.text;
  const [text, set] = useState(current ?? '');
  function resolve(resolution: string) {
    void run(() =>
      center('resolve_conflict', {
        ...('identity' in item
          ? {
              identity: item.identity,
              expected: item.expected,
              version: item.version,
            }
          : { id: item.id, revision: item.revision }),
        resolution,
        text,
      }),
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <h2>{t('memory.ui.compare')}</h2>
      <MemoryDiff current={current} incoming={next} />
      <label className="flex flex-col gap-1 text-xs font-semibold text-[var(--ink-muted)]">
        {t('memory.ui.result')}
        <textarea className="inp" value={text} onChange={(e) => set(e.target.value)} />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <button className="btn sm" onClick={() => resolve('keep_locked')}>
          {t('memory.ui.keep')}
        </button>
        <button className="btn sm" disabled={!next} onClick={() => resolve('accept_external')}>
          {t('memory.ui.accept')}
        </button>
        <button disabled={!text.trim()} className="btn sm pri mem-primary" onClick={() => resolve('merge')}>
          {t('memory.ui.merge')}
        </button>
      </div>
    </div>
  );
}
