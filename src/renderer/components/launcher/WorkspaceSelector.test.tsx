import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { Project } from '@/config/types';
import WorkspaceSelector from './WorkspaceSelector';

const project = {
  id: 'p1', name: 'Test', displayName: 'Test', path: '/work/test', lastOpened: '2026-11-23T00:00:00Z',
  providerId: null, permissionMode: null,
} as unknown as Project;

describe('WorkspaceSelector (launcher variant)', () => {
  beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });

  it('shows a dropdown chevron and fits the launcher band', () => {
    render(<WorkspaceSelector projects={[project]} selectedProject={project} onSelect={vi.fn()} />);
    const trigger = screen.getByTitle('/work/test');
    expect(trigger).toHaveClass('workspace-selector-trigger');
    expect(trigger).not.toHaveClass('rounded-full');
    expect(trigger).not.toHaveClass('rounded-lg');
    expect(trigger.querySelector('svg.rotate-180')).not.toBeNull();
    expect(trigger).toHaveClass('h-7', 'pl-1.5', 'pr-2', 'hover:bg-[var(--hover-bg)]', 'focus-visible:outline-2');
  });

  it('closes the team menu and starts creation once from its header', () => {
    const onAddFolder = vi.fn();
    render(<WorkspaceSelector projects={[project]} selectedProject={project} onSelect={vi.fn()} onAddFolder={onAddFolder} />);
    const trigger = screen.getByTitle('/work/test');
    fireEvent.click(trigger);
    expect(screen.getByText('团队管理')).toBeInTheDocument();
    const add = screen.getByRole('button', { name: '新建团队' });
    expect(add).toHaveAttribute('type', 'button');
    fireEvent.click(add);
    expect(onAddFolder).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(add).not.toBeInTheDocument();
  });

  it('keeps the title without a creation action when onAddFolder is absent', () => {
    render(<WorkspaceSelector projects={[project]} selectedProject={project} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByTitle('/work/test'));
    expect(screen.getByText('团队管理')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '新建团队' })).not.toBeInTheDocument();
  });

  it('keeps the same alignment when there is no project yet', () => {
    render(<WorkspaceSelector projects={[]} selectedProject={null} onSelect={vi.fn()} onAddFolder={vi.fn()} />);
    expect(screen.getByRole('button', { name: '选择团队' })).toHaveClass('h-7', 'pl-1.5', 'pr-2', 'hover:bg-[var(--hover-bg)]', 'focus-visible:outline-2');
  });
});
