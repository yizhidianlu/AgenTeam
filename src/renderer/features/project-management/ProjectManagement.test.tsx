/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { MatterDecision, MatterDeliverable, MatterDeliverableInput, MatterRecord } from '../../../shared/types/matter';

const mock = vi.hoisted(() => ({
  matterList: vi.fn<() => Promise<MatterRecord[]>>(),
  matterGet: vi.fn(),
  matterCreate: vi.fn(),
  matterSnooze: vi.fn(),
  matterUndo: vi.fn(),
  matterArchive: vi.fn(),
  matterDismissDecision: vi.fn(),
  matterAddDeliverable: vi.fn(),
  matterMarkUnavailable: vi.fn(),
  submitMatterDecision: vi.fn(),
  openMatterDeliverable: vi.fn(),
  copyPlainText: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@/utils/clipboard', () => ({ copyPlainText: mock.copyPlainText }));
vi.mock('@/api/matterClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/matterClient')>();
  return {
    ...actual,
    matterStoreAvailable: () => true,
    matterList: mock.matterList,
    matterGet: mock.matterGet,
    matterCreate: mock.matterCreate,
    matterSnooze: mock.matterSnooze,
    matterUndo: mock.matterUndo,
    matterArchive: mock.matterArchive,
    matterDismissDecision: mock.matterDismissDecision,
    matterAddDeliverable: mock.matterAddDeliverable,
    matterMarkUnavailable: mock.matterMarkUnavailable,
    submitMatterDecision: mock.submitMatterDecision,
    openMatterDeliverable: mock.openMatterDeliverable,
    subscribeMatterChanged: () => () => {},
  };
});
vi.mock('./livePlans', () => ({ useLivePlans: () => [] }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [
      { id: 'ws-1', agentId: 'team-1', name: '核心研发', displayName: '核心研发', path: 'C:/work/team1' },
      { id: 'ws-2', agentId: 'team-2', name: '增长团队', displayName: '增长团队', path: 'C:/work/team2' },
    ],
    config: {},
  }),
}));
vi.mock('@/hooks/useEmployees', () => ({
  useEmployees: () => [
    { id: 'emp-1', name: '研发一号', teamAgentId: 'team-1' },
    { id: 'emp-2', name: '研发二号', teamAgentId: 'team-1' },
  ],
}));

import ProjectManagementPage from './ProjectManagementPage';

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function dec(overrides: Partial<MatterDecision>): MatterDecision {
  return {
    decisionId: 'd-1',
    kind: 'business_choice',
    prompt: '选哪个？',
    options: ['选项一', '选项二'],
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

function del(overrides: Partial<MatterDeliverable>): MatterDeliverable {
  return {
    id: 'del-1', kind: 'local_file', label: '文件', pathOrUrl: 'C:/work/file.md', required: true,
    version: 1, verificationStatus: 'attached', verifiedAtMs: null, verifiedSizeBytes: null,
    ...overrides,
  };
}

type FullMatterRecord = MatterRecord & { decisions: MatterDecision[]; deliverables: MatterDeliverable[] };

let seq = 0;
function rec(overrides: Partial<MatterRecord>): FullMatterRecord {
  seq += 1;
  return {
    id: `m-${seq}`,
    revision: 1,
    createdAtMs: NOW - 40 * MIN,
    updatedAtMs: NOW - 5 * MIN,
    status: 'in_progress',
    title: `事项 ${seq}`,
    progressSummary: '',
    teamId: 'team-1',
    workspaceId: 'ws-1',
    ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [],
    initiativeId: null,
    requireHumanAcceptance: false,
    sourceAnchor: {
      sourceKind: 'chat', sessionId: 'sess-1', messageId: 'msg-1', turnId: 'turn-1',
      quote: '帮我处理这件事', channelKind: 'desktop',
    },
    lockedFields: [],
    acceptedAtMs: null,
    linkedWatcherTaskIds: [],
    confidenceTier: 'confirmed',
    expiresAtMs: null,
    undoHistory: [],
    ...overrides,
    decisions: overrides.decisions ?? [],
    deliverables: overrides.deliverables ?? [],
  };
}

function makeFixture(): FullMatterRecord[] {
  seq = 0;
  const waitChoice = rec({
    id: 'm-choice', revision: 2, status: 'needs_me', section: 'needs_me',
    title: '分阶段发版清单', progressSummary: '等你确认发布窗口',
    createdAtMs: NOW - 40 * MIN, updatedAtMs: NOW - 12 * MIN,
    decisions: [dec({ decisionId: 'd-choice', prompt: '选哪个发布窗口？', options: ['周五晚', '周六早'] })],
  });
  const waitFail = rec({
    id: 'm-fail', revision: 3, status: 'needs_me', section: 'needs_me',
    title: '夜间回归构建', updatedAtMs: NOW - 8 * MIN,
    decisions: [dec({ decisionId: 'd-fail', kind: 'external_action', prompt: '构建连续失败，继续还是结束？', options: [], sourceSessionId: 'sess-fail' })],
  });
  const waitPerm = rec({
    id: 'm-perm', revision: 1, status: 'needs_me', section: 'needs_me',
    title: '生产发布审批', updatedAtMs: NOW - 3 * MIN,
    sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-perm', messageId: 'msg-perm', turnId: 'turn-1', quote: '发布生产', channelKind: 'desktop' },
    decisions: [dec({ decisionId: 'd-perm', kind: 'approval', prompt: '需要你在对话中审批发布单', options: [], sourceSessionId: 'sess-perm' })],
  });
  const running = Array.from({ length: 10 }, (_, i) => rec({
    id: `m-run-${i + 1}`,
    title: `推进事项 0${i + 1}`,
    progressSummary: i === 8 || i === 0 ? '等待合并' : '正在整理材料',
    updatedAtMs: NOW - (i + 1) * MIN,
    deliverables: i === 8 ? [del({ id: 'run-pr', kind: 'pr', label: 'PR #130 草稿', pathOrUrl: 'https://github.com/o/r/pull/130' })] : [],
  }));
  const done = Array.from({ length: 7 }, (_, i) => rec({
    id: `m-done-${i + 1}`,
    status: 'delivered',
    section: 'completed_today',
    title: `今日交付 0${i + 1}`,
    updatedAtMs: NOW - (i + 1) * HOUR,
    deliverables: i === 0 ? [
      del({ id: 'sum-1', kind: 'summary_anchor', label: '结论：全部通过', pathOrUrl: '' }),
      del({ id: 'notes', label: '发版说明.md', pathOrUrl: 'C:/work/release-notes.md', verificationStatus: 'attached' }),
    ] : [],
    progressSummary: i === 0 ? '已完成发版说明' : '',
  }));
  const dormant = rec({
    id: 'm-dormant', status: 'dormant', section: 'earlier', title: '休眠事项',
    updatedAtMs: NOW - DAY - HOUR,
    deliverables: [del({ id: 'pr-124', kind: 'pr', label: 'PR #124 回归修复', pathOrUrl: 'https://github.com/o/r/pull/124', verificationStatus: 'verified' })],
  });
  const legacy = rec({
    id: 'm-legacy', status: 'ended', section: 'earlier', legacyHistory: true, title: '旧历史事项',
    updatedAtMs: NOW - 3 * DAY,
    deliverables: [del({ id: 'html-1', label: '预览页.html', pathOrUrl: 'C:/work/preview.html', verificationStatus: 'unavailable' })],
  });
  const archived = rec({
    id: 'm-archived', status: 'archived', section: 'earlier', title: '归档结论',
    updatedAtMs: NOW - 4 * DAY,
    progressSummary: '结论：保持现有方案',
  });
  return [waitChoice, waitFail, waitPerm, ...running, ...done, dormant, legacy, archived];
}

function renderPage(overrides: Partial<{
  onOpenSession: (sessionId: string, messageId?: string) => void;
  onNewChat: () => void;
}> = {}) {
  const onOpenSession = overrides.onOpenSession ?? vi.fn();
  const onNewChat = overrides.onNewChat ?? vi.fn();
  const utils = render(
    <ProjectManagementPage
      isActive
      onOpenSession={onOpenSession}
      onOpenWorkspace={vi.fn()}
      onNewChat={onNewChat}
    />,
  );
  return { ...utils, onOpenSession, onNewChat };
}

function section(container: HTMLElement, name: 'running' | 'done'): HTMLElement {
  return container.querySelector(`section[data-sec="${name}"]`) as HTMLElement;
}

let records: FullMatterRecord[];

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  records = makeFixture();
  vi.clearAllMocks();
  mock.matterList.mockImplementation(async () => records.map((r) => ({ ...r })));
  mock.matterGet.mockImplementation(async (id: string) => {
    const target = records.find((r) => r.id === id);
    if (!target) throw new Error('Unknown matter');
    return { ...target };
  });
  mock.copyPlainText.mockResolvedValue(undefined);
  mock.openMatterDeliverable.mockResolvedValue({ ok: true, action: 'revealed' });
  const assertRevision = (target: MatterRecord, expectedRevision: number) => {
    if (target.revision !== expectedRevision) {
      throw new Error(`Revision conflict: current ${target.revision}, expected ${expectedRevision}`);
    }
    if (target.status === 'archived') throw new Error('Read-only matter');
  };
  mock.matterDismissDecision.mockImplementation(async ({ id, expectedRevision, decisionId }: { id: string; expectedRevision: number; decisionId: string }) => {
    const target = records.find((r) => r.id === id)!;
    assertRevision(target, expectedRevision);
    const decision = target.decisions.find((item) => item.decisionId === decisionId);
    if (!decision || decision.status !== 'pending') throw new Error('Decision is not pending');
    const updated = {
      ...target,
      revision: target.revision + 1,
      decisions: target.decisions.map((d) => (d.decisionId === decisionId ? { ...d, status: 'dismissed' as const } : d)),
    };
    records = records.map((r) => (r.id === id ? updated : r));
    return updated;
  });
  mock.matterArchive.mockImplementation(async ({ id, expectedRevision }: { id: string; expectedRevision: number }) => {
    const target = records.find((r) => r.id === id)!;
    assertRevision(target, expectedRevision);
    if (target.decisions.some((d) => d.status === 'pending' || d.status === 'confirming')) {
      throw new Error('Matter is blocked by open decisions');
    }
    const updated = { ...target, status: 'archived' as const, section: 'earlier' as const, revision: target.revision + 1 };
    records = records.map((r) => (r.id === id ? updated : r));
    return updated;
  });
  mock.matterSnooze.mockImplementation(async ({ id, expectedRevision, snoozedUntilMs }: { id: string; expectedRevision: number; snoozedUntilMs: number | null }) => {
    const target = records.find((r) => r.id === id)!;
    assertRevision(target, expectedRevision);
    const updated = { ...target, snoozedUntilMs, revision: target.revision + 1 };
    records = records.map((r) => (r.id === id ? updated : r));
    return updated;
  });
  mock.matterCreate.mockImplementation(async (input: Record<string, unknown>) => {
    const created = rec({
      id: 'm-created', revision: 1,
      title: String(input.title),
      progressSummary: String(input.progressSummary ?? ''),
      status: 'in_progress',
      sourceAnchor: input.sourceAnchor as MatterRecord['sourceAnchor'],
    });
    records = [created, ...records];
    return created;
  });
  mock.matterUndo.mockResolvedValue({ removed: 'm-created' });
  const deliverableInputKeys = ['id', 'kind', 'label', 'pathOrUrl', 'required', 'version'];
  mock.matterAddDeliverable.mockImplementation(async ({ id, expectedRevision, deliverable }: { id: string; expectedRevision: number; deliverable: MatterDeliverableInput }) => {
    const target = records.find((r) => r.id === id)!;
    assertRevision(target, expectedRevision);
    const unknown = Object.keys(deliverable).filter((key) => !deliverableInputKeys.includes(key));
    if (unknown.length > 0) throw new Error(`unknown field \`${unknown[0]}\``);
    const existing = target.deliverables.find((item) => item.id === deliverable.id);
    if (existing && existing.version >= deliverable.version) {
      throw new Error('Expected a newer version preserving required evidence');
    }
    const attached: MatterDeliverable = {
      ...deliverable,
      verificationStatus: 'attached',
      verifiedAtMs: null,
      verifiedSizeBytes: null,
    };
    const updated = {
      ...target,
      revision: target.revision + 1,
      deliverables: existing
        ? target.deliverables.map((item) => (item.id === deliverable.id ? attached : item))
        : [...target.deliverables, attached],
    };
    records = records.map((r) => (r.id === id ? updated : r));
    return updated;
  });
  mock.submitMatterDecision.mockImplementation(async ({ matter, decision, answer }: {
    matter: MatterRecord;
    decision: MatterDecision;
    answer: string;
  }) => {
    const target = records.find((r) => r.id === matter.id);
    if (!target) throw new Error('Unknown matter');
    assertRevision(target, matter.revision);
    const open = target.decisions.find((item) => item.decisionId === decision.decisionId);
    if (!open || open.status !== 'pending' || target.status !== 'needs_me') {
      throw new Error('Decision unavailable or already claimed');
    }
    const updated: FullMatterRecord = {
      ...target,
      revision: target.revision + 2,
      status: 'in_progress',
      section: 'in_progress',
      decisions: target.decisions.map((item) => (
        item.decisionId === decision.decisionId
          ? { ...item, status: 'resolved', answer, resolvedAtMs: NOW }
          : item
      )),
    };
    records = records.map((r) => (r.id === target.id ? updated : r));
    return { status: 'resolved', actionId: 'a-test', matter: updated };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ProjectManagementPage Wave 1B', () => {
  it('renders header, four sections with limits, activity state and collapsed history', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');

    expect(screen.getByRole('heading', { level: 1, name: '项目管理' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '事项' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /成果 4/ })).toBeTruthy();

    // 等我处理: all 3 cards expanded, with elapsed and actions; permission card omits 去对话.
    const cards = container.querySelectorAll('.pm-root .c-wait');
    expect(cards).toHaveLength(3);
    expect(screen.getByText('已等 12 分钟')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '去对话' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: '去对话审批' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '周五晚' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '其他' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '继续' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '结束' })).toBeTruthy();

    // 推进中: 9 of 10, hold dot is hollow; the owner sits in the card foot, never in the title.
    expect(container.querySelectorAll('.pm-root .c-run')).toHaveLength(9);
    expect(container.querySelector('.pm-root .c-run .dot.hold')).toBeTruthy();
    const holdRow = screen.getByRole('button', { name: '推进事项 01' }).closest('article') as HTMLElement;
    expect(holdRow.textContent).toContain('等待合并');
    expect(within(holdRow).getByRole('heading', { level: 3 }).textContent).toBe('推进事项 01');
    expect(holdRow.querySelector('.c-foot')?.textContent).toContain('研发一号');
    expect(within(section(container, 'running')).getByRole('button', { name: '再显示 1 条' })).toBeTruthy();

    // 今日完成: 6 of 7 + primary artifact tag.
    expect(container.querySelectorAll('[data-sec="done"] .c-min')).toHaveLength(6);
    expect(within(section(container, 'done')).getByRole('button', { name: '再显示 1 条' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '发版说明.md' })).toBeTruthy();

    // 更早 collapsed; expands with filter chips incl 已结束.
    expect(screen.queryByText('旧历史事项')).toBeNull();
    await user.click(screen.getByRole('button', { name: /更早/ }));
    expect(await screen.findByText('旧历史事项')).toBeTruthy();
    expect(container.querySelectorAll('[data-sec="old"] .c-min')).toHaveLength(3);
    const legacyRow = screen.getByText('旧历史事项').closest('article')!;
    expect(within(legacyRow as HTMLElement).getByText(/^已结束/)).toBeTruthy();
    expect(within(legacyRow as HTMLElement).queryByText(/已完成/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '已休眠' }));
    expect(container.querySelectorAll('[data-sec="old"] .c-min')).toHaveLength(1);
    expect(screen.getByText('休眠事项')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '已停止' }));
    expect(screen.getByText('没有已停止的事项')).toBeTruthy();
  });

  it('expands truncated running and completed lists', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(within(section(container, 'running')).getByRole('button', { name: '再显示 1 条' }));
    expect(container.querySelectorAll('.pm-root .c-run')).toHaveLength(10);
    await user.click(within(section(container, 'done')).getByRole('button', { name: '再显示 1 条' }));
    expect(container.querySelectorAll('[data-sec="done"] .c-min')).toHaveLength(7);
  });

  it('submits a choice answer with busy state, then moves the matter into running', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    let resolveSubmit: (value: unknown) => void = () => {};
    mock.submitMatterDecision.mockImplementationOnce(() => new Promise((resolve) => { resolveSubmit = resolve; }));

    await user.click(screen.getByRole('button', { name: '周五晚' }));
    const busy = screen.getByRole('button', { name: /提交中/ });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '周六早' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.submitMatterDecision).toHaveBeenCalledWith(expect.objectContaining({
      answer: '周五晚',
      decision: expect.objectContaining({ decisionId: 'd-choice' }),
      matter: expect.objectContaining({ id: 'm-choice' }),
    }));

    const updated = { ...records[0], revision: 3, status: 'in_progress' as const, updatedAtMs: Date.now(), decisions: [{ ...records[0].decisions[0], status: 'resolved' as const, answer: '周五晚' }] };
    await act(async () => {
      resolveSubmit({ status: 'resolved', matter: updated, actionId: 'a1' });
    });
    expect(await screen.findByText('已处理')).toBeTruthy();
    await waitFor(() => {
      expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2);
      expect(container.querySelector('.pm-root .c-run .tt')?.textContent).toContain('分阶段发版清单');
    }, { timeout: 3000 });
  });

  it('keeps the card on failure with an alert and restores buttons', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    mock.submitMatterDecision.mockRejectedValueOnce(new Error('network'));

    await user.click(screen.getByRole('button', { name: '周五晚' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('提交失败，请重试')).toBeTruthy();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(3);
    expect((screen.getByRole('button', { name: '周五晚' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows 已在微信处理 when the matter was answered elsewhere', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    mock.submitMatterDecision.mockRejectedValueOnce(new Error('410'));
    records = records.map((r) => (r.id === 'm-choice'
      ? { ...r, revision: r.revision + 1, status: 'in_progress' as const, decisions: r.decisions.map((d) => ({ ...d, status: 'resolved' as const })) }
      : r));

    await user.click(screen.getByRole('button', { name: '周五晚' }));
    expect(await screen.findByText('已在微信处理')).toBeTruthy();
    await waitFor(() => {
      expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2);
    }, { timeout: 3000 });
  });

  it('free reply sends the typed text, focuses the input, and restores focus on cancel or Esc', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('button', { name: '其他' }));
    const input = screen.getByLabelText('回复');
    expect(document.activeElement).toBe(input);
    await user.type(input, '周三一起发');
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByLabelText('回复')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '其他' }));

    await user.click(screen.getByRole('button', { name: '其他' }));
    expect(document.activeElement).toBe(screen.getByLabelText('回复'));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByLabelText('回复')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '其他' }));

    await user.click(screen.getByRole('button', { name: '其他' }));
    await user.type(screen.getByLabelText('回复'), '周三一起发');
    mock.submitMatterDecision.mockResolvedValueOnce({
      status: 'resolved',
      matter: { ...records[0], revision: 3, status: 'in_progress', decisions: [{ ...records[0].decisions[0], status: 'resolved' }] },
      actionId: 'a2',
    });
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(mock.submitMatterDecision).toHaveBeenCalledWith(expect.objectContaining({ answer: '周三一起发' }));
  });

  it('permission card opens the chat directly and never submits an approval', async () => {
    const user = userEvent.setup();
    const { onOpenSession } = renderPage();
    await screen.findByText('生产发布审批');
    await user.click(screen.getByRole('button', { name: '去对话审批' }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-perm', 'msg-perm');
    expect(mock.submitMatterDecision).not.toHaveBeenCalled();
  });

  it('snoozes a card into a single line and undoes the snooze', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    const card = screen.getByText('分阶段发版清单').closest('.card') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '稍后' }));
    expect(mock.matterSnooze).toHaveBeenCalledWith(expect.objectContaining({
      id: 'm-choice', snoozedUntilMs: expect.any(Number),
    }));
    await waitFor(() => expect(container.querySelector('.pm-root .card.later')).toBeTruthy());
    expect(screen.getByRole('button', { name: '现在处理' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('已稍后处理');
    await user.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(mock.matterSnooze).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'm-choice', snoozedUntilMs: null,
    })));
    await waitFor(() => expect(container.querySelector('.pm-root .card.later')).toBeNull());
  });

  it('restores snooze with the latest revision after an external change', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    const card = screen.getByText('分阶段发版清单').closest('.card') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '稍后' }));
    await waitFor(() => expect(container.querySelector('.pm-root .card.later')).toBeTruthy());
    records = records.map((r) => (r.id === 'm-choice' ? { ...r, revision: r.revision + 1, progressSummary: '外部更新' } : r));
    await user.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(mock.matterSnooze).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'm-choice', snoozedUntilMs: null, expectedRevision: 4,
    })));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
  });

  it('confirms ending with truthful boundary, hides only locally with undo, and removes with undo', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('夜间回归构建');
    await user.click(screen.getByRole('button', { name: '结束' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('结束「夜间回归构建」？')).toBeTruthy();
    expect(dialog.textContent).toContain('归档事项并停止后续监视');
    expect(dialog.textContent).toContain('5 秒内可撤销，生效后不会恢复已中断的执行');
    expect(dialog.textContent).not.toContain('不会中断');
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: '仅移出页面' }));
    await waitFor(() => expect(screen.queryByText('夜间回归构建')).toBeNull());
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('已移出');
    await user.click(screen.getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('夜间回归构建')).toBeTruthy();

    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    await user.click(within(failCard).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '移除' }));
    await waitFor(() => expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2));
    expect(mock.matterDismissDecision).not.toHaveBeenCalled();
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('已移除');
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('夜间回归构建')).toBeTruthy();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(3);
    expect(mock.matterArchive).not.toHaveBeenCalled();
  });

  it('keeps an undone removal actionable and visible across focus reloads', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    const card = screen.getByText('分阶段发版清单').closest('.card') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '移除' }));
    await waitFor(() => expect(screen.queryByText('分阶段发版清单')).toBeNull());
    expect(mock.matterArchive).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(screen.queryByText('分阶段发版清单')).toBeNull();

    await user.click(within(screen.getByRole('status')).getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('分阶段发版清单')).toBeTruthy();
    expect(mock.matterArchive).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(await screen.findByText('分阶段发版清单')).toBeTruthy();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(3);
    expect(mock.matterArchive).not.toHaveBeenCalled();

    const current = records.find((r) => r.id === 'm-choice')!;
    mock.submitMatterDecision.mockResolvedValueOnce({
      status: 'resolved',
      actionId: 'a-after-undo',
      matter: {
        ...current,
        revision: current.revision + 1,
        status: 'in_progress',
        decisions: current.decisions.map((d) => ({ ...d, status: 'resolved', answer: '周五晚' })),
      },
    });
    await user.click(screen.getByRole('button', { name: '周五晚' }));
    await waitFor(() => expect(mock.submitMatterDecision).toHaveBeenCalledWith(expect.objectContaining({
      answer: '周五晚',
      decision: expect.objectContaining({ decisionId: 'd-choice' }),
    })));
    expect(screen.queryByText('已在微信处理')).toBeNull();
  });

  it('commits the pending archive immediately when leaving the page', async () => {
    const user = userEvent.setup();
    const { container, unmount } = renderPage();
    await screen.findByText('夜间回归构建');
    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    await user.click(within(failCard).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '移除' }));
    await waitFor(() => expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2));
    expect(mock.matterArchive).not.toHaveBeenCalled();
    unmount();
    await waitFor(() => {
      expect(mock.matterDismissDecision).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail', decisionId: 'd-fail' }));
      expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail' }));
    });
  });

  it('commits the pending archive immediately when the page becomes inactive', async () => {
    const user = userEvent.setup();
    const { container, rerender } = renderPage();
    await screen.findByText('夜间回归构建');
    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    await user.click(within(failCard).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '移除' }));
    await waitFor(() => expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2));
    expect(mock.matterArchive).not.toHaveBeenCalled();
    rerender(
      <ProjectManagementPage
        isActive={false}
        onOpenSession={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onNewChat={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(mock.matterDismissDecision).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail', decisionId: 'd-fail' }));
      expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail' }));
    });
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('commits the deferred archive after the undo window expires', async () => {
    const { container } = renderPage();
    await screen.findByText('夜间回归构建');
    vi.useFakeTimers();
    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    fireEvent.click(within(failCard).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2);
    expect(mock.matterDismissDecision).not.toHaveBeenCalled();
    expect(mock.matterArchive).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mock.matterDismissDecision).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail', decisionId: 'd-fail' }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2);
  });

  it('stops a running matter from the drawer and restores the page item on undo', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('推进事项 01');
    await user.click(screen.getByRole('button', { name: '推进事项 01' }));
    const drawer = await screen.findByRole('complementary');
    await user.click(within(drawer).getByRole('button', { name: '结束事项' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('5 秒内可撤销，生效后不会恢复已中断的执行');
    await user.click(within(dialog).getByRole('button', { name: '停止执行并结束' }));
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('button', { name: '推进事项 01' })).toBeNull());
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('已结束');
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: '撤销' }));
    expect(await screen.findByRole('button', { name: '推进事项 01' })).toBeTruthy();
    expect(mock.matterArchive).not.toHaveBeenCalled();
  });

  it('archives a dormant matter from the drawer with undo', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('button', { name: /更早/ }));
    await screen.findByText('休眠事项');
    await user.click(screen.getByRole('button', { name: '休眠事项' }));
    const drawer = await screen.findByRole('complementary');
    expect(within(drawer).getAllByText('已休眠').length).toBeGreaterThan(0);
    await user.click(within(drawer).getByRole('button', { name: '归档' }));
    await waitFor(() => expect(within(drawer).getAllByText('已归档').length).toBeGreaterThan(0));
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('已归档');
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(within(drawer).getAllByText('已休眠').length).toBeGreaterThan(0));
    expect(mock.matterArchive).not.toHaveBeenCalled();
  });

  it('merges into a target and restores both page items on undo', async () => {
    records = records.map((r) => (r.id === 'm-choice'
      ? { ...r, deliverables: [del({ id: 'src-doc', label: '合并文档.md', pathOrUrl: 'C:/work/merge.md' })] }
      : r));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('button', { name: '分阶段发版清单' }));
    const drawer = await screen.findByRole('complementary');
    await user.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '合并到…' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: '推进事项 01' }));
    await user.click(within(dialog).getByRole('button', { name: '合并' }));
    await waitFor(() => expect(within(screen.getByRole('complementary')).getByText('合并文档.md')).toBeTruthy());
    expect(mock.matterAddDeliverable).not.toHaveBeenCalled();
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('已合并');
    await user.click(within(screen.getByRole('status')).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(within(screen.getByRole('complementary')).queryByText('合并文档.md')).toBeNull());
    await user.click(within(screen.getByRole('complementary')).getByRole('button', { name: '关闭' }));
    expect(await screen.findByRole('button', { name: '分阶段发版清单' })).toBeTruthy();
    expect(mock.matterAddDeliverable).not.toHaveBeenCalled();
    expect(mock.matterArchive).not.toHaveBeenCalled();
  });

  it('merges only DeliverableInput fields for a verified deliverable', async () => {
    records = records.map((r) => (r.id === 'm-choice'
      ? {
        ...r,
        deliverables: [del({
          id: 'src-doc',
          label: '合并文档.md',
          pathOrUrl: 'C:/work/merge.md',
          verificationStatus: 'verified',
          verifiedAtMs: NOW,
          verifiedSizeBytes: 128,
          sha256: 'abc123',
          stale: false,
          versions: [{ version: 1, sha256: 'abc123', bytes: 128, hasText: true }],
          comments: [],
          reviews: [],
          pendingReview: null,
        })],
      }
      : r));
    renderPage();
    await screen.findByText('分阶段发版清单');
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: '分阶段发版清单' }));
    const drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '合并到…' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: '推进事项 01' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '合并' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mock.matterAddDeliverable).toHaveBeenCalledTimes(1);
    const payload = mock.matterAddDeliverable.mock.calls[0][0] as { deliverable: Record<string, unknown> };
    expect(Object.keys(payload.deliverable).sort()).toEqual(['id', 'kind', 'label', 'pathOrUrl', 'required', 'version']);
    expect(payload.deliverable).toEqual({
      id: 'merge-m-choice-src-doc',
      kind: 'local_file',
      label: '合并文档.md',
      pathOrUrl: 'C:/work/merge.md',
      required: true,
      version: 1,
    });
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-choice', expectedRevision: 3 }));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
    expect(records.find((r) => r.id === 'm-run-1')?.deliverables.map((item) => item.id)).toContain('merge-m-choice-src-doc');
  });

  it('dismisses every pending decision before archiving', async () => {
    records = records.map((r) => (r.id === 'm-fail'
      ? {
        ...r,
        decisions: [
          dec({ decisionId: 'd-fail' }),
          dec({ decisionId: 'd-fail-2', prompt: '确认继续？', requestId: 'req-2' }),
        ],
      }
      : r));
    const { container } = renderPage();
    await screen.findByText('夜间回归构建');
    vi.useFakeTimers();
    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    fireEvent.click(within(failCard).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mock.matterDismissDecision).toHaveBeenNthCalledWith(1, expect.objectContaining({
      id: 'm-fail', expectedRevision: 3, decisionId: 'd-fail',
    }));
    expect(mock.matterDismissDecision).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: 'm-fail', expectedRevision: 4, decisionId: 'd-fail-2',
    }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail', expectedRevision: 5 }));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(2);
  });

  it('refuses to archive a matter with a confirming decision without partial writes', async () => {
    records = records.map((r) => (r.id === 'm-fail'
      ? {
        ...r,
        decisions: [
          dec({ decisionId: 'd-fail' }),
          dec({ decisionId: 'd-confirming', status: 'confirming', prompt: '确认中', requestId: 'req-2' }),
        ],
      }
      : r));
    renderPage();
    await screen.findByText('夜间回归构建');
    vi.useFakeTimers();
    const failCard = screen.getByText('夜间回归构建').closest('.card') as HTMLElement;
    fireEvent.click(within(failCard).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mock.matterDismissDecision).not.toHaveBeenCalled();
    expect(mock.matterArchive).not.toHaveBeenCalled();
    expect(screen.getByText('有待确认的答复正在处理，请稍后再试')).toBeTruthy();
  });

  it('flushes a pending merge with a fresh revision before answering the target decision', async () => {
    records = records.map((r) => (r.id === 'm-run-1'
      ? { ...r, deliverables: [del({ id: 'src-doc', label: '合并文档.md', pathOrUrl: 'C:/work/merge.md' })] }
      : r));
    renderPage();
    await screen.findByText('分阶段发版清单');
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: '推进事项 01' }));
    let drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '合并到…' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: '分阶段发版清单' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '合并' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole('status').textContent).toContain('已合并');
    expect(mock.matterAddDeliverable).not.toHaveBeenCalled();
    drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer).getByRole('button', { name: '周五晚' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(mock.matterAddDeliverable).toHaveBeenCalledWith(expect.objectContaining({
      id: 'm-choice',
      expectedRevision: 2,
      deliverable: expect.objectContaining({ id: 'merge-m-run-1-src-doc', version: 1 }),
    }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-run-1', expectedRevision: 1 }));
    expect(mock.submitMatterDecision).toHaveBeenCalledWith(expect.objectContaining({
      answer: '周五晚',
      matter: expect.objectContaining({ id: 'm-choice', revision: 3 }),
    }));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(records.find((r) => r.id === 'm-choice')?.status).toBe('in_progress');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mock.submitMatterDecision).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
  });

  it('commits a pending merge before ending the target from its drawer within the undo window', async () => {
    records = records.map((r) => (r.id === 'm-choice'
      ? { ...r, deliverables: [del({ id: 'src-doc', label: '合并文档.md', pathOrUrl: 'C:/work/merge.md' })] }
      : r));
    renderPage();
    await screen.findByText('分阶段发版清单');
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: '分阶段发版清单' }));
    let drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '合并到…' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: '推进事项 01' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '合并' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer).getByRole('button', { name: '结束事项' }));
    const endDialog = screen.getByRole('dialog');
    fireEvent.click(within(endDialog).getByRole('button', { name: '停止执行并结束' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mock.matterAddDeliverable).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-run-1', expectedRevision: 1 }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-choice', expectedRevision: 3 }));
    expect(mock.matterArchive.mock.calls.some(([arg]) => arg.id === 'm-run-1')).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('已结束');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-run-1', expectedRevision: 2 }));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(records.find((r) => r.id === 'm-run-1')?.status).toBe('archived');
  });

  it('chains two merges into the same target within the undo window using fresh target revisions', async () => {
    records = records.map((r) => {
      if (r.id === 'm-choice') return { ...r, deliverables: [del({ id: 'a-doc', label: 'A文档.md', pathOrUrl: 'C:/work/a.md' })] };
      if (r.id === 'm-fail') return { ...r, deliverables: [del({ id: 'c-doc', label: 'C文档.md', pathOrUrl: 'C:/work/c.md' })] };
      return r;
    });
    renderPage();
    await screen.findByText('分阶段发版清单');
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: '分阶段发版清单' }));
    let drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '合并到…' }));
    let dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: '推进事项 01' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '合并' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole('button', { name: '夜间回归构建' }));
    drawer = screen.getByRole('complementary');
    fireEvent.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '合并到…' }));
    dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: '推进事项 01' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '合并' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mock.matterAddDeliverable).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-run-1', expectedRevision: 1 }));
    expect(mock.matterAddDeliverable).not.toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 2 }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-choice', expectedRevision: 3 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mock.matterAddDeliverable).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-run-1', expectedRevision: 2 }));
    expect(mock.matterArchive).toHaveBeenCalledWith(expect.objectContaining({ id: 'm-fail', expectedRevision: 4 }));
    expect(screen.queryByText('操作失败，请重试')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    const target = records.find((r) => r.id === 'm-run-1');
    expect(target?.deliverables.map((item) => item.id)).toEqual(expect.arrayContaining(['merge-m-choice-a-doc', 'merge-m-fail-c-doc']));
  });

  it('keeps artifact type chips usable when a type filter has zero matches', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('tab', { name: /成果 4/ }));
    await screen.findByLabelText('搜索成果');
    await user.click(screen.getByRole('button', { name: '发布' }));
    expect(await screen.findByText('没有匹配的成果')).toBeTruthy();
    // Nothing was searched, so the way back is the 全部 chip.
    expect(screen.queryByRole('button', { name: '清除搜索' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '全部' }));
    expect(await screen.findByText('发版说明.md')).toBeTruthy();
    expect(screen.getByRole('button', { name: '全部' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('relocates a moved artifact directly from the drawer row without opening preview', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('button', { name: /更早/ }));
    await screen.findByText('旧历史事项');
    await user.click(screen.getByRole('button', { name: '旧历史事项' }));
    const drawer = await screen.findByRole('complementary');
    await user.click(within(drawer).getByRole('button', { name: '重新定位' }));
    await waitFor(() => expect(mock.openMatterDeliverable).toHaveBeenCalledWith(expect.objectContaining({
      id: 'html-1', pathOrUrl: 'C:/work/preview.html',
    })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('已重新定位');
  });

  it('shows the team-scoped artifact count on the tab', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    expect(screen.getByRole('tab', { name: /成果 4/ })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '全部团队' }));
    await user.click(screen.getByRole('menuitem', { name: '增长团队' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: '成果' })).toBeTruthy());
    expect(screen.queryByRole('tab', { name: /成果 4/ })).toBeNull();
  });

  it('keeps a claimed decision awaiting confirmation without showing a submit failure', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    mock.submitMatterDecision.mockResolvedValueOnce({
      status: 'confirming', actionId: 'a-pending', revision: 3, reason: 'awaiting_receipt',
    });
    records = records.map((r) => (r.id === 'm-choice'
      ? { ...r, revision: 3, decisions: r.decisions.map((d) => ({ ...d, status: 'confirming' as const, claimedActionId: 'a-pending' })) }
      : r));
    await user.click(screen.getByRole('button', { name: '周五晚' }));
    expect(await screen.findByText('已提交，等待确认')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('提交失败，请重试')).toBeNull();
    expect(mock.matterList.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('opens the drawer in fixed order, jumps to chat, toggles full progress, previews artifacts and restores focus on Esc', async () => {
    const user = userEvent.setup();
    const { container, onOpenSession } = renderPage();
    await screen.findByText('今日交付 01');
    const trigger = screen.getByRole('button', { name: '今日交付 01' });
    await user.click(trigger);
    const drawer = await screen.findByRole('complementary');
    expect(within(drawer).getByRole('heading', { name: '今日交付 01' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: '关闭' })));

    const text = drawer.textContent ?? '';
    expect(text.indexOf('目标')).toBeLessThan(text.indexOf('进展'));
    expect(text.indexOf('进展')).toBeLessThan(text.indexOf('成果'));
    expect(within(drawer).getByText('发版说明.md')).toBeTruthy();
    expect(within(drawer).getByText('已附上')).toBeTruthy();

    const jump = within(drawer).getByRole('button', { name: /回到对话/ });
    await user.click(jump);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'msg-1');

    const foldedCount = drawer.querySelectorAll('.tr li').length;
    await user.click(within(drawer).getByRole('button', { name: '全部展开' }));
    expect(within(drawer).getByRole('button', { name: '全部收起' })).toBeTruthy();
    expect(drawer.querySelectorAll('.tr li').length).toBeGreaterThan(foldedCount);

    const openArtifact = within(drawer).getByRole('button', { name: '打开' });
    await user.click(openArtifact);
    const pvw = await screen.findByRole('dialog');
    expect(within(pvw).getByText('发版说明.md')).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('complementary')).toBeTruthy();
    expect(document.activeElement).toBe(openArtifact);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(container.querySelector('.pm-root .card.on')).toBeNull();
  });

  it('opens a waiting matter drawer with its question card first and its own footer', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('button', { name: '分阶段发版清单' }));
    const drawer = await screen.findByRole('complementary');
    const firstQuestion = within(drawer).getByText('选哪个发布窗口？', { selector: '.c-wait .q' });
    const goal = within(drawer).getByText('目标');
    expect(firstQuestion.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Question card variants work inside the drawer too.
    expect(within(drawer).getByRole('button', { name: '周五晚' })).toBeTruthy();
    expect(within(drawer.querySelector('.d-f') as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['回到对话', '结束事项']);
    expect(within(drawer).queryByRole('button', { name: '去对话' })).toBeNull();
    // More menu exposes snooze/merge/split/remove for a waiting matter.
    await user.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '稍后' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '合并到…' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '拆出…' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '移除' })).toBeTruthy();
  });

  it('lists grouped artifacts with filters, evidence labels, copy link, hide with undo and missing-file menu', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    await user.click(screen.getByRole('tab', { name: /成果 4/ }));
    expect(await screen.findByRole('heading', { name: '项目管理' })).toBeTruthy();
    expect(container.querySelectorAll('.pm-root .c-art')).toHaveLength(4);
    expect(screen.getByRole('tab', { name: /成果 4/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('今天')).toBeTruthy();
    expect(screen.getByRole('button', { name: '全部' })).toBeTruthy();

    // Evidence badges carry icon + text.
    expect(screen.getAllByText('已附上').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('已验证')).toBeTruthy();
    expect(screen.getAllByText('文件已移动').length).toBeGreaterThanOrEqual(1);

    await user.click(screen.getByRole('button', { name: 'PR' }));
    expect(container.querySelectorAll('.pm-root .c-art')).toHaveLength(2);
    expect(screen.getByText('PR #124 回归修复')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '全部' }));

    // Normal artifact menu: open / locate / copy / move out.
    const notesRow = screen.getByText('发版说明.md').closest('article')!;
    await user.click(within(notesRow as HTMLElement).getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '打开' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '定位文件' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '复制链接' })).toBeTruthy();
    await user.click(screen.getByRole('menuitem', { name: '复制链接' }));
    expect(mock.copyPlainText).toHaveBeenCalledWith('C:/work/release-notes.md');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已复制'));

    await user.click(within(notesRow as HTMLElement).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '移出成果' }));
    await waitFor(() => expect(container.querySelectorAll('.pm-root .c-art')).toHaveLength(3));
    expect(screen.getByRole('tab', { name: /成果 3/ })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(container.querySelectorAll('.pm-root .c-art')).toHaveLength(4));

    // Missing artifact only offers relocate + hide.
    const missingRow = screen.getByText('预览页.html').closest('article')!;
    await user.click(within(missingRow as HTMLElement).getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '重新定位' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '复制链接' })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: '重新定位' }));
    await waitFor(() => expect(mock.openMatterDeliverable).toHaveBeenCalled());
    expect(screen.getByRole('status').textContent).toContain('已重新定位');
  });

  it('splits a matter into a new manual matter with undo, and reopens with required instructions', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('推进事项 01');
    await user.click(screen.getByRole('button', { name: '推进事项 01' }));
    const drawer = await screen.findByRole('complementary');
    await user.click(within(drawer.querySelector('.d-h') as HTMLElement).getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '拆出…' }));
    const splitDialog = await screen.findByRole('dialog');
    const confirmSplit = within(splitDialog).getByRole('button', { name: '拆出' }) as HTMLButtonElement;
    expect(confirmSplit.disabled).toBe(true);
    const option = within(splitDialog).getAllByRole('checkbox')[0];
    await user.click(option);
    expect(confirmSplit.disabled).toBe(false);
    await user.click(confirmSplit);
    await waitFor(() => expect(mock.matterCreate).toHaveBeenCalledWith(expect.objectContaining({
      title: '推进事项 01（拆出）',
      ownerEmployeeId: 'emp-1',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      expectedRevision: 0,
      sourceAnchor: expect.objectContaining({ sourceKind: 'manual', quote: expect.any(String) }),
    })));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已拆出'));
    await user.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(mock.matterUndo).toHaveBeenCalledWith(expect.objectContaining({
      id: 'm-created', targetRevision: 1,
    })));

    // Reopen from completed drawer requires non-empty instructions.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    await user.click(screen.getByRole('button', { name: '今日交付 01' }));
    const doneDrawer = await screen.findByRole('complementary');
    await user.click(within(doneDrawer).getByRole('button', { name: '退回重开' }));
    const reopen = await screen.findByRole('dialog');
    const confirmReopen = within(reopen).getByRole('button', { name: '退回重开' }) as HTMLButtonElement;
    expect(confirmReopen.disabled).toBe(true);
    expect(reopen.textContent).toContain('「今日交付 01」？');
    await user.type(within(reopen).getByLabelText('需要改什么'), '补充验收数据');
    expect(confirmReopen.disabled).toBe(false);
    await user.click(confirmReopen);
    await waitFor(() => expect(mock.matterCreate).toHaveBeenCalledWith(expect.objectContaining({
      title: '今日交付 01', progressSummary: '补充验收数据',
    })));
  });

  it('accepts IME composition in search and filters earlier counts while searching', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await screen.findByText('分阶段发版清单');
    const search = screen.getByLabelText('搜索事项') as HTMLInputElement;
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: '发布' } });
    fireEvent.compositionEnd(search, { target: { value: '发布' } });
    expect(search.value).toBe('发布');
    expect(await screen.findByText('生产发布审批')).toBeTruthy();
    expect(container.querySelectorAll('.pm-root .c-wait')).toHaveLength(1);

    await user.clear(search);
    await user.type(search, '事项');
    expect(await screen.findByText('休眠事项')).toBeTruthy();
    expect(container.querySelectorAll('[data-sec="old"] .c-min')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /更早/ }).textContent).toContain('2');
  });

  it('renders loading skeleton, error with retry, empty states and search clearing', async () => {
    let resolveList: (v: MatterRecord[]) => void = () => {};
    mock.matterList.mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));
    const user = userEvent.setup();
    const { container, onNewChat } = renderPage();
    const busy = await screen.findByLabelText('加载中');
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('.pm-root .sk')).toHaveLength(6);
    await act(async () => { resolveList(records.map((r) => ({ ...r }))); });
    await screen.findByText('分阶段发版清单');

    // Search with no result.
    const search = screen.getByLabelText('搜索事项');
    await user.type(search, '绝对不存在的事项');
    expect(await screen.findByText('没有匹配的事项')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(await screen.findByText('分阶段发版清单')).toBeTruthy();
    expect((search as HTMLInputElement).value).toBe('');

    // Artifacts empty search.
    await user.click(screen.getByRole('tab', { name: /成果 4/ }));
    const artSearch = await screen.findByLabelText('搜索成果');
    await user.type(artSearch, '不存在');
    expect(await screen.findByText('没有匹配的成果')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByText('发版说明.md')).toBeTruthy();

    cleanup();

    // Zero waiting hides the whole section.
    const zeroWait = records.filter((r) => r.status !== 'needs_me');
    mock.matterList.mockResolvedValueOnce(zeroWait);
    renderPage();
    await screen.findByText('推进事项 01');
    expect(screen.queryByRole('heading', { name: /等我/ })).toBeNull();

    cleanup();

    // Error then retry to empty state.
    mock.matterList.mockRejectedValueOnce(new Error('boom'));
    mock.matterList.mockResolvedValueOnce([]);
    renderPage({ onNewChat });
    expect(await screen.findByText('事项加载失败')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('暂无事项')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '新建对话' }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('tab', { name: '成果' }));
    expect(await screen.findByText('暂无成果')).toBeTruthy();
  });

  it('renders V2 lightweight list summaries (steps, confirmingResult, conclusionOnly, no decisions) without crashing and supports waiting fallback', async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const v2List = [
      {
        id: 'v2-wait-light',
        revision: 1,
        createdAtMs: NOW - 10 * MIN,
        updatedAtMs: NOW - 2 * MIN,
        status: 'needs_me',
        section: 'needs_me',
        title: 'V2 轻量待确认',
        teamId: 'team-1',
        workspaceId: 'ws-1',
        ownerEmployeeId: 'emp-1',
        sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-w2', messageId: 'msg-w2', turnId: 't-w2', quote: '请确认发布节奏', channelKind: 'desktop' },
        confidenceTier: 'confirmed',
        legacyHistory: false,
        reminderMuted: false,
        hasConclusion: false,
      },
      {
        id: 'v2-run-light',
        revision: 2,
        createdAtMs: NOW - 15 * MIN,
        updatedAtMs: NOW - MIN,
        status: 'in_progress',
        section: 'in_progress',
        title: 'V2 推进事项',
        teamId: 'team-1',
        workspaceId: 'ws-1',
        ownerEmployeeId: 'emp-1',
        sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-r2', messageId: 'msg-r2', turnId: 't-r2', quote: '跑回归', channelKind: 'desktop' },
        confidenceTier: 'confirmed',
        legacyHistory: false,
        reminderMuted: false,
        confirmingResult: true,
        awaitingMerge: false,
        steps: { total: 3, completed: 2 },
        hasConclusion: false,
      },
      {
        id: 'v2-done-light',
        revision: 3,
        createdAtMs: NOW - 20 * MIN,
        updatedAtMs: NOW - MIN,
        status: 'completed',
        section: 'completed_today',
        title: 'V2 纯结论完成',
        teamId: 'team-1',
        workspaceId: 'ws-1',
        ownerEmployeeId: 'emp-1',
        sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-d2', messageId: 'msg-d2', turnId: 't-d2', quote: '查清原因', channelKind: 'desktop' },
        confidenceTier: 'confirmed',
        legacyHistory: false,
        reminderMuted: false,
        conclusionOnly: true,
        hasConclusion: true,
        artifactCount: 0,
      },
    ] as unknown as MatterRecord[];

    mock.matterList.mockResolvedValueOnce(v2List);
    renderPage({ onOpenSession });

    await screen.findByText('V2 轻量待确认');
    const waitCard = screen.getByText('V2 轻量待确认').closest('.card') as HTMLElement;
    await user.click(within(waitCard).getByRole('button', { name: '去对话' }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-w2', 'msg-w2');

    const runRow = screen.getByText('V2 推进事项').closest('article') as HTMLElement;
    // B1: list row shows compact "2/3" without overflowing label text
    expect(within(runRow).getByRole('img', { name: '已完成 2/3 步' }).textContent).toBe('2/3');
    expect(runRow).toHaveTextContent('确认结果中');

    const doneRow = screen.getByText('V2 纯结论完成').closest('article') as HTMLElement;
    expect(doneRow).toHaveTextContent('纯结论');
  });

  it('renders dormant grace period in running section, shows compact steps in list vs full steps in drawer, hides no-op full trace toggle, and jumps on conclusionOnly tag click via matterGet', async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const graceItem = {
      id: 'v2-grace-dom',
      revision: 1,
      createdAtMs: NOW - 15 * MIN,
      updatedAtMs: NOW - 3 * MIN,
      status: 'dormant',
      section: 'earlier',
      title: '真实宽限期事项',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-gr', messageId: 'msg-gr', turnId: 'turn-gr', quote: '核对宽限期', channelKind: 'desktop' },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
      confirmingResult: true,
      dormantGraceElapsed: false,
      steps: { total: 3, completed: 2 },
      hasConclusion: false,
    } as unknown as MatterRecord;

    const conclItem = {
      id: 'v2-concl-jump',
      revision: 1,
      createdAtMs: NOW - 20 * MIN,
      updatedAtMs: NOW - 2 * MIN,
      status: 'completed',
      section: 'completed_today',
      title: '纯结论一键跳转事项',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-cj', messageId: 'msg-cj-origin', turnId: 'turn-cj', quote: '直接给结论', channelKind: 'desktop' },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
      conclusionOnly: true,
      hasConclusion: true,
      artifactCount: 0,
    } as unknown as MatterRecord;

    const graceDetail = {
      ...graceItem,
      traceTimeline: {
        'req-g1': {
          parentSpanId: 'turn-gr',
          targetTeamId: 'team-unknown-uuid',
          requestId: 'req-g1',
          targetSessionId: 'sess-sub-gr',
          kind: 'cross_team_dispatch',
          startedAtMs: NOW - 10 * MIN,
          endedAtMs: NOW - 6 * MIN,
          failed: false,
        },
      },
    } as unknown as MatterRecord;

    const conclDetail = {
      ...conclItem,
      finalReply: { messageId: 'msg-cj-final', atMs: NOW - 2 * MIN, asksUserQuestion: false },
    } as unknown as MatterRecord;

    mock.matterList.mockResolvedValueOnce([graceItem, conclItem]);
    mock.matterGet.mockImplementation(async (id: string) => {
      if (id === 'v2-grace-dom') return graceDetail;
      if (id === 'v2-concl-jump') return conclDetail;
      return graceDetail;
    });

    renderPage({ onOpenSession });
    await screen.findByText('真实宽限期事项');

    // B2: grace item renders inside running section with calm tag and compact steps "2/3"
    const runningSection = document.querySelector('section[data-sec="running"]') as HTMLElement;
    expect(runningSection).toBeTruthy();
    const graceRow = within(runningSection).getByText('真实宽限期事项').closest('article') as HTMLElement;
    expect(graceRow).toHaveTextContent('确认结果中');
    expect(within(graceRow).getByRole('img', { name: '已完成 2/3 步' }).textContent).toBe('2/3');

    // Open drawer for grace item: status is running (not dormant), drawer header shows the 2/3 progress bar,
    // the dispatch is nested one level down, raw team ID is never exposed, an open chain offers no 全部展开
    await user.click(within(graceRow).getByRole('button', { name: '真实宽限期事项' }));
    const drawer = screen.getByRole('complementary');
    expect(within(drawer).getByText('推进中')).toBeTruthy();
    expect(within(drawer).queryByText('已休眠')).toBeNull();
    expect(within(drawer).getByRole('img', { name: '已完成 2/3 步' })).toBeTruthy();
    expect(within(drawer).getByRole('button', { name: '结束事项' })).toBeTruthy();
    // Finished branches start folded.
    await user.click(await within(drawer).findByRole('button', { name: '全部展开' }));
    expect(within(drawer).getByText(/跨团队派单/)).toBeTruthy();
    expect(drawer.textContent).not.toContain('team-unknown-uuid');
    expect(drawer.querySelector('.tr .tr li')).toBeTruthy();
    expect(within(drawer).queryByRole('button', { name: '全部展开' })).toBeNull();

    // N1: click "纯结论" tag directly on list row -> fetches matterGet -> jumps to finalReply.messageId
    const conclRow = screen.getByText('纯结论一键跳转事项').closest('article') as HTMLElement;
    await user.click(within(conclRow).getByRole('button', { name: '纯结论' }));
    await waitFor(() => {
      expect(onOpenSession).toHaveBeenCalledWith('sess-cj', 'msg-cj-final');
    });
  });

  it('loads drawer details via matterGet with sequence guard against stale A->B responses, renders traceTimeline/processFiles/evidence, and jumps to finalReply & dispatch sessions', async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const listA = rec({ id: 'm-seq-a', title: '事项 A', status: 'in_progress', decisions: [], deliverables: [] });
    const listB = rec({ id: 'm-seq-b', title: '事项 B', status: 'completed' as MatterRecord['status'], section: 'completed_today', decisions: [], deliverables: [] });

    let resolveA!: (v: MatterRecord) => void;
    let resolveB!: (v: MatterRecord) => void;
    mock.matterList.mockResolvedValueOnce([listA, listB]);
    mock.matterGet.mockImplementation((id: string) => {
      if (id === 'm-seq-a') return new Promise<MatterRecord>((r) => { resolveA = r; });
      if (id === 'm-seq-b') return new Promise<MatterRecord>((r) => { resolveB = r; });
      return Promise.resolve(listB);
    });

    renderPage({ onOpenSession });
    await screen.findByText('事项 A');

    // Open A, then quickly switch to B before A resolves
    await user.click(screen.getByRole('button', { name: '事项 A' }));
    await user.click(screen.getByRole('button', { name: '事项 B' }));

    const detailB = {
      ...listB,
      conclusionOnly: false,
      hasConclusion: true,
      traceTimeline: {
        'req-b1': {
          parentSpanId: 'turn-1',
          targetTeamId: null,
          requestId: 'req-b1',
          targetSessionId: 'sess-dispatch-b',
          kind: 'dispatch',
          startedAtMs: NOW - 8 * MIN,
          endedAtMs: NOW - 4 * MIN,
          failed: false,
        },
      },
      finalReply: { messageId: 'msg-final-b', atMs: NOW - MIN, asksUserQuestion: false },
      artifacts: [
        {
          pathOrUrl: 'https://github.com/yizhidianlu/AgenTeam/pull/99',
          kind: 'pr',
          role: 'primary',
          evidence: 'merged',
          prState: 'merged',
          sha256: null,
          sizeBytes: null,
          locateOnly: false,
          version: 1,
          producedAtMs: NOW - 2 * MIN,
        },
      ],
      processFiles: [
        {
          pathOrUrl: 'C:/work/team1/build.log',
          kind: 'doc',
          role: 'process',
          evidence: 'attached',
          prState: 'unknown',
          sha256: null,
          sizeBytes: 120,
          locateOnly: false,
          version: 1,
          producedAtMs: NOW - 3 * MIN,
        },
      ],
    } as unknown as MatterRecord;

    const detailA = {
      ...listA,
      title: '事项 A 迟到详情',
    } as MatterRecord;

    await act(async () => { resolveB(detailB); });
    await act(async () => { resolveA(detailA); });

    const drawer = screen.getByRole('complementary');
    expect(within(drawer).getByText('事项 B')).toBeTruthy();
    expect(within(drawer).queryByText('事项 A 迟到详情')).toBeNull();
    expect(within(drawer).getByText('已合并')).toBeTruthy();

    // Jump to turn-started anchor, dispatch session & finalReply message
    await user.click(within(drawer).getByRole('button', { name: '展开 1 步' }));
    const viewButtons = within(drawer).getAllByRole('button', { name: '查看 ›' });
    expect(viewButtons).toHaveLength(3);
    await user.click(viewButtons[0]);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'msg-1');
    await user.click(viewButtons[1]);
    expect(onOpenSession).toHaveBeenCalledWith('sess-dispatch-b', undefined);
    await user.click(viewButtons[2]);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'msg-final-b');

    // Process files collapsed by default, expandable with action button
    expect(within(drawer).queryByText('build.log')).toBeNull();
    await user.click(within(drawer).getByRole('button', { name: /过程文件 1/ }));
    expect(within(drawer).getByText('build.log')).toBeTruthy();
  });

  it('surfaces a clear toast message when archiving fails due to a confirming decision and translates new V2 labels in en-US', async () => {
    const confirmingRec = rec({
      id: 'm-conf',
      title: '确认中事项',
      status: 'needs_me',
      decisions: [dec({ decisionId: 'd-conf', status: 'confirming' })],
    });
    mock.matterList.mockResolvedValue([confirmingRec]);
    mock.matterGet.mockResolvedValue(confirmingRec);

    renderPage();
    await screen.findByText('确认中事项');
    vi.useFakeTimers();
    const cardEl = screen.getByText('确认中事项').closest('.card') as HTMLElement;
    fireEvent.click(within(cardEl).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '移除' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5200);
    });
    expect(screen.getByRole('status')).toHaveTextContent('有待确认的答复正在处理，请稍后再试');
    vi.useRealTimers();

    // Check en-US translations for new V2 tags
    cleanup();
    await act(async () => { await i18n.changeLanguage('en-US'); });
    try {
      mock.matterList.mockResolvedValueOnce([
        {
          id: 'v2-en',
          revision: 1,
          createdAtMs: NOW - 10 * MIN,
          updatedAtMs: NOW - MIN,
          status: 'in_progress',
          section: 'in_progress',
          title: 'English V2 item',
          teamId: 'team-1',
          workspaceId: 'ws-1',
          ownerEmployeeId: 'emp-en-fallback',
          sourceAnchor: { sourceKind: 'chat', sessionId: 's', messageId: 'm', turnId: 't', quote: 'q', channelKind: 'desktop' },
          confidenceTier: 'confirmed',
          confirmingResult: true,
          steps: { total: 4, completed: 1 },
        } as unknown as MatterRecord,
      ]);
      renderPage();
      const row = (await screen.findByText('English V2 item')).closest('article') as HTMLElement;
      expect(row).toHaveTextContent('Confirming result');
      expect(row).toHaveTextContent('1/4');
      expect(row.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      await act(async () => { await i18n.changeLanguage('zh-CN'); });
    }
  });
});
