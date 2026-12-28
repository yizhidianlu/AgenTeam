/**
 * Shared contract for the `literature` (学术文献) plugin configuration
 * persisted at `~/.agenteam/plugins/literature/config.json`.
 */

export const OFFICIAL_LITERATURE_PLUGIN_ID = 'literature';

export type LiteratureDiscipline = 'all' | 'medicine' | 'cs' | 'general' | 'humanities_cn';

export type LiteratureChannelGroupId =
  | 'general'
  | 'medicine'
  | 'cs'
  | 'institution_tdm';

export type LiteratureBrowserEngineId =
  | 'auto'
  | 'system_chrome'
  | 'system_edge'
  | 'managed_chromium';

export type LiteratureInstitutionFederationId =
  | 'carsi'
  | 'cstcloud'
  | 'hkaf'
  | 'edugain'
  | 'openathens'
  | 'seamlessaccess'
  | 'custom';

export type LiteratureEzproxyMode = 'prefix' | 'host_rewrite';

export interface LiteratureInstitutionConfig {
  schoolId?: string;
  schoolName?: string;
  federation?: LiteratureInstitutionFederationId;
  entityId?: string;
  libraryUrl?: string;
  webvpnUrl?: string;
  portalUrl?: string;
  ezproxyPrefix?: string;
  ezproxyMode?: LiteratureEzproxyMode;
  ezproxyHostPattern?: string;
  openUrlResolver?: string;
  campusProxyUrl?: string;
  sessionPersistence?: 'shared' | 'ephemeral';
}

export interface LiteratureTdmConfig {
  elsevierApiKey?: string;
  wileyTdmToken?: string;
  springerApiKey?: string;
  ieeeApiKey?: string;
}

export interface LiteratureConfig {
  email?: string;
  defaultDiscipline?: LiteratureDiscipline;
  preferredBrowserEngine?: LiteratureBrowserEngineId;
  ncbiApiKey?: string;
  openAlexApiKey?: string;
  coreApiKey?: string;
  semanticScholarApiKey?: string;
  institution?: LiteratureInstitutionConfig;
  tdm?: LiteratureTdmConfig;
}

export interface LiteratureConfigUpdatePayload extends LiteratureConfig {
  clearSecrets?: LiteratureSecretFieldName[];
  clearInstitutionSession?: boolean;
}

/**
 * Redacted secret summary returned over HTTP GET/PUT responses so plaintext
 * API keys never leave the host process.
 */
export interface LiteratureSecretSummary {
  configured: boolean;
  last4?: string;
  storage?: 'keychain' | 'owner_only_file' | 'memory' | 'none';
}

export interface LiteratureRedactedSecrets {
  ncbiApiKey: LiteratureSecretSummary;
  openAlexApiKey: LiteratureSecretSummary;
  elsevierApiKey: LiteratureSecretSummary;
  wileyTdmToken: LiteratureSecretSummary;
  springerApiKey: LiteratureSecretSummary;
  ieeeApiKey?: LiteratureSecretSummary;
  coreApiKey?: LiteratureSecretSummary;
  semanticScholarApiKey?: LiteratureSecretSummary;
}

export type LiteratureSecretFieldName = keyof LiteratureRedactedSecrets;

export interface LiteratureChannelSpec {
  id: string;
  name: string;
  group: LiteratureChannelGroupId;
  requiresConfig?: boolean;
}

export interface LiteratureChannelGroupSpec {
  id: LiteratureChannelGroupId;
  channels: readonly LiteratureChannelSpec[];
}

export type LiteratureChannelErrorKind =
  | 'invalid_key'
  | 'unreachable'
  | 'rate_limited'
  | 'unconfigured';

export interface LiteratureChannelStatus {
  id: string;
  name: string;
  group: LiteratureChannelGroupId;
  ok: boolean;
  configured: boolean;
  latencyMs?: number;
  statusCode?: number;
  errorKind?: LiteratureChannelErrorKind;
  errorMessage?: string;
}

export interface LiteratureConfigResponse {
  success: boolean;
  config: LiteratureConfig;
  secrets?: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
  error?: string;
}

export interface LiteratureConnectivityResponse {
  success: boolean;
  channels: LiteratureChannelStatus[];
  checkedAt: string;
  error?: string;
}

export const LITERATURE_DISCIPLINES: readonly LiteratureDiscipline[] = [
  'all',
  'medicine',
  'cs',
  'general',
] as const;

export const LITERATURE_CHANNEL_GROUPS: readonly LiteratureChannelGroupSpec[] = [
  {
    id: 'general',
    channels: [
      { id: 'openalex', name: 'OpenAlex', group: 'general' },
      { id: 'crossref', name: 'Crossref', group: 'general' },
      { id: 'unpaywall', name: 'Unpaywall', group: 'general' },
      { id: 'semantic-scholar', name: 'Semantic Scholar', group: 'general' },
    ],
  },
  {
    id: 'medicine',
    channels: [
      { id: 'pubmed', name: 'PubMed', group: 'medicine' },
      { id: 'europe-pmc', name: 'Europe PMC', group: 'medicine' },
      { id: 'biorxiv-medrxiv', name: 'bioRxiv·medRxiv', group: 'medicine' },
    ],
  },
  {
    id: 'cs',
    channels: [
      { id: 'arxiv', name: 'arXiv', group: 'cs' },
      { id: 'openreview', name: 'OpenReview', group: 'cs' },
      { id: 'dblp', name: 'DBLP', group: 'cs' },
    ],
  },
  {
    id: 'institution_tdm',
    channels: [
      { id: 'institution-proxy', name: '机构代理', group: 'institution_tdm', requiresConfig: true },
      { id: 'elsevier', name: 'Elsevier', group: 'institution_tdm', requiresConfig: true },
      { id: 'wiley', name: 'Wiley', group: 'institution_tdm', requiresConfig: true },
      { id: 'springer', name: 'Springer', group: 'institution_tdm', requiresConfig: true },
    ],
  },
] as const;

export const LITERATURE_CHANNELS: readonly LiteratureChannelSpec[] =
  LITERATURE_CHANNEL_GROUPS.flatMap((group) => group.channels);

export const DEFAULT_LITERATURE_CONFIG: LiteratureConfig = {
  defaultDiscipline: 'all',
};

const PLACEHOLDER_EMAILS = new Set([
  'user@agenteam.local',
  'test@example.com',
  'example@example.com',
  'user@example.com',
  'foo@bar.com',
  'none@example.com',
]);

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isValidLiteratureContactEmail(email: string | undefined | null): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || PLACEHOLDER_EMAILS.has(normalized)) return false;
  if (normalized.endsWith('.local') || normalized.endsWith('.invalid')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized);
}

export function isLiteratureDiscipline(value: unknown): value is LiteratureDiscipline {
  return (
    value === 'all' ||
    value === 'medicine' ||
    value === 'cs' ||
    value === 'general' ||
    value === 'humanities_cn'
  );
}

export function isLiteraturePluginId(pluginId: string | undefined | null): boolean {
  if (!pluginId) return false;
  const normalized = pluginId.trim().toLowerCase();
  return (
    normalized === OFFICIAL_LITERATURE_PLUGIN_ID ||
    normalized === `plugin:${OFFICIAL_LITERATURE_PLUGIN_ID}` ||
    normalized === `skill:${OFFICIAL_LITERATURE_PLUGIN_ID}`
  );
}

export function normalizeLiteratureConfig(raw: unknown): LiteratureConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawInst =
    input.institution && typeof input.institution === 'object'
      ? (input.institution as Record<string, unknown>)
      : {};
  const rawTdm =
    input.tdm && typeof input.tdm === 'object'
      ? (input.tdm as Record<string, unknown>)
      : {};

  const email = cleanOptionalString(input.email);
  const defaultDiscipline = isLiteratureDiscipline(input.defaultDiscipline)
    ? input.defaultDiscipline
    : 'all';
  const rawEngine = cleanOptionalString(input.preferredBrowserEngine);
  const preferredBrowserEngine: LiteratureBrowserEngineId | undefined =
    rawEngine === 'auto' ||
    rawEngine === 'system_chrome' ||
    rawEngine === 'system_edge' ||
    rawEngine === 'managed_chromium'
      ? rawEngine
      : undefined;
  const ncbiApiKey = cleanOptionalString(input.ncbiApiKey);
  const openAlexApiKey = cleanOptionalString(input.openAlexApiKey);
  const coreApiKey = cleanOptionalString(input.coreApiKey);
  const semanticScholarApiKey = cleanOptionalString(input.semanticScholarApiKey);

  const schoolId = cleanOptionalString(rawInst.schoolId);
  const schoolName = cleanOptionalString(rawInst.schoolName);
  const rawFed = cleanOptionalString(rawInst.federation);
  const federation: LiteratureInstitutionFederationId | undefined =
    rawFed === 'carsi' ||
    rawFed === 'cstcloud' ||
    rawFed === 'hkaf' ||
    rawFed === 'edugain' ||
    rawFed === 'openathens' ||
    rawFed === 'seamlessaccess' ||
    rawFed === 'custom'
      ? rawFed
      : undefined;
  const entityId = cleanOptionalString(rawInst.entityId);
  const libraryUrl = cleanOptionalString(rawInst.libraryUrl);
  const webvpnUrl = cleanOptionalString(rawInst.webvpnUrl);
  const portalUrl = cleanOptionalString(rawInst.portalUrl);
  const ezproxyPrefix = cleanOptionalString(rawInst.ezproxyPrefix);
  const ezproxyMode: LiteratureEzproxyMode | undefined =
    rawInst.ezproxyMode === 'prefix' || rawInst.ezproxyMode === 'host_rewrite'
      ? rawInst.ezproxyMode
      : undefined;
  const ezproxyHostPattern = cleanOptionalString(rawInst.ezproxyHostPattern);
  const openUrlResolver = cleanOptionalString(rawInst.openUrlResolver);
  const campusProxyUrl = cleanOptionalString(rawInst.campusProxyUrl);
  const sessionPersistence: 'shared' | 'ephemeral' | undefined =
    rawInst.sessionPersistence === 'shared' || rawInst.sessionPersistence === 'ephemeral'
      ? rawInst.sessionPersistence
      : undefined;
  const institution: LiteratureInstitutionConfig | undefined =
    schoolId ||
    schoolName ||
    federation ||
    entityId ||
    libraryUrl ||
    webvpnUrl ||
    portalUrl ||
    ezproxyPrefix ||
    ezproxyMode ||
    ezproxyHostPattern ||
    openUrlResolver ||
    campusProxyUrl ||
    sessionPersistence
      ? {
          ...(schoolId ? { schoolId } : {}),
          ...(schoolName ? { schoolName } : {}),
          ...(federation ? { federation } : {}),
          ...(entityId ? { entityId } : {}),
          ...(libraryUrl ? { libraryUrl } : {}),
          ...(webvpnUrl ? { webvpnUrl } : {}),
          ...(portalUrl ? { portalUrl } : {}),
          ...(ezproxyPrefix ? { ezproxyPrefix } : {}),
          ...(ezproxyMode ? { ezproxyMode } : {}),
          ...(ezproxyHostPattern ? { ezproxyHostPattern } : {}),
          ...(openUrlResolver ? { openUrlResolver } : {}),
          ...(campusProxyUrl ? { campusProxyUrl } : {}),
          ...(sessionPersistence ? { sessionPersistence } : {}),
        }
      : undefined;

  const elsevierApiKey = cleanOptionalString(rawTdm.elsevierApiKey);
  const wileyTdmToken = cleanOptionalString(rawTdm.wileyTdmToken);
  const springerApiKey = cleanOptionalString(rawTdm.springerApiKey);
  const ieeeApiKey = cleanOptionalString(rawTdm.ieeeApiKey);
  const tdm: LiteratureTdmConfig | undefined =
    elsevierApiKey || wileyTdmToken || springerApiKey || ieeeApiKey
      ? {
          ...(elsevierApiKey ? { elsevierApiKey } : {}),
          ...(wileyTdmToken ? { wileyTdmToken } : {}),
          ...(springerApiKey ? { springerApiKey } : {}),
          ...(ieeeApiKey ? { ieeeApiKey } : {}),
        }
      : undefined;

  return {
    ...(email ? { email } : {}),
    defaultDiscipline,
    ...(preferredBrowserEngine ? { preferredBrowserEngine } : {}),
    ...(ncbiApiKey ? { ncbiApiKey } : {}),
    ...(openAlexApiKey ? { openAlexApiKey } : {}),
    ...(coreApiKey ? { coreApiKey } : {}),
    ...(semanticScholarApiKey ? { semanticScholarApiKey } : {}),
    ...(institution ? { institution } : {}),
    ...(tdm ? { tdm } : {}),
  };
}

export function summarizeLiteratureSecret(secret: string | undefined): LiteratureSecretSummary {
  const cleaned = cleanOptionalString(secret);
  if (!cleaned) {
    return { configured: false };
  }
  return {
    configured: true,
    last4: cleaned.length > 4 ? cleaned.slice(-4) : '****',
  };
}

export function extractLiteratureSecretSummaries(
  config: LiteratureConfig,
): LiteratureRedactedSecrets {
  const ieeeSummary = summarizeLiteratureSecret(config.tdm?.ieeeApiKey);
  const coreSummary = summarizeLiteratureSecret(config.coreApiKey);
  const s2Summary = summarizeLiteratureSecret(config.semanticScholarApiKey);
  return {
    ncbiApiKey: summarizeLiteratureSecret(config.ncbiApiKey),
    openAlexApiKey: summarizeLiteratureSecret(config.openAlexApiKey),
    elsevierApiKey: summarizeLiteratureSecret(config.tdm?.elsevierApiKey),
    wileyTdmToken: summarizeLiteratureSecret(config.tdm?.wileyTdmToken),
    springerApiKey: summarizeLiteratureSecret(config.tdm?.springerApiKey),
    ...(ieeeSummary.configured ? { ieeeApiKey: ieeeSummary } : {}),
    ...(coreSummary.configured ? { coreApiKey: coreSummary } : {}),
    ...(s2Summary.configured ? { semanticScholarApiKey: s2Summary } : {}),
  };
}

/**
 * Strip all plaintext API keys / tokens from `config` for safe transport over
 * HTTP responses, logs, and task snapshots, while exposing `{ configured, last4 }`
 * summaries via `secrets`.
 */
export function redactLiteratureConfigForTransport(config: LiteratureConfig): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
} {
  const normalized = normalizeLiteratureConfig(config);
  const secrets = extractLiteratureSecretSummaries(normalized);
  const safeConfig: LiteratureConfig = {
    ...(normalized.email ? { email: normalized.email } : {}),
    defaultDiscipline: normalized.defaultDiscipline ?? 'all',
    ...(normalized.preferredBrowserEngine
      ? { preferredBrowserEngine: normalized.preferredBrowserEngine }
      : {}),
    ...(normalized.institution ? { institution: { ...normalized.institution } } : {}),
  };
  return { config: safeConfig, secrets };
}

export function hasLiteratureInstitutionAccess(config: LiteratureConfig): boolean {
  return Boolean(
    config.institution?.ezproxyPrefix ||
      config.institution?.ezproxyHostPattern ||
      config.institution?.openUrlResolver ||
      config.institution?.webvpnUrl ||
      config.institution?.portalUrl ||
      config.institution?.federation,
  );
}

export interface RecognizedLibraryDomain {
  domain: string;
  ezproxyPrefix?: string;
  mode?: 'prefix' | 'host_rewrite' | 'webvpn' | 'portal';
  ezproxyHostPattern?: string;
  logicalHost?: string;
  sanitizedPortalUrl?: string;
}

const EPHEMERAL_PORTAL_PARAM_RE = /^(?:ticket|st|token|access_token|id_token|session|sessionid|jsessionid|sid|phpsessid|auth|auth_token|code|nonce|state|wengine_vpn_ticket)$/i;

function stripEphemeralPortalParams(parsed: URL): string {
  const clean = new URL(parsed.toString());
  clean.hash = '';
  for (const key of [...clean.searchParams.keys()]) {
    if (EPHEMERAL_PORTAL_PARAM_RE.test(key)) {
      clean.searchParams.delete(key);
    }
  }
  return clean.toString();
}

/**
 * Parse a single user-pasted university library article URL (e.g.
 * `https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/...`,
 * `https://ezproxy.fudan.edu.cn/login?url=...`, or `https://webvpn.school.edu/...`)
 * and recognize its EZProxy mode (`prefix` vs `host_rewrite`), logical host,
 * normalized login prefix, or sanitized portal/WebVPN entry URL.
 */
export function recognizeLiteratureLibraryDomain(
  rawUrl: string | undefined | null,
): RecognizedLibraryDomain | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
    return null;
  }
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.')) return null;

  const ezproxyIdx = host.indexOf('.ezproxy.');
  if (ezproxyIdx > 0) {
    const dashedPrefix = host.slice(0, ezproxyIdx);
    const domain = host.slice(ezproxyIdx + 1);
    const logicalHost = dashedPrefix.includes('-')
      ? dashedPrefix.replace(/-/g, '.')
      : dashedPrefix;
    return {
      domain,
      mode: 'host_rewrite',
      ezproxyPrefix: `https://${domain}/login?url=`,
      ezproxyHostPattern: `https://{host_dashed}.${domain}{path_and_query}`,
      logicalHost,
    };
  }
  if (host.startsWith('ezproxy.') || host.includes('proxy')) {
    const existingLogin =
      parsed.pathname.includes('/login') && parsed.search.includes('url=')
        ? `${parsed.origin}${parsed.pathname}?url=`
        : `https://${host}/login?url=`;
    let logicalHost: string | undefined;
    const embeddedTarget = parsed.searchParams.get('url');
    if (embeddedTarget) {
      try {
        logicalHost = new URL(embeddedTarget).hostname.toLowerCase();
      } catch {
        // ignore invalid embedded url
      }
    }
    return {
      domain: host,
      mode: 'prefix',
      ezproxyPrefix: existingLogin,
      ...(logicalHost ? { logicalHost } : {}),
    };
  }
  const sanitizedPortalUrl = stripEphemeralPortalParams(parsed);
  if (host.includes('webvpn') || host.includes('vpn.')) {
    return {
      domain: host,
      mode: 'webvpn',
      ezproxyPrefix: sanitizedPortalUrl,
      sanitizedPortalUrl,
    };
  }
  return {
    domain: host,
    mode: 'portal',
    ezproxyPrefix: sanitizedPortalUrl,
    sanitizedPortalUrl,
  };
}
