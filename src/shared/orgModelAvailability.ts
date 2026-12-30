import type { ModelEntity, Provider } from './config-types';

type CatalogAccount = { baseUrl: string; userId: string; generation: number };
type CatalogModel = Pick<ModelEntity, 'model' | 'hideReasoningEffort' | 'defaultReasoningEffort'> & {
  supportedReasoningEfforts?: readonly { reasoningEffort: string }[];
};

export interface OrgModelSelection {
  providerId: string;
  teamId?: string;
  modelId: string;
  /** Only the effort of the runtime being resolved. */
  reasoningEffort?: string;
  providers: readonly (Pick<Provider, 'id' | 'teamId' | 'primaryModel'> & {
    models: readonly CatalogModel[];
  })[];
  /** True only after an authoritative successful refresh for this snapshot. */
  verified: boolean;
  account?: CatalogAccount;
  catalogAccount?: CatalogAccount;
}

export type OrgModelAvailability =
  | { status: 'valid'; normalizedEffort: string | undefined }
  | { status: 'stale_with_fallback'; fallbackModel: string; normalizedEffort: string | undefined }
  | { status: 'org_unavailable_or_empty' }
  | { status: 'unverified' };

function normalize(model: CatalogModel, selected?: string): string | undefined {
  if (model.hideReasoningEffort) return undefined;
  const allowed = model.supportedReasoningEfforts;
  return [selected, model.defaultReasoningEffort].find(value =>
    value && (!allowed || allowed.some(option => option.reasoningEffort === value)));
}

export function resolveOrgModelAvailability(input: OrgModelSelection): OrgModelAvailability {
  const { providerId, teamId, modelId, reasoningEffort, account, catalogAccount } = input;
  if (!providerId.startsWith('org:')) return { status: 'valid', normalizedEffort: reasoningEffort };
  if (!input.verified || !account?.userId || !account.baseUrl || !catalogAccount
    || account.userId !== catalogAccount.userId || account.baseUrl !== catalogAccount.baseUrl
    || account.generation !== catalogAccount.generation) return { status: 'unverified' };

  const provider = input.providers.find(item => item.id === providerId);
  if (!provider || (teamId && provider.teamId !== teamId)) return { status: 'org_unavailable_or_empty' };
  const models = provider.models.filter(item => item.model.trim());
  const current = models.find(item => item.model === modelId);
  if (current) return { status: 'valid', normalizedEffort: normalize(current, reasoningEffort) };
  if (!models.length) return { status: 'org_unavailable_or_empty' };
  if (!teamId) return { status: 'unverified' };
  const primary = models.find(item => item.model === provider.primaryModel) ?? models[0];
  return { status: 'stale_with_fallback', fallbackModel: primary.model, normalizedEffort: normalize(primary) };
}
