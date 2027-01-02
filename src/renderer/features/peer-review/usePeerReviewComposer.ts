import type { InitialMessage } from '../chat/tabContract';
import { snapshotReviewTeam } from './reviewTeam';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PeerReviewRoundMode,
  PeerReviewRun,
} from '../../../shared/types/peer-review';

import {
  getEmployeesSnapshot,
  listEmployees,
  subscribeEmployees,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { useConfig } from '@/hooks/useConfig';
import type { Message } from '@/types/chat';

import {
  cancelPeerReviewRun,
  createTabTransport,
  peerReviewErrorMessage,
  resumePeerReviewRun,
  prepareReviewInput,
  startPeerReviewRun,
  type PeerReviewTransport,
} from './peerReviewClient';
import {
  buildPeerReviewContextPacket,
  buildSynthesizerSeat,
  evaluatePeerReviewSend,
  persistPeerReviewPreferences, selectedReviewIds, usableReviewIds,
  resolveAdvisoryTeamCandidates,
  getPeerReviewPreferences,
  updatePeerReviewPreferences,
  usePeerReviewPreferences,
  type AdvisoryTeamCandidate,
} from './peerReviewConfig';
import {
  isPeerReviewExecuting,
  peerReviewRunStore,
  useSessionPeerReviews,
} from './peerReviewRunStore';

import type { ImageAttachment } from '@/components/chat-input/types';
import { imagePayloadForSend } from '@/context/userImageAttachmentProjection';
import { attachmentSignature } from './peerReviewConfig';

export interface UsePeerReviewComposerOptions {
  attachmentSignature?: string;
  sessionId: string | null | undefined;
  workspacePath: string | null | undefined;
  messages: readonly Pick<Message, 'role' | 'content'>[];
  currentRuntime?: string;
  currentProviderId?: string | null;
  currentModelId?: string | null;
  tabApi?: {
    apiGet: <T>(path: string) => Promise<T>;
    apiPost: <T>(path: string, body?: unknown) => Promise<T>;
  } | null;
  isColdReadOnlyPreview?: boolean;
  disabled?: boolean;
  materializeOwner?: () => Promise<{ sessionId: string }>;
  onError?: (message: string, attachment?: boolean) => void;
}

export interface PeerReviewComposerState {
  ready: boolean;
  armed: boolean;
  pinned: boolean;
  roundMode: PeerReviewRoundMode;
  setupOpen: boolean;
  drawerOpen: boolean;
  linkedCandidate: AdvisoryTeamCandidate | null;
  employees: readonly EmployeeRecord[];
  drawerTeamId?: string;
  candidates: AdvisoryTeamCandidate[];
  sessionRuns: readonly PeerReviewRun[];
  activeExecutingRun: PeerReviewRun | null;
  visibleProgressRun: PeerReviewRun | null;
  cancellingRunId: string | null;
  resumingRunId: string | null;
  toggleArmed: () => void;
  setArmed: (next: boolean) => void;
  setPinned: (next: boolean) => void;
  setRoundMode: (next: PeerReviewRoundMode) => void;
  openSetup: () => void;
  closeSetup: () => void;
  openDrawer: (id?: string) => void;
  closeDrawer: () => void;
  linkTeam: (teamId: string, roundMode?: PeerReviewRoundMode, ids?: string[]) => boolean;
  startReviewForPrompt: (
    text: string,
    opts?: { launch?: InitialMessage['peerReview']; hasAttachments?: boolean; images?: ImageAttachment[]; isDecisionTurn?: boolean },
  ) => Promise<'passthrough' | 'started' | 'rejected'>;
  cancelRun: (runId: string) => Promise<void>;
  resumeRun: (
    runId: string,
    mode: 'continue_synthesis' | 'retry_seat',
    retry?: { seatId?: string; target?: 'r1' | 'r2' | 'synthesis' },
  ) => Promise<void>;
  dismissProgressRun: (runId: string) => void;
}

/**
 * UI-agnostic state machine for One-Shot peer review, advisory team linking,
 * background run tracking, and D2-A stop/cancel actions.
 *
 * The bottom composer trigger button is intentionally decoupled so any button
 * style can plug into `toggleArmed` / `armed` / `pinned`.
 */
export function usePeerReviewComposer(
  options: UsePeerReviewComposerOptions,
): PeerReviewComposerState {
  const {
    sessionId,
    workspacePath,
    messages,
    currentRuntime,
    currentProviderId,
    currentModelId,
    tabApi,
    isColdReadOnlyPreview = false,
    onError, materializeOwner,
  } = options;
  const { t } = useTranslation('chat');
  const sessionIdRef = useRef(sessionId);
  useLayoutEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  const { projects, config, isLoading, error: configError } = useConfig();
  const agents = config?.agents;
  const prefs = usePeerReviewPreferences();

  const [employeesLoaded, setEmployeesLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [pinAfterSetup, setPinAfterSetup] = useState(false);
  const [employees, setEmployees] = useState<readonly EmployeeRecord[]>([]);
  const [armedState, setArmedState] = useState<boolean>(prefs.pinned);
  const [setupOpen, setSetupOpen] = useState(false);
  const [drawerTeamId,setDrawerTeamId]=useState<string>();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [resumingRunId, setResumingRunId] = useState<string | null>(null);
  const [dismissedRunIds, setDismissedRunIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let active = true;
    void listEmployees()
      .then((list) => {
        if (active && Array.isArray(list)) {
          setEmployees(list);
          setEmployeesLoaded(true);
        }
      })
      .catch(() => undefined)
      .finally(() => { if (active) setReady(true); });
    const unsub = subscribeEmployees(() => {
      if (active) setEmployees(getEmployeesSnapshot());
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  // Load existing runs on session mount; unmounting the Tab never cancels a run.
  useEffect(() => {
    if (!sessionId || !workspacePath) return;
    void peerReviewRunStore.loadSession(sessionId, workspacePath).catch(() => undefined);
  }, [sessionId, workspacePath]);

  const candidates = useMemo(
    () =>
      resolveAdvisoryTeamCandidates({
        projects: Array.isArray(projects) ? projects : [],
        agents: Array.isArray(agents) ? agents : [],
        employees: Array.isArray(employees) ? employees : [],
      }),
    [agents, employees, projects],
  );

  const linkedCandidate = useMemo(() => {
    if (!prefs.linkedTeamId) return null;
    return (
      candidates.find(
        (item) => (item.teamId === prefs.linkedTeamId || item.projectId === prefs.linkedTeamId) && usableReviewIds(item).length >= 2 && selectedReviewIds(item).length >= 2,
      ) ?? null
    );
  }, [candidates, prefs]);

  // Keep the persisted link for transient failures and newly provisioned teams
  // until both stores have caught up. An invalid binding cannot arm the UI.
  const invalidLink = employeesLoaded && isLoading === false && !configError &&
    Array.isArray(projects) && !!prefs.linkedTeamId && !linkedCandidate;
  const armed = armedState && !invalidLink;
  const retry = useRef<{ signature: string; key: string; ref?: Awaited<ReturnType<typeof prepareReviewInput>> } | null>(null);
  const generation = useRef(0);
  useLayoutEffect(() => { generation.current++; }, [options.attachmentSignature, sessionId, armed]);
  const sessionRuns = useSessionPeerReviews(sessionId);

  const activeExecutingRun = useMemo(() => {
    for (let i = sessionRuns.length - 1; i >= 0; i -= 1) {
      if (isPeerReviewExecuting(sessionRuns[i])) return sessionRuns[i];
    }
    return null;
  }, [sessionRuns]);

  const visibleProgressRun = useMemo(() => {
    if (activeExecutingRun) return activeExecutingRun;
    for (let i = sessionRuns.length - 1; i >= 0; i -= 1) {
      const run = sessionRuns[i];
      if (dismissedRunIds.has(run.runId)) continue;
      if (
        (run.phase === 'wait_for_user' && run.interruptedFrom != null) ||
        run.phase === 'failed' ||
        run.phase === 'cancelled'
      ) {
        return run;
      }
    }
    return null;
  }, [activeExecutingRun, dismissedRunIds, sessionRuns]);

  const withTransport = useCallback(
    async <T,>(runKey: string, work: (transport: PeerReviewTransport) => Promise<T>): Promise<T> => {
      if (tabApi && !isColdReadOnlyPreview) {
        return work(createTabTransport(tabApi));
      }
      if (!sessionId || !workspacePath) {
        throw new Error(t('peerReview.failed'));
      }
      return peerReviewRunStore.withCompanion(runKey, sessionId, workspacePath, work);
    },
    [isColdReadOnlyPreview, sessionId, t, tabApi, workspacePath],
  );

  const setArmed = useCallback(
    (next: boolean) => {
      if (next && !linkedCandidate) {
        setSetupOpen(true);
        setArmedState(false);
        return;
      }
      if (!next) updatePeerReviewPreferences({ pinned: false });
      setArmedState(next);
      if (!next) {
        setDrawerOpen(false);
      }
    },
    [linkedCandidate],
  );

  const toggleArmed = useCallback(() => {
    if (armed) {
      updatePeerReviewPreferences({ pinned: false });
      setArmedState(false);
      setDrawerOpen(false);
      return;
    }
    if (!linkedCandidate) {
      setSetupOpen(true);
      return;
    }
    setArmedState(true);
  }, [armed, linkedCandidate]);

  const setPinned = useCallback((next: boolean) => {
    if (next && !linkedCandidate) {
      setPinAfterSetup(true);
      setSetupOpen(true);
      return;
    }
    updatePeerReviewPreferences({ pinned: next });
    if (next) {
      setArmedState(true);
    }
  }, [linkedCandidate]);

  const setRoundMode = useCallback((next: PeerReviewRoundMode) => {
    updatePeerReviewPreferences({ roundMode: next });
  }, []);

  const linkTeam = useCallback((teamId: string, roundMode?: PeerReviewRoundMode, ids?: string[]) => {
    if (!persistPeerReviewPreferences({
      linkedTeamId: teamId,
      ...(ids && { seatsByTeam: { ...getPeerReviewPreferences().seatsByTeam, [teamId]: ids } }),
      ...(pinAfterSetup ? { pinned: true } : {}),
      ...(roundMode ? { roundMode } : {}),
    })) return false;
    setPinAfterSetup(false);
    setDrawerOpen(false);
    setSetupOpen(false);
    setArmedState(true);
    return true;
  }, [pinAfterSetup]);

  const startReviewForPrompt = useCallback(
    async (
      text: string,
      opts?: { launch?: InitialMessage['peerReview']; hasAttachments?: boolean; images?: ImageAttachment[]; isDecisionTurn?: boolean },
    ): Promise<'passthrough' | 'started' | 'rejected'> => {
      onError?.('');
      const version = ++generation.current;
      const check = evaluatePeerReviewSend({
        images: opts?.images,
        armed: armed || !!opts?.launch || !!activeExecutingRun,
        isDecisionTurn: opts?.isDecisionTurn,
        hasAttachments: opts?.hasAttachments === true,
        activeExecutingRun,
      });
      if (check.kind === 'passthrough') return 'passthrough';
      if (check.kind === 'reject') {
        onError?.(t(check.reasonKey), check.reasonKey === 'peerReview.toggle.attachments');
        return 'rejected';
      }
      if (!linkedCandidate || (opts?.launch && opts.launch.teamId !== linkedCandidate.teamId)) {
        onError?.(t('peerReview.failed'));
        setSetupOpen(true);
        return 'rejected';
      }
      if (!sessionId || !workspacePath) {
        onError?.(t('peerReview.failed'));
        return 'rejected';
      }

      try {
        const ownerId = materializeOwner ? (await materializeOwner()).sessionId : sessionId;
        const signature = JSON.stringify([ownerId, text, attachmentSignature(opts?.images, text), linkedCandidate.teamId]);
        if (retry.current?.signature !== signature) retry.current = { signature, key: 'pr-' + crypto.randomUUID() };
        const attempt = retry.current;
        const idempotencyKey = attempt.key;
        const candidate = await snapshotReviewTeam(linkedCandidate);
        const synthesizerSeat = buildSynthesizerSeat({
          candidate,
          fallbackRuntime: currentRuntime,
          fallbackProviderId: currentProviderId,
          fallbackModelId: currentModelId,
          fallbackName: t('peerReview.setup.lead'),
        });
        const contextPacket = buildPeerReviewContextPacket(text, messages);

        const res = await withTransport(idempotencyKey, async (transport) => {
          if (!attempt.ref && (opts?.images?.length || /(?:^|\s)@\S/.test(text))) {
            attempt.ref = await prepareReviewInput(transport, { callerSessionId: ownerId, idempotencyKey, text, contextPacket,
              images: opts?.images?.map(imagePayloadForSend) });
            if (!attempt.ref?.inputSnapshotId || !attempt.ref.inputSnapshotDigest) {
              throw Object.assign(new Error(), { errorCode: 'review_input' });
            }
          }
          return startPeerReviewRun(transport, {
            originalText: text,
            request: {
              ...attempt.ref,
              callerSessionId: ownerId,
              idempotencyKey,
              teamId: linkedCandidate.teamId,
              roundMode: opts?.launch?.roundMode ?? prefs.roundMode,
              seats: candidate.snapshot.seats,
              selectedSeatEmployeeIds: candidate.snapshot.seats.map(s => s.employeeId),
            },
            contextPacket,
            advisoryTeamWorkspacePath: linkedCandidate.workspacePath,
            callerWorkspacePath: workspacePath,
            synthesizerSeat,
          });
        });
        if (retry.current === attempt) retry.current = null;
        peerReviewRunStore.follow(res.run, workspacePath);
        if (!prefs.pinned) {
          setArmedState(false);
        }
        setDrawerOpen(false);
        return 'started';
      } catch (error) {
        if (sessionIdRef.current === sessionId && generation.current === version) {
          const code = (error as { errorCode?: string })?.errorCode;
          if (code === 'review_vision') onError?.(t('peerReview.toggle.vision') + ' ' + peerReviewErrorMessage(error, ''), true);
          else if (code === 'review_input') {
            retry.current = null;
            onError?.(t('peerReview.toggle.invalidInput'), true);
          }
          else onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
        }
        return 'rejected';
      }
    },
    [
      activeExecutingRun,
      armed,
      currentModelId,
      currentProviderId,
      currentRuntime,
      linkedCandidate,
      messages,
      materializeOwner,
      onError,
      prefs.pinned,
      prefs.roundMode,
      sessionId,
      t,
      withTransport,
      workspacePath,
    ],
  );

  const cancelRun = useCallback(
    async (runId: string) => {
      if (cancellingRunId === runId) return;
      setCancellingRunId(runId);
      try {
        const res = await withTransport(runId, (transport) =>
          cancelPeerReviewRun(transport, runId),
        );
        peerReviewRunStore.publish(res.run);
      } catch (error) {
        if (sessionIdRef.current === sessionId) {
          onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
        }
      } finally {
        setCancellingRunId((cur) => (cur === runId ? null : cur));
      }
    },
    [cancellingRunId, onError, sessionId, t, withTransport],
  );

  const resumeRun = useCallback(
    async (
      runId: string,
      mode: 'continue_synthesis' | 'retry_seat',
      retry?: { seatId?: string; target?: 'r1' | 'r2' | 'synthesis' },
    ) => {
      if (resumingRunId === runId || !linkedCandidate || !workspacePath) return;
      setResumingRunId(runId);
      try {
        const candidate = await snapshotReviewTeam(linkedCandidate).catch(() => linkedCandidate);
        const synthesizerSeat = buildSynthesizerSeat({
          candidate,
          fallbackRuntime: currentRuntime,
          fallbackProviderId: currentProviderId,
          fallbackModelId: currentModelId,
          fallbackName: t('peerReview.setup.lead'),
        });
        const contextPacket = buildPeerReviewContextPacket('', messages);
        const next = await withTransport(runId, (transport) =>
          resumePeerReviewRun(transport, runId, {
            mode,
            retrySeatId: retry?.seatId,
            retryTarget: retry?.target,
            contextPacket,
            advisoryTeamWorkspacePath: linkedCandidate.workspacePath,
            callerWorkspacePath: workspacePath,
            synthesizerSeat,
          }),
        );
        peerReviewRunStore.follow(next, workspacePath);
      } catch (error) {
        if (sessionIdRef.current === sessionId) {
          onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
        }
      } finally {
        setResumingRunId((cur) => (cur === runId ? null : cur));
      }
    },
    [
      currentModelId,
      currentProviderId,
      currentRuntime,
      linkedCandidate,
      messages,
      onError,
      resumingRunId,
      sessionId,
      t,
      withTransport,
      workspacePath,
    ],
  );

  const dismissProgressRun = useCallback((runId: string) => {
    setDismissedRunIds((prev) => {
      const next = new Set(prev);
      next.add(runId);
      return next;
    });
  }, []);

  return {
    ready,
    armed,
    pinned: prefs.pinned && !invalidLink,
    roundMode: prefs.roundMode,
    setupOpen,
    drawerOpen,
    linkedCandidate,
    candidates,
    sessionRuns,
    activeExecutingRun,
    visibleProgressRun,
    cancellingRunId,
    resumingRunId,
    toggleArmed,
    setArmed,
    setPinned,
    setRoundMode,
    openSetup: () => setSetupOpen(true),
    closeSetup: () => { setPinAfterSetup(false); setSetupOpen(false); },
    employees, drawerTeamId,
    openDrawer: (id) => {setSetupOpen(false); setDrawerTeamId(id);setDrawerOpen(true);},
    closeDrawer: () => setDrawerOpen(false),
    linkTeam,
    startReviewForPrompt,
    cancelRun,
    resumeRun,
    dismissProgressRun,
  };
}
