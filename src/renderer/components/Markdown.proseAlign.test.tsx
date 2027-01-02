import type { ReactNode } from 'react';
import { render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { describe, expect, it } from 'vitest';

import Markdown, {
  REHYPE_PLUGINS_PROSE,
  REHYPE_PLUGINS_PROSE_STREAMING,
} from './Markdown';
import {
  rehypeProseAlign,
  rehypeProseAlignStreaming,
} from './markdown/rehypeProseAlign';
import { ThemeRuntimeProvider } from '@/theme/ThemeRuntime';
import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS_DEFAULT,
} from '@/utils/markdownPipeline';
import { buildMarkdownClipboardHtml } from '@/utils/markdownClipboard';
import { markdownTableSnapshot } from '@/utils/markdownTableExport';

function WithTheme({ children }: { children: ReactNode }) {
  return (
    <ThemeRuntimeProvider
      selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}
      persistBootstrapSnapshot={false}
    >
      {children}
    </ThemeRuntimeProvider>
  );
}

const markdownStyles = readFileSync(
  resolve(process.cwd(), 'src/renderer/components/Markdown.css'),
  'utf8',
);

const CN_NARRATIVE =
  '在桌面端对话界面中，中文长叙事段落通常需要更均匀的右侧边缘，以便在宽屏阅读时减轻视觉跳跃并保持稳定的行内节奏。';

describe('Markdown prose alignment (Plan A · #234)', () => {
  describe('classifier boundaries on rendered DOM', () => {
    it('justifies pure Chinese narrative paragraphs and blockquote paragraphs', () => {
      const { container } = render(
        <Markdown>
          {[
            CN_NARRATIVE,
            '',
            `> ${CN_NARRATIVE}`,
          ].join('\n')}
        </Markdown>,
      );

      const paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(2);
      expect(paragraphs[0]).toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[1]).toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[1].closest('blockquote')).toBeInTheDocument();
    });

    it('justifies mixed Chinese/English prose when Han ratio >= 0.3 and unbreakable tokens < 18', () => {
      const { container } = render(
        <Markdown>
          {'本次更新在 React 与 Rust 渲染层之间保持稳定状态，对短标识符 `alphaBetaGamma123`（17 字符）仍然保留正常中文叙事节奏。'}
        </Markdown>,
      );

      const p = container.querySelector('p');
      expect(p).toHaveAttribute('data-prose-align', 'justify');
    });

    it('keeps English-heavy or low-Han-ratio paragraphs left-aligned', () => {
      const { container } = render(
        <Markdown>
          {[
            'This is a pure English narrative paragraph that should never be justified in chat prose.',
            '',
            'Mostly English text with very few 中文 words so Han ratio stays strictly below thirty percent threshold.',
          ].join('\n')}
        </Markdown>,
      );

      const paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(2);
      expect(paragraphs[0]).not.toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[1]).not.toHaveAttribute('data-prose-align', 'justify');
    });

    it('falls back to left alignment when an unbreakable non-Han token reaches 18 chars', () => {
      const token18 = 'VeryLongIdentifier'; // 18 chars
      const { container } = render(
        <Markdown>
          {`这是一段包含较长连续英文标识符 ${token18} 的中文说明段落，为了避免在窄窗和大字号下出现明显空洞应当回退左对齐。`}
        </Markdown>,
      );

      const p = container.querySelector('p');
      expect(p).not.toHaveAttribute('data-prose-align', 'justify');
    });

    it('falls back to left alignment for paragraphs with URLs, long paths, or file chips (#229)', () => {
      const { container } = render(
        <Markdown>
          {[
            '请先查阅线上说明文档 https://example.com/docs/typography/alignment 以确认最新配置参数。',
            '',
            '核心实现位于 `src/renderer/components/Markdown.tsx` 文件中，修改前需要同步核对样式边界。',
            '',
            '你可以打开 `package.json` 核对当前脚本定义，确保所有校验命令在本地都能正常执行。',
            '',
            '更多背景与视觉基线请参考 [设计锁文档](./design-lock.md) 中的详细说明与数据表格。',
          ].join('\n')}
        </Markdown>,
      );

      const paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(4);
      for (const p of paragraphs) {
        expect(p).not.toHaveAttribute('data-prose-align', 'justify');
      }
    });

    it('falls back to left alignment for paragraphs containing images, KaTeX, explicit breaks, or inline chips', () => {
      const { container } = render(
        <Markdown>
          {[
            '下面是一张内联插图 ![预览图](https://example.com/preview.png) 用于展示排版前后的视觉差异。',
            '',
            '当容器宽度满足公式 $W \\ge 34\\text{em}$ 时，中文叙事段落才会在宽屏模式下启用两端对齐。',
            '',
            '第一行中文叙事内容在这里提前手动换行<br>第二行继续说明排版回退规则与阅读体验。',
            '',
            '如需快速操作请按下 <kbd>Ctrl</kbd> 组合键，并在当前会话中继续确认下一步安排。',
            '',
            '请同步通知 @Session-id:12345678-1234-1234-1234-123456789abc 跟进这项排版变更的回归验收。',
          ].join('\n')}
        </Markdown>,
      );

      const paragraphs = container.querySelectorAll('p');
      expect(paragraphs.length).toBeGreaterThanOrEqual(5);
      for (const p of paragraphs) {
        expect(p).not.toHaveAttribute('data-prose-align', 'justify');
      }
    });

    it('keeps headings, short lists, long lists, and loose list items left-aligned under Plan A', () => {
      const { container } = render(
        <Markdown>
          {[
            '# 这是一个较长的中文一级标题用于验证标题保持左对齐',
            '',
            '## 这是二级中文标题说明',
            '',
            '- 短列表项一',
            '- 这是一条超过五十个中文字符的长列表项，在方案 A 中所有列表项无论长短都必须保持左对齐，不允许启用两端对齐。',
            '',
            '1. 这是松散列表的第一段中文叙事内容，长度足够长以测试列表内段落不会误触两端对齐。',
            '',
            '   这是同一松散列表项的第二段中文叙事内容，同样应当保持左对齐而非两端对齐。',
          ].join('\n')}
        </Markdown>,
      );

      for (const heading of container.querySelectorAll('h1, h2')) {
        expect(heading).not.toHaveAttribute('data-prose-align', 'justify');
      }
      for (const li of container.querySelectorAll('li')) {
        expect(li).not.toHaveAttribute('data-prose-align', 'justify');
      }
      for (const p of container.querySelectorAll('li p')) {
        expect(p).not.toHaveAttribute('data-prose-align', 'justify');
      }
    });
  });

  describe('streaming tail marking and zero-flicker settling', () => {
    it('marks only the last unfinished paragraph with data-prose-tail and settles without animation', () => {
      const md = [
        CN_NARRATIVE,
        '',
        '这是正在流式输出的第二个中文长段落，目前尚未结束因此应当标记尾部并保持左对齐。',
      ].join('\n');

      const { container, rerender } = render(<Markdown streaming>{md}</Markdown>);
      let paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(2);
      expect(paragraphs[0]).toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[0]).not.toHaveAttribute('data-prose-tail');
      expect(paragraphs[1]).toHaveAttribute('data-prose-tail');
      expect(container.querySelector('[data-prose-settling]')).toBeNull();

      // New block appears while still streaming: previous paragraph settles directly
      rerender(
        <Markdown streaming>
          {[
            md,
            '',
            '第三个正在输出的自然段接管尾部标记，确保前一段直接一次到位落定。',
          ].join('\n')}
        </Markdown>,
      );
      paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(3);
      expect(paragraphs[1]).toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[1]).not.toHaveAttribute('data-prose-tail');
      expect(paragraphs[2]).toHaveAttribute('data-prose-tail');
      expect(container.querySelector('[data-prose-settling]')).toBeNull();

      // Streaming finishes: tail marker removed cleanly
      rerender(<Markdown streaming={false}>{md}</Markdown>);
      paragraphs = container.querySelectorAll('p');
      expect(paragraphs[1]).toHaveAttribute('data-prose-align', 'justify');
      expect(paragraphs[1]).not.toHaveAttribute('data-prose-tail');
      expect(container.querySelector('[data-prose-settling]')).toBeNull();
    });

    it('does not backtrack data-prose-tail onto a preceding paragraph when the last block is code or table', () => {
      const withCode = [
        CN_NARRATIVE,
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n');

      const codeRender = render(
        <WithTheme>
          <Markdown streaming>{withCode}</Markdown>
        </WithTheme>,
      );
      const codeP = codeRender.container.querySelector('p');
      expect(codeP).toHaveAttribute('data-prose-align', 'justify');
      expect(codeP).not.toHaveAttribute('data-prose-tail');

      const withTable = [
        CN_NARRATIVE,
        '',
        '| 指标 | 数值 |',
        '| --- | --- |',
        '| 宽度 | 34em |',
      ].join('\n');

      const tableRender = render(<Markdown streaming>{withTable}</Markdown>);
      const tableP = tableRender.container.querySelector('p');
      expect(tableP).toHaveAttribute('data-prose-align', 'justify');
      expect(tableP).not.toHaveAttribute('data-prose-tail');
    });

    it('marks only the last li (not inner p) for a streaming loose list', () => {
      const looseList = [
        '- 第一项已完成内容。',
        '',
        '- 这是正在流式输出的松散列表末项第一段。',
        '',
        '  这是正在流式输出的松散列表末项第二段。',
      ].join('\n');

      const { container } = render(<Markdown streaming>{looseList}</Markdown>);
      const items = container.querySelectorAll('li');
      expect(items).toHaveLength(2);
      expect(items[0]).not.toHaveAttribute('data-prose-tail');
      expect(items[1]).toHaveAttribute('data-prose-tail');
      for (const innerP of items[1].querySelectorAll('p')) {
        expect(innerP).not.toHaveAttribute('data-prose-tail');
        expect(innerP).not.toHaveAttribute('data-prose-align', 'justify');
      }
    });
  });

  describe('scope isolation and zero pollution of shared pipeline', () => {
    it('does not tag compact or raw (file preview) Markdown renders', () => {
      const compactRender = render(<Markdown compact>{CN_NARRATIVE}</Markdown>);
      expect(compactRender.container.querySelector('p')).not.toHaveAttribute('data-prose-align');

      const rawRender = render(<Markdown raw>{CN_NARRATIVE}</Markdown>);
      expect(rawRender.container.querySelector('p')).not.toHaveAttribute('data-prose-align');
    });

    it('keeps shared MARKDOWN_REHYPE_PLUGINS, clipboard export, and table export free of data-prose-* attributes', () => {
      const processor = unified()
        .use(remarkParse)
        .use(MARKDOWN_REMARK_PLUGINS_DEFAULT ?? [])
        .use(remarkRehype, { allowDangerousHtml: true })
        .use(MARKDOWN_REHYPE_PLUGINS ?? []);
      const tree = processor.runSync(processor.parse(CN_NARRATIVE));
      expect(JSON.stringify(tree)).not.toContain('dataProseAlign');
      expect(JSON.stringify(tree)).not.toContain('data-prose-align');
      expect(JSON.stringify(tree)).not.toContain('dataProseTail');
      expect(JSON.stringify(tree)).not.toContain('data-prose-tail');

      const clipboardHtml = buildMarkdownClipboardHtml(CN_NARRATIVE);
      expect(clipboardHtml).not.toContain('data-prose-align');
      expect(clipboardHtml).not.toContain('data-prose-tail');

      const table = markdownTableSnapshot('| 列一 | 列二 |\n| --- | --- |\n| 内容 | 测试 |');
      expect(JSON.stringify(table)).not.toContain('data-prose-');

      // Verify plugin chain isolation and exact ordering:
      // Sanitize → KaTeX → rehypeProseAlign(Streaming) → rehypeStreamTail
      const shared = MARKDOWN_REHYPE_PLUGINS ?? [];
      expect(shared).not.toContain(rehypeProseAlign);
      expect(shared).not.toContain(rehypeProseAlignStreaming);

      const proseChain = REHYPE_PLUGINS_PROSE ?? [];
      expect(proseChain.slice(0, shared.length)).toEqual(shared);
      expect(proseChain[shared.length]).toBe(rehypeProseAlign);

      const streamChain = REHYPE_PLUGINS_PROSE_STREAMING ?? [];
      expect(streamChain.slice(0, shared.length)).toEqual(shared);
      expect(streamChain[shared.length]).toBe(rehypeProseAlignStreaming);
      expect(streamChain.length).toBe(shared.length + 2);
    });

    it('locks CSS alignment rules strictly to chat wide surface assistant non-compact prose with font-calibrated em thresholds', () => {
      expect(markdownStyles).toMatch(
        /\.markdown-wide-surface\s+\.ai-message-content\s*>\s*\.markdown-content:not\(\.markdown-content--compact\)\s+\[data-prose-align=['"]justify['"]\]:not\(\[data-prose-tail\]\)/,
      );
      expect(markdownStyles).toContain('text-align: justify;');
      expect(markdownStyles).toContain('text-align-last: start;');
      expect(markdownStyles).toMatch(/@container\s+markdown-surface\s*\(\s*min-width:\s*34em\s*\)/);
      expect(markdownStyles).toMatch(/@container\s+markdown-surface\s*\(\s*min-width:\s*38\.25em\s*\)/);
      expect(markdownStyles).toMatch(/@container\s+markdown-surface\s*\(\s*min-width:\s*42\.5em\s*\)/);
      expect(markdownStyles).not.toContain('data-prose-settling');
      expect(markdownStyles).not.toContain('prose-settle');
    });
  });
});
