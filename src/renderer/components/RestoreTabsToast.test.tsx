import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { RestoreTabsToast } from './RestoreTabsToast';

const css = readFileSync(resolve(import.meta.dirname, 'RestoreTabsToast.css'), 'utf8');

const onRestore = vi.fn();
const onDismiss = vi.fn();
const toast = (count = 3) => <RestoreTabsToast {...{ count, onRestore, onDismiss }} />;
const card = () => document.querySelector<HTMLElement>('[data-restore-tabs-toast]')!;
const action = (name: string) => document.querySelector<HTMLButtonElement>('[data-restore-tabs-toast-action="' + name + '"]')!;
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
let focused = true;
let visible = true;

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.useFakeTimers();
  focused = visible = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  onRestore.mockReset();
  onDismiss.mockReset();
});

it.each([
  ['zh-CN', 1, '上次有 1 个未关闭标签页', '恢复', '关闭'],
  ['zh-CN', 3, '上次有 3 个未关闭标签页', '恢复', '关闭'],
  ['en-US', 1, '1 tab left open last time', 'Restore', 'Close'],
  ['en-US', 3, '3 tabs left open last time', 'Restore', 'Close'],
] as const)('announces %s count %s without moving focus', async (locale, count, label, restore, close) => {
  await i18n.changeLanguage(locale);
  render(toast(count));
  expect(screen.getByRole('status')).toBe(card());
  expect(card()).toHaveAttribute('aria-live', 'polite');
  expect(screen.getByText(label)).toBeVisible();
  expect(action('restore')).toHaveAccessibleName(restore);
  expect(action('dismiss')).toHaveAccessibleName(close);
  expect(document.activeElement).toBe(document.body);
});

it.each(['restore', 'dismiss'])('shows the accent keyboard focus outline on %s', name => {
  render(toast());
  expect(action(name)).toHaveClass(
    'focus-visible:outline-2',
    'focus-visible:-outline-offset-1',
    'focus-visible:outline-[var(--accent)]',
  );
});

it('expires at 3000ms and ignores restore during exit', () => {
  render(toast());
  tick(2999);
  expect(card()).toBeInTheDocument();
  tick(1);
  fireEvent.click(action('restore'));
  expect(onDismiss).not.toHaveBeenCalled();
  tick(160);
  expect(card()).toBeNull();
  tick(5000);
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onRestore).not.toHaveBeenCalled();
});

it('dismisses once via close', () => {
  render(toast());
  fireEvent.click(action('dismiss'));
  tick(160);
  expect(card()).toBeNull();
  tick(3000);
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('keeps the remaining time and bar through overlapping hover and focus', () => {
  render(toast());
  tick(1500);
  fireEvent.mouseEnter(card());
  const bar = card().querySelector<HTMLElement>('[data-restore-progress]')!;
  expect(bar.style.transform).toBe('scaleX(0.5)');
  tick(4000);
  fireEvent.focus(action('restore'));
  fireEvent.mouseLeave(card());
  fireEvent.blur(action('restore'), { relatedTarget: action('dismiss') });
  tick(4000);
  expect(card()).toHaveAttribute('data-paused');
  expect(bar.style.transform).toBe('scaleX(0.5)');
  fireEvent.blur(action('dismiss'));
  tick(1499);
  expect(card()).not.toHaveAttribute('data-paused');
  tick(1);
  tick(160);
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('stacks above both completions and pauses over the sibling', () => {
  render(<div data-tab-content-workspace>{toast()}<div role="status"><div /><div /></div></div>);
  const host = card().parentElement!;
  const sibling = host.nextElementSibling!;
  expect(sibling.children).toHaveLength(2);
  expect(sibling.matches('[data-tab-content-workspace] > [role="status"]')).toBe(true);
  expect(host).toHaveAttribute('data-restore-tabs-toast-host');
  expect(card()).toHaveClass('h-10');
  expect(css).toMatch(/\[data-tab-content-workspace\] > \[data-restore-tabs-toast-host\] \+ \[role="status"\]\s*\{\s*transform: translateY\(48px\)/);
  fireEvent.pointerEnter(sibling);
  tick(4000);
  expect(card()).toHaveAttribute('data-paused');
  fireEvent.pointerLeave(sibling);
  tick(3000);
  tick(160);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('requires both visibility and focus, including after startup', () => {
  visible = focused = false;
  render(toast());
  tick(4000);
  focused = true;
  fireEvent.focus(window);
  tick(4000);
  visible = true;
  fireEvent(document, new Event('visibilitychange'));
  tick(1000);
  focused = false;
  fireEvent.blur(window);
  tick(4000);
  expect(card()).toHaveAttribute('data-paused');
  focused = true;
  fireEvent.focus(window);
  tick(2000);
  tick(160);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('restores only once and never dismisses the consumed offer', () => {
  const view = render(toast());
  tick(2999);
  const button = action('restore');
  fireEvent.click(button);
  fireEvent.click(button);
  expect(card()).toBeNull();
  view.rerender(toast(0));
  tick(5000);
  expect(onRestore).toHaveBeenCalledOnce();
  expect(onDismiss).not.toHaveBeenCalled();
});

it('gives remaining tabs a full new countdown', () => {
  const view = render(toast());
  tick(2500);
  fireEvent.click(action('restore'));
  view.rerender(toast(1));
  tick(2999);
  expect(screen.getByText('上次有 1 个未关闭标签页')).toBeVisible();
  tick(1);
  tick(160);
  view.rerender(toast(0));
  expect(card()).toBeNull();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('hides progress and skips motion without shortening the timer', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  render(toast());
  expect(card().querySelector('[data-restore-progress]')).toBeNull();
  expect(css).toContain('prefers-reduced-motion: reduce');
  tick(2999);
  expect(card()).toBeInTheDocument();
  tick(1);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('offers a retry when capacity prevents every restore', async () => {
  onRestore.mockResolvedValueOnce(undefined);
  render(toast());
  await act(async () => { fireEvent.click(action('restore')); });
  tick(2999);
  expect(card()).toBeInTheDocument();
  tick(1);
  tick(160);
  expect(onDismiss).toHaveBeenCalledOnce();
});
