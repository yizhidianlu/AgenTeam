/**
 * Full Institutional Access Channels for Literature v3 Stage B (#137-B):
 *
 * - International & Chinese academic identity federations metadata:
 *   CARSI / CSTCloud / HKAF / eduGAIN / OpenAthens / SeamlessAccess.
 *   NEVER fabricates cross-publisher IdP deep-link URLs — navigates to the
 *   publisher's official institutional login page in the visible persistent
 *   browser when federation login is needed.
 * - Dual-mode EZProxy:
 *   1) Prefix mode (`https://ezproxy.school.edu/login?url=<encoded>`)
 *   2) Host-rewrite `{host_dashed}` mode (`https://{host_dashed}.ezproxy.school.edu{path_and_query}`)
 * - ANSI/NISO Z39.88-2004 OpenURL 1.0 resolver query builder
 * - WebVPN / official library portal entry sanitizer (strips one-time tickets/
 *   tokens/sessions; NEVER guesses proprietary cross-school encrypted URLs)
 * - Campus HTTP/HTTPS/SOCKS proxy metadata helper
 */

import type {
  LiteratureConfig,
  LiteratureInstitutionConfig,
  LiteratureInstitutionFederationId,
} from '../../shared/literatureConfig';
import type { LiteratureAdapterResolution } from '../../shared/literatureV3';
import {
  extractLogicalHostFromProxyUrl,
  resolveLiteratureAdapter,
} from './literature-adapters';

export interface FederationRegistryEntry {
  id: LiteratureInstitutionFederationId;
  displayName: string;
  region: string;
  discoveryHint: string;
}

export const LITERATURE_FEDERATION_REGISTRY: Record<
  LiteratureInstitutionFederationId,
  FederationRegistryEntry
> = {
  carsi: {
    id: 'carsi',
    displayName: 'CARSI (中国教育和科研计算机网联邦认证)',
    region: 'CN',
    discoveryHint: '在目标出版商官方机构登录页选择 CARSI / 所属高校完成统一身份认证',
  },
  cstcloud: {
    id: 'cstcloud',
    displayName: 'CSTCloud (中国科技云通行证)',
    region: 'CN',
    discoveryHint: '在目标出版商官方机构登录页选择中国科技云通行证完成认证',
  },
  hkaf: {
    id: 'hkaf',
    displayName: 'HKAF (Hong Kong Access Federation)',
    region: 'HK',
    discoveryHint: 'Select HKAF / home university on the publisher official institutional login page',
  },
  edugain: {
    id: 'edugain',
    displayName: 'eduGAIN',
    region: 'Global',
    discoveryHint: 'Select your institution via Shibboleth / eduGAIN on the publisher official login page',
  },
  openathens: {
    id: 'openathens',
    displayName: 'OpenAthens',
    region: 'Global',
    discoveryHint: 'Choose OpenAthens on the publisher official institutional login page',
  },
  seamlessaccess: {
    id: 'seamlessaccess',
    displayName: 'SeamlessAccess',
    region: 'Global',
    discoveryHint: 'Use the publisher Access through your institution button powered by SeamlessAccess',
  },
  custom: {
    id: 'custom',
    displayName: 'Custom Institutional IdP',
    region: 'Custom',
    discoveryHint: 'Sign in via the configured university portal or publisher institutional login page',
  },
};

const EPHEMERAL_TICKET_PARAMS = new Set([
  'ticket',
  'st',
  'token',
  'access_token',
  'id_token',
  'session',
  'sessionid',
  'jsessionid',
  'sid',
  'phpsessid',
  'auth',
  'auth_token',
  'code',
  'nonce',
  'state',
  'wengine_vpn_ticket',
]);

export interface SanitizedPortalResult {
  sanitizedUrl: string;
  origin: string;
  strippedParams: string[];
}

/**
 * Strip one-time session tickets/tokens from a user-pasted WebVPN or library
 * portal URL without inventing proprietary cross-school URL encryption.
 */
export function sanitizePortalEntryUrl(rawUrl: string): SanitizedPortalResult {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported portal URL protocol: ${parsed.protocol}`);
  }
  parsed.hash = '';
  const strippedParams: string[] = [];
  for (const key of [...parsed.searchParams.keys()]) {
    if (EPHEMERAL_TICKET_PARAMS.has(key.toLowerCase())) {
      strippedParams.push(key);
      parsed.searchParams.delete(key);
    }
  }
  return {
    sanitizedUrl: parsed.toString(),
    origin: parsed.origin,
    strippedParams,
  };
}

/**
 * Generate a compliant EZProxy URL in either Prefix Mode or Host-Rewrite `{host_dashed}` Mode.
 */
export function buildEzproxyUrl(
  targetUrl: string,
  institution: LiteratureInstitutionConfig | undefined,
): string | null {
  if (!institution) return null;
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return null;
  }
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return null;
  }

  const preferHostRewrite =
    institution.ezproxyMode === 'host_rewrite' ||
    (!institution.ezproxyPrefix && Boolean(institution.ezproxyHostPattern));

  if (preferHostRewrite && institution.ezproxyHostPattern) {
    const hostDashed = parsedTarget.hostname.toLowerCase().replace(/\./g, '-');
    const pathAndQuery = `${parsedTarget.pathname}${parsedTarget.search}`;
    const pattern = institution.ezproxyHostPattern.trim();
    if (pattern.includes('{host_dashed}')) {
      const hasPathToken = pattern.includes('{path_and_query}');
      const replaced = pattern
        .replace(/\{host_dashed\}/g, hostDashed)
        .replace(/\{path_and_query\}/g, pathAndQuery);
      return hasPathToken ? replaced : `${replaced.replace(/\/+$/, '')}${pathAndQuery}`;
    }
  }

  if (institution.ezproxyPrefix) {
    const prefix = institution.ezproxyPrefix.trim();
    if (prefix.includes('{url}')) {
      return prefix.replace(/\{url\}/g, encodeURIComponent(parsedTarget.toString()));
    }
    if (prefix.endsWith('url=') || prefix.includes('?url=') || prefix.includes('&url=')) {
      return `${prefix}${encodeURIComponent(parsedTarget.toString())}`;
    }
    return `${prefix.replace(/\/+$/, '')}/login?url=${encodeURIComponent(parsedTarget.toString())}`;
  }

  return null;
}

export function parseEzproxyUrl(rawUrl: string): {
  logicalHost: string;
  networkHost: string;
  isProxied: boolean;
  proxyKind?: 'ezproxy_prefix' | 'ezproxy_host_rewrite' | 'webvpn';
} {
  return extractLogicalHostFromProxyUrl(rawUrl);
}

export interface OpenUrl10Metadata {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  title?: string;
  journal?: string;
  year?: number | string | null;
  volume?: string;
  issue?: string;
  spage?: string;
  firstAuthorLastName?: string;
  issn?: string;
}

/**
 * Build a standards-compliant ANSI/NISO Z39.88-2004 OpenURL 1.0 resolver URL.
 */
export function buildOpenUrl10(
  resolverBaseUrl: string,
  meta: OpenUrl10Metadata,
): string {
  const parsed = new URL(resolverBaseUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported OpenURL resolver protocol: ${parsed.protocol}`);
  }
  parsed.searchParams.set('ctx_ver', 'Z39.88-2004');
  parsed.searchParams.set('rft_val_fmt', 'info:ofi/fmt:kev:mtx:journal');
  parsed.searchParams.set('rft.genre', 'article');

  if (meta.doi?.trim()) {
    const cleanDoi = meta.doi
      .trim()
      .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
      .replace(/^doi:\s*/i, '');
    parsed.searchParams.append('rft_id', `info:doi/${cleanDoi}`);
  }
  if (meta.pmid?.trim()) {
    const cleanPmid = meta.pmid.trim().replace(/^pmid:\s*/i, '');
    parsed.searchParams.append('rft_id', `info:pmid/${cleanPmid}`);
  }
  if (meta.title?.trim()) parsed.searchParams.set('rft.atitle', meta.title.trim());
  if (meta.journal?.trim()) parsed.searchParams.set('rft.jtitle', meta.journal.trim());
  if (meta.year !== undefined && meta.year !== null && String(meta.year).trim()) {
    parsed.searchParams.set('rft.date', String(meta.year).trim());
  }
  if (meta.firstAuthorLastName?.trim()) {
    parsed.searchParams.set('rft.aulast', meta.firstAuthorLastName.trim());
  }
  if (meta.volume?.trim()) parsed.searchParams.set('rft.volume', meta.volume.trim());
  if (meta.issue?.trim()) parsed.searchParams.set('rft.issue', meta.issue.trim());
  if (meta.spage?.trim()) parsed.searchParams.set('rft.spage', meta.spage.trim());
  if (meta.issn?.trim()) parsed.searchParams.set('rft.issn', meta.issn.trim());

  return parsed.toString();
}

export type InstitutionAccessChannelKind =
  | 'official_tdm_api'
  | 'ezproxy_prefix'
  | 'ezproxy_host_rewrite'
  | 'openurl_1_0'
  | 'webvpn_portal'
  | 'library_portal'
  | 'federation_visible_login'
  | 'visible_human_click_handoff';

export interface InstitutionAccessCandidate {
  channel: InstitutionAccessChannelKind;
  url: string;
  requiresVisibleBrowser: boolean;
  requiresHumanClick: boolean;
  description: string;
  campusProxyUrl?: string;
}

export interface ResolveInstitutionAccessInput {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  title?: string;
  journal?: string;
  year?: number | string | null;
  authors?: string[];
  publisher?: string;
  landingUrl?: string;
}

export interface InstitutionAccessPlan {
  adapter: LiteratureAdapterResolution;
  federation?: FederationRegistryEntry & { entityId?: string };
  candidates: InstitutionAccessCandidate[];
}

export function resolveInstitutionAccessPlan(
  input: ResolveInstitutionAccessInput,
  config: LiteratureConfig,
): InstitutionAccessPlan {
  const inst = config.institution;
  const targetUrl =
    input.landingUrl?.trim() ||
    (input.doi ? `https://doi.org/${input.doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')}` : '');

  const hasTdmKey = Boolean(
    config.tdm?.elsevierApiKey ||
      config.tdm?.wileyTdmToken ||
      config.tdm?.springerApiKey ||
      config.tdm?.ieeeApiKey,
  );

  const adapter = resolveLiteratureAdapter({
    url: targetUrl || undefined,
    doi: input.doi,
    journal: input.journal,
    publisher: input.publisher,
    hasTdmKey,
    institutionConfig: inst,
  });

  const candidates: InstitutionAccessCandidate[] = [];
  const campusProxyUrl = inst?.campusProxyUrl?.trim() || undefined;
  const requiresHumanClick = Boolean(adapter.capabilities.requiresVisibleHumanClick);

  // 1. Official TDM API (when configured and applicable)
  if (adapter.engine === 'official_tdm_api' && input.doi) {
    candidates.push({
      channel: 'official_tdm_api',
      url: `https://doi.org/${input.doi}`,
      requiresVisibleBrowser: false,
      requiresHumanClick: false,
      description: `优先通过 ${adapter.platformName} 官方授权 TDM 接口获取`,
    });
  }

  // 2. Dual-mode EZProxy (prefix or host_rewrite)
  if (targetUrl && (inst?.ezproxyHostPattern || inst?.ezproxyPrefix)) {
    const ezUrl = buildEzproxyUrl(targetUrl, inst);
    if (ezUrl) {
      const isHostRewrite =
        inst.ezproxyMode === 'host_rewrite' ||
        (!inst.ezproxyPrefix && Boolean(inst.ezproxyHostPattern));
      candidates.push({
        channel: isHostRewrite ? 'ezproxy_host_rewrite' : 'ezproxy_prefix',
        url: ezUrl,
        requiresVisibleBrowser: true,
        requiresHumanClick,
        description: isHostRewrite
          ? '通过本校域名重写式 EZProxy 通道访问'
          : '通过本校前缀式 EZProxy 通道访问',
        ...(campusProxyUrl ? { campusProxyUrl } : {}),
      });
    }
  }

  // 3. ANSI/NISO OpenURL 1.0 Resolver
  if (inst?.openUrlResolver) {
    try {
      const firstAuthorLastName = input.authors?.[0]
        ?.split(/[\s,]+/)
        .filter(Boolean)
        .slice(-1)[0];
      const openUrl = buildOpenUrl10(inst.openUrlResolver, {
        doi: input.doi,
        pmid: input.pmid,
        pmcid: input.pmcid,
        title: input.title,
        journal: input.journal,
        year: input.year,
        firstAuthorLastName,
      });
      candidates.push({
        channel: 'openurl_1_0',
        url: openUrl,
        requiresVisibleBrowser: true,
        requiresHumanClick,
        description: '通过本校 ANSI/NISO OpenURL 1.0 链接解析器定位馆藏全文',
        ...(campusProxyUrl ? { campusProxyUrl } : {}),
      });
    } catch {
      // ignore invalid resolver URL
    }
  }

  // 4. WebVPN / Library official portal (sanitized entry only, zero guessed encryption)
  if (inst?.webvpnUrl) {
    try {
      const clean = sanitizePortalEntryUrl(inst.webvpnUrl);
      candidates.push({
        channel: 'webvpn_portal',
        url: clean.sanitizedUrl,
        requiresVisibleBrowser: true,
        requiresHumanClick: true,
        description: '打开本校 WebVPN 入口并在可见浏览器中完成单篇认证与下载接管',
        ...(campusProxyUrl ? { campusProxyUrl } : {}),
      });
    } catch {
      // ignore invalid webvpn URL
    }
  } else if (inst?.portalUrl || inst?.libraryUrl) {
    try {
      const clean = sanitizePortalEntryUrl((inst.portalUrl || inst.libraryUrl)!);
      candidates.push({
        channel: 'library_portal',
        url: clean.sanitizedUrl,
        requiresVisibleBrowser: true,
        requiresHumanClick: true,
        description: '打开本校图书馆官方门户并在可见浏览器中导航获取',
        ...(campusProxyUrl ? { campusProxyUrl } : {}),
      });
    } catch {
      // ignore invalid portal URL
    }
  }

  // 5. Federation / Publisher official institutional login (never fabricated deep links)
  const fedEntry = inst?.federation ? LITERATURE_FEDERATION_REGISTRY[inst.federation] : undefined;
  if (targetUrl && (fedEntry || requiresHumanClick)) {
    candidates.push({
      channel: requiresHumanClick ? 'visible_human_click_handoff' : 'federation_visible_login',
      url: targetUrl,
      requiresVisibleBrowser: true,
      requiresHumanClick,
      description: requiresHumanClick
        ? `${adapter.platformName} 需在可见浏览器中由用户手动点击下载，系统自动接管核验归档`
        : fedEntry!.discoveryHint,
      ...(campusProxyUrl ? { campusProxyUrl } : {}),
    });
  }

  return {
    adapter,
    ...(fedEntry
      ? {
          federation: {
            ...fedEntry,
            ...(inst?.entityId ? { entityId: inst.entityId } : {}),
          },
        }
      : {}),
    candidates,
  };
}
