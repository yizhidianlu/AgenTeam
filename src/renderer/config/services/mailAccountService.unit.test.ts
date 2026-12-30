import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { addMailAccount, MAIL_PROVIDERS, authorizeMailTask, prepareMailTaskAuthorization } from './mailAccountService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('adds a corporate mailbox using the fixed WeCom preset', async () => {
  expect(MAIL_PROVIDERS).toEqual(['gmail', 'netease163', 'qq', 'wecom_exmail']);
  await addMailAccount('work', 'wecom_exmail', 'alice@corp.example.org', 'client-password');
  expect(invoke).toHaveBeenCalledWith('cmd_mail_add_account', {
    name: 'work', provider: 'wecom_exmail', address: 'alice@corp.example.org', password: 'client-password',
  });
});

describe('desktop mail consent IPC', () => {
  it('forwards the challenge and requires an explicit attachment opt-in', async () => {
    await prepareMailTaskAuthorization('scheduled');
    expect(invoke).toHaveBeenCalledWith('cmd_mail_prepare_task_authorization', { taskId: 'scheduled' });
    await authorizeMailTask('scheduled', 'issued');
    expect(invoke).toHaveBeenCalledWith('cmd_mail_authorize_task', {
      taskId: 'scheduled', confirmationNonce: 'issued', allowSafeAttachments: false,
    });
    await authorizeMailTask('scheduled', 'new', true);
    expect(invoke).toHaveBeenLastCalledWith('cmd_mail_authorize_task', {
      taskId: 'scheduled', confirmationNonce: 'new', allowSafeAttachments: true,
    });
  });
});
