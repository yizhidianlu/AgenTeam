import type { OpenInstitutionLoginResponse } from '@/api/literatureV3';

export function literatureLoginError(failure: Pick<OpenInstitutionLoginResponse, 'code' | 'error' | 'status'>) {
  const detail = typeof failure.error === 'string' ? failure.error : '';
  const prefix = failure.code || detail.split(':', 1)[0];
  if (failure.status === 503 || prefix === 'BROWSER_KERNEL_UNAVAILABLE') {
    return { code: 'BROWSER_KERNEL_UNAVAILABLE', messageKey: 'kernelUnavailable' } as const;
  }
  if (prefix === 'INVALID_EXTERNAL_URL') {
    const messageKey = detail.includes('embedded credentials')
      ? 'loginPortalCredentials'
      : /malformed URL|only public https:/.test(detail)
        ? 'loginPortalHttps'
        : 'loginPortalPublic';
    return { code: prefix, messageKey } as const;
  }
  const code = ['PLAYWRIGHT_CORE_UNAVAILABLE', 'PROFILE_LOCKED', 'SESSION_NOT_READY'].includes(prefix)
    ? prefix
    : 'UNKNOWN';
  return { code, messageKey: 'openLoginFailed' } as const;
}
