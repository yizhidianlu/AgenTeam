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
  type Preview,
  type Profile,
  type Row,
  type Run,
} from './memoryModel';
// Official provider marks from the bundled model-icons collection.
import claude from '@/assets/model-icons/claude-color.svg';
import gemini from '@/assets/model-icons/gemini-color.svg';
import doubao from '@/assets/model-icons/doubao-color.svg';
import qwen from '@/assets/model-icons/qwen-color.svg';
import openai from '@/assets/model-icons/openai.svg';

const models: Record<string, string> = {
  ChatGPT: openai,
  Claude: claude,
  Gemini: gemini,
  qwen: qwen,
  doubao: doubao,
  other: '',
};

export function ImportWizard({ run }: { run: Run }) {
  const { t } = useTranslation('launcher');
  const [source, choose] = useState('');
  const [text, set] = useState('');
  const [path, file] = useState('');
  const [preview, show] = useState<Preview>();
  const [message, report] = useState('');
  const input = path ? { filePath: path } : { text };
  const fresh = preview?.items.filter((i) => !i.duplicateOf) ?? [];
  async function attempt(task: () => Promise<void>) {
    report('');
    try {
      await task();
    } catch {
      report(t('memory.ui.readError'));
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="steps-bar">
        <span className={!source ? 'cur' : ''}>{t('memory.ui.choose')}</span>
        <span>→</span>
        <span className={source && !preview ? 'cur' : ''}>{t('memory.ui.content')}</span>
        <span>→</span>
        <span className={preview ? 'cur' : ''}>{t('memory.ui.previewTitle')}</span>
      </div>
      <h2>
        {!source ? t('memory.ui.choose') : !preview ? t('memory.ui.content') : t('memory.ui.previewTitle')}
      </h2>
      {!source ? (
        <div className="src-grid">
          {Object.entries(models).map(([name, icon]) => (
            <button className="src-card" key={name} onClick={() => choose(name)}>
              {icon && <img width={22} height={22} alt="" src={icon} />}
              <span>{['qwen', 'doubao', 'other'].includes(name) ? t('memory.ui.' + name) : name}</span>
            </button>
          ))}
        </div>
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
              <article
                className={`mcard compact${item.flags.length > 0 ? ' err-accent' : ''}`}
                key={index}
              >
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
          <div className="flex items-center gap-2">
            <button
              className="btn sm"
              onClick={() => {
                choose('');
                file('');
                set('');
                report('');
              }}
            >
              {t('memory.ui.back')}
            </button>
            <span className="chip-tag ro">
              {['qwen', 'doubao', 'other'].includes(source) ? t('memory.ui.' + source) : source}
            </span>
            {source === 'Claude' && (
              <button
                className="btn sm"
                onClick={() =>
                  void attempt(async () => {
                    const p = await open({
                      multiple: false,
                      filters: [{ name: 'Claude', extensions: ['zip', 'json', 'md'] }],
                    });
                    if (typeof p === 'string') file(p);
                  })
                }
              >
                {t('memory.ui.file')}
              </button>
            )}
          </div>
          {path ? (
            <div className="mcard compact flex items-center justify-between gap-2">
              <span className="mem-card-src">{path}</span>
              <button className="btn sm" onClick={() => file('')}>
                {t('memory.ui.pasteInstead')}
              </button>
            </div>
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
            </>
          )}
          <div className="flex justify-end">
            <button
              className="btn pri mem-primary"
              disabled={!path && !text.trim()}
              onClick={() =>
                void attempt(async () => show(await center<Preview>('external_preview', input)))
              }
            >
              {t('memory.ui.preview')}
            </button>
          </div>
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
      decide: (yes: boolean, owner: string) =>
        center(yes ? 'candidate_approve' : 'candidate_dismiss', {
          id: c.id,
          owner,
        }),
    })),
    ...data.rows
      .filter((r) => r.state === 'pending')
      .map((r) => ({
        id: r.id,
        text: r.text || r.title,
        kind: 'source',
        unsafe: false,
        decide: (yes: boolean, owner: string) => center(yes ? 'approve' : 'dismiss', { id: r.id, owner }),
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
}: {
  data: Data;
  run: Run;
  merge: (r: Row | Profile) => void;
  inspect: (value: string) => void;
  filter: string;
  setFilter: (v: string) => void;
}) {
  const { t } = useTranslation('launcher');
  const [owners, assign] = useState<Record<string, string>>({});
  const [selected, select] = useState<string[]>([]);
  const rows = queue(data).filter((i) => filter === 'all' || filter === i.kind);
  const conflictItems = ['all', 'conflict'].includes(filter) ? conflicts(data) : [];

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
        <div className="sp" />
        <div className="pills mem-pills">
          {['all', 'profile', 'external', 'source', 'conflict'].map((k) => (
            <button className="pill" key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
              {t('memory.ui.' + k)}
            </button>
          ))}
        </div>
      </div>

      <div className="card-stack">
        {rows.map((i) => (
          <article
            className={`mcard cand-card ${i.unsafe ? 'err-accent' : 'warm-accent'}`}
            key={i.id}
          >
            <div className="cand-card-row">
              {i.unsafe ? (
                <span className="chip-tag err mem-warn">{t('memory.ui.suspicious')}</span>
              ) : (
                <input
                  className="cand-chk"
                  type="checkbox"
                  aria-label={t('memory.ui.select') + ' ' + i.text}
                  checked={selected.includes(i.id)}
                  onChange={(e) =>
                    select(e.target.checked ? [...selected, i.id] : selected.filter((id) => id !== i.id))
                  }
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="d-prose">
                  {'section' in i &&
                    typeof i.section === 'string' &&
                    t('memory.ui.' + sections[i.section]) + ' · '}
                  {i.text}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!i.unsafe && (
                <>
                  <div
                    className={
                      owners[i.id] ? '' : 'rounded-lg border border-dashed border-[var(--line-strong)]'
                    }
                  >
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
                    onClick={() => void run(() => i.decide(true, owners[i.id]))}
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
        ))}

        {conflictItems.map((c) => {
          const isProfile = 'identity' in c;
          const currentText = isProfile ? c.body : c.lockedText;
          const nextText = isProfile ? c.external : c.text;
          return (
            <article
              className="mcard cand-card warn-accent"
              key={isProfile ? c.identity : c.id}
            >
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
              {(currentText || nextText) && (
                <div className="cand-inline-diff">
                  <div className="cand-diff-box">
                    <strong>{t('memory.ui.old')}</strong>
                    <p className="clamp2">{currentText || '—'}</p>
                  </div>
                  <div className="cand-diff-box">
                    <strong>{t('memory.ui.incoming')}</strong>
                    <p className="clamp2">{nextText || '—'}</p>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      <div className="batch-bar">
        <button
          className="btn sm pri"
          disabled={!picked.length || !picked.every(valid)}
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
      <div className="diff-cols">
        <div className="diff-pane">
          <h4>{t('memory.ui.old')}</h4>
          <p>{current}</p>
        </div>
        <div className="diff-pane">
          <h4>{t('memory.ui.incoming')}</h4>
          <p>{next}</p>
        </div>
      </div>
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
        <button
          disabled={!text.trim()}
          className="btn sm pri mem-primary"
          onClick={() => resolve('merge')}
        >
          {t('memory.ui.merge')}
        </button>
      </div>
    </div>
  );
}
