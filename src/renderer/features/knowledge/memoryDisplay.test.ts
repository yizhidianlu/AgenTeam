import { it, expect } from 'vitest';
import { digest, visible, parseDisplay } from './memoryDisplay';
const t = (s: string) => s;
it.each(['C#', '#223', 'x_1', 'a < b', '2 * 3', '-5', '-3.2', '7. 编号', '2027-01-01 事件'])(
  'preserves %s',
  (s) => expect(visible(parseDisplay(s, t))).toBe(s),
);
it.each(['## 标题', '标题\n===', '**标题**：'])('extracts %s once', (heading) => {
  const d = digest(
    heading + '\n\n- 2027-01-01 [链接](javascript:alert)\n  - 子项\n\n> 引用\n\n|甲|乙|\n|-|-|\n|表|格|',
    'old',
    t,
  );
  expect(d.title).toBe('标题');
  expect(d.summary).toBe('链接；子项；引用；甲；乙；表；格');
});
it('drops executable markup and keeps ordinary text', () => {
  expect(
    visible(
      parseDisplay(
        '<!-- hide -->\n<script>alert(1)</script>\n<style>evil</style>\n\n<span style="color:red">文字</span><img onerror="evil">',
        t,
      ),
    ),
  ).toBe('文字');
});
it('reads code and maps document references', () => {
  expect(visible(parseDisplay('`team/03-USER.md` ./foo/bar.md memory/USER.md\n\n~~~\nC#\n~~~', t))).toBe(
    'memory.ui.me bar memory.ui.me；C#',
  );
});
it('moves entry dates to the end only in profiles', () =>
  expect(visible(parseDisplay('- 2027-01-01 事件', t, true))).toBe('事件 （2027-01-01）'));

it('extracts dated list titles', () => {
  const result = digest('- (2026-12-24) **派单与复核。** 内容', 'old', t);
  expect(result.title).toBe('派单与复核');
  expect(result.summary).toBe('内容');
});

it.each([
  ['甲。  \n\n乙', '甲。乙'],
  ['甲；\n\n乙', '甲；乙'],
  ['甲\n\n乙', '甲；乙'],
  ['- 甲。\n- 乙！\n\n> 丙？\n\n丁', '甲。乙！丙？丁'],
])('joins summary blocks without punctuation collisions %s', (raw, expected) => {
  expect(digest(raw, 'title', t).summary).toBe(expected);
});
