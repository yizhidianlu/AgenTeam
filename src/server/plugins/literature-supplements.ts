/**
 * Safe supplementary-material archival for Literature v3 Stage A (#137-A):
 *
 * - Keeps primary articles flat under `papers/<safeStem>.pdf` / `.md`.
 * - Stores supplements strictly under `papers/<safeStem>/supplements/<safeFileName>`
 *   with a companion `manifest.json`.
 * - Enforces path-traversal rejection, Windows reserved device-name rejection
 *   (CON/PRN/AUX/NUL/COM1..9/LPT1..9 and extension variants like `NUL.pdf`),
 *   symlink rejection, size cap, and atomic writes without silent overwrites.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  LiteratureSupplementManifest,
  LiteratureSupplementRecord,
} from '../../shared/literatureV3';

const MAX_SUPPLEMENT_BYTES = 100 * 1024 * 1024; // 100 MiB safety cap
const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export interface ArchiveSupplementMetadata {
  mimeType?: string;
  sourceUrl?: string;
  allowOverwrite?: boolean;
  maxBytes?: number;
}

export interface ArchiveSupplementResult {
  targetPath: string;
  manifestPath: string;
  record: LiteratureSupplementRecord;
  manifest: LiteratureSupplementManifest;
}

function validateSafeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: empty`);
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    throw new Error(`Unsafe ${label} rejected: "${segment}"`);
  }
  const strippedForDeviceCheck = trimmed.replace(/[. ]+$/, '');
  if (WINDOWS_RESERVED_NAME_RE.test(strippedForDeviceCheck)) {
    throw new Error(`Windows reserved device name rejected for ${label}: "${segment}"`);
  }
  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) {
    throw new Error(`Trailing dot or space rejected for ${label}: "${segment}"`);
  }
  if (trimmed.length > 180) {
    throw new Error(`${label} exceeds maximum length of 180 characters`);
  }
  return trimmed;
}

function assertNoSymlinkInChain(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const rel = path.relative(resolvedBase, path.resolve(targetPath));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path traversal outside papersDir rejected');
  }
  let cursor = resolvedBase;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlink rejected in supplement archival path: ${cursor}`);
      }
    }
  }
}

function atomicWriteBytes(targetPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  if (typeof data === 'string') {
    fs.writeFileSync(tmpPath, data, 'utf8');
  } else {
    fs.writeFileSync(tmpPath, data);
  }
  fs.renameSync(tmpPath, targetPath);
}

export function readSupplementManifest(
  papersDir: string,
  safeStem: string,
): LiteratureSupplementManifest | null {
  const cleanStem = validateSafeSegment(safeStem, 'paperStem');
  const resolvedPapersDir = path.resolve(papersDir);
  const manifestPath = path.resolve(resolvedPapersDir, cleanStem, 'supplements', 'manifest.json');
  if (!manifestPath.startsWith(`${resolvedPapersDir}${path.sep}`)) {
    throw new Error('Unsafe supplement manifest path');
  }
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as LiteratureSupplementManifest;
    if (parsed && Array.isArray(parsed.supplements)) return parsed;
  } catch {
    // ignore corrupt manifest
  }
  return null;
}

export function archivePaperSupplement(
  papersDir: string,
  safeStem: string,
  fileName: string,
  data: Buffer,
  metadata?: ArchiveSupplementMetadata,
): ArchiveSupplementResult {
  if (!Buffer.isBuffer(data)) {
    throw new Error('Supplement data must be a Buffer');
  }
  const maxBytes = metadata?.maxBytes ?? MAX_SUPPLEMENT_BYTES;
  if (data.length > maxBytes) {
    throw new Error(`Supplement exceeds maximum size limit (${maxBytes} bytes)`);
  }

  const cleanStem = validateSafeSegment(safeStem, 'paperStem');
  const cleanFileName = validateSafeSegment(fileName, 'fileName');
  if (cleanFileName.toLowerCase() === 'manifest.json') {
    throw new Error('Reserved supplement filename "manifest.json" rejected');
  }

  const resolvedPapersDir = path.resolve(papersDir);
  const supplementsDir = path.resolve(resolvedPapersDir, cleanStem, 'supplements');
  if (!supplementsDir.startsWith(`${resolvedPapersDir}${path.sep}`)) {
    throw new Error('Unsafe supplements directory rejected');
  }
  const targetPath = path.resolve(supplementsDir, cleanFileName);
  if (!targetPath.startsWith(`${supplementsDir}${path.sep}`)) {
    throw new Error('Path traversal outside supplements directory rejected');
  }

  assertNoSymlinkInChain(resolvedPapersDir, targetPath);

  if (fs.existsSync(targetPath) && !metadata?.allowOverwrite) {
    const existingSha = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
    const incomingSha = crypto.createHash('sha256').update(data).digest('hex');
    if (existingSha !== incomingSha) {
      throw new Error(`Supplement "${cleanFileName}" already exists with different content`);
    }
  }

  atomicWriteBytes(targetPath, data);

  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const nowIso = new Date().toISOString();
  const relativePath = path.posix.join(cleanStem, 'supplements', cleanFileName);
  const record: LiteratureSupplementRecord = {
    fileName: cleanFileName,
    relativePath,
    sha256,
    sizeBytes: data.length,
    ...(metadata?.mimeType ? { mimeType: metadata.mimeType } : {}),
    ...(metadata?.sourceUrl ? { sourceUrl: metadata.sourceUrl } : {}),
    addedAt: nowIso,
  };

  const manifestPath = path.resolve(supplementsDir, 'manifest.json');
  const existing = readSupplementManifest(resolvedPapersDir, cleanStem);
  const nextSupplements = (existing?.supplements ?? []).filter(
    (s) => s.fileName !== cleanFileName,
  );
  nextSupplements.push(record);

  const manifest: LiteratureSupplementManifest = {
    version: 1,
    paperStem: cleanStem,
    updatedAt: nowIso,
    supplements: nextSupplements,
  };
  atomicWriteBytes(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    targetPath,
    manifestPath,
    record,
    manifest,
  };
}
