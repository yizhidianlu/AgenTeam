import type { Root, Nodes } from 'mdast';
import type { ReactNode } from 'react';
import { unified } from 'unified';
import parse from 'remark-parse';
import gfm from 'remark-gfm';
import { stripComments } from './memoryProfileDiff';
import type { Row } from './memoryModel';

const parser = unified().use(parse).use(gfm, { singleTilde: false });
type Translate = (key: string) => string;
const names: Record<string, string> = {
  release: 'releaseTopic',
  engineering: 'engineeringTopic',
  architecture: 'architectureTopic',
  collaboration: 'collaborationTopic',
  user: 'me',
  '03-user': 'me',
  '04-memory': 'longTitle',
};
function refs(text: string, t: Translate) {
  return text.replace(/(?:[\w.\-/\\]+[/\\])?([\w\u4e00-\u9fff-]+)\.md\b(?:#[\w-]+)?/gi, (_, name: string) => {
    const topic = names[name.toLowerCase()];
    return typeof topic === 'string' ? t('memory.ui.' + topic) : name;
  });
}
const date = /^\s*[（(]?(\d{4}-\d\d-\d\d)[）)]?(?:\s+|$)/;
export function parseDisplay(raw: string, t: Translate, profile = false) {
  const tree = parser.parse(
    stripComments(raw).replace(
      /<(script|style|iframe|form|object|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
      '',
    ),
  );
  function clean(n: Nodes) {
    if (n.type === 'html') {
      Object.assign(n, {
        type: 'text' as const,
        value: n.value.replace(/<\/?[a-z][\w:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'">])*)?\/?>/gi, ''),
      });
    }
    if (n.type === 'text' || n.type === 'inlineCode' || n.type === 'code') n.value = refs(n.value, t);
    if ('children' in n) n.children.forEach(clean);
    if (n.type === 'listItem') {
      const first = n.children[0];
      if (first?.type === 'paragraph') {
        const start = first.children[0];
        if (start?.type === 'text') {
          const match = start.value.match(date);
          if (match) {
            start.value = start.value.slice(match[0].length);
            if (profile) first.children.push({ type: 'text', value: ' （' + match[1] + '）' });
          }
        }
      }
    }
  }
  clean(tree);
  return tree;
}
function joinBlocks(parts: string[]) {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, i, all) => (i && !/[。！？；.!?;]$/.test(all[i - 1]) ? '；' : '') + part)
    .join('');
}

export function visible(n: Nodes): string {
  switch (n.type) {
    case 'text':
    case 'inlineCode':
    case 'code':
      return n.value;
    case 'image':
    case 'imageReference':
      return n.alt ?? '';
    case 'break':
      return ' ';
    case 'list':
      return joinBlocks(n.children.map((c, i) => (n.ordered ? (n.start ?? 1) + i + '. ' : '') + visible(c)));
    default: {
      if (!('children' in n)) return '';
      const parts = n.children.map(visible);
      return [
        'paragraph',
        'heading',
        'link',
        'strong',
        'emphasis',
        'delete',
        'linkReference',
        'tableCell',
      ].includes(n.type)
        ? parts.join('')
        : joinBlocks(parts);
    }
  }
}
const cache = new WeakMap<Row, { lang: string; value: ReturnType<typeof digest> }>();
export function display(r: Row, t: Translate) {
  const lang = t('memory.ui.me');
  const entry = cache.get(r);
  if (entry?.lang === lang) return entry.value;
  const value = digest(r.text, r.title, t);
  cache.set(r, { lang, value });
  return value;
}
export function digest(raw: string, fallback: string, t: Translate) {
  const tree = parseDisplay(raw, t);
  const first = tree.children[0];
  let title = '';
  if (first?.type === 'heading') {
    title = visible(first);
    tree.children.shift();
  } else {
    const intro = first?.type === 'list' ? first.children[0]?.children[0] : first;
    if (intro?.type === 'paragraph') {
      const first = intro;
      while (first.children[0]?.type === 'text' && !first.children[0].value.trim()) first.children.shift();
      if (first.children[0]?.type === 'strong') {
        title = visible(first.children[0]).replace(/[：:。]+$/, '');
        first.children.shift();
        const next = first.children.at(0);
        if (next?.type === 'text') next.value = next.value.replace(/^[\s：:。，,；;、]+/, '');
      }
    }
  }
  title =
    title ||
    visible(parseDisplay(fallback, t)) ||
    visible(tree).slice(0, 40) ||
    t('memory.ui.untitledMemory');
  const text = visible(tree);
  return {
    title,
    tree,
    text,
    summary: joinBlocks(
      tree.children
        .filter((n) => n.type !== 'heading')
        .map((n) => visible(n).trim())
        .filter((s) => s !== title),
    ).slice(0, 200),
  };
}
function renderNode(n: Nodes, i: number): ReactNode {
  const children = 'children' in n ? n.children.map(renderNode) : null;
  switch (n.type) {
    case 'paragraph':
      return <p key={i}>{children}</p>;
    case 'heading':
      return <h4 key={i}>{children}</h4>;
    case 'strong':
      return <strong key={i}>{children}</strong>;
    case 'emphasis':
      return <em key={i}>{children}</em>;
    case 'delete':
      return <del key={i}>{children}</del>;
    case 'blockquote':
      return <blockquote key={i}>{children}</blockquote>;
    case 'list':
      return n.ordered ? (
        <ol key={i} start={n.start ?? 1}>
          {children}
        </ol>
      ) : (
        <ul key={i}>{children}</ul>
      );
    case 'listItem':
      return <li key={i}>{children}</li>;
    case 'table':
      return (
        <table key={i}>
          <tbody>{children}</tbody>
        </table>
      );
    case 'tableRow':
      return <tr key={i}>{children}</tr>;
    case 'tableCell':
      return <td key={i}>{children}</td>;
    case 'code':
      return <pre key={i}>{n.value}</pre>;
    case 'inlineCode':
      return <code key={i}>{n.value}</code>;
    case 'break':
      return <br key={i} />;
    default:
      return visible(n);
  }
}
export function Reading({ tree }: { tree: Root }) {
  return <div className="mem-reading">{tree.children.map(renderNode)}</div>;
}
