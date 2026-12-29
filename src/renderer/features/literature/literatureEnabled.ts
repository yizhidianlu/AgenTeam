import { useEffect, useMemo, useState } from 'react';
import { fetchUnifiedPlugins } from '@/api/unifiedPlugins';
import { resolveSessionPluginEnabled, type UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { isLiteraturePluginId } from '../../../shared/literatureConfig';
import type { AgentPluginOverrides } from '../../../shared/unifiedPlugin';

interface LiteratureScope {
  refresh?: number;
  sessionId?: string | null;
  agentId?: string | null;
  workspacePath?: string | null;
  sessionOverrides?: AgentPluginOverrides;
  teamOverrides?: AgentPluginOverrides;
  globalPlugins?: Record<string, boolean>;
  legacyEnabledPluginIds: string[];
}

type Plugin = Pick<UnifiedPluginView, 'id' | 'effectiveEnabled'>;

export function resolveLiteratureEffectiveEnabled(
  plugins: readonly Plugin[] | undefined,
  sessionOverrides: AgentPluginOverrides | undefined,
  legacyEnabledPluginIds: readonly string[],
) {
  const plugin = plugins?.find(({ id }) => isLiteraturePluginId(id));
  return plugin
    ? resolveSessionPluginEnabled(plugin, sessionOverrides)
    : legacyEnabledPluginIds.some(isLiteraturePluginId);
}

export function useLiteratureEnabled({
  agentId, workspacePath, sessionId, sessionOverrides, teamOverrides,
  globalPlugins, legacyEnabledPluginIds, refresh,
}: LiteratureScope) {
  const scope = useMemo(() => ({
    agentId: agentId ?? undefined,
    workspacePath: workspacePath ?? undefined,
    sessionId,
  }), [agentId, workspacePath, sessionId]);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; plugins?: Plugin[] }>();

  useEffect(() => {
    let generation = 0;
    const reload = async () => {
      const request = ++generation;
      const response = await fetchUnifiedPlugins({
        agentId: scope.agentId,
        workspacePath: scope.workspacePath,
      }).catch(() => null);
      if (request === generation) {
        setSnapshot({ scope, plugins: response?.success ? response.plugins : undefined });
      }
    };
    void reload();
    window.addEventListener('focus', reload);
    window.addEventListener('agenteam:plugins-changed', reload);
    return () => {
      generation++;
      window.removeEventListener('focus', reload);
      window.removeEventListener('agenteam:plugins-changed', reload);
    };
  }, [scope, sessionOverrides, teamOverrides, globalPlugins, refresh]);

  return useMemo(() => resolveLiteratureEffectiveEnabled(
    snapshot?.scope === scope ? snapshot.plugins : undefined,
    sessionOverrides,
    legacyEnabledPluginIds,
  ), [scope, snapshot, sessionOverrides, legacyEnabledPluginIds]);
}
