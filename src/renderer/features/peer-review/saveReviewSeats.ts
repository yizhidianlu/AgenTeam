import { buildEmployeeDefaultTarget, provisionEmployeeSession } from '../team-templates/templateProvisioner';
import {
  ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
  resolveAdvisoryTeamReadOnlyPermissionMode,
} from '../../../shared/advisoryTeamPolicy';
import type { RuntimeType } from '../../../shared/types/runtime';
import { deleteSession, updateSession } from '@/api/sessionClient';
import { createEmployee, updateEmployee } from '@/config/services/employeeService';
import type { TemplateMemberDraft } from '@/features/team-templates/builtinTemplates';
import type { AdvisoryTeamCandidate } from './peerReviewConfig';

export interface SeatEditState {
  employeeId: string;
  draft: TemplateMemberDraft;
  dirty: boolean;
  isNew?: boolean;
}

// Keep existing employee soul/rule files intact; persist only explicit target edits.
// Moderator/lead edits are persisted to the moderator employee & active session,
// while the returned voting seat IDs strictly exclude `candidate.moderatorEmployee.id`.
export async function saveReviewSeats(
  candidate: AdvisoryTeamCandidate,
  seats: SeatEditState[],
  moderatorSeat?: SeatEditState | null,
) {
  const moderatorId = candidate.moderatorEmployee?.id;
  let ids = seats
    .filter((s) => s.employeeId !== moderatorId)
    .map((s) => s.employeeId);
  const dirtyById = new Map<string, SeatEditState>();
  for (const item of seats) {
    if (item.dirty && !item.isNew) dirtyById.set(item.employeeId, item);
  }
  if (moderatorSeat?.dirty && !moderatorSeat.isNew) {
    dirtyById.set(moderatorSeat.employeeId, moderatorSeat);
  }
  await Promise.all(
    Array.from(dirtyById.values()).map(async (item) => {
      const { runtime, providerId, model, reasoningEffort } = item.draft;
      const defaultTarget = { runtime, providerId, model, reasoningEffort };
      const persistedTarget = buildEmployeeDefaultTarget(item.draft) ?? null;
      await updateEmployee(item.employeeId, { defaultTarget: persistedTarget });
      const emp = candidate.employees.find((e) => e.id === item.employeeId);
      if (emp?.activeSessionId) {
        const { buildEmployeeSessionTargetPatch } = await import(
          '@/components/AgentSettings/TeamEmployeesTab'
        );
        await updateSession(emp.activeSessionId, buildEmployeeSessionTargetPatch(defaultTarget));
      }
    }),
  );
  const added = seats.find((item) => item.isNew);
  if (added) {
    const { name, runtime, providerId, model, reasoningEffort, roleTitle } = added.draft;
    const session = await provisionEmployeeSession({
      agentDir: candidate.workspacePath,
      name,
      runtime,
      providerId,
      model,
      reasoningEffort,
      permissionMode: 'plan',
      advisoryReadOnly: true,
    });
    try {
      const created = await createEmployee({
        name,
        roleTitle,
        teamAgentId: candidate.teamId,
        activeSessionId: session.id,
        defaultTarget: buildEmployeeDefaultTarget(added.draft),
        coordinatorGuardrails: ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
        permissionMode: resolveAdvisoryTeamReadOnlyPermissionMode(runtime as RuntimeType),
      });
      ids = ids.map((id) => (id === added.employeeId ? created.id : id));
    } catch (error) {
      await deleteSession(session.id);
      throw error;
    }
  }
  return ids;
}
