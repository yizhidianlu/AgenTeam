import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { WorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { FileMentionChips } from './FileMentionChips';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key === 'input.folderTypeLabel' ? 'Folder' : key }),
}));
vi.mock('./AttachmentQuickLook', () => ({
  default: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>Close preview</button>,
}));

function setup(name: string, folder = false, lineRange = '') {
  const path = 'docs/' + name;
  const mention = {
    path, label: name + lineRange, raw: '@' + path + lineRange, lineRange,
    kind: folder ? 'folder' as const : 'file' as const, start: 0, end: path.length + 1 + lineRange.length,
  };
  const agent = { name: 'Ada', sessionId: 'ada', raw: '@Ada', isRawToken: false, start: 40, end: 44 };
  const onRemove = vi.fn();
  const onRemoveAgent = vi.fn();
  const onRemoveImage = vi.fn();
  const { container } = render(
    <FileMentionChips fileService={{} as WorkspaceFileService}
      mentions={[mention]} agentMentions={[agent]}
      images={[{ id: 'pic', file: new File([], 'photo.png'), preview: 'blob:pic' }]}
      onRemove={onRemove} onRemoveAgent={onRemoveAgent} onRemoveImage={onRemoveImage} />,
  );
  const trigger = screen.getByRole('button', { name: mention.label });
  return { container, trigger, mention, agent, onRemove, onRemoveImage, onRemoveAgent };
}

it('keeps the hover surface opaque and preserves theme-specific well colors', () => {
  const { trigger } = setup('report.pdf');
  expect(trigger.className).not.toContain('hover:bg-[var(--hover-bg)]');
  expect(trigger).toHaveClass(
    'enabled:hover:border-[var(--line-strong)]',
    'enabled:hover:bg-[color-mix(in_srgb,var(--ink-muted)_10%,var(--paper-inset))]',
  );
  expect(trigger.querySelector('svg')?.parentElement).toHaveClass(
    'border-[color:color-mix(in_srgb,var(--chip-tone)_24%,transparent)]',
    'dark:border-[color:color-mix(in_srgb,var(--chip-tone)_30%,transparent)]',
    'dark:bg-[color-mix(in_srgb,var(--chip-tone)_16%,var(--paper-elevated))]',
    'dark:text-[color:color-mix(in_srgb,var(--chip-tone)_78%,var(--ink))]',
  );
});

it.each([
  ['a.pdf', 'pdf', 'PDF', 'pdf'],
  ['a.docx', 'word', 'Word', 'word'],
  ['a.xlsx', 'spreadsheet', 'Excel', 'sheet'],
  ['a.pptx', 'presentation', 'PPT', 'slides'],
  ['a.md', 'markdown', 'Markdown', 'markdown'],
  ['a.ts', 'typescript', 'TypeScript', 'ts'],
  ['a.zip', 'archive', 'ZIP', 'archive'],
  ['a.bin', 'binary', 'BIN', 'binary'],
  ['assets/', 'folder', 'Folder', 'folder'],
])('shows the registry icon and type for %s', (name, id, label, tone) => {
  const { trigger, mention } = setup(name, id === 'folder', id === 'typescript' ? '#L10' : '');
  expect(trigger.parentElement?.title).toContain(mention.path + mention.lineRange);
  expect(trigger.parentElement).toHaveAttribute('data-mention-kind', mention.kind);
  const icon = trigger.querySelector('svg');
  expect(icon).toHaveAttribute('data-file-icon-id', id);
  expect(icon).toHaveAttribute('width', '20');
  expect(icon?.style.color).toBe('inherit');
  const well = icon?.parentElement;
  expect(well?.style.getPropertyValue('--chip-tone')).toBe('var(--file-icon-' + tone + ')');
  expect(well?.className).toContain('color-mix');
  expect(screen.getByText(label, { selector: 'span' })).toHaveAttribute('aria-hidden', 'true');
  expect(trigger).toHaveClass('w-48', 'h-16');
  expect(screen.getByText(mention.label)).toHaveClass('truncate');
});

it('keeps folders disabled and all remove controls independent of preview', () => {
  const { container, trigger, agent, mention, onRemove, onRemoveImage, onRemoveAgent } = setup('docs/', true);
  expect(trigger).toBeDisabled();
  expect(trigger.className).not.toContain('opacity');
  fireEvent.click(trigger);
  fireEvent.click(trigger.nextElementSibling!);
  expect(onRemove).toHaveBeenCalledWith(mention);
  const image = screen.getByRole('button', { name: 'photo.png' });
  expect(image).toHaveClass('w-16', 'h-16');
  expect(image.parentElement).toHaveAttribute('data-mention-kind', 'image');
  expect(image.querySelector('img')).toHaveAttribute('src', 'blob:pic');
  fireEvent.click(image.nextElementSibling!);
  expect(onRemoveImage).toHaveBeenCalledWith('pic');
  const pill = container.querySelector('[data-mention-kind="agent"]')!;
  expect(pill).toHaveTextContent('Ada');
  fireEvent.click(pill.querySelector('button')!);
  expect(onRemoveAgent).toHaveBeenCalledWith(agent);
  expect(screen.queryByText('Close preview')).toBeNull();
});

it('opens preview from the file and restores focus on close', async () => {
  const { trigger, onRemove, mention } = setup('report.pdf');
  fireEvent.click(trigger.nextElementSibling!);
  expect(onRemove).toHaveBeenCalledWith(mention);
  expect(screen.queryByText('Close preview')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText('Close preview'));
  expect(trigger).toHaveFocus();
});
