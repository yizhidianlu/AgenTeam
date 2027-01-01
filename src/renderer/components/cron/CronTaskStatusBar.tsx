import { useEffect, useId, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  SlidersIcon,
  StopIcon,
  TimerIcon,
  CloseIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

import CronTaskQuickPopover, { type QuickTask } from './CronTaskQuickPopover';
import type { CronSchedule } from '@/types/cronTask';
import { isSupportedLocale } from '@/../shared/i18n';
import {
  resolveCronDisplayTitle,
  formatCronCountdown,
  formatCronExecutionCount,
  formatCronScheduleForStatusBar,
} from '@/utils/cronTaskI18n';

type CronTaskStatusBarMode = 'draft' | 'running' | 'executing' | 'stopped';

interface CronTaskStatusBarProps {
  task?: QuickTask;
  onOpen?: (editing: boolean) => void;
  mode?: CronTaskStatusBarMode;
  intervalMinutes: number;
  schedule?: CronSchedule | null;
  executionCount?: number;
  maxExecutions?: number;
  nextExecutionAt?: string | null;
  executionNumber?: number;
  onSettings?: () => void;
  onCancel?: () => void;
  onStop?: () => void;
  onDismissStopped?: () => void;
}

export default function CronTaskStatusBar({
  task,
  onOpen,
  mode = 'draft',
  intervalMinutes,
  schedule,
  executionCount = 0,
  maxExecutions,
  nextExecutionAt,
  executionNumber,
  onSettings,
  onCancel,
  onStop,
  onDismissStopped,
}: CronTaskStatusBarProps) {
  const { t, i18n } = useTranslation('task');
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const draft = mode === 'draft';
  const stopped = mode === 'stopped';
  const executing = mode === 'executing';
  const target = mode === 'running' && nextExecutionAt ? Date.parse(nextExecutionAt) : NaN;
  const delay = target - now >= 86400000 ? 60000 : 1000;

  useEffect(() => {
    if (!Number.isFinite(target)) return;
    const timer = window.setInterval(() => setNow(Date.now()), delay);
    return () => window.clearInterval(timer);
  }, [target, delay]);

  useEffect(() => {
    if (!open) return;
    function outside(event: MouseEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  const title = draft ? t('cron.statusBar.draftTitle') : resolveCronDisplayTitle(task ?? {});
  const scheduleText =
    schedule?.kind === 'loop'
      ? t('cron.statusBar.legacyLoopSchedule')
      : formatCronScheduleForStatusBar(schedule, intervalMinutes, t, locale);
  const count = formatCronExecutionCount(executionCount, t, maxExecutions);
  const countdown = mode === 'running' ? formatCronCountdown(nextExecutionAt, now, t) : null;
  const round = executing
    ? t('cron.statusBar.roundExecuting', { count: executionNumber ?? executionCount + 1 })
    : null;
  const facts = [scheduleText, round ?? countdown, count].filter(Boolean).join(' · ');
  const meta = draft ? [scheduleText, t('cron.statusBar.hint')] : [round, scheduleText, countdown, count];
  const toggle = () => setOpen((value) => !value);
  const controls = { 'aria-expanded': open, 'aria-controls': open ? id : undefined, onClick: toggle };
  const action =
    'inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-1 hover:bg-[var(--hover-bg)]';
  const Arrow = open ? ChevronDownIcon : ChevronUpIcon;

  return (
    <div
      ref={root}
      className={`composer-status-bar [--radius-composer:var(--radius-popover)] @container relative flex h-9 items-center gap-1 rounded-t-[var(--radius-composer)] border border-b-0 px-2 text-xs not-first:rounded-t-none not-first:border-t-0 ${
        stopped
          ? 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--ink-muted)]'
          : 'border-[var(--heartbeat-border)] bg-[var(--heartbeat-bg)] text-[var(--cron-bar-accent-ink)]'
      }`}
    >
      <button
        type="button"
        {...(draft ? { onClick: onSettings } : controls)}
        className="flex min-w-0 flex-1 items-center gap-1.5 whitespace-nowrap text-left"
      >
        <span className="relative shrink-0">
          <TimerIcon size={16} />
          {executing && (
            <span data-cron-running-indicator className="absolute -right-1 -top-1 size-2">
              <span className="absolute inset-0 rounded-full bg-[var(--status-running)] motion-safe:animate-ping" />
              <span className="absolute inset-0 rounded-full bg-[var(--status-running)]" />
            </span>
          )}
        </span>
        {stopped && <span>{t('cron.status.stopped')} ·</span>}
        <span
          className={`truncate text-sm font-semibold ${stopped ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink)]'}`}
        >
          {title}
        </span>
        {!stopped && (
          <span className="min-w-0 truncate tabular-nums text-[var(--cron-bar-muted-ink)] @max-[381px]:shrink-0 @max-[381px]:max-w-[50%]">
            · <span className="@max-[381px]:hidden">{meta.filter(Boolean).join(' · ')}</span>
            <span className="@[381px]:hidden">
              {round ?? (countdown && formatCronCountdown(nextExecutionAt, now, t, true)) ?? scheduleText}
            </span>
          </span>
        )}
      </button>
      {draft ? (
        <>
          <button
            type="button"
            className={action}
            title={t('cron.statusBar.settingsTitle')}
            onClick={onSettings}
          >
            <SlidersIcon size={15} />
          </button>
          <button type="button" className={action} title={t('cron.statusBar.cancelTitle')} onClick={onCancel}>
            <CloseIcon size={15} />
          </button>
        </>
      ) : (
        <>
          <button type="button" ref={trigger} {...controls} className={action}>
            {t('cron.statusBar.view')}
            <Arrow size={12} className="@max-[381px]:hidden" />
          </button>
          {stopped ? (
            <button
              type="button"
              title={t('cron.statusBar.dismissStoppedTitle')}
              className={action}
              onClick={onDismissStopped}
            >
              <CloseIcon size={14} />
            </button>
          ) : (
            <button
              type="button"
              title={t('cron.statusBar.stopTitle')}
              className={action + ' font-semibold'}
              onClick={() => {
                setOpen(false);
                onStop?.();
              }}
            >
              <StopIcon size={12} />
              {t('cron.statusBar.stopButton')}
            </button>
          )}
          {open && (
            <CronTaskQuickPopover
              id={id}
              task={task ?? {}}
              facts={facts}
              mode={mode}
              onClose={() => setOpen(false)}
              onOpen={(editing) => {
                setOpen(false);
                onOpen?.(editing);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
