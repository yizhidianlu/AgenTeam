// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import DevicesPage, { Surface } from './DevicesPage';
import { Client } from './deviceLinkClient';
import { result, type Pairing, type Result } from './contract';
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
    const { container, button, send, frame, client, rerender } = setup('S0', '');
    if (op === 'reset')
      rerender(
        <Surface client={client} frame={{ ...frame, data: { ...frame.data, stateEpoch: 1 } }} />,
      );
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
  const rejected: Result = {
    ...frame,
    code: 'CODE_INVALID',
    data: { ...frame.data, pairings: [] },
  };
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

it('keeps private scope visible alongside exclusions', () => {
  const { container } = setup('S4', 'excl');
  expect(container.querySelector('dialog')).toHaveTextContent('仅我浏览');
});
for (const state of ['on', 'gen', 'fail', 'revoked', 'stopped'])
  it('renders ' + state + ' on the shared overview', () => {
    const { container } = setup('S4', state);
    expect(container.querySelector('dialog')).toBeNull();
    expect(container.querySelector('.identity')).toBeTruthy();
  });
for (const state of ['limit', 'unsup'])
  it('keeps retrieval in the file toolbar for ' + state, () => {
    const { container } = setup('S5', state);
    expect(container.querySelector('main header [data-action="fetch"]')).toBeTruthy();
  });
it('uses a semantic online indicator', () => {
  expect(setup('S3', '').container.querySelector('.identity [role=status]')).toHaveClass('success');
});
it('does not offer reset before initialization', () =>
  expect(setup('S0', '').button('reset')).toBeNull());
it('offers re-pairing after mismatch', () =>
  expect(setup('S1', 'mismatch').button('repair')).toBeEnabled());
it('presents the conflict warning in the dialog', () =>
  expect(setup('S6', 'conflict').container.querySelector('dialog .warning')).toBeTruthy());
it('offers recovery for a changed item', () =>
  expect(setup('S6', 'changed').button('broken')).toBeEnabled());

it('clears the previous page and offers login on AUTH', async () => {
  const login = vi.fn();
  const { frame } = setup('S3', '');
  const client = new Client(
    async (_, { call }) => ({ ...frame, request_id: call.request_id }),
    undefined,
    undefined,
    login,
  );
  await client.start();
  expect(client.snapshot()?.data.devices[0].name).toBe('Desktop');
  client.event({ ...frame, seq: 2, code: 'AUTH' });
  expect(client.snapshot()).toBeNull();
  const { container } = render(<DevicesPage client={client} isActive />);
  expect(container).not.toHaveTextContent('Desktop');
  expect(container).toHaveTextContent(zh.devices.login);
  fireEvent.click(container.querySelector('button')!);
  expect(login).toHaveBeenCalledTimes(2);
});
it('renders verification progress and offers a retry on expiry', () => {
  const { frame, client, container, rerender, button, send } = setup('S0', '');
  rerender(<Surface frame={{ ...frame, code: 'FACTOR_PENDING' }} client={client} />);
  expect(container.querySelector('dialog [role=status]')).toHaveTextContent(zh.devices.verifyHelp);
  rerender(<Surface frame={{ ...frame, code: 'FACTOR_EXPIRED' }} client={client} />);
  fireEvent.click(button('again')!);
  expect(send).toHaveBeenCalledWith({ op: 'init' });
});

function pairingFlow() {
  const ui = setup('S3', '');
  const show = (
    state: Pairing['state'],
    scene: Result['scene'] = 'S3',
    code: Result['code'] = 'OK',
  ) => {
    const pair = {
      pairingId: id,
      pairMode: 'add_edge',
      state,
      expiresAtMs: Date.now() + 60000,
      code: state === 'offered' ? 'ABCD-1234' : null,
      sasHex: ['compare', 'one_confirmed'].includes(state) ? sas[0].input.sasHex : null,
      sasConfirmed: state === 'one_confirmed',
      oldConfirmed: state === 'one_confirmed',
      candidateConfirmed: false,
    };
    const frame = result.parse({
      ...ui.frame,
      scene,
      code,
      data: { ...ui.frame.data, pairings: code === 'OK' ? [pair] : [] },
    });
    ui.rerender(<Surface frame={frame} client={ui.client} />);
  };
  return { ...ui, show };
}
it('follows Rust pairing views without a presentation hint', () => {
  const { show, container, button } = pairingFlow();
  show('offered', 'S0');
  expect(container.querySelector('dialog')).toHaveTextContent('ABCD-1234');
  show('claimed');
  expect(container.querySelector('dialog')).toHaveTextContent(zh.devices.wait);
  expect(container.querySelector('input')).toBeNull();
  show('compare');
  expect(container.querySelectorAll('[data-bit]')).toHaveLength(128);
  expect(container.querySelectorAll('.gray span')).toHaveLength(9);
  expect(button('match')).toBeEnabled();
  show('one_confirmed');
  expect(button('match')).toBeNull();
  expect(container).toHaveTextContent(zh.devices.wait);
  for (const state of ['active', 'already_paired'] as const) {
    show(state, 'S1');
    expect(container.querySelector('[data-scene=S3]')).toBeTruthy();
  }
});
it('accepts Rust S1 empty neg and handles rejection and expiry', () => {
  const { show, button, container } = pairingFlow();
  show('rejected', 'S1');
  expect(button('repair')).toBeEnabled();
  show('expired', 'S1');
  expect(button('regenerate')).toBeEnabled();
  for (const code of ['CODE_USED', 'CODE_EXPIRED', 'CODE_INVALID'] as const) {
    show('expired', 'S1', code);
    expect(container.querySelector('dialog')).toHaveTextContent(zh.devices[errorCopy[code]]);
    expect(
      code === 'CODE_INVALID' ? container.querySelector('input') : button('regenerate'),
    ).toBeTruthy();
  }
});
it('polls every two seconds across snapshots except hidden, pending or terminal', async () => {
  vi.useFakeTimers();
  try {
    const { show, send, button } = pairingFlow();
    const step = async (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    show('offered');
    await step(2000);
    expect(send).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await step(1000);
    show('claimed');
    await step(1000);
    expect(send).toHaveBeenCalledWith({ op: 'state' });
    show('compare');
    send.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(button('match')!);
    await step(4000);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
it('ends state polling on completion and unmount', async () => {
  vi.useFakeTimers();
  try {
    const { show, send } = pairingFlow();
    show('claimed');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    show('active');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(send).toHaveBeenCalledTimes(1);
    show('offered');
    cleanup();
    await vi.advanceTimersByTimeAsync(4000);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps polling through a pair_busy snapshot without replaying old SAS', async () => {
  vi.useFakeTimers();
  try {
    const { show, send, frame, client, rerender, container, button } = pairingFlow();
    show('compare', 'S1');
    expect(button('match')).toBeEnabled();
    rerender(
      <Surface
        client={client}
        frame={result.parse({ ...frame, scene: 'S0', data: { ...frame.data, pairings: [] } })}
      />,
    );
    expect(container.querySelector('dialog')).toHaveTextContent(zh.devices.wait);
    expect(button('match')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(send).toHaveBeenCalledWith({ op: 'state' });
    show('active', 'S3');
    expect(container.querySelector('dialog')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
it('prioritizes the completed local pair over unrelated pending SSE rows', () => {
  const { frame, client, rerender, container } = setup('S1', 'confirm');
  const pair = frame.data.pairings[0];
  rerender(
    <Surface
      client={client}
      frame={result.parse({
        ...frame,
        scene: 'S3',
        neg: '',
        data: {
          ...frame.data,
          pairings: [
            { ...pair, pairingId: crypto.randomUUID(), state: 'claimed', sasHex: null, code: null },
            {
              ...pair,
              state: 'active',
              sasHex: null,
              code: null,
              oldConfirmed: true,
              candidateConfirmed: true,
              sasConfirmed: true,
            },
          ],
        },
      })}
    />,
  );
  expect(container.querySelector('[data-scene=S3]')).toBeTruthy();
});
