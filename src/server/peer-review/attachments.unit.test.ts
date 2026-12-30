import { createHash } from 'node:crypto';
import { existsSync, readdirSync, utimesSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PeerReviewRun, PeerReviewSeatSpec } from '../../shared/types/peer-review';
import type { SessionMetadata } from '../types/session';
import * as store from '../SessionStore';
import * as capabilities from '../utils/model-capabilities';
import { handleInboxDrain, queuedWorkAttachmentsToImages, type InboxInjector } from '../inbox/drain-handler';
import { resolveImagePayloads } from '../runtimes/image-payload';
import { releaseInput, prepareInput, loadInput, issueImages, validateReviewBudget, readReviewFile } from './attachments';
import { handlePeerReviewRoute, type PeerReviewRouteDeps } from '../routes/peer-review';
import { writeEmployees } from '../employees/employee-store';
import { PeerReviewOrchestrator } from './orchestrator';
import { sweepReviewInputs } from './input-storage';
import * as management from '../utils/management-api-client';
import * as rust from './rust-client';
import { appendReviewQuestion } from './session-sync';

let dir: string;
let workspace: string;
const owner = { callerSessionId: 'owner', idempotencyKey: 'key' };
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const input = { ...owner, text: '', contextPacket: 'question',
  images: [{ kind: 'inline_base64' as const, name: 'a.png', mimeType: 'image/png', data: png.toString('base64') }] };
let sessions: Record<string, Partial<SessionMetadata>>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-input-'));
  workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  vi.stubEnv('AGENTEAM_DATA_DIR', dir);
  sessions = { owner: { agentDir: workspace } };
  vi.spyOn(store, 'getPersistedSessionMetadata').mockImplementation(id => sessions[id] as SessionMetadata);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('checks ownership, parent junctions and absolute path variants', async () => {
  await expect(prepareInput(input, 'other')).rejects.toThrow();
  symlinkSync(dir, join(workspace, 'link'), 'junction');
  writeFileSync(join(dir, 'secret.txt'), 'private');
  for (const name of ['../secret.txt', 'link/secret.txt', 'C:\\secret.txt', '\\\\host\\share', 'a:stream']) {
    expect(() => readReviewFile(workspace, name, 100)).toThrow();
  }
});
it('enforces count, per-image, aggregate, stricter runtime and every model including synthesis', () => {
  const mb = 1024 ** 2;
  for (const sizes of [Array(9).fill(1), [10 * mb + 1], Array(4).fill(9 * mb)]) {
    expect(() => validateReviewBudget(sizes, [])).toThrow();
  }
  const seat = { displayName: 'lead', runtime: 'antigravity', modelId: 'no-vision' } as PeerReviewSeatSpec;
  vi.spyOn(capabilities, 'lookupModelModalitySupport').mockReturnValue({ status: 'unsupported' });
  expect(() => validateReviewBudget([1], [seat])).toThrow('lead (no-vision)');
  expect(() => validateReviewBudget(Array(3).fill(8 * mb), [seat])).toThrow('unavailable');
});
it('freezes extracted pages and files once, ignores forged root and blocks revocation or tampering', async () => {
  const req = { ...owner, text: '@"notes.docx" @code.ts', contextPacket: 'question', callerWorkspacePath: dir };
  writeFileSync(join(workspace, 'notes.docx'), Buffer.from('PK\0binary'));
  writeFileSync(join(workspace, 'code.ts'), 'const n = 1');
  const extract = vi.fn(async () => 'one\ftwo');
  const ref = await prepareInput(req, 'owner', extract);
  expect(await prepareInput(req, 'owner', extract)).toEqual(ref);
  expect(extract).toHaveBeenCalledTimes(1);
  const load = () => loadInput({ ...owner, ...ref }, []);
  expect(load().contextPacket).toContain('"page":2');
  expect(load().contextPacket).toContain('const n');
  expect(load().contextPacket).not.toContain('binary');
  sessions.owner = {};
  expect(load).toThrow();
  sessions.owner = { agentDir: workspace };
  writeFileSync(join(workspace, 'code.ts'), 'replacement');
  expect(load).toThrow();
});
it('issues distinct session references, deduplicates repeats and appends one original bubble', async () => {
  const ref = await prepareInput(input, 'owner');
  const snapshot = loadInput({ ...owner, ...ref }, []);
  const a = issueImages('a', snapshot);
  expect(issueImages('a', snapshot)).toEqual(a);
  expect(issueImages('b', snapshot)).not.toEqual(a);
  const images = queuedWorkAttachmentsToImages(a);
  expect(resolveImagePayloads('a', images)?.[0].data).toBe(input.images[0].data);
  expect(() => resolveImagePayloads('b', images)).toThrow();
  expect(readFileSync(join(dir, 'peer-reviews/inputs', ref.inputSnapshotId), 'utf8')).not.toContain(input.images[0].data);
  const messages = new Map();
  const observe = vi.fn(({message}) => messages.set(message.id, message));
  vi.spyOn(store, 'getActiveSessionTranscript').mockReturnValue({ writer: { projection: { messages }, observe, flush: vi.fn() } } as unknown as ReturnType<typeof store.getActiveSessionTranscript>);
  const run = { ...owner, ...ref, runId: 'x', createdAtMs: 0 } as PeerReviewRun;
  await appendReviewQuestion(run, snapshot);
  await appendReviewQuestion(run, snapshot);
  const client = { submitDecision: async () => ({ ...run, phase: 'decided', outbox: [] }) } as unknown as rust.PeerReviewRustClient;
  const orch = new PeerReviewOrchestrator(client, vi.fn());
  await orch.submitDecisionAndDispatch({ runId: 'x', action: 'confirm', expectedRevision: 1, submissionId: 'confirm', selections: {} },
    { dispatchDecisionToMainSession: vi.fn() });
  expect(existsSync(join(dir, 'peer-reviews/inputs', ref.inputSnapshotId))).toBe(false);
  expect(existsSync(store.getAttachmentPath(a[0].relativePath))).toBe(false);
  expect(readFileSync(store.getAttachmentPath(snapshot.images[0].path))).toEqual(png);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(messages.get('review-question-x').attachments[0].relativePath).toMatch(/^owner\//);
});
it('delivers a host-bound request and rejects stale or forged attempts at drain and dispatch', async () => {
  const ref = await prepareInput(input, 'owner');
  const msg = { fromLabel: 'review', kind: 'request' as const, messageId: 'review-test', toSessionId: 'target', text: 'prompt', replyBack: false, timestampMs: Date.now() };
  writeEmployees([{id: 'e', name: 'e', teamAgentId: 'team', createdAt: '2026-01-01', updatedAt: '2026-01-01',
    activeSessionId: 'original', archivedSessionIds: []}], {homeDir: dir});
  const ctx = { homeDir: dir, runId: 'run', attempt: 1, fence: 1, seatId: 's', target: 'r1' as const,
    inputDelivery: { messageId: msg.messageId, promptHash: createHash('sha256').update(msg.text).digest('hex'), modelId: 'vision' } };
  sessions.target = { hidden: true, runtime: 'builtin', permissionMode: 'plan', agentDir: workspace, employeeId: 'e', model: 'vision', peerReviewRunContext: ctx };
  vi.spyOn(capabilities, 'lookupModelModalitySupport').mockReturnValue({ status: 'supported' });
  const run = { ...owner, ...ref, runId: 'run', phase: 'round1_running', fence: 1, seats: [
    { spec: { seatId: 's', employeeId: 'e' }, r1: { status: 'dispatched', runSessionId: 'target', attempt: 1 } },
  ] } as PeerReviewRun;
  vi.spyOn(rust, 'createManagementPeerReviewClient').mockReturnValue({ getRun: async () => run } as unknown as rust.PeerReviewRustClient);
  const inject = vi.fn<InboxInjector>(async () => ({ queued: true }));
  const options = { boundSession: () => 'target', coalescer: null };
  for (const bad of [{ ...msg, text: 'forged' }, { ...msg, toSessionId: 'owner' }, { ...msg, kind: 'event' as const }]) {
    expect((await handleInboxDrain([bad], inject, options)).accepted).toBe(false);
  }
  ctx.attempt++;
  expect((await handleInboxDrain([msg], inject, options)).accepted).toBe(false);
  ctx.attempt--;
  expect((await handleInboxDrain([msg], inject, options)).accepted).toBe(true);
  const delivered = inject.mock.calls[0][2]!;
  expect(delivered.attachments?.[0].relativePath).toMatch(/^target\//);
  run.fence++;
  expect((await delivered.beforeDispatch!()).accepted).toBe(false);
  expect((await handleInboxDrain([msg], inject, options)).accepted).toBe(false);
  expect(inject).toHaveBeenCalledTimes(1);
  releaseInput(ref.inputSnapshotId, true);
  expect(() => resolveImagePayloads('target', queuedWorkAttachmentsToImages(delivered.attachments))).toThrow();
  expect(loadInput(run, []).images).toHaveLength(1);
  releaseInput(ref.inputSnapshotId);
  expect(() => loadInput(run, [])).toThrow();
});

it('rejects a blind synthesizer and a forged owner before Rust creation', async () => {
  const ids = ['a', 'b', 'lead'];
  writeEmployees(ids.map(id => ({ id, name: id, teamAgentId: 'team', createdAt: '2026-01-01',
    updatedAt: '2026-01-01', activeSessionId: id, archivedSessionIds: [] })), { homeDir: dir });
  const seats = ids.map(id => ({ seatId: id, employeeId: id, displayName: id, runtime: 'builtin', modelId: id }));
  const ref = await prepareInput(input, 'owner');
  const createOrGetRun = vi.fn();
  vi.spyOn(capabilities, 'lookupModelModalitySupport').mockImplementation(model => ({
    status: model === 'lead' ? 'unsupported' : 'supported',
  }));
  const start = (bound: string) => handlePeerReviewRoute('/api/peer-review/start',
    new Request('http://localhost/api/peer-review/start', { method: 'POST', body: JSON.stringify({
      request: { ...owner, ...ref, teamId: 'team', seats: seats.slice(0, 2), roundMode: 'one_round' },
      synthesizerSeat: seats[2], advisoryTeamWorkspacePath: workspace, callerWorkspacePath: dir,
    }) }), { boundSession: () => bound, rustClient: { createOrGetRun }, homeDir: dir,
      loadConfigImpl: () => ({ agents: [] }), getSessionMetadataImpl: () => null,
      loadProjectsImpl: () => [{ id: 'team', name: 'Team', path: workspace, templateId: 'advisory-team' }],
    } as unknown as PeerReviewRouteDeps);
  expect(await (await start('owner'))?.json()).toMatchObject({ code: 'review_vision', seats: ['lead (lead)'] });
  expect(await (await start('different'))?.json()).toMatchObject({ code: 'review_input' });
  expect(createOrGetRun).not.toHaveBeenCalled();
});

it.each(['succeeded', 'failed'])('disposes of document output after %s conversion', async state => {
  writeFileSync(join(workspace, 'notes.docx'), 'PK');
  const documents = join(dir, 'peer-reviews/inputs/documents');
  let output = '';
  vi.spyOn(management, 'managementApi').mockImplementation(async (_path, _method, body) => {
    output = String(body?.outputRoot);
    mkdirSync(join(output, 'job'), { recursive: true });
    const documentPath = join(output, 'job/document.md');
    writeFileSync(documentPath, 'private text');
    return { ok: true, job: { state, output: { documentPath } } };
  });
  const prepared = prepareInput({ ...owner, text: '@notes.docx', contextPacket: 'question' }, 'owner');
  if (state === 'failed') await expect(prepared).rejects.toThrow();
  else expect(loadInput({ ...owner, ...await prepared }, []).contextPacket).toContain('private text');
  expect(output).toBeTruthy();
  expect(existsSync(output)).toBe(false);
  expect(readdirSync(documents)).toEqual([]);
});

it('sweeps crashed conversion output without manifests and preserves in-flight output', () => {
  const documents = join(dir, 'peer-reviews/inputs/documents');
  const stale = join(documents, 'conversion-abcdef');
  const active = join(documents, 'conversion-ghijkl');
  for (const d of [stale, active]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'document.md'), 'private');
  }
  utimesSync(stale, new Date(0), new Date(0));
  sweepReviewInputs();
  expect(existsSync(stale)).toBe(false);
  expect(readFileSync(join(active, 'document.md'), 'utf8')).toBe('private');
});
