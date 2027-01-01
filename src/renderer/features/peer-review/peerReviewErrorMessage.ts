import type { TFunction } from 'i18next';
import type { PeerReviewSeatAttemptState } from '../../../shared/types/peer-review';

const knownCodes = new Set([
  'inactivity_timeout',
  'hard_timeout',
  'seat_draft_unreadable',
  'seat_metadata_unpublished',
  'PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED',
  'quota_exhausted',
  'safety_filter',
  'host_restarted',
  'cancelled',
  'communication',
]);

export function formatPeerReviewAttemptError(
  attempt: PeerReviewSeatAttemptState,
  t: TFunction<'chat'>,
  kind: 'seat' | 'synthesis',
): string {
  const code = attempt.errorCode ?? '';
  if (knownCodes.has(code)) return t('peerReview.progress.errors.' + code);
  if (code === 'management_port_missing' || code === 'transport_outcome_unknown' ||
      code.startsWith('inbox_deliver_http_')) {
    return t('peerReview.progress.errors.communication');
  }
  return kind === 'seat'
    ? t('peerReview.progress.errors.seat_failed')
    : t('peerReview.progress.errors.synthesis_failed');
}
