/**
 * Literature PDF verification, content consistency tri-state, and 6-category
 * failure classifier (ISS-042 A9 + A10 + §3.7).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
  if (status === 206 && options?.contentRange) {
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
    if (start !== 0 || end !== total - 1 || (Buffer.isBuffer(buffer) && buffer.length < total)) {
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

/**
 * Extract readable ASCII/UTF-8 text snippets from PDF metadata and uncompressed
 * literal text operators (`(...) Tj` / `TJ` / `/Title (...)` / XMP).
 * Callers that already ran an external PDF text extractor can pass `extractedText`.
 */
export function extractTextFromPdfBuffer(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  const chunks: string[] = [];

  // 1. Metadata fields like /Title (...), /Subject (...), /Keywords (...)
  const metaRe = /\/(?:Title|Subject|Keywords|Author)\s*\(([^()]{2,500})\)/g;
  for (const m of raw.matchAll(metaRe)) {
    if (m[1]) chunks.push(m[1]);
  }

  // 2. XMP / XML embedded DOI & dc:title tags
  const xmpTitleRe = /<(?:dc:title|prism:doi|pdfx:doi)[^>]*>([\s\S]{2,500}?)<\/(?:dc:title|prism:doi|pdfx:doi)>/gi;
  for (const m of raw.matchAll(xmpTitleRe)) {
    if (m[1]) chunks.push(m[1].replace(/<[^>]+>/g, ' '));
  }

  // 3. Uncompressed PDF text operators (...) Tj
  const tjRe = /\(([^()\\]{3,300})\)\s*Tj/g;
  let tjCount = 0;
  for (const m of raw.matchAll(tjRe)) {
    if (m[1]) chunks.push(m[1]);
    tjCount += 1;
    if (tjCount > 400) break;
  }

  // 4. Direct DOI literals anywhere in header / metadata / uncompressed text
  const rawDois = raw.match(DOI_EXTRACT_RE);
  if (rawDois) {
    chunks.push(rawDois.slice(0, 12).join(' '));
  }

  return chunks
    .join(' ')
    .replace(/\\[nrt]/g, ' ')
    .replace(/[^\x20-\x7E\u4E00-\u9FFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  const bufferExtractedText = extractTextFromPdfBuffer(buffer);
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

  // Tier 2: Isolate Front-Matter vs References section
  const primarySourceText = structuredText || bufferExtractedText;
  const { frontMatter, references } = splitFrontMatterAndReferences(primarySourceText);
  const frontMatterSample = frontMatter.slice(0, 6000);
  const frontMatterDois = extractDoisFromText(frontMatterSample);
  const referencesDois = extractDoisFromText(references);
  const detectedDois = extractDoisFromText(combinedText);

  const expectedDoi = normalizeDoiForCompare(expected.doi);
  const titleOverlap = expected.title
    ? computeTitleOverlap(expected.title, frontMatterSample || combinedText)
    : undefined;

  // Tier 2 Guard: If expected DOI ONLY appears in References tail while front-matter
  // has another DOI or low title overlap, this is a citing/review paper -> MISMATCH!
  const doiInFrontMatter = Boolean(expectedDoi && frontMatterDois.includes(expectedDoi));
  const doiOnlyInReferences =
    Boolean(expectedDoi) &&
    !doiInFrontMatter &&
    referencesDois.includes(expectedDoi);
  if (
    doiOnlyInReferences &&
    (frontMatterDois.length > 0 || (titleOverlap !== undefined && titleOverlap < 0.6))
  ) {
    const quarantinePath = writeQuarantineCopy(buffer, binary.sha256, options);
    return {
      binaryValid: true,
      archivable: false,
      verificationState: 'mismatch',
      failureCode: 'content_mismatch',
      failureDisplay: getLiteratureFailureDisplay('content_mismatch'),
      reason: `Expected DOI ${expectedDoi} appeared only in References section (front-matter DOI: ${frontMatterDois[0] ?? 'none'})`,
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
