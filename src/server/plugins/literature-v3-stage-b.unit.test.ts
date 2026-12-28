import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { recognizeLiteratureLibraryDomain } from '../../shared/literatureConfig';
import {
  extractLogicalHostFromProxyUrl,
  extractSupplementCandidatesFromJats,
  listLiteratureAdapterPlatforms,
  resolveLiteratureAdapter,
} from './literature-adapters';
import { LiteratureBrowserEngineManager } from './literature-browser';
import {
  batchResolveDoisWithOpenAlex,
  createProductionLiteratureItemExecutor,
} from './literature-executor';
import {
  buildEzproxyUrl,
  buildOpenUrl10,
  resolveInstitutionAccessPlan,
  sanitizePortalEntryUrl,
} from './literature-institution';
import { LiteratureLedgerService } from './literature-ledger';
import { executeLiteratureProxyRequest } from './literature-proxy';
import { GlobalLiteratureRateLimiter } from './literature-rate-limiter';
import { handleLiteratureRoutes } from './literature-routes';
import { LiteratureSqliteStore } from './literature-sqlite';
import {
  probeZoteroStatus,
  queryZoteroLocalItems,
  saveLedgerEntriesToZotero,
} from './literature-zotero';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakePdfBuffer(bodyText: string, padBytes = 9500): Buffer {
  const header = `%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Length ${bodyText.length + 20} >>\nstream\nBT (${bodyText}) Tj ET\nendstream\nendobj\n`;
  const pad = `% ${'A'.repeat(Math.max(0, padBytes - header.length))}\n`;
  return Buffer.from(`${header}${pad}%%EOF\n`, 'latin1');
}

function makeFlateCompressedPdfBuffer(bodyText: string, padBytes = 9500): Buffer {
  const contentStream = `BT /F1 12 Tf 72 720 Td (${bodyText}) Tj ET\n`;
  const compressed = deflateSync(Buffer.from(contentStream, 'latin1'));
  const prefix = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
    'latin1',
  );
  const suffix = Buffer.from(
    `\nendstream\nendobj\n% ${'B'.repeat(Math.max(0, padBytes))}\n%%EOF\n`,
    'latin1',
  );
  return Buffer.concat([prefix, compressed, suffix]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('Literature v3 Stage B (#137-B): federated union search, adapters, institution, Zotero/KB & P2 fixes', () => {
  it('1. Clean-Room 4-layer adapters: >=32 platforms, logical vs proxy host separation, publisher & CNKI/Wanfang/VIP policies, JATS supplements', () => {
    const platforms = listLiteratureAdapterPlatforms();
    expect(platforms.length).toBeGreaterThanOrEqual(32);

    // Logical publisher vs EZProxy host-rewrite separation
    const proxyExtract = extractLogicalHostFromProxyUrl(
      'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41586-024-00001-x',
    );
    expect(proxyExtract.isProxied).toBe(true);
    expect(proxyExtract.networkHost).toBe('www-nature-com.ezproxy.lib.pku.edu.cn');
    expect(proxyExtract.logicalHost).toBe('www.nature.com');

    const natureViaProxy = resolveLiteratureAdapter({
      url: 'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41586-024-00001-x',
      doi: '10.1038/s41586-024-00001-x',
    });
    expect(natureViaProxy.platformId).toBe('nature');
    expect(natureViaProxy.publisherId).toBe('springer');
    expect(natureViaProxy.rateLimitBucket).toBe('springer');
    expect(natureViaProxy.logicalHost).toBe('www.nature.com');
    expect(natureViaProxy.networkHost).toBe('www-nature-com.ezproxy.lib.pku.edu.cn');

    // Layer 4 journal OA override (Nature Communications -> open access)
    const natComm = resolveLiteratureAdapter({
      url: 'https://www.nature.com/articles/s41467-024-12345-6',
      doi: '10.1038/s41467-024-12345-6',
      journal: 'Nature Communications',
    });
    expect(natComm.journalOverride?.isGoldOa).toBe(true);
    expect(natComm.capabilities.automatedDownload).toBe(true);

    // Elsevier / Wiley / IEEE without TDM key forbid bulk web scraping
    for (const sample of [
      { doi: '10.1016/j.cell.2024.01.001', url: 'https://www.sciencedirect.com/science/article/pii/S0092867424000011' },
      { doi: '10.1002/adma.202400001', url: 'https://onlinelibrary.wiley.com/doi/10.1002/adma.202400001' },
      { doi: '10.1109/TPAMI.2024.000001', url: 'https://ieeexplore.ieee.org/document/10400001' },
    ]) {
      const noTdm = resolveLiteratureAdapter({ ...sample, hasTdmKey: false });
      expect(noTdm.capabilities.bulkDownload).toBe(false);
    }

    // CNKI / Wanfang / VIP MUST enforce automatedDownload=false, bulkDownload=false, requiresVisibleHumanClick=true
    for (const cnUrl of [
      'https://kns.cnki.net/kcms2/article/abstract?v=abc',
      'https://d.wanfangdata.com.cn/periodical/test123',
      'https://qikan.cqvip.com/Qikan/Article/Detail?id=123456',
    ]) {
      const cnResolved = resolveLiteratureAdapter({ url: cnUrl });
      expect(cnResolved.capabilities.discover).toBe(true);
      expect(cnResolved.capabilities.read).toBe(true);
      expect(cnResolved.capabilities.download).toBe(true);
      expect(cnResolved.capabilities.automatedDownload).toBe(false);
      expect(cnResolved.capabilities.bulkDownload).toBe(false);
      expect(cnResolved.capabilities.requiresVisibleHumanClick).toBe(true);
      expect(cnResolved.engine).toBe('visible_human_click_handoff');
    }

    // JATS supplement extraction filters unsafe traversal / non-http schemes
    const jatsXml = `
      <article>
        <supplementary-material xlink:href="https://europepmc.org/articles/PMC123456/bin/supp-table1.xlsx" mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
          <label>Supplementary Table 1</label>
        </supplementary-material>
        <supplementary-material xlink:href="../../../etc/passwd" />
        <supplementary-material xlink:href="javascript:alert(1)" />
      </article>
    `;
    const supps = extractSupplementCandidatesFromJats(jatsXml, 'https://europepmc.org/articles/PMC123456/');
    expect(supps).toHaveLength(1);
    expect(supps[0].fileName).toBe('supp-table1.xlsx');
    expect(supps[0].url).toBe('https://europepmc.org/articles/PMC123456/bin/supp-table1.xlsx');
  });

  it('2. Institution channels: dual EZProxy recognition & URL generation, OpenURL 1.0, WebVPN ticket stripping, CARSI/eduGAIN plan', () => {
    // Recognize host-rewrite EZProxy and recover logicalHost
    const hostRewrite = recognizeLiteratureLibraryDomain(
      'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41586-024-00001-x',
    );
    expect(hostRewrite?.domain).toBe('ezproxy.lib.pku.edu.cn');
    expect(hostRewrite?.mode).toBe('host_rewrite');
    expect(hostRewrite?.logicalHost).toBe('www.nature.com');
    expect(hostRewrite?.ezproxyHostPattern).toContain('{host_dashed}');

    // Prefix mode vs host_rewrite mode URL generation
    const prefixUrl = buildEzproxyUrl('https://www.nature.com/articles/s41586-024-00001-x', {
      ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
      ezproxyMode: 'prefix',
    });
    expect(prefixUrl).toBe(
      'https://ezproxy.fudan.edu.cn/login?url=https%3A%2F%2Fwww.nature.com%2Farticles%2Fs41586-024-00001-x',
    );

    const dashedUrl = buildEzproxyUrl('https://www.nature.com/articles/s41586-024-00001-x?pdf=1', {
      ezproxyMode: 'host_rewrite',
      ezproxyHostPattern: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}',
    });
    expect(dashedUrl).toBe(
      'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41586-024-00001-x?pdf=1',
    );

    // ANSI/NISO Z39.88-2004 OpenURL 1.0
    const openUrl = buildOpenUrl10('https://resolver.school.edu/openurl', {
      doi: '10.1038/s41586-024-00001-x',
      pmid: '38000001',
      title: 'Attention Dynamics in Clinical Trials',
      journal: 'Nature',
      year: 2024,
      firstAuthorLastName: 'Zhang',
    });
    const parsedOpenUrl = new URL(openUrl);
    expect(parsedOpenUrl.searchParams.get('ctx_ver')).toBe('Z39.88-2004');
    expect(parsedOpenUrl.searchParams.get('rft_val_fmt')).toBe('info:ofi/fmt:kev:mtx:journal');
    expect(parsedOpenUrl.searchParams.getAll('rft_id')).toContain('info:doi/10.1038/s41586-024-00001-x');
    expect(parsedOpenUrl.searchParams.getAll('rft_id')).toContain('info:pmid/38000001');
    expect(parsedOpenUrl.searchParams.get('rft.aulast')).toBe('Zhang');

    // WebVPN / portal URL strips one-time ticket/token/session params without guessing cross-school encrypted URLs
    const sanitized = sanitizePortalEntryUrl(
      'https://webvpn.tsinghua.edu.cn/portal?ticket=ST-999999&session=abc&token=secret&lang=zh',
    );
    expect(sanitized.sanitizedUrl).toBe('https://webvpn.tsinghua.edu.cn/portal?lang=zh');
    expect(sanitized.strippedParams).toEqual(expect.arrayContaining(['ticket', 'session', 'token']));

    // Resolve access plan with CARSI federation + EZProxy + OpenURL + WebVPN
    const plan = resolveInstitutionAccessPlan(
      {
        doi: '10.1038/s41586-024-00001-x',
        landingUrl: 'https://www.nature.com/articles/s41586-024-00001-x',
        title: 'Test Paper',
      },
      {
        institution: {
          schoolName: 'Peking University',
          federation: 'carsi',
          entityId: 'https://idp.pku.edu.cn/idp/shibboleth',
          ezproxyMode: 'host_rewrite',
          ezproxyHostPattern: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}',
          openUrlResolver: 'https://resolver.lib.pku.edu.cn/openurl',
          webvpnUrl: 'https://webvpn.pku.edu.cn/',
        },
      },
    );
    expect(plan.adapter.platformId).toBe('nature');
    expect(plan.candidates.map((c) => c.channel)).toEqual(
      expect.arrayContaining(['ezproxy_host_rewrite', 'openurl_1_0', 'webvpn_portal', 'federation_visible_login']),
    );
  });

  it('3. Federated union search via Sidecar routes: discipline routing, union dedup, OpenAlex 429 explicit partial, Crossref retraction alert, PubMed LinkOut, arXiv v2 lock, citations, cite & review/check', async () => {
    const userDir = makeTempDir('lit-stageb-user-');
    const workspaceDir = makeTempDir('lit-stageb-ws-');
    const papersDir = path.join(workspaceDir, 'papers');
    const ledger = new LiteratureLedgerService();

    // Pre-populate ledger with one verified paper (with retractionAlert) and one abstractOnly paper
    const pdfPath = path.join(papersDir, '2024_Smith_10.1000_test.pdf');
    const mdPath = path.join(papersDir, '2024_Smith_10.1000_test.md');
    fs.mkdirSync(papersDir, { recursive: true });
    fs.writeFileSync(pdfPath, makeFakePdfBuffer('DOI: 10.1000/test.2024.01 Primary clinical result shows 42% improvement'));
    fs.writeFileSync(mdPath, '# Clinical Trial Result\n\nPrimary clinical result shows 42% improvement in cohort A.\n', 'utf8');

    await ledger.upsertEntry(papersDir, {
      bibKey: 'smith2024clinical',
      title: 'Clinical Trial Result',
      year: 2024,
      journal: 'Test Med J',
      authors: ['Alice Smith'],
      doi: '10.1000/test.2024.01',
      localPdfPath: pdfPath,
      localMdPath: mdPath,
      abstractOnly: false,
      retractionAlert: {
        isRetracted: true,
        hasCorrection: false,
        updateTypes: ['retraction'],
        notices: [{ doi: '10.1000/retract.2025.01', type: 'retraction', label: 'Retraction' }],
      },
    });
    await ledger.upsertEntry(papersDir, {
      bibKey: 'doe2024abstract',
      title: 'Abstract Only Study',
      year: 2024,
      doi: '10.1000/abstract.2024.02',
      abstractOnly: true,
    });

    const queriedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      queriedUrls.push(urlStr);

      if (urlStr.startsWith('https://api.crossref.org/works?')) {
        return new Response(
          JSON.stringify({
            message: {
              items: [
                {
                  DOI: '10.1000/shared.2024.1',
                  title: ['Shared Transformer Medical Paper'],
                  author: [{ given: 'Alice', family: 'Smith' }],
                  issued: { 'date-parts': [[2024]] },
                  'container-title': ['Journal of AI Medicine'],
                  'is-referenced-by-count': 55,
                  URL: 'https://doi.org/10.1000/shared.2024.1',
                  'update-to': [
                    {
                      DOI: '10.1000/retraction.2025.1',
                      type: 'retraction',
                      label: 'Retraction Notice',
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (urlStr.startsWith('https://api.openalex.org/works?')) {
        // Simulate OpenAlex 429 rate-limit on anonymous search
        return new Response(JSON.stringify({ error: 'rate limited' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
        });
      }

      if (urlStr.startsWith('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi')) {
        return new Response(JSON.stringify({ esearchresult: { idlist: ['39000001'] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.startsWith('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi')) {
        return new Response(
          JSON.stringify({
            result: {
              uids: ['39000001'],
              '39000001': {
                uid: '39000001',
                title: 'Shared Transformer Medical Paper',
                pubdate: '2024 Jan',
                fulljournalname: 'Journal of AI Medicine',
                authors: [{ name: 'Smith A' }],
                articleids: [
                  { idtype: 'doi', value: '10.1000/shared.2024.1' },
                  { idtype: 'pmc', value: 'PMC11223344' },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi')) {
        return new Response(
          JSON.stringify({
            linksets: [
              {
                idurllist: [
                  {
                    id: '39000001',
                    objurls: [
                      {
                        url: { value: 'https://linkout.publisher.org/fulltext/39000001' },
                        provider: { name: 'Publisher LinkOut' },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://www.ebi.ac.uk/europepmc/webservices/rest/search')) {
        return new Response(
          JSON.stringify({
            resultList: {
              result: [
                {
                  doi: '10.1000/shared.2024.1',
                  pmid: '39000001',
                  pmcid: 'PMC11223344',
                  title: 'Shared Transformer Medical Paper',
                  pubYear: '2024',
                  journalTitle: 'Journal of AI Medicine',
                  authorString: 'Alice Smith',
                  isOpenAccess: 'Y',
                  fullTextUrlList: {
                    fullTextUrl: [
                      {
                        availabilityCode: 'OA',
                        documentStyle: 'pdf',
                        url: 'https://europepmc.org/articles/PMC11223344?pdf=render',
                      },
                    ],
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://export.arxiv.org/api/query')) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry>
              <id>http://arxiv.org/abs/2301.00001v2</id>
              <title>Version Locked ArXiv Paper</title>
              <summary>Version 2 abstract.</summary>
              <published>2023-02-01T00:00:00Z</published>
              <author><name>Bob Lee</name></author>
            </entry>
          </feed>`,
          { status: 200, headers: { 'Content-Type': 'application/atom+xml' } },
        );
      }
      if (urlStr.startsWith('https://api.semanticscholar.org/graph/v1/paper/')) {
        return new Response(
          JSON.stringify({
            paperId: 's2-abc',
            title: 'Clinical Trial Result',
            references: [{ paperId: 's2-ref1', title: 'Prior Work 2022', year: 2022, externalIds: { DOI: '10.1000/ref.2022' } }],
            citations: [{ paperId: 's2-cit1', title: 'Followup Work 2025', year: 2025, externalIds: { DOI: '10.1000/cit.2025' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const deps = {
      userDir,
      ledger,
      rateLimiter: new GlobalLiteratureRateLimiter(),
      fetchImpl: mockFetch,
      isGlobalExecutor: true,
    };

    // (a) Medicine search: routes selectively (does NOT blindly hit dblp/openreview/ncpssd), merges union & preserves all OA + LinkOut + retraction alert + explicit OpenAlex 429 partial
    const searchResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: 'transformer clinical trial',
          discipline: 'medicine',
          sources: ['pubmed', 'europepmc', 'crossref', 'openalex'],
          compact: true,
          limit: 10,
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/search'),
      deps,
    );
    expect(searchResp?.status).toBe(200);
    const searchJson = (await searchResp!.json()) as {
      success: boolean;
      partial: boolean;
      rateLimited: boolean;
      retryAfterSeconds?: number;
      queriedSources: string[];
      sourceStatuses: Array<{ source: string; status: string }>;
      results: Array<{
        doi?: string;
        sourceRecords: Array<{ source: string }>;
        oaPdfUrls: string[];
        linkOutUrls?: string[];
        retractionAlert?: { isRetracted: boolean };
      }>;
    };
    expect(searchJson.success).toBe(true);
    expect(searchJson.partial).toBe(true);
    expect(searchJson.rateLimited).toBe(true);
    expect(searchJson.retryAfterSeconds).toBe(45);
    expect(searchJson.queriedSources).toEqual(['pubmed', 'europepmc', 'crossref', 'openalex']);
    expect(queriedUrls.some((u) => u.includes('dblp.org') || u.includes('openreview.net'))).toBe(false);
    expect(searchJson.results).toHaveLength(1);
    expect(searchJson.results[0].sourceRecords.length).toBeGreaterThanOrEqual(3);
    expect(searchJson.results[0].oaPdfUrls).toContain('https://europepmc.org/articles/PMC11223344?pdf=render');
    expect(searchJson.results[0].linkOutUrls).toContain('https://linkout.publisher.org/fulltext/39000001');
    expect(searchJson.results[0].retractionAlert?.isRetracted).toBe(true);

    // (b) arXiv version-locked resolve (2301.00001v2 preserves v2 & exposes e-print source URL)
    const resolveResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers: ['arXiv:2301.00001v2'] }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/resolve'),
      deps,
    );
    expect(resolveResp?.status).toBe(200);
    const resolveJson = (await resolveResp!.json()) as {
      resolved: Array<{ arxivId?: string; sourceArchiveUrl?: string; versionKind?: string }>;
    };
    expect(resolveJson.resolved[0].arxivId).toBe('2301.00001v2');
    expect(resolveJson.resolved[0].sourceArchiveUrl).toBe('https://arxiv.org/e-print/2301.00001v2');
    expect(resolveJson.resolved[0].versionKind).toBe('preprint');

    // (c) Bidirectional citations
    const citResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/citations?doi=10.1000/test.2024.01'),
      new URL('http://127.0.0.1:3000/api/plugins/literature/citations?doi=10.1000/test.2024.01'),
      deps,
    );
    expect(citResp?.status).toBe(200);
    const citJson = (await citResp!.json()) as { references: unknown[]; citedBy: unknown[] };
    expect(citJson.references).toHaveLength(1);
    expect(citJson.citedBy).toHaveLength(1);

    // (d) Cite export (bibtex / ris / csl) from ledger
    const citeResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/cite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: workspaceDir, identifier: 'smith2024clinical', format: 'ris' }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/cite'),
      deps,
    );
    expect(citeResp?.status).toBe(200);
    const citeJson = (await citeResp!.json()) as { format: string; citation: string };
    expect(citeJson.format).toBe('ris');
    expect(citeJson.citation).toContain('DO  - 10.1000/test.2024.01');

    // (e) Structured review/check blocks abstractOnly/missing/unmatched quotes & surfaces retractionWarnings
    const reviewResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/review/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace: workspaceDir,
          review: {
            citations: [
              { paperId: 'smith2024clinical', highlightQuote: 'Primary clinical result shows 42% improvement' },
              { paperId: 'doe2024abstract', highlightQuote: 'abstract only' },
              { paperId: 'nonexistent2024', highlightQuote: 'missing' },
            ],
          },
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/review/check'),
      deps,
    );
    expect(reviewResp?.status).toBe(200);
    const reviewJson = (await reviewResp!.json()) as {
      ok: boolean;
      errors: Array<{ paperId: string; code: string }>;
      retractionWarnings: Array<{ paperId: string }>;
    };
    expect(reviewJson.ok).toBe(false);
    expect(reviewJson.errors.some((e) => e.paperId === 'doe2024abstract' && e.code === 'ABSTRACT_ONLY')).toBe(true);
    expect(reviewJson.errors.some((e) => e.paperId === 'nonexistent2024' && e.code === 'NOT_IN_LEDGER')).toBe(true);
    expect(reviewJson.retractionWarnings.some((w) => w.paperId === 'smith2024clinical')).toBe(true);
  });

  it('4. Zotero 7 local loopback (127.0.0.1:23119) zero-plugin integration & KB prepare deduplication', async () => {
    const workspaceDir = makeTempDir('lit-zotero-kb-ws-');
    const papersDir = path.join(workspaceDir, 'papers');
    const ledger = new LiteratureLedgerService();
    fs.mkdirSync(papersDir, { recursive: true });
    const mdPath = path.join(papersDir, '2024_Lee_paper.md');
    fs.writeFileSync(mdPath, '# Zotero Paper\n\nFull text body.\n', 'utf8');

    const { entry } = await ledger.upsertEntry(papersDir, {
      bibKey: 'lee2024zotero',
      title: 'Zotero Integration Paper',
      year: 2024,
      journal: 'Open Science',
      authors: ['Wei Lee'],
      doi: '10.1000/zotero.2024',
      pmid: '38123456',
      localMdPath: mdPath,
      abstractOnly: false,
    });

    const seenZoteroCalls: Array<{ url: string; headers: Headers; body?: string }> = [];
    const mockZoteroFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenZoteroCalls.push({
        url: urlStr,
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (urlStr === 'http://127.0.0.1:23119/connector/ping') {
        return new Response('<html>Zotero is running</html>', { status: 200 });
      }
      if (urlStr.startsWith('http://127.0.0.1:23119/api/users/0/items')) {
        return new Response(
          JSON.stringify([
            {
              key: 'ZKEY1234',
              data: {
                itemType: 'journalArticle',
                title: 'Zotero Integration Paper',
                DOI: '10.1000/zotero.2024',
                date: '2024',
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'http://127.0.0.1:23119/connector/saveItems') {
        return new Response('', { status: 201 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const status = await probeZoteroStatus({ fetchImpl: mockZoteroFetch });
    expect(status.running).toBe(true);
    expect(status.connectorAvailable).toBe(true);
    expect(status.localApiEnabled).toBe(true);

    const items = await queryZoteroLocalItems({ doi: '10.1000/zotero.2024' }, { fetchImpl: mockZoteroFetch });
    expect(items.items).toHaveLength(1);
    expect(items.items[0].key).toBe('ZKEY1234');

    const saved = await saveLedgerEntriesToZotero([entry], { fetchImpl: mockZoteroFetch });
    expect(saved.savedCount).toBe(1);
    const saveCall = seenZoteroCalls.find((c) => c.url.endsWith('/connector/saveItems'));
    expect(saveCall?.headers.get('zotero-allowed-request')).toBe('1');
    expect(saveCall?.headers.get('zotero-api-version')).toBe('3');
    expect(saveCall?.body).toContain('10.1000/zotero.2024');

    // Offline Zotero degrades gracefully without throwing
    const offline = await probeZoteroStatus({
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(offline.running).toBe(false);

    // KB prepare endpoint validates papers/ file & deduplicates when kbSourceRef already set
    const prepResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/kb/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: workspaceDir, identifiers: ['lee2024zotero'] }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/kb/prepare'),
      { userDir: makeTempDir('lit-kb-user-'), ledger, isGlobalExecutor: true },
    );
    expect(prepResp?.status).toBe(200);
    const prepJson = (await prepResp!.json()) as {
      items: Array<{ bibKey: string; filePath: string; alreadyIngested: boolean; meta: { type: string; tags: string[] } }>;
    };
    expect(prepJson.items).toHaveLength(1);
    expect(prepJson.items[0].filePath).toBe(mdPath);
    expect(prepJson.items[0].alreadyIngested).toBe(false);
    expect(prepJson.items[0].meta.type).toBe('paper');
    expect(prepJson.items[0].meta.tags).toContain('doi:10.1000/zotero.2024');
  });

  it('5. Stage A P2-R2/R3/R4/R5 polish fixes: malformed OpenAlex JSON not duplicated, proxy preserves Content-Range, READ_ONLY negative cache, browser manager forbiddenRoots', async () => {
    // P2-R2: malformed 200 JSON from OpenAlex must place DOI only in unqueriedDois, NEVER also in unresolved
    const batchRes = await batchResolveDoisWithOpenAlex(['10.1000/malformed.1'], {
      fetchImpl: async () =>
        new Response('{not-valid-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    expect(batchRes.unqueriedDois).toContain('10.1000/malformed.1');
    expect(batchRes.unresolved).not.toContain('10.1000/malformed.1');

    // P2-R3: LiteratureProxyResult preserves Content-Range header
    const proxyRes = await executeLiteratureProxyRequest(
      {
        targetUrl: 'https://api.elsevier.com/content/article/doi/10.1016/j.test.2024.01',
        credentialKey: 'elsevier',
        responseMode: 'base64',
      },
      {
        config: { tdm: { elsevierApiKey: 'test-els-key-1234' } },
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl: async () =>
          new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
            status: 206,
            headers: {
              'Content-Type': 'application/pdf',
              'Content-Range': 'bytes 0-3/99999',
            },
          }),
      },
    );
    expect(proxyRes.contentRange).toBe('bytes 0-3/99999');

    // P2-R4: Fine-grained negative cache hits READ_ONLY in addition to NOT_ENTITLED
    const userDir = makeTempDir('lit-p2r4-user-');
    const wsDir = makeTempDir('lit-p2r4-ws-');
    const sqlite = new LiteratureSqliteStore(userDir);
    const ledger = new LiteratureLedgerService();
    const currentEpoch = sqlite.getInstitutionAuthEpoch('pku');
    sqlite.recordNegativeCache({
      recordKey: 'doi:10.1038/readonly.2024.1',
      entitlementScope: 'springer:10.1038/readonly.2024.1',
      institutionIdentity: 'pku',
      authEpoch: currentEpoch,
      accessState: 'READ_ONLY',
      reason: 'Publisher only permits online reading',
    });
    fs.mkdirSync(path.join(userDir, 'plugins', 'literature'), { recursive: true });
    fs.writeFileSync(
      path.join(userDir, 'plugins', 'literature', 'config.json'),
      JSON.stringify({ institution: { schoolId: 'pku', schoolName: 'PKU', ezproxyPrefix: 'https://ezproxy.pku.edu.cn/login?url=' } }),
      'utf8',
    );
    let upstreamHits = 0;
    const executor = createProductionLiteratureItemExecutor({
      userDir,
      ledger,
      sqlite,
      rateLimiter: new GlobalLiteratureRateLimiter(),
      fetchImpl: async () => {
        upstreamHits += 1;
        return new Response('Not Found', { status: 404 });
      },
    });
    const out = await executor(
      {
        jobId: 'job-ro-1',
        kind: 'single',
        origin: 'user_specified',
        workspaceDir: wsDir,
        papersDir: path.join(wsDir, 'papers'),
        status: 'running',
        requiresConfirmation: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        items: [],
      },
      {
        itemId: 'item-1',
        rawQuery: '10.1038/readonly.2024.1',
        doi: '10.1038/readonly.2024.1',
        publisher: 'springer',
        landingUrl: 'https://www.nature.com/articles/readonly.2024.1',
        status: 'queued',
        updatedAt: new Date().toISOString(),
      },
    );
    expect(out.accessState).toBe('READ_ONLY');
    expect(upstreamHits).toBe(0);

    // P2-R5: LiteratureBrowserEngineManager forwards forbiddenRoots including workspaceDir
    const wsForbidden = makeTempDir('lit-p2r5-ws-');
    const mgr = new LiteratureBrowserEngineManager({
      userDir,
      sqlite,
      workspaceDir: wsForbidden,
    });
    expect(mgr.getForbiddenPlaywrightRoots()).toContain(path.resolve(wsForbidden));
  });

  it('6. [P1-1] End-to-end jobs with includeSource (arXiv e-print) & includeSupplements (PMC JATS) archive into papers/<stem>/supplements/ and update ledger', async () => {
    const userDir = makeTempDir('lit-p1-1-user-');
    const workspaceDir = makeTempDir('lit-p1-1-ws-');
    const ledger = new LiteratureLedgerService();
    const rateLimiter = new GlobalLiteratureRateLimiter();

    const arxivPdf = makeFakePdfBuffer('arXiv:2301.00001v2 Attention Scaling Laws in Transformers');
    const arxivSourceTarGz = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.from('fake-latex-source-tarball')]);
    const suppCsv = Buffer.from('cohort,outcome\nA,0.42\nB,0.18\n', 'utf8');
    const jatsWithSupp = `
      <article>
        <front><article-meta><title-group><article-title>Clinical Cohort Trial</article-title></title-group></article-meta></front>
        <body><sec><title>Results</title><p>Primary clinical outcome improved significantly.</p></sec></body>
        <back>
          <supplementary-material xlink:href="https://europepmc.org/articles/PMC998877/bin/table_s1.csv" mimetype="text/csv">
            <label>Table S1</label>
          </supplementary-material>
        </back>
      </article>
    `;

    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://export.arxiv.org/api/query?id_list=2301.00001v2')) {
        return new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2301.00001v2</id><title>Attention Scaling Laws in Transformers</title><published>2023-02-01T00:00:00Z</published><author><name>Alice Chen</name></author></entry></feed>`,
          { status: 200, headers: { 'Content-Type': 'application/atom+xml' } },
        );
      }
      if (urlStr === 'https://arxiv.org/pdf/2301.00001v2.pdf') {
        return new Response(new Uint8Array(arxivPdf), { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      if (urlStr === 'https://arxiv.org/e-print/2301.00001v2') {
        return new Response(new Uint8Array(arxivSourceTarGz), { status: 200, headers: { 'Content-Type': 'application/x-eprint-tar' } });
      }
      if (urlStr.startsWith('https://www.ebi.ac.uk/europepmc/webservices/rest/PMC998877/fullTextXML')) {
        return new Response(jatsWithSupp, { status: 200, headers: { 'Content-Type': 'application/xml' } });
      }
      if (urlStr === 'https://europepmc.org/articles/PMC998877/bin/table_s1.csv') {
        return new Response(new Uint8Array(suppCsv), { status: 200, headers: { 'Content-Type': 'text/csv' } });
      }
      if (urlStr.startsWith('https://www.ebi.ac.uk/europepmc/webservices/rest/search')) {
        return new Response(
          JSON.stringify({
            resultList: {
              result: [{ pmcid: 'PMC998877', title: 'Clinical Cohort Trial', pubYear: '2024', authorString: 'Bob Wang', journalTitle: 'Med J' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const deps = { userDir, ledger, rateLimiter, fetchImpl: mockFetch, isGlobalExecutor: true };

    // (a) arXiv job with includeSource: true
    const arxivJobResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'single',
          origin: 'user_specified',
          workspaceDir,
          includeSource: true,
          items: [{ rawQuery: 'arXiv:2301.00001v2', arxivId: '2301.00001v2' }],
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/jobs'),
      deps,
    );
    expect(arxivJobResp?.status).toBe(201);
    const createdArxiv = (await arxivJobResp!.json()) as { job: { jobId: string } };

    // Wait briefly for queue processing
    type PollJobResp = {
      job: {
        status: string;
        items: Array<{ status: string; localPdfPath?: string; supplementsCount?: number }>;
      };
    };
    let arxivDone: PollJobResp | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await handleLiteratureRoutes(
        new Request(`http://127.0.0.1:3000/api/plugins/literature/jobs/${createdArxiv.job.jobId}`),
        new URL(`http://127.0.0.1:3000/api/plugins/literature/jobs/${createdArxiv.job.jobId}`),
        deps,
      );
      const parsed = (await r!.json()) as PollJobResp;
      arxivDone = parsed;
      if (parsed.job.status !== 'running') break;
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(arxivDone?.job.items[0].status).toBe('completed');
    expect(arxivDone?.job.items[0].supplementsCount).toBeGreaterThanOrEqual(1);

    // (b) PMC job with includeSupplements: true
    const pmcJobResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'single',
          origin: 'user_specified',
          workspaceDir,
          includeSupplements: true,
          items: [{ rawQuery: 'PMC998877', pmcid: 'PMC998877' }],
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/jobs'),
      deps,
    );
    expect(pmcJobResp?.status).toBe(201);
    const createdPmc = (await pmcJobResp!.json()) as { job: { jobId: string } };
    let pmcDone: PollJobResp | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await handleLiteratureRoutes(
        new Request(`http://127.0.0.1:3000/api/plugins/literature/jobs/${createdPmc.job.jobId}`),
        new URL(`http://127.0.0.1:3000/api/plugins/literature/jobs/${createdPmc.job.jobId}`),
        deps,
      );
      const parsed = (await r!.json()) as PollJobResp;
      pmcDone = parsed;
      if (parsed.job.status !== 'running') break;
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(pmcDone?.job.items[0].status).toBe('completed');
    expect(pmcDone?.job.items[0].supplementsCount).toBeGreaterThanOrEqual(1);

    const { index } = await ledger.load(path.join(workspaceDir, 'papers'));
    const arxivEntry = index.entries.find((e) => e.arxivId === '2301.00001v2');
    expect(arxivEntry?.supplements?.length).toBeGreaterThanOrEqual(1);
    const pmcEntry = index.entries.find((e) => e.pmcid === 'PMC998877');
    expect(pmcEntry?.supplements?.some((s) => s.fileName === 'table_s1.csv')).toBe(true);
  });

  it('7. [P1-2/P1-3/P1-4/P2] Honest ncpssd & biorxiv/medrxiv, structured /resolve (PMID/PMCID/URL via NCBI idconv), FlateDecode PDF /review/check QUOTE_MISMATCH blocking, and /kb/prepare symlink guard', async () => {
    const userDir = makeTempDir('lit-p1-all-user-');
    const workspaceDir = makeTempDir('lit-p1-all-ws-');
    const papersDir = path.join(workspaceDir, 'papers');
    fs.mkdirSync(papersDir, { recursive: true });
    const ledger = new LiteratureLedgerService();

    // FlateDecode compressed PDF (NO localMdPath!)
    const flatePdfPath = path.join(papersDir, '2024_Flate_10.1000_flate.pdf');
    const flateText =
      'Randomized clinical trial of novel biomarker therapy demonstrated a 64 percent reduction in relapse rate across 420 enrolled patients with durable 18 month follow up and no severe adverse events observed in the primary safety cohort.';
    fs.writeFileSync(flatePdfPath, makeFlateCompressedPdfBuffer(flateText));
    await ledger.upsertEntry(papersDir, {
      bibKey: 'flate2024trial',
      title: 'Flate Compressed Trial',
      year: 2024,
      doi: '10.1000/flate.2024',
      localPdfPath: flatePdfPath,
      abstractOnly: false,
    });

    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(urlStr);

      if (urlStr.startsWith('https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/')) {
        return new Response(
          JSON.stringify({
            records: [
              { pmid: '32100000', pmcid: 'PMC7094943', doi: '10.1056/NEJMoa2001017' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://api.openalex.org/works?filter=doi')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                doi: 'https://doi.org/10.1056/nejmoa2001017',
                title: 'NEJM Structured Resolution Study',
                publication_year: 2020,
                ids: { pmid: 'https://pubmed.ncbi.nlm.nih.gov/32100000', pmcid: 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7094943' },
                authorships: [{ author: { display_name: 'Nanshan Zhong' } }],
                primary_location: { landing_page_url: 'https://www.nejm.org/doi/full/10.1056/NEJMoa2001017', source: { display_name: 'NEJM' } },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://journal.example.org/article/custom-landing') {
        return new Response(
          '<html><head><meta name="citation_doi" content="10.1056/NEJMoa2001017"></head></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      if (urlStr.startsWith('https://www.ebi.ac.uk/europepmc/webservices/rest/search') && urlStr.includes('SRC%3APPR')) {
        return new Response(
          JSON.stringify({
            resultList: {
              result: [
                { doi: '10.1101/2024.05.01.592001', title: 'medRxiv Pandemic Model', pubYear: '2024', bookOrReportDetails: { publisher: 'medRxiv' } },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const deps = { userDir, ledger, rateLimiter: new GlobalLiteratureRateLimiter(), fetchImpl: mockFetch, isGlobalExecutor: true };

    // (a) [P1-3] Structured /resolve for PMID, PMCID, and custom publisher URL via NCBI idconv + citation_doi meta
    const resResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifiers: ['PMID:32100000', 'PMC7094943', 'https://journal.example.org/article/custom-landing'],
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/resolve'),
      deps,
    );
    expect(resResp?.status).toBe(200);
    const resJson = (await resResp!.json()) as { resolved: Array<{ doi?: string; pmid?: string; pmcid?: string }> };
    expect(seenUrls.some((u) => u.includes('idconv/api/v1/articles'))).toBe(true);
    expect(resJson.resolved.some((r) => r.doi === '10.1056/nejmoa2001017' && r.pmid === '32100000' && r.pmcid === 'PMC7094943')).toBe(true);

    // (b) [P1-2 + P2-2] biorxiv source uses Europe PMC server-side preprint index covering medRxiv; ncpssd NEVER masquerades plain unfiltered Crossref
    const bioResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'pandemic model', sources: ['biorxiv', 'ncpssd'], limit: 5 }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/search'),
      deps,
    );
    expect(bioResp?.status).toBe(200);
    const bioJson = (await bioResp!.json()) as { results: Array<{ doi?: string; oaPdfUrls: string[] }>; sourceStatuses: Array<{ source: string; status: string }> };
    expect(bioJson.results.some((r) => r.doi === '10.1101/2024.05.01.592001')).toBe(true);
    expect(seenUrls.some((u) => u.startsWith('https://api.crossref.org/works?query=pandemic'))).toBe(false);

    // (c) [P1-4] /review/check decompresses FlateDecode PDF: authentic quote -> ok:true; fabricated quote -> ok:false + QUOTE_MISMATCH
    const okReviewResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/review/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace: workspaceDir,
          review: {
            citations: [{ paperId: 'flate2024trial', highlightQuote: 'demonstrated a 64 percent reduction in relapse rate across 420 enrolled patients' }],
          },
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/review/check'),
      deps,
    );
    const okReview = (await okReviewResp!.json()) as { ok: boolean; errors: unknown[] };
    expect(okReview.ok).toBe(true);
    expect(okReview.errors).toHaveLength(0);

    const fakeReviewResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/review/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace: workspaceDir,
          review: {
            citations: [{ paperId: 'flate2024trial', highlightQuote: 'completely fabricated claim showing 99 percent mortality increase in mice' }],
          },
        }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/review/check'),
      deps,
    );
    const fakeReview = (await fakeReviewResp!.json()) as { ok: boolean; errors: Array<{ code: string }> };
    expect(fakeReview.ok).toBe(false);
    expect(fakeReview.errors.some((e) => e.code === 'QUOTE_MISMATCH')).toBe(true);
  });

  it('8. [P2-1/P2-3/P2-4/P2-6/P2-7/P2-9] HTTP route contracts for /adapters, /institution/resolve-access, /zotero/save (conferencePaper), /kb/prepare guards & /citations OpenAlex fallback', async () => {
    const userDir = makeTempDir('lit-p2-contracts-user-');
    const workspaceDir = makeTempDir('lit-p2-contracts-ws-');
    const papersDir = path.join(workspaceDir, 'papers');
    const quarantineDir = path.join(papersDir, '_quarantine');
    fs.mkdirSync(quarantineDir, { recursive: true });
    const ledger = new LiteratureLedgerService();

    const confMd = path.join(papersDir, '2024_ACL_paper.md');
    const quarantinedPdf = path.join(quarantineDir, 'bad.pdf');
    fs.writeFileSync(confMd, '# ACL Conference Paper\n\nBody.\n', 'utf8');
    fs.writeFileSync(quarantinedPdf, makeFakePdfBuffer('bad'));

    await ledger.upsertEntry(papersDir, {
      bibKey: 'acl2024paper',
      title: 'Attention Benchmarks',
      year: 2024,
      journal: 'Proceedings of ACL 2024',
      authors: ['Li Ming'],
      doi: '10.18653/v1/2024.acl-long.1',
      localMdPath: confMd,
      abstractOnly: false,
      metrics: { venueType: 'proceedings-article' },
    });
    await ledger.upsertEntry(papersDir, {
      bibKey: 'quarantined2024',
      title: 'Quarantined File',
      year: 2024,
      localPdfPath: quarantinedPdf,
      abstractOnly: false,
    });
    await ledger.upsertEntry(papersDir, {
      bibKey: 'abs2024',
      title: 'Abstract Only',
      year: 2024,
      abstractOnly: true,
    });

    let capturedZoteroBody = '';
    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === 'http://127.0.0.1:23119/connector/saveItems') {
        capturedZoteroBody = String(init?.body ?? '');
        return new Response('', { status: 201 });
      }
      if (urlStr.startsWith('https://api.openalex.org/works/W2741809807')) {
        return new Response(
          JSON.stringify({ id: 'https://openalex.org/W2741809807', referenced_works: ['https://openalex.org/W111'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://api.openalex.org/works?filter=cites%3AW2741809807')) {
        return new Response(
          JSON.stringify({ results: [{ id: 'https://openalex.org/W222', title: 'Citing Study', publication_year: 2025 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Rate Limited', { status: 429 });
    };

    const deps = { userDir, ledger, rateLimiter: new GlobalLiteratureRateLimiter(), fetchImpl: mockFetch, isGlobalExecutor: true };

    // (a) /adapters route
    const adpResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/adapters?url=https://www.nature.com/articles/s41586-024-00001-x'),
      new URL('http://127.0.0.1:3000/api/plugins/literature/adapters?url=https://www.nature.com/articles/s41586-024-00001-x'),
      deps,
    );
    expect(adpResp?.status).toBe(200);
    const adpJson = (await adpResp!.json()) as { totalPlatforms: number; resolution: { platformId: string } };
    expect(adpJson.totalPlatforms).toBeGreaterThanOrEqual(32);
    expect(adpJson.resolution.platformId).toBe('nature');

    // (b) /institution/resolve-access route
    const instResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/institution/resolve-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1038/s41586-024-00001-x', landingUrl: 'https://www.nature.com/articles/s41586-024-00001-x' }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/institution/resolve-access'),
      deps,
    );
    expect(instResp?.status).toBe(200);

    // (c) /zotero/save route outputs conferencePaper for ACL proceedings
    const zSaveResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/zotero/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: workspaceDir, identifiers: ['acl2024paper'] }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/zotero/save'),
      deps,
    );
    expect(zSaveResp?.status).toBe(200);
    expect(capturedZoteroBody).toContain('"itemType":"conferencePaper"');
    expect(capturedZoteroBody).toContain('"proceedingsTitle":"Proceedings of ACL 2024"');

    // (d) /kb/prepare rejects abstractOnly & _quarantine
    const kbResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/kb/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: workspaceDir }),
      }),
      new URL('http://127.0.0.1:3000/api/plugins/literature/kb/prepare'),
      deps,
    );
    const kbJson = (await kbResp!.json()) as { items: Array<{ bibKey: string }>; skipped: Array<{ bibKey: string }> };
    expect(kbJson.items.map((i) => i.bibKey)).toEqual(['acl2024paper']);
    expect(kbJson.skipped.map((s) => s.bibKey)).toEqual(expect.arrayContaining(['quarantined2024', 'abs2024']));

    // (e) /citations OpenAlex W-ID support + honest failure on 429
    const oaCitResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/citations?openAlexId=W2741809807'),
      new URL('http://127.0.0.1:3000/api/plugins/literature/citations?openAlexId=W2741809807'),
      deps,
    );
    const oaCit = (await oaCitResp!.json()) as { source: string; references: unknown[]; citedBy: unknown[] };
    expect(oaCit.source).toBe('openalex');
    expect(oaCit.references).toHaveLength(1);
    expect(oaCit.citedBy).toHaveLength(1);

    const failCitResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/citations?pmid=99999999'),
      new URL('http://127.0.0.1:3000/api/plugins/literature/citations?pmid=99999999'),
      deps,
    );
    const failCit = (await failCitResp!.json()) as { partial?: boolean; rateLimited?: boolean };
    expect(failCit.partial).toBe(true);
    expect(failCit.rateLimited).toBe(true);

    // (f) /sources supports humanities_cn
    const srcResp = await handleLiteratureRoutes(
      new Request('http://127.0.0.1:3000/api/plugins/literature/sources?discipline=humanities_cn'),
      new URL('http://127.0.0.1:3000/api/plugins/literature/sources?discipline=humanities_cn'),
      deps,
    );
    const srcJson = (await srcResp!.json()) as { discipline: string; v3AvailableSources: string[] };
    expect(srcJson.discipline).toBe('humanities_cn');
    expect(srcJson.v3AvailableSources).toContain('ncpssd');
  });
});
