import { getSessions } from '@/api/sessionClient';
import { resolveEffectiveEmployeeTarget } from '../../../shared/employeeEffectiveTarget';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TeamSelector, TeamSearch, EmptyTeams } from './ReviewTeams';
import { type Project } from '../../../shared/config-types';
import { ADVISORY_TEAM_TEMPLATE_ID } from '../../../shared/advisoryTeamPolicy';
import {
  SYSTEM_CODEX_PROVIDER_ID,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { CC_MODELS } from '../../../shared/types/runtime';
import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import { LockIcon, WarningIcon, CloseIcon, UserIcon, PlusIcon, ChevronRightIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { isProviderAvailable } from '@/config/configService';
import {
  resolveAdvisoryTeamCandidates,
  usableReviewIds,
  otherReviewTeams,
  usableSeat,
  selectedReviewIds,
} from './peerReviewConfig';
import { saveReviewSeats, type SeatEditState } from './saveReviewSeats';
import { formatReasoningEffortLabel } from '@/components/chat-input/ChatModelPickerPopover';
import { reasoningEffortChoices } from '../../../shared/reasoningEffort';
import { ReviewSelect } from './ReviewSelect';
import { suggestUniqueProjectDisplayName } from '../../../shared/projectDisplayName';
import { useConfig } from '@/hooks/useConfig';
import {
  createDraftMembersFromTemplate,
  createExtraDraftMember,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type TemplateMemberDraft,
} from '@/features/team-templates/builtinTemplates';
import { findAvailablePath, resolveDefaultParentDir } from '@/features/team-templates/teamFolderPath';
import { MemberModelPicker } from '@/features/team-templates/TemplateConfigView';
import { provisionTeamFromTemplate } from '@/features/team-templates/templateProvisioner';
import { useTemplateModelCatalogs } from '@/features/team-templates/useTemplateModelCatalogs';

import { peerReviewErrorMessage } from './peerReviewClient';
import { estimatePeerReviewCalls, type AdvisoryTeamCandidate } from './peerReviewConfig';

export interface PeerReviewSetupCardProps {
  employees?: readonly AdvisoryTeamCandidate['employees'][number][];
  onConfigure?: (id: string) => void;
  team?: AdvisoryTeamCandidate;
  configure: boolean;
  onTeam: (id: string) => void;
  candidates: readonly AdvisoryTeamCandidate[];
  initialRoundMode: PeerReviewRoundMode;
  onLinked: (teamId: string, roundMode: PeerReviewRoundMode, ids?: string[]) => boolean;
  onPickerOpen?: (open: boolean) => void;
  onClose: () => void;
}

export function PeerReviewSetupCard(props: PeerReviewSetupCardProps) {
  const { projects, config } = useConfig();
  // undefined is the main view, null is search without an implicit selection.
  const [picked, pick] = useState<Project | null>();
  const [creating, setCreating] = useState(false);
  const others = otherReviewTeams(projects);
  const preview = useMemo(
    () =>
      picked
        ? resolveAdvisoryTeamCandidates({
            projects: [{ ...picked, peerReviewReadOnlyAdapted: true }],
            agents: config?.agents ?? [],
            employees: props.employees ?? [],
          })[0]
        : undefined,
    [picked, config?.agents, props.employees],
  );
  const team = picked === undefined ? props.team : preview;
  return (
    <SetupForm
      key={creating ? 'create' : (team?.teamId ?? 'empty')}
      {...props}
      team={team}
      others={others}
      picked={picked}
      pick={pick}
      creating={creating}
      changeMode={(next) => {
        pick(undefined);
        setCreating(next);
      }}
    />
  );
}

function SetupForm(
  props: PeerReviewSetupCardProps & {
    others: Project[];
    picked?: Project | null;
    pick: (project?: Project | null) => void;
    creating: boolean;
    changeMode: (next: boolean) => void;
  },
) {
  const {
    others: otherTeams,
    picked,
    pick,
    creating,
    changeMode,
    onConfigure,
    team,
    configure,
    initialRoundMode,
    onLinked,
    onPickerOpen,
    onClose,
  } = props;
  const { t, i18n } = useTranslation('chat');
  const {
    projects,
    patchProject,
    apiKeys = {},
    providerVerifyStatus = {},
    addProject,
    removeProject,
    refreshConfig,
  } = useConfig();

  const [roundMode, setRoundMode] = useState<PeerReviewRoundMode>(initialRoundMode);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    dialog.current
      ?.querySelector<HTMLButtonElement>('header button[aria-checked=true],header .pr-close')
      ?.focus({ preventScroll: true });
  }, []);
  const [saving, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [partial, setPartial] = useState(false);
  const adapting = picked !== undefined && !partial;
  const adapt = otherTeams.length && !partial ? () => pick(null) : undefined;
  const [pending, setPending] = useState<{ id: string; ids?: string[] }>();
  const busy = saving || !!pending;
  const link = (id: string, ids?: string[]) => {
    if (onLinked(id, roundMode, ids)) return;
    if (adapting) {
      setPartial(true);
      return;
    }
    if (configure || creating) setPending({ id, ids });
    setError(t('peerReview.setup.storage'));
  };
  const catalogs = useTemplateModelCatalogs(configure || creating);
  const availableProviders = useMemo(
    () =>
      catalogs.visibleProviders.filter(
        (provider) =>
          isProviderAvailable(provider, apiKeys, providerVerifyStatus) && provider.models.length > 0,
      ),
    [apiKeys, catalogs.visibleProviders, providerVerifyStatus],
  );

  const template = useMemo(() => getBuiltinTeamTemplate(ADVISORY_TEAM_TEMPLATE_ID), []);
  const locale = resolvePromptLocale(i18n.language);

  const [draftMembers, setDraftMembers] = useState<TemplateMemberDraft[]>(() => {
    const base = createDraftMembersFromTemplate(template, catalogs.defaultModelSelection, locale);
    const vendors = ['GPT', 'Gemini', 'Claude'];
    const seats = [...base];
    while (seats.length < 4) {
      seats.push(createExtraDraftMember(template, seats, catalogs.defaultModelSelection, locale));
    }
    return seats.map((member, index) => {
      if (!index) return member;
      const vendor = vendors[index - 1];
      const pattern = [/gpt/i, /gemini/i, /claude/i][index - 1];
      const provider = availableProviders.find((p) => p.models.some((m) => pattern.test(m.model)));
      const model = provider?.models.find((m) => pattern.test(m.model))?.model;
      const cli = [
        {
          runtime: 'codex',
          providerId: SYSTEM_CODEX_PROVIDER_ID,
          model: catalogs.codexCliCatalog?.models?.[0]?.value,
        },
        {
          runtime: 'antigravity',
          providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
          model: catalogs.antigravityCatalog?.models?.[0]?.value,
        },
        {
          runtime: 'claude-code',
          providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
          model: catalogs.runtimeDetections?.['claude-code']?.installed ? CC_MODELS[0]?.value : undefined,
        },
      ][index - 1];
      const target =
        provider && model
          ? {
              runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin',
              providerId: provider.id,
              model,
            }
          : cli.model
            ? { ...cli, model: cli.model }
            : {};
      return {
        ...member,
        ...target,
        name: t('peerReview.toggle.advisor', { vendor }),
      };
    });
  });
  const [selected, setSelected] = useState(() => new Set(draftMembers.slice(1, 3).map((m) => m.localId)));
  const votingDraftMembers = draftMembers.filter((m) => selected.has(m.localId));

  const handleCreate = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const parentDir = await resolveDefaultParentDir();
      const baseName = locale === 'zh-CN' ? '顾问团队' : 'Advisory-Team';
      const destPath = parentDir ? await findAvailablePath(parentDir, baseName) : baseName;
      const prompts = getTemplateModePrompts(template, 'general');
      const result = await provisionTeamFromTemplate({
        template,
        destPath,
        displayName: suggestUniqueProjectDisplayName(
          Array.isArray(projects) ? projects : [],
          locale === 'zh-CN' ? '顾问团队' : 'Advisory Team',
        ),
        teamMd: prompts.teamMd[locale],
        soulMd: prompts.soulMd[locale],
        memoryMd: prompts.memoryMd[locale],
        members: [draftMembers[0], ...votingDraftMembers].map((member) => ({
          ...member,
          permissionMode: 'plan',
        })),
        language: i18n.language,
        addProject,
        removeProject,
        refreshConfig,
      });
      link(
        result.teamAgentId,
        result.employees?.slice(1).map((e) => e.id),
      );
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };

  const [expanded, setExpanded] = useState(false);
  const [checked, setChecked] = useState(() => new Set(team ? selectedReviewIds(team) : []));
  const [leadSeat, setLeadSeat] = useState<SeatEditState | null>(() => {
    const mod = team?.moderatorEmployee;
    if (!mod) return null;
    return {
      employeeId: mod.id,
      dirty: false,
      draft: {
        localId: mod.id,
        roleKind: 'lead',
        avatarBadge: '',
        imDefaultReceiver: true,
        removable: false,
        name: mod.name,
        roleTitle: mod.roleTitle ?? '',
        runtime: mod.defaultTarget?.runtime ?? 'builtin',
        providerId: mod.defaultTarget?.providerId ?? '',
        model: mod.defaultTarget?.model ?? '',
        reasoningEffort: mod.defaultTarget?.reasoningEffort ?? 'default',
        permissionMode: 'plan',
        identityPrompt: '',
      },
    };
  });
  const [seats, setSeats] = useState<SeatEditState[]>(() =>
    (team?.employees ?? [])
      .filter(
        (e) =>
          (team?.snapshot.seats.some((s) => s.employeeId === e.id) ||
            team?.snapshot.excludedModeratorIds.includes(e.id)) &&
          e.id !== team?.moderatorEmployee?.id,
      )
      .map((e) => ({
        employeeId: e.id,
        dirty: false,
        draft: {
          localId: e.id,
          roleKind: 'member',
          avatarBadge: '',
          imDefaultReceiver: false,
          removable: false,
          name: e.name,
          roleTitle: e.roleTitle ?? '',
          runtime: e.defaultTarget?.runtime ?? 'builtin',
          providerId:
            e.defaultTarget?.providerId ??
            team?.snapshot.seats.find((s) => s.employeeId === e.id)?.providerId ??
            '',
          model:
            e.defaultTarget?.model ?? team?.snapshot.seats.find((s) => s.employeeId === e.id)?.modelId ?? '',
          reasoningEffort: e.defaultTarget?.reasoningEffort ?? 'medium',
          permissionMode: 'plan',
          identityPrompt: '',
        },
      })),
  );
  useEffect(() => {
    if (!team || creating) return;
    let current = true;
    void getSessions(team.workspacePath)
      .then((sessions) => {
        if (!current || !Array.isArray(sessions)) return;
        const mod = team.moderatorEmployee;
        if (mod) {
          const modTarget = resolveEffectiveEmployeeTarget(
            mod,
            sessions.find((s) => s.id === mod.activeSessionId),
          );
          if (modTarget) {
            setLeadSeat((prev) =>
              prev && !prev.dirty
                ? {
                    ...prev,
                    draft: {
                      ...prev.draft,
                      runtime: modTarget.runtime ?? prev.draft.runtime,
                      providerId: modTarget.providerId ?? '',
                      model: modTarget.model ?? '',
                      reasoningEffort: modTarget.reasoningEffort ?? 'default',
                    },
                  }
                : prev,
            );
          }
        }
        setSeats((prev) =>
          prev.map((seat) => {
            const emp = team.employees.find((e) => e.id === seat.employeeId);
            if (!emp || seat.dirty) return seat;
            const target = resolveEffectiveEmployeeTarget(
              emp,
              sessions.find((s) => s.id === emp.activeSessionId),
            );
            return target
              ? {
                  ...seat,
                  draft: {
                    ...seat.draft,
                    runtime: target.runtime ?? seat.draft.runtime,
                    providerId: target.providerId ?? seat.draft.providerId,
                    model: target.model ?? seat.draft.model,
                    reasoningEffort: target.reasoningEffort ?? 'medium',
                  },
                }
              : seat;
          }),
        );
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [team, creating]);
  const others = seats.filter((s) => team?.snapshot.excludedModeratorIds.includes(s.employeeId));
  const usable = team ? usableReviewIds(team) : [];

  const available = (m: TemplateMemberDraft) =>
    creating || usableSeat({ runtime: m.runtime, providerId: m.providerId, modelId: m.model });
  const usableCount = seats.filter((s) => usable.includes(s.employeeId) && available(s.draft)).length;
  const shortage = !configure && !creating && usableCount < 2;
  const active = seats.filter((s) => checked.has(s.employeeId) && available(s.draft));
  const count = creating ? selected.size : active.length;
  const rounds = roundMode === 'two_round' ? 2 : 1;
  const save = async () => {
    if (saving || count < 2 || shortage) return;
    setError(null);
    if (pending) return link(pending.id, pending.ids);
    if (creating) return handleCreate();
    if (!team) return;
    setBusy(true);
    try {
      if (adapting && picked) await patchProject(picked.id, { peerReviewReadOnlyAdapted: true });
      const ids = configure ? await saveReviewSeats(team, active, leadSeat) : active.map((s) => s.employeeId);
      link(team.teamId, ids);
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };
  const edit = (id: string, patch: Partial<TemplateMemberDraft>) => {
    if (creating) setDraftMembers((prev) => prev.map((m) => (m.localId === id ? { ...m, ...patch } : m)));
    else
      setSeats((prev) =>
        prev.map((s) => (s.employeeId === id ? { ...s, dirty: true, draft: { ...s.draft, ...patch } } : s)),
      );
  };
  const editLead = (patch: Partial<TemplateMemberDraft>) => {
    if (creating) {
      setDraftMembers((prev) => prev.map((m, idx) => (idx === 0 ? { ...m, ...patch } : m)));
    } else {
      setLeadSeat((prev) => (prev ? { ...prev, dirty: true, draft: { ...prev.draft, ...patch } } : prev));
    }
  };
  const effortLabel = (level: string) =>
    t('peerReview.setup.thinking') +
    ' ' +
    t('peerReview.setup.effort.' + level, { defaultValue: formatReasoningEffortLabel(level, t) });
  const renderPickers = (
    m: TemplateMemberDraft,
    onEdit: (patch: Partial<TemplateMemberDraft>) => void,
    ariaName = m.name,
    disabled = busy,
  ) => {
    const effort = m.reasoningEffort || 'default';
    const choices = reasoningEffortChoices(
      m.runtime,
      availableProviders.find((p) => p.id === m.providerId)?.apiProtocol,
      m.providerId,
      m.model,
    );
    return (
      <div className="pr-pickers">
        <MemberModelPicker
          member={m}
          onOpenChange={onPickerOpen}
          availableProviders={availableProviders}
          runtimeDetections={catalogs.runtimeDetections}
          antigravityCatalog={catalogs.antigravityCatalog}
          codexCliCatalog={catalogs.codexCliCatalog}
          disabled={disabled}
          onSelect={(sel) =>
            onEdit({
              runtime: sel.runtime,
              providerId: sel.providerId,
              model: sel.model,
              reasoningEffort: sel.defaultReasoningEffort ?? effort,
            })
          }
          onReasoningEffortChange={(reasoningEffort) => onEdit({ reasoningEffort })}
        />
        <ReviewSelect
          ariaLabel={ariaName + ' ' + t('peerReview.setup.thinking')}
          value={effort}
          disabled={disabled}
          options={Array.from(new Set(['default', ...(choices ?? []), effort])).map((value) => ({
            value,
            label: effortLabel(value),
          }))}
          onChange={(reasoningEffort) => onEdit({ reasoningEffort })}
        />
      </div>
    );
  };
  const renderLeadRow = () => {
    if (creating) {
      const lead = draftMembers[0];
      if (!lead) return null;
      const leadName = t('peerReview.setup.lead');
      return (
        <div className="sr sr-lead">
          <div className="pr-lead-label min-w-0">
            <UserIcon className="ic size-4 shrink-0" />
            <b className="truncate">{leadName}</b>
            <span className="pr-lead-tag">{t('peerReview.setup.leadBadge')}</span>
          </div>
          <span className="sp" />
          {renderPickers(lead, editLead, leadName)}
        </div>
      );
    }
    if (configure) {
      if (!team?.moderatorEmployee || !leadSeat) return null;
      const leadName = leadSeat.draft.name || t('peerReview.setup.lead');
      return (
        <div className="sr sr-lead">
          <div className="pr-lead-label min-w-0">
            <UserIcon className="ic size-4 shrink-0" />
            <b className="truncate">{leadName}</b>
            <span className="pr-lead-tag">{t('peerReview.setup.leadBadge')}</span>
          </div>
          <span className="sp" />
          {renderPickers(leadSeat.draft, editLead, leadName)}
        </div>
      );
    }
    const leadDraft = leadSeat?.draft;
    const leadName = leadDraft?.name || t('peerReview.setup.lead');
    const leadModel = leadDraft?.model?.trim();
    const leadEffort = leadDraft?.reasoningEffort || 'default';
    return (
      <div className="sr sr-lead">
        <div className="pr-lead-label min-w-0">
          <UserIcon className="ic size-4 shrink-0" />
          <b className="truncate">{leadName}</b>
          <span className="pr-lead-tag">{t('peerReview.setup.leadBadge')}</span>
        </div>
        <span className="sp" />
        <small className="truncate">
          {leadModel ? `${leadModel} · ${effortLabel(leadEffort)}` : t('peerReview.setup.leadHint')}
        </small>
      </div>
    );
  };
  const row = (m: TemplateMemberDraft) => {
    const id = m.localId;
    const unavailable = !available(m) && !configure;
    const enabled = !unavailable && (creating ? selected : checked).has(id);
    const effort = m.reasoningEffort || 'default';
    return (
      <div className="sr" key={id}>
        <label className="min-w-0">
          <input
            type="checkbox"
            aria-label={m.name}
            checked={enabled}
            disabled={busy || unavailable}
            onChange={() => {
              const next = new Set(creating ? selected : checked);
              if (enabled) next.delete(id);
              else next.add(id);
              (creating ? setSelected : setChecked)(next);
            }}
          />
          <ModelVendorIcon modelId={m.model} modelName={m.name} className="size-[17px] shrink-0" />
          <b className="truncate">{m.name}</b>
        </label>
        <span className="sp" />
        {unavailable ? (
          <small className="bad-tag">{t('peerReview.setup.bad')}</small>
        ) : !enabled && !configure ? (
          <small>{t('peerReview.setup.skip')}</small>
        ) : !configure && !creating ? (
          <small className="truncate">
            {m.model} · {effortLabel(effort)}
          </small>
        ) : (
          renderPickers(m, (patch) => edit(id, patch), m.name, busy || !enabled)
        )}
      </div>
    );
  };
  const title = t(configure ? 'peerReview.drawer.title' : 'peerReview.name');
  return (
    <section
      ref={dialog}
      role="dialog"
      aria-label={title}
      aria-modal={configure}
      data-testid={configure ? 'peer-review-config-drawer' : 'peer-review-setup-card'}
      className="pr-card overflow-y-auto"
    >
      <header className="hd">
        <b>{title}</b>

        {configure && <span className="pr-lead-tag">{team?.name}</span>}
        <span className="sp" />
        {!configure && (
          <div
            className="sg"
            role="radiogroup"
            aria-label={t('peerReview.setup.source')}
            data-r={creating ? 2 : 1}
          >
            {[false, true].map((next) => (
              <button
                type="button"
                role="radio"
                key={String(next)}
                aria-checked={creating === next}
                tabIndex={creating === next ? 0 : -1}
                disabled={busy || partial}
                onClick={() => changeMode(next)}
                onKeyDown={(e) => {
                  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                  e.preventDefault();
                  changeMode(!creating);
                }}
              >
                {t(next ? 'peerReview.setup.newTeam' : 'peerReview.setup.linkExisting')}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="tx-b pr-close"
          onClick={onClose}
          aria-label={t('peerReview.toggle.off')}
        >
          <CloseIcon className="size-4" />
        </button>
      </header>
      {!creating &&
        !configure &&
        (adapting ? (
          <TeamSearch
            projects={otherTeams}
            picked={picked ?? null}
            pick={pick}
            busy={busy}
            employees={props.employees}
          />
        ) : team ? (
          <TeamSelector {...props} team={team} disabled={busy || partial} adapt={adapt} />
        ) : (
          <EmptyTeams adapt={adapt} create={() => changeMode(true)} />
        ))}
      {adapting && !picked && (
        <footer className="ftr">
          <span>{t('peerReview.setup.choose')}</span>
          <button type="button" className="pr-submit" disabled>
            {t('peerReview.setup.enable')}
          </button>
        </footer>
      )}
      {(creating || team) && (
        <>
          <div className="sl">
            {renderLeadRow()}
            {creating
              ? draftMembers.slice(1).map(row)
              : seats.filter((s) => !others.includes(s)).map((s) => row(s.draft))}
            {!creating && others.length > 0 && (
              <>
                <button
                  type="button"
                  className="oth"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  <ChevronRightIcon className="ic size-3" />
                  <span className="truncate">
                    {t('peerReview.setup.other', {
                      names: others.map((s) => s.draft.name).join('、'),
                    })}
                  </span>
                </button>
                {expanded && others.map((s) => row(s.draft))}
              </>
            )}
          </div>
          {configure && (
            <ReviewSelect
              className="pr-add"
              triggerIcon={<PlusIcon className="size-3.5" />}
              value=""
              placeholder={t('peerReview.drawer.add')}
              disabled={busy || seats.some((s) => s.isNew)}
              options={['GPT', 'Gemini', 'Claude', 'DeepSeek'].map((value) => ({
                value,
                label: value,
              }))}
              onChange={(vendor) => {
                const draft = createExtraDraftMember(
                  template,
                  seats.map((s) => s.draft),
                  catalogs.defaultModelSelection,
                  i18n.language,
                );
                const preset = draftMembers.find((m) => m.name.includes(vendor));
                const provider = availableProviders.find((p) =>
                  p.models.some((m) => m.model.toLowerCase().includes(vendor.toLowerCase())),
                );
                const model = provider?.models.find((m) =>
                  m.model.toLowerCase().includes(vendor.toLowerCase()),
                );
                const target =
                  provider && model
                    ? {
                        providerId: provider.id,
                        model: model.model,
                        runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin',
                      }
                    : preset
                      ? {
                          runtime: preset.runtime,
                          providerId: preset.providerId,
                          model: preset.model,
                        }
                      : {};
                setSeats([
                  ...seats,
                  {
                    employeeId: draft.localId,
                    dirty: true,
                    isNew: true,
                    draft: {
                      ...draft,
                      ...target,
                      name: t('peerReview.toggle.advisor', { vendor }),
                    },
                  },
                ]);
                setChecked(new Set([...checked, draft.localId]));
              }}
            />
          )}
          {adapting && (
            <div className="pr-readonly-hint">
              <LockIcon className="size-3.5" />
              {t('peerReview.setup.hint')}
            </div>
          )}
          {partial && (
            <div className="pr-notice partial" role="alert">
              <WarningIcon className="size-4" />
              <span>{t('peerReview.setup.partial')}</span>
            </div>
          )}
          {shortage && !adapting && team && (
            <div className="pr-notice warn" role="status">
              <WarningIcon className="size-4" />
              <span>{t('peerReview.setup.shortage', { count: usableCount })}</span>
              <button type="button" className="pr-sec-btn" onClick={() => onConfigure?.(team.teamId)}>
                {t('peerReview.drawer.title')}
              </button>
            </div>
          )}
          <div className="rw">
            {t('peerReview.setup.rounds')}
            <div className="sg" role="radiogroup" aria-label={t('peerReview.setup.rounds')} data-r={rounds}>
              {(['one_round', 'two_round'] as const).map((r) => (
                <button
                  key={r}
                  role="radio"
                  type="button"
                  aria-checked={roundMode === r}
                  tabIndex={roundMode === r ? 0 : -1}
                  disabled={busy}
                  onClick={() => setRoundMode(r)}
                  onKeyDown={(e) => {
                    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                    e.preventDefault();
                    setRoundMode(r === 'one_round' ? 'two_round' : 'one_round');
                    e.currentTarget.parentElement
                      ?.querySelector<HTMLButtonElement>('[tabindex="-1"]')
                      ?.focus();
                  }}
                >
                  {t('peerReview.rounds.' + r)}
                </button>
              ))}
            </div>
          </div>
          <footer className="ftr">
            <span aria-live="polite" className={count < 2 ? 'warn-txt' : ''}>
              {count < 2
                ? t('peerReview.setup.minimum')
                : t(configure ? 'peerReview.drawer.builtin' : 'peerReview.setup.calls', {
                    total: estimatePeerReviewCalls(count, roundMode),
                    seats: count,
                    rounds,
                  })}
            </span>
            <button
              type="button"
              className="pr-submit rounded-[8px]"
              disabled={saving || count < 2 || shortage}
              onClick={() => void save()}
            >
              {t(
                partial || pending
                  ? 'peerReview.setup.retry'
                  : adapting
                    ? 'peerReview.setup.enable'
                    : configure
                      ? 'peerReview.drawer.save'
                      : creating
                        ? 'peerReview.setup.create'
                        : 'peerReview.setup.link',
              )}
            </button>
          </footer>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
