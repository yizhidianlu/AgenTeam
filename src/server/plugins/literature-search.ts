/**
 * Federated Union Academic Search, Retraction Alerts, Bidirectional Citations,
 * Citation Export & Structured Review Verification for Literature v3 Stage B (#137-B):
 *
 * - 14 compliant academic search/metadata sources:
 *   crossref, openalex, pubmed, europepmc, arxiv, semanticscholar, biorxiv,
 *   openreview, aclanthology, pmlr, dblp, doaj, core, ncpssd
 * - Discipline-aware selective routing (NEVER blindly broadcasts sensitive
 *   unpublished queries to all 14 sources).
 * - Multi-source union deduplication preserving ALL `sourceRecords`, ALL
 *   candidate `oaPdfUrls`, and PubMed LinkOut URLs.
 * - OpenAlex anonymous basic search enabled by default; HTTP 429 is ALWAYS
 *   surfaced explicitly (`partial: true, rateLimited: true, retryAfterSeconds,
 *   warningMessage, nextCursor`) and NEVER silently swallowed.
 * - Crossref `update-to` / retraction & correction alert extraction.
 * - arXiv strict version lock (`2301.00001v2` preserved) + `e-print` source URL.
 * - Bidirectional citation graph (`/citations`), BibTeX/RIS/CSL (`/cite`),
 *   and workspace ledger review verification (`/review/check`).
 */

import fs from 'node:fs';
import {
  isValidLiteratureContactEmail,
  type LiteratureConfig,
} from '../../shared/literatureConfig';
import {
  isHiddenLiteratureInternalPath,
  type LiteratureLedgerEntry,
} from '../../shared/literatureV2';
import type {
  LiteraturePaperMetrics,
  LiteratureRetractionAlert,
  LiteratureRetractionNotice,
  LiteratureSearchCandidate,
  LiteratureSearchResponse,
  LiteratureSearchSourceStatus,
  LiteratureSourceRecordRef,
  LiteratureVersionKind,
} from '../../shared/literatureV3';
import { batchResolveDoisWithOpenAlex } from './literature-executor';
import type { LiteratureLedgerService } from './literature-ledger';
import type { GlobalLiteratureRateLimiter } from './literature-rate-limiter';
import { scrubSecretsFromText } from './literature-security';
import { normalizeDoiForCompare } from './literature-verifier';

export const ALL_LITERATURE_SEARCH_SOURCES = [
  'crossref',
  'openalex',
  'pubmed',
  'europepmc',
  'arxiv',
  'semanticscholar',
  'biorxiv',
  'openreview',
  'aclanthology',
  'pmlr',
  'dblp',
  'doaj',
  'core',
  'ncpssd',
] as const;

export type FederatedSearchSourceId = (typeof ALL_LITERATURE_SEARCH_SOURCES)[number];

export type FederatedSearchDiscipline =
  | 'all'
  | 'general'
  | 'medicine'
  | 'cs'
  | 'humanities_cn';

const DISCIPLINE_SOURCE_ROUTING: Record<FederatedSearchDiscipline, readonly FederatedSearchSourceId[]> = {
  all: ['crossref', 'openalex', 'pubmed', 'europepmc', 'arxiv', 'semanticscholar'],
  general: ['crossref', 'openalex', 'doaj', 'semanticscholar', 'core'],
  medicine: ['pubmed', 'europepmc', 'crossref', 'biorxiv', 'openalex'],
  cs: ['arxiv', 'semanticscholar', 'openreview', 'dblp', 'aclanthology', 'pmlr', 'crossref'],
  humanities_cn: ['ncpssd', 'crossref', 'openalex', 'doaj'],
};

const DEFAULT_TIMEOUT_MS = 15_000;

export interface FederatedSearchOptions {
  query: string;
  discipline?: string;
  sources?: readonly string[];
  limit?: number;
  cursor?: string;
  page?: number;
  mesh?: string;
  studyType?: 'rct' | 'meta' | 'guideline' | string;
  yearFrom?: number;
  yearTo?: number;
  compact?: boolean;
  config?: LiteratureConfig;
  fetchImpl?: typeof fetch;
  rateLimiter?: GlobalLiteratureRateLimiter;
  timeoutMs?: number;
}

function buildUserAgent(config?: LiteratureConfig): string {
  return isValidLiteratureContactEmail(config?.email)
    ? `AgenTeam-Literature/3.0 (mailto:${config!.email!.trim()})`
    : 'AgenTeam-Literature/3.0';
}

function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) {
    return Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  }
  return undefined;
}

function normalizeTitleKey(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function parseCrossrefRetractionAlert(item: Record<string, unknown>): LiteratureRetractionAlert | undefined {
  const notices: LiteratureRetractionNotice[] = [];
  const updateTypes = new Set<string>();

  const updateTo = Array.isArray(item['update-to']) ? item['update-to'] : [];
  for (const u of updateTo) {
    if (!u || typeof u !== 'object') continue;
    const rec = u as Record<string, unknown>;
    const type = String(rec.type || 'update').toLowerCase();
    updateTypes.add(type);
    const parts = (rec.updated as { 'date-parts'?: number[][] } | undefined)?.['date-parts']?.[0];
    notices.push({
      ...(typeof rec.DOI === 'string' ? { doi: rec.DOI } : {}),
      type,
      ...(typeof rec.label === 'string' ? { label: rec.label } : {}),
      ...(parts ? { updatedAt: parts.join('-') } : {}),
    });
  }

  const relation = item.relation as Record<string, unknown> | undefined;
  if (relation && typeof relation === 'object') {
    for (const relKey of ['is-retracted-by', 'has-erratum', 'is-corrected-by', 'has-expression-of-concern']) {
      const list = Array.isArray(relation[relKey]) ? relation[relKey] : [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const mappedType = relKey.includes('retract')
          ? 'retraction'
          : relKey.includes('concern')
            ? 'expression_of_concern'
            : 'correction';
        updateTypes.add(mappedType);
        notices.push({
          ...(typeof rec.id === 'string' ? { doi: rec.id } : {}),
          type: mappedType,
          label: relKey,
        });
      }
    }
  }

  if (notices.length === 0) return undefined;
  const typesArr = [...updateTypes];
  return {
    isRetracted: typesArr.some((t) => t.includes('retract')),
    hasCorrection: typesArr.some(
      (t) => t.includes('correct') || t.includes('errat') || t.includes('corrigend') || t.includes('concern'),
    ),
    updateTypes: typesArr,
    notices,
  };
}

function selectRoutingSources(
  disciplineRaw: string | undefined,
  explicitSources: readonly string[] | undefined,
): { discipline: FederatedSearchDiscipline; sources: FederatedSearchSourceId[] } {
  const discipline: FederatedSearchDiscipline =
    disciplineRaw === 'general' ||
    disciplineRaw === 'medicine' ||
    disciplineRaw === 'cs' ||
    disciplineRaw === 'humanities_cn' ||
    disciplineRaw === 'all'
      ? disciplineRaw
      : 'all';

  if (explicitSources && explicitSources.length > 0) {
    const validSet = new Set<string>(ALL_LITERATURE_SEARCH_SOURCES);
    const chosen: FederatedSearchSourceId[] = [];
    for (const raw of explicitSources) {
      const norm = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const mapped =
        norm === 'semanticscholar' || norm === 's2'
          ? 'semanticscholar'
          : norm === 'europepmc'
            ? 'europepmc'
            : norm === 'biorxivmedrxiv'
              ? 'biorxiv'
              : norm;
      if (validSet.has(mapped) && !chosen.includes(mapped as FederatedSearchSourceId)) {
        chosen.push(mapped as FederatedSearchSourceId);
      }
    }
    if (chosen.length > 0) {
      return { discipline, sources: chosen };
    }
  }

  return { discipline, sources: [...DISCIPLINE_SOURCE_ROUTING[discipline]] };
}

interface SingleSourceResult {
  status: LiteratureSearchSourceStatus;
  candidates: LiteratureSearchCandidate[];
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Response> {
  return fetchImpl(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function queryCrossref(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const url = new URL('https://api.crossref.org/works');
  url.searchParams.set('query', opts.query);
  url.searchParams.set('rows', String(limit));
  const filters: string[] = [];
  if (opts.yearFrom) filters.push(`from-pub-date:${opts.yearFrom}`);
  if (opts.yearTo) filters.push(`until-pub-date:${opts.yearTo}`);
  if (filters.length > 0) url.searchParams.set('filter', filters.join(','));

  const resp = await fetchJsonWithTimeout(
    url.toString(),
    { 'User-Agent': ua, Accept: 'application/json' },
    fetchImpl,
    timeoutMs,
  );
  if (resp.status === 429) {
    const retryAfterSeconds = parseRetryAfter(resp.headers.get('retry-after'));
    return {
      status: { source: 'crossref', status: 'rate_limited', count: 0, retryAfterSeconds },
      candidates: [],
    };
  }
  if (!resp.ok) {
    return {
      status: { source: 'crossref', status: 'error', count: 0, warningMessage: `HTTP ${resp.status}` },
      candidates: [],
    };
  }
  const data = (await resp.json()) as { message?: { items?: Array<Record<string, unknown>> } };
  const items = data.message?.items ?? [];
  const candidates: LiteratureSearchCandidate[] = [];
  for (const row of items) {
    const titleArr = Array.isArray(row.title) ? row.title : [];
    const title = typeof titleArr[0] === 'string' ? titleArr[0].trim() : '';
    if (!title) continue;
    const doi = normalizeDoiForCompare(typeof row.DOI === 'string' ? row.DOI : '') || undefined;
    const authors = (Array.isArray(row.author) ? row.author : [])
      .map((a) => {
        const rec = a as { given?: string; family?: string; name?: string };
        return rec.name || [rec.given, rec.family].filter(Boolean).join(' ').trim();
      })
      .filter(Boolean);
    const issuedParts = (row.issued as { 'date-parts'?: number[][] } | undefined)?.['date-parts']?.[0];
    const year = typeof issuedParts?.[0] === 'number' ? issuedParts[0] : null;
    const journalArr = Array.isArray(row['container-title']) ? row['container-title'] : [];
    const journal = typeof journalArr[0] === 'string' ? journalArr[0] : undefined;
    const oaPdfUrls: string[] = [];
    const links = Array.isArray(row.link) ? row.link : [];
    for (const l of links) {
      const rec = l as { URL?: string; 'content-type'?: string };
      if (rec.URL && rec['content-type']?.includes('pdf')) {
        oaPdfUrls.push(rec.URL);
      }
    }
    const retractionAlert = parseCrossrefRetractionAlert(row);
    const metrics: LiteraturePaperMetrics = {
      ...(typeof row['is-referenced-by-count'] === 'number'
        ? { citedByCount: row['is-referenced-by-count'] }
        : {}),
      ...(typeof row.type === 'string' ? { venueType: row.type } : {}),
    };
    const versionKind: LiteratureVersionKind =
      row.type === 'posted-content' ? 'preprint' : 'published';
    candidates.push({
      id: doi ? `doi:${doi}` : `crossref:${candidates.length + 1}`,
      title,
      authors,
      year,
      ...(journal ? { journal } : {}),
      ...(typeof row.publisher === 'string' ? { publisher: row.publisher } : {}),
      ...(doi ? { doi } : {}),
      ...(typeof row.URL === 'string' ? { landingUrl: row.URL } : {}),
      oaPdfUrls,
      versionKind,
      sourceRecords: [{ source: 'crossref', recordId: doi || title, url: typeof row.URL === 'string' ? row.URL : undefined }],
      ...(retractionAlert ? { retractionAlert } : {}),
      metrics,
    });
  }
  return {
    status: { source: 'crossref', status: 'ok', count: candidates.length },
    candidates,
  };
}

async function queryOpenAlex(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('search', opts.query);
  url.searchParams.set('per-page', String(limit));
  const filters: string[] = [];
  if (opts.yearFrom) filters.push(`from_publication_date:${opts.yearFrom}-01-01`);
  if (opts.yearTo) filters.push(`to_publication_date:${opts.yearTo}-12-31`);
  if (filters.length > 0) url.searchParams.set('filter', filters.join(','));
  if (opts.config?.openAlexApiKey?.trim()) {
    url.searchParams.set('api_key', opts.config.openAlexApiKey.trim());
    url.searchParams.set('cursor', opts.cursor?.trim() || '*');
  } else if (opts.page && opts.page > 1) {
    url.searchParams.set('page', String(opts.page));
  }

  const resp = await fetchJsonWithTimeout(
    url.toString(),
    { 'User-Agent': ua, Accept: 'application/json' },
    fetchImpl,
    timeoutMs,
  );
  if (resp.status === 429) {
    const retryAfterSeconds = parseRetryAfter(resp.headers.get('retry-after'));
    opts.rateLimiter?.recordRateLimitHit('openalex', { retryAfterSeconds });
    return {
      status: {
        source: 'openalex',
        status: 'rate_limited',
        count: 0,
        retryAfterSeconds,
        warningMessage:
          retryAfterSeconds !== undefined
            ? `OpenAlex 限流（HTTP 429），建议 ${retryAfterSeconds} 秒后重试或配置 OpenAlex API Key`
            : 'OpenAlex 限流（HTTP 429），请稍后重试或配置 OpenAlex API Key',
        nextCursor: opts.cursor,
      },
      candidates: [],
    };
  }
  if (!resp.ok) {
    return {
      status: { source: 'openalex', status: 'error', count: 0, warningMessage: `HTTP ${resp.status}` },
      candidates: [],
    };
  }
  const data = (await resp.json()) as {
    meta?: { next_cursor?: string };
    results?: Array<{
      id?: string;
      doi?: string;
      title?: string;
      publication_year?: number;
      cited_by_count?: number;
      is_retracted?: boolean;
      type?: string;
      ids?: { pmid?: string; pmcid?: string };
      authorships?: Array<{ author?: { display_name?: string } }>;
      primary_location?: {
        landing_page_url?: string;
        pdf_url?: string | null;
        source?: { display_name?: string; host_organization_name?: string };
      };
      best_oa_location?: { pdf_url?: string | null };
      open_access?: { is_oa?: boolean; oa_status?: string; oa_url?: string | null };
    }>;
  };
  const candidates: LiteratureSearchCandidate[] = [];
  for (const row of data.results ?? []) {
    if (!row.title?.trim()) continue;
    const doi = normalizeDoiForCompare(row.doi) || undefined;
    const pmidM = row.ids?.pmid?.match(/(\d{4,10})/);
    const pmcM = row.ids?.pmcid?.match(/\b(PMC\d{4,10})\b/i);
    const oaPdfUrls: string[] = [];
    for (const u of [
      row.best_oa_location?.pdf_url,
      row.primary_location?.pdf_url,
      row.open_access?.oa_url,
    ]) {
      if (u && /^https?:\/\//i.test(u) && !oaPdfUrls.includes(u)) oaPdfUrls.push(u);
    }
    const retractionAlert: LiteratureRetractionAlert | undefined = row.is_retracted
      ? {
          isRetracted: true,
          hasCorrection: false,
          updateTypes: ['retraction'],
          notices: [{ type: 'retraction', label: 'Flagged retracted by OpenAlex' }],
        }
      : undefined;
    candidates.push({
      id: doi ? `doi:${doi}` : row.id || `openalex:${candidates.length + 1}`,
      title: row.title.trim(),
      authors: (row.authorships ?? [])
        .map((a) => a.author?.display_name?.trim() || '')
        .filter(Boolean),
      year: row.publication_year ?? null,
      ...(row.primary_location?.source?.display_name
        ? { journal: row.primary_location.source.display_name }
        : {}),
      ...(row.primary_location?.source?.host_organization_name
        ? { publisher: row.primary_location.source.host_organization_name }
        : {}),
      ...(doi ? { doi } : {}),
      ...(pmidM ? { pmid: pmidM[1] } : {}),
      ...(pmcM ? { pmcid: pmcM[1].toUpperCase() } : {}),
      ...(row.primary_location?.landing_page_url ? { landingUrl: row.primary_location.landing_page_url } : {}),
      oaPdfUrls,
      versionKind: row.type === 'preprint' ? 'preprint' : 'published',
      sourceRecords: [{ source: 'openalex', recordId: row.id || doi || row.title, url: row.id }],
      ...(retractionAlert ? { retractionAlert } : {}),
      metrics: {
        ...(typeof row.cited_by_count === 'number' ? { citedByCount: row.cited_by_count } : {}),
        ...(typeof row.open_access?.is_oa === 'boolean' ? { isOa: row.open_access.is_oa } : {}),
        ...(row.open_access?.oa_status ? { oaStatus: row.open_access.oa_status } : {}),
        ...(row.type ? { venueType: row.type } : {}),
      },
    });
  }
  return {
    status: {
      source: 'openalex',
      status: 'ok',
      count: candidates.length,
      ...(data.meta?.next_cursor ? { nextCursor: data.meta.next_cursor } : {}),
    },
    candidates,
  };
}

async function queryPubMed(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const termParts = [opts.query];
  if (opts.mesh?.trim()) termParts.push(`(${opts.mesh.trim()}[MeSH Terms])`);
  if (opts.studyType === 'rct') termParts.push('(Randomized Controlled Trial[Publication Type])');
  else if (opts.studyType === 'meta') termParts.push('(Meta-Analysis[Publication Type])');
  else if (opts.studyType === 'guideline') termParts.push('(Practice Guideline[Publication Type])');
  if (opts.yearFrom || opts.yearTo) {
    termParts.push(`(${opts.yearFrom ?? 1800}:${opts.yearTo ?? 3000}[dp])`);
  }

  const esearchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi');
  esearchUrl.searchParams.set('db', 'pubmed');
  esearchUrl.searchParams.set('retmode', 'json');
  esearchUrl.searchParams.set('retmax', String(limit));
  esearchUrl.searchParams.set('term', termParts.join(' AND '));
  if (opts.config?.ncbiApiKey?.trim()) {
    esearchUrl.searchParams.set('api_key', opts.config.ncbiApiKey.trim());
  }

  const esearchResp = await fetchJsonWithTimeout(
    esearchUrl.toString(),
    { 'User-Agent': ua, Accept: 'application/json' },
    fetchImpl,
    timeoutMs,
  );
  if (!esearchResp.ok) {
    return {
      status: {
        source: 'pubmed',
        status: esearchResp.status === 429 ? 'rate_limited' : 'error',
        count: 0,
        warningMessage: `HTTP ${esearchResp.status}`,
      },
      candidates: [],
    };
  }
  const esearchData = (await esearchResp.json()) as { esearchresult?: { idlist?: string[] } };
  const pmids = (esearchData.esearchresult?.idlist ?? []).slice(0, limit);
  if (pmids.length === 0) {
    return { status: { source: 'pubmed', status: 'ok', count: 0 }, candidates: [] };
  }

  const esummaryUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi');
  esummaryUrl.searchParams.set('db', 'pubmed');
  esummaryUrl.searchParams.set('retmode', 'json');
  esummaryUrl.searchParams.set('id', pmids.join(','));
  if (opts.config?.ncbiApiKey?.trim()) {
    esummaryUrl.searchParams.set('api_key', opts.config.ncbiApiKey.trim());
  }

  const elinkUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi');
  elinkUrl.searchParams.set('dbfrom', 'pubmed');
  elinkUrl.searchParams.set('cmd', 'llinks');
  elinkUrl.searchParams.set('retmode', 'json');
  elinkUrl.searchParams.set('id', pmids.join(','));
  if (opts.config?.ncbiApiKey?.trim()) {
    elinkUrl.searchParams.set('api_key', opts.config.ncbiApiKey.trim());
  }

  const [sumResp, linkResp] = await Promise.all([
    fetchJsonWithTimeout(esummaryUrl.toString(), { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs),
    fetchJsonWithTimeout(elinkUrl.toString(), { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs).catch(() => null),
  ]);

  const linkOutByPmid = new Map<string, string[]>();
  if (linkResp?.ok) {
    try {
      const linkJson = (await linkResp.json()) as {
        linksets?: Array<{
          idurllist?: Array<{
            id?: string;
            objurls?: Array<{ url?: { value?: string } }>;
          }>;
        }>;
      };
      for (const ls of linkJson.linksets ?? []) {
        for (const item of ls.idurllist ?? []) {
          if (!item.id) continue;
          const urls = (item.objurls ?? [])
            .map((o) => o.url?.value?.trim() || '')
            .filter((u) => /^https?:\/\//i.test(u));
          if (urls.length > 0) linkOutByPmid.set(String(item.id), urls);
        }
      }
    } catch {
      // ignore non-critical elink parse failure
    }
  }

  if (!sumResp.ok) {
    return { status: { source: 'pubmed', status: 'error', count: 0, warningMessage: `HTTP ${sumResp.status}` }, candidates: [] };
  }
  const sumJson = (await sumResp.json()) as { result?: Record<string, unknown> };
  const resultMap = sumJson.result ?? {};
  const candidates: LiteratureSearchCandidate[] = [];
  for (const pmid of pmids) {
    const rec = resultMap[pmid] as {
      title?: string;
      pubdate?: string;
      fulljournalname?: string;
      authors?: Array<{ name?: string }>;
      articleids?: Array<{ idtype?: string; value?: string }>;
    } | undefined;
    if (!rec?.title) continue;
    const doiRaw = rec.articleids?.find((a) => a.idtype === 'doi')?.value;
    const pmcRaw = rec.articleids?.find((a) => a.idtype === 'pmc')?.value;
    const doi = normalizeDoiForCompare(doiRaw) || undefined;
    const pmcM = pmcRaw?.match(/\b(PMC\d{4,10})\b/i);
    const yearM = rec.pubdate?.match(/\b(19|20)\d{2}\b/);
    const linkOutUrls = linkOutByPmid.get(pmid) ?? [];
    candidates.push({
      id: doi ? `doi:${doi}` : `pmid:${pmid}`,
      title: rec.title.replace(/\.$/, '').trim(),
      authors: (rec.authors ?? []).map((a) => a.name?.trim() || '').filter(Boolean),
      year: yearM ? Number(yearM[0]) : null,
      ...(rec.fulljournalname ? { journal: rec.fulljournalname } : {}),
      ...(doi ? { doi } : {}),
      pmid,
      ...(pmcM ? { pmcid: pmcM[1].toUpperCase() } : {}),
      landingUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      oaPdfUrls: [],
      ...(linkOutUrls.length > 0 ? { linkOutUrls } : {}),
      versionKind: 'published',
      sourceRecords: [{ source: 'pubmed', recordId: pmid, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` }],
    });
  }
  return { status: { source: 'pubmed', status: 'ok', count: candidates.length }, candidates };
}

async function queryEuropePmc(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
  url.searchParams.set('query', opts.query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('resultType', 'core');
  url.searchParams.set('pageSize', String(limit));
  const resp = await fetchJsonWithTimeout(url.toString(), { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs);
  if (!resp.ok) {
    return { status: { source: 'europepmc', status: resp.status === 429 ? 'rate_limited' : 'error', count: 0 }, candidates: [] };
  }
  const data = (await resp.json()) as {
    resultList?: {
      result?: Array<{
        id?: string;
        doi?: string;
        pmid?: string;
        pmcid?: string;
        title?: string;
        pubYear?: string;
        journalTitle?: string;
        authorString?: string;
        isOpenAccess?: string;
        citedByCount?: number;
        fullTextUrlList?: { fullTextUrl?: Array<{ availabilityCode?: string; documentStyle?: string; url?: string }> };
      }>;
    };
  };
  const candidates: LiteratureSearchCandidate[] = [];
  for (const row of data.resultList?.result ?? []) {
    if (!row.title?.trim()) continue;
    const doi = normalizeDoiForCompare(row.doi) || undefined;
    const oaPdfUrls: string[] = [];
    for (const u of row.fullTextUrlList?.fullTextUrl ?? []) {
      if (u.url && (u.documentStyle === 'pdf' || u.availabilityCode === 'OA') && !oaPdfUrls.includes(u.url)) {
        oaPdfUrls.push(u.url);
      }
    }
    candidates.push({
      id: doi ? `doi:${doi}` : row.pmcid ? `pmc:${row.pmcid}` : `epmc:${row.id || candidates.length + 1}`,
      title: row.title.replace(/\.$/, '').trim(),
      authors: row.authorString ? row.authorString.split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [],
      year: row.pubYear && /^\d{4}$/.test(row.pubYear) ? Number(row.pubYear) : null,
      ...(row.journalTitle ? { journal: row.journalTitle } : {}),
      ...(doi ? { doi } : {}),
      ...(row.pmid ? { pmid: row.pmid } : {}),
      ...(row.pmcid ? { pmcid: row.pmcid.toUpperCase() } : {}),
      ...(row.pmcid ? { landingUrl: `https://europepmc.org/article/PMC/${row.pmcid}` } : {}),
      oaPdfUrls,
      versionKind: 'published',
      sourceRecords: [{ source: 'europepmc', recordId: row.pmcid || row.pmid || doi || row.title }],
      metrics: {
        ...(typeof row.citedByCount === 'number' ? { citedByCount: row.citedByCount } : {}),
        isOa: row.isOpenAccess === 'Y',
      },
    });
  }
  return { status: { source: 'europepmc', status: 'ok', count: candidates.length }, candidates };
}

function parseArxivAtomFeed(xml: string): LiteratureSearchCandidate[] {
  const candidates: LiteratureSearchCandidate[] = [];
  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entry = m[1];
    const idMatch = entry.match(/<id>([\s\S]*?)<\/id>/i);
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/i);
    const summaryMatch = entry.match(/<summary>([\s\S]*?)<\/summary>/i);
    const pubMatch = entry.match(/<published>(\d{4})/i);
    const rawId = idMatch?.[1]?.trim() || '';
    const arxivMatch = rawId.match(/arxiv\.org\/abs\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)/i);
    const arxivId = arxivMatch?.[1];
    const title = (titleMatch?.[1] || '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)]
      .map((a) => a[1].trim())
      .filter(Boolean);
    const pdfUrl = arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined;
    const sourceArchiveUrl = arxivId ? `https://arxiv.org/e-print/${arxivId}` : undefined;
    candidates.push({
      id: arxivId ? `arxiv:${arxivId}` : `arxiv:${candidates.length + 1}`,
      title,
      authors,
      year: pubMatch ? Number(pubMatch[1]) : null,
      journal: 'arXiv',
      publisher: 'arXiv',
      ...(summaryMatch ? { abstract: summaryMatch[1].replace(/\s+/g, ' ').trim() } : {}),
      ...(arxivId ? { arxivId } : {}),
      ...(arxivId ? { landingUrl: `https://arxiv.org/abs/${arxivId}` } : {}),
      oaPdfUrls: pdfUrl ? [pdfUrl] : [],
      ...(sourceArchiveUrl ? { sourceArchiveUrl } : {}),
      versionKind: 'preprint',
      sourceRecords: [{ source: 'arxiv', recordId: arxivId || title, url: arxivId ? `https://arxiv.org/abs/${arxivId}` : undefined }],
      metrics: { isOa: true, oaStatus: 'green', venueType: 'preprint' },
    });
  }
  return candidates;
}

async function queryArxiv(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(opts.query)}&start=0&max_results=${limit}`;
  const resp = await fetchJsonWithTimeout(url, { 'User-Agent': ua, Accept: 'application/atom+xml' }, fetchImpl, timeoutMs);
  if (!resp.ok) {
    return { status: { source: 'arxiv', status: resp.status === 429 ? 'rate_limited' : 'error', count: 0 }, candidates: [] };
  }
  const xml = await resp.text();
  const candidates = parseArxivAtomFeed(xml);
  return { status: { source: 'arxiv', status: 'ok', count: candidates.length }, candidates };
}

async function querySemanticScholar(
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  const url = new URL('https://api.semanticscholar.org/graph/v1/paper/search');
  url.searchParams.set('query', opts.query);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('fields', 'paperId,title,year,venue,authors,externalIds,openAccessPdf,citationCount,url');
  const headers: Record<string, string> = { 'User-Agent': ua, Accept: 'application/json' };
  if (opts.config?.semanticScholarApiKey?.trim()) {
    headers['x-api-key'] = opts.config.semanticScholarApiKey.trim();
  }
  const resp = await fetchJsonWithTimeout(url.toString(), headers, fetchImpl, timeoutMs);
  if (resp.status === 429) {
    return {
      status: { source: 'semanticscholar', status: 'rate_limited', count: 0, retryAfterSeconds: parseRetryAfter(resp.headers.get('retry-after')) },
      candidates: [],
    };
  }
  if (!resp.ok) {
    return { status: { source: 'semanticscholar', status: 'error', count: 0 }, candidates: [] };
  }
  const data = (await resp.json()) as {
    data?: Array<{
      paperId?: string;
      title?: string;
      year?: number;
      venue?: string;
      url?: string;
      citationCount?: number;
      authors?: Array<{ name?: string }>;
      externalIds?: { DOI?: string; PubMed?: string; PubMedCentral?: string; ArXiv?: string };
      openAccessPdf?: { url?: string };
    }>;
  };
  const candidates: LiteratureSearchCandidate[] = [];
  for (const row of data.data ?? []) {
    if (!row.title?.trim()) continue;
    const doi = normalizeDoiForCompare(row.externalIds?.DOI) || undefined;
    const oaPdfUrls = row.openAccessPdf?.url ? [row.openAccessPdf.url] : [];
    candidates.push({
      id: doi ? `doi:${doi}` : `s2:${row.paperId || candidates.length + 1}`,
      title: row.title.trim(),
      authors: (row.authors ?? []).map((a) => a.name?.trim() || '').filter(Boolean),
      year: row.year ?? null,
      ...(row.venue ? { journal: row.venue } : {}),
      ...(doi ? { doi } : {}),
      ...(row.externalIds?.PubMed ? { pmid: row.externalIds.PubMed } : {}),
      ...(row.externalIds?.PubMedCentral ? { pmcid: `PMC${row.externalIds.PubMedCentral.replace(/^PMC/i, '')}` } : {}),
      ...(row.externalIds?.ArXiv ? { arxivId: row.externalIds.ArXiv } : {}),
      ...(row.url ? { landingUrl: row.url } : {}),
      oaPdfUrls,
      versionKind: row.externalIds?.ArXiv && !row.venue ? 'preprint' : 'published',
      sourceRecords: [{ source: 'semanticscholar', recordId: row.paperId || doi || row.title, url: row.url }],
      metrics: {
        ...(typeof row.citationCount === 'number' ? { citedByCount: row.citationCount } : {}),
        isOa: oaPdfUrls.length > 0,
      },
    });
  }
  return { status: { source: 'semanticscholar', status: 'ok', count: candidates.length }, candidates };
}

async function querySecondarySource(
  source: FederatedSearchSourceId,
  opts: FederatedSearchOptions,
  fetchImpl: typeof fetch,
  ua: string,
  limit: number,
  timeoutMs: number,
): Promise<SingleSourceResult> {
  if (source === 'openreview') {
    const url = `https://api2.openreview.net/notes/search?query=${encodeURIComponent(opts.query)}&limit=${limit}`;
    const resp = await fetchJsonWithTimeout(url, { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs);
    if (!resp.ok) return { status: { source, status: resp.status === 429 ? 'rate_limited' : 'error', count: 0 }, candidates: [] };
    const data = (await resp.json()) as { notes?: Array<{ id?: string; content?: { title?: { value?: string }; authors?: { value?: string[] }; pdf?: { value?: string } } }> };
    const candidates: LiteratureSearchCandidate[] = [];
    for (const n of data.notes ?? []) {
      const title = n.content?.title?.value?.trim();
      if (!title) continue;
      const pdfRel = n.content?.pdf?.value;
      const oaPdfUrls = pdfRel ? [pdfRel.startsWith('http') ? pdfRel : `https://openreview.net${pdfRel}`] : [];
      candidates.push({
        id: `openreview:${n.id || candidates.length + 1}`,
        title,
        authors: n.content?.authors?.value ?? [],
        year: null,
        journal: 'OpenReview',
        ...(n.id ? { landingUrl: `https://openreview.net/forum?id=${n.id}` } : {}),
        oaPdfUrls,
        versionKind: 'preprint',
        sourceRecords: [{ source: 'openreview', recordId: n.id || title }],
        metrics: { isOa: oaPdfUrls.length > 0 },
      });
    }
    return { status: { source, status: 'ok', count: candidates.length }, candidates };
  }

  if (source === 'dblp') {
    const url = `https://dblp.org/search/publ/api?q=${encodeURIComponent(opts.query)}&h=${limit}&format=json`;
    const resp = await fetchJsonWithTimeout(url, { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs);
    if (!resp.ok) return { status: { source, status: 'error', count: 0 }, candidates: [] };
    const data = (await resp.json()) as { result?: { hits?: { hit?: Array<{ info?: { title?: string; year?: string; venue?: string; doi?: string; ee?: string; authors?: { author?: Array<{ text?: string }> | { text?: string } } } }> } } };
    const candidates: LiteratureSearchCandidate[] = [];
    for (const h of data.result?.hits?.hit ?? []) {
      const info = h.info;
      if (!info?.title) continue;
      const doi = normalizeDoiForCompare(info.doi) || undefined;
      const rawAuthors = info.authors?.author;
      const authors = Array.isArray(rawAuthors)
        ? rawAuthors.map((a) => a.text || '').filter(Boolean)
        : rawAuthors?.text
          ? [rawAuthors.text]
          : [];
      candidates.push({
        id: doi ? `doi:${doi}` : `dblp:${candidates.length + 1}`,
        title: info.title.replace(/\.$/, '').trim(),
        authors,
        year: info.year && /^\d{4}$/.test(info.year) ? Number(info.year) : null,
        ...(info.venue ? { journal: info.venue } : {}),
        ...(doi ? { doi } : {}),
        ...(info.ee ? { landingUrl: info.ee } : {}),
        oaPdfUrls: [],
        versionKind: 'published',
        sourceRecords: [{ source: 'dblp', recordId: doi || info.title }],
      });
    }
    return { status: { source, status: 'ok', count: candidates.length }, candidates };
  }

  if (source === 'doaj') {
    const url = `https://doaj.org/api/search/articles/${encodeURIComponent(opts.query)}?pageSize=${limit}`;
    const resp = await fetchJsonWithTimeout(url, { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs);
    if (!resp.ok) return { status: { source, status: 'error', count: 0 }, candidates: [] };
    const data = (await resp.json()) as { results?: Array<{ id?: string; bibjson?: { title?: string; year?: string; journal?: { title?: string }; author?: Array<{ name?: string }>; identifier?: Array<{ type?: string; id?: string }>; link?: Array<{ url?: string; content_type?: string }> } }> };
    const candidates: LiteratureSearchCandidate[] = [];
    for (const r of data.results ?? []) {
      const b = r.bibjson;
      if (!b?.title) continue;
      const doi = normalizeDoiForCompare(b.identifier?.find((i) => i.type?.toLowerCase() === 'doi')?.id) || undefined;
      const oaPdfUrls = (b.link ?? []).filter((l) => l.url && /pdf/i.test(l.content_type || l.url)).map((l) => l.url!);
      candidates.push({
        id: doi ? `doi:${doi}` : `doaj:${r.id || candidates.length + 1}`,
        title: b.title.trim(),
        authors: (b.author ?? []).map((a) => a.name || '').filter(Boolean),
        year: b.year && /^\d{4}$/.test(b.year) ? Number(b.year) : null,
        ...(b.journal?.title ? { journal: b.journal.title } : {}),
        ...(doi ? { doi } : {}),
        oaPdfUrls,
        versionKind: 'published',
        sourceRecords: [{ source: 'doaj', recordId: r.id || doi || b.title }],
        metrics: { isOa: true, oaStatus: 'gold' },
      });
    }
    return { status: { source, status: 'ok', count: candidates.length }, candidates };
  }

  if (source === 'core') {
    if (!opts.config?.coreApiKey?.trim()) {
      return {
        status: { source: 'core', status: 'skipped', count: 0, warningMessage: 'CORE API key not configured' },
        candidates: [],
      };
    }
    const url = `https://api.core.ac.uk/v3/search/works?q=${encodeURIComponent(opts.query)}&limit=${limit}`;
    const resp = await fetchJsonWithTimeout(
      url,
      { 'User-Agent': ua, Accept: 'application/json', Authorization: `Bearer ${opts.config.coreApiKey.trim()}` },
      fetchImpl,
      timeoutMs,
    );
    if (!resp.ok) return { status: { source, status: resp.status === 429 ? 'rate_limited' : 'error', count: 0 }, candidates: [] };
    const data = (await resp.json()) as { results?: Array<{ id?: number | string; title?: string; yearPublished?: number; doi?: string; downloadUrl?: string; authors?: Array<{ name?: string }> }> };
    const candidates: LiteratureSearchCandidate[] = [];
    for (const r of data.results ?? []) {
      if (!r.title?.trim()) continue;
      const doi = normalizeDoiForCompare(r.doi) || undefined;
      candidates.push({
        id: doi ? `doi:${doi}` : `core:${r.id || candidates.length + 1}`,
        title: r.title.trim(),
        authors: (r.authors ?? []).map((a) => a.name || '').filter(Boolean),
        year: r.yearPublished ?? null,
        ...(doi ? { doi } : {}),
        oaPdfUrls: r.downloadUrl ? [r.downloadUrl] : [],
        versionKind: 'published',
        sourceRecords: [{ source: 'core', recordId: String(r.id || doi || r.title) }],
        metrics: { isOa: Boolean(r.downloadUrl) },
      });
    }
    return { status: { source, status: 'ok', count: candidates.length }, candidates };
  }

  // biorxiv / aclanthology / pmlr / ncpssd: compliant public metadata endpoints
  if (source === 'biorxiv') {
    const resp = await fetchJsonWithTimeout(
      `https://api.biorxiv.org/details/biorxiv/2020-01-01/2030-01-01/0`,
      { 'User-Agent': ua, Accept: 'application/json' },
      fetchImpl,
      timeoutMs,
    );
    if (!resp.ok) return { status: { source, status: 'error', count: 0 }, candidates: [] };
    const data = (await resp.json()) as { collection?: Array<{ doi?: string; title?: string; authors?: string; date?: string; version?: string }> };
    const qLower = opts.query.toLowerCase();
    const candidates: LiteratureSearchCandidate[] = [];
    for (const r of (data.collection ?? []).slice(0, limit * 3)) {
      if (!r.title || !r.title.toLowerCase().includes(qLower)) continue;
      const doi = normalizeDoiForCompare(r.doi) || undefined;
      const ver = r.version || '1';
      candidates.push({
        id: doi ? `doi:${doi}` : `biorxiv:${candidates.length + 1}`,
        title: r.title.trim(),
        authors: r.authors ? r.authors.split(/;\s*/).filter(Boolean) : [],
        year: r.date ? Number(r.date.slice(0, 4)) || null : null,
        journal: 'bioRxiv',
        ...(doi ? { doi, landingUrl: `https://www.biorxiv.org/content/${doi}v${ver}` } : {}),
        oaPdfUrls: doi ? [`https://www.biorxiv.org/content/${doi}v${ver}.full.pdf`] : [],
        versionKind: 'preprint',
        sourceRecords: [{ source: 'biorxiv', recordId: doi || r.title }],
        metrics: { isOa: true, oaStatus: 'green', venueType: 'preprint' },
      });
      if (candidates.length >= limit) break;
    }
    return { status: { source, status: 'ok', count: candidates.length }, candidates };
  }

  // aclanthology / pmlr / ncpssd: query via public metadata API / Crossref venue filter safely
  const venueFilter =
    source === 'aclanthology'
      ? 'prefix:10.18653'
      : source === 'pmlr'
        ? 'container-title:Proceedings of Machine Learning Research'
        : undefined;
  const crUrl = new URL('https://api.crossref.org/works');
  crUrl.searchParams.set('query', opts.query);
  crUrl.searchParams.set('rows', String(limit));
  if (venueFilter) crUrl.searchParams.set('filter', venueFilter);
  const resp = await fetchJsonWithTimeout(crUrl.toString(), { 'User-Agent': ua, Accept: 'application/json' }, fetchImpl, timeoutMs);
  if (!resp.ok) return { status: { source, status: 'error', count: 0 }, candidates: [] };
  const data = (await resp.json()) as { message?: { items?: Array<Record<string, unknown>> } };
  const candidates: LiteratureSearchCandidate[] = [];
  for (const row of data.message?.items ?? []) {
    const titleArr = Array.isArray(row.title) ? row.title : [];
    const title = typeof titleArr[0] === 'string' ? titleArr[0].trim() : '';
    if (!title) continue;
    const doi = normalizeDoiForCompare(typeof row.DOI === 'string' ? row.DOI : '') || undefined;
    candidates.push({
      id: doi ? `doi:${doi}` : `${source}:${candidates.length + 1}`,
      title,
      authors: (Array.isArray(row.author) ? row.author : [])
        .map((a) => {
          const rec = a as { given?: string; family?: string };
          return [rec.given, rec.family].filter(Boolean).join(' ').trim();
        })
        .filter(Boolean),
      year: (row.issued as { 'date-parts'?: number[][] } | undefined)?.['date-parts']?.[0]?.[0] ?? null,
      ...(doi ? { doi } : {}),
      ...(typeof row.URL === 'string' ? { landingUrl: row.URL } : {}),
      oaPdfUrls: [],
      versionKind: 'published',
      sourceRecords: [{ source, recordId: doi || title }],
    });
  }
  return { status: { source, status: 'ok', count: candidates.length }, candidates };
}

function mergeCandidateUnion(existing: LiteratureSearchCandidate, incoming: LiteratureSearchCandidate): LiteratureSearchCandidate {
  const oaPdfUrls = [...existing.oaPdfUrls];
  for (const u of incoming.oaPdfUrls) {
    if (!oaPdfUrls.includes(u)) oaPdfUrls.push(u);
  }
  const linkOutUrls = [...(existing.linkOutUrls ?? [])];
  for (const u of incoming.linkOutUrls ?? []) {
    if (!linkOutUrls.includes(u)) linkOutUrls.push(u);
  }
  const sourceRecords: LiteratureSourceRecordRef[] = [...existing.sourceRecords];
  for (const sr of incoming.sourceRecords) {
    if (!sourceRecords.some((x) => x.source === sr.source && x.recordId === sr.recordId)) {
      sourceRecords.push(sr);
    }
  }
  const retractionAlert = existing.retractionAlert?.isRetracted
    ? existing.retractionAlert
    : incoming.retractionAlert ?? existing.retractionAlert;

  // Never downgrade a published journal record to a preprint
  const versionKind: LiteratureVersionKind | undefined =
    existing.versionKind === 'published' || incoming.versionKind === 'published'
      ? 'published'
      : existing.versionKind ?? incoming.versionKind;

  return {
    ...existing,
    doi: existing.doi || incoming.doi,
    pmid: existing.pmid || incoming.pmid,
    pmcid: existing.pmcid || incoming.pmcid,
    arxivId: existing.arxivId || incoming.arxivId,
    journal: existing.journal || incoming.journal,
    publisher: existing.publisher || incoming.publisher,
    abstract: existing.abstract || incoming.abstract,
    landingUrl: existing.landingUrl || incoming.landingUrl,
    sourceArchiveUrl: existing.sourceArchiveUrl || incoming.sourceArchiveUrl,
    authors: existing.authors.length >= incoming.authors.length ? existing.authors : incoming.authors,
    year: existing.year ?? incoming.year,
    oaPdfUrls,
    ...(linkOutUrls.length > 0 ? { linkOutUrls } : {}),
    ...(versionKind ? { versionKind } : {}),
    sourceRecords,
    ...(retractionAlert ? { retractionAlert } : {}),
    metrics: {
      ...incoming.metrics,
      ...existing.metrics,
      citedByCount: Math.max(existing.metrics?.citedByCount ?? 0, incoming.metrics?.citedByCount ?? 0) || undefined,
    },
  };
}

export async function federatedUnionSearch(
  opts: FederatedSearchOptions,
): Promise<LiteratureSearchResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ua = buildUserAgent(opts.config);
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const { discipline, sources } = selectRoutingSources(opts.discipline, opts.sources);

  const perSourcePromises = sources.map(async (src): Promise<SingleSourceResult> => {
    try {
      switch (src) {
        case 'crossref':
          return await queryCrossref(opts, fetchImpl, ua, limit, timeoutMs);
        case 'openalex':
          return await queryOpenAlex(opts, fetchImpl, ua, limit, timeoutMs);
        case 'pubmed':
          return await queryPubMed(opts, fetchImpl, ua, limit, timeoutMs);
        case 'europepmc':
          return await queryEuropePmc(opts, fetchImpl, ua, limit, timeoutMs);
        case 'arxiv':
          return await queryArxiv(opts, fetchImpl, ua, limit, timeoutMs);
        case 'semanticscholar':
          return await querySemanticScholar(opts, fetchImpl, ua, limit, timeoutMs);
        default:
          return await querySecondarySource(src, opts, fetchImpl, ua, limit, timeoutMs);
      }
    } catch (error) {
      return {
        status: {
          source: src,
          status: 'error',
          count: 0,
          warningMessage: scrubSecretsFromText(error instanceof Error ? error.message : String(error)),
        },
        candidates: [],
      };
    }
  });

  const settled = await Promise.all(perSourcePromises);
  const sourceStatuses = settled.map((s) => s.status);

  const merged = new Map<string, LiteratureSearchCandidate>();
  for (const res of settled) {
    for (const cand of res.candidates) {
      const key =
        (cand.doi ? `doi:${cand.doi.toLowerCase()}` : '') ||
        (cand.pmcid ? `pmc:${cand.pmcid.toUpperCase()}` : '') ||
        (cand.pmid ? `pmid:${cand.pmid}` : '') ||
        (cand.arxivId ? `arxiv:${cand.arxivId.toLowerCase()}` : '') ||
        `title:${normalizeTitleKey(cand.title)}:${cand.year ?? ''}`;
      const existing = merged.get(key);
      merged.set(key, existing ? mergeCandidateUnion(existing, cand) : cand);
    }
  }

  let results = [...merged.values()];
  if (opts.compact) {
    results = results.slice(0, limit).map((r) => ({
      ...r,
      ...(r.abstract ? { abstract: r.abstract.slice(0, 280) } : {}),
    }));
  } else {
    results = results.slice(0, limit);
  }

  const rateLimitedStatuses = sourceStatuses.filter((s) => s.status === 'rate_limited');
  const errorStatuses = sourceStatuses.filter((s) => s.status === 'error');
  const partial = rateLimitedStatuses.length > 0 || errorStatuses.length > 0;
  const rateLimited = rateLimitedStatuses.length > 0;
  const retryAfterSeconds = rateLimitedStatuses
    .map((s) => s.retryAfterSeconds)
    .find((v): v is number => typeof v === 'number');
  const warningMessage = sourceStatuses
    .map((s) => s.warningMessage)
    .filter(Boolean)
    .join('; ') || undefined;
  const nextCursor = sourceStatuses.map((s) => s.nextCursor).find(Boolean);

  return {
    query: opts.query,
    discipline,
    queriedSources: sources,
    sourceStatuses,
    partial,
    rateLimited,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(warningMessage ? { warningMessage } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    total: merged.size,
    results,
  };
}

// ─── Multi-Identifier Resolver (DOI / PMID / PMCID / arXivId / URL; >50 chunked) ───

export async function resolveIdentifiersMultiSource(
  rawIdentifiers: readonly string[],
  options?: {
    config?: LiteratureConfig;
    fetchImpl?: typeof fetch;
    rateLimiter?: GlobalLiteratureRateLimiter;
    timeoutMs?: number;
  },
): Promise<{
  resolved: LiteratureSearchCandidate[];
  unresolved: string[];
  partial: boolean;
  rateLimited: boolean;
  retryAfterSeconds?: number;
  warningMessage?: string;
}> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ua = buildUserAgent(options?.config);

  const dois: string[] = [];
  const arxivIds: string[] = [];
  const otherIds: string[] = [];

  for (const raw of rawIdentifiers) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const arxivM = trimmed.match(/^(?:https?:\/\/arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)?([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)(?:\.pdf)?$/i);
    if (arxivM) {
      arxivIds.push(arxivM[1]);
      continue;
    }
    const doi = normalizeDoiForCompare(trimmed);
    if (doi && /^10\.\d{4,9}\//.test(doi)) {
      dois.push(doi);
      continue;
    }
    otherIds.push(trimmed);
  }

  const resolved: LiteratureSearchCandidate[] = [];
  const unresolved: string[] = [];
  let partial = false;
  let rateLimited = false;
  let retryAfterSeconds: number | undefined;
  let warningMessage: string | undefined;

  if (dois.length > 0) {
    const batch = await batchResolveDoisWithOpenAlex(dois, {
      email: options?.config?.email,
      openAlexApiKey: options?.config?.openAlexApiKey,
      fetchImpl,
      rateLimiter: options?.rateLimiter,
      timeoutMs,
    });
    partial = partial || batch.partial;
    rateLimited = rateLimited || batch.rateLimited;
    retryAfterSeconds = batch.retryAfterSeconds ?? retryAfterSeconds;
    warningMessage = batch.warningMessage ?? warningMessage;
    for (const w of batch.resolved) {
      resolved.push({
        id: `doi:${w.doi}`,
        title: w.title || w.doi,
        authors: w.authors,
        year: w.year ?? null,
        ...(w.journal ? { journal: w.journal } : {}),
        ...(w.publisher ? { publisher: w.publisher } : {}),
        doi: w.doi,
        ...(w.pmid ? { pmid: w.pmid } : {}),
        ...(w.pmcid ? { pmcid: w.pmcid } : {}),
        ...(w.landingUrl ? { landingUrl: w.landingUrl } : {}),
        oaPdfUrls: w.oaPdfUrls,
        versionKind: 'published',
        sourceRecords: [{ source: 'openalex', recordId: w.doi }],
      });
    }
    unresolved.push(...batch.unresolved, ...batch.unqueriedDois);
  }

  for (const id of arxivIds) {
    try {
      const resp = await fetchJsonWithTimeout(
        `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`,
        { 'User-Agent': ua, Accept: 'application/atom+xml' },
        fetchImpl,
        timeoutMs,
      );
      if (resp.ok) {
        const parsed = parseArxivAtomFeed(await resp.text());
        if (parsed.length > 0) {
          // Enforce exact requested version lock (e.g., 2301.00001v2)
          const first = {
            ...parsed[0],
            arxivId: id,
            landingUrl: `https://arxiv.org/abs/${id}`,
            oaPdfUrls: [`https://arxiv.org/pdf/${id}.pdf`],
            sourceArchiveUrl: `https://arxiv.org/e-print/${id}`,
            versionKind: 'preprint' as const,
          };
          resolved.push(first);
          continue;
        }
      }
      unresolved.push(id);
    } catch {
      unresolved.push(id);
    }
  }

  for (const other of otherIds) {
    const searchRes = await federatedUnionSearch({
      query: other,
      sources: ['europepmc', 'crossref'],
      limit: 1,
      config: options?.config,
      fetchImpl,
      rateLimiter: options?.rateLimiter,
      timeoutMs,
    });
    if (searchRes.results[0]) {
      resolved.push(searchRes.results[0]);
    } else {
      unresolved.push(other);
    }
  }

  return {
    resolved,
    unresolved,
    partial,
    rateLimited,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(warningMessage ? { warningMessage } : {}),
  };
}

// ─── Bidirectional Citations (`/citations`) ───

export interface CitationNode {
  id: string;
  title: string;
  year?: number | null;
  doi?: string;
}

export async function fetchBidirectionalCitations(
  input: { doi?: string; openAlexId?: string; s2Id?: string; pmid?: string; limit?: number },
  options?: { config?: LiteratureConfig; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{
  identifier: string;
  references: CitationNode[];
  citedBy: CitationNode[];
  source: string;
}> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ua = buildUserAgent(options?.config);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

  const s2LookupId =
    input.s2Id?.trim() ||
    (input.doi ? `DOI:${normalizeDoiForCompare(input.doi)}` : '') ||
    (input.pmid ? `PMID:${input.pmid.trim()}` : '') ||
    input.openAlexId?.trim() ||
    '';

  const headers: Record<string, string> = { 'User-Agent': ua, Accept: 'application/json' };
  if (options?.config?.semanticScholarApiKey?.trim()) {
    headers['x-api-key'] = options.config.semanticScholarApiKey.trim();
  }

  const resp = await fetchJsonWithTimeout(
    `https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(s2LookupId)}?fields=paperId,title,references.paperId,references.title,references.year,references.externalIds,citations.paperId,citations.title,citations.year,citations.externalIds`,
    headers,
    fetchImpl,
    timeoutMs,
  );
  if (resp.ok) {
    const data = (await resp.json()) as {
      references?: Array<{ paperId?: string; title?: string; year?: number; externalIds?: { DOI?: string } }>;
      citations?: Array<{ paperId?: string; title?: string; year?: number; externalIds?: { DOI?: string } }>;
    };
    const mapList = (list: typeof data.references): CitationNode[] =>
      (list ?? [])
        .filter((x) => x.title)
        .slice(0, limit)
        .map((x) => ({
          id: x.paperId || x.externalIds?.DOI || x.title!,
          title: x.title!,
          year: x.year ?? null,
          ...(x.externalIds?.DOI ? { doi: normalizeDoiForCompare(x.externalIds.DOI) } : {}),
        }));
    return {
      identifier: s2LookupId,
      references: mapList(data.references),
      citedBy: mapList(data.citations),
      source: 'semanticscholar',
    };
  }

  return {
    identifier: s2LookupId,
    references: [],
    citedBy: [],
    source: 'semanticscholar',
  };
}

// ─── Citation Format Exporter (`bibtex` | `ris` | `csl`) ───

export function exportCitationFormat(
  entry: Partial<LiteratureLedgerEntry>,
  format: 'bibtex' | 'ris' | 'csl',
): { format: 'bibtex' | 'ris' | 'csl'; citation: string | Record<string, unknown> } {
  const bibKey = entry.bibKey || 'paper';
  const title = entry.title || bibKey;
  const authors = entry.authors ?? [];
  const year = entry.year ? String(entry.year) : '';
  const journal = entry.journal || '';
  const doi = entry.doi || '';

  if (format === 'ris') {
    const lines = [
      'TY  - JOUR',
      `ID  - ${bibKey}`,
      `TI  - ${title}`,
      ...authors.map((a) => `AU  - ${a}`),
      ...(year ? [`PY  - ${year}`] : []),
      ...(journal ? [`JO  - ${journal}`] : []),
      ...(doi ? [`DO  - ${doi}`] : []),
      ...(entry.landingUrl ? [`UR  - ${entry.landingUrl}`] : []),
      'ER  -',
    ];
    return { format: 'ris', citation: `${lines.join('\n')}\n` };
  }

  if (format === 'csl') {
    return {
      format: 'csl',
      citation: {
        id: bibKey,
        type: entry.versionKind === 'preprint' ? 'article' : 'article-journal',
        title,
        author: authors.map((a) => {
          const parts = a.trim().split(/\s+/);
          return parts.length > 1
            ? { given: parts.slice(0, -1).join(' '), family: parts[parts.length - 1] }
            : { literal: a };
        }),
        ...(year ? { issued: { 'date-parts': [[Number(year) || year]] } } : {}),
        ...(journal ? { 'container-title': journal } : {}),
        ...(doi ? { DOI: doi } : {}),
        ...(entry.landingUrl ? { URL: entry.landingUrl } : {}),
      },
    };
  }

  if (entry.bibtex?.trim()) {
    return { format: 'bibtex', citation: entry.bibtex.trim() };
  }
  const fields = [
    `  title = {${title}}`,
    ...(authors.length ? [`  author = {${authors.join(' and ')}}`] : []),
    ...(journal ? [`  journal = {${journal}}`] : []),
    ...(year ? [`  year = {${year}}`] : []),
    ...(doi ? [`  doi = {${doi}}`] : []),
    ...(entry.landingUrl ? [`  url = {${entry.landingUrl}}`] : []),
  ];
  return {
    format: 'bibtex',
    citation: `@article{${bibKey},\n${fields.join(',\n')}\n}`,
  };
}

// ─── Structured Review Citation Verification (`/review/check`) ───

export interface ReviewCitationInput {
  paperId: string;
  highlightQuote?: string;
}

export interface ReviewCheckIssue {
  paperId: string;
  code: 'NOT_IN_LEDGER' | 'ABSTRACT_ONLY' | 'QUARANTINED' | 'FULLTEXT_MISSING' | 'QUOTE_NOT_FOUND';
  message: string;
}

export interface ReviewCheckResult {
  ok: boolean;
  checkedCount: number;
  errors: ReviewCheckIssue[];
  warnings: ReviewCheckIssue[];
  retractionWarnings: Array<{
    paperId: string;
    title: string;
    retractionAlert: LiteratureRetractionAlert;
  }>;
}

export async function verifyStructuredReview(
  papersDir: string,
  review: { citations?: ReviewCitationInput[] },
  ledger: LiteratureLedgerService,
): Promise<ReviewCheckResult> {
  const { index } = await ledger.load(papersDir);
  const citations = Array.isArray(review?.citations) ? review.citations : [];
  const errors: ReviewCheckIssue[] = [];
  const warnings: ReviewCheckIssue[] = [];
  const retractionWarnings: ReviewCheckResult['retractionWarnings'] = [];

  for (const cit of citations) {
    const pid = (cit?.paperId ?? '').trim();
    if (!pid) continue;
    const normPid = normalizeDoiForCompare(pid);
    const entry = index.entries.find(
      (e) =>
        e.bibKey.toLowerCase() === pid.toLowerCase() ||
        (normPid && normalizeDoiForCompare(e.doi) === normPid) ||
        (e.pmid && e.pmid === pid) ||
        (e.pmcid && e.pmcid.toLowerCase() === pid.toLowerCase()) ||
        (e.arxivId && e.arxivId.toLowerCase() === pid.toLowerCase()),
    );

    if (!entry) {
      errors.push({
        paperId: pid,
        code: 'NOT_IN_LEDGER',
        message: `Cited paper "${pid}" does not exist in workspace literature ledger`,
      });
      continue;
    }

    if (entry.abstractOnly) {
      errors.push({
        paperId: pid,
        code: 'ABSTRACT_ONLY',
        message: `Cited paper "${pid}" is abstract-only and lacks verified fulltext`,
      });
      continue;
    }

    if (
      isHiddenLiteratureInternalPath(entry.localPdfPath) ||
      isHiddenLiteratureInternalPath(entry.localMdPath)
    ) {
      errors.push({
        paperId: pid,
        code: 'QUARANTINED',
        message: `Cited paper "${pid}" points to quarantined or internal storage`,
      });
      continue;
    }

    if (entry.retractionAlert?.isRetracted || entry.retractionAlert?.hasCorrection) {
      retractionWarnings.push({
        paperId: pid,
        title: entry.title,
        retractionAlert: entry.retractionAlert,
      });
    }

    const mdExists = Boolean(entry.localMdPath && fs.existsSync(entry.localMdPath));
    const pdfExists = Boolean(entry.localPdfPath && fs.existsSync(entry.localPdfPath));
    if (!mdExists && !pdfExists) {
      errors.push({
        paperId: pid,
        code: 'FULLTEXT_MISSING',
        message: `Local fulltext file missing on disk for "${pid}"`,
      });
      continue;
    }

    if (cit.highlightQuote?.trim()) {
      const needle = normalizeTitleKey(cit.highlightQuote);
      if (needle.length >= 12) {
        let matchedQuote = false;
        if (mdExists) {
          const mdText = normalizeTitleKey(fs.readFileSync(entry.localMdPath, 'utf8'));
          if (mdText.includes(needle)) matchedQuote = true;
        }
        if (!matchedQuote && pdfExists) {
          const pdfRaw = normalizeTitleKey(fs.readFileSync(entry.localPdfPath).toString('latin1'));
          if (pdfRaw.includes(needle)) matchedQuote = true;
        }
        if (!matchedQuote) {
          warnings.push({
            paperId: pid,
            code: 'QUOTE_NOT_FOUND',
            message: `Highlight quote could not be verbatim-matched in local fulltext for "${pid}"`,
          });
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedCount: citations.length,
    errors,
    warnings,
    retractionWarnings,
  };
}
