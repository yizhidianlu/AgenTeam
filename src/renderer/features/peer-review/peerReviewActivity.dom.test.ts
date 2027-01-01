import { expect, it } from 'vitest';
import { i18n } from '@/i18n';
import { attempt, reviewRun, seat } from './peerReviewTestData';
import { projectReviewActivity } from './usePeerReviewSidebarActivity';
import { formatPeerReviewAttemptError } from './peerReviewErrorMessage';

const active = attempt({ status: 'running' });
const seats = [
  seat('a', 'A', { r1: active, r2: undefined }),
  seat('b', 'B', { r1: attempt({ status: 'dispatched' }) }),
  seat('c', 'C', { r2: active }),
  seat('d', 'D', { r1: attempt({ status: 'failed' }), r2: attempt({ status: 'dispatched' }) }),
];

it('projects only the current round and unions simultaneous reviews', () => {
  const first = reviewRun({ phase: 'round1_running', seats });
  const second = reviewRun({ phase: 'round2_running', seats, teamId: undefined });
  const synthesis = reviewRun({ phase: 'synthesizing', seats, synthesis: active, teamId: 'other' });
  expect(projectReviewActivity([first]).employeeIds).toEqual(new Set(['a', 'b']));
  expect(projectReviewActivity([second])).toEqual({ employeeIds: new Set(['c', 'd']), teamIds: new Set() });
  expect(projectReviewActivity([synthesis, reviewRun({ phase: 'pending' })])).toEqual({
    employeeIds: new Set(), teamIds: new Set(['other', 'team-1']),
  });
  expect(projectReviewActivity([first, second, { ...synthesis, synthesizerEmployeeId: 'host' }])).toEqual({
    employeeIds: new Set(['a', 'b', 'c', 'd', 'host']), teamIds: new Set(['team-1', 'other']),
  });
});

it.each(['wait_for_user', 'decided', 'failed', 'cancelled'] as const)('clears activity on %s', phase => {
  expect(projectReviewActivity([reviewRun({ phase, seats, synthesis: active })])).toEqual({
    employeeIds: new Set(), teamIds: new Set(),
  });
});

it.each([
  ['inactivity_timeout','长时间无响应，已超时','Timed out after a long period of inactivity'],
  ['hard_timeout','执行时间过长，已超时','Execution time limit exceeded'],
  ['seat_draft_unreadable','未能读取席位评审稿件','Could not read the seat’s review draft'],
  ['seat_metadata_unpublished','席位会话初始化未完成','Seat session did not finish initializing'],
  ['PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED','未满足只读安全护栏，已中止','Stopped because the read-only safeguard was missing'],
  ['quota_exhausted','模型额度已耗尽','Model quota exhausted'],
  ['safety_filter','触发内容安全过滤','Blocked by the content safety filter'],
  ['host_restarted','应用重启，评审已中断','App restarted, interrupting the review'],
  ['cancelled','已取消','Cancelled'],
  ['management_port_missing','本地通信中断，派发未确认','Local connection interrupted, dispatch unconfirmed'],
  ['transport_outcome_unknown','本地通信中断，派发未确认','Local connection interrupted, dispatch unconfirmed'],
  ['inbox_deliver_http_502','本地通信中断，派发未确认','Local connection interrupted, dispatch unconfirmed'],
  ['seat_failed','该席位执行失败','This seat failed'],
  ['synthesis_failed','汇总执行失败','Synthesis failed'],
  ['unknown','该席位执行失败','This seat failed'],
  ['','该席位执行失败','This seat failed'],
  [null,'该席位执行失败','This seat failed'],
] as const)('uses safe translated text for %s', (errorCode, zh, en) => {
  const value = attempt({ errorCode, errorMessage: 'Error at /secret/01111111-1111-1111-1111-111111111111.ts:42' });
  const kind = errorCode === 'synthesis_failed' ? 'synthesis' : 'seat';
  expect(formatPeerReviewAttemptError(value, i18n.getFixedT('zh-CN', 'chat'), kind)).toBe(zh);
  expect(formatPeerReviewAttemptError(value, i18n.getFixedT('en-US', 'chat'), kind)).toBe(en);
});
