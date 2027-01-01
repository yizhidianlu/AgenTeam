import type { EffectiveProjectCapabilitySnapshot } from '../../shared/projectCapabilities';
import { isPluginSupportedOnPlatform } from '../../shared/unifiedPlugin';

export function isCuseEffectivelyEnabledForSession(
  snapshot: EffectiveProjectCapabilitySnapshot,
  unavailable: readonly string[],
  sdkAllowlist?: readonly string[],
): boolean {
  return !unavailable.includes('cuse') && (!sdkAllowlist || sdkAllowlist.includes('cuse'))
    && snapshot.enabledSkills.some(skill => skill.canonicalName === 'cuse'
      && (skill.required || isPluginSupportedOnPlatform(skill.platforms)));
}
