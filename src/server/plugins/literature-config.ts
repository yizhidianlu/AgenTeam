import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_LITERATURE_CONFIG,
  LITERATURE_CHANNELS,
  isValidLiteratureContactEmail,
  normalizeLiteratureConfig,
  redactLiteratureConfigForTransport,
  type LiteratureChannelErrorKind,
  type LiteratureChannelSpec,
  type LiteratureChannelStatus,
  type LiteratureConfig,
  type LiteratureRedactedSecrets,
  type LiteratureSecretFieldName,
} from '../../shared/literatureConfig';
import {
  isManagementHostAvailable,
  managementApi,
} from '../utils/management-api-client';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import { scrubSecretsFromText } from './literature-security';

const PROBE_TIMEOUT_MS = 5000;

export const ALL_LITERATURE_SECRET_FIELDS: readonly LiteratureSecretFieldName[] = [
  'ncbiApiKey',
  'openAlexApiKey',
  'elsevierApiKey',
  'wileyTdmToken',
  'springerApiKey',
  'ieeeApiKey',
  'coreApiKey',
  'semanticScholarApiKey',
] as const;

export interface LiteratureSecretVaultUpdateRequest {
  set?: Partial<Record<LiteratureSecretFieldName, string>>;
  delete?: LiteratureSecretFieldName[];
  migrateLegacy?: boolean;
}

export interface LiteratureSecretVaultResult {
  ok: boolean;
  secrets: Partial<Record<LiteratureSecretFieldName, string>>;
  error?: string;
}

export interface LiteratureSecretVaultAdapter {
  isAvailable(): boolean;
  /**
   * True only for durable backing vaults (e.g. OS Keychain or an explicitly
   * injected durable test vault). Ephemeral in-process memory caches MUST
   * return `false` so sync reads NEVER delete legacy plaintext from disk!
   */
  isDurable?(): boolean;
  getSecrets(): LiteratureSecretVaultResult;
  updateSecrets(req: LiteratureSecretVaultUpdateRequest): LiteratureSecretVaultResult;
}

/**
 * In-memory vault scoped per `userDir`. Defaults to `durable: false` so sync
 * reads never wipe legacy plaintext keys from `config.json` before Rust OS
 * Keychain migration succeeds.
 */
export class MemoryLiteratureSecretVault implements LiteratureSecretVaultAdapter {
  private readonly store = new Map<LiteratureSecretFieldName, string>();
  private readonly durable: boolean;

  constructor(options?: { durable?: boolean }) {
    this.durable = options?.durable ?? false;
  }

  isAvailable(): boolean {
    return true;
  }

  isDurable(): boolean {
    return this.durable;
  }

  clear(): void {
    this.store.clear();
  }

  getSecrets(): LiteratureSecretVaultResult {
    const out: Partial<Record<LiteratureSecretFieldName, string>> = {};
    for (const [k, v] of this.store.entries()) {
      out[k] = v;
    }
    return { ok: true, secrets: out };
  }

  updateSecrets(req: LiteratureSecretVaultUpdateRequest): LiteratureSecretVaultResult {
    if (req.set) {
      for (const [k, v] of Object.entries(req.set)) {
        if (typeof v === 'string' && v.trim()) {
          this.store.set(k as LiteratureSecretFieldName, v.trim());
        }
      }
    }
    if (req.delete) {
      for (const k of req.delete) {
        this.store.delete(k);
      }
    }
    return this.getSecrets();
  }
}

const memoryVaultByUserDir = new Map<string, MemoryLiteratureSecretVault>();
const hydratedUserDirs = new Set<string>();
const hydrationInFlight = new Map<string, Promise<boolean>>();

export function getDefaultMemorySecretVault(userDir: string): MemoryLiteratureSecretVault {
  const key = resolve(userDir).toLowerCase();
  let vault = memoryVaultByUserDir.get(key);
  if (!vault) {
    vault = new MemoryLiteratureSecretVault({ durable: false });
    memoryVaultByUserDir.set(key, vault);
  }
  return vault;
}

/** Test helper to simulate a process restart wiping in-memory secret cache. */
export function resetLiteratureMemorySecretCacheForTest(userDir: string): void {
  const key = resolve(userDir).toLowerCase();
  memoryVaultByUserDir.get(key)?.clear();
  hydratedUserDirs.delete(key);
  hydrationInFlight.delete(key);
}

export interface HydrateSecretsOptions {
  managementApiFn?: typeof managementApi;
  force?: boolean;
}

/**
 * Single-Flight hydration & durable Rust OS Keychain migration barrier (P0-1 + P2-3).
 *
 * When running under the Rust host (or with an injected `managementApiFn`):
 * 1. If legacy plaintext secrets still exist in `config.json`, triggers
 *    `POST /api/internal/literature/secrets/migrate` so Rust writes to the real
 *    OS Keychain, verifies read-back equality, and atomically purges plaintext.
 *    If Rust returns failure, disk plaintext is preserved untouched.
 * 2. Hydrates the in-process secret cache via `GET /api/internal/literature/secrets`.
 */
export async function ensureLiteratureSecretsHydrated(
  userDir = getAgenTeamUserDir(),
  options?: HydrateSecretsOptions,
): Promise<boolean> {
  const apiFn = options?.managementApiFn ?? managementApi;
  const hostReady = Boolean(options?.managementApiFn) || isManagementHostAvailable();
  if (!hostReady) return false;

  const key = resolve(userDir).toLowerCase();
  if (!options?.force && hydratedUserDirs.has(key)) {
    return true;
  }

  const existingFlight = hydrationInFlight.get(key);
  if (existingFlight && !options?.force) {
    return existingFlight;
  }

  const run = (async (): Promise<boolean> => {
    try {
      const configPath = getLiteratureConfigPath(userDir);
      if (existsSync(configPath)) {
        try {
          const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
          const legacySecrets = extractSecretsMapFromConfig(normalizeLiteratureConfig(raw));
          if (Object.keys(legacySecrets).length > 0) {
            await apiFn('/api/internal/literature/secrets/migrate', 'POST');
          }
        } catch {
          // Non-fatal: proceed to hydrate whatever Rust Keychain holds.
        }
      }

      const resp = await apiFn('/api/internal/literature/secrets', 'GET');
      if (resp.ok !== true || !resp.secrets || typeof resp.secrets !== 'object') {
        return false;
      }
      const cache = getDefaultMemorySecretVault(userDir);
      const incoming = resp.secrets as Record<string, unknown>;
      const toSet: Partial<Record<LiteratureSecretFieldName, string>> = {};
      const toDelete: LiteratureSecretFieldName[] = [];
      for (const field of ALL_LITERATURE_SECRET_FIELDS) {
        const val = incoming[field];
        if (typeof val === 'string' && val.trim()) {
          toSet[field] = val.trim();
        } else {
          toDelete.push(field);
        }
      }
      cache.updateSecrets({ set: toSet, delete: toDelete });
      hydratedUserDirs.add(key);
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    if (hydrationInFlight.get(key) === run) {
      hydrationInFlight.delete(key);
    }
  });

  hydrationInFlight.set(key, run);
  return run;
}

/**
 * Hydrate the in-process secret cache from Rust Keychain via Management API.
 * Alias preserved for startup callers.
 */
export async function hydrateLiteratureSecretsFromRustKeychain(
  userDir = getAgenTeamUserDir(),
): Promise<boolean> {
  return ensureLiteratureSecretsHydrated(userDir);
}

export function getLiteratureConfigPath(userDir = getAgenTeamUserDir()): string {
  return join(userDir, 'plugins', 'literature', 'config.json');
}

function hasValidCookieOrMetaArtifact(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const metaPath = join(dir, '.agenteam-session-meta.json');
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        authenticated?: boolean;
        expiresAtMs?: number;
      };
      if (meta.authenticated === true) {
        if (typeof meta.expiresAtMs === 'number' && meta.expiresAtMs <= Date.now()) {
          return false;
        }
        return true;
      }
    } catch {
      // ignore corrupt meta
    }
  }
  const cookieFiles = [
    join(dir, 'Default', 'Network', 'Cookies'),
    join(dir, 'Default', 'Cookies'),
    join(dir, 'Network', 'Cookies'),
    join(dir, 'Cookies'),
    join(dir, 'cookies.db'),
  ];
  for (const file of cookieFiles) {
    if (!existsSync(file)) continue;
    try {
      const stat = statSync(file);
      if (stat.isFile() && stat.size > 0) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * Check whether an institutional browser profile directory contains real
 * authenticated session artifacts (non-empty cookie database or valid session
 * metadata), rejecting empty directories and lock-file-only false positives.
 */
export function isInstitutionBrowserSessionReady(userDir = getAgenTeamUserDir()): boolean {
  // 1. v3 per-school × per-engine profile tree
  const profilesRoot = join(userDir, 'plugins', 'literature', 'profiles');
  if (existsSync(profilesRoot)) {
    try {
      for (const school of readdirSync(profilesRoot)) {
        const schoolDir = join(profilesRoot, school);
        try {
          if (!statSync(schoolDir).isDirectory()) continue;
          for (const engine of readdirSync(schoolDir)) {
            if (hasValidCookieOrMetaArtifact(join(schoolDir, engine))) {
              return true;
            }
          }
        } catch {
          // ignore unreadable school dir
        }
      }
    } catch {
      // ignore unreadable profiles root
    }
  }

  // 2. Legacy v2 / webview profile directories (strict cookie/meta check only)
  const legacyCandidates = [
    join(userDir, 'plugins', 'literature', 'institution-webview-profile'),
    join(userDir, 'plugins', 'literature', 'browser-profile'),
    join(userDir, 'browser-profile'),
  ];
  for (const dir of legacyCandidates) {
    if (hasValidCookieOrMetaArtifact(dir)) return true;
  }
  return false;
}

function stripSecretsFromConfigForDisk(config: LiteratureConfig): LiteratureConfig {
  const normalized = normalizeLiteratureConfig(config);
  return {
    ...(normalized.email ? { email: normalized.email } : {}),
    defaultDiscipline: normalized.defaultDiscipline ?? 'all',
    ...(normalized.preferredBrowserEngine
      ? { preferredBrowserEngine: normalized.preferredBrowserEngine }
      : {}),
    ...(normalized.institution ? { institution: { ...normalized.institution } } : {}),
  };
}

function extractSecretsMapFromConfig(
  config: LiteratureConfig,
): Partial<Record<LiteratureSecretFieldName, string>> {
  const out: Partial<Record<LiteratureSecretFieldName, string>> = {};
  if (config.ncbiApiKey) out.ncbiApiKey = config.ncbiApiKey;
  if (config.openAlexApiKey) out.openAlexApiKey = config.openAlexApiKey;
  if (config.tdm?.elsevierApiKey) out.elsevierApiKey = config.tdm.elsevierApiKey;
  if (config.tdm?.wileyTdmToken) out.wileyTdmToken = config.tdm.wileyTdmToken;
  if (config.tdm?.springerApiKey) out.springerApiKey = config.tdm.springerApiKey;
  if (config.tdm?.ieeeApiKey) out.ieeeApiKey = config.tdm.ieeeApiKey;
  if (config.coreApiKey) out.coreApiKey = config.coreApiKey;
  if (config.semanticScholarApiKey) out.semanticScholarApiKey = config.semanticScholarApiKey;
  return out;
}

function applySecretsMapToConfig(
  baseConfig: LiteratureConfig,
  secrets: Partial<Record<LiteratureSecretFieldName, string>>,
): LiteratureConfig {
  const tdm =
    secrets.elsevierApiKey ||
    secrets.wileyTdmToken ||
    secrets.springerApiKey ||
    secrets.ieeeApiKey
      ? {
          ...(secrets.elsevierApiKey ? { elsevierApiKey: secrets.elsevierApiKey } : {}),
          ...(secrets.wileyTdmToken ? { wileyTdmToken: secrets.wileyTdmToken } : {}),
          ...(secrets.springerApiKey ? { springerApiKey: secrets.springerApiKey } : {}),
          ...(secrets.ieeeApiKey ? { ieeeApiKey: secrets.ieeeApiKey } : {}),
        }
      : undefined;

  return {
    ...stripSecretsFromConfigForDisk(baseConfig),
    ...(secrets.ncbiApiKey ? { ncbiApiKey: secrets.ncbiApiKey } : {}),
    ...(secrets.openAlexApiKey ? { openAlexApiKey: secrets.openAlexApiKey } : {}),
    ...(secrets.coreApiKey ? { coreApiKey: secrets.coreApiKey } : {}),
    ...(secrets.semanticScholarApiKey
      ? { semanticScholarApiKey: secrets.semanticScholarApiKey }
      : {}),
    ...(tdm ? { tdm } : {}),
  };
}

function atomicWriteConfigDiskOnly(configPath: string, safeConfig: LiteratureConfig): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(safeConfig, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on platforms with limited POSIX mode bits.
  }
  renameSync(tmpPath, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Best-effort on platforms with limited POSIX mode bits.
  }
}

/**
 * Internal host-only reader returning full config including stored secrets.
 * Automatically migrates any legacy plaintext secrets from `config.json` into
 * the active secret vault and scrubs `config.json` once verified.
 */
export function readLiteratureConfigInternal(
  userDir = getAgenTeamUserDir(),
  options?: { secretVault?: LiteratureSecretVaultAdapter },
): {
  config: LiteratureConfig;
  configPath: string;
  browserSessionReady: boolean;
} {
  const configPath = getLiteratureConfigPath(userDir);
  const vault = options?.secretVault ?? getDefaultMemorySecretVault(userDir);

  let diskConfig: LiteratureConfig = { ...DEFAULT_LITERATURE_CONFIG };
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      diskConfig = normalizeLiteratureConfig(raw);
    } catch {
      diskConfig = { ...DEFAULT_LITERATURE_CONFIG };
    }
  }

  const legacySecrets = extractSecretsMapFromConfig(diskConfig);
  const legacyKeys = Object.keys(legacySecrets) as LiteratureSecretFieldName[];

  // P0-1 guard: NEVER wipe legacy plaintext from disk unless an explicitly
  // injected DURABLE vault (`isDurable() === true`) confirmed write + read-back!
  // Default ephemeral in-process memory cache is 100% read-only on disk.
  const canDurableMigrateSync =
    Boolean(options?.secretVault) &&
    vault.isAvailable() &&
    vault.isDurable?.() === true;
  if (legacyKeys.length > 0 && canDurableMigrateSync) {
    const migrated = vault.updateSecrets({ set: legacySecrets, migrateLegacy: true });
    if (migrated.ok) {
      const verified = vault.getSecrets();
      const allVerified =
        verified.ok && legacyKeys.every((k) => verified.secrets[k] === legacySecrets[k]);
      if (allVerified) {
        try {
          atomicWriteConfigDiskOnly(configPath, stripSecretsFromConfigForDisk(diskConfig));
        } catch {
          // Keep non-fatal if disk is temporarily read-only
        }
      }
    }
  }

  const vaultResult = vault.isAvailable() ? vault.getSecrets() : { ok: false, secrets: {} };
  const mergedSecrets: Partial<Record<LiteratureSecretFieldName, string>> = {
    ...legacySecrets,
    ...(vaultResult.ok ? vaultResult.secrets : {}),
  };

  const config = applySecretsMapToConfig(diskConfig, mergedSecrets);
  return {
    config,
    configPath,
    browserSessionReady: isInstitutionBrowserSessionReady(userDir),
  };
}

/**
 * Transport-safe reader for HTTP GET responses (Advisory A3): strips all
 * plaintext API keys/tokens and returns `{ configured, last4 }` summaries.
 */
export function readLiteratureConfig(
  userDir = getAgenTeamUserDir(),
  options?: { secretVault?: LiteratureSecretVaultAdapter },
): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
} {
  const internal = readLiteratureConfigInternal(userDir, options);
  const redacted = redactLiteratureConfigForTransport(internal.config);
  return {
    config: redacted.config,
    secrets: redacted.secrets,
    configPath: internal.configPath,
    browserSessionReady: internal.browserSessionReady,
  };
}

export async function readLiteratureConfigAsync(
  userDir = getAgenTeamUserDir(),
  options?: { secretVault?: LiteratureSecretVaultAdapter; managementApiFn?: typeof managementApi },
): Promise<{
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
}> {
  if (!options?.secretVault) {
    await ensureLiteratureSecretsHydrated(userDir, {
      managementApiFn: options?.managementApiFn,
    });
  }
  return readLiteratureConfig(userDir, options);
}

export interface WriteLiteratureConfigOptions {
  /**
   * When true (HTTP PUT default), omitting a secret key from the payload
   * preserves the existing stored secret while explicit `""` / `null` or
   * listing it in `clearSecrets` removes it.
   */
  preserveOmittedSecrets?: boolean;
  secretVault?: LiteratureSecretVaultAdapter;
  managementApiFn?: typeof managementApi;
}

function mergeSecretsOnWrite(
  rawInput: unknown,
  existing: LiteratureConfig,
  preserveOmittedSecrets: boolean,
): {
  merged: LiteratureConfig;
  secretSet: Partial<Record<LiteratureSecretFieldName, string>>;
  secretDelete: LiteratureSecretFieldName[];
  touchedSecrets: boolean;
} {
  const normalized = normalizeLiteratureConfig(rawInput);
  if (!preserveOmittedSecrets) {
    const nextSecrets = extractSecretsMapFromConfig(normalized);
    const prevSecrets = extractSecretsMapFromConfig(existing);
    const secretDelete = ALL_LITERATURE_SECRET_FIELDS.filter(
      (f) => prevSecrets[f] && !nextSecrets[f],
    );
    return {
      merged: normalized,
      secretSet: nextSecrets,
      secretDelete,
      touchedSecrets: Object.keys(nextSecrets).length > 0 || secretDelete.length > 0,
    };
  }

  const inputObj =
    rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
  const rawTdm =
    inputObj.tdm && typeof inputObj.tdm === 'object'
      ? (inputObj.tdm as Record<string, unknown>)
      : undefined;
  const clearSet = new Set<LiteratureSecretFieldName>(
    Array.isArray(inputObj.clearSecrets)
      ? inputObj.clearSecrets.filter((x): x is LiteratureSecretFieldName => typeof x === 'string')
      : [],
  );

  const secretSet: Partial<Record<LiteratureSecretFieldName, string>> = {};
  const secretDelete: LiteratureSecretFieldName[] = [];
  let touchedSecrets = false;

  const resolveField = (
    field: LiteratureSecretFieldName,
    hasOwn: boolean,
    incoming: string | undefined,
    prev: string | undefined,
  ): string | undefined => {
    if (clearSet.has(field)) {
      touchedSecrets = true;
      secretDelete.push(field);
      return undefined;
    }
    if (hasOwn) {
      touchedSecrets = true;
      if (incoming) {
        secretSet[field] = incoming;
      } else {
        secretDelete.push(field);
      }
      return incoming;
    }
    return prev;
  };

  const ncbiApiKey = resolveField(
    'ncbiApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'ncbiApiKey'),
    normalized.ncbiApiKey,
    existing.ncbiApiKey,
  );
  const openAlexApiKey = resolveField(
    'openAlexApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'openAlexApiKey'),
    normalized.openAlexApiKey,
    existing.openAlexApiKey,
  );
  const coreApiKey = resolveField(
    'coreApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'coreApiKey'),
    normalized.coreApiKey,
    existing.coreApiKey,
  );
  const semanticScholarApiKey = resolveField(
    'semanticScholarApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'semanticScholarApiKey'),
    normalized.semanticScholarApiKey,
    existing.semanticScholarApiKey,
  );
  const elsevierApiKey = resolveField(
    'elsevierApiKey',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'elsevierApiKey')),
    normalized.tdm?.elsevierApiKey,
    existing.tdm?.elsevierApiKey,
  );
  const wileyTdmToken = resolveField(
    'wileyTdmToken',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'wileyTdmToken')),
    normalized.tdm?.wileyTdmToken,
    existing.tdm?.wileyTdmToken,
  );
  const springerApiKey = resolveField(
    'springerApiKey',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'springerApiKey')),
    normalized.tdm?.springerApiKey,
    existing.tdm?.springerApiKey,
  );
  const ieeeApiKey = resolveField(
    'ieeeApiKey',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'ieeeApiKey')),
    normalized.tdm?.ieeeApiKey,
    existing.tdm?.ieeeApiKey,
  );

  const tdm =
    elsevierApiKey || wileyTdmToken || springerApiKey || ieeeApiKey
      ? {
          ...(elsevierApiKey ? { elsevierApiKey } : {}),
          ...(wileyTdmToken ? { wileyTdmToken } : {}),
          ...(springerApiKey ? { springerApiKey } : {}),
          ...(ieeeApiKey ? { ieeeApiKey } : {}),
        }
      : undefined;

  const merged: LiteratureConfig = {
    ...(normalized.email ? { email: normalized.email } : {}),
    defaultDiscipline: normalized.defaultDiscipline ?? 'all',
    ...(normalized.preferredBrowserEngine
      ? { preferredBrowserEngine: normalized.preferredBrowserEngine }
      : {}),
    ...(ncbiApiKey ? { ncbiApiKey } : {}),
    ...(openAlexApiKey ? { openAlexApiKey } : {}),
    ...(coreApiKey ? { coreApiKey } : {}),
    ...(semanticScholarApiKey ? { semanticScholarApiKey } : {}),
    ...(normalized.institution ? { institution: normalized.institution } : {}),
    ...(tdm ? { tdm } : {}),
  };

  return { merged, secretSet, secretDelete, touchedSecrets };
}

/**
 * Persist non-sensitive literature config atomically to `config.json` (zero
 * plaintext API keys on disk!) and persist secrets exclusively in the active
 * secret vault. Fails closed (`KEYCHAIN_UNAVAILABLE`) if secret persistence fails.
 */
export function writeLiteratureConfig(
  input: unknown,
  userDir = getAgenTeamUserDir(),
  options?: WriteLiteratureConfigOptions,
): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
} {
  const vault = options?.secretVault ?? getDefaultMemorySecretVault(userDir);
  const existing = readLiteratureConfigInternal(userDir, { secretVault: vault }).config;
  const preserveOmittedSecrets = options?.preserveOmittedSecrets ?? true;
  const { merged, secretSet, secretDelete, touchedSecrets } = mergeSecretsOnWrite(
    input,
    existing,
    preserveOmittedSecrets,
  );

  if (touchedSecrets) {
    if (!vault.isAvailable()) {
      throw new Error('KEYCHAIN_UNAVAILABLE: secret vault is unavailable; refusing to write plaintext API keys to disk');
    }
    const updateRes = vault.updateSecrets({
      set: secretSet,
      delete: secretDelete,
    });
    if (!updateRes.ok) {
      throw new Error(
        `KEYCHAIN_UNAVAILABLE: ${updateRes.error || 'failed to store literature secrets in keychain'}`,
      );
    }
  }

  const configPath = getLiteratureConfigPath(userDir);
  // Hard invariant: strip ALL secret fields before touching config.json on disk!
  atomicWriteConfigDiskOnly(configPath, stripSecretsFromConfigForDisk(merged));

  const redacted = redactLiteratureConfigForTransport(merged);
  const inputObj =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (inputObj.clearInstitutionSession === true) {
    for (const dir of [
      join(userDir, 'plugins', 'literature', 'profiles'),
      join(userDir, 'plugins', 'literature', 'browser-profile'),
      join(userDir, 'plugins', 'literature', 'institution-webview-profile'),
    ]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of local institutional browser session folder.
      }
    }
  }
  return {
    config: redacted.config,
    secrets: redacted.secrets,
    configPath,
    browserSessionReady: isInstitutionBrowserSessionReady(userDir),
  };
}

/**
 * Async writer used by HTTP PUT `/api/plugins/literature/config` so production
 * Rust-hosted Sidecars atomically commit secrets to the OS Keychain via
 * `POST /api/internal/literature/secrets/update` before updating `config.json`.
 */
export async function writeLiteratureConfigAsync(
  input: unknown,
  userDir = getAgenTeamUserDir(),
  options?: WriteLiteratureConfigOptions,
): Promise<{
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
}> {
  const apiFn = options?.managementApiFn ?? managementApi;
  const useRustHost = !options?.secretVault && (Boolean(options?.managementApiFn) || isManagementHostAvailable());

  if (useRustHost) {
    await ensureLiteratureSecretsHydrated(userDir, { managementApiFn: options?.managementApiFn });
    const configPath = getLiteratureConfigPath(userDir);
    let diskLegacySecrets: Partial<Record<LiteratureSecretFieldName, string>> = {};
    if (existsSync(configPath)) {
      try {
        const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
        diskLegacySecrets = extractSecretsMapFromConfig(normalizeLiteratureConfig(raw));
      } catch {
        diskLegacySecrets = {};
      }
    }

    const existing = readLiteratureConfigInternal(userDir).config;
    const preserveOmittedSecrets = options?.preserveOmittedSecrets ?? true;
    const { secretSet, secretDelete, touchedSecrets } = mergeSecretsOnWrite(
      input,
      existing,
      preserveOmittedSecrets,
    );

    const deleteSet = new Set(secretDelete);
    const combinedSet: Partial<Record<LiteratureSecretFieldName, string>> = {};
    for (const [k, v] of Object.entries(diskLegacySecrets)) {
      const field = k as LiteratureSecretFieldName;
      if (!deleteSet.has(field) && v) {
        combinedSet[field] = v;
      }
    }
    for (const [k, v] of Object.entries(secretSet)) {
      const field = k as LiteratureSecretFieldName;
      if (v) combinedSet[field] = v;
    }

    if (touchedSecrets || Object.keys(combinedSet).length > 0) {
      const resp = await apiFn('/api/internal/literature/secrets/update', 'POST', {
        set: combinedSet,
        delete: secretDelete,
        migrateLegacy: true,
      });
      if (resp.ok !== true) {
        const errMsg =
          typeof resp.error === 'string' ? resp.error : 'Rust keychain update failed';
        throw new Error(`KEYCHAIN_UNAVAILABLE: ${errMsg}`);
      }
    }
  }
  return writeLiteratureConfig(input, userDir, options);
}

/**
 * Collect all configured plaintext secrets for log/error scrubbing.
 */
export function collectLiteratureSecrets(config: LiteratureConfig): string[] {
  return [
    config.ncbiApiKey,
    config.openAlexApiKey,
    config.coreApiKey,
    config.semanticScholarApiKey,
    config.tdm?.elsevierApiKey,
    config.tdm?.wileyTdmToken,
    config.tdm?.springerApiKey,
    config.tdm?.ieeeApiKey,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

const OPEN_CHANNEL_ENDPOINTS: Record<string, string> = {
  // A14: OpenAlex single-DOI lookup is free and does not consume shared-IP search quota.
  openalex: 'https://api.openalex.org/works/https://doi.org/10.1038/nature12373',
  crossref: 'https://api.crossref.org/works?rows=1',
  unpaywall: 'https://api.unpaywall.org/v2/10.1038/nature12373',
  'semantic-scholar': 'https://api.semanticscholar.org/graph/v1/paper/search?query=ai&limit=1',
  pubmed: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/einfo.fcgi?retmode=json',
  'europe-pmc': 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=test&pageSize=1&format=json',
  'biorxiv-medrxiv': 'https://api.biorxiv.org/details/biorxiv/2024-01-01/2024-01-01/0',
  arxiv: 'https://export.arxiv.org/api/query?search_query=all:electron&max_results=1',
  openreview: 'https://api2.openreview.net/notes?limit=1',
  dblp: 'https://dblp.org/search/publ/api?q=test&h=1&format=json',
};

function isSafeHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

interface ProbeOutcome {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  errorKind?: LiteratureChannelErrorKind;
  errorMessage?: string;
}

function classifyHttpProbeStatus(
  status: number,
  options?: { allowRedirect?: boolean },
): Pick<ProbeOutcome, 'ok' | 'errorKind' | 'errorMessage'> {
  if (status >= 200 && status < 300) {
    return { ok: true };
  }
  if (options?.allowRedirect && status >= 300 && status < 400) {
    return { ok: true };
  }
  if (status === 401 || status === 403) {
    return {
      ok: false,
      errorKind: 'invalid_key',
      errorMessage: `认证失败（HTTP ${status}），请检查密钥或权限`,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      errorKind: 'rate_limited',
      errorMessage: '请求过于频繁（HTTP 429），请稍后重试',
    };
  }
  return {
    ok: false,
    errorKind: 'unreachable',
    errorMessage: `服务不可达（HTTP ${status}）`,
  };
}

async function probeUrl(
  url: string,
  fetchImpl: typeof fetch,
  options?: {
    headers?: Record<string, string>;
    method?: 'HEAD' | 'GET';
    allowRedirect?: boolean;
    secretsToScrub?: string[];
  },
): Promise<ProbeOutcome> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const method = options?.method ?? 'HEAD';
    let resp = await fetchImpl(url, {
      method,
      headers: options?.headers,
      signal: controller.signal,
    });
    if (method === 'HEAD' && resp.status === 405) {
      resp = await fetchImpl(url, {
        method: 'GET',
        headers: options?.headers,
        signal: controller.signal,
      });
    }
    const latencyMs = Math.max(1, Date.now() - started);
    const verdict = classifyHttpProbeStatus(resp.status, {
      allowRedirect: options?.allowRedirect,
    });
    return {
      ...verdict,
      latencyMs,
      statusCode: resp.status,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      errorKind: 'unreachable',
      errorMessage: scrubSecretsFromText(rawMsg, options?.secretsToScrub ?? []),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeChannel(
  spec: LiteratureChannelSpec,
  config: LiteratureConfig,
  fetchImpl: typeof fetch,
  secretsToScrub: string[],
): Promise<LiteratureChannelStatus> {
  if (spec.id === 'institution-proxy') {
    const targetUrl =
      config.institution?.ezproxyPrefix ||
      config.institution?.webvpnUrl ||
      config.institution?.portalUrl ||
      config.institution?.openUrlResolver;
    if (!isSafeHttpsUrl(targetUrl)) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(targetUrl!, fetchImpl, {
      allowRedirect: true,
      secretsToScrub,
    });
    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      configured: true,
      ...result,
    };
  }

  if (spec.id === 'elsevier') {
    const key = config.tdm?.elsevierApiKey;
    if (!key) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      'https://api.elsevier.com/content/search/sciencedirect?query=test&count=1',
      fetchImpl,
      {
        method: 'GET',
        headers: {
          'X-ELS-APIKey': key,
          Accept: 'application/json',
        },
        secretsToScrub,
      },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  if (spec.id === 'wiley') {
    const token = config.tdm?.wileyTdmToken;
    if (!token) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      'https://api.wiley.com/onlinelibrary/tdm/v1/articles',
      fetchImpl,
      {
        headers: { 'Wiley-TDM-Client-Token': token },
        secretsToScrub,
      },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  if (spec.id === 'springer') {
    const key = config.tdm?.springerApiKey;
    if (!key) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      `https://api.springernature.com/meta/v2/json?q=test&p=1&api_key=${encodeURIComponent(key)}`,
      fetchImpl,
      { method: 'GET', secretsToScrub },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  if (spec.id === 'unpaywall') {
    if (!isValidLiteratureContactEmail(config.email)) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const endpoint = `${OPEN_CHANNEL_ENDPOINTS.unpaywall}?email=${encodeURIComponent(config.email!)}`;
    const result = await probeUrl(endpoint, fetchImpl, {
      method: 'GET',
      headers: { 'User-Agent': `AgenTeam-Literature/3.0 (mailto:${config.email})` },
      secretsToScrub,
    });
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  let endpoint = OPEN_CHANNEL_ENDPOINTS[spec.id];
  if (spec.id === 'pubmed' && config.ncbiApiKey) {
    endpoint = `${endpoint}&api_key=${encodeURIComponent(config.ncbiApiKey)}`;
  } else if (spec.id === 'openalex' && config.openAlexApiKey) {
    endpoint = `${endpoint}?api_key=${encodeURIComponent(config.openAlexApiKey)}`;
  }

  if (!endpoint) {
    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      ok: false,
      configured: false,
      errorKind: 'unconfigured',
    };
  }
  const hasRealEmail = isValidLiteratureContactEmail(config.email);
  const headers: Record<string, string> = hasRealEmail
    ? { 'User-Agent': `AgenTeam-Literature/3.0 (mailto:${config.email})` }
    : { 'User-Agent': 'AgenTeam-Literature/3.0' };
  const result = await probeUrl(endpoint, fetchImpl, {
    headers,
    secretsToScrub,
  });
  return {
    id: spec.id,
    name: spec.name,
    group: spec.group,
    configured: true,
    ...result,
  };
}

export async function testLiteratureConnectivity(
  configOverride?: unknown,
  options?: { userDir?: string; fetchImpl?: typeof fetch; mergeStoredSecrets?: boolean },
): Promise<{
  channels: LiteratureChannelStatus[];
  checkedAt: string;
}> {
  const userDir = options?.userDir ?? getAgenTeamUserDir();
  await ensureLiteratureSecretsHydrated(userDir);
  const fetchImpl = options?.fetchImpl ?? fetch;
  let config: LiteratureConfig;
  if (configOverride !== undefined) {
    config = options?.mergeStoredSecrets
      ? mergeSecretsOnWrite(configOverride, readLiteratureConfigInternal(userDir).config, true).merged
      : normalizeLiteratureConfig(configOverride);
  } else {
    config = readLiteratureConfigInternal(userDir).config;
  }
  const secretsToScrub = collectLiteratureSecrets(config);
  const channels = await Promise.all(
    LITERATURE_CHANNELS.map((spec) => probeChannel(spec, config, fetchImpl, secretsToScrub)),
  );
  return {
    channels,
    checkedAt: new Date().toISOString(),
  };
}
