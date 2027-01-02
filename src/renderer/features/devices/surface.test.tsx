// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Surface } from './DevicesPage';
import { Client } from './deviceLinkClient';
import type { Result } from './contract';
import sas from './fixtures/factor-sas.json';
import zh from '@/i18n/locales/zh-CN/app.json';
import en from '@/i18n/locales/en-US/app.json';
import { errorCopy } from './errorCopy';

afterEach(cleanup);
const id = crypto.randomUUID();
const matrix = {
  S0: '- loc acct switched',
  S1: 'code confirm expired used mismatch revoked',
  S3: '- relay offline reconnect',
  S4: '- excl on gen space fail revoked allout stopped',
  S5: '- doc img limit unsup cloud offline revoked',
  S6: '- checking export conflict changed exe',
};
function setup(scene: Result['scene'], neg: string) {
  const client = new Client();
  const frame: Result = {
    account_generation: 7,
    request_id: null,
    seq: 1,
    code: 'OK',
    scene,
    neg,
    detail:
      scene === 'S4'
        ? { kind: 'share', id, counts: {}, ver: 1 }
        : scene === 'S5'
          ? {
              kind: 'tree',
              items: [{ id, name: 'private.md', size: 123, kind: 'file' }],
              next: null,
            }
          : null,
    data: {
      stateEpoch: 0,
      previews: [],
      transfers: [],
      devices:
        scene === 'S0'
          ? []
          : [
              {
                deviceId: id,
                trustStatus: 'paired',
                name: 'Desktop',
                platform: 'Windows',
                pairCount: 1,
                lastSeenMs: null,
                online: neg !== 'offline',
                shares: [
                  {
                    shareId: id,
                    ver: 1,
                    status: 'live',
                    fileCount: 1,
                    totalBytes: 32,
                    name: 'Shared',
                    rootLabel: null,
                    updatedAtMs: 0,
                  },
                ],
              },
            ],
      items: [
        {
          id,
          name: neg === 'exe' ? 'tool.exe' : 'a.md',
          size: 1,
          state: neg === 'checking' ? 'checking' : 'ready',
          exportId: id,
        },
      ],
      quota: {
        limitBytes: 100,
        usedBytes: 10,
        heldBytes: 2,
        actualChargedBytes: 4,
        abnormalCapSettledBytes: 6,
        abnormalHoldCount: 1,
        resetAtMs: 0,
      },
      edges: [
        {
          pairingId: id,
          peerDeviceId: id,
          status: 'active',
          pinReady: true,
          edgeGen: 1,
        },
      ],
      pairings:
        scene === 'S1'
          ? [
              {
                pairingId: id,
                pairMode: 'add_edge',
                state: 'compare',
                oldConfirmed: false,
                candidateConfirmed: false,
                expiresAtMs: Date.now() + 60000,
                sasConfirmed: false,
                sasHex: neg === 'confirm' ? sas[0].input.sasHex! : null,
                code: '123456',
              },
            ]
          : [],
    },
  };
  client.current = frame;
  const send = vi.spyOn(client, 'send').mockResolvedValue(frame);
  const revoke = vi.spyOn(client, 'revokeEdge').mockResolvedValue(frame);
  const { container, rerender } = render(<Surface client={client} frame={frame} />);
  const button = (name: string) =>
    container.querySelector<HTMLButtonElement>('[data-action="' + name + '"]');
  return { client, container, button, send, revoke, rerender, frame };
}
for (const [key, values] of Object.entries(matrix))
  for (const state of values.split(' '))
    it(key + ' ' + state, () => {
      const { container, button } = setup(key as Result['scene'], state === '-' ? '' : state);
      expect(container.querySelector('[data-scene="' + key + '"]')).toBeTruthy();
      expect(container.textContent).not.toMatch(
        /发送|交办|常开机|指定智能体|手机|自动接收|同一网络|自有网络|即将推出|节点|中继服务器|隧道|P2P|VPN|DPoP|证书|Device ID|快照|句柄|AgentNet|Tailscale|\p{Extended_Pictographic}/u,
      );
      for (const el of container.querySelectorAll('[role=status]'))
        expect(el.textContent!.length).toBeLessThanOrEqual(18);
      for (const el of container.querySelectorAll('main,aside,dialog'))
        expect(el.querySelectorAll('.pri').length).toBeLessThanOrEqual(1);
      if (key === 'S3' && state === 'offline') expect(button('open')).toBeDisabled();
      if (key === 'S4' && state === 'allout') expect(button('publish')).toBeDisabled();
      if (key === 'S5' && state === 'revoked')
        expect(container).not.toHaveTextContent('private.md');
      if (key === 'S6' && ['checking', 'exe', 'changed'].includes(state))
        expect(button('show')).toBeNull();
      if (key === 'S6' && state === 'checking') expect(button('export')).toBeDisabled();
    });
it('requires explicit match for the frozen pair', async () => {
  const { container, button, send } = setup('S1', 'confirm');
  expect(container.querySelectorAll('[data-bit]')).toHaveLength(128);
  expect(container.querySelectorAll('.gray span')).toHaveLength(9);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button('match')!);
  await waitFor(() => expect(send).toHaveBeenCalledWith({ op: 'decide', match: true, pair: id }));
});
for (const op of ['init', 'reset'])
  it(op + ' uses native verification only after confirmation', async () => {
    const { container, button, send } = setup('S0', '');
    fireEvent.click(button(op === 'init' ? 'add' : 'reset')!);
    expect(send).not.toHaveBeenCalled();
    expect(container.querySelector('dialog')).toBeTruthy();
    expect(container.querySelector('input')).toBeNull();
    fireEvent.click(button('confirm')!);
    await waitFor(() => expect(send).toHaveBeenCalledWith({ op }));
  });
it('distinguishes quota and shows offline pending sync after confirmation', async () => {
  const { container, button, revoke } = setup('S3', 'offline');
  for (const label of ['实际计费', '异常中断按上限结算', '暂保留'])
    expect(container).toHaveTextContent(label);
  fireEvent.click(button('unbind')!);
  expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(button('confirm')!);
  await waitFor(() => expect(container).toHaveTextContent('本地待同步'));
});
it('provides both languages for all error states', () => {
  for (const key of Object.values(errorCopy)) {
    expect(zh.devices[key]).toBeTruthy();
    expect(en.devices[key]).toBeTruthy();
  }
});
it('never escalates a disappeared pairing to whole device revocation', () => {
  const { button, client, frame, rerender, revoke } = setup('S3', 'offline');
  const remove = vi.spyOn(client, 'revokeDevice');
  fireEvent.click(button('unbind')!);
  rerender(<Surface client={client} frame={{ ...frame, data: { ...frame.data, edges: [] } }} />);
  if (button('confirm')) fireEvent.click(button('confirm')!);
  expect(remove).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
});

it('shows an invalid pairing code in the dialog and accepts a corrected code', async () => {
  const { container, client, frame, rerender, send } = setup('S1', 'code');
  const rejected: Result = { ...frame, code: 'CODE_INVALID', data: { ...frame.data, pairings: [] } };
  rerender(<Surface client={client} frame={rejected} />);
  const dialog = container.querySelector('dialog')!;
  expect(dialog.querySelector('[role="status"]')).toHaveTextContent('请重新输入配对码');
  const submit = dialog.querySelector('[data-action="confirm"]')!;
  expect(submit).toBeDisabled();
  fireEvent.change(dialog.querySelector('input')!, { target: { value: '654321' } });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  await waitFor(() => expect(send).toHaveBeenCalledWith({ op: 'claim', code: '654321' }));
});
