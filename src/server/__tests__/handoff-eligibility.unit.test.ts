import { describe, expect, it, vi } from 'vitest';
import type { FixedEmployeeCandidate } from '../../shared/activeEmployee';
import { validateHandoffEligibility } from '../session-engine/handoff-packet';
import {
  createManagementSessionActivityQuery,
  handleHandoffCreateRequest,
  handleHandoffPreviewRequest,
  resolveBoundFixedEmployeeId,
  resolveHandoffRuntimeState,
} from '../session-engine/handoff-routes';
import type { SessionData, SessionMetadata } from '../types/session';

function makeSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    id: 'sess-s1',
    agentDir: '/tmp/ws',
    title: '普通桌面会话',
    createdAt: '2026-12-29T00:00:00.000Z',
    lastActiveAt: '2026-12-29T00:05:00.000Z',
    origin: { kind: 'desktop', surface: 'new_chat_button' },
    runtime: 'builtin',
    model: 'claude-opus-4-6',
    messages: [
      { id: 'm1', role: 'user', content: '请继续排查', timestamp: '2026-12-29T00:01:00.000Z' },
    ],
    ...overrides,
  };
}

function makeRouteDeps(
  sessions: Map<string, SessionData>,
  employees: FixedEmployeeCandidate[],
) {
  const byActive = new Map(employees.map((e) => [e.activeSessionId, e]));
  const byId = new Map(employees.map((e) => [e.id, e]));
  let seq = 0;

  return {
    getSessionData: async (id: string) => sessions.get(id) ?? null,
    isHistoryVisibleSession: () => true,
    employeeIdVerified: true,
    findBoundEmployeeId: async (_id: string, meta?: SessionMetadata) =>
      meta
        ? resolveBoundFixedEmployeeId(meta, {
            findByActiveSessionId: (sid) => byActive.get(sid),
            getById: (eid) => byId.get(eid),
          })
        : undefined,
    continuationBirthFields: (pred: SessionMetadata, at: string) => ({
      continuationOf: { sessionId: pred.id, at },
      title: pred.title,
    }),
    createSession: async (_dir: string, snapshot: Partial<SessionMetadata>) => {
      seq += 1;
      const created: SessionMetadata = {
        ...makeSession(),
        id: `sess-handoff-${seq}`,
        ...snapshot,
      };
      return created;
    },
    publishSessionForHandoff: async () => true,
    deleteSessionOnRollback: () => {},
    nowIso: () => '2026-12-29T09:00:00.000Z',
  };
}

describe('#165 DEF-032 offline handoff eligibility', () => {
  it('allows preview and handoff (200) for auto-promoted desktop session { id: S1, activeSessionId: S1 }', async () => {
    const s1 = makeSession({ id: 'sess-s1' });
    const deps = makeRouteDeps(
      new Map([['sess-s1', s1]]),
      [{ id: 'sess-s1', activeSessionId: 'sess-s1', archivedSessionIds: [] }],
    );

    const preview = await handleHandoffPreviewRequest('sess-s1', deps);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ success: true, sessionId: 'sess-s1' });

    const created = await handleHandoffCreateRequest('sess-s1', '{}', deps);
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      success: true,
      sourceSessionId: 'sess-s1',
      newSessionId: 'sess-handoff-1',
    });
  });

  it('allows S1 -> S2 -> S3 chained handoffs even when S2 carries employeeId: S1 and rebound employee record', async () => {
    const s2 = makeSession({
      id: 'sess-s2',
      employeeId: 'sess-s1',
      continuationOf: { sessionId: 'sess-s1', at: '2026-12-29T01:00:00.000Z' },
    });
    const s3 = makeSession({
      id: 'sess-s3',
      employeeId: 'sess-s1',
      continuationOf: { sessionId: 'sess-s2', at: '2026-12-29T02:00:00.000Z' },
    });

    const depsS2 = makeRouteDeps(
      new Map([['sess-s2', s2]]),
      [{ id: 'sess-s1', activeSessionId: 'sess-s2', archivedSessionIds: ['sess-s1'] }],
    );
    expect((await handleHandoffPreviewRequest('sess-s2', depsS2)).status).toBe(200);
    expect((await handleHandoffCreateRequest('sess-s2', '{}', depsS2)).status).toBe(200);

    const depsS3 = makeRouteDeps(
      new Map([['sess-s3', s3]]),
      [{ id: 'sess-s1', activeSessionId: 'sess-s3', archivedSessionIds: ['sess-s1', 'sess-s2'] }],
    );
    expect((await handleHandoffPreviewRequest('sess-s3', depsS3)).status).toBe(200);
    expect((await handleHandoffCreateRequest('sess-s3', '{}', depsS3)).status).toBe(200);
  });

  it('rejects fixed employee desks with 400 HANDOFF_UNSUPPORTED', async () => {
    const cases: Array<{ name: string; emp: FixedEmployeeCandidate }> = [
      {
        name: 'emp-* prefix',
        emp: { id: 'emp-ad927a9b', activeSessionId: 'sess-1', archivedSessionIds: [] },
      },
      {
        name: 'explicit roleTitle',
        emp: { id: 'sess-1', activeSessionId: 'sess-1', archivedSessionIds: [], roleTitle: '架构顾问' },
      },
      {
        name: 'explicit tier',
        emp: { id: 'sess-1', activeSessionId: 'sess-1', archivedSessionIds: [], tier: 'coordinator' },
      },
      {
        name: 'non-empty defaultTarget',
        emp: { id: 'sess-1', activeSessionId: 'sess-1', archivedSessionIds: [], defaultTarget: { model: 'gpt-5.4' } },
      },
      {
        name: 'explicit permissionMode',
        emp: { id: 'sess-1', activeSessionId: 'sess-1', archivedSessionIds: [], permissionMode: 'full-auto' },
      },
      {
        name: 'active coordinatorGuardrails',
        emp: {
          id: 'sess-1',
          activeSessionId: 'sess-1',
          archivedSessionIds: [],
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
        },
      },
      {
        name: 'explicit workdirId',
        emp: { id: 'sess-1', activeSessionId: 'sess-1', archivedSessionIds: [], workdirId: 'wd-1' },
      },
      {
        name: 'independent UUID fixed employee without emp- prefix',
        emp: {
          id: 'd9c46683-1404-44ea-b4c4-79d14725f8df',
          activeSessionId: 'sess-1',
          archivedSessionIds: ['sess-0'],
        },
      },
    ];

    for (const { emp } of cases) {
      const s = makeSession({ id: 'sess-1' });
      const deps = makeRouteDeps(new Map([['sess-1', s]]), [emp]);

      const preview = await handleHandoffPreviewRequest('sess-1', deps);
      expect(preview).toMatchObject({ status: 400, body: { success: false, code: 'HANDOFF_UNSUPPORTED' } });

      const create = await handleHandoffCreateRequest('sess-1', '{}', deps);
      expect(create).toMatchObject({ status: 400, body: { success: false, code: 'HANDOFF_UNSUPPORTED' } });
    }
  });

  it('rejects IM, automation/cron, meeting, and non-desktop sessions with 400 HANDOFF_UNSUPPORTED', () => {
    const base = makeSession();

    expect(
      validateHandoffEligibility({ ...base, origin: { kind: 'agent-channel', surface: 'channel_message' } }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, origin: { kind: 'automation', surface: 'task_run' } }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, origin: { kind: 'automation', surface: 'cron' } }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, origin: undefined, cronTaskId: 'cron-1' }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, sessionKind: 'meeting' }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, origin: undefined, source: 'weixin_private' }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });

    expect(
      validateHandoffEligibility({ ...base, origin: { kind: 'session-inbox', surface: 'session_send' } }),
    ).toMatchObject({ allowed: false, code: 'HANDOFF_UNSUPPORTED' });
  });
});

describe('#179 DEF-044 running session offline handoff guard', () => {
  it.each([
    { label: 'running', runtimeState: { sessionState: 'running', isBusy: true } },
    { label: 'starting', runtimeState: { sessionState: 'starting', isBusy: true } },
    { label: 'stopping', runtimeState: { sessionState: 'stopping', isBusy: false } },
    { label: 'waiting_user_action', runtimeState: { sessionState: 'waiting_user_action', isBusy: true } },
    { label: 'busy flag with idle label', runtimeState: { sessionState: 'idle', isBusy: true } },
  ])(
    'rejects GET /handoff-preview and POST /handoff with 400 HANDOFF_UNSUPPORTED when session is $label and never creates a session',
    async ({ runtimeState }) => {
      const s1 = makeSession({ id: 'sess-running-1' });
      const baseDeps = makeRouteDeps(new Map([['sess-running-1', s1]]), []);
      const createSessionSpy = vi.fn(baseDeps.createSession);
      const publishSpy = vi.fn(baseDeps.publishSessionForHandoff);
      const deps = {
        ...baseDeps,
        createSession: createSessionSpy,
        publishSessionForHandoff: publishSpy,
        getSessionRuntimeState: async () => runtimeState,
      };

      const preview = await handleHandoffPreviewRequest('sess-running-1', deps);
      expect(preview).toMatchObject({
        status: 400,
        body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
      });

      const created = await handleHandoffCreateRequest('sess-running-1', '{}', deps);
      expect(created).toMatchObject({
        status: 400,
        body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
      });
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    },
  );

  it('allows GET /handoff-preview and POST /handoff (200) once the same session transitions to idle', async () => {
    const s1 = makeSession({ id: 'sess-transition-1' });
    let currentState: { sessionState: string; isBusy: boolean } = {
      sessionState: 'running',
      isBusy: true,
    };
    const baseDeps = makeRouteDeps(new Map([['sess-transition-1', s1]]), []);
    const createSessionSpy = vi.fn(baseDeps.createSession);
    const publishSpy = vi.fn(baseDeps.publishSessionForHandoff);
    const deps = {
      ...baseDeps,
      createSession: createSessionSpy,
      publishSessionForHandoff: publishSpy,
      getSessionRuntimeState: async () => currentState,
    };

    expect((await handleHandoffPreviewRequest('sess-transition-1', deps)).status).toBe(400);
    expect((await handleHandoffCreateRequest('sess-transition-1', '{}', deps)).status).toBe(400);
    expect(createSessionSpy).not.toHaveBeenCalled();

    currentState = { sessionState: 'idle', isBusy: false };

    const preview = await handleHandoffPreviewRequest('sess-transition-1', deps);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ success: true, sessionId: 'sess-transition-1' });

    const created = await handleHandoffCreateRequest('sess-transition-1', '{}', deps);
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      success: true,
      sourceSessionId: 'sess-transition-1',
      newSessionId: 'sess-handoff-1',
    });
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it('does not block idle, error, or stopped desktop sessions when isBusy is false', () => {
    const base = makeSession();
    expect(validateHandoffEligibility(base, { sessionState: 'idle', isBusy: false })).toEqual({ allowed: true });
    expect(validateHandoffEligibility(base, { sessionState: 'error', isBusy: false })).toEqual({ allowed: true });
    expect(validateHandoffEligibility(base, { sessionState: 'stopped', isBusy: false })).toEqual({ allowed: true });
    expect(validateHandoffEligibility(base, { sessionState: undefined, isBusy: false })).toEqual({ allowed: true });
  });

  it('resolveHandoffRuntimeState reads local SessionEngine on sessionId or boundSessionId match and falls back to remote query on mismatch', async () => {
    const remoteQuery = vi.fn(async () => ({ sessionState: 'running', isBusy: true }));
    const matchingEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-local', boundSessionId: 'sess-bound' }),
      getLiveSessionState: () => ({ sessionState: 'starting', isBusy: true }),
    };

    expect(
      await resolveHandoffRuntimeState('sess-local', matchingEngine, remoteQuery),
    ).toEqual({
      sessionState: 'starting',
      isBusy: true,
      waitingForUser: false,
      hasBackgroundWork: false,
      hasQueuedWork: false,
    });
    expect(remoteQuery).not.toHaveBeenCalled();

    expect(
      await resolveHandoffRuntimeState('sess-bound', matchingEngine, remoteQuery),
    ).toEqual({
      sessionState: 'starting',
      isBusy: true,
      waitingForUser: false,
      hasBackgroundWork: false,
      hasQueuedWork: false,
    });
    expect(remoteQuery).not.toHaveBeenCalled();

    const idleEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-local' }),
      getLiveSessionState: () => ({ sessionState: 'idle', isBusy: false }),
    };
    expect(
      await resolveHandoffRuntimeState('sess-local', idleEngine, remoteQuery),
    ).toEqual({
      sessionState: 'idle',
      isBusy: false,
      waitingForUser: false,
      hasBackgroundWork: false,
      hasQueuedWork: false,
    });
    expect(remoteQuery).not.toHaveBeenCalled();

    // Cross-tab Sidecar fallback: engine hosts a different sessionId
    expect(
      await resolveHandoffRuntimeState('sess-other-tab', idleEngine, remoteQuery),
    ).toEqual({ sessionState: 'running', isBusy: true });
    expect(remoteQuery).toHaveBeenCalledWith('sess-other-tab');

    // Without remote query or when remote query throws, safely returns undefined
    expect(await resolveHandoffRuntimeState('sess-other-tab', idleEngine)).toBeUndefined();
    expect(
      await resolveHandoffRuntimeState('sess-other-tab', idleEngine, async () => {
        throw new Error('network down');
      }),
    ).toBeUndefined();
  });

  it('createManagementSessionActivityQuery queries /api/session/text-page only when management host is available', async () => {
    const mockMgmt = vi.fn(async () => ({
      ok: true,
      active: true,
      result: { success: true, session: { state: 'running' } },
    }));

    const disabledQuery = createManagementSessionActivityQuery(mockMgmt, () => false);
    expect(await disabledQuery('sess-remote')).toBeUndefined();
    expect(mockMgmt).not.toHaveBeenCalled();

    const enabledQuery = createManagementSessionActivityQuery(mockMgmt, () => true);
    expect(await enabledQuery('sess-remote')).toEqual({ sessionState: 'running', isBusy: true });
    expect(mockMgmt).toHaveBeenCalledWith(
      '/api/session/text-page',
      'POST',
      { sessionId: 'sess-remote', projection: 'activity' },
      { timeoutMs: 5_000 },
    );

    const idleMgmt = vi.fn(async () => ({
      ok: true,
      active: true,
      result: { success: true, session: { state: 'idle' } },
    }));
    expect(await createManagementSessionActivityQuery(idleMgmt, () => true)('sess-remote')).toEqual({
      sessionState: 'idle',
      isBusy: false,
    });

    const inactiveMgmt = vi.fn(async () => ({ ok: true, active: false }));
    expect(await createManagementSessionActivityQuery(inactiveMgmt, () => true)('sess-remote')).toEqual({
      sessionState: 'idle',
      isBusy: false,
    });
  });

  it('allows real builtin error terminal shape { sessionState: "error", isBusy: true } with no background/queued work (P1-1)', async () => {
    const s1 = makeSession({ id: 'sess-builtin-error' });
    const baseDeps = makeRouteDeps(new Map([['sess-builtin-error', s1]]), []);
    const builtinErrorEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-builtin-error' }),
      getLiveSessionState: () => ({
        sessionState: 'error',
        isBusy: true,
        waitingForUser: false,
        hasBackgroundWork: false,
      }),
      getQueuedWorkSnapshot: () => [],
    };
    const deps = {
      ...baseDeps,
      getSessionRuntimeState: (sid: string) => resolveHandoffRuntimeState(sid, builtinErrorEngine),
    };

    const preview = await handleHandoffPreviewRequest('sess-builtin-error', deps);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ success: true, sessionId: 'sess-builtin-error' });

    const created = await handleHandoffCreateRequest('sess-builtin-error', '{}', deps);
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      success: true,
      sourceSessionId: 'sess-builtin-error',
      newSessionId: 'sess-handoff-1',
    });
  });

  it('blocks error state when background work or queued work is still active (P1-1 + P2-3)', async () => {
    const s1 = makeSession({ id: 'sess-error-bg' });
    const baseDeps = makeRouteDeps(new Map([['sess-error-bg', s1]]), []);

    const bgEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-error-bg' }),
      getLiveSessionState: () => ({
        sessionState: 'error',
        isBusy: true,
        waitingForUser: false,
        hasBackgroundWork: true,
      }),
      getQueuedWorkSnapshot: () => [],
    };
    const bgDeps = {
      ...baseDeps,
      getSessionRuntimeState: (sid: string) => resolveHandoffRuntimeState(sid, bgEngine),
    };
    expect(await handleHandoffPreviewRequest('sess-error-bg', bgDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });
    expect(await handleHandoffCreateRequest('sess-error-bg', '{}', bgDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });

    const queuedEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-error-bg' }),
      getLiveSessionState: () => ({
        sessionState: 'error',
        isBusy: true,
        waitingForUser: false,
        hasBackgroundWork: false,
      }),
      getQueuedWorkSnapshot: () => [{ queueId: 'q1' }],
    };
    const queuedDeps = {
      ...baseDeps,
      getSessionRuntimeState: (sid: string) => resolveHandoffRuntimeState(sid, queuedEngine),
    };
    expect(await handleHandoffPreviewRequest('sess-error-bg', queuedDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });
    expect(await handleHandoffCreateRequest('sess-error-bg', '{}', queuedDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });
  });

  it('blocks idle state when hasBackgroundWork, waitingForUser, or isBusy is true (P2-3)', async () => {
    const cases = [
      { label: 'hasBackgroundWork', live: { sessionState: 'idle', isBusy: false, hasBackgroundWork: true } },
      { label: 'waitingForUser', live: { sessionState: 'idle', isBusy: false, waitingForUser: true } },
      { label: 'isBusy (external mutation/drain)', live: { sessionState: 'idle', isBusy: true } },
    ];
    for (const { live } of cases) {
      const s1 = makeSession({ id: 'sess-idle-active' });
      const baseDeps = makeRouteDeps(new Map([['sess-idle-active', s1]]), []);
      const engine = {
        getRuntimeIdentity: () => ({ sessionId: 'sess-idle-active' }),
        getLiveSessionState: () => live,
        getQueuedWorkSnapshot: () => [],
      };
      const deps = {
        ...baseDeps,
        getSessionRuntimeState: (sid: string) => resolveHandoffRuntimeState(sid, engine),
      };
      expect(await handleHandoffPreviewRequest('sess-idle-active', deps)).toMatchObject({
        status: 400,
        body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
      });
      expect(await handleHandoffCreateRequest('sess-idle-active', '{}', deps)).toMatchObject({
        status: 400,
        body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
      });
    }
  });

  it('handles cross-tab management activity branches: starting, active-invalid, inactive, and unavailable (P2-1 + P2-2)', async () => {
    const s1 = makeSession({ id: 'sess-cross-tab' });
    const otherTabEngine = {
      getRuntimeIdentity: () => ({ sessionId: 'sess-different-tab' }),
      getLiveSessionState: () => ({ sessionState: 'idle', isBusy: false }),
    };

    const makeCrossTabDeps = (mgmtResp: Record<string, unknown>) => {
      const baseDeps = makeRouteDeps(new Map([['sess-cross-tab', s1]]), []);
      const remoteQuery = createManagementSessionActivityQuery(async () => mgmtResp, () => true);
      return {
        ...baseDeps,
        getSessionRuntimeState: (sid: string) =>
          resolveHandoffRuntimeState(sid, otherTabEngine, remoteQuery),
      };
    };

    // P2-1: session_owner_starting -> 400 HANDOFF_UNSUPPORTED
    const startingDeps = makeCrossTabDeps({ ok: false, code: 'session_owner_starting' });
    expect(await handleHandoffPreviewRequest('sess-cross-tab', startingDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });
    expect(await handleHandoffCreateRequest('sess-cross-tab', '{}', startingDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });

    // P2-2: active: true but inner success: false -> conservative 400 HANDOFF_UNSUPPORTED
    const activeInvalidDeps = makeCrossTabDeps({ ok: true, active: true, result: { success: false } });
    expect(await handleHandoffPreviewRequest('sess-cross-tab', activeInvalidDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });
    expect(await handleHandoffCreateRequest('sess-cross-tab', '{}', activeInvalidDeps)).toMatchObject({
      status: 400,
      body: { success: false, code: 'HANDOFF_UNSUPPORTED' },
    });

    // P2-2: active: false -> 200
    const inactiveDeps = makeCrossTabDeps({ ok: true, active: false });
    expect((await handleHandoffPreviewRequest('sess-cross-tab', inactiveDeps)).status).toBe(200);
    expect((await handleHandoffCreateRequest('sess-cross-tab', '{}', inactiveDeps)).status).toBe(200);

    // P2-2: session_owner_unavailable -> 200
    const unavailableDeps = makeCrossTabDeps({ ok: false, code: 'session_owner_unavailable' });
    expect((await handleHandoffPreviewRequest('sess-cross-tab', unavailableDeps)).status).toBe(200);
    expect((await handleHandoffCreateRequest('sess-cross-tab', '{}', unavailableDeps)).status).toBe(200);
  });
});
