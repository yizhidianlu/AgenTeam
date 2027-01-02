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
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DocumentIcon,
  ImageIcon,
  UserIcon,
  LockIcon,
  WarningIcon,
  ClockIcon,
  CloudIcon,
  DownloadIcon,
  MonitorIcon,
  FolderIcon,
  PlusIcon,
  CloseIcon,
  PanelRightIcon,
} from '@/components/icons';
import type { Action, Result, Share, Device } from './contract';
import { isDeviceWindow, type Client } from './deviceLinkClient';
import { devices } from './useDevices';
import { pattern } from './sas';
import { errorCopy } from './errorCopy';
import './devices.css';

type Tree = Extract<Result['detail'], { kind: 'tree' }>;
type Target = { device: Device; share: Share; entry: string; path: string };
const root = '00000000-0000-0000-0000-000000000000';
const size = (n: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(n / 1e9) + ' GB';
function FileGlyph({ name, folder = false }: { name: string; folder?: boolean }) {
  const Icon = folder ? FolderIcon : /\.(png|jpe?g|webp)$/i.test(name) ? ImageIcon : DocumentIcon;
  return <Icon size={18} />;
}
function fileSize(bytes: number) {
  const unit = bytes >= 1e9 ? 3 : bytes >= 1e6 ? 2 : bytes >= 1000 ? 1 : 0;
  return Number((bytes / 1000 ** unit).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB'][unit];
}
function tone(key: string) {
  if (['ready', 'online', 'on', 'switched', 'stopped'].includes(key)) return 'success';
  if (['offline', 'choose'].includes(key)) return 'muted';
  if (['checking', 'reconnect', 'gen', 'transfer'].includes(key)) return 'info';
  if (
    [
      'wait',
      'verifyHelp',
      'pending',
      'expired',
      'used',
      'sync',
      'fail',
      'cloud',
      'exe',
      'limit',
      'unsup',
      'conflict',
      'expiredFactor',
      'busy',
      'space',
      'quota',
    ].includes(key)
  )
    return 'warning';
  return 'error';
}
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
export default function DevicesPage({
  isActive,
  client = devices,
}: {
  isActive: boolean;
  client?: Client;
}) {
  const frame = useSyncExternalStore(client.subscribe, client.pageSnapshot);
  const { t } = useTranslation('app');
  useEffect(() => () => client.close(), [isActive, client]);
  if (!isActive) return null;
  if (frame === 'login')
    return (
      <div className="devices" data-scene="S0">
        <main className="empty">
          <LockIcon size={40} />
          <button className="pri" onClick={client.requestLogin}>
            {t('devices.login')}
          </button>
        </main>
      </div>
    );
  if (!frame)
    return (
      <div className="devices">
        <button onClick={() => isDeviceWindow() && client.retry()}>
          {t('devices.failure')} · {t('devices.retry')}
        </button>
      </div>
    );
  return <Surface key={frame.account_generation} frame={frame} client={client} />;
}
export function Surface({ frame, client }: { frame: Result; client: Client }) {
  const { t } = useTranslation('app');
  const label = (k: string) => t('devices.' + k);
  const { data, detail, code } = frame;
  const [diagnostics, setDiagnostics] = useState(true);
  const [excluded, setExcluded] = useState(frame.neg === 'excl');
  const [locations, setLocations] = useState(frame.neg === 'loc');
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
  // Session::result appends the local pair after pending SSE entries.
  const live = [...data.pairings]
    .reverse()
    .find((p) => ['offered', 'claimed', 'compare', 'one_confirmed'].includes(p.state));
  const last = data.pairings.at(-1);
  const completed = last && ['active', 'already_paired'].includes(last.state);
  const overview = frame.scene === 'S0' || frame.scene === 'S3';
  // A refresh temporarily takes the pair out of the session. Retain only its
  // polling identity and deadline, never a previously displayed code or SAS.
  const [tracking, track] = useState<{ pairingId: string; expiresAtMs: number }>();
  const waiting = local === null && overview && code === 'OK' && !last ? tracking : undefined;
  const scene =
    local ??
    ((frame.scene === 'S1' || overview) && completed
      ? 'S3'
      : overview &&
          (live ||
            waiting ||
            ['expired', 'rejected'].includes(last?.state ?? '') ||
            ['CODE_EXPIRED', 'CODE_INVALID', 'CODE_USED', 'MISMATCH'].includes(code))
        ? 'S1'
        : frame.scene);

  const neg = local ? '' : frame.neg;
  const q = data.quota;
  const quota = !!q && q.usedBytes + q.heldBytes < q.limitBytes;
  const device =
    (scene === 'S4'
      ? data.devices.find((d) => d.trustStatus === 'self')
      : data.devices.find((d) => d.deviceId === selected)) ??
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

  const pair = scene === 'S1' ? live : undefined;
  const offered = pair?.state === 'offered' && pair.code;
  const sas =
    pair?.sasHex && ['compare', 'one_confirmed'].includes(pair.state) ? pattern(pair.sasHex) : null;
  const currentTime = Math.max(now, Date.now());
  const progress = pair ?? waiting;
  const expired = !!progress && progress.expiresAtMs <= currentTime;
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

  const pairState =
    expired || (!pair && last?.state === 'expired')
      ? 'expired'
      : !pair && last?.state === 'rejected'
        ? 'mismatch'
        : error || neg;
  const pollingId =
    progress &&
    !['expired', 'used', 'mismatch', 'revoked', 'repair', 'retry', 'invalidCode'].includes(
      pairState,
    )
      ? progress.pairingId
      : null;
  const deadline = progress?.expiresAtMs;
  useLayoutEffect(() => {
    if (waiting) return;
    if (pollingId && deadline !== undefined) track({ pairingId: pollingId, expiresAtMs: deadline });
    else track(undefined);
  }, [pollingId, deadline, waiting]);
  const expiresAt = useRef(deadline);
  const busy = useRef(pending);
  useLayoutEffect(() => {
    busy.current = pending;
    expiresAt.current = deadline;
  }, [pending, deadline]);
  useEffect(() => {
    if (!pollingId) return;
    let refreshing = false;
    const clock = setInterval(() => tick(Date.now()), 1000);
    const poll = setInterval(async () => {
      if (
        !expiresAt.current ||
        Date.now() >= expiresAt.current ||
        document.hidden ||
        busy.current ||
        refreshing
      )
        return;
      refreshing = true;
      try {
        await client.send({ op: 'state' });
      } finally {
        refreshing = false;
      }
    }, 2000);
    return () => {
      clearInterval(clock);
      clearInterval(poll);
    };
  }, [client, pollingId]);
  useEffect(() => {
    if (locked || (target && !available)) {
      setTree(undefined);
      setFile(undefined);
      setTarget(undefined);
      client.close?.();
    }
  }, [locked, available, target, client]);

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
    <div role="status" className={tone(key)}>
      <i />
      <span>{label(key)}</span>
    </div>
  );
  const list = async (next: Target, cursor?: number) => {
    if (!usable(next.device) || locked) return;
    client.close();
    setFile(undefined);
    if (cursor === undefined) setTree(undefined);
    setLocations(false);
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

  const native = async (op: 'reset' | 'init') => {
    setAuth(op);
    setModal('pending');
    await run({ op });
  };
  const panelOpen = panel;
  const items =
    scene === 'S5' && (!target || available)
      ? (tree ?? (detail?.kind === 'tree' ? detail : null))
      : null;
  const sharing = scene === 'S4' && ['', 'excl', 'allout', 'space'].includes(neg);
  const self = scene === 'S4' || device?.trustStatus === 'self';
  const peer = data.devices.find(
    (d) => d.deviceId === data.edges.find((e) => e.pairingId === pair?.pairingId)?.peerDeviceId,
  );
  const seconds = Math.max(0, Math.ceil(((pair?.expiresAtMs ?? now) - currentTime) / 1000));
  const shareMeta = (s: Share) =>
    [
      s.fileCount === null ? null : s.fileCount + ' ' + label('files'),
      s.totalBytes === null ? null : fileSize(s.totalBytes),
    ]
      .filter(Boolean)
      .join(' · ');
  const draft = device?.shares.find((s) => s.shareId === share?.id);
  const counts = Object.entries(share?.counts ?? {}).filter(([, n]) => n > 0);
  const chosen = data.items.find((x) => x.id === item);
  const readyCount = data.items.filter((x) => x.state === 'ready').length;
  const filename = !locked && (file?.name ?? opened?.relPath.split('/').at(-1));
  const problem =
    scene === 'S5'
      ? ['limit', 'unsup', 'cloud', 'offline', 'revoked'].find((k) => k === error || k === neg)
      : undefined;
  const fetchFile = () =>
    file &&
    available &&
    target &&
    run({
      op: 'fetch',
      peer: available.deviceId,
      share: target.share.shareId,
      ver: target.share.ver,
      entry: file.id,
    });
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
              className={d.online ? 'dr' : 'dr disconnected'}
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
            <span>{label('inbox')}</span>
            {readyCount > 0 && <small>{readyCount}</small>}
          </button>
        </aside>
      )}
      <main>
        <header className={scene === 'S5' ? 'fh' : ''}>
          {scene === 'S5' && (
            <button aria-label={label('back')} onClick={back}>
              <ArrowLeftIcon />
            </button>
          )}
          {scene === 'S5' && filename && (
            <>
              <FileGlyph name={filename} />
              <b>{filename}</b>
              <span className="tag">{label('read')}</span>
            </>
          )}
          <span className="spacer" />
          {scene === 'S5' &&
            !locked &&
            problem !== 'cloud' &&
            (file || problem === 'limit' || problem === 'unsup') && (
              <button
                className="pri"
                data-action="fetch"
                disabled={!file || !available || pending}
                onClick={() => void fetchFile()}
              >
                <DownloadIcon size={16} />
                {label('fetch')}
              </button>
            )}
          <button aria-label={label('tree')} onClick={() => setPanel(!panel)}>
            <PanelRightIcon />
          </button>
        </header>
        <div
          className={
            scene === 'S0' || (scene === 'S5' && (!opened || problem || locked)) ? 'empty' : 'col'
          }
        >
          {error &&
            !problem &&
            error !== neg &&
            !(scene === 'S1' && error === 'invalidCode') &&
            !['pending', 'expiredFactor'].includes(error) &&
            status(error)}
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
          {(scene === 'S3' || scene === 'S4') && (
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
                {self &&
                  btn(
                    'share',
                    () => run({ op: 'pickShare' }),
                    sharing || !device?.online,
                    !sharing,
                  )}
                {!self &&
                  device &&
                  device.trustStatus === 'paired' &&
                  device.shares[0] &&
                  btn(
                    'open',
                    () => browse(device, device.shares[0]),
                    locked || !usable(device) || device.shares[0].status !== 'live',
                    true,
                  )}
              </div>
              <b>{label(self ? 'on' : 'accessible')}</b>
              {scene === 'S4' && ['gen', 'fail', 'revoked'].includes(neg) && (
                <div className={'notice ' + tone(neg)}>
                  {status(neg)}
                  {neg === 'revoked' && btn('reshare', () => run({ op: 'pickShare' }))}
                </div>
              )}
              <div className="card">
                {device?.shares
                  .filter(
                    (s) =>
                      s.status !== 'stopped' &&
                      !(scene === 'S4' && neg === 'stopped' && s.shareId === share?.id),
                  )
                  .map((s) => (
                    <div className="row" key={s.shareId}>
                      <FolderIcon />
                      <span>
                        {s.name ?? s.rootLabel}
                        <small>{shareMeta(s)}</small>
                      </span>
                      {device.trustStatus === 'self' ? (
                        <>
                          {btn(
                            neg === 'fail' ? 'again' : 'update',
                            () => run({ op: 'update', id: s.shareId }),
                            locked || !device.online || neg === 'gen',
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
              <button
                className="fold"
                aria-expanded={diagnostics}
                onClick={() => setDiagnostics(!diagnostics)}
              >
                <b>{label('connection')}</b>
                {diagnostics ? <ChevronDownIcon /> : <ChevronRightIcon />}
              </button>
              {diagnostics && (
                <div className="card facts">
                  <div className="row">
                    <span>{label('method')}</span>
                    {neg === 'reconnect' ? (
                      status('reconnect')
                    ) : (
                      <small className="quiet">
                        <LockIcon size={14} />
                        {label(!device?.online || neg === 'offline' ? 'disconnected' : 'relay')}
                      </small>
                    )}
                  </div>
                  <div className="row">
                    <span>{label('system')}</span>
                    {device?.platform}
                  </div>
                </div>
              )}
              {scene === 'S4' && neg === 'stopped' && (
                <div role="status" className="toast success">
                  <i />
                  <span>{label('stoppedNote')}</span>
                </div>
              )}
              {!self && (
                <footer>
                  {btn('unbind', () => askRevoke('unbind'), !edge)}
                  {btn(
                    'remove',
                    () => askRevoke('remove'),
                    !device || device.trustStatus === 'revoked',
                  )}
                </footer>
              )}
              {q && !sharing && (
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
              {!problem && !locked && opened ? (
                opened.kind === 'text' ? (
                  <pre>{opened.payload}</pre>
                ) : (
                  client.image && <Canvas {...opened.payload} bytes={client.image} />
                )
              ) : (
                <>
                  {problem === 'cloud' ? (
                    <CloudIcon size={40} />
                  ) : problem === 'revoked' ? (
                    <LockIcon size={40} />
                  ) : (
                    <DocumentIcon size={40} />
                  )}
                  <h2>{label(problem ?? 'choose')}</h2>
                  <small>{label((problem ?? 'choose') + 'Help')}</small>
                </>
              )}
            </>
          )}
          {scene === 'S6' && (
            <>
              <h1>{label('inbox')}</h1>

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
                      <FileGlyph name={x.name} />
                      <span>
                        {x.name}
                        <small>{fileSize(x.size)}</small>
                      </span>
                      {status(['changed', 'checking', 'exe'].includes(neg) ? neg : x.state)}
                      {(x.state === 'changed' || neg === 'changed') &&
                        btn('broken', () => {
                          back();
                          setPanel(true);
                          setLocations(true);
                        })}
                      {ready &&
                        x.exportId &&
                        neg !== 'exe' &&
                        code !== 'EXECUTABLE' &&
                        /\.(txt|md|png|jpe?g|webp)$/i.test(x.name) &&
                        btn('show', () => run({ op: 'openLocal', exportId: x.exportId! }))}
                      {x.state !== 'changed' &&
                        neg !== 'changed' &&
                        btn(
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
                  title={label(conflict ? 'exportFolder' : 'unmarked')}
                  close={() => void exportItem('cancel')}
                >
                  {conflict && (
                    <div className="export-info">
                      <div className="card">
                        {chosen && (
                          <div className="row">
                            <FileGlyph name={chosen.name} />
                            <span>
                              {chosen.name}
                              <small>{fileSize(chosen.size)}</small>
                            </span>
                          </div>
                        )}
                        <div className="row">
                          <FolderIcon />
                          {label('destination')}
                        </div>
                      </div>
                      <div className="notice warning">
                        <WarningIcon />
                        <span>{label('conflict')}</span>
                      </div>
                    </div>
                  )}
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
          {sharing && (
            <Modal title={label('share')} close={back}>
              <div className="card">
                <div className="row">
                  <FolderIcon />
                  <span>
                    {draft?.name ?? draft?.rootLabel ?? label('share')}
                    {draft && <small>{shareMeta(draft)}</small>}
                  </span>
                </div>
                <div className="row">
                  <UserIcon />
                  {label('only')}
                </div>
                {counts.length > 0 && (
                  <button
                    className="row"
                    aria-expanded={excluded}
                    onClick={() => setExcluded(!excluded)}
                  >
                    <WarningIcon />
                    <span>
                      {counts.reduce((n, [, v]) => n + v, 0)} {label('excludedCount')}
                    </span>
                    <ChevronDownIcon />
                  </button>
                )}
                {excluded &&
                  counts.map(([key, n]) => (
                    <div className="row exclusion" key={key}>
                      <span>
                        {label(['link', 'private', 'cloud'].includes(key) ? key : 'other')}
                      </span>
                      {n} {label('entries')}
                    </div>
                  ))}
              </div>
              {['space', 'allout'].includes(neg) && status(neg)}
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
                  <div className={'big ' + tone(pairState)}>
                    <WarningIcon size={40} />
                    {status(pairState)}
                  </div>
                  <footer>
                    {btn(
                      pairState === 'mismatch'
                        ? 'repair'
                        : pairState === 'revoked'
                          ? 'readd'
                          : 'regenerate',
                      offer,
                      false,
                      true,
                    )}
                  </footer>
                </>
              ) : (
                <>
                  {pairState === 'invalidCode' && status('invalidCode')}
                  {offered && !sas && (
                    <div className="pair-code">
                      <strong>{offered}</strong>
                      <small>
                        <ClockIcon size={14} />
                        {String(Math.floor(seconds / 60)).padStart(2, '0')}:
                        {String(seconds % 60).padStart(2, '0')} {label('countdown')}
                      </small>
                      <small>{label('valid')}</small>
                    </div>
                  )}
                  {sas && pair && (
                    <>
                      {peer && (
                        <div className="card row">
                          <MonitorIcon />
                          <span>
                            {peer.name}
                            <small>{peer.platform}</small>
                          </span>
                        </div>
                      )}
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
                  {!sas && offered && (
                    <footer>
                      {btn('claim', () => setModal('add'))}
                      {btn('regenerate', offer, false, true)}
                    </footer>
                  )}
                  {progress && !offered && !sas && status('wait')}
                  {!progress && (
                    <>
                      <label>
                        {label('claim')}
                        <input value={input} onChange={(e) => setInput(e.target.value)} />
                      </label>
                      <footer>
                        {btn('confirm', () => run({ op: 'claim', code: input }), !input, true)}
                      </footer>
                    </>
                  )}
                </>
              )}
            </Modal>
          )}
          {data.stateEpoch > 0 && (scene === 'S0' || scene === 'S3') && (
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
          <button
            className="location"
            aria-label={label('loc')}
            aria-expanded={locations}
            onClick={() => setLocations(!locations)}
          >
            <MonitorIcon />
            <span>{target?.device.name ?? label('local')}</span>
            <ChevronDownIcon size={14} />
          </button>
          {locations && (
            <div className="locations">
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
            </div>
          )}
          {target && !locked && <small>{target.share.name ?? target.share.rootLabel}</small>}
          {!locked &&
            items?.items.map((x) => (
              <button
                className="row"
                key={x.id}
                aria-current={file?.id === x.id ? 'true' : undefined}
                disabled={!!x.excluded || !available}
                onClick={() => void choose(x)}
              >
                <FileGlyph name={x.name} folder={['dir', 'folder', 'directory'].includes(x.kind)} />
                <span>{x.name}</span>
                {!['dir', 'folder', 'directory'].includes(x.kind) && (
                  <small>{fileSize(x.size)}</small>
                )}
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
          {(modal === 'pending' || error === 'pending') && (
            <div className="big warning">
              <ClockIcon size={40} />
              {status('verifyHelp')}
            </div>
          )}
          {error === 'expiredFactor' && status('expiredFactor')}
          {modal === 'add' && (
            <>
              <label>
                {label('claim')}
                <input value={input} onChange={(e) => setInput(e.target.value)} />
              </label>
              <footer>
                {btn('confirm', () => run({ op: 'claim', code: input }), !input)}
                {btn('code', offer, false, true)}
              </footer>
            </>
          )}
          {modal !== 'pending' && error !== 'pending' && modal !== 'add' && (
            <footer>
              {modal === 'verify' && btn('claim', () => setModal('add'))}
              {btn('cancel', back)}
              {btn(
                error === 'expiredFactor' ? 'again' : 'confirm',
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
