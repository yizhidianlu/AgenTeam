import { useMemo, useSyncExternalStore } from 'react';
import { getAccountSnapshot, subscribeAccount, retainAccountProjection } from './accountStore';
import { getHubAccountStatus, setHubCatalogForeground, syncHubLlmCatalog, type HubAccountStatus } from '@/config/services/hubAccountService';
import { resolveOrgModelAvailability, type OrgModelSelection } from '../../../shared/orgModelAvailability';

type Providers = OrgModelSelection['providers'];
function identity(status = getAccountSnapshot().status) {
  if (status?.state !== 'signedIn' || !status.baseUrl || !status.userId || !Number.isSafeInteger(status.generation) || status.generation < 0) return;
  return { baseUrl: status.baseUrl, userId: status.userId, generation: status.generation };
}

// Compare only the projected organization data. ConfigProvider also merges local
// CLI catalogs and provider ordering, neither of which establishes Hub trust.
function fingerprint(providers: Providers) {
  return JSON.stringify(providers.filter(p => p.id.startsWith('org:')).map(p =>
    [p.id, p.teamId, p.primaryModel, p.models]).sort(([a], [b]) => String(a).localeCompare(String(b))));
}
type Proof = { account: NonNullable<ReturnType<typeof identity>>; data: string; teams: HubAccountStatus['teams'] };
let proof: Proof | undefined;
const listeners = new Set<() => void>();
function publish(next?: Proof) {
  if (next === proof) return;
  proof = next;
  listeners.forEach(listener => listener());
}
export function invalidateOrgCatalog() {
  publish();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
let reload: (() => Promise<Providers | undefined>) | undefined;
let flight: Promise<void> | undefined;
let epoch = 0;

export function requestOrgCatalog(force = false): Promise<void> {
  const account = identity();
  if (!account) return Promise.resolve();
  if (flight) return flight;
  const ticket = epoch;
  flight = (async () => {
    try {
      await syncHubLlmCatalog(force);
      if (ticket !== epoch || !reload) return;
      // Normal can return Ok for a recent successful sync. Ok alone never
      // verifies anything. Require a committed post-sync read and host identity.
      publish();
      const providers = await reload();
      if (!providers || ticket !== epoch) return;
      const status = await getHubAccountStatus();
      if (ticket === epoch && JSON.stringify(identity(status)) === JSON.stringify(account)
        && JSON.stringify(identity()) === JSON.stringify(account)) {
        publish({ account, data: fingerprint(providers), teams: status.teams });
      }
    } catch {
      if (ticket === epoch) publish();
    } finally {
      if (ticket === epoch) flight = undefined;
    }
  })();
  return flight;
}

export function attachOrgCatalog(read: NonNullable<typeof reload>) {
  reload = read;
  const release = retainAccountProjection();
  let key: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function reset() {
    epoch++;
    flight = undefined;
    clearTimeout(timer);
    publish();
  }
  function accountChanged() {
    const next = JSON.stringify(identity());
    if (next === key) return;
    key = next;
    reset();
    if (key) void requestOrgCatalog();
  }
  const unsubscribe = subscribeAccount(accountChanged);
  accountChanged();
  function foreground(event: Event) {
    const visible = event.type !== 'blur' && !document.hidden;
    void setHubCatalogForeground(visible).catch(() => {});
    clearTimeout(timer);
    if (visible && key) timer = setTimeout(() => { void requestOrgCatalog(); }, 15000);
  }
  window.addEventListener('focus', foreground);
  window.addEventListener('blur', foreground);
  document.addEventListener('visibilitychange', foreground);
  return () => {
    reset();
    reload = undefined;
    unsubscribe();
    release();
    window.removeEventListener('focus', foreground);
    window.removeEventListener('blur', foreground);
    document.removeEventListener('visibilitychange', foreground);
  };
}

export function useOrgSelection(providers: Providers, providerId: string | undefined,
  model: string | undefined, effort: string | undefined, preview: boolean) {
  const snapshot = useSyncExternalStore(subscribe, () => proof);
  const org = providerId?.startsWith('org:');
  const data = useMemo(() => org ? fingerprint(providers) : undefined, [providers, org]);
  const provider = org ? providers.find(p => p.id === providerId) : undefined;
  const result = resolveOrgModelAvailability({
    providerId: providerId ?? '', modelId: model ?? provider?.primaryModel ?? '', reasoningEffort: effort,
    providers, verified: !!org && snapshot?.data === data,
    account: org && snapshot ? identity() : undefined, catalogAccount: snapshot?.account,
    teamId: snapshot?.teams?.find(team => 'org:' + team.slug === providerId)?.id,
  });
  const fallback = result.status === 'stale_with_fallback' ? result.fallbackModel : undefined;
  const blocked = result.status === 'org_unavailable_or_empty' || (!!fallback && !preview);
  return {
    blocked, fallback, model: preview && fallback ? fallback : model,
    effort: 'normalizedEffort' in result && !blocked ? result.normalizedEffort : effort,
  };
}
