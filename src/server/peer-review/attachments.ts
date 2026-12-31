import { ALLOWED_IMAGE_MIME_TYPES, USER_IMAGE_ATTACHMENT_MAX_BYTES, USER_IMAGE_ATTACHMENT_MAX_COUNT } from '../../shared/fileTypes';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PeerReviewRun, PeerReviewSeatSpec, ReviewInputRef } from '../../shared/types/peer-review';
import { getActiveSessionTranscript, getAttachmentPath, getPersistedSessionMetadata } from '../SessionStore';
import { resolveImagePayload } from '../runtimes/image-payload';
import type { ImagePayload } from '../runtimes/types';
import { ANTIGRAVITY_INLINE_MEDIA_SAFE_BUDGET_BYTES } from '../runtimes/media-budget-guard';
import { withFrozenReviewFiles } from './context-packet';
import { check, readReviewFile, root, ReviewInputError, withConversionDirectory } from './input-storage';
export { readReviewFile, releaseInput, sweepReviewInputs, ReviewInputError } from './input-storage';
import { detectImageMimeFromBuffer } from '../utils/image-mime';
import { lookupModelModalitySupport } from '../utils/model-capabilities';
import { managementApi } from '../utils/management-api-client';
import { assertPeerReviewReadOnlyDelivery, isSensitiveHostPath, validateCallerWorkspacePath } from './guardrails';

const MiB = 1024 ** 2;
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
type Owner = Pick<PeerReviewRun, 'callerSessionId' | 'idempotencyKey'>;
type Input = Owner & { text: string; contextPacket: string; images?: ImagePayload[] };
type Item = { name: string; mimeType: string; size: number; id: string; path: string; source?: string; text?: string };
type Snapshot = { owner: string; workspace: string; text: string; contextPacket: string; items: Item[]; fingerprint: string };
const key = (o: Owner) => sha(JSON.stringify([o.callerSessionId, o.idempotencyKey]));
const safeId = (id: string) => /^[\w-]{1,160}$/.test(id);

export async function publishedOwnerWorkspace(session: string, bound: () => string) {
  check(safeId(session) && bound() === session);
  const active = getActiveSessionTranscript(session);
  if (active) {
    check(!active.metadata.materializationSourceSessionId && active.metadata.materializationState !== 'prepared');
    check(await active.writer.flush());
  }
  // Recheck binding after I/O, using the same disk authority as seat delivery.
  return ownerWorkspace(session, bound());
}

export function ownerWorkspace(session: string, bound: string | undefined) {
  check(safeId(session) && bound === session);
  const meta = getPersistedSessionMetadata(session);
  check(meta?.agentDir && !meta.hidden && !meta.peerReviewRunContext);
  check(!meta.materializationSourceSessionId && meta.materializationState !== 'prepared');
  try {
    return validateCallerWorkspacePath(meta.agentDir);
  } catch {
    throw new ReviewInputError();
  }
}

async function extractDocument(sourcePath: string) {
  return withConversionDirectory(outputRoot => convertDocument(sourcePath, outputRoot));
}

async function convertDocument(sourcePath: string, outputRoot: string) {
  let response = await managementApi('/api/document/convert', 'POST', { sourcePath, outputRoot });
  for (let i = 0; i < 240; i++) {
    const job = response.job as { jobId: string; state: string; output: { documentPath: string } };
    check(response.ok && job);
    if (['succeeded', 'succeeded_with_warnings'].includes(job.state)) {
      const p = job.output.documentPath;
      const text = new TextDecoder('utf8', { fatal: true }).decode(readReviewFile(dirname(p), basename(p), MiB));
      check(text.trim() && !text.includes('\0') && !/data:[^,]*;base64,/i.test(text));
      return text;
    }
    check(['queued', 'running'].includes(job.state));
    await delay(500);
    response = await managementApi('/api/document/status?jobId=' + encodeURIComponent(job.jobId));
  }
  const jobId = (response.job as { jobId?: string } | undefined)?.jobId;
  if (jobId) await managementApi('/api/document/cancel', 'POST', { jobId });
  throw new ReviewInputError();
}

function persist(session: string, id: string, suffix: string, bytes: Buffer) {
  check(safeId(session) && /^\.[a-z0-9]{1,12}$/i.test(suffix));
  const dir = getAttachmentPath(session);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(!lstatSync(getAttachmentPath('')).isSymbolicLink() && !lstatSync(dir).isSymbolicLink());
  const path = session + '/' + id + suffix;
  try { writeFileSync(getAttachmentPath(path), bytes, { flag: 'wx', mode: 0o600 }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    check(readReviewFile(getAttachmentPath(''), path, bytes.length).equals(bytes));
  }
  return path;
}

export function validateReviewBudget(sizes: number[], seats: PeerReviewSeatSpec[]) {
  if (!sizes.length) return;
  const total = sizes.reduce((a, n) => a + n, 0);
  check(sizes.length <= USER_IMAGE_ATTACHMENT_MAX_COUNT && sizes.every(n => n > 0 && n <= USER_IMAGE_ATTACHMENT_MAX_BYTES) && total <= 32 * MiB);
  if (seats.some(s => s.runtime === 'antigravity')) check(total <= ANTIGRAVITY_INLINE_MEDIA_SAFE_BUDGET_BYTES);
  const blocked = seats.filter(s => !s.modelId || lookupModelModalitySupport(s.modelId, 'image', s.providerId).status !== 'supported');
  if (blocked.length) throw new ReviewInputError(blocked.map(s => s.displayName + ' (' + (s.modelId || s.runtime) + ')'));
}

function reference(id: string, data: Buffer, items: Item[]) {
  const imageCount = items.filter(i => i.mimeType.startsWith('image/')).length;
  return { inputSnapshotId: id, inputSnapshotDigest: sha(data), inputSnapshotSummary: {
    imageCount, fileCount: items.length - imageCount, totalBytes: items.reduce((n, i) => n + i.size, 0),
  } };
}

export async function prepareInput(input: Input, bound?: string, extract = extractDocument) {
  const workspace = ownerWorkspace(input.callerSessionId, bound);
  check(typeof input.idempotencyKey === 'string' && typeof input.text === 'string' && typeof input.contextPacket === 'string' &&
    (!input.images || Array.isArray(input.images)));
  check(input.idempotencyKey && input.text.length <= 64000 && input.contextPacket.length <= 96000);
  const id = key(input);
  const fingerprint = sha(JSON.stringify([input.text, input.images]));
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  check(!lstatSync(root()).isSymbolicLink());
  const file = join(root(), id);
  if (existsSync(file)) {
    const data = readReviewFile(root(), id, MiB);
    const snapshot = JSON.parse(data.toString()) as Snapshot;
    check(snapshot.fingerprint === fingerprint && snapshot.workspace === workspace);
    return reference(id, data, snapshot.items);
  }
  const items: Item[] = [];
  const sizes: number[] = [];
  const files = [...new Set(Array.from(input.text.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s"]+))/g), m => m[1] || m[2]))];
  check(files.length <= 12 && (input.images?.length ?? 0) <= USER_IMAGE_ATTACHMENT_MAX_COUNT);
  async function add(name: string, bytes: Buffer, mime?: string, source?: string) {
    check(name && name.length <= 255 && !/[\0\r\n]/.test(name));
    const digest = sha(bytes);
    const detected = detectImageMimeFromBuffer(bytes);
    const suffix = extname(name).toLowerCase();
    if (mime || detected || /^\.(png|jpe?g|webp|gif)$/.test(suffix)) {
      check(detected && (!mime || mime === detected) && !/^\.(pdf|docx?|xlsx?|ods|pptx?)$/.test(suffix));
      sizes.push(bytes.length);
      validateReviewBudget(sizes, []);
      const path = persist(input.callerSessionId, digest, '.' + detected.slice(6), bytes);
      items.push({ name, path, id: digest, size: bytes.length, mimeType: detected, source });
      return;
    }
    const doc = /^\.(pdf|docx?|xlsx?|ods|pptx?)$/.test(suffix);
    check(doc || (bytes.length <= 128 * 1024 && !bytes.includes(0)));
    const path = persist(input.callerSessionId, digest, suffix || '.txt', bytes);
    const text = doc ? await extract(getAttachmentPath(path)) : new TextDecoder('utf8', { fatal: true }).decode(bytes);
    check(text.trim() && !text.includes('\0') && text.length <= 48000);
    items.push({ name, path, id: digest, size: bytes.length, mimeType: doc ? 'application/octet-stream' : 'text/plain', text, source });
  }
  for (const image of input.images ?? []) {
    check(ALLOWED_IMAGE_MIME_TYPES.includes(image.mimeType));
    if (image.kind === 'attachment_ref') {
      check(image.relativePath.startsWith(input.callerSessionId + '/') && !('data' in image));
      readReviewFile(getAttachmentPath(''), image.relativePath, 10 * MiB);
    }
    const resolved = resolveImagePayload(input.callerSessionId, image);
    await add(image.name, Buffer.from(resolved.data, 'base64'), image.mimeType.replace('image/jpg', 'image/jpeg'));
  }
  for (const source of files) {
    check(!isSensitiveHostPath(resolve(workspace, source)) && !/(^|[\\/])\.(git|ssh|env|agenteam)([./\\]|$)/i.test(source));
    await add(basename(source), readReviewFile(workspace, source, 16 * MiB), undefined, source);
  }
  check(items.reduce((n, i) => n + (i.text?.length ?? 0), 0) <= 48000);
  const data = Buffer.from(JSON.stringify({ owner: input.callerSessionId, workspace, text: input.text, contextPacket: input.contextPacket, items, fingerprint }));
  check(data.length <= MiB);
  writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  return reference(id, data, items);
}

export function loadInput(owner: Owner & ReviewInputRef, seats: PeerReviewSeatSpec[]) {
  const id = key(owner);
  check(owner.inputSnapshotId === id);
  let data: Buffer;
  try { data = readReviewFile(root(), id, MiB); } catch { throw new ReviewInputError(); }
  check(sha(data) === owner.inputSnapshotDigest);
  const snapshot = JSON.parse(data.toString()) as Snapshot;
  check(snapshot.owner === owner.callerSessionId && ownerWorkspace(owner.callerSessionId, snapshot.owner) === snapshot.workspace);
  const images = snapshot.items.filter(i => i.mimeType.startsWith('image/'));
  validateReviewBudget(images.map(i => i.size), seats);
  for (const item of snapshot.items) {
    check(item.path.startsWith(owner.callerSessionId + '/') && sha(readReviewFile(getAttachmentPath(''), item.path, item.size)) === item.id);
    if (item.source) check(sha(readReviewFile(snapshot.workspace, item.source, item.size)) === item.id);
  }
  const packet = snapshot.contextPacket.includes(snapshot.text.trim()) ? snapshot.contextPacket
    : [snapshot.contextPacket, snapshot.text].join('\n');
  const contextPacket = withFrozenReviewFiles(packet, snapshot.items);
  return { ...snapshot, contextPacket, images, ...reference(id, data, snapshot.items) };
}

export function issueImages(session: string, snapshot: ReturnType<typeof loadInput>) {
  check(safeId(session) && session !== snapshot.owner);
  return snapshot.images.map(item => {
    const bytes = readReviewFile(getAttachmentPath(''), item.path, item.size);
    check(sha(bytes) === item.id);
    const copy = 'review-' + item.id + extname(item.path);
    writeFileSync(join(root(), [snapshot.inputSnapshotId, session, copy].join('.')), '', { mode: 0o600 });
    return { id: item.id, name: item.name, mimeType: item.mimeType, sizeBytes: item.size, isImage: true,
      relativePath: persist(session, 'review-' + item.id, extname(item.path), bytes) };
  });
}

export async function authorizeReviewDelivery(
  msg: import('../inbox/types').PendingInboxMessage,
  bound: (() => string) | undefined,
  client: Pick<import('./rust-client').PeerReviewRustClient, 'getRun'>,
) {
  const id = msg.toSessionId;
  check(bound?.() === id && safeId(id) && msg.kind === 'request' && !msg.replyBack && !msg.networkReturn &&
    !msg.sessionEvent && !msg.attachments?.length && !msg.fromSessionId);
  const meta = getPersistedSessionMetadata(id);
  const ctx = meta?.peerReviewRunContext;
  const grant = ctx?.inputDelivery;
  check(meta?.hidden && ctx && grant && grant.messageId === msg.messageId && grant.promptHash === sha(msg.text));
  const run = await client.getRun(ctx.runId);
  const seat = run.seats.find(s => s.spec.seatId === ctx.seatId);
  const state = ctx.target === 'synthesis' ? run.synthesis : seat?.[ctx.target];
  const phase = { r1: 'round1_running', r2: 'round2_running', synthesis: 'synthesizing' }[ctx.target];
  check(run.runId === ctx.runId && run.phase === phase && run.fence === ctx.fence && state?.runSessionId === id &&
    state.attempt === ctx.attempt && ['dispatched', 'running'].includes(state.status) && bound?.() === id);
  check(ctx.target === 'synthesis' ? !ctx.seatId : seat && seat.spec.employeeId === meta.employeeId);
  check(meta.runtime && meta.agentDir && meta.employeeId);
  const locked = assertPeerReviewReadOnlyDelivery({ employeeId: meta.employeeId, runtime: meta.runtime,
    advisoryTeamWorkspacePath: meta.agentDir, homeDir: ctx.homeDir });
  check(meta.permissionMode === locked.permissionMode);
  const snapshot = loadInput(run, []);
  if (snapshot.images.length) {
    check(meta.model && grant.modelId === meta.model && (!grant.providerId || grant.providerId === meta.providerId) &&
      lookupModelModalitySupport(meta.model, 'image', meta.providerId).status === 'supported');
    if (meta.runtime === 'antigravity') check(snapshot.images.reduce((n, i) => n + i.size, 0) <= ANTIGRAVITY_INLINE_MEDIA_SAFE_BUDGET_BYTES);
  }
  return issueImages(id, snapshot);
}
