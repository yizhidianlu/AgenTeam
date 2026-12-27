import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    isTauri: vi.fn(() => false),
}));

vi.mock('@/api/tauriClient', () => ({ isTauri: () => mocks.isTauri() }));
vi.mock('@tauri-apps/api/window', () => ({
    getCurrentWindow: () => ({
        close: vi.fn(),
        isFullscreen: vi.fn().mockResolvedValue(false),
        isMaximized: vi.fn().mockResolvedValue(false),
        maximize: vi.fn(),
        minimize: vi.fn(),
        unmaximize: vi.fn(),
    }),
}));

import { i18n } from '@/i18n';
import CustomTitleBar from './CustomTitleBar';

function renderBar() {
    return render(<CustomTitleBar><div data-testid="tabbar" /></CustomTitleBar>);
}

describe('CustomTitleBar', () => {
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');

    const setNavigatorPlatform = (platform: string) => {
        Object.defineProperty(navigator, 'platform', {
            configurable: true,
            value: platform,
        });
    };

    beforeEach(async () => {
        mocks.isTauri.mockReturnValue(false);
        await i18n.changeLanguage('zh-CN');
    });

    afterEach(() => {
        if (originalPlatformDescriptor) {
            Object.defineProperty(navigator, 'platform', originalPlatformDescriptor);
        }
    });

    it('has no restore entry even with a legacy caller', () => {
        const legacy = { restoreCount: 3, children: <div /> };
        const { container } = render(<CustomTitleBar {...legacy} />);
        expect(screen.queryByText(/恢复上次标签页|未关闭标签页|^3$/)).toBeNull();
        expect(container.querySelector('[data-restore-tabs-toast-action]')).toBeNull();
    });

    it('uses seamless chat-surface surface without a bottom divider or gray bar', () => {
        const { container } = renderBar();
        const titlebar = container.querySelector('.custom-titlebar');

        expect(titlebar).toHaveClass('bg-[var(--chat-surface)]', 'pl-2');
        expect(titlebar).toHaveAttribute('data-titlebar-variant', 'seamless-24');
        expect(titlebar).toHaveAttribute('data-tauri-drag-region');
        expect(titlebar).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'bg-[var(--paper)]', 'border-b', 'border-[var(--line)]');
        expect(titlebar).not.toHaveClass('bg-gradient-to-b', 'from-[var(--paper)]', 'to-[var(--paper-inset)]/30');
    });

    it('renders 24px breathing drag band and low-contrast 34x24 window controls on Windows', () => {
        setNavigatorPlatform('Win32');
        const { container } = renderBar();
        const titlebar = container.querySelector('.custom-titlebar')!;
        const controls = container.querySelector('[data-window-controls="windows"]')!;
        const minBtn = controls.querySelector('[data-window-control="minimize"]')!;
        const maxBtn = controls.querySelector('[data-window-control="maximize"]')!;
        const closeBtn = controls.querySelector('[data-window-control="close"]')!;

        expect(titlebar).toHaveClass('h-6', 'bg-[var(--chat-surface)]');
        expect(titlebar).not.toHaveClass('h-11');
        expect(controls).toBeInTheDocument();
        expect(minBtn).toHaveClass('global-titlebar-win-btn', 'w-[34px]', 'h-full');
        expect(maxBtn).toHaveClass('global-titlebar-win-btn', 'w-[34px]', 'h-full');
        expect(closeBtn).toHaveClass('global-titlebar-win-btn', 'global-titlebar-win-btn-close', 'w-[34px]', 'h-full');

    });

    it('preserves 44px macOS traffic-light reservation without Windows window controls', () => {
        setNavigatorPlatform('MacIntel');
        const { container } = renderBar();
        const titlebar = container.querySelector('.custom-titlebar')!;

        expect(titlebar).toHaveClass('h-11', 'bg-[var(--chat-surface)]');
        expect(titlebar).not.toHaveClass('h-6');
        expect(container.querySelector('[data-window-controls="windows"]')).toBeNull();
    });

    it('keeps explicit draggable regions around and between titlebar actions', () => {
        const { container } = renderBar();
        const tauriDragRegions = Array.from(container.querySelectorAll('[data-tauri-drag-region]'));
        const tabbarHost = screen.getByTestId('tabbar').parentElement;

        expect(tauriDragRegions.length).toBeGreaterThanOrEqual(2);
        expect(tauriDragRegions.some((node) => (node as HTMLElement).style.width === '30px')).toBe(true);
        expect(tauriDragRegions.some((node) => (node as HTMLElement).className.includes('w-1'))).toBe(true);
        expect(container.querySelector('[data-agenteam-titlebar-drag-region]')).toBeNull();
        expect(tabbarHost?.className).toContain('flex-1');
    });

    it('does not duplicate global product navigation in the titlebar', async () => {
        mocks.isTauri.mockReturnValue(true);
        await i18n.changeLanguage('en-US');

        renderBar();

        expect(screen.queryByRole('button', { name: 'AI Helper' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Team' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Tasks' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
    });
});
