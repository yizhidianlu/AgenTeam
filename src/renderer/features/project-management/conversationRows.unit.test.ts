import { expect, it } from 'vitest';
import { cleanTitle } from './conversationRows';

it('cleans titles by stripping wrapper, secrets and paths', () => {
  expect(cleanTitle('请帮我整理报告 https://example.org?q=123 C:/a')).toBe('整理报告');
  expect(cleanTitle('审核预算 token=secret')).toBe('审核预算');
  expect(cleanTitle('')).toBe('');
});
