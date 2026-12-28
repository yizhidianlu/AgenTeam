import type {
  MatterDecision,
  MatterDeliverable,
  MatterRecord,
} from '../../../shared/types/matter';
import { cleanTitle } from './conversationRows';

export type PmState = 'waiting' | 'running' | 'completed' | 'archived' | 'dormant' | 'stopped' | 'ended';
export type PmSection = 'waiting' | 'running' | 'completed_today' | 'earlier';
export type PmDecisionKind = 'choice' | 'fail' | 'perm';
export type PmArtifactType = 'PR' | 'MD' | 'HTML' | 'XLS' | '发布';
export type PmEvidence = 'merged' | 'verified' | 'attached' | 'missing';
export type PmDayGroup = 'today' | 'yesterday' | 'earlier';
export type PmTraceState = 'ok' | 'err' | 'wait' | 'run' | 'todo';

export interface PmLabels {
  fallbackTitle: string;
  fallbackDecisionPrompt: string;
  fallbackOwnerName: string;
  yesterday: string;
  received: string;
  assigned: (name: string) => string;
  waitingPrompt: (kind: PmDecisionKind, prompt: string) => string;
  progress: (text: string) => string;
  completedReply: string;
  delivered: (names: string) => string;
  ended: string;
  endedReadOnly: string;
  archived: string;
  dormant: string;
  stopped: string;
  inProgress: string;
  youAnswered: (answer: string) => string;
  justNow: string;
  minutes: (n: number) => string;
  hours: (n: number) => string;
  days: (n: number) => string;
}

export const defaultPmLabels: PmLabels = {
  fallbackTitle: '未命名事项',
  fallbackDecisionPrompt: '需要你确认',
  fallbackOwnerName: '负责人',
  yesterday: '昨天',
  received: '收到交办',
  assigned: (name) => `派给${name}`,
  waitingPrompt: (kind, prompt) => {
    if (kind === 'perm') return `等你审批：${prompt}`;
    if (kind === 'fail') return `等你确认：${prompt}`;
    return `等你选择：${prompt}`;
  },
  progress: (text) => `进度：${text}`,
  completedReply: '完成并回复',
  delivered: (names) => `产出：${names}`,
  ended: '已结束',
  endedReadOnly: '已结束',
  archived: '已归档',
  dormant: '已休眠',
  stopped: '已停止',
  inProgress: '处理中',
  youAnswered: (answer) => `你已答复：${answer}`,
  justNow: '刚刚',
  minutes: (n) => `${n} 分钟`,
  hours: (n) => `${n} 小时`,
  days: (n) => `${n} 天`,
};

export interface PmTimelineNode {
  time: string;
  state: PmTraceState;
  text: string;
  depth?: 0 | 1 | 2;
  anchorSessionId?: string;
  anchorMessageId?: string;
}

export interface PmDecisionView {
  decision: MatterDecision;
  kind: PmDecisionKind;
  prompt: string;
  options: string[];
}

export interface PmArtifact {
  id: string;
  hiddenKey: string;
  matterId: string;
  matterTitle: string;
  matterGoal: string;
  teamId: string;
  type: PmArtifactType;
  name: string;
  tagName: string;
  version: string;
  versionNumber: number;
  evidence: PmEvidence;
  pathOrUrl: string;
  atMs: number;
  timeLabel: string;
  group: PmDayGroup;
  deliverable: MatterDeliverable;
}

export interface PmChatAnchor {
  sessionId: string;
  messageId?: string;
}

export interface PmMatterView {
  record: MatterRecord;
  id: string;
  title: string;
  state: PmState;
  section: PmSection;
  teamId: string;
  goal: string;
  execName: string;
  activity: string;
  steps: string;
  elapsedLabel: string;
  elapsedMs: number;
  updatedAtMs: number;
  createdAtMs: number;
  later: boolean;
  decision: PmDecisionView | null;
  artifacts: PmArtifact[];
  primaryArtifact: PmArtifact | null;
  conclusion: string | null;
  processFiles: string[];
  timeline: PmTimelineNode[];
  fullTimeline: PmTimelineNode[];
  hold: boolean;
  legacy: boolean;
  chat: PmChatAnchor | null;
  clockLabel: string;
  timeLabel: string;
}

export interface PmLivePlanRow {
  sessionId: string;
  turnId: string;
  teamId: string;
  progress: string;
  excerpt: string;
}

export interface PmMatterContext {
  nowMs: number;
  employeeNameById?: ReadonlyMap<string, string>;
  fallbackOwnerName?: string;
  hiddenArtifactKeys?: ReadonlySet<string>;
  livePlans?: readonly PmLivePlanRow[];
  labels?: PmLabels;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export function formatDurationLabel(ms: number, labels: PmLabels = defaultPmLabels): string {
  const elapsed = Math.max(0, ms);
  if (elapsed < MINUTE) return labels.justNow;
  if (elapsed < HOUR) return labels.minutes(Math.floor(elapsed / MINUTE));
  if (elapsed < DAY) return labels.hours(Math.floor(elapsed / HOUR));
  return labels.days(Math.floor(elapsed / DAY));
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function dayGroupOf(ms: number, nowMs: number): PmDayGroup {
  const diff = Math.round((startOfLocalDay(nowMs) - startOfLocalDay(ms)) / DAY);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  return 'earlier';
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatMonthDay(ms: number): string {
  const date = new Date(ms);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function oldTimeLabel(ms: number, nowMs: number, labels: PmLabels): string {
  const group = dayGroupOf(ms, nowMs);
  if (group === 'today') return formatClock(ms);
  if (group === 'yesterday') return labels.yesterday;
  return formatMonthDay(ms);
}

export function getOpenDecision(matter: MatterRecord): MatterDecision | null {
  return (
    matter.decisions.find((d) => d.status === 'pending')
    ?? matter.decisions.find((d) => d.status === 'confirming')
    ?? null
  );
}

export function isLegacyReadOnlyMatter(matter: MatterRecord): boolean {
  return matter.legacyHistory === true || matter.confidenceTier === 'candidate';
}

/** Strict "等我" count shared by the sidebar badge, page section and drawer. */
export function countNeedsMeMatters(matters: readonly MatterRecord[]): number {
  let count = 0;
  for (const matter of matters) {
    if (
      matter.confidenceTier !== 'confirmed'
      || matter.status !== 'needs_me'
      || matter.section === 'earlier'
      || matter.reminderMuted === true
      || matter.legacyHistory === true
    ) {
      continue;
    }
    if (getOpenDecision(matter)) count += 1;
  }
  return count;
}

function mapState(matter: MatterRecord): PmState {
  if (matter.status === 'archived') return 'archived';
  if (matter.status === 'delivered') return 'completed';
  if (matter.status === 'ended') return 'ended';
  if (matter.status === 'dormant') return 'dormant';
  if (matter.status === 'in_progress') return 'running';
  // needs_me
  const open = getOpenDecision(matter);
  if (open && matter.section !== 'earlier' && !matter.reminderMuted && !matter.legacyHistory) {
    return 'waiting';
  }
  if (matter.section === 'earlier' || matter.reminderMuted || matter.legacyHistory) {
    // Wave 1 read-only fallback: cannot prove the reply, never paint as completed.
    return 'ended';
  }
  return 'running';
}

function cleanPromptText(raw: string): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return Array.from(text).slice(0, 160).join('');
}

function mapDecision(matter: MatterRecord, labels: PmLabels): PmDecisionView | null {
  const decision = getOpenDecision(matter);
  if (!decision) return null;
  const kind: PmDecisionKind =
    decision.kind === 'approval' ? 'perm' : decision.kind === 'external_action' ? 'fail' : 'choice';
  return {
    decision,
    kind,
    prompt: cleanPromptText(decision.prompt) || labels.fallbackDecisionPrompt,
    options: decision.options.map((o) => o.trim()).filter(Boolean),
  };
}

function basenameOf(pathOrUrl: string): string {
  const raw = pathOrUrl.trim();
  if (!raw) return '';
  const clean = raw.split(/[?#]/)[0];
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

function artifactTypeOf(deliverable: MatterDeliverable): PmArtifactType {
  const label = deliverable.label ?? '';
  const path = deliverable.pathOrUrl ?? '';
  const base = basenameOf(path);
  if (deliverable.kind === 'pr') return 'PR';
  if (/\.(?:html?|xhtml)$/i.test(base) || /网页|预览/.test(label)) return 'HTML';
  if (/\.(?:xlsx?|csv|ods|tsv)$/i.test(base) || /数据表|表格/.test(label)) return 'XLS';
  if (deliverable.kind === 'url') {
    if (/发布|release/.test(label)) return '发布';
    return /发布|release/.test(path.toLowerCase()) ? '发布' : '发布';
  }
  if (/发布|release/.test(label) && deliverable.kind !== 'local_file' && deliverable.kind !== 'image') return '发布';
  return 'MD';
}

function artifactNameOf(deliverable: MatterDeliverable, type: PmArtifactType): string {
  const label = cleanTitle(deliverable.label || '');
  if (type === 'PR') return label || basenameOf(deliverable.pathOrUrl) || 'PR';
  if (label) return label;
  const base = basenameOf(deliverable.pathOrUrl);
  if (base) return cleanTitle(base) || base;
  return type === '发布' ? '发布' : type;
}

function artifactTagName(name: string, type: PmArtifactType): string {
  if (type !== 'PR') return name;
  const match = name.match(/PR\s*#?\s*\d+/i);
  if (match) return match[0].replace(/\s+/g, ' ').replace(/^pr/i, 'PR').replace(/PR\s*#?\s*(\d+)/, 'PR #$1');
  const first = name.split(/\s+/)[0] ?? '';
  return first ? `PR ${first}` : 'PR';
}

function artifactKeyOf(deliverable: MatterDeliverable): string {
  return `${deliverable.kind}:${deliverable.pathOrUrl.trim().toLowerCase()}`;
}

function artifactEvidenceOf(deliverable: MatterDeliverable): PmEvidence {
  if (deliverable.stale === true || deliverable.verificationStatus === 'unavailable') return 'missing';
  const maybeMerged = (deliverable as MatterDeliverable & { merged?: boolean; mergeState?: string });
  if (maybeMerged.merged === true || maybeMerged.mergeState === 'merged') return 'merged';
  if (deliverable.verificationStatus === 'verified') return 'verified';
  return 'attached';
}

function buildMatterArtifacts(
  matter: MatterRecord,
  title: string,
  goal: string,
  ctx: PmMatterContext,
): PmArtifact[] {
  const hidden = ctx.hiddenArtifactKeys;
  const byKey = new Map<string, PmArtifact>();
  for (const deliverable of matter.deliverables) {
    if (deliverable.kind === 'summary_anchor') continue;
    if (deliverable.required === false) continue;
    const hiddenKey = artifactKeyOf(deliverable);
    if (hidden?.has(hiddenKey)) continue;
    const type = artifactTypeOf(deliverable);
    const versionNumber = Number.isFinite(deliverable.version) && deliverable.version > 0 ? Math.floor(deliverable.version) : 1;
    const atMs = deliverable.verifiedAtMs ?? matter.updatedAtMs;
    const group = dayGroupOf(atMs, ctx.nowMs);
    const item: PmArtifact = {
      id: deliverable.id,
      hiddenKey,
      matterId: matter.id,
      matterTitle: title,
      matterGoal: goal,
      teamId: matter.teamId,
      type,
      name: artifactNameOf(deliverable, type),
      tagName: '',
      version: '',
      versionNumber,
      evidence: artifactEvidenceOf(deliverable),
      pathOrUrl: deliverable.pathOrUrl,
      atMs,
      timeLabel: group === 'earlier' ? formatMonthDay(atMs) : formatClock(atMs),
      group,
      deliverable,
    };
    item.tagName = artifactTagName(item.name, type);
    item.version = versionNumber > 1 ? `v${versionNumber}` : '';
    const existing = byKey.get(hiddenKey);
    if (!existing || versionNumber > existing.versionNumber || (versionNumber === existing.versionNumber && atMs > existing.atMs)) {
      byKey.set(hiddenKey, item);
    }
  }
  return [...byKey.values()].sort((a, b) => b.atMs - a.atMs || b.versionNumber - a.versionNumber);
}

function summaryTextOf(raw: string): string {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return cleanTitle(text) || Array.from(text).slice(0, 80).join('');
}

function buildTrace(
  matter: MatterRecord,
  title: string,
  goal: string,
  execName: string,
  state: PmState,
  decision: PmDecisionView | null,
  summary: string,
  artifacts: PmArtifact[],
  conclusion: string | null,
  labels: PmLabels,
): { timeline: PmTimelineNode[]; fullTimeline: PmTimelineNode[] } {
  const createdTime = formatClock(matter.createdAtMs);
  const updatedTime = formatClock(matter.updatedAtMs);
  const base: PmTimelineNode[] = [
    { time: createdTime, state: 'ok', text: labels.received, depth: 0 },
  ];
  if (matter.ownerEmployeeId) {
    base.push({ time: createdTime, state: 'ok', text: labels.assigned(execName), depth: 0 });
  }

  if (state === 'waiting' && decision) {
    const waitNode: PmTimelineNode = {
      time: updatedTime,
      state: 'wait',
      text: labels.waitingPrompt(decision.kind, decision.prompt),
      depth: 0,
      anchorSessionId: decision.decision.sourceSessionId || matter.sourceAnchor.sessionId || undefined,
      anchorMessageId:
        decision.decision.sourceSessionId === matter.sourceAnchor.sessionId
          ? matter.sourceAnchor.messageId || undefined
          : undefined,
    };
    const full: PmTimelineNode[] = [...base];
    if (summary && summary !== decision.prompt) {
      full.push({ time: updatedTime, state: 'ok', text: summary, depth: 1 });
    }
    full.push({ time: updatedTime, state: 'wait', text: decision.prompt, depth: 1, anchorSessionId: waitNode.anchorSessionId, anchorMessageId: waitNode.anchorMessageId });
    full.push(waitNode);
    return { timeline: [...base, waitNode], fullTimeline: full };
  }

  const terminal: PmTimelineNode[] = [];
  if (state === 'completed') {
    const names = artifacts.map((a) => a.tagName).join('、');
    terminal.push({
      time: updatedTime,
      state: 'ok',
      text: names ? labels.delivered(names) : labels.completedReply,
      depth: 0,
    });
  } else if (state === 'archived') {
    terminal.push({ time: updatedTime, state: 'todo', text: labels.archived, depth: 0 });
  } else if (state === 'dormant') {
    terminal.push({ time: updatedTime, state: 'todo', text: labels.dormant, depth: 0 });
  } else if (state === 'stopped') {
    terminal.push({ time: updatedTime, state: 'todo', text: labels.stopped, depth: 0 });
  } else if (state === 'ended') {
    terminal.push({
      time: updatedTime,
      state: 'todo',
      text: matter.legacyHistory ? labels.endedReadOnly : labels.ended,
      depth: 0,
    });
  }

  const progressNode: PmTimelineNode[] = summary && cleanTitle(summary) !== cleanTitle(title)
    ? [{ time: updatedTime, state: state === 'running' ? 'run' : 'ok', text: cleanTitle(summary) ? labels.progress(summary) : summary, depth: 0 }]
    : [];

  const timeline: PmTimelineNode[] = [...base, ...progressNode, ...terminal];

  const full: PmTimelineNode[] = [...base];
  const detailText = summary || conclusion || goal;
  if (detailText) {
    full.push({
      time: updatedTime,
      state: state === 'running' ? 'run' : 'ok',
      text: summary ? labels.progress(summary) : detailText,
      depth: 1,
    });
  }
  for (const d of matter.decisions) {
    if (d.status === 'resolved' && d.answer) {
      full.push({
        time: formatClock(d.resolvedAtMs ?? matter.updatedAtMs),
        state: 'ok',
        text: labels.youAnswered(d.answer),
        depth: 1,
        anchorSessionId: d.sourceSessionId || undefined,
      });
    }
  }
  for (const artifact of artifacts) {
    full.push({
      time: formatClock(artifact.atMs),
      state: 'ok',
      text: labels.delivered(artifact.tagName),
      depth: 1,
    });
  }
  if (!full.some((n) => (n.depth ?? 0) >= 1)) {
    full.push({ time: updatedTime, state: 'ok', text: labels.inProgress, depth: 1 });
  }
  full.push(...terminal);
  // Always end the full trace with the same terminal state as the summary trace.
  if (!terminal.length && timeline.length > 0 && state === 'running') {
    // running: summary timeline stays as-is, full ends on the latest progress.
  }
  return { timeline, fullTimeline: full };
}

function matchingPlan(matter: MatterRecord, plans: readonly PmLivePlanRow[] | undefined): PmLivePlanRow | null {
  if (!plans || plans.length === 0) return null;
  const sessionId = matter.sourceAnchor.sessionId;
  const turnId = matter.sourceAnchor.turnId;
  if (!sessionId) return null;
  return (
    plans.find((p) => p.sessionId === sessionId && (!turnId || p.turnId === turnId))
    ?? plans.find((p) => p.sessionId === sessionId)
    ?? null
  );
}

export function mapMatter(record: MatterRecord, ctx: PmMatterContext): PmMatterView | null {
  if (record.confidenceTier === 'candidate') return null;
  const labels = ctx.labels ?? defaultPmLabels;
  const state = mapState(record);
  const section: PmSection =
    state === 'waiting'
      ? 'waiting'
      : state === 'running'
        ? 'running'
        : state === 'completed'
          ? (record.section === 'completed_today'
            || (!record.section && dayGroupOf(record.updatedAtMs, ctx.nowMs) === 'today'))
            ? 'completed_today'
            : 'earlier'
          : 'earlier';

  const execName =
    (record.ownerEmployeeId && ctx.employeeNameById?.get(record.ownerEmployeeId))
    || labels.fallbackOwnerName
    || ctx.fallbackOwnerName
    || defaultPmLabels.fallbackOwnerName;
  const fallbackOwner = ctx.fallbackOwnerName ?? labels.fallbackOwnerName;

  const rawTitle = cleanTitle(record.title);
  const quoteTitle = cleanTitle(record.sourceAnchor?.quote ?? '');
  let title = rawTitle;
  if (!title || title === execName || title === fallbackOwner || title === record.ownerEmployeeId) {
    title = quoteTitle || labels.fallbackTitle;
  }
  const goal = quoteTitle || cleanTitle(record.progressSummary) || title;

  const summary = summaryTextOf(record.progressSummary);
  const plan = matchingPlan(record, ctx.livePlans);
  const planSteps = plan && /^\d+\/\d+$/.test(plan.progress.trim()) ? plan.progress.trim() : '';
  const activity = state === 'running'
    ? (plan?.excerpt || (summary && summary !== title ? summary : ''))
    : (summary && summary !== title ? summary : '');
  const steps = state === 'running' ? planSteps : '';

  const decision = mapDecision(record, labels);
  const artifacts = buildMatterArtifacts(record, title, goal, ctx);

  const summaryAnchors = record.deliverables.filter((d) => d.kind === 'summary_anchor');
  const anchorConclusion = cleanTitle(summaryAnchors[0]?.label ?? '');
  const rawConclusion = summaryTextOf(record.progressSummary);
  const conclusion = anchorConclusion
    || (summaryAnchors.length > 0 || state === 'completed' || state === 'archived' || state === 'ended'
      ? (rawConclusion || null)
      : null);

  const processFiles = record.deliverables
    .filter((d) => d.kind !== 'summary_anchor' && d.required === false)
    .map((d) => cleanTitle(d.label) || basenameOf(d.pathOrUrl) || d.label || '')
    .filter(Boolean);

  const elapsedMs = state === 'waiting'
    ? Math.max(0, ctx.nowMs - record.updatedAtMs)
    : Math.max(0, ctx.nowMs - record.createdAtMs);
  const elapsedLabel = formatDurationLabel(elapsedMs, labels);

  const hold = /等(待)?合并/.test(record.progressSummary ?? '');
  const { timeline, fullTimeline } = buildTrace(
    record, title, goal, execName, state, decision, summary, artifacts, conclusion, labels,
  );

  const chat: PmChatAnchor | null = record.sourceAnchor?.sessionId
    ? {
      sessionId: record.sourceAnchor.sessionId,
      messageId: record.sourceAnchor.messageId || undefined,
    }
    : null;

  return {
    record,
    id: record.id,
    title,
    state,
    section,
    teamId: record.teamId,
    goal,
    execName,
    activity,
    steps,
    elapsedLabel,
    elapsedMs,
    updatedAtMs: record.updatedAtMs,
    createdAtMs: record.createdAtMs,
    later: (record.snoozedUntilMs ?? 0) > ctx.nowMs,
    decision,
    artifacts,
    primaryArtifact: artifacts[0] ?? null,
    conclusion,
    processFiles,
    timeline,
    fullTimeline,
    hold,
    legacy: record.legacyHistory === true,
    chat,
    clockLabel: formatClock(record.updatedAtMs),
    timeLabel: oldTimeLabel(record.updatedAtMs, ctx.nowMs, labels),
  };
}

export function buildMatterViews(
  matters: readonly MatterRecord[],
  ctx: PmMatterContext,
): PmMatterView[] {
  const views: PmMatterView[] = [];
  for (const matter of matters) {
    const view = mapMatter(matter, ctx);
    if (view) views.push(view);
  }
  return views;
}

/** Dedupe primary artifacts across matters by kind + path/URL, keeping the highest version. */
export function buildArtifactList(
  views: readonly PmMatterView[],
  ctx: PmMatterContext,
): PmArtifact[] {
  const hidden = ctx.hiddenArtifactKeys;
  const byKey = new Map<string, PmArtifact>();
  for (const view of views) {
    for (const artifact of view.artifacts) {
      if (hidden?.has(artifact.hiddenKey)) continue;
      const existing = byKey.get(artifact.hiddenKey);
      if (
        !existing
        || artifact.versionNumber > existing.versionNumber
        || (artifact.versionNumber === existing.versionNumber && artifact.atMs > existing.atMs)
      ) {
        byKey.set(artifact.hiddenKey, artifact);
      }
    }
  }
  return [...byKey.values()].sort((a, b) => b.atMs - a.atMs || b.versionNumber - a.versionNumber);
}

export function artifactTypeLabelKey(type: PmArtifactType): string {
  switch (type) {
    case 'PR': return 'pm.typePR';
    case 'MD': return 'pm.typeDoc';
    case 'HTML': return 'pm.typeHtml';
    case 'XLS': return 'pm.typeSheet';
    default: return 'pm.typeRelease';
  }
}
