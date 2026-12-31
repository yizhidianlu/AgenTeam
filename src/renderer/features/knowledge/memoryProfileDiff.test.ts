import { expect, it } from 'vitest';
import { profileDiff, visibleRows, stripComments } from './memoryProfileDiff';

it('hides multiline guidance, preserving real lines and incomplete comments', () => {
  expect(stripComments('a\n<!-- x\ny -->\nb<!-- z -->!')).toBe('a\nb!');
  expect(stripComments('a<!-- unfinished')).toBe('a<!-- unfinished');
  expect(profileDiff('a', 'a').status).toBe('same');
  expect(profileDiff('a', 'a\r\n<!-- x -->\r\n ').status).toBe('format');
});

it('pairs replacements and separates distant changes with context', () => {
  const d = profileDiff('a\nb\nc\nd\ne\nf\ng\nh', 'x\nb\nc\nd\ne\nf\ng\ny\nz');
  expect(d.counts).toEqual({ added: 1, removed: 0, modified: 2 });
  expect(visibleRows(d.rows).map((r) => r?.right)).toEqual(['x', 'b', 'c', undefined, 'f', 'g', 'y', 'z']);
  expect(profileDiff('a\nb', 'a').counts.removed).toBe(1);
  expect(profileDiff('a', 'a\nb').counts.added).toBe(1);
  expect(profileDiff('', 'a').counts.added).toBe(1);
});
