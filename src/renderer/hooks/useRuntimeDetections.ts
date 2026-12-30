import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { RuntimeDetections } from '../../shared/types/runtime';

const DEFAULT_DETECTIONS: RuntimeDetections = {
  builtin: { installed: true },
  antigravity: { installed: false },
  'claude-code': { installed: false },
  codex: { installed: false },
};

export function useRuntimeDetections(enabled = true) {
  const [request, setRequest] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    request: number;
    detections?: RuntimeDetections;
  }>();
  const retry = useCallback(() => setRequest(value => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const detectPromise = request > 0
      ? invoke<RuntimeDetections>('cmd_detect_runtimes', { force: true })
      : invoke<RuntimeDetections>('cmd_detect_runtimes');
    void detectPromise
      .then(detections => {
        if (!cancelled) setSnapshot({ request, detections });
      })
      .catch(() => {
        if (!cancelled) setSnapshot({ request });
      });
    return () => { cancelled = true; };
  }, [enabled, request]);
  return {
    detections: snapshot?.detections ?? DEFAULT_DETECTIONS,
    detecting: enabled && snapshot?.request !== request,
    detectionFailed: enabled && snapshot?.request === request && !snapshot.detections,
    retry,
  };
}
