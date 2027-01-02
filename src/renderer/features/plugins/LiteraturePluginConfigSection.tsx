import { apiPostJson } from '@/api/apiFetch';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChevronDownIcon, ChevronRightIcon, LoaderIcon } from '@/components/icons';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import { ToastProvider, useToast } from '@/components/Toast';
import { fetchLiteratureConfig, saveLiteratureConfig } from '@/api/literatureConfig';
import {
  clearInstitutionSession,
  fetchInstitutionSession,
  fetchZoteroStatus,
  openInstitutionLogin,
  resolveInstitutionAccess,
} from '@/api/literatureV3';
import {
  DEFAULT_LITERATURE_CONFIG,
  normalizeLiteratureConfig,
  recognizeLiteratureLibraryDomain,
  type LiteratureBrowserEngineId,
  type LiteratureConfig,
  type LiteratureConfigUpdatePayload,
  type LiteratureEzproxyMode,
  type LiteratureInstitutionConfig,
  type LiteratureInstitutionFederationId,
  type LiteratureRedactedSecrets,
  type LiteratureSecretFieldName,
  type LiteratureSecretSummary,
} from '../../../shared/literatureConfig';
import type {
  LiteratureBrowserEngineKind,
  LiteratureInstitutionSessionStatus,
  LiteratureSessionPersistenceMode,
  LiteratureZoteroStatus,
} from '../../../shared/literatureV3';

import { literatureLoginError } from './literatureLoginError';

// The global toast API has no dismiss handle. Scope only login failures to their error lifetime.
function LoginErrorToast({ message }: { message: string }) {
  const toast = useToast();
  useEffect(() => {
    // Defer until the provider's StrictMode cleanup/replay has finished.
    let active = true;
    queueMicrotask(() => {
      if (active) toast.error(message);
    });
    return () => { active = false; };
  }, [message, toast]);
  return null;
}

type SchoolVisualState = 'configured' | 'unset' | 'logged' | 'relogin_needed';

const QUICK_FILL_SCHOOLS = ['北京大学', '清华大学', '复旦大学', '浙江大学'] as const;

const FEDERATION_OPTIONS: readonly {
  id: '' | LiteratureInstitutionFederationId;
  label: string;
}[] = [
  { id: '', label: '' },
  { id: 'carsi', label: 'CARSI' },
  { id: 'cstcloud', label: 'CSTCloud' },
  { id: 'hkaf', label: 'HKAF' },
  { id: 'edugain', label: 'eduGAIN' },
  { id: 'openathens', label: 'OpenAthens' },
  { id: 'seamlessaccess', label: 'SeamlessAccess' },
  { id: 'custom', label: 'custom' },
];

const PUBLISHER_SECRET_ROWS: readonly {
  field: LiteratureSecretFieldName;
  label: string;
  inTdm: boolean;
}[] = [
  { field: 'elsevierApiKey', label: 'Elsevier', inTdm: true },
  { field: 'wileyTdmToken', label: 'Wiley', inTdm: true },
  { field: 'springerApiKey', label: 'Springer Nature', inTdm: true },
  { field: 'ieeeApiKey', label: 'IEEE Xplore', inTdm: true },
  { field: 'ncbiApiKey', label: 'NCBI', inTdm: false },
  { field: 'openAlexApiKey', label: 'OpenAlex', inTdm: false },
  { field: 'coreApiKey', label: 'CORE', inTdm: false },
  { field: 'semanticScholarApiKey', label: 'Semantic Scholar', inTdm: false },
];

const EMPTY_SECRETS: LiteratureRedactedSecrets = {
  ncbiApiKey: { configured: false },
  openAlexApiKey: { configured: false },
  elsevierApiKey: { configured: false },
  wileyTdmToken: { configured: false },
  springerApiKey: { configured: false },
  ieeeApiKey: { configured: false },
  coreApiKey: { configured: false },
  semanticScholarApiKey: { configured: false },
};

const INPUT_CLASS =
  'h-8 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-2.5 text-xs text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none';

/** Parse an HTTP(S) URL, tolerating a missing scheme by defaulting to https. */
function normalizeHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
    return null;
  }
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Build the URL opened by the school sign-in button. An EZProxy prefix ending
 * in `url=` gets Google Scholar appended. Returns null when the URL is invalid
 * or uses an unsafe scheme.
 */
export function resolveInstitutionLoginUrl(
  institution: LiteratureInstitutionConfig | undefined,
): string | null {
  const rawTarget =
    institution?.webvpnUrl?.trim() ||
    institution?.portalUrl?.trim() ||
    institution?.ezproxyPrefix?.trim() ||
    institution?.libraryUrl?.trim() ||
    institution?.openUrlResolver?.trim() ||
    '';
  if (rawTarget) {
    const normalized = normalizeHttpUrl(rawTarget);
    if (!normalized) return null;
    return normalized.endsWith('url=')
      ? `${normalized}${encodeURIComponent('https://scholar.google.com')}`
      : normalized;
  }
  const rawHostPattern = institution?.ezproxyHostPattern?.trim();
  if (rawHostPattern) {
    const hostMatch = rawHostPattern.match(/^https?:\/\/\{host_dashed\}\.([^/{}\s]+)/i);
    if (hostMatch?.[1]) {
      return `https://${hostMatch[1].replace(/\/+$/, '')}`;
    }
  }
  return null;
}

const DEFAULT_PROBE_DOI = '10.1038/s41586-020-2649-2';

/**
 * Translate internal backend EZProxy host-rewrite template
 * (`https://{host_dashed}.ezproxy.school.edu{path_and_query}`) into a
 * human-readable subdomain pattern (`*.ezproxy.school.edu`) so raw template
 * tokens never appear in visible inputs or placeholders.
 */
function formatEzproxyPatternForDisplay(pattern: string | undefined): string {
  const trimmed = pattern?.trim() ?? '';
  if (!trimmed) return '';
  const matched = trimmed.match(/^https?:\/\/\{host_dashed\}\.([^/{}\s]+)/i);
  if (matched?.[1]) {
    return `*.${matched[1].replace(/\/+$/, '')}`;
  }
  return trimmed
    .replace(/\{host_dashed\}/gi, '*')
    .replace(/\{path_and_query\}/gi, '')
    .trim();
}

/**
 * Serialize a human-readable subdomain input (`*.ezproxy.school.edu` or
 * `ezproxy.school.edu`) back into the backend `ezproxyHostPattern` template.
 */
function serializeEzproxyPatternForBackend(displayValue: string): string | undefined {
  const trimmed = displayValue.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\/\{host_dashed\}\.[^/{}\s]+/i.test(trimmed)) {
    return trimmed;
  }
  if (/\{host_dashed\}/i.test(trimmed)) {
    return undefined;
  }
  const cleanedHost = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/^\*\.+/, '')
    .replace(/^\.+/, '')
    .split('/')[0]
    ?.trim();
  if (!cleanedHost || !cleanedHost.includes('.')) return undefined;
  return `https://{host_dashed}.${cleanedHost}{path_and_query}`;
}

function buildTransportSafeConfig(config: LiteratureConfig): LiteratureConfig {
  return {
    ...(config.email?.trim() ? { email: config.email.trim() } : {}),
    defaultDiscipline: config.defaultDiscipline ?? 'all',
    ...(config.preferredBrowserEngine
      ? { preferredBrowserEngine: config.preferredBrowserEngine }
      : {}),
    ...(config.institution ? { institution: { ...config.institution } } : {}),
  };
}

function hasAnyInstitutionFields(inst: LiteratureInstitutionConfig | undefined): boolean {
  if (!inst) return false;
  return Boolean(
    inst.schoolId ||
      inst.schoolName ||
      inst.federation ||
      inst.entityId ||
      inst.libraryUrl ||
      inst.webvpnUrl ||
      inst.portalUrl ||
      inst.ezproxyPrefix ||
      inst.ezproxyMode ||
      inst.ezproxyHostPattern ||
      inst.openUrlResolver ||
      inst.campusProxyUrl ||
      inst.sessionPersistence,
  );
}

export function LiteraturePluginConfigSection() {
  const { t } = useTranslation('settings', { keyPrefix: 'literaturePlugin' });
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedHint, setSavedHint] = useState('');
  const [browserSessionReady, setBrowserSessionReady] = useState(false);
  const [sessionStatus, setSessionStatus] = useState<LiteratureInstitutionSessionStatus | null>(
    null,
  );
  const [zoteroStatus, setZoteroStatus] = useState<LiteratureZoteroStatus | null>(null);
  const [zoteroChecking, setZoteroChecking] = useState(false);
  const [pendingLogin, setPendingLogin] = useState<{ schoolId?: string; batchSessionId?: string }>();
  const [confirming, setConfirming] = useState(false);
  const [loginError, setLoginError] = useState('');
  const loginSeqRef = useRef(0);
  useEffect(() => () => { loginSeqRef.current++; }, []);

  const resetLogin = useCallback(() => {
    setLoginError('');
    setPendingLogin(undefined);
    setConfirming(false);
    setSavedHint('');
    return ++loginSeqRef.current;
  }, []);
  const [resolvingAccess, setResolvingAccess] = useState(false);
  const [resolveProbeDraft, setResolveProbeDraft] = useState('');
  const [accessPlanChannels, setAccessPlanChannels] = useState<string[] | null>(null);
  const [accessPlanError, setAccessPlanError] = useState('');

  const [config, setConfig] = useState<LiteratureConfig>(DEFAULT_LITERATURE_CONFIG);
  const [secrets, setSecrets] = useState<LiteratureRedactedSecrets>(EMPTY_SECRETS);

  const [schoolPickerOpen, setSchoolPickerOpen] = useState(false);
  const [customSchoolDraft, setCustomSchoolDraft] = useState('');
  const [advOpen, setAdvOpen] = useState(false);

  const [emailDraft, setEmailDraft] = useState('');
  const [schoolIdDraft, setSchoolIdDraft] = useState('');
  const [entityIdDraft, setEntityIdDraft] = useState('');
  const [libraryUrlDraft, setLibraryUrlDraft] = useState('');
  const [webvpnUrlDraft, setWebvpnUrlDraft] = useState('');
  const [portalUrlDraft, setPortalUrlDraft] = useState('');
  const [ezproxyPrefixDraft, setEzproxyPrefixDraft] = useState('');
  const [ezproxyHostPatternDraft, setEzproxyHostPatternDraft] = useState('');
  const [openUrlDraft, setOpenUrlDraft] = useState('');
  const [campusProxyDraft, setCampusProxyDraft] = useState('');

  const [editingSecretField, setEditingSecretField] = useState<LiteratureSecretFieldName | null>(
    null,
  );
  const [secretDraftValue, setSecretDraftValue] = useState('');

  const refreshInstitutionSession = useCallback(async (schoolId?: string, seq = loginSeqRef.current) => {
    try {
      const resp = await fetchInstitutionSession(schoolId);
      if (seq !== loginSeqRef.current) return;
      if (resp.success && resp.session) {
        setSessionStatus(resp.session);
        setBrowserSessionReady(Boolean(resp.session.sessionReady));
      }
    } catch {
      /* Ignore offline / unsupported session probe */
    }
  }, []);

  const refreshZoteroStatus = useCallback(async () => {
    setZoteroChecking(true);
    try {
      const resp = await fetchZoteroStatus();
      if (resp.success) {
        setZoteroStatus({
          running: Boolean(resp.running),
          connectorAvailable: Boolean(resp.connectorAvailable),
          localApiEnabled: Boolean(resp.localApiEnabled),
          ...(resp.version ? { version: resp.version } : {}),
        });
      }
    } catch {
      setZoteroStatus({
        running: false,
        connectorAvailable: false,
        localApiEnabled: false,
      });
    } finally {
      setZoteroChecking(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetchLiteratureConfig().catch(() => null),
      fetchInstitutionSession().catch(() => null),
      fetchZoteroStatus().catch(() => null),
    ])
      .then(([cfgResp, sessResp, zotResp]) => {
        if (!active) return;
        if (cfgResp?.success && cfgResp.config) {
          const normalized = normalizeLiteratureConfig(cfgResp.config);
          setConfig(buildTransportSafeConfig(normalized));
          setSecrets({ ...EMPTY_SECRETS, ...(cfgResp.secrets ?? {}) });
          setBrowserSessionReady(Boolean(cfgResp.browserSessionReady));
          setEmailDraft(normalized.email ?? '');
          setSchoolIdDraft(normalized.institution?.schoolId ?? '');
          setEntityIdDraft(normalized.institution?.entityId ?? '');
          setLibraryUrlDraft(
            normalized.institution?.libraryUrl ?? normalized.institution?.ezproxyPrefix ?? '',
          );
          setWebvpnUrlDraft(normalized.institution?.webvpnUrl ?? '');
          setPortalUrlDraft(normalized.institution?.portalUrl ?? '');
          setEzproxyPrefixDraft(normalized.institution?.ezproxyPrefix ?? '');
          setEzproxyHostPatternDraft(
            formatEzproxyPatternForDisplay(normalized.institution?.ezproxyHostPattern),
          );
          setOpenUrlDraft(normalized.institution?.openUrlResolver ?? '');
          setCampusProxyDraft(normalized.institution?.campusProxyUrl ?? '');
        }
        if (sessResp?.success && sessResp.session) {
          setSessionStatus(sessResp.session);
          if (sessResp.session.sessionReady) {
            setBrowserSessionReady(true);
          }
        }
        if (zotResp?.success) {
          setZoteroStatus({
            running: Boolean(zotResp.running),
            connectorAvailable: Boolean(zotResp.connectorAvailable),
            localApiEnabled: Boolean(zotResp.localApiEnabled),
            ...(zotResp.version ? { version: zotResp.version } : {}),
          });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const schoolName = config.institution?.schoolName?.trim() || '';
  const currentSchoolId =
    config.institution?.schoolId?.trim() || schoolName || sessionStatus?.schoolId || undefined;

  const hasSchoolConfigured = Boolean(
    schoolName ||
      config.institution?.schoolId ||
      config.institution?.federation ||
      config.institution?.ezproxyPrefix ||
      config.institution?.ezproxyHostPattern ||
      config.institution?.libraryUrl ||
      config.institution?.webvpnUrl ||
      config.institution?.portalUrl ||
      config.institution?.openUrlResolver,
  );

  // OpenURL resolves individual articles and is not a standalone sign-in portal.
  const portalLoginUrl = resolveInstitutionLoginUrl({
    ...config.institution,
    openUrlResolver: undefined,
  });
  const effectiveSessionReady = Boolean(browserSessionReady || sessionStatus?.sessionReady);

  const schoolVisualState: SchoolVisualState = effectiveSessionReady
    ? 'logged'
    : portalLoginUrl
      ? 'relogin_needed'
      : hasSchoolConfigured
        ? 'configured'
        : 'unset';

  const recognizedLibrary = useMemo(
    () => recognizeLiteratureLibraryDomain(libraryUrlDraft),
    [libraryUrlDraft],
  );

  const persistUpdate = useCallback(
    async (payload: LiteratureConfigUpdatePayload, hintLabel = t('saved')) => {
      setSaving(true);
      try {
        const resp = await saveLiteratureConfig(payload);
        if (!resp.success) {
          toast.error(resp.error || t('saveFailed'));
          return false;
        }
        const normalized = normalizeLiteratureConfig(resp.config);
        setConfig(buildTransportSafeConfig(normalized));
        if (resp.secrets) {
          setSecrets({ ...EMPTY_SECRETS, ...resp.secrets });
        }
        setBrowserSessionReady(Boolean(resp.browserSessionReady));
        setSavedHint(hintLabel);
        return true;
      } catch {
        toast.error(t('saveFailed'));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [t, toast],
  );

  const editInstitution = (setDraft: (value: string) => void) => (event: React.ChangeEvent<HTMLInputElement>) => {
    resetLogin();
    setDraft(event.target.value);
  };

  const updateInstitution = useCallback(
    async (patch: Partial<LiteratureInstitutionConfig>, hintLabel = t('saved')) => {
      resetLogin();
      const merged: LiteratureInstitutionConfig = {
        ...config.institution,
        ...patch,
      };
      const cleaned: LiteratureInstitutionConfig = {};
      for (const [key, val] of Object.entries(merged)) {
        if (typeof val === 'string') {
          const trimmed = val.trim();
          if (trimmed) {
            (cleaned as Record<string, string>)[key] = trimmed;
          }
        }
      }
      const nextInstitution = hasAnyInstitutionFields(cleaned) ? cleaned : undefined;
      return persistUpdate(
        {
          ...buildTransportSafeConfig(config),
          institution: nextInstitution,
        },
        hintLabel,
      );
    },
    [config, persistUpdate, resetLogin, t],
  );

  const handlePickSchool = useCallback(
    async (nextSchool: string) => {
      const cleaned = nextSchool.trim();
      setSchoolPickerOpen(false);
      setCustomSchoolDraft('');
      await updateInstitution({ schoolName: cleaned || undefined }, t('saved'));
      void refreshInstitutionSession(config.institution?.schoolId || cleaned || undefined);
    },
    [config.institution?.schoolId, refreshInstitutionSession, t, updateInstitution],
  );

  const handleOpenSchoolLogin = useCallback(async () => {
    const seq = resetLogin();
    if (!portalLoginUrl && !schoolName) return;

    const reportFailure = (failure: { error?: string; code?: string; status?: number }) => {
      const { code, messageKey } = literatureLoginError(failure);
      console.warn('[literature-institution] open-login failed', { code, status: failure.status });
      setLoginError(t(messageKey));
    };
    try {
      const resp = await openInstitutionLogin({
        schoolId: currentSchoolId,
        persistence: config.institution?.sessionPersistence ?? 'shared',
        loginUrl: portalLoginUrl ?? undefined,
      });
      if (seq !== loginSeqRef.current) return;
      if (resp.success) {
        setSavedHint(t('loginWindowOpened'));
        setPendingLogin({ schoolId: currentSchoolId, batchSessionId: (resp as { batchSessionId?: string }).batchSessionId });
        return;
      }
      reportFailure(resp);
    } catch (error) {
      if (seq !== loginSeqRef.current) return;
      reportFailure({ error: error instanceof Error ? error.message : undefined });
    }
  }, [config.institution, currentSchoolId, portalLoginUrl, resetLogin, schoolName, t]);

  const handleConfirmLogin = async () => {
    if (!pendingLogin || confirming) return;
    const seq = ++loginSeqRef.current;
    setConfirming(true);
    setLoginError('');
    try {
      const result = await apiPostJson<{ success: boolean }>('/api/plugins/literature/institution/confirm-login', pendingLogin);
      if (seq !== loginSeqRef.current) return;
      if (!result.success) throw new Error('SESSION_NOT_READY');
      await refreshInstitutionSession(currentSchoolId, seq);
      if (seq !== loginSeqRef.current) return;
      setPendingLogin(undefined);
      setSavedHint(t('loginResumed'));
    } catch {
      if (seq !== loginSeqRef.current) return;
      setLoginError(t('loginNotReady'));
    } finally {
      if (seq === loginSeqRef.current) setConfirming(false);
    }
  };

  const handleResolveAccessPlan = useCallback(async () => {
    setResolvingAccess(true);
    setAccessPlanError('');
    try {
      const rawProbe = resolveProbeDraft.trim();
      let payload: { doi?: string; landingUrl?: string };
      if (!rawProbe) {
        payload = { doi: DEFAULT_PROBE_DOI };
      } else if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(rawProbe)) {
        const cleanedDoi = rawProbe.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();
        payload = cleanedDoi ? { doi: cleanedDoi } : { doi: DEFAULT_PROBE_DOI };
      } else if (/^https?:\/\//i.test(rawProbe)) {
        const validUrl = normalizeHttpUrl(rawProbe);
        if (!validUrl) {
          setAccessPlanChannels(null);
          setAccessPlanError(t('resolveAccessFailed'));
          return;
        }
        payload = { landingUrl: validUrl };
      } else {
        const cleanedDoi = rawProbe.replace(/^doi:\s*/i, '').trim();
        payload = cleanedDoi ? { doi: cleanedDoi } : { doi: DEFAULT_PROBE_DOI };
      }
      const resp = await resolveInstitutionAccess(payload);
      if (!resp.success) {
        setAccessPlanChannels(null);
        setAccessPlanError(resp.error || t('resolveAccessFailed'));
        return;
      }
      const rawCandidates = Array.isArray(resp.candidates)
        ? (resp.candidates as Array<{ channel?: string }>)
        : [];
      const labels = rawCandidates
        .map((c) => {
          const ch = typeof c.channel === 'string' ? c.channel : '';
          if (!ch) return '';
          return t(`accessChannels.${ch}`, { defaultValue: ch });
        })
        .filter(Boolean);
      setAccessPlanChannels(labels);
    } catch {
      setAccessPlanChannels(null);
      setAccessPlanError(t('resolveAccessFailed'));
    } finally {
      setResolvingAccess(false);
    }
  }, [resolveProbeDraft, t]);

  const handleCommitEmail = useCallback(async () => {
    const trimmed = emailDraft.trim();
    if (trimmed === (config.email ?? '')) return;
    await persistUpdate(
      {
        ...buildTransportSafeConfig(config),
        email: trimmed || undefined,
      },
      t('saved'),
    );
  }, [config, emailDraft, persistUpdate, t]);

  const handleCommitLibraryUrl = useCallback(async () => {
    const trimmed = libraryUrlDraft.trim();
    const prevRaw = config.institution?.libraryUrl ?? config.institution?.ezproxyPrefix ?? '';
    if (trimmed === prevRaw) return;

    if (!trimmed) {
      await updateInstitution({ libraryUrl: undefined }, t('saved'));
      return;
    }

    const parsed = recognizeLiteratureLibraryDomain(trimmed);
    if (!parsed) {
      toast.error(t('invalidSchoolUrl'));
      return;
    }

    const patch: Partial<LiteratureInstitutionConfig> = {
      libraryUrl: trimmed,
    };
    if (parsed.mode === 'host_rewrite') {
      patch.ezproxyMode = 'host_rewrite';
      if (parsed.ezproxyHostPattern) {
        patch.ezproxyHostPattern = parsed.ezproxyHostPattern;
        setEzproxyHostPatternDraft(formatEzproxyPatternForDisplay(parsed.ezproxyHostPattern));
      }
      if (parsed.ezproxyPrefix) {
        patch.ezproxyPrefix = parsed.ezproxyPrefix;
        setEzproxyPrefixDraft(parsed.ezproxyPrefix);
      }
    } else if (parsed.mode === 'prefix' && parsed.ezproxyPrefix) {
      patch.ezproxyMode = 'prefix';
      patch.ezproxyPrefix = parsed.ezproxyPrefix;
      setEzproxyPrefixDraft(parsed.ezproxyPrefix);
    } else if (parsed.mode === 'webvpn' && parsed.sanitizedPortalUrl) {
      patch.webvpnUrl = parsed.sanitizedPortalUrl;
      setWebvpnUrlDraft(parsed.sanitizedPortalUrl);
    } else if (parsed.mode === 'portal' && parsed.sanitizedPortalUrl) {
      patch.portalUrl = parsed.sanitizedPortalUrl;
      setPortalUrlDraft(parsed.sanitizedPortalUrl);
    }

    await updateInstitution(patch, t('saved'));
  }, [config.institution?.ezproxyPrefix, config.institution?.libraryUrl, libraryUrlDraft, t, toast, updateInstitution]);

  const handleEngineChange = useCallback(
    async (nextEngine: LiteratureBrowserEngineId) => {
      resetLogin();
      await persistUpdate(
        {
          ...buildTransportSafeConfig(config),
          preferredBrowserEngine: nextEngine,
        },
        t('saved'),
      );
      void refreshInstitutionSession(currentSchoolId);
    },
    [config, currentSchoolId, persistUpdate, refreshInstitutionSession, resetLogin, t],
  );

  const handlePersistenceChange = useCallback(
    async (nextMode: LiteratureSessionPersistenceMode) => {
      await updateInstitution({ sessionPersistence: nextMode }, t('saved'));
    },
    [t, updateInstitution],
  );

  const handleSaveSecret = useCallback(
    async (field: LiteratureSecretFieldName, inTdm: boolean) => {
      const value = secretDraftValue.trim();
      if (!value) {
        setEditingSecretField(null);
        setSecretDraftValue('');
        return;
      }

      const payload: LiteratureConfigUpdatePayload = {
        ...buildTransportSafeConfig(config),
        ...(inTdm ? { tdm: { [field]: value } } : { [field]: value }),
      };

      const ok = await persistUpdate(payload, t('keyUpdated'));
      if (ok) {
        setEditingSecretField(null);
        setSecretDraftValue('');
      }
    },
    [config, persistUpdate, secretDraftValue, t],
  );

  const handleRemoveSecret = useCallback(
    async (field: LiteratureSecretFieldName) => {
      await persistUpdate(
        {
          ...buildTransportSafeConfig(config),
          clearSecrets: [field],
        },
        t('keyRemoved'),
      );
      if (editingSecretField === field) {
        setEditingSecretField(null);
        setSecretDraftValue('');
      }
    },
    [config, editingSecretField, persistUpdate, t],
  );

  const handleClearLogin = useCallback(async () => {
    try {
      resetLogin();
      await clearInstitutionSession(currentSchoolId);
    } catch {
      /* Continue with config-level session clear */
    }
    await persistUpdate(
      {
        ...buildTransportSafeConfig(config),
        clearInstitutionSession: true,
      },
      t('clearedLogin'),
    );
    setSessionStatus((prev) =>
      prev ? { ...prev, sessionReady: false, activeContextOpen: false } : prev,
    );
    setBrowserSessionReady(false);
    await refreshInstitutionSession(currentSchoolId);
  }, [config, currentSchoolId, persistUpdate, refreshInstitutionSession, resetLogin, t]);

  const formatEngineName = (engine: LiteratureBrowserEngineKind): string => {
    switch (engine) {
      case 'system_chrome':
        return t('engineSystemChrome');
      case 'system_edge':
        return t('engineSystemEdge');
      case 'managed_chromium':
        return t('engineManagedChromium');
    }
  };

  const formatSecretStorageLabel = (summary: LiteratureSecretSummary | undefined): string => {
    if (!summary?.configured) return t('storageUnconfigured');
    switch (summary.storage) {
      case 'keychain':
        return t('storageKeychain');
      case 'owner_only_file':
        return t('storageOwnerFile');
      case 'memory':
        return t('storageMemory');
      case 'none':
        return t('storageUnconfigured');
      default:
        return t('storageConfigured');
    }
  };

  if (loading) {
    return (
      <div
        className="flex min-h-[140px] items-center justify-center gap-2 text-xs text-[var(--ink-muted)]"
        data-literature-config-section
      >
        <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
        <span>{t('loading')}</span>
      </div>
    );
  }

  const statusDotClass =
    schoolVisualState === 'logged'
      ? 'bg-[var(--success)]'
      : schoolVisualState === 'relogin_needed'
        ? 'bg-[var(--accent-warm)]'
        : 'bg-[var(--ink-faint)]';

  const statusLabel =
    schoolVisualState === 'logged'
      ? t('statusLogged')
      : schoolVisualState === 'relogin_needed'
        ? t('statusRelogin')
        : schoolVisualState === 'configured'
          ? t('statusConfigured')
          : t('statusUnset');

  const pickerButtonLabel = schoolPickerOpen
    ? t('collapse')
    : schoolVisualState === 'logged'
      ? t('changeSchool')
      : hasSchoolConfigured
        ? t('switchSchool')
        : t('selectSchool');

  const ezproxyMode: LiteratureEzproxyMode = config.institution?.ezproxyMode ?? 'prefix';

  const federationSelectOptions: SelectOption[] = FEDERATION_OPTIONS.map((opt) => ({
    value: opt.id,
    label:
      opt.id === ''
        ? t('federationNone')
        : opt.id === 'custom'
          ? t('federationCustom')
          : opt.label,
  }));

  const ezproxyModeOptions: SelectOption[] = [
    { value: 'prefix', label: t('ezproxyModePrefix') },
    { value: 'host_rewrite', label: t('ezproxyModeHostRewrite') },
  ];

  const persistenceOptions: SelectOption[] = [
    { value: 'shared', label: t('sessionPersistenceShared') },
    { value: 'ephemeral', label: t('sessionPersistenceEphemeral') },
  ];

  const engineOptions: SelectOption[] = [
    { value: 'auto', label: t('engineAuto') },
    { value: 'system_chrome', label: t('engineSystemChrome') },
    { value: 'system_edge', label: t('engineSystemEdge') },
    { value: 'managed_chromium', label: t('engineManagedChromium') },
  ];

  return (
    <div className="space-y-3" data-literature-config-section>
      {/* First screen: single School row */}
      <section
        aria-label={t('schoolSectionAria')}
        className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-4"
      >
        <div className="flex min-h-8 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 text-sm font-semibold text-[var(--ink)]">
              {t('schoolLabel')}
            </span>
            {schoolName && (
              <span className="truncate text-sm font-medium text-[var(--ink)]">{schoolName}</span>
            )}
            <span
              data-testid="literature-school-status"
              data-school-state={schoolVisualState}
              className="inline-flex shrink-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]"
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
              />
              <span>{statusLabel}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {portalLoginUrl && schoolVisualState !== 'logged' && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleOpenSchoolLogin()}
                className="inline-flex h-7 items-center rounded-lg bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)] disabled:opacity-50"
              >
                {t('loginSchool')}
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => setSchoolPickerOpen((prev) => !prev)}
              className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
            >
              {pickerButtonLabel}
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
          <span>{hasSchoolConfigured ? t('configuredHint') : t('unconfiguredHint')}</span>
          {saving ? (
            <span className="shrink-0 text-[var(--ink-muted)]">{t('saving')}</span>
          ) : savedHint ? (
            <span className="max-w-full text-[var(--success)]" data-testid="literature-saved-hint">
              {savedHint}
            </span>
          ) : null}
        </div>

        {pendingLogin && pendingLogin.schoolId === currentSchoolId && (
          <button
            type="button"
            data-testid="literature-confirm-login-btn"
            disabled={saving || confirming}
            onClick={() => void handleConfirmLogin()}
            className="mt-2 min-h-7 max-w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] disabled:opacity-50"
          >
            {t('confirmLogin')}
          </button>
        )}

        {loginError && !pendingLogin && (
          <ToastProvider>
            <LoginErrorToast message={loginError} />
          </ToastProvider>
        )}
        {loginError && (
          <div
            data-testid="literature-config-login-error"
            className="mt-2.5 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3 py-2 text-xs text-[var(--ink)]"
          >
            {loginError}
          </div>
        )}

        {schoolPickerOpen && (
          <div className="mt-3 space-y-2.5 border-t border-[var(--line-subtle)] pt-3">
            <div className="text-xs text-[var(--ink-muted)]">{t('quickFillHint')}</div>
            <div className="flex flex-wrap items-center gap-2">
              {QUICK_FILL_SCHOOLS.map((name) => {
                const selected = schoolName === name;
                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => void handlePickSchool(name)}
                    className={`h-7 rounded-lg border px-2.5 text-xs transition-colors ${
                      selected
                        ? 'border-[var(--line-strong)] bg-[var(--selected-bg)] font-semibold text-[var(--ink)]'
                        : 'border-transparent bg-[var(--paper-inset)] text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {name}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => void handlePickSchool('')}
                className={`h-7 rounded-lg border px-2.5 text-xs transition-colors ${
                  !schoolName
                    ? 'border-[var(--line-strong)] bg-[var(--selected-bg)] font-semibold text-[var(--ink)]'
                    : 'border-transparent bg-[var(--paper-inset)] text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
              >
                {t('leaveBlank')}
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customSchoolDraft}
                onChange={(e) => setCustomSchoolDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customSchoolDraft.trim()) {
                    void handlePickSchool(customSchoolDraft);
                  }
                }}
                placeholder={t('customSchoolPlaceholder')}
                aria-label={t('customSchoolAria')}
                className={INPUT_CLASS}
              />
              <button
                type="button"
                disabled={!customSchoolDraft.trim() || saving}
                onClick={() => void handlePickSchool(customSchoolDraft)}
                className="inline-flex h-8 shrink-0 items-center rounded-lg bg-[var(--button-primary-bg)] px-3 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-45"
              >
                {t('confirm')}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Collapsed Advanced section */}
      <section
        aria-label={t('advancedAria')}
        className="overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper)]"
      >
        <button
          type="button"
          aria-expanded={advOpen}
          onClick={() => setAdvOpen((prev) => !prev)}
          className="flex h-11 w-full items-center justify-between px-4 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
        >
          <span>{t('advanced')}</span>
          {advOpen ? (
            <ChevronDownIcon className="h-3.5 w-3.5" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5" />
          )}
        </button>

        {advOpen && (
          <div className="space-y-5 border-t border-[var(--line-subtle)] px-4 pb-4 pt-3">
            {/* 1. Institution & Access Wizard (3A) */}
            <div className="space-y-3 rounded-xl border border-[var(--line)] bg-[var(--paper-inset)] p-3">
              <div>
                <div className="text-xs font-semibold text-[var(--ink)]">
                  {t('institutionWizardTitle')}
                </div>
                <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                  {t('institutionIsolationHint')}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-[var(--ink-secondary)]">
                    {t('federationLabel')}
                  </span>
                  <div data-testid="literature-federation-select">
                    <CustomSelect
                      ariaLabel={t('federationLabel')}
                      value={config.institution?.federation ?? ''}
                      options={federationSelectOptions}
                      onChange={(val) => {
                        const fed = val as '' | LiteratureInstitutionFederationId;
                        void updateInstitution({ federation: fed || undefined });
                      }}
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="literature-adv-school-id"
                    className="block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    {t('schoolIdLabel')}
                  </label>
                  <input
                    id="literature-adv-school-id"
                    data-testid="literature-school-id-input"
                    type="text"
                    value={schoolIdDraft}
                    onChange={editInstitution(setSchoolIdDraft)}
                    onBlur={() => {
                      if (schoolIdDraft.trim() !== (config.institution?.schoolId ?? '')) {
                        void updateInstitution({ schoolId: schoolIdDraft || undefined });
                      }
                    }}
                    placeholder={t('schoolIdPlaceholder')}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="literature-adv-entity-id"
                  className="block text-xs font-medium text-[var(--ink-secondary)]"
                >
                  {t('entityIdLabel')}
                </label>
                <input
                  id="literature-adv-entity-id"
                  data-testid="literature-entity-id-input"
                  type="text"
                  value={entityIdDraft}
                  onChange={editInstitution(setEntityIdDraft)}
                  onBlur={() => {
                    if (entityIdDraft.trim() !== (config.institution?.entityId ?? '')) {
                      void updateInstitution({ entityId: entityIdDraft || undefined });
                    }
                  }}
                  placeholder={t('entityIdPlaceholder')}
                  className={`${INPUT_CLASS} font-mono`}
                />
              </div>

              {/* Single Library Link input with automatic EZProxy/WebVPN domain recognition */}
              <div className="space-y-1">
                <label
                  htmlFor="literature-adv-lib-url"
                  className="block text-xs font-medium text-[var(--ink-secondary)]"
                >
                  {t('libraryUrlLabel')}
                </label>
                <input
                  id="literature-adv-lib-url"
                  type="text"
                  value={libraryUrlDraft}
                  onChange={editInstitution(setLibraryUrlDraft)}
                  onBlur={() => void handleCommitLibraryUrl()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCommitLibraryUrl();
                  }}
                  placeholder={t('libraryUrlPlaceholder')}
                  className={`${INPUT_CLASS} font-mono`}
                />
                {recognizedLibrary && (
                  <div
                    data-testid="literature-recognized-domain"
                    className="text-xs text-[var(--ink-muted)]"
                  >
                    {t('recognizedDomain')}
                    <span className="font-mono text-[var(--ink)]">{recognizedLibrary.domain}</span>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="literature-adv-webvpn"
                    className="block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    {t('webvpnUrlLabel')}
                  </label>
                  <input
                    id="literature-adv-webvpn"
                    data-testid="literature-webvpn-input"
                    type="text"
                    value={webvpnUrlDraft}
                    onChange={editInstitution(setWebvpnUrlDraft)}
                    onBlur={() => {
                      if (webvpnUrlDraft.trim() !== (config.institution?.webvpnUrl ?? '')) {
                        void updateInstitution({ webvpnUrl: webvpnUrlDraft || undefined });
                      }
                    }}
                    placeholder={t('webvpnUrlPlaceholder')}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="literature-adv-portal"
                    className="block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    {t('portalUrlLabel')}
                  </label>
                  <input
                    id="literature-adv-portal"
                    data-testid="literature-portal-input"
                    type="text"
                    value={portalUrlDraft}
                    onChange={editInstitution(setPortalUrlDraft)}
                    onBlur={() => {
                      if (portalUrlDraft.trim() !== (config.institution?.portalUrl ?? '')) {
                        void updateInstitution({ portalUrl: portalUrlDraft || undefined });
                      }
                    }}
                    placeholder={t('portalUrlPlaceholder')}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
              </div>

              {/* Dual-mode EZProxy */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-[var(--ink-secondary)]">
                    {t('ezproxyModeLabel')}
                  </span>
                  <div data-testid="literature-ezproxy-mode-select">
                    <CustomSelect
                      ariaLabel={t('ezproxyModeLabel')}
                      value={ezproxyMode}
                      options={ezproxyModeOptions}
                      onChange={(val) =>
                        void updateInstitution({
                          ezproxyMode: val as LiteratureEzproxyMode,
                        })
                      }
                    />
                  </div>
                </div>

                {ezproxyMode === 'prefix' ? (
                  <div className="space-y-1">
                    <label
                      htmlFor="literature-adv-ezproxy-prefix"
                      className="block text-xs font-medium text-[var(--ink-secondary)]"
                    >
                      {t('ezproxyPrefixLabel')}
                    </label>
                    <input
                      id="literature-adv-ezproxy-prefix"
                      data-testid="literature-ezproxy-prefix-input"
                      type="text"
                      value={ezproxyPrefixDraft}
                      onChange={editInstitution(setEzproxyPrefixDraft)}
                      onBlur={() => {
                        if (
                          ezproxyPrefixDraft.trim() !== (config.institution?.ezproxyPrefix ?? '')
                        ) {
                          void updateInstitution({
                            ezproxyPrefix: ezproxyPrefixDraft || undefined,
                          });
                        }
                      }}
                      placeholder={t('ezproxyPrefixPlaceholder')}
                      className={`${INPUT_CLASS} font-mono`}
                    />
                  </div>
                ) : (
                  <div className="space-y-1">
                    <label
                      htmlFor="literature-adv-ezproxy-pattern"
                      className="block text-xs font-medium text-[var(--ink-secondary)]"
                    >
                      {t('ezproxyHostPatternLabel')}
                    </label>
                    <input
                      id="literature-adv-ezproxy-pattern"
                      data-testid="literature-ezproxy-host-pattern-input"
                      type="text"
                      value={ezproxyHostPatternDraft}
                      onChange={editInstitution(setEzproxyHostPatternDraft)}
                      onBlur={() => {
                        const trimmed = ezproxyHostPatternDraft.trim();
                        const existing = config.institution?.ezproxyHostPattern ?? undefined;
                        if (!trimmed) {
                          if (existing) {
                            void updateInstitution({ ezproxyHostPattern: undefined });
                          }
                          return;
                        }
                        const serialized = serializeEzproxyPatternForBackend(trimmed);
                        if (!serialized) {
                          toast.error(t('invalidHostPattern'));
                          setEzproxyHostPatternDraft(formatEzproxyPatternForDisplay(existing));
                          return;
                        }
                        const normalizedDisplay = formatEzproxyPatternForDisplay(serialized);
                        if (normalizedDisplay !== ezproxyHostPatternDraft) {
                          setEzproxyHostPatternDraft(normalizedDisplay);
                        }
                        if (serialized !== existing) {
                          void updateInstitution({
                            ezproxyHostPattern: serialized,
                          });
                        }
                      }}
                      placeholder={t('ezproxyHostPatternPlaceholder')}
                      className={`${INPUT_CLASS} font-mono`}
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    htmlFor="literature-adv-openurl"
                    className="block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    {t('openUrlLabel')}
                  </label>
                  <input
                    id="literature-adv-openurl"
                    data-testid="literature-openurl-input"
                    type="text"
                    value={openUrlDraft}
                    onChange={editInstitution(setOpenUrlDraft)}
                    onBlur={() => {
                      if (openUrlDraft.trim() !== (config.institution?.openUrlResolver ?? '')) {
                        void updateInstitution({ openUrlResolver: openUrlDraft || undefined });
                      }
                    }}
                    placeholder={t('openUrlPlaceholder')}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="literature-adv-campus-proxy"
                    className="block text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    {t('campusProxyLabel')}
                  </label>
                  <input
                    id="literature-adv-campus-proxy"
                    data-testid="literature-campus-proxy-input"
                    type="text"
                    value={campusProxyDraft}
                    onChange={editInstitution(setCampusProxyDraft)}
                    onBlur={() => {
                      if (campusProxyDraft.trim() !== (config.institution?.campusProxyUrl ?? '')) {
                        void updateInstitution({ campusProxyUrl: campusProxyDraft || undefined });
                      }
                    }}
                    placeholder={t('campusProxyPlaceholder')}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
              </div>

              {/* P1-8 & P2-9: Resolve institution access plan preview */}
              <div className="space-y-2 border-t border-[var(--line-subtle)] pt-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    data-testid="literature-resolve-probe-input"
                    value={resolveProbeDraft}
                    onChange={(e) => setResolveProbeDraft(e.target.value)}
                    placeholder={t('resolveProbePlaceholder')}
                    aria-label={t('resolveProbePlaceholder')}
                    className={`${INPUT_CLASS} min-w-0 flex-1 font-mono`}
                  />
                  <button
                    type="button"
                    data-testid="literature-resolve-access-btn"
                    disabled={resolvingAccess}
                    onClick={() => void handleResolveAccessPlan()}
                    className="inline-flex h-8 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-45"
                  >
                    {resolvingAccess ? t('resolveAccessChecking') : t('resolveAccessButton')}
                  </button>
                </div>
                {accessPlanError && (
                  <div
                    data-testid="literature-access-plan-result"
                    className="text-xs text-[var(--ink-secondary)]"
                  >
                    {accessPlanError}
                  </div>
                )}
                {!accessPlanError && accessPlanChannels !== null && (
                  <div
                    data-testid="literature-access-plan-result"
                    className="text-xs text-[var(--ink-secondary)]"
                  >
                    {accessPlanChannels.length > 0
                      ? accessPlanChannels.join(' → ')
                      : t('resolveAccessEmpty')}
                  </div>
                )}
              </div>
            </div>

            {/* 2. Cross-workspace School Login Session Management (2B) */}
            <div className="space-y-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-inset)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-[var(--ink)]">
                    {t('sessionSectionTitle')}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                    {t('sessionSharedHint')}
                  </p>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="literature-open-login-window-btn"
                    disabled={saving || confirming || (!portalLoginUrl && !schoolName)}
                    onClick={() => void handleOpenSchoolLogin()}
                    className="inline-flex h-7 items-center rounded-lg bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)] disabled:opacity-45"
                  >
                    {t('openLoginWindow')}
                  </button>
                  <button
                    type="button"
                    data-testid="literature-clear-login-btn"
                    disabled={
                      (!effectiveSessionReady && !sessionStatus?.legacyProfileDetected) || saving
                    }
                    onClick={() => void handleClearLogin()}
                    className="inline-flex h-7 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-45"
                  >
                    {t('clearLogin')}
                  </button>
                </div>
              </div>

              <div
                data-testid="literature-session-summary"
                className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]"
              >
                <span>
                  {effectiveSessionReady ? t('sessionReady') : t('sessionNotReady')}
                </span>
                {sessionStatus?.schoolId && (
                  <span className="rounded bg-[var(--paper-elevated)] px-1.5 py-0.5 font-mono text-[var(--ink-muted)]">
                    {t('sessionCurrentSchool', { schoolId: sessionStatus.schoolId })}
                  </span>
                )}
                {sessionStatus?.activeEngine && (
                  <span className="rounded bg-[var(--paper-elevated)] px-1.5 py-0.5 text-[var(--ink-muted)]">
                    {formatEngineName(sessionStatus.activeEngine)}
                  </span>
                )}
                {sessionStatus?.activeContextOpen && (
                  <span className="rounded bg-[var(--paper-elevated)] px-1.5 py-0.5 text-[var(--success)]">
                    {t('sessionActiveWindow')}
                  </span>
                )}
                {typeof sessionStatus?.authEpoch === 'number' && sessionStatus.authEpoch > 0 && (
                  <span className="font-mono text-[var(--ink-muted)]">
                    {t('sessionAuthEpoch', { epoch: sessionStatus.authEpoch })}
                  </span>
                )}
              </div>

              {loginError && (
                <div
                  data-testid="literature-config-login-error-2b"
                  className="rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-2.5 py-1.5 text-xs text-[var(--ink)]"
                >
                  {loginError}
                </div>
              )}

              {sessionStatus?.legacyProfileDetected && (
                <div
                  data-testid="literature-legacy-session-hint"
                  className="rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-2.5 py-1.5 text-xs text-[var(--ink-secondary)]"
                >
                  {t('legacyProfileHint')}
                </div>
              )}

              <div className="space-y-1">
                <span className="block text-xs font-medium text-[var(--ink-secondary)]">
                  {t('sessionPersistenceLabel')}
                </span>
                <div data-testid="literature-persistence-select">
                  <CustomSelect
                    ariaLabel={t('sessionPersistenceLabel')}
                    value={config.institution?.sessionPersistence ?? 'shared'}
                    options={persistenceOptions}
                    onChange={(val) =>
                      void handlePersistenceChange(val as LiteratureSessionPersistenceMode)
                    }
                  />
                </div>
              </div>
            </div>

            {/* 3. Browser Engine Preference (1B) */}
            <div className="space-y-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-inset)] p-3">
              <div>
                <div className="text-xs font-semibold text-[var(--ink)]">
                  {t('engineSectionTitle')}
                </div>
                <p className="mt-0.5 text-xs text-[var(--ink-muted)]">{t('engineHint')}</p>
              </div>

              <div data-testid="literature-engine-select">
                <CustomSelect
                  ariaLabel={t('engineSectionTitle')}
                  value={config.preferredBrowserEngine ?? 'auto'}
                  options={engineOptions}
                  onChange={(val) =>
                    void handleEngineChange(val as LiteratureBrowserEngineId)
                  }
                />
              </div>

              {sessionStatus?.availableEngines && sessionStatus.availableEngines.length > 0 && (
                <div
                  data-testid="literature-engine-probes"
                  className="divide-y divide-[var(--line-subtle)] overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)]"
                >
                  {sessionStatus.availableEngines.map((probe) => (
                    <div
                      key={probe.engine}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs"
                    >
                      <span className="font-medium text-[var(--ink)]">
                        {formatEngineName(probe.engine)}
                      </span>
                      <span
                        className={
                          probe.available ? 'text-[var(--success)]' : 'text-[var(--ink-muted)]'
                        }
                      >
                        {probe.available
                          ? t('engineAvailable')
                          : probe.reason || t('engineUnavailable')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 4. Contact email */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="literature-adv-email"
                  className="text-xs font-semibold text-[var(--ink-secondary)]"
                >
                  {t('emailLabel')}
                </label>
                <span className="text-xs text-[var(--ink-muted)]">{t('emailHint')}</span>
              </div>
              <input
                id="literature-adv-email"
                type="email"
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                onBlur={() => void handleCommitEmail()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCommitEmail();
                }}
                placeholder="name@university.edu.cn"
                className={`${INPUT_CLASS} font-mono`}
              />
            </div>

            {/* 5. Publisher API keys (redacted last4 + storage status only) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="block text-xs font-semibold text-[var(--ink-secondary)]">
                  {t('secretsTitle')}
                </span>
                <span className="text-xs text-[var(--ink-muted)]">{t('secretsHint')}</span>
              </div>
              <div className="overflow-hidden rounded-lg border border-[var(--line)]">
                {PUBLISHER_SECRET_ROWS.map((row, idx) => {
                  const summary = secrets[row.field];
                  const isEditing = editingSecretField === row.field;
                  const maskedTail = summary?.configured
                    ? `••••${summary.last4 || '****'}`
                    : t('storageUnconfigured');
                  return (
                    <div
                      key={row.field}
                      className={idx > 0 ? 'border-t border-[var(--line-subtle)]' : undefined}
                    >
                      <div className="flex min-h-9 flex-wrap items-center justify-between gap-2 bg-[var(--paper-elevated)] px-3 py-1.5 text-xs">
                        <span className="w-28 shrink-0 font-medium text-[var(--ink)]">
                          {row.label}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                          <span className="font-mono text-[var(--ink-muted)]">{maskedTail}</span>
                          {summary?.configured && (
                            <span
                              data-testid={`literature-key-storage-${row.field}`}
                              className="text-xs text-[var(--ink-muted)]"
                            >
                              {formatSecretStorageLabel(summary)}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-testid={`literature-key-edit-${row.field}`}
                            onClick={() => {
                              setEditingSecretField(row.field);
                              setSecretDraftValue('');
                            }}
                            className="h-7 rounded-md px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            {summary?.configured ? t('keyEdit') : t('keyFill')}
                          </button>
                          {summary?.configured && (
                            <button
                              type="button"
                              data-testid={`literature-key-remove-${row.field}`}
                              disabled={saving}
                              onClick={() => void handleRemoveSecret(row.field)}
                              className="h-7 rounded-md px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
                            >
                              {t('keyRemove')}
                            </button>
                          )}
                        </div>
                      </div>

                      {isEditing && (
                        <div className="flex items-center gap-2 border-t border-[var(--line-subtle)] bg-[var(--paper-inset)] px-3 py-2">
                          <input
                            type="password"
                            autoComplete="new-password"
                            data-testid={`literature-key-input-${row.field}`}
                            value={secretDraftValue}
                            onChange={(e) => setSecretDraftValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                void handleSaveSecret(row.field, row.inTdm);
                              } else if (e.key === 'Escape') {
                                setEditingSecretField(null);
                                setSecretDraftValue('');
                              }
                            }}
                            placeholder={t(`secretPlaceholders.${row.field}`)}
                            aria-label={t(`secretPlaceholders.${row.field}`)}
                            className={`${INPUT_CLASS} font-mono`}
                          />
                          <button
                            type="button"
                            disabled={saving || !secretDraftValue.trim()}
                            onClick={() => void handleSaveSecret(row.field, row.inTdm)}
                            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-45"
                          >
                            {t('keySave')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSecretField(null);
                              setSecretDraftValue('');
                            }}
                            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                          >
                            {t('keyCancel')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 6. Local Zotero Integration Status (127.0.0.1:23119) */}
            <div
              data-testid="literature-zotero-status"
              className="space-y-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper-inset)] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--ink)]">
                  {t('zoteroSectionTitle')}
                </span>
                <button
                  type="button"
                  disabled={zoteroChecking}
                  onClick={() => void refreshZoteroStatus()}
                  className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-45"
                >
                  {zoteroChecking ? t('zoteroChecking') : t('zoteroRefresh')}
                </button>
              </div>
              <div className="flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    zoteroStatus?.connectorAvailable || zoteroStatus?.running
                      ? 'bg-[var(--success)]'
                      : 'bg-[var(--ink-faint)]'
                  }`}
                />
                <span>
                  {zoteroStatus?.connectorAvailable || zoteroStatus?.running
                    ? t('zoteroConnected', {
                        version: zoteroStatus.version ? ` (v${zoteroStatus.version})` : '',
                      })
                    : t('zoteroOffline')}
                </span>
              </div>
              <p className="text-xs text-[var(--ink-muted)]">{t('zoteroHint')}</p>
            </div>

            {/* 7. Download folder footer */}
            <div className="flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] pt-3">
              <span className="text-xs font-semibold text-[var(--ink-secondary)]">
                {t('downloadDirTitle')}
              </span>
              <span className="font-mono text-xs text-[var(--ink-muted)]">
                {t('downloadDirValue')}
              </span>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
