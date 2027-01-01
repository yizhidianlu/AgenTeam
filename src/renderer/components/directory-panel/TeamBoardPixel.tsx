import { useEffect, useRef, useState } from 'react';
import {
  characterFrame,
  FRAME_MS,
  modelFamilyColors,
  type PixelAction,
} from '@/features/team-templates/pixel/characters';
import { modelFamilyFor } from '@/features/team-templates/pixel/types';
import { getPalette, leadSpriteFrame, drawPixels, drawSpeechBubble } from '@/features/team-templates/pixel/scene';
import type { MemberStatus } from './TeamBoard';

export const poses = {
  working: {
    action: 'working',
    signal: 'code',
    tone: 'success',
    animated: true,
  },
  needs_you: {
    action: 'idle',
    signal: 'alert',
    tone: 'error',
    animated: false,
  },
  error: { action: 'failed', signal: 'cross', tone: 'error', animated: false },
  waiting_agents: {
    action: 'idle',
    signal: 'dots',
    tone: 'ink-muted',
    animated: false,
  },
  waiting_external: {
    action: 'waiting',
    signal: 'question',
    tone: 'ink-muted',
    animated: false,
  },
  completed: {
    action: 'delivering',
    signal: 'check',
    tone: 'success',
    animated: false,
  },
  idle: { action: 'idle', signal: 'muted', tone: 'ink-muted', animated: false },
} as const satisfies Record<
  MemberStatus,
  { action: PixelAction; signal: string; tone: string; animated: boolean }
>;

type Person = {
  status: MemberStatus;
  leader: boolean;
  model?: unknown;
  current?: boolean;
};
type Scene = {
  kind: 'room' | 'list' | 'guest' | 'tea';
  person?: Person;
  board?: MemberStatus[];
  guests?: Person[];
  narrow?: boolean;
};

function palette() {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const base = getPalette(root.dataset.colorScheme === 'dark' || root.classList.contains('dark'), true);
  function color(name: string, fallback: string) {
    const value = styles.getPropertyValue('--' + name).trim();
    return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
  }
  return {
    ...base,
    wall: color('px-wall', base.wall),
    wallTrim: color('px-trim', base.wallTrim),
    floorA: color('px-floor-a', base.floorA),
    floorB: color('px-floor-b', base.floorB),
    success: color('success', '#37836C'),
    error: color('error', '#D86363'),
    'ink-muted': color('ink-muted', '#858585'),
  };
}

function draw(canvas: HTMLCanvasElement, scene: Scene, p: ReturnType<typeof palette>, frame: number) {
  const { kind, person, board, guests, narrow } = scene;
  const width = canvas.clientWidth,
    height = canvas.clientHeight;
  if (!width || !height) return;
  const target = canvas.getContext('2d');
  if (!target) return;
  const context = target;
  const ratio = window.devicePixelRatio || 1;
  const physicalW = Math.round(width * ratio),
    physicalH = Math.round(height * ratio);
  if (canvas.width !== physicalW) canvas.width = physicalW;
  if (canvas.height !== physicalH) canvas.height = physicalH;
  // Layout stays in CSS pixels. Snap shared edges, never widths, so adjacent cells meet
  // even at fractional Windows scaling. No intermediate bitmap or resampling.
  const w = width,
    h = height;
  context.imageSmoothingEnabled = false;
  context.setTransform(1, 0, 0, 1, 0, 0);
  const edge = (value: number) => Math.round(value * ratio);
  const ctx = {
    fillStyle: '',
    fillRect(x: number, y: number, a: number, b: number) {
      const left = edge(x),
        top = edge(y);
      context.fillStyle = this.fillStyle;
      context.fillRect(left, top, edge(x + a) - left, edge(y + b) - top);
    },
  };
  const mid = Math.round(w / 2),
    top = Math.round((h - 76) / 2);
  function px(x: number, y: number, a: number, b: number, c: string) {
    ctx.fillStyle = c;
    ctx.fillRect(x, y, a, b);
  }
  if (kind === 'room' || kind === 'tea') {
    const wall = top + (kind === 'tea' ? 44 : 48);
    px(0, 0, w, wall, p.wall);
    px(0, wall, w, 3, p.wallTrim);
    for (let y = wall + 3; y < h; y += 12)
      for (let x = 0; x < w; x += 12) px(x, y, 12, 12, (x + y - wall - 3) % 24 ? p.floorA : p.floorB);
  } else context.clearRect(0, 0, physicalW, physicalH);

  function sprite(member: Person, x: number, y: number) {
    const pose = poses[member.status];
    const family = modelFamilyFor(undefined, member.model);
    const f = pose.animated ? frame : 0;
    const pixels = member.leader
      ? leadSpriteFrame(f)
      : characterFrame(family, pose.action, f, member.status === 'idle', false);
    drawPixels(ctx, pixels, x, y);
    if (pose.signal === 'dots') drawSpeechBubble(ctx, x + 30, y - 3, p, p.bubbleDot, 1, 'left');
    if (pose.signal === 'alert') {
      px(x + 33, y - 4, 14, 15, '#C8403D');
      px(x + 36, y + 11, 3, 3, '#C8403D');
      px(x + 39, y - 1, 2, 6, '#FFFFFF');
      px(x + 39, y + 7, 2, 2, '#FFFFFF');
    }
    if (member.leader && pose.signal === 'question') {
      px(x + 38, y + 10, 1, 21, p.deskEdge);
      px(x + 33, y + 5, 12, 12, '#FFD886');
      for (const [a, b] of [
        [0, 0],
        [1, 0],
        [2, 0],
        [2, 1],
        [2, 2],
        [1, 2],
        [1, 3],
        [1, 5],
      ])
        px(x + 37 + a, y + 8 + b, 1, 1, p.monitorFrame);
    }
  }
  if (kind === 'tea') {
    const y = top + 38;
    px(8, y, 34, 4, p.deskTop);
    px(10, y + 4, 30, 20, p.deskFront);
    px(14, y - 16, 14, 16, p.monitorFrame);
    px(17, y - 13, 8, 4, '#CBD5E1');
    px(18, y - 5, 6, 5, '#FFFFFF');
    px(32, y - 5, 5, 5, '#D97757');
    guests
      ?.slice(0, Math.max(0, Math.floor((w - 52) / 46)))
      .forEach((guest, i) => sprite(guest, 48 + i * 46, top + 16));
    return;
  }
  const x = mid - 24 - (narrow ? 8 : 0);
  if (kind !== 'room') {
    if (person?.current) px(mid - 23, h - 5, 46, 5, '#D97757');
    if (person) sprite(person, x, Math.round((h - 44) / 2));
    return;
  }
  if (board) {
    const bw = Math.max(24, mid - 78);
    px(36, top + 9, bw, 30, p.boardFrame);
    px(38, top + 11, bw - 4, 26, p.boardBg);
    const cols = Math.max(1, Math.ceil(Math.sqrt((board.length * (bw - 8)) / 22)));
    const dx = Math.max(1, Math.floor((bw - 8) / cols)),
      dy = Math.max(1, Math.floor(22 / Math.max(1, Math.ceil(board.length / cols))));
    board.forEach((status, i) =>
      px(
        40 + (i % cols) * dx,
        top + 13 + Math.floor(i / cols) * dy,
        Math.min(7, Math.max(1, dx - 1)),
        Math.min(5, Math.max(1, dy - 1)),
        p[poses[status].tone],
      ),
    );
    px(mid + 44, top + 12, 34, 28, p.windowFrame);
    for (const a of [46, 62]) for (const b of [14, 27]) px(mid + a, top + b, 14, 11, p.windowGlass);
  }
  if (w > 132) {
    const plant = w - 24;
    px(plant, top + 54, 12, 10, p.potTerracotta);
    px(plant + 4, top + 42, 4, 12, p.leafDark);
    px(plant - 2, top + 45, 7, 6, p.leafLight);
    px(plant + 7, top + 40, 7, 8, p.leafDark);
  }
  const dx = x - 6,
    dy = top + 46;
  if (person?.current) {
    px(dx - 4, dy + 23, 68, 8, '#D97757');
    px(dx - 2, dy + 25, 64, 4, p.carpetOuter);
  }
  px(dx + 8, dy - 16, 34, 24, p.deskEdge);
  if (person) sprite(person, x, top + 11);
  px(dx, dy, 60, 7, p.deskTop);
  px(dx, dy + 7, 60, 2, p.deskEdge);
  px(dx + 2, dy + 9, 56, 13, p.deskFront);
  for (const a of [3, 52]) px(dx + a, dy + 22, 5, 7, p.deskLeg);
  px(dx + 14, dy + 2, 18, 3, '#CBD5E1');
  const mx = dx + 40,
    my = dy - 9;
  const signal = person && poses[person.status].signal;
  px(mx, my, 18, 13, p.monitorFrame);
  px(mx + 2, my + 2, 14, 9, signal === 'cross' ? '#5B2326' : p.monitorScreen);
  px(mx + 7, my + 13, 4, 2, p.monitorFrame);
  px(mx + 5, my + 15, 8, 1, p.monitorFrame);
  if (signal === 'code') {
    px(mx + 4, my + 4, [4, 7, 10, 6][frame], 2, '#CBD5E1');
    px(mx + 4, my + 7, [8, 5, 7, 10][frame], 2, modelFamilyColors(modelFamilyFor(undefined, person?.model)).main);
  }
  if (signal === 'cross')
    for (let i = 0; i < 5; i++) {
      px(mx + 7 + i, my + 4 + i, 1, 1, '#FF9C98');
      px(mx + 11 - i, my + 4 + i, 1, 1, '#FF9C98');
    }
  if (signal === 'check')
    for (const [a, b] of [
      [5, 6],
      [6, 7],
      [7, 8],
      [8, 7],
      [9, 6],
      [10, 5],
      [11, 4],
    ])
      px(mx + a, my + b, 2, 2, '#4ADE80');
}

const scenes = new WeakMap<HTMLCanvasElement, Scene>();
export function TeamBoardPixel(scene: Scene) {
  const { kind, person } = scene;
  const pose = person && poses[person.status];
  const size = kind === 'room' ? 'h-[76px] w-full' : kind === 'tea' ? 'h-[60px] w-full' : 'size-12 shrink-0';
  return (
    <canvas
      aria-hidden
      width={0}
      height={0}
      ref={(node) => {
        if (node) scenes.set(node, scene);
      }}
      className={`block ${size} ${(kind === 'guest' || kind === 'tea') && !person?.current ? 'grayscale' : ''}`}
      data-family={modelFamilyFor(undefined, person?.model)}
      data-signal={pose?.signal}
      data-action={pose?.action}
      data-animated={pose?.animated}
    />
  );
}

export function usePixelBoard(sceneKey: string) {
  const root = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const panel = root.current;
    if (!panel) return;
    let disposed = false;
    const visible = new Set<HTMLCanvasElement>();
    const animated = new Set<HTMLCanvasElement>();
    let timer: number | undefined;
    let frame = 0;
    let colors = palette();
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    function paint(canvas: HTMLCanvasElement) {
      const scene = scenes.get(canvas);
      if (scene && !document.hidden) draw(canvas, scene, colors, frame);
    }
    function sync() {
      const running = !document.hidden && !media?.matches && animated.size > 0;
      if (running && timer === undefined)
        timer = window.setInterval(() => {
          frame = (frame + 1) % 4;
          animated.forEach(paint);
        }, FRAME_MS);
      if (!running && timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    }
    function refresh() {
      colors = palette();
      visible.forEach(paint);
      sync();
    }
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            if (disposed) return;
            for (const entry of entries) {
              const canvas = entry.target as HTMLCanvasElement;
              if (entry.isIntersecting) {
                visible.add(canvas);
                if (scenes.get(canvas)?.person?.status === 'working') animated.add(canvas);
                paint(canvas);
              } else {
                visible.delete(canvas);
                animated.delete(canvas);
                canvas.width = 0;
              }
            }
            sync();
          });
    const resize =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            if (disposed) return;
            for (const { target, contentRect } of entries) {
              if (target === panel) setWide(contentRect.width >= 400);
              else if (target instanceof HTMLCanvasElement && visible.has(target)) paint(target);
            }
          });
    resize?.observe(panel);
    panel.querySelectorAll('canvas').forEach((canvas) => {
      if (!scenes.has(canvas)) return;
      resize?.observe(canvas);
      if (observer) observer.observe(canvas);
      else {
        visible.add(canvas);
        if (scenes.get(canvas)?.person?.status === 'working') animated.add(canvas);
        paint(canvas);
      }
    });
    sync();
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-scheme', 'data-theme-id', 'class'],
    });
    let resolution: MediaQueryList | undefined;
    function watchResolution() {
      resolution?.removeEventListener?.('change', onResolution);
      resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution?.addEventListener?.('change', onResolution);
    }
    function onResolution() {
      if (disposed) return;
      watchResolution();
      refresh();
    }
    watchResolution();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('resize', refresh);
    media?.addEventListener?.('change', sync);
    return () => {
      disposed = true;
      resolution?.removeEventListener?.('change', onResolution);
      observer?.disconnect();
      resize?.disconnect();
      theme.disconnect();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('resize', refresh);
      media?.removeEventListener?.('change', sync);
    };
  }, [sceneKey, wide]);
  return { root, wide };
}
