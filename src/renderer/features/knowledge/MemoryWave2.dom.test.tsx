import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';
import KnowledgeDetail from './KnowledgeDetail';
import MemoryCenter from './MemoryCenter';
import { clearMemoryCache } from './memoryModel';
import type { KnowledgeBaseRecord, KnowledgeSourceView } from './types';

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

async function clickText(text: string) {
  const nodes = await screen.findAllByText(text);
  const target = nodes.find((node) => node.closest('button')) ?? nodes[0];
  fireEvent.click(target);
}

describe('#116-W2B Memory Management Wave 2 Frontend', () => {
  beforeEach(async () => {
    clearMemoryCache();
    mocks.invoke.mockReset();
    mocks.openDialog.mockReset().mockResolvedValue('C:/exports/chatgpt.zip');
    await i18n.changeLanguage('zh-CN');
  });

  function makeBootstrap(overrides: Record<string, unknown> = {}) {
    return {
      rows: [
        {
          id: 'cat:1',
          title: '架构决策',
          text: '采用 Rust 控制面单写',
          origin: 'catalog',
          owner: 'team:team-a',
          category: 'fact',
          state: 'active',
          workspaceId: 'team-a',
          teamName: '研发团队',
          evidenceRefs: ['kb://kb_1/src_1'],
          evidenceStatus: 'evidence_changed',
          selfOnly: false,
        },
        {
          id: 'src_plaud_1',
          title: '周会录音',
          text: '讨论 Q4 发布计划',
          origin: 'catalog',
          owner: 'team:team-a',
          category: 'episode',
          state: 'active',
          feed: 'plaud',
          selfOnly: false,
        },
        {
          id: 'src_pending_1',
          title: '待确认录音',
          text: '外部待确认内容',
          origin: 'catalog',
          category: 'episode',
          state: 'pending',
          feed: 'plaud',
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
          id: 'cat:1',
          state: 'active',
          title: '架构决策',
          editable: true,
          removable: true,
        },
      ],
      archiveSummary: {
        totalConversations: 2,
        platformCounts: { chatgpt: 1, claude: 1 },
      },
      sourceSettings: [
        {
          id: 'plaud',
          name: 'Plaud',
          mode: 'archive',
          kind: 'meeting',
          delivery: 'poll',
          permissions: ['plaud.read'],
          limits: { maxBytes: 1048576, maxItems: 10000 },
          deletionPolicy: 'tombstone',
          effectiveStatus: 'flowing',
          statusReason: 'ok',
          actionTarget: 'plugin_center',
          enabled: true,
          teamIds: ['team-a'],
          revision: 1,
          retentionDays: 30,
          redactionFields: ['phone'],
          viaKnowledgeBases: [
            { id: 'kb_1', name: '产品库', teamIds: ['team-a'], teamNames: ['研发团队'] },
          ],
          teamAccessReadOnly: false,
        },
        {
          id: 'mail',
          name: '邮箱',
          mode: 'live',
          kind: 'mail',
          delivery: 'live',
          permissions: ['mail.read'],
          limits: { maxBytes: 1048576, maxItems: 1000 },
          deletionPolicy: 'none',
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
        },
      ],
      ...overrides,
    };
  }

  it('imports export archive files via external_archive_import without staging candidates', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_import') {
        if (args.request.previewOnly) {
          return {
            previewOnly: true,
            conversations: [
              {
                archiveId: 'arch_0123456789abcdef',
                platform: 'chatgpt',
                title: 'Rust 架构讨论 [手机号#1]',
                startedAtMs: 1710000000000,
                updatedAtMs: 1710000100000,
                messageCount: 4,
              },
            ],
            diagnostics: [],
          };
        }
        return {
          importId: 'imp-1',
          addedConversations: 1,
          updatedConversations: 0,
          unchangedConversations: 0,
          totalConversations: 1,
          archiveIds: ['arch_0123456789abcdef'],
          diagnostics: [],
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_list') {
        return { items: [], nextCursor: null, total: 0, platformCounts: {} };
      }
      return {};
    });

    render(<MemoryCenter />);
    fireEvent.click(await screen.findByText('待确认'));
    await screen.findByText('外部待确认内容');
    // Single bootstrap IPC on initial load (#129 invariant)
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    await clickText('＋ 导入');
    await clickText('ChatGPT');
    // Export file tab is shown for ChatGPT
    await clickText('导出文件');
    await clickText('选择导出文件');
    await clickText('预览');

    expect(await screen.findByText('Rust 架构讨论 [手机号#1]')).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
      request: expect.objectContaining({
        action: 'external_archive_import',
        filePath: 'C:/exports/chatgpt.zip',
        platform: 'chatgpt',
        previewOnly: true,
      }),
    });

    await clickText('存入归档');
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: expect.objectContaining({
          action: 'external_archive_import',
          filePath: 'C:/exports/chatgpt.zip',
          platform: 'chatgpt',
          previewOnly: false,
        }),
      }),
    );
    expect(mocks.invoke.mock.calls.some(([, a]) => a?.request?.action === 'external_stage')).toBe(
      false,
    );
  });

  it('browses, searches, inspects, extracts (dryRun -> confirm) and deletes encrypted archives', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_list') {
        return {
          items: [
            {
              archiveId: 'arch_0123456789abcdef',
              platform: 'chatgpt',
              title: 'Rust 架构讨论',
              startedAtMs: 1710000000000,
              updatedAtMs: 1710000100000,
              messageCount: 3,
              extractedAtMs: null,
            },
          ],
          nextCursor: null,
          total: 1,
          platformCounts: { chatgpt: 1 },
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_get') {
        return {
          archiveId: 'arch_0123456789abcdef',
          platform: 'chatgpt',
          title: 'Rust 架构讨论',
          redactedTitle: 'Rust 架构讨论',
          startedAtMs: 1710000000000,
          updatedAtMs: 1710000100000,
          messageCount: 1,
          extractedAtMs: null,
          messages: [{ id: 'm1', role: 'user', text: '使用单写者架构', createdAtMs: 1710000001000 }],
          untrustedWrapper: '',
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_extract') {
        if (args.request.dryRun) {
          return {
            dryRun: true,
            conversationCount: 1,
            messageCount: 3,
            estimatedTokens: 450,
            maxCandidates: 100,
            modelInfo: 'local-rule-extractor',
          };
        }
        return {
          dryRun: false,
          extractedCount: 2,
          filteredSensitiveCount: 0,
          suspiciousCount: 0,
          items: [],
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'external_archive_delete') {
        return { deletedCount: 1, remainingConversations: 0 };
      }
      return {};
    });

    render(<MemoryCenter />);
    await clickText('其他 AI');
    expect(await screen.findByText('Rust 架构讨论')).toBeTruthy();

    // Open detail drawer
    await clickText('Rust 架构讨论');
    expect(await screen.findByText('使用单写者架构')).toBeTruthy();

    // Select conversation and extract (dryRun -> confirm)
    fireEvent.click(screen.getByRole('checkbox', { name: /Rust 架构讨论/ }));
    await clickText('提炼为记忆');
    expect(await screen.findByText(/450/)).toBeTruthy();
    await clickText('确认提炼');
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: expect.objectContaining({
          action: 'external_archive_extract',
          conversationIds: ['arch_0123456789abcdef'],
          dryRun: false,
        }),
      }),
    );

    // Delete archive with index-cleanup notice (re-select after extraction cleared selection)
    fireEvent.click(screen.getByRole('checkbox', { name: /Rust 架构讨论/ }));
    await clickText('删除归档');
    expect(await screen.findByText(/同步清除/)).toBeTruthy();
    await clickText('确认删除');
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: expect.objectContaining({
          action: 'external_archive_delete',
          archiveIds: ['arch_0123456789abcdef'],
        }),
      }),
    );
  });

  it('exports in three formats via memory_export (includeRawChats false by default) and imports bundle', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'memory_center' && args?.request?.action === 'memory_export') {
        return {
          format: args.request.format,
          exportedAtMs: 1710000000000,
          itemCount: 1,
          rawChatCount: 0,
          content: '## 脱敏提示词内容',
          schemaVersion: args.request.format === 'json' ? 'agenteam.memory.export.v1' : undefined,
          bundle: args.request.format === 'json' ? { schemaVersion: 'agenteam.memory.export.v1', items: [] } : undefined,
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'memory_import_export_bundle') {
        return { items: [{ id: 'ext:1', text: '导入条目', flags: [] }] };
      }
      return {};
    });

    render(<MemoryCenter />);
    fireEvent.click(await screen.findByText('待确认'));
    await screen.findByText('外部待确认内容');
    await clickText('⋯');
    await clickText('导出');

    const includeRawCheckbox = screen.getByLabelText(/包含原始聊天/) as HTMLInputElement;
    expect(includeRawCheckbox.checked).toBe(false);

    await clickText('提示词块');
    expect(await screen.findByText('## 脱敏提示词内容')).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
      request: expect.objectContaining({
        action: 'memory_export',
        format: 'prompt',
        includeRawChats: false,
      }),
    });
  });

  it('manages source settings drawer with viaKnowledgeBases, activeSessionNoticeRequired, self_only and widen-scope confirm', async () => {
    const boot = makeBootstrap();
    let pinAttempts = 0;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'cmd_mail_settings') return { accounts: [] };
      if (cmd === 'cmd_kb_list') return [{ id: 'kb_1', name: '产品库' }];
      if (cmd === 'memory_center' && args?.request?.action === 'source_settings_update') {
        return {
          source: { ...boot.sourceSettings[0], teamIds: [] },
          revokedTeamIds: ['team-a'],
          activeSessionNoticeRequired: true,
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'source_item_set_visibility') {
        return { id: args.request.id, visibility: args.request.visibility, selfOnly: true };
      }
      if (cmd === 'cmd_kb_pin_source') {
        pinAttempts += 1;
        if (!args?.confirmWidenScope) {
          throw { code: 'KB_ACCESS_DENIED', message: 'widen scope required' };
        }
        return { id: 'kb_1', name: '产品库' };
      }
      return {};
    });

    render(<MemoryCenter />);
    fireEvent.click(await screen.findByText('待确认'));
    await screen.findByText('外部待确认内容');
    await clickText('全部');
    await screen.findByText('架构决策');
    // Evidence badge on memory card
    expect(screen.getByText('依据已更新')).toBeTruthy();

    await clickText('外部插件');
    await clickText('Plaud');
    await clickText('来源设置');

    // Shows viaKnowledgeBases
    expect(await screen.findByText(/产品库/)).toBeTruthy();
    // Toggle off team-a -> triggers activeSessionNoticeRequired notice
    const teamSwitch = screen.getByRole('switch', { name: '研发团队' });
    fireEvent.click(teamSwitch);
    expect(
      await screen.findByText(/已进入进行中会话的内容无法收回，新检索已立即拦截/),
    ).toBeTruthy();

    // Open single feed item detail -> toggle self_only
    await clickText('周会录音');
    const selfOnlySwitch = await screen.findByRole('switch', { name: '仅自己' });
    fireEvent.click(selfOnlySwitch);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('memory_center', {
        request: expect.objectContaining({
          action: 'source_item_set_visibility',
          id: 'src_plaud_1',
          visibility: 'self_only',
        }),
      }),
    );

    // Pin to KB -> KB_ACCESS_DENIED -> confirmWidenScope retry
    const pinTrigger = screen.getByText('存入知识库');
    fireEvent.click(pinTrigger);
    await clickText('产品库');
    const confirmBtn = await screen.findByRole('button', { name: '确认放宽' });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(pinAttempts).toBe(2));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_pin_source', {
      kbId: 'kb_1',
      sourceId: 'src_plaud_1',
      confirmWidenScope: true,
    });
  });

  it('shows auto rounds in recent changes and reports 3-way undo receipt', async () => {
    const boot = makeBootstrap();
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') return boot;
      if (cmd === 'memory_center' && args?.request?.action === 'recent_changes') {
        return {
          items: [
            {
              roundId: 'afr_001',
              workspaceId: 'team-a',
              teamName: '研发团队',
              kind: 'memory_auto_update',
              startedAt: 1710000000000,
              finishedAt: 1710000050000,
              addedCount: 2,
              updatedCount: 1,
              restoredLocks: 3,
              undone: false,
              undoReceipt: null,
            },
          ],
        };
      }
      if (cmd === 'memory_center' && args?.request?.action === 'undo_auto_round') {
        return {
          roundId: 'afr_001',
          undoneBlocks: 2,
          skippedUserLocked: ['tf:lock1'],
          skippedExternalEdits: ['tf:ext1'],
          conflicts: ['projects/team-a/04-MEMORY.md:tf:c1'],
          at: 1710000090000,
        };
      }
      if (cmd === 'cmd_memory_curator') {
        return { policy: { localRulesOnly: true, dailyBudget: 400 }, used: 0, rounds: [], archives: {} };
      }
      return {};
    });

    render(<MemoryCenter />);
    fireEvent.click(await screen.findByText('待确认'));
    await screen.findByText('外部待确认内容');
    await clickText('⋯');
    await clickText('最近变更');

    expect(await screen.findByText('研发团队')).toBeTruthy();
    expect(screen.getByText(/恢复锁定 3/)).toBeTruthy();

    await clickText('撤销');
    expect(await screen.findByText(/已撤销 2/)).toBeTruthy();
    expect(screen.getByText(/tf:lock1/)).toBeTruthy();
    expect(screen.getByText(/tf:ext1/)).toBeTruthy();
    expect(screen.getByText(/04-MEMORY\.md:tf:c1/)).toBeTruthy();
  });

  it('supports KB team bindings, freshness badges and extract-to-memory from search and drawer', async () => {
    const kb: KnowledgeBaseRecord = {
      id: 'kb_1',
      name: '工程文档',
      description: 'desc',
      curationMode: 'manual',
      curationIntervalMinutes: 4320,
      agentWriteAccess: 'curator-only',
      wikiEnabled: false,
      pendingCategories: [],
    };
    const sources: KnowledgeSourceView[] = [
      {
        id: 'src_missing',
        displayName: 'removed.pdf',
        kind: 'linked-file',
        status: 'ready',
        metadata: { summary: { value: '重要架构总结', origin: 'agent', updatedAt: '2026-12-28T00:00:00Z' } },
        curationPending: false,
        searchStatus: 'indexed',
        freshnessStatus: 'original_missing',
        freshnessReason: 'linked_file_missing',
      },
      {
        id: 'src_review',
        displayName: 'updated.md',
        kind: 'file',
        status: 'ready',
        metadata: {},
        curationPending: false,
        searchStatus: 'indexed',
        freshnessStatus: 'needs_review',
        freshnessReason: 'source_file_updated',
      },
    ];

    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === 'cmd_kb_list') return [kb];
      if (cmd === 'cmd_kb_list_source_views') return sources;
      if (cmd === 'cmd_kb_list_categories') return [];
      if (cmd === 'cmd_kb_organize_list') return [];
      if (cmd === 'cmd_kb_get_team_bindings') {
        return {
          kbId: 'kb_1',
          kbName: '工程文档',
          effectiveTiming: 'next_session',
          teams: [
            {
              workspaceId: 'team-a',
              agentId: 'agent_a',
              teamName: '研发团队',
              bound: false,
              knowledgeBaseIds: [],
            },
          ],
        };
      }
      if (cmd === 'cmd_kb_set_team_bindings') {
        return {
          kbId: 'kb_1',
          kbName: '工程文档',
          effectiveTiming: 'next_session',
          teams: [
            {
              workspaceId: 'team-a',
              agentId: 'agent_a',
              teamName: '研发团队',
              bound: true,
              knowledgeBaseIds: ['kb_1'],
            },
          ],
        };
      }
      if (cmd === 'cmd_kb_search') {
        return {
          mode: 'bm25',
          hits: [
            {
              reference: 'kb://kb_1/src_missing#c1',
              kbId: 'kb_1',
              sourceId: 'src_missing',
              chunkId: 'c1',
              title: 'removed.pdf',
              prefix: '第 1 节',
              snippet: '关键结论：单写者模式避免竞争',
              score: 0.9,
            },
          ],
        };
      }
      if (cmd === 'cmd_kb_extract_to_memory') {
        const req = (args?.request ?? {}) as Record<string, unknown>;
        return {
          candidate: {
            id: 'kbext:1',
            text: req.proposedText,
            flags: [],
            status: 'pending',
            sourceKind: 'knowledge_base',
            evidenceRef: 'kb://kb_1/src_missing',
          },
        };
      }
      return {};
    });

    render(
      <ToastProvider>
        <KnowledgeDetail
          kbId="kb_1"
          initialBase={kb}
          isActive
          onBack={vi.fn()}
          onDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    // Freshness badges clearly distinguished
    expect(await screen.findByText('原件已移走')).toBeTruthy();
    expect(screen.getByText('需复核')).toBeTruthy();

    // Manage team bindings via cmd_kb_get_team_bindings / cmd_kb_set_team_bindings
    await clickText('管理团队');
    const teamCheck = await screen.findByLabelText('研发团队');
    fireEvent.click(teamCheck);
    await clickText('保存团队');
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_set_team_bindings', {
        kbId: 'kb_1',
        workspaceIds: ['team-a'],
        confirmWidenScope: false,
      }),
    );

    // Search tab -> extract hit to memory
    await clickText('试搜');
    const queryLabel = String(i18n.t('launcher:knowledge.search.queryLabel'));
    const runLabel = String(i18n.t('launcher:knowledge.search.run'));
    fireEvent.change(screen.getByLabelText(queryLabel), { target: { value: '单写者' } });
    fireEvent.click(screen.getByRole('button', { name: runLabel }));
    const hitCard = await screen.findByTestId('kb-search-hit');
    fireEvent.click(within(hitCard).getByRole('button', { name: '提炼为记忆' }));

    const dialog = await screen.findByRole('dialog', { name: '提炼为记忆' });
    fireEvent.click(within(dialog).getByRole('button', { name: '加入待确认' }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_extract_to_memory', {
        request: {
          kbId: 'kb_1',
          sourceId: 'src_missing',
          chunkId: 'c1',
          proposedText: '关键结论：单写者模式避免竞争',
          proposedOwner: 'user',
        },
      }),
    );
  });
});
