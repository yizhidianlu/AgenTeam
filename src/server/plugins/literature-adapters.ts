/**
 * Clean-Room 4-Layer Publisher Adapter Architecture & Supplement Extractor
 * for Literature v3 Stage B (#137-B):
 *
 * - Layer 1 (Engine): pmc_jats_xml | arxiv_repository | direct_oa_http |
 *   official_tdm_api | playwright_visible_institution |
 *   visible_human_click_handoff | external_browser_manual_claim
 * - Layer 2 (Platform): 34 independently defined academic publishing platforms
 * - Layer 3 (Publisher): DOI prefixes, rate-limit bucket, TDM channel & 5-tier
 *   capabilities `{ discover, read, download, automatedDownload, bulkDownload }`
 * - Layer 4 (Journal / Venue Override): gold-OA journals under hybrid publishers
 *
 * Red-team invariant: strictly separates `logicalHost` / `logicalPublisher`
 * from `networkHost` so EZProxy / WebVPN rewritten URLs still hit the exact
 * publisher rules and rate-limit bucket.
 */

import path from 'node:path';
import type { LiteratureInstitutionConfig } from '../../shared/literatureConfig';
import type {
  LiteratureAdapterEngineKind,
  LiteratureAdapterResolution,
  LiteratureJournalOverride,
  LiteraturePlatformCapabilities,
} from '../../shared/literatureV3';

export interface LiteraturePlatformSpec {
  platformId: string;
  platformName: string;
  publisherId: string;
  rateLimitBucket: string;
  hostPatterns: readonly string[];
  doiPrefixes: readonly string[];
  tdmKeyField?: 'elsevierApiKey' | 'wileyTdmToken' | 'springerApiKey' | 'ieeeApiKey';
  defaultEngine: LiteratureAdapterEngineKind;
  capabilities: Omit<LiteraturePlatformCapabilities, 'platformId'>;
}

export const LITERATURE_PLATFORM_SPECS: readonly LiteraturePlatformSpec[] = [
  {
    platformId: 'sciencedirect',
    platformName: 'ScienceDirect (Elsevier)',
    publisherId: 'elsevier',
    rateLimitBucket: 'elsevier',
    hostPatterns: ['sciencedirect.com', 'elsevier.com', 'cell.com'],
    doiPrefixes: ['10.1016/'],
    tdmKeyField: 'elsevierApiKey',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false, reason: 'Use official Elsevier TDM API when configured; web bulk scraping disabled' },
  },
  {
    platformId: 'thelancet',
    platformName: 'The Lancet (Elsevier)',
    publisherId: 'elsevier',
    rateLimitBucket: 'elsevier',
    hostPatterns: ['thelancet.com'],
    doiPrefixes: ['10.1016/s0140-6736', '10.1016/s1473-3099', '10.1016/s2214-109x'],
    tdmKeyField: 'elsevierApiKey',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'springerlink',
    platformName: 'SpringerLink',
    publisherId: 'springer',
    rateLimitBucket: 'springer',
    hostPatterns: ['link.springer.com', 'springer.com', 'biomedcentral.com', 'springeropen.com'],
    doiPrefixes: ['10.1007/', '10.1186/', '10.1057/'],
    tdmKeyField: 'springerApiKey',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: false },
  },
  {
    platformId: 'nature',
    platformName: 'Nature Portfolio',
    publisherId: 'springer',
    rateLimitBucket: 'springer',
    hostPatterns: ['nature.com'],
    doiPrefixes: ['10.1038/'],
    tdmKeyField: 'springerApiKey',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: false },
  },
  {
    platformId: 'wiley_onlinelibrary',
    platformName: 'Wiley Online Library',
    publisherId: 'wiley',
    rateLimitBucket: 'wiley',
    hostPatterns: ['onlinelibrary.wiley.com', 'wiley.com'],
    doiPrefixes: ['10.1002/', '10.1111/', '10.1029/'],
    tdmKeyField: 'wileyTdmToken',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false, reason: 'Use official Wiley TDM token when configured; web bulk scraping disabled' },
  },
  {
    platformId: 'atypon_literatum',
    platformName: 'Atypon Literatum',
    publisherId: 'atypon',
    rateLimitBucket: 'atypon',
    hostPatterns: ['epubs.siam.org', 'ascelibrary.org', 'pubs.rsna.org', 'ahajournals.org', 'ajph.aphapublications.org'],
    doiPrefixes: ['10.1137/', '10.1061/', '10.1148/', '10.1161/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'silverchair',
    platformName: 'Silverchair',
    publisherId: 'silverchair',
    rateLimitBucket: 'silverchair',
    hostPatterns: ['asmedigitalcollection.asme.org', 'pubs.geoscienceworld.org', 'ashpublications.org', 'diabetesjournals.org'],
    doiPrefixes: ['10.1115/', '10.1182/', '10.2337/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'highwire',
    platformName: 'HighWire Press',
    publisherId: 'highwire',
    rateLimitBucket: 'highwire',
    hostPatterns: ['science.org', 'sciencemag.org', 'pnas.org', 'jci.org', 'jneurosci.org'],
    doiPrefixes: ['10.1126/', '10.1073/', '10.1523/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'ovid_lww',
    platformName: 'Ovid / Wolters Kluwer LWW',
    publisherId: 'wolters_kluwer',
    rateLimitBucket: 'wolters_kluwer',
    hostPatterns: ['journals.lww.com', 'ovid.com', 'wkhealth.com'],
    doiPrefixes: ['10.1097/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'ieeexplore',
    platformName: 'IEEE Xplore',
    publisherId: 'ieee',
    rateLimitBucket: 'ieee',
    hostPatterns: ['ieeexplore.ieee.org', 'ieee.org'],
    doiPrefixes: ['10.1109/'],
    tdmKeyField: 'ieeeApiKey',
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false, reason: 'Metadata API key separate from fulltext entitlement; web bulk scraping disabled' },
  },
  {
    platformId: 'acm_dl',
    platformName: 'ACM Digital Library',
    publisherId: 'acm',
    rateLimitBucket: 'acm',
    hostPatterns: ['dl.acm.org', 'acm.org'],
    doiPrefixes: ['10.1145/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'acs_pubs',
    platformName: 'ACS Publications',
    publisherId: 'acs',
    rateLimitBucket: 'acs',
    hostPatterns: ['pubs.acs.org', 'acs.org'],
    doiPrefixes: ['10.1021/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'rsc_pubs',
    platformName: 'Royal Society of Chemistry',
    publisherId: 'rsc',
    rateLimitBucket: 'rsc',
    hostPatterns: ['pubs.rsc.org', 'rsc.org'],
    doiPrefixes: ['10.1039/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'oup_academic',
    platformName: 'Oxford Academic (OUP)',
    publisherId: 'oxford',
    rateLimitBucket: 'oxford',
    hostPatterns: ['academic.oup.com', 'oup.com'],
    doiPrefixes: ['10.1093/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'cambridge_core',
    platformName: 'Cambridge Core',
    publisherId: 'cambridge',
    rateLimitBucket: 'cambridge',
    hostPatterns: ['cambridge.org'],
    doiPrefixes: ['10.1017/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'tandfonline',
    platformName: 'Taylor & Francis Online',
    publisherId: 'taylorfrancis',
    rateLimitBucket: 'taylorfrancis',
    hostPatterns: ['tandfonline.com'],
    doiPrefixes: ['10.1080/', '10.1081/', '10.4324/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'sage_journals',
    platformName: 'Sage Journals',
    publisherId: 'sage',
    rateLimitBucket: 'sage',
    hostPatterns: ['journals.sagepub.com', 'sagepub.com'],
    doiPrefixes: ['10.1177/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'bmj',
    platformName: 'BMJ Journals',
    publisherId: 'bmj',
    rateLimitBucket: 'bmj',
    hostPatterns: ['bmj.com'],
    doiPrefixes: ['10.1136/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'jama_network',
    platformName: 'JAMA Network',
    publisherId: 'jama',
    rateLimitBucket: 'jama',
    hostPatterns: ['jamanetwork.com'],
    doiPrefixes: ['10.1001/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'nejm',
    platformName: 'New England Journal of Medicine',
    publisherId: 'nejm',
    rateLimitBucket: 'nejm',
    hostPatterns: ['nejm.org'],
    doiPrefixes: ['10.1056/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'karger',
    platformName: 'Karger Publishers',
    publisherId: 'karger',
    rateLimitBucket: 'karger',
    hostPatterns: ['karger.com'],
    doiPrefixes: ['10.1159/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'thieme',
    platformName: 'Thieme Connect',
    publisherId: 'thieme',
    rateLimitBucket: 'thieme',
    hostPatterns: ['thieme-connect.com', 'thieme-connect.de', 'thieme.de'],
    doiPrefixes: ['10.1055/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'degruyter',
    platformName: 'De Gruyter',
    publisherId: 'degruyter',
    rateLimitBucket: 'degruyter',
    hostPatterns: ['degruyter.com', 'degruyterbrill.com'],
    doiPrefixes: ['10.1515/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'emerald_insight',
    platformName: 'Emerald Insight',
    publisherId: 'emerald',
    rateLimitBucket: 'emerald',
    hostPatterns: ['emerald.com', 'emeraldinsight.com'],
    doiPrefixes: ['10.1108/'],
    defaultEngine: 'playwright_visible_institution',
    capabilities: { discover: true, read: true, download: true, automatedDownload: false, bulkDownload: false },
  },
  {
    platformId: 'mdpi',
    platformName: 'MDPI Open Access',
    publisherId: 'mdpi',
    rateLimitBucket: 'mdpi',
    hostPatterns: ['mdpi.com'],
    doiPrefixes: ['10.3390/'],
    defaultEngine: 'direct_oa_http',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'frontiers',
    platformName: 'Frontiers Open Access',
    publisherId: 'frontiers',
    rateLimitBucket: 'frontiers',
    hostPatterns: ['frontiersin.org'],
    doiPrefixes: ['10.3389/'],
    defaultEngine: 'direct_oa_http',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'plos',
    platformName: 'PLOS Open Access',
    publisherId: 'plos',
    rateLimitBucket: 'plos',
    hostPatterns: ['journals.plos.org', 'plos.org'],
    doiPrefixes: ['10.1371/'],
    defaultEngine: 'direct_oa_http',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'cnki',
    platformName: 'CNKI (中国知网)',
    publisherId: 'cnki',
    rateLimitBucket: 'cnki',
    hostPatterns: ['cnki.net', 'kns.cnki.net', 'oversea.cnki.net'],
    doiPrefixes: ['10.13209/', '10.13334/', '10.16511/'],
    defaultEngine: 'visible_human_click_handoff',
    capabilities: {
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: 'CNKI blocks automated/bulk downloads to protect campus IP; use single-paper visible browser handoff',
    },
  },
  {
    platformId: 'wanfang',
    platformName: 'Wanfang Data (万方数据)',
    publisherId: 'wanfang',
    rateLimitBucket: 'wanfang',
    hostPatterns: ['wanfangdata.com.cn'],
    doiPrefixes: ['10.3969/'],
    defaultEngine: 'visible_human_click_handoff',
    capabilities: {
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: 'Wanfang blocks automated/bulk downloads; use single-paper visible browser handoff',
    },
  },
  {
    platformId: 'vip',
    platformName: 'VIP Journal (维普)',
    publisherId: 'vip',
    rateLimitBucket: 'vip',
    hostPatterns: ['cqvip.com'],
    doiPrefixes: [],
    defaultEngine: 'visible_human_click_handoff',
    capabilities: {
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: 'VIP blocks automated/bulk downloads; use single-paper visible browser handoff',
    },
  },
  {
    platformId: 'europepmc_pmc',
    platformName: 'Europe PMC / PubMed Central',
    publisherId: 'europepmc',
    rateLimitBucket: 'europepmc',
    hostPatterns: ['europepmc.org', 'pmc.ncbi.nlm.nih.gov', 'ncbi.nlm.nih.gov'],
    doiPrefixes: [],
    defaultEngine: 'pmc_jats_xml',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'arxiv',
    platformName: 'arXiv',
    publisherId: 'arxiv',
    rateLimitBucket: 'arxiv',
    hostPatterns: ['arxiv.org'],
    doiPrefixes: ['10.48550/arxiv.'],
    defaultEngine: 'arxiv_repository',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'aclanthology',
    platformName: 'ACL Anthology',
    publisherId: 'acl',
    rateLimitBucket: 'aclanthology',
    hostPatterns: ['aclanthology.org'],
    doiPrefixes: ['10.18653/'],
    defaultEngine: 'direct_oa_http',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
  {
    platformId: 'pmlr',
    platformName: 'Proceedings of Machine Learning Research (PMLR)',
    publisherId: 'pmlr',
    rateLimitBucket: 'pmlr',
    hostPatterns: ['proceedings.mlr.press'],
    doiPrefixes: [],
    defaultEngine: 'direct_oa_http',
    capabilities: { discover: true, read: true, download: true, automatedDownload: true, bulkDownload: true },
  },
] as const;

const JOURNAL_OVERRIDES: readonly LiteratureJournalOverride[] = [
  { journalPattern: 'nature communications', displayName: 'Nature Communications', isGoldOa: true, pdfPathHint: '.pdf' },
  { journalPattern: 'scientific reports', displayName: 'Scientific Reports', isGoldOa: true, pdfPathHint: '.pdf' },
  { journalPattern: 'bmj open', displayName: 'BMJ Open', isGoldOa: true },
  { journalPattern: 'jama network open', displayName: 'JAMA Network Open', isGoldOa: true },
  { journalPattern: 'lancet global health', displayName: 'The Lancet Global Health', isGoldOa: true },
  { journalPattern: 'lancet digital health', displayName: 'The Lancet Digital Health', isGoldOa: true },
  { journalPattern: 'nature medicine', displayName: 'Nature Medicine', isGoldOa: false },
];

export interface LogicalHostExtraction {
  logicalHost: string;
  networkHost: string;
  isProxied: boolean;
  proxyKind?: 'ezproxy_prefix' | 'ezproxy_host_rewrite' | 'webvpn';
}

/**
 * Separate `logicalHost` (actual publisher host) from `networkHost` (proxy/gateway host)
 * for prefix EZProxy, `{host_dashed}` host-rewrite EZProxy, and WebVPN portals.
 */
export function extractLogicalHostFromProxyUrl(
  rawUrl: string | undefined | null,
  institution?: LiteratureInstitutionConfig,
): LogicalHostExtraction {
  if (!rawUrl || !rawUrl.trim()) {
    return { logicalHost: '', networkHost: '', isProxied: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { logicalHost: '', networkHost: '', isProxied: false };
  }
  const networkHost = parsed.hostname.toLowerCase();

  // Derive custom institution proxy host if configured (e.g. libproxy.school.edu.cn)
  let configuredProxyHost = '';
  if (institution?.ezproxyPrefix) {
    try {
      configuredProxyHost = new URL(institution.ezproxyPrefix).hostname.toLowerCase();
    } catch {
      // ignore invalid prefix
    }
  }
  let configuredHostRewriteSuffix = '';
  if (institution?.ezproxyHostPattern && institution.ezproxyHostPattern.includes('{host_dashed}.')) {
    const m = institution.ezproxyHostPattern.match(/\{host_dashed\}\.([a-z0-9.-]+)/i);
    if (m) configuredHostRewriteSuffix = `.${m[1].toLowerCase()}`;
  }

  // 1. Prefix EZProxy / custom library proxy query param: url / qurl / target / dest
  const embedded =
    parsed.searchParams.get('url') ||
    parsed.searchParams.get('qurl') ||
    parsed.searchParams.get('target') ||
    parsed.searchParams.get('dest');
  const isKnownProxyHost =
    networkHost.includes('ezproxy') ||
    networkHost.includes('proxy') ||
    (Boolean(configuredProxyHost) &&
      (networkHost === configuredProxyHost || networkHost.endsWith(`.${configuredProxyHost}`)));
  if (embedded && isKnownProxyHost) {
    try {
      const inner = new URL(embedded);
      return {
        logicalHost: inner.hostname.toLowerCase(),
        networkHost,
        isProxied: true,
        proxyKind: 'ezproxy_prefix',
      };
    } catch {
      // fall through
    }
  }

  // 2. Host-rewrite EZProxy: configured `{host_dashed}.<suffix>` or standard `.ezproxy.`
  if (configuredHostRewriteSuffix && networkHost.endsWith(configuredHostRewriteSuffix)) {
    const dashed = networkHost.slice(0, networkHost.length - configuredHostRewriteSuffix.length);
    if (dashed) {
      return {
        logicalHost: dashed.includes('-') ? dashed.replace(/-/g, '.') : dashed,
        networkHost,
        isProxied: true,
        proxyKind: 'ezproxy_host_rewrite',
      };
    }
  }
  const ezIdx = networkHost.indexOf('.ezproxy.');
  if (ezIdx > 0) {
    const dashed = networkHost.slice(0, ezIdx);
    const logicalHost = dashed.includes('-') ? dashed.replace(/-/g, '.') : dashed;
    return {
      logicalHost,
      networkHost,
      isProxied: true,
      proxyKind: 'ezproxy_host_rewrite',
    };
  }

  // 3. WebVPN path-embedded host (only when plain domain appears cleanly, never guessing ciphertexts)
  if (networkHost.includes('webvpn')) {
    const plainHostMatch = parsed.pathname.match(/\/https?(?:-\d+)?\/([a-z0-9.-]+\.[a-z]{2,})\//i);
    if (plainHostMatch) {
      return {
        logicalHost: plainHostMatch[1].toLowerCase(),
        networkHost,
        isProxied: true,
        proxyKind: 'webvpn',
      };
    }
    return {
      logicalHost: networkHost,
      networkHost,
      isProxied: true,
      proxyKind: 'webvpn',
    };
  }

  return {
    logicalHost: networkHost,
    networkHost,
    isProxied: false,
  };
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase();
  return h === p || h.endsWith(`.${p}`);
}

export interface ResolveLiteratureAdapterInput {
  url?: string;
  doi?: string;
  journal?: string;
  publisher?: string;
  hasTdmKey?: boolean;
  institutionConfig?: LiteratureInstitutionConfig;
}

export function listLiteratureAdapterPlatforms(): readonly LiteraturePlatformSpec[] {
  return LITERATURE_PLATFORM_SPECS;
}

export function resolveLiteratureAdapter(
  input: ResolveLiteratureAdapterInput,
): LiteratureAdapterResolution {
  const hostInfo = extractLogicalHostFromProxyUrl(input.url, input.institutionConfig);
  const cleanDoi = (input.doi ?? '')
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .toLowerCase();
  const lowerJournal = (input.journal ?? '').trim().toLowerCase();
  const lowerPub = (input.publisher ?? '').trim().toLowerCase();

  let matched: LiteraturePlatformSpec | undefined;

  // Match by logicalHost first (never fooled by proxy networkHost)
  if (hostInfo.logicalHost) {
    matched = LITERATURE_PLATFORM_SPECS.find((spec) =>
      spec.hostPatterns.some((pat) => hostMatchesPattern(hostInfo.logicalHost, pat)),
    );
  }
  // Fallback: match by DOI prefix (longest prefix wins so Lancet beats generic Elsevier)
  if (!matched && cleanDoi) {
    let bestLen = 0;
    for (const spec of LITERATURE_PLATFORM_SPECS) {
      for (const prefix of spec.doiPrefixes) {
        if (cleanDoi.startsWith(prefix.toLowerCase()) && prefix.length > bestLen) {
          bestLen = prefix.length;
          matched = spec;
        }
      }
    }
  }
  // Fallback: match by publisher string
  if (!matched && lowerPub) {
    matched = LITERATURE_PLATFORM_SPECS.find(
      (spec) =>
        lowerPub.includes(spec.publisherId) ||
        lowerPub.includes(spec.platformId) ||
        lowerPub.includes(spec.platformName.toLowerCase()),
    );
  }

  const journalOverride = lowerJournal
    ? JOURNAL_OVERRIDES.find((ov) => lowerJournal.includes(ov.journalPattern))
    : undefined;

  const baseSpec: LiteraturePlatformSpec = matched ?? {
    platformId: 'generic_web',
    platformName: 'Generic Academic Publisher',
    publisherId: hostInfo.logicalHost ? hostInfo.logicalHost.replace(/^www\./, '') : 'unknown',
    rateLimitBucket: hostInfo.logicalHost ? hostInfo.logicalHost.replace(/^www\./, '') : 'unknown',
    hostPatterns: [],
    doiPrefixes: [],
    defaultEngine: 'playwright_visible_institution',
    capabilities: {
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
    },
  };

  const capabilities: LiteraturePlatformCapabilities = {
    platformId: baseSpec.platformId,
    ...baseSpec.capabilities,
  };

  let engine: LiteratureAdapterEngineKind = baseSpec.defaultEngine;
  const planSteps: LiteratureAdapterEngineKind[] = [];

  if (journalOverride?.isGoldOa && !capabilities.requiresVisibleHumanClick) {
    capabilities.automatedDownload = true;
    engine = 'direct_oa_http';
    planSteps.push('direct_oa_http');
  }

  if (input.hasTdmKey && baseSpec.tdmKeyField && !capabilities.requiresVisibleHumanClick) {
    engine = 'official_tdm_api';
    if (!planSteps.includes('official_tdm_api')) planSteps.push('official_tdm_api');
  }

  if (!planSteps.includes(engine)) {
    planSteps.push(engine);
  }
  if (
    !capabilities.requiresVisibleHumanClick &&
    engine !== 'playwright_visible_institution' &&
    engine !== 'direct_oa_http' &&
    engine !== 'pmc_jats_xml' &&
    engine !== 'arxiv_repository'
  ) {
    planSteps.push('playwright_visible_institution');
  }
  if (!planSteps.includes('external_browser_manual_claim')) {
    planSteps.push('external_browser_manual_claim');
  }

  return {
    engine,
    platformId: baseSpec.platformId,
    platformName: baseSpec.platformName,
    publisherId: baseSpec.publisherId,
    rateLimitBucket: baseSpec.rateLimitBucket,
    logicalHost: hostInfo.logicalHost,
    networkHost: hostInfo.networkHost,
    isProxied: hostInfo.isProxied,
    capabilities,
    ...(journalOverride ? { journalOverride } : {}),
    planSteps,
  };
}

// ─── Safe Supplement Candidate Extraction (JATS / HTML / Crossref) ───

export interface SupplementCandidate {
  fileName: string;
  url: string;
  label?: string;
  mimeType?: string;
  source: 'jats' | 'html' | 'crossref' | 'arxiv_eprint';
}

const SAFE_SUPP_EXT_RE = /\.(?:pdf|csv|tsv|xlsx?|docx?|pptx?|zip|tar\.gz|tgz|gz|txt|json|xml|r|py|m|tex|png|jpe?g|tiff?|svg|mp4|mov)$/i;

function sanitizeSupplementCandidateUrl(rawHref: string, baseUrl?: string): { url: string; fileName: string } | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|data|file|vbscript|blob):/i.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('\\')) return null;

  let resolved: URL;
  try {
    resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }
  if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
  const rawBase = path.posix.basename(resolved.pathname);
  const fileName = decodeURIComponent(rawBase).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!fileName || fileName === '.' || fileName === '..' || fileName.length > 160) return null;
  return { url: resolved.toString(), fileName };
}

export function extractSupplementCandidatesFromJats(
  xml: string,
  baseUrl?: string,
): SupplementCandidate[] {
  const out: SupplementCandidate[] = [];
  const seen = new Set<string>();
  const re = /<supplementary-material\b([^>]*)>([\s\S]*?)<\/supplementary-material>|<supplementary-material\b([^>]*)\/>/gi;
  for (const m of xml.matchAll(re)) {
    const attrs = m[1] || m[3] || '';
    const inner = m[2] || '';
    const hrefMatch = attrs.match(/(?:xlink:)?href=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const safe = sanitizeSupplementCandidateUrl(hrefMatch[1], baseUrl);
    if (!safe || seen.has(safe.url)) continue;
    seen.add(safe.url);
    const mimeMatch = attrs.match(/mimetype=["']([^"']+)["']/i);
    const labelMatch = inner.match(/<label\b[^>]*>([\s\S]*?)<\/label>/i);
    out.push({
      fileName: safe.fileName,
      url: safe.url,
      ...(labelMatch ? { label: labelMatch[1].replace(/<[^>]+>/g, '').trim() } : {}),
      ...(mimeMatch ? { mimeType: mimeMatch[1].trim() } : {}),
      source: 'jats',
    });
  }
  return out;
}

export function extractSupplementCandidatesFromHtml(
  html: string,
  baseUrl: string,
): SupplementCandidate[] {
  const out: SupplementCandidate[] = [];
  const seen = new Set<string>();
  const linkRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(linkRe)) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const looksSupplement =
      /supplement|supporting\s+information|additional\s+file|appendix|extended\s+data/i.test(text) ||
      /supplement|additional|moesm|mmc\d/i.test(href);
    if (!looksSupplement) continue;
    const safe = sanitizeSupplementCandidateUrl(href, baseUrl);
    if (!safe || !SAFE_SUPP_EXT_RE.test(safe.fileName) || seen.has(safe.url)) continue;
    seen.add(safe.url);
    out.push({
      fileName: safe.fileName,
      url: safe.url,
      ...(text ? { label: text.slice(0, 120) } : {}),
      source: 'html',
    });
  }
  return out;
}

export function extractSupplementCandidatesFromCrossref(
  links: ReadonlyArray<{ URL?: string; 'content-type'?: string; 'intended-application'?: string }> | undefined,
): SupplementCandidate[] {
  if (!Array.isArray(links)) return [];
  const out: SupplementCandidate[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (!link.URL) continue;
    if (link['intended-application'] && !/supplement|data|similarity/i.test(link['intended-application'])) {
      continue;
    }
    const safe = sanitizeSupplementCandidateUrl(link.URL);
    if (!safe || !SAFE_SUPP_EXT_RE.test(safe.fileName) || seen.has(safe.url)) continue;
    seen.add(safe.url);
    out.push({
      fileName: safe.fileName,
      url: safe.url,
      ...(link['content-type'] ? { mimeType: link['content-type'] } : {}),
      source: 'crossref',
    });
  }
  return out;
}
