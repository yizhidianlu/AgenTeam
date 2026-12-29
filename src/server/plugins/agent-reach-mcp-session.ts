import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerDefinition } from '../../shared/config-types';
import type { SessionMetadata } from '../types/session';
import { getSidecarPort } from '../session-core/sidecar-port';
import { resolveAgenteamDataDir } from '../utils/data-root';

export const REACH_ID = 'agent-reach-cloud';
export const REACH_PATH = '/api/plugins/agent-reach/mcp';
const secret = randomBytes(32);

// Disk is a negative filter only. Rust reauthorizes both discovery and every paid operation.
export function reachSession(meta?: SessionMetadata | null) {
  const port = getSidecarPort();
  if (
    !port ||
    process.env.AGENTEAM_SIDECAR_ROLE !== 'session' ||
    !process.env.AGENTEAM_SIDECAR_ID ||
    !process.env.AGENTEAM_MANAGEMENT_PORT ||
    !meta?.id ||
    meta.origin?.kind !== 'desktop' ||
    meta.cronTaskId ||
    meta.peerReviewRunContext ||
    meta.systemMaintenanceKind ||
    meta.hidden ||
    (meta.source && meta.source !== 'desktop')
  )
    return;
  const runtime =
    meta.runtime === 'codex'
      ? meta.runtimeSource === 'managed-provider'
        ? 'managed-codex'
        : undefined
      : (meta.runtime ?? 'builtin');
  if (
    !runtime ||
    !['managed-codex', 'builtin', 'claude-code', 'antigravity'].includes(
      runtime,
    )
  )
    return;
  const dir = join(resolveAgenteamDataDir(), 'hub');
  try {
    const account = JSON.parse(readFileSync(join(dir, 'account.json'), 'utf8'));
    if (account.state !== 'signedIn' || !account.baseUrl || !account.userId)
      return;
    const key = (team: string) =>
      createHash('sha256')
        .update([account.baseUrl, account.userId, team].join('\n'))
        .digest('hex');
    const teamId = readFileSync(join(dir, 'reach-' + key('*')), 'utf8');
    if (!teamId || !account.teams.some((t: { id: string }) => t.id === teamId))
      return;
    const scope = key(teamId);
    if (readFileSync(join(dir, 'reach-' + scope), 'utf8') !== 'on') return;
    const token = createHmac('sha256', secret)
      .update(JSON.stringify([meta.id, runtime, scope]))
      .digest('hex');
    const server: McpServerDefinition = {
      id: REACH_ID,
      name: 'Agent Reach Cloud',
      isBuiltin: true,
      isFree: false,
      type: 'http',
      url: 'http://127.0.0.1:' + port + REACH_PATH,
      headers: { Authorization: 'Bearer ' + token },
    };
    return { server, teamId, scope, runtime, sessionId: meta.id };
  } catch {
    return;
  }
}
