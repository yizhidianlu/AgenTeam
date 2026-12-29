import { KNOWLEDGE_ERROR_CODES } from '../../../shared/knowledge';
import CustomSelect from '@/components/CustomSelect';
import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { knowledgeClient } from './knowledgeClient';
import { memoryCurator, type MemoryUndoReceipt } from './memoryCurator';
import {
  lockMemoryVault,
  type AutoRoundItem,
  type AutoRoundUndoReceipt,
} from './memoryModel';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

type Tab = 'activity' | 'privacy';
type History = Awaited<ReturnType<typeof memoryCurator.history>>;
type Privacy = {
  locked: boolean;
  protected: boolean;
  hits: number;
  fields: Record<string, string[]>;
  retention: Record<string, number>;
};
type Request = Record<string, unknown>;
function command<T>(request: Request) {
  return invoke<T>('memory_center', { request });
}
const control =
  'rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)]';
const button =
  'rounded-lg px-2.5 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50';
function logFailure(cause: unknown) {
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : cause;
  console.warn('[MemoryCenter]', KNOWLEDGE_ERROR_CODES.find((value) => value === code) ?? 'unknown');
}

const retryStyle =
  'rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-3 py-1.5 text-sm text-[var(--button-secondary-text)] hover:bg-[var(--button-secondary-bg-hover)]';
const row = 'flex flex-wrap items-center gap-2 border-b border-[var(--line)] py-4';
function useLabels() {
  const { t } = useTranslation('launcher');
  return (key: string) => t('memory.' + key);
}

export function MemoryAccess({ agent }: { agent: string }) {
  const l = useLabels();
  const [value, set] = useState<{ enabled: boolean; shared: boolean }>();
  const [failed, fail] = useState(false);
  const [busy, wait] = useState(false);
  const update = useCallback(
    async (enabled?: boolean) => {
      wait(true);
      fail(false);
      try {
        const result = await command<{ enabled: boolean; shared: boolean }>({
          action: 'access',
          agent,
          enabled,
        });
        if (typeof result?.enabled === 'boolean') set(result);
      } catch (cause) {
        logFailure(cause);
        fail(true);
      } finally {
        wait(false);
      }
    },
    [agent],
  );
  useEffect(() => {
    void update();
  }, [update]);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          disabled={busy || !value}
          checked={value?.enabled ?? true}
          onChange={(e) => void update(e.target.checked)}
        />
        {l('access')}
      </label>
      {value?.shared && <span className="text-xs text-[var(--ink-muted)]">{l('shared')}</span>}
      {failed && (
        <button type="button" className={retryStyle} onClick={() => void update()}>
          {l('retry')}
        </button>
      )}
    </div>
  );
}

export function Panel({
  tab,
  source,
  policy = false,
  onUpdated,
}: {
  tab: Tab;
  source?: string;
  policy?: boolean;
  onUpdated: () => void;
}) {
  const { t } = useTranslation('launcher');
  const l = useLabels();
  const [history, setHistory] = useState<History>();
  const [autoRounds, setAutoRounds] = useState<AutoRoundItem[]>([]);
  const [autoUndoReceipt, setAutoUndoReceipt] = useState<AutoRoundUndoReceipt>();
  const [privacy, setPrivacy] = useState<Privacy>();
  const [feeds, setFeeds] = useState<Awaited<ReturnType<typeof knowledgeClient.listFeeds>>>([]);
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [loaded, ready] = useState(false);
  const [detail, show] = useState<string>();
  const [password, pass] = useState('');
  const [receipt, report] = useState<MemoryUndoReceipt>();
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++generation.current;
    show(undefined);
    try {
      if (tab === 'activity') {
        const [h, recent] = await Promise.all([
          memoryCurator.history().catch(() => undefined),
          policy
            ? Promise.resolve(undefined)
            : command<{ items?: AutoRoundItem[] }>({ action: 'recent_changes' }).catch(
                () => undefined,
              ),
        ]);
        if (seq === generation.current) {
          if (h) setHistory(h);
          setAutoRounds(Array.isArray(recent?.items) ? recent.items : []);
          if (!h && !recent) {
            ready(false);
            fail('failed');
            return;
          }
        }
      } else if (tab === 'privacy') {
        const [p, f] = await Promise.all([
          command<Privacy>({ action: 'privacy' }),
          knowledgeClient.listFeeds(),
        ]);
        if (seq === generation.current) {
          setPrivacy(p);
          setFeeds(f);
        }
      }
      if (seq === generation.current) {
        ready(true);
        fail('');
      }
    } catch (cause) {
      logFailure(cause);
      if (seq === generation.current) {
        ready(false);
        fail('failed');
      }
    }
  }, [tab, policy]);
  useEffect(() => {
    const token = generation;
    void refresh();
    return () => {
      token.current++;
    };
  }, [refresh]);
  useKnowledgeChangeSubscription(() => {
    void refresh();
  });
  async function change(fn: () => Promise<unknown>) {
    if (busy) return;
    wait(true);
    fail('');
    try {
      if ((await fn()) === false) throw Error();
      onUpdated();
      await refresh();
    } catch (cause) {
      logFailure(cause);
      fail('failed');
    } finally {
      wait(false);
    }
  }
  function action(key: string, fn: () => Promise<unknown>) {
    return (
      <button type="button" className={button} disabled={busy} onClick={() => void change(fn)}>
        {key === 'undoRound' ? t('memory.ui.undo') : l(key)}
      </button>
    );
  }
  function evidence(id: string, label: string) {
    return (
      <button type="button" key={id} className={button + ' underline'} onClick={() => void read(id)}>
        {label}
      </button>
    );
  }
  async function read(id: string) {
    const seq = ++generation.current;
    fail('');
    show(undefined);
    try {
      const text = await command<string>({ action: 'read', id });
      if (seq === generation.current) {
        if (text == null) {
          const state = await command<Privacy>({ action: 'privacy' });
          if (seq === generation.current) fail(state.locked ? 'locked' : 'noRaw');
        } else show(text);
      }
    } catch (cause) {
      logFailure(cause);
      fail('failed');
    }
  }

  function vault() {
    return (
      <form
        className={row}
        onSubmit={(e) => {
          e.preventDefault();
          void change(() => lockMemoryVault(password));
          pass('');
        }}
      >
        <input
          autoComplete="off"
          type="password"
          required
          value={password}
          aria-label={l('password')}
          placeholder={l('password')}
          className={control}
          onChange={(e) => pass(e.target.value)}
        />
        <button className={button} disabled={busy}>
          {l(privacy && !privacy.protected ? 'setPassword' : 'unlock')}
        </button>
      </form>
    );
  }
  return (
    <section className="h-full overflow-auto px-4 pb-10">
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-[var(--line)] py-4">
          <span>{l(error)}</span>
          {error === 'locked' ? (
            vault()
          ) : (
            <button type="button" className={retryStyle} onClick={() => void refresh()}>
              {l('retry')}
            </button>
          )}
        </div>
      )}
      {detail !== undefined && (
        <dialog
          open
          className="sticky top-0 z-10 max-h-80 w-full overflow-auto rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4 text-[var(--ink)]"
        >
          <button className={button} onClick={() => show(undefined)}>
            {l('close')}
          </button>
          <p className="whitespace-pre-wrap break-words">{detail}</p>
        </dialog>
      )}
      {loaded && (history || autoRounds.length > 0) && (
        <>
          {policy && history ? (
            <div className={row}>
              <label>
                {l('budget')} {history.used} /{' '}
                <input
                  className={control + ' w-28'}
                  type="number"
                  min={0}
                  key={history.policy.dailyBudget}
                  defaultValue={history.policy.dailyBudget}
                  onBlur={(e) => {
                    const dailyBudget = e.target.valueAsNumber;
                    if (
                      Number.isSafeInteger(dailyBudget) &&
                      dailyBudget >= 0 &&
                      dailyBudget !== history.policy.dailyBudget
                    )
                      void change(() =>
                        memoryCurator.configure({
                          ...history.policy,
                          dailyBudget,
                        }),
                      );
                  }}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={history.policy.localRulesOnly}
                  onChange={(e) =>
                    void change(() =>
                      memoryCurator.configure({
                        ...history.policy,
                        localRulesOnly: e.target.checked,
                      }),
                    )
                  }
                />{' '}
                {l('local')}
              </label>
            </div>
          ) : (
            <>
              {autoUndoReceipt && (
                <div role="status" className="mcard compact mb-3 flex flex-col gap-1.5">
                  <p className="text-sm font-medium num">
                    {t('memory.ui.autoRoundUndoSummary', {
                      undone: autoUndoReceipt.undoneBlocks,
                      locked: autoUndoReceipt.skippedUserLocked.length,
                      external: autoUndoReceipt.skippedExternalEdits.length,
                      conflicts: autoUndoReceipt.conflicts.length,
                    })}
                  </p>
                  {autoUndoReceipt.skippedUserLocked.length > 0 && (
                    <p className="text-xs text-[var(--ink-secondary)]">
                      {l('skippedUserLocked')}：{autoUndoReceipt.skippedUserLocked.join(' · ')}
                    </p>
                  )}
                  {autoUndoReceipt.skippedExternalEdits.length > 0 && (
                    <p className="text-xs text-[var(--ink-secondary)]">
                      {t('memory.ui.skippedExternalEdits')}：
                      {autoUndoReceipt.skippedExternalEdits.join(' · ')}
                    </p>
                  )}
                  {autoUndoReceipt.conflicts.length > 0 && (
                    <p className="text-xs text-[var(--error)]">
                      {l('conflicts')}：{autoUndoReceipt.conflicts.join(' · ')}
                    </p>
                  )}
                </div>
              )}

              {autoRounds.length > 0 && (
                <div className="card-stack mb-4">
                  {autoRounds.map((round) => {
                    const kindLabel =
                      round.kind === 'memory_gardener'
                        ? t('memory.ui.roundKindGardener')
                        : round.kind === 'memory_molt'
                          ? t('memory.ui.roundKindMolt')
                          : t('memory.ui.roundKindAutoUpdate');
                    return (
                      <article className="mcard compact flex flex-col gap-2" key={round.roundId}>
                        <div className="flex flex-wrap items-center gap-2">
                          <strong className="text-sm font-semibold">{round.teamName}</strong>
                          <span className="chip-tag">{kindLabel}</span>
                          {round.undone && (
                            <span className="chip-tag ro">{t('memory.ui.roundUndone')}</span>
                          )}
                          <div className="sp flex-1" />
                          <span className="mut text-xs num">
                            {new Date(round.finishedAt ?? round.startedAt).toLocaleString()}
                          </span>
                          <button
                            type="button"
                            className="btn sm"
                            disabled={busy || round.undone}
                            onClick={() =>
                              void change(async () => {
                                const res = await command<AutoRoundUndoReceipt>({
                                  action: 'undo_auto_round',
                                  roundId: round.roundId,
                                });
                                setAutoUndoReceipt(res);
                              })
                            }
                          >
                            {l('undo')}
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--ink-secondary)] num">
                          <span>
                            {t('memory.ui.roundCounts', {
                              added: round.addedCount,
                              updated: round.updatedCount,
                            })}
                          </span>
                          <span>
                            {t('memory.ui.roundRestoredLocks', { count: round.restoredLocks })}
                          </span>
                        </div>
                        {round.undoReceipt && (
                          <p className="mut text-xs num">
                            {t('memory.ui.autoRoundUndoSummary', {
                              undone: round.undoReceipt.undoneBlocks,
                              locked: round.undoReceipt.skippedUserLocked.length,
                              external: round.undoReceipt.skippedExternalEdits.length,
                              conflicts: round.undoReceipt.conflicts.length,
                            })}
                          </p>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}

              {receipt && <p>{t('memory.ui.receipt', { locked: receipt.skippedUserLocked.length })}</p>}
              {receipt && (
                <div role="status">
                  {(['skippedUserLocked', 'missing', 'conflicts'] as const).map(
                    (key) =>
                      receipt[key].length > 0 && (
                        <p className="py-2" key={key}>
                          {l(key)}{' '}
                          {receipt[key]
                            .map(
                              (id) =>
                                history?.rounds.flatMap((r) => r.changes).find((c) => c.id === id)?.after
                                  .text ?? l('unavailable'),
                            )
                            .join(' · ')}
                        </p>
                      ),
                  )}
                </div>
              )}
              {!autoRounds.length && !(history?.rounds.length ?? 0) && <p>{l('empty')}</p>}
              {history?.rounds.map((r) => (
                <article key={r.roundId}>
                  <div className={row}>
                    <strong className="flex-1">{new Date(r.at).toLocaleString()}</strong>
                    {action('undoRound', async () => report(await memoryCurator.undo(r.roundId)))}
                  </div>
                  {r.changes.map((c) => (
                    <div className={row} key={c.id}>
                      <span className="flex-1 break-words">{c.after.text}</span>
                      {Object.keys(c.after.refs).map((id, n) => evidence(id, l('evidence') + ' ' + (n + 1)))}
                      {action('undo', async () => report(await memoryCurator.undo(r.roundId, c.id)))}
                    </div>
                  ))}
                </article>
              ))}
            </>
          )}
        </>
      )}
      {loaded && privacy && (
        <>
          {feeds
            .filter((f) => f.id === source)
            .map((f) => (
              <article key={f.id} className={row}>
                <strong>{l(f.id)}</strong>
                <label>
                  {l('retention')}{' '}
                  <CustomSelect
                    ariaLabel={l('retention')}
                    disabled={busy}
                    value={String(privacy.retention[f.id] ?? 0)}
                    options={[0, 7, 30, 90, 365].map((n) => ({
                      value: String(n),
                      label: n ? n + ' ' + l('days') : l('forever'),
                    }))}
                    onChange={(days) =>
                      void change(() =>
                        command({
                          action: 'retention',
                          feed: f.id,
                          days: Number(days),
                        }),
                      )
                    }
                  />
                </label>
                <fieldset className="flex w-full flex-wrap gap-3">
                  <legend className="py-2 text-xs text-[var(--ink-muted)]">{l('redact')}</legend>
                  {['phone', 'email', 'address'].map((field) => {
                    const fields = privacy.fields[f.id] ?? [];
                    return (
                      <label key={field} className="mem-privacy-pill">
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={fields.includes(field)}
                          onChange={(e) =>
                            void change(() =>
                              invoke('memory_placeholder_fields', {
                                feed: f.id,
                                fields: e.target.checked
                                  ? [...fields, field]
                                  : fields.filter((x) => x !== field),
                              }),
                            )
                          }
                        />{' '}
                        {l(field)}
                      </label>
                    );
                  })}
                </fieldset>
              </article>
            ))}
          <div className={row}>
            {l('hard')} · {privacy.hits}
          </div>
          <div className={row}>
            {l('vault')} · {l(privacy.locked ? 'vaultLocked' : privacy.protected ? 'unlocked' : 'device')}
            {privacy.protected && !privacy.locked
              ? action('lock', () => lockMemoryVault(null))
              : vault()}
          </div>
        </>
      )}
    </section>
  );
}
