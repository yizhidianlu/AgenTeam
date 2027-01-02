import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, pixels } from './deviceLinkClient';
import { result, type Call, type Result, type ImageChunk, type Preview } from './contract';
import view from './fixtures/ipc-view.json';
import images from './fixtures/ipc-preview-export.json';
import pairs from './fixtures/identity-pair.json';
import { errorCopy } from './errorCopy';

const id = (n: number) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const empty = result.parse({
  ...view[0].expected.output,
  scene: 'S0',
  neg: '',
  request_id: null,
  seq: 1,
  code: 'OK',
  detail: null,
});
const edge = {
  pairingId: id(1),
  peerDeviceId: id(2),
  status: 'active' as const,
  pinReady: true,
  edgeGen: 1,
};
const quota = {
  limitBytes: 99,
  usedBytes: 0,
  heldBytes: 1,
  actualChargedBytes: 0,
  abnormalCapSettledBytes: 0,
  abnormalHoldCount: 0,
  resetAtMs: 1,
};
const frame = (call: Call, patch: Partial<Result> = {}) => ({
  ...empty,
  request_id: call.request_id,
  ...patch,
});
afterEach(() => vi.useRealTimers());
it('rejects extra fields, missing edges, malformed generations and unknown errors', () => {
  for (const patch of [
    { data: { ...empty.data, edges: undefined } },
    { data: { ...empty.data, invalid: true } },
    { account_generation: 0 },
    { account_generation: id(1) },
    { code: 'secret' },
  ])
    expect(result.safeParse({ ...empty, ...patch }).success).toBe(false);
});
it('stale rebinds without repeating changes and blocks null quota', async () => {
  const calls: Call[] = [];
  const c = new Client(async (_, { call }) => {
    calls.push(call);
    return calls.length === 2
      ? view[1].expected.code
      : frame(call, { account_generation: calls.length === 1 ? 7 : 8 });
  });
  await c.start();
  await c.send({
    op: 'preview_open_image',
    deviceId: id(1),
    shareId: id(2),
    relPath: 'x.png',
  });
  await c.send({ op: 'init' });
  expect(calls.map((x) => x.action.op)).toEqual(['state', 'init', 'state']);
  expect(calls.map((x) => x.account_generation)).toEqual([null, 7, null]);
  expect(c.current?.account_generation).toBe(view[1].initial.generation);
  c.event({ ...empty, seq: 2 });
  expect(c.current?.account_generation).toBe(8);
});
for (const test of view.slice(2))
  it(test.id + ' sends only scoped fields', async () => {
    const calls: Call[] = [];
    const rows = [edge, { ...edge, pairingId: id(3), peerDeviceId: id(4) }];
    const c = new Client(async (_, { call }) => {
      calls.push(call);
      const a = call.action;
      const edges =
        a.op === 'revokeDevice'
          ? []
          : a.op === 'revokeEdge'
            ? rows.filter((e) => e.pairingId !== a.pairingId)
            : rows;
      return frame(call, { data: { ...empty.data, edges } });
    });
    await c.start();
    const accountGeneration = test.input.accountGeneration!;
    const which = test.id === 'revokeDevice';
    if (which) await c.revokeDevice({ accountGeneration, deviceId: id(2) });
    else await c.revokeEdge({ accountGeneration, pairingId: id(1), edgeGen: 1 });
    expect(calls[1].action).toEqual(
      which
        ? { op: 'revokeDevice', deviceId: id(2) }
        : { op: 'revokeEdge', pairingId: id(1), edgeGen: 1 },
    );
    expect(calls[1].account_generation).toBe(7);
    expect(c.current?.data.edges.map((e) => (e.pairingId === id(3) ? 'AC' : 'AB'))).toEqual(
      test.expected.final.circleEdges,
    );
  });
for (const test of pairs)
  it('identity ' + test.id + ' projects authoritative edge generation', async () => {
    const c = new Client(async (_, { call }) =>
      frame(call, {
        code: call.action.op === 'state' ? 'OK' : (test.expected.code as Result['code']),
        data: {
          ...empty.data,
          edges: [{ ...edge, edgeGen: test.expected.final.BC_gen }],
        },
      }),
    );
    await c.start();
    await c.send({ op: 'offer', pairMode: 'add_edge' });
    expect(c.current?.data.edges[0].edgeGen).toBe(test.expected.final.BC_gen);
    if (test.expected.status === 409) expect(errorCopy[c.current!.code as 'STALE']).toBe('retry');
    else expect(c.current?.code).toBe('OK');
  });
const open = {
  op: 'preview_open_image' as const,
  deviceId: id(2),
  shareId: id(3),
  relPath: 'a.png',
};
describe('one-time image lease', () => {
  const base = images[1].expected.output.chunks![0];
  for (const patch of [
    { index: 1 },
    { last: false },
    { rgba: [-1] },
    { rgba: [0, 0, 0, 256] },
    { rgba: [0, 0, 0, 0.1] },
    { rgba: Array(65537).fill(0) },
    { previewId: 'Q' },
  ])
    it('rejects ' + Object.keys(patch)[0], () =>
      expect(() => pixels(1, 1, 'P', [{ ...base, ...patch }])).toThrow(),
    );
  for (const test of images.slice(1))
    it(test.id, async () => {
      vi.useFakeTimers();
      const calls: Call[] = [];
      const preview: Preview = {
        deviceId: id(2),
        shareId: id(3),
        previewId: id(4),
        transferId: id(5),
        shareVer: 1,
        kind: 'image',
        relPath: 'a.png',
        leaseExpiresAtMs: Date.now() + 30000,
      };
      const payload = images[0].expected.output.payload!;
      const channel = { onmessage: (_chunk: ImageChunk) => {} };
      const claim = vi.fn(async (args: { token: string }) => {
        expect(args.token).toEqual(payload.oneTimeClaimToken);
        if (test.expected.code !== 'OK') throw test.expected.code;
        channel.onmessage({ ...base, previewId: id(4) });
      });
      const c = new Client(
        async (_, { call }) => {
          calls.push(call);
          const data = { ...empty.data, quota, previews: [preview] };
          if (call.action.op === 'preview_open_image')
            return frame(call, {
              data,
              scene: 'S5',
              detail: {
                kind: 'opened',
                value: { ...preview, kind: 'image', payload },
              },
            });
          if (call.action.op === 'preview_heartbeat')
            return frame(call, { data, code: 'LEASE_EXPIRED' });
          return frame(call, {
            data,
            account_generation: calls.length > 2 ? 8 : 7,
          });
        },
        claim,
        () => channel,
      );
      await c.start();
      await c.send(open);
      expect(claim).toHaveBeenCalledTimes(1);
      if (test.id === 'claim') {
        const bytes = c.image!;
        expect([...bytes]).toEqual(base.rgba);
        expect(JSON.stringify(c.current)).not.toContain(payload.oneTimeClaimToken);
        await vi.advanceTimersByTimeAsync(10000);
        expect(calls.map((x) => x.action.op)).toContain('preview_heartbeat');
        expect(calls.at(-1)?.action).toEqual({
          op: 'preview_close',
          previewId: id(4),
        });
        expect([...bytes]).toEqual([0, 0, 0, 0]);
      } else if (test.id === 'repeat') expect(c.current?.code).toBe('NOT_FOUND');
      else expect(c.current?.account_generation).toBe(8);
      expect(c.image).toBeUndefined();
      c.stop();
    });
});
it('gap clears immediately and coalesces until the snapshot', async () => {
  vi.useFakeTimers();
  let pulls = 0;
  const client = new Client(async (_, { call }) => frame(call, { seq: ++pulls === 1 ? 1 : 5 }));
  await client.start();
  client.event({ ...empty, seq: 4 });
  expect(client.current).toBeNull();
  await vi.advanceTimersByTimeAsync(499);
  client.event({ ...empty, seq: 5 });
  expect(pulls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(client.current?.seq).toBe(5);
  expect(pulls).toBe(2);
});
it('account switch drops outstanding action, AUTH clears and invokes login', async () => {
  const login = vi.fn();
  let generation = 7;
  const c = new Client(
    async (_, { call }) => frame(call, { account_generation: generation }),
    undefined,
    undefined,
    login,
  );
  await c.start();
  const late = c.send({ op: 'pickShare' });
  generation = 8;
  c.event({
    ...empty,
    account_generation: 8,
    code: 'ACCOUNT_CHANGED',
    neg: 'account_switched',
  });
  expect(c.current).toBeNull();
  await late;
  expect(c.current?.account_generation).toBe(8);
  c.event({ ...empty, account_generation: 8, seq: 2, code: 'AUTH' });
  expect(c.current).toBeNull();
  expect(login).toHaveBeenCalledOnce();
});

for (const switched of [true, false])
  it('handles a state event during image claim, account switched: ' + switched, async () => {
    const preview: Preview = {
      deviceId: id(2),
      shareId: id(3),
      previewId: id(4),
      transferId: id(5),
      shareVer: 1,
      kind: 'image',
      relPath: 'a.png',
      leaseExpiresAtMs: Date.now() + 30000,
    };
    const payload = images[0].expected.output.payload!;
    const channel = { onmessage: (_chunk: ImageChunk) => {} };
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const c = new Client(
      async (_, { call }) => {
        const data = { ...empty.data, quota, previews: [preview] };
        return call.action.op === 'state'
          ? frame(call, { data })
          : frame(call, {
              data,
              scene: 'S5',
              detail: { kind: 'opened', value: { ...preview, kind: 'image', payload } },
            });
      },
      async () => {
        entered.resolve();
        await pending.promise;
      },
      () => channel,
    );
    await c.start();
    const operation = c.send(open);
    await entered.promise;
    if (switched) c.accountChanged(false);
    else
      c.event(
        result.parse({
          ...empty,
          seq: 2,
          data: { ...empty.data, quota, previews: [preview], stateEpoch: 9 },
        }),
      );
    channel.onmessage({ ...images[1].expected.output.chunks![0], previewId: id(4) });
    pending.resolve();
    await operation;
    if (!switched) {
      expect(c.current).toMatchObject({
        scene: 'S5',
        seq: 2,
        data: { stateEpoch: 9 },
        detail: { kind: 'opened' },
      });
      expect(c.image?.[3]).toBe(255);
      c.stop();
    }
    expect(c.current).toBeNull();
    expect(c.image).toBeUndefined();
  });
it('ignores old snapshots and progress does not replay state', async () => {
  const invoke = vi.fn(async (_: string, { call }: { call: Call }) => frame(call));
  const c = new Client(invoke);
  await c.start();
  for (let i = 0; i < 48; i++)
    c.event({ ...empty, detail: { kind: 'job', id: id(3), done: i, total: 48 } });
  c.event({ account_generation: 6, private: 'old' });
  expect(c.current?.account_generation).toBe(7);
  expect(invoke).toHaveBeenCalledTimes(1);
});

for (const code of [
  'REVOKED',
  'OFFLINE',
  'AUTH',
  'NOT_FOUND',
  'STALE',
  'LEASE_EXPIRED',
  'PUBLISH_CONFLICT',
  'OK',
] as const)
  it('keeps image through ordinary snapshots until ' + code, async () => {
    const preview: Preview = {
      deviceId: id(2),
      shareId: id(3),
      previewId: id(4),
      transferId: id(5),
      shareVer: 1,
      kind: 'image',
      relPath: 'a.png',
      leaseExpiresAtMs: Date.now() + 30000,
    };
    const data = { ...empty.data, quota, previews: [preview] };
    const channel = { onmessage: (_chunk: ImageChunk) => {} };
    const c = new Client(
      async (_, { call }) =>
        result.parse(
          frame(
            call,
            call.action.op === 'state'
              ? { data }
              : {
                  data,
                  seq: 2,
                  scene: 'S5',
                  detail: {
                    kind: 'opened',
                    value: {
                      ...preview,
                      kind: 'image',
                      payload: images[0].expected.output.payload!,
                    },
                  },
                },
          ),
        ),
      async () => channel.onmessage({ ...images[1].expected.output.chunks![0], previewId: id(4) }),
      () => channel,
    );
    await c.start();
    await c.send(open);
    const bytes = c.image!;
    expect(bytes[3]).toBe(255);
    let seq = 2;
    try {
      for (const update of ['OK', 'OK', 'BUSY', 'RATE'] as const) {
        c.event(
          result.parse({
            ...empty,
            seq: ++seq,
            scene: seq === 3 ? 'S0' : 'S3',
            data: { ...data, stateEpoch: seq },
            code: update,
          }),
        );
        expect(c.current?.scene).toBe('S5');
        expect(c.current?.detail?.kind).toBe('opened');
        expect(c.current?.data.stateEpoch).toBe(seq);
        expect(c.image).toBe(bytes);
        expect(bytes[3]).toBe(255);
      }
      c.event(
        result.parse({ ...empty, seq: ++seq, code, data: code === 'OK' ? empty.data : data }),
      );
      expect(c.image).toBeUndefined();
      expect(bytes[3]).toBe(0);
      expect(c.current?.detail).toBeFalsy();
    } finally {
      c.stop();
    }
  });

it('keeps opened text while refreshing the device view and drops it on offline', async () => {
  const preview: Preview = {
    deviceId: id(2),
    shareId: id(3),
    previewId: id(4),
    transferId: id(5),
    shareVer: 1,
    kind: 'text',
    relPath: 'a.txt',
    leaseExpiresAtMs: Date.now() + 30000,
  };
  const data = { ...empty.data, quota, previews: [preview] };
  let seq = 0;
  const c = new Client(async (_, { call }) =>
    result.parse(
      frame(call, {
        data,
        seq: ++seq,
        ...(call.action.op === 'preview_open'
          ? {
              scene: 'S5',
              detail: { kind: 'opened', value: { ...preview, kind: 'text', payload: 'content' } },
            }
          : { scene: 'S3' }),
      }),
    ),
  );
  await c.start();
  await c.send({ ...open, op: 'preview_open', kind: 'text', relPath: 'a.txt' });
  await c.send({ op: 'state' });
  expect(c.current).toMatchObject({
    scene: 'S5',
    detail: { kind: 'opened', value: { payload: 'content' } },
  });
  c.event(result.parse({ ...empty, data, scene: 'S5', seq: ++seq, neg: 'offline' }));
  expect(c.current?.detail).toBeNull();
  c.stop();
});
