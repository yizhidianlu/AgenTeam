import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: mocks.openExternal,
  isExternalUrl: (url: string) => /^https?:\/\//i.test(url),
}));

import { BrowserPanelContext } from '@/context/BrowserPanelContext';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { parseAppRouteUrl } from '../../shared/appRoute';
import Markdown from './Markdown';

describe('Markdown web links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => '' } as Selection);
  });

  it.each([
    'agenteam://open/v1/tasks/task_1/comments/comment-2',
    'agenteam://open/v1/tasks/abcd-1234/comments/123',
    'agenteam://open/v1/tasks/old_task/comments/task_comment-456',
  ])('sends a validated app intent for %s', href => {
    const received: unknown[] = [];
    const handler = (event: Event) => received.push((event as CustomEvent).detail);
    window.addEventListener(CUSTOM_EVENTS.OPEN_APP_ROUTE, handler);
    try {
      render(<BrowserPanelContext.Provider value={{ openUrl: mocks.openUrl }}><Markdown>{`[Task comment](${href})`}</Markdown></BrowserPanelContext.Provider>);
      const link = screen.getByRole('link', { name: 'Task comment' });
      expect(link).toHaveAttribute('href', href);
      fireEvent.click(link, { ctrlKey: true });
      expect(received).toEqual([parseAppRouteUrl(href)]);
      expect(mocks.openUrl).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_APP_ROUTE, handler);
    }
  });

  it('opens an ordinary click in the Chat-owned BrowserPanel', () => {
    render(
      <BrowserPanelContext.Provider value={{ openUrl: mocks.openUrl }}>
        <Markdown>[Example](https://example.com)</Markdown>
      </BrowserPanelContext.Provider>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Example' }));

    expect(mocks.openUrl).toHaveBeenCalledWith('https://example.com');
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('keeps Cmd/Ctrl click as an explicit system-browser bypass', () => {
    render(
      <BrowserPanelContext.Provider value={{ openUrl: mocks.openUrl }}>
        <Markdown>[Example](https://example.com)</Markdown>
      </BrowserPanelContext.Provider>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Example' }), { ctrlKey: true });

    expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com');
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });

  it('keeps CJK path in bare autolink while excluding trailing fullwidth punctuation', () => {
    const { container } = render(
      <BrowserPanelContext.Provider value={{ openUrl: mocks.openUrl }}>
        <Markdown>https://zh.wikipedia.org/wiki/人工智能，请看</Markdown>
      </BrowserPanelContext.Provider>,
    );

    const link = screen.getByRole('link', { name: 'https://zh.wikipedia.org/wiki/人工智能' });
    expect(link).toHaveAttribute('href', 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD');
    expect(container.querySelector('p')?.textContent).toBe('https://zh.wikipedia.org/wiki/人工智能，请看');

    fireEvent.click(link);
    expect(mocks.openUrl).toHaveBeenCalledWith('https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD');
  });
});
