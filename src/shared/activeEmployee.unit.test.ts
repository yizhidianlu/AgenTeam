import { describe, expect, it } from 'vitest';
import { isFixedEmployeeRecord, uniqueActiveEmployee } from './activeEmployee';

describe('activeEmployee', () => {
  it('returns the unique employee matching activeSessionId', () => {
    const a = { id: 'e1', activeSessionId: 's1' };
    const b = { id: 'e2', activeSessionId: 's2' };
    const dup = { id: 'e3', activeSessionId: 's1' };
    expect(uniqueActiveEmployee([a, b], 's1')).toBe(a);
    expect(uniqueActiveEmployee([a, b], 's3')).toBeUndefined();
    expect(uniqueActiveEmployee([a, dup], 's1')).toBeUndefined();
  });

  describe('isFixedEmployeeRecord (#165 DEF-032)', () => {
    it('returns false for auto-promoted ordinary desktop sessions', () => {
      expect(isFixedEmployeeRecord(null)).toBe(false);
      expect(isFixedEmployeeRecord(undefined)).toBe(false);
      expect(
        isFixedEmployeeRecord({
          id: 'sess-s1',
          activeSessionId: 'sess-s1',
          archivedSessionIds: [],
        }),
      ).toBe(false);
    });

    it('returns false for auto-promoted desktop sessions across S1 -> S2 -> S3 continuation chains', () => {
      expect(
        isFixedEmployeeRecord({
          id: 'sess-s1',
          activeSessionId: 'sess-s2',
          archivedSessionIds: ['sess-s1'],
        }),
      ).toBe(false);

      expect(
        isFixedEmployeeRecord({
          id: 'sess-s1',
          activeSessionId: 'sess-s3',
          archivedSessionIds: ['sess-s1', 'sess-s2'],
        }),
      ).toBe(false);
    });

    it('ignores empty defaultTarget and disabled coordinatorGuardrails on auto-promoted sessions', () => {
      expect(
        isFixedEmployeeRecord({
          id: 'sess-s1',
          activeSessionId: 'sess-s1',
          archivedSessionIds: [],
          roleTitle: '   ',
          defaultTarget: {},
          permissionMode: '  ',
          coordinatorGuardrails: { forbidDirectCodeWrites: false, noWaitDispatch: false },
          workdirId: '',
        }),
      ).toBe(false);
    });

    it('returns true for emp-* fixed employees', () => {
      expect(
        isFixedEmployeeRecord({
          id: 'emp-1234abcd',
          activeSessionId: 'sess-1',
          archivedSessionIds: [],
        }),
      ).toBe(true);
    });

    it('returns true when any explicit desk/persona config field is present', () => {
      const base = {
        id: 'sess-s1',
        activeSessionId: 'sess-s1',
        archivedSessionIds: [] as string[],
      };

      expect(isFixedEmployeeRecord({ ...base, roleTitle: '前端助理' })).toBe(true);
      expect(isFixedEmployeeRecord({ ...base, tier: 'executor' })).toBe(true);
      expect(isFixedEmployeeRecord({ ...base, defaultTarget: { runtime: 'codex' } })).toBe(true);
      expect(isFixedEmployeeRecord({ ...base, permissionMode: 'full-auto' })).toBe(true);
      expect(
        isFixedEmployeeRecord({ ...base, coordinatorGuardrails: { forbidDirectCodeWrites: true } }),
      ).toBe(true);
      expect(
        isFixedEmployeeRecord({ ...base, coordinatorGuardrails: { noWaitDispatch: true } }),
      ).toBe(true);
      expect(isFixedEmployeeRecord({ ...base, workdirId: 'wd-main' })).toBe(true);
    });

    it('returns true for independent UUID fixed employees without emp- prefix', () => {
      expect(
        isFixedEmployeeRecord({
          id: 'd9c46683-1404-44ea-b4c4-79d14725f8df',
          activeSessionId: 'sess-current',
          archivedSessionIds: ['sess-prev'],
        }),
      ).toBe(true);
    });
  });
});
