import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriEnvironment } from '@/utils/browserMock';
import { Channel, invoke } from '@tauri-apps/api/core';
import {
  result,
  type Action,
  type Call,
  type Result,
  type ImageChunk,
  type Opened,
} from './contract';
import { Gate } from './sseGate';

export function isDeviceWindow() {
  try {
    return isTauriEnvironment() && getCurrentWindow().label === 'main';
  } catch {
    return false;
  }
}
class Stream {
  private offset = 0;
  private index = 0;
  private bytes: Uint8ClampedArray;
  constructor(
    width: number,
    height: number,
    private id: string,
  ) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > 4096 ||
      height > 4096 ||
      width * height > 4194304
    )
      throw Error('PREVIEW_LIMIT');
    this.bytes = new Uint8ClampedArray(width * height * 4);
  }
  destroy() {
    this.bytes.fill(0);
    this.index = -1;
  }
  push(chunk: ImageChunk) {
    const { rgba, index, last, previewId } = chunk;
    if (
      this.index < 0 ||
      previewId !== this.id ||
      index !== this.index ||
      !Array.isArray(rgba) ||
      !rgba.length ||
      rgba.length > 65536 ||
      rgba.some((x) => !Number.isInteger(x) || x < 0 || x > 255) ||
      this.offset + rgba.length > this.bytes.length ||
      last !== (this.offset + rgba.length === this.bytes.length)
    ) {
      this.destroy();
      throw Error('BROKEN');
    }
    this.bytes.set(rgba, this.offset);
    this.offset += rgba.length;
    this.index++;
  }
  complete() {
    if (this.index < 1 || this.offset !== this.bytes.length) {
      this.destroy();
      throw Error('BROKEN');
    }
    return this.bytes;
  }
}
export function pixels(w: number, h: number, id: string, chunks: ImageChunk[]) {
  const stream = new Stream(w, h, id);
  chunks.forEach((c) => stream.push(c));
  return stream.complete();
}
type Transport = (cmd: string, args: { call: Call }) => Promise<unknown>;
type Claim = (args: {
  accountGeneration: number;
  previewId: string;
  token: string;
  channel: Pick<Channel<ImageChunk>, 'onmessage'>;
}) => Promise<void>;
export class Client {
  current: Result | null = null;
  private gate = new Gate();
  private generation = 0;
  private revision = 0;
  private pending = new Set<string>();
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private stream?: Stream;
  private lease?: ReturnType<typeof setTimeout>;
  private beat?: ReturnType<typeof setInterval>;
  private previewRevision = 0;
  private lastProgress = -Infinity;
  private active?: string;
  image?: Uint8ClampedArray;
  constructor(
    private transport: Transport = invoke,
    private claim: Claim = (args) =>
      isDeviceWindow() ? invoke('preview_claim_image', args) : Promise.reject('NOT_FOUND'),
    private channel = (): Pick<Channel<ImageChunk>, 'onmessage'> => new Channel<ImageChunk>(),
    private login = () => {},
  ) {}
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private needsLogin = false;
  pageSnapshot = () => (this.needsLogin ? ('login' as const) : this.current);
  requestLogin = () => this.login();
  snapshot = () => this.current;
  private emit(frame: Result | null) {
    this.current = frame;
    this.listeners.forEach((fn) => fn());
  }
  private wipe() {
    this.previewRevision++;
    this.stream?.destroy();
    this.stream = undefined;
    this.image = undefined;
    this.active = undefined;
    clearTimeout(this.lease);
    clearInterval(this.beat);
  }
  stop(needsLogin = false) {
    this.needsLogin = needsLogin;
    this.revision++;
    this.pending.clear();
    this.wipe();
    clearTimeout(this.timer);
    this.gate = new Gate();
    this.emit(null);
  }
  private available() {
    return this.transport !== invoke || isDeviceWindow();
  }
  retry() {
    if (!this.available()) return;
    if (!this.gate.clear) void this.start();
  }
  async start() {
    if (!this.available()) return;
    this.stop();
    await this.request({ op: 'state' }, true);
  }
  accountChanged(signedIn: boolean) {
    if (signedIn) void this.start();
    else this.stop();
  }
  private stale() {
    this.generation++;
    void this.start();
  }
  private recover() {
    this.wipe();
    this.emit(null);
    this.pending.clear();
    this.revision++;
    clearTimeout(this.timer);
    const gate = this.gate;
    const pull = async () => {
      if (this.gate !== gate || !gate.clear) return;
      if (gate.take(Date.now())) await this.request({ op: 'state' }, false, true);
      if (this.gate === gate && gate.clear) {
        gate.retry(Date.now());
        this.timer = setTimeout(pull, Math.max(0, gate.next - Date.now()));
      }
    };
    this.timer = setTimeout(pull, Math.max(0, gate.next - Date.now()));
  }
  event = (raw: unknown) => {
    if (
      raw &&
      typeof raw === 'object' &&
      'account_generation' in raw &&
      typeof raw.account_generation === 'number' &&
      raw.account_generation < this.generation
    )
      return;
    const parsed = result.safeParse(raw);
    if (!parsed.success) {
      this.stop();
      return;
    }
    const f = parsed.data;
    if (
      f.code === 'ACCOUNT_CHANGED' &&
      f.neg === 'account_switched' &&
      f.request_id === null &&
      f.account_generation > this.generation
    ) {
      this.generation = f.account_generation;
      void this.start();
      return;
    }
    if (
      f.account_generation !== this.generation ||
      (f.request_id !== null && !this.pending.has(f.request_id)) ||
      f.seq < this.gate.seq
    )
      return;
    if (f.code === 'AUTH') {
      this.stop(true);
      this.login();
      return;
    }
    if (f.code === 'ACCOUNT_GEN_STALE') {
      this.stale();
      return;
    }
    if (this.gate.clear) {
      this.gate.event(f.seq, Date.now());
      return;
    }
    if (!this.current || f.detail?.kind === 'opened') return;
    if (f.detail?.kind === 'job' && f.seq === this.gate.seq) {
      if (performance.now() - this.lastProgress >= 250) {
        this.lastProgress = performance.now();
        this.emit({ ...this.current, data: { ...this.current.data, transfers: f.data.transfers } });
      }
      return;
    }
    if (!this.gate.event(f.seq, Date.now())) {
      if (this.gate.clear) this.recover();
      return;
    }
    this.accept(f);
  };
  private accept(f: Result) {
    if (f.code !== 'OK' && f.detail?.kind === 'opened') f = { ...f, detail: null };

    const invalid =
      ['OFFLINE', 'REVOKED', 'PUBLISH_CONFLICT', 'LEASE_EXPIRED', 'NOT_FOUND', 'STALE'].includes(
        f.code,
      ) || ['offline', 'revoked'].includes(f.neg);
    if (invalid || (this.active && !f.data.previews.some((p) => p.previewId === this.active))) {
      this.wipe();
      f = { ...f, detail: null };
    } else if (f.code === 'CANCELLED') return;
    else if (
      this.active &&
      this.current?.detail?.kind === 'opened' &&
      !f.detail &&
      (['S0', 'S3', 'S5'].includes(f.scene) || f.code !== 'OK')
    ) {
      f = { ...f, scene: 'S5', neg: this.current.neg, detail: this.current.detail };
    }
    if (f.code === 'UNKNOWN' || f.code === 'UNSUPPORTED_TIER') {
      this.stop();
      return;
    }
    this.emit(f);
  }
  send(action: Action) {
    if (!this.current || this.gate.clear) return Promise.resolve(undefined);
    if (
      action.op === 'openLocal' &&
      !this.current.data.items.some(
        (x) =>
          x.exportId === action.exportId &&
          x.state === 'ready' &&
          /\.(txt|md|png|jpe?g|webp)$/i.test(x.name),
      )
    )
      return Promise.resolve(undefined);
    if (
      action.op === 'decide' &&
      !this.current.data.pairings.some(
        (p) =>
          p.pairingId === action.pair &&
          p.sasHex &&
          !p.sasConfirmed &&
          p.expiresAtMs > Date.now() &&
          ['compare', 'one_confirmed'].includes(p.state),
      )
    )
      return Promise.resolve(undefined);
    if (action.op === 'preview_open' || action.op === 'preview_open_image') this.close();
    if (['fetch', 'preview_open', 'preview_open_image', 'list'].includes(action.op)) {
      const q = this.current.data.quota;
      if (!q || q.usedBytes + q.heldBytes >= q.limitBytes) return Promise.resolve(undefined);
    }
    return this.request(action);
  }
  revokeEdge({
    accountGeneration,
    pairingId,
    edgeGen,
  }: {
    accountGeneration: number;
    pairingId: string;
    edgeGen: number;
  }) {
    if (
      accountGeneration === this.generation &&
      this.current?.data.edges.some(
        (e) =>
          e.pairingId === pairingId && e.edgeGen === edgeGen && e.pinReady && e.status === 'active',
      )
    )
      return this.send({ op: 'revokeEdge', pairingId, edgeGen });
  }
  revokeDevice({ accountGeneration, deviceId }: { accountGeneration: number; deviceId: string }) {
    if (accountGeneration === this.generation) return this.send({ op: 'revokeDevice', deviceId });
  }
  close() {
    const id = this.active;
    this.wipe();
    if (id && this.current) {
      this.emit({ ...this.current, detail: null, neg: '' });
      void this.send({ op: 'preview_close', previewId: id });
    }
  }
  private renew(id: string, expires: number) {
    clearTimeout(this.lease);
    this.lease = setTimeout(
      () => {
        this.close();
        if (this.current) this.emit({ ...this.current, code: 'LEASE_EXPIRED', detail: null });
      },
      Math.max(0, expires - Date.now()),
    );
  }
  private async open(value: Opened) {
    const { previewId } = value;
    this.wipe();
    this.active = previewId;
    this.renew(previewId, value.leaseExpiresAtMs);
    this.beat = setInterval(() => void this.send({ op: 'preview_heartbeat', previewId }), 10000);
    if (value.kind === 'image') {
      const { width, height, oneTimeClaimToken } = value.payload;
      value.payload.oneTimeClaimToken = '';
      const stream = (this.stream = new Stream(width, height, previewId));
      const channel = this.channel();
      channel.onmessage = (chunk) => {
        if (stream !== this.stream) return;
        try {
          stream.push(chunk);
        } catch {
          this.close();
        }
      };
      try {
        await this.claim({
          accountGeneration: this.generation,
          previewId,
          token: oneTimeClaimToken,
          channel,
        });
        if (stream === this.stream) this.image = stream.complete();
      } finally {
        channel.onmessage = () => {};
      }
    }
    return this.active === previewId;
  }
  private async request(
    action: Action,
    boot = false,
    recovery = false,
  ): Promise<Result | undefined> {
    if (!this.available()) return;
    const version = this.revision;
    const previewRevision = this.previewRevision;
    const request_id = crypto.randomUUID();
    this.pending.add(request_id);
    try {
      const raw = await this.transport('device_link_call', {
        call: {
          request_id,
          account_generation: boot ? null : this.generation,
          action,
        },
      });
      if (version !== this.revision) return;
      if (raw === 'ACCOUNT_GEN_STALE') {
        if (!boot) this.stale();
        return;
      }
      if (raw === 'AUTH') {
        this.stop(true);
        this.login();
        return;
      }
      const f = result.parse(raw);
      if (f.request_id !== request_id || f.account_generation < this.generation) return;
      if (f.code === 'ACCOUNT_GEN_STALE' || f.code === 'ACCOUNT_CHANGED') {
        if (!boot) this.stale();
        return;
      }
      if (f.code === 'AUTH') {
        this.stop(true);
        this.login();
        return;
      }
      if (!boot && f.account_generation !== this.generation) return;
      if (boot || recovery) {
        if (f.code !== 'OK' || !this.gate.finish(f.seq)) return;
        this.generation = f.account_generation;
      } else if (f.seq < this.gate.seq) return;
      else if (f.seq > this.gate.seq && !this.gate.event(f.seq, Date.now())) {
        this.recover();
        return;
      }
      if (action.op === 'preview_close') return;
      if (action.op === 'preview_heartbeat') {
        if (this.active !== action.previewId) return;
        if (f.code === 'OK' && f.detail?.kind === 'renewed' && f.detail.previewId === this.active)
          this.renew(this.active, f.detail.leaseExpiresAtMs);
        else if (['BUSY', 'RATE'].includes(f.code)) this.accept(f);
        else {
          this.close();
          if (this.current)
            this.emit({
              ...this.current,
              code: f.code === 'OK' ? 'LEASE_EXPIRED' : f.code,
              detail: null,
            });
        }
        return;
      }
      if (f.detail?.kind === 'opened') {
        if (previewRevision !== this.previewRevision) {
          void this.send({
            op: 'preview_close',
            previewId: f.detail.value.previewId,
          });
          return;
        }
        if (f.detail.value.kind !== (action.op === 'preview_open_image' ? 'image' : 'text')) return;
        if (
          f.code !== 'OK' ||
          !('relPath' in action) ||
          f.detail.value.relPath !== action.relPath ||
          f.detail.value.deviceId !== action.deviceId ||
          f.detail.value.shareId !== action.shareId ||
          f.detail.value.leaseExpiresAtMs <= Date.now()
        )
          return;
        if (!(await this.open(f.detail.value)) || version !== this.revision) return;
        if (f.seq < this.gate.seq) {
          // An unrelated snapshot may arrive while the image channel is draining.
          const latest = this.current;
          if (!latest?.data.previews.some((p) => p.previewId === this.active)) {
            this.close();
            return;
          }
          f.data = latest.data;
          f.seq = latest.seq;
        }
      }
      this.accept(f);
      return f;
    } catch (err) {
      if (version !== this.revision) return;
      if (err === 'ACCOUNT_GEN_STALE' && !boot) this.stale();
      else if (err === 'NOT_FOUND' || err === 'LEASE_EXPIRED') {
        this.close();
        if (this.current) this.emit({ ...this.current, code: err, detail: null });
      } else if (err === 'AUTH') {
        this.stop(true);
        this.login();
      } else if (!recovery) {
        this.close();
        this.stop();
      }
    } finally {
      this.pending.delete(request_id);
    }
  }
}
