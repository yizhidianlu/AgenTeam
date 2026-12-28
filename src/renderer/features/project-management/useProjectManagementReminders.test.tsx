/**
 * @vitest-environment jsdom
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { MatterDecision, MatterRecord } from '../../../shared/types/matter';

const mock = vi.hoisted(() => ({
  matterList: vi.fn<() => Promise<MatterRecord[]>>(),
  storeAvailable: vi.fn(() => true),
  subscribeMatterChanged: vi.fn(() => () => {}),
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => false }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [{ id: 'ws-1', agentId: 'team-1', name: '核心研发', path: 'C:/work/team1' }],
    config: {},
  }),
}));
vi.mock('@/api/matterClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/matterClient')>();
  return {
    ...actual,
    matterStoreAvailable: mock.storeAvailable,
    matterList: mock.matterList,
    subscribeMatterChanged: mock.subscribeMatterChanged,
  };
});

import { dispatchMatterReminders, useProjectManagementReminders } from './useProjectManagementReminders';
import { clearPendingMatterOverlay, setPendingMatterOverlay } from './matterPendingOverlay';

function decision(overrides: Partial<MatterDecision> = {}): MatterDecision {
  return {
    decisionId: 'd-1', kind: 'business_choice', prompt: '选哪个？', options: [], sourceSessionId: 'sess-1',
    sourceGeneration: 1, sourceTurnId: 'turn-1', requestId: 'req-1', status: 'pending',
    claimedActionId: null, claimedRevision: null, answer: null, resolvedAtMs: null, ...overrides,
  };
}

function matter(id: string, overrides: Partial<MatterRecord> = {}): MatterRecord {
  return {
    id, revision: 1, createdAtMs: 1, updatedAtMs: 1, status: 'needs_me', section: 'needs_me',
    title: id, progressSummary: '', teamId: 'team-1', workspaceId: 'ws-1', ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [], initiativeId: null, requireHumanAcceptance: false,
    sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-1', messageId: 'msg-1', turnId: 'turn-1', quote: '', channelKind: 'desktop' },
    lockedFields: [], decisions: [decision()], deliverables: [], acceptedAtMs: null,
    linkedWatcherTaskIds: [], confidenceTier: 'confirmed', expiresAtMs: null, undoHistory: [],
    ...overrides,
  };
}

const options = { osNotificationsEnabled: false, projectManagementTabId: null };

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.clearAllMocks();
  mock.storeAvailable.mockReturnValue(true);
});

afterEach(() => {
  cleanup();
});

describe('useProjectManagementReminders', () => {
  it('counts only confirmed, open, non-muted, non-legacy needs_me matters once ready', async () => {
    mock.matterList.mockResolvedValue([
      matter('real-1'),
      matter('real-2', { decisions: [decision({ decisionId: 'd-2', status: 'confirming' })] }),
      matter('candidate', { confidenceTier: 'candidate' }),
      matter('running', { status: 'in_progress', section: 'in_progress' }),
      matter('muted', { reminderMuted: true }),
      matter('legacy', { legacyHistory: true }),
      matter('earlier', { section: 'earlier' }),
      matter('no-decision', { decisions: [] }),
      matter('resolved', { decisions: [decision({ status: 'resolved' })] }),
    ]);
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    expect(result.current.alertCount).toBe(2);
    expect(mock.matterList).toHaveBeenCalledWith(false);
  });

  it('hides the badge when the matter store is unavailable', async () => {
    mock.storeAvailable.mockReturnValue(false);
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('unavailable'));
    expect(result.current.alertCount).toBe(0);
    expect(mock.matterList).not.toHaveBeenCalled();
  });

  it('dispatches OS reminders only for strict waiting matters', async () => {
    mock.invoke.mockResolvedValue(undefined);
    const now = 1_000_000;
    const fired = await dispatchMatterReminders({
      matters: [
        matter('real-1'),
        matter('muted', { reminderMuted: true }),
        matter('earlier', { section: 'earlier' }),
        matter('legacy', { legacyHistory: true }),
        matter('candidate', { confidenceTier: 'candidate' }),
        matter('snoozed', { snoozedUntilMs: now + 60_000 }),
        matter('running', { status: 'in_progress', section: 'in_progress' }),
      ],
      osNotificationsEnabled: true,
      workspacePathById: new Map([['ws-1', 'C:/work/team1']]),
      isTauri: true,
      invokeFn: mock.invoke,
      nowMs: now,
      inMemoryLastFired: new Map(),
    });
    expect(fired).toEqual(['real-1']);
    expect(mock.invoke).toHaveBeenCalledTimes(1);
    expect(mock.invoke).toHaveBeenCalledWith('cmd_show_notification', expect.objectContaining({
      title: expect.stringContaining('real-1'),
      body: '选哪个？',
      sessionId: 'sess-1',
    }));
  });

  it('reflects deferred archive overlays in the badge and clears them on undo', async () => {
    mock.matterList.mockResolvedValue([matter('real-1'), matter('real-2')]);
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    expect(result.current.alertCount).toBe(2);

    act(() => {
      setPendingMatterOverlay([
        { ...matter('real-1'), status: 'archived', section: 'earlier', decisions: [] },
      ]);
    });
    expect(result.current.alertCount).toBe(1);
    expect(result.current.matters.find((item) => item.id === 'real-1')?.status).toBe('archived');

    act(() => {
      clearPendingMatterOverlay(['real-1']);
    });
    expect(result.current.alertCount).toBe(2);
    expect(result.current.matters.find((item) => item.id === 'real-1')?.status).toBe('needs_me');
  });

  it('lets a newer server revision override a stale deferred overlay', async () => {
    mock.matterList.mockResolvedValueOnce([matter('real-1', { revision: 1, status: 'in_progress', section: 'in_progress', decisions: [] })]);
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    act(() => {
      setPendingMatterOverlay([
        { ...matter('real-1', { revision: 1 }), status: 'archived', section: 'earlier', decisions: [] },
      ]);
    });
    expect(result.current.matters.find((item) => item.id === 'real-1')?.status).toBe('archived');
    try {
      mock.matterList.mockResolvedValueOnce([matter('real-1', { revision: 2 })]);
      await result.current.refresh();
      await waitFor(() => expect(result.current.matters.find((item) => item.id === 'real-1')?.status).toBe('needs_me'));
      expect(result.current.alertCount).toBe(1);
    } finally {
      act(() => {
        clearPendingMatterOverlay(['real-1']);
      });
    }
  });

  it('hides the badge on error and recovers on a later refresh', async () => {
    mock.matterList.mockRejectedValueOnce(new Error('not ready'));
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('error'));
    expect(result.current.alertCount).toBe(0);

    mock.matterList.mockResolvedValueOnce([matter('real-1')]);
    await result.current.refresh();
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    expect(result.current.alertCount).toBe(1);
  });

  it('counts V2 lightweight needs_me records without decisions and does not crash reminder dispatch', async () => {
    const v2Light = {
      id: 'v2-light-wait',
      revision: 1,
      createdAtMs: 1,
      updatedAtMs: 2,
      status: 'needs_me',
      section: 'needs_me',
      title: 'V2 等我确认',
      teamId: 'team-1',
      workspaceId: 'ws-1',
      ownerEmployeeId: 'emp-1',
      sourceAnchor: { sourceKind: 'chat', sessionId: 'sess-1', messageId: 'msg-1', turnId: 'turn-1', quote: '', channelKind: 'desktop' },
      confidenceTier: 'confirmed',
      legacyHistory: false,
      reminderMuted: false,
    } as unknown as MatterRecord;

    mock.matterList.mockResolvedValueOnce([v2Light]);
    const { result } = renderHook(() => useProjectManagementReminders(options));
    await waitFor(() => expect(result.current.loadState).toBe('ready'));
    expect(result.current.alertCount).toBe(1);

    const fired = await dispatchMatterReminders({
      matters: [v2Light],
      osNotificationsEnabled: true,
      workspacePathById: new Map([['ws-1', 'C:/work/team1']]),
      isTauri: true,
      invokeFn: mock.invoke,
      nowMs: 1_000_000,
      inMemoryLastFired: new Map(),
    });
    expect(fired).toEqual([]);
  });
});
