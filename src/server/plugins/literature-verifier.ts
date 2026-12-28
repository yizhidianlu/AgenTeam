/**
 * Literature PDF verification, content consistency tri-state, and 6-category
 * failure classifier (ISS-042 A9 + A10 + §3.7).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import {
  getLiteratureFailureDisplay,
  type LiteratureFailureCode,
  type LiteratureFailureDisplay,
  type LiteratureVerificationState,
} from '../../shared/literatureV2';
import type { LiteratureAccessState } from '../../shared/literatureV3';

export const MIN_PDF_BYTES = 8_192;

const PDF_MAGIC_RE = /%PDF-[12]\./;
const HTML_CONTENT_TYPE_RE = /(?:text\/html|application\/xhtml\+xml)/i;
const DOI_EXTRACT_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/g;

const PREVIEW_ONLY_PATTERNS: readonly RegExp[] = [
  /first[\s-]+page[\s-]+preview/i,
  /preview[\s-]+only/i,
  /purchase\s+(?:the\s+)?full[\s-]+text/i,
  /buy\s+(?:this\s+)?article/i,
  /access\s+full\s+article/i,
  /sample\s+pages?\s+only/i,
  /this\s+is\s+a\s+preview\s+of\s+subscription\s+content/i,
];

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under',
  'between', 'among', 'after', 'before', 'about', 'using', 'based', 'study',
  'analysis', 'review', 'effect', 'effects', 'clinical', 'trial', 'paper',
  'article', 'journal', 'volume', 'issue',
]);

export interface ExpectedPaperIdentity {
  doi?: string;
  title?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  authors?: string[];
  year?: number | string | null;
  expectedDocType?: 'article' | 'erratum' | 'editorial' | 'supplement';
}

export interface PdfBinaryVerdict {
  valid: boolean;
  code?:
    | 'HTTP_NON_200'
    | 'PARTIAL_CONTENT_INCOMPLETE'
    | 'HTML_CONTENT_TYPE'
    | 'INVALID_BUFFER'
    | 'HTML_PAYWALL_OR_LOGIN_WALL'
    | 'MISSING_PDF_MAGIC'
    | 'PDF_TOO_SMALL'
    | 'MISSING_PDF_EOF';
  reason?: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface PdfVerificationResult {
  binaryValid: boolean;
  /** True only when binary is valid, not preview-only, and NOT `mismatch`. */
  archivable: boolean;
  verificationState?: LiteratureVerificationState;
  /** v3 access state mapping: `VERIFIED` or `NEEDS_REVIEW` when archivable. */
  accessState?: LiteratureAccessState;
  /** True when user should manually verify (e.g. scanned PDF or ambiguous evidence). */
  reviewRequired?: boolean;
  previewOnly?: boolean;
  failureCode?: LiteratureFailureCode;
  failureDisplay?: LiteratureFailureDisplay;
  reason: string;
  sizeBytes?: number;
  sha256?: string;
  detectedDois?: string[];
  frontMatterDois?: string[];
  referencesDois?: string[];
  titleOverlap?: number;
  estimatedPageCount?: number;
  quarantinePath?: string;
}

export interface CajBinaryVerdict {
  valid: boolean;
  format?: 'CAJ' | 'HN' | 'KDH' | 'NH';
  sizeBytes?: number;
  sha256?: string;
  reason?: string;
}

export function verifyCajBinaryBuffer(buffer: Buffer): CajBinaryVerdict {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1024) {
    return { valid: false, reason: 'CAJ payload is empty or too small' };
  }
  const head = buffer.subarray(0, 16).toString('latin1');
  let format: 'CAJ' | 'HN' | 'KDH' | 'NH' | undefined;
  if (head.startsWith('CAJ')) format = 'CAJ';
  else if (head.startsWith('HN')) format = 'HN';
  else if (head.startsWith('KDH')) format = 'KDH';
  else if (head.startsWith('NH')) format = 'NH';
  if (!format) {
    return { valid: false, reason: 'Missing valid CAJ/HN/KDH/NH magic header' };
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { valid: true, format, sizeBytes: buffer.length, sha256 };
}

export function normalizeDoiForCompare(raw: string | undefined | null): string {
  if (!raw) return '';
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  value = value.replace(/^doi:\s*/i, '');
  value = value.replace(/[.,;)\]]+$/, '');
  return value.trim().toLowerCase();
}

export function validatePdfBinaryBuffer(
  buffer: Buffer,
  options?: { status?: number; contentType?: string; contentRange?: string },
): PdfBinaryVerdict {
  const status = options?.status ?? 200;
  const contentType = options?.contentType ?? '';

  if (status !== 200 && status !== 206) {
    return { valid: false, code: 'HTTP_NON_200', reason: `Unexpected HTTP status ${status}` };
  }
  if (status === 206) {
    if (!options?.contentRange) {
      return {
        valid: false,
        code: 'PARTIAL_CONTENT_INCOMPLETE',
        reason: 'HTTP 206 response missing required Content-Range header (partial PDF fragment rejected)',
      };
    }
    const m = options.contentRange.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (!m || m[3] === '*') {
      return {
        valid: false,
        code: 'PARTIAL_CONTENT_INCOMPLETE',
        reason: `Unverifiable HTTP 206 Content-Range: ${options.contentRange}`,
      };
    }
    const start = Number(m[1]);
    const end = Number(m[2]);
    const total = Number(m[3]);
    if (start !== 0 || end !== total - 1 || (Buffer.isBuffer(buffer) && buffer.length !== total)) {
      return {
        valid: false,
        code: 'PARTIAL_CONTENT_INCOMPLETE',
        reason: `Partial PDF.js HTTP 206 fragment rejected (${options.contentRange})`,
      };
    }
  }
  if (HTML_CONTENT_TYPE_RE.test(contentType)) {
    return {
      valid: false,
      code: 'HTML_CONTENT_TYPE',
      reason: `HTML response received instead of PDF (${contentType})`,
    };
  }
  if (!Buffer.isBuffer(buffer)) {
    return { valid: false, code: 'INVALID_BUFFER', reason: 'Payload is not a binary buffer' };
  }
  const head16 = buffer.subarray(0, Math.min(16, buffer.length)).toString('latin1');
  if (!PDF_MAGIC_RE.test(head16)) {
    const preview = buffer.subarray(0, Math.min(256, buffer.length)).toString('utf8');
    const looksHtml = /<!doctype\s+html|<html[\s>]|<head[\s>]/i.test(preview);
    return {
      valid: false,
      code: looksHtml ? 'HTML_PAYWALL_OR_LOGIN_WALL' : 'MISSING_PDF_MAGIC',
      reason: looksHtml
        ? 'Response payload is an HTML page rather than a PDF'
        : 'First 16 bytes do not contain %PDF-1. or %PDF-2. header',
    };
  }
  if (buffer.length < MIN_PDF_BYTES) {
    return {
      valid: false,
      code: 'PDF_TOO_SMALL',
      reason: `PDF size ${buffer.length} bytes is below minimum ${MIN_PDF_BYTES} bytes`,
    };
  }
  const tailStart = Math.max(0, buffer.length - 2048);
  const tail = buffer.subarray(tailStart).toString('latin1');
  if (!tail.includes('%%EOF')) {
    return {
      valid: false,
      code: 'MISSING_PDF_EOF',
      reason: 'Last 2048 bytes do not contain %%EOF marker (truncated PDF)',
    };
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { valid: true, sizeBytes: buffer.length, sha256 };
}

/**
 * Estimate page count from raw PDF object headers (`/Type /Page` excluding `/Pages`).
 */
export function estimatePdfPageCount(buffer: Buffer): number {
  const sample = buffer.toString('latin1');
  const matches = sample.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

const MAX_SINGLE_STREAM_INFLATE_BYTES = 1024 * 1024; // 1 MiB per stream
const MAX_TOTAL_INFLATE_BYTES = 4 * 1024 * 1024; // 4 MiB total cap (zip-bomb defense)

function unescapePdfLiteralString(raw: string): string {
  return raw
    .replace(/\\([0-7]{1,3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1');
}

function decodePdfHexString(hex: string): string {
  const cleaned = hex.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 2 !== 0) return '';
  try {
    const buf = Buffer.from(cleaned, 'hex');
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < buf.length; i += 2) {
        out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
      }
      return out;
    }
    return buf.toString('latin1');
  } catch {
    return '';
  }
}

function extractTextOperatorsFromStream(streamText: string): string {
  const lines: string[] = [];
  let currentLine = '';

  const flushLine = () => {
    const trimmed = currentLine.replace(/\s+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    currentLine = '';
  };

  // Tokenize PDF text operators: (lit) Tj, [ ... ] TJ, <hex> Tj, and line-break ops Td/TD/T*/ET/'/"
  const tokenRe =
    /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*?)\]\s*TJ|<([0-9A-Fa-f\s]+)>\s*Tj|\b(?:Td|TD|ET)\b|\bT\*(?!\w)|(?:\)|>)\s*['"]/g;
  let opCount = 0;
  for (const m of streamText.matchAll(tokenRe)) {
    opCount += 1;
    if (opCount > 4000) break;
    if (m[1] !== undefined) {
      currentLine += ` ${unescapePdfLiteralString(m[1])}`;
    } else if (m[2] !== undefined) {
      const innerRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/g;
      for (const inner of m[2].matchAll(innerRe)) {
        if (inner[1] !== undefined) {
          currentLine += unescapePdfLiteralString(inner[1]);
        } else if (inner[2] !== undefined) {
          currentLine += decodePdfHexString(inner[2]);
        }
      }
      currentLine += ' ';
    } else if (m[3] !== undefined) {
      currentLine += ` ${decodePdfHexString(m[3])}`;
    } else {
      flushLine();
    }
  }
  flushLine();
  return lines.join('\n');
}

function inflateFlateDecodeStreams(buffer: Buffer): string[] {
  const streamTexts: string[] = [];
  let totalInflated = 0;
  const streamToken = Buffer.from('stream');
  const endstreamToken = Buffer.from('endstream');

  let pos = 0;
  while (pos < buffer.length && totalInflated < MAX_TOTAL_INFLATE_BYTES) {
    const streamIdx = buffer.indexOf(streamToken, pos);
    if (streamIdx < 0) break;
    // Check dict immediately preceding `stream` (up to 512 bytes back)
    const dictStart = Math.max(0, streamIdx - 512);
    const dictText = buffer.subarray(dictStart, streamIdx).toString('latin1');
    const isFlate = /\/FlateDecode\b/.test(dictText);

    let dataStart = streamIdx + streamToken.length;
    if (buffer[dataStart] === 0x0d && buffer[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (buffer[dataStart] === 0x0a || buffer[dataStart] === 0x0d) {
      dataStart += 1;
    } else {
      pos = streamIdx + streamToken.length;
      continue;
    }

    const endIdx = buffer.indexOf(endstreamToken, dataStart);
    if (endIdx < 0) break;
    pos = endIdx + endstreamToken.length;

    if (!isFlate) continue;

    let dataEnd = endIdx;
    while (dataEnd > dataStart && (buffer[dataEnd - 1] === 0x0a || buffer[dataEnd - 1] === 0x0d)) {
      dataEnd -= 1;
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    if (compressed.length === 0 || compressed.length > MAX_SINGLE_STREAM_INFLATE_BYTES) {
      continue;
    }

    let inflated: Buffer | null = null;
    try {
      inflated = inflateSync(compressed, { maxOutputLength: MAX_SINGLE_STREAM_INFLATE_BYTES });
    } catch {
      try {
        inflated = inflateRawSync(compressed, { maxOutputLength: MAX_SINGLE_STREAM_INFLATE_BYTES });
      } catch {
        inflated = null;
      }
    }
    if (!inflated || inflated.length === 0) continue;
    totalInflated += inflated.length;
    const extracted = extractTextOperatorsFromStream(inflated.toString('latin1'));
    if (extracted) {
      streamTexts.push(extracted);
    }
  }

  return streamTexts;
}

interface ExtractedPdfSegments {
  /** Trusted document-level Info/XMP metadata + extracted content streams (with line breaks preserved). */
  trustedText: string;
  /** XMP / PDF Info metadata-only DOIs (highest trust). */
  metadataDois: string[];
  /** Raw uncompressed byte-scan DOIs (including /URI annotations) — NEVER promoted to verified alone! */
  rawByteScanDois: string[];
}

function extractStructuredPdfSegments(buffer: Buffer): ExtractedPdfSegments {
  const raw = buffer.toString('latin1');
  const metaChunks: string[] = [];

  // 1. Metadata fields like /Title (...), /Subject (...), /Keywords (...), /Author (...)
  const metaRe = /\/(?:Title|Subject|Keywords|Author)\s*\(([^()]{2,500})\)/g;
  for (const m of raw.matchAll(metaRe)) {
    if (m[1]) metaChunks.push(unescapePdfLiteralString(m[1]));
  }

  // 2. XMP / XML embedded DOI & dc:title tags
  const xmpTitleRe = /<(?:dc:title|prism:doi|pdfx:doi|dc:identifier)[^>]*>([\s\S]{2,500}?)<\/(?:dc:title|prism:doi|pdfx:doi|dc:identifier)>/gi;
  for (const m of raw.matchAll(xmpTitleRe)) {
    if (m[1]) metaChunks.push(m[1].replace(/<[^>]+>/g, ' ').trim());
  }

  const metadataText = metaChunks.join('\n').trim();
  const metadataDois = extractDoisFromText(metadataText);

  // 3. Inflated /FlateDecode content streams (preserves document order & line breaks)
  const inflatedStreams = inflateFlateDecodeStreams(buffer);

  // 4. Uncompressed PDF text operators (...) Tj / [...] TJ
  const uncompressedOps = extractTextOperatorsFromStream(raw);

  const trustedParts = [metadataText, ...inflatedStreams, uncompressedOps]
    .map((s) =>
      s
        .replace(/[^\n\x20-\x7E\u4E00-\u9FFF]+/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim(),
    )
    .filter(Boolean);

  // 5. Raw byte-scan DOIs (e.g. uncompressed /URI annotations) kept strictly separate!
  const rawMatches = raw.match(DOI_EXTRACT_RE) ?? [];
  const rawByteScanDois = [...new Set(rawMatches.slice(0, 24).map((d) => normalizeDoiForCompare(d)).filter(Boolean))];

  return {
    trustedText: trustedParts.join('\n').trim(),
    metadataDois,
    rawByteScanDois,
  };
}

/**
 * Extract readable ASCII/UTF-8 text snippets from PDF metadata, inflated
 * `/FlateDecode` streams, and uncompressed literal text operators (`Tj`/`TJ`).
 * Callers that already ran an external PDF text extractor can pass `extractedText`.
 */
export function extractTextFromPdfBuffer(buffer: Buffer): string {
  return extractStructuredPdfSegments(buffer).trustedText;
}

export function extractDoisFromText(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(DOI_EXTRACT_RE)) {
    const cleaned = normalizeDoiForCompare(match[1]);
    if (cleaned) found.add(cleaned);
  }
  return [...found];
}

function tokenizeTitle(title: string): string[] {
  const normalized = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const latin = normalized
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !TITLE_STOPWORDS.has(w));
  const cjkChars = normalized.match(/[\u4E00-\u9FFF]{2,}/g) ?? [];
  const cjkBigrams: string[] = [];
  for (const seg of cjkChars) {
    for (let i = 0; i < seg.length - 1; i += 1) {
      cjkBigrams.push(seg.slice(i, i + 2));
    }
  }
  return [...new Set([...latin, ...cjkBigrams])];
}

export function computeTitleOverlap(expectedTitle: string, candidateText: string): number {
  const expectedTokens = tokenizeTitle(expectedTitle);
  if (expectedTokens.length === 0) return 0;
  const hayLower = candidateText.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let matched = 0;
  for (const token of expectedTokens) {
    if (hayLower.includes(token)) {
      matched += 1;
    }
  }
  return matched / expectedTokens.length;
}

export function isFirstPagePreviewPdf(
  text: string,
  estimatedPageCount: number,
): boolean {
  const hasPreviewMarker = PREVIEW_ONLY_PATTERNS.some((re) => re.test(text));
  if (hasPreviewMarker && (estimatedPageCount <= 1 || text.length < 2_500)) {
    return true;
  }
  return false;
}

const REFERENCES_SECTION_RE =
  /(?:^|\n|\r)\s*(?:references|bibliography|literature\s+cited|works\s+cited|参考文献)\s*(?:\n|\r|:|$)/i;

const ERRATUM_OR_SUPPLEMENT_TITLE_RE =
  /^\s*(?:erratum(?:\s+to)?|corrigendum(?:\s+to)?|retraction\s+note|author\s+correction|publisher\s+correction|expression\s+of\s+concern|supplementary\s+(?:information|material|materials|appendix|data))\b/i;

function splitFrontMatterAndReferences(text: string): {
  frontMatter: string;
  references: string;
} {
  const match = text.match(REFERENCES_SECTION_RE);
  if (match && match.index !== undefined) {
    return {
      frontMatter: text.slice(0, match.index).trim(),
      references: text.slice(match.index).trim(),
    };
  }
  return { frontMatter: text.trim(), references: '' };
}

function writeQuarantineCopy(
  buffer: Buffer,
  sha256: string | undefined,
  options?: { quarantineDir?: string; quarantineFileName?: string },
): string | undefined {
  if (!options?.quarantineDir) return undefined;
  fs.mkdirSync(options.quarantineDir, { recursive: true });
  const safeName = (
    options.quarantineFileName || `${(sha256 ?? 'unknown').slice(0, 16)}.pdf`
  ).replace(/[^A-Za-z0-9._-]/g, '_');
  const quarantinePath = path.join(options.quarantineDir, safeName);
  fs.writeFileSync(quarantinePath, buffer);
  return quarantinePath;
}

/**
 * Full v3 Tiered PDF verification pipeline (Stage A):
 * - Tier 1: Binary PDF validation (HTTP 200 or full 206 Content-Range, non-HTML,
 *           magic header, >= 8KB, %%EOF, SHA-256).
 * - Tier 2: Front-Matter vs References isolation (a target DOI appearing ONLY in
 *           the References section of another paper is rejected as `mismatch`!).
 * - Tier 3: Title/Author/Year cross-check + Erratum/Corrigendum/Supplement doc-type
 *           conflict detection.
 * - Tier 4: Scanned / image-only PDFs honestly marked `unconfirmed` + `reviewRequired: true`
 *           + `accessState: 'NEEDS_REVIEW'`.
 */
export function verifyPdfContent(
  buffer: Buffer,
  expected: ExpectedPaperIdentity,
  options?: {
    status?: number;
    contentType?: string;
    contentRange?: string;
    extractedText?: string;
    pageCount?: number;
    quarantineDir?: string;
    quarantineFileName?: string;
  },
): PdfVerificationResult {
  const binary = validatePdfBinaryBuffer(buffer, {
    status: options?.status,
    contentType: options?.contentType,
    contentRange: options?.contentRange,
  });
  if (!binary.valid) {
    return {
      binaryValid: false,
      archivable: false,
      failureCode: 'no_legal_free_fulltext',
      failureDisplay: getLiteratureFailureDisplay('no_legal_free_fulltext'),
      reason: binary.reason || 'Invalid PDF payload',
    };
  }

  const structuredText = options?.extractedText?.trim() ?? '';
  const extractedSegments = extractStructuredPdfSegments(buffer);
  const bufferExtractedText = extractedSegments.trustedText;
  const combinedText = [structuredText, bufferExtractedText].filter(Boolean).join('\n').trim();
  const estimatedPageCount = options?.pageCount ?? estimatePdfPageCount(buffer);

  // First-page preview check: treat as not having fulltext.
  if (isFirstPagePreviewPdf(combinedText, estimatedPageCount)) {
    return {
      binaryValid: true,
      archivable: false,
      previewOnly: true,
      failureCode: 'no_legal_free_fulltext',
      failureDisplay: getLiteratureFailureDisplay('no_legal_free_fulltext'),
      reason: 'PDF appears to be a first-page preview only without full article text',
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      estimatedPageCount,
    };
  }

  // Tier 2: Isolate Front-Matter vs References section (strictly from trusted extracted text;
  // raw byte-scan / /URI annotations are NEVER promoted to front-matter DOIs!)
  const primarySourceText = structuredText || bufferExtractedText;
  const { frontMatter, references } = splitFrontMatterAndReferences(primarySourceText);
  const frontMatterSample = frontMatter.slice(0, 6000);
  const frontMatterDois = [
    ...new Set([
      ...extractedSegments.metadataDois,
      ...extractDoisFromText(frontMatterSample),
    ]),
  ];
  const referencesDois = extractDoisFromText(references);
  const detectedDois = [
    ...new Set([
      ...extractDoisFromText(combinedText),
      ...extractedSegments.rawByteScanDois,
    ]),
  ];

  const expectedDoi = normalizeDoiForCompare(expected.doi);
  const titleOverlap = expected.title
    ? computeTitleOverlap(expected.title, frontMatterSample || combinedText)
    : undefined;

  // Tier 2 Guard: If expected DOI ONLY appears in References tail or raw byte-scan
  // while front-matter has another DOI or low title overlap -> MISMATCH!
  const doiInFrontMatter = Boolean(expectedDoi && frontMatterDois.includes(expectedDoi));
  const doiOnlyInReferencesOrRaw =
    Boolean(expectedDoi) &&
    !doiInFrontMatter &&
    (referencesDois.includes(expectedDoi) || extractedSegments.rawByteScanDois.includes(expectedDoi));
  if (
    doiOnlyInReferencesOrRaw &&
    (frontMatterDois.length > 0 || (titleOverlap !== undefined && titleOverlap < 0.6))
  ) {
    const quarantinePath = writeQuarantineCopy(buffer, binary.sha256, options);
    return {
      binaryValid: true,
      archivable: false,
      verificationState: 'mismatch',
      failureCode: 'content_mismatch',
      failureDisplay: getLiteratureFailureDisplay('content_mismatch'),
      reason: `Expected DOI ${expectedDoi} appeared only in References/annotations (front-matter DOI: ${frontMatterDois[0] ?? 'none'})`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      frontMatterDois,
      referencesDois,
      titleOverlap,
      estimatedPageCount,
      ...(quarantinePath ? { quarantinePath } : {}),
    };
  }

  // Tier 3 Guard: Erratum / Corrigendum / Retraction / Supplement doc-type mismatch
  const expectedDocType = expected.expectedDocType ?? 'article';
  const expectedTitleLooksSpecial = Boolean(
    expected.title && ERRATUM_OR_SUPPLEMENT_TITLE_RE.test(expected.title),
  );
  const frontHeadLine = frontMatterSample.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  if (
    expectedDocType === 'article' &&
    !expectedTitleLooksSpecial &&
    ERRATUM_OR_SUPPLEMENT_TITLE_RE.test(frontHeadLine)
  ) {
    const quarantinePath = writeQuarantineCopy(buffer, binary.sha256, options);
    return {
      binaryValid: true,
      archivable: false,
      verificationState: 'mismatch',
      failureCode: 'content_mismatch',
      failureDisplay: getLiteratureFailureDisplay('content_mismatch'),
      reason: `Document front-matter indicates erratum/correction/supplement ("${frontHeadLine.slice(0, 80)}") rather than main article`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      frontMatterDois,
      referencesDois,
      titleOverlap,
      estimatedPageCount,
      ...(quarantinePath ? { quarantinePath } : {}),
    };
  }

  // 1. Exact Front-Matter DOI match -> verified
  if (doiInFrontMatter) {
    return {
      binaryValid: true,
      archivable: true,
      verificationState: 'verified',
      accessState: 'VERIFIED',
      reviewRequired: false,
      reason: `Matched expected DOI ${expectedDoi} in front-matter`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      frontMatterDois,
      referencesDois,
      titleOverlap,
      estimatedPageCount,
    };
  }

  // 2. Strong title match in front-matter -> verified
  if (titleOverlap !== undefined && titleOverlap >= 0.6) {
    return {
      binaryValid: true,
      archivable: true,
      verificationState: 'verified',
      accessState: 'VERIFIED',
      reviewRequired: false,
      reason: `Matched expected title in front-matter (overlap=${Math.round(titleOverlap * 100)}%)`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      frontMatterDois,
      referencesDois,
      titleOverlap,
      estimatedPageCount,
    };
  }

  // 3. Conflicting Front-Matter DOI -> mismatch
  const hasConflictingDoi =
    Boolean(expectedDoi) &&
    frontMatterDois.length > 0 &&
    !frontMatterDois.includes(expectedDoi) &&
    (titleOverlap === undefined || titleOverlap < 0.45);

  // 4. Readable text clearly belonging to a different paper -> mismatch
  const hasUnrelatedReadableText =
    Boolean(expected.title && tokenizeTitle(expected.title).length >= 3) &&
    frontMatterSample.length >= 120 &&
    titleOverlap !== undefined &&
    titleOverlap < 0.2;

  if (hasConflictingDoi || hasUnrelatedReadableText) {
    const quarantinePath = writeQuarantineCopy(buffer, binary.sha256, options);
    return {
      binaryValid: true,
      archivable: false,
      verificationState: 'mismatch',
      failureCode: 'content_mismatch',
      failureDisplay: getLiteratureFailureDisplay('content_mismatch'),
      reason: hasConflictingDoi
        ? `Conflicting DOI detected (${frontMatterDois[0]}) instead of expected ${expectedDoi}`
        : `Extracted PDF text does not match expected title (overlap=${Math.round((titleOverlap ?? 0) * 100)}%)`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      frontMatterDois,
      referencesDois,
      titleOverlap,
      estimatedPageCount,
      ...(quarantinePath ? { quarantinePath } : {}),
    };
  }

  // 5. Tier 4: Scanned / image-only / compressed PDF where text cannot confirm or deny -> unconfirmed + NEEDS_REVIEW
  return {
    binaryValid: true,
    archivable: true,
    verificationState: 'unconfirmed',
    accessState: 'NEEDS_REVIEW',
    reviewRequired: true,
    reason: 'PDF passed binary checks but text could not be confirmed (likely scanned PDF)',
    sizeBytes: binary.sizeBytes,
    sha256: binary.sha256,
    detectedDois,
    frontMatterDois,
    referencesDois,
    titleOverlap,
    estimatedPageCount,
  };
}

// ─── A9: 6-Category Exact Failure Classifier ───

export interface FailureClassificationInput {
  error?: unknown;
  httpStatus?: number;
  responseText?: string;
  retryAfterIso?: string;
  rateLimited?: boolean;
  contentMismatch?: boolean;
  /** True when the user has configured a school or attempted an institutional route. */
  institutionConfigured?: boolean;
  /** True when the user already has an active authenticated school session. */
  institutionLoggedIn?: boolean;
  /** True when an SSO / Shibboleth / CAS / EZproxy login redirect was observed. */
  loginWallDetected?: boolean;
  /** True when an authenticated publisher page explicitly says the school lacks subscription. */
  entitlementDenied?: boolean;
}

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
]);

const NETWORK_ERROR_MSG_RE =
  /(?:fetch failed|network\s*error|socket hang up|timed?\s*out|econnrefused|enotfound|enetunreach|eai_again|aborted)/i;

const ENTITLEMENT_DENIED_RE =
  /(?:not\s+subscribed|does\s+not\s+include\s+access|no\s+institutional\s+access|purchase\s+this\s+article|your\s+institution\s+does\s+not\s+have\s+access|无权访问|未订阅)/i;

const LOGIN_WALL_RE =
  /(?:shibboleth|idp\/profile|ezproxy|wayf|openathens|institutional\s+sign\s*in|sign\s*in\s+via\s+your\s+institution|校园网登录|机构登录)/i;

function isNetworkFailure(error: unknown, httpStatus?: number): boolean {
  if (httpStatus === 0) return true;
  if (!error) return false;
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; cause?: { code?: unknown }; name?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : typeof rec.cause?.code === 'string' ? rec.cause.code : '';
    if (code && NETWORK_ERROR_CODES.has(code)) return true;
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return true;
    if (typeof rec.message === 'string' && NETWORK_ERROR_MSG_RE.test(rec.message)) return true;
  }
  if (typeof error === 'string' && NETWORK_ERROR_MSG_RE.test(error)) return true;
  return false;
}

/**
 * Strictly distinguish all 6 user-facing failure categories (Advisory A9 / §3.7).
 * Offline errors NEVER collapse into paywall; unauthenticated institutional
 * access NEVER collapses into "school not subscribed".
 */
export function classifyLiteratureFailure(
  input: FailureClassificationInput,
): LiteratureFailureDisplay {
  // 1. Content mismatch (wrong paper downloaded)
  if (input.contentMismatch) {
    return getLiteratureFailureDisplay('content_mismatch');
  }

  // 2. Network offline / DNS / timeout (MUST precede paywall & login checks!)
  if (isNetworkFailure(input.error, input.httpStatus)) {
    return getLiteratureFailureDisplay('network_offline');
  }

  // 3. Publisher rate limit / HTTP 429
  if (input.rateLimited || input.httpStatus === 429) {
    return getLiteratureFailureDisplay('publisher_rate_limited', {
      retryAfterIso: input.retryAfterIso,
    });
  }

  const body = input.responseText ?? '';

  // 4. Institution logged in, but school does not subscribe
  if (
    input.entitlementDenied ||
    (input.institutionLoggedIn &&
      (input.httpStatus === 403 || ENTITLEMENT_DENIED_RE.test(body)))
  ) {
    return getLiteratureFailureDisplay('institution_not_subscribed');
  }

  // 5. School login required (explicit login wall OR school configured & not logged in yet)
  if (
    input.loginWallDetected ||
    LOGIN_WALL_RE.test(body) ||
    input.httpStatus === 401 ||
    (input.institutionConfigured && !input.institutionLoggedIn && input.httpStatus === 403)
  ) {
    return getLiteratureFailureDisplay('institution_login_needed');
  }

  // 6. No legal free fulltext found
  return getLiteratureFailureDisplay('no_legal_free_fulltext');
}
