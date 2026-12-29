/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import SimpleChatInput from './SimpleChatInput';
import { clearAllComposerDrafts } from './composerDraftStore';
import type { SlashCommand } from '../../../shared/slashCommands';

const fileServiceMocks = vi.hoisted(() => {
  const listSlashCommands = vi.fn<() => Promise<{ success: boolean; commands: SlashCommand[] }>>(
    async () => ({ success: true, commands: [] }),
  );
  const instance = {
    isAvailable: true,
    readPreview: async () => ({ content: '' }),
    listSlashCommands,
    importBase64Files: vi.fn(async () => ({ success: true, files: [] })),
    copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] })),
    addGitignore: vi.fn(async () => ({ success: true })),
    deletePath: vi.fn(async () => ({ success: true })),
  };
  return { listSlashCommands, instance };
});

vi.mock('@/context/ImagePreviewContext', () => ({
  useImagePreview: () => ({ openPreview: vi.fn() }),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

vi.mock('@/context/TabContext', () => ({
  useTabStateOptional: () => null,
  useTabCoreStateOptional: () => null,
  useTabStreamingStore: () => null,
  useTabApiOptional: () => null,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
  useToastOptional: () => null,
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: {
      chatSendShortcut: 'enter',
      defaultProviderId: null,
      providers: [],
    },
    providers: [],
    apiKeys: {},
    projects: [],
    updateConfig: vi.fn(),
  }),
}));

vi.mock('@/config/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      chatSendShortcut: 'enter',
      defaultProviderId: null,
      providers: [],
    },
    providers: [],
    apiKeys: {},
    projects: [],
    updateConfig: vi.fn(),
  }),
  useConfigOptional: () => null,
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => fileServiceMocks.instance,
}));

function typeSlash() {
  const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: '/', selectionStart: 1 } });
  return textarea;
}

describe('SimpleChatInput Antigravity slash command menu (#140)', () => {
  beforeEach(async () => {
    Element.prototype.scrollIntoView = vi.fn();
    clearAllComposerDrafts();
    fileServiceMocks.listSlashCommands.mockReset();
    fileServiceMocks.listSlashCommands.mockResolvedValue({ success: true, commands: [] });
    await i18n.changeLanguage('zh-CN');
  });

  it('Chat mode: shows /goal, custom commands, enabled skills, and native sdkSlashCommands without leaking Claude builtins', async () => {
    const workspaceSlashCommands: SlashCommand[] = [
      { name: 'BOOTSTRAP', description: '项目初始化命令', source: 'custom', scope: 'project' },
      { name: 'literature', description: '文献检索技能', source: 'skill', scope: 'user' },
      { name: 'plan', description: '本地同名 plan 技能', source: 'skill', scope: 'project' },
      { name: 'goal', description: '本地同名 goal 命令', source: 'custom', scope: 'project' },
      { name: 'context', description: 'Claude SDK builtin', source: 'builtin' },
    ];
    const sdkSlashCommands: SlashCommand[] = [
      { name: 'plan', description: 'Antigravity native plan', source: 'sdk' },
      { name: 'compact', description: 'Antigravity native compact', source: 'sdk' },
      { name: 'goal', description: 'Antigravity native goal', source: 'sdk' },
    ];

    render(
      <SimpleChatInput
        onSend={vi.fn(() => true)}
        isLoading={false}
        providerAvailable={true}
        workspacePath="/workspace"
        runtime="antigravity"
        showBuiltinSdkSlashCommands={false}
        workspaceSlashCommands={workspaceSlashCommands}
        sdkSlashCommands={sdkSlashCommands}
        onSlashAction={vi.fn()}
      />,
    );

    typeSlash();

    // /goal is shown once and ranked first.
    await waitFor(() => {
      expect(screen.getAllByText('/goal')).toHaveLength(1);
    });
    // Custom command & enabled skill are visible under Antigravity.
    expect(screen.getByText('/BOOTSTRAP')).toBeInTheDocument();
    expect(screen.getByText('/literature')).toBeInTheDocument();
    // Native commands are visible.
    expect(screen.getByText('/compact')).toBeInTheDocument();
    // Claude SDK builtin is filtered out.
    expect(screen.queryByText('/context')).toBeNull();

    // Native /plan wins over same-named local skill and appears only once with Antigravity CLI badge.
    const planItems = screen.getAllByText('/plan');
    expect(planItems).toHaveLength(1);
    expect(within(planItems[0].parentElement!).getByText('Antigravity CLI')).toBeInTheDocument();
    expect(screen.getByText('Antigravity native plan')).toBeInTheDocument();
    expect(screen.queryByText('本地同名 plan 技能')).toBeNull();

    // Non-colliding custom command and skill preserve their provenance (not overwritten as Antigravity CLI).
    const bootstrapHeader = screen.getByText('/BOOTSTRAP').parentElement!;
    expect(bootstrapHeader.textContent).not.toContain('Antigravity CLI');
    expect(bootstrapHeader.textContent).not.toContain('skill');

    const skillHeader = screen.getByText('/literature').parentElement!;
    expect(skillHeader).toContainElement(screen.getByText('skill'));
    expect(skillHeader.textContent).not.toContain('Antigravity CLI');
  });

  it('Launcher mode: loads workspace/global custom commands and skills under Antigravity without Claude builtins', async () => {
    fileServiceMocks.listSlashCommands.mockResolvedValue({
      success: true,
      commands: [
        { name: 'context', description: 'Claude builtin context', source: 'builtin' },
        { name: 'UPDATE_MEMORY', description: '记忆整理命令', source: 'custom', scope: 'project' },
        { name: 'officecli', description: 'Office 文档处理技能', source: 'skill', scope: 'user' },
      ],
    });

    render(
      <SimpleChatInput
        onSend={vi.fn(() => true)}
        isLoading={false}
        providerAvailable={true}
        workspacePath="/workspace"
        runtime="antigravity"
        showBuiltinSdkSlashCommands={false}
        onSlashAction={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(fileServiceMocks.listSlashCommands).toHaveBeenCalled();
    });

    typeSlash();

    await waitFor(() => {
      expect(screen.getByText('/UPDATE_MEMORY')).toBeInTheDocument();
    });
    expect(screen.getByText('/goal')).toBeInTheDocument();
    expect(screen.getByText('/officecli')).toBeInTheDocument();
    expect(screen.queryByText('/context')).toBeNull();
  });

  it('Builtin mode: preserves existing local-wins precedence on name collision', async () => {
    render(
      <SimpleChatInput
        onSend={vi.fn(() => true)}
        isLoading={false}
        providerAvailable={true}
        workspacePath="/workspace"
        runtime="builtin"
        showBuiltinSdkSlashCommands={true}
        workspaceSlashCommands={[
          { name: 'deploy', description: 'Local deploy command', source: 'custom' },
        ]}
        sdkSlashCommands={[
          { name: 'deploy', description: 'SDK deploy command', source: 'sdk' },
        ]}
        onSlashAction={vi.fn()}
      />,
    );

    typeSlash();

    await waitFor(() => {
      expect(screen.getByText('/deploy')).toBeInTheDocument();
    });
    expect(screen.getByText('Local deploy command')).toBeInTheDocument();
    expect(screen.queryByText('SDK deploy command')).toBeNull();
  });

  it('Antigravity menu-execution parity (#140 r1 P1-1): keeps Review visible, hides exact reserved review/init and fallback-native Plan before live native arrives', async () => {
    render(
      <SimpleChatInput
        onSend={vi.fn(() => true)}
        isLoading={false}
        providerAvailable={true}
        workspacePath="/workspace"
        runtime="antigravity"
        showBuiltinSdkSlashCommands={false}
        workspaceSlashCommands={[
          { name: 'review', description: 'Exact reserved review skill', source: 'skill', scope: 'project' },
          { name: 'Review', description: 'Custom capitalized Review command', source: 'custom', scope: 'project' },
          { name: 'init', description: 'Exact reserved init skill', source: 'skill', scope: 'user' },
          { name: 'Plan', description: 'Custom Plan conflicting with fallback native', source: 'custom', scope: 'project' },
        ]}
        sdkSlashCommands={[]}
        onSlashAction={vi.fn()}
      />,
    );

    typeSlash();

    await waitFor(() => {
      expect(screen.getByText('/Review')).toBeInTheDocument();
    });
    expect(screen.queryByText('/review')).toBeNull();
    expect(screen.queryByText('/init')).toBeNull();
    expect(screen.queryByText('/Plan')).toBeNull();
  });
});
