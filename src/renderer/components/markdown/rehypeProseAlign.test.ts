import { describe, expect, it } from 'vitest';

import {
  PROSE_HAN_RATIO_MIN,
  PROSE_UNBREAKABLE_MAX,
  rehypeProseAlign,
  rehypeProseAlignStreaming,
  shouldJustifyProseText,
  type ProseHastNode,
} from './rehypeProseAlign';

function el(
  tagName: string,
  children: ProseHastNode[] = [],
  properties: Record<string, unknown> = {},
  data?: Record<string, unknown>,
): ProseHastNode {
  return { type: 'element', tagName, properties, data, children };
}

function text(value: string): ProseHastNode {
  return { type: 'text', value };
}

describe('rehypeProseAlign unit contract (#234)', () => {
  it('enforces conservative Han ratio (0.3) and unbreakable token threshold (18)', () => {
    expect(PROSE_HAN_RATIO_MIN).toBe(0.3);
    expect(PROSE_UNBREAKABLE_MAX).toBe(18);

    expect(shouldJustifyProseText('')).toBe(false);
    expect(shouldJustifyProseText('   \n\t ')).toBe(false);
    expect(shouldJustifyProseText('中文叙事段落长度充足，标点自然断开。')).toBe(true);
    expect(shouldJustifyProseText('这是一段包含十七字符标记 abc12345678901234 的中文测试段落')).toBe(true); // 17 chars token
    expect(shouldJustifyProseText('这是一段包含十八字符标记 abc123456789012345 的中文测试段落')).toBe(false); // 18 chars token
    expect(shouldJustifyProseText('Pure English sentence without Han characters')).toBe(false);
  });

  it('classifies root and blockquote paragraphs while skipping lists, headings, tables, and complex inline elements', () => {
    const cn = '这是一段足够长的中文叙事说明，用于测试分类器对各类块级与行内结构的准确判断。';
    const tree: ProseHastNode = {
      type: 'root',
      children: [
        el('p', [text(cn)]),
        el('blockquote', [el('p', [text(cn)])]),
        el('ul', [el('li', [el('p', [text(cn)])])]),
        el('h2', [text(cn)]),
        el('p', [text('包含公式 '), el('span', [text('x+1')], { className: ['katex'] }), text(' 的中文段落。')]),
        el('p', [text('包含图片 '), el('img', [], { src: 'https://example.com/a.png' }), text(' 的中文段落。')]),
        el('p', [text('第一行中文内容'), el('br'), text('第二行中文内容。')]),
        el('p', [text('请查看 '), el('a', [text('说明文档')], { href: 'file:///C:/repo/README.md' }), text(' 中的排版细节。')]),
        el('p', [text('打开 '), el('code', [text('Markdown.tsx')]), text(' 确认样式作用域。')]),
        el('p', [text('引用 '), el('a', [text('知识库')], { href: 'kb://doc-1' }), text(' 获取上下文。')]),
      ],
    };

    rehypeProseAlign()(tree);

    const children = tree.children!;
    expect(children[0].properties?.dataProseAlign).toBe('justify');
    expect(children[1].children![0].properties?.dataProseAlign).toBe('justify');
    expect(children[2].children![0].children![0].properties?.dataProseAlign).toBeUndefined();
    expect(children[3].properties?.dataProseAlign).toBeUndefined();
    expect(children[4].properties?.dataProseAlign).toBeUndefined();
    expect(children[5].properties?.dataProseAlign).toBeUndefined();
    expect(children[6].properties?.dataProseAlign).toBeUndefined();
    expect(children[7].properties?.dataProseAlign).toBeUndefined();
    expect(children[8].properties?.dataProseAlign).toBeUndefined();
    expect(children[9].properties?.dataProseAlign).toBeUndefined();
  });

  it('marks streaming tail only on the actual unfinished trailing block without backtracking across code/table', () => {
    const cn = '这是一段足够长的中文叙事说明，用于测试流式尾部标记行为。';
    const trailingPara: ProseHastNode = {
      type: 'root',
      children: [el('p', [text(cn)]), text('\n'), el('p', [text(cn)])],
    };
    rehypeProseAlignStreaming()(trailingPara);
    expect(trailingPara.children![0].properties?.dataProseTail).toBeUndefined();
    expect(trailingPara.children![2].properties?.dataProseTail).toBe('');

    const trailingCode: ProseHastNode = {
      type: 'root',
      children: [el('p', [text(cn)]), text('\n'), el('pre', [el('code', [text('const a = 1;')])])],
    };
    rehypeProseAlignStreaming()(trailingCode);
    expect(trailingCode.children![0].properties?.dataProseTail).toBeUndefined();
    expect(trailingCode.children![0].properties?.dataProseAlign).toBe('justify');

    const trailingTable: ProseHastNode = {
      type: 'root',
      children: [el('p', [text(cn)]), text('\n'), el('table', [])],
    };
    rehypeProseAlignStreaming()(trailingTable);
    expect(trailingTable.children![0].properties?.dataProseTail).toBeUndefined();
    expect(trailingTable.children![0].properties?.dataProseAlign).toBe('justify');

    const trailingLooseList: ProseHastNode = {
      type: 'root',
      children: [
        el('ul', [
          el('li', [el('p', [text('第一项中文内容。')])]),
          el('li', [el('p', [text('第二项正在输出的中文内容。')])]),
        ]),
      ],
    };
    rehypeProseAlignStreaming()(trailingLooseList);
    const items = trailingLooseList.children![0].children!;
    expect(items[0].properties?.dataProseTail).toBeUndefined();
    expect(items[1].properties?.dataProseTail).toBe('');
    expect(items[1].children![0].properties?.dataProseTail).toBeUndefined();
  });
});
