/**
 * Global Sidecar `node:sqlite` persistence & crash-recovery store for
 * Literature v3 Stage A (#137-A).
 *
 * Persists:
 * - `literature_jobs` + `literature_job_items`
 * - `literature_source_attempts` (per-stage telemetry & anti-replay audit)
 * - `literature_ledger_entries` (multi-identifier indexed mirror of workspace papers)
 * - `literature_negative_cache` (fine-grained `(recordKey, entitlementScope, institutionIdentity, authEpoch)`)
 * - `literature_institution_epochs` (atomic `authEpoch` counter per school entity)
 *
 * Also handles:
 * - One-time automatic migration from legacy `jobs.json` (backing up corrupt files).
 * - Startup crash-recovery reconciliation (`reconcileOnStartup`): cleans orphan
 *   `.staging-*.part` files and reconciles `downloading` items against verified
 *   on-disk PDFs without re-downloading or replaying metered TDM requests.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LiteratureJobItem,
  LiteratureJobRecord,
  LiteratureLedgerEntry,
} from '../../shared/literatureV2';
import type {
  LiteratureAccessState,
  LiteratureSourceAttemptRecord,
} from '../../shared/literatureV3';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import { normalizeDoiForCompare, verifyPdfContent } from './literature-verifier';

export interface NegativeCacheKey {
  recordKey: string;
  entitlementScope: string;
  institutionIdentity: string;
  authEpoch: number;
}

export interface NegativeCacheEntry extends NegativeCacheKey {
  accessState: LiteratureAccessState | string;
  reason?: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CrashReconcileReport {
  orphanStagingRemoved: number;
  reconciledCompleted: number;
  resetToQueued: number;
  migratedLegacyJobs: number;
  corruptLegacyBackupPath?: string;
}

const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15 * 60 * 1000;

export function getLiteratureSqlitePath(userDir = getAgenTeamUserDir()): string {
  return path.join(path.resolve(userDir), 'plugins', 'literature', 'literature.sqlite');
}

function normalizePapersDirKey(papersDir: string): string {
  return path.resolve(papersDir);
}

export class LiteratureSqliteStore {
  readonly userDir: string;
  readonly dbPath: string;
  private initialized = false;

  constructor(userDir = getAgenTeamUserDir(), dbPathOverride?: string) {
    this.userDir = path.resolve(userDir);
    this.dbPath = dbPathOverride ? path.resolve(dbPathOverride) : getLiteratureSqlitePath(this.userDir);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.withDb(() => undefined);
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const needsInit = !this.initialized || !fs.existsSync(this.dbPath);
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
      if (needsInit) {
        this.initSchema(db);
        this.initialized = true;
      }
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private initSchema(db: DatabaseSync): void {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS literature_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS literature_scope (
        job_id TEXT PRIMARY KEY REFERENCES literature_jobs(job_id) ON DELETE CASCADE,
        root TEXT NOT NULL, subpath TEXT NOT NULL, school TEXT
      );
      CREATE TABLE IF NOT EXISTS literature_jobs (
        job_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        origin TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        papers_dir TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL,
        requires_confirmation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS literature_job_items (
        job_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        raw_query TEXT NOT NULL,
        doi TEXT,
        pmid TEXT,
        pmcid TEXT,
        arxiv_id TEXT,
        title TEXT,
        authors_json TEXT,
        year_json TEXT,
        journal TEXT,
        publisher TEXT,
        landing_url TEXT,
        status TEXT NOT NULL,
        access_state TEXT,
        review_required INTEGER NOT NULL DEFAULT 0,
        auth_epoch INTEGER,
        ephemeral_session INTEGER NOT NULL DEFAULT 0,
        candidates_json TEXT,
        verification_status TEXT,
        failure_code TEXT,
        failure_message TEXT,
        retry_after_iso TEXT,
        local_pdf_path TEXT,
        local_md_path TEXT,
        quarantine_path TEXT,
        bib_key TEXT,
        reused_cache INTEGER NOT NULL DEFAULT 0,
        supplements_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, item_id),
        FOREIGN KEY (job_id) REFERENCES literature_jobs(job_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS literature_source_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        source_name TEXT NOT NULL,
        auth_epoch INTEGER NOT NULL DEFAULT 0,
        http_status INTEGER,
        access_state TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        attempted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS literature_ledger_entries (
        papers_dir TEXT NOT NULL,
        bib_key TEXT NOT NULL,
        doi TEXT NOT NULL DEFAULT '',
        pmid TEXT NOT NULL DEFAULT '',
        pmcid TEXT NOT NULL DEFAULT '',
        arxiv_id TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL DEFAULT '',
        entry_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (papers_dir, bib_key)
      );

      CREATE INDEX IF NOT EXISTS idx_lit_ledger_doi ON literature_ledger_entries (papers_dir, doi);
      CREATE INDEX IF NOT EXISTS idx_lit_ledger_pmcid ON literature_ledger_entries (papers_dir, pmcid);
      CREATE INDEX IF NOT EXISTS idx_lit_ledger_arxiv ON literature_ledger_entries (papers_dir, arxiv_id);
      CREATE INDEX IF NOT EXISTS idx_lit_ledger_sha ON literature_ledger_entries (papers_dir, sha256);

      CREATE TABLE IF NOT EXISTS literature_negative_cache (
        record_key TEXT NOT NULL,
        entitlement_scope TEXT NOT NULL,
        institution_identity TEXT NOT NULL,
        auth_epoch INTEGER NOT NULL,
        access_state TEXT NOT NULL,
        reason TEXT,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (record_key, entitlement_scope, institution_identity, auth_epoch)
      );

      CREATE TABLE IF NOT EXISTS literature_institution_epochs (
        school_id TEXT PRIMARY KEY,
        auth_epoch INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    // Connections are closed immediately after each operation via `withDb`
    // so Windows file handles and WAL locks are never leaked across turns/tests.
  }

  getMeta(key: string): string | null {
    return this.withDb((db) => {
      const row = db
        .prepare('SELECT value FROM literature_meta WHERE key = ?')
        .get(key) as { value?: string } | undefined;
      return typeof row?.value === 'string' ? row.value : null;
    });
  }

  setMeta(key: string, value: string): void {
    this.withDb((db) => {
      db.prepare(
        'INSERT INTO literature_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(key, value);
    });
  }

  // ─── Institution Auth Epoch ───

  getInstitutionAuthEpoch(schoolId: string): number {
    const key = schoolId.trim().toLowerCase() || 'default';
    return this.withDb((db) => {
      const row = db
        .prepare('SELECT auth_epoch FROM literature_institution_epochs WHERE school_id = ?')
        .get(key) as { auth_epoch?: number } | undefined;
      if (typeof row?.auth_epoch === 'number') {
        return row.auth_epoch;
      }
      const nowIso = new Date().toISOString();
      db.prepare(
        'INSERT OR IGNORE INTO literature_institution_epochs (school_id, auth_epoch, updated_at) VALUES (?, 1, ?)',
      ).run(key, nowIso);
      return 1;
    });
  }

  bumpInstitutionAuthEpoch(schoolId: string): number {
    const key = schoolId.trim().toLowerCase() || 'default';
    return this.withDb((db) => {
      const row = db
        .prepare('SELECT auth_epoch FROM literature_institution_epochs WHERE school_id = ?')
        .get(key) as { auth_epoch?: number } | undefined;
      const next = (typeof row?.auth_epoch === 'number' ? row.auth_epoch : 1) + 1;
      const nowIso = new Date().toISOString();
      db.prepare(
        'INSERT INTO literature_institution_epochs (school_id, auth_epoch, updated_at) VALUES (?, ?, ?) ON CONFLICT(school_id) DO UPDATE SET auth_epoch = excluded.auth_epoch, updated_at = excluded.updated_at',
      ).run(key, next, nowIso);
      return next;
    });
  }

  // ─── Fine-Grained Negative Cache ───

  recordNegativeCache(entry: {
    recordKey: string;
    entitlementScope: string;
    institutionIdentity: string;
    authEpoch: number;
    accessState: LiteratureAccessState | string;
    reason?: string;
    ttlMs?: number;
  }): void {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + Math.max(1_000, entry.ttlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS);
    this.withDb((db) => {
      db.prepare(
        `INSERT INTO literature_negative_cache (
           record_key, entitlement_scope, institution_identity, auth_epoch,
           access_state, reason, created_at_ms, expires_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(record_key, entitlement_scope, institution_identity, auth_epoch)
         DO UPDATE SET
           access_state = excluded.access_state,
           reason = excluded.reason,
           created_at_ms = excluded.created_at_ms,
           expires_at_ms = excluded.expires_at_ms`,
      ).run(
        entry.recordKey.trim().toLowerCase(),
        entry.entitlementScope.trim().toLowerCase(),
        entry.institutionIdentity.trim().toLowerCase() || 'default',
        entry.authEpoch,
        entry.accessState,
        entry.reason ?? null,
        nowMs,
        expiresAtMs,
      );
    });
  }

  getNegativeCache(query: NegativeCacheKey): NegativeCacheEntry | null {
    const nowMs = Date.now();
    return this.withDb((db) => {
      const row = db
        .prepare(
          `SELECT record_key, entitlement_scope, institution_identity, auth_epoch,
                  access_state, reason, created_at_ms, expires_at_ms
           FROM literature_negative_cache
           WHERE record_key = ? AND entitlement_scope = ? AND institution_identity = ? AND auth_epoch = ?`,
        )
        .get(
          query.recordKey.trim().toLowerCase(),
          query.entitlementScope.trim().toLowerCase(),
          query.institutionIdentity.trim().toLowerCase() || 'default',
          query.authEpoch,
        ) as
        | {
            record_key: string;
            entitlement_scope: string;
            institution_identity: string;
            auth_epoch: number;
            access_state: string;
            reason: string | null;
            created_at_ms: number;
            expires_at_ms: number;
          }
        | undefined;

      if (!row) return null;
      if (row.expires_at_ms <= nowMs) {
        db.prepare(
          `DELETE FROM literature_negative_cache
           WHERE record_key = ? AND entitlement_scope = ? AND institution_identity = ? AND auth_epoch = ?`,
        ).run(
          row.record_key,
          row.entitlement_scope,
          row.institution_identity,
          row.auth_epoch,
        );
        return null;
      }
      return {
        recordKey: row.record_key,
        entitlementScope: row.entitlement_scope,
        institutionIdentity: row.institution_identity,
        authEpoch: row.auth_epoch,
        accessState: row.access_state,
        ...(row.reason ? { reason: row.reason } : {}),
        createdAtMs: row.created_at_ms,
        expiresAtMs: row.expires_at_ms,
      };
    });
  }

  // ─── Source Attempts Audit ───

  recordSourceAttempt(attempt: Omit<LiteratureSourceAttemptRecord, 'id'>): void {
    this.withDb((db) => {
      db.prepare(
        `INSERT INTO literature_source_attempts (
           job_id, item_id, stage, source_name, auth_epoch, http_status,
           access_state, outcome, reason, attempted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        attempt.jobId,
        attempt.itemId,
        attempt.stage,
        attempt.sourceName,
        attempt.authEpoch,
        attempt.httpStatus ?? null,
        attempt.accessState ?? null,
        attempt.outcome,
        attempt.reason ?? null,
        attempt.attemptedAt,
      );
    });
  }

  listSourceAttempts(jobId: string, itemId?: string): LiteratureSourceAttemptRecord[] {
    return this.withDb((db) => {
      const rows = (
        itemId
          ? db
              .prepare(
                `SELECT id, job_id, item_id, stage, source_name, auth_epoch, http_status,
                        access_state, outcome, reason, attempted_at
                 FROM literature_source_attempts
                 WHERE job_id = ? AND item_id = ? ORDER BY id ASC`,
              )
              .all(jobId, itemId)
          : db
              .prepare(
                `SELECT id, job_id, item_id, stage, source_name, auth_epoch, http_status,
                        access_state, outcome, reason, attempted_at
                 FROM literature_source_attempts
                 WHERE job_id = ? ORDER BY id ASC`,
              )
              .all(jobId)
      ) as Array<{
        id: number;
        job_id: string;
        item_id: string;
        stage: LiteratureSourceAttemptRecord['stage'];
        source_name: string;
        auth_epoch: number;
        http_status: number | null;
        access_state: LiteratureAccessState | null;
        outcome: LiteratureSourceAttemptRecord['outcome'];
        reason: string | null;
        attempted_at: string;
      }>;

      return rows.map((r) => ({
        id: r.id,
        jobId: r.job_id,
        itemId: r.item_id,
        stage: r.stage,
        sourceName: r.source_name,
        authEpoch: r.auth_epoch,
        httpStatus: r.http_status,
        accessState: r.access_state,
        outcome: r.outcome,
        ...(r.reason ? { reason: r.reason } : {}),
        attemptedAt: r.attempted_at,
      }));
    });
  }

  // ─── Jobs & Items Persistence ───

  saveJob(job: LiteratureJobRecord): void {
    this.withDb((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          `INSERT INTO literature_jobs (
             job_id, kind, origin, workspace_dir, papers_dir, session_id,
             status, requires_confirmation, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(job_id) DO UPDATE SET
             status = excluded.status,
             requires_confirmation = excluded.requires_confirmation,
             updated_at = excluded.updated_at`,
        ).run(
          job.jobId,
          job.kind,
          job.origin,
          job.workspaceDir,
          job.papersDir,
          job.sessionId ?? null,
          job.status,
          job.requiresConfirmation ? 1 : 0,
          job.createdAt,
          job.updatedAt,
        );

        if (job.workspaceRoot) db.prepare('INSERT OR REPLACE INTO literature_scope VALUES (?, ?, ?, ?)')
          .run(job.jobId, job.workspaceRoot, job.subpath ?? '', job.schoolId ?? null);
        db.prepare('DELETE FROM literature_job_items WHERE job_id = ?').run(job.jobId);
        const insertItem = db.prepare(
          `INSERT INTO literature_job_items (
             job_id, item_id, sort_order, raw_query, doi, pmid, pmcid, arxiv_id,
             title, authors_json, year_json, journal, publisher, landing_url,
             status, access_state, review_required, auth_epoch, ephemeral_session,
             candidates_json, verification_status, failure_code, failure_message,
             retry_after_iso, local_pdf_path, local_md_path, quarantine_path,
             bib_key, reused_cache, supplements_count, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < job.items.length; i += 1) {
          const it = job.items[i];
          insertItem.run(
            job.jobId,
            it.itemId,
            i,
            it.rawQuery,
            it.doi ?? null,
            it.pmid ?? null,
            it.pmcid ?? null,
            it.arxivId ?? null,
            it.title ?? null,
            it.authors ? JSON.stringify(it.authors) : null,
            it.year !== undefined ? JSON.stringify(it.year) : null,
            it.journal ?? null,
            it.publisher ?? null,
            it.landingUrl ?? null,
            it.status,
            it.accessState ?? null,
            it.reviewRequired ? 1 : 0,
            it.authEpoch ?? null,
            it.ephemeralSession ? 1 : 0,
            it.candidates ? JSON.stringify(it.candidates) : null,
            it.verificationStatus ?? null,
            it.failureCode ?? null,
            it.failureMessage ?? null,
            it.retryAfterIso ?? null,
            it.localPdfPath ?? null,
            it.localMdPath ?? null,
            it.quarantinePath ?? null,
            it.bibKey ?? null,
            it.reusedCache ? 1 : 0,
            it.supplementsCount ?? 0,
            it.updatedAt,
          );
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  loadAllJobs(limit = 100): LiteratureJobRecord[] {
    return this.withDb((db) => {
      const jobRows = db
        .prepare(
          `SELECT job_id, kind, origin, workspace_dir, papers_dir, session_id, root, subpath, school,
                  status, requires_confirmation, created_at, updated_at
           FROM literature_jobs LEFT JOIN literature_scope USING(job_id)
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(limit) as Array<{
        job_id: string;
        kind: LiteratureJobRecord['kind'];
        origin: LiteratureJobRecord['origin'];
        root: string | null; subpath: string; school: string | null;
        workspace_dir: string;
        papers_dir: string;
        session_id: string | null;
        status: LiteratureJobRecord['status'];
        requires_confirmation: number;
        created_at: string;
        updated_at: string;
      }>;

      const itemStmt = db.prepare(
        `SELECT item_id, raw_query, doi, pmid, pmcid, arxiv_id, title, authors_json,
                year_json, journal, publisher, landing_url, status, access_state,
                review_required, auth_epoch, ephemeral_session, candidates_json,
                verification_status, failure_code, failure_message, retry_after_iso,
                local_pdf_path, local_md_path, quarantine_path, bib_key, reused_cache,
                supplements_count, updated_at
         FROM literature_job_items
         WHERE job_id = ?
         ORDER BY sort_order ASC`,
      );

      return jobRows.map((jr) => {
        const itemRows = itemStmt.all(jr.job_id) as Array<Record<string, unknown>>;
        const items: LiteratureJobItem[] = itemRows.map((r) => {
          const item: LiteratureJobItem = {
            itemId: String(r.item_id),
            rawQuery: String(r.raw_query),
            status: r.status as LiteratureJobItem['status'],
            updatedAt: String(r.updated_at),
          };
          if (typeof r.doi === 'string') item.doi = r.doi;
          if (typeof r.pmid === 'string') item.pmid = r.pmid;
          if (typeof r.pmcid === 'string') item.pmcid = r.pmcid;
          if (typeof r.arxiv_id === 'string') item.arxivId = r.arxiv_id;
          if (typeof r.title === 'string') item.title = r.title;
          if (typeof r.authors_json === 'string') {
            try {
              item.authors = JSON.parse(r.authors_json) as string[];
            } catch {
              // ignore
            }
          }
          if (typeof r.year_json === 'string') {
            try {
              item.year = JSON.parse(r.year_json) as number | string | null;
            } catch {
              // ignore
            }
          }
          if (typeof r.journal === 'string') item.journal = r.journal;
          if (typeof r.publisher === 'string') item.publisher = r.publisher;
          if (typeof r.landing_url === 'string') item.landingUrl = r.landing_url;
          if (typeof r.access_state === 'string') {
            item.accessState = r.access_state as LiteratureAccessState;
          }
          if (r.review_required === 1) item.reviewRequired = true;
          if (typeof r.auth_epoch === 'number') item.authEpoch = r.auth_epoch;
          if (r.ephemeral_session === 1) item.ephemeralSession = true;
          if (typeof r.candidates_json === 'string') {
            try {
              item.candidates = JSON.parse(r.candidates_json) as LiteratureJobItem['candidates'];
            } catch {
              // ignore
            }
          }
          if (typeof r.verification_status === 'string') {
            item.verificationStatus = r.verification_status as LiteratureJobItem['verificationStatus'];
          }
          if (typeof r.failure_code === 'string') {
            item.failureCode = r.failure_code as LiteratureJobItem['failureCode'];
          }
          if (typeof r.failure_message === 'string') item.failureMessage = r.failure_message;
          if (typeof r.retry_after_iso === 'string') item.retryAfterIso = r.retry_after_iso;
          if (typeof r.local_pdf_path === 'string') item.localPdfPath = r.local_pdf_path;
          if (typeof r.local_md_path === 'string') item.localMdPath = r.local_md_path;
          if (typeof r.quarantine_path === 'string') item.quarantinePath = r.quarantine_path;
          if (typeof r.bib_key === 'string') item.bibKey = r.bib_key;
          if (r.reused_cache === 1) item.reusedCache = true;
          if (typeof r.supplements_count === 'number' && r.supplements_count > 0) {
            item.supplementsCount = r.supplements_count;
          }
          return item;
        });

        return {
          jobId: jr.job_id,
          kind: jr.kind,
          origin: jr.origin,
          workspaceRoot: jr.root ?? jr.workspace_dir, subpath: jr.subpath ?? "", schoolId: jr.school ?? undefined, batchId: jr.job_id,
          workspaceDir: jr.workspace_dir,
          papersDir: jr.papers_dir,
          ...(jr.session_id ? { sessionId: jr.session_id } : {}),
          status: jr.status,
          requiresConfirmation: jr.requires_confirmation === 1,
          createdAt: jr.created_at,
          updatedAt: jr.updated_at,
          items,
        };
      });
    });
  }

  // ─── Ledger Entries Mirror ───

  upsertLedgerEntries(papersDir: string, entries: readonly LiteratureLedgerEntry[]): void {
    const dirKey = normalizePapersDirKey(papersDir);
    this.withDb((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const stmt = db.prepare(
          `INSERT INTO literature_ledger_entries (
             papers_dir, bib_key, doi, pmid, pmcid, arxiv_id, sha256, entry_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(papers_dir, bib_key) DO UPDATE SET
             doi = excluded.doi,
             pmid = excluded.pmid,
             pmcid = excluded.pmcid,
             arxiv_id = excluded.arxiv_id,
             sha256 = excluded.sha256,
             entry_json = excluded.entry_json,
             updated_at = excluded.updated_at`,
        );
        for (const e of entries) {
          stmt.run(
            dirKey,
            e.bibKey,
            normalizeDoiForCompare(e.doi),
            (e.pmid ?? '').trim(),
            (e.pmcid ?? '').trim().toUpperCase(),
            (e.arxivId ?? '').trim().toLowerCase(),
            (e.sha256 ?? '').trim().toLowerCase(),
            JSON.stringify(e),
            e.updatedAt || new Date().toISOString(),
          );
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  loadLedgerEntries(papersDir: string): LiteratureLedgerEntry[] {
    const dirKey = normalizePapersDirKey(papersDir);
    return this.withDb((db) => {
      const rows = db
        .prepare(
          'SELECT entry_json FROM literature_ledger_entries WHERE papers_dir = ? ORDER BY updated_at ASC',
        )
        .all(dirKey) as Array<{ entry_json: string }>;
      const out: LiteratureLedgerEntry[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.entry_json) as LiteratureLedgerEntry);
        } catch {
          // ignore corrupt row
        }
      }
      return out;
    });
  }

  // ─── Legacy Migration & Startup Crash Reconciliation ───

  migrateLegacyJobsFile(legacyJobsPath: string): {
    migrated: number;
    corruptBackupPath?: string;
  } {
    if (!fs.existsSync(legacyJobsPath)) {
      return { migrated: 0 };
    }
    const existingCount = this.withDb((db) => {
      const row = db
        .prepare('SELECT COUNT(*) AS cnt FROM literature_jobs')
        .get() as { cnt?: number } | undefined;
      return row?.cnt ?? 0;
    });
    if (existingCount > 0 && this.getMeta('legacy_jobs_migrated') === '1') {
      return { migrated: 0 };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyJobsPath, 'utf8')) as {
        jobs?: LiteratureJobRecord[];
      };
      if (parsed && Array.isArray(parsed.jobs)) {
        let count = 0;
        for (const job of parsed.jobs) {
          if (!job || typeof job.jobId !== 'string' || !Array.isArray(job.items)) continue;
          this.saveJob(job);
          count += 1;
        }
        this.setMeta('legacy_jobs_migrated', '1');
        return { migrated: count };
      }
    } catch {
      const backupPath = `${legacyJobsPath}.corrupt.${Date.now()}`;
      try {
        fs.copyFileSync(legacyJobsPath, backupPath);
      } catch {
        // best-effort backup
      }
      this.setMeta('legacy_jobs_migrated', '1');
      return { migrated: 0, corruptBackupPath: backupPath };
    }
    return { migrated: 0 };
  }

  /**
   * Reconcile interrupted downloads and orphan staging files after crash/restart.
   * - Removes orphan `.staging-*.part` and stale `.tmp` files in known `papersDir`s.
   * - If a `downloading` item already has a verified PDF on disk matching its
   *   expected DOI/title, marks it `completed` immediately without re-downloading.
   * - Otherwise safely resets `downloading` -> `queued`.
   */
  reconcileOnStartup(options?: {
    legacyJobsPath?: string;
    onVerifiedOnDisk?: (job: LiteratureJobRecord, item: LiteratureJobItem, pdfPath: string, sha256: string) => void;
  }): CrashReconcileReport {
    const report: CrashReconcileReport = {
      orphanStagingRemoved: 0,
      reconciledCompleted: 0,
      resetToQueued: 0,
      migratedLegacyJobs: 0,
    };

    const legacyPath =
      options?.legacyJobsPath ??
      path.join(this.userDir, 'plugins', 'literature', 'jobs.json');
    const mig = this.migrateLegacyJobsFile(legacyPath);
    report.migratedLegacyJobs = mig.migrated;
    if (mig.corruptBackupPath) {
      report.corruptLegacyBackupPath = mig.corruptBackupPath;
    }

    const jobs = this.loadAllJobs(200);
    const scannedDirs = new Set<string>();
    const nowIso = new Date().toISOString();

    for (const job of jobs) {
      if (job.papersDir && fs.existsSync(job.papersDir) && !scannedDirs.has(job.papersDir)) {
        scannedDirs.add(job.papersDir);
        try {
          for (const entry of fs.readdirSync(job.papersDir)) {
            if (
              (entry.startsWith('.staging-') && entry.endsWith('.part')) ||
              entry.endsWith('.tmp')
            ) {
              try {
                fs.unlinkSync(path.join(job.papersDir, entry));
                report.orphanStagingRemoved += 1;
              } catch {
                // ignore locked file
              }
            }
          }
        } catch {
          // ignore unreadable dir
        }
      }

      let dirty = false;
      for (const item of job.items) {
        if (item.status !== 'downloading') continue;
        dirty = true;
        const matched = this.findVerifiedOnDiskPdfForItem(job.papersDir, item);
        if (matched) {
          item.status = 'completed';
          item.localPdfPath = matched.pdfPath;
          item.verificationStatus = matched.verificationState;
          item.accessState = matched.verificationState === 'verified' ? 'VERIFIED' : 'NEEDS_REVIEW';
          item.reviewRequired = matched.verificationState !== 'verified';
          item.updatedAt = nowIso;
          report.reconciledCompleted += 1;
          options?.onVerifiedOnDisk?.(job, item, matched.pdfPath, matched.sha256);
        } else {
          item.status = 'queued';
          item.updatedAt = nowIso;
          report.resetToQueued += 1;
        }
      }

      if (dirty) {
        job.updatedAt = nowIso;
        this.saveJob(job);
      }
    }

    return report;
  }

  private findVerifiedOnDiskPdfForItem(
    papersDir: string,
    item: LiteratureJobItem,
  ): { pdfPath: string; sha256: string; verificationState: 'verified' | 'unconfirmed' } | null {
    if (!papersDir || !fs.existsSync(papersDir)) return null;
    const candidates: string[] = [];
    if (item.localPdfPath && fs.existsSync(item.localPdfPath)) {
      candidates.push(item.localPdfPath);
    }
    const doiToken = normalizeDoiForCompare(item.doi).replace(/[^a-z0-9._-]+/gi, '_');
    const pmcToken = (item.pmcid ?? '').trim().toUpperCase();
    const arxivToken = (item.arxivId ?? '').trim().replace(/[^a-z0-9._-]+/gi, '_');
    try {
      for (const name of fs.readdirSync(papersDir)) {
        if (!name.toLowerCase().endsWith('.pdf')) continue;
        const lower = name.toLowerCase();
        if (
          (doiToken && lower.includes(doiToken.toLowerCase())) ||
          (pmcToken && name.toUpperCase().includes(pmcToken)) ||
          (arxivToken && lower.includes(arxivToken.toLowerCase()))
        ) {
          const full = path.join(papersDir, name);
          if (!candidates.includes(full)) candidates.push(full);
        }
      }
    } catch {
      return null;
    }

    for (const pdfPath of candidates) {
      try {
        const buf = fs.readFileSync(pdfPath);
        const verdict = verifyPdfContent(buf, {
          doi: item.doi,
          title: item.title,
          pmid: item.pmid,
          pmcid: item.pmcid,
          arxivId: item.arxivId,
          authors: item.authors,
          year: item.year,
        });
        if (
          verdict.binaryValid &&
          verdict.archivable &&
          verdict.sha256 &&
          (verdict.verificationState === 'verified' || verdict.verificationState === 'unconfirmed')
        ) {
          return {
            pdfPath,
            sha256: verdict.sha256,
            verificationState: verdict.verificationState,
          };
        }
      } catch {
        // ignore unreadable candidate
      }
    }
    return null;
  }
}

const sqliteStoreByUserDir = new Map<string, LiteratureSqliteStore>();

export function getLiteratureSqliteStore(userDir = getAgenTeamUserDir()): LiteratureSqliteStore {
  const key = path.resolve(userDir).toLowerCase();
  let store = sqliteStoreByUserDir.get(key);
  if (!store) {
    store = new LiteratureSqliteStore(userDir);
    sqliteStoreByUserDir.set(key, store);
  }
  return store;
}

export function closeAllLiteratureSqliteStores(): void {
  for (const store of sqliteStoreByUserDir.values()) {
    store.close();
  }
  sqliteStoreByUserDir.clear();
}
