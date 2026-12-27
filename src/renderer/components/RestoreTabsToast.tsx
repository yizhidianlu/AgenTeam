import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRightIcon, CloseIcon, UndoIcon } from '@/components/icons';
import './RestoreTabsToast.css';

const DURATION = 3000;
const EXIT = 160;

interface Props {
  count: number;
  activeTabId?: string | null;
  activeSessionId?: string | null;
  onRestore: () => void | Promise<void>;
  onDismiss: () => void;
}

export function RestoreTabsToast(props: Props) {
  return props.count > 0 ? <RestoreAttempt key={props.count} {...props} /> : null;
}

function RestoreAttempt(props: Props) {
  const [restoring, setRestoring] = useState(false);
  if (restoring) return null;
  return <Offer {...props} onRestore={() => {
    setRestoring(true);
    const result = props.onRestore();
    // A capacity rejection can leave the same count. Remount even in that case.
    if (result) void result.catch(error => console.error('[RestoreTabsToast] Restore failed', error))
      .finally(() => setRestoring(false));
  }} />;
}

function Offer({ count, onRestore, onDismiss, activeSessionId, activeTabId }: Props) {
  const { t } = useTranslation('app');
  const host = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const remaining = useRef(DURATION);
  const settled = useRef(false);
  const [phase, setPhase] = useState<'open' | 'leaving' | 'closed'>('open');
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [overCompletion, setOverCompletion] = useState(false);
  const [foreground, setForeground] = useState(false);
  const [reduced] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const paused = hover || focus || overCompletion || !foreground;

  useLayoutEffect(() => {
    const node = host.current;
    const container = node?.parentElement;
    if (!node || !container || phase === 'closed') return;
    const conversation = container.querySelector<HTMLElement>(':scope > :not(.invisible) [data-chat-conversation]');
    const measure = () => {
      const outer = container.getBoundingClientRect();
      const inner = conversation?.getBoundingClientRect() ?? outer;
      node.style.top = (inner.top - outer.top + (conversation ? 54 : 16)) + 'px';
      node.style.right = (outer.right - inner.right + 16) + 'px';
      node.style.maxWidth = Math.max(0, inner.width - 32) + 'px';
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (conversation) observer.observe(conversation);
    return () => observer.disconnect();
  }, [activeSessionId, activeTabId, phase]);

  useLayoutEffect(() => {
    if (phase !== 'open') return;
    const refresh = () => setForeground(document.visibilityState === 'visible' && document.hasFocus());
    const blur = () => setForeground(false);
    const enter = () => setOverCompletion(true);
    const leave = () => setOverCompletion(false);
    const sibling = host.current?.parentElement?.querySelector(':scope > [role="status"]');
    refresh();
    if (sibling?.matches(':hover')) enter();
    sibling?.addEventListener('pointerenter', enter);
    sibling?.addEventListener('pointerleave', leave);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('blur', blur);
    return () => {
      sibling?.removeEventListener('pointerenter', enter);
      sibling?.removeEventListener('pointerleave', leave);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('blur', blur);
    };
  }, [phase]);

  const dismiss = () => {
    if (settled.current) return;
    settled.current = true;
    setPhase('leaving');
  };
  const finish = useEffectEvent(() => {
    setPhase('closed');
    onDismiss();
  });

  useLayoutEffect(() => {
    if (phase !== 'leaving') return;
    if (reduced) return finish();
    const timer = window.setTimeout(() => finish(), EXIT);
    return () => clearTimeout(timer);
  }, [phase, reduced]);

  useLayoutEffect(() => {
    if (paused || phase !== 'open') return;
    const deadline = performance.now() + remaining.current;
    let frame: number;
    const paint = () => {
      remaining.current = Math.max(0, deadline - performance.now());
      if (bar.current) bar.current.style.transform = 'scaleX(' + remaining.current / DURATION + ')';
    };
    const animate = () => {
      paint();
      if (remaining.current > 0) frame = requestAnimationFrame(animate);
    };
    if (!reduced) animate();
    const timer = window.setTimeout(dismiss, remaining.current);
    return () => {
      clearTimeout(timer);
      if (!reduced) cancelAnimationFrame(frame);
      paint();
    };
  }, [paused, phase, reduced]);

  if (phase === 'closed') return null;
  return (
    <div ref={host} data-restore-tabs-toast-host className="absolute z-[60]">
      <div
        data-restore-tabs-toast
        data-paused={paused || undefined}
        data-leaving={phase === 'leaving' || undefined}
        role="status"
        aria-live="polite"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onFocus={() => setFocus(true)}
        onBlur={event => setFocus(event.currentTarget.contains(event.relatedTarget))}
        className="relative flex h-10 max-w-full items-center gap-2 overflow-hidden rounded-xl [--theme-radius-xl:var(--radius-card)] border border-[var(--toast-line)] bg-[var(--toast-bg)] pl-3 pr-2 text-sm text-[var(--toast-ink)] [box-shadow:var(--toast-shadow)]"
      >
        <UndoIcon className="size-4.5 shrink-0 [--app-icon-tint:0] text-[var(--toast-info)]" />
        <span className="min-w-0 truncate">{t('restoreTabsToast.label', { count })}</span>
        <button
          type="button"
          data-testid="restore-session"
          data-restore-tabs-toast-action="restore"
          onClick={() => {
            if (settled.current) return;
            settled.current = true;
            void onRestore();
          }}
          className="ml-1 inline-flex h-6.5 shrink-0 items-center gap-0.5 rounded-[6px] pl-2 pr-1.5 font-semibold text-[var(--accent-text)] transition-colors duration-[var(--duration-switch)] hover:bg-[var(--toast-hover)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]"
        >
          {t('restoreTabsToast.restore')}
          <ArrowRightIcon className="size-3.5" />
        </button>
        <button
          type="button"
          data-restore-tabs-toast-action="dismiss"
          aria-label={t('restoreTabsToast.close')}
          onClick={dismiss}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--toast-close)] transition-colors duration-[var(--duration-switch)] hover:bg-[var(--toast-hover)] hover:text-[var(--toast-ink)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]"
        >
          <CloseIcon className="size-3.5" />
        </button>
        {!reduced && <span ref={bar} data-restore-progress aria-hidden="true" />}
      </div>
    </div>
  );
}
