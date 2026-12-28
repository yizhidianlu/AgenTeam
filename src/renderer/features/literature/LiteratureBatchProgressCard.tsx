import './literatureCards.css';
import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';

import { DownloadIcon, EditIcon, FolderIcon, MoreIcon } from '@/components/icons';
import type { ClaimLiteratureJobFileResponse } from '@/api/literatureV3';
import {
  getLiteratureFailureDisplay,
  summarizeLiteratureJobCounts,
  type LiteratureJobItem,
  type LiteratureJobRecord,
  type LiteratureLedgerEntry,
} from '../../../shared/literatureV2';
import type {
  LiteratureAccessState,
  LiteratureSupplementRecord,
  LiteratureZoteroStatus,
} from '../../../shared/literatureV3';

export type LiteratureBrowserClaimPhase = 'idle' | 'ask_consent' | 'watching' | 'manual';

export interface LiteratureBatchProgressCardProps {
  job: LiteratureJobRecord;
  /** Optional ledger entries for retraction/correction alerts, supplements, and arXiv source counts. */
  ledgerEntries?: readonly LiteratureLedgerEntry[];
  /** Local Zotero connectivity probe status (127.0.0.1:23119). */
  zoteroStatus?: LiteratureZoteroStatus | null;
  /** Optional non-blocking notice for login / browser kernel errors (e.g. 503). */
  loginNotice?: string;
  /** Optional non-blocking feedback notice for Zotero / KB / external-open / rate-limit actions. */
  actionNotice?: string;
  /** True while one-click retry missing is in flight. */
  retryingMissing?: boolean;
  /** Whether the user has already granted one-time Downloads auto-claim consent. */
  hasDownloadsClaimConsent?: boolean;
  /** Count of papers automatically claimed from the Downloads folder so far. */
  claimedCount?: number;
  /** Most recently auto-claimed filename (display only). */
  lastClaimedFileName?: string;
  onResolveDisambiguation?: (itemId: string, candidateId: string | 'none') => void;
  onOpenSchoolLogin?: () => void;
  onOpenSchoolLoginFor?: (item: LiteratureJobItem) => void;
  onOpenInUserBrowser?: () => void;
  onOpenExternalItem?: (item: LiteratureJobItem) => void;
  onClaimLocalFile?: (
    item: LiteratureJobItem,
    filePath: string,
  ) => Promise<ClaimLiteratureJobFileResponse | void> | void;
  onResumeRateLimited?: (item: LiteratureJobItem) => void;
  onRetryMissing?: () => void;
  onStopClaim?: () => void;
  onConfirmDownloadsClaim?: (allowAutoClaim: boolean) => void;
  onSkipLoginItems?: () => void;
  onRecheckLogin?: () => void;
  onWriteReview?: () => void;
  onOpenLibrary?: () => void;
  onExportBibtex?: () => void;
  onExportRis?: () => void;
  onSaveToZotero?: () => void;
  onAddToKnowledgeBase?: () => void;
  onIssueAction?: (
    item: LiteratureJobItem,
    action: 'retry' | 'login_institution' | 'open_original' | 'view_file',
  ) => void;
  className?: string;
}

interface LocalClaimFeedback {
  ok: boolean;
  message: string;
}

function formatItemTitle(item: LiteratureJobItem): string {
  return item.title?.trim() || item.rawQuery;
}

function formatCandidateMeta(
  authors: readonly string[] | undefined,
  year: number | string | null | undefined,
  journal: string | undefined,
): string {
  const parts = [
    authors && authors.length > 0 ? authors.join(', ') : null,
    year != null && String(year).trim() ? String(year) : null,
    journal?.trim() || null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function resolveFailureActions(
  item: LiteratureJobItem,
): readonly ('retry' | 'login_institution' | 'open_original' | 'view_file')[] {
  const code = item.failureCode ?? 'no_legal_free_fulltext';
  return getLiteratureFailureDisplay(code, {
    retryAfterIso: item.retryAfterIso,
  }).suggestedActions.slice(0, 2);
}

export function resolveItemAccessState(item: LiteratureJobItem): LiteratureAccessState | null {
  if (item.accessState) return item.accessState;
  if (
    item.reviewRequired ||
    item.verificationStatus === 'unconfirmed' ||
    item.verificationStatus === 'mismatch' ||
    item.failureCode === 'content_mismatch'
  ) {
    return 'NEEDS_REVIEW';
  }
  if (item.status === 'login_needed' || item.failureCode === 'institution_login_needed') {
    return 'AUTH_REQUIRED';
  }
  if (item.status === 'rate_limited' || item.failureCode === 'publisher_rate_limited') {
    return 'RATE_LIMITED';
  }
  if (item.failureCode === 'institution_not_subscribed') {
    return 'NOT_ENTITLED';
  }
  if (item.status === 'completed') return 'VERIFIED';
  return null;
}

function isArxivSourceSupplement(record: LiteratureSupplementRecord): boolean {
  return Boolean(
    record.sourceUrl?.includes('arxiv.org/e-print/') ||
      /_source\.(?:tar\.gz|tex)$/i.test(record.fileName),
  );
}

function extractSafeFileName(filePath: string | undefined): string | null {
  if (!filePath?.trim()) return null;
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

function matchLedgerEntry(
  entries: readonly LiteratureLedgerEntry[] | undefined,
  item: LiteratureJobItem,
): LiteratureLedgerEntry | undefined {
  if (!entries?.length) return undefined;
  return entries.find(
    (e) =>
      (e.bibKey && e.bibKey === item.bibKey) ||
      (e.doi && item.doi && e.doi.toLowerCase() === item.doi.toLowerCase()) ||
      (e.pmid && item.pmid && e.pmid === item.pmid) ||
      (e.arxivId && item.arxivId && e.arxivId === item.arxivId) ||
      (e.pmcid && item.pmcid && e.pmcid === item.pmcid),
  );
}

function accessStateBadgeClass(state: LiteratureAccessState): string {
  switch (state) {
    case 'VERIFIED':
      return 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--success)]';
    case 'AUTH_REQUIRED':
    case 'AUTH_EXPIRED':
    case 'CHALLENGE_REQUIRED':
    case 'POLICY_RESTRICTED':
    case 'RATE_LIMITED':
    case 'NEEDS_REVIEW':
      return 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] text-[var(--ink)]';
    case 'NOT_ENTITLED':
    case 'READ_ONLY':
      return 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--ink-secondary)]';
  }
}

export function LiteratureBatchProgressCard({
  job,
  ledgerEntries,
  zoteroStatus,
  loginNotice,
  actionNotice,
  retryingMissing = false,
  hasDownloadsClaimConsent = false,
  claimedCount = 0,
  lastClaimedFileName,
  onResolveDisambiguation,
  onOpenSchoolLogin,
  onOpenSchoolLoginFor,
  onOpenInUserBrowser,
  onOpenExternalItem,
  onClaimLocalFile,
  onResumeRateLimited,
  onRetryMissing,
  onStopClaim,
  onConfirmDownloadsClaim,
  onSkipLoginItems,
  onRecheckLogin,
  onWriteReview,
  onOpenLibrary,
  onExportBibtex,
  onExportRis,
  onSaveToZotero,
  onAddToKnowledgeBase,
  onIssueAction,
  className,
}: LiteratureBatchProgressCardProps) {
  const { t } = useTranslation('chat', { keyPrefix: 'literatureCards' });
  const [ambigExpanded, setAmbigExpanded] = useState(false);
  const [loginListExpanded, setLoginListExpanded] = useState(false);
  const [verifiedListExpanded, setVerifiedListExpanded] = useState(false);
  const [browserClaimPhase, setBrowserClaimPhase] = useState<LiteratureBrowserClaimPhase>('idle');
  const [openMenu, setOpenMenu] = useState<'wait' | 'done' | null>(null);
  const [claimingItemId, setClaimingItemId] = useState<string | null>(null);
  const [claimPathDraft, setClaimPathDraft] = useState('');
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimFeedbackByItem, setClaimFeedbackByItem] = useState<
    Record<string, LocalClaimFeedback>
  >({});

  function menuKeys(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      setOpenMenu(null);
      event.currentTarget.querySelector('button')?.focus();
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:enabled'),
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.findIndex((button) => button === event.target);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? index + 1
            : index <= 0
              ? items.length - 1
              : index - 1;
    items[next % items.length].focus();
  }

  const counts = useMemo(() => summarizeLiteratureJobCounts(job.items), [job.items]);

  const verifiedItems = useMemo(
    () =>
      job.items.filter(
        (it) => it.status === 'completed' && resolveItemAccessState(it) === 'VERIFIED',
      ),
    [job.items],
  );
  const verifiedCount = verifiedItems.length;

  const disambiguationItems = useMemo(
    () => job.items.filter((it) => it.status === 'disambiguation_needed'),
    [job.items],
  );
  const loginItems = useMemo(
    () => job.items.filter((it) => it.status === 'login_needed'),
    [job.items],
  );
  const rateLimitedItems = useMemo(
    () => job.items.filter((it) => it.status === 'rate_limited'),
    [job.items],
  );
  const failedItems = useMemo(() => job.items.filter((it) => it.status === 'failed'), [job.items]);

  const attentionItems = useMemo(
    () =>
      job.items.filter((it) => {
        if (it.status === 'skipped') return false;
        if (it.status !== 'completed') return true;
        return resolveItemAccessState(it) !== 'VERIFIED';
      }),
    [job.items],
  );

  const waitingHandoffItems = useMemo(
    () =>
      attentionItems.filter((it) => {
        const st = resolveItemAccessState(it);
        return (
          st === 'CHALLENGE_REQUIRED' ||
          st === 'POLICY_RESTRICTED' ||
          st === 'NEEDS_REVIEW' ||
          st === 'AUTH_EXPIRED'
        );
      }),
    [attentionItems],
  );

  const waitingNonHandoffFailedItems = useMemo(
    () =>
      attentionItems.filter(
        (it) =>
          !waitingHandoffItems.includes(it) &&
          it.status !== 'login_needed' &&
          it.status !== 'rate_limited' &&
          it.status !== 'disambiguation_needed' &&
          it.status !== 'queued' &&
          it.status !== 'downloading',
      ),
    [attentionItems, waitingHandoffItems],
  );

  const { supplementsTotal, arxivSourceCount, retractedTitles, correctedTitles } = useMemo(() => {
    let supp = 0;
    let arxivSrc = 0;
    const retracted: string[] = [];
    const corrected: string[] = [];
    const seenEntries = new Set<string>();

    for (const item of job.items) {
      const entry = matchLedgerEntry(ledgerEntries, item);
      const entrySupp = entry?.supplements?.length ?? 0;
      supp += Math.max(item.supplementsCount ?? 0, entrySupp);

      const hasArxivIdentity = Boolean(item.arxivId || entry?.arxivId);
      const hasArchivedArxivSource = Boolean(
        hasArxivIdentity && entry?.supplements?.some(isArxivSourceSupplement),
      );
      if (hasArchivedArxivSource) {
        arxivSrc += 1;
      }

      if (entry && !seenEntries.has(entry.bibKey)) {
        seenEntries.add(entry.bibKey);
        if (entry.retractionAlert?.isRetracted) {
          retracted.push(entry.title || item.title || entry.bibKey);
        } else if (entry.retractionAlert?.hasCorrection) {
          corrected.push(entry.title || item.title || entry.bibKey);
        }
      }
    }

    return {
      supplementsTotal: supp,
      arxivSourceCount: arxivSrc,
      retractedTitles: retracted,
      correctedTitles: corrected,
    };
  }, [job.items, ledgerEntries]);

  const directActiveCount = counts.downloading + counts.queued;
  const directTotal = verifiedCount + directActiveCount;
  const progressPct = counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0;

  const isCompleted = job.status === 'completed';
  const isWaitingUser =
    !isCompleted &&
    (job.status === 'waiting_user' ||
      (directActiveCount === 0 && (counts.loginNeeded > 0 || counts.disambiguationNeeded > 0)));

  const zoteroAvailable = Boolean(zoteroStatus?.connectorAvailable || zoteroStatus?.running);
  const showZoteroButton = zoteroStatus !== undefined || Boolean(onSaveToZotero);

  const handleUseMyBrowser = () => {
    onOpenInUserBrowser?.();
    setBrowserClaimPhase(hasDownloadsClaimConsent ? 'watching' : 'ask_consent');
  };

  const handleConsentChoice = (allow: boolean) => {
    onConfirmDownloadsClaim?.(allow);
    setBrowserClaimPhase(allow ? 'watching' : 'manual');
  };

  const handleSubmitLocalClaim = async (item: LiteratureJobItem) => {
    const trimmed = claimPathDraft.trim();
    if (!trimmed || !onClaimLocalFile || claimSubmitting) return;
    setClaimSubmitting(true);
    try {
      const res = await onClaimLocalFile(item, trimmed);
      if (!res || !res.success) {
        const qName = extractSafeFileName(res?.quarantinePath);
        const detail = [
          res?.error || (res?.failureCode ? t(res.failureCode) : ''),
          qName ? t('claimFileQuarantined', { fileName: qName }) : '',
        ]
          .filter(Boolean)
          .join(' · ');
        setClaimFeedbackByItem((prev) => ({
          ...prev,
          [item.itemId]: { ok: false, message: detail || t('claimFileFailed') },
        }));
      } else {
        setClaimFeedbackByItem((prev) => ({
          ...prev,
          [item.itemId]: { ok: true, message: t('claimFileSuccess') },
        }));
        setClaimPathDraft('');
      }
    } catch (error) {
      const msg =
        error instanceof Error && error.message ? error.message : t('claimFileFailed');
      setClaimFeedbackByItem((prev) => ({
        ...prev,
        [item.itemId]: { ok: false, message: msg },
      }));
    } finally {
      setClaimSubmitting(false);
    }
  };

  const renderMetadataBadges = () => {
    if (supplementsTotal <= 0 && arxivSourceCount <= 0) return null;
    return (
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2 text-xs text-[var(--ink-secondary)]">
        {supplementsTotal > 0 && (
          <span
            data-testid="literature-supplements-badge"
            className="inline-flex items-center rounded-md border border-[var(--line)] bg-[var(--paper-inset)] px-2 py-0.5 tabular-nums"
          >
            {t('supplementsCount', { count: supplementsTotal })}
          </span>
        )}
        {arxivSourceCount > 0 && (
          <span
            data-testid="literature-arxiv-source-badge"
            className="inline-flex items-center rounded-md border border-[var(--line)] bg-[var(--paper-inset)] px-2 py-0.5 tabular-nums"
          >
            {t('arxivSourceCount', { count: arxivSourceCount })}
          </span>
        )}
      </div>
    );
  };

  const renderRetractionBanners = () => {
    if (retractedTitles.length === 0 && correctedTitles.length === 0) return null;
    return (
      <div className="space-y-1.5 border-b border-[var(--line-subtle)] px-4 py-2.5">
        {retractedTitles.length > 0 && (
          <div
            data-testid="literature-retraction-banner"
            className="rounded-lg border border-[var(--error)] bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--ink)]"
          >
            <span
              aria-hidden="true"
              data-testid="literature-retraction-dot"
              className="mr-1.5 inline-block h-2 w-2 rounded-full bg-[var(--error)] align-middle"
            />
            <span className="font-semibold text-[var(--ink)]">{t('retractionAlert')}</span>
            <span className="ml-1.5 text-[var(--ink)]">
              {retractedTitles.join(' · ')}
            </span>
          </div>
        )}
        {correctedTitles.length > 0 && (
          <div
            data-testid="literature-correction-banner"
            className="rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3 py-2 text-xs text-[var(--ink)]"
          >
            <span className="font-semibold text-[var(--ink)]">{t('correctionAlert')}</span>
            <span className="ml-1.5 text-[var(--ink-secondary)]">
              {correctedTitles.join(' · ')}
            </span>
          </div>
        )}
      </div>
    );
  };

  const renderAttentionItemRow = (item: LiteratureJobItem) => {
    const effectiveState = resolveItemAccessState(item);
    const quarantineName = extractSafeFileName(item.quarantinePath);
    const isClaimOpen = claimingItemId === item.itemId;
    const claimFeedback = claimFeedbackByItem[item.itemId];

    const needsExternalHandoff =
      effectiveState === 'CHALLENGE_REQUIRED' || effectiveState === 'POLICY_RESTRICTED';
    const needsAuthHandoff =
      effectiveState === 'AUTH_REQUIRED' || effectiveState === 'AUTH_EXPIRED';
    const isReadOnlyOrNotEntitled =
      effectiveState === 'READ_ONLY' || effectiveState === 'NOT_ENTITLED';
    const isNeedsReview = effectiveState === 'NEEDS_REVIEW' || Boolean(item.reviewRequired);
    const isRateLimited = effectiveState === 'RATE_LIMITED';

    const legacyActions = !effectiveState ? resolveFailureActions(item) : [];
    const canOpenSchoolLogin = Boolean(onOpenSchoolLoginFor || onOpenSchoolLogin);
    const hasViewableFile =
      item.status === 'completed' &&
      Boolean(matchLedgerEntry(ledgerEntries, item) || item.localPdfPath || item.localMdPath);
    const legacyLineAppendedRetryAfter = Boolean(
      !item.accessState && !item.failureMessage?.trim() && item.failureCode && item.retryAfterIso,
    );

    return (
      <div
        key={item.itemId}
        data-testid={`literature-issue-row-${item.itemId}`}
        className="space-y-2 py-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 max-w-full flex-1 basis-44 flex-col gap-1">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <span className="min-w-0 max-w-full truncate text-sm leading-[1.55] font-medium text-[var(--ink)]">
                {formatItemTitle(item)}
              </span>
              {effectiveState && effectiveState !== 'VERIFIED' && (
                <span
                  data-testid={`literature-access-state-${effectiveState}`}
                  className={`inline-flex max-w-full items-center whitespace-normal break-words text-left rounded-md border px-1.5 py-0.5 text-xs font-medium ${accessStateBadgeClass(effectiveState)}`}
                >
                  {t(`accessStates.${effectiveState}`)}
                </span>
              )}
            </div>

            {!item.accessState && (item.failureMessage?.trim() || item.failureCode) && (
              <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                {item.failureMessage?.trim() ||
                  t(item.failureCode ?? 'no_legal_free_fulltext') +
                    (item.retryAfterIso ? ' · ' + item.retryAfterIso : '')}
              </span>
            )}

            {effectiveState === 'CHALLENGE_REQUIRED' && (
              <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                {t('challengeHint')}
              </span>
            )}
            {effectiveState === 'POLICY_RESTRICTED' && (
              <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                {t('policyHint')}
              </span>
            )}
            {isRateLimited && item.retryAfterIso && !legacyLineAppendedRetryAfter && (
              <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                {item.retryAfterIso}
              </span>
            )}
            {isNeedsReview && quarantineName && (
              <span className="font-mono text-xs leading-[1.55] text-[var(--ink-muted)]">
                {t('needsReviewFile', { fileName: quarantineName })}
              </span>
            )}
            {item.accessState && item.failureMessage?.trim() && (
              <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                {item.failureMessage.trim()}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {needsAuthHandoff && (
              <>
                <button
                  type="button"
                  disabled={!canOpenSchoolLogin}
                  onClick={() => {
                    if (onOpenSchoolLoginFor) onOpenSchoolLoginFor(item);
                    else onOpenSchoolLogin?.();
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                >
                  {t('openLoginWindow')}
                </button>
                {onRecheckLogin && (
                  <button
                    type="button"
                    onClick={() => onRecheckLogin()}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('resumeAfterLogin')}
                  </button>
                )}
              </>
            )}

            {needsExternalHandoff && (
              <>
                <button
                  type="button"
                  disabled={!onOpenExternalItem && !onIssueAction}
                  onClick={() => {
                    if (onOpenExternalItem) onOpenExternalItem(item);
                    else onIssueAction?.(item, 'open_original');
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                >
                  {t('openSystemBrowser')}
                </button>
                <button
                  type="button"
                  disabled={!onClaimLocalFile}
                  onClick={() => {
                    setClaimingItemId((prev) => (prev === item.itemId ? null : item.itemId));
                    setClaimPathDraft('');
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
                >
                  {t('claimLocalFile')}
                </button>
              </>
            )}

            {isReadOnlyOrNotEntitled && (
              <button
                type="button"
                disabled={!onOpenExternalItem && !onIssueAction}
                onClick={() => {
                  if (onOpenExternalItem) onOpenExternalItem(item);
                  else onIssueAction?.(item, 'open_original');
                }}
                className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {t('open_original')}
              </button>
            )}

            {isNeedsReview && (
              <>
                {hasViewableFile && onIssueAction && (
                  <button
                    type="button"
                    onClick={() => onIssueAction(item, 'view_file')}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('view_file')}
                  </button>
                )}
                {onClaimLocalFile && (
                  <button
                    type="button"
                    onClick={() => {
                      setClaimingItemId((prev) => (prev === item.itemId ? null : item.itemId));
                      setClaimPathDraft('');
                    }}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('claimLocalFile')}
                  </button>
                )}
              </>
            )}

            {!effectiveState &&
              legacyActions.map((act) => (
                <button
                  key={act}
                  type="button"
                  onClick={() => onIssueAction?.(item, act)}
                  className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                >
                  {t(act)}
                </button>
              ))}

            {isRateLimited && onResumeRateLimited && (
              <button
                type="button"
                data-testid={`literature-resume-rate-limited-${item.itemId}`}
                onClick={() => onResumeRateLimited(item)}
                className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {t('retry')}
              </button>
            )}
          </div>
        </div>

        {isClaimOpen && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] p-2">
            <input
              type="text"
              data-testid={`literature-claim-path-input-${item.itemId}`}
              value={claimPathDraft}
              onChange={(e) => setClaimPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSubmitLocalClaim(item);
              }}
              placeholder={t('claimFilePlaceholder')}
              aria-label={t('claimFilePlaceholder')}
              className="h-7 min-w-0 flex-1 rounded-md border border-[var(--line-strong)] bg-[var(--paper)] px-2 font-mono text-xs text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none"
            />
            <button
              type="button"
              data-testid={`literature-claim-submit-${item.itemId}`}
              disabled={claimSubmitting || !claimPathDraft.trim()}
              onClick={() => void handleSubmitLocalClaim(item)}
              className="inline-flex h-7 shrink-0 items-center rounded-md bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-45"
            >
              {t('claimFileSubmit')}
            </button>
            <button
              type="button"
              onClick={() => {
                setClaimingItemId(null);
                setClaimPathDraft('');
              }}
              className="inline-flex h-7 shrink-0 items-center rounded-md border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2 text-xs text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
            >
              {t('claimFileCancel')}
            </button>
          </div>
        )}

        {claimFeedback && (
          <div
            data-testid={`literature-claim-feedback-${item.itemId}`}
            className={`rounded-md border px-2.5 py-1.5 text-xs ${
              claimFeedback.ok
                ? 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--success)]'
                : 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] text-[var(--ink)]'
            }`}
          >
            {claimFeedback.message}
          </div>
        )}
      </div>
    );
  };

  if (isCompleted) {
    return (
      <section
        aria-label={t('done')}
        data-testid="literature-batch-card"
        data-job-status="completed"
        className={`literature-inline rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[var(--theme-shadow-xs)] [overflow-wrap:anywhere] ${className ?? ''}`}
      >
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--success)]"
            />
            <span className="tabular-nums">{t('stored', { n: verifiedCount })}</span>
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <button
              disabled={!onWriteReview}
              type="button"
              aria-label={t('reviewLabel')}
              data-testid="literature-write-review-btn"
              onClick={() => onWriteReview?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
            >
              <EditIcon className="h-3.5 w-3.5" />
              <span>{t('review')}</span>
            </button>
            <button
              disabled={!onOpenLibrary}
              type="button"
              data-testid="literature-open-library-btn"
              onClick={() => onOpenLibrary?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
            >
              {t('library')}
            </button>

            {showZoteroButton && (
              <button
                type="button"
                data-testid="literature-zotero-push-btn"
                disabled={!zoteroAvailable || !onSaveToZotero}
                title={zoteroAvailable ? t('pushZotero') : t('zoteroOffline')}
                onClick={() => onSaveToZotero?.()}
                className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {t('pushZotero')}
              </button>
            )}

            <div
              className="relative inline-flex"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpenMenu(null);
              }}
              onKeyDown={menuKeys}
            >
              <button
                type="button"
                aria-label={t('more')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'done'}
                onClick={() => setOpenMenu((prev) => (prev === 'done' ? null : 'done'))}
                className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                <MoreIcon className="h-4 w-4" />
              </button>
              {openMenu === 'done' && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-20 mt-1 flex min-w-[192px] flex-col gap-0.5 rounded-[var(--radius-card)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                >
                  <button
                    disabled={!onExportBibtex}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportBibtex?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('bib')}</span>
                  </button>
                  <button
                    disabled={!onExportRis}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportRis?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('ris')}</span>
                  </button>
                  <button
                    disabled={!onAddToKnowledgeBase}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onAddToKnowledgeBase?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex min-h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <FolderIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('knowledge')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {renderMetadataBadges()}
        {renderRetractionBanners()}

        {loginNotice && (
          <div
            data-testid="literature-login-notice"
            className="border-b border-[var(--line-subtle)] bg-[var(--accent-warm-subtle)] px-4 py-2 text-xs text-[var(--ink)]"
          >
            {loginNotice}
          </div>
        )}

        {actionNotice && (
          <div
            data-testid="literature-action-notice"
            className="border-b border-[var(--line-subtle)] bg-[var(--paper-inset)] px-4 py-2 text-xs text-[var(--ink-secondary)]"
          >
            {actionNotice}
          </div>
        )}

        {verifiedItems.length > 0 && (
          <div className="border-b border-[var(--line-subtle)] px-4 py-2">
            <button
              type="button"
              data-testid="literature-verified-list-toggle"
              aria-expanded={verifiedListExpanded}
              onClick={() => setVerifiedListExpanded((prev) => !prev)}
              className="rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            >
              {verifiedListExpanded ? t('hideSavedPapers') : t('showSavedPapers')}
            </button>
            {verifiedListExpanded && (
              <ul className="mt-2 divide-y divide-[var(--line-subtle)]">
                {verifiedItems.map((item) => (
                  <li
                    key={item.itemId}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                  >
                    <span className="min-w-0 max-w-full flex-1 truncate text-xs font-medium text-[var(--ink)]">
                      {formatItemTitle(item)}
                    </span>
                    <span
                      data-testid="literature-access-state-VERIFIED"
                      className={`inline-flex max-w-full items-center whitespace-normal break-words text-left rounded-md border px-1.5 py-0.5 text-xs font-medium ${accessStateBadgeClass('VERIFIED')}`}
                    >
                      {t('accessStates.VERIFIED')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {attentionItems.length > 0 && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs leading-[1.55] font-semibold text-[var(--ink-secondary)] tabular-nums">
                {t('issues', { n: attentionItems.length })}
              </div>
              {onRetryMissing && (
                <button
                  type="button"
                  data-testid="literature-retry-missing-btn"
                  disabled={retryingMissing}
                  onClick={() => onRetryMissing()}
                  className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                >
                  {t('retryMissing')}
                </button>
              )}
            </div>
            <div className="divide-y divide-[var(--line-subtle)]">
              {attentionItems.map((item) => renderAttentionItemRow(item))}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={isWaitingUser ? (counts.loginNeeded ? t('waiting') : t('confirm')) : t('batch')}
      data-testid="literature-batch-card"
      data-job-status={isWaitingUser ? 'waiting_user' : 'running'}
      className={`literature-inline rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[var(--theme-shadow-xs)] [overflow-wrap:anywhere] ${className ?? ''}`}
    >
      {/* Header */}
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              isWaitingUser ? 'bg-[var(--accent-warm)]' : 'bg-[var(--status-running)]'
            }`}
          />
          <span className="tabular-nums">
            {isWaitingUser && counts.loginNeeded > 0
              ? t('loginTitle', {
                  n: verifiedCount,
                  login: counts.loginNeeded,
                })
              : isWaitingUser
                ? t('confirm')
                : t('running')}
          </span>
        </span>
        <span className="text-xs tabular-nums text-[var(--ink-muted)]">
          {directActiveCount > 0
            ? t('summary', {
                n: verifiedCount,
                directTotal,
                total: counts.total,
              })
            : t('total', { total: counts.total })}
        </span>
      </div>

      {/* Progress bar */}
      <div className="border-b border-[var(--line-subtle)] px-4 pb-3">
        <div
          role="progressbar"
          aria-label={t('progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
          className="h-1 overflow-hidden rounded-full bg-[var(--usage-track)]"
        >
          <div
            className={`h-full rounded-full motion-safe:transition-[width] duration-200 ${
              isWaitingUser ? 'bg-[var(--accent-warm)]' : 'bg-[var(--status-running)]'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {renderMetadataBadges()}
      {renderRetractionBanners()}

      {loginNotice && (
        <div
          data-testid="literature-login-notice"
          className="border-b border-[var(--line-subtle)] bg-[var(--accent-warm-subtle)] px-4 py-2 text-xs text-[var(--ink)]"
        >
          {loginNotice}
        </div>
      )}

      {actionNotice && (
        <div
          data-testid="literature-action-notice"
          className="border-b border-[var(--line-subtle)] bg-[var(--paper-inset)] px-4 py-2 text-xs text-[var(--ink-secondary)]"
        >
          {actionNotice}
        </div>
      )}

      <div className="divide-y divide-[var(--line-subtle)]">
        {/* Direct downloads summary */}
        {directTotal > 0 && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-h-7 items-center gap-2 text-sm text-[var(--ink)]">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  directActiveCount > 0 ? 'bg-[var(--status-running)]' : 'bg-[var(--success)]'
                }`}
              />
              <span className="tabular-nums">
                {directActiveCount > 0
                  ? t('direct', {
                      directTotal,
                      n: verifiedCount,
                      directActiveCount,
                    })
                  : t('verified', { n: verifiedCount })}
              </span>
            </div>
            {directActiveCount > 0 && (
              <span className="font-mono text-xs text-[var(--ink-muted)]">papers/</span>
            )}
          </div>
        )}

        {/* Disambiguation section (inline 2-choice + {t('neither')}, zero match %) */}
        {disambiguationItems.length > 0 && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-h-7 items-center gap-2 text-sm text-[var(--ink)]">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                />
                <span className="tabular-nums">
                  {t('matches', { n: disambiguationItems.length })}
                </span>
              </div>
              <button
                type="button"
                aria-expanded={ambigExpanded}
                onClick={() => setAmbigExpanded((prev) => !prev)}
                className="inline-flex h-7 shrink-0 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {ambigExpanded ? t('collapse') : t('choose')}
              </button>
            </div>

            {ambigExpanded && (
              <div className="space-y-2.5">
                {disambiguationItems.map((item) => (
                  <div
                    key={item.itemId}
                    data-testid={`literature-disambig-${item.itemId}`}
                    className="space-y-1.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3 py-2"
                  >
                    <div className="text-xs leading-[1.55] font-semibold text-[var(--ink-secondary)]">
                      {item.rawQuery}
                    </div>
                    <div className="space-y-1">
                      {(item.candidates ?? []).map((cand) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => onResolveDisambiguation?.(item.itemId, cand.id)}
                          className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent-warm)]"
                        >
                          <span
                            aria-hidden="true"
                            className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium leading-[1.38] text-[var(--ink)]">
                              {cand.title}
                            </span>
                            <span className="mt-0.5 block text-xs leading-[1.55] text-[var(--ink-muted)]">
                              {formatCandidateMeta(cand.authors, cand.year, cand.journal)}
                            </span>
                          </span>
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => onResolveDisambiguation?.(item.itemId, 'none')}
                        className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--line-strong)]"
                      >
                        <span
                          aria-hidden="true"
                          className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium leading-[1.38] text-[var(--ink)]">
                            {t('neither')}
                          </span>
                          <span className="mt-0.5 block text-xs leading-[1.55] text-[var(--ink-muted)]">
                            {t('skipOne')}
                          </span>
                        </span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* School login merged row + browser auto-claim flow */}
        {loginItems.length > 0 && (
          <div className="px-4 py-3">
            {browserClaimPhase === 'ask_consent' ? (
              <div
                data-testid="literature-downloads-consent"
                className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                  />
                  <span>{t('ask')}</span>
                </div>
                <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">{t('scope')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(true)}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                  >
                    {t('allow')}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(false)}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('drag')}
                  </button>
                </div>
              </div>
            ) : browserClaimPhase === 'watching' || browserClaimPhase === 'manual' ? (
              <div
                data-testid={
                  browserClaimPhase === 'manual'
                    ? 'literature-manual'
                    : 'literature-downloads-watching'
                }
                className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-running)]"
                    />
                    <span className="tabular-nums">
                      {browserClaimPhase === 'manual'
                        ? t('manual')
                        : t('watch', {
                            claimedCount,
                            total: loginItems.length,
                          })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onStopClaim?.();
                      setBrowserClaimPhase('idle');
                    }}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('back')}
                  </button>
                </div>
                <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">
                  {browserClaimPhase === 'manual'
                    ? null
                    : lastClaimedFileName
                      ? t('copied', { lastClaimedFileName })
                      : t('save')}
                </p>
              </div>
            ) : (
              <div
                className={
                  isWaitingUser
                    ? 'space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3'
                    : 'space-y-2.5'
                }
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                    />
                    <span className="tabular-nums">{t('login', { n: loginItems.length })}</span>
                    <button
                      type="button"
                      aria-expanded={loginListExpanded}
                      onClick={() => setLoginListExpanded((prev) => !prev)}
                      className="rounded-md px-1.5 py-0.5 text-xs font-normal text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                    >
                      {loginListExpanded ? t('hide') : t('show')}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      disabled={!onOpenSchoolLogin}
                      type="button"
                      onClick={() => onOpenSchoolLogin?.()}
                      className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                    >
                      {t('login_institution')}
                    </button>
                    {isWaitingUser && (
                      <>
                        <button
                          disabled={!onOpenInUserBrowser}
                          type="button"
                          onClick={handleUseMyBrowser}
                          className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                        >
                          {t('browser')}
                        </button>

                        <div
                          className="relative inline-flex"
                          onBlur={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget))
                              setOpenMenu(null);
                          }}
                          onKeyDown={menuKeys}
                        >
                          <button
                            type="button"
                            aria-label={t('options')}
                            aria-haspopup="menu"
                            aria-expanded={openMenu === 'wait'}
                            onClick={() => setOpenMenu((prev) => (prev === 'wait' ? null : 'wait'))}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            <MoreIcon className="h-4 w-4" />
                          </button>
                          {openMenu === 'wait' && (
                            <div
                              role="menu"
                              className="absolute right-0 top-full z-20 mt-1 flex min-w-[172px] flex-col gap-0.5 rounded-[var(--radius-card)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                            >
                              <button
                                type="button"
                                disabled={!onSkipLoginItems}
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenu(null);
                                  onSkipLoginItems?.();
                                }}
                                className="disabled:opacity-50 flex min-h-8 w-full items-center rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                              >
                                {t('skip', { n: loginItems.length })}
                              </button>
                              <button
                                type="button"
                                disabled={!onRecheckLogin}
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenu(null);
                                  onRecheckLogin?.();
                                }}
                                className="disabled:opacity-50 flex min-h-8 w-full items-center rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs leading-[1.45] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                              >
                                {t('check')}
                              </button>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {isWaitingUser && (
                  <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">{t('after')}</p>
                )}

                {loginListExpanded && (
                  <ul className="space-y-1 border-t border-[var(--line-subtle)] pt-2 text-xs leading-[1.55] text-[var(--ink-secondary)]">
                    {loginItems.map((it) => (
                      <li key={it.itemId} className="truncate">
                        · {formatItemTitle(it)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {/* Publisher rate-limit cooldown notice */}
        {rateLimitedItems.length > 0 && (
          <div className="flex items-center gap-2 px-4 py-3 [&>span:last-child]:flex [&>span:last-child]:min-h-7 [&>span:last-child]:items-center text-sm text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
            />
            <span>
              {rateLimitedItems[0]?.retryAfterIso
                ? t('laterAt', {
                    n: rateLimitedItems.length,
                    time: rateLimitedItems[0].retryAfterIso,
                  })
                : t('later', { n: rateLimitedItems.length })}
            </span>
          </div>
        )}

        {/* B4 & P2-17: Per-item manual handoffs + non-handoff failures while waiting_user */}
        {(waitingHandoffItems.length > 0 || waitingNonHandoffFailedItems.length > 0) && (
          <div className="space-y-2 px-4 py-3">
            <div className="text-xs leading-[1.55] font-semibold text-[var(--ink-secondary)] tabular-nums">
              {t('issues', { n: waitingHandoffItems.length + waitingNonHandoffFailedItems.length })}
            </div>
            <div className="divide-y divide-[var(--line-subtle)]">
              {waitingHandoffItems.map((item) => renderAttentionItemRow(item))}
              {waitingNonHandoffFailedItems.map((item) => renderAttentionItemRow(item))}
            </div>
          </div>
        )}

        {/* Unavailable / failed summary while batch is still in progress */}
        {failedItems.length > 0 &&
          waitingHandoffItems.length === 0 &&
          waitingNonHandoffFailedItems.length === 0 && (
          <div className="flex items-center gap-2 px-4 py-3 [&>span:last-child]:flex [&>span:last-child]:min-h-7 [&>span:last-child]:items-center text-sm text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--ink-faint)]"
            />
            <span className="tabular-nums">
              {failedItems.every((item) => item.failureCode === 'no_legal_free_fulltext')
                ? t('noFree', { n: failedItems.length })
                : t('failed', { n: failedItems.length })}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
