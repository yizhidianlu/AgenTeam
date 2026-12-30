import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import { getActiveSessionTranscript, getPersistedSessionMetadata, saveSessionMetadata } from '../SessionStore';
import { createSessionMetadata } from '../types/session';
import { writeEmployees } from '../employees/employee-store';
import { authorizeReviewDelivery, prepareInput } from './attachments';
import { createPeerReviewSeatRunner } from './runtime-service';
import type { PeerReviewRustClient } from './rust-client';

it.each([true, false])('publishes V2 input grant before immediate drain, reused seat = %s', async reuse => {
  const homeDir = mkdtempSync(join(tmpdir(), 'review-v2-'));
  const id = randomUUID();
  const owner = createSessionMetadata(homeDir);
  vi.stubEnv('AGENTEAM_DATA_DIR', join(homeDir, '.agenteam'));
  try {
    writeEmployees([{id: 'e', name: 'e', teamAgentId: 'team', createdAt: '2026-01-01', updatedAt: '2026-01-01',
      activeSessionId: 'original', archivedSessionIds: []}], {homeDir});
    await saveSessionMetadata(owner);
    expect(await getActiveSessionTranscript(owner.id)!.writer.flush()).toBe(true);
    const request = { callerSessionId: owner.id, idempotencyKey: 'key', text: '@notes.txt', contextPacket: 'question' };
    writeFileSync(join(homeDir, 'notes.txt'), 'material');
    const ref = await prepareInput(request, owner.id);
    if (reuse) {
      await saveSessionMetadata(createSessionMetadata(homeDir, { id, hidden: true, employeeId: 'e', permissionMode: 'plan',
        peerReviewRunContext: { runId: 'r', target: 'r1', seatId: 's', attempt: 1, fence: 1,
          inputDelivery: { messageId: 'old', promptHash: 'old' } } }));
      expect(await getActiveSessionTranscript(id)!.writer.flush()).toBe(true);
      expect(getPersistedSessionMetadata(id)?.peerReviewRunContext?.attempt).toBe(1);
    }
    const seat = { seatId: 's', employeeId: 'e', displayName: 'seat', runtime: 'builtin', votingEnabled: true };
    const run = { ...request, ...ref, runId: 'r', phase: 'round1_running', fence: 2,
      seats: [{ spec: seat, r1: { status: 'dispatched', runSessionId: id, attempt: 2 } }] } as unknown as PeerReviewRun;
    const rustClient = { getRun: async () => run } as unknown as PeerReviewRustClient;
    let authorized = false;
    let published;
    const runner = createPeerReviewSeatRunner({ rustClient, managementPort: '19999', headers: () => ({}),
      fetchImpl: async (_url, init) => {
        const { message } = JSON.parse(String(init?.body));
        published = getPersistedSessionMetadata(id)?.peerReviewRunContext;
        await authorizeReviewDelivery(message, () => id, rustClient);
        authorized = true;
        // Stop at admission. No model or poll loop is needed.
        return new Response('', { status: 400 });
      },
    });
    await runner({ runId: 'r', target: 'r1', attempt: 2, fence: 2, seat, homeDir, prompt: 'question',
      signal: new AbortController().signal, preallocatedRunSessionId: id, reuseRunSessionId: reuse ? id : undefined,
      lockedConfig: { employeeId: 'e', runtime: 'builtin', cwd: homeDir, permissionMode: 'plan', enforceReadOnlyGuardrail: true,
        additionalDirectories: [], origin: { kind: 'desktop', surface: 'peer_review' } },
      callbacks: { onDispatched: vi.fn(), onActivity: vi.fn(), onWaitingUserAction: vi.fn() },
    });
    expect(published).toMatchObject({ attempt: 2, fence: 2, inputDelivery: { messageId: expect.stringMatching(/^review-/) } });
    expect(authorized).toBe(true);
  } finally {
    await getActiveSessionTranscript(id)?.writer.flush();
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
