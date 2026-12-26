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

import type { BodyPartRegion, FeedbackRules } from '../../engine/rules';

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
  capBlue: '#2A5BD7',
  capBlueDark: '#16337F',
  shieldSilver: '#C9D3E6',
  thorSteel: '#7E93BD',
  thorCape: '#9B1B30',
  strangeCloak: '#B83A1E',
  eldritchGold: '#FFC94A',
  mordoRobe: '#1F4D4A',
  mordoRobeDark: '#12302E',
  mordoEnergy: '#B06CFF',
  maestroSkin: '#5DAE3B',
  maestroSkinDark: '#2F6B22',
  maestroArmor: '#6B4A2B',
  maestroArmorDark: '#3D2A17',
  proximaArmor: '#2B2F45',
  proximaArmorDark: '#151829',
  proximaEnergy: '#FF4FA3',
  doomArmor: '#2E6B34',
  doomArmorDark: '#17401E',
  doomCloak: '#1E5B3A',
  doomEnergy: '#7CFF6B',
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
export type RigAction = 'idle' | 'strike' | 'charge' | 'hit' | 'ko' | 'jump' | 'crouch';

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
export const RIG_KINDS = [
  'iron_man_mk85',
  'captain_america',
  'thor_stormbreaker',
  'doctor_strange',
  'ultron_prime',
  'baron_mordo',
  'baron_maestro',
  'proxima_midnight',
  'god_emperor_doom',
  'repair_drone',
] as const;
export type RigKind = (typeof RIG_KINDS)[number];

/** The hero rigs, in party order, so a hero id doubles as a rig id. */
export const HERO_RIG_KINDS = [
  'iron_man_mk85',
  'captain_america',
  'thor_stormbreaker',
  'doctor_strange',
] as const;
export type HeroRigKind = (typeof HERO_RIG_KINDS)[number];

/** The rig that draws a hero id, falling back to the starter when the id is unknown. */
export function heroRigKind(heroId: string): HeroRigKind {
  return (HERO_RIG_KINDS as readonly string[]).includes(heroId)
    ? (heroId as HeroRigKind)
    : 'iron_man_mk85';
}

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
  jump: {
    lean: 2,
    crouch: 4,
    hover: 0,
    frontUpper: 34,
    frontFore: 58,
    backUpper: -30,
    backFore: -12,
    frontThigh: 34,
    frontShin: -34,
    backThigh: 10,
    backShin: -42,
    headTilt: -4,
  },
  crouch: {
    lean: 14,
    crouch: 58,
    hover: 0,
    frontUpper: 28,
    frontFore: 62,
    backUpper: 8,
    backFore: 48,
    frontThigh: 74,
    frontShin: -78,
    backThigh: 58,
    backShin: -64,
    headTilt: 6,
  },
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

const CAP_PROPORTIONS: Proportions = {
  hipHeight: 114,
  torso: 64,
  shoulderWidth: 48,
  hipWidth: 26,
  upperArm: 37,
  foreArm: 35,
  thigh: 53,
  shin: 55,
  neck: 16,
  headRadius: 19,
};

const THOR_PROPORTIONS: Proportions = {
  hipHeight: 122,
  torso: 70,
  shoulderWidth: 56,
  hipWidth: 28,
  upperArm: 41,
  foreArm: 39,
  thigh: 57,
  shin: 59,
  neck: 18,
  headRadius: 20,
};

const STRANGE_PROPORTIONS: Proportions = {
  hipHeight: 116,
  torso: 64,
  shoulderWidth: 44,
  hipWidth: 24,
  upperArm: 37,
  foreArm: 35,
  thigh: 54,
  shin: 56,
  neck: 17,
  headRadius: 18,
};

const MORDO_PROPORTIONS: Proportions = {
  hipHeight: 118,
  torso: 66,
  shoulderWidth: 46,
  hipWidth: 25,
  upperArm: 38,
  foreArm: 36,
  thigh: 55,
  shin: 57,
  neck: 17,
  headRadius: 18,
};

const MAESTRO_PROPORTIONS: Proportions = {
  hipHeight: 120,
  torso: 78,
  shoulderWidth: 72,
  hipWidth: 34,
  upperArm: 48,
  foreArm: 46,
  thigh: 58,
  shin: 58,
  neck: 14,
  headRadius: 21,
};

const PROXIMA_PROPORTIONS: Proportions = {
  hipHeight: 128,
  torso: 68,
  shoulderWidth: 46,
  hipWidth: 24,
  upperArm: 40,
  foreArm: 38,
  thigh: 60,
  shin: 62,
  neck: 19,
  headRadius: 17,
};

const DOOM_PROPORTIONS: Proportions = {
  hipHeight: 128,
  torso: 74,
  shoulderWidth: 60,
  hipWidth: 30,
  upperArm: 43,
  foreArm: 41,
  thigh: 59,
  shin: 61,
  neck: 18,
  headRadius: 20,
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
  readonly kind: RigKind;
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

const CAP_STYLE: HumanoidStyle = {
  kind: 'captain_america',
  proportions: CAP_PROPORTIONS,
  primary: RIG_PALETTE.capBlue,
  primaryDark: RIG_PALETTE.capBlueDark,
  secondary: RIG_PALETTE.shieldSilver,
  secondaryDark: RIG_PALETTE.ultronSteelDark,
  energy: RIG_PALETTE.white,
  thruster: RIG_PALETTE.arcCyan,
};

const THOR_STYLE: HumanoidStyle = {
  kind: 'thor_stormbreaker',
  proportions: THOR_PROPORTIONS,
  primary: RIG_PALETTE.thorSteel,
  primaryDark: RIG_PALETTE.ultronSteelDark,
  secondary: RIG_PALETTE.ultronSteel,
  secondaryDark: RIG_PALETTE.ultronSteelDark,
  energy: RIG_PALETTE.arcCyan,
  thruster: RIG_PALETTE.arcCyan,
};

const STRANGE_STYLE: HumanoidStyle = {
  kind: 'doctor_strange',
  proportions: STRANGE_PROPORTIONS,
  primary: RIG_PALETTE.capBlueDark,
  primaryDark: RIG_PALETTE.gutter,
  secondary: RIG_PALETTE.strangeCloak,
  secondaryDark: RIG_PALETTE.ironRedDeep,
  energy: RIG_PALETTE.eldritchGold,
  thruster: RIG_PALETTE.eldritchGold,
};

const MORDO_STYLE: HumanoidStyle = {
  kind: 'baron_mordo',
  proportions: MORDO_PROPORTIONS,
  primary: RIG_PALETTE.mordoRobe,
  primaryDark: RIG_PALETTE.mordoRobeDark,
  secondary: RIG_PALETTE.mordoRobeDark,
  secondaryDark: RIG_PALETTE.gutter,
  energy: RIG_PALETTE.mordoEnergy,
  thruster: RIG_PALETTE.mordoEnergy,
};

const MAESTRO_STYLE: HumanoidStyle = {
  kind: 'baron_maestro',
  proportions: MAESTRO_PROPORTIONS,
  primary: RIG_PALETTE.maestroSkin,
  primaryDark: RIG_PALETTE.maestroSkinDark,
  secondary: RIG_PALETTE.maestroArmor,
  secondaryDark: RIG_PALETTE.maestroArmorDark,
  energy: RIG_PALETTE.goodGreen,
  thruster: RIG_PALETTE.goodGreen,
};

const PROXIMA_STYLE: HumanoidStyle = {
  kind: 'proxima_midnight',
  proportions: PROXIMA_PROPORTIONS,
  primary: RIG_PALETTE.proximaArmor,
  primaryDark: RIG_PALETTE.proximaArmorDark,
  secondary: RIG_PALETTE.ultronSteelDark,
  secondaryDark: RIG_PALETTE.gutter,
  energy: RIG_PALETTE.proximaEnergy,
  thruster: RIG_PALETTE.proximaEnergy,
};

const DOOM_STYLE: HumanoidStyle = {
  kind: 'god_emperor_doom',
  proportions: DOOM_PROPORTIONS,
  primary: RIG_PALETTE.doomArmor,
  primaryDark: RIG_PALETTE.doomArmorDark,
  secondary: RIG_PALETTE.ironGold,
  secondaryDark: RIG_PALETTE.ironGoldDeep,
  energy: RIG_PALETTE.doomEnergy,
  thruster: RIG_PALETTE.doomEnergy,
};

/** The style every humanoid rig paints with. */
const HUMANOID_STYLES: Readonly<Record<Exclude<RigKind, 'repair_drone'>, HumanoidStyle>> = {
  iron_man_mk85: IRON_STYLE,
  captain_america: CAP_STYLE,
  thor_stormbreaker: THOR_STYLE,
  doctor_strange: STRANGE_STYLE,
  ultron_prime: ULTRON_STYLE,
  baron_mordo: MORDO_STYLE,
  baron_maestro: MAESTRO_STYLE,
  proxima_midnight: PROXIMA_STYLE,
  god_emperor_doom: DOOM_STYLE,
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

/** Captain America's shield, carried on the front forearm. */
function paintShield(ctx: CanvasRenderingContext2D, skeleton: Skeleton): void {
  const centre = { x: skeleton.elbowFront.x + 16, y: skeleton.elbowFront.y + 8 };
  const radius = 34;
  const bands: readonly (readonly [number, string])[] = [
    [radius, RIG_PALETTE.shieldSilver],
    [radius * 0.78, RIG_PALETTE.ironRed],
    [radius * 0.52, RIG_PALETTE.white],
    [radius * 0.3, RIG_PALETTE.capBlue],
  ];
  for (const [r, fill] of bands) {
    disc(ctx, centre, r, fill, 2.5);
  }
  // The star: five points on the inner blue disc.
  const points: Point[] = [];
  for (let index = 0; index < 10; index += 1) {
    const angle = (index / 10) * Math.PI * 2 - Math.PI / 2;
    const r = index % 2 === 0 ? radius * 0.26 : radius * 0.11;
    points.push({ x: centre.x + Math.cos(angle) * r, y: centre.y + Math.sin(angle) * r });
  }
  polygon(ctx, points);
  paint(ctx, RIG_PALETTE.white, 1.5);
}

/** Stormbreaker: a hafted axe head with a hammer face, carried in the back hand. */
function paintStormbreaker(ctx: CanvasRenderingContext2D, skeleton: Skeleton): void {
  const hand = skeleton.handBack;
  const haft: Point = { x: hand.x - 6, y: hand.y - 74 };
  ctx.beginPath();
  ctx.moveTo(hand.x + 8, hand.y + 22);
  ctx.lineTo(haft.x, haft.y);
  ctx.lineWidth = 9;
  ctx.lineCap = 'round';
  ctx.strokeStyle = INK;
  ctx.stroke();
  ctx.lineWidth = 5;
  ctx.strokeStyle = RIG_PALETTE.ironGoldDeep;
  ctx.stroke();

  // Axe blade.
  polygon(ctx, [
    { x: haft.x - 4, y: haft.y + 6 },
    { x: haft.x - 34, y: haft.y - 12 },
    { x: haft.x - 36, y: haft.y + 26 },
    { x: haft.x - 4, y: haft.y + 20 },
  ]);
  paint(ctx, RIG_PALETTE.shieldSilver, 2.5);
  // Hammer face.
  polygon(ctx, [
    { x: haft.x + 2, y: haft.y + 2 },
    { x: haft.x + 24, y: haft.y - 4 },
    { x: haft.x + 24, y: haft.y + 22 },
    { x: haft.x + 2, y: haft.y + 18 },
  ]);
  paint(ctx, RIG_PALETTE.ultronSteel, 2.5);
}

/** A rotating eldritch mandala, drawn in front of the casting hand. */
function paintMandala(ctx: CanvasRenderingContext2D, centre: Point, radius: number, time: number): void {
  // Rotated by hand rather than with `ctx.rotate`, so the layer keeps the one translate
  // and one scale `drawRig` installs and the rig's transform stack stays balanced.
  const spin = time * 1.6;
  const at = (angle: number, r: number): Point => ({
    x: centre.x + Math.cos(spin + angle) * r,
    y: centre.y + Math.sin(spin + angle) * r,
  });
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = RIG_PALETTE.eldritchGold;
  ctx.beginPath();
  ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(centre.x, centre.y, radius * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  // Two interlocked squares read as the classic seal without needing a font.
  for (let square = 0; square < 2; square += 1) {
    const offset = (square * Math.PI) / 4;
    const corners = [0, 1, 2, 3].map((corner) => at(offset + (corner * Math.PI) / 2, radius * 0.88));
    polygon(ctx, corners);
    ctx.stroke();
  }
}

/** Thor's cape: a broad red sheet hanging from the shoulders. */
function paintCape(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton, pose: RigPose): void {
  const sway = 6 * Math.sin(pose.time * 2.2);
  polygon(ctx, [
    { x: skeleton.shoulderBack.x - 6, y: skeleton.shoulderBack.y - 4 },
    { x: skeleton.shoulderFront.x + 4, y: skeleton.shoulderFront.y - 4 },
    { x: skeleton.hip.x + 30 + sway, y: skeleton.hip.y + 62 },
    { x: skeleton.hip.x - 34 - sway, y: skeleton.hip.y + 70 },
  ]);
  paint(ctx, style.secondary);
}

/** Strange's Cloak of Levitation: a high collar and a levitating, flaring hem. */
function paintCloak(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton, pose: RigPose): void {
  const float = 10 + 6 * Math.sin(pose.time * 1.8);
  polygon(ctx, [
    { x: skeleton.shoulderBack.x - 14, y: skeleton.shoulderBack.y - 22 },
    { x: skeleton.shoulderFront.x + 14, y: skeleton.shoulderFront.y - 22 },
    { x: skeleton.shoulderFront.x + 20, y: skeleton.shoulderFront.y + 6 },
    { x: skeleton.shoulderBack.x - 20, y: skeleton.shoulderBack.y + 6 },
  ]);
  paint(ctx, style.secondary);
  polygon(ctx, [
    { x: skeleton.shoulderBack.x - 18, y: skeleton.shoulderBack.y },
    { x: skeleton.shoulderFront.x + 16, y: skeleton.shoulderFront.y },
    { x: skeleton.hip.x + 44 + float, y: skeleton.hip.y + 40 - float },
    { x: skeleton.hip.x - 48 - float, y: skeleton.hip.y + 46 - float },
  ]);
  paint(ctx, style.secondary);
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

function paintCapTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = CAP_PROPORTIONS.shoulderWidth / 2 + 8;

  polygon(ctx, [
    { x: hip.x - 16, y: hip.y - 6 },
    { x: hip.x + 16, y: hip.y - 6 },
    { x: hip.x + 12, y: hip.y + 13 },
    { x: hip.x - 12, y: hip.y + 13 },
  ]);
  paint(ctx, style.secondaryDark);

  // Chain-mail abdomen with red-and-white stripes.
  polygon(ctx, [
    { x: hip.x - 14, y: hip.y - 6 },
    { x: hip.x + 14, y: hip.y - 6 },
    { x: chest.x + 18, y: chest.y + 24 },
    { x: chest.x - 18, y: chest.y + 24 },
  ]);
  paint(ctx, style.secondary);
  for (let stripe = 0; stripe < 3; stripe += 1) {
    const t = (stripe + 0.5) / 3;
    const y = lerp(chest.y + 26, hip.y - 8, t);
    const half = lerp(18, 14, t);
    ctx.fillStyle = stripe % 2 === 0 ? RIG_PALETTE.ironRed : RIG_PALETTE.white;
    ctx.fillRect(lerp(chest.x, hip.x, t) - half + 3, y - 3, half * 2 - 6, 6);
  }

  // Blue chest plate carrying the star.
  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 6 },
    { x: chest.x + spread, y: chest.y - 6 },
    { x: chest.x + 20, y: chest.y + 26 },
    { x: chest.x - 20, y: chest.y + 26 },
  ]);
  paint(ctx, style.primary);

  const centre = { x: chest.x, y: chest.y + 8 };
  const points: Point[] = [];
  for (let index = 0; index < 10; index += 1) {
    const angle = (index / 10) * Math.PI * 2 - Math.PI / 2;
    const r = index % 2 === 0 ? 12 : 5;
    points.push({ x: centre.x + Math.cos(angle) * r, y: centre.y + Math.sin(angle) * r });
  }
  polygon(ctx, points);
  paint(ctx, RIG_PALETTE.white, 1.5);
}

function paintThorTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = THOR_PROPORTIONS.shoulderWidth / 2 + 10;

  polygon(ctx, [
    { x: hip.x - 17, y: hip.y - 8 },
    { x: hip.x + 17, y: hip.y - 8 },
    { x: hip.x + 13, y: hip.y + 14 },
    { x: hip.x - 13, y: hip.y + 14 },
  ]);
  paint(ctx, style.secondaryDark);

  // Leather straps over a mail shirt.
  polygon(ctx, [
    { x: hip.x - 14, y: hip.y - 8 },
    { x: hip.x + 14, y: hip.y - 8 },
    { x: chest.x + 20, y: chest.y + 26 },
    { x: chest.x - 20, y: chest.y + 26 },
  ]);
  paint(ctx, style.primaryDark);

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 8 },
    { x: chest.x + spread, y: chest.y - 8 },
    { x: chest.x + 23, y: chest.y + 28 },
    { x: chest.x - 23, y: chest.y + 28 },
  ]);
  paint(ctx, style.primary);

  // The six chest discs of the Asgardian plate.
  for (const [dx, dy] of [
    [-14, 2],
    [14, 2],
    [-9, 15],
    [9, 15],
    [-16, 22],
    [16, 22],
  ] as const) {
    disc(ctx, { x: chest.x + dx, y: chest.y + dy }, 5, RIG_PALETTE.ironGold, 2);
  }
}

function paintStrangeTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = STRANGE_PROPORTIONS.shoulderWidth / 2 + 6;

  polygon(ctx, [
    { x: hip.x - 15, y: hip.y - 6 },
    { x: hip.x + 15, y: hip.y - 6 },
    { x: hip.x + 12, y: hip.y + 13 },
    { x: hip.x - 12, y: hip.y + 13 },
  ]);
  paint(ctx, style.primaryDark);

  // The tunic, belted at the waist.
  polygon(ctx, [
    { x: hip.x - 14, y: hip.y - 6 },
    { x: hip.x + 14, y: hip.y - 6 },
    { x: chest.x + 18, y: chest.y + 24 },
    { x: chest.x - 18, y: chest.y + 24 },
  ]);
  paint(ctx, style.primary);
  ctx.fillStyle = RIG_PALETTE.ironGoldDeep;
  ctx.fillRect(hip.x - 15, hip.y - 8, 30, 7);

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 6 },
    { x: chest.x + spread, y: chest.y - 6 },
    { x: chest.x + 19, y: chest.y + 26 },
    { x: chest.x - 19, y: chest.y + 26 },
  ]);
  paint(ctx, style.primary);

  // The Eye of Agamotto, glowing at the sternum.
  disc(ctx, { x: chest.x, y: chest.y + 12 }, 9, RIG_PALETTE.eldritchGold, 2.5);
  disc(ctx, { x: chest.x, y: chest.y + 12 }, 4, RIG_PALETTE.heatOrange, 1.5);
}

function paintCapHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = CAP_PROPORTIONS.headRadius;
  disc(ctx, head, r, style.primary);
  // The lower face.
  polygon(ctx, [
    { x: head.x - r + 4, y: head.y - 2 },
    { x: head.x + r - 2, y: head.y - 4 },
    { x: head.x + r - 5, y: head.y + r - 3 },
    { x: head.x - r + 6, y: head.y + r - 3 },
  ]);
  paint(ctx, RIG_PALETTE.cream, 2);
  // Helmet wings.
  for (const side of [-1, 1] as const) {
    polygon(ctx, [
      { x: head.x + side * (r - 3), y: head.y - 6 },
      { x: head.x + side * (r + 11), y: head.y - 17 },
      { x: head.x + side * (r + 5), y: head.y - 1 },
    ]);
    paint(ctx, RIG_PALETTE.white, 2);
  }
  ctx.fillStyle = INK;
  ctx.fillRect(head.x - 7, head.y - 6, 6, 4);
  ctx.fillRect(head.x + 3, head.y - 7, 6, 4);
}

function paintThorHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = THOR_PROPORTIONS.headRadius;
  disc(ctx, head, r, RIG_PALETTE.cream);
  // Long hair behind the face.
  polygon(ctx, [
    { x: head.x - r - 2, y: head.y - 10 },
    { x: head.x + 4, y: head.y - r - 3 },
    { x: head.x - 2, y: head.y - 4 },
    { x: head.x - r - 6, y: head.y + r + 12 },
    { x: head.x - r - 4, y: head.y + 4 },
  ]);
  paint(ctx, RIG_PALETTE.ironGold, 2);
  // Beard.
  polygon(ctx, [
    { x: head.x - 4, y: head.y + 4 },
    { x: head.x + r - 3, y: head.y + 4 },
    { x: head.x + 8, y: head.y + r + 6 },
  ]);
  paint(ctx, RIG_PALETTE.ironGoldDeep, 2);
  // The winged helm.
  polygon(ctx, [
    { x: head.x - r, y: head.y - 4 },
    { x: head.x - 6, y: head.y - r - 2 },
    { x: head.x + 9, y: head.y - r - 2 },
    { x: head.x + r, y: head.y - 6 },
    { x: head.x, y: head.y - 9 },
  ]);
  paint(ctx, style.secondary, 2.5);
  // Glowing eyes.
  ctx.fillStyle = RIG_PALETTE.arcCyan;
  ctx.fillRect(head.x - 6, head.y - 4, 7, 4);
  ctx.fillRect(head.x + 4, head.y - 5, 7, 4);
}

function paintStrangeHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = STRANGE_PROPORTIONS.headRadius;
  disc(ctx, head, r, RIG_PALETTE.cream);
  // Swept hair with the white temples.
  polygon(ctx, [
    { x: head.x - r, y: head.y - 2 },
    { x: head.x - 8, y: head.y - r - 4 },
    { x: head.x + 10, y: head.y - r - 2 },
    { x: head.x + r, y: head.y - 6 },
    { x: head.x + 2, y: head.y - 9 },
  ]);
  paint(ctx, style.primaryDark, 2);
  ctx.fillStyle = RIG_PALETTE.white;
  ctx.fillRect(head.x - r, head.y - 8, 5, 8);
  ctx.fillRect(head.x + r - 5, head.y - 9, 5, 8);
  // The goatee.
  polygon(ctx, [
    { x: head.x + 2, y: head.y + 8 },
    { x: head.x + 11, y: head.y + 7 },
    { x: head.x + 7, y: head.y + r + 2 },
  ]);
  paint(ctx, RIG_PALETTE.gutter, 1.5);
  ctx.fillStyle = INK;
  ctx.fillRect(head.x - 5, head.y - 3, 6, 3.5);
  ctx.fillRect(head.x + 5, head.y - 4, 6, 3.5);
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
      paintBackGear(ctx, sprites, rigStyle, skeleton, pose);
    },
    torso: (ctx, _sprites, rigStyle, skeleton) => {
      paintTorso(ctx, rigStyle, skeleton);
    },
    head: (ctx, _sprites, rigStyle, skeleton) => {
      paintHead(ctx, rigStyle, skeleton);
    },
    front_limbs: (ctx, _sprites, rigStyle, skeleton, pose) => {
      paintLeg(ctx, rigStyle, skeleton, true);
      paintArm(ctx, rigStyle, skeleton, true);
      if (rigStyle.kind === 'captain_america') {
        paintShield(ctx, skeleton);
      }
      if (rigStyle.kind === 'baron_mordo') {
        paintMordoOrb(ctx, rigStyle, skeleton, pose.time);
      }
    },
    reactor_glow: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintReactorGlow(ctx, sprites, rigStyle, skeleton, pose);
      if (rigStyle.kind === 'doctor_strange') {
        paintMandala(ctx, skeleton.handFront, 30, pose.time);
      }
    },
    status_overlay: (ctx, sprites, rigStyle, skeleton, pose) => {
      paintStatusOverlay(ctx, sprites, rigStyle, skeleton, pose);
    },
  };
}

/** What a rig carries behind its body, in the layer the armoured pair uses for thrusters. */
function paintBackGear(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  style: HumanoidStyle,
  skeleton: Skeleton,
  pose: RigPose,
): void {
  switch (style.kind) {
    case 'captain_america':
      return;
    case 'thor_stormbreaker':
      paintCape(ctx, style, skeleton, pose);
      paintStormbreaker(ctx, skeleton);
      return;
    case 'doctor_strange':
      paintCloak(ctx, style, skeleton, pose);
      return;
    case 'proxima_midnight':
      paintProximaSpear(ctx, style, skeleton);
      return;
    case 'god_emperor_doom':
      paintDoomCloak(ctx, skeleton, pose);
      return;
    case 'baron_mordo':
    case 'baron_maestro':
      // Neither wears a pack: Mordo's power is the orb in his hand and Maestro's is his
      // own gamma-charged body, so nothing hangs behind them.
      return;
    default:
      paintThrusters(ctx, sprites, style, skeleton, pose);
  }
}

function paintTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  switch (style.kind) {
    case 'captain_america':
      paintCapTorso(ctx, style, skeleton);
      return;
    case 'thor_stormbreaker':
      paintThorTorso(ctx, style, skeleton);
      return;
    case 'doctor_strange':
      paintStrangeTorso(ctx, style, skeleton);
      return;
    case 'ultron_prime':
      paintUltronTorso(ctx, style, skeleton);
      return;
    case 'baron_mordo':
      paintMordoTorso(ctx, style, skeleton);
      return;
    case 'baron_maestro':
      paintMaestroTorso(ctx, style, skeleton);
      return;
    case 'proxima_midnight':
      paintProximaTorso(ctx, style, skeleton);
      return;
    case 'god_emperor_doom':
      paintDoomTorso(ctx, style, skeleton);
      return;
    default:
      paintIronTorso(ctx, style, skeleton);
  }
}

function paintHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  switch (style.kind) {
    case 'captain_america':
      paintCapHead(ctx, style, skeleton);
      return;
    case 'thor_stormbreaker':
      paintThorHead(ctx, style, skeleton);
      return;
    case 'doctor_strange':
      paintStrangeHead(ctx, style, skeleton);
      return;
    case 'ultron_prime':
      paintUltronHead(ctx, style, skeleton);
      return;
    case 'baron_mordo':
      paintMordoHead(ctx, style, skeleton);
      return;
    case 'baron_maestro':
      paintMaestroHead(ctx, style, skeleton);
      return;
    case 'proxima_midnight':
      paintProximaHead(ctx, style, skeleton);
      return;
    case 'god_emperor_doom':
      paintDoomHead(ctx, style, skeleton);
      return;
    default:
      paintIronHead(ctx, style, skeleton);
  }
}

// --- Villain layers --------------------------------------------------------

/** Baron Mordo: a robed sorcerer with a sash, a high collar and a violet orb in hand. */
function paintMordoTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = style.proportions.shoulderWidth / 2 + 8;

  // The robe falls past the hips, so it reads as cloth rather than armour.
  polygon(ctx, [
    { x: hip.x - 20, y: hip.y - 8 },
    { x: hip.x + 20, y: hip.y - 8 },
    { x: hip.x + 30, y: hip.y + 46 },
    { x: hip.x - 30, y: hip.y + 46 },
  ]);
  paint(ctx, style.primaryDark);

  polygon(ctx, [
    { x: hip.x - 15, y: hip.y - 8 },
    { x: hip.x + 15, y: hip.y - 8 },
    { x: chest.x + 19, y: chest.y + 26 },
    { x: chest.x - 19, y: chest.y + 26 },
  ]);
  paint(ctx, style.primary);

  // The sash, belted across the robe.
  ctx.fillStyle = RIG_PALETTE.ironGoldDeep;
  ctx.fillRect(hip.x - 18, hip.y - 9, 36, 8);
  polygon(ctx, [
    { x: hip.x + 2, y: hip.y - 2 },
    { x: hip.x + 12, y: hip.y - 2 },
    { x: hip.x + 16, y: hip.y + 30 },
    { x: hip.x + 6, y: hip.y + 30 },
  ]);
  paint(ctx, RIG_PALETTE.ironGoldDeep, 2);

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 8 },
    { x: chest.x + spread, y: chest.y - 8 },
    { x: chest.x + 20, y: chest.y + 27 },
    { x: chest.x - 20, y: chest.y + 27 },
  ]);
  paint(ctx, style.primary);

  // The chest sigil: two crossed bars inside a ring.
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = style.energy;
  ctx.beginPath();
  ctx.arc(chest.x, chest.y + 12, 9, 0, Math.PI * 2);
  ctx.moveTo(chest.x - 6, chest.y + 6);
  ctx.lineTo(chest.x + 6, chest.y + 18);
  ctx.moveTo(chest.x + 6, chest.y + 6);
  ctx.lineTo(chest.x - 6, chest.y + 18);
  ctx.stroke();
}

function paintMordoHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = style.proportions.headRadius;

  // The high collar behind the head.
  polygon(ctx, [
    { x: head.x - r - 6, y: head.y - 4 },
    { x: head.x - r - 2, y: head.y - r - 10 },
    { x: head.x + r + 2, y: head.y - r - 10 },
    { x: head.x + r + 6, y: head.y - 4 },
    { x: head.x + r, y: head.y + r },
    { x: head.x - r, y: head.y + r },
  ]);
  paint(ctx, style.secondary, 2.5);

  disc(ctx, head, r, RIG_PALETTE.cream);
  // The pointed goatee.
  polygon(ctx, [
    { x: head.x - 1, y: head.y + 7 },
    { x: head.x + 10, y: head.y + 6 },
    { x: head.x + 5, y: head.y + r + 4 },
  ]);
  paint(ctx, INK, 1.5);
  // Eyes lit by the orb.
  ctx.fillStyle = style.energy;
  ctx.fillRect(head.x - 6, head.y - 3, 7, 4);
  ctx.fillRect(head.x + 4, head.y - 4, 7, 4);
}

/** The orb of Watoomb, held over the casting hand. */
function paintMordoOrb(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton, time: number): void {
  const hand = skeleton.handFront;
  const centre = { x: hand.x + 10, y: hand.y - 12 + 3 * Math.sin(time * 2.4) };
  disc(ctx, centre, 12, style.energy, 2.5);
  disc(ctx, centre, 5, RIG_PALETTE.white, 1.5);
}

/** Baron Maestro: a hulking gamma brute in a gladiator harness. */
function paintMaestroTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = style.proportions.shoulderWidth / 2 + 10;

  polygon(ctx, [
    { x: hip.x - 22, y: hip.y - 10 },
    { x: hip.x + 22, y: hip.y - 10 },
    { x: hip.x + 17, y: hip.y + 16 },
    { x: hip.x - 17, y: hip.y + 16 },
  ]);
  paint(ctx, style.secondaryDark);

  // Bare green abdomen, then the harness straps crossing it.
  polygon(ctx, [
    { x: hip.x - 19, y: hip.y - 10 },
    { x: hip.x + 19, y: hip.y - 10 },
    { x: chest.x + 30, y: chest.y + 30 },
    { x: chest.x - 30, y: chest.y + 30 },
  ]);
  paint(ctx, style.primary);
  ctx.lineWidth = 9;
  ctx.strokeStyle = style.secondary;
  ctx.beginPath();
  ctx.moveTo(chest.x - 26, chest.y + 22);
  ctx.lineTo(hip.x + 16, hip.y - 10);
  ctx.moveTo(chest.x + 26, chest.y + 22);
  ctx.lineTo(hip.x - 16, hip.y - 10);
  ctx.stroke();

  // The chest: broad and forward-heavy, with a spiked shoulder yoke.
  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 10 },
    { x: chest.x + spread, y: chest.y - 10 },
    { x: chest.x + 30, y: chest.y + 31 },
    { x: chest.x - 30, y: chest.y + 31 },
  ]);
  paint(ctx, style.primary);
  for (const side of [-1, 1] as const) {
    polygon(ctx, [
      { x: chest.x + side * (spread + 4), y: chest.y - 12 },
      { x: chest.x + side * (spread - 10), y: chest.y - 30 },
      { x: chest.x + side * (spread - 20), y: chest.y - 10 },
    ]);
    paint(ctx, style.secondary, 2);
  }

  // The gamma heart, burning through the harness.
  disc(ctx, { x: chest.x, y: chest.y + 12 }, 10, style.energy, 2.5);
}

function paintMaestroHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = style.proportions.headRadius;

  // A mane of white hair, then the heavy brow.
  polygon(ctx, [
    { x: head.x - r - 6, y: head.y - 2 },
    { x: head.x - 10, y: head.y - r - 8 },
    { x: head.x + 10, y: head.y - r - 8 },
    { x: head.x + r + 6, y: head.y - 2 },
    { x: head.x + r - 2, y: head.y + 12 },
    { x: head.x - r + 2, y: head.y + 12 },
  ]);
  paint(ctx, RIG_PALETTE.white, 2);

  disc(ctx, head, r - 3, style.primary);
  // The brow ridge and the jaw.
  polygon(ctx, [
    { x: head.x - r + 4, y: head.y - 6 },
    { x: head.x + r - 4, y: head.y - 7 },
    { x: head.x + r - 6, y: head.y - 1 },
    { x: head.x - r + 6, y: head.y },
  ]);
  paint(ctx, style.primaryDark, 2);
  polygon(ctx, [
    { x: head.x - 8, y: head.y + 8 },
    { x: head.x + 10, y: head.y + 7 },
    { x: head.x + 6, y: head.y + r + 3 },
    { x: head.x - 6, y: head.y + r + 3 },
  ]);
  paint(ctx, style.primaryDark, 2);

  ctx.fillStyle = style.energy;
  ctx.fillRect(head.x - 7, head.y - 3, 7, 4);
  ctx.fillRect(head.x + 3, head.y - 4, 7, 4);
}

/** Proxima Midnight: lean black armour with a magenta chest seam and a crested helm. */
function paintProximaTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = style.proportions.shoulderWidth / 2 + 8;

  polygon(ctx, [
    { x: hip.x - 16, y: hip.y - 8 },
    { x: hip.x + 16, y: hip.y - 8 },
    { x: hip.x + 12, y: hip.y + 14 },
    { x: hip.x - 12, y: hip.y + 14 },
  ]);
  paint(ctx, style.primaryDark);

  // The waist: a narrow segmented corset.
  polygon(ctx, [
    { x: hip.x - 13, y: hip.y - 8 },
    { x: hip.x + 13, y: hip.y - 8 },
    { x: chest.x + 18, y: chest.y + 26 },
    { x: chest.x - 18, y: chest.y + 26 },
  ]);
  paint(ctx, style.secondary);

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 8 },
    { x: chest.x + spread, y: chest.y - 8 },
    { x: chest.x + 20, y: chest.y + 27 },
    { x: chest.x - 20, y: chest.y + 27 },
  ]);
  paint(ctx, style.primary);

  // The glowing seam down the sternum, and the shoulder spikes.
  ctx.beginPath();
  ctx.moveTo(chest.x, chest.y - 4);
  ctx.lineTo(chest.x, chest.y + 24);
  ctx.lineWidth = 4;
  ctx.strokeStyle = style.energy;
  ctx.stroke();
  for (const side of [-1, 1] as const) {
    polygon(ctx, [
      { x: chest.x + side * (spread - 2), y: chest.y - 10 },
      { x: chest.x + side * (spread + 12), y: chest.y - 24 },
      { x: chest.x + side * (spread - 10), y: chest.y - 4 },
    ]);
    paint(ctx, style.secondary, 2);
  }
}

function paintProximaHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = style.proportions.headRadius;

  // The crest: a tall fin sweeping back from the brow.
  polygon(ctx, [
    { x: head.x - r + 2, y: head.y - 8 },
    { x: head.x - r - 10, y: head.y - r - 18 },
    { x: head.x + 4, y: head.y - r - 4 },
    { x: head.x + r - 2, y: head.y - 10 },
  ]);
  paint(ctx, style.secondary, 2.5);

  disc(ctx, head, r, style.primary);
  // The faceplate, with the eye band lit by the spear.
  polygon(ctx, [
    { x: head.x - r + 3, y: head.y - 4 },
    { x: head.x + r - 2, y: head.y - 5 },
    { x: head.x + r - 5, y: head.y + r - 2 },
    { x: head.x - r + 5, y: head.y + r - 2 },
  ]);
  paint(ctx, style.primaryDark, 2);
  ctx.fillStyle = style.energy;
  ctx.fillRect(head.x - 8, head.y - 3, 16, 4);
}

/** The spear, carried point-up in the back hand, with a glowing tip. */
function paintProximaSpear(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const hand = skeleton.handBack;
  const tip: Point = { x: hand.x + 6, y: hand.y - 96 };
  const butt: Point = { x: hand.x - 6, y: hand.y + 34 };

  ctx.beginPath();
  ctx.moveTo(butt.x, butt.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  ctx.strokeStyle = INK;
  ctx.stroke();
  ctx.lineWidth = 4;
  ctx.strokeStyle = style.secondary;
  ctx.stroke();

  polygon(ctx, [
    { x: tip.x, y: tip.y - 26 },
    { x: tip.x + 9, y: tip.y + 4 },
    { x: tip.x, y: tip.y - 2 },
    { x: tip.x - 9, y: tip.y + 4 },
  ]);
  paint(ctx, style.energy, 2.5);
}

/** God Emperor Doom: plate over mail, a gold-clasped cloak and the hooded mask. */
function paintDoomTorso(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { hip, chest } = skeleton;
  const spread = style.proportions.shoulderWidth / 2 + 10;

  // The cloak's lower folds, visible either side of the legs.
  polygon(ctx, [
    { x: hip.x - 30, y: hip.y - 12 },
    { x: hip.x + 30, y: hip.y - 12 },
    { x: hip.x + 42, y: hip.y + 58 },
    { x: hip.x - 42, y: hip.y + 58 },
  ]);
  paint(ctx, RIG_PALETTE.doomCloak);

  polygon(ctx, [
    { x: hip.x - 18, y: hip.y - 9 },
    { x: hip.x + 18, y: hip.y - 9 },
    { x: hip.x + 14, y: hip.y + 15 },
    { x: hip.x - 14, y: hip.y + 15 },
  ]);
  paint(ctx, style.primaryDark);

  // The belt: a gold band with a round clasp.
  ctx.fillStyle = style.secondary;
  ctx.fillRect(hip.x - 18, hip.y - 11, 36, 8);
  disc(ctx, { x: hip.x, y: hip.y - 7 }, 6, style.secondaryDark, 2);

  polygon(ctx, [
    { x: hip.x - 15, y: hip.y - 9 },
    { x: hip.x + 15, y: hip.y - 9 },
    { x: chest.x + 21, y: chest.y + 27 },
    { x: chest.x - 21, y: chest.y + 27 },
  ]);
  paint(ctx, style.primaryDark);

  polygon(ctx, [
    { x: chest.x - spread, y: chest.y - 9 },
    { x: chest.x + spread, y: chest.y - 9 },
    { x: chest.x + 23, y: chest.y + 28 },
    { x: chest.x - 23, y: chest.y + 28 },
  ]);
  paint(ctx, style.primary);

  // The two gold cloak clasps, joined by a chain across the collarbone.
  for (const side of [-1, 1] as const) {
    disc(ctx, { x: chest.x + side * (spread - 8), y: chest.y - 1 }, 8, style.secondary, 2.5);
  }
  ctx.beginPath();
  ctx.moveTo(chest.x - spread + 8, chest.y - 1);
  ctx.quadraticCurveTo(chest.x, chest.y + 14, chest.x + spread - 8, chest.y - 1);
  ctx.lineWidth = 3;
  ctx.strokeStyle = style.secondary;
  ctx.stroke();
}

function paintDoomHead(ctx: CanvasRenderingContext2D, style: HumanoidStyle, skeleton: Skeleton): void {
  const { head } = skeleton;
  const r = style.proportions.headRadius;

  // The hood, drawn before the mask so the mask sits inside it.
  polygon(ctx, [
    { x: head.x - r - 8, y: head.y + r + 4 },
    { x: head.x - r - 4, y: head.y - r - 6 },
    { x: head.x, y: head.y - r - 12 },
    { x: head.x + r + 4, y: head.y - r - 6 },
    { x: head.x + r + 8, y: head.y + r + 4 },
  ]);
  paint(ctx, RIG_PALETTE.doomCloak, 2.5);

  // The mask: a flat-browed faceplate with a riveted jaw.
  polygon(ctx, [
    { x: head.x - r + 2, y: head.y - 8 },
    { x: head.x, y: head.y - r + 2 },
    { x: head.x + r - 2, y: head.y - 8 },
    { x: head.x + r - 5, y: head.y + 8 },
    { x: head.x + 6, y: head.y + r - 1 },
    { x: head.x - 6, y: head.y + r - 1 },
    { x: head.x - r + 5, y: head.y + 8 },
  ]);
  paint(ctx, style.primary, 2.5);

  // The mouth grille.
  for (let slit = -6; slit <= 6; slit += 4) {
    ctx.beginPath();
    ctx.moveTo(head.x + slit, head.y + 6);
    ctx.lineTo(head.x + slit, head.y + 12);
    ctx.lineWidth = 2;
    ctx.strokeStyle = INK;
    ctx.stroke();
  }

  ctx.fillStyle = style.energy;
  ctx.fillRect(head.x - 8, head.y - 4, 8, 4);
  ctx.fillRect(head.x + 2, head.y - 5, 8, 4);
}

/** Doom's cloak, hanging from the shoulders behind the plate. */
function paintDoomCloak(ctx: CanvasRenderingContext2D, skeleton: Skeleton, pose: RigPose): void {
  const sway = 5 * Math.sin(pose.time * 1.6);
  polygon(ctx, [
    { x: skeleton.shoulderBack.x - 12, y: skeleton.shoulderBack.y - 10 },
    { x: skeleton.shoulderFront.x + 12, y: skeleton.shoulderFront.y - 10 },
    { x: skeleton.hip.x + 46 + sway, y: skeleton.hip.y + 72 },
    { x: skeleton.hip.x - 50 - sway, y: skeleton.hip.y + 78 },
  ]);
  paint(ctx, RIG_PALETTE.doomCloak);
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
  captain_america: humanoidLayers(),
  thor_stormbreaker: humanoidLayers(),
  doctor_strange: humanoidLayers(),
  ultron_prime: humanoidLayers(),
  baron_mordo: humanoidLayers(),
  baron_maestro: humanoidLayers(),
  proxima_midnight: humanoidLayers(),
  god_emperor_doom: humanoidLayers(),
  repair_drone: droneLayers(),
};

/** How tall a rig stands, in rig units. Used to lay out the stage. */
export function rigHeight(kind: RigKind): number {
  if (kind === 'repair_drone') {
    return 100;
  }
  return HUMANOID_STYLES[kind].proportions.hipHeight +
    HUMANOID_STYLES[kind].proportions.torso +
    HUMANOID_STYLES[kind].proportions.neck +
    HUMANOID_STYLES[kind].proportions.headRadius * 2;
}

/** One aimed-at area of a rig, in the stage's logical space. */
export interface RigZone {
  readonly region: BodyPartRegion;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The stage-space boxes an aimed attack can land on, in hit-test order.
 *
 * Order matters because the boxes can overlap: the head is tested first, then each arm,
 * then the chest, then the legs. A click therefore resolves to the smaller thing it is
 * actually on, never to the torso just because the torso is bigger. Each arm gets its own
 * box rather than one box around both, because a single box would span the shoulders and
 * swallow the chest between them.
 */
export function rigZones(
  kind: RigKind,
  pose: RigPose,
  placement: RigPlacement,
): readonly RigZone[] {
  const facing = placement.facing ?? 1;
  const scale = placement.scale;
  const toStage = (point: Point): Point => ({
    x: placement.x + point.x * scale * facing,
    y: placement.y + point.y * scale,
  });
  const box = (
    region: BodyPartRegion,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): RigZone => {
    const a = toStage({ x: left, y: top });
    const b = toStage({ x: right, y: bottom });
    return {
      region,
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(b.x - a.x),
      height: Math.abs(b.y - a.y),
    };
  };

  if (kind === 'repair_drone') {
    // A drone has no limbs, so its parts are the shell top, the two claws either side of
    // the shell, the shell itself and the thruster underneath. The claws are separate
    // boxes so they cannot cover the shell between them.
    const centre = droneBodyCentre(pose);
    return [
      box('head', centre.x - 20, centre.y - 26, centre.x + 20, centre.y - 4),
      box('arm', centre.x - 56, centre.y - 4, centre.x - 24, centre.y + 14),
      box('arm', centre.x + 24, centre.y - 4, centre.x + 56, centre.y + 14),
      box('chest', centre.x - 24, centre.y - 4, centre.x + 24, centre.y + 20),
      box('leg', centre.x - 18, centre.y + 20, centre.x + 18, centre.y + 34),
    ];
  }

  const proportions = HUMANOID_STYLES[kind].proportions;
  const skeleton = buildSkeleton(pose, proportions);
  const halfTorso = Math.max(proportions.shoulderWidth, proportions.hipWidth) / 2 + 6;
  const spineLeft = Math.min(skeleton.chest.x, skeleton.hip.x);
  const spineRight = Math.max(skeleton.chest.x, skeleton.hip.x);
  const arm = (points: readonly Point[]): RigZone =>
    box(
      'arm',
      Math.min(...points.map((point) => point.x)) - 10,
      Math.min(...points.map((point) => point.y)) - 10,
      Math.max(...points.map((point) => point.x)) + 10,
      Math.max(...points.map((point) => point.y)) + 10,
    );

  return [
    // The neck counts as the head, so a click just under the chin still aims there.
    box(
      'head',
      skeleton.head.x - proportions.headRadius,
      skeleton.head.y - proportions.headRadius,
      skeleton.head.x + proportions.headRadius,
      skeleton.chest.y,
    ),
    arm([skeleton.shoulderFront, skeleton.elbowFront, skeleton.handFront]),
    arm([skeleton.shoulderBack, skeleton.elbowBack, skeleton.handBack]),
    box('chest', spineLeft - halfTorso, skeleton.chest.y, spineRight + halfTorso, skeleton.hip.y),
    box('leg', spineLeft - halfTorso, skeleton.hip.y, spineRight + halfTorso, 0),
  ];
}

/** The region a stage-space point lands on, or null when it misses the rig. */
export function rigRegionAt(
  kind: RigKind,
  pose: RigPose,
  placement: RigPlacement,
  point: { readonly x: number; readonly y: number },
): BodyPartRegion | null {
  for (const zone of rigZones(kind, pose, placement)) {
    if (
      point.x >= zone.x &&
      point.x <= zone.x + zone.width &&
      point.y >= zone.y &&
      point.y <= zone.y + zone.height
    ) {
      return zone.region;
    }
  }
  return null;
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
  const style: HumanoidStyle =
    kind === 'repair_drone' ? ULTRON_STYLE : HUMANOID_STYLES[kind];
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

/** The comic onomatopoeia the stage can shout. Each hero attack owns a distinct word. */
export const ONOMATOPOEIA = [
  'ZAP-POW!',
  'CRAAACK!',
  'CLANG!',
  'BZZZAM!',
  'KRA-KOOM!',
  'RIK-RIK-RIK!',
  'KA-CHUNK!',
  'KRAK-AK-AK!',
  'BIFROST-BOOM!',
  'FZZT!',
  'WHORL!',
  'TICK-TOCK!',
] as const;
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
