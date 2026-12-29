import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import CustomSelect from '@/components/CustomSelect';
import { CheckIcon, ClockIcon, ShieldCheckIcon } from '@/components/icons';
import {
  memoryWave3Client,
  memoryWave3ErrorText,
  type Data,
  type EvidenceAuditReason,
  type EvidenceAuditResult,
  type ReviewSchedule,
} from './memoryModel';

const PRESET_DAYS = [14, 30, 90] as const;

function reasonLabel(reason: EvidenceAuditReason, t: (k: string) => string): string {
  switch (reason) {
    case 'original_missing':
      return t('memory.ui.evidenceOriginalMissing');
    case 'evidence_changed':
      return t('memory.ui.evidenceChanged');
    case 'review_due':
      return t('memory.ui.evidenceReviewDue');
    case 'source_removed':
      return t('memory.ui.evidenceSourceRemoved');
  }
}

function reasonChipClass(reason: EvidenceAuditReason): string {
  return reason === 'source_removed' ? 'chip-tag err' : 'chip-tag warn';
}

function ownerDisplay(owner: string, data: Data, t: (k: string) => string): string {
  if (owner === 'user') return t('memory.ui.user');
  const team = data.teams.find((x) => x.value === owner);
  if (team) return team.label;
  return t('memory.ui.library');
}

function normalizeSchedule(res: ReviewSchedule | null | undefined): ReviewSchedule {
  return {
    globalReviewIntervalDays: res?.globalReviewIntervalDays ?? null,
    items: res?.items ?? {},
  };
}

export function EvidenceReviewSection({
  data,
  scopeOwner,
  onEditItem,
  onForgetItem,
  onChanged,
}: {
  data: Data;
  scopeOwner: string;
  onEditItem: (id: string) => void;
  onForgetItem: (id: string, triggerEl: HTMLElement) => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [schedule, setSchedule] = useState<ReviewSchedule | null>(null);
  const [customDays, setCustomDays] = useState('');
  const [scheduleBusy, setScheduleBusy] = useState(false);

  const [auditOwner, setAuditOwner] = useState<string>(
    scopeOwner === 'all' ? 'all' : scopeOwner,
  );
  const [auditReason, setAuditReason] = useState<'all' | EvidenceAuditReason>('all');
  const [auditResult, setAuditResult] = useState<EvidenceAuditResult | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  const summary = data.reviewSummary;
  const activeGlobalDays =
    schedule !== null ? schedule.globalReviewIntervalDays : summary.globalReviewIntervalDays;

  async function toggleSchedulePanel() {
    const nextOpen = !scheduleOpen;
    setScheduleOpen(nextOpen);
    if (!nextOpen) return;
    setErrorMsg('');
    setScheduleBusy(true);
    try {
      const res = await memoryWave3Client.getReviewSchedule();
      setSchedule(normalizeSchedule(res));
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function saveGlobalSchedule(days: number | null) {
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      setErrorMsg(t('memory.ui.reviewDaysRangeError'));
      return;
    }
    setScheduleBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await memoryWave3Client.setReviewSchedule({
        globalReviewIntervalDays: days,
      });
      setSchedule(normalizeSchedule(res));
      setCustomDays('');
      setStatusMsg(t('memory.ui.saved'));
      await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function runAudit(
    nextOwner = auditOwner,
    nextReason: 'all' | EvidenceAuditReason = auditReason,
  ) {
    setAuditBusy(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await memoryWave3Client.evidenceAudit({
        owner: nextOwner,
        reason: nextReason,
      });
      setAuditResult(res);
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setAuditBusy(false);
    }
  }

  async function handleConfirmValid(id: string) {
    if (confirmingId) return;
    setConfirmingId(id);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await memoryWave3Client.confirmEvidenceReview(id, 'keep_valid');
      setAuditResult((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.filter((item) => item.id !== id),
              counts: {
                ...prev.counts,
                needsAttention: Math.max(0, prev.counts.needsAttention - 1),
              },
            }
          : prev,
      );
      setStatusMsg(t('memory.ui.evidenceConfirmDone'));
      await onChanged();
    } catch (err) {
      setErrorMsg(memoryWave3ErrorText(err, t));
    } finally {
      setConfirmingId(null);
    }
  }

  const ownerOptions = [
    { value: 'all', label: t('memory.ui.all') },
    { value: 'user', label: t('memory.ui.user') },
    ...data.teams,
  ];

  const reasonOptions: Array<{ value: 'all' | EvidenceAuditReason; label: string }> = [
    { value: 'all', label: t('memory.ui.all') },
    { value: 'original_missing', label: t('memory.ui.evidenceOriginalMissing') },
    { value: 'evidence_changed', label: t('memory.ui.evidenceChanged') },
    { value: 'review_due', label: t('memory.ui.evidenceReviewDue') },
    { value: 'source_removed', label: t('memory.ui.evidenceSourceRemoved') },
  ];

  return (
    <section className="sec-block">
      <div
        data-testid="evidence-review-summary-card"
        className={`mcard compact flex flex-wrap items-center gap-3${summary.dueScheduledCount > 0 ? ' warn-accent' : ''}`}
      >
        <ShieldCheckIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
        <div className="min-w-0 flex-1 flex flex-wrap items-center gap-2 text-xs num">
          <strong className="text-sm font-semibold text-[var(--ink)]">
            {t('memory.ui.evidenceAuditTitle')}
          </strong>
          <span className="chip-tag ro">
            {activeGlobalDays
              ? t('memory.ui.reviewEveryDays', { days: activeGlobalDays })
              : t('memory.ui.reviewOff')}
          </span>
          {summary.dueScheduledCount > 0 && (
            <span className="chip-tag warn">
              {t('memory.ui.reviewDueCount', { count: summary.dueScheduledCount })}
            </span>
          )}
          <span className="mut">
            {t('memory.ui.reviewScheduledCount', { count: summary.scheduledItemCount })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="review-schedule-open-btn"
            className="btn sm"
            onClick={() => void toggleSchedulePanel()}
          >
            <ClockIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('memory.ui.reviewScheduleBtn')}
          </button>
          <button
            type="button"
            data-testid="evidence-audit-run-btn"
            className="btn sm pri"
            disabled={auditBusy}
            onClick={() => void runAudit()}
          >
            {auditBusy ? t('memory.ui.loading') : t('memory.ui.evidenceAuditRunBtn')}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div role="alert" className="mcard compact err-accent text-xs err-ink">
          {errorMsg}
        </div>
      )}
      {statusMsg && (
        <div role="status" className="mcard compact text-xs sec-ink">
          {statusMsg}
        </div>
      )}

      {scheduleOpen && (
        <div className="mcard compact flex flex-col gap-2.5" data-testid="review-schedule-panel">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium sec-ink">
              {t('memory.ui.reviewGlobalIntervalLabel')}
            </span>
            <div className="pills">
              <button
                type="button"
                data-testid="review-schedule-preset-off"
                className="pill"
                aria-pressed={activeGlobalDays === null}
                disabled={scheduleBusy}
                onClick={() => void saveGlobalSchedule(null)}
              >
                {t('memory.ui.off')}
              </button>
              {PRESET_DAYS.map((d) => (
                <button
                  type="button"
                  key={d}
                  data-testid={`review-schedule-preset-${d}`}
                  className="pill num"
                  aria-pressed={activeGlobalDays === d}
                  disabled={scheduleBusy}
                  onClick={() => void saveGlobalSchedule(d)}
                >
                  {d} {t('memory.days')}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5 ml-auto">
              <input
                data-testid="review-schedule-custom-input"
                type="number"
                min={1}
                max={3650}
                className="inp inp-days"
                aria-label={t('memory.ui.reviewCustomDaysPlaceholder')}
                placeholder={t('memory.ui.reviewCustomDaysPlaceholder')}
                value={customDays}
                onChange={(e) => setCustomDays(e.target.value)}
              />
              <button
                type="button"
                data-testid="review-schedule-custom-save"
                className="btn sm"
                disabled={scheduleBusy || !customDays.trim()}
                onClick={() => void saveGlobalSchedule(Number(customDays))}
              >
                {t('memory.ui.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {auditResult && (
        <div className="sec-block" data-testid="evidence-audit-results">
          <div className="mcard compact flex flex-wrap items-center gap-2">
            <CustomSelect
              ariaLabel={t('memory.ui.owner')}
              value={auditOwner}
              options={ownerOptions}
              onChange={(v) => {
                setAuditOwner(v);
                void runAudit(v, auditReason);
              }}
            />
            <CustomSelect
              ariaLabel={t('memory.ui.evidenceReasonFilter')}
              value={auditReason}
              options={reasonOptions}
              onChange={(v) => {
                const next = v as 'all' | EvidenceAuditReason;
                setAuditReason(next);
                void runAudit(auditOwner, next);
              }}
            />
            <div className="sp flex-1" />
            <span className="mut text-xs num">
              {t('memory.ui.evidenceAuditCounts', {
                scanned: auditResult.counts.totalScanned,
                attention: auditResult.counts.needsAttention,
              })}
            </span>
          </div>

          {auditResult.items.length === 0 ? (
            <div className="mcard empty-card compact">
              <p className="empty-title">{t('memory.ui.evidenceAuditAllGood')}</p>
            </div>
          ) : (
            <div className="card-stack">
              {auditResult.items.map((item) => {
                const isRemoved = item.reasons.includes('source_removed');
                return (
                <article
                  key={item.id}
                  data-testid={`evidence-audit-item-${item.id}`}
                  className={`mcard compact ${isRemoved ? 'err-accent' : 'warn-accent'} flex flex-col gap-2`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="team-pill">{ownerDisplay(item.owner, data, t)}</span>
                    {item.reasons.map((r) => (
                      <span className={reasonChipClass(r)} key={r}>
                        {reasonLabel(r, t)}
                      </span>
                    ))}
                  </div>
                  <p className="d-prose">{item.title}</p>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      data-testid={`evidence-confirm-valid-${item.id}`}
                      className="btn sm pri"
                      disabled={confirmingId === item.id}
                      onClick={() => void handleConfirmValid(item.id)}
                    >
                      <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('memory.ui.evidenceKeepValid')}
                    </button>
                    <button
                      type="button"
                      data-testid={`evidence-edit-${item.id}`}
                      className="btn sm"
                      onClick={() => onEditItem(item.id)}
                    >
                      {t('memory.ui.evidenceGoEdit')}
                    </button>
                    <button
                      type="button"
                      data-testid={`evidence-forget-${item.id}`}
                      data-id={item.id}
                      className="btn sm"
                      onClick={(e) => onForgetItem(item.id, e.currentTarget)}
                    >
                      {t('memory.ui.forget')}
                    </button>
                  </div>
                </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function EntryReviewScheduleCard({
  entryId,
  onChanged,
}: {
  entryId: string;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('launcher');
  const [intervalDays, setIntervalDays] = useState<number | null | undefined>(undefined);
  const [customDays, setCustomDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  async function save(days: number | null) {
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      setMsg(t('memory.ui.reviewDaysRangeError'));
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      await memoryWave3Client.setReviewSchedule({ entryId, intervalDays: days });
      setIntervalDays(days);
      setCustomDays('');
      setMsg(t('memory.ui.saved'));
      await onChanged();
    } catch (err) {
      setMsg(memoryWave3ErrorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="d-card" data-testid="entry-review-schedule-card">
      <div className="d-card-hd">
        <span>{t('memory.ui.reviewEntryOverrideTitle')}</span>
        {intervalDays !== undefined && (
          <span className="chip-tag ro num">
            {intervalDays ? t('memory.ui.reviewEveryDays', { days: intervalDays }) : t('memory.ui.off')}
          </span>
        )}
      </div>
      <div className="pills">
        <button
          type="button"
          className="pill"
          disabled={busy}
          aria-pressed={intervalDays === null}
          onClick={() => void save(null)}
        >
          {t('memory.ui.off')}
        </button>
        {PRESET_DAYS.map((d) => (
          <button
            type="button"
            key={d}
            className="pill num"
            disabled={busy}
            aria-pressed={intervalDays === d}
            onClick={() => void save(d)}
          >
            {d} {t('memory.days')}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <input
          type="number"
          min={1}
          max={3650}
          className="inp"
          aria-label={t('memory.ui.reviewCustomDaysPlaceholder')}
          placeholder={t('memory.ui.reviewCustomDaysPlaceholder')}
          value={customDays}
          onChange={(e) => setCustomDays(e.target.value)}
        />
        <button
          type="button"
          className="btn sm"
          disabled={busy || !customDays.trim()}
          onClick={() => void save(Number(customDays))}
        >
          {t('memory.ui.reviewSaveBtn')}
        </button>
      </div>
      {msg && (
        <p role="status" className="text-xs mut">
          {msg}
        </p>
      )}
    </div>
  );
}
