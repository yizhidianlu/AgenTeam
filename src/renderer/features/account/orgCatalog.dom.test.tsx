import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { orgAdmissionBlocked, attachOrgCatalog, requestOrgCatalog, useOrgSelection } from './orgCatalog';

const host = vi.hoisted(() => ({
  account: { state: 'signedIn', baseUrl: 'hub', userId: 'u', generation: 1, teams: [{ slug: 'a', id: '1' }] },
  change: () => {}, sync: vi.fn(), foreground: vi.fn(),
}));
vi.mock('./accountStore', () => ({
  getAccountSnapshot: () => ({ status: host.account }),
  subscribeAccount: (fn: () => void) => { host.change = fn; return vi.fn(); },
  retainAccountProjection: () => vi.fn(),
}));
vi.mock('@/config/services/hubAccountService', () => ({
  getHubAccountStatus: async () => host.account, syncHubLlmCatalog: host.sync,
  setHubCatalogForeground: host.foreground,
}));
const providers = [{ id: 'org:a', teamId: '1', primaryModel: 'new', models: [
  { model: 'hidden', hideReasoningEffort: true },
  { model: 'new', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
] }];
const read = vi.fn(async () => providers);
let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  host.account.state = 'signedIn';
  host.sync.mockReset().mockResolvedValue(undefined);
  host.foreground.mockReset().mockResolvedValue(undefined);
  stop = attachOrgCatalog(read);
});
afterEach(() => { stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('merges focus events, cancels when hidden and detaches listeners', async () => {
  await requestOrgCatalog();
  host.sync.mockClear();
  const focus = () => window.dispatchEvent(new Event('focus'));
  const visible = () => document.dispatchEvent(new Event('visibilitychange'));
  focus();
  await vi.advanceTimersByTimeAsync(10000);
  visible();
  await vi.advanceTimersByTimeAsync(14999);
  expect(host.sync).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(host.sync).toHaveBeenNthCalledWith(1, false);
  focus();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  visible();
  expect(host.foreground.mock.calls.flat()).toEqual([true, true, true, false]);
  await vi.advanceTimersByTimeAsync(16000);
  stop();
  focus();
  expect(host.foreground).toHaveBeenCalledTimes(4);
  expect(host.sync).toHaveBeenCalledOnce();
});

it('requires post-sync reload, rejects failure, account changes, logout and unrelated snapshots', async () => {
  let finish!: () => void;
  read.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return providers;
  });
  // Start a new account generation so this is the first load, not a
  // revalidation that must keep the previous verified decision in force.
  host.account.generation++;
  host.change();
  const pending = requestOrgCatalog();
  await Promise.resolve();
  const { result } = renderHook(() => useOrgSelection(providers, 'org:a', 'old', 'high', false));
  expect(result.current.blocked).toBe(false);
  await act(async () => { finish(); await pending; });
  expect(result.current).toMatchObject({ blocked: true, fallback: 'new', model: 'old' });
  read.mockRejectedValueOnce(Error('disk'));
  await act(() => requestOrgCatalog());
  expect(result.current.blocked).toBe(false);
  await act(() => requestOrgCatalog());
  host.sync.mockRejectedValueOnce(Error('offline'));
  await act(() => requestOrgCatalog());
  expect(result.current.blocked).toBe(false);
  await act(() => requestOrgCatalog());
  host.sync.mockReturnValueOnce(new Promise(() => {}));
  act(() => { host.account.generation++; host.change(); });
  expect(result.current.blocked).toBe(false);
  act(() => { host.account.state = 'signedOut'; host.change(); });
  host.sync.mockClear();
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(16000);
  await requestOrgCatalog(true);
  expect(host.sync).not.toHaveBeenCalled();
});

it('previews only the same team, hides or clamps effort without changing inputs', async () => {
  await requestOrgCatalog();
  const original = structuredClone(providers);
  const select = (model: string, id = 'org:a', list = providers) =>
    renderHook(() => useOrgSelection(list, id, model, 'high', true)).result.current;
  expect(orgAdmissionBlocked(providers, 'org:a', 'old')).toBe(true);
  expect(orgAdmissionBlocked(providers, 'org:a', 'new')).toBe(false);
  expect(orgAdmissionBlocked(providers, 'org:b', 'old')).toBe(true);
  expect(orgAdmissionBlocked(providers, 'personal', 'old')).toBe(false);
  expect(select('old')).toMatchObject({ model: 'new', effort: 'low', blocked: false });
  expect(select('hidden').effort).toBeUndefined();
  expect(select('new').effort).toBe('low');
  expect(select('old', 'org:b').blocked).toBe(true);
  expect(select('old', 'personal')).toMatchObject({ model: 'old', effort: 'high', blocked: false });
  expect(select('old', 'org:a', []).blocked).toBe(false);
  expect(providers).toEqual(original);
});

it('follows a pending Normal with exactly one Force', async () => {
  await requestOrgCatalog();
  let finish!: () => void;
  host.sync.mockClear().mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const normal = requestOrgCatalog();
  const forces = Array.from({ length: 10 }, () => requestOrgCatalog(true));
  finish();
  await Promise.all([normal, ...forces]);
  expect(host.sync.mock.calls).toEqual([[false], [true]]);
});

it('keeps blocking throughout a same-directory reload', async () => {
  await requestOrgCatalog();
  const { result } = renderHook(() => useOrgSelection(providers, 'org:a', 'gone', undefined, false));
  let finish!: () => void;
  read.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return providers;
  });
  const pending = requestOrgCatalog();
  await act(async () => { await Promise.resolve(); });
  expect(result.current.blocked).toBe(true);
  await act(async () => { finish(); await pending; });
  expect(result.current.blocked).toBe(true);
});
