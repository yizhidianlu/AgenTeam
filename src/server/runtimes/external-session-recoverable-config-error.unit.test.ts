import { describe, expect, it } from 'vitest';
import { isRecoverableRuntimeConfigLifecycleError } from './external-session';
import { AntigravityModelQueryError } from './antigravity';
import {
  AntigravityModelBlockedError,
  AntigravityResumeCatalogEmptyError,
} from './runtime-terminal-guard';
import { StaleRuntimeSessionError } from './types';

describe('isRecoverableRuntimeConfigLifecycleError (#135)', () => {
  it.each([
    ['Antigravity retire timeout', new Error('Antigravity CLI 尚未退出')],
    ['Antigravity stopping', new Error('Antigravity CLI 正在停止')],
    ['Antigravity exited', new Error('Antigravity CLI 已退出')],
    ['EPIPE error code', Object.assign(new Error('write failure'), { code: 'EPIPE' })],
    ['ECONNRESET error code', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    [
      'ERR_STREAM_DESTROYED',
      Object.assign(new Error('Cannot call write after a stream was destroyed'), {
        code: 'ERR_STREAM_DESTROYED',
      }),
    ],
    [
      'ERR_STREAM_WRITE_AFTER_END',
      Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' }),
    ],
    ['connection closed', new Error('ACP connection closed')],
    ['rpc connection closed', new Error('rpc connection closed unexpectedly')],
    ['transport closed', new Error('transport closed before reply')],
    ['broken pipe message', new Error('broken pipe while writing JSON-RPC frame')],
    ['socket hang up', new Error('socket hang up')],
    ['process exited', new Error('child process exited unexpectedly')],
  ])('accepts recoverable runtime process/transport fault: %s', (_label, err) => {
    expect(isRecoverableRuntimeConfigLifecycleError(err)).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['StaleRuntimeSessionError', new StaleRuntimeSessionError('native-1', 'session not found')],
    ['AntigravityModelBlockedError', new AntigravityModelBlockedError('bad-model', 'ACP -32602')],
    ['AntigravityResumeCatalogEmptyError', new AntigravityResumeCatalogEmptyError('gemini-4-neon')],
    ['AntigravityModelQueryError', new AntigravityModelQueryError('auth_required', 'agy 未登录')],
    [
      'CoordinatorWriteDeniedError by name',
      Object.assign(new Error('connection closed'), { name: 'CoordinatorWriteDeniedError' }),
    ],
    [
      'JSON-RPC -32602 code even with transport text',
      Object.assign(new Error('connection closed: invalid params'), { code: -32602 }),
    ],
    [
      'JSON-RPC -32601 code',
      Object.assign(new Error('Method not found'), { code: -32601 }),
    ],
    [
      'JSON-RPC -32600 code',
      Object.assign(new Error('Invalid Request'), { code: -32600 }),
    ],
    ['-32602 in message', new Error('RPC failed with -32602 invalid model')],
    ['unknown model', new Error('unknown model id requested')],
    ['unsupported model', new Error('unsupported model family')],
    ['not authenticated', new Error('not authenticated: please sign in')],
    ['Chinese not logged in', new Error('agy 未登录，请重新登录')],
    ['HTTP 401', new Error('HTTP 401 unauthorized')],
    ['HTTP 403', new Error('HTTP 403 forbidden')],
    ['quota exceeded', new Error('Individual quota exceeded')],
    ['Chinese quota', new Error('账号额度不足')],
    ['billing/balance', new Error('insufficient balance on billing account')],
    ['read-only guardrail', new Error('COORDINATOR_WRITE_DENIED: read-only guardrail')],
    ['permission denied', new Error('permission denied for requested mode')],
    ['unknown generic error (fail-closed)', new Error('some unexpected business error')],
  ])('vetoes deterministic or unknown error (fail-closed): %s', (_label, err) => {
    expect(isRecoverableRuntimeConfigLifecycleError(err)).toBe(false);
  });
});
