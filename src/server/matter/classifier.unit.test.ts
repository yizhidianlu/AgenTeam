import { afterEach, expect, it, vi } from 'vitest';
import { classifyTurnOnce, setMatterClassifier } from './classifier';

afterEach(() => {
  setMatterClassifier();
  vi.useRealTimers();
});

it('never sends sensitive excerpts and deduplicates uncertain turns', async () => {
  const provider = vi.fn(async () => ({ title: 'Summary' }));
  setMatterClassifier(provider);
  await classifyTurnOnce('s', 'secret', 'dispatch', 'password=not-for-model', []);
  const classify = () => classifyTurnOnce('s', 't', 'dispatch', 'Summarize', ['token=private']);
  await Promise.all([classify(), classify()]);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider).toHaveBeenCalledWith({ phase: 'dispatch', quote: 'Summarize', titles: [''] }, expect.anything());
});

it('falls back on timeout', async () => {
  vi.useFakeTimers();
  setMatterClassifier(() => new Promise(() => undefined));
  const result = classifyTurnOnce('s', 't', 'question', 'Review?', []);
  await vi.advanceTimersByTimeAsync(1200);
  expect(await result).toBeUndefined();
});
