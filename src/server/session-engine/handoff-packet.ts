import type { SessionMessage, SessionMetadata } from '../types/session';
import { projectSessionTextMessage, type SessionTextMessage } from '../session-text-message';
import { isAutomationHistoryOrigin, isLegacyImChannelSource } from '../../shared/session-origin';

export const MAX_HANDOFF_PACKET_BYTES = 4096;

export interface HandoffEligibilityResult {
  allowed: boolean;
  code?: 'HANDOFF_UNSUPPORTED';
  error?: string;
}

export interface HandoffRuntimeState {
  sessionState?: string | null;
  isBusy?: boolean;
  waitingForUser?: boolean;
  hasBackgroundWork?: boolean;
  hasQueuedWork?: boolean;
}

const ACTIVE_HANDOFF_BLOCKING_STATES = new Set([
  'running',
  'starting',
  'stopping',
  'waiting_user_action',
]);

const TERMINAL_NON_ACTIVE_STATES = new Set([
  'error',
  'stopped',
]);

export function isHandoffRuntimeStateActive(
  state?: HandoffRuntimeState | null,
): boolean {
  if (!state) return false;
  const normalized = typeof state.sessionState === 'string'
    ? state.sessionState.trim().toLowerCase()
    : '';
  if (normalized && ACTIVE_HANDOFF_BLOCKING_STATES.has(normalized)) {
    return true;
  }
  if (
    state.waitingForUser === true
    || state.hasBackgroundWork === true
    || state.hasQueuedWork === true
  ) {
    return true;
  }
  // Builtin `isSessionBusy()` returns `true` whenever `sessionState !== 'idle'`
  // (including terminal `'error'`). Exempt explicit terminal states once active
  // user-wait/background/queued signals above are clear, while keeping
  // `isBusy === true` protection for `'idle'` (e.g. streaming, external
  // mutation/drain) and unspecified states.
  if (TERMINAL_NON_ACTIVE_STATES.has(normalized)) {
    return false;
  }
  return state.isBusy === true;
}

export interface OfflineHandoffPacketResult {
  sessionId: string;
  title: string;
  packetMarkdown: string;
  packetBytes: number;
  messageCount: number;
  truncated: boolean;
}

export interface HandoffPacketValidationResult {
  ok: boolean;
  code?: 'PACKET_TOO_LARGE';
  error?: string;
  bytes: number;
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` bytes without splitting
 * multi-byte characters or UTF-16 surrogate pairs.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number = MAX_HANDOFF_PACKET_BYTES,
): { text: string; truncated: boolean; bytes: number } {
  const fullBytes = Buffer.byteLength(text, 'utf8');
  if (fullBytes <= maxBytes) {
    return { text, truncated: false, bytes: fullBytes };
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true, bytes: 0 };
  }

  const suffix = '\n…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  const finalText = maxBytes > suffixBytes ? `${out.trimEnd()}${suffix}` : out;
  return {
    text: finalText,
    truncated: true,
    bytes: Buffer.byteLength(finalText, 'utf8'),
  };
}

/**
 * Validate a user-supplied custom handoff packet against the 4096 UTF-8 byte ceiling.
 */
export function validateCustomHandoffPacket(
  packetMarkdown: string,
  maxBytes: number = MAX_HANDOFF_PACKET_BYTES,
): HandoffPacketValidationResult {
  const bytes = Buffer.byteLength(packetMarkdown, 'utf8');
  if (bytes > maxBytes) {
    return {
      ok: false,
      code: 'PACKET_TOO_LARGE',
      error: `Handoff packet exceeds ${maxBytes} UTF-8 bytes (${bytes} bytes).`,
      bytes,
    };
  }
  return { ok: true, bytes };
}

/**
 * Only direct desktop sessions (not IM-channel bound and not bound to a fixed
 * Employee desk) are eligible for manual offline handoff creation.
 */
export function validateHandoffEligibility(
  meta: SessionMetadata,
  options?: {
    boundEmployeeId?: string | null;
    employeeIdVerified?: boolean;
    sessionState?: string | null;
    isBusy?: boolean;
    waitingForUser?: boolean;
    hasBackgroundWork?: boolean;
    hasQueuedWork?: boolean;
  },
): HandoffEligibilityResult {
  const originKind = meta.origin?.kind;
  const isNonDesktopOrigin = Boolean(
    originKind && originKind !== 'desktop' && originKind !== 'unknown',
  );
  const isImOrNonDesktop =
    isNonDesktopOrigin
    || isAutomationHistoryOrigin(meta.origin, meta)
    || meta.sessionKind === 'meeting'
    || isLegacyImChannelSource(meta.source)
    || (typeof meta.source === 'string' && meta.source.trim().length > 0 && meta.source !== 'desktop');
  if (isImOrNonDesktop) {
    return {
      allowed: false,
      code: 'HANDOFF_UNSUPPORTED',
      error: 'IM channel, automation, or group sessions do not support manual offline handoff.',
    };
  }

  const boundEmployeeId = options?.boundEmployeeId?.trim();
  if (boundEmployeeId) {
    return {
      allowed: false,
      code: 'HANDOFF_UNSUPPORTED',
      error: 'Fixed employee sessions do not support manual offline handoff.',
    };
  }

  if (!options?.employeeIdVerified) {
    const rawMetaEmployeeId = meta.employeeId?.trim();
    if (
      rawMetaEmployeeId
      && (
        rawMetaEmployeeId.startsWith('emp-')
        || (
          rawMetaEmployeeId !== meta.id.trim()
          && rawMetaEmployeeId !== meta.continuationOf?.sessionId?.trim()
        )
      )
    ) {
      return {
        allowed: false,
        code: 'HANDOFF_UNSUPPORTED',
        error: 'Fixed employee sessions do not support manual offline handoff.',
      };
    }
  }

  if (
    isHandoffRuntimeStateActive({
      sessionState: options?.sessionState,
      isBusy: options?.isBusy,
      waitingForUser: options?.waitingForUser,
      hasBackgroundWork: options?.hasBackgroundWork,
      hasQueuedWork: options?.hasQueuedWork,
    })
  ) {
    return {
      allowed: false,
      code: 'HANDOFF_UNSUPPORTED',
      error: 'Active or running sessions do not support manual offline handoff until the current turn finishes.',
    };
  }

  return { allowed: true };
}

const FILE_REF_PATTERN =
  /(?:^|[\s`('"[（【])((?:[A-Za-z]:\\|\/|\.{1,2}\/)?[\w.-]+(?:[\\/][\w.@-]+)+\.[A-Za-z0-9]{1,12})(?=$|[\s`)'"\],;:：。，）】#?])/gu;

const TODO_LINE_PATTERN = /^\s*(?:[-*]\s*\[\s\]\s+|TODO[:：]\s*|待办[:：]\s*|下一步[:：]\s*)(.+)$/iu;

function extractActiveFileRefs(messages: readonly SessionTextMessage[], limit = 12): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && refs.length < limit; i -= 1) {
    const text = messages[i].content;
    FILE_REF_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FILE_REF_PATTERN.exec(text)) !== null) {
      const candidate = match[1]?.trim();
      if (!candidate || candidate.startsWith('http://') || candidate.startsWith('https://')) continue;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      refs.push(candidate);
      if (refs.length >= limit) break;
    }
  }
  return refs;
}

function extractOpenTodos(messages: readonly SessionTextMessage[], limit = 8): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && items.length < limit; i -= 1) {
    const lines = messages[i].content.split(/\r?\n/u);
    for (const line of lines) {
      const match = TODO_LINE_PATTERN.exec(line);
      const item = match?.[1]?.trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      items.push(item.slice(0, 180));
      if (items.length >= limit) break;
    }
  }
  return items;
}

function compactSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/gu, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Deterministic, pure-local, 0-LLM structured handoff packet generator.
 * Extracts metadata, recent visible turns, active file references, and open
 * todos, bounded strictly to <= 4096 UTF-8 bytes.
 */
export function buildOfflineHandoffPacket(
  meta: SessionMetadata,
  messages: readonly SessionMessage[],
  maxBytes: number = MAX_HANDOFF_PACKET_BYTES,
): OfflineHandoffPacketResult {
  const projected = messages
    .map(projectSessionTextMessage)
    .filter((m): m is SessionTextMessage => m !== null && m.content.trim().length > 0);

  const recentTurns = projected.slice(-8);
  const fileRefs = extractActiveFileRefs(projected.slice(-24));
  const todos = extractOpenTodos(projected.slice(-16));
  const latestUser = [...projected].reverse().find((m) => m.role === 'user');
  const latestAssistant = [...projected].reverse().find((m) => m.role === 'assistant');

  const lines: string[] = [
    '# 会话接力状态包',
    '',
    `- 原会话：${meta.title || meta.id} (${meta.id})`,
    ...(meta.runtime || meta.model
      ? [`- 原配置：${[meta.runtime ?? 'builtin', meta.model].filter(Boolean).join(' / ')}`]
      : []),
    `- 原始消息数：${messages.length}`,
  ];

  if (latestUser || latestAssistant || recentTurns.length > 0) {
    lines.push('', '## 最近目标与进展');
    if (latestUser) {
      lines.push(`- 最近用户诉求：${compactSingleLine(latestUser.content, 300)}`);
    }
    if (latestAssistant) {
      lines.push(`- 最新进展摘要：${compactSingleLine(latestAssistant.content, 360)}`);
    }
    const olderTurns = recentTurns.slice(0, Math.max(0, recentTurns.length - 2));
    for (const turn of olderTurns) {
      const label = turn.role === 'user' ? '用户' : '助手';
      lines.push(`- [${label}] ${compactSingleLine(turn.content, 180)}`);
    }
  }

  if (fileRefs.length > 0) {
    lines.push('', '## 活跃文件引用');
    for (const ref of fileRefs) {
      lines.push(`- \`${ref}\``);
    }
  }

  if (todos.length > 0) {
    lines.push('', '## 待办与未完成事项');
    for (const todo of todos) {
      lines.push(`- [ ] ${todo}`);
    }
  }

  const rawMarkdown = lines.join('\n');
  const bounded = truncateUtf8Bytes(rawMarkdown, maxBytes);

  return {
    sessionId: meta.id,
    title: meta.title || meta.id,
    packetMarkdown: bounded.text,
    packetBytes: bounded.bytes,
    messageCount: messages.length,
    truncated: bounded.truncated,
  };
}
