import { expect, it } from 'vitest';
import { INTERNAL_CLI_FLAGS } from './internalCliFlags';
import { validateInternalCliInvocation, buildRequestBody } from './agenteam';

it('publishes only host-managed review arguments', () => {
  expect(INTERNAL_CLI_FLAGS['peer-review/start']).toEqual(['team', 'teamId', 'promptFile', 'rounds', 'idempotencyKey']);
  expect(validateInternalCliInvocation(['peer-review', 'start'], { seats: 'x' })?.code).toBe('UNKNOWN_FLAG');
  expect(validateInternalCliInvocation(['peer-review', 'start'], { team: 't', promptFile: 'file' })).toBeUndefined();
  expect(buildRequestBody('peer-review', 'start', [], {
    team: ' team ', promptFile: 'package.json', rounds: '1', idempotencyKey: 'r.1',
  })).toMatchObject({ teamId: 'team', roundMode: 'one_round', idempotencyKey: 'r.1', promptText: expect.stringContaining('agenteam') });
  expect(buildRequestBody('peer-review', 'status', ['run'], {})).toEqual({ runId: 'run' });
});
