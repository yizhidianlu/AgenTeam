/**
 * Dedicated visible persistent browser engine for Literature v3 Stage A (#137-A)
 * using bundled `playwright-core` (1B + 2B + 3A):
 *
 * - ZERO full `playwright` imports; ZERO top-level runtime `playwright-core` imports
 *   (only TypeScript `import type` at top level so bare server-dist cold-start
 *   `/health` never fails when `node_modules/playwright-core` is absent).
 * - Runtime lazy loader resolves ONLY bundled `playwright-core`, explicitly
 *   forbidding resolution from any user `workspaceDir/node_modules`.
 * - 1B engine probe order: system Google Chrome -> system Microsoft Edge ->
 *   already-ready AgenTeam managed Chromium (read-only check; NEVER silently
 *   downloads a 200MB browser bundle without explicit user consent).
 * - 2B profile isolation: never touches the user's default Chrome/Edge `User Data`
 *   and never exposes contexts/cookies/CDP to `browser-host` or `@playwright/mcp`.
 *   Shared profiles live at `<userDir>/plugins/literature/profiles/<schoolId>/<engine>/`,
 *   ephemeral batch profiles live at `<userDir>/plugins/literature/ephemeral-profiles/<batchId>/<schoolId>/<engine>/`.
 *   Enforces in-process mutex + `.agenteam-profile.lock` with dead-PID recovery.
 * - 3A 5-tier platform capability matrix (CNKI/Wanfang/VIP block automated & bulk
 *   download; visible human-click download capture only), 8-state access state
 *   machine, HTTP 206 full-range check, and Cloudflare external-browser + local
 *   file claim fallback.
 */

import { resolveStableSchoolEntityId } from './literature-config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  BrowserContext,
  BrowserType,
  Download,
  Page,
  Response as PlaywrightResponse,
} from 'playwright-core';
import {
  LITERATURE_ACCESS_STATES,
  type LiteratureAccessState,
  type LiteratureBrowserEngineKind,
  type LiteratureBrowserEnginePreference,
  type LiteratureBrowserEngineProbe,
  type LiteratureBrowserProbeSummary,
  type LiteratureInstitutionSessionStatus,
  type LiteraturePlatformCapabilities,
  type LiteratureSessionPersistenceMode,
} from '../../shared/literatureV3';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import { getLiteratureSqliteStore, type LiteratureSqliteStore } from './literature-sqlite';
import {
  verifyCajBinaryBuffer,
  verifyPdfContent,
  type ExpectedPaperIdentity,
  type PdfVerificationResult,
} from './literature-verifier';

const PROFILE_LOCK_FILE = '.agenteam-profile.lock';
const SESSION_META_FILE = '.agenteam-session-meta.json';
const MAX_CLAIM_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB cap

export { LITERATURE_ACCESS_STATES };

export interface PlaywrightCoreLoaderResult {
  chromium: BrowserType;
  resolvedPath?: string;
}

export type PlaywrightCoreLoader = () => Promise<PlaywrightCoreLoaderResult>;

/**
 * Lazy runtime loader for bundled `playwright-core`.
 * Explicitly forbids loading `playwright-core` from any user workspace directory.
 */
export async function loadBundledPlaywrightChromium(options?: {
  forbiddenRoots?: readonly string[];
  workspaceDir?: string;
  resolveFn?: (specifier: string) => string;
}): Promise<PlaywrightCoreLoaderResult> {
  const req = createRequire(import.meta.url);
  let resolvedPath: string | undefined;
  try {
    resolvedPath = options?.resolveFn
      ? options.resolveFn('playwright-core')
      : req.resolve('playwright-core');
  } catch {
    throw new Error('PLAYWRIGHT_CORE_UNAVAILABLE: bundled playwright-core could not be resolved');
  }

  const forbiddenList = [
    ...(options?.forbiddenRoots ?? []),
    ...(options?.workspaceDir ? [options.workspaceDir] : []),
  ];
  const normalizedResolved = path.resolve(resolvedPath).toLowerCase();
  for (const forbidden of forbiddenList) {
    const normalizedRoot = path.resolve(forbidden).toLowerCase();
    if (normalizedResolved.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error(
        `PLAYWRIGHT_CORE_WORKSPACE_FORBIDDEN: refused to load playwright-core from workspace (${resolvedPath})`,
      );
    }
  }

  const mod = (await import('playwright-core')) as { chromium?: BrowserType };
  if (!mod?.chromium) {
    throw new Error('PLAYWRIGHT_CORE_UNAVAILABLE: chromium export missing from playwright-core');
  }
  return { chromium: mod.chromium, resolvedPath };
}

// ─── 1B: Browser Engine Probing (Chrome -> Edge -> Ready Managed Chromium) ───

function getSystemBrowserCandidates(
  engine: 'system_chrome' | 'system_edge',
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local');
    if (engine === 'system_chrome') {
      return [
        path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ];
    }
    return [
      path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  }

  if (platform === 'darwin') {
    if (engine === 'system_chrome') {
      return [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        path.posix.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      ];
    }
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.posix.join(os.homedir(), 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ];
  }

  // Linux
  if (engine === 'system_chrome') {
    return ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium-browser'];
  }
  return ['/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'];
}

export interface ProbeBrowserEnginesOptions {
  preferredEngine?: LiteratureBrowserEnginePreference;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (candidatePath: string) => boolean;
  /** Read-only path to an ALREADY installed AgenTeam managed Chromium executable (never auto-downloads). */
  managedChromiumPath?: string | null;
}

export function probeAvailableBrowserEngines(
  options?: ProbeBrowserEnginesOptions,
): LiteratureBrowserProbeSummary {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const fileExists = options?.fileExists ?? ((p: string) => fs.existsSync(p));
  const preferred = options?.preferredEngine ?? 'auto';

  const probeSystem = (engine: 'system_chrome' | 'system_edge'): LiteratureBrowserEngineProbe => {
    const candidates = getSystemBrowserCandidates(engine, platform, env);
    for (const candidate of candidates) {
      if (fileExists(candidate)) {
        return {
          engine,
          available: true,
          executablePath: candidate,
          source: 'system',
        };
      }
    }
    return {
      engine,
      available: false,
      source: 'system',
      reason: `No executable found in checked paths (${candidates.length} checked)`,
    };
  };

  const chromeProbe = probeSystem('system_chrome');
  const edgeProbe = probeSystem('system_edge');

  const managedPath =
    options?.managedChromiumPath !== undefined
      ? options.managedChromiumPath
      : env.AGENTEAM_MANAGED_CHROMIUM_PATH?.trim() || null;
  const managedProbe: LiteratureBrowserEngineProbe =
    managedPath && fileExists(managedPath)
      ? {
          engine: 'managed_chromium',
          available: true,
          executablePath: managedPath,
          source: 'managed',
        }
      : {
          engine: 'managed_chromium',
          available: false,
          source: 'managed',
          reason: 'Managed Chromium is not installed (auto-download disabled without user confirmation)',
        };

  const orderedProbes: LiteratureBrowserEngineProbe[] =
    preferred === 'system_edge'
      ? [edgeProbe, chromeProbe, managedProbe]
      : preferred === 'managed_chromium'
        ? [managedProbe, chromeProbe, edgeProbe]
        : [chromeProbe, edgeProbe, managedProbe];

  const selected = orderedProbes.find((p) => p.available) ?? null;
  if (!selected) {
    return {
      selected: null,
      probes: orderedProbes,
      errorCode: 'BROWSER_KERNEL_UNAVAILABLE',
      errorMessage:
        '未检测到可用的本机 Chrome、Edge 或已安装的受管 Chromium 内核，请安装浏览器或确认下载受管内核。',
    };
  }
  return {
    selected,
    probes: orderedProbes,
  };
}

// ─── 2B: School Profile Isolation, Single-Instance Lock & Clear ───

export function resolveInstitutionProfileDir(
  userDir: string,
  schoolId: string,
  engine: LiteratureBrowserEngineKind,
  options?: { persistence?: LiteratureSessionPersistenceMode; batchSessionId?: string },
): string {
  const cleanSchool = resolveStableSchoolEntityId(schoolId);
  if (options?.persistence === 'ephemeral') {
    const batchId = resolveStableSchoolEntityId(
      options.batchSessionId || `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    );
    return path.join(path.resolve(userDir), 'plugins', 'literature', 'ephemeral-profiles', batchId, cleanSchool, engine);
  }
  return path.join(path.resolve(userDir), 'plugins', 'literature', 'profiles', cleanSchool, engine);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return code === 'EPERM';
  }
}

export function acquireProfileLock(profileDir: string): () => void {
  fs.mkdirSync(profileDir, { recursive: true });
  const lockPath = path.join(profileDir, PROFILE_LOCK_FILE);

  if (fs.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
      if (typeof existing.pid === 'number' && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
        throw new Error(`PROFILE_LOCKED: profile "${profileDir}" is currently in use by PID ${existing.pid}`);
      }
      // Dead PID lock -> recover safely
      fs.unlinkSync(lockPath);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('PROFILE_LOCKED:')) {
        throw error;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    { encoding: 'utf8', flag: 'wx' },
  );

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (fs.existsSync(lockPath)) {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
        if (current.pid === process.pid) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      // best-effort unlock
    }
  };
}

export function hasRealProfileSessionArtifacts(profileDir: string): boolean {
  if (!fs.existsSync(profileDir)) return false;

  // 1. Check explicit session metadata written after successful login
  const metaPath = path.join(profileDir, SESSION_META_FILE);
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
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

  // 2. Check real Chromium/WebView cookie stores (non-empty) — never lock files alone
  const cookieCandidates = [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Default', 'Cookies'),
    path.join(profileDir, 'Network', 'Cookies'),
    path.join(profileDir, 'Cookies'),
    path.join(profileDir, 'cookies.db'),
  ];
  for (const candidate of cookieCandidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) return true;
    } catch {
      // ignore
    }
  }

  return false;
}

// ─── 3A: 5-Tier Platform Capabilities & 8-State Access State Machine ───

export function getPlatformCapabilities(
  hostOrPlatform: string,
  options?: { hasTdmApiKey?: boolean },
): LiteraturePlatformCapabilities {
  let host = hostOrPlatform.trim().toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      // keep raw
    }
  }

  // Chinese domestic databases (CNKI / Wanfang / VIP): strictly no automated/bulk scraping!
  if (/(?:^|\.)(?:cnki\.net|cnki\.com\.cn)$/.test(host) || host === 'cnki') {
    return {
      platformId: 'cnki',
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: '知网（CNKI）仅支持单篇在可见窗口中由用户点击下载后自动接管归档，禁止批量自动抓取',
    };
  }
  if (/(?:^|\.)wanfangdata\.com\.cn$/.test(host) || host === 'wanfang') {
    return {
      platformId: 'wanfang',
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: '万方数据仅支持单篇可见窗人工点下载接管，禁止批量自动抓取',
    };
  }
  if (/(?:^|\.)cqvip\.com$/.test(host) || host === 'vip') {
    return {
      platformId: 'vip',
      discover: true,
      read: true,
      download: true,
      automatedDownload: false,
      bulkDownload: false,
      requiresVisibleHumanClick: true,
      reason: '维普（VIP）仅支持单篇可见窗人工点下载接管，禁止批量自动抓取',
    };
  }

  // Restricted publishers without TDM API key: disallow bulk web scraping
  if (/(?:^|\.)(?:sciencedirect\.com|elsevier\.com)$/.test(host) || host === 'elsevier') {
    return {
      platformId: 'elsevier',
      discover: true,
      read: true,
      download: true,
      automatedDownload: Boolean(options?.hasTdmApiKey),
      bulkDownload: Boolean(options?.hasTdmApiKey),
      reason: options?.hasTdmApiKey
        ? undefined
        : 'Elsevier 网页端禁止批量自动抓取，请配置官方 Elsevier TDM API Key 或单篇受控获取',
    };
  }
  if (/(?:^|\.)wiley\.com$/.test(host) || host === 'wiley') {
    return {
      platformId: 'wiley',
      discover: true,
      read: true,
      download: true,
      automatedDownload: Boolean(options?.hasTdmApiKey),
      bulkDownload: Boolean(options?.hasTdmApiKey),
      reason: options?.hasTdmApiKey
        ? undefined
        : 'Wiley 网页端禁止批量自动抓取，请配置官方 Wiley TDM Token 或单篇受控获取',
    };
  }
  if (/(?:^|\.)ieee\.org$/.test(host) || host === 'ieee') {
    return {
      platformId: 'ieee',
      discover: true,
      read: true,
      download: true,
      automatedDownload: Boolean(options?.hasTdmApiKey),
      bulkDownload: Boolean(options?.hasTdmApiKey),
      reason: options?.hasTdmApiKey
        ? undefined
        : 'IEEE Xplore 网页端禁止批量自动抓取，请配置官方 IEEE API Key 或单篇受控获取',
    };
  }

  // Unknown platforms default conservatively (no bulk scraping)
  return {
    platformId: host || 'unknown',
    discover: true,
    read: true,
    download: true,
    automatedDownload: false,
    bulkDownload: false,
  };
}

const AUTHENTICATED_RE =
  /(?:signed in as|logged in as|sign out|log out|institutional access provided by|access provided by|机构已登录|已通过机构认证|退出登录|安全退出)/i;

async function hasAuthenticatedPage(context: BrowserContext, page: Page, body: string): Promise<boolean> {
  if (!AUTHENTICATED_RE.test(body)) return false;
  const cookies = await context.cookies(page.url());
  return cookies.some(cookie => cookie.value && (cookie.expires === -1 || cookie.expires > Date.now() / 1000));
}

const CHALLENGE_SELECTOR = 'iframe[src*="challenges.cloudflare.com"], .cf-turnstile, .g-recaptcha, iframe[src*="captcha"]';
const CHALLENGE_RE =
  /(?:cloudflare|cf-turnstile|turnstile|just a moment|checking if the site connection is secure|verify you are human|captcha|g-recaptcha|hcaptcha|perimeterx|datadome|access denied by waf)/i;
const AUTH_EXPIRED_RE =
  /(?:session\s+(?:has\s+)?expired|login\s+expired|re-?authenticate|sign\s+in\s+again|会话已过期|登录已超时|请重新登录)/i;
const AUTH_WALL_RE =
  /(?:\bsso\b|\/login\b|shibboleth|idp\/profile|saml2|openathens|carsi|cas\/login|wayf|institutional\s+sign\s*in|unified\s+identity\s+authentication|统一身份认证|校园网登录|机构登录)/i;
const NOT_ENTITLED_RE =
  /(?:does\s+not\s+have\s+access|not\s+subscribed|purchase\s+(?:this\s+)?(?:article|pdf)|buy\s+this\s+article|rent\s+this\s+article|no\s+institutional\s+access|无权访问|未订阅|未购买)/i;
const READ_ONLY_RE =
  /(?:read-?only\s+viewer|online\s+reading\s+only|download\s+disabled\s+by\s+publisher|仅支持在线阅读|暂不支持下载)/i;

export function classifyBrowserPageAccessState(input: {
  url: string;
  httpStatus?: number;
  bodyText?: string;
  hasActiveSession?: boolean;
  isBulkRequest?: boolean;
  hasTdmApiKey?: boolean;
}): LiteratureAccessState {
  const cap = getPlatformCapabilities(input.url, { hasTdmApiKey: input.hasTdmApiKey });
  if (input.isBulkRequest && !cap.bulkDownload) {
    return 'POLICY_RESTRICTED';
  }

  const combined = `${input.url}\n${input.bodyText ?? ''}`;
  if (CHALLENGE_RE.test(combined)) return 'CHALLENGE_REQUIRED';
  if (input.httpStatus === 429) return 'RATE_LIMITED';
  if (input.hasActiveSession && AUTH_EXPIRED_RE.test(combined)) {
    return 'AUTH_EXPIRED';
  }
  if (AUTH_WALL_RE.test(combined) || input.httpStatus === 401) {
    return input.hasActiveSession ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED';
  }
  if (input.hasActiveSession && READ_ONLY_RE.test(combined)) {
    return 'READ_ONLY';
  }
  if (input.hasActiveSession && NOT_ENTITLED_RE.test(combined)) {
    return 'NOT_ENTITLED';
  }
  if (input.httpStatus === 403 || READ_ONLY_RE.test(combined) || NOT_ENTITLED_RE.test(combined)) {
    return 'AUTH_REQUIRED';
  }
  return 'VERIFIED';
}

// ─── External Browser URL Validation (Cloudflare Fallback) ───

export function validateExternalBrowserUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('INVALID_EXTERNAL_URL: malformed URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('INVALID_EXTERNAL_URL: only public https:// URLs are permitted');
  }
  if (parsed.username || parsed.password) {
    throw new Error('INVALID_EXTERNAL_URL: embedded credentials are forbidden');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    net.isIP(host.replace(/^\[|\]$/g, '')) !== 0
  ) {
    throw new Error(`INVALID_EXTERNAL_URL: host "${host}" is not a public domain`);
  }
  return parsed;
}

function isPrivateOrReservedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned === '::1' || cleaned === '::') return true;
    const mappedV4 = cleaned.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mappedV4) return isPrivateOrReservedIpAddress(mappedV4[1]);
    if (/^(?:fc|fd)[0-9a-f]{2}:/.test(cleaned)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(cleaned)) return true;
    return false;
  }
  return true;
}

export async function validateExternalBrowserUrlAsync(
  rawUrl: string,
  options?: {
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  },
): Promise<URL> {
  const parsed = validateExternalBrowserUrl(rawUrl);
  const lookup =
    options?.lookupImpl ??
    ((hostname: string) => dns.lookup(hostname, { all: true }));
  const resolved = await lookup(parsed.hostname);
  if (!resolved || resolved.length === 0) {
    throw new Error(`INVALID_EXTERNAL_URL: DNS lookup returned no addresses for "${parsed.hostname}"`);
  }
  for (const entry of resolved) {
    if (isPrivateOrReservedIpAddress(entry.address)) {
      throw new Error(
        `INVALID_EXTERNAL_URL: host "${parsed.hostname}" resolves to private or reserved IP (${entry.address})`,
      );
    }
  }
  return parsed;
}

// ─── Local File Claim Verification & Safe Copy (Cloudflare Fallback) ───

export interface ClaimLocalFileResult {
  ok: boolean;
  kind?: 'pdf' | 'caj';
  destPath?: string;
  sha256?: string;
  verificationState?: 'verified' | 'unconfirmed' | 'mismatch';
  accessState?: LiteratureAccessState;
  reviewRequired?: boolean;
  quarantinePath?: string;
  failureCode?: 'content_mismatch' | 'no_legal_free_fulltext';
  reason: string;
  pdfVerdict?: PdfVerificationResult;
}

export async function claimLocalDownloadedFile(options: {
  sourceFilePath: string;
  papersDir: string;
  safeStem: string;
  expected: ExpectedPaperIdentity;
}): Promise<ClaimLocalFileResult> {
  const srcPath = path.resolve(options.sourceFilePath);
  if (!fs.existsSync(srcPath)) {
    return {
      ok: false,
      failureCode: 'no_legal_free_fulltext',
      reason: 'Selected file does not exist',
    };
  }
  const lstat = fs.lstatSync(srcPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      failureCode: 'no_legal_free_fulltext',
      reason: 'Symlinks and non-regular files cannot be claimed',
    };
  }
  if (lstat.size <= 0 || lstat.size > MAX_CLAIM_FILE_BYTES) {
    return {
      ok: false,
      failureCode: 'no_legal_free_fulltext',
      reason: `Claimed file size (${lstat.size} bytes) is out of allowed bounds`,
    };
  }

  const ext = path.extname(srcPath).toLowerCase();
  const buffer = fs.readFileSync(srcPath);
  const resolvedPapersDir = path.resolve(options.papersDir);
  fs.mkdirSync(resolvedPapersDir, { recursive: true });
  const safeStem = options.safeStem.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || 'claimed_paper';

  if (ext === '.caj') {
    const cajVerdict = verifyCajBinaryBuffer(buffer);
    if (!cajVerdict.valid || !cajVerdict.sha256) {
      return {
        ok: false,
        failureCode: 'no_legal_free_fulltext',
        reason: cajVerdict.reason || 'Invalid CAJ binary header',
      };
    }
    const destPath = path.join(resolvedPapersDir, `${safeStem}.caj`);
    const stagingPath = path.join(
      resolvedPapersDir,
      `.staging-${crypto.randomUUID().slice(0, 8)}.part`,
    );
    fs.writeFileSync(stagingPath, buffer);
    fs.renameSync(stagingPath, destPath);
    return {
      ok: true,
      kind: 'caj',
      destPath,
      sha256: cajVerdict.sha256,
      verificationState: 'unconfirmed',
      accessState: 'NEEDS_REVIEW',
      reviewRequired: true,
      reason: `Verified ${cajVerdict.format} container header; copied without modifying original file`,
    };
  }

  // Parse the exact bytes we will archive. Never execute embedded code or load external resources.
  try {
    const {getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({data:new Uint8Array(buffer), stopAtErrors:true, useSystemFonts:false});
    try {
      const pdf = await task.promise;
      if (pdf.numPages < 1) throw Error();
      const page = await pdf.getPage(1);
      const content = await page.getTextContent();
      const normalize = (s:string) => s.toLowerCase().replace(/\s+/g,'');
      const text = normalize(content.items.map(i => 'str' in i ? i.str : '').join(' '));
      const {doi,title,authors} = options.expected;
      const matches = [doi,title,...(authors ?? [])].some(value => value && normalize(value).length >= 4 && text.includes(normalize(value)));
      if (!matches) return {ok:false,failureCode:'content_mismatch',reason:'首页无法核实论文身份，请核对标题、DOI 或作者'};
    } finally { await task.destroy(); }
  } catch { return {ok:false,failureCode:'content_mismatch',reason:'PDF 无法解析或没有有效页面'}; }

  // Default: PDF tiered verification
  const verdict = verifyPdfContent(buffer, options.expected, {
    quarantineDir: path.join(resolvedPapersDir, '_quarantine'),
    quarantineFileName: `${safeStem}.pdf`,
  });

  if (verdict.verificationState === 'mismatch') {
    return {
      ok: false,
      kind: 'pdf',
      verificationState: 'mismatch',
      quarantinePath: verdict.quarantinePath,
      failureCode: 'content_mismatch',
      reason: verdict.reason,
      pdfVerdict: verdict,
    };
  }

  if (!verdict.binaryValid || !verdict.archivable || !verdict.sha256 || !verdict.verificationState) {
    return {
      ok: false,
      kind: 'pdf',
      failureCode: 'no_legal_free_fulltext',
      reason: verdict.reason,
      pdfVerdict: verdict,
    };
  }

  const destPath = path.join(resolvedPapersDir, `${safeStem}.pdf`);
  const stagingPath = path.join(
    resolvedPapersDir,
    `.staging-${crypto.randomUUID().slice(0, 8)}.part`,
  );
  fs.writeFileSync(stagingPath, buffer);
  fs.renameSync(stagingPath, destPath);

  return {
    ok: true,
    kind: 'pdf',
    destPath,
    sha256: verdict.sha256,
    verificationState: verdict.verificationState,
    accessState: verdict.accessState ?? (verdict.verificationState === 'verified' ? 'VERIFIED' : 'NEEDS_REVIEW'),
    reviewRequired: verdict.reviewRequired ?? verdict.verificationState !== 'verified',
    reason: verdict.reason,
    pdfVerdict: verdict,
  };
}

// ─── Dedicated Visible Persistent Browser Manager ───

interface BrowserCapture {
  accessState: LiteratureAccessState;
  buffer?: Buffer;
  pdfVerdict?: PdfVerificationResult;
  reason?: string;
  loginUrl?: string;
  challengeUrl?: string;
}

interface ActiveContextEntry {
  schoolId: string;
  engine: LiteratureBrowserEngineKind;
  profileDir: string;
  persistence: LiteratureSessionPersistenceMode;
  batchSessionId?: string;
  context: BrowserContext;
  releaseLock: () => void;
}

export class LiteratureBrowserEngineManager {
  private readonly userDir: string;
  private readonly sqlite: LiteratureSqliteStore;
  private readonly loader: PlaywrightCoreLoader;
  private readonly probeOptions?: ProbeBrowserEnginesOptions;
  private readonly forbiddenPlaywrightRoots: readonly string[];
  private readonly activeContexts = new Map<string, ActiveContextEntry>();
  private readonly profileMutex = new Map<string, Promise<void>>();

  constructor(options?: {
    userDir?: string;
    sqlite?: LiteratureSqliteStore;
    browserTypeLoader?: PlaywrightCoreLoader;
    probeOptions?: ProbeBrowserEnginesOptions;
    workspaceDir?: string;
    forbiddenRoots?: readonly string[];
  }) {
    this.userDir = path.resolve(options?.userDir ?? getAgenTeamUserDir());
    this.sqlite = options?.sqlite ?? getLiteratureSqliteStore(this.userDir);
    const forbidden = new Set<string>();
    forbidden.add(this.userDir);
    if (options?.workspaceDir) {
      forbidden.add(path.resolve(options.workspaceDir));
    }
    for (const root of options?.forbiddenRoots ?? []) {
      if (root?.trim()) forbidden.add(path.resolve(root));
    }
    this.forbiddenPlaywrightRoots = [...forbidden];
    this.loader =
      options?.browserTypeLoader ??
      (() =>
        loadBundledPlaywrightChromium({
          forbiddenRoots: this.forbiddenPlaywrightRoots,
          workspaceDir: options?.workspaceDir,
        }));
    this.probeOptions = options?.probeOptions;
  }

  getForbiddenPlaywrightRoots(): readonly string[] {
    return this.forbiddenPlaywrightRoots;
  }

  private withProfileMutex<T>(profileDir: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(profileDir).toLowerCase();
    const prev = this.profileMutex.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.profileMutex.set(key, chained);
    return prev
      .then(() => fn())
      .finally(() => {
        release();
        if (this.profileMutex.get(key) === chained) {
          this.profileMutex.delete(key);
        }
      });
  }

  getSessionStatus(
    schoolId = 'default',
    preferredEngine?: LiteratureBrowserEnginePreference,
    persistence: LiteratureSessionPersistenceMode = 'shared',
  ): LiteratureInstitutionSessionStatus {
    const cleanSchool = resolveStableSchoolEntityId(schoolId);
    const probeSummary = probeAvailableBrowserEngines({
      ...this.probeOptions,
      preferredEngine,
    });
    const authEpoch = this.sqlite.getInstitutionAuthEpoch(cleanSchool);

    let activeEntry: ActiveContextEntry | undefined;
    for (const entry of this.activeContexts.values()) {
      if (entry.schoolId === cleanSchool && entry.persistence === persistence) {
        activeEntry = entry;
        break;
      }
    }

    const engines: LiteratureBrowserEngineKind[] = [
      'system_chrome',
      'system_edge',
      'managed_chromium',
    ];
    let readyProfileDir: string | undefined;
    let readyEngine: LiteratureBrowserEngineKind | undefined;
    for (const eng of persistence === 'shared' ? engines : []) {
      const dir = resolveInstitutionProfileDir(this.userDir, cleanSchool, eng, {
        persistence: 'shared',
      });
      if (hasRealProfileSessionArtifacts(dir)) {
        readyProfileDir = dir;
        readyEngine = eng;
        break;
      }
    }

    const legacyWebviewDir = path.join(
      this.userDir,
      'plugins',
      'literature',
      'institution-webview-profile',
    );
    const legacyProfileDetected = hasRealProfileSessionArtifacts(legacyWebviewDir);

    return {
      schoolId: cleanSchool,
      authEpoch,
      sessionReady: Boolean(readyProfileDir || (activeEntry && hasRealProfileSessionArtifacts(activeEntry.profileDir))),
      activeContextOpen: Boolean(activeEntry),
      persistence,
      ...(activeEntry?.engine ? { activeEngine: activeEntry.engine } : readyEngine ? { activeEngine: readyEngine } : {}),
      ...(activeEntry?.profileDir ? { profileDir: activeEntry.profileDir } : readyProfileDir ? { profileDir: readyProfileDir } : {}),
      availableEngines: probeSummary.probes,
      ...(legacyProfileDetected ? { legacyProfileDetected: true } : {}),
    };
  }

  async openVisibleContext(options: {
    schoolId?: string;
    preferredEngine?: LiteratureBrowserEnginePreference;
    persistence?: LiteratureSessionPersistenceMode;
    batchSessionId?: string;
  }): Promise<{
    context: BrowserContext;
    engine: LiteratureBrowserEngineKind;
    profileDir: string;
    close: () => Promise<void>;
  }> {
    const schoolId = resolveStableSchoolEntityId(options.schoolId);
    const persistence = options.persistence ?? 'shared';
    const probe = probeAvailableBrowserEngines({
      ...this.probeOptions,
      preferredEngine: options.preferredEngine,
    });
    if (!probe.selected || !probe.selected.executablePath) {
      throw new Error(probe.errorCode ?? 'BROWSER_KERNEL_UNAVAILABLE');
    }

    const engine = probe.selected.engine;
    const profileDir = resolveInstitutionProfileDir(this.userDir, schoolId, engine, {
      persistence,
      batchSessionId: options.batchSessionId,
    });

    return this.withProfileMutex(profileDir, async () => {
      const existing = this.activeContexts.get(profileDir.toLowerCase());
      if (existing) {
        return {
          context: existing.context,
          engine: existing.engine,
          profileDir: existing.profileDir,
          close: () => this.closeProfileContext(existing.profileDir),
        };
      }

      const releaseLock = acquireProfileLock(profileDir);
      try {
        const { chromium } = await this.loader();
        const context = await chromium.launchPersistentContext(profileDir, {
          headless: false,
          executablePath: probe.selected!.executablePath,
          acceptDownloads: true,
          handleSIGINT: false,
          handleSIGTERM: false,
        });

        const entry: ActiveContextEntry = {
          schoolId,
          engine,
          profileDir,
          persistence,
          batchSessionId: options.batchSessionId,
          context,
          releaseLock,
        };
        this.activeContexts.set(profileDir.toLowerCase(), entry);
        context.on?.('close', () => {
          if (this.activeContexts.get(profileDir.toLowerCase()) === entry) void this.closeProfileContext(profileDir);
        });
        return {
          context,
          engine,
          profileDir,
          close: () => this.closeProfileContext(profileDir),
        };
      } catch (error) {
        releaseLock();
        if (persistence === 'ephemeral') {
          try {
            fs.rmSync(profileDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
        throw error;
      }
    });
  }

  async openLoginPage(opened: { profileDir: string; context: BrowserContext }, url?: URL): Promise<void> {
    await this.withProfileMutex(opened.profileDir, async () => {
      const page = await opened.context.newPage();
      try {
        if (url) await page.goto(url.href, { waitUntil: 'domcontentloaded' });
        await page.bringToFront();
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
    });
  }

  async confirmLogin(schoolId: string, persistence: LiteratureSessionPersistenceMode, batchSessionId?: string): Promise<boolean> {
    for (const entry of this.activeContexts.values()) {
      if (entry.schoolId !== schoolId || entry.persistence !== persistence ||
          (persistence === 'ephemeral' && entry.batchSessionId !== batchSessionId)) continue;
      return this.withProfileMutex(entry.profileDir, async () => {
        for (const page of entry.context.pages().reverse()) {
          if (!page.url().startsWith('https://')) continue;
          if (await page.locator(CHALLENGE_SELECTOR).count()) return false;
          const bodyText = await page.locator('body').innerText({ timeout: 3000 });
          const state = classifyBrowserPageAccessState({ url: page.url(), bodyText });
          if (state !== 'VERIFIED') return false;
          if (!await hasAuthenticatedPage(entry.context, page, bodyText)) continue;
          if (persistence === 'shared') this.markSessionAuthenticated(schoolId, entry.engine);
          return true;
        }
        return false;
      });
    }
    return false;
  }

  async closeBatch(batchSessionId: string): Promise<void> {
    for (const entry of this.activeContexts.values()) {
      if (entry.persistence === 'ephemeral' && entry.batchSessionId === batchSessionId) {
        await this.withProfileMutex(entry.profileDir, () => this.closeProfileContext(entry.profileDir));
      }
    }
  }

  async captureInstitutionPdf(options: {
    schoolId: string;
    preferredEngine?: LiteratureBrowserEnginePreference;
    persistence: LiteratureSessionPersistenceMode;
    batchSessionId: string;
    url: string;
    stagingDir: string;
    expected: ExpectedPaperIdentity;
    requiresHumanClick: boolean;
    timeoutMs?: number;
  }) {
    const target = await validateExternalBrowserUrlAsync(options.url);
    const opened = await this.openVisibleContext(options);
    return this.withProfileMutex(opened.profileDir, async () => {
      const page = await opened.context.newPage();
      try {
        return await this.capturePdfFromPage({
          ...options, page,
          navigate: async (done) => {
            const visit = async (url: string, extract: boolean): Promise<BrowserCapture | undefined> => {
              const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs ?? 30_000 });
              if (done() || response?.headers?.()['content-type']?.includes('application/pdf')) return;
              const body = await page.locator('body').innerText({ timeout: 3000 });
              const challenge = await page.locator(CHALLENGE_SELECTOR).count();
              const text = (challenge ? 'captcha' : await page.title()) + '\n' + body;
              const current = page.url();
              const accessState = classifyBrowserPageAccessState({
                url: current, httpStatus: response?.status(), bodyText: text,
                hasActiveSession: await hasAuthenticatedPage(opened.context, page, body),
              });
              if (accessState !== 'VERIFIED') {
                const safeUrl = validateExternalBrowserUrl(current);
                safeUrl.search = '';
                safeUrl.hash = '';
                return {
                  accessState,
                  ...(accessState === 'CHALLENGE_REQUIRED' ? { challengeUrl: safeUrl.href } : { loginUrl: safeUrl.href }),
                };
              }
              if (done() || !extract || options.requiresHumanClick) return;
              const link = page.locator('meta[name="citation_pdf_url"], a[data-track-action="download pdf"], a[href*="/doi/pdf/"], a[href$=".pdf"], a[title="Download PDF"]');
              if (!await link.count()) return;
              const first = link.first();
              const href = await first.getAttribute('content') || await first.getAttribute('href');
              if (!href || done()) return;
              const pdf = await validateExternalBrowserUrlAsync(new URL(href, current).href);
              if (!done() && pdf.href !== current) return visit(pdf.href, false);
            };
            return visit(target.href, true);
          },
        });
      } finally {
        await page.close().catch(() => {});
      }
    });
  }

  async capturePdfFromPage(options: {
    page: Page;
    stagingDir: string;
    expected: ExpectedPaperIdentity;
    timeoutMs?: number;
    navigate?: (done: () => boolean) => Promise<BrowserCapture | undefined>;
  }): Promise<BrowserCapture> {
    fs.mkdirSync(options.stagingDir, { recursive: true });
    let settled = false;
    let finish!: (result: BrowserCapture) => void;
    const result = new Promise<BrowserCapture>(resolve => {
      finish = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
    });
    const invalid = { accessState: 'NEEDS_REVIEW', reason: 'pdf_invalid' } as const;
    const timeout = { accessState: 'NEEDS_REVIEW', reason: 'capture_timeout' } as const;
    const timer = setTimeout(() => finish(timeout), options.timeoutMs ?? 60_000);
    const verify = (buffer: Buffer, status: number, contentRange?: string) => {
      if (settled) return;
      const pdfVerdict = verifyPdfContent(buffer, options.expected, { status, contentType: 'application/pdf', contentRange });
      if (!pdfVerdict.binaryValid || !pdfVerdict.archivable) finish({ ...invalid, pdfVerdict });
      else finish({ accessState: pdfVerdict.accessState ?? 'VERIFIED', buffer, pdfVerdict });
    };
    const onDownload = async (download: Download) => {
      const file = path.join(options.stagingDir, '.staging-' + crypto.randomUUID() + '.part');
      try {
        await download.saveAs(file);
        if (!settled) verify(fs.readFileSync(file), 200);
      } catch {
        finish(invalid);
      } finally {
        await fs.promises.unlink(file).catch(() => {});
      }
    };
    const onResponse = async (response: PlaywrightResponse) => {
      const headers = response.headers();
      if (!headers['content-type']?.toLowerCase().includes('application/pdf') ||
          headers['content-disposition']?.toLowerCase().includes('attachment')) return;
      try {
        verify(await response.body(), response.status(), headers['content-range']);
      } catch {
        // Chromium can transfer ownership to a download event.
      }
    };
    try {
      options.page.on('download', onDownload);
      options.page.on('response', onResponse);
      void options.navigate?.(() => settled).then(value => {
        if (value) finish(value);
      }).catch(error => {
        if (/Download is starting|ERR_ABORTED/i.test(String(error))) return;
        finish(/timeout/i.test(String(error)) ? timeout : { accessState: 'NEEDS_REVIEW', reason: 'navigation_failed' });
      });
      return await result;
    } finally {
      clearTimeout(timer);
      options.page.off('download', onDownload);
      options.page.off('response', onResponse);
    }
  }

  markSessionAuthenticated(schoolId: string, engine: LiteratureBrowserEngineKind): number {
    const cleanSchool = resolveStableSchoolEntityId(schoolId);
    const dir = resolveInstitutionProfileDir(this.userDir, cleanSchool, engine, {
      persistence: 'shared',
    });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, SESSION_META_FILE),
      JSON.stringify({ authenticated: true, updatedAt: new Date().toISOString() }),
      'utf8',
    );
    return this.sqlite.bumpInstitutionAuthEpoch(cleanSchool);
  }

  async closeProfileContext(profileDir: string): Promise<void> {
    const key = path.resolve(profileDir).toLowerCase();
    const entry = this.activeContexts.get(key);
    if (!entry) return;
    this.activeContexts.delete(key);
    try {
      await entry.context.close();
    } catch {
      // ignore close errors
    } finally {
      entry.releaseLock();
      if (entry.persistence === 'ephemeral') {
        try {
          await fs.promises.rm(entry.profileDir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  /**
   * Close open persistent context(s), physically remove profile directories,
   * and atomically bump `authEpoch` so stale negative caches immediately expire.
   */
  async clearInstitutionSession(schoolId?: string): Promise<{
    clearedSchools: string[];
    authEpochs: Record<string, number>;
  }> {
    const targetSchool = schoolId ? resolveStableSchoolEntityId(schoolId) : null;
    const toClose: string[] = [];
    for (const entry of this.activeContexts.values()) {
      if (!targetSchool || entry.schoolId === targetSchool) {
        toClose.push(entry.profileDir);
      }
    }
    for (const dir of toClose) {
      await this.closeProfileContext(dir);
    }

    const profilesRoot = path.join(this.userDir, 'plugins', 'literature', 'profiles');
    const clearedSchools: string[] = [];
    const authEpochs: Record<string, number> = {};

    if (targetSchool) {
      const schoolDir = path.join(profilesRoot, targetSchool);
      try {
        fs.rmSync(schoolDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      clearedSchools.push(targetSchool);
      authEpochs[targetSchool] = this.sqlite.bumpInstitutionAuthEpoch(targetSchool);
    } else {
      if (fs.existsSync(profilesRoot)) {
        for (const name of fs.readdirSync(profilesRoot)) {
          clearedSchools.push(name);
          authEpochs[name] = this.sqlite.bumpInstitutionAuthEpoch(name);
        }
        try {
          fs.rmSync(profilesRoot, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      if (clearedSchools.length === 0) {
        clearedSchools.push('default');
        authEpochs.default = this.sqlite.bumpInstitutionAuthEpoch('default');
      }
    }

    // Also clean legacy directories when clearing all
    if (!targetSchool) {
      for (const legacy of [
        path.join(this.userDir, 'plugins', 'literature', 'browser-profile'),
        path.join(this.userDir, 'plugins', 'literature', 'institution-webview-profile'),
      ]) {
        try {
          fs.rmSync(legacy, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    return { clearedSchools, authEpochs };
  }

  async shutdown(): Promise<void> {
    const dirs = [...this.activeContexts.values()].map((e) => e.profileDir);
    for (const dir of dirs) {
      await this.closeProfileContext(dir);
    }
  }
}

const browserManagerByUserDir = new Map<string, LiteratureBrowserEngineManager>();

export function getGlobalLiteratureBrowserManager(
  userDir = getAgenTeamUserDir(),
): LiteratureBrowserEngineManager {
  const key = path.resolve(userDir).toLowerCase();
  let mgr = browserManagerByUserDir.get(key);
  if (!mgr) {
    mgr = new LiteratureBrowserEngineManager({ userDir });
    browserManagerByUserDir.set(key, mgr);
  }
  return mgr;
}

export async function shutdownAllLiteratureBrowserManagers(): Promise<void> {
  const all = [...browserManagerByUserDir.values()];
  browserManagerByUserDir.clear();
  await Promise.all(all.map((m) => m.shutdown()));
}
