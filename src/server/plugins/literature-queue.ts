/**
 * Global Sidecar unified Literature Task Queue (ISS-042 Wave 1 / §3.1, §3.2, §3.5):
 *
 * - Owns all single-paper, batch-list, and search-candidate download jobs in the
 *   Global Sidecar so switching sessions never interrupts progress.
 * - Batch parallel split: direct-downloadable papers start immediately without
 *   waiting on ambiguous items (`disambiguation_needed`) or institutional login
 *   items (`login_needed`).
 * - Restart resume without re-downloading: persists job state atomically to
 *   `~/.agenteam/plugins/literature/jobs.json` (with `.corrupt.<ts>` recovery);
 *   on restart, resets interrupted `downloading` items to `queued` and skips any
 *   item already present in the single-writer `LiteratureLedgerService`.
 * - Zero plaintext secrets in job files or SSE progress events.
 */

import { getGlobalLiteratureBrowserManager, type LiteratureBrowserEngineManager } from './literature-browser';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getLiteratureFailureDisplay,
  requiresAgentCandidateConfirmation,
  summarizeLiteratureJobCounts,
  type LiteratureDisambiguationCandidate,
  type LiteratureJobCounts,
  type LiteratureJobItem,
  type LiteratureJobKind,
  type LiteratureJobRecord,
  type LiteratureJobStatus,
} from '../../shared/literatureV2';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import {
  collectLiteratureSecrets,
  resolveStableSchoolEntityId,
  readLiteratureConfigInternal,
} from './literature-config';
import {
  getGlobalLiteratureLedger,
  resolvePapersDir,
  type LiteratureLedgerService,
} from './literature-ledger';
import {
  getGlobalLiteratureRateLimiter,
  normalizePublisherKey,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import { scrubSecretsFromText } from './literature-security';
import {
  getLiteratureSqliteStore,
  type LiteratureSqliteStore,
} from './literature-sqlite';
import {
  claimLocalDownloadedFile,
  type ClaimLocalFileResult,
} from './literature-browser';
import {
  createProductionLiteratureItemExecutor,
  type LiteratureItemExecutionOutcome,
  type LiteratureItemExecutor,
} from './literature-executor';

export type { LiteratureItemExecutionOutcome, LiteratureItemExecutor };

export interface CreateLiteratureJobItemInput {
  itemId?: string;
  rawQuery: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  title?: string;
  authors?: string[];
  year?: number | string | null;
  journal?: string;
  publisher?: string;
  landingUrl?: string;
  url?: string;
  /** Pre-classified ambiguous candidates (if >1, item starts in `disambiguation_needed`). */
  candidates?: LiteratureDisambiguationCandidate[];
  /** Explicit initial lane override (e.g. `login_needed` when known paywall requires school SSO). */
  requiresInstitutionLogin?: boolean;
  /** Download & archive arXiv `e-print` source tarball into `papers/<stem>/supplements/`. */
  includeSource?: boolean;
  /** Download & archive JATS/Crossref/HTML supplementary files into `papers/<stem>/supplements/`. */
  includeSupplements?: boolean;
}

export class LiteratureInputError extends Error {
  constructor(message: string, readonly index?: number) { super(message); }
}

export function resolveJobScope(dir: string, root = dir) {
  try {
    if (![dir, root].every(x => typeof x === 'string' && path.isAbsolute(x) && !x.split(/[\\/]/).includes('..'))) throw Error();
    const workspaceRoot = fs.realpathSync.native(root);
    const workspaceDir = fs.realpathSync.native(dir);
    const subpath = path.relative(workspaceRoot, workspaceDir);
    if (path.isAbsolute(subpath) || subpath.split(path.sep)[0] === '..' || !fs.statSync(workspaceDir).isDirectory()) throw Error();
    const papers = resolvePapersDir(workspaceDir);
    try {
      if (fs.lstatSync(papers).isSymbolicLink()) throw Error();
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    return {workspaceRoot, workspaceDir, subpath};
  } catch { throw new LiteratureInputError('工作目录无效或超出当前工作区'); }
}

function itemProgress(item: LiteratureJobItem): import('../../shared/literatureV2').LiteratureProgress {
  switch(item.status) {
    case 'queued': return {phase:'searching'};
    case 'downloading': return {phase:'downloading'};
    case 'completed': case 'skipped': return {phase:'completed'};
    case 'failed': return {phase:'failed'};
    case 'login_needed': return {phase:'waiting_user', recommendedAction:
      item.failureCode === 'challenge_required' ? 'open_browser_verify' :
      item.failureCode === 'institution_manual_required' || item.failureCode === 'institution_login_needed' ? 'open_school_portal' : 'claim_local_pdf'};
    default: return {phase:'waiting_user'};
  }
}

export interface CreateLiteratureJobInput {
  kind: LiteratureJobKind;
  origin?: 'user_specified' | 'agent_selected';
  workspaceDir: string;
  workspaceRoot?: string;
  sessionId?: string;
  items: CreateLiteratureJobItemInput[];
  /** For `search` candidate confirmation flows, caller can explicitly approve execution. */
  confirmed?: boolean;
  /** Job-level default to archive arXiv LaTeX source packages for items. */
  includeSource?: boolean;
  /** Job-level default to archive supplementary materials for items. */
  includeSupplements?: boolean;
}

export type LiteratureJobBroadcast = (
  event: 'literature:job-updated',
  payload: { job: LiteratureJobRecord; counts: LiteratureJobCounts },
) => void;

interface PersistedJobsStore {
  version: number;
  updatedAt: string;
  jobs: LiteratureJobRecord[];
}

const MAX_RETAINED_JOBS = 100;

function atomicWriteJson(targetPath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function computeJobStatus(
  items: readonly LiteratureJobItem[],
  cancelled: boolean,
  requiresConfirmation: boolean,
): LiteratureJobStatus {
  if (cancelled) return 'cancelled';
  if (requiresConfirmation) return 'waiting_user';

  let hasActive = false;
  let hasWaitingUser = false;
  for (const item of items) {
    if (item.status === 'queued' || item.status === 'downloading') {
      hasActive = true;
    } else if (
      item.status === 'disambiguation_needed' ||
      item.status === 'login_needed' ||
      item.status === 'rate_limited'
    ) {
      hasWaitingUser = true;
    }
  }
  if (hasActive) return 'running';
  if (hasWaitingUser) return 'waiting_user';
  return 'completed';
}

export class LiteratureJobQueueService {
  private readonly userDir: string;
  private readonly storePath: string;
  private readonly sqlite: LiteratureSqliteStore;
  private readonly ledger: LiteratureLedgerService;
  private readonly rateLimiter: GlobalLiteratureRateLimiter;
  private readonly browserManager?: LiteratureBrowserEngineManager;
  private readonly executor?: LiteratureItemExecutor;
  private onBroadcast?: LiteratureJobBroadcast;
  private readonly jobs = new Map<string, LiteratureJobRecord>();
  private readonly runningJobs = new Map<string, Promise<LiteratureJobRecord | null>>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    userDir?: string;
    storePath?: string;
    sqlite?: LiteratureSqliteStore;
    ledger?: LiteratureLedgerService;
    rateLimiter?: GlobalLiteratureRateLimiter;
    browserManager?: LiteratureBrowserEngineManager;
    executor?: LiteratureItemExecutor;
    onBroadcast?: LiteratureJobBroadcast;
  }) {
    const userDir = options?.userDir ?? getAgenTeamUserDir();
    this.userDir = userDir;
    this.storePath = options?.storePath ?? path.join(userDir, 'plugins', 'literature', 'jobs.json');
    this.sqlite = options?.sqlite ?? getLiteratureSqliteStore(userDir);
    this.ledger = options?.ledger ?? getGlobalLiteratureLedger();
    this.ledger.attachSqliteStore(this.sqlite);
    this.rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
    this.executor = options?.executor;
    this.browserManager = options?.browserManager;
    this.onBroadcast = options?.onBroadcast;
    this.reloadFromDisk();
  }

  setOnBroadcast(onBroadcast?: LiteratureJobBroadcast): void {
    this.onBroadcast = onBroadcast;
  }

  async waitForIdle(jobId?: string): Promise<void> {
    if (jobId) {
      while (this.runningJobs.has(jobId)) {
        await this.runningJobs.get(jobId);
      }
    } else {
      while (this.runningJobs.size > 0) {
        await Promise.all([...this.runningJobs.values()]);
      }
    }
    await this.flushPersistence();
  }

  /**
   * Load persisted jobs on startup/restart. Any item caught mid-`downloading`
   * during a crash/restart resets to `queued` so it resumes cleanly without
   * duplicating already-completed items.
   */
  reloadFromDisk(): { recoveredFromCorrupt: boolean; corruptBackupPath?: string } {
    this.jobs.clear();

    // 1. Run SQLite migration + startup crash reconciliation (cleans orphan
    // .staging-*.part files and reconciles verified on-disk PDFs without re-downloading).
    const reconcileReport = this.sqlite.reconcileOnStartup({
      legacyJobsPath: this.storePath,
      onVerifiedOnDisk: (job, item, pdfPath, sha256) => {
        this.persistChain = this.persistChain
          .then(() =>
            this.ledger.upsertEntry(job.papersDir, {
              title: item.title || item.rawQuery,
              year: item.year ?? null,
              journal: item.journal || '',
              authors: item.authors ?? [],
              doi: item.doi || '',
              pmid: item.pmid || '',
              pmcid: item.pmcid || '',
              arxivId: item.arxivId || '',
              sha256,
              localPdfPath: pdfPath,
              localMdPath: item.localMdPath || '',
              localSourcePath: pdfPath,
              sourceTier: 'reconciled',
              sourceName: 'crash-recovery-reconcile',
              landingUrl: item.landingUrl || '',
              verificationStatus:
                item.verificationStatus === 'verified' ? 'verified' : 'unconfirmed',
              reviewRequired: item.verificationStatus !== 'verified',
            }),
          )
          .then(() => undefined)
          .catch(() => undefined);
      },
    });

    const loadedJobs = this.sqlite.loadAllJobs(MAX_RETAINED_JOBS);
    for (const job of loadedJobs) {
      const status = computeJobStatus(
        job.items,
        job.status === 'cancelled',
        Boolean(job.requiresConfirmation),
      );
      this.jobs.set(job.jobId, {
        ...job,
        status,
      });
    }

    if (reconcileReport.corruptLegacyBackupPath) {
      atomicWriteJson(this.storePath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        jobs: [],
      });
      return {
        recoveredFromCorrupt: true,
        corruptBackupPath: reconcileReport.corruptLegacyBackupPath,
      };
    }

    return { recoveredFromCorrupt: false };
  }

  private schedulePersist(updatedJob?: LiteratureJobRecord): void {
    if (updatedJob) {
      try {
        this.sqlite.saveJob(updatedJob);
      } catch (error) {
        console.warn('[literature-queue] Failed to persist job to SQLite:', error);
      }
    }
    const snapshot: PersistedJobsStore = {
      version: 1,
      updatedAt: new Date().toISOString(),
      jobs: [...this.jobs.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_RETAINED_JOBS),
    };
    this.persistChain = this.persistChain
      .then(() => {
        atomicWriteJson(this.storePath, snapshot);
      })
      .catch((error) => {
        console.warn('[literature-queue] Failed to persist jobs snapshot:', error);
      });
  }

  async flushPersistence(): Promise<void> {
    await this.persistChain;
  }

  private emitUpdate(job: LiteratureJobRecord): void {
    this.schedulePersist(job);
    if (this.onBroadcast) {
      this.onBroadcast('literature:job-updated', {
        job: this.cloneJob(job),
        counts: summarizeLiteratureJobCounts(job.items),
      });
    }
  }

  private cloneJob(job: LiteratureJobRecord): LiteratureJobRecord {
    const blocked = job.items.find(i => i.status === 'login_needed') ?? job.items.find(i => i.status === 'failed');
    return {
      ...job,
      phase: job.status === 'running' ? (job.items.some(i => i.status === 'downloading') ? 'downloading' : 'searching')
        : job.status === 'waiting_user' ? 'waiting_user' : blocked || job.status === 'cancelled' ? 'failed' : 'completed',
      failureCode: blocked?.failureCode,
      recommendedAction: blocked && itemProgress(blocked).recommendedAction,
      items: job.items.map((item) => ({
        ...itemProgress(item),
        ...item,
        ...(item.authors ? { authors: [...item.authors] } : {}),
        ...(item.candidates ? { candidates: item.candidates.map((c) => ({ ...c, authors: [...c.authors] })) } : {}),
      })),
    };
  }

  listJobs(): Array<{ job: LiteratureJobRecord; counts: LiteratureJobCounts }> {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => ({
        job: this.cloneJob(job),
        counts: summarizeLiteratureJobCounts(job.items),
      }));
  }

  getJob(jobId: string): { job: LiteratureJobRecord; counts: LiteratureJobCounts } | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Create a job and immediately split items into parallel lanes:
   * - Direct items -> `queued` (start immediately unless agent-selected > 3 unconfirmed)
   * - Ambiguous items (`candidates.length > 1`) -> `disambiguation_needed`
   * - Login hints still pass through the full download pipeline.
   */
  async createJob(input: CreateLiteratureJobInput): Promise<{
    job: LiteratureJobRecord;
    counts: LiteratureJobCounts;
  }> {
    const nowIso = new Date().toISOString();
    const jobId = `litjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const origin = input.origin ?? 'user_specified';
    const {workspaceDir, workspaceRoot, subpath} = resolveJobScope(input.workspaceDir, input.workspaceRoot);
    const inst = readLiteratureConfigInternal(this.userDir).config.institution;
    const schoolId = resolveStableSchoolEntityId(inst?.schoolId || inst?.schoolName);
    const papersDir = resolvePapersDir(workspaceDir);

    const needsConfirm =
      !input.confirmed && requiresAgentCandidateConfirmation(origin, input.items.length);

    const items: LiteratureJobItem[] = [];
    for (let idx = 0; idx < input.items.length; idx += 1) {
      const raw = input.items[idx];
      const keys = ['rawQuery','doi','arxivId','pmcid','url'] as const;
      const values = keys.filter(k => raw && Object.hasOwn(raw,k)).map(k => raw[k]);
      if (!values.length || values.some(v => typeof v !== 'string' || !v.trim())) {
        throw new LiteratureInputError('第' + (idx+1) + '项缺少有效标识或标识格式错误', idx);
      }
      if (raw.authors !== undefined && (!Array.isArray(raw.authors) || raw.authors.some(a => typeof a !== 'string')) ||
          raw.publisher !== undefined && typeof raw.publisher !== 'string' ||
          raw.itemId !== undefined && (typeof raw.itemId !== 'string' || !raw.itemId.trim())) {
        throw new LiteratureInputError('第' + (idx+1) + '项的论文信息格式错误', idx);
      }
      const itemId = raw.itemId || `item_${idx + 1}`;
      if (items.some(item => item.itemId === itemId)) throw new LiteratureInputError('论文编号重复',idx);
      const isAmbiguous = Array.isArray(raw.candidates) && raw.candidates.length > 1;
      const initialStatus = isAmbiguous
        ? 'disambiguation_needed'
        : 'queued';

      items.push({
        itemId,
        rawQuery: String(values[0]).trim(),
        ...(raw.doi ? { doi: raw.doi } : {}),
        ...(raw.pmid ? { pmid: raw.pmid } : {}),
        ...(raw.pmcid ? { pmcid: raw.pmcid } : {}),
        ...(raw.arxivId ? { arxivId: raw.arxivId } : {}),
        ...(raw.title ? { title: raw.title } : {}),
        ...(raw.authors ? { authors: [...raw.authors] } : {}),
        ...(raw.year !== undefined ? { year: raw.year } : {}),
        ...(raw.journal ? { journal: raw.journal } : {}),
        ...(raw.publisher ? { publisher: normalizePublisherKey(raw.publisher) } : {}),
        landingUrl: raw.url ?? raw.landingUrl,
        ...(raw.candidates ? { candidates: raw.candidates } : {}),
        ...(raw.includeSource ?? input.includeSource ? { includeSource: true } : {}),
        ...(raw.includeSupplements ?? input.includeSupplements ? { includeSupplements: true } : {}),
        status: initialStatus,
        updatedAt: nowIso,
      });
    }

    const job: LiteratureJobRecord = {
      jobId,
      kind: input.kind,
      origin,
      workspaceDir, workspaceRoot, subpath, schoolId, batchId: jobId,
      papersDir,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      status: computeJobStatus(items, false, needsConfirm),
      requiresConfirmation: needsConfirm,
      createdAt: nowIso,
      updatedAt: nowIso,
      items,
    };

    this.jobs.set(jobId, job);
    this.emitUpdate(job);

    if (!needsConfirm && this.executor) {
      this.startJob(jobId);
    }

    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Confirm selected items on an agent-selected candidate job (>3 items).
   */
  async confirmCandidateSelection(
    jobId: string,
    selectedItemIds: readonly string[],
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const selectedSet = new Set(selectedItemIds);
    const nowIso = new Date().toISOString();
    for (const item of job.items) {
      if (!selectedSet.has(item.itemId) && item.status === 'queued') {
        item.status = 'skipped';
        item.updatedAt = nowIso;
      }
    }
    job.requiresConfirmation = false;
    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, false);
    this.emitUpdate(job);

    if (this.executor) {
      this.startJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Resolve an ambiguous item in a running/waiting batch job without blocking
   * any other item. Passing `candidateId: null` marks the item skipped ("都不是").
   */
  async resolveDisambiguation(
    jobId: string,
    itemId: string,
    candidateId: string | null,
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;
    const item = job.items.find((it) => it.itemId === itemId);
    if (!item || item.status !== 'disambiguation_needed') return null;

    const nowIso = new Date().toISOString();
    if (!candidateId) {
      item.status = 'skipped';
      item.candidates = undefined;
      item.updatedAt = nowIso;
    } else {
      const chosen = item.candidates?.find((c) => c.id === candidateId);
      if (!chosen) return null;
      item.title = chosen.title;
      item.authors = [...chosen.authors];
      item.year = chosen.year ?? item.year;
      item.journal = chosen.journal ?? item.journal;
      item.doi = chosen.doi ?? item.doi;
      item.pmid = chosen.pmid ?? item.pmid;
      item.pmcid = chosen.pmcid ?? item.pmcid;
      item.arxivId = chosen.arxivId ?? item.arxivId;
      item.landingUrl = chosen.landingUrl ?? item.landingUrl;
      item.candidates = undefined;
      item.status = 'queued';
      item.updatedAt = nowIso;
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor) {
      this.startJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Explicitly skip items waiting on institutional login (`login_needed` -> `skipped`)
   * without touching `rate_limited`, `disambiguation_needed`, or other lanes.
   */
  async skipLoginNeededItems(
    jobId: string,
    options?: { publisher?: string },
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const targetPublisher = options?.publisher
      ? normalizePublisherKey(options.publisher)
      : undefined;
    const nowIso = new Date().toISOString();

    for (const item of job.items) {
      if (item.status !== 'login_needed') continue;
      const publisherMatches = !targetPublisher || item.publisher === targetPublisher;
      if (!publisherMatches) continue;
      item.status = 'skipped';
      item.failureCode = undefined;
      item.failureMessage = undefined;
      item.updatedAt = nowIso;
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor && job.items.some((it) => it.status === 'queued')) {
      await this.processJob(jobId);
    } else if (job.status === 'completed') {
      await this.browserManager?.closeBatch(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Resume items waiting on school login (after login window finishes) or
   * rate-limit cooldown, or explicitly skip login-needed items (`skipLoginNeeded: true`).
   */
  async resumeJob(
    jobId: string,
    options?: {
      publisher?: string;
      includeLoginNeeded?: boolean;
      includeRateLimited?: boolean;
      skipLoginNeeded?: boolean;
    },
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const targetPublisher = options?.publisher
      ? normalizePublisherKey(options.publisher)
      : undefined;
    const skipLogin = options?.skipLoginNeeded === true;
    const includeLogin = skipLogin ? false : (options?.includeLoginNeeded ?? true);
    const includeRateLimited = skipLogin
      ? (options?.includeRateLimited ?? false)
      : (options?.includeRateLimited ?? true);
    const nowIso = new Date().toISOString();

    for (const item of job.items) {
      const publisherMatches = !targetPublisher || item.publisher === targetPublisher;
      if (!publisherMatches) continue;

      if (skipLogin && item.status === 'login_needed') {
        item.status = 'skipped';
        item.failureCode = undefined;
        item.failureMessage = undefined;
        item.updatedAt = nowIso;
      } else if (
        (includeLogin && item.status === 'login_needed' && item.failureCode === 'institution_login_needed') ||
        (!skipLogin && options?.includeLoginNeeded === undefined && options?.includeRateLimited === undefined &&
          item.status === 'failed' && item.failureCode === 'workspace_unavailable')
      ) {
        item.status = 'queued';
        item.failureCode = undefined;
        item.failureMessage = undefined;
        item.updatedAt = nowIso;
      } else if (includeRateLimited && item.status === 'rate_limited') {
        const pubState = item.publisher
          ? this.rateLimiter.getPublisherState(item.publisher)
          : null;
        if (!pubState?.paused) {
          item.status = 'queued';
          item.failureCode = undefined;
          item.failureMessage = undefined;
          item.retryAfterIso = undefined;
          item.updatedAt = nowIso;
        }
      }
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor && job.items.some((it) => it.status === 'queued')) {
      await this.processJob(jobId);
    } else if (job.status === 'completed') {
      await this.browserManager?.closeBatch(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  async notifyInstitutionLoginReady(scope?: {
    schoolId: string; workspaceRoot: string; sessionId?: string; jobId: string;
  }): Promise<string[]> {
    if (!scope) return [];
    const job = this.jobs.get(scope.jobId);
    if (!job || job.status === 'cancelled' || job.schoolId !== scope.schoolId ||
        job.workspaceRoot !== scope.workspaceRoot || job.sessionId !== scope.sessionId ||
        !job.items.some(i => i.status === 'login_needed')) return [];
    // Authentication never grants permission to fetch subscribed papers.
    this.emitUpdate(job);
    return [job.jobId];
  }

  cancelJob(jobId: string): { job: LiteratureJobRecord; counts: LiteratureJobCounts } | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const nowIso = new Date().toISOString();
    job.status = 'cancelled';
    void this.browserManager?.closeBatch(jobId);
    job.updatedAt = nowIso;
    for (const item of job.items) {
      if (
        item.status === 'queued' ||
        item.status === 'downloading' ||
        item.status === 'disambiguation_needed' ||
        item.status === 'login_needed' ||
        item.status === 'rate_limited'
      ) {
        item.status = 'skipped';
        item.updatedAt = nowIso;
      }
    }
    this.emitUpdate(job);
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Claim a locally downloaded PDF/CAJ file (e.g. after Cloudflare system
   * browser fallback), verify it via tiered verification, copy without deleting
   * the user's original file, and atomically update both SQLite queue and ledger.
   */
  async claimItemFile(
    jobId: string,
    itemId: string,
    sourceFilePath: string,
  ): Promise<{
    claim: ClaimLocalFileResult;
    job?: LiteratureJobRecord;
    counts?: LiteratureJobCounts;
  } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;
    const item = job.items.find((it) => it.itemId === itemId);
    if (!item) return null;
    resolveJobScope(job.workspaceDir, job.workspaceRoot);

    const safeStem = [
      item.year ? String(item.year).replace(/[^0-9]/g, '').slice(0, 4) : '',
      (item.doi || item.pmcid || item.arxivId || item.pmid || item.itemId)
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .slice(0, 60),
    ]
      .filter(Boolean)
      .join('_');

    const claim = await claimLocalDownloadedFile({
      sourceFilePath,
      papersDir: job.papersDir,
      safeStem,
      expected: {
        doi: item.doi,
        title: item.title,
        pmid: item.pmid,
        pmcid: item.pmcid,
        arxivId: item.arxivId,
        authors: item.authors,
        year: item.year,
      },
    });

    const nowIso = new Date().toISOString();
    if (!claim.ok || !claim.destPath) {
      if (claim.verificationState === 'mismatch') {
        item.verificationStatus = 'mismatch';
        item.quarantinePath = claim.quarantinePath;
        item.failureCode = 'content_mismatch';
        item.failureMessage = getLiteratureFailureDisplay('content_mismatch').message;
        item.updatedAt = nowIso;
        job.updatedAt = nowIso;
        this.emitUpdate(job);
      }
      return {
        claim,
        job: this.cloneJob(job),
        counts: summarizeLiteratureJobCounts(job.items),
      };
    }

    const upserted = await this.ledger.upsertEntry(job.papersDir, {
      title: item.title || item.rawQuery,
      year: item.year ?? null,
      journal: item.journal || '',
      authors: item.authors ?? [],
      doi: item.doi || '',
      pmid: item.pmid || '',
      pmcid: item.pmcid || '',
      arxivId: item.arxivId || '',
      sha256: claim.sha256 || '',
      localPdfPath: claim.kind === 'pdf' ? claim.destPath : '',
      localMdPath: item.localMdPath || '',
      localSourcePath: claim.destPath,
      sourceTier: 'manual_claim',
      sourceName: claim.kind === 'caj' ? 'Local CAJ Claim' : 'Local PDF Claim',
      landingUrl: item.landingUrl || '',
      verificationStatus:
        claim.verificationState === 'verified' ? 'verified' : 'unconfirmed',
      reviewRequired: claim.reviewRequired ?? claim.verificationState !== 'verified',
      fulltextOrigin: 'pdf_only',
      abstractOnly: false,
    });

    item.status = 'completed';
    item.localPdfPath = claim.kind === 'pdf' ? claim.destPath : item.localPdfPath;
    item.bibKey = upserted.entry.bibKey;
    item.verificationStatus = claim.verificationState;
    item.accessState = claim.accessState;
    item.reviewRequired = claim.reviewRequired;
    item.failureCode = undefined;
    item.failureMessage = undefined;
    item.updatedAt = nowIso;

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.sqlite.recordSourceAttempt({
      jobId: job.jobId,
      itemId: item.itemId,
      stage: 'manual_claim',
      sourceName: claim.kind === 'caj' ? 'Local CAJ Claim' : 'Local PDF Claim',
      authEpoch: item.authEpoch ?? 0,
      accessState: claim.accessState ?? 'VERIFIED',
      outcome: 'succeeded',
      reason: claim.reason,
      attemptedAt: nowIso,
    });
    this.emitUpdate(job);
    if (job.status === 'completed') await this.browserManager?.closeBatch(jobId);

    return {
      claim,
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  private startJob(jobId: string): void {
    void this.processJob(jobId).catch(() => {
      console.warn('[literature-queue] Background job interrupted:', jobId);
    });
  }

  /**
   * Process all currently `queued` items for a job.
   * Already-cached papers in `papers/index.json` are reused immediately without
   * calling the executor (zero duplicate downloads on restart/retry!).
   */
  async processJob(jobId: string): Promise<LiteratureJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled' || job.requiresConfirmation || !this.executor) {
      return job ? this.cloneJob(job) : null;
    }
    if (this.runningJobs.has(jobId)) {
      return this.runningJobs.get(jobId)!;
    }

    const isCancelled = (): boolean => job.status === 'cancelled';

    const runPromise = (async (): Promise<LiteratureJobRecord | null> => {
      try {
        while (!isCancelled()) {
          const nextItem = job.items.find((it) => it.status === 'queued');
          if (!nextItem) break;

          let cached: Awaited<ReturnType<LiteratureLedgerService['findCachedEntry']>>;
          try {
            resolveJobScope(job.workspaceDir, job.workspaceRoot);
            cached = await this.ledger.findCachedEntry(job.papersDir, {
              doi: nextItem.doi,
              pmid: nextItem.pmid,
              pmcid: nextItem.pmcid,
              arxivId: nextItem.arxivId,
            });
          } catch (error) {
            if (isCancelled()) break;
            const now = new Date().toISOString();
            const failure = getLiteratureFailureDisplay('workspace_unavailable');
            const message = error instanceof LiteratureInputError
              ? failure.message
              : '无法读取本地论文索引，请检查 papers/index.json 和目录读写权限后重试';
            for (const item of job.items) {
              if (item.status !== 'queued') continue;
              item.status = 'failed';
              item.failureCode = failure.code;
              item.failureMessage = message;
              item.updatedAt = now;
            }
            // The common finalization below recomputes status, persists and broadcasts.
            break;
          }
          if (isCancelled()) break;
          const needsMissingSupplements =
            Boolean(nextItem.includeSource || nextItem.includeSupplements) &&
            !(cached?.supplements && cached.supplements.length > 0);
          if (cached && !needsMissingSupplements) {
            nextItem.status = 'completed';
            nextItem.reusedCache = true;
            nextItem.localPdfPath = cached.localPdfPath || undefined;
            nextItem.localMdPath = cached.localMdPath || undefined;
            nextItem.bibKey = cached.bibKey;
            nextItem.verificationStatus = cached.verificationStatus ?? 'verified';
            if (cached.supplements && cached.supplements.length > 0) {
              nextItem.supplementsCount = cached.supplements.length;
            }
            nextItem.updatedAt = new Date().toISOString();
            job.updatedAt = nextItem.updatedAt;
            job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
            this.emitUpdate(job);
            continue;
          }

          // 2. Global publisher rate-limit check when publisher is known
          if (nextItem.publisher) {
            const slot = this.rateLimiter.acquireSlot(nextItem.publisher);
            if (!slot.allowed) {
              const display = getLiteratureFailureDisplay('publisher_rate_limited', {
                retryAfterIso: slot.resumeAtIso ?? undefined,
              });
              nextItem.status = 'rate_limited';
              nextItem.failureCode = display.code;
              nextItem.failureMessage = display.message;
              nextItem.retryAfterIso = slot.resumeAtIso ?? undefined;
              nextItem.updatedAt = new Date().toISOString();
              job.updatedAt = nextItem.updatedAt;
              job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
              this.emitUpdate(job);
              continue;
            }
          }

          // 3. Execute download/verification
          nextItem.status = 'downloading';
          nextItem.updatedAt = new Date().toISOString();
          job.updatedAt = nextItem.updatedAt;
          this.emitUpdate(job);

          try {
            const outcome = await this.executor!(this.cloneJob(job), { ...nextItem });
            if (isCancelled()) break;

            const ts = new Date().toISOString();
            if (outcome.publisher) {
              nextItem.publisher = normalizePublisherKey(outcome.publisher);
            }
            if (outcome.doi) nextItem.doi = outcome.doi;
            if (outcome.pmid) nextItem.pmid = outcome.pmid;
            if (outcome.pmcid) nextItem.pmcid = outcome.pmcid;
            if (outcome.arxivId) nextItem.arxivId = outcome.arxivId;
            if (outcome.title) nextItem.title = outcome.title;
            if (outcome.authors && outcome.authors.length > 0) {
              nextItem.authors = [...outcome.authors];
            }
            if (outcome.year !== undefined) nextItem.year = outcome.year;
            if (outcome.journal) nextItem.journal = outcome.journal;
            if (outcome.landingUrl) nextItem.landingUrl = outcome.landingUrl;
            if (outcome.candidates) {
              nextItem.candidates = outcome.candidates.map((c) => ({ ...c, authors: [...c.authors] }));
            }
            Object.assign(nextItem, { loginUrl: outcome.loginUrl, challengeUrl: outcome.challengeUrl });
            nextItem.status = outcome.status;
            nextItem.localPdfPath = outcome.localPdfPath;
            nextItem.localMdPath = outcome.localMdPath;
            nextItem.quarantinePath = outcome.quarantinePath;
            nextItem.bibKey = outcome.bibKey;
            nextItem.verificationStatus = outcome.verificationStatus;
            nextItem.accessState = outcome.accessState;
            if (outcome.reviewRequired !== undefined) nextItem.reviewRequired = outcome.reviewRequired;
            if (typeof outcome.supplementsCount === 'number') {
              nextItem.supplementsCount = outcome.supplementsCount;
            }
            nextItem.failureCode = outcome.failureCode;
            nextItem.failureMessage =
              outcome.failureMessage ??
              (outcome.failureCode
                ? getLiteratureFailureDisplay(outcome.failureCode, {
                    retryAfterIso: outcome.retryAfterIso,
                  }).message
                : undefined);
            nextItem.retryAfterIso = outcome.retryAfterIso;
            nextItem.updatedAt = ts;
          } catch (error) {
            const ts = new Date().toISOString();
            const rawMessage =
              error instanceof Error && error.message
                ? error.message
                : getLiteratureFailureDisplay('network_offline').message;
            let scrubbedMessage: string;
            try {
              const secrets = collectLiteratureSecrets(readLiteratureConfigInternal(this.userDir).config);
              scrubbedMessage = scrubSecretsFromText(rawMessage, secrets);
            } catch {
              scrubbedMessage = scrubSecretsFromText(rawMessage);
            }
            nextItem.status = 'failed';
            nextItem.failureCode = 'network_offline';
            nextItem.failureMessage = scrubbedMessage;
            nextItem.updatedAt = ts;
          }

          job.updatedAt = nextItem.updatedAt;
          job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
          this.emitUpdate(job);
        }

        if (!isCancelled()) {
          job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
          job.updatedAt = new Date().toISOString();
          this.emitUpdate(job);
        }
        return this.cloneJob(job);
      } finally {
        if (!job.items.some(item => item.status === 'login_needed')) {
          await this.browserManager?.closeBatch(jobId);
        }
      }
    })();

    this.runningJobs.set(jobId, runPromise);
    try {
      return await runPromise;
    } finally {
      this.runningJobs.delete(jobId);
    }
  }
}

let sharedJobQueue: LiteratureJobQueueService | null = null;

export function getGlobalLiteratureJobQueue(options?: {
  onBroadcast?: LiteratureJobBroadcast;
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
  executor?: LiteratureItemExecutor;
}): LiteratureJobQueueService {
  if (!sharedJobQueue) {
    const userDir = options?.userDir ?? getAgenTeamUserDir();
    const sqlite = getLiteratureSqliteStore(userDir);
    const ledger = options?.ledger ?? getGlobalLiteratureLedger();
    const rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
    const executor =
      options?.executor ??
      createProductionLiteratureItemExecutor({
        userDir,
        sqlite,
        ledger,
        rateLimiter,
        fetchImpl: options?.fetchImpl,
      });
    sharedJobQueue = new LiteratureJobQueueService({
      userDir,
      sqlite,
      ledger,
      rateLimiter,
      executor,
      browserManager: getGlobalLiteratureBrowserManager(userDir),
      onBroadcast: options?.onBroadcast,
    });
  } else if (options?.onBroadcast) {
    sharedJobQueue.setOnBroadcast(options.onBroadcast);
  }
  return sharedJobQueue;
}

/**
 * Single authoritative startup entry for Global Sidecar crash recovery (P1-1).
 * Initializes the job queue (which runs `reconcileOnStartup` WITH the ledger
 * `onVerifiedOnDisk` backfill callback) and awaits completion of all ledger
 * upserts so `papers/index.json`, `papers/library.bib`, and SQLite stay in sync.
 */
export async function initializeGlobalLiteratureQueueOnStartup(options?: {
  global?: boolean;
  onBroadcast?: LiteratureJobBroadcast;
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
  executor?: LiteratureItemExecutor;
}): Promise<LiteratureJobQueueService> {
  const queue = options?.userDir && !options.global
    ? new LiteratureJobQueueService({
        userDir: options.userDir,
        ledger: options.ledger,
        rateLimiter: options.rateLimiter,
        executor: options.executor,
        onBroadcast: options.onBroadcast,
      })
    : getGlobalLiteratureJobQueue(options);
  await queue.flushPersistence();
  return queue;
}
