import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { PeerReviewRun, PeerReviewSeatAttemptState } from '../../../shared/types/peer-review';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isPeerReviewExecuting } from './peerReviewRunStore';

function working(attempt?: PeerReviewSeatAttemptState | null) {
  return attempt?.status === 'dispatched' || attempt?.status === 'running';
}

export function projectReviewActivity(runs: readonly PeerReviewRun[]) {
  const employeeIds = new Set<string>();
  const teamIds = new Set<string>();
  for (const run of runs) {
    if (!isPeerReviewExecuting(run)) continue;
    if (run.teamId?.trim()) teamIds.add(run.teamId);
    if (run.phase === 'synthesizing' && working(run.synthesis) && run.synthesizerEmployeeId?.trim()) {
      employeeIds.add(run.synthesizerEmployeeId);
    }
    if (run.phase !== 'round1_running' && run.phase !== 'round2_running') continue;
    for (const seat of run.seats) {
      if (working(run.phase === 'round1_running' ? seat.r1 : seat.r2)) {
        employeeIds.add(seat.spec.employeeId);
      }
    }
  }
  return { employeeIds, teamIds };
}

const empty = projectReviewActivity([]);

export function usePeerReviewSidebarActivity() {
  const [activity, setActivity] = useState(empty);
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const controller = new AbortController();
    const { signal } = controller;
    let fetching = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      if (signal.aborted) return;
      if (fetching) {
        dirty = true;
        return;
      }
      fetching = true;
      try {
        const runs = await invoke<PeerReviewRun[]>('cmd_peer_review_list_active_runs');
        if (!signal.aborted) setActivity(Array.isArray(runs) ? projectReviewActivity(runs) : empty);
      } catch {
        if (!signal.aborted) setActivity(empty);
      } finally {
        fetching = false;
        if (dirty && !signal.aborted) {
          dirty = false;
          void refresh();
        }
      }
    }

    function schedule() {
      if (signal.aborted || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 120);
    }

    // Subscribe before reading so a transition during registration cannot be lost.
    void listenWithCleanup('peer-review:changed', schedule, signal).then(refresh, refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return activity;
}
