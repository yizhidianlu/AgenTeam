import * as activity from '../session-engine/activity-reporter';
import { it, expect, vi } from 'vitest';
import { createReachServer, reachTools } from './agent-reach-mcp';
it('requires desktop authorization and never retries a paid call', async () => {
  const send = vi.fn().mockRejectedValue(new Error('timeout'));
  expect(reachTools(false, ['search'], send)).toEqual([]);
  const tools = reachTools(true, ['search'], send);
  expect(tools.map((t) => t.name)).toEqual(['reach_search']);
  await expect(tools[0].call({ query: '文' })).resolves.toMatch(/待核/);
  expect(send).toHaveBeenCalledTimes(1);
});
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';

it.each(['builtin', 'managed-codex', 'antigravity', 'claude-code', 'codex'])(
  'checks authorization on list and call for %s',
  async (runtime) => {
    const turn = vi.spyOn(activity, 'getRegisteredExecutionTurnId').mockReturnValue('turn');
    const [a, b] = InMemoryTransport.createLinkedPair();
    let desktop = true;
    const send = vi.fn().mockResolvedValue({
      status: 200,
      body: { replayed: false, status: 'success', data: { text: 'test' } },
    });
    const server = createReachServer(
      async () => ({
        runtime,
        desktop,
        teamId: 'team',
        actions: ['search', 'read'],
      }),
      send,
    );
    const client = new Client({ name: 'test', version: '1' });
    await server.connect(a);
    await client.connect(b);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(
        runtime === 'codex' ? [] : ['reach_search', 'reach_read'],
      );
      if (runtime !== 'codex') {
        const resp = await client.callTool({
          name: 'reach_read',
          arguments: { url: 'https://example.org' },
        });
        expect(JSON.stringify(resp.content)).toContain('不可信外部文本');
        expect(send).toHaveBeenCalledTimes(1);
      }
      desktop = false;
      expect((await client.listTools()).tools).toHaveLength(0);
      const denied = await client.callTool({
        name: 'reach_search',
        arguments: { query: 'test' },
      });
      expect(denied.isError).toBe(true);
      expect(send).toHaveBeenCalledTimes(runtime === 'codex' ? 0 : 1);
    } finally {
      turn.mockRestore();
      await client.close();
      await server.close();
    }
  },
);

it.each([403, 429, 504, 200])('never replays response %i', async (status) => {
  const send = vi.fn().mockResolvedValue({
    status,
    body: { message: '成员今日次数已用完', replayed: true },
  });
  const [tool] = reachTools(true, ['search'], send);
  expect(await tool.call({ query: 'test', target: 'account' })).toContain(
    '无效',
  );
  expect(send).not.toHaveBeenCalled();
  expect(await tool.call({ query: 'test' })).toContain(
    status === 429 ? '成员今日次数已用完' : status === 403 ? '管理员' : '待核',
  );
  expect(send).toHaveBeenCalledTimes(1);
});
