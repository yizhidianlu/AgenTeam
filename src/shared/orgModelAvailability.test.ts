import { describe, expect, it } from 'vitest';
import { resolveOrgModelAvailability as resolve } from './orgModelAvailability';

const model = {
  model: 'm',
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
  defaultReasoningEffort: 'low',
};
const provider = { id: 'org:a', teamId: '1', primaryModel: 'm', models: [{ model: 'other' }, model] };
const account = { baseUrl: 'https://hub.test', userId: 'u', generation: 1 };
const input = {
  providerId: provider.id, teamId: '1', modelId: 'm', reasoningEffort: 'high',
  providers: [provider], account, catalogAccount: account, verified: true,
};

describe('organization model availability', () => {
  it('passes custom models through untouched', () => {
    expect(resolve({ ...input, providerId: 'custom', verified: false })).toEqual({
      status: 'valid', normalizedEffort: 'high',
    });
  });
  it('checks tiers even when the model has not changed', () => {
    expect(resolve(input)).toEqual({ status: 'valid', normalizedEffort: 'high' });
    for (const [changes, expected] of [
      [{ hideReasoningEffort: true }, undefined],
      [{ supportedReasoningEfforts: [] }, undefined],
      [{ supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, 'low'],
    ] as const) {
      expect(resolve({ ...input, providers: [{ ...provider, models: [{ ...model, ...changes }] }] }))
        .toStrictEqual({ status: 'valid', normalizedEffort: expected });
    }
  });
  it('suggests only the same team primary and resets the effort', () => {
    expect(resolve({ ...input, modelId: 'gone' })).toEqual({
      status: 'stale_with_fallback', fallbackModel: 'm', normalizedEffort: 'low',
    });
  });
  it('does not cross teams or revive an empty catalog', () => {
    for (const providers of [[], [{ ...provider, models: [] }], [{ ...provider, teamId: '2' }],
      [{ ...provider, id: 'org:b' }]]) {
      expect(resolve({ ...input, providers }).status).toBe('org_unavailable_or_empty');
    }
  });
  it('does not infer revocation from missing, offline or stale account data', () => {
    expect(resolve({ ...input, verified: false, providers: [] }).status).toBe('unverified');
    for (const catalogAccount of [undefined, { ...account, generation: 2 }, { ...account, userId: 'z' },
      { ...account, baseUrl: 'https://other.test' }]) {
      expect(resolve({ ...input, catalogAccount }).status).toBe('unverified');
    }
  });
});
