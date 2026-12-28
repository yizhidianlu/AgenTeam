import {
  decisionsOf,
  deliverablesOf,
  type MatterArtifactEvidence,
  type MatterArtifactRef,
  type MatterDecision,
  type MatterDeliverable,
  type MatterRecord,
  type MatterSpan,
} from '../../../shared/types/matter';
import { cleanTitle } from './conversationRows';

export type PmState = 'waiting' | 'running' | 'interrupted' | 'completed' | 'archived' | 'dormant' | 'stopped' | 'ended';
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
  interrupted: string;
  inProgress: string;
  youAnswered: (answer: string) => string;
  justNow: string;
  minutes: (n: number) => string;
  hours: (n: number) => string;
  days: (n: number) => string;
  stepsProgress: (completed: number, total: number) => string;
  confirmingResultTag: string;
  conclusionOnlyTag: string;
  traceTurnStarted: string;
  traceDispatch: string;
  traceCrossTeamDispatch: string;
  traceGoal: string;
  traceFinalReply: string;
  traceFailed: string;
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
  interrupted: '已中断',
  inProgress: '处理中',
  youAnswered: (answer) => `你已答复：${answer}`,
  justNow: '刚刚',
  minutes: (n) => `${n} 分钟`,
  hours: (n) => `${n} 小时`,
  days: (n) => `${n} 天`,
  stepsProgress: (completed, total) => `已完成 ${completed}/${total} 步`,
  confirmingResultTag: '确认结果中',
  conclusionOnlyTag: '纯结论',
  traceTurnStarted: '发起轮次',
  traceDispatch: '派单',
  traceCrossTeamDispatch: '跨团队派单',
  traceGoal: '目标',
  traceFinalReply: '最终回复',
  traceFailed: '失败',
};

export interface PmTimelineNode {
  time: string;
  state: PmTraceState;
  text: string;
  depth?: 0 | 1 | 2;
  /** Set for span-backed nodes, whose nesting may exceed `depth`. */
  id?: string;
  parentId?: string | null;
  anchorSessionId?: string;
  anchorMessageId?: string;
}

export interface PmTraceTreeNode {
  key: string;
  node: PmTimelineNode;
  children: PmTraceTreeNode[];
  descendants: number;
  /** Running and failed branches start open; finished ones start closed. */
  defaultOpen: boolean;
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

export interface PmProcessFile {
  id: string;
  name: string;
  pathOrUrl: string;
  evidence: PmEvidence;
  type: PmArtifactType;
  deliverable: MatterDeliverable;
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
  stepsDetail: string;
  stepCount: { completed: number; total: number } | null;
  elapsedLabel: string;
  elapsedMs: number;
  updatedAtMs: number;
  createdAtMs: number;
  later: boolean;
  decision: PmDecisionView | null;
  artifacts: PmArtifact[];
  primaryArtifact: PmArtifact | null;
  conclusion: string | null;
  processFiles: PmProcessFile[];
  timeline: PmTimelineNode[];
  fullTimeline: PmTimelineNode[];
  hold: boolean;
  confirmingResult: boolean;
  conclusionOnly: boolean;
  finalReplyMessageId: string | null;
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
  teamNameById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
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

export function isV2Projection(record: MatterRecord): boolean {
  return (
    typeof record.hasConclusion === 'boolean'
    || typeof record.confirmingResult === 'boolean'
    || typeof record.awaitingMerge === 'boolean'
    || typeof record.artifactCount === 'number'
    || record.traceContext != null
    || typeof record.conclusionOnly === 'boolean'
  );
}

export function getOpenDecision(matter: MatterRecord): MatterDecision | null {
  const decisions = decisionsOf(matter);
  return (
    decisions.find((d) => d.status === 'pending')
    ?? decisions.find((d) => d.status === 'confirming')
    ?? null
  );
}

export function isLegacyReadOnlyMatter(matter: MatterRecord): boolean {
  return matter.legacyHistory === true || matter.confidenceTier === 'candidate';
}

/** The host marked the last run as failed. An open decision takes precedence. */
export function hasInterruptEvidence(matter: MatterRecord): boolean {
  return matter.hostBlocked === true && getOpenDecision(matter) === null;
}

/** Strict "等我" predicate shared by the sidebar badge, page section and reminders. */
export function isStrictNeedsMeMatter(matter: MatterRecord): boolean {
  return (
    matter.confidenceTier === 'confirmed'
    && matter.status === 'needs_me'
    && matter.section !== 'earlier'
    && matter.reminderMuted !== true
    && matter.legacyHistory !== true
    && !hasInterruptEvidence(matter)
    && (Array.isArray(matter.decisions) ? getOpenDecision(matter) !== null : true)
  );
}

/** Strict "等我" count shared by the sidebar badge, page section and drawer. */
export function countNeedsMeMatters(matters: readonly MatterRecord[]): number {
  let count = 0;
  for (const matter of matters) {
    if (isStrictNeedsMeMatter(matter)) count += 1;
  }
  return count;
}

function mapState(matter: MatterRecord): PmState {
  if (matter.status === 'archived') return 'archived';
  if (matter.status === 'delivered' || matter.status === 'completed') return 'completed';
  if (matter.status === 'ended') return 'ended';
  if (matter.status === 'dormant') {
    if (matter.confirmingResult === true && matter.dormantGraceElapsed !== true) return 'running';
    return 'dormant';
  }
  if (matter.status === 'in_progress') return 'running';
  // needs_me
  if (matter.section === 'earlier' || matter.reminderMuted || matter.legacyHistory) {
    // Wave 1 read-only fallback: cannot prove the reply, never paint as completed.
    return 'ended';
  }
  if (hasInterruptEvidence(matter)) return 'interrupted';
  if (isV2Projection(matter) || !Array.isArray(matter.decisions)) {
    return 'waiting';
  }
  const open = getOpenDecision(matter);
  if (open) {
    return 'waiting';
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
  if (deliverable.kind === 'url') return '发布';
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

function artifactEvidenceFromV2(evidence: MatterArtifactEvidence): PmEvidence {
  if (evidence === 'merged') return 'merged';
  if (evidence === 'verified') return 'verified';
  if (evidence === 'unavailable') return 'missing';
  return 'attached';
}

function artifactEvidenceOf(deliverable: MatterDeliverable): PmEvidence {
  if (deliverable.stale === true || deliverable.verificationStatus === 'unavailable') return 'missing';
  if (deliverable.verificationStatus === 'verified') return 'verified';
  return 'attached';
}

function artifactTypeFromRef(ref: MatterArtifactRef): PmArtifactType {
  const kind = (ref.kind ?? '').toLowerCase();
  const base = basenameOf(ref.pathOrUrl);
  if (kind === 'pr') return 'PR';
  if (kind === 'html' || /\.(?:html?|xhtml)$/i.test(base)) return 'HTML';
  if (kind === 'sheet' || /\.(?:xlsx?|csv|ods|tsv)$/i.test(base)) return 'XLS';
  if (kind === 'release') return '发布';
  return 'MD';
}

function artifactNameFromRef(ref: MatterArtifactRef, type: PmArtifactType): string {
  if (type === 'PR') {
    const prMatch = ref.pathOrUrl.match(/\/pull\/(\d+)/i);
    if (prMatch) return `PR #${prMatch[1]}`;
    return basenameOf(ref.pathOrUrl) || 'PR';
  }
  const base = basenameOf(ref.pathOrUrl);
  if (base) return cleanTitle(base) || base;
  return type === '发布' ? '发布' : type;
}

function syntheticDeliverableFromRef(ref: MatterArtifactRef, name: string, evidence: PmEvidence, required: boolean): MatterDeliverable {
  const isHttp = /^https?:\/\//i.test(ref.pathOrUrl.trim());
  const kind: MatterDeliverable['kind'] =
    ref.kind === 'pr'
      ? 'pr'
      : ref.kind === 'image'
        ? 'image'
        : isHttp || ref.kind === 'release'
          ? 'url'
          : 'local_file';
  const versionNumber = Number.isFinite(ref.version) && ref.version > 0 ? Math.floor(ref.version) : 1;
  return {
    id: ref.pathOrUrl,
    kind,
    label: name,
    pathOrUrl: ref.pathOrUrl,
    required,
    version: versionNumber,
    sha256: ref.sha256,
    verificationStatus: evidence === 'missing' ? 'unavailable' : evidence === 'verified' ? 'verified' : 'attached',
    verifiedAtMs: ref.producedAtMs ?? null,
    verifiedSizeBytes: ref.sizeBytes ?? null,
  };
}

function buildMatterArtifacts(
  matter: MatterRecord,
  title: string,
  goal: string,
  ctx: PmMatterContext,
): PmArtifact[] {
  const hidden = ctx.hiddenArtifactKeys;
  const byPath = new Map<string, PmArtifact>();
  const byKey = new Map<string, PmArtifact>();

  const v2Refs: MatterArtifactRef[] = Array.isArray(matter.artifacts)
    ? matter.artifacts.filter((a) => a.role !== 'process')
    : (matter.mainArtifact && matter.mainArtifact.role !== 'process' ? [matter.mainArtifact] : []);

  for (const ref of v2Refs) {
    const normPath = ref.pathOrUrl.trim().toLowerCase();
    if (!normPath) continue;
    const type = artifactTypeFromRef(ref);
    const name = artifactNameFromRef(ref, type);
    const evidence = artifactEvidenceFromV2(ref.evidence);
    const synthetic = syntheticDeliverableFromRef(ref, name, evidence, true);
    const hiddenKey = artifactKeyOf(synthetic);
    if (hidden?.has(hiddenKey)) continue;
    const versionNumber = synthetic.version;
    const atMs = ref.producedAtMs || matter.updatedAtMs;
    const group = dayGroupOf(atMs, ctx.nowMs);
    const item: PmArtifact = {
      id: ref.pathOrUrl,
      hiddenKey,
      matterId: matter.id,
      matterTitle: title,
      matterGoal: goal,
      teamId: matter.teamId,
      type,
      name,
      tagName: artifactTagName(name, type),
      version: versionNumber > 1 ? `v${versionNumber}` : '',
      versionNumber,
      evidence,
      pathOrUrl: ref.pathOrUrl,
      atMs,
      timeLabel: group === 'earlier' ? formatMonthDay(atMs) : formatClock(atMs),
      group,
      deliverable: synthetic,
    };
    const existing = byPath.get(normPath);
    if (!existing || versionNumber > existing.versionNumber || (versionNumber === existing.versionNumber && atMs > existing.atMs)) {
      byPath.set(normPath, item);
      byKey.set(hiddenKey, item);
    }
  }

  for (const deliverable of deliverablesOf(matter)) {
    if (deliverable.kind === 'summary_anchor') continue;
    if (deliverable.required === false) continue;
    const hiddenKey = artifactKeyOf(deliverable);
    if (hidden?.has(hiddenKey)) continue;
    const normPath = deliverable.pathOrUrl.trim().toLowerCase();
    // V2 authoritative artifact takes precedence for the same pathOrUrl.
    if (normPath && byPath.has(normPath)) continue;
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
      if (normPath) byPath.set(normPath, item);
    }
  }
  return [...byKey.values()].sort((a, b) => b.atMs - a.atMs || b.versionNumber - a.versionNumber);
}

function buildProcessFiles(matter: MatterRecord): PmProcessFile[] {
  const byPath = new Map<string, PmProcessFile>();
  const list: PmProcessFile[] = [];

  if (Array.isArray(matter.processFiles)) {
    for (const ref of matter.processFiles) {
      const normPath = ref.pathOrUrl.trim().toLowerCase();
      const type = artifactTypeFromRef(ref);
      const name = artifactNameFromRef(ref, type);
      const evidence = artifactEvidenceFromV2(ref.evidence);
      const deliverable = syntheticDeliverableFromRef(ref, name, evidence, false);
      const entry: PmProcessFile = {
        id: ref.pathOrUrl,
        name,
        pathOrUrl: ref.pathOrUrl,
        evidence,
        type,
        deliverable,
      };
      if (normPath) byPath.set(normPath, entry);
      list.push(entry);
    }
  }

  for (const d of deliverablesOf(matter)) {
    if (d.kind === 'summary_anchor' || d.required !== false) continue;
    const normPath = d.pathOrUrl.trim().toLowerCase();
    if (normPath && byPath.has(normPath)) continue;
    const type = artifactTypeOf(d);
    const name = cleanTitle(d.label) || basenameOf(d.pathOrUrl) || d.label || '';
    if (!name) continue;
    const entry: PmProcessFile = {
      id: d.id,
      name,
      pathOrUrl: d.pathOrUrl,
      evidence: artifactEvidenceOf(d),
      type,
      deliverable: d,
    };
    if (normPath) byPath.set(normPath, entry);
    list.push(entry);
  }

  return list;
}

function summaryTextOf(raw: string): string {
  // Cards clamp the summary to two lines, so it must not inherit the title cap.
  return cleanTitle((raw ?? '').replace(/\s+/g, ' '), 160);
}

function normalizeTraceSpans(raw: MatterRecord['traceTimeline']): MatterSpan[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : Object.values(raw);
  return items
    .filter((s): s is MatterSpan => Boolean(s && typeof s === 'object' && typeof s.requestId === 'string' && typeof s.startedAtMs === 'number'))
    .sort((a, b) => a.startedAtMs - b.startedAtMs || a.requestId.localeCompare(b.requestId));
}

function lookupTeamName(
  teamNameById: PmMatterContext['teamNameById'],
  teamId: string | null | undefined,
): string {
  if (!teamNameById || !teamId) return '';
  const raw = teamNameById instanceof Map
    ? teamNameById.get(teamId)
    : (teamNameById as Readonly<Record<string, string>>)[teamId];
  return typeof raw === 'string' ? raw.trim() : '';
}

function buildV2Trace(
  matter: MatterRecord,
  nowMs: number,
  labels: PmLabels,
  teamNameById?: PmMatterContext['teamNameById'],
): { timeline: PmTimelineNode[]; fullTimeline: PmTimelineNode[] } | null {
  const spans = normalizeTraceSpans(matter.traceTimeline);
  if (spans.length === 0) return null;

  const byReqId = new Map(spans.map((s) => [s.requestId, s]));
  const rootId = spans.find((s) => s.kind === 'user_turn')?.requestId ?? 'turn';
  const hasUserTurnSpan = spans.some((s) => s.kind === 'user_turn');
  const anchorTurnId = matter.sourceAnchor?.turnId?.trim() || null;

  const depthOf = (span: MatterSpan): 0 | 1 | 2 => {
    let depth = 0;
    let cur = span.parentSpanId;
    const visited = new Set<string>([span.requestId]);
    while (cur && byReqId.has(cur) && !visited.has(cur) && depth < 2) {
      visited.add(cur);
      depth += 1;
      cur = byReqId.get(cur)?.parentSpanId ?? null;
    }
    if (!hasUserTurnSpan && anchorTurnId && cur === anchorTurnId && depth < 2) {
      depth += 1;
    }
    return depth as 0 | 1 | 2;
  };

  const parentIdOf = (span: MatterSpan): string | null => {
    const parent = span.parentSpanId;
    if (span.requestId === rootId || !parent) return null;
    if (byReqId.get(parent)?.kind === 'user_turn' || parent === anchorTurnId) return rootId;
    return byReqId.has(parent) ? parent : null;
  };

  const nodes: PmTimelineNode[] = [];
  if (!hasUserTurnSpan) {
    nodes.push({
      id: rootId,
      parentId: null,
      time: formatClock(matter.createdAtMs),
      state: 'ok',
      text: labels.traceTurnStarted,
      depth: 0,
      anchorSessionId: matter.sourceAnchor?.sessionId || undefined,
      anchorMessageId: matter.sourceAnchor?.messageId || undefined,
    });
  }

  let seenUserTurn = false;
  for (const span of spans) {
    if (span.kind === 'user_turn') {
      if (seenUserTurn) continue;
      seenUserTurn = true;
    }
    const state: PmTraceState = span.failed ? 'err' : span.endedAtMs !== null ? 'ok' : 'run';
    const durMs = Math.max(0, (span.endedAtMs ?? nowMs) - span.startedAtMs);
    const durText = formatDurationLabel(durMs, labels);
    let baseLabel: string;
    if (span.kind === 'cross_team_dispatch') {
      const teamName = lookupTeamName(teamNameById, span.targetTeamId);
      baseLabel = teamName
        ? `${labels.traceCrossTeamDispatch} · ${teamName}`
        : labels.traceCrossTeamDispatch;
    } else if (span.kind === 'dispatch') {
      baseLabel = labels.traceDispatch;
    } else if (span.kind === 'goal') {
      baseLabel = labels.traceGoal;
    } else if (span.kind === 'user_turn') {
      baseLabel = labels.traceTurnStarted;
    } else {
      baseLabel = labels.traceDispatch;
    }
    const parts = [baseLabel];
    if (span.failed) parts.push(labels.traceFailed);
    if (durText) parts.push(durText);

    const anchorSessionId = span.kind === 'user_turn'
      ? (span.targetSessionId || matter.sourceAnchor?.sessionId || undefined)
      : (span.targetSessionId || undefined);
    const anchorMessageId = span.kind === 'user_turn'
      ? (matter.sourceAnchor?.messageId || undefined)
      : undefined;

    nodes.push({
      id: span.requestId,
      parentId: parentIdOf(span),
      time: formatClock(span.startedAtMs),
      state,
      text: parts.join(' · '),
      depth: depthOf(span),
      anchorSessionId,
      anchorMessageId,
    });
  }

  if (matter.finalReply) {
    nodes.push({
      id: 'final',
      parentId: null,
      time: formatClock(matter.finalReply.atMs || matter.updatedAtMs),
      state: 'ok',
      text: labels.traceFinalReply,
      depth: 0,
      anchorSessionId: matter.sourceAnchor?.sessionId || undefined,
      anchorMessageId: matter.finalReply.messageId || undefined,
    });
  }

  return { timeline: nodes, fullTimeline: nodes };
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
  nowMs: number,
  teamNameById?: PmMatterContext['teamNameById'],
): { timeline: PmTimelineNode[]; fullTimeline: PmTimelineNode[] } {
  const v2Trace = buildV2Trace(matter, nowMs, labels, teamNameById);
  if (v2Trace) return v2Trace;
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

  if (state === 'interrupted') {
    terminal.push({ time: updatedTime, state: 'err', text: labels.interrupted, depth: 0 });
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
  for (const d of decisionsOf(matter)) {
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

/** Nests timeline nodes by span parent, falling back to `depth` for nodes without ids. */
export function buildTraceTree(nodes: readonly PmTimelineNode[]): PmTraceTreeNode[] {
  const entries = nodes.map((node, index): PmTraceTreeNode => ({
    key: node.id ?? `n${index}`, node, children: [], descendants: 0, defaultOpen: false,
  }));
  const byId = new Map(entries.filter((e) => e.node.id).map((e) => [e.node.id as string, e]));
  const isCyclic = (entry: PmTraceTreeNode): boolean => {
    const seen = new Set<string>();
    let cur: PmTraceTreeNode | undefined = entry;
    while (cur?.node.parentId) {
      if (seen.has(cur.key)) return true;
      seen.add(cur.key);
      cur = byId.get(cur.node.parentId);
    }
    return false;
  };
  const roots: PmTraceTreeNode[] = [];
  const stack: PmTraceTreeNode[] = [];
  for (const entry of entries) {
    let parent: PmTraceTreeNode | undefined;
    if (entry.node.id) {
      parent = entry.node.parentId && !isCyclic(entry) ? byId.get(entry.node.parentId) : undefined;
    } else {
      const depth = entry.node.depth ?? 0;
      while (stack.length > 0 && (stack[stack.length - 1].node.depth ?? 0) >= depth) stack.pop();
      parent = stack[stack.length - 1];
      stack.push(entry);
    }
    (parent ? parent.children : roots).push(entry);
  }
  const settle = (entry: PmTraceTreeNode): boolean => {
    let attention = entry.node.state === 'run' || entry.node.state === 'err' || entry.node.state === 'wait';
    for (const child of entry.children) {
      if (settle(child)) attention = true;
      entry.descendants += 1 + child.descendants;
    }
    entry.defaultOpen = attention;
    return attention;
  };
  roots.forEach(settle);
  return roots;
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
      : state === 'running' || state === 'interrupted'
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
  const goal = quoteTitle || cleanTitle(record.progressSummary ?? '') || title;

  const summary = summaryTextOf(record.progressSummary ?? '');
  const plan = matchingPlan(record, ctx.livePlans);
  const planSteps = plan && /^\d+\/\d+$/.test(plan.progress.trim()) ? plan.progress.trim() : '';
  const v2StepsCompact = record.steps && record.steps.total > 0
    ? `${record.steps.completed}/${record.steps.total}`
    : '';
  const v2StepsDetail = record.steps && record.steps.total > 0
    ? labels.stepsProgress(record.steps.completed, record.steps.total)
    : '';
  const activity = state === 'running'
    ? (plan?.excerpt || (summary && cleanTitle(summary) !== title ? summary : ''))
    : (summary && cleanTitle(summary) !== title ? summary : '');
  const live = state === 'running' || state === 'interrupted';
  const steps = v2StepsCompact || (live ? planSteps : '');
  const stepsDetail = v2StepsDetail || (live ? planSteps : '');
  const [completedSteps, totalSteps] = steps.split('/').map(Number);
  const stepCount = totalSteps > 0
    ? { completed: Math.min(completedSteps, totalSteps), total: totalSteps }
    : null;

  const decision = mapDecision(record, labels);
  const artifacts = buildMatterArtifacts(record, title, goal, ctx);

  const summaryAnchors = deliverablesOf(record).filter((d) => d.kind === 'summary_anchor');
  const anchorConclusion = cleanTitle(summaryAnchors[0]?.label ?? '');
  const rawConclusion = summaryTextOf(record.progressSummary ?? '');
  const conclusionOnly = record.conclusionOnly === true;
  const conclusion = anchorConclusion
    || (summaryAnchors.length > 0 || state === 'completed' || state === 'archived' || state === 'ended'
      ? (rawConclusion || (conclusionOnly || record.hasConclusion ? labels.conclusionOnlyTag : null))
      : null);

  const processFiles = buildProcessFiles(record);

  const elapsedMs = state === 'waiting' || state === 'interrupted'
    ? Math.max(0, ctx.nowMs - record.updatedAtMs)
    : Math.max(0, ctx.nowMs - record.createdAtMs);
  // "Stopped just now" does not read as a duration, so an interruption starts at one minute.
  const elapsedLabel = formatDurationLabel(state === 'interrupted' ? Math.max(MINUTE, elapsedMs) : elapsedMs, labels);

  const hold = typeof record.awaitingMerge === 'boolean'
    ? record.awaitingMerge
    : (record.mainArtifact?.prState === 'open'
      || (Array.isArray(record.artifacts) && record.artifacts.some((a) => a.prState === 'open'))
      || (!isV2Projection(record) && /等(待)?合并/.test(record.progressSummary ?? '')));
  const { timeline, fullTimeline } = buildTrace(
    record, title, goal, execName, state, decision, summary, artifacts, conclusion, labels, ctx.nowMs, ctx.teamNameById,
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
    stepsDetail,
    stepCount,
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
    confirmingResult: record.confirmingResult === true && record.dormantGraceElapsed !== true,
    conclusionOnly,
    finalReplyMessageId: record.finalReply?.messageId || null,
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
