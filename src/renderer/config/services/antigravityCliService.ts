import { invoke } from '@tauri-apps/api/core';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTauriEnvironment } from '@/utils/browserMock';
import { openExternal } from '@/utils/openExternal';
import { ANTIGRAVITY_INSTALL_DOCS_URL } from '@/utils/antigravityCatalog';

type Action = 'install' | 'update' | 'login';

const errors = new Map([
  ['AGY_IN_USE', 'inUse'],
  ['AGY_ACTION_IN_PROGRESS', 'busy'],
  ['AGY_NETWORK_TIMEOUT', 'timeout'],
  ['AGY_EGRESS_RESTRICTED', 'restricted'],
  ['AGY_LOGIN_FAILED', 'loginFailed'],
]);

export function useAntigravityCliAction(
  refresh: () => void,
  toast: { success(message: string): void; error(message: string): void } | null,
) {
  const { t } = useTranslation('settings');
  const running = useRef(false);
  const [busyAction, setBusy] = useState<Action>();
  const [showDocs, setShowDocs] = useState(false);

  async function onAction(action: Action) {
    if (running.current) return;
    if (!isTauriEnvironment()) return openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
    running.current = true;
    setBusy(action);
    setShowDocs(false);
    try {
      await invoke('cmd_antigravity_cli_action', { action });
      // useAntigravityCatalog.refresh also triggers runtimeDetection.retry.
      refresh();
      toast?.success(t(`providers.antigravityCli.${action}Success`));
    } catch (error) {
      const reason = errors.get(String(error)) ?? 'failed';
      setShowDocs(['timeout', 'failed', 'loginFailed'].includes(reason));
      toast?.error(t(`providers.antigravityCli.${reason}`));
    } finally {
      running.current = false;
      setBusy(undefined);
    }
  }

  return { busyAction, onAction, showDocs };
}
