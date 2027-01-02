import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

import {
  getLiteratureConfigPath,
  isInstitutionBrowserSessionReady,
  readLiteratureConfig,
  readLiteratureConfigInternal,
  writeLiteratureConfig,
} from './literature-config';
import { handleLiteratureRoutes } from './literature-routes';
import { verifyPdfContent } from './literature-verifier';
import { LiteratureLedgerService } from './literature-ledger';
import { LiteratureJobQueueService } from './literature-queue';

function buildSyntheticPdfBuffer(bodyText: string, pageCount = 3): Buffer {
  const pages = Array.from({ length: pageCount }, () => '/Type /Page').join('\n');
  const content = `%PDF-1.7\n1 0 obj\n<< ${pages} >>\nendobj\n2 0 obj\n(${bodyText}) Tj\nendobj\n`;
  const padSize = Math.max(0, 9000 - content.length);
  const padding = ' '.repeat(padSize);
  return Buffer.from(`${content}${padding}\n%%EOF\n`, 'latin1');
}

function claimPdf(text: string): Buffer {
  const stream = 'BT /F 12 Tf 50 700 Td (' + text + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    ...Array(2).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 5 0 R >> >> /Contents 6 0 R >>'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let pdf = '%PDF-1.7\n';
  let xref = 'xref\n0 7\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    xref += String(pdf.length).padStart(10,'0') + ' 00000 n \n';
    pdf += (i+1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  pdf += ' '.repeat(9000) + '\n';
  return Buffer.from(pdf + xref + 'trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n' + pdf.length + '\n%%EOF\n');
}

describe('Literature v3 Stage A (#137-A) core behavioral contracts', () => {
  describe('1. Global Sidecar exclusivity & Session Sidecar loopback forwarding', () => {
    it('forwards /api/plugins/literature/* from Session Sidecar to Global Sidecar without local DB/config writes', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-session-fwd-'));
      try {
        const received: Array<{ url: string; method: string; forwarded: string | null }> = [];
        const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          received.push({
            url: reqUrl,
            method: init?.method ?? 'GET',
            forwarded: headers.get('x-agenteam-literature-forwarded'),
          });
          return new Response(
            JSON.stringify({ success: true, forwardedFromGlobal: true, config: { defaultDiscipline: 'all' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        });

        writeFileSync(join(userDir, 'sidecar.port'), '45678\n', 'utf8');
        const req = new Request('http://127.0.0.1:41111/api/plugins/literature/config', {
          method: 'GET',
          headers: { Origin: 'http://127.0.0.1:1420' },
        });
        const resp = await handleLiteratureRoutes(req, new URL(req.url), {
          userDir,
          fetchImpl: mockFetch as typeof fetch,
          isGlobalExecutor: false,
        });

        expect(resp).not.toBeNull();
        expect(resp!.status).toBe(200);
        const data = (await resp!.json()) as { forwardedFromGlobal?: boolean };
        expect(data.forwardedFromGlobal).toBe(true);
        expect(received).toHaveLength(1);
        expect(received[0].url).toBe('http://127.0.0.1:45678/api/plugins/literature/config');
        expect(received[0].forwarded).toBe('1');
        // Session Sidecar must never initialize SQLite or config files locally
        expect(existsSync(join(userDir, 'plugins', 'literature', 'literature.sqlite'))).toBe(false);
        expect(existsSync(join(userDir, 'plugins', 'literature', 'config.json'))).toBe(false);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('rejects forwarding loops with 508 and fails closed with 503 when Global Sidecar is unavailable', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-session-err-'));
      try {
        const loopReq = new Request('http://127.0.0.1:41111/api/plugins/literature/config', {
          method: 'GET',
          headers: { 'X-AgenTeam-Literature-Forwarded': '1' },
        });
        const loopResp = await handleLiteratureRoutes(loopReq, new URL(loopReq.url), {
          userDir,
          isGlobalExecutor: false,
        });
        expect(loopResp!.status).toBe(508);
        const loopBody = (await loopResp!.json()) as { code?: string };
        expect(loopBody.code).toBe('FORWARD_LOOP_DETECTED');

        // No sidecar.port present -> fail-closed 503
        const offlineReq = new Request('http://127.0.0.1:41111/api/plugins/literature/config', {
          method: 'GET',
        });
        const offlineResp = await handleLiteratureRoutes(offlineReq, new URL(offlineReq.url), {
          userDir,
          isGlobalExecutor: false,
        });
        expect(offlineResp!.status).toBe(503);
        const offlineBody = (await offlineResp!.json()) as { code?: string };
        expect(offlineBody.code).toBe('GLOBAL_SIDECAR_UNAVAILABLE');
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. Keychain vault integration & zero plaintext secrets on disk', () => {
    it('strips all API keys from config.json on write, returns last4 on GET, and supports ieeeApiKey', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-keychain-'));
      try {
        const putReq = new Request('http://127.0.0.1:45678/api/plugins/literature/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'scientist@univ.edu',
            openAlexApiKey: 'oa-secret-9988',
            tdm: {
              elsevierApiKey: 'els-secret-1122',
              ieeeApiKey: 'ieee-secret-3344',
            },
          }),
        });
        const putResp = await handleLiteratureRoutes(putReq, new URL(putReq.url), { userDir });
        expect(putResp!.status).toBe(200);

        const diskRaw = readFileSync(getLiteratureConfigPath(userDir), 'utf8');
        expect(diskRaw).toContain('scientist@univ.edu');
        // Zero plaintext secrets allowed in config.json!
        expect(diskRaw).not.toContain('oa-secret-9988');
        expect(diskRaw).not.toContain('els-secret-1122');
        expect(diskRaw).not.toContain('ieee-secret-3344');

        const getResp = await handleLiteratureRoutes(
          new Request('http://127.0.0.1:45678/api/plugins/literature/config', { method: 'GET' }),
          new URL('http://127.0.0.1:45678/api/plugins/literature/config'),
          { userDir },
        );
        const getBody = (await getResp!.json()) as {
          secrets: Record<string, { configured: boolean; last4?: string }>;
        };
        expect(getBody.secrets.openAlexApiKey).toMatchObject({ configured: true, last4: '9988' });
        expect(getBody.secrets.elsevierApiKey).toMatchObject({ configured: true, last4: '1122' });
        expect(getBody.secrets.ieeeApiKey).toMatchObject({ configured: true, last4: '3344' });

        // Internal reader retrieves secrets from vault
        const internal = readLiteratureConfigInternal(userDir).config;
        expect(internal.openAlexApiKey).toBe('oa-secret-9988');
        expect(internal.tdm?.elsevierApiKey).toBe('els-secret-1122');
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('migrates legacy plaintext config.json only via durable vault/Rust keychain and never deletes disk plaintext on ephemeral memory read', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-keychain-mig-'));
      try {
        const cfgPath = getLiteratureConfigPath(userDir);
        mkdirSync(join(userDir, 'plugins', 'literature'), { recursive: true });
        writeFileSync(
          cfgPath,
          JSON.stringify({
            email: 'legacy@univ.edu',
            ncbiApiKey: 'legacy-ncbi-7788',
          }),
          'utf8',
        );

        // P0-1 regression: sync read with default ephemeral memory cache MUST NOT wipe disk plaintext!
        const loadedSync = readLiteratureConfig(userDir);
        expect(loadedSync.secrets.ncbiApiKey).toMatchObject({ configured: true, last4: '7788' });
        expect(readFileSync(cfgPath, 'utf8')).toContain('legacy-ncbi-7788');

        // Durable Rust Keychain bridge migrates, verifies, and only then purges disk plaintext
        const rustStore: Record<string, string> = {};
        const mockMgmtApi = vi.fn(async (apiPath: string, method?: string, body?: Record<string, unknown>) => {
          if (apiPath === '/api/internal/literature/secrets/migrate' && method === 'POST') {
            const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
            if (typeof raw.ncbiApiKey === 'string') {
              rustStore.ncbiApiKey = raw.ncbiApiKey;
              delete raw.ncbiApiKey;
              writeFileSync(cfgPath, JSON.stringify(raw, null, 2), 'utf8');
            }
            return { ok: true, report: { keychainAvailable: true, migratedFields: ['ncbiApiKey'], failedFields: [], purgedPlaintext: true } };
          }
          if (apiPath === '/api/internal/literature/secrets/update' && method === 'POST') {
            const setObj = (body?.set ?? {}) as Record<string, string>;
            for (const [k, v] of Object.entries(setObj)) rustStore[k] = v;
            const delArr = (body?.delete ?? []) as string[];
            for (const k of delArr) delete rustStore[k];
            return { ok: true, keychainAvailable: true, secrets: {} };
          }
          if (apiPath === '/api/internal/literature/secrets' && method === 'GET') {
            return { ok: true, secrets: { ...rustStore } };
          }
          return { ok: false, error: 'unexpected' };
        });

        const cfgMod = (await import('./literature-config')) as Record<string, unknown>;
        expect(typeof cfgMod.ensureLiteratureSecretsHydrated).toBe('function');
        const ensureHydrated = cfgMod.ensureLiteratureSecretsHydrated as (
          u: string,
          o?: { managementApiFn?: typeof mockMgmtApi; force?: boolean },
        ) => Promise<boolean>;
        const resetCache = cfgMod.resetLiteratureMemorySecretCacheForTest as (u: string) => void;

        await ensureHydrated(userDir, { managementApiFn: mockMgmtApi, force: true });
        expect(readFileSync(cfgPath, 'utf8')).not.toContain('legacy-ncbi-7788');
        expect(rustStore.ncbiApiKey).toBe('legacy-ncbi-7788');

        // Simulate process restart (wipe in-memory cache) and re-hydrate from Rust vault
        resetCache(userDir);
        await ensureHydrated(userDir, { managementApiFn: mockMgmtApi, force: true });
        expect(readLiteratureConfigInternal(userDir).config.ncbiApiKey).toBe('legacy-ncbi-7788');

        // When vault fails on write, fail closed without writing plaintext to config.json
        const failingVault = {
          isAvailable: () => false,
          isDurable: () => true,
          getSecrets: () => ({ ok: false, secrets: {} }),
          updateSecrets: () => ({ ok: false, secrets: {}, error: 'KEYCHAIN_UNAVAILABLE' }),
        };
        expect(() =>
          writeLiteratureConfig(
            { email: 'legacy@univ.edu', openAlexApiKey: 'must-not-hit-disk-5566' },
            userDir,
            { secretVault: failingVault },
          ),
        ).toThrow(/KEYCHAIN_UNAVAILABLE/);
        expect(readFileSync(cfgPath, 'utf8')).not.toContain('must-not-hit-disk-5566');
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });
  });

  describe('3. node:sqlite persistence & crash recovery reconciliation', () => {
    it('reconciles downloading items against on-disk verified PDF without re-downloading and cleans orphan staging files', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-sqlite-'));
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-ws-'));
      try {
        const mod = (await import('./literature-sqlite')) as Record<string, unknown>;
        expect(typeof mod.LiteratureSqliteStore).toBe('function');

        const papersDir = join(workspaceDir, 'papers');
        mkdirSync(papersDir, { recursive: true });
        // Simulate orphan staging file left by crash
        const orphanPart = join(papersDir, '.staging-crash-1234.part');
        writeFileSync(orphanPart, 'partial-bytes', 'utf8');

        // Simulate a paper whose PDF finished writing before crash
        const finishedPdf = join(papersDir, '2025_Doe_10.1038_target.2025.001.pdf');
        writeFileSync(
          finishedPdf,
          buildSyntheticPdfBuffer('Target Breakthrough Paper DOI: 10.1038/target.2025.001'),
        );

        // Seed legacy jobs.json with two downloading items: one already on disk, one still missing
        const litDir = join(userDir, 'plugins', 'literature');
        mkdirSync(litDir, { recursive: true });
        writeFileSync(
          join(litDir, 'jobs.json'),
          JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            jobs: [
              {
                jobId: 'litjob_crash_1',
                kind: 'batch',
                origin: 'user_specified',
                workspaceDir,
                papersDir,
                status: 'running',
                requiresConfirmation: false,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                items: [
                  {
                    itemId: 'item_on_disk',
                    rawQuery: '10.1038/target.2025.001',
                    doi: '10.1038/target.2025.001',
                    title: 'Target Breakthrough Paper',
                    status: 'downloading',
                    updatedAt: new Date().toISOString(),
                  },
                  {
                    itemId: 'item_incomplete',
                    rawQuery: '10.1038/missing.2025.002',
                    doi: '10.1038/missing.2025.002',
                    title: 'Missing Paper',
                    status: 'downloading',
                    updatedAt: new Date().toISOString(),
                  },
                ],
              },
            ],
          }),
          'utf8',
        );

        const ledger = new LiteratureLedgerService();
        const executorCalls: string[] = [];
        const queue = new LiteratureJobQueueService({
          userDir,
          ledger,
          executor: async (_job, item) => {
            executorCalls.push(item.itemId);
            return { status: 'failed', failureCode: 'no_legal_free_fulltext' };
          },
        });

        // SQLite DB file must exist
        expect(existsSync(join(litDir, 'literature.sqlite'))).toBe(true);
        // Orphan staging file must be cleaned
        expect(existsSync(orphanPart)).toBe(false);

        const recovered = queue.getJob('litjob_crash_1');
        expect(recovered).not.toBeNull();
        const onDiskItem = recovered!.job.items.find((it) => it.itemId === 'item_on_disk');
        const missingItem = recovered!.job.items.find((it) => it.itemId === 'item_incomplete');
        expect(onDiskItem?.status).toBe('completed');
        expect(missingItem?.status).toBe('queued');
        expect(executorCalls).not.toContain('item_on_disk');
      } finally {
        rmSync(userDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('4. Fixing the 8 v2 broken chains', () => {
    it('resolves 120 DOIs via OpenAlex batch chunking (<=50 per request) with zero truncation', async () => {
      const dois = Array.from({ length: 120 }, (_, i) => `10.1234/paper.${i + 1}`);
      const batchSizes: number[] = [];
      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const filter = url.searchParams.get('filter') ?? '';
        const rawList = filter.replace(/^doi:/, '').split('|').filter(Boolean);
        batchSizes.push(rawList.length);
        const results = rawList.map((d) => ({
          doi: `https://doi.org/${d.replace(/^https?:\/\/doi\.org\//i, '')}`,
          title: `Paper ${d}`,
          publication_year: 2025,
        }));
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const req = new Request('http://127.0.0.1:45678/api/plugins/literature/resolve-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dois }),
      });
      const resp = await handleLiteratureRoutes(req, new URL(req.url), {
        fetchImpl: mockFetch as typeof fetch,
      });
      expect(resp).not.toBeNull();
      expect(resp!.status).toBe(200);
      const data = (await resp!.json()) as {
        resolved: Array<{ doi: string }>;
        unresolved: string[];
      };
      expect(data.resolved).toHaveLength(120);
      expect(data.unresolved).toHaveLength(0);
      expect(batchSizes.every((n) => n <= 50)).toBe(true);
      expect(batchSizes.length).toBe(3);
    });

    it('rejects empty or lock-only browser profile directories as NOT logged in', () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-prof-'));
      try {
        const legacyDir = join(userDir, 'plugins', 'literature', 'browser-profile');
        mkdirSync(legacyDir, { recursive: true });
        // Only a lock file (no cookies / no session metadata) must NOT be treated as logged in!
        writeFileSync(join(legacyDir, 'SingletonLock'), '12345', 'utf8');
        expect(isInstitutionBrowserSessionReady(userDir)).toBe(false);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('tiered PDF verifier rejects References-only DOI false positives, Erratum mismatches, and marks scanned PDFs NEEDS_REVIEW', () => {
      const quarantineDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-quar-'));
      try {
        // Case A: A review paper whose front-matter has DOI 10.1016/j.review.2026.999,
        // while the target DOI 10.1038/target.2025.001 only appears in the References section!
        const reviewText = [
          'A Comprehensive Survey of Neural Decoding Methods',
          'DOI: 10.1016/j.review.2026.999',
          'Abstract: We review recent advances in neural decoding across multiple modalities.',
          'References',
          '[1] Smith et al. (2025) Quantum Catalysis in Organometallics. DOI: 10.1038/target.2025.001.',
        ].join('\n');
        const reviewPdf = buildSyntheticPdfBuffer(reviewText, 12);

        const reviewVerdict = verifyPdfContent(
          reviewPdf,
          {
            doi: '10.1038/target.2025.001',
            title: 'Quantum Catalysis in Organometallics',
          },
          {
            extractedText: reviewText,
            quarantineDir,
            quarantineFileName: 'wrong_review.pdf',
          },
        );
        expect(reviewVerdict.verificationState).toBe('mismatch');
        expect(reviewVerdict.archivable).toBe(false);
        expect(reviewVerdict.quarantinePath).toBeTruthy();

        // Case B: Erratum / Corrigendum downloaded instead of original article
        const erratumText =
          'Erratum to: Quantum Catalysis in Organometallics\nDOI: 10.1038/target.2025.001\nIn the originally published version, Table 2 contained a typo.';
        const erratumPdf = buildSyntheticPdfBuffer(erratumText, 2);
        const erratumVerdict = verifyPdfContent(
          erratumPdf,
          {
            doi: '10.1038/target.2025.001',
            title: 'Quantum Catalysis in Organometallics',
          },
          { extractedText: erratumText },
        );
        expect(erratumVerdict.verificationState).not.toBe('verified');

        // Case C: Pure scanned PDF without text -> unconfirmed + reviewRequired / NEEDS_REVIEW
        const scannedPdf = buildSyntheticPdfBuffer('', 6);
        const scanVerdict = verifyPdfContent(scannedPdf, {
          doi: '10.1038/scan.2025.003',
          title: 'Scanned Historical Paper',
        }) as unknown as {
          verificationState?: string;
          reviewRequired?: boolean;
          accessState?: string;
        };
        expect(scanVerdict.verificationState).toBe('unconfirmed');
        expect(scanVerdict.reviewRequired).toBe(true);
        expect(scanVerdict.accessState).toBe('NEEDS_REVIEW');

        // Case D: HTTP 206 partial PDF.js fragment must be rejected
        const partialVerdict = verifyPdfContent(
          buildSyntheticPdfBuffer('DOI: 10.1038/target.2025.001', 1),
          { doi: '10.1038/target.2025.001' },
          {
            status: 206,
            contentRange: 'bytes 0-9999/500000',
          },
        );
        expect(partialVerdict.binaryValid).toBe(false);
      } finally {
        rmSync(quarantineDir, { recursive: true, force: true });
      }
    });

    it('uses fine-grained authEpoch negative cache that isolates journals and invalidates on epoch bump', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-negcache-'));
      try {
        const { LiteratureSqliteStore } = (await import('./literature-sqlite')) as {
          LiteratureSqliteStore: new (userDir: string) => {
            getInstitutionAuthEpoch(schoolId: string): number;
            bumpInstitutionAuthEpoch(schoolId: string): number;
            recordNegativeCache(entry: {
              recordKey: string;
              entitlementScope: string;
              institutionIdentity: string;
              authEpoch: number;
              accessState: string;
              reason?: string;
              ttlMs?: number;
            }): void;
            getNegativeCache(query: {
              recordKey: string;
              entitlementScope: string;
              institutionIdentity: string;
              authEpoch: number;
            }): { accessState: string } | null;
            close(): void;
          };
        };

        const store = new LiteratureSqliteStore(userDir);
        try {
          const epoch0 = store.getInstitutionAuthEpoch('fudan');
          store.recordNegativeCache({
            recordKey: 'doi:10.1016/j.journal-a.2025.001',
            entitlementScope: 'elsevier:journal-a',
            institutionIdentity: 'fudan',
            authEpoch: epoch0,
            accessState: 'NOT_ENTITLED',
            ttlMs: 15 * 60_000,
          });

          // Paper A is cached as NOT_ENTITLED
          expect(
            store.getNegativeCache({
              recordKey: 'doi:10.1016/j.journal-a.2025.001',
              entitlementScope: 'elsevier:journal-a',
              institutionIdentity: 'fudan',
              authEpoch: epoch0,
            })?.accessState,
          ).toBe('NOT_ENTITLED');

          // Same publisher, different journal B is NOT blocked!
          expect(
            store.getNegativeCache({
              recordKey: 'doi:10.1016/j.journal-b.2025.002',
              entitlementScope: 'elsevier:journal-b',
              institutionIdentity: 'fudan',
              authEpoch: epoch0,
            }),
          ).toBeNull();

          // Bumping authEpoch immediately invalidates old epoch negative cache
          const epoch1 = store.bumpInstitutionAuthEpoch('fudan');
          expect(epoch1).toBeGreaterThan(epoch0);
          expect(
            store.getNegativeCache({
              recordKey: 'doi:10.1016/j.journal-a.2025.001',
              entitlementScope: 'elsevier:journal-a',
              institutionIdentity: 'fudan',
              authEpoch: epoch1,
            }),
          ).toBeNull();
        } finally {
          store.close();
        }
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('archives supplements safely under papers/<stem>/supplements/ and rejects traversal & Windows reserved names', async () => {
      const papersDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-supp-'));
      try {
        const { archivePaperSupplement } = (await import('./literature-supplements')) as {
          archivePaperSupplement: (
            papersDir: string,
            safeStem: string,
            fileName: string,
            data: Buffer,
            meta?: { sourceUrl?: string; mimeType?: string },
          ) => { targetPath: string; manifestPath: string };
        };

        expect(() =>
          archivePaperSupplement(papersDir, '2025_Doe_paper', '../../evil.pdf', Buffer.from('x')),
        ).toThrow();
        expect(() =>
          archivePaperSupplement(papersDir, '2025_Doe_paper', 'CON.pdf', Buffer.from('x')),
        ).toThrow();
        expect(() =>
          archivePaperSupplement(papersDir, '2025_Doe_paper', 'NUL.txt', Buffer.from('x')),
        ).toThrow();

        const res = archivePaperSupplement(
          papersDir,
          '2025_Doe_paper',
          'Table_S1.csv',
          Buffer.from('a,b\n1,2\n'),
          { mimeType: 'text/csv' },
        );
        expect(existsSync(res.targetPath)).toBe(true);
        expect(existsSync(res.manifestPath)).toBe(true);
        expect(res.targetPath).toContain(join('2025_Doe_paper', 'supplements', 'Table_S1.csv'));
      } finally {
        rmSync(papersDir, { recursive: true, force: true });
      }
    });
  });

  describe('5. Bundled playwright-core visible persistent browser engine (1B + 2B + 3A)', () => {
    it('has zero full playwright imports, zero top-level runtime playwright-core imports, and zero retired PMC S3 URLs', () => {
      const browserFile = join(process.cwd(), 'src', 'server', 'plugins', 'literature-browser.ts');
      expect(existsSync(browserFile)).toBe(true);
      const src = readFileSync(browserFile, 'utf8');
      expect(src).not.toMatch(/from\s+['"]playwright['"]/);
      expect(src).not.toMatch(/import\(\s*['"]playwright['"]\s*\)/);
      // No top-level non-type import from playwright-core
      expect(src).not.toMatch(/^import\s+(?!type\b)[^;]*?from\s+['"]playwright-core['"]/m);

      // Zero retired PMC S3 open-data URLs anywhere in literature executor/proxy
      for (const rel of ['literature-executor.ts', 'literature-proxy.ts', 'literature-config.ts']) {
        const content = readFileSync(join(process.cwd(), 'src', 'server', 'plugins', rel), 'utf8');
        expect(content).not.toContain('pmc-oa-opendata.s3.amazonaws.com');
      }
    });

    it('isolates 2B profiles by school x engine, destroys ephemeral profiles on close, and bumps authEpoch on clear', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-2b-'));
      try {
        const {
          LiteratureBrowserEngineManager,
          resolveInstitutionProfileDir,
        } = await import('./literature-browser');
        const { LiteratureSqliteStore } = await import('./literature-sqlite');

        const chromeDir = resolveInstitutionProfileDir(userDir, 'fudan', 'system_chrome', {
          persistence: 'shared',
        });
        const edgeDir = resolveInstitutionProfileDir(userDir, 'fudan', 'system_edge', {
          persistence: 'shared',
        });
        expect(chromeDir).not.toBe(edgeDir);
        expect(chromeDir).toContain(join('profiles', 'fudan', 'system_chrome'));
        expect(edgeDir).toContain(join('profiles', 'fudan', 'system_edge'));

        const sqlite = new LiteratureSqliteStore(userDir);
        try {
          const fakeContext = {
            close: vi.fn(async () => undefined),
          };
          const launchPersistentContext = vi.fn(async () => fakeContext);
          const mgr = new LiteratureBrowserEngineManager({
            userDir,
            sqlite,
            probeOptions: {
              fileExists: (p) => p.toLowerCase().includes('chrome'),
              managedChromiumPath: null,
            },
            browserTypeLoader: async () => ({
              chromium: { launchPersistentContext } as never,
            }),
          });

          // Ephemeral batch profile is destroyed on close
          const eph = await mgr.openVisibleContext({
            schoolId: 'fudan',
            persistence: 'ephemeral',
            batchSessionId: 'batch_xyz',
          });
          expect(existsSync(eph.profileDir)).toBe(true);
          await eph.close();
          expect(existsSync(eph.profileDir)).toBe(false);

          // Shared profile clear removes directory & bumps authEpoch
          const shared = await mgr.openVisibleContext({
            schoolId: 'fudan',
            persistence: 'shared',
          });
          const epochBefore = sqlite.getInstitutionAuthEpoch('fudan');
          const cleared = await mgr.clearInstitutionSession('fudan');
          expect(cleared.authEpochs.fudan).toBeGreaterThan(epochBefore);
          expect(existsSync(shared.profileDir)).toBe(false);
        } finally {
          sqlite.close();
        }
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('probes 1B browser engines in Chrome -> Edge -> Managed Chromium order across win32/darwin/linux and fails structured when all missing', async () => {
      const { probeAvailableBrowserEngines } = (await import('./literature-browser')) as {
        probeAvailableBrowserEngines: (opts?: {
          platform?: NodeJS.Platform;
          fileExists?: (p: string) => boolean;
          managedChromiumPath?: string | null;
        }) => { selected: { engine: string } | null; errorCode?: string; probes: Array<{ engine: string; available: boolean }> };
      };

      const winEdge = probeAvailableBrowserEngines({
        platform: 'win32',
        fileExists: (p) => p.toLowerCase().includes('msedge.exe'),
        managedChromiumPath: '/managed/chrome',
      });
      expect(winEdge.selected?.engine).toBe('system_edge');

      const macEdge = probeAvailableBrowserEngines({
        platform: 'darwin',
        fileExists: (p) => p.includes('Microsoft Edge'),
        managedChromiumPath: '/managed/chrome',
      });
      expect(macEdge.selected?.engine).toBe('system_edge');

      const linuxEdge = probeAvailableBrowserEngines({
        platform: 'linux',
        fileExists: (p) => p.includes('microsoft-edge'),
        managedChromiumPath: '/managed/chrome',
      });
      expect(linuxEdge.selected?.engine).toBe('system_edge');

      const none = probeAvailableBrowserEngines({
        platform: 'linux',
        fileExists: () => false,
        managedChromiumPath: null,
      });
      expect(none.selected).toBeNull();
      expect(none.errorCode).toBe('BROWSER_KERNEL_UNAVAILABLE');
    });

    it('enforces 3A platform capabilities (blocks CNKI/Wanfang/VIP bulk auto-download) and 8-state classification', async () => {
      const { getPlatformCapabilities, classifyBrowserPageAccessState } = (await import(
        './literature-browser'
      )) as {
        getPlatformCapabilities: (hostOrPlatform: string) => {
          automatedDownload: boolean;
          bulkDownload: boolean;
          download: boolean;
        };
        classifyBrowserPageAccessState: (input: {
          url: string;
          httpStatus?: number;
          bodyText?: string;
          hasActiveSession?: boolean;
          isBulkRequest?: boolean;
        }) => string;
      };

      for (const host of ['kns.cnki.net', 'd.wanfangdata.com.cn', 'qikan.cqvip.com']) {
        const cap = getPlatformCapabilities(host);
        expect(cap.automatedDownload).toBe(false);
        expect(cap.bulkDownload).toBe(false);
        expect(cap.download).toBe(true);
        expect(
          classifyBrowserPageAccessState({
            url: `https://${host}/article/123`,
            isBulkRequest: true,
          }),
        ).toBe('POLICY_RESTRICTED');
      }

      expect(
        classifyBrowserPageAccessState({
          url: 'https://www.sciencedirect.com/science/article/pii/S123',
          httpStatus: 403,
          bodyText: 'Just a moment... Checking if the site connection is secure (Cloudflare Turnstile)',
        }),
      ).toBe('CHALLENGE_REQUIRED');

      expect(
        classifyBrowserPageAccessState({
          url: 'https://idp.fudan.edu.cn/idp/profile/SAML2/Redirect/SSO',
          httpStatus: 200,
          bodyText: 'Unified Identity Authentication Login',
          hasActiveSession: false,
        }),
      ).toBe('AUTH_REQUIRED');

      expect(
        classifyBrowserPageAccessState({
          url: 'https://idp.fudan.edu.cn/idp/profile/SAML2/Redirect/SSO',
          httpStatus: 200,
          bodyText: 'Session expired, please sign in again',
          hasActiveSession: true,
        }),
      ).toBe('AUTH_EXPIRED');

      expect(
        classifyBrowserPageAccessState({
          url: 'https://www.nature.com/articles/s41586-025-00001-1',
          httpStatus: 403,
          bodyText: 'Your institution does not have access. Purchase this article.',
          hasActiveSession: true,
        }),
      ).toBe('NOT_ENTITLED');
    });

    it('supports Cloudflare fallback local file claim with PDF verification and mismatch quarantine', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-claim-u-'));
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-claim-w-'));
      const downloadDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-claim-d-'));
      try {
        const ledger = new LiteratureLedgerService();
        const queue = new LiteratureJobQueueService({ userDir, ledger });
        const created = await queue.createJob({
          kind: 'single',
          workspaceDir,
          items: [
            {
              itemId: 'item_cf',
              rawQuery: '10.1038/target.2025.001',
              doi: '10.1038/target.2025.001',
              title: 'Quantum Catalysis in Organometallics',
              requiresInstitutionLogin: true,
            },
          ],
        });

        // 1. Claiming a wrong paper must be quarantined and rejected
        const wrongFile = join(downloadDir, 'wrong.pdf');
        writeFileSync(
          wrongFile,
          claimPdf('Totally Different Study DOI: 10.1016/j.other.2025.999'),
        );
        const badReq = new Request(
          `http://127.0.0.1:45678/api/plugins/literature/jobs/${created.job.jobId}/claim-file`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ itemId: 'item_cf', filePath: wrongFile }),
          },
        );
        const badResp = await handleLiteratureRoutes(badReq, new URL(badReq.url), {
          userDir,
          ledger,
          jobQueue: queue,
        });
        expect(badResp).not.toBeNull();
        expect(badResp!.status).toBe(422);
        const badBody = (await badResp!.json()) as { failureCode?: string };
        expect(badBody.failureCode).toBe('content_mismatch');
        // Original user file must NOT be deleted
        expect(existsSync(wrongFile)).toBe(true);

        // 2. Claiming the right PDF verifies, copies without deleting original, and updates ledger
        const rightFile = join(downloadDir, 'right.pdf');
        writeFileSync(
          rightFile,
          claimPdf('Quantum Catalysis in Organometallics DOI: 10.1038/target.2025.001'),
        );
        const okReq = new Request(
          `http://127.0.0.1:45678/api/plugins/literature/jobs/${created.job.jobId}/claim-file`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ itemId: 'item_cf', filePath: rightFile }),
          },
        );
        const okResp = await handleLiteratureRoutes(okReq, new URL(okReq.url), {
          userDir,
          ledger,
          jobQueue: queue,
        });
        expect(okResp!.status).toBe(200);
        const okBody = (await okResp!.json()) as { success: boolean; job: { items: Array<{ status: string }> } };
        expect(okBody.success).toBe(true);
        expect(okBody.job.items[0].status).toBe('completed');
        expect(existsSync(rightFile)).toBe(true);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
        rmSync(downloadDir, { recursive: true, force: true });
      }
    });
  });

  describe('6. Targeted rework regressions (P1-1, P1-2, P1-3, P2-1/2/5/6/7)', () => {
    it('P1-1: unified startup reconciliation backfills papers/index.json, library.bib, and SQLite ledger', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-u-'));
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-w-'));
      try {
        const papersDir = join(workspaceDir, 'papers');
        mkdirSync(papersDir, { recursive: true });
        const pdfPath = join(papersDir, '2025_Lee_10.1038_reconcile.2025.777.pdf');
        writeFileSync(
          pdfPath,
          buildSyntheticPdfBuffer('Reconciled Breakthrough Study DOI: 10.1038/reconcile.2025.777'),
        );

        const { LiteratureSqliteStore } = await import('./literature-sqlite');
        const store = new LiteratureSqliteStore(userDir);
        const nowIso = new Date().toISOString();
        store.saveJob({
          jobId: 'litjob_p11',
          kind: 'single',
          origin: 'user_specified',
          workspaceDir,
          papersDir,
          status: 'running',
          requiresConfirmation: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          items: [
            {
              itemId: 'item_p11',
              rawQuery: '10.1038/reconcile.2025.777',
              doi: '10.1038/reconcile.2025.777',
              title: 'Reconciled Breakthrough Study',
              status: 'downloading',
              updatedAt: nowIso,
            },
          ],
        });

        const queueMod = (await import('./literature-queue')) as Record<string, unknown>;
        expect(typeof queueMod.initializeGlobalLiteratureQueueOnStartup).toBe('function');
        const initFn = queueMod.initializeGlobalLiteratureQueueOnStartup as (opts: {
          userDir: string;
          ledger: LiteratureLedgerService;
        }) => Promise<LiteratureJobQueueService>;

        const ledger = new LiteratureLedgerService();
        const queue = await initFn({ userDir, ledger });
        expect(queue.getJob('litjob_p11')?.job.items[0].status).toBe('completed');
        expect(existsSync(join(papersDir, 'index.json'))).toBe(true);
        expect(existsSync(join(papersDir, 'library.bib'))).toBe(true);
        const loaded = await ledger.load(papersDir);
        expect(loaded.index.entries.some((e) => e.doi === '10.1038/reconcile.2025.777')).toBe(true);
        expect(store.loadLedgerEntries(papersDir).some((e) => e.doi === '10.1038/reconcile.2025.777')).toBe(true);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('P1-2: OpenAlex batch resolve surfaces HTTP 429 with partial/rateLimited/retryAfter/resumeFromOffset/unqueriedDois instead of swallowing', async () => {
      const dois = Array.from({ length: 120 }, (_, i) => `10.5555/rate.${i + 1}`);
      let callCount = 0;
      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        callCount += 1;
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const filter = url.searchParams.get('filter') ?? '';
        const rawList = filter.replace(/^doi:/, '').split('|').filter(Boolean);
        if (callCount === 2) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '60' },
          });
        }
        const results = rawList.map((d) => ({
          doi: `https://doi.org/${d.replace(/^https?:\/\/doi\.org\//i, '')}`,
          title: `Paper ${d}`,
          publication_year: 2025,
        }));
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const req = new Request('http://127.0.0.1:45678/api/plugins/literature/resolve-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dois }),
      });
      const resp = await handleLiteratureRoutes(req, new URL(req.url), {
        fetchImpl: mockFetch as typeof fetch,
      });
      expect(resp!.status).toBe(200);
      const data = (await resp!.json()) as {
        partial?: boolean;
        rateLimited?: boolean;
        retryAfterSeconds?: number;
        resumeFromOffset?: number;
        resolved: unknown[];
        unresolved: string[];
        unqueriedDois?: string[];
        failedBatches?: Array<{ status: number }>;
      };
      expect(data.partial).toBe(true);
      expect(data.rateLimited).toBe(true);
      expect(data.retryAfterSeconds).toBe(60);
      expect(data.resumeFromOffset).toBe(50);
      expect(data.resolved).toHaveLength(50);
      expect(data.unqueriedDois).toHaveLength(70);
      expect(data.unresolved).toHaveLength(0);
      expect(data.failedBatches?.[0]?.status).toBe(429);
      // Must stop after 429 rather than hammering batch 3
      expect(callCount).toBe(2);
    });

    it('P1-3 + P2-2: inflates real /FlateDecode PDF streams to catch References-only DOI mismatch without extractedText and rejects HTTP 206 without Content-Range', () => {
      const page1Stream = deflateSync(
        Buffer.from(
          'BT (A Comprehensive Survey of Neural Decoding Methods) Tj T* (DOI: 10.1016/j.review.2026.999) Tj ET',
          'latin1',
        ),
      );
      const page2Stream = deflateSync(
        Buffer.from(
          'BT (References) Tj T* ([1] Smith et al. Target Deep Learning Paper. DOI: 10.1038/target.2025.001) Tj ET',
          'latin1',
        ),
      );
      const header = Buffer.from(
        `%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n3 0 obj\n<< /Filter /FlateDecode /Length ${page1Stream.length} >>\nstream\n`,
        'latin1',
      );
      const mid = Buffer.from(
        `\nendstream\nendobj\n4 0 obj\n<< /Filter /FlateDecode /Length ${page2Stream.length} >>\nstream\n`,
        'latin1',
      );
      const uriAnnot = Buffer.from(
        `\nendstream\nendobj\n5 0 obj\n<< /S /URI /URI (https://doi.org/10.1038/target.2025.001) >>\nendobj\n`,
        'latin1',
      );
      const pad = Buffer.from(' '.repeat(9000) + '\n%%EOF\n', 'latin1');
      const flatePdf = Buffer.concat([header, page1Stream, mid, page2Stream, uriAnnot, pad]);

      // Do NOT pass extractedText — production path must inflate /FlateDecode streams!
      const verdict = verifyPdfContent(flatePdf, {
        doi: '10.1038/target.2025.001',
        title: 'Target Deep Learning Paper',
      });
      expect(verdict.verificationState).toBe('mismatch');
      expect(verdict.archivable).toBe(false);

      // P2-2: HTTP 206 without Content-Range MUST be rejected!
      const noRange206 = verifyPdfContent(
        buildSyntheticPdfBuffer('Target Deep Learning Paper DOI: 10.1038/target.2025.001', 2),
        { doi: '10.1038/target.2025.001' },
        { status: 206 },
      );
      expect(noRange206.binaryValid).toBe(false);
    });

    it('P2-5 + P2-6 + P2-7: rejects CONIN$/CONOUT$ supplements, private DNS in open-external, and workspaceDir playwright-core resolution', async () => {
      const papersDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p25-'));
      try {
        const { archivePaperSupplement } = await import('./literature-supplements');
        expect(() =>
          archivePaperSupplement(papersDir, '2025_Doe_paper', 'CONIN$', Buffer.from('x')),
        ).toThrow();
        expect(() =>
          archivePaperSupplement(papersDir, '2025_Doe_paper', 'CONOUT$.txt', Buffer.from('x')),
        ).toThrow();

        const browserMod = (await import('./literature-browser')) as Record<string, unknown>;
        expect(typeof browserMod.validateExternalBrowserUrlAsync).toBe('function');
        const validateAsync = browserMod.validateExternalBrowserUrlAsync as (
          rawUrl: string,
          opts?: { lookupImpl?: (host: string) => Promise<Array<{ address: string }>> },
        ) => Promise<URL>;

        await expect(
          validateAsync('https://rebind.example.edu/paper', {
            lookupImpl: async () => [{ address: '127.0.0.1' }],
          }),
        ).rejects.toThrow(/private|reserved/i);

        await expect(
          validateAsync('https://www.nature.com/articles/s41586-025-00001-1', {
            lookupImpl: async () => [{ address: '151.101.1.69' }],
          }),
        ).resolves.toBeInstanceOf(URL);

        // P2-7: workspaceDir/node_modules/playwright-core must be explicitly rejected
        const { loadBundledPlaywrightChromium, LiteratureBrowserEngineManager } = await import(
          './literature-browser'
        );
        const fakeWorkspace = join(papersDir, 'user-workspace');
        await expect(
          loadBundledPlaywrightChromium({
            workspaceDir: fakeWorkspace,
            resolveFn: () => join(fakeWorkspace, 'node_modules', 'playwright-core', 'index.js'),
          }),
        ).rejects.toThrow(/PLAYWRIGHT_CORE_WORKSPACE_FORBIDDEN/);

        // P2-7: POST /api/plugins/literature/institution/open-login production route wiring
        const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-openlogin-'));
        try {
          const bringToFront = vi.fn(async () => undefined);
          const fakeContext = {
            close: vi.fn(async () => undefined),
            newPage: vi.fn(async () => ({ bringToFront })),
          };
          const mgr = new LiteratureBrowserEngineManager({
            userDir,
            probeOptions: {
              platform: 'linux',
              fileExists: (p) => p.includes('google-chrome'),
              managedChromiumPath: null,
            },
            browserTypeLoader: async () => ({
              chromium: { launchPersistentContext: vi.fn(async () => fakeContext) } as never,
            }),
          });
          const loginReq = new Request(
            'http://127.0.0.1:45678/api/plugins/literature/institution/open-login',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ schoolId: 'pku' }),
            },
          );
          const loginResp = await handleLiteratureRoutes(loginReq, new URL(loginReq.url), {
            userDir,
            browserManager: mgr,
          });
          expect(loginResp!.status).toBe(200);
          expect(bringToFront).toHaveBeenCalledOnce();
          const loginBody = (await loginResp!.json()) as { success: boolean; schoolId: string; engine: string };
          expect(loginBody.success).toBe(true);
          expect(loginBody.schoolId).toBe('pku');
          expect(loginBody.engine).toBe('system_chrome');
          await mgr.shutdown();
        } finally {
          rmSync(userDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(papersDir, { recursive: true, force: true });
      }
    });

    it('bare 403 never suppresses a second probe even with cookies', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p21-u-'));
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p21-w-'));
      try {
        const { createProductionLiteratureItemExecutor } = await import('./literature-executor');
        const { LiteratureSqliteStore } = await import('./literature-sqlite');
        const { LiteratureBrowserEngineManager } = await import('./literature-browser');

        // Configure school + active session cookie artifact
        writeLiteratureConfig(
          {
            institution: {
              schoolId: 'fudan',
              schoolName: 'Fudan University',
              ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
            },
          },
          userDir,
        );
        const profDir = join(userDir, 'plugins', 'literature', 'profiles', 'fudan', 'system_chrome');
        mkdirSync(profDir, { recursive: true });
        writeFileSync(join(profDir, 'Cookies'), 'active-session', 'utf8');

        let paperAProbeCount = 0;
        const mockFetch = vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('api.openalex.org/works/https://doi.org/10.1016%2Fj.journal-a.2025.001')) {
            return new Response(
              JSON.stringify({
                title: 'Unsubscribed Journal A Paper',
                publication_year: 2025,
                primary_location: {
                  landing_page_url: 'https://www.sciencedirect.com/science/article/pii/A001',
                  source: { display_name: 'Journal A', host_organization_name: 'Elsevier' },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('sciencedirect.com/science/article/pii/A001')) {
            paperAProbeCount += 1;
            return new Response('Your institution does not have access. Purchase this article.', {
              status: 403,
              headers: { 'Content-Type': 'text/html' },
            });
          }
          if (url.includes('api.openalex.org/works/https://doi.org/10.1016%2Fj.journal-b.2025.002')) {
            return new Response(
              JSON.stringify({
                title: 'Subscribed Journal B Paper',
                publication_year: 2025,
                best_oa_location: { pdf_url: 'https://www.sciencedirect.com/pdf/B002.pdf' },
                primary_location: {
                  landing_page_url: 'https://www.sciencedirect.com/science/article/pii/B002',
                  source: { display_name: 'Journal B', host_organization_name: 'Elsevier' },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.includes('sciencedirect.com/pdf/B002.pdf')) {
            return new Response(
              new Uint8Array(
                buildSyntheticPdfBuffer('Subscribed Journal B Paper DOI: 10.1016/j.journal-b.2025.002'),
              ),
              { status: 200, headers: { 'Content-Type': 'application/pdf' } },
            );
          }
          return new Response('Not Found', { status: 404 });
        });

        const sqlite = new LiteratureSqliteStore(userDir);
        const ledger = new LiteratureLedgerService({ sqlite });
        const executor = createProductionLiteratureItemExecutor({
          userDir,
          ledger,
          sqlite,
          fetchImpl: mockFetch as typeof fetch,
        });
        const papersDir = join(workspaceDir, 'papers');
        const baseJob = {
          jobId: 'litjob_p21',
          kind: 'batch' as const,
          origin: 'user_specified' as const,
          workspaceDir,
          papersDir,
          status: 'running' as const,
          requiresConfirmation: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          items: [],
        };

        // 1. Paper A hits a bare HTTP 403
        const resA1 = await executor(baseJob, {
          itemId: 'a1',
          rawQuery: '10.1016/j.journal-a.2025.001',
          doi: '10.1016/j.journal-a.2025.001',
          status: 'downloading',
          updatedAt: new Date().toISOString(),
        });
        expect(resA1.failureCode).toBe('institution_manual_required');
        expect(paperAProbeCount).toBe(1);

        // 2. No browser evidence, so retry upstream
        const resA2 = await executor(baseJob, {
          itemId: 'a2',
          rawQuery: '10.1016/j.journal-a.2025.001',
          doi: '10.1016/j.journal-a.2025.001',
          status: 'downloading',
          updatedAt: new Date().toISOString(),
        });
        expect(resA2.failureCode).toBe('institution_manual_required');
        expect(paperAProbeCount).toBe(2);

        // 3. Same publisher Elsevier, different Journal B succeeds cleanly!
        const resB = await executor(baseJob, {
          itemId: 'b1',
          rawQuery: '10.1016/j.journal-b.2025.002',
          doi: '10.1016/j.journal-b.2025.002',
          status: 'downloading',
          updatedAt: new Date().toISOString(),
        });
        expect(resB.status).toBe('completed');

        // 4. Clearing the session still permits a probe
        const mgr = new LiteratureBrowserEngineManager({ userDir, sqlite });
        await mgr.clearInstitutionSession('fudan');
        const resA3 = await executor(baseJob, {
          itemId: 'a3',
          rawQuery: '10.1016/j.journal-a.2025.001',
          doi: '10.1016/j.journal-a.2025.001',
          status: 'downloading',
          updatedAt: new Date().toISOString(),
        });
        expect(resA3.status).not.toBe('completed');
        expect(paperAProbeCount).toBe(3);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });
});
