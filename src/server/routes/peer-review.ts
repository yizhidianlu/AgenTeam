import { trackInboxDelivery } from '../inbox/delivery-tracker';
import type {
  CreatePeerReviewRunRequest,
  PeerReviewSeatSpec,
  SubmitPeerReviewDecisionRequest,
} from '../../shared/types/peer-review';
import {
  PeerReviewRustApiError,
  type PeerReviewRustClient,
} from '../peer-review/rust-client';
import {
  type DecisionDispatchHandler,
  type PeerReviewOrchestrator,
} from '../peer-review/orchestrator';
import {
  requireAdvisoryProject,
  PeerReviewStartValidationError,
  resolveValidatedPeerReviewStartRequest,
} from '../peer-review/seat-selection';
import type { getSessionMetadata } from '../SessionStore';
import type { loadConfig, loadProjects } from '../utils/admin-config';

import { prepareInput, loadInput, publishedOwnerWorkspace, releaseInput, ReviewInputError } from '../peer-review/attachments';
import { appendReviewQuestion } from '../peer-review/session-sync';

export interface PeerReviewRouteDeps {
  boundSession?: () => string;
  rustClient: PeerReviewRustClient;
  orchestrator: PeerReviewOrchestrator;
  decisionDispatcher: DecisionDispatchHandler;
  homeDir?: string;
  loadProjectsImpl?: typeof loadProjects;
  loadConfigImpl?: typeof loadConfig;
  getSessionMetadataImpl?: typeof getSessionMetadata;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mapError(err: unknown): Response {
  if (err instanceof ReviewInputError) {
    return json({ ok: false, code: err.seats.length ? 'review_vision' : 'review_input', error: err.message, seats: err.seats }, 400);
  }
  if (err instanceof PeerReviewStartValidationError) {
    return json(
      {
        ok: false,
        code: err.code,
        error: err.message,
      },
      err.status,
    );
  }
  if (err instanceof PeerReviewRustApiError) {
    const status =
      err.code === 'run_not_found'
        ? 404
        : err.code === 'active_peer_review_conflict' || err.code === 'revision_conflict' ||
            err.code === 'input_snapshot_conflict' ||
            err.code === 'stale_fence' ||
            err.code === 'decision_already_consumed' ||
            err.code === 'decision_not_consumed' ||
            err.code === 'outbox_superseded'
          ? 409
          : 400;
    return json(
      {
        ok: false,
        code: err.code,
        error: err.message,
        ...(err.currentRevision !== undefined
          ? { currentRevision: err.currentRevision }
          : {}),
        ...(err.currentFence !== undefined ? { currentFence: err.currentFence } : {}),
      },
      status,
    );
  }
  return json(
    {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    },
    500,
  );
}

/**
 * Handles Node HTTP bridge routes under `/api/peer-review/*`:
 * - `POST /api/peer-review/start`
 * - `GET  /api/peer-review/runs/:runId`
 * - `GET  /api/peer-review/session/:sessionId`
 * - `POST /api/peer-review/runs/:runId/cancel`
 * - `POST /api/peer-review/runs/:runId/resume`
 * - `POST /api/peer-review/runs/:runId/decide`
 */
export async function handlePeerReviewRoute(
  pathname: string,
  request: Request,
  deps: PeerReviewRouteDeps,
): Promise<Response | null> {
  if (!pathname.startsWith('/api/peer-review/')) {
    return null;
  }

  try {
    if (pathname === '/api/peer-review/prepare' && request.method === 'POST') {
      try {
        const input = await request.json();
        if (!deps.boundSession) throw new ReviewInputError();
        await publishedOwnerWorkspace(input.callerSessionId, deps.boundSession);
        return json(await prepareInput(input, deps.boundSession()));
      } catch { throw new ReviewInputError(); }
    }
    if (pathname === '/api/peer-review/start' && request.method === 'POST') {
      const body = (await request.json()) as {
        request: CreatePeerReviewRunRequest;
        originalText?: string;
        contextPacket: string;
        advisoryTeamWorkspacePath: string;
        callerWorkspacePath?: string;
        synthesizerSeat: PeerReviewSeatSpec;
      };
      if (!body?.request?.callerSessionId || !body?.request?.idempotencyKey || !body?.advisoryTeamWorkspacePath) {
        return json({ ok: false, error: 'Missing required peer-review start fields.' }, 400);
      }
      body.request = { ...body.request, source: 'native', delegationBrief: undefined, triggerUserMessageId: undefined };
      if (body.originalText !== undefined || body.request.inputSnapshotId) {
        body.request.selectedSeatEmployeeIds ??= body.request.seats.map(s => s.employeeId);
      }
      const normalizedRequest = resolveValidatedPeerReviewStartRequest(
        body.request,
        body.advisoryTeamWorkspacePath,
        {
          homeDir: deps.homeDir,
          loadProjectsImpl: deps.loadProjectsImpl,
          loadConfigImpl: deps.loadConfigImpl,
          getSessionMetadataImpl: deps.getSessionMetadataImpl,
        },
      );
      const callerWorkspacePath = deps.boundSession
        ? await publishedOwnerWorkspace(normalizedRequest.callerSessionId, deps.boundSession) : undefined;
      if (body.originalText !== undefined && !normalizedRequest.inputSnapshotId) {
        if (/(?:^|\s)@\S/.test(body.originalText)) throw new ReviewInputError();
        Object.assign(normalizedRequest, await prepareInput({ ...normalizedRequest, text: body.originalText,
          contextPacket: body.contextPacket }, deps.boundSession?.()));
      }
      let snapshot: ReturnType<typeof loadInput> | undefined;
      if (normalizedRequest.inputSnapshotId || normalizedRequest.inputSnapshotDigest) {
        if (!callerWorkspacePath) throw new ReviewInputError();
        try {
          snapshot = loadInput(normalizedRequest, [...normalizedRequest.seats, body.synthesizerSeat]);
          normalizedRequest.inputSnapshotSummary = snapshot.inputSnapshotSummary;
        } catch (err) { throw err instanceof ReviewInputError ? err : new ReviewInputError(); }
      }
      if (snapshot?.items.length) {
        resolveValidatedPeerReviewStartRequest({ ...normalizedRequest,
          selectedSeatEmployeeIds: [...normalizedRequest.seats.map(s => s.employeeId), body.synthesizerSeat.employeeId],
        }, body.advisoryTeamWorkspacePath, deps);
      }
      normalizedRequest.synthesizerEmployeeId = normalizedRequest.synthesizerEmployeeId?.trim()
        || body.synthesizerSeat?.employeeId?.trim() || undefined;
      const created = await deps.rustClient.createOrGetRun(normalizedRequest).catch(async error => {
        if (snapshot) {
          // A transport error can hide a successful commit. Only collect after confirming absence.
          const runs = await deps.rustClient.listSessionRuns(normalizedRequest.callerSessionId).catch(() => undefined);
          if (runs && !runs.some(r => r.inputSnapshotId === normalizedRequest.inputSnapshotId)) {
            releaseInput(normalizedRequest.inputSnapshotId);
          }
        }
        throw error;
      });
      if (snapshot && created.run.source !== 'delegated_team') {
        try {
          await appendReviewQuestion(created.run, snapshot);
        } catch (error) {
          if (created.created) await deps.orchestrator.cancelRun(created.run.runId, 'review_history_unavailable');
          throw error;
        }
      }
      if (created.created) {
        // Drive asynchronously in background so closing the frontend Tab never aborts the run.
        void trackInboxDelivery(() => deps.orchestrator
          .executeCreatedRun(created.run, {
            request: normalizedRequest,
            contextPacket: body.contextPacket ?? '',
            advisoryTeamWorkspacePath: body.advisoryTeamWorkspacePath,
            callerWorkspacePath,
            synthesizerSeat: body.synthesizerSeat,
          }))
          .catch((err) => {
            console.error('[peer-review] background run execution failed:', err);
          });
      }
      return json({ ok: true, created: created.created, run: created.run });
    }

    const sessionMatch = pathname.match(/^\/api\/peer-review\/session\/([^/]+)$/);
    if (sessionMatch && request.method === 'GET') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const runs = await deps.rustClient.listSessionRuns(sessionId);
      return json({ ok: true, runs });
    }

    const runGetMatch = pathname.match(/^\/api\/peer-review\/runs\/([^/]+)$/);
    if (runGetMatch && request.method === 'GET') {
      const runId = decodeURIComponent(runGetMatch[1]);
      const run = await deps.rustClient.getRun(runId);
      return json({ ok: true, run });
    }

    const cancelMatch = pathname.match(/^\/api\/peer-review\/runs\/([^/]+)\/cancel$/);
    if (cancelMatch && request.method === 'POST') {
      const runId = decodeURIComponent(cancelMatch[1]);
      const body = (await request.json().catch(() => ({}))) as { reason?: string };
      const res = await deps.orchestrator.cancelRun(runId, body?.reason);
      return json(res);
    }

    const resumeMatch = pathname.match(/^\/api\/peer-review\/runs\/([^/]+)\/resume$/);
    if (resumeMatch && request.method === 'POST') {
      const runId = decodeURIComponent(resumeMatch[1]);
      const body = (await request.json()) as {
        mode: 'continue_synthesis' | 'retry_seat';
        retrySeatId?: string;
        retryTarget?: 'r1' | 'r2' | 'synthesis';
        contextPacket: string;
        advisoryTeamWorkspacePath: string;
        callerWorkspacePath?: string;
        synthesizerSeat: PeerReviewSeatSpec;
      };
      const stored = await deps.rustClient.getRun(runId);
      requireAdvisoryProject(stored.teamId, body?.advisoryTeamWorkspacePath, deps.loadProjectsImpl);
      if (stored.inputSnapshotId) {
        const seats = stored.seats.map(s => s.spec);
        resolveValidatedPeerReviewStartRequest({ ...stored, teamId: stored.teamId ?? undefined, seats,
          selectedSeatEmployeeIds: [...seats.map(s => s.employeeId), body.synthesizerSeat.employeeId],
        }, body.advisoryTeamWorkspacePath, deps);
      }
      const run = await deps.orchestrator.resumeRun({
        runId,
        mode: body.mode,
        retrySeatId: body.retrySeatId,
        retryTarget: body.retryTarget,
        contextPacket: body.contextPacket ?? '',
        advisoryTeamWorkspacePath: body.advisoryTeamWorkspacePath,
        callerWorkspacePath: deps.boundSession ? await publishedOwnerWorkspace(stored.callerSessionId, deps.boundSession) : undefined,
        synthesizerSeat: body.synthesizerSeat,
      });
      return json({ ok: true, run });
    }

    const decideMatch = pathname.match(/^\/api\/peer-review\/runs\/([^/]+)\/decide$/);
    if (decideMatch && request.method === 'POST') {
      const runId = decodeURIComponent(decideMatch[1]);
      const body = (await request.json()) as Omit<SubmitPeerReviewDecisionRequest, 'runId'> & {
        runId?: string;
      };
      if (body.runId?.trim() && body.runId.trim() !== runId) throw new ReviewInputError();
      if (deps.boundSession) {
        const stored = await deps.rustClient.getRun(runId);
        await publishedOwnerWorkspace(stored.callerSessionId, deps.boundSession);
      }
      const run = await deps.orchestrator.submitDecisionAndDispatch(
        {
          ...body,
          runId,
        },
        deps.decisionDispatcher,
      );
      return json({ ok: true, run });
    }

    return json({ ok: false, error: 'Unsupported peer-review route.' }, 404);
  } catch (err) {
    return mapError(err);
  }
}
