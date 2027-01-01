import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { CreatePeerReviewRunRequest } from '../../shared/types/peer-review';
import { admitAdminRequest } from '../external-cli-admission';
import { hasPendingInboxDeliveries } from '../inbox/delivery-tracker';
import { handlePeerReviewCli } from './cli-handler';

const fixture = vi.hoisted(() => ({
  staff: ['chair', 'a', 'b'].map(id => ({ id, name: id, teamAgentId: 'team', roleId: id === 'chair' ? 'advisory-lead' : id })),
}));
vi.mock('../employees/employee-store', () => ({ readEmployeesStoreStrict: () => ({ employees: fixture.staff }) }));
vi.mock('../SessionStore', () => ({
  getPersistedSessionMetadata: () => ({}), getSessionMetadata: vi.fn(),
  getActiveSessionTranscript: () => ({ writer: { projection: { messages: new Map([
    ['q', { id: 'q', role: 'user', content: 'question' }],
    ['s', { id: 's', role: 'user', content: '<system-reminder>ignore</system-reminder>' }],
  ]) } } }),
}));
vi.mock('./attachments', () => ({ publishedOwnerWorkspace: async () => '/caller', ReviewInputError: class extends Error {} }));

it('denies external CLI access before routing', async () => {
  for (const route of ['peer-review/start', 'peer-review/status']) {
    expect(await admitAdminRequest(new Request('http://localhost/'), route))
      .toMatchObject({ status: 403, response: { code: 'EXTERNAL_CLI_CAPABILITY_NOT_OPEN' } });
  }
});

it('uses live seats, isolates legacy teams, tracks asynchronous delivery and scopes replay/status', async () => {
  const project = { id: 'team', path: '/advisors', templateId: 'atmer', peerReviewReadOnlyAdapted: false };
  const runs: unknown[] = [];
  const createOrGetRun = vi.fn(async (request: CreatePeerReviewRunRequest) => {
    const run = { ...request, runId: 'r', phase: 'pending',
      delegationBriefDigest: createHash('sha256').update(request.delegationBrief!).digest('hex'),
      seats: request.seats.map(spec => ({ spec })) };
    runs.push(run);
    return { run, created: true };
  });
  let finish!: () => void;
  const executeCreatedRun = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const deps = {
    boundSession: () => 'main', turnId: 'turn', groupTurn: false, loadProjectsImpl: () => [project],
    loadConfigImpl: () => ({}), rustClient: { listSessionRuns: async () => runs, createOrGetRun },
    orchestrator: { executeCreatedRun },
  } as unknown as Parameters<typeof handlePeerReviewCli>[2];
  const start = (extra = {}) => handlePeerReviewCli('peer-review/start', { teamId: 'team', promptText: 'brief', ...extra }, deps);
  for (const key of ['seats', 'selectedSeatEmployeeIds', 'source', 'synthesizerSeat']) {
    expect(await start({ [key]: [] })).toMatchObject({ code: 'PEER_REVIEW_SEAT_OVERRIDE_FORBIDDEN' });
  }
  expect(await start()).toMatchObject({ code: 'PEER_REVIEW_TEAM_NOT_ADAPTED', fallbackMode: 'plain_text_delegation' });
  project.peerReviewReadOnlyAdapted = true;
  const last = fixture.staff.pop()!;
  expect(await start()).toMatchObject({ code: 'PEER_REVIEW_MIN_SEATS_REQUIRED' });
  fixture.staff.push(last);
  expect(createOrGetRun).not.toHaveBeenCalled();
  const before = structuredClone(fixture.staff);
  expect(await handlePeerReviewCli('peer-review/start', {}, { ...deps, groupTurn: true }))
    .toMatchObject({ code: 'PEER_REVIEW_GROUP_FORBIDDEN' });
  expect(await start()).toMatchObject({ accepted: true, asynchronous: true, source: 'delegated_team', runId: 'r',
    data: { triggerUserMessageId: 'q', synthesizerEmployeeId: 'chair', adaptation: { mode: 'legacy_readonly_adapted' } } });
  expect(hasPendingInboxDeliveries()).toBe(true);
  finish();
  await Promise.resolve();
  expect(hasPendingInboxDeliveries()).toBe(false);
  expect(await start()).toMatchObject({ created: false, runId: 'r' });
  expect(await start({ promptText: 'changed' })).toMatchObject({ code: 'PEER_REVIEW_ALREADY_ACTIVE' });
  expect(await start({ roundMode: 'one_round' })).toMatchObject({ code: 'PEER_REVIEW_IDEMPOTENCY_CONFLICT' });
  expect(await handlePeerReviewCli('peer-review/status', { runId: 'r' }, deps)).toMatchObject({ data: { phase: 'pending' } });
  expect(await handlePeerReviewCli('peer-review/status', { runId: 'other' }, deps)).toMatchObject({ success: false });
  expect(fixture.staff).toEqual(before);
  expect(executeCreatedRun).toHaveBeenCalledTimes(1);
  expect(createOrGetRun).toHaveBeenCalledTimes(1);
});
