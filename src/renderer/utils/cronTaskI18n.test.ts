import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { CronTask } from '@/types/cronTask';
import {
  formatCronCountdown, resolveCronDisplayTitle, formatCronScheduleForStatusBar,
  formatCronIntervalLabel,
  formatCronNextExecution,
  formatCronResumeBlockReason,
  formatCronScheduleDescription,
} from './cronTaskI18n';

function task(partial: Partial<CronTask>): CronTask {
  return {
    id: 'cron-1',
    workspacePath: '/tmp/workspace',
    sessionId: 'session-1',
    prompt: 'Run the report',
    intervalMinutes: 30,
    endConditions: { aiCanExit: false },
    runMode: 'single_session',
    status: 'running',
    executionCount: 0,
    createdAt: new Date().toISOString(),
    notifyEnabled: true,
    ...partial,
  };
}

describe('cronTaskI18n', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats recurring cron chrome in English', async () => {
    await i18n.changeLanguage('en-US');
    const t = i18n.getFixedT('en-US', 'task');

    expect(formatCronIntervalLabel(125, t)).toBe('2 hours 5 minutes');
    expect(formatCronScheduleDescription(task({ schedule: { kind: 'every', minutes: 120 } }), t, 'en-US')).toBe('Every 2 hours');
  });

  it('keeps Chinese fallback output available', async () => {
    await i18n.changeLanguage('zh-CN');
    const t = i18n.getFixedT('zh-CN', 'task');

    expect(formatCronIntervalLabel(125, t)).toBe('2 小时 5 分钟');
    expect(formatCronScheduleDescription(task({ schedule: { kind: 'every', minutes: 120 } }), t, 'zh-CN')).toBe('每 2 小时');
  });

  it('formats next execution and resume block reasons from task resources', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await i18n.changeLanguage('en-US');
    const t = i18n.getFixedT('en-US', 'task');

    expect(formatCronNextExecution('2026-01-01T02:05:00Z', 'running', t, 'en-US')).toBe('In 2 hours');
    expect(formatCronResumeBlockReason(task({
      status: 'stopped',
      executionCount: 5,
      endConditions: { aiCanExit: false, maxExecutions: 5 },
    }), t)).toBe('Maximum run count reached');
  });
});

const t = i18n.getFixedT('zh-CN', 'task');
it.each([[680478, '7天21小时后'], [86400,'1天后'], [3600,'下次 01:00:00'], [61,'下次 01:01'], [0,'等待触发']] as const)('formats %s seconds', (seconds, label) => {
  expect(formatCronCountdown(new Date(seconds * 1000).toISOString(), 0, t)).toBe(label);
});
it('removes paths, UUID, cron and boilerplate without leaving spaces', () => {
  expect(resolveCronDisplayTitle({prompt:'请严格按以下步骤执行：1. 对比 workspace/a 12345678-abcd-1234-1234-123456789abc 0 9 * * * 指定文档 。后文'})).toBe('对比 指定文档');
});
it('formats days in English', () => {
  const en = i18n.getFixedT('en-US', 'task');
  const countdown = (hours: number) => formatCronCountdown(new Date(hours * 3600000).toISOString(), 0, en);
  expect(countdown(24)).toBe('In 1 day');
  expect(countdown(25)).toBe('In 1 day 1 hour');
  expect(countdown(189)).toBe('In 7 days 21 hours');
});
it('omits seconds for a one-shot schedule', () => {
  expect(formatCronScheduleForStatusBar({kind:'at',at:'2035-01-08T17:00:00'}, 5, t, 'zh-CN')).toBe('2035年1月8日 17:00 单次');
});

it('keeps the first human line, truncates by character and falls back when empty', async () => {
  await i18n.changeLanguage('zh-CN');
  expect(resolveCronDisplayTitle({prompt:'系统指令：\n1. 汇总结果\n  2. 发布'})).toBe('汇总结果');
  expect(resolveCronDisplayTitle({prompt:'汇总结果'}, 2)).toBe('汇总…');
  expect(resolveCronDisplayTitle({prompt:'C:\\tmp\\file /tmp/foo */5 * * * *'})).toBe('未命名任务');
});
