import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  DownloadIcon,
  MonitorIcon,
  FolderIcon,
  PlusIcon,
  CloseIcon,
  PanelRightIcon,
} from '@/components/icons';
import type { Action, Result, Share, Device } from './contract';
import type { Client } from './deviceLinkClient';
import { devices } from './useDevices';
import { pattern } from './sas';
import { errorCopy } from './errorCopy';
import './devices.css';

type Tree = Extract<Result['detail'], { kind: 'tree' }>;
type Target = { device: Device; share: Share; entry: string; path: string };
const root = '00000000-0000-0000-0000-000000000000';
const size = (n: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(n / 1e9) + ' GB';
function Canvas({
  width,
  height,
  bytes,
}: {
  width: number;
  height: number;
  bytes: Uint8ClampedArray;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(bytes), width, height), 0, 0);
    return () => ctx.clearRect(0, 0, width, height);
  }, [bytes, width, height]);
  return <canvas width={width} height={height} ref={ref} />;
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('app');
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    return () => dialog?.close?.();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={close}>
      <header>
        <h2>{title}</h2>
        <button onClick={close} aria-label={t('devices.close')}>
          <CloseIcon />
        </button>
      </header>
      {children}
    </dialog>
  );
}
export default function DevicesPage({ isActive }: { isActive: boolean }) {
  const frame = useSyncExternalStore(devices.subscribe, devices.snapshot);
  const { t } = useTranslation('app');
  useEffect(() => () => devices.close(), [isActive]);
  if (!isActive) return null;
  if (!frame)
    return (
      <div className="devices">
        <button onClick={() => devices.retry()}>
          {t('devices.failure')} · {t('devices.retry')}
        </button>
      </div>
    );
  return <Surface key={frame.account_generation} frame={frame} client={devices} />;
}
export function Surface({ frame, client }: { frame: Result; client: Client }) {
  const { t } = useTranslation('app');
  const label = (k: string) => t('devices.' + k);
  const { data, detail, code } = frame;
  const [selected, select] = useState('');
  const [modal, setModal] = useState('');
  const [local, setLocal] = useState<'S0' | 'S3' | 'S6' | null>(null);
  const [input, setInput] = useState('');
  const [item, setItem] = useState('');
  const [sync, setSync] = useState(false);
  const [frozen, freeze] = useState<{
    deviceId: string;
    pairingId?: string;
    edgeGen?: number;
  }>();
  const [panel, setPanel] = useState(frame.scene === 'S0' || frame.scene === 'S5');
  const [target, setTarget] = useState<Target>();
  const [tree, setTree] = useState<Tree>();
  const [file, setFile] = useState<Tree['items'][number]>();
  const [pending, setPending] = useState(false);
  const [auth, setAuth] = useState<'init' | 'reset'>('init');
  const [now, tick] = useState(Date.now);
  const scene = local ?? frame.scene;
  const neg = local ? '' : frame.neg;
  const q = data.quota;
  const quota = !!q && q.usedBytes + q.heldBytes < q.limitBytes;
  const device =
    data.devices.find((d) => d.deviceId === selected) ??
    data.devices.find((d) => d.trustStatus === 'paired') ??
    data.devices[0];
  const edgeFor = (d: Device) =>
    data.edges.find((e) => e.peerDeviceId === d.deviceId && e.status === 'active' && e.pinReady);
  const edge = device && edgeFor(device);
  const usable = (d: Device) => d.online && d.trustStatus === 'paired' && !!edgeFor(d) && quota;
  const disabled =
    neg === 'offline' ||
    neg === 'reconnect' ||
    neg === 'revoked' ||
    code === 'PUBLISH_CONFLICT' ||
    code === 'OFFLINE' ||
    code === 'REVOKED';
  const pair = data.pairings.find((p) =>
    code !== 'CODE_INVALID' &&
    ['offered', 'claimed', 'compare', 'one_confirmed'].includes(p.state),
  );
  const sas = pair?.sasHex ? pattern(pair.sasHex) : null;
  const expired = !!pair && pair.expiresAtMs <= now;
  const error = code === 'OK' || local ? '' : errorCopy[code];
  const locked =
    disabled ||
    (target !== undefined &&
      !data.edges.some(
        (e) => e.peerDeviceId === target.device.deviceId && e.status === 'active' && e.pinReady,
      )) ||
    ['broken', 'version', 'changed', 'retry'].includes(error);
  const opened = detail?.kind === 'opened' ? detail.value : null;
  const share = detail?.kind === 'share' ? detail : null;
  const available =
    target &&
    data.devices.find(
      (d) =>
        d.deviceId === target.device.deviceId &&
        usable(d) &&
        d.shares.some(
          (s) =>
            s.shareId === target.share.shareId && s.ver === target.share.ver && s.status === 'live',
        ),
    );
  useEffect(() => {
    if (!pair) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pair]);
  useEffect(() => {
    if (locked || (target && !available)) {
      setTree(undefined);
      setFile(undefined);
      setTarget(undefined);
      client.close?.();
    }
  }, [locked, available, target, client]);
  useEffect(() => {
    if (frame.scene === 'S1' && frame.neg === 'confirm') setLocal(null);
  }, [frame]);
  const run = async (action: Action) => {
    setPending(true);
    try {
      const f = await client.send(action);
      if (f) {
        if (action.op === 'claim') setInput('');
        setLocal(null);
        setModal('');
      } else if (action.op === 'init' || action.op === 'reset') setModal('');
      return f;
    } finally {
      setPending(false);
    }
  };
  const back = () => {
    client.close?.();
    setPanel(false);
    setInput('');
    setLocal(device ? 'S3' : 'S0');
    setModal('');
    setTree(undefined);
    setFile(undefined);
    setTarget(undefined);
  };
  const add = () => {
    setInput('');
    setModal(data.stateEpoch || code === 'CIRCLE_EXISTS' ? 'add' : 'verify');
  };
  const offer = () =>
    run({
      op: 'offer',
      pairMode: data.devices.some((d) => d.trustStatus === 'self') ? 'add_edge' : 'register_device',
    });
  const btn = (key: string, click: () => unknown, off = false, primary = false) => (
    <button
      data-action={key}
      className={primary ? 'pri' : 'btn'}
      disabled={off || pending}
      onClick={() => void click()}
    >
      {label(key)}
    </button>
  );
  const status = (key: string) => (
    <div role="status">
      <i />
      {label(key)}
    </div>
  );
  const list = async (next: Target, cursor?: number) => {
    if (!usable(next.device) || locked) return;
    client.close();
    setFile(undefined);
    if (cursor === undefined) setTree(undefined);
    setTarget(next);
    const response = await run({
      op: 'list',
      peer: next.device.deviceId,
      share: next.share.shareId,
      ver: next.share.ver,
      entry: next.entry,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (response?.code === 'OK' && response.detail?.kind === 'tree') {
      const page = response.detail;
      setTree({
        next: page.next,
        kind: 'tree',
        items: cursor === undefined ? page.items : [...(tree?.items ?? []), ...page.items],
      });
      setPanel(true);
    }
  };
  const browse = (d: Device, s: Share) => list({ device: d, share: s, entry: root, path: '' });
  const choose = (entry: Tree['items'][number]) => {
    if (
      !target ||
      !available ||
      locked ||
      entry.excluded ||
      /[\\/]/.test(entry.name) ||
      ['.', '..'].includes(entry.name)
    )
      return;
    const relPath = target.path + entry.name;
    if (['dir', 'directory', 'folder'].includes(entry.kind))
      return list({ ...target, entry: entry.id, path: relPath + '/' });
    client.close();
    setFile(entry);
    setPanel(window.innerWidth > 1080);
    const ids = {
      deviceId: available.deviceId,
      shareId: target.share.shareId,
      relPath,
    };
    return /\.(png|jpe?g|webp)$/i.test(entry.name)
      ? run({ op: 'preview_open_image', ...ids })
      : run({ op: 'preview_open', kind: 'text', ...ids });
  };
  const askRevoke = (kind: 'remove' | 'unbind') => {
    if (!device || (kind === 'unbind' && !edge)) return;
    freeze({
      deviceId: device.deviceId,
      pairingId: edge?.pairingId,
      edgeGen: edge?.edgeGen,
    });
    setModal(kind);
  };
  const confirmRevoke = async () => {
    if (!device || device.deviceId !== frozen?.deviceId) return back();
    if (
      modal === 'unbind' &&
      (!edge || edge.pairingId !== frozen.pairingId || edge.edgeGen !== frozen.edgeGen)
    )
      return back();
    setModal('');
    const accountGeneration = frame.account_generation;
    const result = await (modal === 'unbind'
      ? client.revokeEdge({
          accountGeneration,
          pairingId: frozen.pairingId!,
          edgeGen: frozen.edgeGen!,
        })
      : client.revokeDevice({ accountGeneration, deviceId: device.deviceId }));
    if (!device.online && result?.code === 'OK') setSync(true);
    setModal('');
  };
  const exportItem = (mode: Extract<Action, { op: 'export' }>['mode']) => {
    if (!item && mode === 'cancel') return back();
    if (item) return run({ op: 'export', id: item, mode });
  };
  const permission = code === 'MOTW_UNAVAILABLE';
  const conflict = neg === 'conflict' || code === 'EXISTS';
  const pairState = expired ? 'expired' : error || neg;
  const native = async (op: 'reset' | 'init') => {
    setAuth(op);
    setModal('pending');
    await run({ op });
  };
  const panelOpen = panel || neg === 'loc';
  const items =
    scene === 'S5' && (!target || available)
      ? (tree ?? (detail?.kind === 'tree' ? detail : null))
      : null;
  const transfer = data.transfers.filter((x) => ['active', 'reserved'].includes(x.state));
  return (
    <div className="devices" data-scene={scene} data-state={neg}>
      {scene !== 'S5' && scene !== 'S0' && scene !== 'S1' && (
        <aside className="dl">
          <header>
            <h1>{t('globalSidebar.devices')}</h1>
            <button aria-label={label('add')} onClick={add}>
              <PlusIcon />
            </button>
          </header>
          {data.devices.map((d) => (
            <button
              key={d.deviceId}
              className="dr"
              aria-current={scene !== 'S6' && device === d ? 'true' : undefined}
              onClick={() => {
                back();
                select(d.deviceId);
                setLocal('S3');
              }}
            >
              <MonitorIcon size={20} />
              <span>
                {d.name}
                <small>
                  <i className={d.online ? 'online' : ''} />
                  {label(d.online ? 'online' : 'offline')}
                </small>
              </span>
            </button>
          ))}
          <hr />
          <button
            className="dr"
            aria-current={scene === 'S6' ? 'true' : undefined}
            onClick={() => void run({ op: 'inbox' })}
          >
            <DownloadIcon />
            {label('inbox')}
          </button>
        </aside>
      )}
      <main>
        <header>
          {scene === 'S5' && btn('back', back)}
          <span>{scene === 'S5' && label('read')}</span>
          <button aria-label={label('tree')} onClick={() => setPanel(!panel)}>
            <PanelRightIcon />
          </button>
        </header>
        <div className={scene === 'S0' ? 'empty' : 'col'}>
          {error && error !== neg && !(scene === 'S1' && error === 'invalidCode') &&
            !['pending', 'expiredFactor'].includes(error) && status(error)}
          {['retry', 'broken', 'reconnect', 'version', 'fail'].includes(error) &&
            btn('retry', () => run({ op: 'state' }))}
          {sync && status('sync')}
          {scene === 'S0' && (
            <>
              <MonitorIcon size={42} />
              <h2>{label('empty')}</h2>
              {neg === 'switched' && status('switched')}
              {btn('add', add, false, true)}
            </>
          )}
          {scene === 'S3' && (
            <>
              <div className="identity">
                <MonitorIcon size={32} />
                <div>
                  <h1>{device?.name}</h1>
                  {status(
                    neg === 'reconnect'
                      ? 'reconnect'
                      : !device?.online || neg === 'offline'
                        ? 'offline'
                        : 'online',
                  )}
                </div>
                {device &&
                  device.trustStatus === 'paired' &&
                  device.shares[0] &&
                  btn(
                    'open',
                    () => browse(device, device.shares[0]),
                    locked || !usable(device) || device.shares[0].status !== 'live',
                    true,
                  )}
              </div>
              <b>{label('on')}</b>
              <div className="card">
                {device?.shares
                  .filter((s) => s.status !== 'stopped')
                  .map((s) => (
                    <div className="row" key={s.shareId}>
                      <FolderIcon />
                      <span>{s.name ?? s.rootLabel}</span>
                      {device.trustStatus === 'self' ? (
                        <>
                          {btn(
                            'update',
                            () => run({ op: 'update', id: s.shareId }),
                            locked || !device.online,
                          )}
                          {btn('stop', () => run({ op: 'stop', id: s.shareId }))}
                        </>
                      ) : (
                        btn(
                          'open',
                          () => browse(device, s),
                          locked || !usable(device) || s.status !== 'live',
                        )
                      )}
                    </div>
                  ))}
              </div>
              <details open>
                <summary>{label('connection')}</summary>
                <div className="card">
                  <div className="row">
                    <span>{label('method')}</span>
                    {label('relay')}
                  </div>
                  <div className="row">
                    <span>{label('system')}</span>
                    {device?.platform}
                  </div>
                </div>
              </details>
              {device?.trustStatus === 'self' ? (
                btn('share', () => run({ op: 'pickShare' }), disabled || !device.online, true)
              ) : (
                <footer>
                  {btn('unbind', () => askRevoke('unbind'), !edge)}
                  {btn(
                    'remove',
                    () => askRevoke('remove'),
                    !device || device.trustStatus === 'revoked',
                  )}
                </footer>
              )}
              {q && (
                <div className="card">
                  {(
                    [
                      ['remaining', Math.max(0, q.limitBytes - q.usedBytes - q.heldBytes)],
                      ['actual', q.actualChargedBytes],
                      ['abnormal', q.abnormalCapSettledBytes],
                      ['held', q.heldBytes],
                    ] as const
                  ).map(([k, v]) => (
                    <div className="row" key={k}>
                      <span>{label(k)}</span>
                      {size(v)}
                    </div>
                  ))}
                </div>
              )}
              {transfer.map((x) => (
                <details key={x.transferId}>
                  <summary>
                    {label('transfer')} · {size(x.bytesDone)}
                  </summary>
                  {label('relay')}
                  {btn('cancel', () => run({ op: 'cancel', id: x.transferId }))}
                </details>
              ))}
            </>
          )}
          {scene === 'S5' && (
            <>
              <h1>{!locked && (file?.name ?? opened?.relPath.split('/').at(-1))}</h1>
              {['limit', 'unsup', 'cloud', 'offline', 'revoked'].includes(neg) ? (
                status(neg)
              ) : !locked && opened ? (
                opened.kind === 'text' ? (
                  <pre>{opened.payload}</pre>
                ) : (
                  client.image && <Canvas {...opened.payload} bytes={client.image} />
                )
              ) : (
                status('choose')
              )}
              {file &&
                available &&
                target &&
                neg !== 'cloud' &&
                code !== 'CLOUD_ONLY' &&
                !locked &&
                btn(
                  'fetch',
                  () =>
                    run({
                      op: 'fetch',
                      peer: available.deviceId,
                      share: target.share.shareId,
                      ver: target.share.ver,
                      entry: file.id,
                    }),
                  false,
                  true,
                )}
            </>
          )}
          {scene === 'S6' && (
            <>
              <h1>{label('inbox')}</h1>
              {['checking', 'exe', 'changed', 'export'].includes(neg) && status(neg)}
              <div className="card">
                {data.items.map((x) => {
                  const ready =
                    code !== 'MOTW_FAILED' &&
                    code !== 'IO' &&
                    code !== 'NO_SPACE' &&
                    x.state === 'ready' &&
                    neg !== 'checking' &&
                    neg !== 'changed' &&
                    !locked;
                  return (
                    <div className="row" key={x.id}>
                      <span>
                        {x.name}
                        <small>{label(x.state)}</small>
                      </span>
                      {ready &&
                        x.exportId &&
                        neg !== 'exe' &&
                        code !== 'EXECUTABLE' &&
                        /\.(txt|md|png|jpe?g|webp)$/i.test(x.name) &&
                        btn('show', () => run({ op: 'openLocal', exportId: x.exportId! }))}
                      {btn(
                        'export',
                        () => {
                          setItem(x.id);
                          return run({ op: 'export', id: x.id, mode: 'ask' });
                        },
                        !ready,
                      )}
                    </div>
                  );
                })}
              </div>
              {(conflict || permission) && (
                <Modal
                  title={label(conflict ? 'conflict' : 'unmarked')}
                  close={() => void exportItem('cancel')}
                >
                  <footer>
                    {btn('cancel', () => exportItem('cancel'))}
                    {btn(
                      conflict ? 'both' : 'continue',
                      () => exportItem(conflict ? 'both' : 'confirmUnmarked'),
                      !item,
                      true,
                    )}
                  </footer>
                </Modal>
              )}
            </>
          )}
          {scene === 'S4' && (
            <Modal title={label('share')} close={back}>
              <div className="card">
                <div className="row">
                  <FolderIcon />
                  {data.devices.flatMap((d) => d.shares).find((s) => s.shareId === share?.id)
                    ?.name ?? label('share')}
                </div>
                <div className="row">
                  {status(
                    ['excl', 'on', 'gen', 'space', 'fail', 'revoked', 'allout', 'stopped'].includes(
                      neg,
                    )
                      ? neg
                      : 'only',
                  )}
                </div>
              </div>
              {share && (
                <details open={neg === 'excl'}>
                  <summary>{label('excl')}</summary>
                  {Object.values(share.counts).reduce((a, b) => a + b, 0)}
                </details>
              )}
              <footer>
                {btn('back', back)}
                {['', 'excl', 'allout'].includes(neg) &&
                  btn(
                    'publish',
                    () => share && run({ op: 'publish', id: share.id }),
                    !share || neg === 'allout' || code !== 'OK',
                    true,
                  )}
              </footer>
            </Modal>
          )}
          {scene === 'S1' && !modal && !['pending', 'expiredFactor'].includes(error) && (
            <Modal title={label('add')} close={back}>
              {['expired', 'used', 'mismatch', 'revoked'].includes(pairState) ? (
                <>
                  {status(pairState)}
                  {btn('regenerate', offer, false, true)}
                </>
              ) : (
                <>
                  {pairState === 'invalidCode' && status('invalidCode')}
                  {pair?.code && (
                    <>
                      <strong>{pair.code}</strong>
                      <small>{label('valid')}</small>
                    </>
                  )}
                  {sas && pair && (
                    <>
                      <b>{label('compare')}</b>
                      <div className="patterns">
                        <div className="bits">
                          {sas.rows
                            .join('')
                            .split('')
                            .map((v, i) => (
                              <span key={i} data-bit={v} />
                            ))}
                        </div>
                        <div className="gray">
                          {sas.gray.map((v, i) => (
                            <span
                              key={i}
                              style={{
                                backgroundColor: 'rgb(' + [v, v, v].join(',') + ')',
                              }}
                            />
                          ))}
                        </div>
                      </div>
                      <code>{pair.sasHex}</code>
                      {pair.sasConfirmed || !['compare', 'one_confirmed'].includes(pair.state) ? (
                        status('wait')
                      ) : (
                        <footer>
                          {btn('different', () =>
                            run({
                              op: 'decide',
                              pair: pair.pairingId,
                              match: false,
                            }),
                          )}
                          {btn(
                            'match',
                            () =>
                              run({
                                op: 'decide',
                                pair: pair.pairingId,
                                match: true,
                              }),
                            false,
                            true,
                          )}
                        </footer>
                      )}
                    </>
                  )}
                  {!sas && (
                    <>
                      <label>
                        {label('claim')}
                        <input value={input} onChange={(e) => setInput(e.target.value)} />
                      </label>
                      {btn('confirm', () => run({ op: 'claim', code: input }), !input, true)}
                    </>
                  )}
                </>
              )}
            </Modal>
          )}
          {(scene === 'S0' || scene === 'S3') && (
            <div className="reset-slot">{btn('reset', () => setModal('reset'))}</div>
          )}
        </div>
      </main>
      {panelOpen && (
        <aside className="pn">
          <header>
            <h2>{label('tree')}</h2>
            <button aria-label={label('close')} onClick={() => setPanel(false)}>
              <CloseIcon />
            </button>
          </header>
          <details open={neg === 'loc'}>
            <summary>{label('loc')}</summary>
            {btn('local', back)}
            {data.devices.filter(usable).map((d) =>
              d.shares
                .filter((s) => s.status === 'live')
                .map((s) => (
                  <button key={s.shareId} disabled={locked} onClick={() => void browse(d, s)}>
                    {d.name} · {s.name}
                  </button>
                )),
            )}
          </details>
          {!locked &&
            items?.items.map((x) => (
              <button
                className="row"
                key={x.id}
                disabled={!!x.excluded || !available}
                onClick={() => void choose(x)}
              >
                <FolderIcon />
                {x.name}
                {x.excluded && label('cloud')}
              </button>
            ))}
          {items &&
            items.next !== null &&
            target &&
            !locked &&
            btn('more', () => list(target, items.next!))}
        </aside>
      )}
      {(modal || error === 'pending' || error === 'expiredFactor') && (
        <Modal title={label(modal || error)} close={back}>
          {modal === 'reset' && (
            <>
              <p>{label('resetBody')}</p>
              <p>{label('resetShare')}</p>
            </>
          )}
          {['unbind', 'remove'].includes(modal) && <p>{label(modal + 'Body')}</p>}
          {modal === 'verify' && btn('claim', () => setModal('add'))}
          {modal === 'add' && (
            <>
              <label>
                {label('claim')}
                <input value={input} onChange={(e) => setInput(e.target.value)} />
              </label>
              {btn('confirm', () => run({ op: 'claim', code: input }), !input)}
              {btn('code', offer, false, true)}
            </>
          )}
          {modal !== 'pending' && error !== 'pending' && modal !== 'add' && (
            <footer>
              {btn('cancel', back)}
              {btn(
                'confirm',
                () =>
                  ['unbind', 'remove'].includes(modal)
                    ? confirmRevoke()
                    : native(modal === 'reset' ? 'reset' : modal === 'verify' ? 'init' : auth),
                false,
                true,
              )}
            </footer>
          )}
        </Modal>
      )}
    </div>
  );
}
