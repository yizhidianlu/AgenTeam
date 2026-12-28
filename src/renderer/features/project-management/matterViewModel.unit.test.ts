import { describe, expect, it } from 'vitest';

import type { MatterDecision, MatterDeliverable, MatterRecord } from '../../../shared/types/matter';
import {
  buildArtifactList,
  buildMatterViews,
  countNeedsMeMatters,
  defaultPmLabels,
  formatDurationLabel,
} from './matterViewModel';

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);

function decision(overrides: Partial<MatterDecision> = {}): MatterDecision {
  return {
    decisionId: 'd-1',
    kind: 'business_choice',
    prompt: '选哪个方案？',
    options: ['方案 A', '方案 B'],
    sourceSessionId: 'sess-1',
    sourceGeneration: 1,
    sourceTurnId: 'turn-1',
    requestId: 'req-1',
    status: 'pending',
    claimedActionId: null,
    claimedRevision: null,
    answer: null,
    resolvedAtMs: null,
    ...overrides,
  };
}

function deliverable(overrides: Partial<MatterDeliverable> = {}): MatterDeliverable {
  return {
    id: 'del-1',
    kind: 'local_file',
    label: '方案文档',
    pathOrUrl: 'C:/work/team1/report.md',
    required: true,
    version: 1,
    verificationStatus: 'attached',
    verifiedAtMs: null,
    verifiedSizeBytes: null,
    ...overrides,
  };
}

function matter(overrides: Partial<MatterRecord> = {}): MatterRecord {
  return {
    id: 'm-1',
    revision: 1,
    createdAtMs: NOW - 10 * 60_000,
    updatedAtMs: NOW - 2 * 60_000,
    status: 'needs_me',
    title: '季度复盘',
    progressSummary: '等待确认',
    teamId: 'team-1',
    workspaceId: 'ws-1',
    ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [],
    initiativeId: null,
    requireHumanAcceptance: false,
    sourceAnchor: {
      sourceKind: 'chat',
      sessionId: 'sess-1',
      messageId: 'msg-1',
      turnId: 'turn-1',
      quote: '帮我整理季度复盘',
      channelKind: 'desktop',
    },
    lockedFields: [],
    decisions: [decision()],
    deliverables: [],
    acceptedAtMs: null,
    linkedWatcherTaskIds: [],
    confidenceTier: 'confirmed',
    expiresAtMs: null,
    undoHistory: [],
    ...overrides,
  };
}

const ctx = {
  nowMs: NOW,
  employeeNameById: new Map([['emp-1', '研发一号']]),
  fallbackOwnerName: '负责人',
};

describe('matterViewModel', () => {
  it('excludes candidates and maps real statuses without inventing ones', () => {
    const views = buildMatterViews([
      matter({ id: 'cand', confidenceTier: 'candidate', status: 'needs_me' }),
      matter({ id: 'wait', status: 'needs_me' }),
      matter({ id: 'run', status: 'in_progress', decisions: [] }),
      matter({ id: 'done', status: 'delivered', decisions: [], section: 'completed_today' }),
      matter({ id: 'dormant', status: 'dormant', decisions: [], section: 'earlier' }),
      matter({ id: 'archived', status: 'archived', decisions: [], section: 'earlier' }),
      matter({
        id: 'legacy',
        status: 'ended',
        decisions: [],
        legacyHistory: true,
        section: 'earlier',
      }),
    ], ctx);

    expect(views.map((v) => [v.id, v.state])).toEqual([
      ['wait', 'waiting'],
      ['run', 'running'],
      ['done', 'completed'],
      ['dormant', 'dormant'],
      ['archived', 'archived'],
      ['legacy', 'ended'],
    ]);
    expect(views.find((v) => v.id === 'legacy')?.legacy).toBe(true);
  });

  it('moves a needs_me matter without a decision or muted earlier to a non-waiting state', () => {
    const views = buildMatterViews([
      matter({ id: 'muted', decisions: [decision()], reminderMuted: true, section: 'earlier' }),
      matter({ id: 'bare', decisions: [], status: 'needs_me' }),
      matter({ id: 'resolved', decisions: [decision({ status: 'resolved' })] }),
    ], ctx);
    expect(views.find((v) => v.id === 'muted')?.state).toBe('ended');
    expect(views.find((v) => v.id === 'bare')?.state).toBe('running');
    expect(views.find((v) => v.id === 'resolved')?.state).toBe('running');
  });

  it('counts only confirmed needs_me matters with an open decision, snoozed still counts', () => {
    const list = [
      matter({ id: 'pending' }),
      matter({ id: 'confirming', decisions: [decision({ status: 'confirming' })] }),
      matter({ id: 'snoozed', snoozedUntilMs: NOW + 30 * 60_000 }),
      matter({ id: 'cand', confidenceTier: 'candidate' }),
      matter({ id: 'muted', reminderMuted: true, section: 'earlier' }),
      matter({ id: 'earlier', section: 'earlier' }),
      matter({ id: 'no-decision', decisions: [] }),
      matter({ id: 'dormant', status: 'dormant', decisions: [], section: 'earlier' }),
      matter({ id: 'legacy', legacyHistory: true, status: 'ended', decisions: [], section: 'earlier' }),
      matter({ id: 'delivered', status: 'delivered', decisions: [] }),
    ];
    expect(countNeedsMeMatters(list)).toBe(3);
  });

  it('maps decision kinds and trims empty options', () => {
    const [choice, fail, perm] = buildMatterViews([
      matter({ id: 'a', decisions: [decision({ options: [' 同意 ', ''] })] }),
      matter({ id: 'b', decisions: [decision({ kind: 'external_action', options: [] })] }),
      matter({ id: 'c', decisions: [decision({ kind: 'approval', options: [] })] }),
    ], ctx);
    expect(choice.decision).toMatchObject({ kind: 'choice', options: ['同意'] });
    expect(fail.decision?.kind).toBe('fail');
    expect(perm.decision?.kind).toBe('perm');
  });

  it('never uses the executor name as the matter title and cleans raw wrappers', () => {
    const views = buildMatterViews([
      matter({ id: 'x', title: '研发一号', sourceAnchor: {
        sourceKind: 'chat', sessionId: 'sess-1', messageId: 'msg-1', turnId: 'turn-1',
        quote: '把发版清单整理一下 https://example.com/secret', channelKind: 'desktop',
      } }),
    ], ctx);
    expect(views[0].title).not.toBe('研发一号');
    expect(views[0].title).toContain('发版清单');
    expect(views[0].title).not.toContain('http');
  });

  it('splits summary anchor into conclusion and required=false deliverables into process files', () => {
    const views = buildMatterViews([
      matter({
        id: 'done',
        status: 'delivered',
        decisions: [],
        section: 'completed_today',
        progressSummary: '已完成复盘，待发版',
        deliverables: [
          deliverable({ id: 'sum', kind: 'summary_anchor', label: '复盘结论：三条改进项', required: true }),
          deliverable({ id: 'main', label: '复盘报告.md', pathOrUrl: 'C:/work/report.md', required: true }),
          deliverable({ id: 'proc', label: '草稿.md', pathOrUrl: 'C:/work/draft.md', required: false }),
        ],
      }),
    ], ctx);
    const view = views[0];
    expect(view.conclusion).toBe('复盘结论：三条改进项');
    expect(view.artifacts).toHaveLength(1);
    expect(view.processFiles).toEqual(['草稿.md']);
  });

  it('maps artifact type, evidence and dedupes by path keeping the highest version', () => {
    const views = buildMatterViews([
      matter({
        id: 'm-a',
        status: 'delivered',
        decisions: [],
        section: 'earlier',
        updatedAtMs: NOW - 30 * 60_000,
        deliverables: [
          deliverable({ id: 'md', label: '复盘报告.md', pathOrUrl: 'C:/work/report.md', version: 1 }),
          deliverable({ id: 'pr', kind: 'pr', label: 'PR #121 项目管理', pathOrUrl: 'https://github.com/o/r/pull/121', verificationStatus: 'verified' }),
          deliverable({ id: 'html', label: '预览页.html', pathOrUrl: 'C:/work/preview.html', verificationStatus: 'verified' }),
          deliverable({ id: 'xls', label: '数据.csv', pathOrUrl: 'C:/work/data.csv', verificationStatus: 'unavailable' }),
        ],
      }),
      matter({
        id: 'm-b',
        status: 'in_progress',
        decisions: [],
        updatedAtMs: NOW - 5 * 60_000,
        deliverables: [
          deliverable({ id: 'md2', label: '复盘报告.md', pathOrUrl: 'C:/work/report.md', version: 2, verificationStatus: 'verified' }),
        ],
      }),
    ], ctx);
    const artifacts = buildArtifactList(views, ctx);
    expect(artifacts).toHaveLength(4);
    const report = artifacts.find((a) => a.name === '复盘报告.md');
    expect(report?.version).toBe('v2');
    expect(report?.evidence).toBe('verified');
    const pr = artifacts.find((a) => a.type === 'PR');
    expect(pr?.tagName).toBe('PR #121');
    expect(pr?.evidence).toBe('verified');
    expect(artifacts.find((a) => a.name === '预览页.html')?.type).toBe('HTML');
    const sheet = artifacts.find((a) => a.name === '数据.csv');
    expect(sheet?.type).toBe('XLS');
    expect(sheet?.evidence).toBe('missing');
    // A PR that is merely attached never becomes "merged".
    const attachedPr = buildArtifactList(buildMatterViews([
      matter({ id: 'm-c', status: 'delivered', decisions: [], section: 'earlier', deliverables: [
        deliverable({ id: 'pr2', kind: 'pr', label: 'PR #9 fix', pathOrUrl: 'https://github.com/o/r/pull/9', verificationStatus: 'attached' }),
      ] }),
    ], ctx), ctx);
    expect(attachedPr[0].evidence).toBe('attached');
  });

  it('excludes hidden artifacts from list and matter primary artifact', () => {
    const record = matter({
      id: 'm-h',
      status: 'delivered',
      decisions: [],
      section: 'completed_today',
      deliverables: [deliverable({ id: 'd1', label: 'a.md', pathOrUrl: 'C:/a.md' })],
    });
    const views = buildMatterViews([record], ctx);
    const key = views[0].artifacts[0].hiddenKey;
    const hiddenViews = buildMatterViews([record], { ...ctx, hiddenArtifactKeys: new Set([key]) });
    expect(hiddenViews[0].artifacts).toHaveLength(0);
    expect(hiddenViews[0].primaryArtifact).toBeNull();
    expect(buildArtifactList(hiddenViews, ctx)).toHaveLength(0);
  });

  it('formats durations and day groups', () => {
    expect(formatDurationLabel(0, defaultPmLabels)).toBe('刚刚');
    expect(formatDurationLabel(25_000, defaultPmLabels)).toBe('刚刚');
    expect(formatDurationLabel(12 * 60_000, defaultPmLabels)).toBe('12 分钟');
    expect(formatDurationLabel(3 * 3_600_000, defaultPmLabels)).toBe('3 小时');
    expect(formatDurationLabel(2 * 86_400_000, defaultPmLabels)).toBe('2 天');
    const views = buildMatterViews([
      matter({ id: 'done-today', status: 'delivered', decisions: [], section: 'completed_today', updatedAtMs: NOW - 3_600_000 }),
      matter({ id: 'done-old', status: 'delivered', decisions: [], section: 'earlier', updatedAtMs: NOW - 86_400_000, deliverables: [
        deliverable({ id: 'y', label: '昨日.md', pathOrUrl: 'C:/y.md' }),
      ] }),
    ], ctx);
    expect(views.find((v) => v.id === 'done-today')?.section).toBe('completed_today');
    expect(views.find((v) => v.id === 'done-old')?.section).toBe('earlier');
    expect(buildArtifactList(views, ctx)[0].group).toBe('yesterday');
  });

  it('builds a waiting trace with anchor and terminal assigned node, plus full detail depth', () => {
    const [view] = buildMatterViews([
      matter({ id: 'trace', title: '回归测试', progressSummary: '等待确认', deliverables: [] }),
    ], ctx);
    expect(view.timeline.map((n) => n.state)).toEqual(['ok', 'ok', 'wait']);
    expect(view.timeline[0].text).toBe('收到交办');
    expect(view.timeline[1].text).toContain('研发一号');
    expect(view.timeline.at(-1)?.anchorSessionId).toBe('sess-1');
    expect(view.hold).toBe(false);
    expect(view.fullTimeline.length).toBeGreaterThanOrEqual(view.timeline.length);
    expect(view.fullTimeline.some((n) => (n.depth ?? 0) >= 1)).toBe(true);
    expect(view.fullTimeline.at(-1)?.state).toBe('wait');
  });
});
