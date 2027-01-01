import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import CronTaskStatusBar from './CronTaskStatusBar';

const task = { name: '日报', prompt: '系统指令：对比 workspace/tmp  指定文档。发送结果' };
const props = {
  task,
  intervalMinutes: 5,
  executionCount: 2,
  nextExecutionAt: new Date(189 * 3600000 + 78000).toISOString(),
};

describe('Cron quick view', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows the title and compact days at 340px and ticks by minute', () => {
    const timer = vi.spyOn(window, 'setInterval');
    render(<CronTaskStatusBar {...props} mode="running" />);
    expect(screen.getByText('日报')).toBeVisible();
    expect(screen.getByText('7天后')).toBeInTheDocument();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 60000);
  });

  it('wraps facts and closes on Escape, outside and toggle', () => {
    render(<CronTaskStatusBar {...props} mode="running" />);
    const toggle = screen.getByText('查看');
    for (const close of [
      () => fireEvent.keyDown(document, { key: 'Escape' }),
      () => fireEvent.mouseDown(document.body),
      () => fireEvent.click(toggle),
    ]) {
      fireEvent.click(toggle);
      expect(screen.getByRole('dialog')).toHaveTextContent('对比 指定文档。发送结果');
      expect(screen.getByRole('dialog').querySelectorAll('.break-words').length).toBeGreaterThanOrEqual(2);
      close();
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it.each(['stopped', 'executing'] as const)('opens edit and details from %s', (mode) => {
    const open = vi.fn();
    render(<CronTaskStatusBar {...props} mode={mode} onOpen={open} />);
    expect(screen.getAllByText(mode === 'stopped' ? /已停止/ : /第 3 轮执行中/)[0]).toBeVisible();
    for (const action of ['编辑任务', '查看详情']) {
      fireEvent.click(screen.getByText('查看'));
      fireEvent.click(screen.getByText(action));
      expect(open).toHaveBeenCalledWith(action === '编辑任务');
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it('uses the first clean sentence and a human cron rule', () => {
    render(
      <CronTaskStatusBar
        {...props}
        task={{ prompt: task.prompt }}
        mode="running"
        schedule={{ kind: 'cron', expr: '0 9 * * 1-5' }}
      />,
    );
    expect(screen.getByText('对比 指定文档')).toBeVisible();
    expect(screen.getByText(/工作日 09:00/)).toBeVisible();
  });

  it('switches to seconds when the remaining duration drops below a day', () => {
    const timer = vi.spyOn(window, 'setInterval');
    render(
      <CronTaskStatusBar {...props} nextExecutionAt={new Date(86400000).toISOString()} mode="running" />,
    );
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 1000);
    expect(screen.getByText(/23:59:00 ·/)).toBeInTheDocument();
  });

  it('shows draft instructions', () => {
    render(<CronTaskStatusBar mode="draft" intervalMinutes={5} />);
    expect(screen.getByText('待发送定时任务')).toBeVisible();
    expect(screen.getByText(/发送消息后自动启用/)).toBeVisible();
  });
});
