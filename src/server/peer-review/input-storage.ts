import { constants, closeSync, existsSync, fstatSync, lstatSync, readdirSync, rmSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import { resolveAgenteamDataDir } from '../utils/data-root';

const MiB = 1024 ** 2;
const getAttachmentPath = (id: string) => join(resolveAgenteamDataDir(), 'attachments', id);
export const root = () => join(resolveAgenteamDataDir(), 'peer-reviews', 'inputs');

export class ReviewInputError extends Error {
  constructor(readonly seats: string[] = []) { super(seats.join(', ') || 'Review input unavailable'); }
}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new ReviewInputError();
}
// Check every parent both before and after opening. Read only the pinned inode.
export function readReviewFile(base: string, name: string, limit: number) {
  const parts = name.split(/[\\/]/);
  check(parts.every(p => p && p !== '.' && p !== '..' && !/[:\0]|[. ]$/.test(p)));
  check(!lstatSync(base).isSymbolicLink());
  const canonical = realpathSync.native(base);
  const verify = () => {
    let path = canonical;
    for (const part of parts) {
      path = join(path, part);
      check(!lstatSync(path).isSymbolicLink() && relative(path, realpathSync.native(path)) === '');
    }
    return path;
  };
  const path = verify();
  const before = lstatSync(path, { bigint: true });
  check(before.isFile() && before.nlink === 1n && before.size <= BigInt(limit));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const file = fstatSync(fd, { bigint: true });
    check(file.ino === before.ino && file.dev === before.dev && file.size === before.size && verify() === path);
    const bytes = Buffer.alloc(Number(file.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      check(n > 0);
      offset += n;
    }
    check(fstatSync(fd, { bigint: true }).ctimeNs === before.ctimeNs);
    return bytes;
  } finally { closeSync(fd); }
}

// Only host-created copies carry a marker. Caller originals back the visible
// transcript and survive cancellation. A wait-for-user run keeps its manifest.
export function releaseInput(id?: string, keepManifest = false) {
  if (!id || !/^[a-f0-9]{64}$/.test(id) || !existsSync(root())) return;
  for (const file of readdirSync(root())) {
    if (!file.startsWith(id + '.')) continue;
    const match = /^[a-f0-9]{64}\.([\w-]+)\.(review-[a-f0-9]{64}\.(?:png|jpeg|gif|webp))$/.exec(file);
    if (!match) continue;
    const dir = getAttachmentPath(match[1]);
    if (existsSync(dir) && !lstatSync(dir).isSymbolicLink()) rmSync(join(dir, match[2]), { force: true });
    rmSync(join(root(), file), { force: true });
  }
  if (!keepManifest) rmSync(join(root(), id), { force: true });
}

export function sweepReviewInputs(deletedOwner?: string) {
  if (!existsSync(root())) return;
  if (!readdirSync(root()).some(f => /^[a-f0-9]{64}$/.test(f))) return;
  const runs = join(dirname(root()), 'runs');
  const live = new Map<string, PeerReviewRun>();
  if (existsSync(runs)) {
    for (const file of readdirSync(runs)) {
      if (!/^[\w-]+\.json$/.test(file)) continue;
      const run = JSON.parse(readReviewFile(runs, file, 16 * MiB).toString()) as PeerReviewRun;
      if (run.inputSnapshotId) live.set(run.inputSnapshotId, run);
    }
  }
  for (const file of readdirSync(root())) {
    if (!/^[a-f0-9]{64}$/.test(file)) continue;
    const run = live.get(file);
    if (deletedOwner) {
      const owner = run?.callerSessionId ?? (JSON.parse(readReviewFile(root(), file, MiB).toString()) as { owner: string }).owner;
      if (owner === deletedOwner) releaseInput(file);
    } else if (run?.phase === 'wait_for_user') releaseInput(file, true);
    else if (run ? ['cancelled', 'failed', 'decided'].includes(run.phase)
      : Date.now() - lstatSync(join(root(), file)).mtimeMs > 3600000) releaseInput(file);
  }
}
