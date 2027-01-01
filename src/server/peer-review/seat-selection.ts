import {
  buildPeerReviewSeatSpecs,
  resolveEffectiveEmployeeTarget,
  type SessionTargetSource,
} from '../../shared/employeeEffectiveTarget';
import {
  PEER_REVIEW_INVALID_SEAT_SELECTION,
  PEER_REVIEW_MIN_SEATS_REQUIRED,
  type CreatePeerReviewRunRequest,
  type PeerReviewSeatSpec,
} from '../../shared/types/peer-review';
import type { RuntimeType } from '../../shared/types/runtime';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { readEmployeesStoreStrict } from '../employees/employee-store';
import { getSessionMetadata } from '../SessionStore';
import { isLeaderEmployee } from '../../shared/leaderEmployee';
import { isEligibleAdvisoryProject, isModeratorSeat, resolveAdvisoryProjectAdaptationMode } from '../../shared/advisoryTeamPolicy';
import { loadConfig, loadProjects, type ProjectSlim } from '../utils/admin-config';
import { resolveEffectivePeerReviewPolicy } from './orchestrator';

export type PeerReviewSeatValidationErrorCode =
  | 'PEER_REVIEW_TEAM_NOT_FOUND'
  | 'PEER_REVIEW_TEAM_NOT_ADAPTED'
  | 'PEER_REVIEW_NON_ADVISORY_TEAM'
  | typeof PEER_REVIEW_MIN_SEATS_REQUIRED
  | typeof PEER_REVIEW_INVALID_SEAT_SELECTION;

export class PeerReviewStartValidationError extends Error {
  readonly code: PeerReviewSeatValidationErrorCode;
  readonly status = 400;

  constructor(code: PeerReviewSeatValidationErrorCode, message: string) {
    super(message);
    this.name = 'PeerReviewStartValidationError';
    this.code = code;
  }
}

export interface ResolvePeerReviewStartDeps {
  homeDir?: string;
  loadProjectsImpl?: typeof loadProjects;
  loadConfigImpl?: typeof loadConfig;
  getSessionMetadataImpl?: typeof getSessionMetadata;
}

interface TeamContextInfo {
  identitySet: Set<string>;
  teamDefaultRuntime: RuntimeType | null;
  teamDefaultProviderId: string | null;
  teamDefaultModel: string | null;
}

function isActiveEmployee(emp: { status?: string }): boolean {
  return !emp.status || emp.status === 'active';
}

export function requireAdvisoryProject(
  teamId: string | null | undefined,
  workspace: string | undefined,
  readProjects = loadProjects,
): ProjectSlim {
  const invalid = new PeerReviewStartValidationError(
    'PEER_REVIEW_NON_ADVISORY_TEAM',
    '请选择有效的顾问团队',
  );
  if (typeof teamId !== 'string' || !teamId.trim() || typeof workspace !== 'string' || !workspace.trim()) {
    throw invalid;
  }
  let projects: ProjectSlim[];
  try {
    projects = readProjects();
  } catch {
    throw invalid;
  }
  if (!Array.isArray(projects)) throw invalid;
  const byId = projects.filter(p => p?.id === teamId || p?.agentId === teamId);
  const byPath = projects.filter(p => typeof p?.path === 'string' && workspacePathsEqual(p.path, workspace));
  if (byId.length !== 1 || byPath.length !== 1 || byId[0] !== byPath[0] || !isEligibleAdvisoryProject(byId[0])) {
    throw invalid;
  }
  return byId[0];
}

function resolveTeamContext(
  teamId: string,
  matchedProject: ProjectSlim,
  loadConfigImpl: typeof loadConfig,
): TeamContextInfo {
  const identitySet = new Set<string>([teamId]);
  let teamDefaultRuntime: RuntimeType | null = null;
  let teamDefaultProviderId: string | null = null;
  let teamDefaultModel: string | null = null;

  const config = loadConfigImpl();
  const agents = Array.isArray(config?.agents) ? config.agents : [];
  const agentsById = new Map(agents.map((a) => [a.id, a]));

  const matchedAgent =
    agentsById.get(teamId) ??
    (matchedProject.agentId ? agentsById.get(matchedProject.agentId) : undefined) ??
    agentsById.get(matchedProject.id);

  identitySet.add(matchedProject.id);
  if (matchedProject.agentId) identitySet.add(matchedProject.agentId);
  if (matchedAgent) {
    identitySet.add(matchedAgent.id);
    if (matchedAgent.runtime) {
      teamDefaultRuntime = matchedAgent.runtime as RuntimeType;
    }
    teamDefaultProviderId = matchedAgent.providerId ?? matchedProject.providerId ?? null;
    teamDefaultModel = matchedAgent.model ?? matchedProject.model ?? null;
  } else {
    teamDefaultProviderId = matchedProject.providerId ?? null;
    teamDefaultModel = matchedProject.model ?? null;
  }

  return {
    identitySet,
    teamDefaultRuntime,
    teamDefaultProviderId,
    teamDefaultModel,
  };
}

/**
 * Validates and normalizes `POST /api/peer-review/start` request:
 * - Backward-compatible when `selectedSeatEmployeeIds === undefined` and non-empty `seats` are provided.
 * - When `selectedSeatEmployeeIds !== undefined`, strictly verifies team membership & active status,
 *   deduplicates preserving order, fills missing `PeerReviewSeatSpec` from live session / default target,
 *   and rejects `< 2` effective seats with `PEER_REVIEW_MIN_SEATS_REQUIRED` BEFORE Rust run creation.
 */
export function resolveValidatedPeerReviewStartRequest(
  request: CreatePeerReviewRunRequest,
  advisoryTeamWorkspacePath: string | undefined,
  deps: ResolvePeerReviewStartDeps = {},
): CreatePeerReviewRunRequest {
  const project = requireAdvisoryProject(request.teamId, advisoryTeamWorkspacePath, deps.loadProjectsImpl);
  const teamId = request.teamId!;
  const normalizedPolicy = resolveEffectivePeerReviewPolicy(request.policy);
  const loadConfigFn = deps.loadConfigImpl ?? loadConfig;
  const getSessionMetaFn = deps.getSessionMetadataImpl ?? getSessionMetadata;

  if (request.selectedSeatEmployeeIds === undefined) {
    if (Array.isArray(request.seats) && request.seats.length > 0) {
      return {
        ...request,
        policy: normalizedPolicy,
      };
    }

    const { employees } = readEmployeesStoreStrict({ homeDir: deps.homeDir });
    const teamCtx = resolveTeamContext(teamId, project, loadConfigFn);
    const teamEmployees = employees.filter(
      (emp) => isActiveEmployee(emp as { status?: string }) && teamCtx.identitySet.has(emp.teamAgentId),
    );
    const activeSessionsById = new Map<string, SessionTargetSource>();
    for (const emp of teamEmployees) {
      if (!emp.activeSessionId) continue;
      const meta = getSessionMetaFn(emp.activeSessionId);
      if (meta) activeSessionsById.set(emp.activeSessionId, meta);
    }
    const snapshot = buildPeerReviewSeatSpecs({
      employees: teamEmployees,
      activeSessionsById,
      teamDefaultRuntime: teamCtx.teamDefaultRuntime,
      teamDefaultProviderId: teamCtx.teamDefaultProviderId,
      teamDefaultModel: teamCtx.teamDefaultModel,
    });
    if (snapshot.seats.length < 2) {
      throw new PeerReviewStartValidationError(
        PEER_REVIEW_MIN_SEATS_REQUIRED,
        '至少选择 2 个参评席位',
      );
    }
    return {
      ...request,
      policy: normalizedPolicy,
      seats: snapshot.seats,
    };
  }

  if (!Array.isArray(request.selectedSeatEmployeeIds)) {
    throw new PeerReviewStartValidationError(
      PEER_REVIEW_INVALID_SEAT_SELECTION,
      'selectedSeatEmployeeIds must be an array of non-empty employee IDs.',
    );
  }

  const dedupedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const rawId of request.selectedSeatEmployeeIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      throw new PeerReviewStartValidationError(
        PEER_REVIEW_INVALID_SEAT_SELECTION,
        'selectedSeatEmployeeIds contains an empty or non-string employee ID.',
      );
    }
    const id = rawId.trim();
    if (!seenIds.has(id)) {
      seenIds.add(id);
      dedupedIds.push(id);
    }
  }

  const { employees } = readEmployeesStoreStrict({ homeDir: deps.homeDir });
  const byId = new Map(employees.map((emp) => [emp.id, emp]));
  const teamCtx = resolveTeamContext(teamId, project, loadConfigFn);

  const matchedEmployees = [];
  for (const id of dedupedIds) {
    const emp = byId.get(id);
    if (!emp || !isActiveEmployee(emp as { status?: string }) || !teamCtx.identitySet.has(emp.teamAgentId)) {
      throw new PeerReviewStartValidationError(
        PEER_REVIEW_INVALID_SEAT_SELECTION,
        `Employee "${id}" is not an active member of team "${teamId}".`,
      );
    }
    matchedEmployees.push(emp);
  }

  if (dedupedIds.length < 2) {
    throw new PeerReviewStartValidationError(
      PEER_REVIEW_MIN_SEATS_REQUIRED,
      '至少选择 2 个参评席位',
    );
  }

  const providedSeatsByEmpId = new Map<string, PeerReviewSeatSpec>();
  if (Array.isArray(request.seats)) {
    for (const seat of request.seats) {
      if (seat?.employeeId) {
        providedSeatsByEmpId.set(seat.employeeId, seat);
      }
    }
  }

  const activeSessionsById = new Map<string, SessionTargetSource>();
  for (const emp of matchedEmployees) {
    if (!emp.activeSessionId) continue;
    const meta = getSessionMetaFn(emp.activeSessionId);
    if (meta) activeSessionsById.set(emp.activeSessionId, meta);
  }

  const generated = buildPeerReviewSeatSpecs({
    employees: matchedEmployees,
    activeSessionsById,
    teamDefaultRuntime: teamCtx.teamDefaultRuntime,
    teamDefaultProviderId: teamCtx.teamDefaultProviderId,
    teamDefaultModel: teamCtx.teamDefaultModel,
    selectedSeatEmployeeIds: dedupedIds,
  });
  const generatedByEmpId = new Map(generated.seats.map((seat) => [seat.employeeId, seat]));

  const effectiveSeats: PeerReviewSeatSpec[] = [];
  for (const id of dedupedIds) {
    const provided = providedSeatsByEmpId.get(id);
    if (provided) {
      effectiveSeats.push({ ...provided, votingEnabled: true });
      continue;
    }
    const fallback = generatedByEmpId.get(id);
    if (fallback) {
      effectiveSeats.push(fallback);
    }
  }

  if (effectiveSeats.length < 2) {
    throw new PeerReviewStartValidationError(
      PEER_REVIEW_MIN_SEATS_REQUIRED,
      '至少选择 2 个参评席位',
    );
  }

  return {
    ...request,
    policy: normalizedPolicy,
    seats: effectiveSeats,
    selectedSeatEmployeeIds: dedupedIds,
  };
}

export function resolveDelegatedPeerReviewTarget(teamId: string, deps: ResolvePeerReviewStartDeps = {}) {
  const projects = (deps.loadProjectsImpl ?? loadProjects)();
  const matches = projects.filter(p => p.id === teamId || p.agentId === teamId);
  if (matches.length !== 1 || !matches[0].path) {
    throw new PeerReviewStartValidationError('PEER_REVIEW_TEAM_NOT_FOUND', '无法唯一定位顾问团队，请保留纯文字委派。');
  }
  const project = matches[0];
  const adaptationMode = resolveAdvisoryProjectAdaptationMode(project);
  if (!adaptationMode) {
    throw new PeerReviewStartValidationError('PEER_REVIEW_TEAM_NOT_ADAPTED', '团队未启用只读评审，请保留纯文字委派。');
  }
  const canonicalTeamId = project.agentId || project.id;
  requireAdvisoryProject(canonicalTeamId, project.path, () => projects);
  const team = resolveTeamContext(canonicalTeamId, project, deps.loadConfigImpl ?? loadConfig);
  const staff = readEmployeesStoreStrict({ homeDir: deps.homeDir }).employees
    .filter(emp => isActiveEmployee(emp as { status?: string }) && team.identitySet.has(emp.teamAgentId))
    .map(emp => ({ ...emp, isCoordinator: isLeaderEmployee(emp) || isModeratorSeat(emp) }));
  const activeSessionsById = new Map<string, SessionTargetSource>();
  for (const emp of staff) {
    if (!emp.activeSessionId) continue;
    const meta = (deps.getSessionMetadataImpl ?? getSessionMetadata)(emp.activeSessionId);
    if (meta) activeSessionsById.set(emp.activeSessionId, meta);
  }
  const input = { ...team, employees: staff, activeSessionsById };
  const { seats } = buildPeerReviewSeatSpecs(input);
  if (new Set(seats.map(s => s.employeeId)).size < 2) {
    throw new PeerReviewStartValidationError(PEER_REVIEW_MIN_SEATS_REQUIRED, '有效参审席位不足 2 席，请保留纯文字委派。');
  }
  const chair = staff.find(isLeaderEmployee) ?? staff.find(isModeratorSeat);
  const target = chair ? buildPeerReviewSeatSpecs({ ...input, selectedSeatEmployeeIds: [chair.id] }).seats[0] : seats[0];
  const chairTarget = chair && resolveEffectiveEmployeeTarget(chair,
    activeSessionsById.get(chair.activeSessionId ?? ''), team.teamDefaultRuntime);
  const synthesizerSeat = { ...target, reasoningEffort: chairTarget?.reasoningEffort, seatId: 'synthesizer-' + canonicalTeamId,
    displayName: chair?.name ?? '评审总装', votingEnabled: false };
  return { project, canonicalTeamId, advisoryTeamWorkspacePath: project.path, adaptationMode,
    seats, synthesizerSeat, policy: resolveEffectivePeerReviewPolicy() };
}
