import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
import * as activity from '../session-engine/activity-reporter';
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
      const turn = vi.spyOn(activity, 'getRegisteredExecutionTurnId').mockReturnValue('desktop-turn');
      const flush = vi.spyOn(activity, 'flushPendingSessionActivityReports');
      const countBefore = send.mock.calls.length;
      flush.mockRejectedValueOnce(new Error('unconfirmed'));
      const refused = await handleReachMcp(call(), ctx);
      expect((await refused.json()).result.isError).toBe(true);
      expect(send).toHaveBeenCalledTimes(countBefore);
      flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('lost after catalog'));
      expect((await (await handleReachMcp(call(), ctx)).json()).result.isError).toBe(true);
      expect(send.mock.calls.slice(countBefore).map(([url]) => url.split('/').at(-1))).toEqual(['catalog']);
      const afterRediscovery = send.mock.calls.length;
      let acknowledge!: () => void;
      flush.mockImplementationOnce(() => new Promise<void>(resolve => { acknowledge = resolve; }));
      const waiting = handleReachMcp(call(), ctx);
      await vi.waitFor(() => expect(acknowledge).toBeDefined());
      expect(send).toHaveBeenCalledTimes(afterRediscovery);
      acknowledge();
      const reply = await waiting;
      flush.mockRestore();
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
      const resync = vi
        .spyOn(activity, 'resyncSessionActivityReports')
        .mockResolvedValue(undefined);
      const invoke = async () =>
        (await (await handleReachMcp(call(), ctx)).json()).result.content[0]
          .text;
      const denied = (code: string, retryable_activity_sync = false) =>
        Response.json(
          { code, retryable_activity_sync, message: 'unsafe-message' },
          { status: 403 },
        );
      send.mockClear();
      send.mockResolvedValueOnce(denied('turn_unconfirmed', true));
      expect(await invoke()).toContain('external');
      expect(send.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
        'catalog',
        'catalog',
        'search',
      ]);
      const ids = () =>
        send.mock.calls.map(([, init]) =>
          new Headers(init.headers).get('x-reach-call-id'),
        );
      expect(new Set(ids()).size).toBe(1);
      expect(ids()[0]).toBeTruthy();
      for (const [code, message] of [
        ['shared_unattended_owner', '共享'],
        ['desktop_tab_unattended', '标签页'],
        ['non_desktop_turn_origin', '后台'],
        ['scope_mismatch', '变更'],
        ['plugin_not_active', '变更'],
      ]) {
        send.mockClear();
        send.mockResolvedValueOnce(denied(code));
        expect(await invoke()).toContain(message);
        expect(send).toHaveBeenCalledTimes(1);
      }
      const catalog = () => Response.json({ actions: ['search'] });
      for (const status of [403, 503, 504, 0]) {
        send.mockClear();
        send.mockResolvedValueOnce(catalog());
        if (status)
          send.mockResolvedValueOnce(
            Response.json({ code: 'hub_denied' }, { status }),
          );
        else send.mockRejectedValueOnce(new Error('response lost'));
        expect(await invoke()).toContain(
          status === 403 ? '管理员' : status === 503 ? '组织' : '待核',
        );
        expect(send).toHaveBeenCalledTimes(2);
      }
      send.mockClear();
      send
        .mockResolvedValueOnce(catalog())
        .mockResolvedValueOnce(denied('turn_mismatch', true))
        .mockResolvedValueOnce(catalog())
        .mockResolvedValueOnce(denied('turn_mismatch', true));
      expect(await invoke()).toContain('未确认');
      expect(send).toHaveBeenCalledTimes(4);
      send.mockClear();
      expect(await Promise.all([invoke(), invoke()])).toEqual([
        expect.stringContaining('external'),
        expect.stringContaining('external'),
      ]);
      expect(new Set(ids()).size).toBe(2);
      for (const [url, init] of send.mock.calls) {
        if (url.endsWith('/search'))
          expect(new Headers(init.headers).get('x-agenteam-turn-id')).toBe(
            'desktop-turn',
          );
      }
      expect(resync).toHaveBeenCalledTimes(2);
      send.mockClear();
      const delayed = vi
        .spyOn(activity, 'flushPendingSessionActivityReports')
        .mockRejectedValueOnce(new Error('unconfirmed'));
      expect(await invoke()).toContain('external');
      expect(resync).toHaveBeenCalledTimes(3);
      expect(
        send.mock.calls.filter(([url]) => url.endsWith('/search')),
      ).toHaveLength(1);
      delayed.mockRestore();
      send.mockClear();
      turn.mockReturnValueOnce('desktop-turn').mockReturnValueOnce('next-turn');
      expect(await invoke()).toContain('未确认');
      expect(send).not.toHaveBeenCalled();
      send.mockResolvedValueOnce(denied('constructor', true));
      expect(await invoke()).not.toContain('unsafe-message');
      expect(resync).toHaveBeenCalledTimes(3);
      send.mockResolvedValueOnce(denied('desktop_tab_unattended'));
      expect(
        (await (await handleReachMcp(req('tools/list', {}), ctx)).json()).result
          .tools,
      ).toEqual([]);
      expect(ids().at(-1)).toMatch(/^list-/);
      resync.mockRestore();
      turn.mockRestore();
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

it('binds an unindexed builtin UUID before SDK discovery and hides it until admission', async () => {
  const pending = 'pending-tab-cold';
  vi.stubEnv('AGENTEAM_SIDECAR_ID', pending);
  vi.resetModules();
  const { setSidecarPort: setPort } = await import('../session-core/sidecar-port');
  setPort(11222);
  const agent = await import('../agent-session');
  const sessions = await import('../SessionStore');
  const { handleSessionConfigRoute } = await import('../routes/session-config');
  const path = '/api/session/materialize';
  const post = async (body: object) => {
    const response = await handleSessionConfigRoute(path, new Request('http://localhost' + path, {
      method: 'POST', body: JSON.stringify({ workspacePath: dir, ...body }),
    }));
    return response!.json();
  };
  await agent.initializeAgent(dir, null, undefined, { preWarmDisabled: true });
  const initial = agent.getSessionId();
  expect(initial).not.toBe(pending);
  expect((await agent._buildSdkMcpServersForTest(initial)).servers[REACH_ID]).toBeUndefined();
  for (const firstSend of [
    { sessionId: 'pending-tab-other', origin: meta.origin },
    { sessionId: pending, origin: { kind: 'automation', surface: 'cron' } },
  ]) expect((await post({ phase: 'prepare', firstSend })).success).toBe(false);
  const prepared = await post({
    phase: 'prepare', firstSend: { sessionId: pending, origin: meta.origin },
    snapshotPatch: { model: 'test-model', reasoningEffort: 'high', permissionMode: 'plan' },
  });
  expect(prepared).toMatchObject({ success: true });
  const id = prepared.sessionId;
  expect(id).not.toBe(initial);
  const commit = () => post({ phase: 'commit', preparedSessionId: id });
  expect(await commit()).toMatchObject({ success: true, sessionId: id });
  expect(await commit()).toMatchObject({ success: true, sessionId: id });
  expect(agent.getSessionId()).toBe(id);
  const row = sessions.getSessionMetadata(id)!;
  expect(row).toMatchObject({ origin: meta.origin, model: 'test-model', reasoningEffort: 'high', permissionMode: 'plan' });
  expect(sessions.isHistoryVisibleSession(row)).toBe(false);
  expect((await agent._buildSdkMcpServersForTest(id)).servers[REACH_ID]).toBeDefined();
  expect(await agent.claimPreparedMaterializationForTurnAdmission('hello', meta.origin)).toBe(true);
  expect(sessions.isHistoryVisibleSession(sessions.getSessionMetadata(id)!)).toBe(true);
  await sessions.releaseSessionTranscriptForBinding(id);
  setPort(0);
}, 60000);

it('preWarm=true retires browser-only Queries at binding and again when Reach becomes available', async () => {
  const grant = join(dir, 'hub', 'reach-' + key(team));
  writeFileSync(grant, 'off');
  vi.stubEnv('AGENTEAM_SIDECAR_ID', 'pending-tab-prewarm');
  vi.resetModules();
  const launches: Array<{ servers: Record<string, unknown>; interrupt: ReturnType<typeof vi.fn> }> = [];
  const deliveries: number[] = [];
  const query = vi.fn(({ options, prompt }) => {
    let finish!: () => void;
    const closed = new Promise<void>(resolve => { finish = resolve; });
    const interrupt = vi.fn(async () => finish());
    launches.push({ servers: options.mcpServers, interrupt });
    const generation = launches.length;
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const input = await Promise.race([prompt[Symbol.asyncIterator]().next(), closed]);
            if (input && !input.done) deliveries.push(generation);
            await closed;
            return { done: true };
          },
        };
      },
      initializationResult: async () => ({ commands: [] }),
      mcpServerStatus: async () => Object.keys(options.mcpServers).map(name => ({ name, status: 'connected' })),
      interrupt, close: finish,
      setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
    };
  });
  vi.doMock('../tools/channel-messaging', async () => ({
    ...await vi.importActual<typeof import('../tools/channel-messaging')>('../tools/channel-messaging'),
    readChannelPromptOptions: async () => ({ channelBound: false }),
    readChannelScope: async () => null,
  }));
  vi.doMock('@anthropic-ai/claude-agent-sdk', async () => ({
    ...await vi.importActual<typeof import('@anthropic-ai/claude-agent-sdk')>('@anthropic-ai/claude-agent-sdk'),
    query,
  }));
  const agent = await import('../agent-session');
  const lifecycle = await import('../builtin-session/lifecycle');
  const config = await import('../builtin-session/config');
  const sessions = await import('../SessionStore');
  const { setSidecarPort: setPort } = await import('../session-core/sidecar-port');
  const browser = { id: 'agenteam-browser', name: 'browser', isBuiltin: true, type: 'http' as const, url: 'http://127.0.0.1:11222/browser', headers: { Authorization: 'Bearer fixture' } };
  setPort(11222);
  try {
    config.setCurrentMcpServers([browser]);
    await agent.initializeAgent(dir);
    await vi.waitFor(() => expect(launches).toHaveLength(1), { timeout: 10000 });
    expect(lifecycle.isPreWarmInProgress()).toBe(true);
    expect(Object.keys(launches[0].servers)).toEqual(['agenteam-browser']);
    const prepared = await agent.materializePendingDesktopSession({
      phase: 'prepare', firstDesktopSend: true, origin: meta.origin,
    });
    expect(prepared.success).toBe(true);
    const committed = await agent.materializePendingDesktopSession({
      phase: 'commit', preparedSessionId: prepared.sessionId,
    });
    expect(committed.success).toBe(true);
    expect(launches[0].interrupt).toHaveBeenCalled();
    config.setCurrentMcpServers([browser]);
    await vi.waitFor(() => expect(launches).toHaveLength(2), { timeout: 10000 });
    expect(lifecycle.isPreWarmInProgress()).toBe(true);
    expect(Object.keys(launches[1].servers)).toEqual(['agenteam-browser']);
    writeFileSync(grant, 'on');
    const { NO_CHANNEL_DELIVERY } = await import('../session-core/channel-delivery');
    const receipt = await agent.enqueueUserMessage('hello', [], undefined, undefined, undefined, undefined,
      { source: 'desktop' }, undefined, undefined, undefined, meta.origin,
      { fromDesktopChatSend: true, sessionBirthOrigin: meta.origin, channelDelivery: NO_CHANNEL_DELIVERY });
    expect(receipt.error).toBeUndefined();
    expect(receipt.queueId).toBeTruthy();
    expect(launches[1].interrupt).toHaveBeenCalled();
    await vi.waitFor(() => expect(launches).toHaveLength(3), { timeout: 10000 });
    const { reachSession } = await import('./agent-reach-mcp-session');
    const expected = reachSession(sessions.getSessionMetadata(committed.sessionId!))!.server;
    expect(launches[2].servers[REACH_ID]).toMatchObject({ url: expected.url, headers: expected.headers });
    await vi.waitFor(() => expect(deliveries).toEqual([3]), { timeout: 10000 });
  } finally {
    lifecycle.setPreWarmDisabled(true);
    lifecycle.clearPreWarmTimer();
    await launches.at(-1)?.interrupt();
    await lifecycle.getSessionTerminationPromise();
    await sessions.releaseSessionTranscriptForBinding(agent.getSessionId());
    setPort(0);
    vi.doUnmock('../tools/channel-messaging');
    vi.doUnmock('@anthropic-ai/claude-agent-sdk');
    writeFileSync(grant, 'on');
  }
}, 60000);

// Opt in with the Cargo app_lib test executable (with the Windows CI manifest).
// Rust owns the binding and authorization. Only Hub responses and model input
// are deterministic. No system_init, manual reset to a real ID or rekey timer.
it.runIf(process.env.AGENTEAM_TEST_REACH_NATIVE)('cold catalog and immediately paid call through the native manager', async () => {
  const child = spawn(process.env.AGENTEAM_TEST_REACH_NATIVE!, [
    'reach_native_stdio', '--ignored', '--nocapture',
  ], { windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function receive() {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error('Native fixture closed');
      const marker = line.value.indexOf('REACH {');
      if (marker >= 0) return JSON.parse(line.value.slice(marker + 6));
    }
  }
  const native = async (action: string, body: unknown, headers = {}) => {
    child.stdin.write(JSON.stringify({ action, body, headers }) + '\n');
    return (await receive()).ok === true;
  };
  const events: string[] = [];
  let ack!: () => void;
  const gate = new Promise<void>(resolve => { ack = resolve; });
  let delayCatalog = false;
  const callIds: string[] = [];
  const materializePath = '/api/session/materialize';
  let route!: (request: Request) => Promise<Response>;
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const action = req.url!.split('/').at(-1)!;
    if (action === 'mcp' || req.url === materializePath) {
      const response = await route(new Request('http://' + req.headers.host + req.url, {
        method: 'POST', headers: req.headers as Record<string, string>, body,
      }));
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
      return;
    }
    events.push(action);
    if (action === 'activity') await gate;
    else callIds.push(String(req.headers['x-reach-call-id']));
    if (action === 'catalog' && delayCatalog) {
      delayCatalog = false;
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'turn_unconfirmed', retryable_activity_sync: true }));
      return;
    }
    const ok = await native(action, JSON.parse(body), req.headers);
    res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok, actions: ['search'], status: 'success', replayed: false, data: { text: 'fixture' } }));
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const port = (http.address() as import('node:net').AddressInfo).port;
    const { generation, token } = await receive();
    const pending = 'pending-tab-cold';
    vi.stubEnv('AGENTEAM_SIDECAR_ID', pending);
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', String(port));
    vi.stubEnv('AGENTEAM_SIDECAR_GENERATION', String(generation));
    vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', token);
    vi.resetModules();
    const { setSidecarPort: setPort } = await import('../session-core/sidecar-port');
    setPort(port);
    const agent = await import('../agent-session');
    const { handleSessionConfigRoute } = await import('../routes/session-config');
    const { handleReachMcp: handle } = await import('./agent-reach-mcp');
    const { getSessionEngine } = await import('../session-engine');
    const reporter = await import('../session-engine/activity-reporter');
    await agent.initializeAgent(dir, null, undefined, { preWarmDisabled: true });
    const engine = getSessionEngine();
    route = async request => new URL(request.url).pathname === materializePath
      ? (await handleSessionConfigRoute(materializePath, request))!
      : handle(request, () => engine.getCurrentSessionContext());
    const post = async (body: object) => {
      const response = await fetch(`http://127.0.0.1:${port}${materializePath}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspacePath: dir, ...body }),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const { reachSession } = await import('./agent-reach-mcp-session');
    const { getSessionMetadata, releaseSessionTranscriptForBinding } = await import('../SessionStore');
    const prepared = await post({
      phase: 'prepare', snapshotPatch: {}, firstSend: { sessionId: pending, origin: meta.origin },
    });
    expect(prepared.success).toBe(true);
    const id: string = prepared.sessionId;
    expect(id).toBeTruthy();
    expect(prepared.metadata.id).toBe(id);

    // Negative control: the SDK can already see authorized metadata but
    // Rust has no matching product binding. No system_init can rescue it.
    const row = getSessionMetadata(id)!;
    const { server: early } = reachSession(row)!;
    const list = await handle(new Request(early.url!, {
      method: 'POST',
      headers: { ...early.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }), () => ({ ...engine.getCurrentSessionContext(), sessionId: id, sessionMeta: row }));
    expect((await list.json()).result.tools).toEqual([]);
    expect(events.splice(0)).toEqual(['catalog']);

    expect(await native('upgrade', { id })).toBe(true);
    const result = await post({ phase: 'commit', preparedSessionId: id });
    expect(result).toMatchObject({ success: true, sessionId: id, metadata: { id } });
    expect(agent.getSessionId()).toBe(id);
    const server = (await agent._buildSdkMcpServersForTest(result.sessionId)).servers[REACH_ID] as {
      url: string; headers: Record<string, string>;
    };
    const rpc = async (method: string, params: object) => (await fetch(server.url, {
      method: 'POST', headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })).json();
    expect((await rpc('tools/list', {})).result.tools[0].name).toBe('reach_search');
    reporter.startSessionActivityReporting(() => ({
      ...engine,
      getLiveSessionState: () => ({ ...engine.getLiveSessionState(), sessionState: 'running', isBusy: true }),
      getExecutionTurnId: () => 'first-turn',
      getCurrentTurnOrigin: () => 'desktop',
    }));
    const reply = rpc('tools/call', { name: 'reach_search', arguments: { query: 'example' } });
    await vi.waitFor(() => expect(events).toContain('activity'));
    expect(events).toEqual(['catalog', 'activity']);
    ack();
    expect((await reply).result.isError).toBe(false);
    expect(events).toEqual(['catalog', 'activity', 'catalog', 'search']);
    events.length = callIds.length = 0;
    delayCatalog = true;
    const retry = await rpc('tools/call', { name: 'reach_search', arguments: { query: 'example' } });
    expect(retry.result.isError).toBe(false);
    expect(events).toEqual(['catalog', 'activity', 'catalog', 'search']);
    expect(callIds[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(new Set(callIds).size).toBe(1);
    await releaseSessionTranscriptForBinding(result.sessionId);
    setPort(0);
  } finally {
    ack();
    http.close();
    http.closeAllConnections();
    child.stdin.end();
    child.kill();
  }
}, 60000);
