// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, cleanup, renderHook, waitFor } from '@testing-library/react';
import sas from './fixtures/factor-sas.json';
import boot from './fixtures/ipc-view.json';
import events from './fixtures/state-sse.json';
import images from './fixtures/ipc-preview-export.json';
import pairs from './fixtures/identity-pair.json';
import * as browser from '@/utils/browserMock';
import * as eventsApi from '@/utils/tauriListen';
import { devices, useOnlineDevices } from './useDevices';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

for (const label of [undefined, 'companion', 'main']) {
  it(`only starts device subscriptions in the main runtime (${label ?? 'missing'})`, async () => {
    vi.spyOn(browser, 'isTauriEnvironment').mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', label ? { metadata: { currentWindow: { label } } } : undefined);
    const listen = vi.spyOn(eventsApi, 'listenWithCleanup').mockResolvedValue({
      isRegistered: () => true,
      unlisten: vi.fn(),
    });
    const start = vi.spyOn(devices, 'start').mockResolvedValue(undefined);
    const hook = renderHook(useOnlineDevices);
    if (label === 'main') {
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(listen.mock.calls.map(([name]) => name)).toEqual([
        'device-link://change',
        'hub-account:changed',
      ]);
      hook.unmount();
      expect(listen.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
    } else {
      expect(listen).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }
  });
}
for (const t of sas.slice(0, 2))
  it(t.id, async () => {
    const { pattern } = await import('./sas');
    if (t.id === 'grid') expect(pattern(t.input.sasHex!)).toEqual(t.expected.output);
    else expect(() => pattern(t.input.sasHex!)).toThrow('BAD_INPUT');
  });
for (const t of events)
  it(t.id, async () => {
    const { Gate } = await import('./sseGate');
    const gate = new Gate(8);
    let gets = 0;
    for (let i = 0; i < (t.input.lease_updates ?? 0); i++) gate.event(8, i);
    for (const [ms, seq] of t.input.events ?? []) gate.event(seq, ms);
    for (const ms of t.input.gap_ms ?? (t.input.events ? [0] : [])) {
      if (!t.input.events) gate.event(gate.seq + 2, ms);
      expect(gate.clear).toBe(true);
      expect(gate.take(ms + 499)).toBe(false);
      for (let i = 0; i < t.initial.pages; i++) if (gate.take(ms + 500)) gets++;
      if (!gate.blocked) gate.finish(t.input.snapshot_seq ?? gate.seq + 2);
    }
    expect(gets).toBe(t.expected.output.state_gets);
    expect(gate.blocked).toBe(!!t.expected.final.blocked);
    if (t.expected.final.seq) expect(gate.seq).toBe(t.expected.final.seq);
  });
const data = boot[0].expected.output.data!;
it('ipc-view boot', async () => {
  const { Client } = await import('./deviceLinkClient');
  const client = new Client(async (_, args) => ({
    scene: 'S0',
    neg: '',
    seq: 0,
    code: 'OK',
    data,
    detail: null,
    account_generation: 7,
    request_id: args.call?.request_id,
  }));
  await client.start();
  expect(client.current?.data).toEqual(data);
});
it('ipc-preview-export', async () => {
  const { pixels } = await import('./deviceLinkClient');
  expect([...pixels(1, 1, 'P', images[1].expected.output.chunks!)]).toEqual([0, 0, 0, 255]);
});
it('identity-pair stale', async () => {
  const { errorCopy } = await import('./errorCopy');
  expect(errorCopy[pairs[3].expected.code as 'STALE']).toBe('retry');
});
for (const [scene, neg] of [
  ['S0', ''],
  ['S1', 'code'],
  ['S3', 'offline'],
  ['S4', 'allout'],
  ['S5', 'revoked'],
  ['S6', 'checking'],
])
  it(scene + ' ' + neg, async () => {
    const { Surface } = await import('./DevicesPage');
    const { container } = render(
      <Surface
        client={{ send: vi.fn() } as never}
        frame={{ scene, neg, data, code: 'OK' } as never}
      />,
    );
    expect(container.querySelector('[data-scene="' + scene + '"]')).toBeTruthy();
    expect(container.querySelector('[data-unsafe]')).toBeNull();
  });

for(const label of ['browser','companion','missing'])it('blocks IPC retries in '+label,async()=>{
 vi.spyOn(browser,'isTauriEnvironment').mockReturnValue(label!=='browser')
 const invoke=vi.fn().mockResolvedValue(null)
 vi.stubGlobal('__TAURI_INTERNALS__',{invoke,metadata:label==='missing'?undefined:{currentWindow:{label:label==='browser'?'main':label}}})
 const {default:Page}=await import('./DevicesPage')
 await devices.start()
 devices.retry()
 const retry=vi.spyOn(devices,'retry')
 const {container}=render(<Page isActive/>)
 fireEvent.click(container.querySelector('button')!)
 expect(invoke).not.toHaveBeenCalled()
 expect(retry).not.toHaveBeenCalled()
})
