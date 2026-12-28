/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { MatterDecision, MatterDeliverable, MatterRecord, MatterSpan } from '../../../shared/types/matter';

const mock = vi.hoisted(() => ({
  matterList: vi.fn<() => Promise<MatterRecord[]>>(),
  matterGet: vi.fn(),
  openMatterDeliverable: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@/api/matterClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/matterClient')>(),
  matterStoreAvailable: () => true,
  matterList: mock.matterList,
  matterGet: mock.matterGet,
  openMatterDeliverable: mock.openMatterDeliverable,
  subscribeMatterChanged: () => () => {},
}));
vi.mock('./livePlans', () => ({ useLivePlans: () => [] }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [{ id: 'ws-1', agentId: 'team-1', name: '核心研发', displayName: '核心研发', path: 'C:/work/team1' }],
    config: {},
  }),
}));
vi.mock('@/hooks/useEmployees', () => ({
  useEmployees: () => [{ id: 'emp-1', name: '研发一号', teamAgentId: 'team-1' }],
}));

import ProjectManagementPage from './ProjectManagementPage';

// Local noon keeps "today / yesterday" grouping stable whatever time the suite runs.
const NOON = new Date(2026, 11, 28, 12, 0, 0).getTime();
const MIN = 60_000;
const DAY = 86_400_000;

function rec(overrides: Partial<MatterRecord> & { id: string }): MatterRecord {
  return {
    revision: 1,
    createdAtMs: NOON - 40 * MIN,
    updatedAtMs: NOON - 5 * MIN,
    status: 'in_progress',
    title: overrides.id,
    progressSummary: '',
    teamId: 'team-1',
    workspaceId: 'ws-1',
    ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [],
    initiativeId: null,
    requireHumanAcceptance: false,
    sourceAnchor: {
      sourceKind: 'chat', sessionId: `sess-${overrides.id}`, messageId: `msg-${overrides.id}`, turnId: 'turn-1',
      quote: '帮我处理这件事', channelKind: 'desktop',
    },
    lockedFields: [],
    acceptedAtMs: null,
    linkedWatcherTaskIds: [],
    confidenceTier: 'confirmed',
    expiresAtMs: null,
    undoHistory: [],
    decisions: [],
    deliverables: [],
    ...overrides,
  };
}

function dec(overrides: Partial<MatterDecision> = {}): MatterDecision {
  return {
    decisionId: 'd-1', kind: 'business_choice', prompt: '选哪个窗口？', options: ['周五晚', '周六早'],
    sourceSessionId: 'sess-wait', sourceGeneration: 1, sourceTurnId: 'turn-1', requestId: 'req-1',
    status: 'pending', claimedActionId: null, claimedRevision: null, answer: null, resolvedAtMs: null,
    ...overrides,
  };
}

function del(overrides: Partial<MatterDeliverable> & { id: string }): MatterDeliverable {
  return {
    kind: 'local_file', label: overrides.id, pathOrUrl: `C:/work/${overrides.id}`, required: true,
    version: 1, verificationStatus: 'attached', verifiedAtMs: null, verifiedSizeBytes: null,
    ...overrides,
  };
}

function span(requestId: string, parentSpanId: string, minutesAgo: number, overrides: Partial<MatterSpan> = {}): MatterSpan {
  return {
    requestId, parentSpanId, targetTeamId: null, targetSessionId: `sess-${requestId}`, kind: 'dispatch',
    startedAtMs: NOON - minutesAgo * MIN, endedAtMs: NOON - (minutesAgo - 1) * MIN, failed: false,
    ...overrides,
  };
}

const interrupted = () => rec({
  id: 'int', title: '迁移网关日志', status: 'needs_me', section: 'needs_me', hostBlocked: true,
  progressSummary: '网络断开', createdAtMs: NOON - 90 * MIN, updatedAtMs: NOON - 12 * MIN,
  steps: { completed: 1, total: 3 },
});
const running = () => rec({
  id: 'run', title: '重写详情抽屉', progressSummary: '正在对齐间距', updatedAtMs: NOON - MIN,
  steps: { completed: 2, total: 4 },
});
const waiting = () => rec({
  id: 'wait', title: '确定发布窗口', status: 'needs_me', section: 'needs_me', updatedAtMs: NOON - 8 * MIN,
  decisions: [dec()],
});

let records: MatterRecord[] = [];

function renderPage() {
  const onOpenSession = vi.fn();
  const utils = render(<ProjectManagementPage isActive onOpenSession={onOpenSession} onOpenWorkspace={vi.fn()} onNewChat={vi.fn()} />);
  return { ...utils, onOpenSession };
}
const cardOf = (title: string) => screen.getByRole('button', { name: title }).closest('article') as HTMLElement;
const drawer = () => screen.getByRole('complementary');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  await i18n.changeLanguage('zh-CN');
  vi.clearAllMocks();
  mock.matterList.mockImplementation(async () => records.map((r) => ({ ...r })));
  mock.matterGet.mockImplementation(async (id: string) => ({ ...records.find((r) => r.id === id)! }));
  mock.openMatterDeliverable.mockResolvedValue({ ok: true, action: 'revealed' });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('project management cards · matters', () => {
  it('shows every matter as a card in its section and hides empty sections', async () => {
    records = [
      waiting(), running(),
      rec({ id: 'done', title: '整理周报', status: 'delivered', section: 'completed_today' }),
      rec({ id: 'old', title: '旧调研', status: 'dormant', section: 'earlier', updatedAtMs: NOON - 2 * DAY }),
    ];
    const user = userEvent.setup();
    const { unmount } = renderPage();
    await screen.findByText('确定发布窗口');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['等我处理 1', '推进中 1', '今日完成 1']);
    expect(within(cardOf('确定发布窗口')).getByText('待选择')).toBeTruthy();
    expect(within(cardOf('重写详情抽屉')).getByText('正在对齐间距')).toBeTruthy();
    expect(cardOf('整理周报')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /^更早/ }));
    expect(within(cardOf('旧调研')).getByRole('button', { name: '继续' })).toBeTruthy();
    unmount();

    records = [running()];
    renderPage();
    await screen.findByText('重写详情抽屉');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^更早/ })).toBeNull();
  });

  it('labels waiting cards by decision kind', async () => {
    records = [
      waiting(),
      rec({ id: 'f', title: '导出失败', status: 'needs_me', section: 'needs_me', decisions: [dec({ decisionId: 'f', kind: 'external_action', options: [] })] }),
      rec({ id: 'p', title: '生产发布', status: 'needs_me', section: 'needs_me', decisions: [dec({ decisionId: 'p', kind: 'approval', options: [] })] }),
    ];
    renderPage();
    await screen.findByText('确定发布窗口');
    expect(within(cardOf('确定发布窗口')).getByText('待选择')).toBeTruthy();
    expect(within(cardOf('导出失败')).getByText('待确认')).toBeTruthy();
    expect(within(cardOf('生产发布')).getByText('待审批')).toBeTruthy();
  });

  it('puts the interrupted card first in 推进中 with stop time and a working 继续', async () => {
    records = [running(), interrupted()];
    const user = userEvent.setup();
    const { container, onOpenSession } = renderPage();
    await screen.findByText('迁移网关日志');
    const cards = [...container.querySelectorAll<HTMLElement>('section[data-sec="running"] article')];
    expect(cards.map((c) => c.dataset.matterId)).toEqual(['int', 'run']);
    expect(container.querySelector('section[data-sec="waiting"]')).toBeNull();
    const card = cards[0];
    expect(card.classList.contains('int')).toBe(true);
    expect(within(card).getByText('已中断')).toBeTruthy();
    expect(within(card).getByText('停了 12 分钟')).toBeTruthy();
    expect(within(card).getByText('网络断开')).toBeTruthy();
    await user.click(within(card).getByRole('button', { name: '继续' }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-int', 'msg-int');
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('draws segmented progress only when there are steps, never as a percentage', async () => {
    records = [running(), rec({ id: 'plain', title: '没有步骤的事项' })];
    renderPage();
    await screen.findByText('重写详情抽屉');
    const bar = within(cardOf('重写详情抽屉')).getByRole('img', { name: '已完成 2/4 步' });
    expect(bar.textContent).toBe('2/4');
    expect(bar.querySelectorAll('i')).toHaveLength(4);
    expect(bar.querySelectorAll('i.y')).toHaveLength(2);
    expect(within(cardOf('没有步骤的事项')).queryByRole('img', { name: /步/ })).toBeNull();
    expect(document.body.textContent).not.toContain('%');
  });

  it('opens the drawer from the card title but not from buttons inside the card', async () => {
    records = [waiting(), rec({
      id: 'done', title: '整理周报', status: 'delivered', section: 'completed_today',
      deliverables: [del({ id: 'week.md', label: '周报.md' })],
    })];
    const user = userEvent.setup();
    const { onOpenSession } = renderPage();
    await screen.findByText('确定发布窗口');
    await user.click(within(cardOf('确定发布窗口')).getByRole('button', { name: '去对话' }));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('complementary')).toBeNull();
    await user.click(within(cardOf('整理周报')).getByRole('button', { name: '周报.md' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    await user.keyboard('{Escape}');
    const title = screen.getByRole('button', { name: '确定发布窗口' });
    await user.click(title);
    expect(drawer().dataset.id).toBe('wait');
    expect(cardOf('确定发布窗口').classList.contains('on')).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(title);
  });
});

describe('project management cards · drawer', () => {
  it('opens failed and running branches, folds finished ones, and folds or expands everything', async () => {
    records = [rec({
      id: 'chain', title: '多级派单', hostBlocked: true, status: 'needs_me', section: 'needs_me', updatedAtMs: NOON - 2 * MIN,
      hasConclusion: false, awaitingMerge: false, artifactCount: 0,
      traceTimeline: [
        span('turn', '', 30, { kind: 'user_turn' }),
        span('okA', 'turn', 28), span('okA1', 'okA', 27),
        span('badB', 'turn', 20), span('badB1', 'badB', 19, { failed: true }),
      ],
    })];
    const user = userEvent.setup();
    const { onOpenSession } = renderPage();
    await user.click(await screen.findByRole('button', { name: '多级派单' }));
    const panel = within(drawer());
    const folds = () => panel.getAllByRole('button', { name: /^(收起|展开) \d+ 步$/ });
    // Root and the failed branch are open, the finished branch is folded.
    await waitFor(() => expect(folds().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'true']));
    const items = () => drawer().querySelectorAll('ol li').length;
    const before = items();
    await user.click(folds()[1]);
    expect(items()).toBe(before + 1);
    // Message-level jump still targets the span's own session.
    const nested = panel.getAllByRole('button', { name: '查看 ›' });
    await user.click(nested[nested.length - 3]);
    expect(onOpenSession).toHaveBeenLastCalledWith('sess-okA1', undefined);
    expect(drawer()).toBeTruthy();
    // The branch opened above is folded again, so there is something left to expand.
    await user.click(folds()[1]);
    await user.click(panel.getByRole('button', { name: '全部展开' }));
    expect(folds().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true']);
    await user.click(panel.getByRole('button', { name: '全部收起' }));
    expect(folds()).toHaveLength(1);
    expect(folds()[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('gives an interrupted matter 继续 and 结束事项 in the action bar', async () => {
    records = [interrupted()];
    const user = userEvent.setup();
    const { onOpenSession } = renderPage();
    await user.click(await screen.findByRole('button', { name: '迁移网关日志' }));
    const panel = within(drawer());
    expect(panel.getByText('已中断', { selector: '.chp' })).toBeTruthy();
    expect(panel.getByText('停了 12 分钟')).toBeTruthy();
    expect(panel.getByRole('button', { name: '回到对话' })).toBeTruthy();
    expect(panel.getByRole('button', { name: '结束事项' })).toBeTruthy();
    await user.click(panel.getByRole('button', { name: '继续' }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-int', 'msg-int');
  });

  it('gives a waiting matter chat and end actions next to its decision', async () => {
    records = [waiting()];
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: '确定发布窗口' }));
    const footer = drawer().querySelector('footer') as HTMLElement;
    expect(within(footer).getAllByRole('button').map((b) => b.textContent)).toEqual(['回到对话', '结束事项']);
    expect(within(drawer()).getByRole('button', { name: '周五晚' })).toBeTruthy();
  });
});

describe('project management cards · artifacts', () => {
  beforeEach(() => {
    records = [
      rec({
        id: 'a', title: '发版准备', status: 'delivered', section: 'completed_today', updatedAtMs: NOON - 30 * MIN,
        deliverables: [
          del({ id: 'pr', kind: 'pr', label: 'PR #12 修复', pathOrUrl: 'https://github.com/o/r/pull/12', verificationStatus: 'verified' }),
          del({ id: 'notes.md', label: '说明.md', version: 2 }),
        ],
      }),
      rec({
        id: 'b', title: '数据盘点', status: 'delivered', section: 'earlier', updatedAtMs: NOON - DAY,
        deliverables: [del({ id: 'data.xlsx', label: '数据.xlsx', verificationStatus: 'unavailable' })],
      }),
      rec({
        id: 'c', title: '首页预览', status: 'delivered', section: 'earlier', updatedAtMs: NOON - 5 * DAY,
        deliverables: [del({ id: 'home.html', label: '首页.html' })],
      }),
    ];
  });

  it('groups artifact cards by day and filters them by type', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('tab', { name: /成果 4/ }));
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['今天 2', '昨天 1', '更早 1']);
    await user.click(screen.getByRole('button', { name: '网页' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(cardOf('首页.html')).toBeTruthy();
  });

  it('shows evidence and only the actions each artifact supports', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('tab', { name: /成果 4/ }));
    const doc = within(cardOf('说明.md'));
    expect(doc.getByText('已附上')).toBeTruthy();
    expect(doc.getByText('文档 · v2')).toBeTruthy();
    expect(doc.getByRole('button', { name: '定位文件' })).toBeTruthy();
    const pr = within(screen.getByRole('button', { name: /修复/ }).closest('article') as HTMLElement);
    expect(pr.getByRole('button', { name: '打开' })).toBeTruthy();
    expect(pr.queryByRole('button', { name: '定位文件' })).toBeNull();
    const moved = within(cardOf('数据.xlsx'));
    expect(moved.getByText('文件已移动')).toBeTruthy();
    expect(moved.getByRole('button', { name: '重新定位' })).toBeTruthy();
    expect(moved.queryByRole('button', { name: '打开' })).toBeNull();
    await user.click(doc.getByRole('button', { name: '定位文件' }));
    await waitFor(() => expect(mock.openMatterDeliverable).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(doc.getByRole('button', { name: '发版准备' }));
    expect(drawer().dataset.id).toBe('a');
  });
});
