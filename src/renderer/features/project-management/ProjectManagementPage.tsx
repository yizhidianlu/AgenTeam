import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  matterAddDeliverable,
  matterArchive,
  matterCreate,
  matterDismissDecision,
  matterGet,
  matterList,
  matterSnooze,
  matterStoreAvailable,
  matterUndo,
  openMatterDeliverable,
  submitMatterDecision,
  subscribeMatterChanged,
} from '@/api/matterClient';
import {
  AlertIcon,
  ArrowRightIcon,
  AttachIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  ExternalIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LayersIcon,
  LinkIcon,
  LoaderIcon,
  LocateIcon,
  MoreIcon,
  RefreshIcon,
  ScissorsIcon,
  SearchIcon,
  SquarePenIcon,
} from '@/components/icons';
import type { Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { isTauriEnvironment } from '@/utils/browserMock';
import { copyPlainText } from '@/utils/clipboard';
import { listenWithCleanup } from '@/utils/tauriListen';
import {
  decisionsOf,
  deliverablesOf,
  type MatterDeliverable,
  type MatterDeliverableInput,
  type MatterRecord,
} from '../../../shared/types/matter';
import { useLivePlans } from './livePlans';
import { subscribeMatterFocus } from './matterFocus';
import {
  applyPendingMatterOverlay,
  clearPendingMatterOverlay,
  getPendingMatterOverlaySnapshot,
  setPendingMatterOverlay,
  subscribePendingMatterOverlay,
} from './matterPendingOverlay';
import {
  buildArtifactList,
  buildMatterViews,
  defaultPmLabels,
  getOpenDecision,
  mapMatter,
  type PmArtifact,
  type PmArtifactType,
  type PmDayGroup,
  type PmDecisionKind,
  type PmDecisionView,
  type PmEvidence,
  type PmLabels,
  type PmMatterView,
  type PmState,
  type PmTimelineNode,
} from './matterViewModel';
import './projectManagement.css';

export interface ProjectManagementPageProps {
  isActive?: boolean;
  onOpenSession?: (sessionId: string, messageId?: string) => void;
  onOpenWorkspace?: (project: Project) => void;
  onNewChat?: () => void;
}

type ViewMode = 'matters' | 'artifacts';
type EarlyFilter = 'all' | 'completed' | 'dormant' | 'stopped' | 'ended' | 'archived';
type TypeFilter = 'all' | PmArtifactType;
type LoadState = 'loading' | 'ready' | 'error';

interface DecisionUi {
  phase: 'idle' | 'busy' | 'confirming' | 'ok' | 'else' | 'fail';
  busyValue?: string;
}

interface MenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  checked?: boolean;
  onSelect: () => void;
}

interface MenuState {
  kind: 'team' | 'card' | 'drawer' | 'artifact';
  items: MenuItem[];
  anchor: DOMRect;
  triggerEl: HTMLElement | null;
}

type DialogState =
  | { kind: 'end'; matterId: string }
  | { kind: 'reopen'; matterId: string; mode: 'reopen' | 'restart' }
  | { kind: 'merge'; matterId: string }
  | { kind: 'split'; matterId: string }
  | { kind: 'preview'; artifactId: string }
  | { kind: 'conclusion'; matterId: string };

interface ToastState {
  id: number;
  message: string;
  undo?: () => void | Promise<void>;
}

interface DeferredTransaction {
  ids: string[];
  timer: number | null;
  toastId?: number;
  commit: () => Promise<MatterRecord[]>;
}

const UNDO_WINDOW_MS = 5000;

interface TeamOption {
  key: string;
  ids: Set<string>;
  label: string;
  project: Project;
}

const HIDDEN_ARTIFACTS_KEY = 'agenteam.pm.hiddenArtifacts.v1';
const MOVED_OUT_KEY = 'agenteam.pm.movedOut.v1';

function readStoredSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

function writeStoredSet(key: string, value: ReadonlySet<string>) {
  try {
    localStorage.setItem(key, JSON.stringify([...value]));
  } catch {
    /* ignore quota / privacy mode */
  }
}

function formatFullTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function typeBadgeLabel(type: PmArtifactType): string {
  switch (type) {
    case 'PR': return 'PR';
    case 'MD': return 'MD';
    case 'HTML': return 'HTML';
    case 'XLS': return 'XLS';
    default: return '发布';
  }
}

function typeClass(type: PmArtifactType): string {
  switch (type) {
    case 'PR': return 'pr';
    case 'MD': return 'doc';
    case 'HTML': return 'html';
    case 'XLS': return 'xls';
    default: return 'release';
  }
}

function statusOfState(state: PmState): { dot: string; labelKey: string } {
  switch (state) {
    case 'waiting': return { dot: 'w', labelKey: 'statusWaiting' };
    case 'running': return { dot: '', labelKey: 'statusRunning' };
    case 'completed': return { dot: 'ok', labelKey: 'statusCompleted' };
    case 'dormant': return { dot: 'z', labelKey: 'statusDormant' };
    case 'stopped': return { dot: 'z', labelKey: 'statusStopped' };
    case 'ended': return { dot: 'z', labelKey: 'statusEnded' };
    default: return { dot: 'z', labelKey: 'statusArchived' };
  }
}

function evidenceOf(evidence: PmEvidence): { key: string; className: string; icon: ReactNode } {
  switch (evidence) {
    case 'merged':
      return { key: 'artifactMerged', className: 'ev merged', icon: <GitBranchIcon size={14} /> };
    case 'verified':
      return { key: 'artifactVerified', className: 'ev ok', icon: <CheckIcon size={14} /> };
    case 'attached':
      return { key: 'artifactAttached', className: 'ev att', icon: <AttachIcon size={14} /> };
    default:
      return { key: 'artifactMissing', className: 'ev gone', icon: <AlertIcon size={14} /> };
  }
}

function isConfirmingDecisionError(error: unknown): boolean {
  if (error instanceof Error) {
    return /confirming[-_\s]?decision|confirming/i.test(error.message);
  }
  return typeof error === 'string' && /confirming[-_\s]?decision|confirming/i.test(error);
}

function mergedDeliverablesFor(source: MatterRecord, target: MatterRecord): MatterDeliverableInput[] {
  const existingIds = new Set(deliverablesOf(target).map((deliverable) => deliverable.id));
  return deliverablesOf(source)
    .filter((deliverable) => deliverable.kind !== 'summary_anchor')
    .map((deliverable) => ({
      id: `merge-${source.id}-${deliverable.id}`,
      kind: deliverable.kind,
      label: deliverable.label,
      pathOrUrl: deliverable.pathOrUrl,
      required: deliverable.required,
      version: 1,
    }))
    .filter((deliverable) => !existingIds.has(deliverable.id));
}

function archivedOptimistic(record: MatterRecord): MatterRecord {
  return {
    ...record,
    status: 'archived',
    derivedStatus: 'archived',
    section: 'earlier',
    reminderMuted: false,
    snoozedUntilMs: null,
    externalWaits: [],
    expiresAtMs: null,
    decisions: decisionsOf(record).map((decision) => (
      decision.status === 'pending' ? { ...decision, status: 'dismissed' as const } : decision
    )),
  };
}

function mergeRecordsInto(previous: MatterRecord[], records: readonly MatterRecord[]): MatterRecord[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  const next = previous.map((record) => byId.get(record.id) ?? record);
  for (const record of records) {
    if (!previous.some((item) => item.id === record.id)) next.unshift(record);
  }
  return next;
}

function menuPosition(
  rootRect: DOMRect,
  anchor: DOMRect,
  menuRect: { width: number; height: number },
): CSSProperties {
  const width = menuRect.width || 160;
  const height = menuRect.height || 40;
  const left = Math.min(Math.max(anchor.right - rootRect.left - width, 8), Math.max(8, rootRect.width - width - 8));
  const below = anchor.bottom - rootRect.top + 4;
  const top = below + height > rootRect.height - 8
    ? Math.max(8, anchor.top - rootRect.top - height - 4)
    : below;
  return { left, top };
}

function MenuPopover({
  rootRef,
  menu,
  onClose,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  menu: MenuState;
  onClose: (restoreFocus: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState<CSSProperties>({ left: 0, top: 0, visibility: 'hidden' });

  useLayoutEffect(() => {
    const root = rootRef.current;
    const el = menuRef.current;
    if (!root || !el) return;
    const rect = el.getBoundingClientRect();
    setStyle({ ...menuPosition(root.getBoundingClientRect(), menu.anchor, rect), visibility: 'visible' });
  }, [rootRef, menu]);

  useEffect(() => {
    const el = menuRef.current;
    const first = el?.querySelector<HTMLButtonElement>('button');
    first?.focus();
  }, [menu]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (menu.triggerEl?.contains(target)) return;
      menu.triggerEl?.setAttribute('aria-expanded', 'false');
      onClose(false);
    };
    document.addEventListener('mousedown', onMouseDown, true);
    return () => document.removeEventListener('mousedown', onMouseDown, true);
  }, [menu, onClose]);

  const moveFocus = (delta: number) => {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = (index + delta + buttons.length) % buttons.length;
    buttons[next].focus();
  };

  return (
    <div
      ref={menuRef}
      className="menu"
      role="menu"
      style={style}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveFocus(1);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveFocus(-1);
        } else if (event.key === 'Tab') {
          event.preventDefault();
          onClose(true);
        }
      }}
    >
      {menu.items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose(false);
            item.onSelect();
          }}
        >
          {item.icon}
          <span>{item.label}</span>
          {item.checked ? <CheckIcon size={14} className="ck" /> : null}
        </button>
      ))}
    </div>
  );
}

function EvidenceBadge({ evidence }: { evidence: PmEvidence }) {
  const { t } = useTranslation('task');
  const meta = evidenceOf(evidence);
  return (
    <span className={meta.className}>
      {meta.icon}
      {t(`matter.pm.${meta.key}`)}
    </span>
  );
}

function TypeBadge({ type }: { type: PmArtifactType }) {
  return <span className={`ty ${typeClass(type)}`}>{typeBadgeLabel(type)}</span>;
}

export default function ProjectManagementPage(props: ProjectManagementPageProps) {
  const { t } = useTranslation('task');
  const { projects } = useConfig();
  const employees = useEmployees();
  const livePlans = useLivePlans();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const drawerTriggerRef = useRef<HTMLElement | null>(null);
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const freeCardRef = useRef<HTMLElement | null>(null);
  const freeRestoreFocusRef = useRef(false);
  const composingRef = useRef(false);
  const aliveRef = useRef(true);
  const submittingRef = useRef(0);
  const timersRef = useRef<Set<number>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const drawerIdRef = useRef<string | null>(null);
  const deferredRef = useRef<DeferredTransaction[]>([]);
  const inFlightRef = useRef(new Map<DeferredTransaction, Promise<boolean>>());
  const pendingOverlay = useSyncExternalStore(
    subscribePendingMatterOverlay,
    getPendingMatterOverlaySnapshot,
    getPendingMatterOverlaySnapshot,
  );

  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [matters, setMatters] = useState<MatterRecord[]>([]);
  const [detailRecord, setDetailRecord] = useState<{ id: string; record: MatterRecord } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [view, setView] = useState<ViewMode>('matters');
  const [teamFilter, setTeamFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [earlyOpen, setEarlyOpen] = useState(false);
  const [earlyFilter, setEarlyFilter] = useState<EarlyFilter>('all');
  const [runAll, setRunAll] = useState(false);
  const [doneAll, setDoneAll] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  const [procOpen, setProcOpen] = useState(false);
  const [freeFor, setFreeFor] = useState<string | null>(null);
  const [freeText, setFreeText] = useState('');
  const [decisionUi, setDecisionUi] = useState<Record<string, DecisionUi>>({});
  const [leavingIds, setLeavingIds] = useState<Set<string>>(new Set());
  const [newIds, setNewIds] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogInput, setDialogInput] = useState('');
  const [dialogPick, setDialogPick] = useState('');
  const [dialogChecked, setDialogChecked] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<ToastState | null>(null);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => readStoredSet(HIDDEN_ARTIFACTS_KEY));
  const [movedOut, setMovedOut] = useState<Set<string>>(() => readStoredSet(MOVED_OUT_KEY));

  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      if (aliveRef.current) fn();
    }, ms);
    timersRef.current.add(id);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const timers = timersRef.current;
    return () => {
      aliveRef.current = false;
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const labels = useMemo<PmLabels>(() => {
    const tx = (key: string, options?: Record<string, unknown>) => String(t(key, options));
    return {
      ...defaultPmLabels,
      fallbackTitle: tx('matter.pm.labelFallbackTitle'),
      fallbackDecisionPrompt: tx('matter.pm.labelFallbackDecisionPrompt'),
      fallbackOwnerName: tx('matter.pm.labelFallbackOwnerName'),
      yesterday: tx('matter.pm.yesterday'),
      received: tx('matter.pm.labelReceived'),
      assigned: (name) => tx('matter.pm.labelAssigned', { name }),
      waitingPrompt: (kind: PmDecisionKind, prompt: string) => tx(
        kind === 'perm'
          ? 'matter.pm.labelWaitPerm'
          : kind === 'fail'
            ? 'matter.pm.labelWaitFail'
            : 'matter.pm.labelWaitChoose',
        { prompt },
      ),
      progress: (text) => tx('matter.pm.labelProgress', { text }),
      completedReply: tx('matter.pm.labelCompletedReply'),
      delivered: (names) => tx('matter.pm.labelDelivered', { names }),
      ended: tx('matter.pm.labelEnded'),
      endedReadOnly: tx('matter.pm.labelEnded'),
      archived: tx('matter.pm.labelArchived'),
      dormant: tx('matter.pm.labelDormant'),
      stopped: tx('matter.pm.labelStopped'),
      inProgress: tx('matter.pm.labelInProgress'),
      youAnswered: (answer) => tx('matter.pm.labelYouAnswered', { answer }),
      justNow: tx('matter.pm.labelJustNow'),
      minutes: (n) => tx('matter.pm.labelMinutes', { n }),
      hours: (n) => tx('matter.pm.labelHours', { n }),
      days: (n) => tx('matter.pm.labelDays', { n }),
      stepsProgress: (completed, total) => tx('matter.pm.stepsProgress', { completed, total }),
      confirmingResultTag: tx('matter.pm.confirmingResultTag'),
      conclusionOnlyTag: tx('matter.pm.conclusionOnlyTag'),
      traceTurnStarted: tx('matter.pm.traceTurnStarted'),
      traceDispatch: tx('matter.pm.traceDispatch'),
      traceCrossTeamDispatch: tx('matter.pm.traceCrossTeamDispatch'),
      traceGoal: tx('matter.pm.traceGoal'),
      traceFinalReply: tx('matter.pm.traceFinalReply'),
      traceFailed: tx('matter.pm.traceFailed'),
    };
  }, [t]);

  const employeeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const employee of employees ?? []) {
      if (employee?.id && employee?.name) map.set(employee.id, employee.name);
    }
    return map;
  }, [employees]);

  const teams = useMemo<TeamOption[]>(() => {
    const list: TeamOption[] = [];
    for (const project of projects) {
      if (project.hidden || project.internal) continue;
      const ids = new Set<string>([project.id]);
      if (project.agentId) ids.add(project.agentId);
      list.push({
        key: project.id,
        ids,
        label: project.displayName || project.name || project.id,
        project,
      });
    }
    return list;
  }, [projects]);

  const activeTeam = useMemo(
    () => (teamFilter === 'all' ? null : teams.find((team) => team.key === teamFilter) ?? null),
    [teamFilter, teams],
  );

  const inTeam = useCallback((teamId: string): boolean => {
    if (!activeTeam) return true;
    return activeTeam.ids.has(teamId);
  }, [activeTeam]);

  const fetchDrawerDetail = useCallback(async (id: string) => {
    if (!matterStoreAvailable()) return;
    const seq = ++detailSeqRef.current;
    try {
      const record = await matterGet(id);
      if (!aliveRef.current || detailSeqRef.current !== seq || drawerIdRef.current !== id) return;
      if (record && typeof record === 'object') {
        setDetailRecord({ id, record });
      }
    } catch {
      // Fall back quietly to the list projection if detail fetch fails.
    }
  }, []);

  const load = useCallback(async (mode: 'initial' | 'silent' | 'retry') => {
    const seq = ++loadSeqRef.current;
    if (!matterStoreAvailable()) {
      setMatters([]);
      setLoadState('ready');
      return;
    }
    if (mode !== 'silent') setLoadState('loading');
    try {
      const list = await matterList(true);
      if (!aliveRef.current || loadSeqRef.current !== seq) return;
      setMatters(Array.isArray(list) ? list : []);
      setNowMs(Date.now());
      setLoadState('ready');
      if (mode === 'silent' && drawerIdRef.current) {
        void fetchDrawerDetail(drawerIdRef.current);
      }
    } catch {
      if (!aliveRef.current || loadSeqRef.current !== seq) return;
      setLoadState('error');
    }
  }, [fetchDrawerDetail]);

  useEffect(() => {
    drawerIdRef.current = drawerId;
    if (!drawerId) {
      detailSeqRef.current += 1;
      setDetailRecord(null);
      return;
    }
    setDetailRecord((prev) => (prev?.id === drawerId ? prev : null));
    void fetchDrawerDetail(drawerId);
  }, [drawerId, fetchDrawerDetail]);

  useEffect(() => {
    void load('initial');
  }, [load]);

  useEffect(() => {
    const unsubscribe = subscribeMatterChanged(() => {
      if (submittingRef.current > 0) return;
      void load('silent');
    });
    const onFocus = () => {
      if (submittingRef.current > 0) return;
      void load('silent');
    };
    window.addEventListener('focus', onFocus);
    const controller = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:changed', () => {
        if (submittingRef.current > 0) return;
        void load('silent');
      }, controller.signal);
    }
    const unsubscribeFocus = subscribeMatterFocus((matterId) => {
      setView('matters');
      setDrawerId(matterId);
      setTreeOpen(false);
      setProcOpen(false);
    });
    return () => {
      controller.abort();
      unsubscribe();
      unsubscribeFocus();
      window.removeEventListener('focus', onFocus);
    };
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const effectiveMatters = useMemo(
    () => applyPendingMatterOverlay(matters, pendingOverlay),
    [matters, pendingOverlay],
  );

  const visibleRecords = useMemo(
    () => effectiveMatters.filter((matter) => !movedOut.has(matter.id)),
    [effectiveMatters, movedOut],
  );

  const teamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      const label = (project.displayName || project.name || '').trim();
      if (!label) continue;
      if (project.id) map.set(project.id, label);
      if (project.agentId) map.set(project.agentId, label);
    }
    return map;
  }, [projects]);

  const viewCtx = useMemo(() => ({
    nowMs,
    employeeNameById,
    teamNameById,
    fallbackOwnerName: labels.fallbackOwnerName,
    hiddenArtifactKeys: hiddenKeys,
    livePlans,
    labels,
  }), [nowMs, employeeNameById, teamNameById, labels, hiddenKeys, livePlans]);

  const views = useMemo(
    () => buildMatterViews(visibleRecords, viewCtx),
    [visibleRecords, viewCtx],
  );

  const artifacts = useMemo(
    () => buildArtifactList(views, { nowMs, hiddenArtifactKeys: hiddenKeys }),
    [views, nowMs, hiddenKeys],
  );

  const drawerView = useMemo(() => {
    if (!drawerId) return null;
    if (detailRecord && detailRecord.id === drawerId && !movedOut.has(drawerId)) {
      const overlaid = applyPendingMatterOverlay([detailRecord.record], pendingOverlay)[0];
      const mapped = overlaid ? mapMatter(overlaid, viewCtx) : null;
      if (mapped) return mapped;
    }
    return views.find((v) => v.id === drawerId) ?? null;
  }, [drawerId, detailRecord, movedOut, pendingOverlay, viewCtx, views]);

  useEffect(() => {
    if (drawerId) closeBtnRef.current?.focus();
  }, [drawerId]);

  useEffect(() => {
    if (freeFor) {
      freeCardRef.current?.querySelector<HTMLInputElement>('.reply input')?.focus();
      return;
    }
    if (!freeRestoreFocusRef.current) return;
    freeRestoreFocusRef.current = false;
    const card = freeCardRef.current;
    if (!card) return;
    const other = Array.from(card.querySelectorAll<HTMLButtonElement>('.acts button'))
      .find((button) => button.textContent === t('matter.pm.other'));
    other?.focus();
  }, [freeFor, t]);

  const showToast = useCallback((message: string, undo?: () => void | Promise<void>) => {
    toastSeqRef.current += 1;
    const id = toastSeqRef.current;
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast({ id, message, undo });
    toastTimerRef.current = window.setTimeout(() => {
      if (!aliveRef.current) return;
      setToast((current) => (current?.id === id ? null : current));
    }, UNDO_WINDOW_MS);
    return id;
  }, []);

  const applyMatter = useCallback((record: MatterRecord) => {
    setMatters((prev) => {
      const exists = prev.some((r) => r.id === record.id);
      if (!exists) return [record, ...prev];
      return prev.map((r) => (r.id === record.id ? record : r));
    });
    setDetailRecord((prev) => (prev && prev.id === record.id ? { id: record.id, record } : prev));
  }, []);

  const commitDeferred = useCallback((tx: DeferredTransaction, clearToastId?: number): Promise<boolean> => {
    const existing = inFlightRef.current.get(tx);
    if (existing) return existing;
    if (!deferredRef.current.includes(tx)) return Promise.resolve(true);
    deferredRef.current = deferredRef.current.filter((item) => item !== tx);
    if (tx.timer !== null) {
      window.clearTimeout(tx.timer);
      tx.timer = null;
    }
    const toastId = clearToastId ?? tx.toastId;
    if (toastId !== undefined && aliveRef.current) {
      setToast((current) => (current?.id === toastId ? null : current));
    }
    const run = (async () => {
      try {
        const committed = await tx.commit();
        clearPendingMatterOverlay(tx.ids);
        if (!aliveRef.current) return false;
        setMatters((prev) => mergeRecordsInto(prev, committed));
        setDetailRecord((prev) => {
          if (!prev) return prev;
          const updated = committed.find((item) => item.id === prev.id);
          return updated ? { id: updated.id, record: updated } : prev;
        });
        setNowMs(Date.now());
        return true;
      } catch (error) {
        clearPendingMatterOverlay(tx.ids);
        if (!aliveRef.current) return false;
        void load('silent');
        showToast(
          isConfirmingDecisionError(error)
            ? t('matter.pm.toastConfirmingPending')
            : t('matter.pm.toastActionFailed'),
        );
        return false;
      } finally {
        inFlightRef.current.delete(tx);
      }
    })();
    inFlightRef.current.set(tx, run);
    return run;
  }, [load, showToast, t]);

  const flushDeferred = useCallback(async (ids?: readonly string[]): Promise<boolean> => {
    let allOk = true;
    for (;;) {
      const inFlight = Array.from(inFlightRef.current.entries())
        .filter(([tx]) => !ids || tx.ids.some((id) => ids.includes(id)))
        .map(([, promise]) => promise);
      if (inFlight.length > 0) {
        const results = await Promise.all(inFlight);
        if (results.some((ok) => !ok)) allOk = false;
        continue;
      }
      const next = ids
        ? deferredRef.current.find((tx) => tx.ids.some((id) => ids.includes(id)))
        : deferredRef.current[0];
      if (!next) break;
      const ok = await commitDeferred(next);
      if (!ok) allOk = false;
    }
    return allOk;
  }, [commitDeferred]);

  const scheduleDeferred = useCallback((
    message: string,
    optimistic: MatterRecord[],
    commit: () => Promise<MatterRecord[]>,
  ) => {
    const ids = optimistic.map((record) => record.id);
    setPendingMatterOverlay(optimistic);
    const tx: DeferredTransaction = { ids, timer: null, commit };
    deferredRef.current = [...deferredRef.current, tx];
    const undo = () => {
      if (!deferredRef.current.includes(tx)) return;
      deferredRef.current = deferredRef.current.filter((item) => item !== tx);
      if (tx.timer !== null) {
        window.clearTimeout(tx.timer);
        tx.timer = null;
      }
      clearPendingMatterOverlay(ids);
    };
    const toastId = showToast(message, undo);
    tx.toastId = toastId;
    tx.timer = window.setTimeout(() => {
      if (!deferredRef.current.includes(tx)) return;
      void commitDeferred(tx, toastId);
    }, UNDO_WINDOW_MS);
  }, [commitDeferred, showToast]);

  const flushDeferredRef = useRef(flushDeferred);
  flushDeferredRef.current = flushDeferred;

  const wasActiveRef = useRef(props.isActive !== false);
  useEffect(() => {
    const active = props.isActive !== false;
    if (wasActiveRef.current && !active) {
      void flushDeferredRef.current();
    }
    wasActiveRef.current = active;
  }, [props.isActive]);

  useEffect(() => {
    const onPageHide = () => {
      void flushDeferredRef.current();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      void flushDeferredRef.current();
    };
  }, []);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenu((current) => {
      if (restoreFocus && current?.triggerEl) {
        current.triggerEl.setAttribute('aria-expanded', 'false');
        current.triggerEl.focus();
      }
      return null;
    });
  }, []);

  const openMenu = useCallback((
    kind: MenuState['kind'],
    triggerEl: HTMLElement,
    items: MenuItem[],
  ) => {
    setMenu((current) => {
      if (current && current.triggerEl === triggerEl) {
        triggerEl.setAttribute('aria-expanded', 'false');
        return null;
      }
      current?.triggerEl?.setAttribute('aria-expanded', 'false');
      triggerEl.setAttribute('aria-expanded', 'true');
      return { kind, items, anchor: triggerEl.getBoundingClientRect(), triggerEl };
    });
  }, []);

  const closeDialog = useCallback((restoreFocus = true) => {
    setDialog(null);
    setDialogInput('');
    setDialogPick('');
    setDialogChecked(new Set());
    const trigger = dialogTriggerRef.current;
    dialogTriggerRef.current = null;
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus();
  }, []);

  const openDialog = useCallback((next: DialogState, triggerEl?: HTMLElement | null) => {
    dialogTriggerRef.current = triggerEl ?? null;
    setDialogInput('');
    setDialogPick('');
    setDialogChecked(new Set());
    setDialog(next);
  }, []);

  useEffect(() => {
    if (!dialog) return;
    const el = dialogRef.current;
    const target = el?.querySelector<HTMLElement>('[data-autofocus], button:not(:disabled), textarea, input');
    target?.focus();
  }, [dialog]);

  const closeDrawer = useCallback(() => {
    setDrawerId(null);
    setTreeOpen(false);
    setProcOpen(false);
    const trigger = drawerTriggerRef.current;
    drawerTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      window.setTimeout(() => trigger.focus(), 0);
    }
  }, []);

  const openDrawer = useCallback((id: string, triggerEl?: HTMLElement | null) => {
    if (drawerId === id) return;
    setTreeOpen(false);
    setProcOpen(false);
    setDrawerId(id);
    drawerTriggerRef.current = triggerEl ?? null;
  }, [drawerId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || composingRef.current) return;
      if (event.key === 'Escape') {
        if (menu) {
          event.preventDefault();
          closeMenu(true);
          return;
        }
        if (dialog) {
          event.preventDefault();
          closeDialog(true);
          return;
        }
        if (freeFor) {
          event.preventDefault();
          freeRestoreFocusRef.current = true;
          setFreeFor(null);
          setFreeText('');
          return;
        }
        if (query) {
          event.preventDefault();
          setQuery('');
          searchRef.current?.focus();
          return;
        }
        if (drawerId) {
          event.preventDefault();
          closeDrawer();
        }
        return;
      }
      if (event.key === 'Tab' && dialog && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menu, dialog, freeFor, query, drawerId, closeMenu, closeDialog, closeDrawer]);

  const applyHiddenKeys = useCallback((next: Set<string>) => {
    setHiddenKeys(next);
    writeStoredSet(HIDDEN_ARTIFACTS_KEY, next);
  }, []);

  const applyMovedOut = useCallback((next: Set<string>) => {
    setMovedOut(next);
    writeStoredSet(MOVED_OUT_KEY, next);
  }, []);

  const openChat = useCallback((viewItem: PmMatterView) => {
    if (!viewItem.chat?.sessionId) return;
    props.onOpenSession?.(viewItem.chat.sessionId, viewItem.chat.messageId);
  }, [props]);

  const openDecisionChat = useCallback((viewItem: PmMatterView) => {
    const decision = viewItem.decision?.decision;
    if (!decision) {
      openChat(viewItem);
      return;
    }
    const sessionId = decision.sourceSessionId?.trim() || viewItem.record.sourceAnchor.sessionId;
    if (!sessionId) return;
    const messageId = sessionId === viewItem.record.sourceAnchor.sessionId
      ? viewItem.record.sourceAnchor.messageId || undefined
      : undefined;
    props.onOpenSession?.(sessionId, messageId);
  }, [openChat, props]);

  const markNew = useCallback((id: string) => {
    setNewIds((prev) => new Set(prev).add(id));
    later(() => {
      setNewIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }, 1700);
  }, [later]);

  const finishDecision = useCallback((
    matterId: string,
    outcome: 'ok' | 'else',
    options?: { updatedMatter?: MatterRecord; replaceList?: MatterRecord[] },
  ) => {
    later(() => {
      setLeavingIds((prev) => new Set(prev).add(matterId));
      later(() => {
        setDecisionUi((prev) => {
          const next = { ...prev };
          delete next[matterId];
          return next;
        });
        setLeavingIds((prev) => {
          if (!prev.has(matterId)) return prev;
          const next = new Set(prev);
          next.delete(matterId);
          return next;
        });
        if (options?.replaceList) {
          setMatters(options.replaceList);
        } else if (options?.updatedMatter) {
          applyMatter(options.updatedMatter);
        }
        if (outcome === 'ok') setFreeFor(null);
        markNew(matterId);
        submittingRef.current = Math.max(0, submittingRef.current - 1);
      }, 200);
    }, 600);
  }, [applyMatter, later, markNew]);

  const answerDecision = useCallback(async (
    viewItem: PmMatterView,
    decision: PmDecisionView,
    answer: string,
  ) => {
    const current = decisionUi[viewItem.id];
    if (current && (current.phase === 'busy' || current.phase === 'confirming' || current.phase === 'ok' || current.phase === 'else')) return;
    submittingRef.current += 1;
    setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'busy', busyValue: answer } }));
    const flushed = await flushDeferred([viewItem.id]);
    if (!flushed) {
      if (!aliveRef.current) return;
      setDecisionUi((prev) => {
        const next = { ...prev };
        delete next[viewItem.id];
        return next;
      });
      submittingRef.current = Math.max(0, submittingRef.current - 1);
      return;
    }
    let latest: MatterRecord;
    try {
      latest = await matterGet(viewItem.id);
    } catch {
      if (!aliveRef.current) return;
      setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'fail' } }));
      submittingRef.current = Math.max(0, submittingRef.current - 1);
      return;
    }
    if (!aliveRef.current) return;
    if (latest.status === 'archived') {
      setMatters((prev) => mergeRecordsInto(prev, [latest]));
      setDecisionUi((prev) => {
        const next = { ...prev };
        delete next[viewItem.id];
        return next;
      });
      submittingRef.current = Math.max(0, submittingRef.current - 1);
      return;
    }
    const latestDecision = decisionsOf(latest).find((item) => item.decisionId === decision.decision.decisionId) ?? decision.decision;
    let result: Awaited<ReturnType<typeof submitMatterDecision>>;
    try {
      result = await submitMatterDecision({
        matter: latest,
        decision: latestDecision,
        answer,
      });
    } catch {
      if (!aliveRef.current) return;
      let latestList: MatterRecord[] | null = null;
      try {
        latestList = await matterList(true);
      } catch {
        latestList = null;
      }
      if (!aliveRef.current) return;
      const latest = latestList?.find((r) => r.id === viewItem.id) ?? null;
      const openDecision = latest ? getOpenDecision(latest) : undefined;
      const sameDecision = openDecision?.decisionId === decision.decision.decisionId;
      const awaitingReceipt = Boolean(
        latest
        && latest.status === 'needs_me'
        && latest.section !== 'earlier'
        && !latest.reminderMuted
        && !latest.legacyHistory
        && sameDecision
        && openDecision?.status === 'confirming',
      );
      if (latestList && latest && awaitingReceipt) {
        setMatters(latestList);
        setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'confirming', busyValue: answer } }));
        submittingRef.current = Math.max(0, submittingRef.current - 1);
        return;
      }
      const stillOpen = Boolean(
        latest
        && latest.status === 'needs_me'
        && latest.section !== 'earlier'
        && !latest.reminderMuted
        && sameDecision
        && openDecision?.status === 'pending',
      );
      if (latestList && latest && !stillOpen) {
        setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'else' } }));
        finishDecision(viewItem.id, 'else', { replaceList: latestList });
      } else {
        setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'fail' } }));
        submittingRef.current = Math.max(0, submittingRef.current - 1);
      }
      return;
    }
    if (!aliveRef.current) return;
    if (result.status === 'resolved') {
      setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'ok' } }));
      finishDecision(viewItem.id, 'ok', { updatedMatter: result.matter });
    } else {
      // Server claimed the answer and is still awaiting a verified receipt; keep it disabled instead of showing failure.
      setDecisionUi((prev) => ({ ...prev, [viewItem.id]: { phase: 'confirming', busyValue: answer } }));
      submittingRef.current = Math.max(0, submittingRef.current - 1);
      try {
        const list = await matterList(true);
        if (aliveRef.current) setMatters(list);
      } catch {
        /* keep local state */
      }
    }
  }, [decisionUi, finishDecision, flushDeferred]);

  const snoozeMatter = useCallback(async (viewItem: PmMatterView, untilMs: number | null, announce: boolean) => {
    const flushed = await flushDeferred([viewItem.id]);
    if (!flushed) return;
    let latest: MatterRecord;
    try {
      latest = await matterGet(viewItem.id);
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
      return;
    }
    if (latest.status === 'archived') {
      applyMatter(latest);
      return;
    }
    try {
      const updated = await matterSnooze({
        id: latest.id,
        expectedRevision: latest.revision,
        snoozedUntilMs: untilMs,
      });
      applyMatter(updated);
      if (announce) {
        showToast(t('matter.pm.toastSnoozed'), async () => {
          try {
            const latest = await matterGet(updated.id);
            if (latest.status === 'archived') return;
            const restored = await matterSnooze({
              id: latest.id,
              expectedRevision: latest.revision,
              snoozedUntilMs: null,
            });
            applyMatter(restored);
          } catch {
            showToast(t('matter.pm.toastActionFailed'));
          }
        });
      }
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
    }
  }, [applyMatter, flushDeferred, showToast, t]);

  const archiveLatest = useCallback(async (id: string): Promise<MatterRecord> => {
    let current = await matterGet(id);
    if (current.status === 'archived') return current;
    if (decisionsOf(current).some((d) => d.status === 'confirming')) {
      throw new Error('confirming-decision');
    }
    for (;;) {
      const pending = decisionsOf(current).find((d) => d.status === 'pending');
      if (!pending) break;
      current = await matterDismissDecision({
        id: current.id,
        expectedRevision: current.revision,
        decisionId: pending.decisionId,
      });
      if (current.status === 'archived') return current;
    }
    return matterArchive({ id: current.id, expectedRevision: current.revision });
  }, []);

  const endMatterFlow = useCallback(async (viewItem: PmMatterView, toastKey: string) => {
    if (!(await flushDeferred())) return;
    let fresh: MatterRecord;
    try {
      fresh = await matterGet(viewItem.id);
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
      return;
    }
    if (drawerId === viewItem.id) setDrawerId(null);
    if (fresh.status === 'archived') {
      applyMatter(fresh);
      return;
    }
    scheduleDeferred(
      t(`matter.pm.${toastKey}`),
      [archivedOptimistic(fresh)],
      async () => [await archiveLatest(fresh.id)],
    );
  }, [applyMatter, archiveLatest, drawerId, flushDeferred, scheduleDeferred, showToast, t]);

  const createManualMatter = useCallback(async (input: {
    title: string;
    instructions: string;
    viewItem: PmMatterView;
    toastKey: string;
  }) => {
    try {
      const created = await matterCreate({
        expectedRevision: 0,
        title: input.title,
        progressSummary: input.instructions,
        ownerEmployeeId: input.viewItem.record.ownerEmployeeId,
        participantEmployeeIds: [],
        initiativeId: null,
        requireHumanAcceptance: false,
        teamId: input.viewItem.record.teamId,
        workspaceId: input.viewItem.record.workspaceId,
        sourceAnchor: {
          sourceKind: 'manual',
          channelKind: 'desktop',
          sessionId: '',
          messageId: '',
          turnId: '',
          quote: input.instructions,
        },
      });
      applyMatter(created);
      showToast(t(`matter.pm.${input.toastKey}`), async () => {
        try {
          await matterUndo({ id: created.id, expectedRevision: created.revision, targetRevision: 1 });
          setMatters((prev) => prev.filter((r) => r.id !== created.id));
        } catch {
          showToast(t('matter.pm.toastActionFailed'));
        }
      });
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
    }
  }, [applyMatter, showToast, t]);

  const archiveAction = useCallback(async (viewItem: PmMatterView) => {
    if (!(await flushDeferred())) return;
    let fresh: MatterRecord;
    try {
      fresh = await matterGet(viewItem.id);
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
      return;
    }
    if (fresh.status === 'archived') {
      applyMatter(fresh);
      return;
    }
    scheduleDeferred(
      t('matter.pm.toastArchived'),
      [archivedOptimistic(fresh)],
      async () => [await archiveLatest(fresh.id)],
    );
  }, [applyMatter, archiveLatest, flushDeferred, scheduleDeferred, showToast, t]);

  const resumeDormant = useCallback(async (viewItem: PmMatterView) => {
    await createManualMatter({
      title: viewItem.title,
      instructions: t('matter.pm.toastContinued'),
      viewItem,
      toastKey: 'toastContinued',
    });
  }, [createManualMatter, t]);

  const openArtifactPreview = useCallback((artifact: PmArtifact, triggerEl?: HTMLElement | null) => {
    openDialog({ kind: 'preview', artifactId: artifact.hiddenKey }, triggerEl);
  }, [openDialog]);

  const relocateArtifact = useCallback(async (deliverable: MatterDeliverable) => {
    try {
      const result = await openMatterDeliverable(deliverable);
      if (result.ok) {
        showToast(t('matter.pm.toastRelocated'));
        void load('silent');
      } else {
        showToast(t('matter.pm.toastRelocateFailed'));
      }
    } catch {
      showToast(t('matter.pm.toastRelocateFailed'));
    }
  }, [load, showToast, t]);

  const copyArtifactLink = useCallback(async (artifact: PmArtifact) => {
    try {
      await copyPlainText(artifact.pathOrUrl);
      showToast(t('matter.pm.toastCopied'));
    } catch {
      showToast(t('matter.pm.toastCopyFailed'));
    }
  }, [showToast, t]);

  const hideArtifact = useCallback((artifact: PmArtifact) => {
    if (hiddenKeys.has(artifact.hiddenKey)) return;
    const next = new Set(hiddenKeys);
    next.add(artifact.hiddenKey);
    applyHiddenKeys(next);
    showToast(t('matter.pm.toastArtifactRemoved'), () => {
      const restored = new Set(hiddenKeys);
      restored.delete(artifact.hiddenKey);
      applyHiddenKeys(restored);
    });
  }, [applyHiddenKeys, hiddenKeys, showToast, t]);

  const openArtifactMenu = useCallback((artifact: PmArtifact, triggerEl: HTMLElement) => {
    if (artifact.evidence === 'missing') {
      openMenu('artifact', triggerEl, [
        {
          key: 'relocate',
          label: t('matter.pm.relocate'),
          icon: <LocateIcon size={16} />,
          onSelect: () => { void relocateArtifact(artifact.deliverable); },
        },
        {
          key: 'hide',
          label: t('matter.pm.moveOutArtifact'),
          icon: <CloseIcon size={16} />,
          onSelect: () => hideArtifact(artifact),
        },
      ]);
      return;
    }
    const items: MenuItem[] = [
      {
        key: 'open',
        label: t('matter.pm.open'),
        icon: <ExternalIcon size={16} />,
        onSelect: () => openArtifactPreview(artifact, triggerEl),
      },
    ];
    if (artifact.type !== 'PR' && artifact.type !== '发布') {
      items.push({
        key: 'locate',
        label: t('matter.pm.locateFile'),
        icon: <FolderOpenIcon size={16} />,
        onSelect: () => { void relocateArtifact(artifact.deliverable); },
      });
    }
    items.push(
      {
        key: 'copy',
        label: t('matter.pm.copyLink'),
        icon: <LinkIcon size={16} />,
        onSelect: () => { void copyArtifactLink(artifact); },
      },
      {
        key: 'hide',
        label: t('matter.pm.moveOutArtifact'),
        icon: <CloseIcon size={16} />,
        onSelect: () => hideArtifact(artifact),
      },
    );
    openMenu('artifact', triggerEl, items);
  }, [copyArtifactLink, hideArtifact, openArtifactPreview, openMenu, relocateArtifact, t]);

  const removeWaitingMatter = useCallback(async (viewItem: PmMatterView) => {
    await endMatterFlow(viewItem, 'toastRemoved');
  }, [endMatterFlow]);

  const openCardMenu = useCallback((viewItem: PmMatterView, triggerEl: HTMLElement) => {
    const items: MenuItem[] = [
      {
        key: 'snooze',
        label: t('matter.pm.menuSnooze'),
        icon: <ClockIcon size={16} />,
        onSelect: () => { void snoozeMatter(viewItem, Date.now() + 60 * 60_000, true); },
      },
      {
        key: 'remove',
        label: t('matter.pm.menuRemove'),
        icon: <CloseIcon size={16} />,
        onSelect: () => { void removeWaitingMatter(viewItem); },
      },
    ];
    openMenu('card', triggerEl, items);
  }, [openMenu, removeWaitingMatter, snoozeMatter, t]);

  const openDrawerMenu = useCallback((viewItem: PmMatterView, triggerEl: HTMLElement) => {
    const items: MenuItem[] = [];
    if (viewItem.state === 'waiting' && !viewItem.later) {
      items.push({
        key: 'snooze',
        label: t('matter.pm.menuSnooze'),
        icon: <ClockIcon size={16} />,
        onSelect: () => { void snoozeMatter(viewItem, Date.now() + 60 * 60_000, true); },
      });
    }
    items.push(
      {
        key: 'merge',
        label: t('matter.pm.menuMerge'),
        icon: <LayersIcon size={16} />,
        onSelect: () => openDialog({ kind: 'merge', matterId: viewItem.id }, triggerEl),
      },
      {
        key: 'split',
        label: t('matter.pm.menuSplit'),
        icon: <ScissorsIcon size={16} />,
        onSelect: () => openDialog({ kind: 'split', matterId: viewItem.id }, triggerEl),
      },
      {
        key: 'remove',
        label: t('matter.pm.menuRemove'),
        icon: <CloseIcon size={16} />,
        onSelect: () => { void removeWaitingMatter(viewItem); },
      },
    );
    openMenu('drawer', triggerEl, items);
  }, [openDialog, openMenu, removeWaitingMatter, snoozeMatter, t]);

  const selectTeam = useCallback((key: string) => {
    setTeamFilter(key);
    setRunAll(false);
    setDoneAll(false);
    if (drawerId) {
      const target = key === 'all' ? teams : teams.filter((team) => team.key === key);
      const ids = new Set<string>();
      for (const team of target) {
        for (const id of team.ids) ids.add(id);
      }
      const record = matters.find((m) => m.id === drawerId);
      if (record && !ids.has(record.teamId)) {
        setDrawerId(null);
        setTreeOpen(false);
        setProcOpen(false);
      }
    }
  }, [drawerId, matters, teams]);

  const openTeamMenu = useCallback((triggerEl: HTMLElement) => {
    const items: MenuItem[] = [
      {
        key: 'all',
        label: t('matter.pm.allTeams'),
        checked: teamFilter === 'all',
        onSelect: () => selectTeam('all'),
      },
      ...teams.map((team) => ({
        key: team.key,
        label: team.label,
        checked: teamFilter === team.key,
        onSelect: () => selectTeam(team.key),
      })),
    ];
    openMenu('team', triggerEl, items);
  }, [openMenu, selectTeam, t, teamFilter, teams]);

  const openEndDialog = useCallback((viewItem: PmMatterView, triggerEl?: HTMLElement | null) => {
    openDialog({ kind: 'end', matterId: viewItem.id }, triggerEl);
  }, [openDialog]);

  const confirmEndHide = useCallback(() => {
    if (!dialog || dialog.kind !== 'end') return;
    const viewItem = views.find((v) => v.id === dialog.matterId);
    closeDialog(false);
    if (!viewItem) return;
    const next = new Set(movedOut);
    next.add(viewItem.id);
    applyMovedOut(next);
    if (drawerId === viewItem.id) setDrawerId(null);
    showToast(t('matter.pm.toastHidden'), () => {
      const restored = new Set(movedOut);
      restored.delete(viewItem.id);
      applyMovedOut(restored);
    });
  }, [applyMovedOut, closeDialog, dialog, drawerId, movedOut, showToast, t, views]);

  const confirmEndStop = useCallback(async () => {
    if (!dialog || dialog.kind !== 'end') return;
    const viewItem = views.find((v) => v.id === dialog.matterId);
    closeDialog(false);
    if (!viewItem) return;
    await endMatterFlow(viewItem, 'toastEnded');
  }, [closeDialog, dialog, endMatterFlow, views]);

  const confirmReopen = useCallback(async () => {
    if (!dialog || dialog.kind !== 'reopen') return;
    const instructions = dialogInput.trim();
    if (!instructions) return;
    const viewItem = views.find((v) => v.id === dialog.matterId);
    closeDialog(false);
    if (!viewItem) return;
    await createManualMatter({
      title: viewItem.title,
      instructions,
      viewItem,
      toastKey: dialog.mode === 'restart' ? 'toastRestarted' : 'toastReopened',
    });
  }, [closeDialog, createManualMatter, dialog, dialogInput, views]);

  const confirmSplit = useCallback(async () => {
    if (!dialog || dialog.kind !== 'split') return;
    const viewItem = views.find((v) => v.id === dialog.matterId);
    if (!viewItem || dialogChecked.size === 0) return;
    const nodes = viewItem.timeline.slice(1);
    const selected = nodes.filter((_, index) => dialogChecked.has(String(index))).map((node) => node.text);
    if (selected.length === 0) return;
    closeDialog(false);
    await createManualMatter({
      title: `${viewItem.title}（${t('matter.pm.splitTitle')}）`,
      instructions: selected.join('；'),
      viewItem,
      toastKey: 'toastSplit',
    });
  }, [closeDialog, createManualMatter, dialog, dialogChecked, t, views]);

  const confirmMerge = useCallback(async () => {
    if (!dialog || dialog.kind !== 'merge') return;
    const sourceId = dialog.matterId;
    const targetId = dialogPick;
    if (!sourceId || !targetId || sourceId === targetId) return;
    closeDialog(false);
    if (!(await flushDeferred())) return;
    let sourceFresh: MatterRecord;
    let targetFresh: MatterRecord;
    try {
      [sourceFresh, targetFresh] = await Promise.all([
        matterGet(sourceId),
        matterGet(targetId),
      ]);
    } catch {
      showToast(t('matter.pm.toastActionFailed'));
      return;
    }
    const mergedDeliverables = mergedDeliverablesFor(sourceFresh, targetFresh);
    const targetOptimistic: MatterRecord = {
      ...targetFresh,
      deliverables: [
        ...deliverablesOf(targetFresh),
        ...mergedDeliverables.map((deliverable) => ({
          ...deliverable,
          verificationStatus: 'attached' as const,
          verifiedAtMs: null,
          verifiedSizeBytes: null,
        })),
      ],
    };
    if (drawerId === sourceFresh.id) {
      setDrawerId(targetFresh.id);
      setTreeOpen(false);
      setProcOpen(false);
    }
    scheduleDeferred(
      t('matter.pm.toastMerged'),
      [targetOptimistic, archivedOptimistic(sourceFresh)],
      async () => {
        const latestSource = await matterGet(sourceFresh.id);
        let latestTarget = await matterGet(targetFresh.id);
        if (decisionsOf(latestSource).some((decision) => decision.status === 'confirming')) {
          throw new Error('confirming-decision');
        }
        const pendingDeliverables = mergedDeliverablesFor(latestSource, latestTarget);
        for (const deliverable of pendingDeliverables) {
          latestTarget = await matterAddDeliverable({
            id: latestTarget.id,
            expectedRevision: latestTarget.revision,
            deliverable,
          });
        }
        const archived = await archiveLatest(latestSource.id);
        return [latestTarget, archived];
      },
    );
  }, [archiveLatest, closeDialog, dialog, dialogPick, drawerId, flushDeferred, scheduleDeferred, showToast, t]);

  const selectView = useCallback((next: ViewMode) => {
    if (view === next) return;
    setView(next);
    setQuery('');
    freeRestoreFocusRef.current = false;
    setFreeFor(null);
    setFreeText('');
    setDrawerId(null);
    setTreeOpen(false);
    setProcOpen(false);
    setRunAll(false);
    setDoneAll(false);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [view]);

  const clearSearch = () => {
    setQuery('');
    setTypeFilter('all');
    searchRef.current?.focus();
  };

  const triggerRefCapture = (event: ReactMouseEvent<HTMLElement>): HTMLElement | null => {
    return event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  };

  // ----- Derived lists -----
  const teamViews = useMemo(() => views.filter((v) => inTeam(v.teamId)), [views, inTeam]);
  const queryTrimmed = query.trim().toLowerCase();
  const matchesMatter = useCallback((viewItem: PmMatterView): boolean => {
    if (!queryTrimmed) return true;
    return viewItem.title.toLowerCase().includes(queryTrimmed);
  }, [queryTrimmed]);

  const waitingAll = useMemo(
    () => teamViews
      .filter((v) => v.state === 'waiting')
      .sort((a, b) => {
        if (a.later !== b.later) return a.later ? 1 : -1;
        if (a.later && b.later) return a.updatedAtMs - b.updatedAtMs;
        return b.updatedAtMs - a.updatedAtMs;
      }),
    [teamViews],
  );
  const runningAll = useMemo(
    () => teamViews.filter((v) => v.state === 'running').sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [teamViews],
  );
  const doneTodayAll = useMemo(
    () => teamViews.filter((v) => v.section === 'completed_today').sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [teamViews],
  );
  const earlierAll = useMemo(
    () => teamViews.filter((v) => v.section === 'earlier').sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    [teamViews],
  );

  const waitingVisible = waitingAll.filter(matchesMatter);
  const runningVisible = runningAll.filter(matchesMatter);
  const doneVisible = doneTodayAll.filter(matchesMatter);
  const earlierVisible = earlierAll.filter(matchesMatter);
  const searchActive = queryTrimmed.length > 0;
  const hasAnyMatterForTeam = teamViews.length > 0;
  const hasAnyMatterMatch = waitingVisible.length + runningVisible.length + doneVisible.length + earlierVisible.length > 0;

  const teamArtifacts = useMemo(
    () => artifacts.filter((artifact) => inTeam(artifact.teamId)),
    [artifacts, inTeam],
  );
  const filteredArtifacts = useMemo(() => teamArtifacts.filter((artifact) => {
    if (typeFilter !== 'all' && artifact.type !== typeFilter) return false;
    if (!queryTrimmed) return true;
    return artifact.name.toLowerCase().includes(queryTrimmed)
      || artifact.tagName.toLowerCase().includes(queryTrimmed)
      || artifact.matterTitle.toLowerCase().includes(queryTrimmed);
  }), [teamArtifacts, typeFilter, queryTrimmed]);

  const artifactGroups = useMemo(() => {
    const groups: { group: PmDayGroup; items: PmArtifact[] }[] = [
      { group: 'today', items: [] },
      { group: 'yesterday', items: [] },
      { group: 'earlier', items: [] },
    ];
    for (const artifact of filteredArtifacts) {
      const target = groups.find((g) => g.group === artifact.group);
      target?.items.push(artifact);
    }
    return groups.filter((g) => g.items.length > 0);
  }, [filteredArtifacts]);

  const groupLabel = (group: PmDayGroup): string => {
    if (group === 'today') return t('matter.pm.today');
    if (group === 'yesterday') return t('matter.pm.yesterday');
    return t('matter.pm.earlier');
  };

  // ----- Render helpers -----

  const renderMoreButton = (
    key: string,
    remaining: number,
    onClick: () => void,
  ) => (
    <button key={key} type="button" className="more" onClick={onClick}>
      {t('matter.pm.showMore', { count: remaining })}
    </button>
  );

  const openConclusionTarget = useCallback(async (viewItem: PmMatterView, triggerEl?: HTMLElement | null) => {
    if (viewItem.finalReplyMessageId && viewItem.chat?.sessionId) {
      props.onOpenSession?.(viewItem.chat.sessionId, viewItem.finalReplyMessageId);
      return;
    }
    if (viewItem.conclusionOnly && matterStoreAvailable()) {
      try {
        const detail = await matterGet(viewItem.id);
        if (!aliveRef.current) return;
        const messageId = detail?.finalReply?.messageId;
        const sessionId = detail?.sourceAnchor?.sessionId || viewItem.chat?.sessionId;
        if (messageId && sessionId) {
          props.onOpenSession?.(sessionId, messageId);
          return;
        }
      } catch {
        // Fall back to the conclusion dialog if detail fetch fails.
      }
      if (!aliveRef.current) return;
    }
    openDialog({ kind: 'conclusion', matterId: viewItem.id }, triggerEl);
  }, [openDialog, props]);

  const renderArtifactTag = (viewItem: PmMatterView) => {
    const artifact = viewItem.primaryArtifact;
    if (artifact) {
      return (
        <button
          type="button"
          className="tag"
          title={artifact.name}
          onClick={(event) => openArtifactPreview(artifact, triggerRefCapture(event))}
        >
          {artifact.tagName}
        </button>
      );
    }
    if (viewItem.conclusionOnly) {
      return (
        <button
          type="button"
          className="tag pl"
          onClick={(event) => { void openConclusionTarget(viewItem, triggerRefCapture(event)); }}
        >
          {t('matter.pm.conclusionOnlyTag')}
        </button>
      );
    }
    if (viewItem.conclusion) {
      return (
        <button
          type="button"
          className="tag pl"
          onClick={(event) => { void openConclusionTarget(viewItem, triggerRefCapture(event)); }}
        >
          {t('matter.pm.onlyConclusion')}
        </button>
      );
    }
    return <span />;
  };

  const renderTraceNodeIcon = (state: PmTimelineNode['state']) => {
    if (state === 'ok') {
      return <CheckIcon size={14} style={{ color: 'var(--success)' }} />;
    }
    if (state === 'err') {
      return <AlertIcon size={14} style={{ color: 'var(--error)' }} />;
    }
    if (state === 'wait') {
      return <span className="dot w" style={{ margin: '6.5px auto 0' }} />;
    }
    return <span className="dot" style={{ margin: '6.5px auto 0' }} />;
  };

  const renderDecisionCard = (viewItem: PmMatterView, inDrawer: boolean) => {
    const decision = viewItem.decision;
    if (!decision) {
      if (inDrawer) return null;
      return (
        <article key={viewItem.id} className="card" data-card={viewItem.id}>
          <div className="info">
            <div className="top">
              <button
                type="button"
                className="tt ell"
                onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
              >
                {viewItem.title}
              </button>
              <span className="wt num">{t('matter.pm.elapsedWaiting', { elapsed: viewItem.elapsedLabel })}</span>
            </div>
            <p className="q">{viewItem.activity || viewItem.goal}</p>
          </div>
          <div className="acts">
            <button
              type="button"
              className="btn pri"
              onClick={() => openDecisionChat(viewItem)}
            >
              {t('matter.pm.goChat')}
            </button>
          </div>
          <div className="cx">
            <button
              type="button"
              className="ib"
              aria-label={t('matter.pm.more')}
              aria-haspopup="menu"
              aria-expanded={false}
              onClick={(event) => openCardMenu(viewItem, triggerRefCapture(event) ?? event.currentTarget)}
            >
              <MoreIcon size={16} />
            </button>
          </div>
        </article>
      );
    }
    const ui = decisionUi[viewItem.id] ?? { phase: 'idle' as const };
    const busy = ui.phase === 'busy';
    const confirming = ui.phase === 'confirming';
    const locked = busy || confirming;
    const showingResult = ui.phase === 'ok' || ui.phase === 'else';
    const leaving = leavingIds.has(viewItem.id);
    const freeOpen = freeFor === decision.decision.decisionId;

    const submit = (answer: string) => { void answerDecision(viewItem, decision, answer); };
    const submitFree = (event?: FormEvent) => {
      event?.preventDefault();
      const text = freeText.trim();
      if (!text || locked) return;
      submit(text);
    };
    const openFree = (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (locked) return;
      freeCardRef.current = event.currentTarget.closest<HTMLElement>('.card');
      freeRestoreFocusRef.current = false;
      setFreeFor(decision.decision.decisionId);
      setFreeText('');
    };
    const closeFree = () => {
      if (locked) return;
      freeRestoreFocusRef.current = true;
      setFreeFor(null);
      setFreeText('');
    };

    if (viewItem.later && !inDrawer) {
      return (
        <article key={viewItem.id} className="card later" data-card={viewItem.id}>
          <div className="top">
            <button
              type="button"
              className="tt ell"
              onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
            >
              {viewItem.title}
            </button>
            <button
              type="button"
              className="btn sm now"
              onClick={() => { void snoozeMatter(viewItem, null, false); }}
            >
              {t('matter.pm.nowHandle')}
            </button>
          </div>
        </article>
      );
    }

    let acts: ReactNode = null;
    if (confirming) {
      acts = (
        <span className="ok-line" role="status">
          <CheckIcon size={16} />
          {t('matter.pm.submittedConfirming')}
        </span>
      );
    } else if (showingResult) {
      acts = (
        <span className="ok-line" role="status">
          <CheckIcon size={16} />
          {ui.phase === 'ok' ? t('matter.pm.doneProcessed') : t('matter.pm.doneElsewhere')}
        </span>
      );
    } else if (decision.kind === 'perm') {
      acts = (
        <button
          type="button"
          className="btn pri"
          onClick={() => openDecisionChat(viewItem)}
        >
          {t('matter.pm.approveInChat')}
        </button>
      );
    } else if (decision.kind === 'fail') {
      const continueBusy = busy && ui.busyValue === t('matter.pm.continueAction');
      acts = (
        <>
          <button
            type="button"
            className={`btn pri${continueBusy ? ' busy' : ''}`}
            disabled={locked}
            onClick={() => submit(t('matter.pm.continueAction'))}
          >
            {continueBusy ? <LoaderIcon size={14} className="spin" /> : null}
            {continueBusy ? t('matter.pm.busySubmitting') : t('matter.pm.continueAction')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={(event) => openEndDialog(viewItem, triggerRefCapture(event))}
          >
            {t('matter.pm.stopAction')}
          </button>
        </>
      );
    } else if (freeOpen) {
      const sendBusy = busy && ui.busyValue !== undefined && !decision.options.includes(ui.busyValue);
      acts = (
        <form className="reply" onSubmit={submitFree}>
          <input
            className="inp"
            aria-label={t('matter.pm.reply')}
            placeholder={t('matter.pm.replyPlaceholder')}
            value={freeText}
            disabled={locked}
            onChange={(event) => setFreeText(event.target.value)}
          />
          <button
            type="submit"
            className={`btn pri${sendBusy ? ' busy' : ''}`}
            disabled={locked || !freeText.trim()}
          >
            {sendBusy ? <LoaderIcon size={14} className="spin" /> : null}
            {sendBusy ? t('matter.pm.busySubmitting') : t('matter.pm.send')}
          </button>
          <button type="button" className="btn gho" disabled={locked} onClick={closeFree}>
            {t('matter.pm.cancel')}
          </button>
        </form>
      );
    } else {
      const extraBusy = busy && ui.busyValue !== undefined && !decision.options.includes(ui.busyValue);
      acts = (
        <>
          {decision.options.map((option) => {
            const optionBusy = busy && ui.busyValue === option;
            return (
              <button
                key={option}
                type="button"
                className={`btn${optionBusy ? ' busy' : ''}`}
                disabled={locked}
                onClick={() => submit(option)}
              >
                {optionBusy ? <LoaderIcon size={14} className="spin" /> : null}
                {optionBusy ? t('matter.pm.busySubmitting') : option}
              </button>
            );
          })}
          {extraBusy ? (
            <button type="button" className="btn busy" disabled>
              <LoaderIcon size={14} className="spin" />
              {t('matter.pm.busySubmitting')}
            </button>
          ) : null}
          <button type="button" className="btn" disabled={locked} onClick={openFree}>
            {t('matter.pm.other')}
          </button>
        </>
      );
    }

    return (
      <article
        key={viewItem.id}
        className={`card${leaving ? ' leave' : ''}`}
        data-card={viewItem.id}
      >
        <div className="info">
          <div className="top">
            <button
              type="button"
              className="tt ell"
              onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
            >
              {viewItem.title}
            </button>
            <span className="wt num">{t('matter.pm.elapsedWaiting', { elapsed: viewItem.elapsedLabel })}</span>
          </div>
          <p className="q">{decision.prompt}</p>
        </div>
        <div className="acts">{acts}</div>
        <div className="cx">
          {decision.kind !== 'perm' ? (
            <button
              type="button"
              className="btn gho"
              onClick={() => openDecisionChat(viewItem)}
            >
              {t('matter.pm.goChat')}
            </button>
          ) : null}
          <button
            type="button"
            className="ib"
            aria-label={t('matter.pm.more')}
            aria-haspopup="menu"
            aria-expanded={false}
            onClick={(event) => openCardMenu(viewItem, triggerRefCapture(event) ?? event.currentTarget)}
          >
            <MoreIcon size={16} />
          </button>
        </div>
        {ui.phase === 'fail' ? (
          <div className="err-line" role="alert">
            <AlertIcon size={14} />
            {t('matter.pm.submitFailed')}
          </div>
        ) : null}
      </article>
    );
  };

  const renderSkeleton = () => (
    <div className="wrap" aria-busy="true" aria-label={t('matter.pm.loading')}>
      <section>
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="sk"><i /><i /><i /></div>
        ))}
      </section>
    </div>
  );

  const renderError = () => (
    <div className="void">
      <span>{view === 'matters' ? t('matter.pm.loadMattersFailed') : t('matter.pm.loadArtifactsFailed')}</span>
      <button type="button" className="btn" onClick={() => { void load('retry'); }}>
        <RefreshIcon size={16} />
        {t('matter.pm.retry')}
      </button>
    </div>
  );

  const startNewChat = () => {
    if (props.onNewChat) {
      props.onNewChat();
      return;
    }
    const project = activeTeam?.project ?? teams[0]?.project;
    if (project) props.onOpenWorkspace?.(project);
  };

  const renderMattersBody = () => {
    if (loadState === 'loading') return renderSkeleton();
    if (loadState === 'error') return renderError();
    if (!hasAnyMatterForTeam) {
      return (
        <div className="void">
          <span>{t('matter.pm.emptyMatters')}</span>
          <button type="button" className="btn pri" onClick={startNewChat}>
            <SquarePenIcon size={16} />
            {t('matter.pm.newChat')}
          </button>
        </div>
      );
    }
    if (searchActive && !hasAnyMatterMatch) {
      return (
        <div className="void">
          <span>{t('matter.pm.noMatchMatters')}</span>
          <button type="button" className="btn" onClick={clearSearch}>
            {t('matter.pm.clearSearch')}
          </button>
        </div>
      );
    }

    const runCut = searchActive || runAll ? runningVisible : runningVisible.slice(0, 8);
    const doneCut = searchActive || doneAll ? doneVisible : doneVisible.slice(0, 5);
    const runRemaining = runningVisible.length - runCut.length;
    const doneRemaining = doneVisible.length - doneCut.length;

    const earlyExpanded = earlyOpen || searchActive;
    const earlierRows = earlyFilter === 'all'
      ? earlierVisible
      : earlierVisible.filter((item) => item.state === earlyFilter);

    const earlyFilterDefs: { key: EarlyFilter; label: string }[] = [
      { key: 'all', label: t('matter.pm.filterAll') },
      { key: 'completed', label: t('matter.pm.filterDone') },
      { key: 'dormant', label: t('matter.pm.filterDormant') },
      { key: 'stopped', label: t('matter.pm.filterStopped') },
      { key: 'ended', label: t('matter.pm.filterEnded') },
      { key: 'archived', label: t('matter.pm.filterArchived') },
    ];
    const activeEarlyLabel = earlyFilterDefs.find((item) => item.key === earlyFilter)?.label ?? '';

    const renderOldRow = (viewItem: PmMatterView) => {
      const status = statusOfState(viewItem.state);
      let icon: ReactNode;
      if (viewItem.state === 'completed') {
        icon = (
          <span role="img" aria-label={t('matter.pm.statusCompleted')} style={{ color: 'var(--success)', display: 'inline-flex' }}>
            <CheckIcon size={16} />
          </span>
        );
      } else if (viewItem.state === 'ended') {
        icon = (
          <span role="img" aria-label={t('matter.pm.statusEnded')} style={{ color: 'var(--ink-muted)', display: 'inline-flex' }}>
            <CheckIcon size={16} />
          </span>
        );
      } else {
        icon = <span className={`dot ${status.dot}`} />;
      }
      return (
        <div
          key={viewItem.id}
          className={`row r-old${drawerId === viewItem.id ? ' on' : ''}${newIds.has(viewItem.id) ? ' new' : ''}`}
          data-matter-id={viewItem.id}
        >
          {icon}
          <button
            type="button"
            className="tt ell"
            onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
          >
            {viewItem.title}
          </button>
          {viewItem.state === 'dormant' ? (
            <button type="button" className="btn sm" onClick={() => { void resumeDormant(viewItem); }}>
              {t('matter.pm.resume')}
            </button>
          ) : renderArtifactTag(viewItem)}
          <span className="m r">{t(`matter.pm.${status.labelKey}`)}</span>
          <span className="m r num">{viewItem.timeLabel}</span>
        </div>
      );
    };

    return (
      <div className="wrap">
        {waitingVisible.length > 0 ? (
          <section className="sec" data-sec="waiting">
            <h2>{t('matter.pm.sectionWaiting')} <i>{waitingVisible.length}</i></h2>
            <div className="cards">
              {waitingVisible.map((viewItem) => renderDecisionCard(viewItem, false))}
            </div>
          </section>
        ) : null}

        {runningVisible.length > 0 ? (
          <section className="sec" data-sec="running">
            <h2>{t('matter.pm.sectionRunning')} <i>{runningVisible.length}</i></h2>
            <div className="rows">
              {runCut.map((viewItem) => (
                <div
                  key={viewItem.id}
                  className={`row r-run${drawerId === viewItem.id ? ' on' : ''}${newIds.has(viewItem.id) ? ' new' : ''}`}
                  data-matter-id={viewItem.id}
                >
                  <span className={`dot${viewItem.hold ? ' hold' : ''}`} />
                  <button
                    type="button"
                    className="tt ell"
                    onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
                  >
                    {viewItem.title}
                  </button>
                  <span className="run-meta m">
                    {viewItem.confirmingResult ? (
                      <span className="tag calm">{t('matter.pm.confirmingResultTag')}</span>
                    ) : null}
                    <span className="ell">
                      {viewItem.hold
                        ? (viewItem.activity || t('matter.pm.awaitingMerge'))
                        : `${viewItem.execName}${viewItem.activity ? ` · ${viewItem.activity}` : ''}`}
                    </span>
                  </span>
                  <span className="m r num">{viewItem.steps}</span>
                  <span className="m r num">{viewItem.elapsedLabel}</span>
                </div>
              ))}
              {runRemaining > 0 ? renderMoreButton('more-run', runRemaining, () => setRunAll(true)) : null}
            </div>
          </section>
        ) : null}

        {doneVisible.length > 0 ? (
          <section className="sec" data-sec="done">
            <h2>{t('matter.pm.sectionDone')} <i>{doneVisible.length}</i></h2>
            <div className="rows">
              {doneCut.map((viewItem) => (
                <div
                  key={viewItem.id}
                  className={`row r-done${drawerId === viewItem.id ? ' on' : ''}`}
                  data-matter-id={viewItem.id}
                >
                  <span role="img" aria-label={t('matter.pm.statusCompleted')} style={{ color: 'var(--success)', display: 'inline-flex' }}>
                    <CheckIcon size={16} />
                  </span>
                  <button
                    type="button"
                    className="tt ell"
                    onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
                  >
                    {viewItem.title}
                  </button>
                  {renderArtifactTag(viewItem)}
                  <span className="m r num">{viewItem.timeLabel}</span>
                </div>
              ))}
              {doneRemaining > 0 ? renderMoreButton('more-done', doneRemaining, () => setDoneAll(true)) : null}
            </div>
          </section>
        ) : null}

        {earlierAll.length > 0 ? (
          <section className="sec" data-sec="old">
            <button
              type="button"
              className="disc"
              aria-expanded={earlyExpanded}
              onClick={() => setEarlyOpen((open) => !open)}
            >
              {t('matter.pm.sectionEarlier')} <i>{earlyExpanded ? earlierRows.length : earlierAll.length}</i>
              <ChevronRightIcon size={14} />
            </button>
            {earlyExpanded ? (
              <div style={{ marginTop: 8 }}>
                <div className="chips" role="group" aria-label={t('matter.pm.sectionEarlier')}>
                  {earlyFilterDefs.map((def) => (
                    <button
                      key={def.key}
                      type="button"
                      className="chip"
                      aria-pressed={earlyFilter === def.key}
                      onClick={() => setEarlyFilter(def.key)}
                    >
                      {def.label}
                    </button>
                  ))}
                </div>
                <div className="rows">
                  {earlierRows.length > 0 ? earlierRows.map(renderOldRow) : (
                    <div className="row" style={{ display: 'flex' }}>
                      <span className="m">{t('matter.pm.noFiltered', { label: activeEarlyLabel })}</span>
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    );
  };

  const renderArtifactRow = (artifact: PmArtifact) => {
    const gone = artifact.evidence === 'missing';
    const sourceView = views.find((v) => v.id === artifact.matterId);
    return (
      <div
        key={artifact.hiddenKey}
        className={`row r-art${gone ? ' gone' : ''}${drawerId === artifact.matterId ? ' on' : ''}`}
        data-artifact-id={artifact.id}
      >
        <TypeBadge type={artifact.type} />
        <span className="nm">
          <button
            type="button"
            className="tt ell"
            onClick={(event) => openArtifactPreview(artifact, triggerRefCapture(event))}
          >
            {artifact.name}
          </button>
          {artifact.version ? <span className="ver">{artifact.version}</span> : null}
        </span>
        <EvidenceBadge evidence={artifact.evidence} />
        <button
          type="button"
          className="lnk ell src-title"
          onClick={(event) => {
            if (sourceView) openDrawer(sourceView.id, triggerRefCapture(event));
          }}
        >
          {sourceView?.title ?? artifact.matterTitle}
        </button>
        <span className="m r num">{artifact.timeLabel}</span>
        <button
          type="button"
          className="ib s"
          aria-label={t('matter.pm.more')}
          aria-haspopup="menu"
          aria-expanded={false}
          onClick={(event) => openArtifactMenu(artifact, triggerRefCapture(event) ?? event.currentTarget)}
        >
          <MoreIcon size={16} />
        </button>
      </div>
    );
  };

  const renderArtifactsBody = () => {
    if (loadState === 'loading') return renderSkeleton();
    if (loadState === 'error') return renderError();
    if (teamArtifacts.length === 0) {
      return (
        <div className="void">
          <span>{t('matter.pm.emptyArtifacts')}</span>
        </div>
      );
    }
    const typeDefs: { key: TypeFilter; label: string }[] = [
      { key: 'all', label: t('matter.pm.allTypes') },
      { key: 'PR', label: t('matter.pm.typePr') },
      { key: 'MD', label: t('matter.pm.typeDoc') },
      { key: 'HTML', label: t('matter.pm.typeHtml') },
      { key: 'XLS', label: t('matter.pm.typeSheet') },
      { key: '发布', label: t('matter.pm.typeRelease') },
    ];
    return (
      <div className="wrap artifacts">
        <section className="sec">
          <div className="chips" role="group" aria-label={t('matter.pm.allTypes')} style={{ marginTop: 0 }}>
            {typeDefs.map((def) => (
              <button
                key={def.key}
                type="button"
                className="chip"
                aria-pressed={typeFilter === def.key}
                onClick={() => setTypeFilter(def.key)}
              >
                {def.label}
              </button>
            ))}
          </div>
          {filteredArtifacts.length === 0 ? (
            <div className="void">
              <span>{t('matter.pm.noMatchArtifacts')}</span>
              <button type="button" className="btn" onClick={clearSearch}>
                {t('matter.pm.clearSearch')}
              </button>
            </div>
          ) : artifactGroups.map(({ group, items }) => (
            <div key={group} data-group={group} className="agroup">
              <div className="group-h">{groupLabel(group)}</div>
              <div className="rows">
                {items.map(renderArtifactRow)}
              </div>
            </div>
          ))}
        </section>
      </div>
    );
  };

  // ----- Drawer -----
  const renderDrawer = () => {
    if (!drawerView) return null;
    const status = statusOfState(drawerView.state);
    const metaElapsed = drawerView.state === 'waiting'
      ? t('matter.pm.elapsedWaiting', { elapsed: drawerView.elapsedLabel })
      : drawerView.state === 'running'
        ? (drawerView.elapsedLabel === labels.justNow
          ? drawerView.elapsedLabel
          : t('matter.pm.elapsedUsed', { elapsed: drawerView.elapsedLabel }))
        : '';
    const traceNodes = treeOpen ? drawerView.fullTimeline : drawerView.timeline;
    const showWaitCard = drawerView.state === 'waiting' && drawerView.decision !== null;
    const hasResults = drawerView.artifacts.length > 0 || drawerView.processFiles.length > 0 || Boolean(drawerView.conclusion);

    const footerButtons: ReactNode[] = [];
    if (drawerView.state === 'running') {
      if (drawerView.chat?.sessionId) {
        footerButtons.push(
          <button key="chat" type="button" className="btn pri" onClick={() => openChat(drawerView)}>
            {t('matter.pm.backToChat')}
          </button>,
        );
      }
      footerButtons.push(
        <button
          key="end"
          type="button"
          className={`btn${drawerView.chat?.sessionId ? '' : ' pri'}`}
          onClick={(event) => openEndDialog(drawerView, triggerRefCapture(event))}
        >
          {t('matter.pm.endMatter')}
        </button>,
      );
    } else if (drawerView.state === 'completed' || drawerView.state === 'archived') {
      if (drawerView.primaryArtifact) {
        const artifact = drawerView.primaryArtifact;
        footerButtons.push(
          <button key="open" type="button" className="btn pri" onClick={(event) => openArtifactPreview(artifact, triggerRefCapture(event))}>
            {t('matter.pm.openArtifact')}
          </button>,
        );
      } else if (drawerView.conclusion || drawerView.conclusionOnly) {
        footerButtons.push(
          <button
            key="concl"
            type="button"
            className="btn pri"
            onClick={(event) => { void openConclusionTarget(drawerView, triggerRefCapture(event)); }}
          >
            {t('matter.pm.viewConclusion')}
          </button>,
        );
      } else if (drawerView.chat?.sessionId) {
        footerButtons.push(
          <button key="chat" type="button" className="btn pri" onClick={() => openChat(drawerView)}>
            {t('matter.pm.backToChat')}
          </button>,
        );
      }
      footerButtons.push(
        <button
          key="reopen"
          type="button"
          className={`btn${footerButtons.length === 0 ? ' pri' : ''}`}
          onClick={(event) => openDialog({ kind: 'reopen', matterId: drawerView.id, mode: 'reopen' }, triggerRefCapture(event))}
        >
          {t('matter.pm.reopen')}
        </button>,
      );
    } else if (drawerView.state === 'dormant') {
      footerButtons.push(
        <button key="resume" type="button" className="btn pri" onClick={() => { void resumeDormant(drawerView); }}>
          {t('matter.pm.resume')}
        </button>,
        <button key="archive" type="button" className="btn" onClick={() => { void archiveAction(drawerView); }}>
          {t('matter.pm.archive')}
        </button>,
      );
    } else if (drawerView.state === 'stopped') {
      footerButtons.push(
        <button
          key="restart"
          type="button"
          className="btn pri"
          onClick={(event) => openDialog({ kind: 'reopen', matterId: drawerView.id, mode: 'restart' }, triggerRefCapture(event))}
        >
          {t('matter.pm.restart')}
        </button>,
        <button key="archive" type="button" className="btn" onClick={() => { void archiveAction(drawerView); }}>
          {t('matter.pm.archive')}
        </button>,
      );
    } else if (drawerView.state === 'ended' && !drawerView.legacy && drawerView.chat?.sessionId) {
      footerButtons.push(
        <button key="chat" type="button" className="btn pri" onClick={() => openChat(drawerView)}>
          {t('matter.pm.backToChat')}
        </button>,
      );
    }

    return (
      <>
        <div className="scrim" onClick={closeDrawer} />
        <aside className="drawer in" aria-labelledby="dt" data-id={drawerView.id}>
          <div className="d-h">
            <div className="top">
              <span className="st">
                <span className={`dot ${status.dot}${drawerView.state === 'running' && drawerView.hold ? ' hold' : ''}`} />
                {t(`matter.pm.${status.labelKey}`)}
                {drawerView.confirmingResult ? (
                  <span className="tag calm">{t('matter.pm.confirmingResultTag')}</span>
                ) : null}
              </span>
              <span className="sp" />
              <button
                type="button"
                className="ib"
                aria-label={t('matter.pm.more')}
                aria-haspopup="menu"
                aria-expanded={false}
                onClick={(event) => openDrawerMenu(drawerView, triggerRefCapture(event) ?? event.currentTarget)}
              >
                <MoreIcon size={16} />
              </button>
              <button
                ref={closeBtnRef}
                type="button"
                className="ib"
                aria-label={t('matter.pm.close')}
                onClick={closeDrawer}
              >
                <CloseIcon size={16} />
              </button>
            </div>
            <h2 id="dt">{drawerView.title}</h2>
            <div className="d-meta">
              <span className="ell">
                {drawerView.execName}{drawerView.activity ? ` · ${drawerView.activity}` : ''}
              </span>
              {metaElapsed ? <span className="num" style={{ whiteSpace: 'nowrap' }}>{metaElapsed}</span> : null}
              {drawerView.chat?.sessionId ? (
                <button
                  type="button"
                  className="lnk"
                  title={t('matter.pm.locateHandoff', { time: drawerView.clockLabel })}
                  onClick={() => openChat(drawerView)}
                >
                  {t('matter.pm.backToChat')} <span className="mut num">{drawerView.clockLabel}</span>
                  <ArrowRightIcon size={14} />
                </button>
              ) : null}
            </div>
          </div>
          <div className="d-b">
            {showWaitCard ? renderDecisionCard(drawerView, true) : null}
            <section>
              <h3>{t('matter.pm.goal')}</h3>
              <p className="goal">{drawerView.goal}</p>
            </section>
            <section>
              <h3>
                <span className="prog-h">
                  {t('matter.pm.progress')}
                  {(drawerView.stepsDetail || drawerView.steps) ? (
                    <span className="num" style={{ fontWeight: 400 }}>{drawerView.stepsDetail || drawerView.steps}</span>
                  ) : null}
                </span>
                {drawerView.fullTimeline.length > drawerView.timeline.length ? (
                  <button
                    type="button"
                    className="lnk"
                    aria-expanded={treeOpen}
                    onClick={() => setTreeOpen((open) => !open)}
                  >
                    {treeOpen ? t('matter.pm.collapseProgress') : t('matter.pm.fullProgress')}
                  </button>
                ) : null}
              </h3>
              <ol className={`tl${treeOpen ? ' full' : ''}`}>
                {traceNodes.map((node, index) => (
                  <li
                    key={`${index}-${node.time}-${node.text}`}
                    className={`d${node.depth ?? 0}${node.state === 'todo' ? ' todo' : ''}`}
                  >
                    {renderTraceNodeIcon(node.state)}
                    <span className="t num">{node.time}</span>
                    <span className="x">{node.text}</span>
                    {node.anchorSessionId ? (
                      <button
                        type="button"
                        className="lnk"
                        onClick={() => props.onOpenSession?.(node.anchorSessionId!, node.anchorMessageId)}
                      >
                        {t('matter.pm.view')}
                      </button>
                    ) : <span />}
                  </li>
                ))}
              </ol>
            </section>
            {hasResults ? (
              <section>
                <h3>{t('matter.pm.results')}</h3>
                {drawerView.artifacts.map((artifact) => {
                  const gone = artifact.evidence === 'missing';
                  return (
                    <div key={artifact.hiddenKey} className="a-row">
                      <TypeBadge type={artifact.type} />
                      <span className="nm">
                        <span className="ell">{artifact.name}</span>
                        {artifact.version ? <span className="ver">{artifact.version}</span> : null}
                      </span>
                      <EvidenceBadge evidence={artifact.evidence} />
                      <button
                        type="button"
                        className="btn gho sm"
                        onClick={(event) => {
                          if (gone) {
                            void relocateArtifact(artifact.deliverable);
                          } else {
                            openArtifactPreview(artifact, triggerRefCapture(event));
                          }
                        }}
                      >
                        {gone ? t('matter.pm.relocate') : t('matter.pm.open')}
                      </button>
                    </div>
                  );
                })}
                {drawerView.artifacts.length === 0 && (drawerView.conclusion || drawerView.conclusionOnly) ? (
                  <p className="goal">{drawerView.conclusion ?? t('matter.pm.conclusionOnlyTag')}</p>
                ) : null}
                {drawerView.processFiles.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="disc"
                      aria-expanded={procOpen}
                      onClick={() => setProcOpen((open) => !open)}
                    >
                      {t('matter.pm.processFiles', { count: drawerView.processFiles.length })}
                      <ChevronRightIcon size={14} />
                    </button>
                    {procOpen ? (
                      <ul className="proc">
                        {drawerView.processFiles.map((file, index) => {
                          const gone = file.evidence === 'missing';
                          const actionLabel = gone
                            ? t('matter.pm.relocate')
                            : (file.type === 'PR' || file.type === '发布' ? t('matter.pm.openLink') : t('matter.pm.locateFile'));
                          return (
                            <li key={`${file.id}-${index}`}>
                              <span className="ell" title={file.pathOrUrl}>{file.name}</span>
                              {file.pathOrUrl ? (
                                <button
                                  type="button"
                                  className="btn gho sm"
                                  onClick={() => { void relocateArtifact(file.deliverable); }}
                                >
                                  {actionLabel}
                                </button>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </>
                ) : null}
              </section>
            ) : null}
          </div>
          {footerButtons.length > 0 ? <div className="d-f">{footerButtons}</div> : null}
        </aside>
      </>
    );
  };

  // ----- Dialogs -----
  const renderDialog = () => {
    if (!dialog) return null;
    const closeBtn = (
      <button
        type="button"
        className="ib"
        aria-label={t('matter.pm.close')}
        data-autofocus
        onClick={() => closeDialog(true)}
      >
        <CloseIcon size={16} />
      </button>
    );

    if (dialog.kind === 'preview') {
      const artifact = artifacts.find((a) => a.hiddenKey === dialog.artifactId)
        ?? views.flatMap((v) => v.artifacts).find((a) => a.hiddenKey === dialog.artifactId);
      if (!artifact) return null;
      const evidence = evidenceOf(artifact.evidence);
      const sourceView = views.find((v) => v.id === artifact.matterId);
      const isMissing = artifact.evidence === 'missing';
      const isDoc = artifact.type === 'MD' && !isMissing;
      const docTitle = artifact.name.replace(/\.(?:md|mdx|txt)$/i, '');
      const openExternalLabel = artifact.type === 'PR' || artifact.type === '发布'
        ? t('matter.pm.openLink')
        : t('matter.pm.locateFile');
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="pvw" role="dialog" aria-modal="true" aria-label={artifact.name}>
            <header>
              <TypeBadge type={artifact.type} />
              <span className="ell">{artifact.name}</span>
              {artifact.version ? <span className="ver">{artifact.version}</span> : null}
              <span className={evidence.className}>{evidence.icon}{t(`matter.pm.${evidence.key}`)}</span>
              <span className="sp" />
              {closeBtn}
            </header>
            <div className="bd">
              {isMissing ? (
                <div className="void" style={{ minHeight: 0 }}>
                  <span>{t('matter.pm.previewMissing')}</span>
                  <button
                    type="button"
                    className="btn pri"
                    onClick={() => { void relocateArtifact(artifact.deliverable); }}
                  >
                    {t('matter.pm.relocate')}
                  </button>
                </div>
              ) : isDoc ? (
                <>
                  <h1>{docTitle}</h1>
                  <h2>{t('matter.pm.previewGoal')}</h2>
                  <p>{sourceView?.goal || artifact.matterGoal}</p>
                  {sourceView?.conclusion ? (
                    <>
                      <h2>{t('matter.pm.previewConclusion')}</h2>
                      <p>{sourceView.conclusion}</p>
                    </>
                  ) : sourceView?.activity ? (
                    <>
                      <h2>{t('matter.pm.previewProgress')}</h2>
                      <p>{sourceView.activity}</p>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <h1>{artifact.name}</h1>
                  <dl>
                    <dt>{t('matter.pm.previewStatus')}</dt>
                    <dd>{t(`matter.pm.${evidence.key}`)}</dd>
                    <dt>{t('matter.pm.previewSource')}</dt>
                    <dd>{sourceView?.title ?? artifact.matterTitle}</dd>
                    <dt>{t('matter.pm.previewVersion')}</dt>
                    <dd>{artifact.version || 'v1'}</dd>
                    <dt>{t('matter.pm.previewTime')}</dt>
                    <dd>{formatFullTime(artifact.atMs)}</dd>
                  </dl>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn pri"
                      onClick={() => { void relocateArtifact(artifact.deliverable); }}
                    >
                      {openExternalLabel}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (dialog.kind === 'conclusion') {
      const viewItem = views.find((v) => v.id === dialog.matterId);
      if (!viewItem) return null;
      const evidence = evidenceOf('attached');
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="pvw" role="dialog" aria-modal="true" aria-label={viewItem.title}>
            <header>
              <span className="ell">{viewItem.title}</span>
              <span className={evidence.className}>{evidence.icon}{t('matter.pm.previewOnlyConclusion')}</span>
              <span className="sp" />
              {closeBtn}
            </header>
            <div className="bd">
              <p>{viewItem.conclusion}</p>
            </div>
          </div>
        </div>
      );
    }

    if (dialog.kind === 'end') {
      const viewItem = views.find((v) => v.id === dialog.matterId);
      if (!viewItem) return null;
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="dlg" role="dialog" aria-modal="true" aria-label={t('matter.pm.endTitle', { title: viewItem.title })}>
            <h2>{t('matter.pm.endTitle', { title: viewItem.title })}</h2>
            <p className="hint">{t('matter.pm.endHint')}</p>
            <div className="acts">
              <button type="button" className="btn gho" onClick={() => closeDialog(true)}>
                {t('matter.pm.cancel')}
              </button>
              <button type="button" className="btn" onClick={confirmEndHide}>
                {t('matter.pm.endHide')}
              </button>
              <button type="button" className="btn dan" onClick={() => { void confirmEndStop(); }}>
                {t('matter.pm.endStop')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (dialog.kind === 'reopen') {
      const viewItem = views.find((v) => v.id === dialog.matterId);
      if (!viewItem) return null;
      const isRestart = dialog.mode === 'restart';
      const title = isRestart
        ? t('matter.pm.restartTitle', { title: viewItem.title })
        : t('matter.pm.reopenTitle', { title: viewItem.title });
      const confirmLabel = isRestart ? t('matter.pm.restart') : t('matter.pm.reopen');
      const disabled = !dialogInput.trim();
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="dlg" role="dialog" aria-modal="true" aria-label={title}>
            <h2>{title}</h2>
            <textarea
              className="inp"
              aria-label={t('matter.pm.reopenNeed')}
              placeholder={t('matter.pm.reopenNeed')}
              value={dialogInput}
              onChange={(event) => setDialogInput(event.target.value)}
            />
            <div className="acts">
              <button type="button" className="btn gho" onClick={() => closeDialog(true)}>
                {t('matter.pm.cancel')}
              </button>
              <button type="button" className="btn pri" disabled={disabled} onClick={() => { void confirmReopen(); }}>
                {confirmLabel}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (dialog.kind === 'split') {
      const viewItem = views.find((v) => v.id === dialog.matterId);
      if (!viewItem) return null;
      const nodes = viewItem.timeline.slice(1);
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="dlg" role="dialog" aria-modal="true" aria-label={t('matter.pm.splitTitle')}>
            <h2>{t('matter.pm.splitTitle')}</h2>
            <div className="opts">
              {nodes.map((node, index) => {
                const key = String(index);
                const checked = dialogChecked.has(key);
                return (
                  <button
                    key={key}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    className="opt"
                    onClick={() => setDialogChecked((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })}
                  >
                    <span className="ell">{node.text}</span>
                    <span className="ck">{checked ? <CheckIcon size={16} /> : null}</span>
                  </button>
                );
              })}
            </div>
            <div className="acts">
              <button type="button" className="btn gho" onClick={() => closeDialog(true)}>
                {t('matter.pm.cancel')}
              </button>
              <button
                type="button"
                className="btn pri"
                disabled={dialogChecked.size === 0}
                onClick={() => { void confirmSplit(); }}
              >
                {t('matter.pm.splitConfirm')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (dialog.kind === 'merge') {
      const sourceView = views.find((v) => v.id === dialog.matterId);
      if (!sourceView) return null;
      const candidates = views.filter((v) => (
        v.id !== sourceView.id && (v.state === 'running' || v.state === 'waiting')
      ));
      return (
        <div className="ov" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(true); }}>
          <div ref={dialogRef} className="dlg" role="dialog" aria-modal="true" aria-label={t('matter.pm.mergeTitle')}>
            <h2>{t('matter.pm.mergeTitle')}</h2>
            <div className="opts">
              {candidates.length === 0 ? (
                <p className="hint">{t('matter.pm.mergeNoTarget')}</p>
              ) : candidates.map((candidate) => {
                const checked = dialogPick === candidate.id;
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className="opt"
                    onClick={() => setDialogPick(candidate.id)}
                  >
                    <span className="ell">{candidate.title}</span>
                    <span className="ck">{checked ? <CheckIcon size={16} /> : null}</span>
                  </button>
                );
              })}
            </div>
            <div className="acts">
              <button type="button" className="btn gho" onClick={() => closeDialog(true)}>
                {t('matter.pm.cancel')}
              </button>
              <button
                type="button"
                className="btn pri"
                disabled={!dialogPick}
                onClick={() => { void confirmMerge(); }}
              >
                {t('matter.pm.mergeConfirm')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  const header = (
    <header className="pm-head">
      <h1>{t('matter.pm.title')}</h1>
      <div className="seg" role="tablist" aria-label={t('matter.pm.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'matters'}
          onClick={() => selectView('matters')}
        >
          {t('matter.pm.tabMatters')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'artifacts'}
          aria-label={teamArtifacts.length > 0 ? `${t('matter.pm.tabArtifacts')} ${teamArtifacts.length}` : t('matter.pm.tabArtifacts')}
          onClick={() => selectView('artifacts')}
        >
          {t('matter.pm.tabArtifacts')}
          {teamArtifacts.length > 0 ? <>{' '}<span className="mut num" aria-hidden="true">{teamArtifacts.length}</span></> : null}
        </button>
      </div>
      <span className="sp" />
      <button
        type="button"
        className="sel"
        aria-haspopup="menu"
        aria-expanded={menu?.kind === 'team'}
        onClick={(event) => openTeamMenu(triggerRefCapture(event) ?? event.currentTarget)}
      >
        {activeTeam?.label ?? t('matter.pm.allTeams')}
        <ChevronDownIcon size={14} />
      </button>
      <label className="srch">
        <SearchIcon size={14} />
        <input
          ref={searchRef}
          type="search"
          aria-label={view === 'matters' ? t('matter.pm.searchMatters') : t('matter.pm.searchArtifacts')}
          placeholder={view === 'matters' ? t('matter.pm.searchMatters') : t('matter.pm.searchArtifacts')}
          value={query}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            setQuery(event.currentTarget.value);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
      </label>
    </header>
  );

  const menuTriggerFocus = () => {
    const trigger = menu?.triggerEl;
    if (trigger && trigger.isConnected) trigger.focus();
  };

  const toastUndo = () => {
    if (!toast?.undo) return;
    const undo = toast.undo;
    setToast(null);
    void Promise.resolve(undo()).catch(() => {
      showToast(t('matter.pm.toastActionFailed'));
    });
  };

  return (
    <div className="pm-root" ref={rootRef}>
      <div className="pm-main">
        {header}
        <div className="pm-body" ref={bodyRef}>
          {view === 'matters' ? renderMattersBody() : renderArtifactsBody()}
        </div>
      </div>
      {renderDrawer()}
      {menu ? (
        <MenuPopover
          rootRef={rootRef}
          menu={menu}
          onClose={(restoreFocus) => {
            if (restoreFocus) menuTriggerFocus();
            setMenu(null);
          }}
        />
      ) : null}
      {renderDialog()}
      {toast ? (
        <div className="toast" role="status">
          <span>{toast.message}</span>
          {toast.undo ? (
            <button type="button" onClick={toastUndo}>
              {t('matter.pm.undo')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
