import { useTranslation } from 'react-i18next';
import { isManagedScheduledJob } from '@/../shared/managedScheduledJob';
import { BellIcon, ChevronRightIcon, ClockIcon, CloseIcon, EditIcon } from '@/components/icons';
import type { CronTask } from '@/types/cronTask';
import { cleanCronGoal, resolveCronDisplayTitle } from '@/utils/cronTaskI18n';

export type QuickTask = Partial<
  Pick<CronTask, 'name' | 'prompt' | 'notification' | 'notifyEnabled' | 'delivery'>
>;

interface Props {
  id: string;
  task: QuickTask;
  mode: 'running' | 'executing' | 'stopped';
  facts: string;
  onClose: () => void;
  onOpen: (editing: boolean) => void;
}

export default function CronTaskQuickPopover({ id, task, mode, facts, onClose, onOpen }: Props) {
  const { t } = useTranslation('task');
  const title = resolveCronDisplayTitle(task, Infinity);
  const status = mode === 'executing' ? t('cron.statusBar.active') : t(`cron.status.${mode}`);
  const desktop = task.notification?.desktop ?? task.notifyEnabled;
  const im = task.notification?.im;
  const messaging = im ? im.type !== 'off' : task.notification?.botChannelId || task.delivery;
  const delivery = [
    t('cron.statusBar.here'),
    desktop ? t('cron.statusBar.desktop') : t('cron.statusBar.off'),
    messaging && t('cron.statusBar.im'),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      id={id}
      role="dialog"
      aria-label={title}
      className="absolute bottom-full left-0 z-40 mb-2 w-[min(440px,100%)] rounded-[var(--radius-popover)] border border-[var(--line)] bg-[var(--paper-elevated)] text-xs text-[var(--ink)] shadow-md transition-[opacity,translate] duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] starting:translate-y-1 starting:opacity-0 motion-reduce:transition-none"
    >
      <div className="flex items-center gap-2 px-3 py-2.5">
        <span
          className={`size-2 shrink-0 rounded-full ${mode === 'executing' ? 'bg-[var(--status-running)]' : mode === 'running' ? 'bg-[var(--success)]' : 'bg-[var(--ink-muted)]'}`}
        />
        <strong className="truncate text-sm font-semibold">{title}</strong>
        <span className="shrink-0 text-[var(--ink-muted)]">{status}</span>
        <button
          type="button"
          className="ml-auto grid size-6 shrink-0 place-items-center rounded hover:bg-[var(--hover-bg)]"
          aria-label={t('cron.statusBar.close')}
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
      </div>
      <div className="mx-3 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] p-2.5 text-[var(--ink-secondary)]">
        <p className="line-clamp-3 break-words leading-relaxed">
          {cleanCronGoal(task.prompt ?? '') || title}
        </p>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 p-3">
        <dt className="flex items-start gap-1 text-[var(--ink-muted)]">
          <ClockIcon size={14} />
          {t('cron.statusBar.rule')}
        </dt>
        <dd className="min-w-0 break-words tabular-nums">{facts}</dd>
        <dt className="flex items-start gap-1 text-[var(--ink-muted)]">
          <BellIcon size={14} />
          {t('cron.statusBar.delivery')}
        </dt>
        <dd className="min-w-0 break-words">{delivery}</dd>
      </dl>
      <div className="flex items-center border-t border-[var(--line)] px-4 py-3">
        {!isManagedScheduledJob(task) && (
          <button
            type="button"
            className="flex items-center gap-1 hover:underline"
            onClick={() => onOpen(true)}
          >
            <EditIcon size={14} />
            {t('cron.statusBar.edit')}
          </button>
        )}
        <button
          type="button"
          className="ml-auto flex items-center gap-1 font-semibold text-[var(--cron-bar-accent-ink)] hover:underline"
          onClick={() => onOpen(false)}
        >
          {t('cron.statusBar.details')}
          <ChevronRightIcon size={14} />
        </button>
      </div>
    </div>
  );
}
