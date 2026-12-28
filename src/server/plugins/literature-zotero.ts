/**
 * Zotero 7 Local Loopback Zero-Plugin Integration (`127.0.0.1:23119`) &
 * AgenTeam Knowledge Base (`kb`) Seamless Ingestion Helper (#137-B):
 *
 * - Hard-locked exclusively to `http://127.0.0.1:23119` (zero SSRF surface;
 *   external host/port overrides are strictly forbidden).
 * - Always sends `Zotero-Allowed-Request: 1` and `Zotero-API-Version: 3`.
 * - Gracefully reports `{ running: false }` when Zotero desktop is offline.
 * - KB prepare validates every file resides inside `<workspace>/papers/`,
 *   rejects `abstractOnly` and `_quarantine` artifacts, deduplicates via
 *   `kbSourceRef`, and optionally executes `/api/admin/kb/add` + `meta/set`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  isHiddenLiteratureInternalPath,
  type LiteratureLedgerEntry,
} from '../../shared/literatureV2';
import type {
  LiteratureZoteroItem,
  LiteratureZoteroStatus,
} from '../../shared/literatureV3';
import type { LiteratureLedgerService } from './literature-ledger';

const ZOTERO_LOCAL_BASE_URL = 'http://127.0.0.1:23119';
const ZOTERO_DEFAULT_TIMEOUT_MS = 5_000;

const ZOTERO_HEADERS: Record<string, string> = {
  'Zotero-Allowed-Request': '1',
  'Zotero-API-Version': '3',
  Accept: 'application/json',
};

export interface ZoteroClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function probeZoteroStatus(
  options?: ZoteroClientOptions,
): Promise<LiteratureZoteroStatus> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? ZOTERO_DEFAULT_TIMEOUT_MS;

  let connectorAvailable = false;
  let localApiEnabled = false;
  let version: string | undefined;

  try {
    const pingResp = await fetchImpl(`${ZOTERO_LOCAL_BASE_URL}/connector/ping`, {
      method: 'GET',
      headers: ZOTERO_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (pingResp.ok) {
      connectorAvailable = true;
      version = pingResp.headers.get('zotero-version') ?? undefined;
    }
  } catch {
    return {
      running: false,
      connectorAvailable: false,
      localApiEnabled: false,
    };
  }

  try {
    const apiResp = await fetchImpl(`${ZOTERO_LOCAL_BASE_URL}/api/users/0/items?limit=1`, {
      method: 'GET',
      headers: ZOTERO_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (apiResp.ok) {
      localApiEnabled = true;
    }
  } catch {
    localApiEnabled = false;
  }

  return {
    running: connectorAvailable || localApiEnabled,
    connectorAvailable,
    localApiEnabled,
    ...(version ? { version } : {}),
  };
}

export async function queryZoteroLocalItems(
  query: { q?: string; doi?: string; limit?: number },
  options?: ZoteroClientOptions,
): Promise<{ available: boolean; items: LiteratureZoteroItem[]; error?: string }> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? ZOTERO_DEFAULT_TIMEOUT_MS;
  const params = new URLSearchParams();
  const searchTerm = (query.doi || query.q || '').trim();
  if (searchTerm) params.set('q', searchTerm);
  params.set('limit', String(Math.min(Math.max(query.limit ?? 20, 1), 100)));

  try {
    const resp = await fetchImpl(
      `${ZOTERO_LOCAL_BASE_URL}/api/users/0/items?${params.toString()}`,
      {
        method: 'GET',
        headers: ZOTERO_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!resp.ok) {
      return {
        available: false,
        items: [],
        error: `Zotero local read-only API returned HTTP ${resp.status}`,
      };
    }
    const rawList = (await resp.json()) as Array<{
      key?: string;
      data?: {
        itemType?: string;
        parentItem?: string;
        title?: string;
        DOI?: string;
        date?: string;
        contentType?: string;
        creators?: Array<{ firstName?: string; lastName?: string; name?: string }>;
        path?: string;
      };
    }>;
    const normDoi = query.doi
      ?.trim()
      .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
      .toLowerCase();

    const attachmentsByParent = new Map<string, string[]>();
    for (const row of Array.isArray(rawList) ? rawList : []) {
      const d = row.data;
      if (d?.itemType === 'attachment' && d.parentItem && d.path) {
        const isPdf = !d.contentType || d.contentType.toLowerCase().includes('pdf') || d.path.toLowerCase().endsWith('.pdf');
        if (isPdf) {
          const list = attachmentsByParent.get(d.parentItem) ?? [];
          list.push(d.path);
          attachmentsByParent.set(d.parentItem, list);
        }
      }
    }

    const items: LiteratureZoteroItem[] = [];
    for (const row of Array.isArray(rawList) ? rawList : []) {
      const d = row.data;
      if (!row.key || !d) continue;
      if (d.itemType === 'attachment' || d.itemType === 'note') continue;
      if (normDoi && d.DOI && d.DOI.toLowerCase() !== normDoi) continue;
      const creators = (d.creators ?? [])
        .map((c) => c.name || [c.firstName, c.lastName].filter(Boolean).join(' ').trim())
        .filter(Boolean);
      const localPdfPaths = attachmentsByParent.get(row.key);
      items.push({
        key: row.key,
        itemType: d.itemType || 'journalArticle',
        title: d.title || '',
        ...(d.DOI ? { doi: d.DOI } : {}),
        ...(d.date ? { date: d.date } : {}),
        creators,
        ...(localPdfPaths && localPdfPaths.length > 0 ? { localPdfPaths } : {}),
      });
    }
    return { available: true, items };
  } catch (error) {
    return {
      available: false,
      items: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function splitAuthorName(fullName: string): { firstName: string; lastName: string } {
  const trimmed = fullName.trim();
  if (!trimmed) return { firstName: '', lastName: '' };
  if (trimmed.includes(',')) {
    const [last, ...rest] = trimmed.split(',');
    return { firstName: rest.join(' ').trim(), lastName: last.trim() };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return { firstName: '', lastName: parts[0] };
  return {
    firstName: parts.slice(0, -1).join(' '),
    lastName: parts[parts.length - 1],
  };
}

export function buildZoteroConnectorPayload(entries: readonly LiteratureLedgerEntry[]): {
  sessionID: string;
  uri: string;
  items: Array<Record<string, unknown>>;
} {
  const items = entries.map((entry) => {
    const isPreprint =
      entry.versionKind === 'preprint' ||
      (Boolean(entry.arxivId) && !entry.journal);
    const isConference =
      !isPreprint &&
      (entry.metrics?.venueType === 'proceedings-article' ||
        /proceedings|conference|symposium|workshop|neurips|icml|iclr|cvpr|acl|emnlp|aaai|sigcomm|sigmod/i.test(
          entry.journal || '',
        ));
    const itemType = isPreprint ? 'preprint' : isConference ? 'conferencePaper' : 'journalArticle';
    const extraLines: string[] = [];
    if (entry.pmid) extraLines.push(`PMID: ${entry.pmid}`);
    if (entry.pmcid) extraLines.push(`PMCID: ${entry.pmcid}`);
    if (entry.arxivId) extraLines.push(`arXiv: ${entry.arxivId}`);
    if (entry.retractionAlert?.isRetracted) {
      extraLines.push('WARNING: Retracted article');
    } else if (entry.retractionAlert?.hasCorrection) {
      extraLines.push('NOTICE: Has publisher correction/erratum');
    }

    const tags: Array<{ tag: string }> = [];
    if (entry.retractionAlert?.isRetracted) {
      tags.push({ tag: 'retracted-warning' });
    }
    if (entry.retractionAlert?.hasCorrection) {
      tags.push({ tag: 'correction-notice' });
    }
    if (entry.bibKey) {
      tags.push({ tag: `agenteam:${entry.bibKey}` });
    }

    return {
      itemType,
      title: entry.title || entry.bibKey,
      creators: (entry.authors ?? []).map((name) => {
        const { firstName, lastName } = splitAuthorName(name);
        return { creatorType: 'author', firstName, lastName };
      }),
      ...(entry.doi ? { DOI: entry.doi } : {}),
      ...(entry.year ? { date: String(entry.year) } : {}),
      ...(entry.journal
        ? isConference
          ? { proceedingsTitle: entry.journal }
          : { publicationTitle: entry.journal }
        : {}),
      ...(entry.abstract ? { abstractNote: entry.abstract } : {}),
      ...(entry.landingUrl ? { url: entry.landingUrl } : {}),
      ...(extraLines.length > 0 ? { extra: extraLines.join('\n') } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };
  });

  return {
    sessionID: `agenteam-lit-${Date.now()}`,
    uri: entries[0]?.landingUrl || 'https://agenteam.local/literature',
    items,
  };
}

export async function saveLedgerEntriesToZotero(
  entries: readonly LiteratureLedgerEntry[],
  options?: ZoteroClientOptions,
): Promise<{
  ok: boolean;
  savedCount: number;
  status: number;
  error?: string;
}> {
  if (entries.length === 0) {
    return { ok: false, savedCount: 0, status: 400, error: 'No verified ledger entries to save' };
  }
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? ZOTERO_DEFAULT_TIMEOUT_MS;
  const payload = buildZoteroConnectorPayload(entries);

  try {
    const resp = await fetchImpl(`${ZOTERO_LOCAL_BASE_URL}/connector/saveItems`, {
      method: 'POST',
      headers: {
        ...ZOTERO_HEADERS,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      return {
        ok: false,
        savedCount: 0,
        status: resp.status,
        error: `Zotero connector/saveItems returned HTTP ${resp.status}`,
      };
    }
    return {
      ok: true,
      savedCount: entries.length,
      status: resp.status,
    };
  } catch (error) {
    return {
      ok: false,
      savedCount: 0,
      status: 0,
      error: `Zotero desktop is not reachable at ${ZOTERO_LOCAL_BASE_URL}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

// ─── Knowledge Base (`kb`) Seamless Prepare & Optional Execution ───

export interface KbPreparedItem {
  bibKey: string;
  title: string;
  filePath: string;
  alreadyIngested: boolean;
  kbSourceRef?: string;
  meta: {
    type: 'paper';
    date?: string;
    tags: string[];
    summary: string;
  };
  ingestedSourceRef?: string;
}

export interface KbPrepareSkippedItem {
  bibKey: string;
  reason: string;
}

export interface KbPrepareResult {
  items: KbPreparedItem[];
  skipped: KbPrepareSkippedItem[];
}

function isSafeRegularPaperFile(papersDir: string, candidatePath: string | undefined): string | null {
  if (!candidatePath || !candidatePath.trim()) return null;
  if (isHiddenLiteratureInternalPath(candidatePath)) return null;
  const resolvedBase = path.resolve(papersDir);
  const resolvedFile = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (!fs.existsSync(resolvedFile)) return null;
  try {
    // Walk every intermediate segment under papersDir to reject directory symlinks / junctions
    let cursor = resolvedBase;
    const segments = rel.split(path.sep).filter(Boolean);
    for (let i = 0; i < segments.length; i += 1) {
      cursor = path.join(cursor, segments[i]);
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) return null;
      if (i === segments.length - 1 && !st.isFile()) return null;
    }
    const realBase = fs.realpathSync(resolvedBase);
    const realFile = fs.realpathSync(resolvedFile);
    const cmpBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
    const cmpFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
    if (!cmpFile.startsWith(`${cmpBase}${path.sep}`)) return null;
    return resolvedFile;
  } catch {
    return null;
  }
}

function validateLoopbackSidecarUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export async function prepareLedgerEntriesForKb(
  papersDir: string,
  entries: readonly LiteratureLedgerEntry[],
  options?: {
    execute?: boolean;
    sessionSidecarUrl?: string;
    ledger?: LiteratureLedgerService;
    fetchImpl?: typeof fetch;
  },
): Promise<KbPrepareResult> {
  const items: KbPreparedItem[] = [];
  const skipped: KbPrepareSkippedItem[] = [];

  const safeOrigin = options?.sessionSidecarUrl
    ? validateLoopbackSidecarUrl(options.sessionSidecarUrl)
    : null;
  const fetchImpl = options?.fetchImpl ?? fetch;

  for (const entry of entries) {
    if (entry.abstractOnly) {
      skipped.push({ bibKey: entry.bibKey, reason: 'Entry is abstractOnly (no fulltext)' });
      continue;
    }
    const chosenFile =
      isSafeRegularPaperFile(papersDir, entry.localMdPath) ??
      isSafeRegularPaperFile(papersDir, entry.localPdfPath);
    if (!chosenFile) {
      skipped.push({
        bibKey: entry.bibKey,
        reason: 'No valid regular fulltext file inside workspace papers/',
      });
      continue;
    }

    const tags: string[] = ['literature'];
    if (entry.doi) tags.push(`doi:${entry.doi.toLowerCase()}`);
    if (entry.year) tags.push(`year:${entry.year}`);
    if (entry.journal) tags.push(`journal:${entry.journal.trim()}`);
    if (entry.retractionAlert?.isRetracted) tags.push('retracted-warning');

    const summaryParts = [
      entry.title || entry.bibKey,
      entry.authors?.length ? `Authors: ${entry.authors.slice(0, 5).join(', ')}` : '',
      entry.journal ? `Venue: ${entry.journal}` : '',
      entry.retractionAlert?.isRetracted ? 'WARNING: Retracted article' : '',
    ].filter(Boolean);

    const prepared: KbPreparedItem = {
      bibKey: entry.bibKey,
      title: entry.title || entry.bibKey,
      filePath: chosenFile,
      alreadyIngested: Boolean(entry.kbSourceRef),
      ...(entry.kbSourceRef ? { kbSourceRef: entry.kbSourceRef } : {}),
      meta: {
        type: 'paper',
        ...(entry.year ? { date: `${entry.year}-01-01` } : {}),
        tags,
        summary: summaryParts.join(' | '),
      },
    };

    if (options?.execute && safeOrigin && !prepared.alreadyIngested) {
      try {
        const addResp = await fetchImpl(`${safeOrigin}/api/admin/kb/add`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: prepared.filePath }),
          signal: AbortSignal.timeout(15_000),
        });
        if (addResp.ok) {
          const addData = (await addResp.json()) as { sourceRef?: string; id?: string };
          const sourceRef = addData.sourceRef || addData.id;
          if (sourceRef) {
            prepared.ingestedSourceRef = sourceRef;
            prepared.kbSourceRef = sourceRef;
            await fetchImpl(`${safeOrigin}/api/admin/kb/meta/set`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sourceRef, ...prepared.meta }),
              signal: AbortSignal.timeout(10_000),
            }).catch(() => undefined);
            if (options.ledger) {
              await options.ledger.upsertEntry(papersDir, {
                ...entry,
                kbSourceRef: sourceRef,
              });
            }
          }
        }
      } catch {
        // leave prepared payload for caller fallback
      }
    }

    items.push(prepared);
  }

  return { items, skipped };
}
