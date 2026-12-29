import { expect, it } from 'vitest';
import cases from './fixtures/wake-policy-parity.json';
import { evaluate, priority, type WakeInput } from './wakePolicy';

it('orders humans before replies, continuations and triggers', () => {
  expect([priority('human'), priority('reply'), priority('continue'), priority('trigger')]).toEqual([4, 3, 2, 1]);
});

it.each(cases)('wake policy %# $input', ({ input, expected }) => {
  expect(evaluate(input as WakeInput)).toStrictEqual(expected);
});

it.each([{ urgentOrError: true }, { hasGoalDependency: true }])('flushes protected replies %j', flags => {
  expect(evaluate({ kind: 'reply', nowMs: 0, replyType: 'passive', pendingCount: 1, ...flags }))
    .toEqual({ action: 'direct', flushPendingBefore: true });
});
