/**
 * Articulated Canvas2D rigs and the combat stage's feedback effects.
 *
 * Everything here is presentation. The engine (`src/engine/`) resolves a turn from the
 * contract alone; this module only decides how the result looks. Nothing in it feeds back
 * into damage, scoring or the replay, so a rig can be restyled without touching balance.
 *
 * Two rules shape the code:
 *
 * 1. **No `shadowBlur` in the frame loop.** Blur is expensive per draw call and this stage
 *    draws dozens of glows a frame. Every glow is a radial-gradient sprite rendered once
 *    into an offscreen canvas and then blitted with `drawImage` under `lighter`
 *    compositing, so the per-frame cost is a textured quad.
 * 2. **Nine named layers, always in the same order.** `drawRig` walks `RIG_LAYERS`, so
 *    depth ordering is a property of the module rather than of the order someone happened
 *    to write calls in.
 *
 * The geometry is a small skeleton: a pose produces joint positions, and the layers paint
 * armour over them. Poses are functions of `(action, progress, time)`, so the same call
 * always draws the same frame — which is what lets the stage be screenshotted and tested.
 */

import type { FeedbackRules } from '../../engine/rules';

// --- Palette ---------------------------------------------------------------

/**
 * Canvas cannot read CSS custom properties, so the palette is mirrored from
 * `styles/tokens.css`. `vectorRigs.test.ts` asserts that every entry here still appears in
 * the token file, so the two cannot drift silently.
 */
export const RIG_PALETTE = {
  ink: '#05060B',
  gutter: '#05060B',
  void: '#090B14',
  cream: '#F8F4E8',
  white: '#FFFFFF',
  ironRed: '#C4161C',
  ironRedDeep: '#7A0D12',
  ironGold: '#F2B632',
  ironGoldDeep: '#A9740F',
  arcCyan: '#5FE9FF',
  ultronSteel: '#93A1B8',
  ultronSteelDark: '#4A556B',
  ultronViolet: '#6C4FD0',
  ultronCrimson: '#FF3B5C',
  perfectGold: '#FFD24A',
  goodGreen: '#4ADE80',
  missRed: '#F87171',
  heatOrange: '#FF8A1F',
  panelBg: '#12162A',
} as const;

const INK: string = RIG_PALETTE.ink;

// --- Glow sprites ----------------------------------------------------------

/** The part of a canvas this module needs to render a sprite. */
export interface SpriteCanvas {
  width: number;
  height: number;
  getContext(contextId: '2d'): CanvasRenderingContext2D | null;
}

/** Creates an offscreen canvas, or returns null when the host cannot. */
export type CanvasFactory = (width: number, height: number) => SpriteCanvas | null;

/** A cache of pre-blurred glow sprites, keyed by colour and radius. */
export interface GlowSprites {
  /** The sprite for a glow, or null when the host cannot render one. */
  get(color: string, radius: number): CanvasImageSource | null;
  /** How many sprites are currently cached. */
  readonly size: number;
}

/** Expand `#RRGGBB` to `rgba(r, g, b, alpha)`. Unparseable input becomes transparent. */
export function hexToRgba(hex: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (match === null || match[1] === undefined) {
    return `rgba(0, 0, 0, ${String(alpha)})`;
  }
  const value = Number.parseInt(match[1], 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${String(r)}, ${String(g)}, ${String(b)}, ${String(alpha)})`;
}

/**
 * Build a glow-sprite cache.
 *
 * A sprite is drawn once, at a radius rounded to whole pixels so that a glow animated by
 * scaling does not allocate a new sprite per frame. The caller injects the canvas factory,
 * which keeps this module free of `document` and makes the cache testable in Node.
 */
export function createGlowSprites(factory: CanvasFactory): GlowSprites {
  const cache = new Map<string, CanvasImageSource>();

  return {
    get(color: string, radius: number): CanvasImageSource | null {
      const size = Math.max(2, Math.round(radius));
      const key = `${color}|${String(size)}`;
      const cached = cache.get(key);
      if (cached !== undefined) {
        return cached;
      }

      const canvas = factory(size * 2, size * 2);
      const context = canvas === null ? null : canvas.getContext('2d');
      if (canvas === null || context === null) {
        return null;
      }

      const gradient = context.createRadialGradient(size, size, 0, size, size, size);
      gradient.addColorStop(0, hexToRgba(color, 1));
      gradient.addColorStop(0.35, hexToRgba(color, 0.55));
      gradient.addColorStop(1, hexToRgba(color, 0));
      context.fillStyle = gradient;
      context.fillRect(0, 0, size * 2, size * 2);

      const sprite = canvas as unknown as CanvasImageSource;
      cache.set(key, sprite);
      return sprite;
    },
    get size(): number {
      return cache.size;
    },
  };
}

/** Canvas factory backed by the DOM, or null outside a browser. */
export function browserCanvasFactory(width: number, height: number): SpriteCanvas | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

let sharedSprites: GlowSprites | null = null;

/** The process-wide glow cache the stage uses. */
export function glowSprites(): GlowSprites {
  sharedSprites ??= createGlowSprites(browserCanvasFactory);
  return sharedSprites;
}

/** Blit one cached glow. A no-op when the host cannot render sprites. */
function glow(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  x: number,
  y: number,
  radius: number,
  color: string,
  alpha = 1,
): void {
  if (alpha <= 0 || radius <= 0) {
    return;
  }
  const sprite = sprites.get(color, radius);
  if (sprite === null) {
    return;
  }
  const operation = ctx.globalCompositeOperation;
  const baseAlpha = ctx.globalAlpha;
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = Math.min(1, alpha) * baseAlpha;
  ctx.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
  ctx.globalCompositeOperation = operation;
  ctx.globalAlpha = baseAlpha;
}

// --- Poses -----------------------------------------------------------------

/** What a rig is doing. Each action has one target pose; `progress` blends into it. */
export type RigAction = 'idle' | 'strike' | 'charge' | 'hit' | 'ko';

/** Everything a frame of a rig depends on. */
export interface RigPose {
  readonly action: RigAction;
  /** 0..1 through the current action. */
  readonly progress: number;
  /** Seconds since the rig appeared; drives breathing and hover. */
  readonly time: number;
  /** Hero tier 0..3. Tier 3 adds the aura layer's energy. */
  readonly tier: number;
  /** 0..1 white hit flash. */
  readonly flash: number;
}

/** Where a rig stands in the stage's logical space. */
export interface RigPlacement {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  /** 1 faces right, -1 faces left. Defaults to 1. */
  readonly facing?: 1 | -1;
}

/** The nine layers, back to front. `drawRig` always paints them in this order. */
export const RIG_LAYERS = [
  'aura',
  'ground_shadow',
  'back_limbs',
  'thrusters',
  'torso',
  'head',
  'front_limbs',
  'reactor_glow',
  'status_overlay',
] as const;

export type RigLayer = (typeof RIG_LAYERS)[number];

/** Every rig this module can draw. */
export const RIG_KINDS = ['iron_man_mk85', 'ultron_prime', 'repair_drone'] as const;
export type RigKind = (typeof RIG_KINDS)[number];

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Joint positions in rig space: origin at the ground under the figure, y up is negative. */
export interface Skeleton {
  readonly hip: Point;
  readonly chest: Point;
  readonly head: Point;
  readonly shoulderBack: Point;
  readonly elbowBack: Point;
  readonly handBack: Point;
  readonly shoulderFront: Point;
  readonly elbowFront: Point;
  readonly handFront: Point;
  readonly hipBack: Point;
  readonly kneeBack: Point;
  readonly footBack: Point;
  readonly hipFront: Point;
  readonly kneeFront: Point;
  readonly footFront: Point;
  /** How far the figure has lifted off the ground, in rig units. */
  readonly lift: number;
}

/** Joint angles in degrees. 0 points straight down; positive swings toward +x (forward). */
interface RigAngles {
  readonly lean: number;
  readonly crouch: number;
  readonly hover: number;
  readonly frontUpper: number;
  readonly frontFore: number;
  readonly backUpper: number;
  readonly backFore: number;
  readonly frontThigh: number;
  readonly frontShin: number;
  readonly backThigh: number;
  readonly backShin: number;
  readonly headTilt: number;
}

const IDLE_ANGLES: RigAngles = {
  lean: 3,
  crouch: 0,
  hover: 0,
  frontUpper: 12,
  frontFore: 30,
  backUpper: -10,
  backFore: 12,
  frontThigh: 10,
  frontShin: -4,
  backThigh: -12,
  backShin: 6,
  headTilt: 0,
};

const ACTION_ANGLES: Readonly<Record<Exclude<RigAction, 'idle'>, RigAngles>> = {
  strike: {
    lean: 16,
    crouch: 10,
    hover: 0,
    frontUpper: 82,
    frontFore: 96,
    backUpper: -38,
    backFore: -20,
    frontThigh: 26,
    frontShin: -14,
    backThigh: -30,
    backShin: 10,
    headTilt: -4,
  },
  charge: {
    lean: -6,
    crouch: 4,
    hover: 22,
    frontUpper: 68,
    frontFore: 84,
    backUpper: 62,
    backFore: 80,
    frontThigh: 4,
    frontShin: -22,
    backThigh: -6,
    backShin: -14,
    headTilt: -6,
  },
  hit: {
    lean: -18,
    crouch: 6,
    hover: 0,
    frontUpper: -30,
    frontFore: -50,
    backUpper: -44,
    backFore: -66,
    frontThigh: -6,
    frontShin: 12,
    backThigh: -24,
    backShin: 18,
    headTilt: -18,
  },
  ko: {
    lean: 62,
    crouch: 60,
    hover: 0,
    frontUpper: 40,
    frontFore: 70,
    backUpper: 20,
    backFore: 50,
    frontThigh: 70,
    frontShin: 30,
    backThigh: 50,
    backShin: 60,
    headTilt: 30,
  },
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function smoothstep(value: number): number {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, weight: number): number {
  return a + (b - a) * weight;
}

/** The pose angles for a frame: idle breathing plus the action blended in. */
export function poseAngles(pose: RigPose): RigAngles {
  const breath = Math.sin(pose.time * 2.4);
  const sway = Math.sin(pose.time * 1.7 + 0.8);
  const idle: RigAngles = {
    ...IDLE_ANGLES,
    crouch: IDLE_ANGLES.crouch + breath * 1.5,
    lean: IDLE_ANGLES.lean + breath * 1.2,
    frontFore: IDLE_ANGLES.frontFore + sway * 3,
    backFore: IDLE_ANGLES.backFore - sway * 3,
    headTilt: IDLE_ANGLES.headTilt + sway * 1.5,
  };

  if (pose.action === 'idle') {
    return idle;
  }

  const target = ACTION_ANGLES[pose.action];
  const weight = smoothstep(pose.progress);
  return {
    lean: lerp(idle.lean, target.lean, weight),
    crouch: lerp(idle.crouch, target.crouch, weight),
    hover: lerp(idle.hover, target.hover, weight),
    frontUpper: lerp(idle.frontUpper, target.frontUpper, weight),
    frontFore: lerp(idle.frontFore, target.frontFore, weight),
    backUpper: lerp(idle.backUpper, target.backUpper, weight),
    backFore: lerp(idle.backFore, target.backFore, weight),
    frontThigh: lerp(idle.frontThigh, target.frontThigh, weight),
    frontShin: lerp(idle.frontShin, target.frontShin, weight),
    backThigh: lerp(idle.backThigh, target.backThigh, weight),
    backShin: lerp(idle.backShin, target.backShin, weight),
    headTilt: lerp(idle.headTilt, target.headTilt, weight),
  };
}

/** Proportions of a humanoid rig, in rig units. */
interface Proportions {
  readonly hipHeight: number;
  readonly torso: number;
  readonly shoulderWidth: number;
  readonly hipWidth: number;
  readonly upperArm: number;
  readonly foreArm: number;
  readonly thigh: number;
  readonly shin: number;
  readonly neck: number;
  readonly headRadius: number;
}

const IRON_PROPORTIONS: Proportions = {
  hipHeight: 112,
  torso: 62,
  shoulderWidth: 44,
  hipWidth: 24,
  upperArm: 36,
  foreArm: 34,
  thigh: 52,
  shin: 54,
  neck: 16,
  headRadius: 19,
};

const ULTRON_PROPORTIONS: Proportions = {
  hipHeight: 124,
  torso: 70,
  shoulderWidth: 54,
  hipWidth: 28,
  upperArm: 40,
  foreArm: 38,
  thigh: 58,
  shin: 60,
  neck: 20,
  headRadius: 18,
};

function polar(from: Point, degrees: number, length: number): Point {
  const radians = (degrees * Math.PI) / 180;
  return {
    x: from.x + Math.sin(radians) * length,
    y: from.y + Math.cos(radians) * length,
  };
}

function rotateAround(point: Point, centre: Point, degrees: number): Point {
  const radians = (degrees * Math.PI) / 180;
  const dx = point.x - centre.x;
  const dy = point.y - centre.y;
  return {
    x: centre.x + dx * Math.cos(radians) - dy * Math.sin(radians),
    y: centre.y + dx * Math.sin(radians) + dy * Math.cos(radians),
  };
}

/** Solve the joint positions for a frame. */
export function buildSkeleton(pose: RigPose, proportions: Proportions): Skeleton {
  const angles = poseAngles(pose);
  const hip: Point = { x: 0, y: -(proportions.hipHeight - angles.crouch + angles.hover) };

  const torsoBase: Point = { x: hip.x, y: hip.y - proportions.torso };
  const chest = rotateAround(torsoBase, hip, angles.lean);
  const headBase: Point = { x: chest.x, y: chest.y - proportions.neck - proportions.headRadius };
  const head = rotateAround(headBase, chest, angles.lean + angles.headTilt);

  const halfShoulder = proportions.shoulderWidth / 2;
  const shoulderFront = rotateAround({ x: chest.x + halfShoulder, y: chest.y + 6 }, chest, angles.lean);
  const shoulderBack = rotateAround({ x: chest.x - halfShoulder, y: chest.y + 6 }, chest, angles.lean);

  const halfHip = proportions.hipWidth / 2;
  const hipFront: Point = { x: hip.x + halfHip, y: hip.y };
  const hipBack: Point = { x: hip.x - halfHip, y: hip.y };

  return {
    hip,
    chest,
    head,
    shoulderFront,
    elbowFront: polar(shoulderFront, angles.frontUpper, proportions.upperArm),
    handFront: polar(
      polar(shoulderFront, angles.frontUpper, proportions.upperArm),
      angles.frontFore,
      proportions.foreArm,
    ),
    shoulderBack,
    elbowBack: polar(shoulderBack, angles.backUpper, proportions.upperArm),
    handBack: polar(
      polar(shoulderBack, angles.backUpper, proportions.upperArm),
      angles.backFore,
      proportions.foreArm,
    ),
    hipFront,
    kneeFront: polar(hipFront, angles.frontThigh, proportions.thigh),
    footFront: polar(
      polar(hipFront, angles.frontThigh, proportions.thigh),
      angles.frontShin,
      proportions.shin,
    ),
    hipBack,
    kneeBack: polar(hipBack, angles.backThigh, proportions.thigh),
    footBack: polar(
      polar(hipBack, angles.backThigh, proportions.thigh),
      angles.backShin,
      proportions.shin,
    ),
    lift: angles.hover,
  };
}

// --- Drawing helpers -------------------------------------------------------

/** Fill and ink the current path. Stroking first hides seams between subpaths. */
function paint(ctx: CanvasRenderingContext2D, fill: string, inkWidth = 3): void {
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.lineWidth = inkWidth * 2;
  ctx.strokeStyle = INK;
  ctx.stroke();
  ctx.fillStyle = fill;
  ctx.fill();
}

function polygon(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
  const first = points[0];
  if (first === undefined) {
    return;
  }
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (const point of points.slice(1)) {
    ctx.lineTo(point.x, point.y);
  }
  ctx.closePath();
}

/** A tapered limb segment with round caps, as one path. */
function limbPath(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  widthFrom: number,
  widthTo: number,
): void {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const nx = -dy / length;
  const ny = dx / length;
  const a = widthFrom / 2;
  const b = widthTo / 2;

  ctx.beginPath();
  ctx.moveTo(from.x + nx * a, from.y + ny * a);
  ctx.lineTo(to.x + nx * b, to.y + ny * b);
  ctx.lineTo(to.x - nx * b, to.y - ny * b);
  ctx.lineTo(from.x - nx * a, from.y - ny * a);
  ctx.closePath();
  ctx.moveTo(from.x + a, from.y);
  ctx.arc(from.x, from.y, a, 0, Math.PI * 2);
  ctx.moveTo(to.x + b, to.y);
  ctx.arc(to.x, to.y, b, 0, Math.PI * 2);
}

function disc(ctx: CanvasRenderingContext2D, centre: Point, radius: number, fill: string, inkWidth = 3): void {
  ctx.beginPath();
  ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2);
  paint(ctx, fill, inkWidth);
}

// --- Humanoid layers -------------------------------------------------------

/** Per-rig styling shared by the humanoid layer painters. */
interface HumanoidStyle {
  readonly kind: 'iron_man_mk85' | 'ultron_prime';
  readonly proportions: Proportions;
  readonly primary: string;
  readonly primaryDark: string;
  readonly secondary: string;
  readonly secondaryDark: string;
  readonly energy: string;
  readonly thruster: string;
}

const IRON_STYLE: HumanoidStyle = {
  kind: 'iron_man_mk85',
  proportions: IRON_PROPORTIONS,
  primary: RIG_PALETTE.ironRed,
  primaryDark: RIG_PALETTE.ironRedDeep,
  secondary: RIG_PALETTE.ironGold,
  secondaryDark: RIG_PALETTE.ironGoldDeep,
  energy: RIG_PALETTE.arcCyan,
  thruster: RIG_PALETTE.arcCyan,
};

const ULTRON_STYLE: HumanoidStyle = {
  kind: 'ultron_prime',
  proportions: ULTRON_PROPORTIONS,
  primary: RIG_PALETTE.ultronSteel,
  primaryDark: RIG_PALETTE.ultronSteelDark,
  secondary: RIG_PALETTE.ultronViolet,
  secondaryDark: RIG_PALETTE.ultronSteelDark,
  energy: RIG_PALETTE.ultronCrimson,
  thruster: RIG_PALETTE.ultronViolet,
};

function paintArm(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton, front: boolean): void {
  const shoulder = front ? skeleton.shoulderFront : skeleton.shoulderBack;
  const elbow = front ? skeleton.elbowFront : skeleton.elbowBack;
  const hand = front ? skeleton.handFront : skeleton.handBack;
  const upper = front ? style.primary : style.primaryDark;
  const fore = front ? style.secondary : style.secondaryDark;

  limbPath(ctx, shoulder, elbow, 17, 14);
  paint(ctx, upper);
  limbPath(ctx, elbow, hand, 14, 12);
  paint(ctx, fore);
  // Shoulder pauldron and gauntlet cuff.
  disc(ctx, shoulder, 11, fore);
  disc(ctx, hand, 8, upper, 2.5);
}

function paintLeg(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton, front: boolean): void {
  const hip = front ? skeleton.hipFront : skeleton.hipBack;
  const knee = front ? skeleton.kneeFront : skeleton.kneeBack;
  const foot = front ? skeleton.footFront : skeleton.footBack;
  const thigh = front ? style.primary : style.primaryDark;
  const shin = front ? style.secondary : style.secondaryDark;

  limbPath(ctx, hip, knee, 21, 16);
  paint(ctx, thigh);
  limbPath(ctx, knee, foot, 16, 13);
  paint(ctx, shin);
  disc(ctx, knee, 8, thigh, 2.5);

  // Boot: a wedge pointing forward, so the figure has a readable stance.
  polygon(ctx, [
    { x: foot.x - 9, y: foot.y - 6 },
    { x: foot.x + 12, y: foot.y - 4 },
    { x: foot.x + 20, y: foot.y + 7 },
    { x: foot.x - 10, y: foot.y + 7 },
  ]);
  paint(ctx, thigh);
}

function paintAura(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
): void {
  if (pose.tier < 3) {
    return;
  }
  // Tier 3: energy tongues rising behind the armour, with a soft floor glow.
  const tongues = 6;
  for (let index = 0; index < tongues; index += 1) {
    const phase = pose.time * 3 + index * 1.7;
    const height = 70 + 34 * Math.sin(phase);
    const x = skeleton.hip.x - 44 + index * 17;
    const sway = 8 * Math.sin(phase * 0.7);
    polygon(ctx, [
      { x: x - 11, y: skeleton.hip.y + 30 },
      { x: x + sway, y: skeleton.hip.y + 30 - height },
      { x: x + 11, y: skeleton.hip.y + 30 },
    ]);
    ctx.globalAlpha = 0.42;
    ctx.fillStyle = index % 2 === 0 ? style.energy : RIG_PALETTE.ironGold;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  glow(ctx, sprites, skeleton.chest.x, skeleton.chest.y + 20, 130, style.energy, 0.3);
}

function paintGroundShadow(ctx: CanvasRenderingContext2D, skeleton: Skeleton, width: number): void {
  const scale = Math.max(0.45, 1 - skeleton.lift / 90);
  ctx.beginPath();
  ctx.ellipse(skeleton.hip.x, 4, width * scale, 9 * scale, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(5, 6, 11, 0.6)';
  ctx.fill();
}

function paintThrusters(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
): void {
  const thrust = pose.action === 'charge' ? 1 : pose.action === 'strike' ? 0.55 : 0.22;
  const flicker = 0.85 + 0.15 * Math.sin(pose.time * 31);
  for (const foot of [skeleton.footBack, skeleton.footFront]) {
    const length = (26 + 46 * thrust) * flicker;
    polygon(ctx, [
      { x: foot.x - 8, y: foot.y + 5 },
      { x: foot.x, y: foot.y + 5 + length },
      { x: foot.x + 8, y: foot.y + 5 },
    ]);
    ctx.fillStyle = hexToRgba(style.thruster, 0.55);
    ctx.fill();
    glow(ctx, sprites, foot.x, foot.y + 8, 20 + 16 * thrust, style.thruster, 0.5 + 0.4 * thrust);
  }
}

function paintIronTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = IRON_PROPORTIONS.shoulderWidth / 2 + 8;

  // Pelvis.
  polygon(ctx, [
    { x: hip.x - 15, y: hip.y - 6 },
    { x: hip.x + 15, y: hip.y - 6 },
    { x: hip.x + 11, y: hip.y + 12 },
    { x: hip.x - 11, y: hip.y + 12 },
  ]);
  paint(ctx, style.primaryDark);

  // Abdomen plates.
  polygon(ctx, [
    { x: hip.x - 13, y: hip.y - 6 },
    { x: hip.x + 13, y: hip.y - 6 },
    { x: chest.x + 17, y: chest.y + 24 },
    { x: chest.x - 17, y: chest.y + 24 },
  ]);
  paint(ctx, style.secondaryDark);

  // Chest plate: wide at the shoulders, tapering to the reactor.
  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 6 },
    { x: chest.x + spread, y: chest.y - 6 },
    { x: chest.x + 21, y: chest.y + 26 },
    { x: chest.x - 21, y: chest.y + 26 },
  ]);
  paint(ctx, style.primary);

  // Gold collar and pecs.
  polygon(ctx, [
    { x: chest.x - spread + 4, y: chest.y - 6 },
    { x: chest.x + spread - 4, y: chest.y - 6 },
    { x: chest.x + 13, y: chest.y + 6 },
    { x: chest.x - 13, y: chest.y + 6 },
  ]);
  paint(ctx, style.secondary, 2.5);

  // The arc reactor: an inverted triangle set into the sternum.
  polygon(ctx, [
    { x: chest.x - 11, y: chest.y + 8 },
    { x: chest.x + 11, y: chest.y + 8 },
    { x: chest.x, y: chest.y + 26 },
  ]);
  paint(ctx, RIG_PALETTE.cream, 2.5);
}

function paintUltronTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = ULTRON_PROPORTIONS.shoulderWidth / 2 + 9;

  polygon(ctx, [
    { x: hip.x - 17, y: hip.y - 8 },
    { x: hip.x + 17, y: hip.y - 8 },
    { x: hip.x + 12, y: hip.y + 14 },
    { x: hip.x - 12, y: hip.y + 14 },
  ]);
  paint(ctx, style.primaryDark);

  // Exposed ribcage: a narrow spine with alternating ribs.
  polygon(ctx, [
    { x: hip.x - 9, y: hip.y - 8 },
    { x: hip.x + 9, y: hip.y - 8 },
    { x: chest.x + 12, y: chest.y + 26 },
    { x: chest.x - 12, y: chest.y + 26 },
  ]);
  paint(ctx, style.secondaryDark);

  for (let rib = 0; rib < 3; rib += 1) {
    const t = (rib + 0.5) / 3;
    const y = lerp(chest.y + 26, hip.y - 8, t);
    const half = lerp(12, 9, t) + 5;
    const x = lerp(chest.x, hip.x, t);
    ctx.beginPath();
    ctx.moveTo(x - half, y);
    ctx.lineTo(x + half, y);
    ctx.lineWidth = 3;
    ctx.strokeStyle = style.primary;
    ctx.stroke();
  }

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 8 },
    { x: chest.x + spread, y: chest.y - 8 },
    { x: chest.x + 22, y: chest.y + 28 },
    { x: chest.x - 22, y: chest.y + 28 },
  ]);
  paint(ctx, style.primary);

  // Chest core housing.
  disc(ctx, { x: chest.x, y: chest.y + 12 }, 10, style.primaryDark, 2.5);
}

function paintIronHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = IRON_PROPORTIONS.headRadius;

  disc(ctx, head, r, style.primary);

  // Faceplate.
  polygon(ctx, [
    { x: head.x - r + 4, y: head.y - 8 },
    { x: head.x + r - 2, y: head.y - 10 },
    { x: head.x + r - 3, y: head.y + 8 },
    { x: head.x + 2, y: head.y + r - 1 },
    { x: head.x - r + 5, y: head.y + 8 },
  ]);
  paint(ctx, style.secondary, 2.5);

  // Eye slits.
  ctx.fillStyle = RIG_PALETTE.cream;
  ctx.fillRect(head.x - 6, head.y - 3, 8, 3.5);
  ctx.fillRect(head.x + 4, head.y - 4, 8, 3.5);
}

function paintUltronHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = ULTRON_PROPORTIONS.headRadius;

  // Antennae fins.
  polygon(ctx, [
    { x: head.x - 12, y: head.y - 12 },
    { x: head.x - 22, y: head.y - 34 },
    { x: head.x - 6, y: head.y - 16 },
  ]);
  paint(ctx, style.primaryDark, 2);
  polygon(ctx, [
    { x: head.x + 8, y: head.y - 14 },
    { x: head.x + 20, y: head.y - 36 },
    { x: head.x + 13, y: head.y - 12 },
  ]);
  paint(ctx, style.primaryDark, 2);

  // Skull: a narrow jaw under a domed brow.
  polygon(ctx, [
    { x: head.x - r, y: head.y - 6 },
    { x: head.x - 8, y: head.y - r },
    { x: head.x + 9, y: head.y - r },
    { x: head.x + r, y: head.y - 4 },
    { x: head.x + 13, y: head.y + 12 },
    { x: head.x + 6, y: head.y + r + 4 },
    { x: head.x - 8, y: head.y + r + 2 },
    { x: head.x - 14, y: head.y + 10 },
  ]);
  paint(ctx, style.primary);

  // Jaw seam and teeth.
  ctx.beginPath();
  ctx.moveTo(head.x - 11, head.y + 9);
  ctx.lineTo(head.x + 10, head.y + 10);
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = INK;
  ctx.stroke();
  for (let tooth = -8; tooth <= 8; tooth += 4) {
    ctx.beginPath();
    ctx.moveTo(head.x + tooth, head.y + 10);
    ctx.lineTo(head.x + tooth, head.y + 16);
    ctx.stroke();
  }

  // Eye sockets.
  ctx.fillStyle = INK;
  ctx.fillRect(head.x - 9, head.y - 4, 8, 5);
  ctx.fillRect(head.x + 2, head.y - 5, 9, 5);
}

function paintReactorGlow(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
): void {
  const pulse = 0.75 + 0.25 * Math.sin(pose.time * 5);
  const charged = pose.action === 'charge' ? 1 : pose.action === 'strike' ? 0.6 : 0;

  const reactor = { x: skeleton.chest.x, y: skeleton.chest.y + 14 };
  glow(ctx, sprites, reactor.x, reactor.y, 26 + 18 * charged, style.energy, pulse);
  glow(ctx, sprites, reactor.x, reactor.y, 9, RIG_PALETTE.white, pulse);

  // Eyes.
  glow(ctx, sprites, skeleton.head.x, skeleton.head.y - 2, 12, style.energy, 0.7 * pulse);

  // Palm repulsors light up while striking or charging.
  if (charged > 0) {
    glow(ctx, sprites, skeleton.handFront.x, skeleton.handFront.y, 22 + 20 * charged, style.energy, charged);
    glow(ctx, sprites, skeleton.handFront.x, skeleton.handFront.y, 8, RIG_PALETTE.white, charged);
  }
}

function paintStatusOverlay(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
): void {
  if (pose.flash <= 0) {
    return;
  }
  const alpha = clamp01(pose.flash);
  glow(ctx, sprites, skeleton.chest.x, skeleton.chest.y + 30, 120, RIG_PALETTE.white, alpha * 0.85);
  ctx.beginPath();
  ctx.arc(skeleton.head.x, skeleton.head.y, style.proportions.headRadius + 2, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = hexToRgba(RIG_PALETTE.white, alpha);
  ctx.stroke();
}

/** One layer painter: it receives a context already in rig space. */
type LayerPainter = (
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
) => void;

function humanoidLayers(): Readonly<Record<RigLayer, LayerPainter>> {
  return {
    aura: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintAura(ctx, sprites, rigStyle, skeleton, pose);
    },
    ground_shadow: (ctx, _sprites, rigStyle, skeleton) => {
      paintGroundShadow(ctx, skeleton, rigStyle.proportions.shoulderWidth * 1.1);
    },
    back_limbs: (ctx, _sprites, rigStyle, skeleton) => {
      paintLeg(ctx, rigStyle, skeleton, false);
      paintArm(ctx, rigStyle, skeleton, false);
    },
    thrusters: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintThrusters(ctx, sprites, rigStyle, skeleton, pose);
    },
    torso: (ctx, _sprites, rigStyle, skeleton) => {
      if (rigStyle.kind === 'iron_man_mk85') {
        paintIronTorso(ctx, rigStyle, skeleton);
      } else {
        paintUltronTorso(ctx, rigStyle, skeleton);
      }
    },
    head: (ctx, _sprites, rigStyle, skeleton) => {
      if (rigStyle.kind === 'iron_man_mk85') {
        paintIronHead(ctx, rigStyle, skeleton);
      } else {
        paintUltronHead(ctx, rigStyle, skeleton);
      }
    },
    front_limbs: (ctx, _sprites, rigStyle, skeleton) => {
      paintLeg(ctx, rigStyle, skeleton, true);
      paintArm(ctx, rigStyle, skeleton, true);
    },
    reactor_glow: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintReactorGlow(ctx, sprites, rigStyle, skeleton, pose);
    },
    status_overlay: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintStatusOverlay(ctx, sprites, rigStyle, skeleton, pose);
    },
  };
}

// --- Repair drone ----------------------------------------------------------

/** Hover height of a drone above its ground point, in rig units. */
export function droneAltitude(pose: RigPose): number {
  const bob = Math.sin(pose.time * 3.1) * 5;
  if (pose.action === 'ko') {
    return lerp(64, 6, smoothstep(pose.progress));
  }
  if (pose.action === 'hit') {
    return 64 + bob - 14 * Math.sin(clamp01(pose.progress) * Math.PI);
  }
  return 64 + bob;
}

function droneBodyCentre(pose: RigPose): Point {
  return { x: 0, y: -droneAltitude(pose) };
}

function paintDroneClaw(ctx: CanvasRenderingContext2D, centre: Point, pose: RigPose, front: boolean): void {
  const reach = pose.action === 'strike' ? 30 : 12;
  const side = front ? 1 : -1;
  const swing = Math.sin(pose.time * 2.6 + (front ? 0 : 1.4)) * 5;
  const elbow: Point = { x: centre.x + side * 24, y: centre.y + 14 + swing };
  const wrist: Point = { x: elbow.x + side * (6 + reach), y: elbow.y + 12 - reach * 0.4 };

  limbPath(ctx, centre, elbow, 8, 6);
  paint(ctx, RIG_PALETTE.ultronSteelDark, 2);
  limbPath(ctx, elbow, wrist, 6, 5);
  paint(ctx, RIG_PALETTE.ultronSteel, 2);

  // Two-pronged claw.
  polygon(ctx, [
    { x: wrist.x, y: wrist.y },
    { x: wrist.x + side * 12, y: wrist.y - 7 },
    { x: wrist.x + side * 6, y: wrist.y },
    { x: wrist.x + side * 12, y: wrist.y + 7 },
  ]);
  paint(ctx, RIG_PALETTE.ultronViolet, 2);
}

function droneLayers(): Readonly<Record<RigLayer, LayerPainter>> {
  return {
    aura: (ctx, sprites, _rigStyle, _skeleton, pose) => {
      const centre = droneBodyCentre(pose);
      glow(ctx, sprites, centre.x, centre.y, 70, RIG_PALETTE.ultronViolet, 0.25);
    },
    ground_shadow: (ctx, _sprites, _rigStyle, _skeleton, pose) => {
      const altitude = droneAltitude(pose);
      const scale = Math.max(0.4, 1 - altitude / 160);
      ctx.beginPath();
      ctx.ellipse(0, 4, 30 * scale, 6 * scale, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(5, 6, 11, 0.55)';
      ctx.fill();
    },
    back_limbs: (ctx, _sprites, _rigStyle, _skeleton, pose) => {
      paintDroneClaw(ctx, droneBodyCentre(pose), pose, false);
    },
    thrusters: (ctx, sprites, _rigStyle, _skeleton, pose) => {
      const centre = droneBodyCentre(pose);
      const flicker = 0.8 + 0.2 * Math.sin(pose.time * 27);
      ctx.beginPath();
      ctx.ellipse(centre.x, centre.y + 22, 18, 5 * flicker, 0, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(RIG_PALETTE.ultronViolet, 0.7);
      ctx.fill();
      glow(ctx, sprites, centre.x, centre.y + 24, 26, RIG_PALETTE.ultronViolet, 0.7);
    },
    torso: (ctx, _sprites, _rigStyle, _skeleton, pose) => {
      const centre = droneBodyCentre(pose);
      // Armour shell.
      ctx.beginPath();
      ctx.arc(centre.x, centre.y, 24, 0, Math.PI * 2);
      paint(ctx, RIG_PALETTE.ultronSteel);
      // Equator band.
      ctx.beginPath();
      ctx.ellipse(centre.x, centre.y + 3, 24, 7, 0, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = INK;
      ctx.stroke();
      ctx.fillStyle = RIG_PALETTE.ultronSteelDark;
      ctx.fill();
    },
    head: (ctx, _sprites, _rigStyle, _skeleton, pose) => {
      const centre = droneBodyCentre(pose);
      // Sensor dome.
      ctx.beginPath();
      ctx.arc(centre.x + 6, centre.y - 5, 12, 0, Math.PI * 2);
      paint(ctx, INK, 2);
      // Antenna.
      ctx.beginPath();
      ctx.moveTo(centre.x - 12, centre.y - 20);
      ctx.lineTo(centre.x - 18, centre.y - 38);
      ctx.lineWidth = 3;
      ctx.strokeStyle = RIG_PALETTE.ultronSteel;
      ctx.stroke();
    },
    front_limbs: (ctx, _sprites, _rigStyle, _skeleton, pose) => {
      paintDroneClaw(ctx, droneBodyCentre(pose), pose, true);
    },
    reactor_glow: (ctx, sprites, _rigStyle, _skeleton, pose) => {
      const centre = droneBodyCentre(pose);
      const pulse = 0.7 + 0.3 * Math.sin(pose.time * 6);
      const eye = { x: centre.x + 6, y: centre.y - 5 };
      glow(ctx, sprites, eye.x, eye.y, 16, RIG_PALETTE.ultronCrimson, pulse);
      glow(ctx, sprites, eye.x, eye.y, 5, RIG_PALETTE.white, pulse);
      if (pose.action === 'strike') {
        const reach = smoothstep(pose.progress);
        glow(ctx, sprites, centre.x + 40, centre.y + 16, 14 + 16 * reach, RIG_PALETTE.ultronCrimson, reach);
      }
    },
    status_overlay: (ctx, sprites, _rigStyle, _skeleton, pose) => {
      if (pose.flash <= 0) {
        return;
      }
      const centre = droneBodyCentre(pose);
      glow(ctx, sprites, centre.x, centre.y, 56, RIG_PALETTE.white, clamp01(pose.flash) * 0.85);
    },
  };
}

// --- Rig table and entry point ---------------------------------------------

/** Every rig's nine layers, built once. */
export const RIGS: Readonly<Record<RigKind, Readonly<Record<RigLayer, LayerPainter>>>> = {
  iron_man_mk85: humanoidLayers(),
  ultron_prime: humanoidLayers(),
  repair_drone: droneLayers(),
};

/** How tall a rig stands, in rig units. Used to lay out the stage. */
export function rigHeight(kind: RigKind): number {
  if (kind === 'repair_drone') {
    return 100;
  }
  return kind === 'iron_man_mk85' ? 236 : 262;
}

/**
 * Draw one frame of a rig.
 *
 * The nine layers are painted in `RIG_LAYERS` order, back to front. The caller owns the
 * context's transform: this function saves, translates, scales and mirrors into rig space
 * and restores, so nothing leaks into the next draw.
 */
export function drawRig(
  ctx: CanvasRenderingContext2D,
  kind: RigKind,
  pose: RigPose,
  placement: RigPlacement,
  sprites: GlowSprites,
): void {
  const layers = RIGS[kind];
  const style: HumanoidStyle = kind === 'iron_man_mk85' ? IRON_STYLE : ULTRON_STYLE;
  const skeleton = buildSkeleton(pose, style.proportions);

  ctx.save();
  ctx.translate(placement.x, placement.y);
  ctx.scale(placement.scale * (placement.facing ?? 1), placement.scale);

  for (const layer of RIG_LAYERS) {
    ctx.save();
    layers[layer](ctx, sprites, style, skeleton, pose);
    ctx.restore();
  }

  ctx.restore();
}

// --- Stage feedback --------------------------------------------------------

/** The comic onomatopoeia the stage can shout. */
export const ONOMATOPOEIA = ['ZAP-POW!', 'CRAAACK!', 'CLANG!'] as const;
export type OnomatopoeiaWord = (typeof ONOMATOPOEIA)[number];

/** One floating number or status word. */
interface NumberPopup {
  readonly kind: 'damage' | 'crit' | 'blocked' | 'heal';
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly drift: number;
  ageMs: number;
}

/** One onomatopoeia burst. */
interface WordPopup {
  readonly word: OnomatopoeiaWord;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  ageMs: number;
}

/** Deterministic pseudo-noise in [-1, 1]; no ambient random source. */
function noise(index: number, salt: number): number {
  const raw = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return (raw - Math.floor(raw)) * 2 - 1;
}

const DISPLAY_FONT_FALLBACK = "'Bangers', Impact, 'Arial Narrow Bold', sans-serif";

let displayFont: string | null = null;

/** The display font stack, read once from the design tokens when the DOM allows it. */
export function displayFontStack(): string {
  if (displayFont === null) {
    displayFont = DISPLAY_FONT_FALLBACK;
    if (typeof document !== 'undefined') {
      const declared = getComputedStyle(document.documentElement)
        .getPropertyValue('--font-display')
        .trim();
      if (declared.length > 0) {
        displayFont = declared;
      }
    }
  }
  return displayFont;
}

function easeOutBack(value: number): number {
  const t = clamp01(value);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

/**
 * Hitstop, screen shake, floating damage numbers and comic onomatopoeia.
 *
 * One director owns all four because they share a clock: hitstop freezes the popups and
 * the shake along with everything else, which is what makes a hit read as a hit. Every
 * duration comes from `timing.feedback` in the contract.
 */
export class VfxDirector {
  private readonly feedback: FeedbackRules;
  private numbers: NumberPopup[] = [];
  private words: WordPopup[] = [];
  private hitstopMs = 0;
  private shakeMs = 0;
  private shakeScale = 1;
  private shakeStep = 0;

  constructor(feedback: FeedbackRules) {
    this.feedback = feedback;
  }

  /** Freeze the stage for a hit. A critical hit holds longer. */
  hitstop(crit: boolean): void {
    this.hitstopMs = Math.max(
      this.hitstopMs,
      crit ? this.feedback.hitstop_crit_ms : this.feedback.hitstop_ms,
    );
  }

  /** Kick the camera. `scale` multiplies the contract's amplitude. */
  shake(scale = 1): void {
    this.shakeScale = Math.max(this.shakeScale, scale);
    this.shakeMs = this.feedback.shake_decay_ms;
  }

  /** Spawn a floating number. A critical hit is drawn larger and in gold. */
  damage(
    x: number,
    y: number,
    amount: number,
    options: { readonly crit?: boolean; readonly blocked?: boolean; readonly heal?: boolean } = {},
  ): void {
    const kind: NumberPopup['kind'] = options.heal === true
      ? 'heal'
      : options.blocked === true
        ? 'blocked'
        : options.crit === true
          ? 'crit'
          : 'damage';
    const text = kind === 'blocked' ? `BLOCKED ${String(amount)}` : String(amount);
    this.numbers.push({
      kind,
      text,
      x,
      y,
      drift: noise(this.numbers.length + this.shakeStep, 1.3) * 14,
      ageMs: 0,
    });
  }

  /** Spawn an onomatopoeia burst at a point. */
  word(x: number, y: number, word: OnomatopoeiaWord): void {
    this.words.push({
      word,
      x,
      y,
      rotation: noise(this.words.length + this.shakeStep, 4.1) * 0.28,
      ageMs: 0,
    });
  }

  /** Whether the stage is currently frozen by hitstop. */
  get frozen(): boolean {
    return this.hitstopMs > 0;
  }

  /** How many popups are alive. */
  get popupCount(): number {
    return this.numbers.length + this.words.length;
  }

  /** Advance the director. `dtMs` is real elapsed time; hitstop consumes it first. */
  update(dtMs: number): void {
    if (dtMs <= 0) {
      return;
    }
    const frozenFor = Math.min(this.hitstopMs, dtMs);
    this.hitstopMs -= frozenFor;
    const remaining = dtMs - frozenFor;
    if (remaining <= 0) {
      return;
    }

    if (this.shakeMs > 0) {
      this.shakeMs = Math.max(0, this.shakeMs - remaining);
      this.shakeStep += 1;
      if (this.shakeMs === 0) {
        this.shakeScale = 1;
      }
    }

    for (const popup of this.numbers) {
      popup.ageMs += remaining;
    }
    for (const popup of this.words) {
      popup.ageMs += remaining;
    }
    this.numbers = this.numbers.filter((popup) => popup.ageMs < this.feedback.number_rise_ms);
    this.words = this.words.filter((popup) => popup.ageMs < this.feedback.onomatopoeia_ms);
  }

  /** The camera offset for this frame, in logical pixels. Zero while the shake has settled. */
  get shakeOffset(): { readonly x: number; readonly y: number } {
    if (this.shakeMs <= 0) {
      return { x: 0, y: 0 };
    }
    const decay = this.shakeMs / this.feedback.shake_decay_ms;
    const amplitude = this.feedback.shake_px * this.shakeScale * decay;
    return {
      x: noise(this.shakeStep, 1.7) * amplitude,
      y: noise(this.shakeStep, 9.2) * amplitude,
    };
  }

  /** Paint the popups in logical space. */
  draw(ctx: CanvasRenderingContext2D): void {
    for (const popup of this.numbers) {
      this.drawNumber(ctx, popup);
    }
    for (const popup of this.words) {
      this.drawWord(ctx, popup);
    }
  }

  private drawNumber(ctx: CanvasRenderingContext2D, popup: NumberPopup): void {
    const t = clamp01(popup.ageMs / this.feedback.number_rise_ms);
    const rise = (1 - Math.pow(1 - t, 3)) * 54;
    const alpha = t < 0.7 ? 1 : 1 - (t - 0.7) / 0.3;
    const pop = easeOutBack(Math.min(1, t * 4));
    const size = (popup.kind === 'crit' ? 44 : popup.kind === 'blocked' ? 24 : 32) * pop;
    const fill = popup.kind === 'crit'
      ? RIG_PALETTE.perfectGold
      : popup.kind === 'heal'
        ? RIG_PALETTE.goodGreen
        : popup.kind === 'blocked'
          ? RIG_PALETTE.ultronSteel
          : RIG_PALETTE.cream;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = `${String(Math.max(1, Math.round(size)))}px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(3, size * 0.22);
    ctx.strokeStyle = INK;
    ctx.strokeText(popup.text, popup.x + popup.drift * t, popup.y - rise);
    ctx.fillStyle = fill;
    ctx.fillText(popup.text, popup.x + popup.drift * t, popup.y - rise);
    ctx.restore();
  }

  private drawWord(ctx: CanvasRenderingContext2D, popup: WordPopup): void {
    const t = clamp01(popup.ageMs / this.feedback.onomatopoeia_ms);
    const pop = easeOutBack(Math.min(1, t * 5));
    const alpha = t < 0.75 ? 1 : 1 - (t - 0.75) / 0.25;
    const spikes = 12;
    const outer = 92 * pop;
    const inner = 62 * pop;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(popup.x, popup.y);
    ctx.rotate(popup.rotation + (1 - pop) * 0.3);

    // Starburst.
    ctx.beginPath();
    for (let index = 0; index < spikes * 2; index += 1) {
      const radius = index % 2 === 0 ? outer : inner;
      const angle = (index / (spikes * 2)) * Math.PI * 2;
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius * 0.62;
      if (index === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.closePath();
    paint(ctx, RIG_PALETTE.perfectGold, 4);

    ctx.font = `${String(Math.max(1, Math.round(38 * pop)))}px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 8;
    ctx.strokeStyle = INK;
    ctx.strokeText(popup.word, 0, 2);
    ctx.fillStyle = RIG_PALETTE.ironRed;
    ctx.fillText(popup.word, 0, 2);
    ctx.restore();
  }
}
