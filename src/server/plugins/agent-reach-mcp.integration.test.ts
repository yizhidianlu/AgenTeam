import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SessionMetadata } from '../types/session';
import { resolveWorkspaceConfig } from '../utils/admin-config';
import { setSidecarPort } from '../session-core/sidecar-port';
import { resolveProductExtensionMcpSelection } from '../runtimes/external-session/extensions';

const dir = mkdtempSync(join(tmpdir(), 'reach-'));
const team = '00000000-0000-4000-8000-000000000001';
const key = (id: string) =>
  createHash('sha256')
    .update('https://example.org\nuser\n' + id)
    .digest('hex');
const meta: SessionMetadata = {
  id: 'session',
  agentDir: dir,
  createdAt: '',
  lastActiveAt: '',
  title: '',
  origin: { kind: 'desktop', surface: 'launcher_input' },
};
const servers = (fields: Partial<SessionMetadata>) =>
  resolveWorkspaceConfig(dir, { ...meta, ...fields }).mcpServers.filter(
    (s) => s.id === 'agent-reach-cloud',
  );
beforeAll(() => {
  for (const k of ['AGENTEAM_HOME', 'AGENTEAM_CONFIG_DIR', 'AGENTEAM_DATA_DIR'])
    vi.stubEnv(k, dir);
  vi.stubEnv('AGENTEAM_SIDECAR_ROLE', 'session');
  vi.stubEnv('AGENTEAM_SIDECAR_ID', 'process');
  vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '11223');
  setSidecarPort(11222);
  mkdirSync(join(dir, 'hub'));
  writeFileSync(
    join(dir, 'hub', 'account.json'),
    JSON.stringify({
      state: 'signedIn',
      userId: 'user',
      baseUrl: 'https://example.org',
      teams: [{ id: team, slug: 'test' }],
    }),
  );
  writeFileSync(join(dir, 'hub', 'reach-' + key('*')), team);
  writeFileSync(join(dir, 'hub', 'reach-' + key(team)), 'on');
});
afterAll(() => {
  setSidecarPort(0);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
it.each(['builtin', 'claude-code', 'antigravity', 'codex'] as const)(
  'mounts %s via session config',
  (runtime) => {
    const result = servers({
      runtime,
      ...(runtime === 'codex'
        ? { runtimeSource: 'managed-provider' as const }
        : {}),
    });
    expect(result).toHaveLength(1);
    expect(result[0].url).toBe(
      'http://127.0.0.1:11222/api/plugins/agent-reach/mcp',
    );
    if (runtime === 'codex')
      expect(resolveProductExtensionMcpSelection([], result)).toEqual(result);
  },
);
it('excludes system, IM, cron and unowned sessions', () => {
  expect(servers({ runtime: 'codex' })).toEqual([]);
  expect(servers({ source: 'weixin_private' })).toEqual([]);
  expect(servers({ source: 'weixin_group' })).toEqual([]);
  expect(servers({ cronTaskId: 'task' })).toEqual([]);
  expect(servers({ origin: undefined })).toEqual([]);
});
import { handleReachMcp } from './agent-reach-mcp';
import { projectManagedCodexMcpLaunchConfig } from '../runtimes/managed-codex/extensions/mcp-launch-projection';
import { classifySidecarRequest } from '../sidecar-composition';

it('keeps managed Codex bearer out of argv', () => {
  const result = servers({
    runtime: 'codex',
    runtimeSource: 'managed-provider',
  });
  const launch = projectManagedCodexMcpLaunchConfig(result, {});
  expect(launch.failures).toEqual([]);
  expect(launch.acceptedServerIds).toContain('agent-reach-cloud');
  expect(launch.args.join(' ')).not.toContain(result[0].headers!.Authorization);
  expect(Object.values(launch.envPatch)).toContain(
    result[0].headers!.Authorization,
  );
});

it.each(['builtin', 'claude-code', 'codex', 'antigravity'] as const)(
  'passes %s streamable HTTP through selection and the management boundary',
  async (runtime) => {
    const sessionMeta = {
      ...meta,
      runtime,
      ...(runtime === 'codex'
        ? { runtimeSource: 'managed-provider' as const }
        : {}),
    };
    const [server] = servers(sessionMeta);
    const ctx = () => ({
      sessionId: meta.id,
      sessionMeta,
      runtime,
      workspacePath: dir,
    });
    const send = vi.fn(async (url: string, init: RequestInit) => {
      const payload = JSON.parse(String(init.body));
      expect(payload.team_id).toBe(team);
      expect(new Headers(init.headers).get('x-agenteam-session-id')).toBe(
        meta.id,
      );
      if (url.endsWith('/catalog'))
        return Response.json({ actions: ['search'] });
      expect(url).toBe('http://127.0.0.1:11223/api/plugins/agent-reach/search');
      expect(payload.query).toBe('example');
      expect(payload.client_request_id).toMatch(/^[a-f0-9-]{36}$/);
      return Response.json({
        status: 'success',
        replayed: false,
        data: { text: 'external' },
      });
    });
    vi.stubGlobal('fetch', send);
    try {
      const req = (
        method: string,
        params: unknown,
        auth = server.headers!.Authorization,
      ) =>
        new Request(server.url!, {
          method: 'POST',
          headers: {
            authorization: auth,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
      expect(classifySidecarRequest(req('tools/list', {}))).toBe('common');
      expect(
        (await handleReachMcp(req('tools/list', {}, 'wrong'), ctx)).status,
      ).toBe(403);
      expect(
        (
          await handleReachMcp(req('tools/list', {}), () => ({
            ...ctx(),
            sessionId: 'other',
          }))
        ).status,
      ).toBe(403);
      expect(send).not.toHaveBeenCalled();
      const list = await handleReachMcp(req('tools/list', {}), ctx);
      expect(
        (await list.json()).result.tools.map((t: { name: string }) => t.name),
      ).toEqual(['reach_search']);
      const call = () =>
        req('tools/call', {
          name: 'reach_search',
          arguments: { query: 'example' },
        });
      const reply = await handleReachMcp(call(), ctx);
      expect((await reply.json()).result.content[0].text).toContain('external');
      expect(
        send.mock.calls.filter(([url]) => url.endsWith('/search')),
      ).toHaveLength(1);
      writeFileSync(join(dir, 'hub', 'reach-' + key('*')), '');
      expect((await handleReachMcp(call(), ctx)).status).toBe(403);
      expect(servers({})).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      writeFileSync(join(dir, 'hub', 'reach-' + key('*')), team);
    }
  },
);
