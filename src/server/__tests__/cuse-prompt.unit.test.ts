import { isCuseEffectivelyEnabledForSession } from '../tools/cuse-admission';
import { buildSystemPromptAppend } from '../system-prompt';
import { expect, it } from 'vitest';
import { buildCliToolsAppend } from '../system-prompt-cli-tools';

it('only routes desktop control when explicitly enabled', () => {
  const scenario = { type: 'desktop' } as const;
  const off = buildCliToolsAppend(scenario);
  expect(buildCliToolsAppend(scenario, { cuseEnabled: false })).toBe(off);
  expect(off).not.toContain('<agenteam-desktop-control>');
  expect(buildCliToolsAppend(scenario, { cuseEnabled: true })).toContain('<agenteam-desktop-control>');
});

it.each(['builtin', 'claude-code', 'codex', 'antigravity'] as const)('stable %s session admission', runtime => {
  const enabled = [{ canonicalName: 'cuse', required: false }];
  const prompt = (skills = enabled, unavailable: string[] = [], allowlist = ['cuse']) => {
    const cuseEnabled = isCuseEffectivelyEnabledForSession(
      { enabledSkills: skills } as Parameters<typeof isCuseEffectivelyEnabledForSession>[0],
      unavailable, runtime === 'builtin' ? allowlist : undefined,
    );
    return buildSystemPromptAppend({ type: 'desktop' }, { runtime, cliToolsEnabled: true, cuseEnabled });
  };
  expect(prompt()).toContain('<agenteam-desktop-control>');
  expect(prompt()).toBe(prompt());
  expect(prompt([])).not.toContain('<agenteam-desktop-control>');
  expect(prompt(enabled, ['cuse'])).toBe(prompt([]));
  if (runtime === 'builtin') expect(prompt(enabled, [], [])).toBe(prompt([]));
});
