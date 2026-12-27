import React from 'react';
import './V1CompanionMascot.css';
import type { CompanionOverlayMode, CompanionOverlayPhase } from './types';

export interface V1CompanionMascotProps {
  mode: Exclude<CompanionOverlayMode, 'hidden'>;
  phase?: CompanionOverlayPhase;
  dark?: boolean;
  showBuddies?: boolean;
  className?: string;
}

const INK = '#1F1B18';
const TERRA = '#E3876A';
const CHEEK = '#C9503F';
const BUDDY_FILL = '#26221F';
const BUDDY_STROKE_LIGHT = '#0E0C0B';
const BUDDY_STROKE_DARK = '#5B544E';
const CREAM = '#F4E9DD';

const HAND_SIZE = 16;

interface HandSpec {
  px: number;
  py: number;
  angle: number;
  animation?: string;
}

/**
 * Free-floating square block hand (no connecting arm), positioned in body-local
 * coordinates and rotated around its own center.
 */
function renderBlockHand(hand: HandSpec, side: 'left' | 'right', key: string): React.ReactNode {
  return (
    <g key={key} data-v1-hand={side} transform={`translate(${hand.px} ${hand.py})`}>
      <g
        className={hand.animation ? `${hand.animation} motion-reduce:animate-none` : undefined}
        transform={hand.animation ? undefined : `rotate(${hand.angle})`}
      >
        <rect
          x={-HAND_SIZE / 2}
          y={-HAND_SIZE / 2}
          width={HAND_SIZE}
          height={HAND_SIZE}
          rx={4}
          fill={TERRA}
          stroke={INK}
          strokeWidth={4}
          strokeLinejoin="round"
        />
      </g>
    </g>
  );
}

function renderEyes(
  mode: Exclude<CompanionOverlayMode, 'hidden'>,
  buddy: boolean,
): React.ReactNode {
  const color = buddy ? CREAM : INK;
  const dx = mode === 'dodging' ? -3.2 : 0;
  const dy = mode === 'dodging' ? -1.4 : 0;
  return [28, 72].map((x) => (
    <g key={x} transform={`translate(${x + dx} ${38 + dy})`}>
      {buddy ? (
        <ellipse rx={5.6} ry={7.6} fill={color} />
      ) : (
        <>
          <ellipse rx={7.6} ry={9.4} fill={color} />
          <circle cx={2.5} cy={-3.5} r={3} fill="#FFFFFF" />
          <circle cx={-2.7} cy={3.3} r={1.35} fill="#FFFFFF" />
        </>
      )}
    </g>
  ));
}

type Pose = 'idle' | 'observing' | 'acting' | 'dodging' | 'paused';

function renderV1Mouth(mode: Pose, buddy: boolean): React.ReactNode {
  const stroke = buddy ? CREAM : INK;
  const strokeWidth = buddy ? 2.8 : 3.4;
  // V1 agile smile arc mouth (no separate eye-cover branch per ISS-038 5A).
  const d =
    mode === 'paused'
      ? 'M44 60.5 Q50 63.2 56 60.5'
      : mode === 'dodging'
        ? 'M45.5 61 Q51 63.6 56 60'
        : mode === 'observing'
          ? 'M45.5 60.2 Q50 62.5 54.5 60.2'
          : mode === 'acting'
            ? 'M42 58.6 Q50 65.0 58 58.6'
            : 'M40.5 57.6 Q50 66.4 59.5 57.6';

  return (
    <path
      d={d}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

function poseHands(mode: Pose): [HandSpec, HandSpec] {
  switch (mode) {
    case 'observing':
      return [
        { px: -13, py: 50, angle: 12, animation: 'v1-anim-observe-hand-l' },
        { px: 113, py: 50, angle: -12, animation: 'v1-anim-observe-hand-r' },
      ];
    case 'acting':
      return [
        { px: 34, py: 92, angle: -8, animation: 'v1-anim-hand-type-a1' },
        { px: 110, py: 99, angle: 8, animation: 'v1-anim-hand-click-a1' },
      ];
    case 'dodging':
      // Tucked in and slightly tilted alongside the darting body.
      return [
        { px: -20, py: 60, angle: -12 },
        { px: 119, py: 68, angle: 10 },
      ];
    case 'paused':
      // Raised hands-off pause stance, well clear of the eyes.
      return [
        { px: -19, py: 28, angle: -14 },
        { px: 119, py: 28, angle: 14 },
      ];
    case 'idle':
      // Calm symmetric hover beside the lower body.
      return [
        { px: -19, py: 74, angle: 0, animation: 'v1-anim-idle-hand' },
        { px: 119, py: 74, angle: 0, animation: 'v1-anim-idle-hand' },
      ];
  }
}

/**
 * Authoritative V1 ("灵动微笑弧嘴 × 悬浮方块手") single-protagonist desktop
 * companion SVG illustration. Pure front-facing flat terracotta cube, zero
 * 3D side folds, zero top protrusions, zero long arms — just two floating
 * rounded square block hands.
 */
export const V1CompanionMascot: React.FC<V1CompanionMascotProps> = ({
  mode,
  phase,
  dark = false,
  showBuddies = false,
  className,
}) => {
  const deskStroke = dark ? '#D8D0C7' : INK;
  const kbFill = dark ? '#2E2A27' : '#FFFFFF';
  const buddyStroke = dark ? BUDDY_STROKE_DARK : BUDDY_STROKE_LIGHT;
  const bodyX = mode === 'dodging' ? 72 : 80;
  const pose = mode === 'working' ? (phase === 'observing' ? 'observing' : 'acting') : mode;
  const effectivePhase =
    pose === 'paused' ? (phase === 'emergency_stopped' ? phase : 'handover') : pose;
  const acting = pose === 'acting';
  const [leftHand, rightHand] = poseHands(pose);
  const bodyAnimation = acting
    ? 'v1-anim-acting-body'
    : pose === 'idle'
      ? 'v1-anim-idle-body'
      : undefined;

  return (
    <svg
      viewBox="0 0 260 176"
      role="img"
      aria-label={`AgenTeam V1 companion (${mode})`}
      data-v1-mascot-mode={mode}
      data-v1-mascot-phase={effectivePhase}
      className={`v1-mascot-svg ${className ?? ''}`}
    >
      {/* Desk baseline */}
      <line
        x1={22}
        y1={132}
        x2={238}
        y2={132}
        stroke={deskStroke}
        strokeWidth={2.6}
        strokeLinecap="round"
      />

      {/* Optional charcoal partner cubes (for hero/team showcase contexts) */}
      {showBuddies && (
        <>
          <g transform="translate(24 72) scale(0.54)">
            <rect
              x={0}
              y={0}
              width={100}
              height={90}
              rx={18}
              fill={BUDDY_FILL}
              stroke={buddyStroke}
              strokeWidth={4.5}
            />
            {renderEyes('idle', true)}
            {renderV1Mouth('idle', true)}
          </g>
          <g transform="translate(182 72) scale(0.54)">
            <rect
              x={0}
              y={0}
              width={100}
              height={90}
              rx={18}
              fill={BUDDY_FILL}
              stroke={buddyStroke}
              strokeWidth={4.5}
            />
            {renderEyes('idle', true)}
            {renderV1Mouth('idle', true)}
          </g>
        </>
      )}

      {/* Subtle mode cue */}
      {mode === 'dodging' && (
        <g stroke={TERRA} strokeWidth={2.4} strokeLinecap="round" opacity={0.85}>
          <line x1={194} y1={52} x2={212} y2={52} />
          <line x1={198} y1={64} x2={218} y2={64} />
          <line x1={194} y1={76} x2={208} y2={76} />
        </g>
      )}

      {mode === 'paused' && (
        <g transform="translate(130 16)" data-v1-pause-indicator>
          <rect
            x={-16}
            y={-10}
            width={32}
            height={22}
            rx={8}
            fill={kbFill}
            stroke={deskStroke}
            strokeWidth={2.2}
          />
          <rect x={-6.5} y={-4} width={4.2} height={10} rx={1.4} fill={deskStroke} />
          <rect x={2.3} y={-4} width={4.2} height={10} rx={1.4} fill={deskStroke} />
        </g>
      )}

      {/* V1 Protagonist: pure front-facing smooth terracotta cube, zero top protrusions */}
      <g transform={`translate(${bodyX} 40)`}>
        <g className={bodyAnimation}>
          <rect
            x={0}
            y={0}
            width={100}
            height={90}
            rx={18}
            fill={TERRA}
            stroke={INK}
            strokeWidth={4.5}
          />
          <ellipse cx={14.5} cy={52} rx={6.2} ry={3.4} fill={CHEEK} opacity={0.26} />
          <ellipse cx={85.5} cy={52} rx={6.2} ry={3.4} fill={CHEEK} opacity={0.26} />
          <g
            data-v1-eyes="true"
            className={pose === 'observing' ? 'v1-anim-observe-eyes' : undefined}
            transform={acting ? 'translate(1.6 3.2)' : undefined}
          >
            {renderEyes(mode, false)}
          </g>
          {renderV1Mouth(pose, false)}
        </g>
      </g>

      {/* Compact single-protagonist workstation keyboard + mouse (1B) */}
      <g>
        <rect
          x={95}
          y={141}
          width={70}
          height={16}
          rx={3}
          fill={kbFill}
          stroke={deskStroke}
          strokeWidth={2.2}
        />
        <g data-v1-active-keycaps="true">
          {[0, 1].map((row) =>
            [0, 1, 2, 3, 4, 5, 6, 7].map((col) => (
              <rect
                key={`${row}-${col}`}
                x={99.5 + col * 7.9}
                y={144 + row * 5.2}
                width={5.6}
                height={3.2}
                rx={0.8}
                fill="none"
                stroke={deskStroke}
                strokeWidth={1.1}
              />
            )),
          )}
          {acting &&
            (
              [
                [0, 1, 'v1-anim-key-a1-1 v1-rm-static-on'],
                [0, 3, 'v1-anim-key-a1-2'],
                [1, 2, 'v1-anim-key-a1-2 v1-rm-static-on'],
              ] as const
            ).map(([row, col, animation]) => (
              <rect
                key={`${row}-${col}`}
                data-v1-keycap={`${row}-${col}`}
                className={animation}
                x={99.5 + col * 7.9}
                y={144 + row * 5.2}
                width={5.6}
                height={3.2}
                rx={0.8}
                fill={TERRA}
                stroke={deskStroke}
                strokeWidth={1.1}
                opacity={0}
              />
            ))}
        </g>
        <rect x={179} y={139} width={18} height={22} rx={9} fill={kbFill} />
        {acting && (
          <path
            data-v1-mouse-lmb="true"
            className="v1-anim-lmb-a1 v1-rm-static-on"
            d="M 188 152 L 197 152 A 9 9 0 0 1 188 161 Z"
            fill={TERRA}
            opacity={0}
          />
        )}
        <rect
          x={179}
          y={139}
          width={18}
          height={22}
          rx={9}
          fill="none"
          stroke={deskStroke}
          strokeWidth={2.2}
        />
        <line
          x1={180}
          y1={152}
          x2={196}
          y2={152}
          stroke={deskStroke}
          strokeWidth={1.1}
          opacity={0.28}
        />
        <line
          data-v1-mouse-split="bottom-forward"
          x1={188}
          y1={152}
          x2={188}
          y2={161}
          stroke={deskStroke}
          strokeWidth={1.6}
        />
      </g>

      {/* Two floating square block hands (no arms), drawn above desk props */}
      <g transform={`translate(${bodyX} 40)`}>
        {renderBlockHand(leftHand, 'left', 'left')}
        {renderBlockHand(rightHand, 'right', 'right')}
      </g>
      {acting && (
        <g data-v1-mouse-ripple="true" transform="translate(193.5 157.5)">
          <circle
            className="v1-anim-ripple-a1-1 v1-rm-static-off"
            cx={0}
            cy={0}
            r={7.6}
            fill="none"
            stroke="#E3876A"
            strokeWidth={1.8}
            opacity={0}
          />
          <circle
            className="v1-anim-ripple-a1-2 v1-rm-static-off"
            cx={0}
            cy={0}
            r={5.2}
            fill="none"
            stroke="#E3876A"
            strokeWidth={1.5}
            opacity={0}
          />
          <g
            className="v1-static-rm-ticks"
            stroke="#E3876A"
            strokeWidth={2.1}
            strokeLinecap="round"
          >
            <line x1={5.5} y1={1.5} x2={9.5} y2={2.8} />
            <line x1={3.5} y1={4.8} x2={6.5} y2={8.2} />
            <line x1={-1.5} y1={5.5} x2={-1.0} y2={9.2} />
          </g>
        </g>
      )}
    </svg>
  );
};
