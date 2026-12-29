import { StrictMode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { HandoffAction, SessionHandoff } from './SessionHandoffModal';
import ContextUsageIndicator from '../ContextUsageIndicator';

const request = vi.fn();
const open = vi.fn();
const usage = { contextTokens: 700, contextWindow: 1000, usedPercent: 70 };
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async () => ({ unlisten: vi.fn(), isRegistered: () => true }),
}));
vi.mock('@/context/TabContext', () => ({
  useTabCoreStateOptional: () => ({ contextUsage: usage, isLoading: false }),
  useTabApiOptional: () => null,
}));

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.changeLanguage('zh-CN');
  usage.usedPercent = 70;
  request.mockResolvedValue(Response.json({ success: true, sessionId: 's', packetMarkdown: '摘要' }));
});

function mount(overrides = {}) {
  const props = { sessionId: 's', desktop: true, bound: false, busy: false, request, open, ...overrides };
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
  expect(screen.getByRole('region').querySelector('button')?.textContent).toBe(label);
  expect(request).not.toHaveBeenCalled();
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
  expect(request).toHaveBeenCalledWith('/api/sessions/s/handoff-preview');
  fireEvent.click(screen.getByText('取消'));
  expect(request).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
});

it.each([400, 404, 500])('keeps the original on HTTP %i', async status => {
  request.mockResolvedValueOnce(new Response(null, { status }));
  render(mount());
  start();
  expect(await screen.findByRole('alert')).toHaveTextContent(String(status));
  expect(open).not.toHaveBeenCalled();
});

it('checks UTF-8 bytes and posts edits before switching', async () => {
  request.mockResolvedValueOnce(Response.json({ success: true, sessionId: 's', packetMarkdown: '摘要' })).mockResolvedValueOnce(Response.json({
    success: true, sourceSessionId: 's', newSessionId: 'next',
  }));
  render(mount());
  start();
  const field = await screen.findByDisplayValue('摘要');
  fireEvent.change(field, { target: { value: '字'.repeat(1366) } });
  expect(screen.getByText(confirm)).toBeDisabled();
  fireEvent.change(field, { target: { value: '编辑' } });
  fireEvent.click(screen.getByText(confirm));
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith('next'));
  expect(request).toHaveBeenLastCalledWith('/api/sessions/s/handoff', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ packetMarkdown: '编辑' }),
  }));
});

it('preserves edits on failed confirmation under StrictMode', async () => {
  render(<StrictMode>{mount()}</StrictMode>);
  start();
  const field = await screen.findByDisplayValue('摘要');
  request.mockResolvedValueOnce(new Response(null, { status: 500 }));
  fireEvent.change(field, { target: { value: '新内容' } });
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('500');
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
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the usage action hidden below 70%', () => {
  usage.usedPercent = 69.99;
  render(mount());
  fireEvent.click(document.querySelector('.usage-gauge')!);
  expect(screen.getByRole('region')).not.toHaveTextContent(label);
});
