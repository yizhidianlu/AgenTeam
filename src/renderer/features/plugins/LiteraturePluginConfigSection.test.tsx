import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  fetchLiteratureConfig: vi.fn(),
  saveLiteratureConfig: vi.fn(),
  fetchInstitutionSession: vi.fn(),
  clearInstitutionSession: vi.fn(),
  openInstitutionLogin: vi.fn(),
  resolveInstitutionAccess: vi.fn(),
  fetchZoteroStatus: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  shellOpen: vi.fn(),
  tauri: false,
}));

vi.mock('@/api/apiFetch', () => ({ apiPostJson: mocks.confirm }));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.tauri,
}));

vi.mock('@tauri-apps/plugin-shell', () => ({
  open: (...args: unknown[]) => mocks.shellOpen(...args),
}));

vi.mock('@/api/literatureConfig', () => ({
  fetchLiteratureConfig: (...args: unknown[]) => mocks.fetchLiteratureConfig(...args),
  saveLiteratureConfig: (...args: unknown[]) => mocks.saveLiteratureConfig(...args),
}));

vi.mock('@/api/literatureV3', () => ({
  fetchInstitutionSession: (...args: unknown[]) => mocks.fetchInstitutionSession(...args),
  clearInstitutionSession: (...args: unknown[]) => mocks.clearInstitutionSession(...args),
  openInstitutionLogin: (...args: unknown[]) => mocks.openInstitutionLogin(...args),
  resolveInstitutionAccess: (...args: unknown[]) => mocks.resolveInstitutionAccess(...args),
  fetchZoteroStatus: (...args: unknown[]) => mocks.fetchZoteroStatus(...args),
}));

vi.mock('@/components/Toast', () => ({
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}));

import {
  LiteraturePluginConfigSection,
  resolveInstitutionLoginUrl,
} from './LiteraturePluginConfigSection';

const FORBIDDEN_TERMS = [
  'needs_confirm',
  'Profile',
  'Polite',
  'TDM',
  'Keychain',
  '{host_dashed}',
  '{path_and_query}',
  '_quarantine',
  '五重校验',
  '无损',
  '物理阻断',
  '车道',
  '隔离浏览器',
  'FilePreviewModal',
] as const;

describe('LiteraturePluginConfigSection (Literature v2.0 minimalist drawer)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tauri = false;
    mocks.fetchInstitutionSession.mockResolvedValue({
      success: true,
      session: {
        schoolId: 'default',
        authEpoch: 1,
        sessionReady: false,
        activeContextOpen: false,
        persistence: 'shared',
        availableEngines: [
          { engine: 'system_chrome', available: true, source: 'system', executablePath: 'C:/Chrome/chrome.exe' },
          { engine: 'system_edge', available: true, source: 'system', executablePath: 'C:/Edge/msedge.exe' },
          { engine: 'managed_chromium', available: false, source: 'managed', reason: '未安装' },
        ],
        legacyProfileDetected: false,
      },
    });
    mocks.clearInstitutionSession.mockResolvedValue({
      success: true,
      clearedSchools: ['pku'],
      authEpochs: { pku: 2 },
    });
    mocks.openInstitutionLogin.mockReset().mockResolvedValue({
      success: true,
      schoolId: 'default',
      engine: 'system_chrome',
      profileDir: '/tmp/default',
    });
    mocks.resolveInstitutionAccess.mockResolvedValue({
      success: true,
      candidates: [
        {
          channel: 'ezproxy_prefix',
          url: 'https://ezproxy.lib.pku.edu.cn/login?url=https%3A%2F%2Fwww.nature.com',
          requiresVisibleBrowser: true,
          requiresHumanClick: false,
          description: '通过本校前缀式 EZProxy 通道访问',
        },
      ],
    });
    mocks.fetchZoteroStatus.mockResolvedValue({
      success: true,
      running: false,
      connectorAvailable: false,
      localApiEnabled: false,
    });
    mocks.fetchLiteratureConfig.mockResolvedValue({
      success: true,
      config: {
        defaultDiscipline: 'all',
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: true, last4: '4f9a' },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.saveLiteratureConfig.mockImplementation(async (payload: Record<string, unknown>) => ({
      success: true,
      config: {
        email: payload.email,
        defaultDiscipline: payload.defaultDiscipline ?? 'all',
        institution: payload.institution,
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: Array.isArray(payload.clearSecrets) && payload.clearSecrets.includes('elsevierApiKey')
          ? { configured: false }
          : { configured: true, last4: '4f9a' },
        wileyTdmToken: { configured: false },
        springerApiKey:
          payload.tdm && typeof payload.tdm === 'object' && (payload.tdm as Record<string, string>).springerApiKey
            ? {
                configured: true,
                last4: String((payload.tdm as Record<string, string>).springerApiKey).slice(-4),
              }
            : { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: payload.clearInstitutionSession ? false : false,
    }));
  });

  describe('DEF-059 school login', () => {
    const invalid = {
      success: false, status: 400,
      error: 'INVALID_EXTERNAL_URL: host "127.0.0.1" is not a public domain',
    };
    const message = '请填写可公开访问的门户网址';
    const portal = () => screen.getByTestId('literature-portal-input');
    const open = () => fireEvent.click(screen.getByTestId('literature-open-login-window-btn'));
    const edit = (value = '') => fireEvent.change(portal(), { target: { value } });
    const expectClean = () => expect(screen.queryAllByTestId(/^literature-config-login-error/)).toHaveLength(0);
    const unset = () => {
      fireEvent.click(screen.getByText('换学校'));
      fireEvent.click(screen.getByText('留空（不设学校）'));
    };
    async function mount(portalUrl = 'https://127.0.0.1:19839/login') {
      mocks.fetchLiteratureConfig.mockResolvedValueOnce({
        success: true, config: { institution: { schoolName: '北京大学', portalUrl } },
      });
      const view = render(<LiteraturePluginConfigSection />);
      fireEvent.click(await screen.findByRole('button', { name: /高级/ }));
      return view;
    }
    async function fail() {
      mocks.openInstitutionLogin.mockResolvedValueOnce(invalid);
      open();
      await screen.findByTestId('literature-config-login-error');
    }

    it('localizes both boxes and Toast, logs only safe metadata', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await mount();
        await fail();
        for (const id of ['literature-config-login-error', 'literature-config-login-error-2b']) {
          expect(screen.getByTestId(id).textContent).toBe(message);
        }
        expect(mocks.toastError).toHaveBeenCalledWith(message);
        expect(warn).toHaveBeenCalledWith('[literature-institution] open-login failed',
          { code: 'INVALID_EXTERNAL_URL', status: 400 });
      } finally {
        warn.mockRestore();
      }
    });

    it('clears on draft edit before blur and resumes login after correction', async () => {
      await mount();
      await fail();
      const old = Promise.withResolvers<unknown>();
      mocks.openInstitutionLogin.mockReturnValueOnce(old.promise);
      edit();
      expectClean();
      fireEvent.blur(portal());
      await waitFor(() => expect(screen.getByText('换学校')).toBeEnabled());
      expectClean();
      open();
      edit('https://lib.pku.edu.cn');
      fireEvent.blur(portal());
      fireEvent.click(await screen.findByText('登录学校'));
      const confirm = await screen.findByTestId('literature-confirm-login-btn');
      expect(mocks.openInstitutionLogin).toHaveBeenLastCalledWith(expect.objectContaining({ loginUrl: 'https://lib.pku.edu.cn' }));
      await act(async () => old.resolve(invalid));
      expectClean();
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      mocks.fetchInstitutionSession.mockClear();
      mocks.confirm.mockResolvedValueOnce({ success: true });
      fireEvent.click(confirm);
      await screen.findByText('已检查会话，正在重试等待登录的下载');
      expect(mocks.fetchInstitutionSession).toHaveBeenCalled();
      expect(confirm).not.toBeInTheDocument();
    });

    it('clears both errors when unsetting the only school', async () => {
      await mount('');
      await fail();
      unset();
      await waitFor(() => expect(screen.getByTestId('literature-school-status')).toHaveAttribute('data-school-state', 'unset'));
      expectClean();
    });

    it.each(['edit', 'retry', 'unmount'])('drops stale open failure after %s', async (action) => {
      const view = await mount();
      const old = Promise.withResolvers<unknown>();
      mocks.openInstitutionLogin.mockReturnValueOnce(old.promise);
      open();
      if (action === 'edit') edit();
      if (action === 'retry') {
        open();
        await screen.findByTestId('literature-confirm-login-btn');
      }
      if (action === 'unmount') {
        view.unmount();
        await mount();
      }
      await act(async () => old.resolve(invalid));
      expectClean();
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it('ignores late confirmation failure after unsetting school', async () => {
      await mount('');
      open();
      const old = Promise.withResolvers<unknown>();
      mocks.confirm.mockReturnValueOnce(old.promise);
      fireEvent.click(await screen.findByTestId('literature-confirm-login-btn'));
      unset();
      await act(async () => old.resolve({ success: false }));
      expectClean();
      expect(screen.queryByTestId('literature-confirm-login-btn')).toBeNull();
    });

    it('discards a late success after a newer failure and unmounts rendered errors', async () => {
      const view = await mount();
      const old = Promise.withResolvers<unknown>();
      mocks.openInstitutionLogin.mockReturnValueOnce(old.promise);
      open();
      await fail();
      await act(async () => old.resolve({ success: true }));
      expect(screen.queryByTestId('literature-confirm-login-btn')).toBeNull();
      expect(screen.queryByTestId('literature-saved-hint')).toBeNull();
      expect(screen.getByTestId('literature-config-login-error').textContent).toBe(message);
      view.unmount();
      await mount();
      expectClean();
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
    });

    it('clears pending confirmation on edit and ignores late rejection during a new login', async () => {
      await mount();
      open();
      const old = Promise.withResolvers<unknown>();
      mocks.confirm.mockReturnValueOnce(old.promise);
      fireEvent.click(await screen.findByTestId('literature-confirm-login-btn'));
      edit('https://lib.pku.edu.cn');
      expect(screen.queryByTestId('literature-confirm-login-btn')).toBeNull();
      fireEvent.blur(portal());
      await waitFor(() => expect(screen.getByText('登录学校')).toBeEnabled());
      open();
      const next = await screen.findByTestId('literature-confirm-login-btn');
      await act(async () => old.reject(new Error('offline')));
      expect(next).toBeEnabled();
      expectClean();
      mocks.confirm.mockResolvedValueOnce({ success: false });
      fireEvent.click(next);
      expect(await screen.findByTestId('literature-config-login-error')).toHaveTextContent('暂未核实登录');
      expect(next).toBeEnabled();
    });

    it.each(['PROFILE_LOCKED: C:/Users/x PID 123', 'Failed to fetch'])('redacts %s', async (error) => {
      await mount();
      if (error.startsWith('PROFILE')) mocks.openInstitutionLogin.mockResolvedValueOnce({ success: false, error });
      else mocks.openInstitutionLogin.mockRejectedValueOnce(new Error(error));
      open();
      expect((await screen.findByTestId('literature-config-login-error')).textContent).toBe('无法打开学校登录窗口，请稍后重试');
      expect(mocks.toastError).toHaveBeenCalledWith('无法打开学校登录窗口，请稍后重试');
    });
  });
  it('renders only the single School row (neutral unset state) and collapsed Advanced toggle with zero V1 bloat', async () => {
    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('学校')).toBeInTheDocument();
    });

    // Unset state is neutral gray, no warning or green dots
    const statusBadge = screen.getByTestId('literature-school-status');
    expect(statusBadge).toHaveAttribute('data-school-state', 'unset');
    expect(statusBadge).toHaveTextContent('未设置');

    // Advanced is collapsed by default
    const advToggle = screen.getByRole('button', { name: /高级/ });
    expect(advToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText(/联系邮箱/)).not.toBeInTheDocument();

    // V1 four-tab rail and Save/Reset/Test buttons must NOT exist
    expect(screen.queryByRole('tab', { name: '通道状态' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '基础设置' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '机构订阅' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复默认' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '测试连通性' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存配置' })).not.toBeInTheDocument();

    // Zero forbidden terms
    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('auto-saves school selection, recognizes EZProxy domain from a single library URL, and never exposes plaintext secrets', async () => {
    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('学校')).toBeInTheDocument();
    });

    // Pick school -> auto-saves immediately without any global Save button
    fireEvent.click(screen.getByRole('button', { name: '选择学校' }));
    fireEvent.click(screen.getByRole('button', { name: '北京大学' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            schoolName: '北京大学',
          }),
        }),
      );
    });

    // Expand Advanced
    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    expect(screen.getByRole('button', { name: /高级/ })).toHaveAttribute('aria-expanded', 'true');

    // Secret row displays only name + last4, never plaintext
    expect(screen.getByText('Elsevier')).toBeInTheDocument();
    expect(screen.getByText('••••4f9a')).toBeInTheDocument();

    // Update a new key inline -> auto-saves and masks immediately
    fireEvent.click(screen.getByTestId('literature-key-edit-springerApiKey'));
    const secretInput = screen.getByTestId('literature-key-input-springerApiKey') as HTMLInputElement;
    expect(secretInput.type).toBe('password');
    fireEvent.change(secretInput, { target: { value: 'sk-springer-live-9876' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          tdm: expect.objectContaining({ springerApiKey: 'sk-springer-live-9876' }),
        }),
      );
    });
    expect(container.textContent).not.toContain('sk-springer-live-9876');
    expect(screen.getByText('••••9876')).toBeInTheDocument();

    // Remove Elsevier key via clearSecrets
    fireEvent.click(screen.getByTestId('literature-key-remove-elsevierApiKey'));
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          clearSecrets: ['elsevierApiKey'],
        }),
      );
    });

    // Single library link input automatically recognizes EZProxy domain and auto-saves on blur
    const libInput = screen.getByLabelText(/图书馆链接/);
    fireEvent.change(libInput, {
      target: { value: 'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41591-024-02901-4' },
    });
    expect(screen.getByTestId('literature-recognized-domain')).toHaveTextContent(
      'ezproxy.lib.pku.edu.cn',
    );
    fireEvent.blur(libInput);

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
          }),
        }),
      );
    });

    // Contact email auto-saves on blur
    const emailInput = screen.getByLabelText(/联系邮箱/);
    fireEvent.change(emailInput, { target: { value: 'researcher@pku.edu.cn' } });
    fireEvent.blur(emailInput);
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'researcher@pku.edu.cn',
        }),
      );
    });

    // Zero forbidden terms even with Advanced expanded
    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('keeps name-only Fudan neutral and enables pre-login after saving WebVPN', async () => {
    mocks.openInstitutionLogin.mockResolvedValue({ success: true });
    render(<LiteraturePluginConfigSection />);
    fireEvent.click(await screen.findByRole('button', { name: '选择学校' }));
    fireEvent.click(screen.getByRole('button', { name: '复旦大学' }));
    const status = screen.getByTestId('literature-school-status');
    await waitFor(() => expect(status).not.toHaveAttribute('data-school-state', 'unset'));
    expect(status).not.toHaveTextContent('需要重新登录');
    expect(status).toHaveTextContent('已设置');
    expect(screen.queryByRole('button', { name: '登录学校' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    const open = screen.getByTestId('literature-open-login-window-btn');
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    await waitFor(() => expect(mocks.openInstitutionLogin).toHaveBeenCalledWith(expect.objectContaining({ schoolId: '复旦大学' })));
    expect(mocks.toastError).not.toHaveBeenCalled();

    const loginUrl = 'https://webvpn.fudan.edu.cn';
    const input = screen.getByTestId('literature-webvpn-input');
    fireEvent.change(input, { target: { value: loginUrl } });
    fireEvent.blur(input);
    const login = await screen.findByRole('button', { name: '登录学校' });
    await waitFor(() => expect(login).toBeEnabled());
    expect(open).toBeEnabled();
    fireEvent.click(login);
    await waitFor(() => expect(mocks.openInstitutionLogin).toHaveBeenCalledWith(
      expect.objectContaining({ schoolId: '复旦大学', loginUrl }),
    ));
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('keeps a shared login without a portal and clears it back to configured', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true, config: { institution: { schoolName: '复旦大学' } },
    });
    mocks.fetchInstitutionSession.mockResolvedValueOnce({
      success: true, session: { authEpoch: 2, sessionReady: true },
    }).mockResolvedValue({ success: true, session: { authEpoch: 3, sessionReady: false } });
    render(<LiteraturePluginConfigSection />);
    expect(await screen.findByText('已登录')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    expect(screen.getByTestId('literature-open-login-window-btn')).toBeEnabled();
    fireEvent.click(screen.getByTestId('literature-clear-login-btn'));
    expect(await screen.findByText('认证代次 #3')).toBeInTheDocument();
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('已设置');
  });

  it('does not use an OpenURL resolver as a drawer login portal', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: { institution: { openUrlResolver: 'https://example.edu/resolve' } },
    });
    render(<LiteraturePluginConfigSection />);
    expect(await screen.findByText('已设置')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '登录学校' })).toBeNull();
  });

  it('L1-14 checks the epoch only on explicit confirmation', async () => {
    mocks.tauri = true;
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true, config: { institution: { schoolId: 'pku', schoolName: '北京大学', webvpnUrl: 'https://webvpn.pku.edu.cn' } },
      secrets: {}, browserSessionReady: false,
    });
    mocks.openInstitutionLogin.mockResolvedValueOnce({ success: true });
    mocks.fetchInstitutionSession
      .mockResolvedValueOnce({ success: true, session: { authEpoch: 2, sessionReady: false } })
      .mockResolvedValue({ success: true, session: { authEpoch: 3, sessionReady: true } });
    render(<LiteraturePluginConfigSection />);
    fireEvent.click(await screen.findByRole('button', { name: /高级/ }));
    expect(await screen.findByText('认证代次 #2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('literature-open-login-window-btn'));
    await waitFor(() => expect(mocks.openInstitutionLogin).toHaveBeenCalled());
    expect(screen.getByTestId('literature-school-status')).not.toHaveTextContent('已登录');
    mocks.confirm.mockResolvedValueOnce({ success: true });
    fireEvent.click(screen.getByTestId('literature-confirm-login-btn'));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith('/api/plugins/literature/institution/confirm-login', expect.anything()));
    expect(await screen.findByText('认证代次 #3')).toBeInTheDocument();
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('已登录');
  });

  it('L1-14 shows logged-in status when browserSessionReady is true and clears login via clearInstitutionSession', async () => {
    mocks.fetchInstitutionSession
      .mockResolvedValueOnce({ success: true, session: { authEpoch: 2, sessionReady: true } })
      .mockResolvedValue({ success: true, session: { authEpoch: 3, sessionReady: false } });
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '北京大学',
          ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: true,
    });

    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByTestId('literature-school-status')).toHaveAttribute(
        'data-school-state',
        'logged',
      );
    });
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('已登录');

    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    expect(await screen.findByText('认证代次 #2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除登录' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          clearInstitutionSession: true,
        }),
      );
    });
    expect(screen.getByTestId('literature-school-status')).toHaveAttribute(
      'data-school-state',
      'relogin_needed',
    );
    expect(await screen.findByText('认证代次 #3')).toBeInTheDocument();
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('需要重新登录');
  });

  it('opens the institution login window via openInstitutionLogin (never touching personal browser on non-503 error) and rejects unsafe non-HTTP(S) URLs', async () => {
    mocks.tauri = true;
    const windowOpenSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '复旦大学',
          ezproxyPrefix: 'ezproxy.fudan.edu.cn/login?url=',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.openInstitutionLogin.mockResolvedValueOnce({
      success: false,
      status: 500,
      error: 'Internal login error',
    });

    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '登录学校' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '登录学校' }));
    await waitFor(() => {
      expect(mocks.openInstitutionLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          schoolId: '复旦大学',
          persistence: 'shared',
          loginUrl: `https://ezproxy.fudan.edu.cn/login?url=${encodeURIComponent('https://scholar.google.com')}`,
        }),
      );
    });
    // P2-6: non-503 failure MUST NOT fall back to Tauri shell or window.open
    expect(mocks.shellOpen).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('literature-config-login-error')).toHaveTextContent('无法打开学校登录窗口，请稍后重试');
    windowOpenSpy.mockRestore();

    // Reject unsafe non-HTTP(S) schemes cleanly without opening shell
    expect(resolveInstitutionLoginUrl({ ezproxyPrefix: 'javascript:alert(1)' })).toBeNull();
    expect(resolveInstitutionLoginUrl({ libraryUrl: 'file:///etc/passwd' })).toBeNull();
  });

  it('blocks clicking school login when persisted URL uses an unsafe javascript: or file: scheme', async () => {
    mocks.tauri = true;
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '复旦大学',
          ezproxyPrefix: 'javascript:alert(1)',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });

    render(<LiteraturePluginConfigSection />);

    expect(await screen.findByText('复旦大学')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '登录学校' })).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.openInstitutionLogin).not.toHaveBeenCalled();
    expect(mocks.shellOpen).not.toHaveBeenCalled();
  });

  it('v3 Stage C: renders 1B engine probes, 2B session persistence, 3A federation/WebVPN/EZProxy/OpenURL, honest storage label when backend omits storage (P1-1), resolve-access (P2-9), and Zotero status', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        preferredBrowserEngine: 'auto',
        institution: {
          schoolId: 'pku',
          schoolName: '北京大学',
          federation: 'carsi',
          ezproxyMode: 'prefix',
          ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
          sessionPersistence: 'shared',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: true, last4: 'oa99' },
        elsevierApiKey: { configured: true, last4: '4f9a', storage: 'owner_only_file' },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: true,
    });

    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('学校')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /高级/ }));

    // P1-1: when backend omits storage (real summarizeLiteratureSecret shape), show neutral "已配置" and NEVER fabricate Keychain claim
    expect(screen.getByTestId('literature-key-storage-openAlexApiKey')).toHaveTextContent('已配置');
    expect(screen.getByTestId('literature-key-storage-openAlexApiKey')).not.toHaveTextContent(
      '系统钥匙串',
    );
    expect(screen.getByTestId('literature-key-storage-elsevierApiKey')).toHaveTextContent(
      '本机受限文件',
    );

    // P1-8 & P2-15: real POST /institution/resolve-access sends { doi } (never targetUrl, never school portal URL)
    mocks.resolveInstitutionAccess.mockClear();
    fireEvent.click(screen.getByTestId('literature-resolve-access-btn'));
    await waitFor(() => {
      expect(mocks.resolveInstitutionAccess).toHaveBeenCalledWith({
        doi: '10.1038/s41586-020-2649-2',
      });
    });
    const probeCall = mocks.resolveInstitutionAccess.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(probeCall).not.toHaveProperty('targetUrl');
    expect(JSON.stringify(probeCall)).not.toContain('ezproxy.lib.pku.edu.cn');
    expect(screen.getByTestId('literature-access-plan-result')).toHaveTextContent('EZProxy');

    // 3A: Federation, WebVPN, EZProxy mode, OpenURL, campus proxy controls exist
    expect(screen.getByTestId('literature-federation-select')).toBeInTheDocument();
    expect(screen.getByTestId('literature-webvpn-input')).toBeInTheDocument();
    expect(screen.getByTestId('literature-ezproxy-mode-select')).toBeInTheDocument();
    expect(screen.getByTestId('literature-openurl-input')).toBeInTheDocument();

    // 1B: Browser engine selector & probe list
    const engineSelect = screen.getByTestId('literature-engine-select');
    expect(engineSelect).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '浏览器内核偏好' }));
    fireEvent.click(screen.getByRole('button', { name: '本机 Edge' }));
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          preferredBrowserEngine: 'system_edge',
        }),
      );
    });

    // 2B: Session persistence toggle (shared vs ephemeral)
    expect(screen.getByTestId('literature-persistence-select')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '登录态保存策略' }));
    fireEvent.click(screen.getByRole('button', { name: '仅本批有效（不持久化登录态）' }));
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            sessionPersistence: 'ephemeral',
          }),
        }),
      );
    });

    // Zotero status panel present
    expect(screen.getByTestId('literature-zotero-status')).toBeInTheDocument();

    // Engine probes rendered
    expect(screen.getByTestId('literature-engine-probes')).toHaveTextContent('本机 Chrome');

    // Zero forbidden terms
    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('v3 Stage C: handles open-login 503 BROWSER_KERNEL_UNAVAILABLE, legacy session hint, single-school clear, and Zotero online status', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolId: 'pku',
          schoolName: '北京大学',
          webvpnUrl: 'https://webvpn.pku.edu.cn',
          sessionPersistence: 'shared',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: true,
    });
    mocks.fetchInstitutionSession.mockResolvedValueOnce({
      success: true,
      session: {
        schoolId: 'pku',
        authEpoch: 3,
        sessionReady: true,
        activeContextOpen: false,
        persistence: 'shared',
        activeEngine: 'system_chrome',
        availableEngines: [
          { engine: 'system_chrome', available: true, source: 'system' },
        ],
        legacyProfileDetected: true,
      },
    });
    mocks.fetchZoteroStatus.mockResolvedValueOnce({
      success: true,
      running: true,
      connectorAvailable: true,
      localApiEnabled: true,
      version: '7.0.10',
    });
    mocks.openInstitutionLogin.mockResolvedValueOnce({
      success: false,
      status: 503,
      code: 'BROWSER_KERNEL_UNAVAILABLE',
      error: 'No browser found',
    });

    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('北京大学')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /高级/ }));

    expect(screen.getByTestId('literature-legacy-session-hint')).toHaveTextContent('检测到旧版登录目录');
    expect(screen.getByTestId('literature-zotero-status')).toHaveTextContent('7.0.10');

    // Trigger open-login 503
    fireEvent.click(screen.getByTestId('literature-open-login-window-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('literature-config-login-error')).toHaveTextContent(
        '未检测到可用浏览器内核',
      );
    });

    // Clear single-school session
    fireEvent.click(screen.getByTestId('literature-clear-login-btn'));
    await waitFor(() => {
      expect(mocks.clearInstitutionSession).toHaveBeenCalledWith('pku');
    });

    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('P2-7 & P2-2: enables clear button when only legacyProfileDetected is true, and leaks zero Chinese placeholders in en-US', async () => {
    const { i18n } = await import('@/i18n');
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: { defaultDiscipline: 'all' },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.fetchInstitutionSession.mockResolvedValueOnce({
      success: true,
      session: {
        schoolId: 'default',
        authEpoch: 1,
        sessionReady: false,
        activeContextOpen: false,
        persistence: 'shared',
        availableEngines: [],
        legacyProfileDetected: true,
      },
    });

    await i18n.changeLanguage('en-US');
    try {
      const { container } = render(<LiteraturePluginConfigSection />);
      await waitFor(() => {
        expect(screen.getByText('School')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));

      // P2-7: Clear button enabled when legacyProfileDetected=true even if sessionReady=false
      const clearBtn = screen.getByTestId('literature-clear-login-btn');
      expect(clearBtn).toBeEnabled();

      // P2-2: Secret placeholder localized in en-US (no Chinese leak)
      fireEvent.click(screen.getByTestId('literature-key-edit-elsevierApiKey'));
      const input = screen.getByTestId('literature-key-input-elsevierApiKey') as HTMLInputElement;
      expect(input.placeholder).not.toMatch(/[\u4e00-\u9fff]/);
      expect(container.textContent ?? '').not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      await i18n.changeLanguage('zh-CN');
    }
  });

  it('B3 & N3: translates host-rewrite EZProxy pattern so {host_dashed} never appears in inputs, serializes valid backend format, and mirrors 503 error near 2B login controls', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '北京大学',
          ezproxyMode: 'host_rewrite',
          ezproxyHostPattern: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.openInstitutionLogin.mockResolvedValueOnce({
      success: false,
      status: 503,
      code: 'BROWSER_KERNEL_UNAVAILABLE',
      error: 'No browser found',
    });

    const { container } = render(<LiteraturePluginConfigSection />);
    await waitFor(() => {
      expect(screen.getByText('北京大学')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /高级/ }));

    // B3: Visible host-pattern input MUST NOT contain {host_dashed} or {path_and_query}
    const patternInput = screen.getByTestId(
      'literature-ezproxy-host-pattern-input',
    ) as HTMLInputElement;
    expect(patternInput.value).toBe('*.ezproxy.lib.pku.edu.cn');

    // Scan ALL inputs and textareas (value & placeholder) for forbidden terms
    const fields = container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input, textarea',
    );
    for (const el of fields) {
      for (const term of FORBIDDEN_TERMS) {
        expect(el.value).not.toContain(term);
        expect(el.placeholder).not.toContain(term);
      }
    }

    // Editing human-readable domain serializes back to backend template on blur
    fireEvent.change(patternInput, { target: { value: '*.ezproxy.tsinghua.edu.cn' } });
    fireEvent.blur(patternInput);
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            ezproxyHostPattern: 'https://{host_dashed}.ezproxy.tsinghua.edu.cn{path_and_query}',
          }),
        }),
      );
    });

    // N3: Clicking 2B open-login 503 surfaces error right inside 2B section
    fireEvent.click(screen.getByTestId('literature-open-login-window-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('literature-config-login-error-2b')).toHaveTextContent(
        '未检测到可用浏览器内核',
      );
    });
  });

  it('P2-16, P2-19, P2-20: rejects invalid host pattern without wiping saved value, normalizes pasted raw template, tests resolve-access probe normalization & EZProxy-only plan, and never falls back to scholar.google.com', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '北京大学',
          ezproxyMode: 'host_rewrite',
          ezproxyHostPattern: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.resolveInstitutionAccess.mockResolvedValue({
      success: true,
      adapter: {
        engine: 'playwright_visible_institution',
        platformId: 'nature',
        platformName: 'Nature',
        publisherId: 'springer_nature',
        rateLimitBucket: 'springer_nature',
        logicalHost: 'www.nature.com',
        networkHost: 'www.nature.com',
        isProxied: false,
        capabilities: {
          platformId: 'nature',
          discover: true,
          read: true,
          download: true,
          automatedDownload: true,
          bulkDownload: true,
        },
        planSteps: ['playwright_visible_institution'],
      },
      candidates: [
        {
          channel: 'ezproxy_host_rewrite',
          url: 'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41586-020-2649-2',
          requiresVisibleBrowser: true,
          requiresHumanClick: false,
          description: '通过本校域名重写式 EZProxy 通道访问',
        },
      ],
    });

    render(<LiteraturePluginConfigSection />);
    await waitFor(() => {
      expect(screen.getByText('北京大学')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /高级/ }));

    const patternInput = screen.getByTestId(
      'literature-ezproxy-host-pattern-input',
    ) as HTMLInputElement;

    // P2-16a: invalid non-empty input ("https://{host_dashed}" without dot) must NOT wipe saved value
    mocks.saveLiteratureConfig.mockClear();
    fireEvent.change(patternInput, { target: { value: 'https://{host_dashed}' } });
    fireEvent.blur(patternInput);
    expect(mocks.saveLiteratureConfig).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
    expect(patternInput.value).toBe('*.ezproxy.lib.pku.edu.cn');

    // P2-16b: pasting raw backend template identical to saved value still normalizes display
    fireEvent.change(patternInput, {
      target: { value: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}' },
    });
    fireEvent.blur(patternInput);
    expect(patternInput.value).toBe('*.ezproxy.lib.pku.edu.cn');

    // P2-19: probe normalization (URL -> landingUrl, doi: / https://doi.org/ -> doi)
    const probeInput = screen.getByTestId('literature-resolve-probe-input');
    const resolveBtn = screen.getByTestId('literature-resolve-access-btn');

    mocks.resolveInstitutionAccess.mockClear();
    fireEvent.change(probeInput, { target: { value: 'https://www.nature.com/articles/s1' } });
    fireEvent.click(resolveBtn);
    await waitFor(() => {
      expect(mocks.resolveInstitutionAccess).toHaveBeenCalledWith({
        landingUrl: 'https://www.nature.com/articles/s1',
      });
    });

    mocks.resolveInstitutionAccess.mockClear();
    fireEvent.change(probeInput, { target: { value: 'https://doi.org/10.1038/s1' } });
    fireEvent.click(resolveBtn);
    await waitFor(() => {
      expect(mocks.resolveInstitutionAccess).toHaveBeenCalledWith({
        doi: '10.1038/s1',
      });
    });

    // P2-20: institution with only schoolName returns null (never scholar.google.com); hostPattern derives https://<host>
    expect(resolveInstitutionLoginUrl({ schoolName: '北京大学' })).toBeNull();
    expect(
      resolveInstitutionLoginUrl({
        ezproxyHostPattern: 'https://{host_dashed}.ezproxy.lib.pku.edu.cn{path_and_query}',
      }),
    ).toBe('https://ezproxy.lib.pku.edu.cn');
  });
});
