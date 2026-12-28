import { isUserFacingTurnArtifact } from './turnArtifactFilter';

export interface TurnFileEditItem {
  displayPath: string;
  status: string;
}

export function turnEditPaths(blocks: readonly unknown[], workspace: string): string[] {
  const files = new Set<string>();
  for (const value of blocks) {
    const b = value as { type?: string; name?: string; input?: { file_path?: unknown } } | null;
    if (b?.type !== 'tool_use' || !['Write', 'Edit', 'MultiEdit'].includes(b.name ?? '')) continue;
    const path = b.input?.file_path;
    if (typeof path !== 'string' || path.length > 2048) continue;
    const normalized = path.replaceAll('\\', '/');
    const prefix = workspace.replaceAll('\\', '/').replace(/\/$/, '') + '/';
    const relative = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
    if (isUserFacingTurnArtifact(relative)) files.add(relative);
    if (files.size >= 128) break;
  }
  return [...files];
}
