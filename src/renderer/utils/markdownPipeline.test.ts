import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it } from 'vitest';

import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS_DEFAULT,
  MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  MARKDOWN_URL_TRANSFORM,
} from './markdownPipeline';

function renderMarkdown(markdown: string, withBreaks = false): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: withBreaks ? MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : MARKDOWN_REMARK_PLUGINS_DEFAULT,
        rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
        urlTransform: MARKDOWN_URL_TRANSFORM,
      },
      markdown,
    ),
  );
}

describe('markdownPipeline sanitization', () => {
  it.each([
    'agenteam://open/v1/tasks/task_1/comments/comment-2',
    'agenteam://open/v1/tasks/abcd-1234/comments/123',
    'agenteam://open/v1/tasks/old_task/comments/task_comment-456',
  ])('preserves validated app links only as anchors: %s', href => {
    for (const source of [`[Task comment](${href})\n\n![bad image](${href})`, `<a href="${href}">Task comment</a><img src="${href}">`]) {
      const html = renderMarkdown(source);
      expect(html).toContain(`href="${href}"`);
      expect(html).not.toContain(`src="${href}"`);
    }
  });

  it.each([
    'agenteam://open/v1/spaces',
    'agenteam://open/v1/spaces/official/issues',
    'agenteam://open/v1/spaces/agenteam/issues/iss_123',
    'agenteam://open/v1/tasks/task_1/comments/comment-2?prompt=run',
    'agenteam://open/v1/spaces/a/issues/123#x',
    'myagents://attachment/session/file.png',
    'agenteam://open/v1/spaces/a%2Fb/issues',
    'agenteam://open/v2/spaces',
    'agenteam://open/v1/spaces/a/../official/issues',
    'agenteam://open/v1/spaces/%2e%2e/spaces',
  ])('removes unsupported app URLs: %s', href => {
    const html = renderMarkdown(`<a href="${href}">Task comment</a>`);
    expect(html).not.toMatch(/href="[^"]+/);
  });

  it.each([
    ['file:///Users/demo/a%20b.png', 'file:///Users/demo/a%20b.png'],
    ['FiLe:///Users/demo/a.png', 'file:///Users/demo/a.png'],
    ['C:/Users/demo/a.png', 'file:///C:/Users/demo/a.png'],
    [String.raw`C:\Users\demo\a.png`, 'file:///C:/Users/demo/a.png'],
    ['file://server/share/a.png', 'file://server/share/a.png'],
  ])('preserves supported local addresses in both Markdown and HTML: %s', (href, expected) => {
    const markdown = `[file](${href.replace(/\\/g, '\\\\')})\n\n![image](${href.replace(/\\/g, '\\\\')})`;
    const raw = `<a href="${href}" onclick="alert(1)">file</a><img src="${href}" onerror="alert(1)">`;
    for (const source of [markdown, raw]) {
      const html = renderMarkdown(source);
      expect(html).toContain(`href="${expected}"`);
      expect(html).toContain(`src="${expected}"`);
      expect(html).not.toMatch(/onerror|onclick/);
    }
  });

  it.each(['javascript:alert(1)', 'vbscript:msgbox(1)', 'data:image/svg+xml,test', 'blob:https://example.com/id', 'file:///bad%ZZ.png', 'c:relative.png', 'file://user:pass@host/share/a.png'])('rejects unsupported or malformed addresses: %s', href => {
    const html = renderMarkdown(`<a href="${href}">file</a><img src="${href}">`);
    expect(html).not.toMatch(/(?:href|src)="[^"]+/);
  });
  it('strips raw HTML classes and inline styles that can escape the message bounds', () => {
    const html = renderMarkdown([
      '<div class="fixed inset-0 z-[9999] bg-black/50" style="position: fixed; inset: 0; z-index: 9999; background: rgba(0,0,0,.5)">遮罩</div>',
      '<span class="fixed inset-0 bg-black/50" style="position: fixed; inset: 0">span</span>',
    ].join('\n'));

    expect(html).toContain('<div');
    expect(html).toContain('遮罩');
    expect(html).toContain('<span>span</span>');
    expect(html).not.toContain('class=');
    expect(html).not.toContain('style=');
    expect(html).not.toContain('fixed');
    expect(html).not.toContain('inset-0');
    expect(html).not.toContain('z-[9999]');
    expect(html).not.toContain('position:fixed');
  });

  it('keeps safe semantic raw HTML tags', () => {
    const html = renderMarkdown('H<sub>2</sub>O + x<sup>2</sup> <mark>ok</mark>');

    expect(html).toContain('H<sub>2</sub>O');
    expect(html).toContain('x<sup>2</sup>');
    expect(html).toContain('<mark>ok</mark>');
  });

  it('keeps fenced HTML as escaped code instead of live DOM', () => {
    const html = renderMarkdown('```tsx\n<div className="fixed inset-0">x</div>\n```');

    expect(html).toContain('<pre>');
    expect(html).toContain('<code class="language-tsx">');
    expect(html).toContain('&lt;div className=&quot;fixed inset-0&quot;&gt;x&lt;/div&gt;');
    expect(html).not.toContain('<div class="fixed');
  });

  it('keeps KaTeX-generated classes because math rendering runs after sanitize', () => {
    const html = renderMarkdown('$x$');

    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-mathml"');
    expect(html).toContain('class="katex-html"');
  });
});

describe('markdownPipeline CJK autolink boundaries', () => {
  it('stops bare autolink before fullwidth Chinese punctuation in the user report sentence', () => {
    const url = 'https://github.com/Hoper-J/AI-Guide-and-Demos-zh_CN/blob/master/Guide/Agents/Sub2API%20...%20Key.md';
    const tail = '。先阅读这篇文章，如果我要反代 GPT 订阅最合适的方式是什么，当前的香港服务器能满足吗。';
    const source = `热更放行。${url}${tail}`;

    for (const withBreaks of [false, true]) {
      const html = renderMarkdown(source, withBreaks);
      expect(html).toBe(`<p>热更放行。<a href="${url}">${url}</a>${tail}</p>`);
    }
  });

  it('keeps surrounding fullwidth brackets and CJK punctuation outside bare autolinks', () => {
    expect(renderMarkdown('（https://a.com/x）')).toBe(
      '<p>（<a href="https://a.com/x">https://a.com/x</a>）</p>',
    );
    expect(renderMarkdown('【https://a.com/x】、看《https://b.com/y》；「https://c.com/z」\u3000后续')).toBe(
      '<p>【<a href="https://a.com/x">https://a.com/x</a>】、看《<a href="https://b.com/y">https://b.com/y</a>》；「<a href="https://c.com/z">https://c.com/z</a>」\u3000后续</p>',
    );
  });

  it('preserves unencoded CJK path segments while splitting trailing CJK punctuation', () => {
    const encodedWiki = 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD';
    expect(renderMarkdown('https://zh.wikipedia.org/wiki/人工智能，请看')).toBe(
      `<p><a href="${encodedWiki}">https://zh.wikipedia.org/wiki/人工智能</a>，请看</p>`,
    );
    expect(renderMarkdown('https://zh.wikipedia.org/wiki/人工智能')).toBe(
      `<p><a href="${encodedWiki}">https://zh.wikipedia.org/wiki/人工智能</a></p>`,
    );
    expect(renderMarkdown('https://example.com/看下')).toBe(
      '<p><a href="https://example.com/%E7%9C%8B%E4%B8%8B">https://example.com/看下</a></p>',
    );
  });

  it('splits CJK ideographs attached directly to a bare host or www domain', () => {
    expect(renderMarkdown('https://example.com帮我查')).toBe(
      '<p><a href="https://example.com">https://example.com</a>帮我查</p>',
    );
    expect(renderMarkdown('www.example.com看下')).toBe(
      '<p><a href="http://www.example.com">www.example.com</a>看下</p>',
    );
    expect(renderMarkdown('https://example.com:8080看下')).toBe(
      '<p><a href="https://example.com:8080">https://example.com:8080</a>看下</p>',
    );
  });

  it('leaves explicit Markdown links and angle-bracket autolinks untouched', () => {
    expect(renderMarkdown('[https://a.com。](https://a.com。)')).toBe(
      '<p><a href="https://a.com%E3%80%82">https://a.com。</a></p>',
    );
    expect(renderMarkdown('[https://a.com](https://a.com)')).toBe(
      '<p><a href="https://a.com">https://a.com</a></p>',
    );
    expect(renderMarkdown('<https://a.com。>')).toBe(
      '<p><a href="https://a.com%E3%80%82">https://a.com。</a></p>',
    );
  });

  it('preserves email autolinks and mailto text followed by CJK punctuation', () => {
    expect(renderMarkdown('foo@bar.com然后')).toBe(
      '<p><a href="mailto:foo@bar.com">foo@bar.com</a>然后</p>',
    );
    expect(renderMarkdown('mailto:foo@example.com。请看')).toBe(
      '<p>mailto:<a href="mailto:foo@example.com">foo@example.com</a>。请看</p>',
    );
  });

  it('keeps standard ASCII bare autolinks and trailing ASCII punctuation unchanged', () => {
    expect(renderMarkdown('https://example.com/path')).toBe(
      '<p><a href="https://example.com/path">https://example.com/path</a></p>',
    );
    expect(renderMarkdown('https://example.com/a.')).toBe(
      '<p><a href="https://example.com/a">https://example.com/a</a>.</p>',
    );
  });

  it('trims bare autolinks inside bold, list, blockquote, and table cells', () => {
    expect(renderMarkdown('**https://a.com/x。说明**')).toBe(
      '<p><strong><a href="https://a.com/x">https://a.com/x</a>。说明</strong></p>',
    );
    expect(renderMarkdown('- https://a.com/x，说明')).toContain(
      '<li><a href="https://a.com/x">https://a.com/x</a>，说明</li>',
    );
    expect(renderMarkdown('> https://a.com/x！说明')).toContain(
      '<p><a href="https://a.com/x">https://a.com/x</a>！说明</p>',
    );
    const tableHtml = renderMarkdown('| 链接 |\n| --- |\n| https://a.com/x；说明 |');
    expect(tableHtml).toContain('<td><a href="https://a.com/x">https://a.com/x</a>；说明</td>');
  });

  it('trims positionless www autolinks preceded by fullwidth punctuation or quotes (P1-1)', () => {
    expect(renderMarkdown('（www.example.com）')).toBe(
      '<p>（<a href="http://www.example.com">www.example.com</a>）</p>',
    );
    expect(renderMarkdown('（www.example.com看下）')).toBe(
      '<p>（<a href="http://www.example.com">www.example.com</a>看下）</p>',
    );
    expect(renderMarkdown('“www.example.com”。看')).toBe(
      '<p>“<a href="http://www.example.com">www.example.com</a>”。看</p>',
    );
    // Unencoded CJK characters inside the URL path remain part of the link; only trailing fullwidth ')' is split.
    expect(renderMarkdown('（www.example.com/a看下）')).toBe(
      '<p>（<a href="http://www.example.com/a%E7%9C%8B%E4%B8%8B">www.example.com/a看下</a>）</p>',
    );
    expect(renderMarkdown('（www.a.com）、（www.b.com）')).toBe(
      '<p>（<a href="http://www.a.com">www.a.com</a>）、（<a href="http://www.b.com">www.b.com</a>）</p>',
    );
  });

  it('preserves IDN hosts with ASCII labels while trimming CJK text attached after ASCII TLD (P1-2, P2-4)', () => {
    expect(renderMarkdown('https://www.中文.com')).toBe(
      '<p><a href="https://www.%E4%B8%AD%E6%96%87.com">https://www.中文.com</a></p>',
    );
    expect(renderMarkdown('https://sub.中文.com/x')).toBe(
      '<p><a href="https://sub.%E4%B8%AD%E6%96%87.com/x">https://sub.中文.com/x</a></p>',
    );
    expect(renderMarkdown('https://en.维基百科.org/wiki/人工智能')).toBe(
      '<p><a href="https://en.%E7%BB%B4%E5%9F%BA%E7%99%BE%E7%A7%91.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD">https://en.维基百科.org/wiki/人工智能</a></p>',
    );
    expect(renderMarkdown('www.中文.com')).toBe(
      '<p><a href="http://www.%E4%B8%AD%E6%96%87.com">www.中文.com</a></p>',
    );
    expect(renderMarkdown('www.中文.com看下')).toBe(
      '<p><a href="http://www.%E4%B8%AD%E6%96%87.com">www.中文.com</a>看下</p>',
    );
    expect(renderMarkdown('https://中文.com看下')).toBe(
      '<p><a href="https://%E4%B8%AD%E6%96%87.com">https://中文.com</a>看下</p>',
    );
    // Residual boundary: pure CJK TLD cannot be reliably distinguished from trailing CJK prose.
    expect(renderMarkdown('https://例子.测试')).toBe(
      '<p><a href="https://%E4%BE%8B%E5%AD%90.%E6%B5%8B%E8%AF%95">https://例子.测试</a></p>',
    );
  });

  it('enforces protocol boundary checks and allows dotless hosts in recovered trailing URLs (P2-1, P2-2)', () => {
    expect(renderMarkdown('https://a.com。abcdehttps://b.com')).toBe(
      '<p><a href="https://a.com">https://a.com</a>。abcdehttps://b.com</p>',
    );
    expect(renderMarkdown('https://a.com。见/https://b.com')).toBe(
      '<p><a href="https://a.com">https://a.com</a>。见/https://b.com</p>',
    );
    expect(renderMarkdown('https://a.com。https://b.com/x')).toBe(
      '<p><a href="https://a.com">https://a.com</a>。<a href="https://b.com/x">https://b.com/x</a></p>',
    );
    expect(renderMarkdown('https://a.com。详见（https://b.com/x）')).toBe(
      '<p><a href="https://a.com">https://a.com</a>。详见（<a href="https://b.com/x">https://b.com/x</a>）</p>',
    );
    expect(renderMarkdown('https://a.com。见http://localhost:3000/x')).toBe(
      '<p><a href="https://a.com">https://a.com</a>。见<a href="http://localhost:3000/x">http://localhost:3000/x</a></p>',
    );
  });

  it('rebalances trailing ASCII punctuation after CJK trimming (P2-3)', () => {
    expect(renderMarkdown('(www.example.com)。看')).toBe(
      '<p>(<a href="http://www.example.com">www.example.com</a>)。看</p>',
    );
    expect(renderMarkdown('(https://example.com)。看')).toBe(
      '<p>(<a href="https://example.com">https://example.com</a>)。看</p>',
    );
  });
});
