import type { MatterRecord } from '../../../shared/types/matter';

type Listener = () => void;

const pendingById = new Map<string, MatterRecord>();
const listeners = new Set<Listener>();
let snapshot: readonly MatterRecord[] = [];

function publish(): void {
  snapshot = Array.from(pendingById.values());
  for (const listener of listeners) listener();
}

export function subscribePendingMatterOverlay(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPendingMatterOverlaySnapshot(): readonly MatterRecord[] {
  return snapshot;
}

export function setPendingMatterOverlay(records: readonly MatterRecord[]): void {
  let changed = false;
  for (const record of records) {
    if (pendingById.get(record.id) !== record) {
      pendingById.set(record.id, record);
      changed = true;
    }
  }
  if (changed) publish();
}

export function clearPendingMatterOverlay(ids: readonly string[]): void {
  let changed = false;
  for (const id of ids) {
    if (pendingById.delete(id)) changed = true;
  }
  if (changed) publish();
}

export function applyPendingMatterOverlay(
  records: readonly MatterRecord[],
  overrides: readonly MatterRecord[] = snapshot,
): MatterRecord[] {
  if (overrides.length === 0) return [...records];
  const byId = new Map(overrides.map((record) => [record.id, record]));
  const seen = new Set<string>();
  const merged = records.map((record) => {
    const override = byId.get(record.id);
    if (!override) return record;
    seen.add(record.id);
    // A newer server revision wins; stale optimistic projections must not mask
    // successful writes (for example an answer submitted during the undo window).
    if (record.revision > override.revision) return record;
    return override;
  });
  for (const override of overrides) {
    if (!seen.has(override.id)) merged.push(override);
  }
  return merged;
}
