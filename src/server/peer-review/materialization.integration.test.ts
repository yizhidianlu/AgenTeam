import { mkdirSync, realpathSync, rmdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getActiveSessionTranscript, getPersistedSessionMetadata, isHistoryVisibleSession, updateSessionMetadataForBinding } from '../SessionStore';
import { createSessionMetadata, type SessionMetadata } from '../types/session';
import * as binding from '../session-engine/product-session-binding';
import { resolveAgenteamDataDir } from '../utils/data-root';
import { handleSessionConfigRoute } from '../routes/session-config';
import { handlePeerReviewRoute, type PeerReviewRouteDeps } from '../routes/peer-review';
import { loadInput } from './attachments';

let home: string;
let workspace: string;
let id: string;
const originalHome = homedir();
vi.mock('../session-engine', () => ({ getSessionEngine: () => ({
  materializePendingDesktopSession: ({ phase }: { phase: string }) => {
    if (phase === 'rollback') return binding.rollbackPendingProductSession(id);
    if (phase !== 'prepare') return binding.commitPendingProductSession({ preparedSessionId: id });
    return binding.preparePendingProductSession({}, { hasActiveWork: false, createPreparedMetadata: () => ({
      metadata: createSessionMetadata(workspace, { id }), targetSessionId: id,
      reusingNativeSession: false, snapshotKind: 'owned',
    }) });
  },
}) }));
vi.mock('./seat-selection', async original => ({
  ...await original<typeof import('./seat-selection')>(),
  requireAdvisoryProject: vi.fn(), resolveValidatedPeerReviewStartRequest: (request: unknown) => request,
}));
vi.mock('../utils/model-capabilities', async original => ({
  ...await original<typeof import('../utils/model-capabilities')>(),
  lookupModelModalitySupport: () => ({ status: 'supported' }),
}));

function post(path: string, body: unknown) {
  return new Request('http://local' + path, { method: 'POST', body: JSON.stringify(body) });
}
async function materialize(phase: string) {
  const path = '/api/session/materialize';
  return (await handleSessionConfigRoute(path, post(path, { workspacePath: workspace, phase })))!;
}
const seat = { employeeId: 'e', modelId: 'vision', runtime: 'builtin' };
const resumeRun = vi.fn();
const submitDecisionAndDispatch = vi.fn();
async function review(action: string, extra = {}, bound = id, callerSessionId = id) {
  const path = '/api/peer-review/' + action;
  const owner = { callerSessionId, idempotencyKey: 'key' };
  const body = { ...owner, text: 'question', contextPacket: 'question', originalText: 'question',
    request: { ...owner, seats: [seat], ...extra }, synthesizerSeat: seat,
    advisoryTeamWorkspacePath: workspace, callerWorkspacePath: '/', ...extra };
  const run = { ...owner, runId: 'r', createdAtMs: 1, seats: [] };
  return (await handlePeerReviewRoute(path, post(path, body), {
    boundSession: () => bound,
    rustClient: { createOrGetRun: async () => ({ run, created: false }), getRun: async () => run },
    orchestrator: { resumeRun, submitDecisionAndDispatch },
  } as unknown as PeerReviewRouteDeps))!;
}
beforeAll(() => {
  expect(tmpdir().toLowerCase()).not.toContain(join(originalHome, '.agenteam').toLowerCase());
});
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'review-birth-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('AGENTEAM_DATA_DIR', join(home, '.agenteam'));
  expect(resolveAgenteamDataDir()).toBe(join(home, '.agenteam'));
  workspace = join(home, 'workspace');
  mkdirSync(workspace);
  id = crypto.randomUUID();
  await binding.resetProductSessionBinding({ workspacePath: workspace });
  expect((await materialize('prepare')).status).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await getActiveSessionTranscript(id)?.revoke();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it.each(['prepare', 'start'])('publishes the owner before immediate review %s', async action => {
  writeFileSync(join(workspace, 'notes.txt'), 'material');
  expect((await materialize('commit')).status).toBe(200);
  const published = getPersistedSessionMetadata(id);
  const result = await review(action, action === 'prepare' ? { text: '@notes.txt',
    images: [{ kind: 'inline_base64', name: 'a.png', mimeType: 'image/png',
      data: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64') }] } : {});
  const body = await result.json();
  expect(result.status, JSON.stringify(body)).toBe(200);
  expect(published && isHistoryVisibleSession(published)).toBe(true);
  expect(published?.agentDir).toBe(workspace);
  expect(published?.materializationSourceSessionId).toBeUndefined();
  expect(published?.materializationState).toBeUndefined();
  if (action === 'prepare') {
    expect(loadInput({ callerSessionId: id, idempotencyKey: 'key', ...body }, []).items).toHaveLength(2);
    expect((await review('start', body)).status).toBe(200);
  }
  expect(getActiveSessionTranscript(id)?.writer.projection.messages.has('review-question-r')).toBe(true);
  expect((await review('runs/r/resume')).status).toBe(200);
  expect(resumeRun).toHaveBeenCalledWith(expect.objectContaining({ callerWorkspacePath: realpathSync.native(workspace).replaceAll(sep, '/') }));
  expect((await review('runs/r/decide')).status).toBe(200);
});

it('publishes logical commits before review and rejects decision run substitution', async () => {
  expect((await binding.commitPendingProductSession()).success).toBe(true);
  expect((await review('start')).status).toBe(200);
  expect((await review('runs/r/decide', { runId: 'other' })).status).toBe(400);
});

it('does not acknowledge failed publication', async () => {
  vi.spyOn(getActiveSessionTranscript(id)!.writer, 'flush').mockResolvedValue(false);
  expect((await materialize('commit')).status).toBe(503);
});

it.each(['prepared', 'source', 'rollback', 'missing', 'hidden', 'seat', 'cross', 'path'])('rejects %s', async mode => {
  if (mode === 'rollback') expect((await materialize('rollback')).status).toBe(200);
  else {
    if (mode !== 'prepared') expect((await materialize('commit')).status).toBe(200);
    const patch: Partial<SessionMetadata> = {};
    if (mode === 'source') patch.materializationSourceSessionId = 'pending';
    if (mode === 'hidden') patch.hidden = true;
    if (mode === 'seat') patch.peerReviewRunContext = {} as SessionMetadata['peerReviewRunContext'];
    if (mode === 'path') rmdirSync(workspace);
    if (Object.keys(patch).length) await updateSessionMetadataForBinding(id, patch, () => true);
    expect(await getActiveSessionTranscript(id)!.writer.flush()).toBe(true);
  }
  for (const action of ['prepare', 'start', 'runs/r/resume', 'runs/r/decide']) {
    const caller = mode === 'missing' ? 'missing' : id;
    const result = await review(action, {}, mode === 'cross' ? 'other' : caller, caller);
    expect(result.status, action).toBe(400);
    expect(await result.json()).toMatchObject({ code: 'review_input' });
  }
});

it('persists only the delegated assistant card alongside the genuine V2 user turn', async () => {
  expect((await materialize('commit')).status).toBe(200);
  const { appendReviewQuestion } = await import('./session-sync');
  const { persistPeerReviewCardToMainSession } = await import('./runtime-service');
  const { writer } = getActiveSessionTranscript(id)!;
  writer.observe({ kind: 'message-create', message: {
    id: 'original', role: 'user', content: 'original question', timestamp: new Date().toISOString(),
  } }, true);
  expect(await writer.flush()).toBe(true);
  const before = getPersistedSessionMetadata(id)?.turnSeq;
  writeFileSync(join(workspace, 'notes.txt'), 'material');
  const prepared = await review('prepare', { text: '@notes.txt' });
  expect(prepared.status).toBe(200);
  const snapshot = loadInput({ callerSessionId: id, idempotencyKey: 'key', ...await prepared.json() }, []);
  const run = {
    callerSessionId: id, runId: 'delegated', source: 'delegated_team', triggerUserMessageId: 'original',
    inputSnapshotId: snapshot.inputSnapshotId, decisionState: { consumed: false },
    cardPayload: { runId: 'delegated', summaryMarkdown: 'summary' },
  } as unknown as import('../../shared/types/peer-review').PeerReviewRun;
  await appendReviewQuestion(run, snapshot);
  await persistPeerReviewCardToMainSession(run);
  expect([...writer.projection.messages.values()].filter(m => m.role === 'user').map(m => m.id)).toEqual(['original']);
  expect(writer.projection.messages.get('peer-review-card-delegated')).toMatchObject({
    role: 'assistant', peerReviewCard: { source: 'delegated_team' },
  });
  expect(getPersistedSessionMetadata(id)?.turnSeq).toBe(before);
}, 30000);
