/**
 * Standalone rehype plugin for Plan A chat prose alignment (#234).
 *
 * IMPORTANT: Never add this plugin to the shared `MARKDOWN_REHYPE_PLUGINS`
 * export in `markdownPipeline.ts`, which is also consumed by clipboard rich
 * copy (`markdownClipboard.tsx`) and table export (`markdownTableExport.ts`).
 *
 * Pipeline order in `Markdown.tsx`:
 *   Sanitize → KaTeX → rehypeProseAlign(Streaming) → rehypeStreamTail → citationHighlight
 *
 * Plan A scope:
 * - Classifies only top-level narrative `<p>` and `<blockquote>` descendant `<p>`
 *   (never inside lists, tables, details, or footnotes).
 * - Conservatively falls back to left alignment when a paragraph contains
 *   images, KaTeX formulas, explicit `<br>`, file chips (#229), long URLs/paths,
 *   unbreakable inline chips (session mentions, kb citations, `<kbd>`, etc.),
 *   Han ratio < 0.3, or any unbreakable non-Han token >= 18 code points.
 * - In streaming mode (last chunk only), marks only the single last unfinished
 *   paragraph (or last `<li>` of a trailing list, never inner `li > p`) with
 *   `data-prose-tail`, and never backtracks when the trailing block is code or
 *   a table.
 */

export const PROSE_HAN_RATIO_MIN = 0.3;
export const PROSE_UNBREAKABLE_MAX = 18;

const HAN_RE = /\p{Script=Han}/gu;
// Break on whitespace, Han/Kana, full-width punctuation, dashes, ellipsis, and curly quotes.
const UNBREAKABLE_TOKEN_RE =
  /[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u2013-\u2027\u3000-\u303F\uFF00-\uFFEF]+/gu;

const DISALLOWED_INLINE_TAGS = new Set([
  'img',
  'picture',
  'svg',
  'br',
  'math',
  'kbd',
  'input',
  'button',
  'select',
  'textarea',
  'video',
  'audio',
  'iframe',
  'object',
  'embed',
]);

const KATEX_OR_MATH_CLASS_RE = /^(?:katex|katex-display|math-inline|math-display)$/;
const INLINE_CODE_PATH_OR_URL_RE =
  /(?:[\\/]|^~\/|^file:\/\/|^https?:\/\/|^[A-Za-z]:[\\/])/i;
const INLINE_CODE_FILENAME_RE =
  /^[^\s/\\]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/;
const WEB_OR_ANCHOR_HREF_RE = /^(?:https?:\/\/|mailto:|tel:|#)/i;
const CHIP_PROTOCOL_RE = /^(?:agenteam-session:|kb:|agenteam:)/i;

export interface ProseHastNode {
  type: string;
  value?: string;
  tagName?: string;
  data?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  children?: ProseHastNode[];
}

export function shouldJustifyProseText(text: string): boolean {
  const solid = Array.from(text.replace(/\s+/gu, '')).length;
  if (solid === 0) return false;
  const hanCount = (text.match(HAN_RE) ?? []).length;
  if (hanCount / solid < PROSE_HAN_RATIO_MIN) return false;
  const tokens = text.match(UNBREAKABLE_TOKEN_RE);
  if (tokens?.some((token) => Array.from(token).length >= PROSE_UNBREAKABLE_MAX)) {
    return false;
  }
  return true;
}

function getClassList(node: ProseHastNode): string[] {
  const raw = node.properties?.className;
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    return raw.split(/\s+/).filter(Boolean);
  }
  return [];
}

function extractNodeText(node: ProseHastNode): string {
  if (node.type === 'text') return node.value ?? '';
  if (!node.children || node.children.length === 0) return '';
  let out = '';
  for (const child of node.children) {
    out += extractNodeText(child);
  }
  return out;
}

function isFileOrChipLink(node: ProseHastNode): boolean {
  const originalHref = typeof node.data?.originalHref === 'string'
    ? node.data.originalHref.trim()
    : '';
  const href = typeof node.properties?.href === 'string'
    ? node.properties.href.trim()
    : '';
  const candidate = originalHref || href;
  if (!candidate) return false;
  if (CHIP_PROTOCOL_RE.test(candidate)) return true;
  // Non-web, non-anchor href (e.g. file://, ./doc.md, /abs/path) renders as a file chip (#229).
  if (!WEB_OR_ANCHOR_HREF_RE.test(candidate)) return true;
  return false;
}

function isFileOrUrlInlineCode(node: ProseHastNode): boolean {
  const text = extractNodeText(node).trim();
  if (!text) return false;
  return INLINE_CODE_PATH_OR_URL_RE.test(text) || INLINE_CODE_FILENAME_RE.test(text);
}

function hasComplexInlineContent(node: ProseHastNode): boolean {
  if (!node.children) return false;
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    const tag = child.tagName?.toLowerCase() ?? '';
    if (DISALLOWED_INLINE_TAGS.has(tag)) return true;
    if (getClassList(child).some((cls) => KATEX_OR_MATH_CLASS_RE.test(cls))) {
      return true;
    }
    if (tag === 'a' && isFileOrChipLink(child)) return true;
    if (tag === 'code' && isFileOrUrlInlineCode(child)) return true;
    if (hasComplexInlineContent(child)) return true;
  }
  return false;
}

function classifyContainer(node: ProseHastNode): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type !== 'element' || !child.tagName) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === 'p') {
      if (!hasComplexInlineContent(child) && shouldJustifyProseText(extractNodeText(child))) {
        child.properties = {
          ...child.properties,
          dataProseAlign: 'justify',
        };
      }
      continue;
    }
    if (tag === 'blockquote') {
      classifyContainer(child);
    }
    // Plan A intentionally skips lists (ul/ol/li), headings, tables, code blocks,
    // details, and footnote sections.
  }
}

function isMeaningfulBlock(node: ProseHastNode): boolean {
  if (node.type === 'element') return true;
  if (node.type === 'text') return Boolean(node.value && node.value.trim().length > 0);
  return false;
}

function findLastMeaningfulChild(node: ProseHastNode): ProseHastNode | null {
  const children = node.children;
  if (!children || children.length === 0) return null;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (isMeaningfulBlock(child)) return child;
  }
  return null;
}

function setTailAttr(node: ProseHastNode): void {
  node.properties = {
    ...node.properties,
    dataProseTail: '',
  };
}

function markTrailingListItem(listNode: ProseHastNode): void {
  const lastChild = findLastMeaningfulChild(listNode);
  if (!lastChild || lastChild.type !== 'element' || lastChild.tagName?.toLowerCase() !== 'li') {
    return;
  }
  const innerLast = findLastMeaningfulChild(lastChild);
  if (innerLast?.type === 'element') {
    const innerTag = innerLast.tagName?.toLowerCase();
    if (innerTag === 'ul' || innerTag === 'ol') {
      markTrailingListItem(innerLast);
      return;
    }
    if (innerTag === 'pre' || innerTag === 'table') {
      return;
    }
  }
  // For both tight and loose lists (`li > p`), tag only the `li` itself.
  setTailAttr(lastChild);
}

function markStreamingTail(container: ProseHastNode): void {
  const last = findLastMeaningfulChild(container);
  if (!last || last.type !== 'element' || !last.tagName) return;
  const tag = last.tagName.toLowerCase();
  if (tag === 'p') {
    setTailAttr(last);
    return;
  }
  if (tag === 'blockquote') {
    markStreamingTail(last);
    return;
  }
  if (tag === 'ul' || tag === 'ol') {
    markTrailingListItem(last);
  }
  // Trailing <pre>, <table>, <hr>, headings, etc. deliberately do NOT backtrack
  // onto any preceding paragraph.
}

export function rehypeProseAlign() {
  return (tree: ProseHastNode) => {
    classifyContainer(tree);
  };
}

export function rehypeProseAlignStreaming() {
  return (tree: ProseHastNode) => {
    classifyContainer(tree);
    markStreamingTail(tree);
  };
}
