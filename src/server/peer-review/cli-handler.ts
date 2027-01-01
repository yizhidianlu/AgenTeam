import { createHash } from 'node:crypto';
import { isPeerReviewOrigin } from '../../shared/session-origin';
import type { CreatePeerReviewRunRequest, PeerReviewRun } from '../../shared/types/peer-review';
import { activateSessionTranscript, getActiveSessionTranscript, getPersistedSessionMetadata } from '../SessionStore';
import { trackInboxDelivery } from '../inbox/delivery-tracker';
import type { PeerReviewRouteDeps } from '../routes/peer-review';
import { loadInput, prepareInput, publishedOwnerWorkspace, releaseInput, ReviewInputError } from './attachments';
import { buildPeerReviewContextPacket, type ContextPacketMessage } from './context-packet';
import { PeerReviewRustApiError } from './rust-client';
import { PeerReviewStartValidationError, resolveDelegatedPeerReviewTarget } from './seat-selection';

type Dependencies = PeerReviewRouteDeps & { boundSession: () => string; turnId?: string | null; groupTurn: boolean };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const fail = (code: string, error: string) => ({ success: false, code, error });
const conflict = () => fail('PEER_REVIEW_IDEMPOTENCY_CONFLICT', 'Key already used for another review input.');
const busy = (activeRunId?: string) => ({
  ...fail('PEER_REVIEW_ALREADY_ACTIVE', 'This session already has an active peer review.'), activeRunId,
});

function summary(run: PeerReviewRun) {
  return { runId: run.runId, phase: run.phase, source: run.source ?? 'native', teamId: run.teamId, roundMode: run.roundMode };
}

function receipt(run: PeerReviewRun, created: boolean, mode: ReturnType<typeof resolveDelegatedPeerReviewTarget>['adaptationMode']) {
  const result = { accepted: true, asynchronous: true, created, idempotentReplay: !created, ...summary(run) };
  return { success: true, ...result, data: {
    ...result, triggerUserMessageId: run.triggerUserMessageId ?? null, delegationBriefPath: run.delegationBriefPath ?? null,
    synthesizerEmployeeId: run.synthesizerEmployeeId,
    seats: run.seats.map(({ spec: { seatId, employeeId, displayName, runtime, modelId } }) =>
      ({ seatId, employeeId, displayName, runtime, modelId })),
    adaptation: {
      mode, preservesExistingPromptsAndConfig: true, inheritsPersistentSessionHistory: false,
      enforcesSessionReadOnlyGuardrail: true, teamWorkspaceCwdLocked: true,
      ruleBoundaryNote: mode === 'legacy_readonly_adapted'
        ? '已显式适配只读评审。保留团队提示词和成员配置，隔离子会话不继承常驻历史。'
        : '标准顾问团队在隔离的只读子会话中执行评审。',
    },
  } };
}

async function context(session: string, userQuestion: string, callerWorkspacePath: string) {
  const transcript = getActiveSessionTranscript(session) ?? await activateSessionTranscript(session);
  const messages: ContextPacketMessage[] = [];
  let triggerUserMessageId: string | undefined;
  if (transcript) {
    for (const msg of transcript.writer.projection.messages.values()) {
      if ((msg.role !== 'user' && msg.role !== 'assistant') || typeof msg.content !== 'string'
        || msg.id.startsWith('review-question-') || /<(system-reminder|agenteam-session-event)\b/i.test(msg.content)) continue;
      if (msg.role === 'user') triggerUserMessageId = msg.id;
      messages.push({ role: msg.role, content: msg.content });
      if (messages.length > 12) messages.shift();
    }
  }
  return { triggerUserMessageId, contextPacket: buildPeerReviewContextPacket({ userQuestion, messages, callerWorkspacePath }) };
}

export async function handlePeerReviewCli(route: 'peer-review/start' | 'peer-review/status',
  payload: Record<string, unknown>, deps: Dependencies): Promise<Record<string, unknown>> {
  const callerSessionId = deps.boundSession();
  if (!callerSessionId) return fail('PEER_REVIEW_SESSION_REQUIRED', 'An active session is required.');
  if (deps.groupTurn) return fail('PEER_REVIEW_GROUP_FORBIDDEN', 'Group chat reviews are disabled.');
  if (['source', 'seats', 'selectedSeatEmployeeIds', 'synthesizerSeat', 'synthesizerEmployeeId'].some(k => k in payload)) {
    return fail('PEER_REVIEW_SEAT_OVERRIDE_FORBIDDEN', 'Only the host can select seats and source.');
  }
  let callerWorkspacePath: string;
  try {
    callerWorkspacePath = await publishedOwnerWorkspace(callerSessionId, deps.boundSession);
    if (isPeerReviewOrigin(getPersistedSessionMetadata(callerSessionId)?.origin)) throw new ReviewInputError();
  } catch {
    return fail('PEER_REVIEW_CALLER_INELIGIBLE', 'A published, visible caller session is required.');
  }

  const { rustClient, orchestrator } = deps;
  const runs = (await rustClient.listSessionRuns(callerSessionId)).filter(r => r.callerSessionId === callerSessionId);
  if (route === 'peer-review/status') {
    if (payload.runId === undefined) return { success: true, data: { runs: runs.map(summary) } };
    const match = runs.find(r => r.runId === payload.runId);
    return match ? { success: true, data: summary(match) } : fail('PEER_REVIEW_RUN_NOT_FOUND', 'Run not found in this session.');
  }

  const { teamId, promptText, roundMode = 'two_round', idempotencyKey: key } = payload;
  if (typeof teamId !== 'string' || !teamId.trim()) return fail('PEER_REVIEW_TEAM_REQUIRED', 'Missing team.');
  if (typeof promptText !== 'string' || !promptText.trim() || promptText.length > 64000) {
    return fail('PEER_REVIEW_PROMPT_INVALID', 'Brief must contain 1–64000 characters.');
  }
  if ((roundMode !== 'one_round' && roundMode !== 'two_round')
    || (key !== undefined && (typeof key !== 'string' || !/^[\w.:-]{1,160}$/.test(key)))) {
    return fail('ARGUMENT_INVALID', 'Invalid rounds or idempotency key.');
  }

  let snapshotId: string | undefined;
  try {
    const target = resolveDelegatedPeerReviewTarget(teamId.trim(), deps);
    const { canonicalTeamId, seats, synthesizerSeat, policy, advisoryTeamWorkspacePath, adaptationMode } = target;
    const hash = digest(promptText);
    const idempotencyKey = key ?? 'pr-cli-' + digest(JSON.stringify([deps.turnId || 'turn', canonicalTeamId, hash])).slice(0, 32);
    const prior = runs.find(r => r.idempotencyKey === idempotencyKey);
    if (prior) {
      return prior.source === 'delegated_team' && prior.teamId === canonicalTeamId && prior.roundMode === roundMode
        && prior.delegationBriefDigest === hash ? receipt(prior, false, adaptationMode) : conflict();
    }
    const active = runs.find(r => ['pending', 'round1_running', 'round2_running', 'synthesizing'].includes(r.phase));
    if (active) return busy(active.runId);
    const { triggerUserMessageId, contextPacket } = await context(callerSessionId, promptText, callerWorkspacePath);
    const request: CreatePeerReviewRunRequest = {
      callerSessionId, idempotencyKey, source: 'delegated_team', triggerUserMessageId, delegationBrief: promptText,
      teamId: canonicalTeamId, synthesizerEmployeeId: synthesizerSeat.employeeId, roundMode, policy, seats,
    };
    if (/(?:^|\s)@\S/.test(promptText)) {
      const ref = await prepareInput({ callerSessionId, idempotencyKey, text: promptText, contextPacket }, deps.boundSession());
      snapshotId = ref.inputSnapshotId;
      Object.assign(request, ref);
      loadInput(request, [...seats, synthesizerSeat]);
    }
    if (deps.boundSession() !== callerSessionId) throw new ReviewInputError();
    const { run, created } = await rustClient.createOrGetRun(request);
    if (created) {
      void trackInboxDelivery(() => orchestrator.executeCreatedRun(run, {
        request, contextPacket, callerWorkspacePath, advisoryTeamWorkspacePath, synthesizerSeat,
      })).catch(err => console.error('[peer-review] delegated execution failed', err));
    }
    return receipt(run, created, adaptationMode);
  } catch (err) {
    if (snapshotId) {
      const current = await rustClient.listSessionRuns(callerSessionId).catch(() => undefined);
      if (current && !current.some(r => r.inputSnapshotId === snapshotId)) releaseInput(snapshotId);
    }
    if (err instanceof PeerReviewStartValidationError) {
      return { ...fail(err.code, err.message), fallbackMode: 'plain_text_delegation',
        suggestion: 'Retain plain-text delegation via agenteam employee send or agenteam session send.' };
    }
    if (err instanceof PeerReviewRustApiError && err.code === 'active_peer_review_conflict') return busy();
    if (err instanceof PeerReviewRustApiError && err.code === 'input_snapshot_conflict') return conflict();
    if (err instanceof ReviewInputError) return fail('PEER_REVIEW_INPUT_INVALID', err.message);
    throw err;
  }
}
