import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import postcss, { type AtRule, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom does no hit testing and never matches :active, so these cascade
// contracts guard behaviour that only shows up in a real browser.
const root = postcss.parse(readFileSync(resolve(import.meta.dirname, 'projectManagement.css'), 'utf8'));

function declaration(selector: string, prop: string, media?: string) {
  let found: { value: string; important: boolean } | undefined;
  root.walkRules((rule: Rule) => {
    const parent = rule.parent as AtRule | undefined;
    const ruleMedia = parent?.type === 'atrule' ? parent.params : undefined;
    if (ruleMedia !== media || !rule.selectors.includes(selector)) return;
    rule.walkDecls(prop, (decl) => {
      found = { value: decl.value, important: Boolean(decl.important) };
    });
  });
  return found;
}

describe('project management card css contracts', () => {
  it('keeps the whole-card click target while the title is pressed', () => {
    // The global `button:active` scale would make the title the containing
    // block of its own ::after and shrink the target before mouseup.
    expect(declaration('.pm-root .card .tt:active', 'transform')).toEqual({ value: 'none', important: true });
  });

  it('drops the dark tag fill under muted tag text', () => {
    const selector = "html[data-color-scheme='dark'] .pm-root :is(.tag.pl, .tag.calm)";
    expect(declaration(selector, 'background')?.value).toBe('none');
  });

  it('does not move cards on hover when motion is reduced', () => {
    expect(declaration('.pm-root .card.hv:hover', 'transform', '(prefers-reduced-motion: reduce)')?.value).toBe('none');
  });
});
