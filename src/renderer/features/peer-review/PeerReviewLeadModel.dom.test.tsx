import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { SessionMetadata } from '@/api/sessionClient';
import type { TemplateMemberDraft } from '../team-templates/builtinTemplates';
import { provisionTeamFromTemplate } from '../team-templates/templateProvisioner';

import { PeerReviewSetupCard } from './PeerReviewSetupCard';
import {
  buildSynthesizerSeat,
  resetPeerReviewPreferencesForTest,
  resolveAdvisoryTeamCandidates,
  updatePeerReviewPreferences,
} from './peerReviewConfig';
import { peerReviewRunStore } from './peerReviewRunStore';
import { reviewRun } from './peerReviewTestData';
import { usePeerReviewComposer } from './usePeerReviewComposer';

const {
  updateEmployeeMock,
  updateSessionMock,
  getSessionsMock,
  listEmployeesMock,
  createEmployeeMock,
} = vi.hoisted(() => ({
  updateEmployeeMock: vi.fn(),
  updateSessionMock: vi.fn(),
  getSessionsMock: vi.fn(),
  listEmployeesMock: vi.fn(),
  createEmployeeMock: vi.fn(),
}));

const mockProviders = [
  {
    id: 'openai-api',
    name: 'OpenAI',
    apiProtocol: 'openai',
    models: [
      { model: 'gpt-5.4', name: 'GPT-5.4' },
      { model: 'gpt-5-mini', name: 'GPT-5 mini' },
    ],
  },
  {
    id: 'anthropic-api',
    name: 'Anthropic',
    apiProtocol: 'anthropic',
    models: [{ model: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
  },
];

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [{ templateId:'advisory-team', id: 'team-1', path: '/team', name: 'Advisory', displayName: '顾问团队' }],
    config: { agents: [] },
    apiKeys: { 'openai-api': 'sk-test', 'anthropic-api': 'sk-ant' },
    providerVerifyStatus: {},
    addProject: vi.fn(),
    removeProject: vi.fn(),
    refreshConfig: vi.fn(),
  }),
}));

vi.mock('@/config/configService', () => ({
  isProviderAvailable: () => true,
}));

vi.mock('@/config/services/employeeService', () => ({
  subscribeEmployees: () => () => undefined,
  getEmployeesSnapshot: () => [],
  listEmployees: (...args: unknown[]) => listEmployeesMock(...args),
  updateEmployee: (...args: unknown[]) => updateEmployeeMock(...args),
  createEmployee: (...args: unknown[]) => createEmployeeMock(...args),
}));

vi.mock('@/api/sessionClient', () => ({
  getSessions: (...args: unknown[]) => getSessionsMock(...args),
  updateSession: (...args: unknown[]) => updateSessionMock(...args),
  deleteSession: vi.fn(),
}));

vi.mock('@/components/AgentSettings/TeamEmployeesTab', () => ({
  buildEmployeeSessionTargetPatch: (target: Record<string, unknown>) => ({
    runtime: target.runtime,
    providerId: target.providerId,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
  }),
}));

vi.mock('../team-templates/useTemplateModelCatalogs', () => ({
  useTemplateModelCatalogs: () => ({
    visibleProviders: mockProviders,
    defaultModelSelection: {
      runtime: 'builtin',
      providerId: 'openai-api',
      model: 'gpt-5-mini',
      reasoningEffort: 'medium',
    },
    runtimeDetections: {},
    antigravityCatalog: undefined,
    codexCliCatalog: undefined,
  }),
}));

vi.mock('../team-templates/TemplateConfigView', () => ({
  MemberModelPicker: ({
    member,
    onSelect,
  }: {
    member: TemplateMemberDraft;
    onSelect: (sel: {
      runtime: string;
      providerId: string;
      model: string;
      defaultReasoningEffort?: string;
    }) => void;
  }) => (
    <button
      type="button"
      data-testid={`model-picker-${member.localId}`}
      aria-label={`${member.name} 模型`}
      onClick={() =>
        onSelect({
          runtime: 'builtin',
          providerId: 'anthropic-api',
          model: 'claude-opus-4-6',
          defaultReasoningEffort: 'high',
        })
      }
    >
      {member.model || '未选择'}
    </button>
  ),
}));

vi.mock('../team-templates/templateProvisioner', () => ({
  provisionTeamFromTemplate: vi.fn(),
  buildEmployeeDefaultTarget: (member: TemplateMemberDraft) => ({
    runtime: member.runtime,
    providerId: member.providerId,
    model: member.model,
    ...(member.reasoningEffort && member.reasoningEffort !== 'default'
      ? { reasoningEffort: member.reasoningEffort }
      : {}),
  }),
  provisionEmployeeSession: vi.fn(),
}));

vi.mock('../team-templates/teamFolderPath', () => ({
  findAvailablePath: async () => '/new-advisory',
  resolveDefaultParentDir: async () => '/',
}));

function makeTeamEmployees(modTarget?: EmployeeRecord['defaultTarget']): EmployeeRecord[] {
  return [
    {
      id: 'lead-0',
      name: '顾问团队负责人',
      roleTitle: '团队负责人',
      teamAgentId: 'team-1',
      activeSessionId: 'sess-lead',
      coordinatorGuardrails: { forbidDirectCodeWrites: true },
      defaultTarget: modTarget,
      createdAt: '2026-12-28T00:00:00.000Z',
    } as EmployeeRecord,
    {
      id: 'adv-1',
      name: 'GPT 顾问',
      roleTitle: '评审席',
      teamAgentId: 'team-1',
      activeSessionId: 'sess-1',
      coordinatorGuardrails: { forbidDirectCodeWrites: true },
      defaultTarget: { runtime: 'builtin', providerId: 'openai-api', model: 'gpt-5.4', reasoningEffort: 'medium' },
      createdAt: '2026-12-28T00:00:00.000Z',
    } as EmployeeRecord,
    {
      id: 'adv-2',
      name: 'Claude 顾问',
      roleTitle: '评审席',
      teamAgentId: 'team-1',
      activeSessionId: 'sess-2',
      coordinatorGuardrails: { forbidDirectCodeWrites: true },
      defaultTarget: { runtime: 'builtin', providerId: 'anthropic-api', model: 'claude-opus-4-6', reasoningEffort: 'high' },
      createdAt: '2026-12-28T00:00:00.000Z',
    } as EmployeeRecord,
  ];
}

function makeCandidate(modTarget?: EmployeeRecord['defaultTarget']) {
  const employees = makeTeamEmployees(modTarget);
  const [candidate] = resolveAdvisoryTeamCandidates({
    projects: [{ templateId:'advisory-team', id: 'team-1', path: '/team', name: 'Advisory', displayName: '顾问团队' } as never],
    agents: [],
    employees,
  });
  return candidate;
}

describe('#142 advisory team lead independent model & reasoningEffort', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    resetPeerReviewPreferencesForTest();
    updateEmployeeMock.mockReset().mockImplementation(async (id, patch) => ({ id, ...patch }));
    updateSessionMock.mockReset().mockResolvedValue({});
    getSessionsMock.mockReset().mockResolvedValue([]);
    listEmployeesMock.mockReset().mockResolvedValue(makeTeamEmployees());
    vi.mocked(provisionTeamFromTemplate).mockReset().mockResolvedValue({
      teamAgentId: 'team-new',
      employees: [{ id: 'new-lead' }, { id: 'new-1' }, { id: 'new-2' }],
    } as never);
    vi.spyOn(peerReviewRunStore, 'follow').mockImplementation(() => undefined);
    vi.spyOn(peerReviewRunStore, 'loadSession').mockResolvedValue();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('create mode lets the user configure lead model & reasoningEffort and submits them in members[0]', async () => {
    const onLinked = vi.fn();
    render(
      <PeerReviewSetupCard
        configure={false}
        candidates={[]}
        onTeam={vi.fn()}
        initialRoundMode="two_round"
        onLinked={onLinked}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('radio',{name:'新建顾问团队'}));
    const card = screen.getByTestId('peer-review-setup-card');
    const leadRow = screen.getByText('顾问团队负责人').closest('.sr') as HTMLElement;
    expect(leadRow).toBeTruthy();
    // Lead row is mandatory and has no checkbox
    expect(within(leadRow).queryByRole('checkbox')).toBeNull();

    // Lead row exposes independent model picker & reasoning effort select
    const leadModelBtn = within(leadRow).getByRole('button', { name: /模型/ });
    fireEvent.click(leadModelBtn);

    const leadEffortBtn = within(leadRow).getByLabelText(/思考/);
    fireEvent.click(leadEffortBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: /低/ }));

    fireEvent.click(within(card).getByText('创建顾问团队并开启'));
    await waitFor(() => expect(provisionTeamFromTemplate).toHaveBeenCalledOnce());

    const submitted = vi.mocked(provisionTeamFromTemplate).mock.calls[0][0];
    expect(submitted.members[0]).toMatchObject({
      runtime: 'builtin',
      providerId: 'anthropic-api',
      model: 'claude-opus-4-6',
      reasoningEffort: 'low',
    });
    expect(onLinked).toHaveBeenCalledWith('team-new', 'two_round', ['new-1', 'new-2']);
  });

  it('configure mode shows the lead row with effective target, persists edits, and never includes lead in selectedSeatEmployeeIds', async () => {
    const candidate = makeCandidate({
      runtime: 'builtin',
      providerId: 'openai-api',
      model: 'gpt-5-mini',
      reasoningEffort: 'medium',
    });
    getSessionsMock.mockResolvedValue([
      {
        id: 'sess-lead',
        runtime: 'builtin',
        providerId: 'openai-api',
        model: 'gpt-5.4',
        reasoningEffort: 'medium',
      } as SessionMetadata,
    ]);

    const onLinked = vi.fn();
    render(
      <PeerReviewSetupCard
        team={candidate}
        configure={true}
        candidates={[candidate]}
        onTeam={vi.fn()}
        initialRoundMode="two_round"
        onLinked={onLinked}
        onClose={vi.fn()}
      />,
    );

    const drawer = screen.getByTestId('peer-review-config-drawer');
    const leadRow = within(drawer).getByText('顾问团队负责人').closest('.sr') as HTMLElement;
    expect(leadRow).toBeTruthy();
    expect(within(leadRow).queryByRole('checkbox')).toBeNull();

    // Hydrated effective model from active session
    await waitFor(() => {
      expect(within(leadRow).getByTestId('model-picker-lead-0')).toHaveTextContent('gpt-5.4');
    });

    // Change lead model and effort
    fireEvent.click(within(leadRow).getByTestId('model-picker-lead-0'));
    fireEvent.click(within(leadRow).getByLabelText(/思考/));
    fireEvent.click(screen.getByRole('menuitem', { name: /高/ }));

    fireEvent.click(within(drawer).getByText('保存'));

    await waitFor(() => expect(onLinked).toHaveBeenCalledOnce());
    // Lead target persisted to EmployeeRecord and activeSession
    expect(updateEmployeeMock).toHaveBeenCalledWith('lead-0', {
      defaultTarget: {
        runtime: 'builtin',
        providerId: 'anthropic-api',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
      },
    });
    expect(updateSessionMock).toHaveBeenCalledWith('sess-lead', {
      runtime: 'builtin',
      providerId: 'anthropic-api',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    });
    // CRITICAL INVARIANT: moderatorEmployee.id must NEVER appear in selectedSeatEmployeeIds
    const returnedSeatIds = onLinked.mock.calls[0][2] as string[];
    expect(returnedSeatIds).toEqual(['adv-1', 'adv-2']);
    expect(returnedSeatIds).not.toContain('lead-0');
  });

  it('link mode displays lead actual model & reasoningEffort and falls back only when unset', async () => {
    const configuredCandidate = makeCandidate({
      runtime: 'builtin',
      providerId: 'anthropic-api',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    });

    const { unmount } = render(
      <PeerReviewSetupCard
        team={configuredCandidate}
        configure={false}
        candidates={[configuredCandidate]}
        onTeam={vi.fn()}
        initialRoundMode="two_round"
        onLinked={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const leadRow = screen.getByText('顾问团队负责人').closest('.sr') as HTMLElement;
    expect(leadRow).toHaveTextContent('claude-opus-4-6');
    expect(leadRow).toHaveTextContent('思考 高');
    expect(leadRow).not.toHaveTextContent('沿用当前模型');
    unmount();

    const unsetCandidate = makeCandidate(undefined);
    render(
      <PeerReviewSetupCard
        team={unsetCandidate}
        configure={false}
        candidates={[unsetCandidate]}
        onTeam={vi.fn()}
        initialRoundMode="two_round"
        onLinked={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const fallbackLeadRow = screen.getByText('顾问团队负责人').closest('.sr') as HTMLElement;
    expect(fallbackLeadRow).toHaveTextContent('沿用当前模型');
  });

  it('buildSynthesizerSeat preserves lead independent runtime/provider/model/reasoningEffort without leaking caller fallback', () => {
    const candidate = makeCandidate({
      runtime: 'antigravity',
      model: 'gemini-3-pro',
      reasoningEffort: 'high',
    });

    const seat = buildSynthesizerSeat({
      candidate,
      fallbackRuntime: 'builtin',
      fallbackProviderId: 'openai-api',
      fallbackModelId: 'gpt-5-mini',
      fallbackName: '顾问团队负责人',
    });

    expect(seat).toMatchObject({
      seatId: 'lead-0',
      employeeId: 'lead-0',
      runtime: 'antigravity',
      providerId: null,
      modelId: 'gemini-3-pro',
      reasoningEffort: 'high',
      votingEnabled: false,
    });
  });

  it('resumeRun snapshots latest persisted lead model instead of stale linkedCandidate target', async () => {
    const initialEmployees = makeTeamEmployees({
      runtime: 'builtin',
      providerId: 'openai-api',
      model: 'gpt-5-mini',
      reasoningEffort: 'low',
    });
    const updatedEmployees = makeTeamEmployees({
      runtime: 'builtin',
      providerId: 'anthropic-api',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    });
    listEmployeesMock
      .mockResolvedValueOnce(initialEmployees)
      .mockResolvedValue(updatedEmployees);
    getSessionsMock.mockResolvedValue([
      {
        id: 'sess-lead',
        runtime: 'builtin',
        providerId: 'anthropic-api',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
      } as SessionMetadata,
    ]);

    const apiPost = vi.fn().mockResolvedValue({ run: reviewRun() });
    updatePeerReviewPreferences({ linkedTeamId: 'team-1' });

    const { result } = renderHook(() =>
      usePeerReviewComposer({
        sessionId: 'main-sess',
        workspacePath: '/work',
        messages: [],
        currentRuntime: 'builtin',
        currentProviderId: 'openai-api',
        currentModelId: 'gpt-5-mini',
        tabApi: { apiGet: vi.fn(), apiPost },
      }),
    );

    await waitFor(() => expect(result.current.linkedCandidate).toBeTruthy());

    await act(async () => {
      await result.current.resumeRun('run-1', 'continue_synthesis');
    });

    expect(apiPost).toHaveBeenCalledWith(
      '/api/peer-review/runs/run-1/resume',
      expect.objectContaining({
        synthesizerSeat: expect.objectContaining({
          employeeId: 'lead-0',
          runtime: 'builtin',
          providerId: 'anthropic-api',
          modelId: 'claude-opus-4-6',
          reasoningEffort: 'high',
          votingEnabled: false,
        }),
      }),
    );
  });
});
