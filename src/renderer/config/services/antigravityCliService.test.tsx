import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { i18n } from '@/i18n';
import { isTauriEnvironment } from '@/utils/browserMock';
import { openExternal } from '@/utils/openExternal';
import { ANTIGRAVITY_INSTALL_DOCS_URL } from '@/utils/antigravityCatalog';
import { useAntigravityCliAction } from './antigravityCliService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: vi.fn() }));
vi.mock('@/utils/openExternal', () => ({ openExternal: vi.fn() }));
const toast = { success: vi.fn(), error: vi.fn() };
const refresh = vi.fn();
const setup = () => renderHook(() => useAntigravityCliAction(refresh, toast)).result;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(isTauriEnvironment).mockReturnValue(true);
  await i18n.changeLanguage('zh-CN');
});

it.each(['install', 'login', 'update'] as const)('refreshes once after %s', async action => {
  const hook = setup();
  await act(async () => {
    await Promise.all([hook.current.onAction(action), hook.current.onAction(action)]);
  });
  expect(invoke).toHaveBeenCalledExactlyOnceWith('cmd_antigravity_cli_action', { action });
  expect(refresh).toHaveBeenCalledOnce();
  expect(toast.success).toHaveBeenCalledOnce();
  expect(hook.current.busyAction).toBeUndefined();
});

it.each([
  ['AGY_IN_USE', '结束相关会话', false],
  ['AGY_NETWORK_TIMEOUT', '网络代理', true],
  ['AGY_ACTION_IN_PROGRESS', '正在进行', false],
] as const)('explains %s', async (code, message, docs) => {
  vi.mocked(invoke).mockRejectedValueOnce(code);
  const hook = setup();
  await act(async () => { await hook.current.onAction('update'); });
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(message));
  expect(hook.current.showDocs).toBe(docs);
  expect(refresh).not.toHaveBeenCalled();
});

it('opens docs in browser preview', async () => {
  vi.mocked(isTauriEnvironment).mockReturnValue(false);
  await setup().current.onAction('install');
  expect(openExternal).toHaveBeenCalledWith(ANTIGRAVITY_INSTALL_DOCS_URL);
  expect(invoke).not.toHaveBeenCalled();
});
