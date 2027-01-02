import { useEffect, useSyncExternalStore } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import {
  HUB_ACCOUNT_CHANGED_EVENT,
  type HubAccountStatus,
} from '@/config/services/hubAccountService';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { Client } from './deviceLinkClient';

export const devices = new Client(undefined, undefined, undefined, () =>
  window.dispatchEvent(new Event(CUSTOM_EVENTS.OPEN_ACCOUNT_LOGIN)),
);
export function useOnlineDevices() {
  const view = useSyncExternalStore(devices.subscribe, devices.snapshot);
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    // Browser shells can expose the bridge before window metadata is available.
    try {
      if (getCurrentWindow().label !== 'main') return;
    } catch {
      return;
    }
    const controller = new AbortController();
    let generation = -1;
    void Promise.all([
      listenWithCleanup('device-link://change', (e) => devices.event(e.payload), controller.signal),
      listenWithCleanup<HubAccountStatus>(
        HUB_ACCOUNT_CHANGED_EVENT,
        ({ payload }) => {
          if (payload.generation > generation) {
            generation = payload.generation;
            devices.accountChanged(payload.state === 'signedIn');
          }
        },
        controller.signal,
      ),
    ]).then((handles) => {
      if (!controller.signal.aborted && handles.every((h) => h.isRegistered()))
        void devices.start();
    });
    return () => {
      controller.abort();
      devices.stop();
    };
  }, []);
  return view?.data.devices.filter((d) => d.online && d.trustStatus === 'paired').length ?? 0;
}
