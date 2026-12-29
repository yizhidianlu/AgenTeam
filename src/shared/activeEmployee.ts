import {
  normalizeCoordinatorGuardrails,
  type CoordinatorGuardrails,
  type EmployeeTier,
} from './types/employee';

/** A session can be displayed without granting either claimant authority. */
export function uniqueActiveEmployee<T extends { activeSessionId: string }>(
  employees: readonly T[], sessionId: string,
): T | undefined {
  let found: T | undefined;
  for (const employee of employees) {
    if (employee.activeSessionId !== sessionId) continue;
    if (found) return undefined;
    found = employee;
  }
  return found;
}

export interface FixedEmployeeCandidate {
  id: string;
  activeSessionId: string;
  archivedSessionIds?: readonly string[];
  roleTitle?: string | null;
  tier?: EmployeeTier | string | null;
  defaultTarget?: object | null;
  coordinatorGuardrails?: CoordinatorGuardrails | null;
  permissionMode?: string | null;
  workdirId?: string | null;
}

/**
 * Distinguishes an explicit fixed employee desk from an auto-promoted ordinary
 * desktop session (including its S1 -> S2 -> S3 continuation rebind chain).
 */
export function isFixedEmployeeRecord(
  emp: FixedEmployeeCandidate | null | undefined,
): boolean {
  if (!emp) return false;
  const id = emp.id.trim();
  if (!id) return false;
  if (id.startsWith('emp-')) return true;

  if (emp.roleTitle?.trim()) return true;
  if (typeof emp.tier === 'string' && emp.tier.trim().length > 0) return true;
  if (
    emp.defaultTarget != null
    && typeof emp.defaultTarget === 'object'
    && Object.values(emp.defaultTarget).some(
      (value) => typeof value === 'string' && value.trim().length > 0,
    )
  ) {
    return true;
  }
  if (emp.permissionMode?.trim()) return true;
  if (normalizeCoordinatorGuardrails(emp.coordinatorGuardrails) !== undefined) return true;
  if (emp.workdirId?.trim()) return true;

  const activeId = emp.activeSessionId.trim();
  if (
    id !== activeId
    && !(emp.archivedSessionIds ?? []).some((archivedId) => archivedId.trim() === id)
  ) {
    return true;
  }
  return false;
}
