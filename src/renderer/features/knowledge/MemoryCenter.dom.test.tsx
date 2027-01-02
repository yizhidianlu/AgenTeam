import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import MemoryCenter, { MemoryAccess } from './MemoryCenter';
import { clearMemoryCache, getCachedMemory, lockMemoryVault } from './memoryModel';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: async () => 'memory.zip',
}));
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./KnowledgeHome', () => ({ default: () => <div>library-host</div> }));
vi.mock('./useKnowledgeEvents', () => ({
  useKnowledgeChangeSubscription: vi.fn(),
}));
beforeEach(async () => {
  clearMemoryCache();
  await i18n.changeLanguage('zh-CN');
  let locked = true;
  let fileLocked = false;
  invoke.mockReset().mockImplementation(async (cmd, { request } = {}) => {
    if (cmd === 'cmd_kb_list') return [{ id: 'k', name: '库一' }];
    if (cmd === 'cmd_memory_mail_list_collected') return { items: [], nextCursor: null, total: 0 };
    if (cmd === 'cmd_memory_watched_folder_list') return { folders: [], total: 0 };
    if (cmd === 'cmd_mail_settings')
      return {
        accounts: [
          {
            name: 'Custom',
            address: 'name@example.org',
            provider: 'gmail',
            enabled: true,
            reauthorizationRequired: false,
          },
        ],
      };
    if (request?.action === 'scope' && request.id === 'feed') throw Error('KbAccessDenied');
    if (cmd === 'memory_profiles')
      return {
        profiles: [
          {
            global: true,
            identity: 'g',
            body: '我的偏好',
            sections: { preferences: '茶' },
          },
          {
            identity: 'a',
            workspaceIds: ['A'],
            teamName: 'Alpha',
            conflict: 'v',
            body: '# USER.md\n<!-- 指导 -->\n背景\n偏好\n## 近期观察\n- 旧',
            external: '# USER.md\n<!-- 指导 -->\n背景\n偏好\n## 近期观察\n- 旧\n- **新内容**',
          },
        ],
        proposals: [{ section: 'preferences', operationId: 'op', text: '茶' }],
      };
    if (cmd === 'cmd_memory_curator')
      return request.action === 'undo'
        ? { skippedUserLocked: ['locked'], missing: [], conflicts: [] }
        : {
            policy: { localRulesOnly: true, dailyBudget: 400 },
            used: 10,
            rounds: [
              {
                roundId: 'r',
                at: 1,
                changes: [{ id: 'locked', after: { text: '保留我', refs: {} } }],
              },
            ],
            archives: {},
          };
    if (cmd === 'memory_vault_lock') {
      locked = !invoke.mock.calls.at(-1)?.[1]?.password;
      return true;
    }
    if (cmd === 'cmd_kb_list_feeds') return [{ id: 'plaud', enabled: false }];
    if (request?.action === 'ai_view')
      return {
        startupBlocks: [{ path: '04-MEMORY.md', content: '规则' }],
        searchable: {
          topics: [],
          journals: [],
          catalog: [],
          boundKnowledgeBases: [],
          externalSources: [{ sourceId: 'plaud', authorized: false, readableCount: 0 }],
        },
      };
    if (request?.action === 'forget_impact') return { invalidatedCount: 3, lockedRetainedCount: 1 };
    if (request?.action === 'lock' && request.id === 'tf:A:a') fileLocked = request.locked;
    if (request?.action === 'views')
      return {
        items: [
          {
            id: 'source-pending',
            title: '待收录录音',
            feed: 'plaud',
            state: 'pending',
            text: '待收录录音',
            origin: 'catalog',
          },
          {
            id: 'blocked',
            title: '不可编辑',
            owner: 'team:A',
            text: '只读正文',
            origin: 'catalog',
            state: 'active',
          },
          {
            id: 'feed',
            owner: 'team:A',
            title: '录音',
            feed: 'plaud',
            text: '会议',
            state: 'active',
            origin: 'catalog',
          },
          {
            id: 'tf:A:a',
            locked: fileLocked,
            revision: 'rev',
            owner: 'team:A',
            text: '内容',
            title: '长期记录',
            origin: 'team_file',
            category: 'long_term',
            state: 'active',
          },
        ],
      };
    if (request?.action === 'source_grants') return { grants: {} };
    if (['candidates_list', 'external_preview'].includes(request?.action))
      return {
        items: [
          { id: 'x', text: '可疑文本', flags: ['suspicious'] },
          { id: 'y', text: '普通文本', flags: [] },
        ],
      };
    if (request?.action === 'access') return { enabled: true, shared: true };
    return {
      items: [
        {
          id: 'a',
          title: '访谈',
          kind: 'episode',
          scope: 'library',
          state: 'active',
          editable: true,
          removable: true,
        },
        { id: 'p', title: '新记录', state: 'pending', kind: 'episode' },
        {
          id: 'b',
          title: '旧记录',
          state: 'archived',
          restorable: true,
          kind: 'material',
        },
      ],
      locked,
      protected: true,
      hits: 4,
      fields: {},
      retention: {},
    };
  });
});
async function click(text: string) {
  fireEvent.click(
    (await screen.findAllByText(text)).find((node) => node.closest('button')) ?? screen.getByText(text),
  );
}
async function action(name: string) {
  await waitFor(() => expect(invoke.mock.calls.some(([, a]) => a?.request?.action === name)).toBe(true));
}

it('roves three tabs with one rail', async () => {
  render(<MemoryCenter />);
  const tabs = screen.getAllByRole('tab');
  expect(tabs).toHaveLength(3);
  for (const [key, i] of [
    ['ArrowRight', 1],
    ['End', 2],
    ['Home', 0],
    ['ArrowLeft', 2],
  ] as const) {
    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key });
    expect(document.activeElement).toBe(tabs[i]);
    expect(document.querySelectorAll('.mem-cols aside').length).toBeLessThanOrEqual(1);
  }
  await click('用户知识库');
  expect(await screen.findByText('library-host')).toBeTruthy();
});
it('requires explicit ownership and excludes suspicious candidates', async () => {
  render(<MemoryCenter />);
  await click('待确认');
  await click('外部 AI');
  await screen.findByText('可疑文本');
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  fireEvent.click(screen.getByRole('checkbox'));
  for (const label of ['收录', '收录所选'])
    expect((screen.getByText(label) as HTMLButtonElement).disabled).toBe(true);
  await click('选择归属');
  await click('用户级');
  await click('收录所选');
  await action('candidate_batch_approve');
  expect(invoke).toHaveBeenCalledWith('memory_center', {
    request: { action: 'candidate_batch_approve', ids: ['y'], owner: 'user' },
  });
});
it('renders real startup blocks and zero unauthorized sources', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('AI 视角');
  expect(await screen.findByText('规则')).toBeTruthy();
  expect(screen.getByText(/Plaud.*未授权.*0/)).toBeTruthy();
});
it('allows explicit locking while editing an unlocked memory', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('长期记录');
  await click('编辑');
  expect(screen.getByLabelText('锁定')).not.toBeChecked();
  fireEvent.click(screen.getByLabelText('锁定'));
  expect(screen.getByLabelText('锁定')).toBeChecked();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '新内容' } });
  await click('保存');
  await action('edit');
  expect(invoke).toHaveBeenCalledWith('memory_center', { request: expect.objectContaining({ action: 'edit', locked: true }) });
  await click('用户画像');
  fireEvent.click((await screen.findAllByRole('button', { name: '锁定' }))[0]);
  await action('lock');
});
it('undoes a round preserving locks', async () => {
  render(<MemoryCenter />);
  await click('⋯');
  await click('最近变更');
  await click('整轮撤销');
  expect(await screen.findByText(/保留 1 条锁定项/)).toBeTruthy();
});
it.each(['Claude', '其他'])('previews %s imports', async (name) => {
  const backend = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_center' && args?.request?.action === 'external_archive_import') {
      return args.request.previewOnly
        ? {
            previewOnly: true,
            conversations: [
              {
                archiveId: 'arch_0123456789abcdef',
                platform: 'claude',
                title: 'Claude 对话',
                startedAtMs: 1,
                updatedAtMs: 1,
                messageCount: 2,
              },
            ],
            diagnostics: [],
          }
        : {
            importId: 'imp-1',
            addedConversations: 1,
            updatedConversations: 0,
            unchangedConversations: 0,
            totalConversations: 1,
            archiveIds: ['arch_0123456789abcdef'],
            diagnostics: [],
          };
    }
    if (cmd === 'memory_center' && args?.request?.action === 'external_archive_list') {
      return { items: [], nextCursor: null, total: 0, platformCounts: {} };
    }
    return backend(cmd, args);
  });
  render(<MemoryCenter />);
  await click('＋ 导入');
  await click(name);
  if (name === 'Claude') {
    await click('导出文件');
    await click('选择导出文件');
    await click('预览');
    await action('external_archive_import');
    await click('存入归档');
    await waitFor(() =>
      expect(
        invoke.mock.calls.some(
          ([, a]) => a?.request?.action === 'external_archive_import' && a.request.previewOnly === false,
        ),
      ).toBe(true),
    );
  } else {
    expect(screen.queryByText('导出文件')).toBeNull();
    fireEvent.change(screen.getByLabelText('粘贴记忆'), {
      target: { value: 'tea' },
    });
    await click('预览');
    await action('external_preview');
    await click('加入待确认');
    await action('external_stage');
  }
});
it('filters Plaud and resumes a paused feed', async () => {
  render(<MemoryCenter />);
  await click('外部插件');
  await click('Plaud');
  await screen.findByText('已暂停');
  await click('恢复');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('cmd_kb_set_feed_enabled', {
      feedId: 'plaud',
      enabled: true,
    }),
  );
});
it('shows shared team semantics and updates access', async () => {
  render(<MemoryAccess agent="agent" />);
  expect(await screen.findByText('共享团队规则文件')).toBeTruthy();
  await click('读取用户级记忆');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'access', agent: 'agent', enabled: false },
    }),
  );
});

it('separates retry from the failure and logs only the approved error code', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    invoke.mockRejectedValueOnce({
      code: 'KB_STORE_UNAVAILABLE',
      message: 'private-path',
    });
    render(<MemoryCenter />);
    const alert = await screen.findByRole('alert');
    expect(warn).toHaveBeenCalledWith('[MemoryCenter]', 'KB_STORE_UNAVAILABLE');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-path');
    expect(alert.className).toContain('gap-3');
    const retry = screen.getByRole('button', { name: '重试' });
    expect(retry.className).toContain('border');
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  } finally {
    warn.mockRestore();
  }
});

it('uses the same localized Memory Management name for navigation and library setup', () => {
  for (const [lng, title] of [
    ['zh-CN', '记忆管理'],
    ['en-US', 'Memory Management'],
  ]) {
    expect(i18n.t('settings:agentSettings.knowledge.empty', { lng })).toContain(title + ' →');
    for (const key of ['app:globalSidebar.knowledge', 'launcher:memory.title'] as const) {
      expect(i18n.t(key, { lng })).toBe(title);
    }
  }
});

it('keeps one section editor, and resolves a conflict with the expected revision', async () => {
  render(<MemoryCenter />);
  await click('用户画像');
  expect(document.querySelectorAll('textarea')).toHaveLength(0);
  const edits = screen.getAllByRole('button', { name: '编辑' });
  fireEvent.click(edits[0]);
  fireEvent.click(screen.getByText('背景'));
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(document.querySelectorAll('textarea')).toHaveLength(0);
  await click('待确认');
  await click('对照合并');
  fireEvent.change(screen.getByLabelText('合并结果'), { target: { value: '合并' } });
  await click('保存合并');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: expect.objectContaining({
        action: 'resolve_conflict',
        resolution: 'merge',
        text: '合并',
        identity: 'a',
      }),
    }),
  );
});
it('preflights forget and sends the file revision only after confirmation', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('长期记录');
  await click('忘掉');
  await screen.findByText(/3 条依据/);
  expect(invoke.mock.calls.some(([, v]) => v?.request?.action === 'forget')).toBe(false);
  await click('确认忘掉');
  await action('forget');
  expect(invoke).toHaveBeenCalledWith('memory_center', {
    request: { action: 'forget', id: 'tf:A:a', revision: 'rev' },
  });
});
it('keeps mail direct-only and gates archive search while locked', async () => {
  render(<MemoryCenter />);
  await click('其他 AI');
  expect((screen.getByLabelText('搜索原文') as HTMLInputElement).disabled).toBe(true);
  await click('外部插件');
  await click('Plaud');
  await screen.findByText('录音');
  expect(screen.queryByText('工作邮箱')).toBeNull();
  expect(screen.queryByText('个人邮箱')).toBeNull();
  await click('邮箱');
  await screen.findByText('实时直查 · 不落本地');
  expect(screen.queryByText('录音')).toBeNull();
  await click('智能体记忆');
  expect(screen.getByLabelText('搜索原文')).toBeTruthy();
});

it('allows no team for ungranted sources', async () => {
  render(<MemoryCenter />);
  await click('待确认');
  await click('来源');
  await screen.findByText('请先授权团队');
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByText('收录')).toBeDisabled();
  expect(screen.getByText('收录所选')).toBeDisabled();
});
it('locks and unlocks a real team file using its revision', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('长期记录');
  await click('锁定');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'lock', id: 'tf:A:a', revision: 'rev', locked: true },
    }),
  );
  await waitFor(() => expect(screen.queryByText('锁定')).toBeNull());
  await click('长期记录');
  await click('解锁');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'lock', id: 'tf:A:a', revision: 'rev', locked: false },
    }),
  );
});
it('uses the vault password only in the vault command', async () => {
  render(<MemoryCenter />);
  await click('⋯');
  await click('保险箱');
  fireEvent.change(await screen.findByLabelText('保险箱口令'), { target: { value: 'phrase' } });
  await click('解锁');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('memory_vault_lock', { password: 'phrase' }));
  await click('锁定');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('memory_vault_lock', { password: null }));
});

it('renders English memory controls without Chinese fallbacks', async () => {
  await i18n.changeLanguage('en-US');
  render(<MemoryCenter />);
  for (const name of ['Agent memory', 'Knowledge bases', 'External plugins'])
    expect(screen.getByRole('tab', { name })).toBeTruthy();
  await click('External plugins');
  expect(document.querySelector('.mem-head')?.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  expect((await screen.findAllByText('Email')).length).toBeGreaterThan(0);
  expect(screen.queryByText('Work email')).toBeNull();
  expect(screen.queryByText('Personal email')).toBeNull();
});
it('keeps unlocked profile sections unlocked', async () => {
  render(<MemoryCenter />);
  await click('用户画像');
  fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '新内容' } });
  await click('保存');
  await action('edit');
  expect(invoke).toHaveBeenCalledWith('memory_profiles', {
    request: expect.objectContaining({ action: 'edit', locked: false }),
  });
});
it('toggles single feed item self_only via source_item_set_visibility without calling scope', async () => {
  render(<MemoryCenter />);
  await click('外部插件');
  await click('Plaud');
  await click('录音');
  await screen.findByText('存入知识库');
  const selfOnlySwitch = screen.getByRole('switch', { name: '仅自己' });
  fireEvent.click(selfOnlySwitch);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'source_item_set_visibility', id: 'feed', visibility: 'self_only' },
    }),
  );
  expect(invoke.mock.calls.some(([, a]) => a?.request?.action === 'scope')).toBe(false);
});
it('keeps catalog rows without editable metadata read-only', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('不可编辑');
  expect(screen.queryByText('编辑')).toBeNull();
  expect(screen.queryByText('锁定')).toBeNull();
});
it('renders a visible thumb and three privacy pills', async () => {
  render(<MemoryCenter />);
  await click('外部插件');
  await click('Plaud');
  await click('来源设置');
  const el = await screen.findByRole('switch');
  expect(el.querySelector('span')).toBeTruthy();
  expect(el.closest('article')).toHaveClass('mem-grant');
  await waitFor(() => expect(document.querySelectorAll('.mem-privacy-pill')).toHaveLength(3));
});
it('uses inline team headings and profile copies', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  expect(document.querySelector('.mem-team-heading')).toBeTruthy();
  await click('用户画像');
  expect(document.querySelector('.mem-copy')).toHaveTextContent('Alpha');
  expect(document.body).not.toHaveTextContent('03-USER.md');
});
it('renders connected mailbox account cards as honest read-only cards without fake filter toggle', async () => {
  render(<MemoryCenter />);
  await click('外部插件');
  await click('邮箱');
  const card = (await screen.findByText('Custom')).closest('.acct-card');
  expect(card).toBeTruthy();
  expect(screen.getByText('name@example.org')).toBeTruthy();
  expect(screen.getAllByText('已启用').length).toBeGreaterThan(0);
  expect(card?.tagName).toBe('ARTICLE');
});
it('returns focus after outside dismissal of the header menu', async () => {
  render(<MemoryCenter />);
  const trigger = screen.getByText('⋯');
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(screen.queryByText('最近变更')).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it('replaces bare zero saved heading with compact empty card, keeps live search manual-only, and opens mail grants', async () => {
  const listener = vi.fn();
  window.addEventListener('open-settings', listener);
  try {
    render(<MemoryCenter />);
    await click('外部插件');
    expect(screen.queryByText('工作邮箱')).toBeNull();
    expect(screen.queryByText('个人邮箱')).toBeNull();
    await click('邮箱');
    // Wave 3 live search is manual-only (never auto-fired on open)
    expect(invoke).not.toHaveBeenCalledWith('cmd_memory_mail_live_search', expect.anything());
    fireEvent.click(screen.getByTestId('mail-view-tab-collected'));
    expect(await screen.findByText('暂无已收录邮件')).toBeTruthy();
    expect(screen.queryByText('已收录 0')).toBeNull();
    await click('团队授权 ↗');
    expect(listener.mock.calls[0][0].detail).toMatchObject({ section: 'plugins', officialToolId: 'mail' });
  } finally {
    window.removeEventListener('open-settings', listener);
  }
});

it('shows compact empty mailbox guide when no accounts are configured', async () => {
  const backend = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'cmd_mail_settings') {
      return { accounts: [], gmailOAuthClientId: null, accessPolicy: { allowPrivateIm: false, allowSameTeamDelegation: true } };
    }
    return backend(cmd, args);
  });
  render(<MemoryCenter />);
  await click('外部插件');
  await click('邮箱');
  expect(await screen.findByText('暂未连接邮箱账号')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '直查' })).toBeNull();
});

it('renders multi-account cards with reauth status and policy bar, and card-based memory views', async () => {
  const backend = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'cmd_mail_settings') {
      return {
        accounts: [
          {
            name: 'Gmail 工作',
            address: 'work@gmail.com',
            provider: 'gmail',
            auth: 'oauth',
            enabled: true,
            authorizedAtMs: 1,
            authorizationExpiresAtMs: null,
            reauthorizationRequired: false,
          },
          {
            name: '163 个人',
            address: 'me@163.com',
            provider: 'netease163',
            auth: 'password',
            enabled: true,
            authorizedAtMs: 1,
            authorizationExpiresAtMs: null,
            reauthorizationRequired: true,
          },
        ],
        gmailOAuthClientId: 'cid',
        accessPolicy: { allowPrivateIm: false, allowSameTeamDelegation: true },
        authorizedTaskViews: [{ taskId: 't1', status: 'active' }],
      };
    }
    return backend(cmd, args);
  });
  render(<MemoryCenter />);
  // Agent memory cards + structured drawer
  await click('Alpha');
  expect(document.querySelector('.mem-card-grid')).toBeTruthy();
  const memCard = (await screen.findByText('长期记录')).closest('.mcard');
  expect(memCard).toBeTruthy();
  await click('长期记录');
  expect(document.querySelector('.drawer .d-hd')).toBeTruthy();
  expect(document.querySelector('.drawer .d-card')).toBeTruthy();

  // External plugins: All overview cards + single Mail view
  await click('外部插件');
  expect(document.querySelectorAll('.plug-overview-grid .plug-ov-card')).toHaveLength(3);
  await click('邮箱');
  expect(await screen.findByText('work@gmail.com')).toBeTruthy();
  const reauthCard = (await screen.findByText('163 个人')).closest('.acct-card');
  expect(reauthCard).toHaveClass('warn-accent');
  expect(screen.getByText('需重新授权')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '直查' })).toBeNull();
});

it('exposes edit, lock, copy, and forget hover actions on memory cards without opening the drawer', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  const card = (await screen.findByText('长期记录')).closest('.mem-card') as HTMLElement;
  expect(card).toBeTruthy();

  const editBtn = card.querySelector('button[aria-label="编辑 长期记录"]') as HTMLButtonElement | null;
  const lockBtn = card.querySelector('button[aria-label="锁定 长期记录"]') as HTMLButtonElement | null;
  const copyBtn = card.querySelector('button[aria-label="复制 长期记录"]') as HTMLButtonElement | null;
  const forgetBtn = card.querySelector('button[aria-label="忘掉 长期记录"]') as HTMLButtonElement | null;
  expect(editBtn).toBeTruthy();
  expect(lockBtn).toBeTruthy();
  expect(copyBtn).toBeTruthy();
  expect(forgetBtn).toBeTruthy();

  // Edit opens edit dialog directly without opening detail drawer
  fireEvent.click(editBtn!);
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(document.querySelector('.drawer')).toBeNull();
  fireEvent.click(screen.getByLabelText('关闭'));

  // Lock calls memory_center lock directly without opening drawer
  fireEvent.click(lockBtn!);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'lock', id: 'tf:A:a', revision: 'rev', locked: true },
    }),
  );
  expect(document.querySelector('.drawer')).toBeNull();

  // Forget triggers forget_impact -> confirm dialog without opening drawer
  const forgetBtnAfter = ((await screen.findByText('长期记录')).closest('.mem-card') as HTMLElement).querySelector(
    'button[aria-label="忘掉 长期记录"]',
  ) as HTMLButtonElement;
  fireEvent.click(forgetBtnAfter);
  expect(await screen.findByText(/3 条依据/)).toBeTruthy();
  expect(document.querySelector('.drawer')).toBeNull();
  fireEvent.click(screen.getByLabelText('关闭'));

  // Readonly catalog row must not expose edit/lock/forget hover buttons
  const readonlyCard = (await screen.findByText('不可编辑')).closest('.mem-card') as HTMLElement;
  expect(readonlyCard.querySelector('button[aria-label="编辑 不可编辑"]')).toBeNull();
  expect(readonlyCard.querySelector('button[aria-label="锁定 不可编辑"]')).toBeNull();
  expect(readonlyCard.querySelector('button[aria-label="忘掉 不可编辑"]')).toBeNull();
  expect(readonlyCard.querySelector('button[aria-label="复制 不可编辑"]')).toBeTruthy();
});

it('provides an All memories rail view aggregating active team memories and hides hover edit/forget on conflict rows', async () => {
  const backend = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) => {
    const res = await backend(cmd, args);
    if (cmd === 'memory_center' && args?.request?.action === 'views') {
      return {
        items: [
          ...res.items,
          {
            id: 'cf:A:1',
            owner: 'team:A',
            title: '冲突条目',
            text: '冲突正文',
            lockedText: '旧正文',
            origin: 'team_file',
            category: 'long_term',
            state: 'conflict',
          },
        ],
      };
    }
    return res;
  });
  render(<MemoryCenter />);
  await screen.findAllByText('Alpha');
  const aside = document.querySelector('.mem-cols aside') as HTMLElement;
  const allBtn = Array.from(aside.querySelectorAll('button')).find((b) =>
    b.textContent?.startsWith('全部'),
  );
  expect(allBtn).toBeTruthy();
  fireEvent.click(allBtn!);
  expect(await screen.findByText('长期记录')).toBeTruthy();
  const conflictCard = (await screen.findByText('冲突条目')).closest('.mem-card') as HTMLElement;
  expect(conflictCard.querySelector('button[aria-label="编辑 冲突条目"]')).toBeNull();
  expect(conflictCard.querySelector('button[aria-label="忘掉 冲突条目"]')).toBeNull();
});

it('shows neutral disconnected chip on empty mail overview card and uses explicit desktop-hidden menu button', async () => {
  const backend = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'cmd_mail_settings') {
      return { accounts: [], gmailOAuthClientId: null, accessPolicy: { allowPrivateIm: false, allowSameTeamDelegation: true } };
    }
    return backend(cmd, args);
  });
  render(<MemoryCenter />);
  expect(document.querySelector('.mem-head .mem-menu-btn')).toBeTruthy();
  await click('外部插件');
  await click('邮箱');
  expect(await screen.findByText('未连接账号')).toBeTruthy();
});

it('uses upward drawer footer menu class without conflicting utility classes', async () => {
  render(<MemoryCenter />);
  await click('Alpha');
  await click('长期记录');
  const footerMenu = document.querySelector('.drawer .d-ft .mem-menu');
  expect(footerMenu).toBeTruthy();
  expect(footerMenu).toHaveClass('mem-menu-up');
  expect(footerMenu).not.toHaveClass('top-auto');
  expect(footerMenu).not.toHaveClass('bottom-full');
});
it('has matching bilingual memory dictionaries', () => {
  const keys = (lng: string) => Object.keys(i18n.getResource(lng, 'launcher', 'memory.ui')).sort();
  expect(keys('en-US')).toEqual(keys('zh-CN'));
});

async function openActivePlaudSettings() {
  const backend = invoke.getMockImplementation()!;
  let teamIds: string[] = [];
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'cmd_kb_list_feeds') return [{ id: 'plaud', enabled: true }];
    if (cmd === 'memory_center' && args.request.action === 'set_source_grant') {
      const next = teamIds.length ? [] : ['A'];
      expect(args).toEqual({ request: { action: 'set_source_grant', sourceId: 'plaud', teamIds: next } });
      teamIds = next;
    }
    if (cmd === 'memory_center' && ['source_grants', 'set_source_grant'].includes(args.request.action)) {
      return { grants: { plaud: { teamIds, revision: teamIds.length } }, knowledgeBases: [] };
    }
    return backend(cmd, args);
  });
  render(<MemoryCenter />);
  await click('外部插件');
  await click('Plaud');
  await click('来源设置');
  await waitFor(() => expect(document.querySelectorAll('.mem-privacy-pill')).toHaveLength(3));
}

it('keeps the Plaud drawer and switch focus while granting and revoking access', async () => {
  await openActivePlaudSettings();
  const control = screen.getByRole('switch', { name: 'Alpha' });
  const drawer = control.closest('.drawer');
  control.focus();
  for (const checked of ['true', 'false']) {
    fireEvent.click(control);
    await waitFor(() => expect(control).toHaveAttribute('aria-checked', checked));
    expect(drawer).toBeInTheDocument();
    expect(control).toHaveFocus();
  }
});

it('offers Plaud pause only in the feed header', async () => {
  await openActivePlaudSettings();
  const buttons = screen.getAllByRole('button', { name: '暂停' });
  expect(buttons).toHaveLength(1);
  expect(buttons[0].closest('.mem-reader')).toBeTruthy();
  expect(buttons[0].closest('.drawer')).toBeNull();
});

it('renders a non-blank single-rail skeleton during cold load and replaces it when resolved', async () => {
  const backend = invoke.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  invoke.mockImplementation(async (cmd, args) => {
    await gate;
    return backend(cmd, args);
  });

  render(<MemoryCenter />);
  const skeleton = document.querySelector('[data-testid="memory-skeleton"]');
  expect(skeleton).toBeTruthy();
  expect(document.querySelectorAll('.mem-cols aside').length).toBeLessThanOrEqual(1);
  expect(skeleton?.querySelectorAll('button, input, [role="tab"], [role="switch"]').length).toBe(0);

  release();
  await screen.findAllByText('Alpha');
  expect(document.querySelector('[data-testid="memory-skeleton"]')).toBeNull();
});

it('uses single bootstrap IPC when backend supports it without legacy 7-way calls', async () => {
  const bootstrapPayload = {
    rows: [
      {
        id: 'tf:A:a',
        locked: false,
        revision: 'rev',
        owner: 'team:A',
        text: '单次引导正文',
        title: '单次引导条目',
        origin: 'team_file',
        category: 'long_term',
        state: 'active',
        workspaceId: 'A',
        teamName: 'Alpha',
      },
    ],
    profiles: [
      {
        global: true,
        identity: 'g',
        body: '我的偏好',
        version: 1,
        expected: 'e',
        sections: { preferences: '茶' },
      },
      {
        global: false,
        identity: 'a',
        workspaceIds: ['A'],
        teamName: 'Alpha',
        body: '',
        version: 1,
        expected: 'e2',
        sections: {},
      },
    ],
    proposals: [],
    candidates: [{ id: 'y', text: '普通文本', flags: [] }],
    privacy: { locked: true, protected: true, hits: 0, fields: {}, retention: {} },
    feeds: [{ id: 'plaud', enabled: false }],
    access: { grants: {}, knowledgeBases: [] },
    catalog: [],
  };

  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') {
      return bootstrapPayload;
    }
    throw new Error(`unexpected legacy IPC: ${cmd} ${JSON.stringify(args)}`);
  });

  render(<MemoryCenter />);
  await click('Alpha');
  expect(await screen.findByText('单次引导条目')).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('memory_center', { request: { action: 'bootstrap' } });
});

it('renders cached SWR data synchronously on remount without flashing skeleton and updates silently', async () => {
  const first = render(<MemoryCenter />);
  await screen.findAllByText('Alpha');
  first.unmount();

  const backend = invoke.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  invoke.mockImplementation(async (cmd, args) => {
    await gate;
    if (cmd === 'memory_profiles') {
      return {
        profiles: [
          { global: true, identity: 'g', body: '我的偏好', sections: { preferences: '茶' } },
          { identity: 'b', workspaceIds: ['B'], teamName: 'BetaUpdated', sections: {} },
        ],
        proposals: [],
      };
    }
    return backend(cmd, args);
  });

  render(<MemoryCenter />);
  // Synchronous first paint must show cached Alpha without awaiting or flashing skeleton
  expect(screen.getAllByText('Alpha').length).toBeGreaterThan(0);
  expect(document.querySelector('[data-testid="memory-skeleton"]')).toBeNull();

  release();
  expect(await screen.findByText('BetaUpdated')).toBeTruthy();
});

it('clears SWR cache and hides unlocked content immediately upon vault lock', async () => {
  const backend = invoke.getMockImplementation()!;
  let vaultLocked = false;
  let blockRefresh = false;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_vault_lock') {
      vaultLocked = !args?.password;
      blockRefresh = true;
      return true;
    }
    if (blockRefresh) {
      return new Promise(() => {});
    }
    if (cmd === 'memory_center' && args?.request?.action === 'external_archive_list') {
      return {
        items: [
          {
            archiveId: 'arch_0123456789abcdef',
            platform: 'chatgpt',
            title: '普通文本',
            startedAtMs: 1,
            updatedAtMs: 1,
            messageCount: 1,
          },
        ],
        nextCursor: null,
        total: 1,
        platformCounts: { chatgpt: 1 },
      };
    }
    const res = await backend(cmd, args);
    if (cmd === 'memory_center' && args?.request?.action === 'privacy') {
      return { ...res, locked: vaultLocked, protected: true };
    }
    return res;
  });

  const first = render(<MemoryCenter />);
  await click('其他 AI');
  expect(await screen.findByText('普通文本')).toBeTruthy();

  await click('⋯');
  await click('保险箱');
  await click('锁定');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('memory_vault_lock', { password: null }));

  // Even before post-lock refresh resolves, unlocked archive text must be hidden immediately
  expect(screen.queryByText('普通文本')).toBeNull();

  first.unmount();

  // Remount while refresh is pending: SWR cache was cleared so skeleton renders and no text leaks
  render(<MemoryCenter />);
  expect(screen.queryByText('普通文本')).toBeNull();
  expect(document.querySelector('[data-testid="memory-skeleton"]')).toBeTruthy();
});

it('ignores a stale in-flight unlocked bootstrap that resolves after vault lock', async () => {
  let changeHandler: ((event: { kind: string; kbId: string }) => void) | undefined;
  vi.mocked(useKnowledgeChangeSubscription).mockImplementation((cb) => {
    changeHandler = cb as (event: { kind: string; kbId: string }) => void;
  });

  const unlockedPayload = {
    rows: [],
    profiles: [
      { global: true, identity: 'g', body: '', version: 1, expected: 'e', sections: {} },
    ],
    proposals: [],
    candidates: [{ id: 'y', text: '普通文本', flags: [] }],
    privacy: { locked: false, protected: true, hits: 0, fields: {}, retention: {} },
    feeds: [],
    access: { grants: {}, knowledgeBases: [] },
    catalog: [],
  };

  let calls = 0;
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((resolve) => {
    releaseStale = resolve;
  });

  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_vault_lock') {
      return true;
    }
    if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') {
      calls += 1;
      if (calls === 2) {
        await staleGate;
      }
      return unlockedPayload;
    }
    if (cmd === 'memory_center' && args?.request?.action === 'external_archive_list') {
      return {
        items: [
          {
            archiveId: 'arch_0123456789abcdef',
            platform: 'chatgpt',
            title: '普通文本',
            startedAtMs: 1,
            updatedAtMs: 1,
            messageCount: 1,
          },
        ],
        nextCursor: null,
        total: 1,
        platformCounts: { chatgpt: 1 },
      };
    }
    return {};
  });

  render(<MemoryCenter />);
  await click('其他 AI');
  expect(await screen.findByText('普通文本')).toBeTruthy();

  // Trigger a second in-flight bootstrap while unlocked
  changeHandler?.({ kind: 'metadata-changed', kbId: 'kb_test' });
  await waitFor(() => expect(calls).toBe(2));

  // Lock the vault before the in-flight unlocked bootstrap resolves
  await act(async () => {
    await lockMemoryVault(null);
  });
  expect(getCachedMemory()).toBeUndefined();
  expect(screen.queryByText('普通文本')).toBeNull();

  // Now let the stale unlocked bootstrap resolve: must neither repopulate cache nor leak text
  await act(async () => {
    releaseStale();
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(getCachedMemory()).toBeUndefined();
  expect(screen.queryByText('普通文本')).toBeNull();
});

it('coalesces knowledge change event storms while a refresh is in flight', async () => {
  let changeHandler: ((event: { kind: string; kbId: string }) => void) | undefined;
  vi.mocked(useKnowledgeChangeSubscription).mockImplementation((cb) => {
    changeHandler = cb as (event: { kind: string; kbId: string }) => void;
  });

  const bootstrapPayload = {
    rows: [],
    profiles: [
      { global: true, identity: 'g', body: '', version: 1, expected: 'e', sections: {} },
    ],
    proposals: [],
    candidates: [],
    privacy: { locked: true, protected: true, hits: 0, fields: {}, retention: {} },
    feeds: [],
    access: { grants: {}, knowledgeBases: [] },
    catalog: [],
  };

  let bootstrapCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') {
      bootstrapCalls += 1;
      if (bootstrapCalls === 1) {
        await firstGate;
      }
      return bootstrapPayload;
    }
    return {};
  });

  render(<MemoryCenter />);
  await waitFor(() => expect(bootstrapCalls).toBe(1));
  expect(changeHandler).toBeTypeOf('function');

  // Fire 5 rapid background change events while first bootstrap is still in flight
  for (let i = 0; i < 5; i += 1) {
    changeHandler?.({ kind: 'metadata-changed', kbId: 'kb_test' });
  }
  expect(bootstrapCalls).toBe(1);

  releaseFirst();
  await waitFor(() => expect(bootstrapCalls).toBe(2));
  // Ensure no extra calls pile up after the single trailing refresh
  await new Promise((r) => setTimeout(r, 30));
  expect(bootstrapCalls).toBe(2);
});

it('excludes journals, pending, and feed rows from primary counts while keeping journals foldable', async () => {
  const journalRows = Array.from({ length: 5 }, (_, i) => ({
    id: `tf:A:journal:${i}`,
    owner: 'team:A',
    teamName: 'Alpha',
    title: `每日日志 ${i + 1}`,
    text: `日志内容 ${i + 1}`,
    origin: 'team_file',
    category: 'journal',
    state: 'active',
  }));
  const rows = [
    {
      id: 'tf:A:lt:1',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '长期记忆 1',
      text: '真实长期规则 1',
      origin: 'team_file',
      category: 'long_term',
      state: 'active',
    },
    {
      id: 'tf:A:lt:2',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '长期记忆 2',
      text: '真实长期规则 2',
      origin: 'team_file',
      category: 'long_term',
      state: 'active',
    },
    {
      id: 'tf:A:topic:1',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '专题记忆 1',
      text: '项目专题沉淀',
      origin: 'team_file',
      category: 'topic',
      state: 'active',
    },
    ...journalRows,
    {
      id: 'pending-1',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '待确认 1',
      text: '待确认内容 1',
      origin: 'catalog',
      state: 'pending',
    },
    {
      id: 'pending-2',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '待确认 2',
      text: '待确认内容 2',
      origin: 'catalog',
      state: 'pending',
    },
    {
      id: 'feed-1',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '外部源 1',
      text: '外部录音 1',
      feed: 'plaud',
      origin: 'catalog',
      state: 'active',
    },
    {
      id: 'feed-2',
      owner: 'team:A',
      teamName: 'Alpha',
      title: '外部源 2',
      text: '外部录音 2',
      feed: 'plaud',
      origin: 'catalog',
      state: 'active',
    },
  ];

  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'memory_center' && args?.request?.action === 'bootstrap') {
      return {
        rows,
        profiles: [
          { global: true, identity: 'g', body: '', version: 1, expected: 'e', sections: {} },
          { identity: 'a', workspaceIds: ['A'], teamName: 'Alpha', body: '', version: 1, expected: 'e', sections: {} },
        ],
        proposals: [],
        candidates: [],
        privacy: { locked: false, protected: false, hits: 0, fields: {}, retention: {} },
        feeds: [],
        access: { grants: {}, knowledgeBases: [] },
        catalog: [],
      };
    }
    return {};
  });

  const { container } = render(<MemoryCenter />);
  const nav = await waitFor(() => {
    const el = container.querySelector('aside.sub-nav');
    expect(el).toBeTruthy();
    return el!;
  });

  const navButtons = Array.from(nav.querySelectorAll('button.sub-item'));
  const allNavBtn = navButtons.find((b) => b.textContent?.includes('全部'));
  const alphaNavBtn = navButtons.find((b) => b.textContent?.includes('Alpha'));
  expect(allNavBtn?.querySelector('small')?.textContent).toBe('3');
  expect(alphaNavBtn?.querySelector('small')?.textContent).toBe('3');

  fireEvent.click(allNavBtn!);
  await waitFor(() => {
    const badge = container.querySelector('.toolbar-card .chip-tag.num');
    expect(badge?.textContent).toBe('3');
  });

  const foldSummary = container.querySelector('summary.fold-btn');
  expect(foldSummary).toBeTruthy();
  expect(foldSummary?.querySelector('.cnt')?.textContent).toBe('5');
  fireEvent.click(foldSummary!);
  expect(await screen.findByText('每日日志 1')).toBeTruthy();
  expect(screen.getByText('每日日志 5')).toBeTruthy();
});

it('focuses the review card and comparison on actual changes', async () => {
  render(<MemoryCenter />);
  await click('待确认');
  const card = (await screen.findByText('对照合并')).closest('article')!;
  expect(card.textContent).toContain('新增 1 行');
  expect(card.textContent).toContain('新内容');
  expect(card.textContent).not.toMatch(/USER.md|指导|\*\*/);
  await click('对照合并');
  expect(document.querySelector('.memory-diff')?.textContent).not.toContain('USER.md');
  await click('展开未变更内容');
  expect(document.querySelector('.memory-diff')?.textContent).toContain('USER.md');
  expect(document.querySelector('.memory-diff')?.textContent).not.toContain('指导');
  expect((screen.getByLabelText('合并结果') as HTMLTextAreaElement).value).toContain('<!-- 指导 -->');
});

it('scrolls only the comparison grid to the first change when focused again', async () => {
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.memory-diff-grid')) return new DOMRect(0, 100, 210, 220);
    if (this.matches('.memory-diff-grid > strong')) return new DOMRect(0, 100, 100, 28);
    if (this.matches('.memory-diff-grid > .added')) return new DOMRect(0, 500, 100, 150);
    return new DOMRect();
  });
  try {
    render(<MemoryCenter />);
    await click('待确认');
    await click('对照合并');
    const grid = document.querySelector<HTMLElement>('.memory-diff-grid')!;
    expect(grid.scrollTop).toBeGreaterThanOrEqual(330);
    expect(grid.scrollTop).toBeLessThanOrEqual(372);
    await click('展开未变更内容');
    expect(grid.scrollTop).toBe(0);
    await click('收起未变更内容');
    expect(grid.scrollTop).toBeGreaterThanOrEqual(330);
  } finally {
    rect.mockRestore();
  }
});
