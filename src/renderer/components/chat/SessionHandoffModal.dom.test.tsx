import { readFileSync } from 'node:fs';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { HandoffAction, SessionHandoff } from './SessionHandoffModal';
import ContextUsageIndicator from '../ContextUsageIndicator';

const apiGet = vi.fn();
const apiPost = vi.fn();
const tab = { sessionState: 'idle', sessionMeta: {} as object, apiGet, apiPost };
const open = vi.fn();
const usage = { contextTokens: 700, contextWindow: 1000, usedPercent: 70 };
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async () => ({ unlisten: vi.fn(), isRegistered: () => true }),
}));
vi.mock('@/context/TabContext', () => ({
  useTabCoreState: () => tab,
  useTabCoreStateOptional: () => ({ contextUsage: usage, isLoading: false }),
  useTabApiOptional: () => null,
}));

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.changeLanguage('zh-CN');
  usage.usedPercent = 70;
  tab.sessionMeta = {};
  tab.sessionState = 'idle';
  apiGet.mockResolvedValue({ success: true, sessionId: 's', packetMarkdown: '摘要' });
});

function mount(overrides = {}) {
  const props = { sessionId: 's', desktop: true, bound: false, busy: false, open, ...overrides };
  return <SessionHandoff {...props}><HandoffAction /><ContextUsageIndicator /></SessionHandoff>;
}

const label = '开新会话接力';
const confirm = '确认接力并打开新会话';
function start() {
  fireEvent.click(screen.getByRole('button', { name: label }));
}

it('offers handoff in the usage panel at 70% without prefetch', () => {
  render(mount());
  fireEvent.click(document.querySelector('.usage-gauge')!);
  expect(screen.getByRole('region').querySelector('.usage-row button')?.textContent).toBe(label);
  expect(apiGet).not.toHaveBeenCalled();
});

it.each([{ desktop: false }, { bound: true }, { busy: true }])('hides unavailable entry %o', flags => {
  render(mount(flags));
  fireEvent.click(document.querySelector('.usage-gauge')!);
  expect(screen.queryByText(label)).toBeNull();
});

it('previews only on click and cancels without POST', async () => {
  usage.usedPercent = 69;
  render(mount());
  start();
  expect(screen.getByRole('status')).toBeInTheDocument();
  await screen.findByDisplayValue('摘要');
  expect(apiGet).toHaveBeenCalledWith('/api/sessions/s/handoff-preview');
  fireEvent.click(screen.getByText('取消'));
  expect(apiGet).toHaveBeenCalledTimes(1);
  expect(apiPost).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it.each([400, 404, 500])('keeps the original on HTTP %i', async status => {
  apiGet.mockRejectedValueOnce(Object.assign(new Error(), { status }));
  render(mount());
  start();
  expect(await screen.findByRole('alert')).toHaveTextContent(String(status));
  expect(open).not.toHaveBeenCalled();
});

it('checks UTF-8 bytes and posts edits before switching', async () => {
  apiPost.mockResolvedValueOnce({
    success: true, sourceSessionId: 's', newSessionId: 'next',
  });
  render(mount());
  start();
  const field = await screen.findByDisplayValue('摘要');
  fireEvent.change(field, { target: { value: '字'.repeat(1366) } });
  expect(screen.getByText(confirm)).toBeDisabled();
  fireEvent.change(field, { target: { value: '编辑' } });
  fireEvent.click(screen.getByText(confirm));
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith('next'));
  expect(apiPost).toHaveBeenCalledWith('/api/sessions/s/handoff', { packetMarkdown: '编辑' });
});

it.each([400, 404, 500])('preserves edits on POST %i under StrictMode', async status => {
  render(<StrictMode>{mount()}</StrictMode>);
  start();
  const field = await screen.findByDisplayValue('摘要');
  apiPost.mockRejectedValueOnce(Object.assign(new Error(), { status }));
  fireEvent.change(field, { target: { value: '新内容' } });
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent(String(status));
  expect(field).toHaveValue('新内容');
  expect(open).not.toHaveBeenCalled();
});

it('drops the preview when the session starts streaming', async () => {
  const view = render(mount());
  start();
  await screen.findByDisplayValue('摘要');
  view.rerender(mount({ busy: true }));
  view.rerender(mount());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(apiGet).toHaveBeenCalledTimes(1);
  expect(apiPost).not.toHaveBeenCalled();
});

it('keeps the usage action hidden below 70%', () => {
  usage.usedPercent = 69.99;
  render(mount());
  fireEvent.click(document.querySelector('.usage-gauge')!);
  expect(screen.getByRole('region')).not.toHaveTextContent(label);
});

it('mounts the tab-owned handoff in Chat without a global fetch override', () => {
  const chat = readFileSync('src/renderer/pages/Chat.tsx', 'utf8');
  expect(chat).toContain('<SessionHandoff');
  expect(chat).not.toContain('request={apiFetch}');
  expect(chat).toContain('<HandoffAction />');
});

it.each([
  { origin: { kind: 'agent-channel', surface: 'channel_message' } },
  { origin: { kind: 'automation', surface: 'task_run' } },
  { source: 'weixin_private' }, { source: 'task' }, { cronTaskId: 'done' },
])('excludes historical bindings %o', meta => {
  tab.sessionMeta = meta;
  render(mount());
  expect(screen.queryByText(label)).toBeNull();
});

it.each(['running', 'starting', 'stopping'])('hides while %s', state => {
  tab.sessionState = state;
  render(mount());
  expect(screen.queryByText(label)).toBeNull();
});

it('allows the header action in error state and requests the current tab', async () => {
  tab.sessionState = 'error';
  render(mount());
  start();
  expect(apiGet).toHaveBeenCalledWith('/api/sessions/s/handoff-preview');
  await screen.findByDisplayValue('摘要');
});

it.each(['cancel', 'backdrop'])('closes through %s without creating a chat', async mode => {
  render(mount());
  start();
  await screen.findByDisplayValue('摘要');
  const dialog = screen.getByRole('dialog');
  if (mode === 'cancel') fireEvent(dialog, new Event('cancel', { cancelable: true }));
  else fireEvent.click(dialog, { clientX: 20, clientY: 20 });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(apiPost).not.toHaveBeenCalled();
});

it.each(['network', 'malformed'])('reports POST %s without switching', async mode => {
  if (mode === 'network') apiPost.mockRejectedValueOnce(new Error());
  else apiPost.mockResolvedValueOnce({ success: true, sourceSessionId: 'other', newSessionId: 'n' });
  render(mount());
  start();
  await screen.findByDisplayValue('摘要');
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('接力失败');
  expect(open).not.toHaveBeenCalled();
});

it('rejects malformed preview data', async () => {
  apiGet.mockResolvedValueOnce({ success: true, sessionId: 's' });
  render(mount());
  start();
  expect(await screen.findByRole('alert')).toHaveTextContent('接力失败');
  expect(screen.getByText(confirm)).toBeDisabled();
});

it.each(['close', 'switch'])('ignores late preview after %s', async mode => {
  let finish!: (value: unknown) => void;
  apiGet.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(mount());
  start();
  if (mode === 'close') fireEvent.click(screen.getByText('取消'));
  else view.rerender(mount({ sessionId: 'next' }));
  await act(async () => finish({ success: true, sessionId: 's', packetMarkdown: 'old' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(apiPost).not.toHaveBeenCalled();
});

it('allows exactly 4096 UTF-8 bytes and rejects 4097 and whitespace', async () => {
  render(mount());
  start();
  const field = await screen.findByDisplayValue('摘要');
  const limit = '字'.repeat(1365) + 'a';
  fireEvent.change(field, { target: { value: limit } });
  expect(screen.getByText(confirm)).toBeEnabled();
  for (const value of [limit + 'b', '  ']) {
    fireEvent.change(field, { target: { value } });
    expect(screen.getByText(confirm)).toBeDisabled();
  }
});

it('decouples Chat SessionHandoff bound from sessionDeleteProtected and gates fixed employees + active goals (#165)', () => {
  const chat = readFileSync('src/renderer/pages/Chat.tsx', 'utf8');
  const startIdx = chat.indexOf('<SessionHandoff');
  expect(startIdx).toBeGreaterThan(-1);
  const block = chat.slice(startIdx, startIdx + 500);
  expect(block).not.toContain('sessionDeleteProtected');
  expect(block).toContain('isFixedEmployeeRecord');
  expect(block).toContain("sessionGoalState.goal?.status === 'active'");
});
