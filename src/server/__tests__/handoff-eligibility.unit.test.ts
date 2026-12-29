import { describe, expect, it } from 'vitest';
import type { FixedEmployeeCandidate } from '../../shared/activeEmployee';
import { validateHandoffEligibility } from '../session-engine/handoff-packet';
import {
  handleHandoffCreateRequest,
  handleHandoffPreviewRequest,
  resolveBoundFixedEmployeeId,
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
