import { i18n } from '@/i18n';
import { resolveLiteratureEffectiveEnabled, useLiteratureEnabled } from './literatureEnabled';
import type { AgentPluginOverrides } from '../../../shared/unifiedPlugin';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LiteratureHost, LiteratureCards, LiteraturePane, LiteraturePill, useLiterature } from './LiteratureHost';
import { DirectoryPanelTabs } from '@/components/directory-panel/DirectoryPanelTabs';
import * as api from '@/api/literatureV2';
import * as v3Api from '@/api/literatureV3';
import * as configApi from '@/api/literatureConfig';
import type { Message } from '@/types/chat';

const services = vi.hoisted(() => ({
  unified: vi.fn(),
  readPreview: vi.fn(async () => ({ content: 'Body from disk' })),
  downloadFileBytes: vi.fn(async () => new ArrayBuffer(42)),
  readFileAsBlobUrl: vi.fn(async () => ({ blobUrl: 'blob:unsupported', revoke: vi.fn() })),
  invoke: vi.fn(async () => ({})),
  openExternal: vi.fn(async (_url: string) => {}),
}));
vi.mock('@/api/unifiedPlugins', () => ({ fetchUnifiedPlugins: services.unified }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => services }));
vi.mock('@/utils/openExternal', () => ({
  openExternal: (url: string) => services.openExternal(url),
}));
vi.mock('@/components/richdoc/PdfViewer', () => ({
  default: ({ bytes }: { bytes: ArrayBuffer }) => <div>PDF bytes {bytes.byteLength}</div>,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: services.invoke }));
vi.mock('@/api/literatureConfig', () => ({
  fetchLiteratureConfig: vi.fn(async () => ({
    success: true,
    config: {
      defaultDiscipline: 'all',
      institution: {
        schoolId: 'pku',
        schoolName: '北京大学',
        webvpnUrl: 'https://webvpn.pku.edu.cn',
        sessionPersistence: 'shared',
      },
    },
    configPath: '/tmp/config.json',
    browserSessionReady: false,
  })),
}));
vi.mock('@/api/literatureV3', () => ({
  openInstitutionLogin: vi.fn(async () => ({ success: true, schoolId: 'pku', engine: 'system_chrome' })),
  openInstitutionExternal: vi.fn(async (url: string) => ({ success: true, url, opened: false })),
  claimLiteratureJobFile: vi.fn(async () => ({ success: true, status: 200 })),
  resumeLiteratureJob: vi.fn(async () => ({ success: true })),
  fetchZoteroStatus: vi.fn(async () => ({
    success: true,
    running: true,
    connectorAvailable: true,
    localApiEnabled: true,
    version: '7.0.10',
  })),
  saveLiteratureToZotero: vi.fn(async () => ({ success: true, ok: true, savedCount: 2, status: 201 })),
  prepareLiteratureKb: vi.fn(async () => ({
    success: true,
    items: [{ bibKey: 'ok1', title: 'P1', filePath: 'C:/project/papers/ok1.pdf', alreadyIngested: false }],
    skipped: [{ bibKey: 'abs1', reason: 'abstractOnly' }],
  })),
}));
vi.mock('@/api/literatureV2', () => ({
  skipLiteratureJobLogin: vi.fn(async () => ({ success: true })),
  resumeLiteratureJobLogin: vi.fn(async () => ({ success: true })),
  resolveLiteratureDisambiguation: vi.fn(async () => ({ success: true })),
  confirmLiteratureJob: vi.fn(async () => ({ success: true })),
  fetchLiteratureLedger: vi.fn(async () => ({
    success: true,
    index: { entries: [] },
  })),
  fetchLiteratureJobs: vi.fn(async () => ({ success: true, jobs: [] })),
  createLiteratureJob: vi.fn(async () => ({ success: true })),
}));
const props = {
  workspace: 'C:/project',
  session: 's',
  enabled: true,
  refresh: 0,
  messages: [] as Message[],
  expand: vi.fn(),
  jump: vi.fn(),
  open: vi.fn(),
};
it.each([
  ['zh-CN', ['工作区', '团队看板']],
  ['en-US', ['Workspace', 'Team Board']],
] as const)('keeps two fixed tabs in %s with or without literature', async (locale, labels) => {
  await i18n.changeLanguage(locale);
  const ui = (enabled: boolean) => (
    <LiteratureHost {...props} enabled={enabled}>
      <DirectoryPanelTabs value="workspace" onChange={vi.fn()} />
    </LiteratureHost>
  );
  const tabs = () => screen.getAllByRole('tab').map(tab => tab.textContent);
  const view = render(ui(false));
  try {
    expect(tabs()).toEqual(labels);
    view.rerender(ui(true));
    expect(tabs()).toEqual(labels);
  } finally {
    view.unmount();
    await i18n.changeLanguage('zh-CN');
  }
});

function RequestedPane() {
  return useLiterature()?.view ? <LiteraturePane /> : null;
}

it('opens the empty library from a completed batch', async () => {
  vi.mocked(api.fetchLiteratureJobs).mockResolvedValueOnce({
    success: true,
    jobs: [{ job: {
      jobId: 'batch', workspaceDir: props.workspace, sessionId: 's', status: 'completed',
      items: [{ itemId: 'i', status: 'completed', rawQuery: 'Study' }],
    } }],
  } as unknown as api.LiteratureJobsListResponse);
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
      <RequestedPane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-open-library-btn'));
  expect(props.expand).toHaveBeenCalled();
  expect(await screen.findByTestId('literature-library-panel')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回工作区' }));
  expect(screen.queryByTestId('literature-library-panel')).toBeNull();
});

it('creates search job from compact skill output', async () => {
  const messages = [
    {
      content: [
        {
          type: 'tool_use',
          tool: {
            id: 't',
            parsedInput: { command: 'node literature.mjs search topic --json' },
            result: JSON.stringify({
              query: 'topic',
              items: [{ t: 'Paper', ids: { doi: '10.1/test' }, oa: true }],
            }),
          },
        },
      ],
    },
  ] as unknown as Message[];
  render(
    <LiteratureHost {...props} messages={messages}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-topic-download-btn'));
  await waitFor(() =>
    expect(api.createLiteratureJob).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's',
        items: [expect.objectContaining({ doi: '10.1/test' })],
      }),
    ),
  );
});
it('only floats for an offscreen pending card', async () => {
  let observe!: (visible: boolean) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: (v: unknown[]) => void) {
        observe = (v) => cb([{ isIntersecting: v }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(api.fetchLiteratureJobs).mockResolvedValueOnce({
    success: true,
    jobs: [
      {
        job: {
          jobId: 'j',
          workspaceDir: props.workspace,
          sessionId: 's',
          status: 'waiting_user',
          items: [{ itemId: '1', status: 'login_needed', rawQuery: 'A' }],
        },
      },
    ],
  } as unknown as api.LiteratureJobsListResponse);
  render(
    <LiteratureHost {...props}>
      <LiteraturePill />
      <LiteratureCards />
    </LiteratureHost>,
  );
  await waitFor(() => expect(observe).toBeDefined());
  observe(false);
  expect(await screen.findByTestId('literature-floating-pill')).toBeTruthy();
  observe(true);
  await waitFor(() => expect(screen.queryByTestId('literature-floating-pill')).toBeNull());
  vi.unstubAllGlobals();
});

it('opens only a successful fetch matched to the active workspace ledger', async () => {
  const entry = {
    bibKey: 'paper',
    title: 'Study',
    authors: ['Author'],
    localPdfPath: '',
    localMdPath: '',
    doi: '10.1/test',
  };
  vi.mocked(api.fetchLiteratureLedger).mockResolvedValueOnce({
    success: true,
    index: { entries: [entry] },
  } as unknown as api.LiteratureLedgerResponse);
  const messages = [
    {
      content: [
        {
          type: 'tool_use',
          tool: {
            id: 'f',
            parsedInput: {
              command: 'node literature.mjs fetch 10.1/test --json',
            },
            result: JSON.stringify({ status: 'cached', bibKey: 'paper' }),
          },
        },
      ],
    },
  ] as unknown as Message[];
  render(
    <LiteratureHost {...props} enabled={false} messages={messages}>
      <LiteratureCards />
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-single-paper-row'));
  expect(await screen.findByTestId('literature-paper-reader')).toBeTruthy();
});
it('opens a structured citation in the trace pane', async () => {
  const citation = {
    id: 'x',
    paperId: 'p',
    label: '1',
    paperTitle: 'Study',
    authorsAndJournal: 'Author',
    location: 'p1',
    highlightQuote: 'Original passage',
  };
  const messages = [
    {
      role: 'assistant',
      content: JSON.stringify({
        title: 'Review',
        sections: [
          {
            heading: 'Findings',
            segments: [{ type: 'citation', citationId: 'x' }],
          },
        ],
        citations: { x: citation },
      }),
    },
  ] as Message[];
  render(
    <LiteratureHost {...props} messages={messages}>
      <LiteratureCards />
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-cite-ref-x'));
  expect((await screen.findByTestId('literature-trace-highlight')).textContent).toContain(
    'Original passage',
  );
});

function jobs(...overrides: Record<string, unknown>[]) {
  vi.mocked(api.fetchLiteratureJobs).mockResolvedValue({
    success: true,
    jobs: overrides.map((o) => ({
      job: {
        jobId: 'j',
        workspaceDir: props.workspace,
        sessionId: 's',
        kind: 'batch',
        status: 'waiting_user',
        items: [
          {
            itemId: '1',
            status: 'login_needed',
            rawQuery: 'A',
            landingUrl: 'https://publisher.example/p',
          },
        ],
        ...o,
      },
    })),
  } as unknown as api.LiteratureJobsListResponse);
}
it('loads PDF-only papers through the canvas viewer without framing blob URLs', async () => {
  const entry = {
    bibKey: 'p',
    title: 'Study',
    authors: [],
    localPdfPath: 'C:/project/papers/p.pdf',
  };
  vi.mocked(api.fetchLiteratureLedger).mockResolvedValueOnce({
    success: true,
    index: { entries: [entry] },
  } as unknown as api.LiteratureLedgerResponse);
  const { container } = render(
    <LiteratureHost {...props}>
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-library-row-p'));
  expect(await screen.findByText('PDF bytes 42')).toBeTruthy();
  expect(services.downloadFileBytes).toHaveBeenCalledWith({ path: 'papers/p.pdf' });
  expect(container.querySelector('iframe')).toBeNull();
});
it('skips and rechecks via distinct routes and opens v3 institution login with school config (never article URL)', async () => {
  vi.mocked(v3Api.openInstitutionLogin).mockClear();
  jobs({});
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('登录学校'));
  await waitFor(() =>
    expect(v3Api.openInstitutionLogin).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolId: 'pku',
        persistence: 'shared',
        loginUrl: 'https://webvpn.pku.edu.cn',
      }),
    ),
  );
  expect(services.invoke).not.toHaveBeenCalledWith(
    'cmd_literature_open_login_window',
    expect.anything(),
  );
  for (const label of ['跳过这 1 篇', '重新检查']) {
    fireEvent.click(screen.getByRole('button', { name: '更多选项' }));
    fireEvent.click(screen.getByText(label));
    if (label === '重新检查')
      await waitFor(() =>
        expect(api.resumeLiteratureJobLogin).toHaveBeenCalledWith('j', {
          includeRateLimited: false,
        }),
      );
    else await waitFor(() => expect(api.skipLiteratureJobLogin).toHaveBeenCalledWith('j'));
  }
});
it('routes disambiguation and excludes other workspaces', async () => {
  const amb = {
    items: [
      {
        itemId: 'a',
        rawQuery: 'A',
        status: 'disambiguation_needed',
        candidates: [{ id: 'c', title: 'Candidate', authors: [] }],
      },
    ],
  };
  jobs(amb, { ...amb, jobId: 'x', workspaceDir: 'D:/private' });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('点选确认'));
  fireEvent.click(screen.getByText('都不是'));
  await waitFor(() =>
    expect(api.resolveLiteratureDisambiguation).toHaveBeenCalledWith('j', 'a', 'none'),
  );
});
it('shows a CLI subdirectory job and excludes a different root', async () => {
  jobs({sessionId:undefined, workspaceRoot:props.workspace, workspaceDir:props.workspace+'/sub'},
    {jobId:'other',sessionId:undefined, workspaceRoot:'D:/private'});
  render(<LiteratureHost {...props}><LiteratureCards /></LiteratureHost>);
  expect(await screen.findAllByTestId('literature-batch-card')).toHaveLength(1);
});
it('shows only a jump for a waiting job from another session', async () => {
  jobs({ sessionId: 'another' });
  render(
    <LiteratureHost {...props}>
      <LiteraturePill />
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-floating-pill'));
  expect(props.jump).toHaveBeenCalledWith('another');
  expect(screen.queryByTestId('literature-batch-card')).toBeNull();
});
it('confirms existing selections without defaulting to school login', async () => {
  jobs({
    requiresConfirmation: true,
    items: [
      { itemId: 'open', pmcid: 'PMC1', status: 'queued', rawQuery: 'Open' },
      { itemId: 'school', status: 'queued', rawQuery: 'Other' },
    ],
  });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-topic-download-btn'));
  await waitFor(() => expect(api.confirmLiteratureJob).toHaveBeenCalledWith('j', ['open']));
});

it('retries a failed item with its source identifiers in the same session', async () => {
  jobs({
    status: 'completed',
    items: [
      {
        itemId: 'a',
        rawQuery: 'Query',
        doi: '10.1/failed',
        status: 'failed',
        failureCode: 'network_offline',
      },
    ],
  });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('重试'));
  await waitFor(() =>
    expect(api.createLiteratureJob).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's',
        workspaceDir: props.workspace,
        kind: 'single',
        items: [expect.objectContaining({ doi: '10.1/failed' })],
      }),
    ),
  );
});
it('recovers after a failed list request and ignores a different workspace', async () => {
  vi.mocked(api.fetchLiteratureLedger).mockRejectedValueOnce(new Error('offline'));
  render(
    <LiteratureHost {...props}>
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(
    await screen.findByText(/加载或操作失败|literatureHost.retry|Literature request failed/),
  );
  await waitFor(() =>
    expect(
      screen.queryByText(/加载或操作失败|literatureHost.retry|Literature request failed/),
    ).toBeNull(),
  );
});
it('only starts collecting after explicit consent and stops on return', async () => {
  jobs({});
  services.invoke.mockImplementation(async (...args: unknown[]) =>
    args[0] === 'cmd_literature_claim_poll_once' ? [{fileName: 'Trial.pdf'}] : {});
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: (_name: string, _options: unknown, run: (lock: object) => Promise<void>) => run({}),
  } });
  render(<LiteratureHost {...props}><LiteratureCards /></LiteratureHost>);
  fireEvent.click(await screen.findByText('用我的浏览器打开'));
  expect(await screen.findByText('允许')).toBeVisible();
  expect(services.invoke).not.toHaveBeenCalledWith('cmd_literature_claim_start_wait', expect.anything());
  fireEvent.click(screen.getByText('我自己拖进来'));
  expect(screen.queryByText(/已自动认领/)).toBeNull();
  expect(services.invoke).not.toHaveBeenCalledWith('cmd_literature_claim_start_wait', expect.anything());
  fireEvent.click(screen.getByText('返回登录选项'));
  fireEvent.click(screen.getByText('用我的浏览器打开'));
  fireEvent.click(await screen.findByText('允许'));
  await waitFor(() => expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_start_wait', { targetDir: 'C:/project/papers' }));
  expect(await screen.findByText(/Trial.pdf/, {}, {timeout: 4000})).toHaveTextContent('已复制');
  expect(screen.getByTestId('literature-downloads-watching')).toHaveTextContent('已自动认领 1 / 1 篇');
  fireEvent.click(screen.getByText('返回登录选项'));
  await waitFor(() => expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_stop_wait'));
  expect(services.openExternal).toHaveBeenCalledWith('https://publisher.example/p');
  expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_set_consent', {consented: false});
  services.invoke.mockResolvedValue({});
  open.mockRestore();
  Reflect.deleteProperty(navigator, 'locks');
});

it('P1-5: blocks openExternal when open-external returns 400 validation failure, and falls back only when success:true & opened:false', async () => {
  services.openExternal.mockClear();
  vi.mocked(v3Api.openInstitutionExternal)
    .mockResolvedValueOnce({ success: false, status: 400, error: 'Blocked private IP' })
    .mockResolvedValueOnce({ success: true, url: 'https://cnki.example/1', opened: false });

  jobs({
    status: 'completed',
    items: [
      {
        itemId: 'cf1',
        rawQuery: 'q',
        title: 'Challenge Paper',
        status: 'failed',
        accessState: 'CHALLENGE_REQUIRED',
        landingUrl: 'http://127.0.0.1/internal',
      },
    ],
  });

  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );

  const btn = await screen.findByRole('button', { name: '用系统浏览器打开' });
  fireEvent.click(btn);
  await waitFor(() => {
    expect(screen.getByTestId('literature-action-notice')).toHaveTextContent('Blocked private IP');
  });
  expect(services.openExternal).not.toHaveBeenCalled();

  fireEvent.click(btn);
  await waitFor(() => {
    expect(services.openExternal).toHaveBeenCalledWith('https://cnki.example/1');
  });
});

it('P1-3, P1-4, P2-4, P2-5: wires RATE_LIMITED resume (includeRateLimited:true), KB execute:false feedback, Zotero push feedback, and retryMissing filtering', async () => {
  vi.mocked(v3Api.resumeLiteratureJob).mockClear();
  vi.mocked(v3Api.prepareLiteratureKb).mockClear();
  vi.mocked(v3Api.saveLiteratureToZotero).mockClear();
  vi.mocked(api.createLiteratureJob).mockClear();
  vi.mocked(configApi.fetchLiteratureConfig).mockResolvedValueOnce({
    success: true,
    config: { defaultDiscipline: 'all' },
    configPath: '/tmp/config.json',
    browserSessionReady: false,
  });

  const entry = {
    bibKey: 'ok1',
    title: 'Ok Paper',
    authors: ['A'],
    doi: '10.1/ok',
    localPdfPath: 'C:/project/papers/ok1.pdf',
    localMdPath: '',
  };
  vi.mocked(api.fetchLiteratureLedger).mockResolvedValue({
    success: true,
    index: { entries: [entry] },
  } as unknown as api.LiteratureLedgerResponse);

  jobs({
    status: 'completed',
    items: [
      { itemId: 'ok1', rawQuery: '10.1/ok', doi: '10.1/ok', bibKey: 'ok1', title: 'Ok Paper', status: 'completed' },
      { itemId: 'rl1', rawQuery: '10.1/rl', title: 'Rate Limited Paper', status: 'rate_limited', retryAfterIso: '15:30' },
      { itemId: 'unsub', rawQuery: '10.1/unsub', title: 'Unsubscribed Paper', status: 'failed', failureCode: 'institution_not_subscribed' },
      { itemId: 'net', rawQuery: '10.1/net', doi: '10.1/net', title: 'Offline Paper', status: 'failed', failureCode: 'network_offline' },
    ],
  });

  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );

  // P1-3: RATE_LIMITED retry sends includeRateLimited:true
  fireEvent.click(await screen.findByTestId('literature-resume-rate-limited-rl1'));
  await waitFor(() => {
    expect(v3Api.resumeLiteratureJob).toHaveBeenCalledWith('j', {
      includeLoginNeeded: false,
      includeRateLimited: true,
    });
  });

  // P2-4: Zotero push renders visible feedback
  const zoteroBtn = await screen.findByTestId('literature-zotero-push-btn');
  await waitFor(() => expect(zoteroBtn).toBeEnabled());
  fireEvent.click(zoteroBtn);
  await waitFor(() => {
    expect(v3Api.saveLiteratureToZotero).toHaveBeenCalled();
    expect(screen.getByTestId('literature-action-notice')).toHaveTextContent('已推送 2 篇至 Zotero');
  });

  // P1-4 & P2-12: KB prepare uses execute:false and renders honest staged-only counts
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '整理到知识库' }));
  await waitFor(() => {
    expect(v3Api.prepareLiteratureKb).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: props.workspace,
        execute: false,
      }),
    );
    expect(screen.getByTestId('literature-action-notice')).toHaveTextContent('已整理 1 篇');
  });

  // P2-5: retryMissing excludes institution_not_subscribed and only retries network_offline
  fireEvent.click(screen.getByTestId('literature-retry-missing-btn'));
  await waitFor(() => {
    expect(api.createLiteratureJob).toHaveBeenCalledTimes(1);
    expect(api.createLiteratureJob).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ doi: '10.1/net' })],
      }),
    );
  });
});

it('P2-10 & P2-11: surfaces school-not-configured notice when institution is unset and shows real error message when RATE_LIMITED resume throws', async () => {
  vi.mocked(v3Api.openInstitutionLogin).mockClear();
  vi.mocked(v3Api.resumeLiteratureJob).mockRejectedValueOnce(new Error('Job not found'));
  vi.mocked(configApi.fetchLiteratureConfig).mockResolvedValueOnce({
    success: true,
    config: { defaultDiscipline: 'all' },
    configPath: '/tmp/config.json',
    browserSessionReady: false,
  });

  jobs({
    status: 'completed',
    items: [
      { itemId: 'auth1', rawQuery: 'q1', title: 'Auth Paper', status: 'login_needed' },
      { itemId: 'rl1', rawQuery: 'q2', title: 'Rate Paper', status: 'rate_limited', retryAfterIso: '15:30' },
    ],
  });

  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );

  // P2-10: clicking open login without institution config shows notice instead of opening empty window
  fireEvent.click(await screen.findByRole('button', { name: '打开登录窗口' }));
  await waitFor(() => {
    expect(screen.getByTestId('literature-login-notice')).toHaveTextContent('配置学校');
  });
  expect(v3Api.openInstitutionLogin).not.toHaveBeenCalled();

  // P2-11: RATE_LIMITED resume catch surfaces real error message ("Job not found"), not cooldown text
  fireEvent.click(screen.getByTestId('literature-resume-rate-limited-rl1'));
  await waitFor(() => {
    expect(screen.getByTestId('literature-action-notice')).toHaveTextContent('Job not found');
  });
});

it('P2-20: does not open scholar.google.com when institution only has schoolName without URL fields', async () => {
  vi.mocked(v3Api.openInstitutionLogin).mockClear();
  vi.mocked(configApi.fetchLiteratureConfig).mockResolvedValueOnce({
    success: true,
    config: {
      defaultDiscipline: 'all',
      institution: { schoolName: '北京大学' },
    },
    configPath: '/tmp/config.json',
    browserSessionReady: false,
  });

  jobs({
    status: 'completed',
    items: [{ itemId: 'auth1', rawQuery: 'q1', title: 'Auth Paper', status: 'login_needed' }],
  });

  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );

  fireEvent.click(await screen.findByRole('button', { name: '打开登录窗口' }));
  await waitFor(() => {
    expect(screen.getByTestId('literature-login-notice')).toHaveTextContent('配置学校');
  });
  expect(v3Api.openInstitutionLogin).not.toHaveBeenCalled();
});

const skill = 'skill:literature';
function ChatRelay({ overrides, legacy = [] }: { overrides?: AgentPluginOverrides; legacy?: string[] }) {
  const enabled = useLiteratureEnabled({
    sessionId: props.session,
    workspacePath: props.workspace,
    agentId: 'team',
    sessionOverrides: overrides,
    legacyEnabledPluginIds: legacy,
  });
  return <LiteratureHost {...props} enabled={enabled}><LiteratureCards /></LiteratureHost>;
}

it.each([
  ['global enabled', true, undefined, true],
  ['session enabled', false, { enabled: [skill] }, true],
  ['global disabled', false, undefined, false],
  ['team disabled', false, undefined, false],
  ['session disabled', true, { disabled: [skill] }, false],
] satisfies [string, boolean, AgentPluginOverrides | undefined, boolean][])('DEF-034 relay actions follow %s', async (_, effectiveEnabled, overrides, expected) => {
  jobs({});
  services.unified.mockResolvedValue({ success: true, plugins: [{ id: skill, effectiveEnabled }] });
  services.openExternal.mockClear();
  vi.mocked(v3Api.openInstitutionLogin).mockClear();
  vi.mocked(configApi.fetchLiteratureConfig).mockClear();
  const view = render(<ChatRelay overrides={overrides} />);
  const login = await screen.findByRole('button', { name: '登录学校' });
  const browser = screen.getByRole('button', { name: '用我的浏览器打开' });
  if (!expected) {
    expect(login).toBeDisabled();
    expect(browser).toBeDisabled();
    expect(configApi.fetchLiteratureConfig).not.toHaveBeenCalled();
    return;
  }
  expect(login).toBeEnabled();
  expect(browser).toBeEnabled();
  await waitFor(() => expect(configApi.fetchLiteratureConfig).toHaveBeenCalled());
  view.rerender(<ChatRelay overrides={{ disabled: [skill] }} />);
  expect(screen.getByRole('button', { name: '登录学校' })).toBeDisabled();
  view.rerender(<ChatRelay overrides={{ enabled: [skill] }} />);
  expect(screen.getByRole('button', { name: '登录学校' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: '登录学校' }));
  fireEvent.click(screen.getByRole('button', { name: '用我的浏览器打开' }));
  await waitFor(() => expect(v3Api.openInstitutionLogin).toHaveBeenCalled());
  expect(services.openExternal).toHaveBeenCalledWith('https://publisher.example/p');
});

it('falls back to legacy IDs only when no unified literature entry exists', () => {
  expect(resolveLiteratureEffectiveEnabled(undefined, undefined, [])).toBe(false);
  expect(resolveLiteratureEffectiveEnabled([], { enabled: [skill] }, [])).toBe(false);
  for (const id of ['literature', 'plugin:literature', skill]) {
    expect(resolveLiteratureEffectiveEnabled([], undefined, [id])).toBe(true);
    expect(resolveLiteratureEffectiveEnabled([{ id: skill, effectiveEnabled: false }], undefined, [id])).toBe(false);
  }
});

it('refreshes both actions on plugin changes and fails closed on a failed focus refresh', async () => {
  jobs({});
  services.unified.mockClear().mockResolvedValue({
    success: true, plugins: [{ id: skill, effectiveEnabled: false }],
  });
  render(<ChatRelay />);
  const login = () => screen.getByRole('button', { name: '登录学校' });
  const browser = () => screen.getByRole('button', { name: '用我的浏览器打开' });
  await waitFor(() => expect(login()).toBeDisabled());
  expect(services.unified).toHaveBeenCalledWith({ agentId: 'team', workspacePath: props.workspace });
  services.unified.mockResolvedValue({
    success: true, plugins: [{ id: skill, effectiveEnabled: true }],
  });
  fireEvent(window, new Event('agenteam:plugins-changed'));
  await waitFor(() => expect(browser()).toBeEnabled());
  expect(login()).toBeEnabled();
  services.unified.mockRejectedValueOnce(new Error('offline'));
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(login()).toBeDisabled());
  expect(browser()).toBeDisabled();
});
