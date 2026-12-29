import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('keeps the Codex success check and ready copy without a model picker screenshot', () => {
  const renderer = resolve(import.meta.dirname, '../..');
  const source = readFileSync(resolve(import.meta.dirname, 'SettingsPage.tsx'), 'utf8');
  const section = source.match(/\{isLoginSucceeded && \(\s*(<section\b[\s\S]*?<\/section>)/)?.[1];

  expect(section).toContain('<CheckIcon');
  expect(section).toContain('providers.loginDialog.codexReadyTitle');
  expect(section).toContain('providers.loginDialog.codexReadyDescription');
  expect.soft(section).not.toMatch(/<img\b|codex\w*Selector(?:Onboarding|Alt)/);
  expect.soft(globSync('assets/onboarding/codex-*selector.png', { cwd: renderer })).toEqual([]);
  for (const locale of ['zh-CN', 'en-US']) {
    const path = resolve(renderer, 'i18n/locales', locale, 'settings.json');
    const { providers } = JSON.parse(readFileSync(path, 'utf8'));
    expect.soft(Object.keys(providers.loginDialog), locale).not.toContainEqual(expect.stringMatching(/^codex\w*SelectorAlt$/));
  }
});
