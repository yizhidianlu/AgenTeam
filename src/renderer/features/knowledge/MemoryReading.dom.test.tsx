import { StrictMode } from 'react';
import { copyPlainText } from '@/utils/clipboard';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { it, expect, vi, beforeEach } from 'vitest';
import { i18n } from '@/i18n';
import MemoryCenter from './MemoryCenter';
import { openTeamMemory } from './memoryNavigation';
import { loadMemory, center, profile, type Data } from './memoryModel';
vi.mock('./memoryModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./memoryModel')>()),
  loadMemory: vi.fn(),
  center: vi.fn(),
  profile: vi.fn(),
}));
vi.mock('@/utils/clipboard', () => ({ copyPlainText: vi.fn() }));
vi.mock('./useKnowledgeEvents', () => ({ useKnowledgeChangeSubscription: vi.fn() }));
vi.mock('./KnowledgeHome', () => ({ default: () => null }));
const raw =
  '# 标题\n\n- 2027-01-01 **内容** C# #223\n- [安全](javascript:evil)\n\n<script>window.evil=1</script>\n\n<img onerror="evil()">\n\n> 引用';
const click = async (label: string) => fireEvent.click((await screen.findAllByText(label))[0]);
const selected = () => document.querySelector('.sub-item[aria-pressed=true]')?.textContent;
function fixture(extra = {}, team = '## 背景\n- 一\n- 二\n- 三') {
  const data = {
    teams: [{ label: 'Alpha', value: 'team:A' }],
    rows: [
      {
        id: 'r',
        owner: 'team:A',
        origin: 'team_file',
        category: 'long_term',
        title: 'old',
        text: raw,
        state: 'active',
      },
    ],
    catalog: [],
    profiles: [
      { global: true, identity: 'g', sections: {}, body: '# 关于我', ...extra },
      { identity: 'a', teamName: 'Alpha', body: team },
    ],
    privacy: { locked: false },
    proposals: [],
    rounds: [],
    candidates: [],
    reviewSummary: { globalReviewIntervalDays: 0, scheduledItemCount: 0, dueScheduledCount: 0 },
    archiveSummary: { totalConversations: 0 },
    access: {},
    sources: [],
  };
  vi.mocked(loadMemory).mockResolvedValue(data as unknown as Data);
}
beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage('zh-CN');
  fixture();
});
it('opens All, resets on reactivation and honors an explicit team', async () => {
  const view = render(<MemoryCenter />);
  await screen.findAllByText('Alpha');
  expect(selected()).toContain('全部');
  await click('Alpha');
  view.rerender(<MemoryCenter isActive={false} />);
  view.rerender(<MemoryCenter />);
  expect(selected()).toContain('全部');
  view.rerender(<MemoryCenter isActive={false} />);
  act(() => openTeamMemory('A'));
  view.rerender(<MemoryCenter />);
  expect(selected()).toContain('Alpha');
});
it('shows only readable card text', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  const text = document.querySelector('.mem-card')?.textContent;
  expect(text).toContain('标题');
  expect(text).not.toMatch(/\*\*|2027|javascript|onerror/);
  expect(text).toContain('C# #223');
});
it('renders safe structures and guards raw edits', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  const btn = document.querySelector<HTMLButtonElement>('.mem-card-title-btn')!;
  btn.focus();
  fireEvent.click(btn);
  const drawer = document.querySelector('.drawer')!;
  expect(drawer.querySelector('li')).toBeTruthy();
  expect(drawer.querySelector('blockquote')).toBeTruthy();
  expect(drawer.querySelector('script,img,a,iframe,style,[onerror]')).toBeNull();
  expect(Reflect.get(window, 'evil')).toBeUndefined();
  await click('编辑');
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(input.value).toBe(raw);
  expect(screen.getByText('保存').hasAttribute('disabled')).toBe(true);
  fireEvent.change(input, { target: { value: raw + '!' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  await click('放弃修改');
  fireEvent.keyDown(drawer, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(btn));
});
it('offers first save without writing on cancellation and expands team material', async () => {
  render(<MemoryCenter />);
  fireEvent.click((await screen.findAllByText(/^(我|用户画像)$/))[0]);
  expect(screen.getByText('全局画像尚未填写')).toBeTruthy();
  expect(document.querySelectorAll('.prof-card')).toHaveLength(0);
  expect(document.body.textContent).not.toContain('03-USER.md');
  expect(screen.queryByText('三')).toBeNull();
  await click('展开');
  expect(screen.getByText('三')).toBeTruthy();
  await click('填写画像');
  await click('取消');
  expect(profile).not.toHaveBeenCalled();
  await click('填写画像');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
  await click('保存');
  expect(profile).toHaveBeenCalledWith(expect.anything(), 'edit', {
    section: 'preferences',
    text: 'hello',
    locked: false,
  });
});
it.each([
  [{ conflict: '1' }, '对照合并'],
  [{ rolledBack: true }, '恢复更新'],
] as const)('protects read-only profiles %o', async (extra, label) => {
  fixture(extra);
  render(<MemoryCenter />);
  fireEvent.click((await screen.findAllByText(/^(我|用户画像)$/))[0]);
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText('填写画像')).toBeNull();
});
it('retries missing global profile without offering writes', async () => {
  const data = await loadMemory();
  data.profiles = [];
  render(<MemoryCenter />);
  fireEvent.click((await screen.findAllByText(/^(我|用户画像)$/))[0]);
  expect(screen.getByText('重试')).toBeTruthy();
  expect(screen.queryByText('填写画像')).toBeNull();
});

it('names profile in navigation', async () => {
  render(<MemoryCenter />);
  await screen.findByText('用户画像');
});

it('preserves manual locks and rejects heading lines', async () => {
  fixture(
    { sections: { preferences: '茶' }, lockedSections: ['preferences'] },
    '## 背景\n- **名字：** *(not yet known)*',
  );
  render(<MemoryCenter />);
  await click('用户画像');
  expect(screen.queryByText('各团队补充')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '## bad' } });
  expect(screen.getByText('保存')).toBeDisabled();
  fireEvent.change(input, { target: { value: '茶水' } });
  await click('保存');
  expect(profile).toHaveBeenCalledWith(expect.anything(), 'edit', {
    text: '茶水',
    locked: true,
    section: 'preferences',
  });
});
it('searches only visible content', async () => {
  render(<MemoryCenter />);
  await screen.findByText('标题');
  const search = screen.getByRole('searchbox');
  for (const value of ['**', 'javascript', '内容']) {
    fireEvent.change(search, { target: { value } });
    expect(!!screen.queryByText('标题')).toBe(value === '内容');
  }
});
it('preserves raw saves and guards changing owner', async () => {
  render(<MemoryCenter />);
  await click('标题');
  await click('编辑');
  const text = raw + '\n **extra** ';
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  await click('用户画像');
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
  await click('保存');
  expect(center).toHaveBeenCalledWith('edit', expect.objectContaining({ text }));
});
it('renders every filled dimension without add chips and opens a team reader', async () => {
  fixture({
    sections: Object.fromEntries(
      [
        'basic',
        'preferences',
        'background',
        'working_style',
        'writing_style',
        'observations',
        'sources',
        'communication',
      ].map((key) => [key, key]),
    ),
  });
  render(<MemoryCenter />);
  await click('用户画像');
  expect(document.querySelectorAll('.prof-card')).toHaveLength(8);
  expect(document.querySelector('.x-dim')).toBeNull();
  fireEvent.click(document.querySelector('.mem-copy')!);
  expect(document.querySelector('.drawer')).toHaveTextContent('三');
});

it('keeps the consumed team target during Strict Mode effect replay', async () => {
  openTeamMemory('A');
  render(
    <StrictMode>
      <MemoryCenter />
    </StrictMode>,
  );
  await screen.findAllByText('Alpha');
  expect(selected()).toContain('Alpha');
});
it('copies the untouched source and pages filtered categories by 24', async () => {
  const data = await loadMemory();
  data.rows = Array.from({ length: 30 }, (_, i) => ({ ...data.rows[0], id: String(i) }));
  render(<MemoryCenter />);
  await screen.findByText('查看全部');
  expect(document.querySelectorAll('.mem-card')).toHaveLength(6);
  fireEvent.click(document.querySelector('.x-acts [aria-label^="复制"]')!);
  expect(copyPlainText).toHaveBeenCalledWith(raw);
  expect(document.querySelector('.drawer')).toBeNull();
  await click('查看全部');
  expect(document.querySelectorAll('.mem-card')).toHaveLength(24);
  await click('加载更多');
  expect(document.querySelectorAll('.mem-card')).toHaveLength(30);
});
it('confirms discard before switching owner and resumes rolled-back updates', async () => {
  fixture({ rolledBack: true });
  render(<MemoryCenter />);
  await click('标题');
  await click('编辑');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'changed' } });
  await click('用户画像');
  await click('放弃修改');
  await click('恢复更新');
  expect(profile).toHaveBeenCalledWith(expect.anything(), 'resume');
});

it('hides empty batch actions and filters when pending is empty', async () => {
  render(<MemoryCenter />);
  await click('待确认');
  expect(
    screen.getByText('暂无待确认').closest('.empty-card')?.querySelector('.empty-glyph svg'),
  ).toBeTruthy();
  expect(document.querySelector('.batch-bar, .mem-main .pills')).toBeNull();
});
it('preserves unlocked memory on drawer save', async () => {
  render(<MemoryCenter />);
  await click('标题');
  await click('编辑');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'changed' } });
  await click('保存');
  expect(center).toHaveBeenCalledWith('edit', expect.objectContaining({ locked: false }));
});
it('anchors drawer editor actions to its footer', async () => {
  render(<MemoryCenter />);
  await click('标题');
  await click('编辑');
  expect(screen.getByRole('textbox').closest('.d-card')).toBeTruthy();
  expect(screen.getByText('保存').closest('.d-ft')).toBeTruthy();
  expect(document.querySelector('.entry-editor h2')).toBeNull();
});

it('shows readable pending cards and separates empty filters from zero pending', async () => {
  const data = await loadMemory();
  data.candidates = [{ id: 'pending', text: '## 提案\n\n**简洁**', flags: [] }];
  render(<MemoryCenter />);
  await click('待确认');
  expect(screen.getByText('提案').tagName).toBe('H4');
  expect(screen.getByText('简洁')).toBeTruthy();
  expect(document.querySelector('.batch-bar, .border-dashed')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByText('已选 1 条')).toBeTruthy();
  await click('画像');
  expect(screen.getByText('没有匹配的内容')).toBeTruthy();
  expect(document.querySelector('.batch-bar')).toBeNull();
});
