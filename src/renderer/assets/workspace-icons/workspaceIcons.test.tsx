// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import WorkspaceIconGrid from '@/components/launcher/WorkspaceIconGrid';
import { getSystemPresetProjectMetadata, PRESET_TEMPLATES } from '../../../shared/config-types';

import {
  DEFAULT_WORKSPACE_ICON,
  WORKSPACE_AVATAR_CHARACTERS,
  WORKSPACE_AVATAR_STYLES,
  resolveWorkspaceAvatar,
  resolveWorkspaceIconId,
} from './index';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

// Values earlier releases wrote into project.icon: retired glyph IDs, the
// old folder default, portrait IDs and emoji.
const RETIRED_VALUES = ['project', 'agenteam-t', 'robot', 'moon-stars', 'folder-open', 'companion-star', '🚀'];

describe('workspace avatars', () => {
  it('offers six styles of the same twelve characters, default pixel lead first', () => {
    expect(WORKSPACE_AVATAR_STYLES).toEqual(['pixel', 'line', 'clay', 'cyber', 'oil', 'watercolor']);
    expect(WORKSPACE_AVATAR_CHARACTERS).toHaveLength(12);
    expect(DEFAULT_WORKSPACE_ICON).toBe('pixel-lead');
    expect(WORKSPACE_AVATAR_CHARACTERS[0].id).toBe('lead');
  });

  it('starts every new project and template on the default avatar', () => {
    expect(getSystemPresetProjectMetadata('atmer').icon).toBe(DEFAULT_WORKSPACE_ICON);
    for (const template of PRESET_TEMPLATES) {
      expect(resolveWorkspaceIconId(template.icon), template.id).toBe(DEFAULT_WORKSPACE_ICON);
    }
  });

  it('resolves every stored style-character pair to itself', () => {
    for (const style of WORKSPACE_AVATAR_STYLES) {
      for (const character of WORKSPACE_AVATAR_CHARACTERS) {
        const id = `${style}-${character.id}`;
        expect(resolveWorkspaceAvatar(id)).toMatchObject({ id, style, character: { id: character.id } });
      }
    }
  });

  it.each([undefined, null, '', ...RETIRED_VALUES, 'constructor', '__proto__', 'cartoon-lead', 'pixel-unknown'])(
    'shows the default avatar for unset, retired or unknown value %s',
    (value) => {
      expect(resolveWorkspaceIconId(value)).toBe(DEFAULT_WORKSPACE_ICON);
      const { container } = render(<WorkspaceIcon icon={value ?? undefined} size={16} />);
      const svg = container.querySelector('svg')!;
      expect(svg).toHaveAttribute('data-workspace-icon', DEFAULT_WORKSPACE_ICON);
      expect(container.textContent).toBe('');
    },
  );

  it('renders every avatar as one SVG at the requested size with document-unique paint IDs', () => {
    const { container } = render(
      <>
        <WorkspaceIcon icon="oil-sky" size={20} className="test-icon" />
        <WorkspaceIcon icon="oil-sky" size={20} />
      </>,
    );
    const [first, second] = container.querySelectorAll('svg');
    expect(first).toHaveAttribute('width', '20');
    expect(first).toHaveClass('test-icon', 'shrink-0');
    const ids = [...container.querySelectorAll('[id]')].map((node) => node.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const node of second.querySelectorAll('[filter],[fill^="url("]')) {
      const ref = (node.getAttribute('filter') ?? node.getAttribute('fill'))!.slice(5, -1);
      expect(second.querySelector(`[id="${ref}"]`), ref).not.toBeNull();
    }
  });

  it('draws pixel avatars on a crisp 16-cell grid and line avatars in the character token', () => {
    const { container } = render(
      <>
        <WorkspaceIcon icon="pixel-lead" size={16} />
        <WorkspaceIcon icon="line-sprout" size={16} />
      </>,
    );
    const [pixel, line] = container.querySelectorAll('svg');
    expect(pixel).toHaveAttribute('viewBox', '0 0 16 16');
    expect(pixel).toHaveAttribute('shape-rendering', 'crispEdges');
    expect(line.style.color).toBe('var(--agent-avatar-sprout)');
  });

  it.each([undefined, 'clay-rose'])('keeps character names in tooltips and out of the header for %s', (value) => {
    const { container, getByText, queryByRole } = render(<WorkspaceIconGrid value={value} onSelect={vi.fn()} />);
    const header = getByText(/^agentSettings\.basics\.avatarCharacter/, { selector: 'span' }).textContent;
    expect(header).toBe('agentSettings.basics.avatarCharacter');
    expect(header).not.toContain('·');
    expect(header).not.toContain('agentSettings.basics.avatarCharacters.');

    const lead = container.querySelector('[data-avatar-character="lead"]');
    const reset = queryByRole('button', { name: 'agentSettings.basics.resetIcon' });
    if (value === undefined) {
      expect(lead).toHaveAttribute('title', 'agentSettings.basics.avatarCharacters.lead · agentSettings.basics.defaultIcon');
      expect(reset).toBeNull();
    } else {
      expect(lead).toHaveAttribute('title', 'agentSettings.basics.avatarCharacters.lead');
      expect(reset).toBeInTheDocument();
    }
  });

  it('picks style and character independently and always reports a full avatar ID', () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(<WorkspaceIconGrid value={undefined} onSelect={onSelect} />);
    expect(container.querySelectorAll('[data-avatar-style]')).toHaveLength(6);
    expect(container.querySelectorAll('[data-avatar-character]')).toHaveLength(12);
    expect(container.querySelector('[data-avatar-style="pixel"]')).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('[data-avatar-character="lead"]')).toHaveAttribute('aria-pressed', 'true');
    expect(container).not.toHaveTextContent('agentSettings.basics.resetIcon');
    expect(container.querySelector('p')).toBeNull();

    fireEvent.click(container.querySelector('[data-avatar-style="clay"]')!);
    expect(onSelect).toHaveBeenLastCalledWith('clay-lead');

    rerender(<WorkspaceIconGrid value="clay-lead" onSelect={onSelect} />);
    fireEvent.click(container.querySelector('[data-avatar-character="rose"]')!);
    expect(onSelect).toHaveBeenLastCalledWith('clay-rose');

    rerender(<WorkspaceIconGrid value="clay-rose" onSelect={onSelect} />);
    expect(container.querySelector('[data-avatar-character="rose"] svg')).toHaveAttribute('data-workspace-icon', 'clay-rose');
    fireEvent.click(container.querySelector('[data-avatar-style="cyber"]')!);
    expect(onSelect).toHaveBeenLastCalledWith('cyber-rose');

    fireEvent.click([...container.querySelectorAll('button')].find((b) => b.textContent === 'agentSettings.basics.resetIcon')!);
    expect(onSelect).toHaveBeenLastCalledWith(DEFAULT_WORKSPACE_ICON);
  });

  it('vertically centers pixel heads symmetrically (y=2..13, center=8.0) and renders all six styles', () => {
    for (const character of WORKSPACE_AVATAR_CHARACTERS) {
      const { container, unmount } = render(<WorkspaceIcon icon={`pixel-${character.id}`} size={16} />);
      const ys: number[] = [];
      for (const path of container.querySelectorAll('path')) {
        const d = path.getAttribute('d') ?? '';
        for (const match of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
          ys.push(Number(match[2]));
        }
      }
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      expect(minY, character.id).toBe(2);
      expect(maxY, character.id).toBe(13);
      // Cell row span [2, 14) has exact geometric center (2 + 14) / 2 === 8.0 in 16×16 viewBox.
      expect((minY + (maxY + 1)) / 2, character.id).toBe(8);
      unmount();
    }

    // All 6 styles render cleanly and vector head paths start at y=10 (top 10, bottom 10 → center 32.0).
    for (const style of WORKSPACE_AVATAR_STYLES) {
      const { container, unmount } = render(<WorkspaceIcon icon={`${style}-lead`} size={16} />);
      const svg = container.querySelector('svg');
      expect(svg, style).not.toBeNull();
      expect(svg!.querySelectorAll('path').length, style).toBeGreaterThan(0);
      if (style !== 'pixel') {
        expect(svg, style).toHaveAttribute('viewBox', '0 0 64 64');
        const headPath = [...svg!.querySelectorAll('path')].find((p) => (p.getAttribute('d') ?? '').startsWith('M22 10H42'));
        expect(headPath, `${style} centered HEAD path`).toBeDefined();
      }
      unmount();
    }
  });

  it('follows --agent-avatar-lead via CSS variables across all lead styles without affecting other characters', () => {
    const { container: pixelLead } = render(<WorkspaceIcon icon="pixel-lead" size={16} />);
    const pixelFills = [...pixelLead.querySelectorAll('path')].map((p) => p.getAttribute('fill') ?? '');
    expect(pixelFills).toContain('var(--agent-avatar-lead, #E3876A)');
    expect(pixelFills).toContain('color-mix(in srgb, var(--agent-avatar-lead, #E3876A) 50%, #000000 50%)');
    expect(pixelFills).toContain('color-mix(in srgb, var(--agent-avatar-lead, #E3876A) 84%, #000000 16%)');
    expect(pixelFills).toContain('color-mix(in srgb, var(--agent-avatar-lead, #E3876A) 62%, #ffffff 38%)');

    for (const style of ['clay', 'oil'] as const) {
      const { container } = render(<WorkspaceIcon icon={`${style}-lead`} size={16} />);
      const stopColors = [...container.querySelectorAll('stop')].map((s) => s.getAttribute('stop-color') ?? '');
      expect(stopColors, style).toContain('var(--agent-avatar-lead, #E3876A)');
      expect(stopColors.some((color) => color.startsWith('color-mix(in srgb, var(--agent-avatar-lead, #E3876A)')), style).toBe(true);
    }

    const { container: wcLead } = render(<WorkspaceIcon icon="watercolor-lead" size={16} />);
    const wcFills = [...wcLead.querySelectorAll('path')].map((p) => p.getAttribute('fill') ?? '');
    expect(wcFills.some((fill) => fill.startsWith('color-mix(in srgb, var(--agent-avatar-lead, #E3876A)'))).toBe(true);

    const { container: cyberLead } = render(<WorkspaceIcon icon="cyber-lead" size={16} />);
    const cyberStrokes = [...cyberLead.querySelectorAll('path')].map((p) => p.getAttribute('stroke') ?? '');
    const cyberFills = [...cyberLead.querySelectorAll('path')].map((p) => p.getAttribute('fill') ?? '');
    expect(cyberStrokes).toContain('var(--agent-avatar-lead, #FF7A59)');
    expect(cyberFills.some((fill) => fill.includes('var(--agent-avatar-lead, #FF7A59)'))).toBe(true);

    // Non-lead characters retain their static hex palette untouched.
    for (const icon of ['pixel-sky', 'clay-rose', 'cyber-sprout'] as const) {
      const { container } = render(<WorkspaceIcon icon={icon} size={16} />);
      expect(container.innerHTML, icon).not.toContain('--agent-avatar-lead');
    }
  });

  it('defines every line colour token for both color schemes', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../../index.css'), 'utf8').replace(/\r\n/g, '\n');
    for (const scheme of [':root', "html[data-color-scheme='dark']"]) {
      const start = css.indexOf(`${scheme} {\n  /* agent-avatar line colours */`);
      expect(start, scheme).toBeGreaterThanOrEqual(0);
      const block = css.slice(start, css.indexOf('}', start));
      for (const character of WORKSPACE_AVATAR_CHARACTERS) {
        expect(block, `${scheme} ${character.id}`).toContain(`--agent-avatar-${character.id}:`);
      }
    }
  });
});
