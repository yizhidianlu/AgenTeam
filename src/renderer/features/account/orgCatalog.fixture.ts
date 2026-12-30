import { vi } from 'vitest';
import * as hub from '@/config/services/hubAccountService';
import * as store from './accountStore';
import { attachOrgCatalog, requestOrgCatalog } from './orgCatalog';
import type { Provider } from '@/config/types';

export async function verifyCatalog(providers: Provider[], read = () => providers) {
  const status = { state: 'signedIn', userId: 'u', baseUrl: 'hub', generation: 1,
    teams: [{ id: '1', slug: 'a' }] } as hub.HubAccountStatus;
  const snapshot = { ...store.getAccountSnapshot(), status };
  const account = vi.spyOn(store, 'getAccountSnapshot').mockReturnValue(snapshot);
  const get = vi.spyOn(hub, 'getHubAccountStatus').mockResolvedValue(status);
  const sync = vi.spyOn(hub, 'syncHubLlmCatalog').mockResolvedValue(undefined);
  const stop = attachOrgCatalog(async () => read());
  await requestOrgCatalog();
  return () => {
    stop();
    account.mockRestore();
    get.mockRestore();
    sync.mockRestore();
  };
}
