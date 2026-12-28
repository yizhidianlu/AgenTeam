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
  DocumentIcon,
  ExternalIcon,
  FolderOpenIcon,
  GanttIcon,
  GitBranchIcon,
  GlobeIcon,
  GridIcon,
  LayersIcon,
  LinkIcon,
  LoaderIcon,
  LocateIcon,
  MoreIcon,
  PackageIcon,
  RefreshIcon,
  ScissorsIcon,
  SearchIcon,
  SquarePenIcon,
} from '@/components/icons';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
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
  buildTraceTree,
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
  type PmTraceTreeNode,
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

const TYPE_META: Record<PmArtifactType, { className: string; labelKey: string; isFile: boolean; Icon: typeof GlobeIcon }> = {
  PR: { className: 'pr', labelKey: 'typePr', isFile: false, Icon: GitBranchIcon },
  MD: { className: 'doc', labelKey: 'typeDoc', isFile: true, Icon: DocumentIcon },
  HTML: { className: 'html', labelKey: 'typeHtml', isFile: true, Icon: GlobeIcon },
  XLS: { className: 'xls', labelKey: 'typeSheet', isFile: true, Icon: GridIcon },
  发布: { className: 'release', labelKey: 'typeRelease', isFile: false, Icon: PackageIcon },
};

const DECISION_LABEL_KEYS: Record<PmDecisionKind, string> = {
  choice: 'kindChoice',
  fail: 'kindFail',
  perm: 'kindPerm',
};

function statusOfState(state: PmState): { tone: string; labelKey: string } {
  switch (state) {
    case 'waiting': return { tone: 'w', labelKey: 'statusWaiting' };
    case 'running': return { tone: 'run', labelKey: 'statusRunning' };
    case 'interrupted': return { tone: 'int', labelKey: 'statusInterrupted' };
    case 'completed': return { tone: 'ok', labelKey: 'statusCompleted' };
    case 'dormant': return { tone: '', labelKey: 'statusDormant' };
    case 'stopped': return { tone: '', labelKey: 'statusStopped' };
    case 'ended': return { tone: '', labelKey: 'statusEnded' };
    default: return { tone: '', labelKey: 'statusArchived' };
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

function TypeBadge({ type, small = false }: { type: PmArtifactType; small?: boolean }) {
  const { t } = useTranslation('task');
  const { className, labelKey, Icon } = TYPE_META[type];
  return (
    <span className={`ty ${className}${small ? ' s' : ''}`} role="img" aria-label={t(`matter.pm.${labelKey}`)}>
      <Icon size={small ? 16 : 18} />
    </span>
  );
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
  const [foldMap, setFoldMap] = useState<Record<string, boolean>>({});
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
      interrupted: tx('matter.pm.labelInterrupted'),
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
      setFoldMap({});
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
    setFoldMap({});
    setProcOpen(false);
    const trigger = drawerTriggerRef.current;
    drawerTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      window.setTimeout(() => trigger.focus(), 0);
    }
  }, []);

  const openDrawer = useCallback((id: string, triggerEl?: HTMLElement | null) => {
    if (drawerId === id) return;
    setFoldMap({});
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
        setFoldMap({});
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
      setFoldMap({});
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
    setFoldMap({});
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
    () => {
      const rank = (v: PmMatterView) => (v.state === 'interrupted' ? 0 : v.hold ? 2 : 1);
      return teamViews
        .filter((v) => v.state === 'running' || v.state === 'interrupted')
        .sort((a, b) => rank(a) - rank(b) || b.updatedAtMs - a.updatedAtMs);
    },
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
          className="tag ell"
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
    return null;
  };

  const teamIcon = (teamId: string): string | undefined =>
    teams.find((team) => team.ids.has(teamId))?.project.icon;

  const renderOwner = (viewItem: PmMatterView) => (
    viewItem.execName ? (
      <span className="ag">
        <WorkspaceIcon icon={teamIcon(viewItem.teamId)} size={16} />
        <span className="ell">{viewItem.execName}</span>
      </span>
    ) : null
  );

  const renderStatusChip = (viewItem: PmMatterView) => {
    const status = statusOfState(viewItem.state);
    if (viewItem.state === 'waiting' && viewItem.later) {
      return <span className="chp"><span className="dot" />{t('matter.pm.later')}</span>;
    }
    const hold = viewItem.state === 'running' && viewItem.hold;
    let icon: ReactNode = <span className={`dot ${hold ? 'hold' : status.tone}`} />;
    if (viewItem.state === 'completed') icon = <CheckIcon size={14} />;
    else if (viewItem.state === 'interrupted') icon = <AlertIcon size={14} />;
    let labelKey = status.labelKey;
    if (hold) labelKey = 'awaitingMerge';
    else if (viewItem.state === 'waiting' && viewItem.decision) labelKey = DECISION_LABEL_KEYS[viewItem.decision.kind];
    return <span className={`chp ${status.tone}`}>{icon}{t(`matter.pm.${labelKey}`)}</span>;
  };

  const renderConfirmingTag = (viewItem: PmMatterView) => (
    viewItem.confirmingResult ? <span className="tag calm">{t('matter.pm.confirmingResultTag')}</span> : null
  );

  const renderSteps = (viewItem: PmMatterView) => {
    const steps = viewItem.stepCount;
    if (!steps) return null;
    return (
      <div className="stp num" role="img" aria-label={t('matter.pm.stepsProgress', { completed: steps.completed, total: steps.total })}>
        <span>
          {Array.from({ length: steps.total }, (_, index) => (
            <i key={index} className={index < steps.completed ? 'y' : undefined} />
          ))}
        </span>
        {steps.completed}/{steps.total}
      </div>
    );
  };

  const renderTitle = (viewItem: PmMatterView) => (
    <button
      type="button"
      className="tt ell"
      title={viewItem.title}
      onClick={(event) => openDrawer(viewItem.id, triggerRefCapture(event))}
    >
      {viewItem.title}
    </button>
  );

  const cardFlags = (viewItem: PmMatterView): string =>
    `${drawerId === viewItem.id ? ' on' : ''}${newIds.has(viewItem.id) ? ' new' : ''}`;

  const elapsedText = (viewItem: PmMatterView): string => {
    if (viewItem.state === 'waiting') return t('matter.pm.elapsedWaiting', { elapsed: viewItem.elapsedLabel });
    if (viewItem.state === 'interrupted') return t('matter.pm.elapsedStopped', { elapsed: viewItem.elapsedLabel });
    return viewItem.elapsedLabel;
  };

  // The host has no resume call for an interrupted turn, so 继续 returns to the source conversation.
  const continueInterrupted = (viewItem: PmMatterView) => openChat(viewItem);

  const renderEmptyCard = (icon: ReactNode, text: string, action: ReactNode = null) => (
    <div className="void-in">
      <div className="card void">
        {icon}
        <span>{text}</span>
        {action}
      </div>
    </div>
  );

  const renderDecisionActions = (viewItem: PmMatterView, inDrawer: boolean): ReactNode => {
    if (viewItem.later && !inDrawer) {
      return (
        <button type="button" className="btn" onClick={() => { void snoozeMatter(viewItem, null, false); }}>
          {t('matter.pm.nowHandle')}
        </button>
      );
    }
    const decision = viewItem.decision;
    if (!decision) {
      return (
        <button type="button" className="btn pri" onClick={() => openDecisionChat(viewItem)}>
          {t('matter.pm.goChat')}
        </button>
      );
    }
    const ui = decisionUi[viewItem.id] ?? { phase: 'idle' as const };
    const busy = ui.phase === 'busy';
    const locked = busy || ui.phase === 'confirming';
    const submit = (answer: string) => { void answerDecision(viewItem, decision, answer); };
    if (ui.phase === 'confirming' || ui.phase === 'ok' || ui.phase === 'else') {
      const key = ui.phase === 'confirming'
        ? 'submittedConfirming'
        : ui.phase === 'ok' ? 'doneProcessed' : 'doneElsewhere';
      return (
        <span className="ok-line" role="status">
          <CheckIcon size={16} />
          {t(`matter.pm.${key}`)}
        </span>
      );
    }
    if (decision.kind === 'perm') {
      return (
        <button type="button" className="btn pri" onClick={() => openDecisionChat(viewItem)}>
          {t('matter.pm.approveInChat')}
        </button>
      );
    }
    if (decision.kind === 'fail') {
      const continueBusy = busy && ui.busyValue === t('matter.pm.continueAction');
      return (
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
    }
    const extraBusy = busy && ui.busyValue !== undefined && !decision.options.includes(ui.busyValue);
    if (freeFor === decision.decision.decisionId) {
      const submitFree = (event: FormEvent) => {
        event.preventDefault();
        const text = freeText.trim();
        if (text && !locked) submit(text);
      };
      const closeFree = () => {
        if (locked) return;
        freeRestoreFocusRef.current = true;
        setFreeFor(null);
        setFreeText('');
      };
      return (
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
            className={`btn pri${extraBusy ? ' busy' : ''}`}
            disabled={locked || !freeText.trim()}
          >
            {extraBusy ? <LoaderIcon size={14} className="spin" /> : null}
            {extraBusy ? t('matter.pm.busySubmitting') : t('matter.pm.send')}
          </button>
          <button type="button" className="btn gho" disabled={locked} onClick={closeFree}>
            {t('matter.pm.cancel')}
          </button>
        </form>
      );
    }
    const openFree = (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (locked) return;
      freeCardRef.current = event.currentTarget.closest<HTMLElement>('.card');
      freeRestoreFocusRef.current = false;
      setFreeFor(decision.decision.decisionId);
      setFreeText('');
    };
    return (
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
  };

  const renderDecisionCard = (viewItem: PmMatterView, inDrawer: boolean) => {
    const decision = viewItem.decision;
    const failed = decisionUi[viewItem.id]?.phase === 'fail';
    const errorLine = failed ? (
      <div className="err-line" role="alert">
        <AlertIcon size={14} />
        {t('matter.pm.submitFailed')}
      </div>
    ) : null;
    const actions = <div className="acts">{renderDecisionActions(viewItem, inDrawer)}</div>;
    const leaving = leavingIds.has(viewItem.id) ? ' leave' : '';

    // The drawer header already carries the title, badge and owner.
    if (inDrawer) {
      if (!decision) return null;
      return (
        <article className={`card c-wait${leaving}`} data-card={viewItem.id}>
          <p className="q">{decision.prompt}</p>
          {actions}
          {errorLine}
        </article>
      );
    }

    const showChatLink = decision ? decision.kind !== 'perm' : viewItem.later;
    return (
      <article
        key={viewItem.id}
        className={`card hv c-wait${viewItem.later ? ' later' : ''}${leaving}${cardFlags(viewItem)}`}
        data-card={viewItem.id}
        data-matter-id={viewItem.id}
      >
        <div className="c-top">
          {renderStatusChip(viewItem)}
          <span className="sp" />
          <span className="el num">{elapsedText(viewItem)}</span>
          <button
            type="button"
            className="ib s"
            aria-label={t('matter.pm.more')}
            aria-haspopup="menu"
            aria-expanded={false}
            onClick={(event) => openCardMenu(viewItem, triggerRefCapture(event) ?? event.currentTarget)}
          >
            <MoreIcon size={16} />
          </button>
        </div>
        <h3>{renderTitle(viewItem)}</h3>
        <p className="q cl2">{decision ? decision.prompt : (viewItem.activity || viewItem.goal)}</p>
        <div className="c-foot">
          {renderOwner(viewItem)}
          <span className="sp" />
          {showChatLink ? (
            <button type="button" className="lnk" onClick={() => openDecisionChat(viewItem)}>
              {t('matter.pm.goChat')}
              <ArrowRightIcon size={14} />
            </button>
          ) : null}
        </div>
        {actions}
        {errorLine}
      </article>
    );
  };

  const renderRunningCard = (viewItem: PmMatterView) => {
    const interrupted = viewItem.state === 'interrupted';
    return (
      <article
        key={viewItem.id}
        className={`card hv c-run${interrupted ? ' int' : ''}${cardFlags(viewItem)}`}
        data-matter-id={viewItem.id}
      >
        <div className="c-top">
          {renderStatusChip(viewItem)}
          {renderConfirmingTag(viewItem)}
          <span className="sp" />
          <span className="el num">{elapsedText(viewItem)}</span>
        </div>
        <h3>{renderTitle(viewItem)}</h3>
        <p className="pv cl2">{viewItem.activity || viewItem.goal}</p>
        {renderSteps(viewItem)}
        <div className="c-foot">
          {renderOwner(viewItem)}
          <span className="sp" />
          {interrupted && viewItem.chat?.sessionId ? (
            <button type="button" className="btn sm" onClick={() => continueInterrupted(viewItem)}>
              {t('matter.pm.continueAction')}
            </button>
          ) : null}
        </div>
      </article>
    );
  };

  const renderCompactCard = (viewItem: PmMatterView) => {
    const completed = viewItem.state === 'completed';
    const status = statusOfState(viewItem.state);
    return (
      <article
        key={viewItem.id}
        className={`card hv c-min${cardFlags(viewItem)}`}
        data-matter-id={viewItem.id}
      >
        <div className="l1">
          {completed ? (
            <span className="okc" role="img" aria-label={t('matter.pm.statusCompleted')}>
              <CheckIcon size={16} />
            </span>
          ) : <span className="dot" />}
          {renderTitle(viewItem)}
          <span className="el num">{viewItem.timeLabel}</span>
        </div>
        <div className="l2">
          <span className="ell">
            {completed
              ? viewItem.execName
              : [t(`matter.pm.${status.labelKey}`), viewItem.execName].filter(Boolean).join(' · ')}
          </span>
          <span className="sp" />
          {viewItem.state === 'dormant' ? (
            <button type="button" className="btn sm" onClick={() => { void resumeDormant(viewItem); }}>
              {t('matter.pm.resume')}
            </button>
          ) : renderArtifactTag(viewItem)}
        </div>
      </article>
    );
  };

  const renderTraceNodeIcon = (state: PmTimelineNode['state']) => {
    if (state === 'ok') return <span className="ic ok"><CheckIcon size={14} /></span>;
    if (state === 'err') return <span className="ic err"><AlertIcon size={14} /></span>;
    const tone = state === 'wait' ? ' w' : state === 'run' ? ' run' : '';
    return <span className="ic"><span className={`dot${tone}`} /></span>;
  };

  const isFoldOpen = (entry: PmTraceTreeNode): boolean => foldMap[entry.key] ?? entry.defaultOpen;

  const renderTraceTree = (entries: readonly PmTraceTreeNode[]): ReactNode => (
    <ol className="tr">
      {entries.map((entry) => {
        const { node } = entry;
        const open = entry.children.length > 0 && isFoldOpen(entry);
        return (
          <li key={entry.key}>
            <div className={`nd ${node.state}`}>
              {renderTraceNodeIcon(node.state)}
              <span className="a">
                <span>{node.text}</span>
                {entry.children.length > 0 ? (
                  <button
                    type="button"
                    className="fold num"
                    aria-expanded={open}
                    aria-label={t(open ? 'matter.pm.foldNode' : 'matter.pm.unfoldNode', { n: entry.descendants })}
                    onClick={() => setFoldMap((map) => ({ ...map, [entry.key]: !open }))}
                  >
                    <ChevronRightIcon size={12} />
                    {entry.descendants}
                  </button>
                ) : null}
              </span>
              <span className="t num">{node.time}</span>
              {node.anchorSessionId ? (
                <button
                  type="button"
                  className="lnk"
                  onClick={() => props.onOpenSession?.(node.anchorSessionId!, node.anchorMessageId)}
                >
                  {t('matter.pm.view')}
                </button>
              ) : null}
            </div>
            {open ? renderTraceTree(entry.children) : null}
          </li>
        );
      })}
    </ol>
  );

  const renderSkeleton = () => (
    <div className="wrap" aria-busy="true" aria-label={t('matter.pm.loading')}>
      <div className="grid">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="card sk"><i /><i /><i /><i /></div>
        ))}
      </div>
    </div>
  );

  const renderError = () => renderEmptyCard(
    <AlertIcon size={24} />,
    view === 'matters' ? t('matter.pm.loadMattersFailed') : t('matter.pm.loadArtifactsFailed'),
    <button type="button" className="btn" onClick={() => { void load('retry'); }}>
      <RefreshIcon size={16} />
      {t('matter.pm.retry')}
    </button>,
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
      return renderEmptyCard(
        <GanttIcon size={24} />,
        t('matter.pm.emptyMatters'),
        <button type="button" className="btn pri" onClick={startNewChat}>
          <SquarePenIcon size={16} />
          {t('matter.pm.newChat')}
        </button>,
      );
    }
    if (searchActive && !hasAnyMatterMatch) {
      return renderEmptyCard(
        <SearchIcon size={24} />,
        t('matter.pm.noMatchMatters'),
        <button type="button" className="btn" onClick={clearSearch}>
          {t('matter.pm.clearSearch')}
        </button>,
      );
    }

    const runCut = searchActive || runAll ? runningVisible : runningVisible.slice(0, 9);
    const doneCut = searchActive || doneAll ? doneVisible : doneVisible.slice(0, 6);
    const runRemaining = runningVisible.length - runCut.length;
    const doneRemaining = doneVisible.length - doneCut.length;

    const earlyExpanded = earlyOpen || searchActive;
    const earlierCards = earlyFilter === 'all'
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

    return (
      <div className="wrap">
        {waitingVisible.length > 0 ? (
          <section className="sec" data-sec="waiting">
            <h2>{t('matter.pm.sectionWaiting')} <i>{waitingVisible.length}</i></h2>
            <div className="grid g-wait">
              {waitingVisible.map((viewItem) => renderDecisionCard(viewItem, false))}
            </div>
          </section>
        ) : null}

        {runningVisible.length > 0 ? (
          <section className="sec" data-sec="running">
            <h2>{t('matter.pm.sectionRunning')} <i>{runningVisible.length}</i></h2>
            <div className="grid">{runCut.map(renderRunningCard)}</div>
            {runRemaining > 0 ? renderMoreButton('more-run', runRemaining, () => setRunAll(true)) : null}
          </section>
        ) : null}

        {doneVisible.length > 0 ? (
          <section className="sec" data-sec="done">
            <h2>{t('matter.pm.sectionDone')} <i>{doneVisible.length}</i></h2>
            <div className="grid">{doneCut.map(renderCompactCard)}</div>
            {doneRemaining > 0 ? renderMoreButton('more-done', doneRemaining, () => setDoneAll(true)) : null}
          </section>
        ) : null}

        {earlierVisible.length > 0 ? (
          <section className="sec" data-sec="old">
            <div className="card fold-card">
              <button
                type="button"
                className="disc"
                aria-expanded={earlyExpanded}
                onClick={() => setEarlyOpen((open) => !open)}
              >
                <ChevronRightIcon size={14} />
                {t('matter.pm.sectionEarlier')} <i>{earlierVisible.length}</i>
              </button>
              {earlyExpanded ? (
                <>
                  <span className="sp" />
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
                </>
              ) : null}
            </div>
            {earlyExpanded ? (
              <div className="grid">
                {earlierCards.length > 0 ? earlierCards.map(renderCompactCard) : (
                  <div className="card c-min">
                    <span className="el">{t('matter.pm.noFiltered', { label: activeEarlyLabel })}</span>
                  </div>
                )}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    );
  };

  const renderArtifactCard = (artifact: PmArtifact) => {
    const gone = artifact.evidence === 'missing';
    const sourceView = views.find((v) => v.id === artifact.matterId);
    const sourceTitle = sourceView?.title ?? artifact.matterTitle;
    return (
      <article
        key={artifact.hiddenKey}
        className={`card hv c-art${gone ? ' gone' : ''}`}
        data-artifact-id={artifact.id}
      >
        <div className="c-top">
          <TypeBadge type={artifact.type} />
          <span className="kd">
            {t(`matter.pm.${TYPE_META[artifact.type].labelKey}`)}{artifact.version ? ` · ${artifact.version}` : ''}
          </span>
          <span className="sp" />
          <EvidenceBadge evidence={artifact.evidence} />
        </div>
        <h3>
          <button
            type="button"
            className="tt ell"
            title={artifact.name}
            onClick={(event) => openArtifactPreview(artifact, triggerRefCapture(event))}
          >
            {artifact.name}
          </button>
        </h3>
        {sourceTitle ? (
          <div className="src">
            <GanttIcon size={14} />
            {sourceView ? (
              <button
                type="button"
                className="lnk ell"
                onClick={(event) => openDrawer(sourceView.id, triggerRefCapture(event))}
              >
                {sourceTitle}
              </button>
            ) : <span className="ell">{sourceTitle}</span>}
          </div>
        ) : null}
        <div className="c-foot">
          <span className="num">{artifact.timeLabel}</span>
          <span className="sp" />
          <button
            type="button"
            className="btn gho sm"
            onClick={(event) => {
              if (gone) void relocateArtifact(artifact.deliverable);
              else openArtifactPreview(artifact, triggerRefCapture(event));
            }}
          >
            {gone ? t('matter.pm.relocate') : t('matter.pm.open')}
          </button>
          {!gone && TYPE_META[artifact.type].isFile ? (
            <button
              type="button"
              className="ib s"
              aria-label={t('matter.pm.locateFile')}
              title={t('matter.pm.locateFile')}
              onClick={() => { void relocateArtifact(artifact.deliverable); }}
            >
              <FolderOpenIcon size={16} />
            </button>
          ) : null}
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
      </article>
    );
  };

  const renderArtifactsBody = () => {
    if (loadState === 'loading') return renderSkeleton();
    if (loadState === 'error') return renderError();
    if (teamArtifacts.length === 0) {
      return renderEmptyCard(<PackageIcon size={24} />, t('matter.pm.emptyArtifacts'));
    }
    const typeDefs: { key: TypeFilter; label: string }[] = [
      { key: 'all', label: t('matter.pm.filterAll') },
      { key: 'PR', label: t('matter.pm.typePr') },
      { key: 'MD', label: t('matter.pm.typeDoc') },
      { key: 'HTML', label: t('matter.pm.typeHtml') },
      { key: 'XLS', label: t('matter.pm.typeSheet') },
      { key: '发布', label: t('matter.pm.typeRelease') },
    ];
    return (
      <div className="wrap artifacts">
        <div className="chips" role="group" aria-label={t('matter.pm.allTypes')}>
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
        {filteredArtifacts.length === 0 ? renderEmptyCard(
          <SearchIcon size={24} />,
          t('matter.pm.noMatchArtifacts'),
          searchActive ? (
            <button type="button" className="btn" onClick={clearSearch}>
              {t('matter.pm.clearSearch')}
            </button>
          ) : null,
        ) : artifactGroups.map(({ group, items }) => (
          <section key={group} data-group={group} className="sec">
            <h2>{groupLabel(group)} <i>{items.length}</i></h2>
            <div className="grid">{items.map(renderArtifactCard)}</div>
          </section>
        ))}
      </div>
    );
  };

  // ----- Drawer -----
  const renderDrawer = () => {
    if (!drawerView) return null;
    const metaElapsed = drawerView.state === 'running'
      ? (drawerView.elapsedLabel === labels.justNow
        ? drawerView.elapsedLabel
        : t('matter.pm.elapsedUsed', { elapsed: drawerView.elapsedLabel }))
      : drawerView.state === 'waiting' || drawerView.state === 'interrupted'
        ? elapsedText(drawerView)
        : drawerView.timeLabel;
    const traceTree = buildTraceTree(drawerView.fullTimeline);
    const foldable: PmTraceTreeNode[] = [];
    const collectFoldable = (entries: readonly PmTraceTreeNode[]) => {
      for (const entry of entries) {
        if (entry.children.length === 0) continue;
        foldable.push(entry);
        collectFoldable(entry.children);
      }
    };
    collectFoldable(traceTree);
    const allUnfolded = foldable.every(isFoldOpen);
    const showWaitCard = drawerView.state === 'waiting' && drawerView.decision !== null;
    const hasResults = drawerView.artifacts.length > 0 || drawerView.processFiles.length > 0 || Boolean(drawerView.conclusion);

    const footerButtons: ReactNode[] = [];
    if (drawerView.state === 'running' || drawerView.state === 'waiting' || drawerView.state === 'interrupted') {
      if (drawerView.chat?.sessionId) {
        const interrupted = drawerView.state === 'interrupted';
        footerButtons.push(
          <button
            key="chat"
            type="button"
            className={`btn${drawerView.state === 'waiting' ? '' : ' pri'}`}
            onClick={() => (interrupted ? continueInterrupted(drawerView) : openChat(drawerView))}
          >
            {interrupted ? t('matter.pm.continueAction') : t('matter.pm.backToChat')}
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
          <header className="d-h">
            <div className="card">
              <div className="c-top">
                {renderStatusChip(drawerView)}
                {renderConfirmingTag(drawerView)}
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
                {renderOwner(drawerView)}
                <span className="num el">{metaElapsed}</span>
                {drawerView.chat?.sessionId ? (
                  <button
                    type="button"
                    className="btn sm"
                    title={t('matter.pm.locateHandoff', { time: drawerView.clockLabel })}
                    onClick={() => openChat(drawerView)}
                  >
                    {t('matter.pm.backToChat')}
                    <ArrowRightIcon size={14} />
                  </button>
                ) : null}
              </div>
              {drawerView.state === 'running' || drawerView.state === 'interrupted' ? (
                <div className={drawerView.state === 'interrupted' ? 'int' : undefined}>{renderSteps(drawerView)}</div>
              ) : null}
            </div>
          </header>
          <div className="d-b">
            {showWaitCard ? renderDecisionCard(drawerView, true) : null}
            <section className="card">
              <h3 className="h">{t('matter.pm.goal')}</h3>
              <p className="goal">{drawerView.goal}</p>
            </section>
            <section className="card">
              <h3 className="h">
                {t('matter.pm.progress')}
                <span className="sp" />
                {foldable.length > 0 ? (
                  <button
                    type="button"
                    className="lnk"
                    onClick={() => setFoldMap(Object.fromEntries(foldable.map((entry) => [entry.key, !allUnfolded])))}
                  >
                    {allUnfolded ? t('matter.pm.collapseAll') : t('matter.pm.expandAll')}
                  </button>
                ) : null}
              </h3>
              {renderTraceTree(traceTree)}
            </section>
            {hasResults ? (
              <section className="card">
                <h3 className="h">{t('matter.pm.results')}</h3>
                {drawerView.artifacts.map((artifact) => {
                  const gone = artifact.evidence === 'missing';
                  return (
                    <div key={artifact.hiddenKey} className="a-row">
                      <TypeBadge type={artifact.type} small />
                      <span className="nm">
                        <span className="ell" title={artifact.name}>{artifact.name}</span>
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
                      <ChevronRightIcon size={14} />
                      {t('matter.pm.processFiles', { count: drawerView.processFiles.length })}
                    </button>
                    {procOpen ? (
                      <ul className="proc">
                        {drawerView.processFiles.map((file, index) => {
                          const gone = file.evidence === 'missing';
                          const isFile = TYPE_META[file.type].isFile;
                          const actionLabel = gone
                            ? t('matter.pm.relocate')
                            : t(isFile ? 'matter.pm.locateFile' : 'matter.pm.openLink');
                          const ActionIcon = gone ? LocateIcon : isFile ? FolderOpenIcon : ExternalIcon;
                          return (
                            <li key={`${file.id}-${index}`}>
                              <DocumentIcon size={14} />
                              <span className="ell">{file.name}</span>
                              {file.pathOrUrl ? (
                                <button
                                  type="button"
                                  className="ib s"
                                  aria-label={actionLabel}
                                  title={actionLabel}
                                  onClick={() => { void relocateArtifact(file.deliverable); }}
                                >
                                  <ActionIcon size={16} />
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
          {footerButtons.length > 0 ? <footer className="d-f">{footerButtons}</footer> : null}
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
              <TypeBadge type={artifact.type} small />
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
