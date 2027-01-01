import { join } from '@tauri-apps/api/path';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PeerReviewCardPayload,
  PeerReviewDecisionAction,
  PeerReviewDraftRef,
} from '../../../shared/types/peer-review';

import {
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  ShieldAlertIcon,
  DocumentIcon,
  EditIcon,
  TeamIcon,
  UndoIcon,
} from '@/components/icons';
import Markdown from '@/components/Markdown';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { useNotifyRowLayoutChanged } from '@/context/ChatRowLayoutContext';
import { useFileAction } from '@/context/FileActionContext';
import { useTabApiOptional, useTabCoreStateOptional } from '@/context/TabContext';
import { getAgenteamDataDir } from '@/utils/appDataDir';

import { buildDecisionCardModel, decodeSelection, encodeSelection } from './decisionCardModel';
import {
  createTabTransport,
  isPeerReviewConflict,
  peerReviewErrorMessage,
  submitPeerReviewDecision,
} from './peerReviewClient';
import { formatPeerReviewAttemptError } from './peerReviewErrorMessage';
import { peerReviewRunStore, usePeerReviewRun } from './peerReviewRunStore';

import './decisionCard.css';
import { DecisionDraft } from './decisionCardDraft';

/**
 * Standalone host-tallied decision card. Selections are submitted to the
 * review host, which alone notifies the main session; this card never sends a
 * chat message itself.
 */
export function PeerReviewDecisionCard({ payload: initial }: { payload: PeerReviewCardPayload }) {
  const { t } = useTranslation('chat');
  const fieldId = useId();
  const tabApi = useTabApiOptional();
  const tabCore = useTabCoreStateOptional();
  const fileAction = useFileAction();
  const notifyLayout = useNotifyRowLayoutChanged();

  const run = usePeerReviewRun(initial.runId);
  const payload = run?.cardPayload ?? initial;
  const model = useMemo(() => buildDecisionCardModel(payload, run), [payload, run]);

  const workspacePath = tabApi?.agentDir;
  const sessionId = run?.callerSessionId ?? tabCore?.sessionId;
  const cold = tabCore?.isColdReadOnlyPreview === true;

  const [picks, setPicks] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [amending, setAmending] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState<PeerReviewDraftRef>();
  const [details, setDetails] = useState(payload.markdownFallback);
  const [tab, setTab] = useState(payload.markdownFallback ? 'originals' : '');
  const pane = useRef<HTMLDivElement>(null);

  const pendingSubmission = useRef<{ key: string; id: string } | null>(null);

  useEffect(() => {
    // The stored card can be older than the host's record, so always re-read once.
    void peerReviewRunStore.loadRun(initial.runId, workspacePath).catch(() => undefined);
  }, [initial.runId, workspacePath]);

  const decided = run?.phase === 'decided' && run.decisionState.status === 'decided';
  const open = !run || run.phase === 'wait_for_user';
  const canCommand = Boolean(workspacePath && sessionId);
  const editing = canCommand && (open || (decided && amending));

  const toggle = (value: boolean, set: (next: boolean) => void) => {
    notifyLayout(value ? 'expandable-container-collapse' : 'expandable-container-expand');
    set(!value);
  };

  const seatName = useCallback(
    (seatId: string) => {
      const known = run?.seats.find((seat) => seat.spec.seatId === seatId);
      if (known) return known.spec.displayName;
      const index = [...payload.participatingSeats, ...payload.absentSeats].indexOf(seatId);
      return index < 0
        ? t('peerReview.setup.lead')
        : t('peerReview.card.seat', { index: index + 1 });
    },
    [payload.absentSeats, payload.participatingSeats, run, t],
  );
  const seatNames = (ids: string[]) => ids.map(seatName).join(' + ');
  const seatIcon = (seatId: string) => {
    const spec = run?.seats.find((seat) => seat.spec.seatId === seatId)?.spec;
    return (
      <ModelVendorIcon
        key={seatId}
        modelId={spec?.modelId ?? seatId}
        modelName={spec?.displayName}
        className="size-4 shrink-0"
      />
    );
  };

  const suspects = (run?.seats ?? []).filter(
    (seat) => seat.r1.blindSuspect || seat.r2?.blindSuspect,
  );
  const reduced =
    payload.absentSeats.length > 0 ||
    payload.consensusTier === 'reduced_panel' ||
    payload.consensusTier === 'single_fallback';
  const complete = model.dimensions.every((dimension) => picks[dimension.id]);
  const submit = async (action: PeerReviewDecisionAction) => {
    if (busy || !workspacePath || !sessionId) return;
    setBusy(true);
    setNotice(null);
    const resetAfterConflict = () => {
      pendingSubmission.current = null;
      setPicks({});
      setNote('');
      setAmending(false);
      setNotice(t('peerReview.card.conflict'));
    };
    const reload = () => peerReviewRunStore.loadRun(initial.runId, workspacePath);
    try {
      const current = run ?? (await reload());
      if (!run && current.phase !== 'wait_for_user') {
        resetAfterConflict();
        return;
      }
      const revoke = action === 'revoke_before_consumption';
      const selections: Record<string, string> = {};
      if (!revoke) {
        for (const dimension of model.dimensions) {
          const option = dimension.options.find((item) => item.id === picks[dimension.id]);
          if (option) selections[dimension.id] = encodeSelection(option);
        }
      }
      const customNote = revoke ? undefined : note.trim() || undefined;
      // A retry after a lost response must be recognised as the same submission.
      const key = JSON.stringify([action, selections, customNote ?? '']);
      if (pendingSubmission.current?.key !== key) {
        pendingSubmission.current = { key, id: crypto.randomUUID() };
      }
      const request = {
        runId: initial.runId,
        expectedRevision: current.revision,
        submissionId: pendingSubmission.current.id,
        action,
        selections,
        ...(customNote ? { customNote } : {}),
      };
      const next =
        tabApi && !cold
          ? await submitPeerReviewDecision(createTabTransport(tabApi), request)
          : await peerReviewRunStore.withCompanion(
              initial.runId,
              sessionId,
              workspacePath,
              (transport) => submitPeerReviewDecision(transport, request),
            );
      pendingSubmission.current = null;
      setAmending(false);
      if (revoke) {
        setPicks({});
        setNote('');
      }
      peerReviewRunStore.follow(next, workspacePath);
    } catch (error) {
      if (isPeerReviewConflict(error)) {
        await reload().catch(() => undefined);
        resetAfterConflict();
      } else {
        setNotice(peerReviewErrorMessage(error, t('peerReview.failed')));
      }
    } finally {
      setBusy(false);
    }
  };

  const startAmending = () => {
    if (!run) return;
    const current: Record<string, string> = {};
    for (const dimension of model.dimensions) {
      const option = decodeSelection(dimension, run.decisionState.selections[dimension.id]);
      if (option) current[dimension.id] = option.id;
    }
    setPicks(current);
    setNote(run.decisionState.customNote ?? '');
    setNotice(null);
    setAmending(true);
  };

  const openDraft = async (draft: PeerReviewDraftRef) => {
    try {
      const path = await join(await getAgenteamDataDir(), draft.draftPath);
      fileAction?.openFileTarget({ scope: 'local', path });
    } catch (error) {
      setNotice(peerReviewErrorMessage(error, t('peerReview.failed')));
    }
  };

  const { dimensions, risks, consensus } = model;
  const {
    participatingSeats: voters,
    absentSeats: absent,
    consensusTier: tier,
    draftRefs,
  } = payload;
  const locked = decided && !amending;
  const failed = tier === 'single_fallback' || tier === 'no_valid_seats';
  const tight = dimensions.length >= 4;
  const remaining = dimensions.filter((d) => !picks[d.id]).length;
  const progress =
    remaining > 0 && remaining === dimensions.length
      ? t('peerReview.card.pending', { count: remaining })
      : remaining
        ? t('peerReview.card.remaining', { count: remaining })
        : t('peerReview.card.ready');
  const status = locked
    ? t('peerReview.card.locked')
    : failed
      ? t('peerReview.card.inconclusive')
      : absent.length
        ? remaining > 0
          ? t('peerReview.card.missingPending', { count: absent.length, remaining })
          : t('peerReview.card.missing', { count: absent.length })
        : model.unanimousPanel
          ? t('peerReview.card.agreed', { count: voters.length })
          : progress;
  const reasons = dimensions.filter((d) => d.options.some((o) => o.stances.length));
  const tabs = [
    {
      id: 'reasons',
      label: t('peerReview.card.reasons'),
      count: reasons.length,
    },
    {
      id: 'agreement',
      label: reduced
        ? t('peerReview.card.aligned', { count: voters.length })
        : t('peerReview.card.agreement'),
      count: failed ? 0 : consensus.length,
    },
    { id: 'risk', label: t('peerReview.card.risk'), count: risks.length },
    {
      id: 'summary',
      label: t('peerReview.card.summary'),
      count: model.summaryMarkdown ? 1 : 0,
    },
    {
      id: 'originals',
      label: t('peerReview.card.originals'),
      count: draftRefs.length,
    },
  ].filter((item) => item.count);
  const active = tabs.find((item) => item.id === tab)?.id ?? tabs[0]?.id;
  const showReasons = (id: string) => {
    if (!details) toggle(details, setDetails);
    setTab('reasons');
    requestAnimationFrame(() => {
      const el = document.getElementById(fieldId + id);
      if (el && pane.current) pane.current.scrollTop = el.offsetTop - 12;
    });
  };
  const draftLabel = (item: PeerReviewDraftRef) =>
    item.round === 'synthesis'
      ? t('peerReview.card.draftRound.synthesis')
      : seatName(item.seatId) +
        ' · ' +
        t(item.round === 'r1' ? 'peerReview.card.draftRound.r1' : 'peerReview.card.draftRound.r2');
  const recommendations = dimensions.flatMap((d) => {
    const option = d.options.find((o) => o.recommended);
    return option ? [[d.id, option.id]] : [];
  });
  const title = t(
    model.source === 'native' ? 'peerReview.card.native' : 'peerReview.card.delegated_team',
  );
  return (
    <section
      className="decision-card my-2 text-sm text-[var(--ink)]"
      aria-label={title}
      data-testid="peer-review-decision-card"
    >
      <header className="hd">
        <TeamIcon className="size-4 shrink-0" />
        <h3>{title}</h3>
        <span className="icons">
          {[...voters, ...absent].map((id) => (
            <span key={id} title={seatName(id)} className={absent.includes(id) ? 'out' : ''}>
              {seatIcon(id)}
            </span>
          ))}
        </span>
        <span
          role="status"
          className={
            'st text-xs ' +
            (locked || model.unanimousPanel ? 'ok' : failed || absent.length ? 'warn' : '')
          }
        >
          {locked ? (
            <CheckIcon className="size-3.5" />
          ) : model.unanimousPanel ? (
            <CheckCheckIcon className="size-3.5" />
          ) : null}
          {status}
        </span>
        <span className="sp flex-1" />
        {locked &&
          canCommand &&
          (run.decisionState.consumed ? (
            <button type="button" className="q" onClick={startAmending}>
              <EditIcon className="size-4" />
              {t('peerReview.card.edit')}
            </button>
          ) : (
            <button
              type="button"
              className="q"
              disabled={busy}
              onClick={() => void submit('revoke_before_consumption')}
            >
              <UndoIcon className="size-4" />
              {t(busy ? 'peerReview.card.submitting' : 'peerReview.card.revoke')}
            </button>
          ))}
        {amending && (
          <button
            type="button"
            className="q"
            disabled={busy}
            onClick={() => {
              setAmending(false);
              setNotice(null);
              setPicks({});
              setNote('');
            }}
          >
            {t('peerReview.card.cancelAmend')}
          </button>
        )}
        {!!tabs.length && (
          <button
            type="button"
            className="q"
            aria-expanded={details}
            onClick={() => toggle(details, setDetails)}
          >
            {t('peerReview.card.details')}
            <ChevronRightIcon className="chev size-4" />
          </button>
        )}
      </header>
      {(!!absent.length || !!suspects.length || failed) && (
        <div className="warnline text-xs flex-wrap">
          <ShieldAlertIcon className="size-3.5" />
          {failed && (
            <span>
              {t(tier === 'single_fallback' ? 'peerReview.card.single' : 'peerReview.card.none')}
            </span>
          )}
          {absent.map((id) => {
            const seat = run?.seats.find((x) => x.spec.seatId === id);
            const attempt = seat?.r2?.errorCode ? seat.r2 : seat?.r1;
            const reason = attempt
              ? formatPeerReviewAttemptError(attempt, t, 'seat')
              : t('peerReview.progress.errors.seat_failed');
            return (
              <span key={id}>
                {t('peerReview.card.absent', { names: seatName(id) })}
                {' · '}
                {reason}
              </span>
            );
          })}
          {!!suspects.length && (
            <span>
              {t('peerReview.card.blindSuspect', {
                names: seatNames(suspects.map((x) => x.spec.seatId)),
              })}
            </span>
          )}
        </div>
      )}
      {model.headline && (
        <div className="lead text-base">
          <div className="line-clamp-2">{model.headline}</div>
        </div>
      )}
      {locked ? (
        <div className="done">
          {Object.entries(run.decisionState.selections).map(([id, value]) => {
            const d = dimensions.find((x) => x.id === id);
            const option = d && decodeSelection(d, value);
            return (
              <div key={id}>
                <span className="k">{d?.title ?? id}</span>
                <span className="code text-xs">{option?.id}</span>
                <span className="lb">{option?.label || value}</span>
              </div>
            );
          })}
          {run.decisionState.customNote && (
            <div>
              <span className="k">{t('peerReview.card.note')}</span>
              <span className="n">{run.decisionState.customNote}</span>
            </div>
          )}
        </div>
      ) : (
        !!dimensions.length && (
          <div className={'rule dims' + (tight ? ' tight' : '')}>
            {dimensions.map((d) => {
              const selected = d.options.find((o) => o.id === picks[d.id]);
              const main = selected ?? d.options.find((o) => o.recommended);
              const foldable = tight && !!main && d.options.length > 1;
              const folded = foldable && !(expanded[d.id] ?? (d.tied || !d.recommendedChoice));
              const heading = (
                <>
                  <span>{d.title}</span>
                  {d.tied && <span className="tag text-xs">{t('peerReview.card.tied')}</span>}
                </>
              );
              const why = reasons.includes(d) && (
                <button
                  type="button"
                  className="q s text-xs ml-auto"
                  onClick={() => showReasons(d.id)}
                >
                  {t('peerReview.card.reasons')}
                </button>
              );
              const rows = (folded ? [main] : d.options).map((o) => (
                <label className="row" key={o.id}>
                  {editing && (
                    <input
                      type="radio"
                      disabled={busy}
                      name={fieldId + d.id}
                      aria-label={(o.id + ' ' + o.label).trim()}
                      checked={selected === o}
                      onChange={() => setPicks({ ...picks, [d.id]: o.id })}
                      onKeyDown={(event) => {
                        if (
                          !folded ||
                          !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)
                        )
                          return;
                        event.preventDefault();
                        const delta = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1;
                        const next =
                          d.options[
                            (d.options.indexOf(o) + delta + d.options.length) % d.options.length
                          ];
                        const name = event.currentTarget.name;
                        setExpanded({ ...expanded, [d.id]: true });
                        setPicks({ ...picks, [d.id]: next.id });
                        requestAnimationFrame(() =>
                          document.getElementsByName(name)[d.options.indexOf(next)]?.focus(),
                        );
                      }}
                    />
                  )}
                  <span className="dot" />
                  {folded && <span className="ti">{d.title}</span>}
                  <span className="code text-xs">{o.id}</span>
                  <span className="lb">{o.label}</span>
                  <span className="rec text-xs">
                    {o.recommended ? t('peerReview.card.recommended') : null}
                  </span>
                  <span className="slots">
                    {voters.map((id) => {
                      const supports = o.stances.some((x) => x.seatId === id);
                      return (
                        <i key={id} title={supports ? seatName(id) : undefined}>
                          {supports ? seatIcon(id) : null}
                        </i>
                      );
                    })}
                  </span>
                </label>
              ));
              return (
                <div
                  key={d.id}
                  role="radiogroup"
                  aria-label={d.title}
                  className={folded ? 'line' : tight ? 'open' : ''}
                >
                  {folded ? (
                    rows
                  ) : (
                    <>
                      {tight ? (
                        <div className="ot">
                          <span>{d.title}</span>
                          <div>
                            {d.tied && <span className="tag">{t('peerReview.card.tied')}</span>}
                            {why}
                          </div>
                        </div>
                      ) : (
                        <div className="dh">
                          {heading}
                          {why}
                        </div>
                      )}
                      <div className="rows">{rows}</div>
                    </>
                  )}
                  {foldable ? (
                    <button
                      type="button"
                      className="ib"
                      aria-label={t(
                        folded ? 'peerReview.card.expand' : 'peerReview.card.collapse',
                        { title: d.title },
                      )}
                      aria-expanded={!folded}
                      onClick={() =>
                        toggle(!folded, (value) => setExpanded({ ...expanded, [d.id]: value }))
                      }
                    >
                      <ChevronRightIcon className="chev size-4" />
                    </button>
                  ) : (
                    tight && <span className="ib" />
                  )}
                </div>
              );
            })}
          </div>
        )
      )}
      {notice && (
        <div role="alert" className="warnline text-xs">
          {notice}
        </div>
      )}
      {editing && (
        <div className="ft rule">
          {!!recommendations.length && (
            <button
              type="button"
              className="q ink adopt"
              disabled={busy}
              onClick={() => setPicks({ ...picks, ...Object.fromEntries(recommendations) })}
            >
              {t('peerReview.card.useRecommended')}
            </button>
          )}
          <input
            className="note"
            disabled={busy}
            aria-label={t('peerReview.card.note')}
            placeholder={t('peerReview.card.note')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button
            type="button"
            className="p"
            disabled={busy || !complete}
            onClick={() => void submit(amending ? 'amend_after_consumption' : 'confirm')}
          >
            {t(
              busy
                ? 'peerReview.card.submitting'
                : amending
                  ? 'peerReview.card.amend'
                  : 'peerReview.card.confirm',
            )}
          </button>
        </div>
      )}
      {details && active && (
        <div className="panel rule enter">
          <div className="rail" role="tablist">
            {tabs.map((item) => (
              <button
                type="button"
                key={item.id}
                role="tab"
                aria-selected={active === item.id}
                onClick={() => setTab(item.id)}
              >
                {item.label}
                {item.id !== 'summary' && (
                  <small aria-hidden="true" className="text-xs">
                    {item.count}
                  </small>
                )}
              </button>
            ))}
          </div>
          <div className="pane" key={active} role="tabpanel" ref={pane} tabIndex={0}>
            {active === 'reasons' &&
              reasons.map((d) => (
                <div className="why" key={d.id} id={fieldId + d.id}>
                  <h4>{d.title}</h4>
                  {voters.map((id) => {
                    const option = d.options.find((o) => o.stances.some((x) => x.seatId === id));
                    const stance = option?.stances.find((x) => x.seatId === id);
                    return (
                      option && (
                        <div key={id} className="sv">
                          {seatIcon(id)}
                          <span className="who">
                            {seatName(id)}
                            <span className="text-xs">{option.id}</span>
                          </span>
                          <p>{stance?.rationale || option.label || option.id}</p>
                        </div>
                      )
                    );
                  })}
                </div>
              ))}
            {active === 'agreement' && (
              <ul className="ls">
                {consensus.map((point, i) => (
                  <li key={i}>
                    <CheckIcon className="size-4" />
                    {point}
                  </li>
                ))}
              </ul>
            )}
            {active === 'risk' && (
              <ul className="ls rk">
                {risks.map((risk, i) => (
                  <li key={i}>
                    <span className={risk.kind === 'risk' ? 'bad' : ''}>
                      {t(
                        risk.kind === 'risk'
                          ? 'peerReview.card.risk'
                          : 'peerReview.card.unverified',
                      )}
                    </span>
                    {risk.text}
                  </li>
                ))}
              </ul>
            )}
            {active === 'summary' && model.summaryMarkdown && (
              <Markdown compact>{model.summaryMarkdown}</Markdown>
            )}
            {active === 'originals' && (
              <div className="files">
                {draftRefs.map((item) => (
                  <button type="button" key={item.draftPath} onClick={() => setDraft(item)}>
                    <DocumentIcon className="size-4" />
                    {draftLabel(item)}
                  </button>
                ))}
              </div>
            )}
            {reduced && (
              <p className="text-xs text-[var(--ink-muted)] mt-3">{t('peerReview.card.blind')}</p>
            )}
          </div>
        </div>
      )}
      {draft && (
        <DecisionDraft
          draft={draft}
          title={draftLabel(draft)}
          close={() => setDraft(undefined)}
          open={() => void openDraft(draft)}
        />
      )}
    </section>
  );
}
