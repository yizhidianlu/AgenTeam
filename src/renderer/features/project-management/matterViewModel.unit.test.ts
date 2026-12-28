import { describe, expect, it } from 'vitest';

import type { MatterDecision, MatterDeliverable, MatterRecord } from '../../../shared/types/matter';
import {
  buildArtifactList,
  buildMatterViews,
  buildTraceTree,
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
    expect(view.processFiles.map((f) => f.name)).toEqual(['草稿.md']);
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

  it('handles V2 lightweight summary records without decisions/deliverables and surfaces V2 signals', () => {
    const v2Summary = {
      id: 'v2-light-1',
      revision: 3,
      createdAtMs: NOW - 20 * 60_000,
      updatedAtMs: NOW - 5 * 60_000,
      status: 'completed',
      section: 'completed_today',
      derivedStatus: 'completed',
      title: '重构任务投影',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: {
        sourceKind: 'chat',
        sessionId: 'sess-v2',
        messageId: 'msg-v2-origin',
        turnId: 'turn-v2',
        quote: '重构任务投影',
        channelKind: 'desktop',
      },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
      dormantGraceElapsed: false,
      confirmingResult: true,
      hasActiveEvidence: false,
      awaitingMerge: true,
      mainArtifact: {
        pathOrUrl: 'https://github.com/yizhidianlu/AgenTeam/pull/25',
        kind: 'pr',
        role: 'primary',
        evidence: 'attached',
        prState: 'open',
        sha256: null,
        sizeBytes: null,
        locateOnly: false,
        version: 1,
        producedAtMs: NOW - 5 * 60_000,
      },
      artifactCount: 1,
      conclusionOnly: true,
      hasConclusion: true,
      traceContext: { traceId: 'v2-light-1', parentSpanId: 'turn-v2', workKey: null },
      steps: { total: 3, completed: 2 },
    } as unknown as MatterRecord;

    const [view] = buildMatterViews([v2Summary], ctx);
    expect(view.state).toBe('completed');
    expect(view.section).toBe('completed_today');
    expect(view.hold).toBe(true);
    // B1: list row keeps compact numeric steps; drawer gets full stepsProgress
    expect(view.steps).toBe('2/3');
    expect((view as { stepsDetail?: string }).stepsDetail).toBe('已完成 2/3 步');
    expect((view as { confirmingResult?: boolean }).confirmingResult).toBe(true);
    expect((view as { conclusionOnly?: boolean }).conclusionOnly).toBe(true);
    expect(view.artifacts).toHaveLength(1);
    expect(view.artifacts[0].evidence).toBe('attached');
  });

  it('maps trace.rs dormant grace period (status=dormant, section=earlier, confirmingResult=true) to running, while dormantGraceElapsed=true stays dormant', () => {
    const graceRecord = {
      id: 'v2-grace-real',
      revision: 1,
      createdAtMs: NOW - 15 * 60_000,
      updatedAtMs: NOW - 5 * 60_000,
      status: 'dormant',
      section: 'earlier',
      title: '宽限期确认中',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: {
        sourceKind: 'chat', sessionId: 'sess-g', messageId: 'msg-g', turnId: 'turn-g',
        quote: '宽限期确认中', channelKind: 'desktop',
      },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
      confirmingResult: true,
      dormantGraceElapsed: false,
      hasConclusion: false,
    } as unknown as MatterRecord;

    const elapsedRecord = {
      ...graceRecord,
      id: 'v2-grace-elapsed',
      title: '已过宽限期',
      confirmingResult: false,
      dormantGraceElapsed: true,
    } as unknown as MatterRecord;

    const views = buildMatterViews([graceRecord, elapsedRecord], ctx);
    const graceView = views.find((v) => v.id === 'v2-grace-real')!;
    const elapsedView = views.find((v) => v.id === 'v2-grace-elapsed')!;

    expect(graceView.state).toBe('running');
    expect(graceView.section).toBe('running');
    expect(graceView.confirmingResult).toBe(true);

    expect(elapsedView.state).toBe('dormant');
    expect(elapsedView.section).toBe('earlier');
    expect(elapsedView.confirmingResult).toBe(false);
  });

  it('counts V2 lightweight needs_me matters without decisions and honors awaitingMerge boolean over text', () => {
    const v2NeedsMe = {
      id: 'v2-wait',
      revision: 1,
      createdAtMs: NOW - 5 * 60_000,
      updatedAtMs: NOW - 60_000,
      status: 'needs_me',
      section: 'needs_me',
      title: '等待拍板',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: {
        sourceKind: 'chat', sessionId: 'sess-w', messageId: 'msg-w', turnId: 'turn-w',
        quote: '请拍板', channelKind: 'desktop',
      },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
      hasConclusion: false,
    } as unknown as MatterRecord;

    const v2Muted = { ...v2NeedsMe, id: 'v2-muted', reminderMuted: true, section: 'earlier' } as unknown as MatterRecord;
    const v2NotAwaiting = matter({
      id: 'v2-no-hold',
      status: 'in_progress',
      decisions: [],
      progressSummary: '正在等待合并',
      ...({ awaitingMerge: false } as Record<string, unknown>),
    });
    const v1Awaiting = matter({
      id: 'v1-hold',
      status: 'in_progress',
      decisions: [],
      progressSummary: '等待合并',
    });

    expect(countNeedsMeMatters([v2NeedsMe, v2Muted])).toBe(1);
    const views = buildMatterViews([v2NeedsMe, v2NotAwaiting, v1Awaiting], ctx);
    expect(views.find((v) => v.id === 'v2-wait')?.state).toBe('waiting');
    expect(views.find((v) => v.id === 'v2-no-hold')?.hold).toBe(false);
    expect(views.find((v) => v.id === 'v1-hold')?.hold).toBe(true);
  });

  it('maps V2 artifact evidence strictly without guessing merged from label text, dedupes with deliverables, and excludes processFiles from overview', () => {
    const detail = matter({
      id: 'v2-art',
      status: 'completed' as MatterRecord['status'],
      section: 'completed_today',
      decisions: [],
      deliverables: [
        deliverable({ id: 'd-dup', kind: 'pr', label: 'PR #25 已合并', pathOrUrl: 'https://github.com/yizhidianlu/AgenTeam/pull/25', verificationStatus: 'verified' }),
        deliverable({ id: 'd-guess', kind: 'pr', label: 'PR #26 已合并', pathOrUrl: 'https://github.com/yizhidianlu/AgenTeam/pull/26', verificationStatus: 'verified' }),
        deliverable({ id: 'd-stale', label: '过期.md', pathOrUrl: 'C:/work/stale.md', verificationStatus: 'verified', stale: true }),
      ],
      ...({
        artifacts: [
          {
            pathOrUrl: 'https://github.com/yizhidianlu/AgenTeam/pull/25',
            kind: 'pr',
            role: 'primary',
            evidence: 'merged',
            prState: 'merged',
            sha256: null,
            sizeBytes: null,
            locateOnly: false,
            version: 1,
            producedAtMs: NOW - 60_000,
          },
          {
            pathOrUrl: 'C:/work/missing.md',
            kind: 'doc',
            role: 'primary',
            evidence: 'unavailable',
            prState: 'unknown',
            sha256: 'abc',
            sizeBytes: 100,
            locateOnly: false,
            version: 1,
            producedAtMs: NOW - 120_000,
          },
        ],
        processFiles: [
          {
            pathOrUrl: 'C:/work/scratch-log.md',
            kind: 'doc',
            role: 'process',
            evidence: 'attached',
            prState: 'unknown',
            sha256: null,
            sizeBytes: 50,
            locateOnly: false,
            version: 1,
            producedAtMs: NOW - 180_000,
          },
        ],
      } as Record<string, unknown>),
    });

    const [view] = buildMatterViews([detail], ctx);
    // PR #25 deduped (V2 merged wins over V1 verified)
    const pr25s = view.artifacts.filter((a) => a.pathOrUrl.endsWith('/pull/25'));
    expect(pr25s).toHaveLength(1);
    expect(pr25s[0].evidence).toBe('merged');
    // PR #26 has label "已合并" but verificationStatus='verified' -> MUST stay 'verified', never guessed 'merged'
    expect(view.artifacts.find((a) => a.pathOrUrl.endsWith('/pull/26'))?.evidence).toBe('verified');
    // unavailable & stale -> 'missing'
    expect(view.artifacts.find((a) => a.pathOrUrl.endsWith('missing.md'))?.evidence).toBe('missing');
    expect(view.artifacts.find((a) => a.pathOrUrl.endsWith('stale.md'))?.evidence).toBe('missing');
    // processFiles kept on matter view, excluded from primary artifact overview
    expect(view.processFiles.length).toBe(1);
    const overview = buildArtifactList([view], ctx);
    expect(overview.some((a) => a.pathOrUrl.endsWith('scratch-log.md'))).toBe(false);
  });

  it('builds structured V2 execution chain from traceTimeline (object & array) + finalReply with depths and jump anchors', () => {
    const detail = matter({
      id: 'v2-trace',
      status: 'completed' as MatterRecord['status'],
      section: 'completed_today',
      decisions: [],
      ...({
        traceTimeline: {
          'req-2': {
            parentSpanId: 'req-1',
            targetTeamId: 'team-2',
            requestId: 'req-2',
            targetSessionId: 'sess-sub-2',
            kind: 'cross_team_dispatch',
            startedAtMs: NOW - 8 * 60_000,
            endedAtMs: NOW - 5 * 60_000,
            failed: true,
          },
          'req-1': {
            parentSpanId: 'turn-1',
            targetTeamId: null,
            requestId: 'req-1',
            targetSessionId: 'sess-sub-1',
            kind: 'dispatch',
            startedAtMs: NOW - 9 * 60_000,
            endedAtMs: NOW - 7 * 60_000,
            failed: false,
          },
        },
        finalReply: {
          messageId: 'msg-final-42',
          atMs: NOW - 2 * 60_000,
          asksUserQuestion: false,
        },
      } as Record<string, unknown>),
    });

    const [view] = buildMatterViews([detail], {
      ...ctx,
      ...({ teamNameById: { 'team-2': '研发二组' } } as Record<string, unknown>),
    });
    expect(view.timeline.length).toBe(4);
    expect(view.timeline[0].state).toBe('ok');
    expect(view.timeline[0].depth).toBe(0);
    // parentSpanId === sourceAnchor.turnId ('turn-1') -> depth 1; child span -> depth 2
    expect(view.timeline[1]).toMatchObject({
      state: 'ok',
      depth: 1,
      anchorSessionId: 'sess-sub-1',
      anchorMessageId: undefined,
    });
    expect(view.timeline[2]).toMatchObject({
      state: 'err',
      depth: 2,
      anchorSessionId: 'sess-sub-2',
      anchorMessageId: undefined,
    });
    expect(view.timeline[2].text).toContain('研发二组');
    expect(view.timeline[2].text).not.toContain('team-2');
    expect(view.timeline[3]).toMatchObject({
      state: 'ok',
      anchorSessionId: 'sess-1',
      anchorMessageId: 'msg-final-42',
    });

    // When targetTeamId is not in teamNameById, never expose raw internal ID
    const [unmappedView] = buildMatterViews([detail], ctx);
    expect(unmappedView.timeline[2].text).toContain('跨团队派单');
    expect(unmappedView.timeline[2].text).not.toContain('team-2');
  });
});

describe('interrupted matters (hostBlocked)', () => {
  const V2_LIST = { hasConclusion: false, awaitingMerge: false, artifactCount: 0 } as const;

  it('maps a blocked V1 matter without an open decision to interrupted', () => {
    const [view] = buildMatterViews([matter({ decisions: [], hostBlocked: true })], ctx);
    expect(view.state).toBe('interrupted');
    expect(view.section).toBe('running');
  });

  it('maps a blocked matter whose decisions are already resolved to interrupted', () => {
    const [view] = buildMatterViews([
      matter({ decisions: [decision({ status: 'resolved', answer: '方案 A' })], hostBlocked: true }),
    ], ctx);
    expect(view.state).toBe('interrupted');
  });

  it('maps a blocked V2 matter to interrupted with or without a decisions array', () => {
    const views = buildMatterViews([
      matter({ id: 'v2-bare', ...V2_LIST, decisions: undefined, hostBlocked: true }),
      matter({ id: 'v2-detail', ...V2_LIST, decisions: [], hostBlocked: true }),
    ], ctx);
    expect(views.map((v) => v.state)).toEqual(['interrupted', 'interrupted']);
  });

  it('keeps waiting when a blocked matter still has an open decision', () => {
    const views = buildMatterViews([
      matter({ id: 'v1', hostBlocked: true }),
      matter({ id: 'v2', ...V2_LIST, hostBlocked: true }),
      matter({ id: 'confirming', decisions: [decision({ status: 'confirming' })], hostBlocked: true }),
    ], ctx);
    expect(views.map((v) => v.state)).toEqual(['waiting', 'waiting', 'waiting']);
  });

  it('keeps existing states when there is no interrupt evidence or the matter is no longer needs_me', () => {
    const views = buildMatterViews([
      matter({ id: 'v1-bare', decisions: [], hostBlocked: false }),
      matter({ id: 'v2-bare', ...V2_LIST, decisions: undefined }),
      matter({ id: 'restarted', status: 'in_progress', decisions: [], hostBlocked: true }),
      matter({ id: 'finished', status: 'delivered', decisions: [], hostBlocked: true }),
      matter({ id: 'muted', section: 'earlier', decisions: [], hostBlocked: true }),
    ], ctx);
    expect(views.map((v) => v.state)).toEqual(['running', 'waiting', 'running', 'completed', 'ended']);
  });

  it('never counts interrupted matters in the red dot', () => {
    expect(countNeedsMeMatters([
      matter({ id: 'waiting', hostBlocked: true }),
      matter({ id: 'v1', decisions: [], hostBlocked: true }),
      matter({ id: 'v2', ...V2_LIST, decisions: undefined, hostBlocked: true }),
    ])).toBe(1);
  });

  it('measures the stop time from the last update and marks the last step as failed', () => {
    const [view] = buildMatterViews([
      matter({ decisions: [], hostBlocked: true, createdAtMs: NOW - 90 * 60_000, updatedAtMs: NOW - 12 * 60_000 }),
    ], ctx);
    expect(view.elapsedLabel).toBe('12 分钟');
    expect(view.timeline.at(-1)?.state).toBe('err');
  });
});

describe('progress summary on cards', () => {
  const LONG = '正在对齐间距，三种主题都要过一遍；完成后截图对照并交给复核员工逐项检查';

  it('keeps the whole sentence so the card can clamp it to two lines', () => {
    const [view] = buildMatterViews([matter({ status: 'in_progress', decisions: [], progressSummary: LONG })], ctx);
    expect(view.activity).toBe(LONG);
  });

  it('does not repeat a summary that only restates the title', () => {
    const [view] = buildMatterViews([matter({ status: 'in_progress', decisions: [], title: LONG, progressSummary: LONG })], ctx);
    expect(view.activity).toBe('');
  });

  it.each(['C:\\work\\out\\report.md', '密码: hunter2'])('never falls back to raw text for %s', (progressSummary) => {
    const [view] = buildMatterViews([matter({ status: 'in_progress', decisions: [], progressSummary })], ctx);
    expect(view.activity).toBe('');
  });
});

describe('segmented progress and execution tree', () => {
  it('exposes step counts only when there are steps', () => {
    const [withSteps, zero, none] = buildMatterViews([
      matter({ id: 'a', status: 'in_progress', steps: { completed: 2, total: 4 } }),
      matter({ id: 'b', status: 'in_progress', steps: { completed: 0, total: 0 } }),
      matter({ id: 'c', status: 'in_progress' }),
    ], ctx);
    expect(withSteps.stepCount).toEqual({ completed: 2, total: 4 });
    expect(zero.stepCount).toBeNull();
    expect(none.stepCount).toBeNull();
  });

  it('nests spans by parent beyond two levels', () => {
    const span = (requestId: string, parentSpanId: string, startedAtMs: number, failed = false) => ({
      requestId, parentSpanId, startedAtMs, endedAtMs: startedAtMs + 60_000, failed,
      targetTeamId: null, targetSessionId: `sess-${requestId}`, kind: 'dispatch' as const,
    });
    const [view] = buildMatterViews([matter({
      status: 'completed',
      hasConclusion: true,
      traceTimeline: [
        span('r1', 'turn-1', NOW - 9 * 60_000),
        span('r2', 'r1', NOW - 8 * 60_000),
        span('r3', 'r2', NOW - 7 * 60_000, true),
        span('r4', 'turn-1', NOW - 6 * 60_000),
      ],
    })], ctx);
    const [root, ...others] = buildTraceTree(view.fullTimeline);
    expect(others).toEqual([]);
    expect(root.children.map((n) => n.node.anchorSessionId)).toEqual(['sess-r1', 'sess-r4']);
    expect(root.children[0].children[0].children[0].node.anchorSessionId).toBe('sess-r3');
    expect(root.descendants).toBe(4);
    // A failure anywhere below keeps the branch open; finished branches start closed.
    expect(root.defaultOpen).toBe(true);
    expect(root.children[0].children[0].defaultOpen).toBe(true);
    expect(root.children[1].defaultOpen).toBe(false);
  });

  it('nests legacy depth-only nodes under the preceding shallower node', () => {
    const node = (text: string, depth: 0 | 1 | 2) => ({ time: '10:00', state: 'ok' as const, text, depth });
    const tree = buildTraceTree([node('a', 0), node('b', 1), node('c', 2), node('d', 1), node('e', 0)]);
    expect(tree.map((n) => n.node.text)).toEqual(['a', 'e']);
    expect(tree[0].children.map((n) => n.node.text)).toEqual(['b', 'd']);
    expect(tree[0].children[0].children.map((n) => n.node.text)).toEqual(['c']);
  });
});
