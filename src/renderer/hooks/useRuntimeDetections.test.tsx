import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useRuntimeDetections } from './useRuntimeDetections';
import type { RuntimeDetections } from '../../shared/types/runtime';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockInvoke = vi.mocked(invoke);

const READY_DETECTIONS: RuntimeDetections = {
  builtin: { installed: true, readiness: 'ready' },
  antigravity: { installed: true, version: '1.6.5', readiness: 'ready' },
  'claude-code': { installed: false, readiness: 'unavailable', reason: 'artifact-missing' },
  codex: { installed: false, readiness: 'unavailable', reason: 'artifact-missing' },
};

describe('useRuntimeDetections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockResolvedValue(READY_DETECTIONS);
  });

  it('calls cmd_detect_runtimes without force on initial mount for backwards compatibility', async () => {
    const { result } = renderHook(() => useRuntimeDetections(true));

    await waitFor(() => {
      expect(result.current.detecting).toBe(false);
    });

    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith('cmd_detect_runtimes');
    expect(result.current.detections.antigravity.readiness).toBe('ready');
    expect(result.current.detectionFailed).toBe(false);
  });

  it('passes { force: true } when retry() is triggered', async () => {
    const { result } = renderHook(() => useRuntimeDetections(true));

    await waitFor(() => {
      expect(result.current.detecting).toBe(false);
    });

    act(() => {
      result.current.retry();
    });

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledTimes(2);
    });

    expect(mockInvoke).toHaveBeenNthCalledWith(1, 'cmd_detect_runtimes');
    expect(mockInvoke).toHaveBeenNthCalledWith(2, 'cmd_detect_runtimes', { force: true });
  });

  it('does not invoke cmd_detect_runtimes when disabled', () => {
    const { result } = renderHook(() => useRuntimeDetections(false));

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.current.detecting).toBe(false);
    expect(result.current.detectionFailed).toBe(false);
  });

  it('sets detectionFailed when invoke rejects and clears it after successful retry', async () => {
    mockInvoke
      .mockRejectedValueOnce(new Error('ipc error'))
      .mockResolvedValueOnce(READY_DETECTIONS);

    const { result } = renderHook(() => useRuntimeDetections(true));

    await waitFor(() => {
      expect(result.current.detecting).toBe(false);
    });
    expect(result.current.detectionFailed).toBe(true);

    act(() => {
      result.current.retry();
    });

    await waitFor(() => {
      expect(result.current.detectionFailed).toBe(false);
    });
    expect(mockInvoke).toHaveBeenNthCalledWith(2, 'cmd_detect_runtimes', { force: true });
  });
});
