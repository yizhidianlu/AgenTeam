import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PeerReviewCardPayload, PeerReviewRun } from '../../../shared/types/peer-review';

import { i18n } from '@/i18n';
import { attempt, cardPayload, reviewRun, seat } from './peerReviewTestData';

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  globalFetch: vi.fn(),
  openFileTarget: vi.fn(),
}));

vi.mock('@/api/tauriClient', async (load) => ({
  ...(await load<typeof import('@/api/tauriClient')>()),
  globalSidecarFetch: mocks.globalFetch,
  ensureSessionSidecar: vi.fn(async () => undefined),
  releaseSessionSidecar: vi.fn(async () => undefined),
}));
vi.mock('@/context/TabContext', async (load) => {
  const api = {
    tabId: 't',
    agentDir: '/work',
    apiGet: vi.fn(),
    apiPost: mocks.apiPost,
  };
  const core = { sessionId: 'session-1', isColdReadOnlyPreview: false };
  return {
    ...(await load<typeof import('@/context/TabContext')>()),
    useTabApiOptional: () => api,
    useTabCoreStateOptional: () => core,
  };
});
vi.mock('@/context/FileActionContext', () => ({
  useFileAction: () => ({ openFileTarget: mocks.openFileTarget }),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: async () => '原稿内容',
}));
vi.mock('@/utils/appDataDir', () => ({
  getAgenteamDataDir: async () => '/data',
}));
vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
}));

import { PeerReviewDecisionCard } from './PeerReviewDecisionCard';
import { peerReviewRunStore } from './peerReviewRunStore';

let counter = 0;
/** Every test owns a fresh run id because the store is app-wide. */
function show(
  runPatch: Partial<PeerReviewRun> = {},
  payloadPatch: Partial<PeerReviewCardPayload> = {},
) {
  const runId = `run-${(counter += 1)}`;
  const payload = cardPayload({ runId, ...payloadPatch });
  const run = reviewRun({ runId, cardPayload: payload, ...runPatch });
  let served = run;
  mocks.globalFetch.mockImplementation(
    async () => new Response(JSON.stringify({ ok: true, run: served })),
  );
  peerReviewRunStore.publish(run);
  render(<PeerReviewDecisionCard payload={payload} />);
  return {
    run,
    serve: (next: PeerReviewRun) => {
      served = next;
    },
  };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));

function decided(consumed: boolean): Partial<PeerReviewRun> {
  return {
    phase: 'decided',
    decisionState: {
      status: 'decided',
      consumed,
      selections: { D1: '1A（文件存储）' },
      customNote: '先小范围',
      submissionId: 'old',
    },
  };
}

describe('PeerReviewDecisionCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
  });

  it('compares the disputed stances and submits the picked option with its name', async () => {
    const { run } = show();
    expect(screen.getByText('存储方案')).toBeInTheDocument();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    fireEvent.click(button('理由'));
    expect(screen.getByText('迁移成本低')).toBeInTheDocument();
    expect(screen.getByText('查询更快')).toBeInTheDocument();
    expect(screen.getAllByText('推荐')).toHaveLength(1);
    expect(button('确认拍板')).toBeDisabled();

    mocks.apiPost.mockResolvedValue({
      ok: true,
      run: { ...run, ...decided(true), revision: 8 },
    });
    pick('1B 数据库');
    fireEvent.change(screen.getByPlaceholderText('备注'), {
      target: { value: '注意迁移' },
    });
    fireEvent.click(button('确认拍板'));

    await screen.findByText('已拍板');
    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    expect(mocks.apiPost).toHaveBeenCalledWith(`/api/peer-review/runs/${run.runId}/decide`, {
      expectedRevision: 7,
      submissionId: expect.any(String),
      action: 'confirm',
      selections: { D1: '1B（数据库）' },
      customNote: '注意迁移',
    });
  });

  it('claims a unanimous vote only for a full panel', () => {
    show(
      {},
      {
        consensusTier: 'unanimous',
        dimensions: [],
        structuredData: {
          consensusPoints: ['保留单一权威'],
          disagreements: [],
        },
      },
    );
    expect(screen.getByText('2 席共识')).toBeInTheDocument();
    expect(button('确认拍板')).toBeEnabled();
  });

  it('labels a reduced panel, its absent seat and a blind suspect, never as unanimous', () => {
    show(
      {
        seats: [
          seat('gpt', 'GPT 顾问', { r1: attempt({ blindSuspect: true }) }),
          seat('gemini', 'Gemini 顾问'),
        ],
      },
      {
        consensusTier: 'reduced_panel',
        participatingSeats: ['gpt'],
        absentSeats: ['gemini'],
      },
    );
    fireEvent.click(button('细节'));
    expect(screen.getByText('独立初审（未提供他席内容 · 已工具审计）')).toBeInTheDocument();
    expect(screen.getByText('缺席：Gemini 顾问 · 该席位执行失败')).toBeInTheDocument();
    expect(screen.getByText('GPT 顾问 疑似接触他席内容，独立性存疑')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('全票');
  });

  it('never recommends an option when the vote is tied', () => {
    const base = cardPayload();
    show(
      {},
      {
        dimensions: [{ ...base.dimensions[0], tied: true, recommendedChoice: 'A' }],
      },
    );
    expect(screen.getByText('平票')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('推荐');
  });

  it('keeps the full report and the drafts when structured output is unavailable', async () => {
    const { run } = show({}, { markdownFallback: true, structuredData: null, dimensions: [] });
    expect(screen.getByText('综合结论正文')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '原稿' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(button(/GPT 顾问 · 第 1 轮/));
    expect(await screen.findByText('原稿内容')).toBeVisible();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(button(/GPT 顾问 · 第 1 轮/));
    fireEvent.click(button('打开文件'));
    await waitFor(() =>
      expect(mocks.openFileTarget).toHaveBeenCalledWith({
        scope: 'local',
        path: '/data/peer-reviews/artifacts/fixture/r1-gpt-a1.md',
      }),
    );
    expect(document.body.textContent).not.toContain(run.runId);
    expect(button('确认拍板')).toBeEnabled();
  });

  it('can be withdrawn before the host consumes the decision', async () => {
    const { run } = show(decided(false));
    expect(screen.queryByRole('button', { name: '修改' })).toBeNull();
    expect(screen.getByText('先小范围')).toBeInTheDocument();
    mocks.apiPost.mockResolvedValue({
      ok: true,
      run: {
        ...reviewRun(),
        runId: run.runId,
        cardPayload: run.cardPayload,
        revision: 8,
      },
    });
    fireEvent.click(button('撤回'));
    expect(await screen.findByRole('button', { name: '确认拍板' })).toBeInTheDocument();
    expect(mocks.apiPost.mock.calls[0][1]).toMatchObject({
      action: 'revoke_before_consumption',
      selections: {},
    });
  });

  it('is locked after consumption and only accepts an amendment', async () => {
    const { run } = show(decided(true));
    expect(screen.queryByRole('button', { name: '撤回' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(button('修改'));
    expect(screen.getByRole('radio', { name: '1A 文件存储' })).toBeChecked();
    pick('1B 数据库');
    mocks.apiPost.mockResolvedValue({ ok: true, run: { ...run, revision: 8 } });
    fireEvent.click(button('确认修改'));
    await screen.findByText('已拍板');
    expect(mocks.apiPost.mock.calls[0][1]).toMatchObject({
      action: 'amend_after_consumption',
      selections: { D1: '1B（数据库）' },
      expectedRevision: 7,
    });
  });

  it('reloads the run after a revision conflict and asks for a new choice', async () => {
    const { run, serve } = show();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '待清空' } });
    serve({ ...run, revision: 9, updatedAtMs: 9 });
    mocks.apiPost.mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409 }));
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    expect(await screen.findByText('评审状态已更新，请重新选择')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '1A 文件存储' })).not.toBeChecked();
    expect(screen.getByRole('textbox')).toHaveValue('');

    mocks.apiPost.mockResolvedValue({
      ok: true,
      run: { ...run, ...decided(true), revision: 10 },
    });
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    await screen.findByText('已拍板');
    expect(mocks.apiPost.mock.calls[1][1]).toMatchObject({
      expectedRevision: 9,
    });
  });

  it('shows error before message and reuses the submission id for an unchanged retry', async () => {
    const { run } = show();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '保留' },
    });
    mocks.apiPost.mockRejectedValueOnce({
      error: '主会话不可用',
      message: 'generic',
    });
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    expect(button('提交中')).toBeDisabled();
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.getAllByRole('radio')[0]).toBeDisabled();
    expect(await screen.findByRole('alert')).toHaveTextContent('主会话不可用');
    mocks.apiPost.mockResolvedValue({
      ok: true,
      run: { ...run, ...decided(true), revision: 8 },
    });
    expect(screen.getByRole('textbox')).toHaveValue('保留');
    expect(screen.getAllByRole('radio')[0]).toBeChecked();
    await act(async () => {
      fireEvent.click(button('确认拍板'));
    });
    const [first, second] = mocks.apiPost.mock.calls.map((call) => call[1].submissionId);
    expect(second).toBe(first);
  });

  it('offers no action once the run was cancelled', () => {
    show({ phase: 'cancelled' });
    expect(screen.getByText('存储方案')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认拍板' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('uses the source and sanitized summary lead without inventing risks', () => {
    show({}, { summaryMarkdown: '**先试用**。再推广。' });
    expect(screen.getByText('多模型评审')).toBeVisible();
    expect(screen.getByText('先试用')).toBeVisible();
    fireEvent.click(button('细节'));
    expect(screen.queryByRole('tab', { name: '风险' })).toBeNull();
  });
  it('reads host extras and prefers explicit headline', () => {
    show(
      {},
      {
        source: 'delegated_team',
        headline: '直接结论',
        structuredData: {
          headline: '次选',
          risks: [
            { kind: 'risk', text: '延期' },
            { kind: 'unverified', text: '成本' },
          ],
        },
      },
    );
    expect(screen.getByText('顾问团队评审')).toBeVisible();
    expect(screen.getByText('直接结论')).toBeVisible();
    fireEvent.click(button('细节'));
    fireEvent.click(screen.getByRole('tab', { name: '风险' }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('风险延期未核实成本');
  });
  it('expands tied rows, adopts only recommendations and keeps fixed vote slots', () => {
    const dimensions = [1, 2, 3, 4].map((n) => ({
      ...cardPayload().dimensions[0],
      dimensionId: 'D' + n,
      tied: n === 4,
    }));
    show({}, { dimensions });
    expect(screen.getByText('4 项待拍板')).toBeVisible();
    expect(screen.getAllByRole('radio')).toHaveLength(5);
    const slots = document.querySelectorAll('.slots')[0];
    expect(slots.children).toHaveLength(2);
    expect(slots.children[0]).not.toBeEmptyDOMElement();
    expect(slots.children[1]).toBeEmptyDOMElement();
    fireEvent.click(button(/展开 存储方案/));
    expect(screen.getAllByRole('radio')).toHaveLength(6);
    fireEvent.click(button('采纳推荐'));
    expect(screen.getByText('还差 1 项')).toBeVisible();
    expect(mocks.apiPost).not.toHaveBeenCalled();
    pick('4B');
    expect(screen.getByText('已选齐')).toBeVisible();
  });
  it('keeps reduced unanimity selectable and excludes missing voters', () => {
    show(
      {},
      {
        absentSeats: ['other'],
        consensusTier: 'reduced_panel',
        dimensions: [{ ...cardPayload().dimensions[0], unanimous: true }],
      },
    );
    expect(screen.getByText('缺席 1 席 · 1 项待拍板')).toBeVisible();
    expect(document.querySelector('.slots')?.children).toHaveLength(2);
    fireEvent.click(button('细节'));
    expect(screen.getByRole('tab', { name: '2 席一致' })).toBeVisible();
    expect(document.body.textContent).not.toContain('共识');
  });
  it.each(['single_fallback', 'no_valid_seats'] as const)(
    'suppresses recommendations for %s',
    (consensusTier) => {
      show(
        {},
        {
          consensusTier,
          participatingSeats: consensusTier === 'single_fallback' ? ['gpt'] : [],
        },
      );
      expect(screen.getByText('未形成结论')).toBeVisible();
      expect(document.body.textContent).not.toContain('推荐');
    },
  );
  it('restores original values after cancelling an amendment', () => {
    show(decided(true));
    fireEvent.click(button('修改'));
    pick('1B 数据库');
    fireEvent.click(button('取消'));
    fireEvent.click(button('修改'));
    expect(screen.getAllByRole('radio')[0]).toBeChecked();
    expect(screen.getByRole('textbox')).toHaveValue('先小范围');
  });

  it('uses only the last valid vote per seat and dimension', () => {
    const run = reviewRun();
    run.seats[0].ballots.push({ ...run.seats[0].ballots[0], choice: 'B', rationale: '更新意见' });
    show(
      { seats: run.seats },
      { structuredData: { ...cardPayload().structuredData, headline: '新结论' } },
    );
    expect(screen.getByText('新结论')).toBeVisible();
    expect(document.querySelector('.slots')?.children[0]).toBeEmptyDOMElement();
    fireEvent.click(button('理由'));
    expect(screen.getByText('更新意见')).toBeVisible();
    expect(screen.queryByText('迁移成本低')).toBeNull();
  });
  it('moves between compact choices by keyboard and retains the chosen summary', () => {
    show(
      {},
      {
        dimensions: [1, 2, 3, 4].map((n) => ({
          ...cardPayload().dimensions[0],
          dimensionId: 'D' + n,
        })),
      },
    );
    fireEvent.keyDown(screen.getAllByRole('radio')[0], { key: 'ArrowDown' });
    expect(screen.getAllByRole('radio')[1]).toBeChecked();
    fireEvent.click(button('收起 存储方案'));
    expect(screen.getAllByRole('radio')[0]).toHaveAccessibleName('1B 数据库');
    expect(screen.getAllByRole('radio')[0]).toBeChecked();
  });
  it('scrolls the internal reasons pane to the requested dimension', async () => {
    const run = reviewRun();
    run.seats[0].ballots.push({ ...run.seats[0].ballots[0], dimensionId: 'D2' });
    show(
      { seats: run.seats },
      {
        dimensions: ['D1', 'D2'].map((dimensionId) => ({
          ...cardPayload().dimensions[0],
          dimensionId,
        })),
      },
    );
    fireEvent.click(button('细节'));
    const panel = screen.getByRole('tabpanel');
    expect(panel.parentElement).toHaveClass('panel');
    Object.defineProperty(panel.children[1], 'offsetTop', { value: 120 });
    fireEvent.click(screen.getAllByRole('button', { name: '理由' })[1]);
    await waitFor(() => expect(panel.scrollTop).toBe(108));
  });

  it.each([
    ['cancelled', 'host_restarted', '应用重启，评审已中断'],
    ['inactivity_timeout', undefined, '长时间无响应，已超时'],
    ['inbox_deliver_http_503', undefined, '本地通信中断，派发未确认'],
    ['communication', undefined, '本地通信中断，派发未确认'],
    ['host_restarted', 'unknown_code', '该席位执行失败'],
    [undefined, undefined, '该席位执行失败'],
  ] as const)('localizes absent seat errors for %s / %s', (first, second, reason) => {
    const diagnostic = 'Host restarted while peer-review seat was in flight';
    const body = 'HTTP 503 private response';
    show(
      {
        seats: [
          ...reviewRun().seats,
          seat('other', '第三席', {
            r1: attempt({ status: 'failed', errorCode: first, errorMessage: diagnostic }),
            r2: second
              ? attempt({ status: 'failed', errorCode: second, errorMessage: body })
              : undefined,
          }),
        ],
      },
      { absentSeats: ['other'], consensusTier: 'reduced_panel' },
    );
    const card = screen.getByTestId('peer-review-decision-card');
    expect(card.textContent).not.toContain(diagnostic);
    expect(card.textContent).not.toContain(body);
    expect(card).toHaveTextContent('缺席：第三席 · ' + reason);
  });

  it.each([
    ['zh-CN', '缺席 1 席 · 2 项待拍板', '缺席 1 席 · 1 项待拍板', '缺席 1 席', '该席位执行失败'],
    [
      'en-US',
      'Absent · 1 · 2 to decide',
      'Absent · 1 · 1 to decide',
      'Absent · 1',
      'This seat failed',
    ],
  ])(
    'tracks remaining decisions independently for absent seats in %s',
    async (locale, initial, partial, complete, reason) => {
      await i18n.changeLanguage(locale);
      try {
        show(
          {},
          {
            absentSeats: ['other'],
            consensusTier: 'reduced_panel',
            dimensions: ['D1', 'D2'].map((dimensionId) => ({
              ...cardPayload().dimensions[0],
              dimensionId,
            })),
          },
        );
        const status = screen.getByRole('status');
        expect.soft(status.textContent).toBe(initial);
        pick('1A 文件存储');
        expect.soft(status.textContent).toBe(partial);
        pick('2B');
        expect.soft(status.textContent).toBe(complete);
        expect(document.body).toHaveTextContent(reason);
      } finally {
        await act(async () => {
          await i18n.changeLanguage('zh-CN');
        });
      }
    },
  );

  it('uses structured extras when top-level values are invalid', () => {
    show(
      {},
      {
        headline: '   ',
        risks: 'invalid' as unknown as PeerReviewCardPayload['risks'],
        structuredData: { headline: '宿主结论', risks: [{ kind: 'risk', text: '宿主风险' }] },
      },
    );
    expect.soft(screen.queryByText('宿主结论')).toBeInTheDocument();
    fireEvent.click(button('细节'));
    fireEvent.click(screen.getByRole('tab', { name: '风险' }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('宿主风险');
  });
  it('keeps card actions from submitting an enclosing form', () => {
    show();
    fireEvent.click(button('细节'));
    for (const action of document.querySelectorAll('button')) expect(action.type).toBe('button');
  });
});
