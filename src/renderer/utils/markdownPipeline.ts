import type { ComponentProps } from 'react';
import type { Root, Nodes, PhrasingContent, Link, Text } from 'mdast';
import type { Point } from 'unist';
import type { VFile } from 'vfile';
import type { Processor } from 'unified';
import { defaultUrlTransform, type UrlTransform, type default as ReactMarkdown } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { fileUrlToPath } from './workspaceFileLinks';
import { remarkRuntimeCitations } from './runtimeCitations';
import { parseAppRouteUrl } from '../../shared/appRoute';
import { parseKnowledgeRef } from '../../shared/knowledge';
import { findSessionMentions, isValidSessionMentionId } from '../../shared/sessionMentions';

export const SESSION_MENTION_PROTOCOL = 'agenteam-session:';

export function parseSessionMentionHref(value: string | undefined): string | null {
  if (!value || !value.toLowerCase().startsWith(SESSION_MENTION_PROTOCOL)) return null;
  const sessionId = value.slice(SESSION_MENTION_PROTOCOL.length).trim();
  return isValidSessionMentionId(sessionId) ? sessionId : null;
}

/** Local references use the existing file scheme across the Markdown boundary.
 * Normalize drive spelling before sanitize, which otherwise sees C: as a scheme.
 * Micromark URL-encodes native backslashes; raw HTML keeps them literal. */
function normalizeMarkdownFileUrl(value: string): string | null {
  // A bare filename with a source location is otherwise parsed as a URI
  // scheme by sanitize (README.md:12). Make the relative path explicit.
  if (/^[^/\\:\s]+\.[^/\\:\s]+:\d+(?::\d+)?(?:#.*)?$/.test(value)) return `./${value}`;
  let candidate = value;
  if (/^[A-Za-z]:(?:[/\\]|%5c)/i.test(candidate)) {
    candidate = `file:///${candidate.replace(/%5c/ig, '/').replace(/\\/g, '/')}`;
  }
  if (!fileUrlToPath(candidate)) return null;
  return new URL(candidate).href;
}

const BARE_KB_REF_RE = /kb:\/\/[^\s<>()[\]"'`,;!，。；：！？]+/gi;

/** Convert valid bare `kb://` references in prose into links while leaving
 * invalid `kb://` strings untouched as plain text (AC-K10-1). Skips code and
 * existing links so literal syntax stays verbatim. */
function remarkKnowledgeCitations() {
  return (tree: Root) => {
    const visit = (node: Nodes) => {
      if (
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'link' ||
        node.type === 'linkReference' ||
        node.type === 'html'
      ) {
        return;
      }
      if (!('children' in node) || !Array.isArray(node.children)) return;
      const nextChildren: Nodes[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type !== 'text' || !child.value.toLowerCase().includes('kb://')) {
          visit(child);
          nextChildren.push(child);
          continue;
        }
        BARE_KB_REF_RE.lastIndex = 0;
        let lastIndex = 0;
        let match: RegExpExecArray | null;
        let localChanged = false;
        const fragments: PhrasingContent[] = [];
        while ((match = BARE_KB_REF_RE.exec(child.value)) !== null) {
          const raw = match[0];
          if (!parseKnowledgeRef(raw)) {
            continue;
          }
          if (match.index > lastIndex) {
            fragments.push({ type: 'text', value: child.value.slice(lastIndex, match.index) });
          }
          fragments.push({
            type: 'link',
            url: raw,
            children: [{ type: 'text', value: raw }],
          });
          lastIndex = match.index + raw.length;
          localChanged = true;
        }
        if (localChanged) {
          if (lastIndex < child.value.length) {
            fragments.push({ type: 'text', value: child.value.slice(lastIndex) });
          }
          nextChildren.push(...fragments);
          changed = true;
        } else {
          nextChildren.push(child);
        }
      }
      if (changed) {
        (node as { children: Nodes[] }).children = nextChildren;
      }
    };
    visit(tree);
  };
}

/** Convert valid `@Session-id:<id>` tokens in prose into internal mention links
 * so MarkdownLink can render them as inline Agent pills (`[ICON] Agent Name`).
 * Skips code blocks, inline code, and existing links so literal protocol tokens
 * inside technical discussions remain verbatim. */
function remarkSessionMentions() {
  return (tree: Root) => {
    const visit = (node: Nodes) => {
      if (
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'link' ||
        node.type === 'linkReference' ||
        node.type === 'html'
      ) {
        return;
      }
      if (!('children' in node) || !Array.isArray(node.children)) return;
      const nextChildren: Nodes[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type !== 'text' || !child.value.includes('@Session-id:')) {
          visit(child);
          nextChildren.push(child);
          continue;
        }
        const spans = findSessionMentions(child.value);
        if (spans.length === 0) {
          nextChildren.push(child);
          continue;
        }
        let lastIndex = 0;
        const fragments: PhrasingContent[] = [];
        for (const span of spans) {
          if (span.start > lastIndex) {
            fragments.push({ type: 'text', value: child.value.slice(lastIndex, span.start) });
          }
          fragments.push({
            type: 'link',
            url: `${SESSION_MENTION_PROTOCOL}${span.sessionId}`,
            children: [{ type: 'text', value: span.raw }],
          });
          lastIndex = span.end;
        }
        if (lastIndex < child.value.length) {
          fragments.push({ type: 'text', value: child.value.slice(lastIndex) });
        }
        nextChildren.push(...fragments);
        changed = true;
      }
      if (changed) {
        (node as { children: Nodes[] }).children = nextChildren;
      }
    };
    visit(tree);
  };
}

/** Preserve the parser's native link spelling before mdast→hast URI encoding.
 * Metadata is local to this render's VFile; it never changes navigation policy. */
function remarkOriginalReferences() {
  return (tree: Root, file: VFile) => {
    const definitions = new Map<string, string>();
    const references = new Map<number, string>();
    const visit = (node: Nodes, action: (node: Nodes) => void) => {
      action(node);
      if ('children' in node) node.children.forEach(child => visit(child, action));
    };
    visit(tree, node => {
      if (node.type === 'definition' && !definitions.has(node.identifier.toUpperCase())) {
        definitions.set(node.identifier.toUpperCase(), node.url);
      }
    });
    visit(tree, node => {
      const url = node.type === 'link' ? node.url : node.type === 'linkReference' ? definitions.get(node.identifier.toUpperCase()) : undefined;
      const offset = node.position?.start.offset;
      if (url !== undefined && offset !== undefined) references.set(offset, url);
    });
    file.data.agenteamOriginalReferences = references;
  };
}

interface MarkdownNode {
  tagName?: string;
  position?: { start: { offset?: number } };
  data?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  children?: MarkdownNode[];
}

function rehypeLocalFileReferences() {
  return (tree: MarkdownNode, file: VFile) => {
    const references = file.data.agenteamOriginalReferences as Map<number, string> | undefined;
    const visit = (node: MarkdownNode) => {
      const property = node.tagName === 'img' ? 'src' : node.tagName === 'a' ? 'href' : null;
      if (property && typeof node.properties?.[property] === 'string') {
        // Presentation/copy preserve the author's reference; only the href
        // used for navigation passes through normalization and sanitization.
        if (property === 'href') node.data = { ...node.data, originalHref: references?.get(node.position?.start.offset ?? -1) ?? node.properties[property] };
        const normalized = normalizeMarkdownFileUrl(node.properties[property]);
        if (normalized) node.properties[property] = normalized;
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

/** Only the application-owned image/link consumers may retain valid file URLs.
 * Other schemes/attributes still follow ReactMarkdown's default URL policy. */
export const MARKDOWN_URL_TRANSFORM: UrlTransform = (value, key, node) => {
  if (key === 'href' && node.tagName === 'a' && parseAppRouteUrl(value)) return value;
  if (key === 'href' && node.tagName === 'a' && /^kb:/i.test(value)) {
    return parseKnowledgeRef(value) ? value : '';
  }
  if (key === 'href' && node.tagName === 'a' && parseSessionMentionHref(value)) {
    return value;
  }
  if (((key === 'src' && node.tagName === 'img') || (key === 'href' && node.tagName === 'a'))
    && fileUrlToPath(value)) return value;
  return defaultUrlTransform(value);
};

// Sanitize schema: allow safe HTML tags from rehype-raw, strip scripts/iframes/event handlers.
// Extends the default GitHub-flavored schema with additional tags used in AI-generated content.
export const MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), 'file', 'agenteam', 'agenteam-session', 'kb'],
    src: [...(defaultSchema.protocols?.src ?? []), 'file'],
  },
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    'details', 'summary',  // collapsible sections
    'mark', 'ins', 'del',  // text highlighting
    'sub', 'sup',           // subscript/superscript
    'kbd', 'var', 'samp',  // technical inline elements
  ],
  attributes: {
    ...defaultSchema.attributes,
    // Keep the default language-* class support for fenced code blocks.
    // Do not allow arbitrary class/style on raw HTML: AI/user Markdown can
    // otherwise render Tailwind or fixed-position overlay markup as live DOM.
    // KaTeX runs after this sanitizer, so its generated classes are unaffected.
    code: defaultSchema.attributes?.code ?? [],
  },
};

/** User prose uses explicit ATX headings: a dash-only line must not promote
 * the preceding paragraph into a heading. Disable the parser construct before
 * parsing so thematic breaks, code, tables and containers keep their grammar.
 * No source rewriting or post-parse heading demotion is needed. */
export function remarkDisableSetextHeadings(this: Processor) {
  const data = this.data();
  const extensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  extensions.push({ disable: { null: ['setextUnderline'] } });
}

const CJK_FULLWIDTH_PUNCT_RE =
  /[\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2018-\u201D\u2026\u2014\u2013\u00B7\u30FB]/;
const TRAILING_HOST_CJK_RE =
  /[A-Za-z0-9]([\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2FA1F}]+)$/u;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const WWW_PREFIX_RE = /^www\./i;
const BARE_AUTOLINK_START_RE = /^(?:https?:\/\/|www\.)/i;
const TRAILING_BARE_URL_RE = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
const TRAILING_URL_DISALLOWED_PREV_RE = /[A-Za-z0-9./_\-:]/;
const GFM_TRAILING_PUNCT_CHAR_RE = /[?!.,:*_~]/;

function trimGfmTrailingAsciiPunct(candidate: string): string {
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (ch === '(') opens += 1;
    else if (ch === ')') closes += 1;
  }

  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    if (GFM_TRAILING_PUNCT_CHAR_RE.test(last)) {
      end -= 1;
      continue;
    }
    if (last === ')' && closes > opens) {
      closes -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return end === candidate.length ? candidate : candidate.slice(0, end);
}

function hasValidAutolinkHost(candidate: string): boolean {
  const schemeMatch = SCHEME_PREFIX_RE.exec(candidate);
  if (schemeMatch) {
    const afterPrefix = candidate.slice(schemeMatch[0].length);
    const host = afterPrefix.split(/[/?#]/, 1)[0];
    return host.length > 0 && !host.startsWith('.') && !host.endsWith('.');
  }
  if (WWW_PREFIX_RE.test(candidate)) {
    const host = candidate.split(/[/?#]/, 1)[0];
    const domainAfterWww = host.slice(4);
    return domainAfterWww.length > 0 && !domainAfterWww.startsWith('.') && !domainAfterWww.endsWith('.');
  }
  return false;
}

function splitTrailingBareUrls(
  trailingText: string,
  startPoint?: Point,
  endPoint?: Point,
): PhrasingContent[] {
  const hasPositions = Boolean(startPoint && endPoint);
  if (!/https?:\/\/|www\./i.test(trailingText)) {
    return [
      hasPositions
        ? { type: 'text', value: trailingText, position: { start: startPoint!, end: endPoint! } }
        : { type: 'text', value: trailingText },
    ];
  }

  const nodes: PhrasingContent[] = [];
  let cursor = 0;
  let cursorPoint = startPoint;
  TRAILING_BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TRAILING_BARE_URL_RE.exec(trailingText)) !== null) {
    const startIdx = match.index;
    if (startIdx > 0 && TRAILING_URL_DISALLOWED_PREV_RE.test(trailingText[startIdx - 1])) {
      continue;
    }

    let candidate = match[0];
    const cjkCut = findCjkAutolinkCut(candidate);
    if (cjkCut > 0) {
      candidate = candidate.slice(0, cjkCut);
    }
    candidate = trimGfmTrailingAsciiPunct(candidate);
    if (!candidate || !hasValidAutolinkHost(candidate)) {
      continue;
    }

    if (startIdx > cursor) {
      const before = trailingText.slice(cursor, startIdx);
      if (hasPositions && cursorPoint) {
        const nextPoint = advancePoint(cursorPoint, before);
        nodes.push({ type: 'text', value: before, position: { start: cursorPoint, end: nextPoint } });
        cursorPoint = nextPoint;
      } else {
        nodes.push({ type: 'text', value: before });
      }
    }

    const linkUrl = WWW_PREFIX_RE.test(candidate) ? `http://${candidate}` : candidate;
    if (hasPositions && cursorPoint) {
      const linkEndPoint = advancePoint(cursorPoint, candidate);
      const linkTextNode: Text = {
        type: 'text',
        value: candidate,
        position: { start: cursorPoint, end: linkEndPoint },
      };
      const linkNode: Link = {
        type: 'link',
        url: linkUrl,
        children: [linkTextNode],
        position: { start: cursorPoint, end: linkEndPoint },
      };
      nodes.push(linkNode);
      cursorPoint = linkEndPoint;
    } else {
      nodes.push({
        type: 'link',
        url: linkUrl,
        children: [{ type: 'text', value: candidate }],
      });
    }

    cursor = startIdx + candidate.length;
    TRAILING_BARE_URL_RE.lastIndex = cursor;
  }

  if (cursor < trailingText.length) {
    const rest = trailingText.slice(cursor);
    nodes.push(
      hasPositions && cursorPoint && endPoint
        ? { type: 'text', value: rest, position: { start: cursorPoint, end: endPoint } }
        : { type: 'text', value: rest },
    );
  }

  return nodes;
}

function findCjkAutolinkCut(rawText: string): number {
  let cut = -1;

  const punctIdx = rawText.search(CJK_FULLWIDTH_PUNCT_RE);
  if (punctIdx >= 0) {
    cut = punctIdx;
  }

  let hostStart = -1;
  let schemePrefixLen = 0;
  const schemeMatch = SCHEME_PREFIX_RE.exec(rawText);
  if (schemeMatch) {
    schemePrefixLen = schemeMatch[0].length;
    hostStart = schemePrefixLen;
  } else if (WWW_PREFIX_RE.test(rawText)) {
    hostStart = 4;
  }

  if (hostStart >= 0) {
    const slashIdx = rawText.indexOf('/', hostStart);
    const queryIdx = rawText.indexOf('?', hostStart);
    const hashIdx = rawText.indexOf('#', hostStart);
    let pathStart = rawText.length;
    if (slashIdx >= 0 && slashIdx < pathStart) pathStart = slashIdx;
    if (queryIdx >= 0 && queryIdx < pathStart) pathStart = queryIdx;
    if (hashIdx >= 0 && hashIdx < pathStart) pathStart = hashIdx;

    const hostEnd = punctIdx >= 0 && punctIdx < pathStart ? punctIdx : pathStart;
    const hostSlice = rawText.slice(hostStart, hostEnd);
    const trailingCjkMatch = TRAILING_HOST_CJK_RE.exec(hostSlice);
    if (trailingCjkMatch) {
      const hostCut = hostStart + trailingCjkMatch.index + 1;
      if (cut < 0 || hostCut < cut) {
        cut = hostCut;
      }
    }
  }

  if (cut <= 0 || cut >= rawText.length) return -1;
  if (schemePrefixLen > 0 && cut <= schemePrefixLen) return -1;
  if (WWW_PREFIX_RE.test(rawText) && cut <= 4) return -1;
  return cut;
}

function advancePoint(start: Point, segment: string): Point {
  let line = start.line;
  let column = start.column;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment.charCodeAt(i) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return {
    line,
    column,
    offset: typeof start.offset === 'number' ? start.offset + segment.length : undefined,
  };
}

/** Trim GFM bare autolinks at CJK/fullwidth punctuation or CJK ideographs
 * attached directly to a bare host/domain, returning the trailing text as a
 * sibling text node. Explicit `[text](url)`, `<url>`, and reference links are
 * verified via raw source slices and left untouched. */
export function remarkCjkAutolinkBoundaries() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : null;

    const visit = (node: Nodes) => {
      if (
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'html' ||
        node.type === 'link' ||
        node.type === 'linkReference'
      ) {
        return;
      }
      if (!('children' in node) || !Array.isArray(node.children)) return;

      const nextChildren: Nodes[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type !== 'link') {
          visit(child);
          nextChildren.push(child);
          continue;
        }

        if (child.children.length !== 1 || child.children[0].type !== 'text') {
          nextChildren.push(child);
          continue;
        }

        const rawText = child.children[0].value;
        if (
          rawText.length === 0 ||
          rawText.startsWith('[') ||
          rawText.startsWith('<') ||
          rawText.startsWith('!') ||
          !child.url.endsWith(rawText)
        ) {
          nextChildren.push(child);
          continue;
        }

        const start = child.position?.start;
        const end = child.position?.end;
        const hasPosition = Boolean(child.position);
        if (hasPosition) {
          const startOffset = start?.offset;
          const endOffset = end?.offset;
          if (
            !source ||
            !start ||
            !end ||
            typeof startOffset !== 'number' ||
            typeof endOffset !== 'number' ||
            startOffset < 0 ||
            endOffset <= startOffset ||
            endOffset > source.length ||
            source.slice(startOffset, endOffset) !== rawText
          ) {
            nextChildren.push(child);
            continue;
          }
        } else {
          // Nodes created by mdast-util-gfm-autolink-literal's findAndReplace fallback
          // (e.g. `www.` after fullwidth punctuation) omit `position`; verify bare URL shape.
          const isCanonicalBareAutolink =
            BARE_AUTOLINK_START_RE.test(rawText) &&
            (child.url === rawText || (WWW_PREFIX_RE.test(rawText) && child.url === `http://${rawText}`));
          if (!isCanonicalBareAutolink) {
            nextChildren.push(child);
            continue;
          }
        }

        const cut = findCjkAutolinkCut(rawText);
        if (cut <= 0 || cut >= rawText.length) {
          nextChildren.push(child);
          continue;
        }

        const keptText = trimGfmTrailingAsciiPunct(rawText.slice(0, cut));
        if (!keptText || !hasValidAutolinkHost(keptText)) {
          nextChildren.push(child);
          continue;
        }

        const urlPrefixLen = child.url.length - rawText.length;
        const trailingText = rawText.slice(keptText.length);

        if (hasPosition && start && end) {
          const cutPoint = advancePoint(start, keptText);
          const trimmedTextNode: Text = {
            type: 'text',
            value: keptText,
            position: { start, end: cutPoint },
          };
          const trimmedLink: Link = {
            ...child,
            url: child.url.slice(0, urlPrefixLen) + keptText,
            children: [trimmedTextNode],
            position: { start, end: cutPoint },
          };
          nextChildren.push(trimmedLink, ...splitTrailingBareUrls(trailingText, cutPoint, end));
        } else {
          const trimmedLink: Link = {
            ...child,
            url: child.url.slice(0, urlPrefixLen) + keptText,
            children: [{ type: 'text', value: keptText }],
          };
          nextChildren.push(trimmedLink, ...splitTrailingBareUrls(trailingText));
        }

        changed = true;
      }

      if (changed) {
        (node as { children: Nodes[] }).children = nextChildren;
      }
    };

    visit(tree);
  };
}

export const MARKDOWN_REMARK_PLUGINS_DEFAULT: NonNullable<ComponentProps<typeof ReactMarkdown>['remarkPlugins']> = [
  remarkGfm,
  remarkCjkAutolinkBoundaries,
  remarkMath,
  remarkRuntimeCitations,
  remarkKnowledgeCitations,
  remarkSessionMentions,
  remarkOriginalReferences,
];

export const MARKDOWN_REMARK_PLUGINS_WITH_BREAKS: NonNullable<ComponentProps<typeof ReactMarkdown>['remarkPlugins']> = [
  ...MARKDOWN_REMARK_PLUGINS_DEFAULT,
  remarkBreaks,
];

export const MARKDOWN_REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  rehypeRaw,
  rehypeLocalFileReferences,
  [rehypeSanitize, MARKDOWN_SANITIZE_SCHEMA],
  rehypeKatex,
];

/**
 * Convert YAML frontmatter (---\n...\n---) to a fenced yaml code block
 * so the existing CodeBlock component renders it with syntax highlighting.
 * Only applied in raw/file-preview mode where skill/agent .md files are displayed.
 */
export function convertFrontmatter(content: string): string {
  if (!content) return '';
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return content;
  const yamlBlock = '```yaml\n' + match[1] + '\n```\n';
  return yamlBlock + content.slice(match[0].length);
}
