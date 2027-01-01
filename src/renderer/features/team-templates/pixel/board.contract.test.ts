import { readFileSync, existsSync } from 'node:fs';
import { it, expect } from 'vitest';

it.each(['agenteam-light', 'agenteam-warm', 'court', 'river'])('defines both pixel palettes for %s', (theme) => {
  const css = readFileSync('src/renderer/theme/themes/' + theme + '.css', 'utf8');
  for (const token of ['wall', 'trim', 'floor-a', 'floor-b'])
    expect(css.split('--px-' + token + ':')).toHaveLength(3);
});
it.each(['features/team-templates/TemplatePixelScene', 'components/directory-panel/TeamBoardPixel'])(
  'shares scene primitives in %s',
  (path) => {
    expect(existsSync('src/renderer/' + path + '.tsx')).toBe(true);
    const source = readFileSync('src/renderer/' + path + '.tsx', 'utf8');
    expect(source).toContain('pixel/scene');
    for (const fn of ['getPalette', 'leadSpriteFrame', 'drawPixels', 'drawSpeechBubble'])
      expect(source).toContain(fn + '(');
  },
);
