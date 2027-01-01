import type { Pixel } from './characters';

interface ScenePalette {
  wall: string;
  wallTrim: string;
  floorA: string;
  floorB: string;
  carpetOuter: string;
  carpetInner: string;
  windowFrame: string;
  windowGlass: string;
  boardFrame: string;
  boardBg: string;
  deskTop: string;
  deskEdge: string;
  deskFront: string;
  deskLeg: string;
  monitorFrame: string;
  monitorScreen: string;
  frameOuter: string;
  frameInner: string;
  tableRim: string;
  tableTop: string;
  tableHi: string;
  tableLeg: string;
  bubbleBg: string;
  bubbleBorder: string;
  bubbleDot: string;
  packetLead: string;
  potTerracotta: string;
  leafDark: string;
  leafLight: string;
}

export function getPalette(dark: boolean, active: boolean): ScenePalette {
  if (dark) {
    return {
      wall: active ? '#272320' : '#22201E',
      wallTrim: '#35302B',
      floorA: active ? '#2B2724' : '#252321',
      floorB: active ? '#25211E' : '#211F1D',
      carpetOuter: active ? '#3B2C24' : '#302A26',
      carpetInner: active ? '#49362C' : '#37302B',
      windowFrame: '#453F3A',
      windowGlass: '#323E4D',
      boardFrame: '#4E463F',
      boardBg: '#1D2F2A',
      deskTop: '#7B6148',
      deskEdge: '#5D4734',
      deskFront: '#473628',
      deskLeg: '#33271D',
      monitorFrame: '#161B24',
      monitorScreen: '#1E293B',
      frameOuter: '#4A433C',
      frameInner: '#2A2724',
      tableRim: '#5C432D',
      tableTop: '#8A6748',
      tableHi: '#A47D5B',
      tableLeg: '#433020',
      bubbleBg: '#2F2C29',
      bubbleBorder: '#57504A',
      bubbleDot: '#E8A88A',
      packetLead: '#E8906C',
      potTerracotta: '#9A543B',
      leafDark: '#2F7D4E',
      leafLight: '#49A96E',
    };
  }

  return {
    wall: active ? '#F5F0E7' : '#F2EFEA',
    wallTrim: '#E2DACD',
    floorA: active ? '#FBF9F4' : '#F7F5F1',
    floorB: active ? '#F3EEE5' : '#EFECE6',
    carpetOuter: active ? '#F0DFD0' : '#E7E3DC',
    carpetInner: active ? '#F7ECE2' : '#EFECE6',
    windowFrame: '#D6CEC2',
    windowGlass: '#DCEAF8',
    boardFrame: '#8E7861',
    boardBg: '#274038',
    deskTop: '#C9A882',
    deskEdge: '#AE8B66',
    deskFront: '#967452',
    deskLeg: '#71563B',
    monitorFrame: '#29303D',
    monitorScreen: '#1E293B',
    frameOuter: '#C9BFA9',
    frameInner: '#FCFBF8',
    tableRim: '#8C6744',
    tableTop: '#C69F76',
    tableHi: '#DAB790',
    tableLeg: '#6E4F33',
    bubbleBg: '#FFFFFF',
    bubbleBorder: '#C7BFB2',
    bubbleDot: '#C86747',
    packetLead: '#D97757',
    potTerracotta: '#BD6949',
    leafDark: '#3E8E5A',
    leafLight: '#5DB87B',
  };
}

/**
 * Project Lead sprite: 1:1 pixel replica of the canonical `pixel-lead` avatar
 * from `assets/workspace-icons/avatarArt.tsx` (`base: '#E3876A'`, `eyes: 'pill'`,
 * `mouth: null`, 16×16 chamfered coral square at 2× integer cell scale) paired
 * with a compact navy commander jacket so it stays in proportion with the
 * 48×44 model sprites below.
 */
const PIXEL_LEAD_BASE = '#E3876A';
const PIXEL_LEAD_OUTLINE = '#724435'; // darken('#E3876A', 0.5)
const PIXEL_LEAD_SHADE = '#BF7159';   // darken('#E3876A', 0.16)
const PIXEL_LEAD_HI = '#EEB5A3';      // lighten('#E3876A', 0.38)
const PIXEL_LEAD_INK = '#1b1715';

function inPixelLeadHead(x: number, y: number): boolean {
  return x >= 1 && x <= 14 && y >= 3 && y <= 14 && !((x === 1 || x === 14) && (y === 3 || y === 14));
}

export function leadSpriteFrame(frame: number): Pixel[] {
  const f = ((Math.floor(frame) % 4) + 4) % 4;
  const bob = f === 2 ? -1 : 0;
  const blinking = f === 3;
  const pixels: Pixel[] = [];
  const r = (x: number, y: number, w: number, h: number, color: string) => {
    pixels.push([x, y + bob, w, h, color]);
  };

  // 16×16 `pixel-lead` head rendered at exact 2× cell size (width 28px, height 24px)
  // centered inside the 48×44 sprite frame (ox = 8, oy = -2 → x: 10..37, y: 4..27).
  const cell = 2;
  const headOx = 8;
  const headOy = -2;
  for (let gy = 0; gy < 16; gy++) {
    for (let gx = 0; gx < 16; gx++) {
      if (!inPixelLeadHead(gx, gy)) continue;
      const edge = !inPixelLeadHead(gx - 1, gy)
        || !inPixelLeadHead(gx + 1, gy)
        || !inPixelLeadHead(gx, gy - 1)
        || !inPixelLeadHead(gx, gy + 1);
      const col = edge
        ? PIXEL_LEAD_OUTLINE
        : !inPixelLeadHead(gx, gy + 2)
          ? PIXEL_LEAD_SHADE
          : PIXEL_LEAD_BASE;
      r(headOx + gx * cell, headOy + gy * cell, cell, cell, col);
    }
  }

  // Exact top-left highlight cells from avatarArt.tsx
  for (const [gx, gy] of [[4, 4], [5, 4], [3, 5], [3, 6]]) {
    r(headOx + gx * cell, headOy + gy * cell, cell, cell, PIXEL_LEAD_HI);
  }

  // Exact vertical pill eyes ([5..6, 7..9] and [9..10, 7..9]) with top-left white specular
  if (blinking) {
    r(headOx + 5 * cell, headOy + 8 * cell, 2 * cell, cell, PIXEL_LEAD_INK);
    r(headOx + 9 * cell, headOy + 8 * cell, 2 * cell, cell, PIXEL_LEAD_INK);
  } else {
    for (const ex of [5, 9]) {
      r(headOx + ex * cell, headOy + 7 * cell, 2 * cell, 3 * cell, PIXEL_LEAD_INK);
      r(headOx + ex * cell, headOy + 7 * cell, cell, cell, '#ffffff');
    }
  }

  // Compact navy commander jacket, coral tie, arms & shoes beneath the pixel-lead head
  r(14, 28, 20, 9, '#0C151D');
  r(15, 28, 18, 8, '#162635');
  r(21, 28, 6, 3, '#FFF3EC');
  r(23, 29, 2, 5, PIXEL_LEAD_BASE);
  r(23, 29, 1, 3, PIXEL_LEAD_HI);
  // Arms
  r(10, 29, 4, 4, '#0C151D');
  r(11, 30, 2, 2, '#162635');
  r(34, 29, 4, 4, '#0C151D');
  r(35, 30, 2, 2, '#162635');
  // Shoes
  r(16, 37, 6, 3, '#0C151D');
  r(26, 37, 6, 3, '#0C151D');
  r(17, 37, 4, 2, PIXEL_LEAD_SHADE);
  r(27, 37, 4, 2, PIXEL_LEAD_SHADE);

  return pixels;
}

export function drawPixels(
  ctx: Pick<CanvasRenderingContext2D, 'fillStyle' | 'fillRect'>,
  pixels: readonly Pixel[],
  ox: number,
  oy: number,
): void {
  const rx = Math.round(ox);
  const ry = Math.round(oy);
  for (let i = 0; i < pixels.length; i++) {
    const [x, y, w, h, color] = pixels[i];
    ctx.fillStyle = color;
    ctx.fillRect(rx + x, ry + y, w, h);
  }
}

export function drawSpeechBubble(
  ctx: Pick<CanvasRenderingContext2D, 'fillStyle' | 'fillRect'>,
  x: number,
  y: number,
  p: ScenePalette,
  accentColor: string,
  dotStep: number,
  tailSide: 'left' | 'right' | 'center' = 'center',
): void {
  const bx = Math.round(x);
  const by = Math.round(y);
  const bw = 20;
  const bh = 11;
  ctx.fillStyle = p.bubbleBorder;
  ctx.fillRect(bx + 1, by, bw - 2, 1);
  ctx.fillRect(bx + 1, by + bh - 1, bw - 2, 1);
  ctx.fillRect(bx, by + 1, 1, bh - 2);
  ctx.fillRect(bx + bw - 1, by + 1, 1, bh - 2);
  ctx.fillStyle = p.bubbleBg;
  ctx.fillRect(bx + 1, by + 1, bw - 2, bh - 2);

  // Tail
  const tx = tailSide === 'left' ? bx + 4 : tailSide === 'right' ? bx + bw - 7 : bx + 8;
  ctx.fillStyle = p.bubbleBorder;
  ctx.fillRect(tx, by + bh, 3, 2);
  ctx.fillStyle = p.bubbleBg;
  ctx.fillRect(tx + 1, by + bh - 1, 2, 2);

  // 3 animated typing dots
  for (let i = 0; i < 3; i++) {
    const activeDot = i === dotStep % 3;
    ctx.fillStyle = activeDot ? accentColor : p.bubbleBorder;
    ctx.fillRect(bx + 4 + i * 5, by + (activeDot ? 4 : 5), 2, 2);
  }
}
