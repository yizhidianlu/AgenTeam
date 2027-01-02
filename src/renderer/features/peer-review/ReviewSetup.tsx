import { useState } from 'react';
import { PeerReviewSetupCard } from './PeerReviewSetupCard';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

export default function ReviewSetup({
  review,
  onPickerOpen,
}: {
  review: PeerReviewComposerState;
  onPickerOpen: (open: boolean) => void;
}) {
  const [teamId, setTeamId] = useState(
    (review.drawerOpen && review.drawerTeamId) || review.linkedCandidate?.teamId,
  );
  const team = review.candidates.find((c) => c.teamId === teamId) ?? review.candidates[0];
  if (!review.ready) return null;
  return (
    <PeerReviewSetupCard
      employees={review.employees}
      onConfigure={review.openDrawer}
      team={team}
      configure={review.drawerOpen}
      onTeam={setTeamId}
      onPickerOpen={onPickerOpen}
      candidates={review.candidates}
      initialRoundMode={review.roundMode}
      onLinked={review.linkTeam}
      onClose={review.drawerOpen ? review.closeDrawer : review.closeSetup}
    />
  );
}
