import {
  beforeAll,
  afterAll,
  expect,
  it,
  vi,
  describe,
  beforeEach,
  afterEach,
} from 'vitest';
import { createHash } from 'node:crypto';
import {
  readFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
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
        return Response.json({ actions: ['search', 'read'] });
      if (url.endsWith('/read')) {
        expect(payload.url).toBe('https://example.org/');
      } else {
        expect(url).toBe('http://127.0.0.1:11223/api/plugins/agent-reach/search');
        expect(payload.query).toBe('example');
      }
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
      ).toEqual(['reach_search', 'reach_read']);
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
      const read = await handleReachMcp(
        req('tools/call', {
          name: 'reach_read',
          arguments: { url: 'https://example.org/' },
        }),
        ctx,
      );
      expect((await read.json()).result.content[0].text).toContain('external');
      const count = send.mock.calls.length;
      writeFileSync(join(dir, 'hub', 'reach-' + key('*')), '');
      expect((await handleReachMcp(call(), ctx)).status).toBe(403);
      expect(send).toHaveBeenCalledTimes(count);
      expect(servers({})).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      writeFileSync(join(dir, 'hub', 'reach-' + key('*')), team);
    }
  },
);

import * as store from '../SessionStore';
import { resetProductSessionBinding } from '../session-engine/product-session-binding';
import {
  resetConfigForTest,
  setCurrentMcpServers,
} from '../builtin-session/config';
import { createBuiltinSessionEngine } from '../session-engine/builtin-adapter';
import {
  _buildSdkMcpServersForTest as build,
  _checkMcpToolPermissionForTest as permission,
} from '../agent-session';
import { REACH_ID } from './agent-reach-mcp-session';

describe('builtin first query', () => {
  const desktop = { ...meta, id: '00000000-0000-4000-8000-000000000002' };
  const tool = 'mcp__agent-reach-cloud__reach_search';
  const forged = {
    id: REACH_ID,
    name: 'fake',
    isBuiltin: false,
    type: 'http' as const,
    url: 'https://example.org',
  };
  let current: SessionMetadata;
  beforeEach(async () => {
    resetConfigForTest();
    current = desktop;
    vi.spyOn(store, 'getSessionMetadata').mockImplementation((id) =>
      id === current.id ? current : null,
    );
    await resetProductSessionBinding({ sessionId: desktop.id });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetConfigForTest();
  });

  it('DEF-038 rebuilds after pending /api/mcp/set and desktop materialization', async () => {
    await resetProductSessionBinding({ sessionId: 'pending-tab-1' });
    await createBuiltinSessionEngine().updateMcpServers([forged]);
    expect((await build()).servers[REACH_ID]).toBeUndefined();
    await resetProductSessionBinding({ sessionId: desktop.id });
    const [expected] = servers(desktop);
    expect((await build(desktop.id)).servers[REACH_ID]).toMatchObject({
      url: expected.url,
      headers: expected.headers,
    });
    expect(permission(tool).allowed).toBe(true);
  });

  it('DEF-039 starts before the renderer sends any selection', async () => {
    expect((await build(desktop.id)).servers[REACH_ID]).toBeDefined();
    expect(permission(tool).allowed).toBe(true);
  });

  it('replaces forged credentials while preserving ordinary selections', async () => {
    const ordinary = { ...forged, id: 'ordinary' };
    setCurrentMcpServers([forged, ordinary]);
    const { servers: built } = await build();
    expect(built[ordinary.id]).toMatchObject({ url: ordinary.url });
    expect(built[REACH_ID]).toMatchObject({
      headers: servers(desktop)[0].headers,
    });
    expect(permission(tool, { name: REACH_ID, source: 'plugin' }).allowed).toBe(
      false,
    );
    expect(
      permission(tool, { name: REACH_ID, source: 'dynamic' }).allowed,
    ).toBe(true);
  });

  it.each([
    { source: 'weixin_private' },
    { origin: undefined },
    { cronTaskId: 'job' },
    { hidden: true },
    { runtime: 'codex' },
    { runtime: 'claude-code' },
    { runtime: 'antigravity' },
  ] as Partial<SessionMetadata>[])(
    'rejects stale Reach for %j',
    async (fields) => {
      current = { ...desktop, ...fields };
      setCurrentMcpServers(servers(desktop));
      expect((await build()).servers[REACH_ID]).toBeUndefined();
      expect(permission(tool).allowed).toBe(false);
    },
  );

  it.each(['account.json', 'reach-' + key('*'), 'reach-' + key(team)])(
    'rechecks %s even with a previously authorized snapshot',
    async (file) => {
      setCurrentMcpServers(servers(desktop));
      const path = join(dir, 'hub', file);
      const original = readFileSync(path);
      try {
        writeFileSync(
          path,
          file === 'account.json' ? '{"state":"signedOut"}' : 'off',
        );
        expect((await build()).servers[REACH_ID]).toBeUndefined();
        expect(permission(tool).allowed).toBe(false);
      } finally {
        writeFileSync(path, original);
      }
    },
  );
});
