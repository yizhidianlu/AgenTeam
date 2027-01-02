import { expect, it } from 'vitest';
import { literatureLoginError } from './literatureLoginError';

it.each([
  ['malformed URL', 'loginPortalHttps'],
  ['only public https:// URLs are permitted', 'loginPortalHttps'],
  ['embedded credentials are forbidden', 'loginPortalCredentials'],
  ['host "localhost" is not a public domain', 'loginPortalPublic'],
  ['DNS lookup returned no addresses for "host"', 'loginPortalPublic'],
  ['host "host" resolves to private or reserved IP (10.0.0.1)', 'loginPortalPublic'],
])('maps invalid portal detail %s', (reason, key) => {
  expect(literatureLoginError({ error: `INVALID_EXTERNAL_URL: ${reason}` }).messageKey).toBe(key);
});

it.each([{ status: 503 }, { code: 'BROWSER_KERNEL_UNAVAILABLE' }])('preserves kernel hint %j', (failure) => {
  expect(literatureLoginError(failure).messageKey).toBe('kernelUnavailable');
});

it.each([
  'PLAYWRIGHT_CORE_UNAVAILABLE: path', 'PROFILE_LOCKED: PID', 'SESSION_NOT_READY',
  'HTTP 400', 'Failed to fetch', '', 'unexpected private detail',
])('hides backend details %s', (error) => {
  expect(literatureLoginError({ error }).messageKey).toBe('openLoginFailed');
});
