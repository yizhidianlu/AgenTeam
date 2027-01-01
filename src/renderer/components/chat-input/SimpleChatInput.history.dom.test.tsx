import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { ToastProvider } from '@/components/Toast';
import SimpleChatInput from '../SimpleChatInput';
import { OrgModelNotice } from '@/features/account/OrgModelNotice';
import type { SimpleChatInputHandle, SimpleChatInputProps } from './types';

const fileServiceMocks = vi.hoisted(() => ({
  render: vi.fn(),
  deleteFile: vi.fn(async () => ({ success: true })),
  copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] as Array<{ targetPath: string }> })),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    isAvailable: true,
    readPreview: async () => ({ content: '<b>plain</b>' }),
    listSlashCommands: vi.fn(async () => ({ success: true, commands: [] })),
    importBase64Files: vi.fn(async () => ({ success: true, files: [] })),
    copyPaths: fileServiceMocks.copyPaths,
    addGitignore: vi.fn(async () => ({ success: true })),
    deleteFile: fileServiceMocks.deleteFile,
  }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => {
    fileServiceMocks.render();
    return {
      config: { chatSendShortcut: 'enter' },
      providers: [],
      projects: [],
      agentWorkspaces: [],
    };
  },
}));

vi.mock('@/components/chat-input/hooks/useMentionPicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat-input/hooks/useMentionPicker')>();
  return {
    ...actual,
    useMentionPicker: () => ({
      isSearching: false,
      loading: false,
      error: false,
      hasNoMatches: false,
      teamGroups: [],
      activeTeamKey: undefined,
      activeTeam: null,
      activePane: 'agents' as const,
      allOptions: [],
      selectedKey: undefined,
      select: vi.fn(),
      selectTeam: vi.fn(),
      switchPane: vi.fn(),
      move: vi.fn(),
      retry: vi.fn(),
      activateControl: vi.fn(),
    }),
  };
});

function renderComposer(props: Partial<SimpleChatInputProps> = {}) {
  const ref = createRef<SimpleChatInputHandle>();
  const onSend = vi.fn<SimpleChatInputProps['onSend']>(async () => true);
  const composer = () => (
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput ref={ref} isLoading={false} onSend={onSend} workspacePath="/workspace" providerAvailable {...props} />
      </ImagePreviewProvider>
    </ToastProvider>
  );
  const view = render(composer());
  return { ...view, ref, rerenderParent: () => view.rerender(composer()) };
}


describe('composer recovery', () => {
  it('mounts the notice inside the dock alongside review', () => {
    const { container, rerenderParent } = renderComposer({
      orgModelNotice: <OrgModelNotice fallback="model" onSwitch={vi.fn()} />,
      reviewPanel: <div data-testid="review" />,
    });
    const dock = container.querySelector('[data-composer-container]');
    expect(dock?.querySelector('[role="status"] button')).toBeTruthy();
    expect(screen.getByTestId('review').parentElement).toBe(dock);
    const notice = dock?.querySelector('[role="status"]');
    expect(notice?.nextElementSibling).toBe(screen.getByTestId('review'));
    expect(notice).toHaveClass('bg-[var(--paper)]');
    expect(notice?.querySelector('button')).toHaveClass('text-[var(--accent-text)]');
    const renders = fileServiceMocks.render.mock.calls.length;
    expect(renders).toBeGreaterThan(0);
    rerenderParent();
    expect(fileServiceMocks.render).toHaveBeenCalledTimes(renders);
  });

  it('keeps the notice above the joined task bar and composer', () => {
    const { container } = renderComposer({
      orgModelNotice: <OrgModelNotice />,
      cronTask: { status: 'running', intervalMinutes: 5, executionCount: 2, nextExecutionAt: '2026-12-25T14:30:00.000Z' },
    });
    const notice = container.querySelector('[data-composer-container] [role="status"]');
    const bar = container.querySelector('.composer-status-bar');
    const surface = container.querySelector('.composer-surface');
    expect(notice?.nextElementSibling).toBe(bar);
    expect(bar).toHaveClass('rounded-t-[var(--radius-composer)]', 'border-b-0');
    expect(bar?.nextElementSibling).toBe(surface);
    expect(surface).toHaveClass('rounded-t-none', 'border-t-0');
  });

  const path = 'agenteam_files/report 1.pdf';
  it('filters deleted copies from repeated native undo and allows reupload', async () => {
    const { ref, container } = renderComposer();
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    const upload = async () => {
      fileServiceMocks.copyPaths.mockResolvedValueOnce({ success: true, copiedFiles: [{ targetPath: path }] });
      await act(async () => { await ref.current?.processDroppedFilePaths?.(['/tmp/report 1.pdf']); });
      await waitFor(() => expect(ta.value).toContain(path));
      expect(container.querySelector('[data-mention-kind="file"]')).toBeTruthy();
    };
    await upload();
    const token = ta.value;
    ta.select();
    fireEvent.input(ta, { target: { value: '' }, inputType: 'deleteContentBackward' });
    fireEvent.input(ta, { target: { value: token }, inputType: 'insertFromPaste' });
    ta.setSelectionRange(token.length, token.length);
    fireEvent.keyDown(ta, { key: 'Backspace' });
    expect(ta.value).toBe('');
    expect(fileServiceMocks.deleteFile).toHaveBeenCalledExactlyOnceWith({ path, permanent: true });
    // jsdom lacks native history. Replay browser snapshots after uncancelled keys.
    for (const value of ['', token, '中文 ' + token + 'abc']) {
      expect(fireEvent.keyDown(ta, { key: 'z', ctrlKey: true })).toBe(true);
      fireEvent.input(ta, { target: { value }, inputType: 'historyUndo' });
      await act(async () => {});
      expect(ta.value).toBe(value.replace(token, ''));
      expect(container.querySelector('[data-mention-kind="file"]')).toBeNull();
    }
    expect(fileServiceMocks.copyPaths).toHaveBeenCalledTimes(1);
    await upload();
    fireEvent.input(ta, { target: { value: token }, inputType: 'historyUndo' });
    expect(ta.value).toBe(token);
  });

  it.each(['@src/App.tsx', '@src/components/', '@Session-id:5e2a9865-28b3-4846-8d50-c3dda95a7a9a'])(
    'keeps manual reference removal out of upload cleanup: %s', value => {
      fileServiceMocks.deleteFile.mockClear();
      renderComposer();
      const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(ta, { target: { value } });
      ta.setSelectionRange(ta.value.length, ta.value.length);
      expect(fireEvent.keyDown(ta, { key: 'Backspace' })).toBe(false);
      expect(ta.value).toBe('');
      expect(fireEvent.keyDown(ta, { key: 'z', ctrlKey: true })).toBe(true);
      expect(fileServiceMocks.deleteFile).not.toHaveBeenCalled();
    },
  );

  it('leaves ordinary text undo native', () => {
    renderComposer();
    const ta = screen.getByRole('textbox');
    for (const value of ['abc', 'abcdef @中文']) fireEvent.input(ta, { target: { value } });
    expect(fireEvent.keyDown(ta, { key: 'z', ctrlKey: true })).toBe(true);
  });
});
