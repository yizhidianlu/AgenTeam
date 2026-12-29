import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';
import MemoryCenter from './MemoryCenter';
import { clearMemoryCache } from './memoryModel';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openDialog: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.openDialog }));
vi.mock('./useKnowledgeEvents', () => ({
  useKnowledgeChangeSubscription: vi.fn(),
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      agents: [{ id: 'agent_a', name: '研发团队' }],
    },
    projects: [
      {
        id: 'team-a',
        name: '研发团队',
        path: '/work/team-a',
        agentId: 'agent_a',
        providerId: null,
        permissionMode: null,
      },
    ],
    refreshConfig: vi.fn(),
  }),
}));

async function clickText(text: string | RegExp) {
  const nodes = await screen.findAllByText(text);
  const target = nodes.find((node) => node.closest('button')) ?? nodes[0];
  fireEvent.click(target);
}

function makeMailSettings(overrides: Record<string, unknown> = {}) {
  return {
    accounts: [
      {
        name: 'work-mail',
        provider: 'gmail',
        address: 'alice@example.com',
        auth: 'oauth',
        enabled: true,
        reauthorizationRequired: false,
      },
    ],
    accessPolicy: {
      allowSameTeamDelegation: true,
      allowPrivateIm: false,
    },
    authorizedTaskViews: [],
    ...overrides,
  };
}

function makeBootstrap(overrides: Record<string, unknown> = {}) {
  return {
    rows: [
      {
        id: 'src_mem_1',
        title: '差旅报销必须在 15 天内提交审批。',
        text: '差旅报销必须在 15 天内提交审批。',
        origin: 'catalog',
        owner: 'team:team-a',
        category: 'fact',
        state: 'active',
        revision: 'rev-1',
        workspaceId: 'team-a',
        teamName: '研发团队',
        evidenceRefs: ['kb://kb_1/src_1'],
        evidenceStatus: 'evidence_changed',
        selfOnly: false,
      },
    ],
    profiles: [
      {
        global: true,
        identity: 'g',
        body: '偏好简洁',
        version: 1,
        expected: 'v1',
        sections: { preferences: '简洁' },
      },
      {
        global: false,
        identity: 'p-team-a',
        workspaceIds: ['team-a'],
        teamName: '研发团队',
        body: '',
        version: 1,
        expected: 'v1',
        sections: {},
      },
    ],
    proposals: [],
    candidates: [],
    privacy: { locked: false, protected: true, hits: 0, fields: {}, retention: {} },
    feeds: [
      { id: 'plaud', enabled: true },
      { id: 'record', enabled: true },
    ],
    access: {
      grants: {
        plaud: { teamIds: ['team-a'] },
        record: { teamIds: [] },
      },
      knowledgeBases: [],
    },
    catalog: [
      {
        id: 'src_mem_1',
        state: 'active',
        title: '差旅报销必须在 15 天内提交审批。',
        editable: true,
        removable: true,
        revision: 'rev-1',
      },
    ],
    archiveSummary: {
      totalConversations: 1,
      platformCounts: { chatgpt: 1 },
    },
    sourceSettings: [
      {
        id: 'record',
        name: '记录',
        mode: 'archive',
        kind: 'record',
        delivery: 'push',
        permissions: ['record.read'],
        effectiveStatus: 'flowing',
        statusReason: 'ok',
        actionTarget: 'memory_external',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'mic',
        identity: { externalIdField: 'recordId', revisionStrategy: 'updatedAt' },
        complianceNote: null,
      },
      {
        id: 'plaud',
        name: 'Plaud',
        mode: 'archive',
        kind: 'meeting',
        delivery: 'poll',
        permissions: ['plaud.read'],
        effectiveStatus: 'flowing',
        statusReason: 'ok',
        actionTarget: 'plugin_center',
        enabled: true,
        teamIds: ['team-a'],
        revision: 1,
        retentionDays: 30,
        redactionFields: ['phone'],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'plaud',
        identity: { externalIdField: 'fileId', revisionStrategy: 'updatedAt' },
        complianceNote: null,
      },
      {
        id: 'mail',
        name: '邮箱',
        mode: 'live',
        kind: 'mail',
        delivery: 'poll',
        permissions: ['mail.read'],
        effectiveStatus: 'connected',
        statusReason: 'ok',
        actionTarget: 'team_settings',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: true,
        version: '1.0.0',
        icon: 'mail',
        identity: { externalIdField: 'remoteId', revisionStrategy: 'uidValidity' },
        complianceNote: null,
      },
      {
        id: 'calendar',
        name: '日历 (.ics)',
        mode: 'archive',
        kind: 'event',
        delivery: 'file',
        permissions: ['calendar.import'],
        effectiveStatus: 'connected',
        statusReason: 'ok',
        actionTarget: 'memory_external',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'calendar',
        identity: { externalIdField: 'uid', revisionStrategy: 'sequence' },
        complianceNote: '仅支持导入标准 .ics 日历文件。',
      },
      {
        id: 'readwise',
        name: 'Readwise',
        mode: 'archive',
        kind: 'article',
        delivery: 'file',
        permissions: ['readwise.import'],
        effectiveStatus: 'connected',
        statusReason: 'ok',
        actionTarget: 'memory_external',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'book-open',
        identity: { externalIdField: 'highlightId', revisionStrategy: 'contentHash' },
        complianceNote: '支持导入 Readwise 官方导出的 CSV/JSON/MD/ZIP。',
      },
      {
        id: 'notion',
        name: 'Notion',
        mode: 'archive',
        kind: 'article',
        delivery: 'file',
        permissions: ['notion.import'],
        effectiveStatus: 'connected',
        statusReason: 'ok',
        actionTarget: 'memory_external',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'file-text',
        identity: { externalIdField: 'pageId', revisionStrategy: 'contentHash' },
        complianceNote: '支持导入 Notion 官方 Markdown/CSV 导出包。',
      },
      {
        id: 'local_folder',
        name: '本地导出目录',
        mode: 'archive',
        kind: 'article',
        delivery: 'file',
        permissions: ['local_folder.read'],
        effectiveStatus: 'connected',
        statusReason: 'ok',
        actionTarget: 'memory_external',
        enabled: true,
        teamIds: [],
        revision: 1,
        retentionDays: 0,
        redactionFields: [],
        viaKnowledgeBases: [],
        teamAccessReadOnly: false,
        version: '1.0.0',
        icon: 'folder',
        identity: { externalIdField: 'relativePath', revisionStrategy: 'mtimeSize' },
        complianceNote: '仅读取用户手动导出文件（如微信收藏），不构建任何私有抓取连接器。',
      },
    ],
    collectedMailSummary: {
      totalCollected: 1,
      accountCounts: { 'work-mail': 1 },
    },
    watchedFoldersSummary: {
      totalFolders: 1,
      enabledFolders: 1,
    },
    reviewSummary: {
      globalReviewIntervalDays: 30,
      scheduledItemCount: 3,
      dueScheduledCount: 2,
    },
    ...overrides,
  };
}

function renderMemory() {
  return render(
    <ToastProvider>
      <MemoryCenter isActive />
    </ToastProvider>,
  );
}

describe('#116-W3B Memory Management Wave 3 Frontend', () => {
  beforeEach(async () => {
    clearMemoryCache();
    mocks.invoke.mockReset();
    mocks.openDialog.mockReset();
    await i18n.changeLanguage('zh-CN');
  });

  it('Module 4: initial load uses bootstrap summary only and never fires Wave 3 detail IPCs', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      return {};
    });

    renderMemory();
    await screen.findByText('记忆管理');
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: { action: 'bootstrap' },
      });
    });

    const wave3Commands = [
      'cmd_memory_mail_live_search',
      'cmd_memory_mail_collect',
      'cmd_memory_mail_list_collected',
      'cmd_memory_mail_get_collected',
      'cmd_memory_mail_search_collected',
      'cmd_memory_mail_uncollect',
      'cmd_memory_watched_folder_add',
      'cmd_memory_watched_folder_list',
      'cmd_memory_watched_folder_set_enabled',
      'cmd_memory_watched_folder_scan',
      'cmd_memory_watched_folder_remove',
      'cmd_memory_source_import',
      'cmd_memory_evidence_audit',
      'cmd_memory_get_review_schedule',
      'cmd_memory_set_review_schedule',
      'cmd_memory_confirm_evidence_review',
    ];
    for (const cmd of wave3Commands) {
      expect(mocks.invoke).not.toHaveBeenCalledWith(cmd, expect.anything());
      expect(mocks.invoke).not.toHaveBeenCalledWith(cmd);
    }
  });

  it('Module 1: Mail live search is manual-only, supports collect, collected list/search/detail/actions and exact command wrapping', async () => {
    const boot = makeBootstrap();
    const collectedItem = {
      collectedId: 'mcol_0123456789abcdef',
      account: 'work-mail',
      mailbox: 'INBOX',
      uid: 102,
      uidValidity: 777,
      remoteId: '<msg-collect-1@example.com>',
      subject: 'Q4 Contract [手机号#1]',
      from: 'Carol <[邮箱#1]>',
      dateMs: 1798448400000,
      collectedAtMs: 1798450000000,
      attachmentCount: 0,
      poolSourceId: 'src_0123456789abcdef',
      selfOnly: false,
      untrusted: true,
    };
    let pinAttempts = 0;

    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'cmd_mail_settings') return makeMailSettings();
      if (cmd === 'cmd_memory_watched_folder_list') return { folders: [], total: 0 };
      if (cmd === 'cmd_kb_list') {
        return [{ id: 'kb_team', name: '团队知识库', description: '' }];
      }
      if (cmd === 'cmd_memory_mail_live_search') {
        return {
          accounts: [{ account: 'work-mail', mailbox: 'INBOX', uidValidity: 777, count: 1, error: null }],
          items: [
            {
              account: 'work-mail',
              mailbox: 'INBOX',
              uid: 102,
              uidValidity: 777,
              remoteId: '<msg-collect-1@example.com>',
              subject: 'Q4 Contract',
              from: 'Carol <carol@example.com>',
              dateMs: 1798448400000,
              unread: true,
              collected: false,
              collectedId: null,
              untrusted: true,
            },
          ],
          total: 1,
          untrusted: true,
        };
      }
      if (cmd === 'cmd_memory_mail_collect') {
        return { alreadyCollected: false, item: collectedItem };
      }
      if (cmd === 'cmd_memory_mail_list_collected') {
        return { items: [collectedItem], nextCursor: null, total: 1 };
      }
      if (cmd === 'cmd_memory_mail_search_collected') {
        return {
          items: [
            {
              collectedId: 'mcol_0123456789abcdef',
              account: 'work-mail',
              subject: 'Q4 Contract [手机号#1]',
              from: 'Carol <[邮箱#1]>',
              dateMs: 1798448400000,
              snippet: '合同审批节点已确认',
              untrusted: true,
            },
          ],
          total: 1,
        };
      }
      if (cmd === 'cmd_memory_mail_get_collected') {
        return {
          ...collectedItem,
          to: 'Alice <alice@example.com>',
          cc: '',
          replyTo: '',
          text: '请在下周五前完成 Q4 合同签署。',
          attachments: [{ fileName: 'contract.pdf', sizeBytes: 1024 }],
          untrustedWrapper: '<<<UNTRUSTED MAIL CONTENT>>>',
        };
      }
      if (cmd === 'cmd_kb_pin_source') {
        pinAttempts += 1;
        if (!args?.confirmWidenScope) {
          throw { code: 'KB_ACCESS_DENIED' };
        }
        return { id: 'kb_team', name: '团队知识库' };
      }
      if (cmd === 'cmd_memory_mail_uncollect') {
        return { collectedId: 'mcol_0123456789abcdef', uncollected: true };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'source_item_set_visibility') {
        return { ok: true };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'mail_extract_to_memory') {
        return { candidate: { id: 'cand_1', text: 'Q4 合同节点', flags: ['suspicious'] } };
      }
      return {};
    });

    renderMemory();
    await clickText('外部插件');
    await clickText('邮箱');

    // Opening Mail page MUST NOT auto-trigger live search
    await screen.findByTestId('mail-merged-view');
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_memory_mail_live_search', expect.anything());

    // Enter query, toggle unseenOnly, click live search
    const searchInput = screen.getByTestId('mail-live-query');
    fireEvent.change(searchInput, { target: { value: '合同' } });
    fireEvent.click(screen.getByTestId('mail-live-unseen-toggle'));
    fireEvent.click(screen.getByTestId('mail-live-search-btn'));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_live_search', {
        request: expect.objectContaining({
          query: '合同',
          windowDays: 30,
          unseenOnly: true,
        }),
      });
    });

    await screen.findByText('Q4 Contract');
    // Live tab badge uses .chip-tag.ro.num (not muted .cnt) for light-theme >=4.5:1 contrast
    const liveTab = screen.getByTestId('mail-view-tab-live');
    expect(liveTab.querySelector('.chip-tag.ro.num')?.textContent).toBe('1');
    expect(liveTab.querySelector('.cnt')).toBeNull();

    fireEvent.click(screen.getByTestId('mail-collect-btn-102'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_collect', {
        request: {
          account: 'work-mail',
          mailbox: 'INBOX',
          uid: 102,
          uidValidity: 777,
        },
      });
    });

    // Switch to collected tab -> calls cmd_memory_mail_list_collected
    fireEvent.click(screen.getByTestId('mail-view-tab-collected'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_list_collected', {
        request: expect.objectContaining({ limit: 50 }),
      });
    });
    await screen.findByText('Q4 Contract [手机号#1]');

    // Search collected -> calls cmd_memory_mail_search_collected
    fireEvent.change(screen.getByTestId('mail-collected-search'), {
      target: { value: 'Contract' },
    });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_search_collected', {
        request: expect.objectContaining({ query: 'Contract' }),
      });
    });
    await screen.findByText('合同审批节点已确认');

    // Open collected detail -> flat { collectedId }
    fireEvent.click(screen.getByText('Q4 Contract [手机号#1]'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_get_collected', {
        collectedId: 'mcol_0123456789abcdef',
      });
    });
    await screen.findByText('请在下周五前完成 Q4 合同签署。');

    // Set self_only -> source_item_set_visibility
    fireEvent.click(screen.getByTestId('mail-collected-self-only'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: {
          action: 'source_item_set_visibility',
          id: 'src_0123456789abcdef',
          visibility: 'self_only',
        },
      });
    });

    // Pin to KB -> first call without confirmWidenScope throws KB_ACCESS_DENIED -> confirm dialog -> retry with confirmWidenScope: true
    fireEvent.click(screen.getByTestId('mail-collected-pin-trigger'));
    await clickText('团队知识库');
    await screen.findByText('确认放宽可见范围');
    fireEvent.click(screen.getByText('确认放宽'));
    await waitFor(() => {
      expect(pinAttempts).toBe(2);
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_pin_source', {
        kbId: 'kb_team',
        sourceId: 'src_0123456789abcdef',
        confirmWidenScope: true,
      });
    });

    // Extract to memory -> mail_extract_to_memory
    fireEvent.click(screen.getByTestId('mail-collected-extract-toggle'));
    fireEvent.change(screen.getByTestId('mail-collected-extract-text'), {
      target: { value: 'Q4 合同节点确认' },
    });
    fireEvent.click(screen.getByTestId('mail-collected-extract-submit'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: expect.objectContaining({
          action: 'mail_extract_to_memory',
          collectedId: 'mcol_0123456789abcdef',
          proposedText: 'Q4 合同节点确认',
        }),
      });
    });

    // Uncollect -> flat { collectedId }
    fireEvent.click(screen.getByTestId('mail-collected-uncollect-btn'));
    await screen.findByText(/绝不删除原邮箱/);
    fireEvent.click(screen.getByTestId('mail-collected-uncollect-confirm'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_mail_uncollect', {
        collectedId: 'mcol_0123456789abcdef',
      });
    });
  });

  it('Module 1b: Vault-locked collected mail shows unlock guidance (list & detail), alreadyCollected keeps count stable, and disabled mail plugin sends 0 live requests without dead CTA', async () => {
    const boot = makeBootstrap({
      privacy: { locked: true, protected: true, hits: 0, fields: {}, retention: {} },
    });
    let listShouldDeny = true;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'cmd_mail_settings') return makeMailSettings();
      if (cmd === 'cmd_memory_watched_folder_list') return { folders: [], total: 0 };
      if (cmd === 'cmd_memory_mail_live_search') {
        return {
          accounts: [],
          items: [
            {
              account: 'work-mail',
              mailbox: 'INBOX',
              uid: 201,
              uidValidity: 777,
              remoteId: '<msg-dup>',
              subject: 'Already Saved Mail',
              from: 'Bob',
              dateMs: 1798448400000,
              unread: false,
              collected: false,
              collectedId: null,
              untrusted: true,
            },
          ],
          total: 1,
          untrusted: true,
        };
      }
      if (cmd === 'cmd_memory_mail_collect') {
        return {
          alreadyCollected: true,
          item: {
            collectedId: 'mcol_0123456789abcdef',
            account: 'work-mail',
            mailbox: 'INBOX',
            uid: 201,
            uidValidity: 777,
            remoteId: '<msg-dup>',
            subject: 'Already Saved Mail',
            from: 'Bob',
            dateMs: 1798448400000,
            collectedAtMs: 1798450000000,
            attachmentCount: 0,
            poolSourceId: 'src_0123456789abcdef',
            selfOnly: false,
            untrusted: true,
          },
        };
      }
      if (cmd === 'cmd_memory_mail_list_collected') {
        if (listShouldDeny) {
          listShouldDeny = false;
          throw { code: 'KB_ACCESS_DENIED' };
        }
        return {
          items: [
            {
              collectedId: 'mcol_0123456789abcdef',
              account: 'work-mail',
              mailbox: 'INBOX',
              uid: 102,
              uidValidity: 777,
              remoteId: '<msg-1>',
              subject: 'Locked Subject',
              from: 'Bob',
              dateMs: 1798448400000,
              collectedAtMs: 1798450000000,
              attachmentCount: 0,
              poolSourceId: 'src_0123456789abcdef',
              selfOnly: false,
              untrusted: true,
            },
          ],
          nextCursor: null,
          total: 1,
        };
      }
      if (cmd === 'cmd_memory_mail_get_collected') {
        throw { code: 'KB_ACCESS_DENIED' };
      }
      return {};
    });

    const first = renderMemory();
    await clickText('外部插件');
    await clickText('邮箱');

    // Collect alreadyCollected: true must not increment badge count (remains 1)
    fireEvent.click(screen.getByTestId('mail-live-search-btn'));
    await screen.findByText('Already Saved Mail');
    fireEvent.click(screen.getByTestId('mail-collect-btn-201'));
    await screen.findByText('该邮件已在已收录列表中');
    expect(within(screen.getByTestId('mail-view-tab-collected')).getByText('1')).toBeTruthy();

    // loadCollected KB_ACCESS_DENIED maps to mailLockedHint + unlock guidance
    fireEvent.click(screen.getByTestId('mail-view-tab-collected'));
    await screen.findByText(/保险箱已锁定/);

    // Switch back and forth to load list and verify detail drawer locked guide
    fireEvent.click(screen.getByTestId('mail-view-tab-live'));
    fireEvent.click(screen.getByTestId('mail-view-tab-collected'));
    await screen.findByText('Locked Subject');
    fireEvent.click(screen.getByText('Locked Subject'));
    await screen.findByTestId('mail-detail-locked-guide');
    first.unmount();

    // Disabled mail plugin: shows disabled guide, 0 live search requests, no dead live-idle CTA
    clearMemoryCache();
    mocks.invoke.mockReset();
    const disabledBoot = makeBootstrap({
      sourceSettings: makeBootstrap().sourceSettings.map((s) =>
        s.id === 'mail' ? { ...s, effectiveStatus: 'plugin_disabled', enabled: false } : s,
      ),
    });
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return disabledBoot;
      if (cmd === 'cmd_mail_settings') return makeMailSettings();
      if (cmd === 'cmd_memory_watched_folder_list') return { folders: [], total: 0 };
      if (cmd === 'cmd_memory_mail_list_collected') return { items: [], nextCursor: null, total: 0 };
      return {};
    });

    renderMemory();
    await clickText('外部插件');
    await clickText('邮箱');
    await screen.findByText('邮箱插件已停用');
    expect(screen.queryByTestId('mail-live-search-card')).toBeNull();
    expect(screen.queryByTestId('mail-live-idle')).toBeNull();
    expect(screen.getByTestId('mail-view-tab-collected').getAttribute('aria-pressed')).toBe('true');
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_memory_mail_live_search', expect.anything());
  });

  it('Module 2: External plugins shows 7 official sources, supports file import and watched folders CRUD with exact command wrapping', async () => {
    const boot = makeBootstrap();
    const folder = {
      folderId: 'wdir_0123456789abcdef',
      path: 'C:/Users/alice/Exports',
      pathKey: 'c:/users/alice/exports',
      label: '我的导出文件夹',
      sourceKind: 'auto',
      enabled: true,
      createdAtMs: 1798450000000,
      lastScanAtMs: 1798450001000,
      fileCount: 3,
    };

    mocks.openDialog.mockResolvedValue('C:/exports/team.ics');
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'cmd_mail_settings') return makeMailSettings();
      if (cmd === 'cmd_memory_watched_folder_list') {
        return { folders: [folder], total: 1 };
      }
      if (cmd === 'cmd_memory_source_import') {
        return {
          sourceId: 'calendar',
          added: 2,
          updated: 1,
          unchanged: 0,
          total: 3,
          sourceIds: ['src_1'],
          diagnostics: [],
        };
      }
      if (cmd === 'cmd_memory_watched_folder_add') {
        return {
          folder: { ...folder, folderId: 'wdir_fedcba9876543210', label: '新目录' },
          scan: { added: 1, updated: 0, unchanged: 0, skipped: 0, removed: 0, folders: [] },
        };
      }
      if (cmd === 'cmd_memory_watched_folder_set_enabled') {
        return { folder: { ...folder, enabled: args.enabled } };
      }
      if (cmd === 'cmd_memory_watched_folder_scan') {
        return { added: 1, updated: 0, unchanged: 2, skipped: 0, removed: 0, folders: [] };
      }
      if (cmd === 'cmd_memory_watched_folder_remove') {
        return { folderId: 'wdir_0123456789abcdef', removed: true, retainArchived: true, purgedSources: 0 };
      }
      return {};
    });

    renderMemory();
    await clickText('外部插件');

    // All 7 official sources rendered + complianceNote
    await screen.findByTestId('official-sources-grid');
    expect(screen.getByText('日历 (.ics)')).toBeTruthy();
    expect(screen.getByText('Readwise')).toBeTruthy();
    expect(screen.getByText('Notion')).toBeTruthy();
    expect(screen.getByText('本地导出目录')).toBeTruthy();
    expect(screen.getByText(/不构建任何私有抓取连接器/)).toBeTruthy();

    // File import -> cmd_memory_source_import { request }
    fireEvent.click(screen.getByTestId('source-import-btn-calendar'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_source_import', {
        request: expect.objectContaining({
          sourceId: 'calendar',
          filePath: 'C:/exports/team.ics',
        }),
      });
    });
    await screen.findByTestId('source-import-result-calendar');

    // Watched folder list loaded on demand (no args)
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_list');
    });
    await screen.findByText('我的导出文件夹');

    // Toggle enabled -> flat { folderId, enabled }
    const toggle = screen.getByTestId('watched-folder-toggle-wdir_0123456789abcdef');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_set_enabled', {
        folderId: 'wdir_0123456789abcdef',
        enabled: false,
      });
    });

    // Scan single folder -> flat { folderId }
    fireEvent.click(screen.getByTestId('watched-folder-scan-wdir_0123456789abcdef'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_scan', {
        folderId: 'wdir_0123456789abcdef',
      });
    });

    // Scan all folders -> flat {}
    fireEvent.click(screen.getByText('全部扫描'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_scan', {});
    });

    // Add watched folder -> { request }
    fireEvent.click(screen.getByTestId('watched-folder-add-open'));
    fireEvent.change(screen.getByTestId('watched-folder-path-input'), {
      target: { value: 'C:/Users/alice/Notes' },
    });
    fireEvent.change(screen.getByTestId('watched-folder-label-input'), {
      target: { value: '新目录' },
    });
    fireEvent.click(screen.getByTestId('watched-folder-add-submit'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_add', {
        request: expect.objectContaining({
          path: 'C:/Users/alice/Notes',
          label: '新目录',
          sourceKind: 'auto',
          scanImmediately: true,
        }),
      });
    });

    // Remove watched folder -> flat { folderId, retainArchived: true } + safe copy
    fireEvent.click(screen.getByTestId('watched-folder-remove-wdir_0123456789abcdef'));
    await screen.findByText(/绝不删除原目录/);
    fireEvent.click(screen.getByTestId('watched-folder-remove-confirm'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_watched_folder_remove', {
        folderId: 'wdir_0123456789abcdef',
        retainArchived: true,
      });
    });
  });

  it('Module 3: Review schedule and deterministic evidence audit with 3 action buttons and human-readable labels', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'cmd_memory_get_review_schedule') {
        return {
          globalReviewIntervalDays: 30,
          items: {
            src_mem_1: {
              intervalDays: 14,
              lastReviewedAtMs: 1798450000000,
              nextReviewAtMs: 1801042000000,
            },
          },
        };
      }
      if (cmd === 'cmd_memory_set_review_schedule') {
        // Real Rust backend omits globalReviewIntervalDays when OFF (skip_serializing_if = "Option::is_none")
        const days = args?.request?.globalReviewIntervalDays;
        return days == null ? { items: {} } : { globalReviewIntervalDays: days, items: {} };
      }
      if (cmd === 'cmd_memory_evidence_audit') {
        return {
          items: [
            {
              id: 'src_mem_1',
              title: '差旅报销必须在 15 天内提交审批。',
              owner: 'team:team-a',
              status: 'evidence_changed',
              reasons: ['evidence_changed', 'review_due'],
              evidenceRefs: ['kb://kb_1/src_1'],
              lastReviewedAtMs: null,
              nextReviewAtMs: null,
            },
            {
              id: 'src_mem_removed',
              title: '旧版差旅标准。',
              owner: 'team:team-a',
              status: 'source_removed',
              reasons: ['source_removed'],
              evidenceRefs: [],
              lastReviewedAtMs: null,
              nextReviewAtMs: null,
            },
          ],
          counts: {
            totalScanned: 5,
            needsAttention: 2,
            originalMissing: 0,
            evidenceChanged: 1,
            reviewDue: 1,
            sourceRemoved: 1,
          },
        };
      }
      if (cmd === 'cmd_memory_confirm_evidence_review') {
        return {
          id: 'src_mem_1',
          decision: 'keep_valid',
          status: 'ok',
          evidenceRefs: ['kb://kb_1/src_1'],
          lastReviewedAtMs: 1798450100000,
          nextReviewAtMs: 1801042100000,
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'forget_impact') {
        return { invalidatedCount: 0, lockedRetainedCount: 0 };
      }
      return {};
    });

    renderMemory();
    await clickText('全部');

    // Review summary card visible from bootstrap without extra IPC
    const reviewCard = await screen.findByTestId('evidence-review-summary-card');
    expect(within(reviewCard).getByText(/2/)).toBeTruthy();

    // Open schedule settings -> calls cmd_memory_get_review_schedule (no args)
    fireEvent.click(screen.getByTestId('review-schedule-open-btn'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_get_review_schedule');
    });

    // Set global interval to 90 days -> calls cmd_memory_set_review_schedule { request }
    fireEvent.click(screen.getByTestId('review-schedule-preset-90'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_set_review_schedule', {
        request: { globalReviewIntervalDays: 90 },
      });
    });

    // Invalid custom days (out of 1..=3650) shows readable error without firing IPC
    const customInput = screen.getByTestId('review-schedule-custom-input');
    expect(customInput.classList.contains('inp-days')).toBe(true);
    const memoryCss = fs.readFileSync(path.resolve(__dirname, 'memory.css'), 'utf8');
    expect(memoryCss).toMatch(/\.mem-root\s+\.inp\.inp-days\s*\{[^}]*width:\s*14[0-9]px;[^}]*flex:\s*none;/s);
    fireEvent.change(customInput, {
      target: { value: '5000' },
    });
    fireEvent.click(screen.getByTestId('review-schedule-custom-save'));
    await screen.findByText(/1 到 3650/);

    // Close global schedule -> sends null; backend omits key -> OFF pill stays pressed
    fireEvent.click(screen.getByTestId('review-schedule-preset-off'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_set_review_schedule', {
        request: { globalReviewIntervalDays: null },
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('review-schedule-preset-off').getAttribute('aria-pressed')).toBe(
        'true',
      );
    });

    // Run evidence audit -> calls cmd_memory_evidence_audit { request }
    fireEvent.click(screen.getByTestId('evidence-audit-run-btn'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_evidence_audit', {
        request: expect.objectContaining({ owner: 'all', reason: 'all' }),
      });
    });

    // Audit card shows human-readable Chinese labels, NOT raw enum strings
    const auditCard = await screen.findByTestId('evidence-audit-item-src_mem_1');
    expect(within(auditCard).getByText('依据已更新')).toBeTruthy();
    expect(within(auditCard).getByText('已到复查周期')).toBeTruthy();
    expect(auditCard.textContent).not.toContain('evidence_changed');
    expect(auditCard.textContent).not.toContain('review_due');

    // 3 buttons: Confirm still valid / Edit / Forget
    fireEvent.click(within(auditCard).getByTestId('evidence-confirm-valid-src_mem_1'));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_memory_confirm_evidence_review', {
        request: { id: 'src_mem_1', decision: 'keep_valid' },
      });
    });
    expect(within(auditCard).getByTestId('evidence-edit-src_mem_1')).toBeTruthy();
    expect(within(auditCard).getByTestId('evidence-forget-src_mem_1')).toBeTruthy();

    // source_removed card uses err-accent (not warn-accent) so dark-mode contrast stays >=4.5:1
    const removedCard = screen.getByTestId('evidence-audit-item-src_mem_removed');
    expect(removedCard.className).toContain('err-accent');
    expect(removedCard.className).not.toContain('warn-accent');

    // Open active memory detail drawer with revision: exactly 1 EntryReviewScheduleCard and valid <ul><li> DOM
    await clickText('差旅报销必须在 15 天内提交审批。');
    await waitFor(() => {
      expect(screen.getAllByTestId('entry-review-schedule-card')).toHaveLength(1);
    });
    const histList = document.querySelector('.d-hist');
    expect(histList).toBeTruthy();
    expect(Array.from(histList!.children).every((el) => el.tagName === 'LI')).toBe(true);
  });
});
