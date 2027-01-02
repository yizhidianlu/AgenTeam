import { createRef } from 'react';
import type { DirectoryPanelHandle } from './types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TreeListItem, VisibleTreeRow } from '../workspace-tree/treeTypes';
import { LiteratureHost, LiteratureCards } from '@/features/literature/LiteratureHost';
import DirectoryPanel from './DirectoryPanel';

vi.mock('@/api/literatureV2', () => ({
  fetchLiteratureLedger: async () => ({ success: true, index: { entries: [
    { bibKey: 'test', title: 'Paper', authors: [], localMdPath: '/workspace/papers/test.md' },
  ] } }),
  fetchLiteratureJobs: async () => ({ success: true, jobs: [{ job: {
    workspaceDir: '/workspace', sessionId: 's', jobId: 'j', kind: 'single', status: 'completed',
    items: [{ itemId: 'i', status: 'completed', bibKey: 'test' }],
  } }] }),
}));

const mocks = vi.hoisted(() => ({
  files: {
    isAvailable: true,
    dirTree: vi.fn(),
    gitBranch: vi.fn().mockResolvedValue({ branch: null }),
    readPreview: vi.fn(),
  },
}));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => mocks.files }));
vi.mock('@/context/TabContext', () => ({ useTabApi: () => ({}) }));
vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/hooks/useWorkspaceChangeSignal', () => ({ useWorkspaceChangeSignal: () => 0 }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn() }) }));
// Replace virtual layout, while exercising the actual directory click/routing.
vi.mock('../workspace-tree/WorkspaceTreeViewport', () => ({
  WorkspaceTreeViewport: ({ items, onRowClick }: {
    items: TreeListItem[];
    onRowClick: (row: VisibleTreeRow, event: React.MouseEvent) => void;
  }) => <>{items.map(item => item.kind === 'node' &&
    <button key={item.row.path} onClick={event => onRowClick(item.row, event)}>{item.row.data.name}</button>)}</>,
}));

describe('directory preview delegation', () => {
  beforeEach(() => {
    mocks.files.readPreview.mockClear();
    mocks.files.dirTree.mockResolvedValue({
      root: '/workspace', summary: { totalFiles: 1, totalDirs: 0 }, truncated: false,
      tree: { id: 'root', name: 'workspace', path: '', type: 'dir', children: [
        { id: 'report', name: 'report.html', path: 'report.html', type: 'file' },
      ] },
    });
    mocks.files.readPreview.mockRejectedValue('max 2 MiB');
  });

  it.each(['工作区', '团队看板', '返回工作区', 'drag', 'search', 'reveal'])(
    'leaves a paper via %s and restores the selected panel',
    async (exit) => {
      mocks.files.readPreview.mockResolvedValue({ content: 'Body from the workspace' });
      const ref = createRef<DirectoryPanelHandle>();
      const ui = (update = false) => (
        <LiteratureHost workspace="/workspace" session="s" messages={[]} enabled={false}
          refresh={0} expand={vi.fn()} jump={vi.fn()} open={vi.fn()}>
          <LiteratureCards />
          <DirectoryPanel agentDir="/workspace" ref={ref} isTauriDragActive={update && exit === 'drag'}
            externalRevealRequest={update && exit === 'reveal' ? { id: 1, path: 'report.html' } : undefined} />
        </LiteratureHost>
      );
      const { rerender } = render(ui());
      const file = await screen.findByText('report.html');
      if (exit === '返回工作区') fireEvent.click(screen.getByRole('tab', { name: '团队看板' }));
      fireEvent.click(await screen.findByTestId('literature-single-paper-row'));
      expect(await screen.findByText('Body from the workspace')).toBeTruthy();
      expect(mocks.files.readPreview).toHaveBeenCalledWith({ path: 'papers/test.md' });
      expect(file.closest('[inert]')).not.toBeNull();
      expect(screen.queryByTestId('team-board')).toBeNull();
      const tabs = screen.getAllByRole('tab');
      expect.soft(tabs[0]).toHaveAttribute('aria-selected', 'true');
      if (exit === 'drag' || exit === 'reveal') {
        rerender(ui(true));
        rerender(ui());
      } else if (exit === 'search') {
        act(() => ref.current!.openView('search'));
        expect(screen.getByPlaceholderText('搜索文件及内容...')).toBeTruthy();
      } else if (exit === '返回工作区') {
        fireEvent.click(screen.getByRole('button', { name: exit }));
      } else {
        fireEvent.click(screen.getByRole('tab', { name: exit }));
      }
      expect(screen.queryByTestId('literature-paper-reader')).toBeNull();
      if (exit === '团队看板') {
        expect(screen.getByTestId('team-board')).toBeTruthy();
        fireEvent.click(tabs[0]);
      }
      expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByTestId('literature-paper-reader')).toBeNull();
      if (exit !== 'search') expect(screen.getByText('report.html').closest('[inert]')).toBeNull();
    },
  );

  it('sends an HTML target to Chat without a source-read gate', async () => {
    const preview = vi.fn();
    render(<DirectoryPanel agentDir="/workspace" onFilePreviewExternal={preview} />);
    fireEvent.click(await screen.findByRole('button', { name: 'report.html' }));
    await waitFor(() => expect(preview).toHaveBeenCalledWith(
      { name: 'report.html', path: 'report.html' },
      expect.objectContaining({ isCurrent: expect.any(Function) }),
    ));
    expect(mocks.files.readPreview).not.toHaveBeenCalled();
  });
});
