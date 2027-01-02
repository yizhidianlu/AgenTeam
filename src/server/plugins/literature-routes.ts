/**
 * Unified HTTP route handler for `/api/plugins/literature/*` in the Global Sidecar
 * (ISS-042 Wave 1 + ISS-048 Stage A #137-A):
 *
 * - Global Sidecar exclusivity: when `isGlobalExecutor === false` (production
 *   Session Sidecar), strictly validates Origin + anti-loop header and performs
 *   stateless loopback HTTP forwarding to the Global Sidecar without touching
 *   local SQLite, config files, queues, or `playwright-core`. Fails closed with
 *   `503 GLOBAL_SIDECAR_UNAVAILABLE` if Global Sidecar cannot be reached.
 * - Every endpoint enforces `guardLiteratureRequestOrigin` and NEVER returns
 *   plaintext API secrets.
 */

import { managementApi } from '../utils/management-api-client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveLiteratureSourcesPlan,
  type LiteratureLedgerEntry,
} from '../../shared/literatureV2';
import { isLiteratureDiscipline } from '../../shared/literatureConfig';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import {
  listLiteratureAdapterPlatforms,
  resolveLiteratureAdapter,
} from './literature-adapters';
import {
  getGlobalLiteratureBrowserManager,
  validateExternalBrowserUrlAsync,
  type LiteratureBrowserEngineManager,
} from './literature-browser';
import {
  resolveInstitutionAccessPlan,
  type ResolveInstitutionAccessInput,
} from './literature-institution';
import {
  exportCitationFormat,
  federatedUnionSearch,
  fetchBidirectionalCitations,
  resolveIdentifiersMultiSource,
  verifyStructuredReview,
} from './literature-search';
import {
  prepareLedgerEntriesForKb,
  probeZoteroStatus,
  queryZoteroLocalItems,
  saveLedgerEntriesToZotero,
} from './literature-zotero';
import {
  resolveStableSchoolEntityId,
  collectLiteratureSecrets,
  ensureLiteratureSecretsHydrated,
  readLiteratureConfigAsync,
  readLiteratureConfigInternal,
  testLiteratureConnectivity,
  writeLiteratureConfigAsync,
  type LiteratureSecretVaultAdapter,
} from './literature-config';
import {
  batchResolveDoisWithOpenAlex,
  createProductionLiteratureItemExecutor,
} from './literature-executor';
import {
  getGlobalLiteratureLedger,
  resolvePapersDir,
  type LiteratureLedgerService,
} from './literature-ledger';
import {
  executeLiteratureProxyRequest,
  getAllowedLiteratureProxyDomains,
  type LiteratureProxyRequest,
} from './literature-proxy';
import {
  getGlobalLiteratureJobQueue,
  LiteratureJobQueueService,
  resolveJobScope, LiteratureInputError,
  type CreateLiteratureJobInput,
} from './literature-queue';
import {
  getGlobalLiteratureRateLimiter,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import {
  guardLiteratureRequestOrigin,
  scrubSecretsFromText,
} from './literature-security';
import { archivePaperSupplement } from './literature-supplements';
import { verifyPdfContent, type ExpectedPaperIdentity } from './literature-verifier';

const FORWARD_LOOP_HEADER = 'x-agenteam-literature-forwarded';
const MAX_FORWARD_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB cap
const FORWARD_TIMEOUT_MS = 30_000;

export async function openLiteratureExternal(
  url: string,
  launch = async (file: string, args: string[]) => {
    const { execFile } = await import('node:child_process');
    await new Promise<void>((resolve, reject) => {
      execFile(file, args, { shell: false, windowsHide: true }, error => error ? reject(error) : resolve());
    });
  },
): Promise<void> {
  if (process.platform === 'win32') {
    await launch(join(process.env.SystemRoot || 'C:/Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]);
  } else {
    await launch(process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open', [url]);
  }
}

export interface LiteratureRouteDeps {
  broadcast?: (event: string, data: unknown) => void;
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  jobQueue?: LiteratureJobQueueService;
  browserManager?: LiteratureBrowserEngineManager;
  secretVault?: LiteratureSecretVaultAdapter;
  fetchImpl?: typeof fetch;
  /**
   * True when running in the Global Sidecar (or `--dev-union` / unit tests).
   * False in production Session Sidecar: triggers stateless loopback forwarding
   * to the Global Sidecar without initializing any local state.
   */
  isGlobalExecutor?: boolean;
  /** Optional explicit Global Sidecar base URL override (primarily for tests). */
  globalSidecarUrl?: string;
  /** Optional external browser opener hook for Cloudflare fallback. */
  openExternalImpl?: (url: string) => Promise<void> | void;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function safeErrorMessage(error: unknown, userDir?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const secrets = collectLiteratureSecrets(readLiteratureConfigInternal(userDir).config);
    return scrubSecretsFromText(raw, secrets);
  } catch {
    return scrubSecretsFromText(raw);
  }
}

async function resolveGlobalSidecarBaseUrl(
  url: URL,
  deps: LiteratureRouteDeps,
  failed?: string,
): Promise<string | null> {
  function candidate(raw?: string): string | null {
    const match = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/i.exec(raw?.trim() ?? '');
    if (!match) return null;
    const port = Number(match[2]);
    if (!port || port > 65535 || port === Number(url.port || 80) ||
        port === Number(process.env.AGENTEAM_PORT) ||
        (failed && port === Number(new URL(failed).port || 80))) return null;
    return 'http://' + match[1].toLowerCase() + ':' + port;
  }

  const explicit = candidate(deps.globalSidecarUrl);
  if (explicit) return explicit;
  try {
    const port = readFileSync(join(deps.userDir ?? getAgenTeamUserDir(), 'sidecar.port'), 'utf8').trim();
    const fromFile = candidate('http://127.0.0.1:' + port);
    if (fromFile) return fromFile;
  } catch {
    // The host may still be publishing the new port.
  }
  const live = await managementApi('/api/internal/literature/global-sidecar', 'GET', undefined, { timeoutMs: 2000 });
  const origin = live.ok && typeof live.origin === 'string' ? candidate(live.origin) : null;
  return origin ?? candidate(process.env.AGENTEAM_GLOBAL_SIDECAR_URL);
}

function connectionRefused(error: unknown): boolean {
  const failure = error as { code?: string; cause?: { code?: string } } | null;
  return (failure?.cause?.code ?? failure?.code) === 'ECONNREFUSED';
}

async function forwardToGlobalSidecar(
  request: Request,
  url: URL,
  deps: LiteratureRouteDeps,
): Promise<Response> {
  if (request.headers.get(FORWARD_LOOP_HEADER)) {
    return json(
      {
        success: false,
        code: 'FORWARD_LOOP_DETECTED',
        error: 'Literature request forwarding loop detected',
      },
      508,
    );
  }

  const globalOrigin = await resolveGlobalSidecarBaseUrl(url, deps);
  if (!globalOrigin) {
    return json(
      {
        success: false,
        code: 'GLOBAL_SIDECAR_UNAVAILABLE',
        error: 'Global Sidecar port is unavailable for Literature forwarding',
      },
      503,
    );
  }

  const forwardHeaders = new Headers();
  for (const headerName of ['content-type', 'accept', 'origin']) {
    const val = request.headers.get(headerName);
    if (val) forwardHeaders.set(headerName, val);
  }
  forwardHeaders.set(FORWARD_LOOP_HEADER, '1');

  const method = request.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const fetchImpl = deps.fetchImpl ?? fetch;

  try {
    const contentLengthRaw = request.headers.get('content-length');
    if (contentLengthRaw) {
      const declared = Number(contentLengthRaw);
      if (Number.isFinite(declared) && declared > MAX_FORWARD_BODY_BYTES) {
        return json(
          {
            success: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: 'Literature forwarded request body exceeds 32 MiB limit',
          },
          413,
        );
      }
    }

    const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;
    if (bodyBuffer && bodyBuffer.byteLength > MAX_FORWARD_BODY_BYTES) {
      return json(
        {
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Literature forwarded request body exceeds 32 MiB limit',
        },
        413,
      );
    }

    const send = (origin: string) => fetchImpl(origin + url.pathname + url.search, {
      redirect: 'manual',
      method,
      headers: forwardHeaders,
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      ...(hasBody && bodyBuffer ? { body: bodyBuffer } : {}),
    });
    let upstream: Response;
    try {
      upstream = await send(globalOrigin);
    } catch (error) {
      if (hasBody && !connectionRefused(error)) throw error;
      const refreshed = await resolveGlobalSidecarBaseUrl(url, deps, globalOrigin);
      if (!refreshed) throw error;
      upstream = await send(refreshed);
    }
    const respBytes = await upstream.arrayBuffer();
    const outHeaders = new Headers();
    const ct = upstream.headers.get('content-type');
    if (ct) outHeaders.set('Content-Type', ct);
    return new Response([204, 205, 304].includes(upstream.status) ? null : respBytes, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return json(
      {
        success: false,
        code: 'GLOBAL_SIDECAR_UNAVAILABLE',
        error: `Failed to forward Literature request to Global Sidecar: ${scrubSecretsFromText(msg)}`,
      },
      503,
    );
  }
}

interface ScopedQueueCacheEntry {
  browserManager?: LiteratureBrowserEngineManager;
  queue: LiteratureJobQueueService;
  ledger: LiteratureLedgerService;
  rateLimiter: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
}

const scopedJobQueues = new Map<string, ScopedQueueCacheEntry>();

function resolveRouteJobQueue(
  deps: LiteratureRouteDeps,
  ledger: LiteratureLedgerService,
  rateLimiter: GlobalLiteratureRateLimiter,
): LiteratureJobQueueService {
  const onBroadcast = deps.broadcast
    ? (event: 'literature:job-updated', payload: unknown) => deps.broadcast?.(event, payload)
    : undefined;

  if (deps.jobQueue) {
    deps.jobQueue.setOnBroadcast(onBroadcast);
    return deps.jobQueue;
  }

  const hasScopedOverride = Boolean(
    deps.userDir || deps.fetchImpl || deps.ledger || deps.rateLimiter || deps.browserManager,
  );
  if (hasScopedOverride) {
    const cacheKey = deps.userDir ?? '__default_scoped__';
    let cached = scopedJobQueues.get(cacheKey);
    if (
      !cached ||
      cached.ledger !== ledger ||
      cached.rateLimiter !== rateLimiter ||
      cached.browserManager !== deps.browserManager ||
      cached.fetchImpl !== deps.fetchImpl
    ) {
      const executor = createProductionLiteratureItemExecutor({
        userDir: deps.userDir,
        browserManager: deps.browserManager,
        ledger,
        rateLimiter,
        fetchImpl: deps.fetchImpl,
      });
      const queue = new LiteratureJobQueueService({
        userDir: deps.userDir,
        browserManager: deps.browserManager,
        ledger,
        rateLimiter,
        executor,
        onBroadcast,
      });
      cached = { queue, ledger, rateLimiter, fetchImpl: deps.fetchImpl, browserManager: deps.browserManager };
      scopedJobQueues.set(cacheKey, cached);
    } else {
      cached.queue.setOnBroadcast(onBroadcast);
    }
    return cached.queue;
  }

  return getGlobalLiteratureJobQueue({ onBroadcast });
}

export async function handleLiteratureRoutes(
  request: Request,
  url: URL,
  deps: LiteratureRouteDeps = {},
): Promise<Response | null> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/plugins/literature')) {
    return null;
  }

  const originBlocked = guardLiteratureRequestOrigin(request);
  if (originBlocked) {
    return originBlocked;
  }

  // Session Sidecar (isGlobalExecutor === false): stateless loopback forwarding only!
  if (deps.isGlobalExecutor === false) {
    return forwardToGlobalSidecar(request, url, deps);
  }

  const userDir = deps.userDir;
  if (!deps.secretVault) {
    await ensureLiteratureSecretsHydrated(userDir);
  }
  const ledger = deps.ledger ?? getGlobalLiteratureLedger();
  const rateLimiter = deps.rateLimiter ?? getGlobalLiteratureRateLimiter();
  const getJobQueue = () => resolveRouteJobQueue(deps, ledger, rateLimiter);

  // GET /api/plugins/literature/config — redacted view only (never returns plaintext secrets!)
  if (pathname === '/api/plugins/literature/config' && request.method === 'GET') {
    try {
      const state = await readLiteratureConfigAsync(userDir, {
        secretVault: deps.secretVault,
      });
      return json({ success: true, ...state });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      console.error('[api/plugins/literature/config] GET error:', message);
      return json({ success: false, error: message }, 500);
    }
  }

  // PUT /api/plugins/literature/config — atomic persist (zero plaintext secrets on disk)
  if (pathname === '/api/plugins/literature/config' && request.method === 'PUT') {
    try {
      const body = (await request.json()) as unknown;
      const state = await writeLiteratureConfigAsync(body, userDir, {
        preserveOmittedSecrets: true,
        secretVault: deps.secretVault,
      });
      deps.broadcast?.('plugins:changed', { reason: 'literature-config', pluginId: 'literature' });
      return json({ success: true, ...state });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      const isKeychainErr = message.includes('KEYCHAIN_UNAVAILABLE');
      console.error('[api/plugins/literature/config] PUT error:', message);
      return json(
        {
          success: false,
          ...(isKeychainErr ? { code: 'KEYCHAIN_UNAVAILABLE' } : {}),
          error: message,
        },
        isKeychainErr ? 503 : 500,
      );
    }
  }

  // POST /api/plugins/literature/test — strict 2xx probe (no fake email)
  if (pathname === '/api/plugins/literature/test' && request.method === 'POST') {
    try {
      const body = (await request.json().catch(() => ({}))) as { config?: unknown };
      const result = await testLiteratureConnectivity(body.config, {
        userDir,
        fetchImpl: deps.fetchImpl,
        mergeStoredSecrets: true,
      });
      return json({ success: true, ...result });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      console.error('[api/plugins/literature/test] POST error:', message);
      return json({ success: false, error: message }, 500);
    }
  }

  // GET / POST /api/plugins/literature/search — federated union search across 14 compliant sources
  if (
    pathname === '/api/plugins/literature/search' &&
    (request.method === 'GET' || request.method === 'POST')
  ) {
    try {
      const body =
        request.method === 'POST'
          ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
          : {};
      const query = String(body.query ?? url.searchParams.get('query') ?? url.searchParams.get('q') ?? '').trim();
      if (!query) {
        return json({ success: false, error: 'query is required' }, 400);
      }
      const rawSources = body.sources ?? url.searchParams.get('sources');
      const sources = Array.isArray(rawSources)
        ? rawSources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : typeof rawSources === 'string' && rawSources.trim()
          ? rawSources.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const result = await federatedUnionSearch({
        query,
        discipline: typeof body.discipline === 'string'
          ? body.discipline
          : url.searchParams.get('discipline') ?? internal.defaultDiscipline,
        sources,
        limit: Number(body.limit ?? url.searchParams.get('limit') ?? 10) || 10,
        cursor: typeof body.cursor === 'string' ? body.cursor : url.searchParams.get('cursor') ?? undefined,
        page: Number(body.page ?? url.searchParams.get('page') ?? 0) || undefined,
        mesh: typeof body.mesh === 'string' ? body.mesh : url.searchParams.get('mesh') ?? undefined,
        studyType: typeof body.studyType === 'string' ? body.studyType : url.searchParams.get('studyType') ?? undefined,
        yearFrom: Number(body.yearFrom ?? url.searchParams.get('yearFrom') ?? 0) || undefined,
        yearTo: Number(body.yearTo ?? url.searchParams.get('yearTo') ?? 0) || undefined,
        compact: body.compact === true || url.searchParams.get('compact') === 'true',
        config: internal,
        fetchImpl: deps.fetchImpl,
        rateLimiter,
      });
      return json({ success: true, ...result });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/resolve — multi-identifier resolver (DOI/PMID/PMCID/arXivId/URL, >50 chunked)
  if (pathname === '/api/plugins/literature/resolve' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { identifiers?: unknown; ids?: unknown };
      const rawList = Array.isArray(body?.identifiers)
        ? body.identifiers
        : Array.isArray(body?.ids)
          ? body.ids
          : [];
      const identifiers = rawList.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (identifiers.length === 0) {
        return json({ success: false, error: 'non-empty identifiers array is required' }, 400);
      }
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const result = await resolveIdentifiersMultiSource(identifiers, {
        config: internal,
        fetchImpl: deps.fetchImpl,
        rateLimiter,
      });
      return json({ success: true, ...result });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET / POST /api/plugins/literature/citations — bidirectional citation graph
  if (
    pathname === '/api/plugins/literature/citations' &&
    (request.method === 'GET' || request.method === 'POST')
  ) {
    try {
      const body =
        request.method === 'POST'
          ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
          : {};
      const doi = typeof body.doi === 'string' ? body.doi : url.searchParams.get('doi') ?? undefined;
      const openAlexId = typeof body.openAlexId === 'string' ? body.openAlexId : url.searchParams.get('openAlexId') ?? undefined;
      const s2Id = typeof body.s2Id === 'string' ? body.s2Id : url.searchParams.get('s2Id') ?? undefined;
      const pmid = typeof body.pmid === 'string' ? body.pmid : url.searchParams.get('pmid') ?? undefined;
      if (!doi && !openAlexId && !s2Id && !pmid) {
        return json({ success: false, error: 'one of doi, openAlexId, s2Id, or pmid is required' }, 400);
      }
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const result = await fetchBidirectionalCitations(
        {
          doi,
          openAlexId,
          s2Id,
          pmid,
          limit: Number(body.limit ?? url.searchParams.get('limit') ?? 20) || 20,
        },
        { config: internal, fetchImpl: deps.fetchImpl },
      );
      return json({ success: true, ...result });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/cite — BibTeX / RIS / CSL JSON export from ledger or online resolve
  if (pathname === '/api/plugins/literature/cite' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        identifier?: string;
        format?: 'bibtex' | 'ris' | 'csl';
      };
      const identifier = body?.identifier?.trim();
      if (!identifier) {
        return json({ success: false, error: 'identifier is required' }, 400);
      }
      const format: 'bibtex' | 'ris' | 'csl' =
        body.format === 'ris' || body.format === 'csl' ? body.format : 'bibtex';

      let entry: Partial<LiteratureLedgerEntry> | undefined;
      if (body.workspace?.trim()) {
        const papersDir = resolvePapersDir(body.workspace.trim());
        const loaded = await ledger.load(papersDir);
        const lower = identifier.toLowerCase();
        entry = loaded.index.entries.find(
          (e) =>
            e.bibKey.toLowerCase() === lower ||
            e.doi.toLowerCase() === lower ||
            e.pmid === identifier ||
            e.pmcid.toLowerCase() === lower ||
            e.arxivId.toLowerCase() === lower,
        );
      }
      if (!entry) {
        const internal = readLiteratureConfigInternal(userDir, {
          secretVault: deps.secretVault,
        }).config;
        const resolved = await resolveIdentifiersMultiSource([identifier], {
          config: internal,
          fetchImpl: deps.fetchImpl,
          rateLimiter,
        });
        const first = resolved.resolved[0];
        if (!first) {
          return json({ success: false, error: `Identifier not found: ${identifier}` }, 404);
        }
        entry = {
          bibKey: first.id.replace(/[^A-Za-z0-9_]/g, '_'),
          title: first.title,
          authors: first.authors,
          year: first.year,
          journal: first.journal,
          doi: first.doi,
          landingUrl: first.landingUrl,
          versionKind: first.versionKind,
        };
      }
      const exported = exportCitationFormat(entry, format);
      return json({ success: true, ...exported });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/review/check — structured review citation verification against ledger
  if (pathname === '/api/plugins/literature/review/check' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        papersDir?: string;
        review?: { citations?: Array<{ paperId: string; highlightQuote?: string }> };
      };
      const papersDir = body.papersDir?.trim()
        ? body.papersDir.trim()
        : body.workspace?.trim()
          ? resolvePapersDir(body.workspace.trim())
          : '';
      if (!papersDir || !body.review) {
        return json({ success: false, error: 'workspace/papersDir and review payload are required' }, 400);
      }
      const result = await verifyStructuredReview(papersDir, body.review, ledger);
      return json({ success: true, ...result });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/adapters — introspect 4-layer clean-room publisher adapters
  if (pathname === '/api/plugins/literature/adapters' && request.method === 'GET') {
    const rawUrl = url.searchParams.get('url') ?? undefined;
    const rawDoi = url.searchParams.get('doi') ?? undefined;
    const rawJournal = url.searchParams.get('journal') ?? undefined;
    const rawPublisher = url.searchParams.get('publisher') ?? undefined;
    const internal = readLiteratureConfigInternal(userDir, {
      secretVault: deps.secretVault,
    }).config;
    const platforms = listLiteratureAdapterPlatforms();
    if (rawUrl || rawDoi || rawJournal || rawPublisher) {
      const hasTdmKey = Boolean(
        internal.tdm?.elsevierApiKey ||
          internal.tdm?.wileyTdmToken ||
          internal.tdm?.springerApiKey ||
          internal.tdm?.ieeeApiKey,
      );
      const resolution = resolveLiteratureAdapter({
        url: rawUrl,
        doi: rawDoi,
        journal: rawJournal,
        publisher: rawPublisher,
        hasTdmKey,
        institutionConfig: internal.institution,
      });
      return json({ success: true, totalPlatforms: platforms.length, resolution });
    }
    return json({ success: true, totalPlatforms: platforms.length, platforms });
  }

  // POST /api/plugins/literature/institution/resolve-access — compliant institutional access plan
  if (
    pathname === '/api/plugins/literature/institution/resolve-access' &&
    request.method === 'POST'
  ) {
    try {
      const body = (await request.json()) as ResolveInstitutionAccessInput;
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const plan = resolveInstitutionAccessPlan(body ?? {}, internal);
      return json({ success: true, ...plan });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 400);
    }
  }

  // GET /api/plugins/literature/zotero/status — Zotero 7 local loopback status
  if (pathname === '/api/plugins/literature/zotero/status' && request.method === 'GET') {
    const status = await probeZoteroStatus({ fetchImpl: deps.fetchImpl });
    return json({ success: true, ...status });
  }

  // GET /api/plugins/literature/zotero/items — query local Zotero read-only API
  if (pathname === '/api/plugins/literature/zotero/items' && request.method === 'GET') {
    const q = url.searchParams.get('q') ?? undefined;
    const doi = url.searchParams.get('doi') ?? undefined;
    const limit = Number(url.searchParams.get('limit') ?? 20) || 20;
    const result = await queryZoteroLocalItems({ q, doi, limit }, { fetchImpl: deps.fetchImpl });
    return json({ success: true, ...result });
  }

  // POST /api/plugins/literature/zotero/save — push verified ledger entries via Zotero Connector
  if (pathname === '/api/plugins/literature/zotero/save' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        identifiers?: string[];
      };
      if (!body?.workspace?.trim()) {
        return json({ success: false, error: 'workspace is required' }, 400);
      }
      const papersDir = resolvePapersDir(body.workspace.trim());
      const loaded = await ledger.load(papersDir);
      const idSet = Array.isArray(body.identifiers) && body.identifiers.length > 0
        ? new Set(body.identifiers.map((s) => s.trim().toLowerCase()))
        : null;
      const entries = loaded.index.entries.filter((e) => {
        if (e.abstractOnly) return false;
        if (!idSet) return true;
        return idSet.has(e.bibKey.toLowerCase()) || (Boolean(e.doi) && idSet.has(e.doi.toLowerCase()));
      });
      const result = await saveLedgerEntriesToZotero(entries, { fetchImpl: deps.fetchImpl });
      return json({ success: result.ok, ...result }, result.ok ? 200 : result.status || 503);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/kb/prepare — prepare (and optionally ingest) verified papers for AgenTeam KB
  if (pathname === '/api/plugins/literature/kb/prepare' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        identifiers?: string[];
        execute?: boolean;
        sessionSidecarUrl?: string;
      };
      if (!body?.workspace?.trim()) {
        return json({ success: false, error: 'workspace is required' }, 400);
      }
      const papersDir = resolvePapersDir(body.workspace.trim());
      const loaded = await ledger.load(papersDir);
      const idSet = Array.isArray(body.identifiers) && body.identifiers.length > 0
        ? new Set(body.identifiers.map((s) => s.trim().toLowerCase()))
        : null;
      const entries = loaded.index.entries.filter((e) => {
        if (!idSet) return true;
        return idSet.has(e.bibKey.toLowerCase()) || (Boolean(e.doi) && idSet.has(e.doi.toLowerCase()));
      });
      const result = await prepareLedgerEntriesForKb(papersDir, entries, {
        execute: body.execute === true,
        sessionSidecarUrl: body.sessionSidecarUrl,
        ledger,
        fetchImpl: deps.fetchImpl,
      });
      return json({ success: true, ...result });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/resolve-batch — OpenAlex >50 DOI chunked resolver (zero truncation)
  if (pathname === '/api/plugins/literature/resolve-batch' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { dois?: unknown };
      if (!Array.isArray(body?.dois) || body.dois.length === 0) {
        return json({ success: false, error: 'non-empty dois array is required' }, 400);
      }
      const dois = body.dois.filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const result = await batchResolveDoisWithOpenAlex(dois, {
        email: internal.email,
        openAlexApiKey: internal.openAlexApiKey,
        fetchImpl: deps.fetchImpl,
        rateLimiter,
      });
      const status =
        result.rateLimited && result.resolved.length === 0 ? 429 : 200;
      return json({ success: !result.rateLimited || result.resolved.length > 0, ...result }, status);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/institution/session?schoolId=...
  if (pathname === '/api/plugins/literature/institution/session' && request.method === 'GET') {
    try {
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const schoolId = resolveStableSchoolEntityId(
        url.searchParams.get('schoolId')?.trim() ||
        internal.institution?.schoolId ||
        internal.institution?.schoolName,
      );
      const mgr = deps.browserManager ?? getGlobalLiteratureBrowserManager(userDir);
      const status = mgr.getSessionStatus(schoolId, internal.preferredBrowserEngine, internal.institution?.sessionPersistence);
      return json({ success: true, session: status });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/institution/session/clear
  if (
    pathname === '/api/plugins/literature/institution/session/clear' &&
    request.method === 'POST'
  ) {
    try {
      const body = (await request.json().catch(() => ({}))) as { schoolId?: string };
      const mgr = deps.browserManager ?? getGlobalLiteratureBrowserManager(userDir);
      const cleared = await mgr.clearInstitutionSession(body.schoolId);
      deps.broadcast?.('plugins:changed', {
        reason: 'literature-institution-session-cleared',
        pluginId: 'literature',
      });
      return json({ success: true, ...cleared });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  if (pathname === '/api/plugins/literature/institution/confirm-login' && request.method === 'POST') {
    try {
      const body = await request.json() as { schoolId?: string; batchSessionId?: string; workspaceRoot?: string; sessionId?: string; jobId?: string };
      const inst = readLiteratureConfigInternal(userDir, { secretVault: deps.secretVault }).config.institution;
      const schoolId = resolveStableSchoolEntityId(inst?.schoolId || inst?.schoolName);
      const persistence = inst?.sessionPersistence ?? 'shared';
      const manager = deps.browserManager ?? getGlobalLiteratureBrowserManager(userDir);
      if (resolveStableSchoolEntityId(body.schoolId) !== schoolId ||
          !await manager.confirmLogin(schoolId, persistence, body.batchSessionId)) {
        return json({ success: false, error: 'SESSION_NOT_READY' }, 409);
      }
      const jobId = body.jobId ?? body.batchSessionId;
      if (jobId && body.workspaceRoot) {
        await getJobQueue().notifyInstitutionLoginReady({
          schoolId, jobId, sessionId: body.sessionId, workspaceRoot: resolveJobScope(body.workspaceRoot).workspaceRoot,
        });
      }
      return json({ success: true });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 400);
    }
  }

  // POST /api/plugins/literature/institution/open-login — open visible persistent browser for school login (P2-7)
  if (
    pathname === '/api/plugins/literature/institution/open-login' &&
    request.method === 'POST'
  ) {
    try {
      const body = (await request.json().catch(() => ({}))) as {
        schoolId?: string;
        persistence?: 'shared' | 'ephemeral';
        batchSessionId?: string;
        loginUrl?: string;
      };
      const internal = readLiteratureConfigInternal(userDir, {
        secretVault: deps.secretVault,
      }).config;
      const schoolId = resolveStableSchoolEntityId(
        body.schoolId?.trim() ||
        internal.institution?.schoolId ||
        internal.institution?.schoolName,
      );
      const mgr = deps.browserManager ?? getGlobalLiteratureBrowserManager(userDir);
      const persistence = body.persistence ?? internal.institution?.sessionPersistence ?? 'shared';
      const batchSessionId = persistence === 'ephemeral' ? body.batchSessionId : undefined;
      const loginUrl = body.loginUrl;
      const validated = loginUrl ? await validateExternalBrowserUrlAsync(loginUrl) : undefined;
      const opened = await mgr.openVisibleContext({
        schoolId,
        preferredEngine: internal.preferredBrowserEngine,
        persistence,
        batchSessionId,
      });
      await mgr.openLoginPage(opened, validated);
      return json({
        success: true,
        schoolId,
        engine: opened.engine,
        batchSessionId,
        profileDir: opened.profileDir,
      });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      const unavailable = message.includes('BROWSER_KERNEL_UNAVAILABLE');
      return json(
        {
          success: false,
          ...(unavailable ? { code: 'BROWSER_KERNEL_UNAVAILABLE' } : {}),
          error: message,
        },
        unavailable ? 503 : 400,
      );
    }
  }

  // POST /api/plugins/literature/institution/open-external — Cloudflare fallback external browser URL validation (with DNS private IP guard)
  if (
    pathname === '/api/plugins/literature/institution/open-external' &&
    request.method === 'POST'
  ) {
    try {
      const body = (await request.json()) as { url?: string };
      if (!body?.url || typeof body.url !== 'string') {
        return json({ success: false, error: 'url is required' }, 400);
      }
      const validated = await validateExternalBrowserUrlAsync(body.url);
      if (deps.openExternalImpl) {
        await deps.openExternalImpl(validated.toString());
      }
      return json({
        success: true,
        url: validated.toString(),
        opened: Boolean(deps.openExternalImpl),
      });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 400);
    }
  }

  // POST /api/plugins/literature/supplements/archive — safe supplement archival
  if (pathname === '/api/plugins/literature/supplements/archive' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        papersDir?: string;
        paperStem?: string;
        fileName?: string;
        dataBase64?: string;
        mimeType?: string;
        sourceUrl?: string;
      };
      const papersDir = body.papersDir?.trim()
        ? body.papersDir.trim()
        : body.workspace?.trim()
          ? resolvePapersDir(body.workspace.trim())
          : '';
      if (!papersDir || !body.paperStem || !body.fileName || typeof body.dataBase64 !== 'string') {
        return json(
          { success: false, error: 'workspace/papersDir, paperStem, fileName, and dataBase64 are required' },
          400,
        );
      }
      const buf = Buffer.from(body.dataBase64, 'base64');
      const archived = archivePaperSupplement(papersDir, body.paperStem, body.fileName, buf, {
        mimeType: body.mimeType,
        sourceUrl: body.sourceUrl,
      });
      return json({ success: true, ...archived });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 400);
    }
  }

  // GET /api/plugins/literature/sources — effective default search sources & fulltext pipeline order
  if (pathname === '/api/plugins/literature/sources' && request.method === 'GET') {
    const internal = readLiteratureConfigInternal(userDir, {
      secretVault: deps.secretVault,
    }).config;
    const rawDiscipline = url.searchParams.get('discipline');
    const discipline = isLiteratureDiscipline(rawDiscipline) ? rawDiscipline : undefined;
    const plan = resolveLiteratureSourcesPlan(internal, discipline);
    return json({
      success: true,
      ...plan,
      allowedProxyDomains: getAllowedLiteratureProxyDomains(),
    });
  }

  // GET /api/plugins/literature/ledger?workspace=<dir>
  if (pathname === '/api/plugins/literature/ledger' && request.method === 'GET') {
    const workspace = url.searchParams.get('workspace')?.trim();
    if (!workspace) {
      return json({ success: false, error: 'workspace query parameter is required' }, 400);
    }
    try {
      const papersDir = resolvePapersDir(workspace);
      const loaded = await ledger.load(papersDir);
      return json({ success: true, ...loaded });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/ledger/upsert — single-writer serialized upsert
  if (pathname === '/api/plugins/literature/ledger/upsert' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        papersDir?: string;
        entry?: Partial<LiteratureLedgerEntry>;
      };
      const papersDir = body.papersDir?.trim()
        ? body.papersDir.trim()
        : body.workspace?.trim()
          ? resolvePapersDir(body.workspace.trim())
          : '';
      if (!papersDir || !body.entry || typeof body.entry !== 'object') {
        return json({ success: false, error: 'workspace/papersDir and entry are required' }, 400);
      }
      const saved = await ledger.upsertEntry(papersDir, body.entry);
      return json({ success: true, ...saved });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/ledger/verify-pdf — tri-state PDF content consistency check
  if (pathname === '/api/plugins/literature/ledger/verify-pdf' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        pdfBase64?: string;
        expected?: ExpectedPaperIdentity;
        extractedText?: string;
        pageCount?: number;
        contentType?: string;
        contentRange?: string;
        status?: number;
        quarantineDir?: string;
        quarantineFileName?: string;
      };
      if (!body.pdfBase64 || typeof body.pdfBase64 !== 'string') {
        return json({ success: false, error: 'pdfBase64 is required' }, 400);
      }
      const buffer = Buffer.from(body.pdfBase64, 'base64');
      const verdict = verifyPdfContent(buffer, body.expected ?? {}, {
        extractedText: body.extractedText,
        pageCount: body.pageCount,
        contentType: body.contentType,
        contentRange: body.contentRange,
        status: body.status,
        quarantineDir: body.quarantineDir,
        quarantineFileName: body.quarantineFileName,
      });
      return json({ success: true, verdict });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/rate-limit — global cross-session publisher limiter snapshot
  if (pathname === '/api/plugins/literature/rate-limit' && request.method === 'GET') {
    const publisher = url.searchParams.get('publisher')?.trim();
    if (publisher) {
      return json({ success: true, state: rateLimiter.getPublisherState(publisher) });
    }
    return json({ success: true, publishers: rateLimiter.getSnapshot() });
  }

  // POST /api/plugins/literature/rate-limit/acquire
  if (pathname === '/api/plugins/literature/rate-limit/acquire' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { publisher?: string };
      if (!body.publisher?.trim()) {
        return json({ success: false, error: 'publisher is required' }, 400);
      }
      const slot = rateLimiter.acquireSlot(body.publisher);
      return json({ success: true, ...slot }, slot.allowed ? 200 : 429);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/rate-limit/cooldown
  if (pathname === '/api/plugins/literature/rate-limit/cooldown' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { publisher?: string; retryAfterSeconds?: number };
      if (!body.publisher?.trim()) {
        return json({ success: false, error: 'publisher is required' }, 400);
      }
      const state = rateLimiter.recordRateLimitHit(body.publisher, {
        retryAfterSeconds: body.retryAfterSeconds,
      });
      return json({ success: true, state });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/proxy — official-domain allowlist credentialed proxy (A15)
  if (pathname === '/api/plugins/literature/proxy' && request.method === 'POST') {
    try {
      const body = (await request.json()) as LiteratureProxyRequest;
      if (!body?.targetUrl || typeof body.targetUrl !== 'string') {
        return json({ success: false, error: 'targetUrl is required' }, 400);
      }
      const result = await executeLiteratureProxyRequest(body, {
        userDir,
        fetchImpl: deps.fetchImpl,
        rateLimiter,
      });
      return json({ success: result.ok, ...result }, result.ok ? 200 : result.status || 502);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/jobs
  if (pathname === '/api/plugins/literature/jobs' && request.method === 'GET') {
    const workspace = url.searchParams.get('workspace');
    try {
      if (!workspace) return json({success:false,error:'请选择工作区'},400);
      const root = resolveJobScope(workspace).workspaceRoot;
      const jobs = getJobQueue().listJobs().filter(({job}) => (job.workspaceRoot ?? job.workspaceDir) === root);
      return json({ success: true, jobs });
    } catch { return json({ success:false, error:'工作区无效' },400); }
  }

  // POST /api/plugins/literature/jobs
  if (pathname === '/api/plugins/literature/jobs' && request.method === 'POST') {
    try {
      const body = (await request.json()) as CreateLiteratureJobInput;
      if (!body?.workspaceDir || !Array.isArray(body.items) || body.items.length === 0) {
        return json({ success: false, error: '请选择工作目录并至少提供一篇论文' }, 400);
      }
      let root = body.workspaceRoot;
      if (body.sessionId !== undefined && body.sessionId !== null) {
        const {getSessionMetadata} = await import('../SessionStore');
        const dir = typeof body.sessionId === 'string' && getSessionMetadata(body.sessionId)?.agentDir;
        if (!dir || (root !== undefined && resolveJobScope(dir).workspaceRoot !== resolveJobScope(root).workspaceRoot))
          throw new LiteratureInputError('会话与工作区不匹配');
        root = dir;
      } else if (!deps.userDir) {
        const scope = resolveJobScope(body.workspaceDir, root);
        const {loadProjects} = await import('../utils/admin-config');
        if (!loadProjects().some(project => {
          try { return resolveJobScope(project.path).workspaceRoot === scope.workspaceRoot; }
          catch { return false; }
        })) throw new LiteratureInputError('工作区尚未登记');
      }
      const created = await getJobQueue().createJob({...body,workspaceRoot:root});
      return json({ success: true, ...created }, 201);
    } catch (error) {
      if (error instanceof LiteratureInputError) return json({success:false,index:error.index,error:error.message},400);
      if (error instanceof SyntaxError) return json({success:false,error:'请求格式错误'},400);
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // Match /api/plugins/literature/jobs/:id[/:action]
  const jobMatch = pathname.match(/^\/api\/plugins\/literature\/jobs\/([^/]+)(?:\/([^/]+))?$/);
  if (jobMatch) {
    const jobQueue = getJobQueue();
    const jobId = decodeURIComponent(jobMatch[1]);
    const action = jobMatch[2];

    if (!action && request.method === 'GET') {
      const found = jobQueue.getJob(jobId);
      if (!found) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...found });
    }
    if (action === 'disambiguate' && request.method === 'POST') {
      const body = (await request.json()) as { itemId?: string; candidateId?: string | null };
      if (!body?.itemId) {
        return json({ success: false, error: 'itemId is required' }, 400);
      }
      const updated = await jobQueue.resolveDisambiguation(
        jobId,
        body.itemId,
        body.candidateId ?? null,
      );
      if (!updated) return json({ success: false, error: 'Job or ambiguous item not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'confirm' && request.method === 'POST') {
      const body = (await request.json()) as { selectedItemIds?: string[] };
      if (!Array.isArray(body?.selectedItemIds)) {
        return json({ success: false, error: 'selectedItemIds array is required' }, 400);
      }
      const updated = await jobQueue.confirmCandidateSelection(jobId, body.selectedItemIds);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'resume' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        publisher?: string;
        includeLoginNeeded?: boolean;
        includeRateLimited?: boolean;
        skipLoginNeeded?: boolean;
      };
      const updated = await jobQueue.resumeJob(jobId, body);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'skip-login' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        publisher?: string;
      };
      const updated = await jobQueue.skipLoginNeededItems(jobId, body);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'claim-file' && request.method === 'POST') {
      const body = (await request.json()) as { itemId?: string; filePath?: string };
      if (!body?.itemId || !body?.filePath) {
        return json({ success: false, error: 'itemId and filePath are required' }, 400);
      }
      const result = await jobQueue.claimItemFile(jobId, body.itemId, body.filePath);
      if (!result) return json({ success: false, error: 'Job or item not found' }, 404);
      if (!result.claim.ok) {
        return json(
          {
            success: false,
            failureCode: result.claim.failureCode,
            quarantinePath: result.claim.quarantinePath,
            error: result.claim.reason,
            job: result.job,
            counts: result.counts,
          },
          422,
        );
      }
      return json({
        success: true,
        claim: result.claim,
        job: result.job,
        counts: result.counts,
      });
    }
    if (action === 'cancel' && request.method === 'POST') {
      const updated = jobQueue.cancelJob(jobId);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
  }

  return null;
}
