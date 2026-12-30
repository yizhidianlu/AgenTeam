import * as browser from '@/utils/browserMock';
import RuntimeSelector from '../RuntimeSelector';
import { invoke } from '@tauri-apps/api/core';
import { openExternal } from '@/utils/openExternal';
import { syncHubLlmCatalog } from '@/config/services/hubAccountService';
import { useRef, useState } from 'react';
import { attachOrgCatalog, requestOrgCatalog, useOrgSelection } from '@/features/account/orgCatalog';
import { act, renderHook, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  antigravityEffortChoicesForModel,
  mergeAntigravityCatalogModels,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  ChatModelPickerPopover,
  type ChatModelPickerPopoverProps,
  type ModelPickerGroup,
  type ModelPickerRuntimeControl,
} from './ChatModelPickerPopover';

function buildGroups(onSelect: ReturnType<typeof vi.fn>): ModelPickerGroup[] {
  return [
    {
      id: 'anthropic-sub',
      name: 'Claude',
      iconVendorHint: 'claude',
      models: [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('anthropic-sub', 'claude-opus-4-6'),
        },
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('anthropic-sub', 'claude-sonnet-4-6'),
        },
        {
          id: 'claude-haiku-4-5',
          name: 'Claude Haiku 4.5',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: null,
          select: () => onSelect('anthropic-sub', 'claude-haiku-4-5'),
        },
        {
          id: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high'],
          select: () => onSelect('anthropic-sub', 'claude-sonnet-4'),
        },
        {
          id: 'claude-3-7-sonnet',
          name: 'Claude 3.7 Sonnet',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'high'],
          select: () => onSelect('anthropic-sub', 'claude-3-7-sonnet'),
        },
        {
          id: 'claude-3-5-haiku',
          name: 'Claude 3.5 Haiku',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: null,
          select: () => onSelect('anthropic-sub', 'claude-3-5-haiku'),
        },
      ],
    },
    {
      id: 'moonshot-api',
      name: 'Moonshot Kimi',
      iconVendorHint: 'kimi',
      models: [
        {
          id: 'kimi-k2',
          name: 'Kimi K2',
          groupId: 'moonshot-api',
          groupName: 'Moonshot Kimi',
          effortChoices: null,
          select: () => onSelect('moonshot-api', 'kimi-k2'),
        },
        {
          id: 'kimi-k2.5',
          name: 'Kimi K2.5',
          groupId: 'moonshot-api',
          groupName: 'Moonshot Kimi',
          effortChoices: null,
          select: () => onSelect('moonshot-api', 'kimi-k2.5'),
        },
      ],
    },
    {
      id: 'openai-api',
      name: 'OpenAI',
      iconVendorHint: 'openai',
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          groupId: 'openai-api',
          groupName: 'OpenAI',
          effortChoices: ['low', 'medium', 'high', 'xhigh'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('openai-api', 'gpt-5.4'),
        },
      ],
    },
  ];
}

function PickerHarness(
  props: Omit<ChatModelPickerPopoverProps, 'anchorRef' | 'open' | 'onClose'> & {
    initialOpen?: boolean;
  },
) {
  const { initialOpen = true, ...rest } = props;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button ref={anchorRef} type="button" onClick={() => setOpen(v => !v)}>
        Trigger
      </button>
      <ChatModelPickerPopover
        {...rest}
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

describe('ChatModelPickerPopover', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
  });

  it('renders all standard effort levels in English in zh-CN', () => {
    const groups = buildGroups(vi.fn());
    const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'];
    groups[0].models[0].effortChoices = levels;
    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="medium"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const group = screen.getByRole('group', { name: '推理强度' });
    expect(levels.map(level => group.querySelector(`[data-effort="${level}"]`)?.textContent))
      .toEqual(['Off', 'Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max', 'Persistent']);
    expect(group).not.toHaveTextContent(/关闭|极低|低|中|高|超高|最高|持久/);
  });

  function renderSevenModels(selectedModelId = 'claude-opus-4-6') {
    const groups = buildGroups(vi.fn());
    groups[0].models.push({
      id: 'seventh', name: 'Seventh model', groupId: 'anthropic-sub', groupName: 'Claude',
      effortChoices: null, select: vi.fn(),
    });
    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId={selectedModelId}
        reasoningEffort="high"
        onReasoningEffortChange={vi.fn()}
      />,
    );
    return groups[0].models;
  }

  it('shows the first six models and reveals the seventh on expansion', async () => {
    const user = userEvent.setup();
    const models = renderSevenModels();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible());
    for (const { name } of models.slice(0, 6)) {
      expect(screen.getByRole('button', { name })).toBeVisible();
    }
    expect(screen.queryByRole('button', { name: 'Seventh model' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开更多' }));
    expect(screen.getByRole('button', { name: 'Seventh model' })).toBeVisible();
    expect(screen.getByRole('button', { name: '收起' })).toBeVisible();
  });

  it('automatically expands when the seventh model is selected', async () => {
    renderSevenModels('seventh');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Seventh model' })).toBeVisible());
    expect(screen.getByRole('button', { name: '收起' })).toBeVisible();
  });

  it('switches providers via left rail without favorites, shows all six models, and updates right reasoning column live', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onEffort = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="high"
        onReasoningEffortChange={onEffort}
        showProviderSettings
        onOpenProviderSettings={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'open');
    expect(panel).toHaveClass('composer-popover');
    expect(panel.querySelector('[role="toolbar"][aria-orientation="vertical"] button[aria-pressed] :is(svg,img)')).not.toBeNull();

    // Model search box and runtime header are absent when runtimeControl is not provided
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(document.querySelector('[data-runtime-picker-header]')).not.toBeInTheDocument();

    // Favorites button and star buttons are completely absent
    expect(screen.queryByRole('button', { name: /收藏/ })).not.toBeInTheDocument();

    expect(screen.getByText('Claude')).toHaveClass('text-[var(--ink-muted)]');
    const selected = screen.getByRole('button', { name: 'Claude Opus 4.6' });
    expect(selected.querySelector('svg[class*="--accent"]')).not.toBeNull();

    // All six models fit without folding.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible());
    for (const { name } of groups[0].models) {
      expect(screen.getByRole('button', { name })).toBeVisible();
    }
    expect(screen.queryByRole('button', { name: '展开更多' })).not.toBeInTheDocument();

    // Right column reflects Claude Opus 4.6 efforts directly
    const efforts = screen.getByRole('group', { name: '推理强度' });
    expect(within(efforts).getByText('Max')).toBeVisible();
    expect(within(efforts).getByText('XHigh')).toBeVisible();

    // Hovering another model (including a non-reasoning model) NEVER mutates the right column
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Claude Haiku 4.5' }).parentElement!);
    expect(panel).toHaveAttribute('data-right-column', 'open');
    expect(panel.className).toContain('w-[536px]');
    expect(panel.className).not.toContain('transition-[width]');
    const rightColumn = document.querySelector('[data-reasoning-column]')!;
    expect(rightColumn).toHaveAttribute('data-reasoning-state', 'available');
    expect(within(rightColumn as HTMLElement).getByText('Max')).toBeVisible();

    // Two-step confirmation: Step 1 click GPT-5.4 locks it without committing or closing
    await user.click(screen.getByRole('button', { name: 'OpenAI' }));
    const gptBtn = screen.getByRole('button', { name: 'GPT-5.4' });
    await user.click(gptBtn);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onEffort).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();
    expect(gptBtn).toHaveAttribute('data-staged-model-row', '');
    expect(gptBtn).toHaveAttribute('aria-expanded', 'true');
    const stagedColumn = document.querySelector('[data-reasoning-column]');
    expect(stagedColumn).toHaveAttribute('data-reasoning-state', 'available');
    expect(stagedColumn).toHaveAttribute('data-reasoning-staged', 'true');
    const gptEfforts = screen.getByRole('group', { name: '推理强度' });
    expect(within(gptEfforts).queryByText('Max')).not.toBeInTheDocument();

    // Step 2 click effort commits model + effort and closes the popover
    await user.click(within(gptEfforts).getByRole('button', { name: 'XHigh' }));
    expect(onSelect).toHaveBeenCalledWith('openai-api', 'gpt-5.4');
    expect(onEffort).toHaveBeenCalledWith('xhigh');
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();
  });

  it('keeps stable 3-column width when active model lacks reasoning in a mixed catalog, and localizes unavailable state', async () => {
    const onSelect = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="moonshot-api"
        selectedModelId="kimi-k2"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'open');
    expect(panel.className).toContain('w-[536px]');
    expect(panel.className).not.toContain('transition-[width]');
    const rightColumn = document.querySelector('[data-reasoning-column]')!;
    expect(rightColumn).toHaveAttribute('data-reasoning-state', 'unavailable');
    await waitFor(() => expect(within(rightColumn as HTMLElement).getByText('不可调节')).toBeVisible());
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kimi K2' })).toBeVisible();

    await i18n.changeLanguage('en-US');
    await waitFor(() => expect(within(rightColumn as HTMLElement).getByText('Not configurable')).toBeVisible());
  });

  it('collapses right column to 2-column width when no model in any group supports reasoning effort', async () => {
    const onSelect = vi.fn();
    const nonReasoningGroups: ModelPickerGroup[] = [buildGroups(onSelect)[1]!];

    render(
      <PickerHarness
        groups={nonReasoningGroups}
        selectedGroupId="moonshot-api"
        selectedModelId="kimi-k2"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'collapsed');
    expect(panel.className).toContain('w-[342px]');
    expect(document.querySelector('[data-reasoning-column]')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kimi K2' })).toBeVisible());
  });

  it('locks reasoning column on model click (immune to hover), allows switching staged models, and one-click selects non-reasoning models', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onEffort = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="high"
        onReasoningEffortChange={onEffort}
      />,
    );

    const rightColumn = document.querySelector('[data-reasoning-column]') as HTMLElement;

    // Step 1: Click Sonnet 4.6 (low/medium/high, no 最高) -> stages without committing or closing
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Sonnet 4.6' })).toBeVisible());
    const sonnetBtn = screen.getByRole('button', { name: 'Claude Sonnet 4.6' });
    await user.click(sonnetBtn);
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();
    expect(sonnetBtn).toHaveAttribute('data-staged-model-row', '');
    expect(within(rightColumn).queryByText('Max')).not.toBeInTheDocument();

    // Hovering other models or leaving the panel never changes the staged model in the right column
    await user.hover(screen.getByRole('button', { name: 'Claude Haiku 4.5' }));
    await user.hover(screen.getByRole('button', { name: 'Claude Opus 4.6' }));
    await user.hover(screen.getByRole('button', { name: 'Trigger' }));
    expect(within(rightColumn).queryByText('Max')).not.toBeInTheDocument();
    expect(within(rightColumn).getByText('Sonnet 4.6')).toBeVisible();

    // Clicking another reasoning-capable model switches the staged target seamlessly without closing
    await user.click(screen.getByRole('button', { name: 'OpenAI' }));
    const gptBtn = screen.getByRole('button', { name: 'GPT-5.4' });
    await user.click(gptBtn);
    expect(onSelect).not.toHaveBeenCalled();
    expect(gptBtn).toHaveAttribute('data-staged-model-row', '');
    expect(screen.getByRole('button', { name: 'XHigh' })).toBeVisible();

    // Clicking a non-reasoning model while staged commits immediately in one click (clears staged state)
    await user.click(screen.getByRole('button', { name: 'Moonshot Kimi' }));
    await user.click(screen.getByRole('button', { name: 'Kimi K2' }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('moonshot-api', 'kimi-k2');
    expect(onEffort).not.toHaveBeenCalled();
    expect(document.querySelector('[data-staged-model-row]')).not.toBeInTheDocument();
  });

  it('commits reasoning-capable model via keyboard two-step navigation (Arrow + Enter -> Arrow + Enter)', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onEffort = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="high"
        onReasoningEffortChange={onEffort}
      />,
    );

    const opusBtn = await screen.findByRole('button', { name: 'Claude Opus 4.6' });
    opusBtn.focus();

    // ArrowDown highlights and focuses Claude Sonnet 4.6
    await user.keyboard('{ArrowDown}');
    const sonnetBtn = screen.getByRole('button', { name: 'Claude Sonnet 4.6' });
    expect(sonnetBtn).toHaveFocus();

    // Enter on Sonnet 4.6 stages it (step 1) without closing and moves focus to the right column
    await user.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();
    expect(sonnetBtn).toHaveAttribute('data-staged-model-row', '');

    const rightColumn = document.querySelector('[data-reasoning-column]') as HTMLElement;
    const defaultBtn = rightColumn.querySelector<HTMLButtonElement>('button[data-effort="default"]')!;
    await waitFor(() => expect(defaultBtn).toHaveFocus());

    // ArrowDown to 'Low' and Enter confirms step 2 and closes
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('anthropic-sub', 'claude-sonnet-4-6');
    expect(onEffort).toHaveBeenCalledExactlyOnceWith('low');
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Trigger' })).toHaveFocus();
  });

  it('keeps one-click selection in Settings mode when onReasoningEffortChange is omitted', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
      />,
    );

    expect(document.querySelector('[data-reasoning-column]')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Claude Sonnet 4.6' }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('anthropic-sub', 'claude-sonnet-4-6');
    expect(document.querySelector('[data-staged-model-row]')).not.toBeInTheDocument();
  });

  it('renders runtime switcher in the center header instead of model search, switches runtime without closing picker, and handles Escape layers cleanly', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onRuntimeChange = vi.fn();
    const onRuntimeDetectAgain = vi.fn();
    const groups = buildGroups(onSelect);
    const runtimeDetections: ModelPickerRuntimeControl['runtimeDetections'] = {
      builtin: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true, version: '1.0.0' },
      codex: { installed: true, version: '1.0.0' },
    };

    function SwitchablePickerHarness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(true);
      const [runtime, setRuntime] = useState<ModelPickerRuntimeControl['runtime']>('builtin');
      const activeGroups: ModelPickerGroup[] = runtime === 'codex'
        ? [
            {
              id: 'system-codex',
              name: 'Codex CLI',
              iconVendorHint: 'openai',
              models: [
                {
                  id: 'gpt-5.4',
                  name: 'GPT-5.4 Codex',
                  groupId: 'system-codex',
                  groupName: 'Codex CLI',
                  effortChoices: ['low', 'high'],
                  select: () => onSelect('system-codex', 'gpt-5.4'),
                },
              ],
            },
            ...groups,
          ]
        : groups;
      return (
        <div>
          <button ref={anchorRef} type="button" onClick={() => setOpen(v => !v)}>
            Trigger
          </button>
          <ChatModelPickerPopover
            open={open}
            anchorRef={anchorRef}
            onClose={() => setOpen(false)}
            groups={activeGroups}
            selectedGroupId={runtime === 'codex' ? 'system-codex' : 'anthropic-sub'}
            selectedModelId={runtime === 'codex' ? 'gpt-5.4' : 'claude-opus-4-6'}
            reasoningEffort="default"
            onReasoningEffortChange={vi.fn()}
            runtimeControl={{
              runtime,
              runtimeDetections,
              onRuntimeDetectAgain,
              onRuntimeChange: (next) => {
                onRuntimeChange(next);
                setRuntime(next);
              },
            }}
          />
        </div>
      );
    }

    render(<SwitchablePickerHarness />);

    // Search input is completely removed
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();

    // Runtime header replaces search bar in the center column
    const runtimeHeader = document.querySelector('[data-runtime-picker-header]') as HTMLElement;
    expect(runtimeHeader).toBeInTheDocument();
    const runtimeTrigger = within(runtimeHeader).getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    expect(runtimeTrigger).toHaveTextContent('Claude Agent SDK');

    // Compact re-detect icon button works without closing the picker
    await user.click(within(runtimeHeader).getByRole('button', { name: '重新检测' }));
    expect(onRuntimeDetectAgain).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();

    // Opening runtime menu and pressing Escape closes only the inner runtime menu
    await user.click(runtimeTrigger);
    expect(screen.getByText('内置 Agent 运行环境')).toBeVisible();
    expect(screen.getByText('外部 CLI')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByText('外部 CLI')).not.toBeInTheDocument();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();

    // Selecting Codex CLI switches runtime, keeps model picker open, and updates visible models immediately
    await user.click(runtimeTrigger);
    await user.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(onRuntimeChange).toHaveBeenCalledExactlyOnceWith('codex');
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'GPT-5.4 Codex' })).toBeVisible());

    // Pressing Escape when runtime dropdown is closed dismisses the outer model picker
    await user.keyboard('{Escape}');
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();
  });

  it('keeps the runtime switcher accessible when the active runtime has zero provider groups', async () => {
    render(
      <PickerHarness
        groups={[]}
        reasoningEffort="default"
        onSetupProvider={vi.fn()}
        runtimeControl={{
          runtime: 'builtin',
          runtimeDetections: {
            builtin: { installed: true },
            antigravity: { installed: true },
            'claude-code': { installed: false },
            codex: { installed: false },
          },
          onRuntimeChange: vi.fn(),
        }}
      />,
    );

    expect(document.querySelector('[data-runtime-picker-header]')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)')).toBeVisible());
    expect(screen.getByRole('button', { name: '请先设置模型服务 →' })).toBeVisible();
  });

  it('renders optional topAction in the center header and dismisses the popover after selection', async () => {
    const user = userEvent.setup();
    const onAutoSelect = vi.fn();
    render(
      <PickerHarness
        groups={buildGroups(vi.fn())}
        reasoningEffort="default"
        topAction={{
          label: '自动选择',
          selected: true,
          onSelect: onAutoSelect,
        }}
      />,
    );

    const topAction = document.querySelector('[data-picker-top-action]') as HTMLElement;
    expect(topAction).toBeInTheDocument();
    const btn = within(topAction).getByRole('button', { name: '自动选择' });
    expect(btn).toHaveAttribute('aria-current', 'true');
    await user.click(btn);
    expect(onAutoSelect).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();
  });

  it('supports Ctrl+1..4 quick selection while open and triggers provider settings from left rail', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onOpenSettings = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
        showProviderSettings
        onOpenProviderSettings={onOpenSettings}
      />,
    );

    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    expect(onSelect).toHaveBeenCalledWith('anthropic-sub', 'claude-sonnet-4-6');

    await user.click(screen.getByRole('button', { name: '管理自定义模型服务' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it('falls back to an available tab when a saved subscription has only a setup notice', async () => {
    const groups = [buildGroups(vi.fn())[0]!, {
      id: 'antigravity-cli', name: 'Antigravity', iconVendorHint: 'antigravity',
      notice: <div>Sign in</div>, urgentBanner: <div>Update CLI</div>, models: [],
    }];
    render(<PickerHarness groups={groups} selectedGroupId="antigravity-cli"
      reasoningEffort="default" onReasoningEffortChange={vi.fn()} />);
    expect(await screen.findByText('Claude Opus 4.6')).toBeVisible();
    expect(screen.queryByText(/Antigravity|Sign in|Update CLI/)).toBeNull();
  });

  it('renders an organization group with the official DeepSeek marks on the rail and model rows', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const groups: ModelPickerGroup[] = [
      buildGroups(onSelect)[0]!,
      {
        id: 'org:eentmzk',
        name: 'EENT 麻醉科',
        iconVendorHint: 'DeepSeek EENT 麻醉科 deepseek-chat',
        iconVendorName: 'DeepSeek',
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            groupId: 'org:eentmzk',
            groupName: 'EENT 麻醉科',
            effortChoices: null,
            select: () => onSelect('org:eentmzk', 'deepseek-chat'),
          },
        ],
      },
    ];

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const railButton = await screen.findByRole('button', { name: 'EENT 麻醉科' });
    expect(railButton.querySelector('[data-vendor="deepseek"]')).not.toBeNull();

    await user.click(railButton);
    const modelRow = screen.getByRole('button', { name: 'DeepSeek Chat' });
    expect(modelRow.querySelector('[data-vendor="deepseek"]')).not.toBeNull();
    expect(screen.getByText('EENT 麻醉科')).toBeVisible();
  });

  it('shows selectable reasoning efforts for hot Antigravity models merged with cold fallback and keeps Orchestrator non-adjustable', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const coldFallback = normalizeAntigravityRuntimeModels([
      { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
      { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
      { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
      { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
      { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)' },
      { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
      { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
      { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
    ]);
    const hotCatalog = [
      { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isCurrent: true, supportedReasoningEfforts: [] },
      { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
      { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
    ];
    const merged = mergeAntigravityCatalogModels(hotCatalog, coldFallback);

    const groups: ModelPickerGroup[] = [
      {
        id: 'antigravity-cli',
        name: 'Antigravity',
        iconVendorHint: 'antigravity',
        models: merged.map((model) => ({
          id: model.value,
          name: model.displayName,
          groupId: 'antigravity-cli',
          groupName: 'Antigravity',
          effortChoices: antigravityEffortChoicesForModel(merged, model.value),
          defaultReasoningEffort: model.defaultReasoningEffort,
          select: () => onSelect('antigravity-cli', model.value),
        })),
      },
    ];

    const { unmount } = render(
      <PickerHarness
        groups={groups}
        selectedGroupId="antigravity-cli"
        selectedModelId="gemini-4-neon"
        reasoningEffort="high"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    await screen.findByText('Gemini 4 Neon');
    const panel = document.querySelector('[data-model-picker-panel="true"]') as HTMLElement;
    expect(panel).not.toBeNull();
    // Selected Gemini 4 Neon should show 4-tier effort choices (not "不可调节")
    expect(within(panel).queryByText('不可调节')).toBeNull();
    expect(panel.querySelector('[data-effort="xhigh"]')).not.toBeNull();

    // Clicking non-current Gemini 4 Carbon stages it and shows 3-tier efforts (low/medium/high, no xhigh)
    await user.click(within(panel).getByRole('button', { name: 'Gemini 4 Carbon' }));
    expect(within(panel).queryByText('不可调节')).toBeNull();
    expect(panel.querySelector('[data-effort="high"]')).not.toBeNull();
    expect(panel.querySelector('[data-effort="xhigh"]')).toBeNull();

    // Clicking 0-tier Orchestrator (Neon) commits directly (no reasoning tiers to stage)
    await user.click(within(panel).getByRole('button', { name: 'Orchestrator (Neon)' }));
    expect(onSelect).toHaveBeenCalledWith('antigravity-cli', 'gemini-pro-orchestrator-neon');

    // When 0-tier Orchestrator (Neon) is the active selected model, right column shows "不可调节"
    unmount();
    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="antigravity-cli"
        selectedModelId="gemini-pro-orchestrator-neon"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );
    const orchPanel = document.querySelector('[data-model-picker-panel="true"]') as HTMLElement;
    expect(orchPanel).not.toBeNull();
    await waitFor(() => expect(within(orchPanel).getByText('不可调节')).toBeVisible());
  });
});

vi.mock('@/config/services/hubAccountService', () => ({
  syncHubLlmCatalog: vi.fn().mockResolvedValue(undefined),
  getHubAccountStatus: async () => ({ state: 'signedIn', baseUrl: 'hub', generation: 1, userId: 'u',
    teams: [{ id: '1', slug: 'acme' }] }),
  setHubCatalogForeground: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/features/account/accountStore', () => ({
  ...(() => {
    const snapshot = { status: { state: 'signedIn', baseUrl: 'hub', generation: 1, userId: 'u' }, orgIcons: {} };
    return { getAccountSnapshot: () => snapshot, subscribeAccount: () => vi.fn(), retainAccountProjection: () => vi.fn() };
  })(),
}));

describe('organization catalog', () => {
  const sync = vi.mocked(syncHubLlmCatalog);
  const refresh = () => document.querySelector<HTMLButtonElement>('[data-model-picker-catalog-refresh]');
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  function show(org = true, runtimeControl?: ModelPickerRuntimeControl, effort = false, hidden = false) {
    const personal = buildGroups(vi.fn())[0]!;
    const acme: ModelPickerGroup = {
      id: 'org:acme', name: 'Acme', iconVendorHint: 'acme',
      models: [{
        id: 'acme-model', groupId: 'org:acme', groupName: 'Acme', name: 'Acme Model',
        effortChoices: effort ? ['low', 'high'] : null,
        hideReasoningEffort: hidden, select: vi.fn(),
      }],
    };
    const selected = org ? acme : personal;
    render(<PickerHarness groups={[personal, acme]} runtimeControl={runtimeControl}
      selectedGroupId={selected.id} selectedModelId={selected.models[0]!.id}
      reasoningEffort="medium" onReasoningEffortChange={vi.fn()} />);
  }

  beforeEach(async () => {
    sync.mockReset().mockResolvedValue(undefined);
    await i18n.changeLanguage('zh-CN');
  });

  it('verifies the post-open projection and keeps the listed model usable', async () => {
    const providers = [{ id: 'org:acme', teamId: '1', primaryModel: 'acme-model',
      models: [{ model: 'acme-model', hideReasoningEffort: true }] }];
    let loaded = false;
    const stop = attachOrgCatalog(async () => loaded ? providers : []);
    try {
      await requestOrgCatalog();
      sync.mockClear();
      loaded = true;
      show(false);
      const { result } = renderHook(() => useOrgSelection(providers, 'org:acme', 'acme-model', 'high', false));
      await waitFor(() => expect(result.current.effort).toBeUndefined());
      expect(result.current.blocked).toBe(false);
      expect(sync.mock.calls).toEqual([[true]]);
    } finally { act(stop); }
  });

  it('forces sync on opening an organization', async () => {
    show();
    await waitFor(() => expect(sync).toHaveBeenCalledWith(true));
  });

  it('checks once on personal open, never on tab changes', async () => {
    show(false);
    click('Claude');
    expect(refresh()).toBeNull();
    await vi.dynamicImportSettled();
    expect(sync).toHaveBeenCalledOnce();
    click('Acme');
    await waitFor(() => expect(sync).toHaveBeenCalledWith(true));
    click('Claude');
    click('Acme');
    await vi.dynamicImportSettled();
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('refreshes once again on reopening even within 800ms', async () => {
    show(false);
    await waitFor(() => expect(sync).toHaveBeenCalledOnce());
    click('Trigger');
    click('Trigger');
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  });

  it('forces sync alongside runtime detection', async () => {
    const onRuntimeDetectAgain = vi.fn();
    show(false, { runtime: 'builtin', onRuntimeChange: vi.fn(), onRuntimeDetectAgain,
      runtimeDetections: { builtin: { installed: true }, codex: { installed: false },
        antigravity: { installed: false }, 'claude-code': { installed: false } } });
    click('重新检测');
    expect(onRuntimeDetectAgain).toHaveBeenCalledOnce();
    await waitFor(() => expect(sync).toHaveBeenCalledWith(true));
  });

  it('lets Chat refresh immediately after automatic sync', async () => {
    show();
    expect(refresh()).toHaveAccessibleName('重新加载');
    await waitFor(() => expect(sync).toHaveBeenCalledOnce());
    fireEvent.click(refresh()!);
    await waitFor(() => expect(sync).toHaveBeenNthCalledWith(2, true));
  });

  it('shares pending requests and releases the spinner on completion', async () => {
    let finish!: () => void;
    sync.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    show();
    await waitFor(() => expect(sync).toHaveBeenCalledOnce());
    fireEvent.click(refresh()!);
    fireEvent.click(refresh()!);
    await vi.dynamicImportSettled();
    expect(sync).toHaveBeenCalledOnce();
    expect(refresh()!.querySelector('.animate-spin')).toBeInTheDocument();
    finish();
    await waitFor(() => expect(refresh()!.querySelector('.animate-spin')).toBeNull());
    fireEvent.click(refresh()!);
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  });

  it('keeps the picker usable after IPC rejection', async () => {
    sync.mockRejectedValueOnce(new Error('offline'));
    show();
    await waitFor(() => expect(sync).toHaveBeenCalledOnce());
    await waitFor(() => expect(refresh()!.querySelector('.animate-spin')).toBeNull());
    click('Claude');
    expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible();
  });

  it.each([true, false])('limits unresolved settings fallback to the initial tab (automatic=%s)', automatic => {
    render(<PickerHarness groups={buildGroups(vi.fn())}
      selectedGroupId={automatic ? undefined : 'antigravity-cli'}
      selectedModelId={automatic ? undefined : 'neon-high'}
      activeEffortChoices={automatic ? null : ['high']}
      reasoningEffort="default" onReasoningEffortChange={vi.fn()} />);
    const column = () => document.querySelector('[data-reasoning-column]');
    expect(column()).toHaveAttribute('data-reasoning-state', automatic ? 'unavailable' : 'available');
    if (!automatic) expect(column()?.querySelector('[data-effort="high"]')).toBeInTheDocument();
    click('OpenAI');
    expect(column()).toBeNull();
    click('Claude');
    expect(column()).toBeNull();
  });

  it.each(['matched', 'missing', 'mixed', 'staged', 'duplicate'])('isolates Neon High from Acme (%s)', async scenario => {
    const select = vi.fn();
    const change = vi.fn();
    const neon = {
      id: 'neon-high', name: 'Gemini Neon High', groupId: 'antigravity-cli', groupName: 'Antigravity',
      effortChoices: ['low', 'medium', 'high', 'xhigh'], select: vi.fn(),
    };
    const hidden = {
      id: 'private', name: 'Private', groupId: 'org:acme', groupName: 'Acme',
      hideReasoningEffort: true, effortChoices: scenario === 'mixed' ? ['high'] : null, select,
    };
    const adjustable = { ...hidden, id: 'shared', name: 'Shared', hideReasoningEffort: false,
      effortChoices: ['low'], select: vi.fn() };
    const mixed = ['mixed', 'staged', 'duplicate'].includes(scenario);
    render(<PickerHarness groups={[
      { id: neon.groupId, name: neon.groupName, iconVendorHint: 'google', models: [neon] },
      { id: hidden.groupId, name: hidden.groupName, iconVendorHint: 'acme',
        models: mixed ? [hidden, adjustable] : [hidden] },
    ]} selectedGroupId={neon.groupId}
      selectedModelId={scenario === 'missing' ? 'unknown' : scenario === 'duplicate' ? 'shared' : neon.id}
      activeModelDisplayName={neon.name} activeEffortChoices={neon.effortChoices}
      reasoningEffort="high" onReasoningEffortChange={change} />);
    if (scenario === 'staged') click(neon.name);
    click('Acme');
    expect(document.querySelector('[data-reasoning-column]')).toBeNull();
    if (scenario === 'staged') {
      click('Antigravity');
      expect(document.querySelector('[data-staged-model-row]')).toBeNull();
      await waitFor(() => expect(document.querySelector('[data-effort="xhigh"]')).toBeVisible());
      click('Acme');
      click('Shared');
      expect(document.querySelector('[data-effort="xhigh"]')).toBeNull();
      fireEvent.click(document.querySelector('[data-effort="low"]')!);
      expect(adjustable.select).toHaveBeenCalledOnce();
      expect(change).toHaveBeenCalledWith('low');
    } else {
      click('Private');
      expect(select).toHaveBeenCalledOnce();
      expect(change).not.toHaveBeenCalled();
      expect(document.querySelector('[data-reasoning-column]')).toBeNull();
    }
  });

  it('hides personal effort on an organization tab and restores it on return', async () => {
    show(false);
    const panel = document.querySelector('[data-model-picker-panel]');
    click('Acme');
    expect(panel).toHaveAttribute('data-right-column', 'collapsed');
    expect(document.querySelector('[data-reasoning-column]')).toBeNull();
    click('Claude');
    expect(panel).toHaveAttribute('data-right-column', 'open');
    await waitFor(() => expect(screen.getByRole('group', { name: '推理强度' })).toBeVisible());
  });

  it.each([true, false])('respects hideReasoningEffort=%s on capable organization models', hidden => {
    show(true, undefined, true, hidden);
    expect(document.querySelector('[data-model-picker-panel]')).toHaveAttribute(
      'data-right-column', hidden ? 'collapsed' : 'open');
  });
});

const catalog = vi.hoisted(() => ({ readiness: 'ready', refresh: vi.fn() }));
vi.mock('@/hooks/useAntigravityCatalog', () => ({ useAntigravityCatalog: () => catalog }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/openExternal', () => ({ openExternal: vi.fn() }));

describe.each(['picker', 'panel', 'launcher'] as const)('Antigravity %s', variant => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    vi.clearAllMocks();
  });

  afterEach(() => { vi.restoreAllMocks(); });

  async function showRuntime(readiness: string) {
    catalog.readiness = readiness;
    const retry = vi.fn();
    const change = vi.fn();
    const detections = {
      builtin: { installed: true },
      codex: { installed: false },
      'claude-code': { installed: false },
      antigravity: { installed: readiness !== 'not_installed',
        reason: readiness === 'protocol_outdated' ? 'protocol-mismatch' as const : undefined },
    };
    if (variant === 'picker') {
      render(<PickerHarness groups={[]} reasoningEffort="default" onSetupProvider={vi.fn()}
        runtimeControl={{ runtime: 'builtin', runtimeDetections: detections,
          onRuntimeChange: change, onRuntimeDetectAgain: retry }} />);
    } else {
      render(<RuntimeSelector variant={variant} value="builtin" detections={detections}
        onChange={change} onDetectAgain={retry} />);
    }
    vi.spyOn(browser, 'isTauriEnvironment').mockReturnValue(true);
    fireEvent.click(await screen.findByTitle(/^Runtime:/));
    const row = await screen.findByTitle('Antigravity CLI');
    return { row, retry, change };
  }

  it.each([
    ['not_installed', '未安装', '安装', 'install'],
    ['protocol_outdated', '需更新', '更新', 'update'],
    ['auth_required', '未登录', '登录', 'login'],
  ])('handles %s through the desktop CLI', async (state, status, label, action) => {
    const { row, retry } = await showRuntime(state);
    const button = screen.getByRole('button', { name: label });
    expect(row).toHaveTextContent(status);
    expect(row).toBeDisabled();
    const pending = Promise.withResolvers<void>();
    vi.mocked(invoke).mockReturnValueOnce(pending.promise);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(invoke).toHaveBeenCalledWith('cmd_antigravity_cli_action', { action });
    expect(openExternal).not.toHaveBeenCalled();
    pending.resolve();
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(catalog.refresh).toHaveBeenCalledTimes(1);
  });

  it('allows selection when ready', async () => {
    const { row, change } = await showRuntime('ready');
    expect(row).not.toHaveTextContent('未登录');
    expect(screen.queryByRole('button', { name: /^(登录|安装|更新)$/ })).toBeNull();
    fireEvent.click(row);
    expect(change).toHaveBeenCalledWith('antigravity');
  });
});
