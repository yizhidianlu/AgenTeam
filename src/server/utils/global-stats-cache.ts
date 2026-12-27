import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from '../../shared/systemReminder';
import type { TranscriptMessage } from '../../shared/sessionTranscript';
import { isValidProductSessionId, resolveTranscriptFormat } from '../../shared/transcriptFormat';
import { decodeTranscriptHeader, TRANSCRIPT_MAX_LINE_BYTES, type TranscriptBatch } from '../session-transcript/codec';
import type { SessionMetadata } from '../types/session';
import { isHumanUserMessage } from './session-message-preview';
import { aggregateUsageRows, type SessionUsage, type UsageRow } from './usage-stats';

type Metadata = SessionMetadata & { needsUser?: boolean };
type State = UsageRow & { text: string; attached: boolean };
const legacyLimit = 16 * 1024 * 1024;

function state(message: TranscriptMessage): State {
  return {
    timestampMs: Date.parse(message.timestamp), role: message.role,
    usage: message.usage, attached: Boolean(message.attachments?.length),
    text: message.role === 'user' ? preview(message.content) : '',
  };
}

// Stored block arrays serialize to JSON starting with '[' (even empty arrays).
// Thus block mutations never change the existing human-query classification.
function preview(content: TranscriptMessage['content']): string {
  if (typeof content !== 'string') return '[';
  const limit = 65536;
  if (content.length <= limit) return content;
  // Preserve envelope boundaries across appends and copy slices to avoid pinning large chunks.
  let rest = content.trimStart();
  let result = '';
  for (let depth = 0; depth < 8 && rest.startsWith(SYSTEM_REMINDER_OPEN); depth++) {
    const end = rest.indexOf(SYSTEM_REMINDER_CLOSE);
    const part = end < 0 ? rest : rest.slice(0, end + SYSTEM_REMINDER_CLOSE.length);
    result += part.length <= 8000 ? part : part.slice(0, 4000) + part.slice(-4000);
    if (end < 0) return Buffer.from(result).toString();
    rest = rest.slice(part.length).trimStart();
  }
  return Buffer.from(result + rest.slice(0, limit - result.length)).toString();
}

function compact(m: State, session: Metadata): UsageRow {
  const { timestampMs, role, usage } = m;
  if (role === 'user') {
    const human = isHumanUserMessage({
      content: m.text, attachments: m.attached ? [{ id: '', name: '', mimeType: '', path: '' }] : undefined,
    }, session.origin);
    return { timestampMs, role, human };
  }
  if (!usage) return { timestampMs, role };
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, model, providerId, modelUsage } = usage;
  return { timestampMs, role, usage: {
    inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, model, providerId,
    modelUsage: modelUsage && Object.fromEntries(Object.entries(modelUsage).filter(([, value]) => value)),
  } };
}

const suffixLength = ',"checksum":""}'.length + 64;

class UsageDecoder {
  private revision = -1;
  private complete = false;
  private messages = new Map<string, State>();

  constructor(private session: Metadata) {}

  push(line: string): boolean {
    if (this.revision < 0) {
      const header = decodeTranscriptHeader(line, this.session.id);
      this.revision = header.baseRevision;
      this.complete = !header.baseline;
      return true;
    }
    // Observational read only. Recovery and write authorization still use the
    // full checksum-verifying decoder. Fast path only for canonical deltas.
    if (!/^,"checksum":"[a-f0-9]{64}"}$/.test(line.slice(-suffixLength))) return false;
    const head = /^\{"batch":\{"id":"[^"\\]+","mode":"delta","fromRevision":(\d+),"revision":(\d+),"operations":\[/.exec(line);
    if (head && this.complete && Number(head[1]) === this.revision + 1
      && Number.isSafeInteger(Number(head[2])) && Number(head[2]) >= Number(head[1])
      && line.endsWith(']}', line.length - suffixLength)
      && (head[0].length === line.length - suffixLength - 2 || line.startsWith('{"kind":', head[0].length))
      && !/"(?:message-create|message-update|messages-remove|content-confirm|block-upsert)"/.test(line)
      && !/"text-append"(?!,"messageId":"[^"\\]+","blockId":)/.test(line)) {
      this.revision = Number(head[2]);
      return true;
    }
    const batch: TranscriptBatch = JSON.parse(line).batch;
    if (!Number.isSafeInteger(batch.fromRevision) || !Number.isSafeInteger(batch.revision)
      || typeof batch.id !== 'string' || !Array.isArray(batch.operations)) return false;
    if (batch.mode === 'baseline') {
      if (this.complete || batch.fromRevision !== 0 || batch.revision !== this.revision) return false;
    } else if (batch.mode !== 'delta' || !this.complete || batch.fromRevision !== this.revision + 1
      || batch.revision < batch.fromRevision) return false;

    const changes = new Map<string, State | undefined>();
    const current = (id: string) => changes.has(id) ? changes.get(id) : this.messages.get(id);
    for (const op of batch.operations) {
      if (op.kind === 'message-create') {
        if (current(op.message.id)) return false;
        changes.set(op.message.id, state(op.message));
      } else if (op.kind === 'messages-remove') {
        for (const id of op.messageIds) changes.set(id, undefined);
      } else if ('messageId' in op) {
        const m = current(op.messageId);
        if (!m) return false;
        if (op.kind === 'message-update') {
          const next = { ...m };
          if ('usage' in op.details) next.usage = op.details.usage;
          if ('attachments' in op.details) next.attached = Boolean(op.details.attachments?.length);
          if (op.clear?.includes('usage')) delete next.usage;
          if (op.clear?.includes('attachments')) next.attached = false;
          changes.set(op.messageId, next);
        } else if (m.role === 'user') {
          if (op.kind === 'content-confirm') changes.set(op.messageId, { ...m, text: preview(op.content) });
          if (op.kind === 'block-upsert') changes.set(op.messageId, { ...m, text: '[' });
          if (op.kind === 'text-append' && !op.blockId && op.field === 'text') {
            changes.set(op.messageId, { ...m, text: preview(m.text + op.text) });
          }
        }
      }
    }
    for (const [id, m] of changes) {
      if (m) this.messages.set(id, m);
      else this.messages.delete(id);
    }
    this.revision = batch.revision;
    if (batch.mode === 'baseline' && batch.baselineEnd) this.complete = true;
    return true;
  }

  finish() {
    return this.complete ? Array.from(this.messages.values(), m => compact(m, this.session)) : [];
  }
}

export async function scanUsage(file: string, session: Metadata): Promise<UsageRow[]> {
  const decoder = session.transcriptFormat === 2 ? new UsageDecoder(session) : undefined;
  const json = file.endsWith('.json');
  const limit = decoder ? TRANSCRIPT_MAX_LINE_BYTES : legacyLimit;
  const rows: UsageRow[] = [];
  const stream = createReadStream(file, { highWaterMark: 256 * 1024 });
  let parts: Buffer[] = [];
  let bytes = 0;
  let chunks = 0;
  function consume(line: string) {
    try {
      if (decoder) return decoder.push(line);
      if (json) {
        for (const message of JSON.parse(line).messages) rows.push(compact(state(message), session));
      } else {
        rows.push(compact(state(JSON.parse(line)), session));
      }
      return true;
    } catch {
      if (json) console.warn('[global-stats] Invalid legacy JSON');
      return !decoder;
    }
  }
  try {
    outer: for await (const chunk of stream) {
      if (++chunks % 4 === 0) await setImmediate();
      let start = 0;
      while (start < chunk.length) {
        const end = json ? -1 : chunk.indexOf(10, start);
        const stop = end < 0 ? chunk.length : end;
        bytes += stop - start;
        if (bytes > limit) {
          if (json) console.warn('[global-stats] Oversized legacy JSON');
          if (decoder || json) break outer;
        } else if (end < 0 || parts.length) {
          parts.push(chunk.subarray(start, stop));
        }
        if (end < 0) break;
        if (bytes <= limit && !consume(parts.length
          ? Buffer.concat(parts).toString() : chunk.toString('utf8', start, stop))) break outer;
        bytes = 0;
        parts = [];
        start = end + 1;
      }
    }
    if (!decoder && bytes && bytes <= limit) consume(Buffer.concat(parts).toString());
    return decoder ? decoder.finish() : rows;
  } finally {
    stream.destroy();
  }
}

async function listing(dir: string) {
  try {
    return new Set((await readdir(dir)).map(name => process.platform === 'win32' ? name.toLowerCase() : name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set<string>();
    // Without a directory listing we cannot exclude a format conflict.
    return undefined;
  }
}

async function locate(root: string, session: Metadata, legacy: Set<string>, v2: Set<string>) {
  const { id, transcriptFormat } = session;
  const key = process.platform === 'win32' ? id.toLowerCase() : id;
  const jsonl = legacy.has(key + '.jsonl');
  const legacyFileExists = jsonl || legacy.has(key + '.json');
  const v2FileExists = v2.has(key + '.jsonl');
  const format = resolveTranscriptFormat({ metadataExists: true, transcriptFormat, legacyFileExists, v2FileExists });
  if (format !== 'v2' && format !== 'legacy') return;
  if (!legacyFileExists && !v2FileExists) return;
  const file = format === 'v2' ? join(root, 'sessions-v2', id + '.jsonl')
    : join(root, 'sessions', id + (jsonl ? '.jsonl' : '.json'));
  const info = await stat(file);
  if (!info.isFile()) return;
  const stamp = JSON.stringify([file, info.size, info.mtimeMs, session.providerId, session.origin]);
  return { file, stamp, mtimeMs: info.mtimeMs };
}

function summarize(session: Metadata, entries: UsageRow[]): SessionUsage {
  let maxTimestampMs = -Infinity;
  for (const row of entries) if (row.timestampMs > maxTimestampMs) maxTimestampMs = row.timestampMs;
  return { entries, maxTimestampMs, providerId: session.providerId };
}

export class GlobalUsageStatsService {
  private cache = new Map<string, { stamp: string; data: SessionUsage }>();
  private flight?: Promise<SessionUsage[]>;

  constructor(
    private root: string | (() => string),
    private metadata: () => Metadata[],
    private active: (id: string) => Iterable<TranscriptMessage> | undefined,
    private read = scanUsage,
  ) {}

  async getStats(days: 7 | 30 | 60, now = Date.now()) {
    this.flight ??= this.sync(now - 60 * 86400000).finally(() => { this.flight = undefined; });
    return aggregateUsageRows(await this.flight, now - days * 86400000);
  }

  private async sync(cutoff: number) {
    const root = typeof this.root === 'string' ? this.root : this.root();
    const sessions = this.metadata().filter(s => isValidProductSessionId(s.id));
    const [legacy, v2] = await Promise.all(['sessions', 'sessions-v2'].map(dir => listing(join(root, dir))));
    const next = new Map<string, { stamp: string; data: SessionUsage }>();
    const result: SessionUsage[] = [];
    // Parallelize only metadata lookups. At most one transcript is open.
    for (let i = 0; i < sessions.length; i += 64) {
      await setImmediate();
      const group = sessions.slice(i, i + 64);
      const files = await Promise.all(group.map(s => !legacy || !v2 || this.active(s.id)
        ? undefined : locate(root, s, legacy, v2).catch(() => undefined)));
      for (const [j, session] of group.entries()) {
        const live = this.active(session.id);
        const source = files[j];
        let data: SessionUsage;
        try {
          if (live) {
            data = summarize(session, Array.from(live, m => compact(state(m), session)));
          } else if (source) {
            const cached = this.cache.get(session.id);
            if (cached?.stamp === source.stamp) data = cached.data;
            else {
              if (source.mtimeMs < cutoff && Date.parse(session.lastActiveAt) < cutoff) continue;
              data = summarize(session, await this.read(source.file, session));
            }
            if (next.size < 4096) next.set(session.id, { stamp: source.stamp, data });
          } else continue;
          if (!session.needsUser || data.entries.some(m => m.role === 'user')) result.push(data);
        } catch {
          // An unavailable history must not invalidate other sessions or be cached.
          continue;
        }
      }
    }
    this.cache = next;
    return result;
  }
}
