import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeTranscript, encodeTranscriptBatch, type TranscriptBatch } from '../session-transcript/codec';
import { toStoredTranscriptMessage } from '../../shared/sessionTranscript';
import type { SessionData } from '../types/session';
import { aggregateGlobalUsageStats } from '../utils/usage-stats';
import { GlobalUsageStatsService, scanUsage } from '../utils/global-stats-cache';

let root: string;
const now = Date.now();
const day = 86400000;
const ago = (days: number) => new Date(now - days * day).toISOString();
const user = { id: 'u', role: 'user' as const, timestamp: ago(7), content: '' };
const assistant = { ...user, id: 'a', role: 'assistant' as const, timestamp: ago(15) };
const meta = (id: string): SessionData => ({
  id, agentDir: '/', title: id, createdAt: ago(90), lastActiveAt: '', messages: [],
});
const path = (id: string, v2 = false) => join(root, v2 ? 'sessions-v2' : 'sessions', id + '.jsonl');
function transcript(id: string, operations: TranscriptBatch['operations'], baseline = false) {
  return JSON.stringify({ kind: 'session-transcript', version: 2, sessionId: id, generation: 'g', baseRevision: 0, baseline }) + '\n'
    + operations.map((op, i) => encodeTranscriptBatch({
      id: String(i), mode: 'delta', fromRevision: i + 1, revision: i + 1, operations: [op],
    })).join('');
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'usage-test-'));
  await mkdir(join(root, 'sessions'));
  await mkdir(join(root, 'sessions-v2'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

it('matches decoded history across windows and shares scans until a file changes', async () => {
  const body = transcript('v', [
    { kind: 'message-create', message: user },
    { kind: 'text-append', messageId: 'u', field: 'text', offset: 0, text: 'hi' },
    { kind: 'text-append', messageId: 'u', field: 'text', offset: 2, text: '!' },
    { kind: 'message-create', message: assistant },
    { kind: 'message-update', messageId: 'a', details: { usage: {
      inputTokens: 4, providerId: 'p', modelUsage: { m: { inputTokens: 4, outputTokens: 0 } },
    } } },
    { kind: 'message-create', message: { ...user, id: 'gone' } },
    { kind: 'messages-remove', messageIds: ['gone'] },
  ]) + 'bad\n{"batch":';
  await writeFile(path('v', true), body);
  const rows = ['<system-reminder>hidden</system-reminder>hello',
    '<system-reminder><agenteam-space-issue>x</agenteam-space-issue></system-reminder>text']
    .map(content => ({ ...user, timestamp: ago(45), content }));
  const sessions: SessionData[] = [
    { ...meta('v'), transcriptFormat: 2, messages: [...decodeTranscript(body, 'v').projection.messages.values()].map(toStoredTranscriptMessage) },
    { ...meta('live'), messages: [{ ...user, content: 'live' }] },
    { ...meta('legacy'), messages: rows },
    ...(['automation', 'session-inbox'] as const).map(kind => ({
      ...meta(kind), messages: rows, origin: { kind, surface: 'unknown' } as SessionData['origin'],
    })),
  ];
  for (const s of sessions.slice(2)) await writeFile(path(s.id), rows.map(r => JSON.stringify(r)).join('\nbad\n'));
  const read = vi.fn(scanUsage);
  const service = new GlobalUsageStatsService(root, () => sessions,
    id => id === 'live' ? sessions[1].messages : undefined, read);
  const results = await Promise.all(([7, 30, 60] as const).map(d => service.getStats(d, now)));
  expect(results).toEqual([7, 30, 60].map(d => aggregateGlobalUsageStats(sessions, now - d * day)));
  expect(read).toHaveBeenCalledTimes(4);
  await service.getStats(30, now);
  expect(read).toHaveBeenCalledTimes(4);
  await appendFile(path('legacy'), '\n' + JSON.stringify({ ...assistant, usage: { inputTokens: 9 } }));
  expect((await service.getStats(30, now)).summary.totalInputTokens).toBe(13);
  expect(read).toHaveBeenCalledTimes(5);
});

it('prunes only doubly old files and tolerates unavailable histories', async () => {
  const sessions = ['old', 'unknown', 'empty', 'error', 'broken', 'partial'].map(meta);
  sessions[0].lastActiveAt = ago(70);
  for (const s of sessions.slice(0, 4)) {
    await writeFile(path(s.id), s.id === 'empty' ? '' : JSON.stringify({ ...user, content: 'hi' }));
    await utimes(path(s.id), new Date(0), new Date(0));
  }
  for (const s of sessions.slice(4)) {
    s.transcriptFormat = 2;
    await writeFile(path(s.id, true), s.id === 'broken' ? '{' : transcript(s.id, [], true));
  }
  const read = vi.fn(scanUsage).mockImplementation((file, s) =>
    s.id === 'error' ? Promise.reject(new Error('EACCES')) : scanUsage(file, s));
  const service = new GlobalUsageStatsService(root, () => sessions, () => undefined, read);
  expect((await service.getStats(60, now)).summary.turnCount).toBe(1);
  expect(read).toHaveBeenCalledTimes(5);
});

it('retains only compact rows for hundreds of large assistant streams', async () => {
  const sessions = Array.from({ length: 200 }, (_, i) => ({ ...meta('big-' + i), transcriptFormat: 2 as const }));
  for (const s of sessions) await writeFile(path(s.id, true), transcript(s.id, [
    { kind: 'message-create', message: { ...assistant, content: [{ id: 'b', type: 'tool_use', tool: { result: '' } }] } },
    { kind: 'text-append', field: 'result', blockId: 'b', messageId: 'a', offset: 0, text: 'x'.repeat(131072) },
  ]));
  const service = new GlobalUsageStatsService(root, () => sessions, () => undefined, async (file, s) => {
    const rows = await scanUsage(file, s);
    expect(JSON.stringify(rows).length).toBeLessThan(150);
    return rows;
  });
  expect((await service.getStats(30, now)).summary.totalSessions).toBe(200);
});

it('handles replacement baselines, clear, long reminder tails and conflicting formats', async () => {
  const session = { ...meta('baseline'), transcriptFormat: 2 as const };
  const text = '<system-reminder>' + 'x'.repeat(90000);
  const body = transcript(session.id, [], true) + encodeTranscriptBatch({
    id: 'b', mode: 'baseline', fromRevision: 0, revision: 0, baselineEnd: true,
    operations: [
      { kind: 'message-create', message: { ...user, content: text } },
      { kind: 'message-create', message: { ...assistant, usage: { inputTokens: 999 } } },
    ],
  }) + encodeTranscriptBatch({
    id: 'd', mode: 'delta', fromRevision: 1, revision: 1,
    operations: [
      { kind: 'message-update', messageId: 'a', details: {}, clear: ['usage'] },
      { kind: 'text-append', messageId: 'u', field: 'text', offset: text.length, text: '</system-reminder>ok' },
      { kind: 'message-create', message: { ...user, id: 'blocks' } },
      { kind: 'content-confirm', messageId: 'blocks', content: [] },
    ],
  });
  await writeFile(path(session.id, true), body);
  const legacy = meta('json');
  legacy.messages = [{ ...user, content: 'legacy' }];
  await writeFile(join(root, 'sessions', 'json.json'), JSON.stringify(legacy));
  const service = new GlobalUsageStatsService(root, () => [session, legacy], () => undefined);
  const messages = [...decodeTranscript(body, session.id).projection.messages.values()].map(toStoredTranscriptMessage);
  expect(await service.getStats(60, now)).toEqual(aggregateGlobalUsageStats([{ ...session, messages }, legacy], now - 60 * day));
  await writeFile(path(session.id), JSON.stringify(user));
  expect(await service.getStats(60, now)).toEqual(aggregateGlobalUsageStats([legacy], now - 60 * day));
});
