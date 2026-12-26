/**
 * The real-time stage: where the fixed-tick arena sits on the canvas, and how one frame of
 * a real-time fight is painted.
 *
 * The engine's arena is `combat.realtime.hero.arena_width` x `arena_height` stage units.
 * The canvas is authored in a logical 1280x720 space, so the arena is centred inside it
 * and every engine coordinate is offset by `ARENA_OFFSET` before it is drawn. Nothing here
 * reads engine state to make a decision: a frame is a pure function of the state it is
 * handed plus the presentation visuals the presenter has queued.
 *
 * Depth is the arena's own y axis. Figures stand with their feet on their engine position,
 * so an entity further down the arena is drawn in front of one further up.
 */

import type { RtState, RtTelegraph } from '../engine/realtimeEngine';
import type { AbilitySlot, GameRules } from '../engine/rules';
import { findBodyPart, findVillain } from '../engine/rules';
import type { GlowSprites, RigKind, RigPlacement, RigPose } from './vfx/vectorRigs';
import {
  RIG_PALETTE,
  displayFontStack,
  drawRig,
  glowSprites,
  hexToRgba,
  heroRigKind,
  rigZones,
} from './vfx/vectorRigs';

/** Left edge of the arena inside the logical 1280x720 space. */
export const ARENA_OFFSET_X = 40;

/** Top edge of the arena inside the logical 1280x720 space. */
export const ARENA_OFFSET_Y = 60;

/** How large a hero rig is drawn, relative to its rig units. */
export const HERO_SCALE = 0.95;

/** How large a villain rig is drawn. The contract gives the villain the larger hit circle. */
export const VILLAIN_SCALE = 1.35;

/** How far above its feet a figure's chest sits, in stage units per unit of scale. */
const CHEST_HEIGHT = 120;

/** One travelling or bursting effect the presenter has queued. */
export interface RtVisual {
  readonly kind: 'hero_shot' | 'villain_shot' | 'impact' | 'slash';
  readonly from: { readonly x: number; readonly y: number };
  readonly to: { readonly x: number; readonly y: number };
  /** Ticks the effect has been alive. */
  readonly elapsed: number;
  /** Ticks the effect lives for. */
  readonly total: number;
  readonly colour: string;
  /** Ability slot, for a hero shot; absent otherwise. */
  readonly slot?: AbilitySlot;
  /** Ability archetype, for a hero shot; absent otherwise. */
  readonly archetype?: string;
  /** Hero that owns the attack, so two heroes never share one projectile treatment. */
  readonly heroId?: string;
  /** Contract ability id, so each attack in a kit keeps its own silhouette. */
  readonly abilityId?: string;
  /** Authorized attack level. Higher levels add rings, sparks and impact size. */
  readonly level?: number;
}

/** Everything one frame of the stage is painted from. */
export interface RtFrame {
  readonly state: RtState;
  readonly visuals: readonly RtVisual[];
  readonly heroPose: RigPose;
  readonly villainPose: RigPose;
  /** Seconds since the fight began. */
  readonly time: number;
  readonly shake: { readonly x: number; readonly y: number };
  readonly aimedPartId: string | null;
}

/** Map an engine arena coordinate onto the logical canvas space. */
export function arenaToStage(x: number, y: number): { readonly x: number; readonly y: number } {
  return { x: ARENA_OFFSET_X + x, y: ARENA_OFFSET_Y + y };
}

const VILLAIN_RIG_KINDS: Readonly<Record<string, RigKind>> = {
  ultron_prime: 'ultron_prime',
  baron_mordo: 'baron_mordo',
  baron_maestro: 'baron_maestro',
  proxima_midnight: 'proxima_midnight',
  god_emperor_doom: 'god_emperor_doom',
};

/**
 * The rig that draws a villain.
 *
 * Every contract villain has a rig of its own. An id the contract does not ship falls back
 * to Ultron rather than painting nothing, so a new villain is visible before it is drawn.
 */
export function villainRigKind(villainId: string): RigKind {
  return VILLAIN_RIG_KINDS[villainId] ?? 'ultron_prime';
}

/** The colour a hero's energy reads as, by hero id. */
export function heroEnergyColour(heroId: string): string {
  switch (heroId) {
    case 'captain_america':
      return RIG_PALETTE.shieldSilver;
    case 'thor_stormbreaker':
      return RIG_PALETTE.arcCyan;
    case 'doctor_strange':
      return RIG_PALETTE.eldritchGold;
    default:
      return RIG_PALETTE.arcCyan;
  }
}

/** Where the hero stands in its fixed entry zone, facing the villain. */
export function heroPlacement(state: RtState): RigPlacement {
  const hero = state.hero;
  const villain = state.rules.combat.realtime.villain;
  const point = arenaToStage(hero.x, hero.y);
  const jumpTicks = state.rules.combat.realtime.hero.jump_ticks;
  const jumpProgress = jumpTicks > 0 ? 1 - hero.jump_ticks / jumpTicks : 0;
  return {
    x: point.x,
    y: point.y - Math.sin(jumpProgress * Math.PI) * 90,
    scale: HERO_SCALE,
    // A defending hero never turns its back on the villain.
    facing: villain.x >= hero.x ? 1 : -1,
  };
}

/** Where the villain stands. The villain always faces the hero. */
export function villainPlacement(state: RtState): RigPlacement {
  const rules = state.rules.combat.realtime.villain;
  const hero = state.hero;
  const point = arenaToStage(rules.x, rules.y);
  return {
    x: point.x,
    y: point.y,
    scale: VILLAIN_SCALE,
    facing: hero.x <= rules.x ? -1 : 1,
  };
}

/** The stage point a body part occupies, used as the target of an aimed shot. */
export function partPoint(
  state: RtState,
  pose: RigPose,
  partId: string,
): { readonly x: number; readonly y: number } {
  const placement = villainPlacement(state);
  const part = findBodyPart(state.rules, partId);
  const zone = rigZones(villainRigKind(state.villain_id), pose, placement).find(
    (entry) => entry.region === part.region,
  );
  if (zone === undefined) {
    return { x: placement.x, y: placement.y - CHEST_HEIGHT * placement.scale };
  }
  return { x: zone.x + zone.width / 2, y: zone.y + zone.height / 2 };
}

/** The stage point a hero's shots leave from. */
export function heroMuzzle(state: RtState): { readonly x: number; readonly y: number } {
  const placement = heroPlacement(state);
  return {
    x: placement.x + (placement.facing ?? 1) * 34 * placement.scale,
    y: placement.y - CHEST_HEIGHT * placement.scale,
  };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function easeOutCubic(value: number): number {
  const t = clamp01(value);
  return 1 - Math.pow(1 - t, 3);
}

/** How far through its warning a telegraph is, 0 at the start and 1 as it lands. */
export function telegraphProgress(_rules: GameRules, telegraph: RtTelegraph): number {
  if (telegraph.total_ticks <= 0) {
    return 1;
  }
  return clamp01(1 - telegraph.ticks_left / telegraph.total_ticks);
}

function drawArena(ctx: CanvasRenderingContext2D, state: RtState): void {
  const rules = state.rules.combat.realtime.hero;
  const width = rules.arena_width;
  const height = rules.arena_height;

  ctx.fillStyle = RIG_PALETTE.void;
  ctx.fillRect(0, 0, 1280, 720);

  // A horizon glow behind the arena, so the floor reads as lit ground rather than a box.
  const sprites = glowSprites();
  const horizon = sprites.get(RIG_PALETTE.ultronViolet, 420);
  if (horizon !== null) {
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.drawImage(horizon, 640 - 420, ARENA_OFFSET_Y - 300, 840, 840);
    ctx.restore();
  }

  ctx.save();
  ctx.translate(ARENA_OFFSET_X, ARENA_OFFSET_Y);

  // The floor.
  const floor = ctx.createLinearGradient(0, 0, 0, height);
  floor.addColorStop(0, '#141a36');
  floor.addColorStop(1, '#0b0f22');
  ctx.fillStyle = floor;
  ctx.fillRect(0, 0, width, height);

  // Depth lines: brighter and wider toward the viewer, so y reads as distance.
  for (let row = 0; row <= 12; row += 1) {
    const t = row / 12;
    const y = t * height;
    ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, 0.05 + 0.09 * t);
    ctx.fillRect(0, y, width, 1 + t * 1.5);
  }
  for (let column = 0; column <= 20; column += 1) {
    const x = (column / 20) * width;
    ctx.fillStyle = hexToRgba(RIG_PALETTE.cream, 0.04);
    ctx.fillRect(x, 0, 1, height);
  }

  ctx.lineWidth = 3;
  ctx.strokeStyle = hexToRgba(RIG_PALETTE.cream, 0.55);
  ctx.strokeRect(0, 0, width, height);
  ctx.restore();
}

function drawTelegraph(ctx: CanvasRenderingContext2D, state: RtState): void {
  const telegraph = state.telegraph;
  if (telegraph === null) {
    return;
  }
  const progress = telegraphProgress(state.rules, telegraph);
  const colour = telegraph.unblockable ? RIG_PALETTE.perfectGold : RIG_PALETTE.ultronCrimson;
  const hero = state.rules.combat.realtime.hero;
  const point = arenaToStage(telegraph.x, telegraph.y);

  ctx.save();
  ctx.translate(ARENA_OFFSET_X, ARENA_OFFSET_Y);

  if (telegraph.kind === 'beam') {
    const top = telegraph.y - telegraph.half_width;
    const height = telegraph.half_width * 2;
    ctx.fillStyle = hexToRgba(colour, 0.12 + 0.3 * progress);
    ctx.fillRect(0, top, hero.arena_width, height);
    // The closing edge: it reaches the full band exactly as the beam fires.
    ctx.fillStyle = hexToRgba(colour, 0.35);
    const closing = height * progress;
    ctx.fillRect(0, telegraph.y - closing / 2, hero.arena_width, closing);
    ctx.lineWidth = 3;
    ctx.strokeStyle = hexToRgba(colour, 0.9);
    ctx.strokeRect(0, top, hero.arena_width, height);
  } else {
    const radius = telegraph.radius;
    ctx.beginPath();
    ctx.arc(telegraph.x, telegraph.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = hexToRgba(colour, 0.12 + 0.28 * progress);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = hexToRgba(colour, 0.9);
    ctx.stroke();
    // The inner ring closes on the outer one as the strike lands.
    ctx.beginPath();
    ctx.arc(telegraph.x, telegraph.y, Math.max(2, radius * (1 - progress)), 0, Math.PI * 2);
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexToRgba(RIG_PALETTE.white, 0.75);
    ctx.stroke();
  }
  ctx.restore();

  if (progress > 0.05) {
    ctx.save();
    ctx.font = `40px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 8;
    ctx.strokeStyle = RIG_PALETTE.ink;
    const postures = state.rules.combat.realtime.postures;
    const label = telegraph.unblockable
      ? 'UNBLOCKABLE!'
      : postures.jump_avoids.includes(telegraph.kind)
        ? 'JUMP!'
        : postures.crouch_avoids.includes(telegraph.kind)
          ? 'CROUCH!'
          : 'INCOMING!';
    ctx.strokeText(label, point.x, point.y - 8);
    ctx.fillStyle = colour;
    ctx.fillText(label, point.x, point.y - 8);
    ctx.restore();
  }
}

function drawVisual(
  ctx: CanvasRenderingContext2D,
  sprites: GlowSprites,
  visual: RtVisual,
): void {
  const t = clamp01(visual.elapsed / Math.max(1, visual.total));
  const level = Math.max(1, visual.level ?? 1);
  const levelScale = 1 + (level - 1) * 0.18;

  if (visual.kind === 'impact') {
    const radius = (20 + 70 * easeOutCubic(t)) * levelScale;
    ctx.save();
    ctx.globalAlpha = 1 - t;
    ctx.beginPath();
    ctx.arc(visual.to.x, visual.to.y, radius, 0, Math.PI * 2);
    ctx.lineWidth = 6 * (1 - t) + 1;
    ctx.strokeStyle = visual.colour;
    ctx.stroke();
    ctx.restore();
    const burstSize = Math.round(90 * levelScale);
    const burst = sprites.get(visual.colour, burstSize);
    if (burst !== null) {
      ctx.save();
      ctx.globalAlpha = (1 - t) * 0.9;
      ctx.drawImage(
        burst,
        visual.to.x - burstSize,
        visual.to.y - burstSize,
        burstSize * 2,
        burstSize * 2,
      );
      ctx.restore();
    }
    // Hero-specific impact silhouettes: shield stars, lightning forks, mandala rings and
    // repulsor shockwaves make the four kits readable at the point of contact.
    ctx.save();
    ctx.globalAlpha = 1 - t;
    ctx.strokeStyle = RIG_PALETTE.white;
    ctx.lineWidth = 3;
    const spikes = visual.heroId === 'captain_america' ? 5 : visual.heroId === 'thor_stormbreaker' ? 7 : 0;
    for (let index = 0; index < spikes; index += 1) {
      const angle = (index / spikes) * Math.PI * 2 + t * 0.6;
      ctx.beginPath();
      ctx.moveTo(visual.to.x + Math.cos(angle) * radius * 0.35, visual.to.y + Math.sin(angle) * radius * 0.35);
      ctx.lineTo(visual.to.x + Math.cos(angle) * radius * 1.25, visual.to.y + Math.sin(angle) * radius * 1.25);
      ctx.stroke();
    }
    if (visual.heroId === 'doctor_strange') {
      for (let ring = 1; ring <= 3; ring += 1) {
        ctx.beginPath();
        ctx.arc(visual.to.x, visual.to.y, radius * ring * 0.42, t * 3, t * 3 + Math.PI * 1.4);
        ctx.stroke();
      }
    }
    if (visual.heroId === 'iron_man_mk85') {
      ctx.beginPath();
      ctx.ellipse(visual.to.x, visual.to.y, radius * 1.5, radius * 0.55, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
    drawAbilityImpact(ctx, visual, radius, t, level);
    return;
  }

  if (visual.kind === 'slash') {
    const reach = easeOutCubic(Math.min(1, t * 2.4));
    ctx.save();
    ctx.globalAlpha = 1 - t;
    ctx.lineCap = 'round';
    ctx.strokeStyle = visual.colour;
    ctx.lineWidth = 10 * (1 - t) + 2;
    ctx.beginPath();
    ctx.moveTo(visual.from.x, visual.from.y);
    ctx.lineTo(
      visual.from.x + (visual.to.x - visual.from.x) * reach,
      visual.from.y + (visual.to.y - visual.from.y) * reach,
    );
    ctx.stroke();
    ctx.restore();
    return;
  }

  // A travelling projectile, with a tail along the line it has covered.
  const head = easeOutCubic(t);
  const x = visual.from.x + (visual.to.x - visual.from.x) * head;
  const y = visual.from.y + (visual.to.y - visual.from.y) * head;
  const tail = Math.max(0, head - 0.22);
  const tailX = visual.from.x + (visual.to.x - visual.from.x) * tail;
  const tailY = visual.from.y + (visual.to.y - visual.from.y) * tail;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = hexToRgba(visual.colour, 0.75);
  ctx.lineWidth = (visual.kind === 'villain_shot' ? 12 : 8) * levelScale;
  ctx.beginPath();
  if (visual.archetype === 'lightning' || visual.archetype === 'bolt') {
    // Jagged energy: the midpoint is displaced by a deterministic zigzag keyed on progress.
    const steps = 6;
    ctx.moveTo(tailX, tailY);
    for (let step = 1; step <= steps; step += 1) {
      const along = step / steps;
      const offset = step === steps ? 0 : (step % 2 === 0 ? 1 : -1) * 14 * levelScale;
      ctx.lineTo(
        tailX + (x - tailX) * along,
        tailY + (y - tailY) * along + offset,
      );
    }
  } else if (visual.archetype === 'portal' || visual.archetype === 'time') {
    ctx.setLineDash([18, 10]);
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(x, y);
  } else if (visual.archetype === 'ricochet' || visual.archetype === 'counter') {
    ctx.setLineDash([34, 6]);
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(x, y);
  } else {
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
  drawAbilityProjectile(ctx, visual, tailX, tailY, x, y, t, levelScale);

  if (visual.archetype === 'beam' || visual.archetype === 'charged_blast') {
    // Heavy attacks carry a second rail and a muzzle ring.
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = hexToRgba(RIG_PALETTE.white, 0.7);
    ctx.lineWidth = 3 * levelScale;
    ctx.beginPath();
    ctx.moveTo(tailX, tailY);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(visual.from.x, visual.from.y, 18 * levelScale * (1 - t), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  if (visual.archetype === 'melee' || visual.archetype === 'cleave' || visual.archetype === 'bifrost') {
    // Close-range kits travel as an arc rather than a bolt.
    ctx.save();
    ctx.globalAlpha = 1 - t;
    ctx.strokeStyle = visual.colour;
    ctx.lineWidth = 12 * levelScale;
    ctx.beginPath();
    ctx.arc(
      visual.from.x + (visual.to.x - visual.from.x) * head,
      visual.from.y + (visual.to.y - visual.from.y) * head,
      46 * levelScale,
      -Math.PI * 0.6,
      Math.PI * 0.6,
    );
    ctx.stroke();
    ctx.restore();
  }

  const sprite = sprites.get(visual.colour, 40);
  if (sprite !== null) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(sprite, x - 40, y - 40, 80, 80);
    ctx.restore();
  }
  const core = sprites.get(RIG_PALETTE.white, 16);
  if (core !== null) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(core, x - 16, y - 16, 32, 32);
    ctx.restore();
  }
}

/** The contact silhouette for one contract ability. */
function drawAbilityImpact(
  ctx: CanvasRenderingContext2D,
  visual: RtVisual,
  radius: number,
  t: number,
  level: number,
): void {
  ctx.save();
  ctx.globalAlpha = 1 - t;
  ctx.strokeStyle = RIG_PALETTE.white;
  ctx.lineWidth = 3;
  const { x, y } = visual.to;

  switch (visual.abilityId) {
    case 'repulsor_burst':
      ctx.beginPath();
      ctx.arc(x, y, radius * 0.55, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'unibeam':
      ctx.beginPath();
      ctx.moveTo(x - radius * 1.6, y);
      ctx.lineTo(x + radius * 1.6, y);
      ctx.stroke();
      break;
    case 'charged_repulsor':
      for (let ring = 1; ring <= level + 1; ring += 1) {
        ctx.beginPath();
        ctx.ellipse(x, y, radius * ring * 0.42, radius * ring * 0.2, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      break;
    case 'shield_bash':
      for (let point = 0; point < 5; point += 1) {
        const angle = (point / 5) * Math.PI * 2 - Math.PI / 2;
        ctx.beginPath();
        ctx.moveTo(x + Math.cos(angle) * radius * 0.3, y + Math.sin(angle) * radius * 0.3);
        ctx.lineTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius);
        ctx.stroke();
      }
      break;
    case 'vibranium_ricochet':
      for (let bounce = -1; bounce <= 1; bounce += 1) {
        ctx.beginPath();
        ctx.moveTo(x - radius, y + bounce * radius * 0.35);
        ctx.lineTo(x, y - bounce * radius * 0.35);
        ctx.lineTo(x + radius, y + bounce * radius * 0.35);
        ctx.stroke();
      }
      break;
    case 'aegis_counter':
      ctx.beginPath();
      ctx.arc(x, y, radius * 0.9, Math.PI * 0.15, Math.PI * 1.85);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, radius * 0.55, Math.PI * 0.15, Math.PI * 1.85);
      ctx.stroke();
      break;
    case 'stormbreaker_cleave':
      ctx.beginPath();
      ctx.arc(x, y, radius, -Math.PI * 0.75, Math.PI * 0.25);
      ctx.stroke();
      break;
    case 'thunder_caller':
      for (let fork = 0; fork < level + 2; fork += 1) {
        const offset = (fork - (level + 1) / 2) * radius * 0.3;
        ctx.beginPath();
        ctx.moveTo(x + offset, y - radius * 1.4);
        ctx.lineTo(x - offset * 0.4, y - radius * 0.4);
        ctx.lineTo(x + offset * 0.5, y + radius * 0.2);
        ctx.lineTo(x, y + radius * 1.2);
        ctx.stroke();
      }
      break;
    case 'bifrost_forge_surge':
      for (let band = 0; band < level + 2; band += 1) {
        ctx.strokeRect(x - radius * (1.2 - band * 0.18), y - 5, radius * (2.4 - band * 0.36), 10);
      }
      break;
    case 'bolt_of_balthakk':
      ctx.beginPath();
      ctx.moveTo(x - radius, y - radius * 0.5);
      ctx.lineTo(x - radius * 0.2, y);
      ctx.lineTo(x - radius * 0.5, y + radius * 0.6);
      ctx.lineTo(x + radius, y + radius * 0.3);
      ctx.stroke();
      break;
    case 'astral_portals':
      for (let ring = 1; ring <= 2; ring += 1) {
        ctx.setLineDash([10, 8]);
        ctx.beginPath();
        ctx.arc(x, y, radius * ring * 0.5, t * 3, t * 3 + Math.PI * 2);
        ctx.stroke();
      }
      break;
    case 'eye_of_agamotto':
      ctx.beginPath();
      ctx.ellipse(x, y, radius * 1.2, radius * 0.6, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, radius * 0.28, 0, Math.PI * 2);
      ctx.stroke();
      break;
    default:
      break;
  }
  ctx.restore();
}

/** The travelling silhouette for one contract ability. */
function drawAbilityProjectile(
  ctx: CanvasRenderingContext2D,
  visual: RtVisual,
  tailX: number,
  tailY: number,
  x: number,
  y: number,
  t: number,
  levelScale: number,
): void {
  ctx.save();
  ctx.globalAlpha = 1 - t * 0.6;
  ctx.strokeStyle = RIG_PALETTE.white;
  ctx.lineWidth = 2 * levelScale;
  const angle = Math.atan2(y - tailY, x - tailX);

  switch (visual.abilityId) {
    case 'repulsor_burst':
      ctx.beginPath();
      ctx.arc(x, y, 9 * levelScale, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'unibeam':
      ctx.beginPath();
      ctx.moveTo(tailX, tailY - 5 * levelScale);
      ctx.lineTo(x, y - 5 * levelScale);
      ctx.moveTo(tailX, tailY + 5 * levelScale);
      ctx.lineTo(x, y + 5 * levelScale);
      ctx.stroke();
      break;
    case 'charged_repulsor':
      for (let ring = 1; ring <= Math.max(1, visual.level ?? 1); ring += 1) {
        ctx.beginPath();
        ctx.arc(x, y, ring * 7 * levelScale, 0, Math.PI * 2);
        ctx.stroke();
      }
      break;
    case 'shield_bash':
    case 'vibranium_ricochet':
    case 'aegis_counter':
      ctx.translate(x, y);
      ctx.rotate(angle + t * 14);
      ctx.beginPath();
      ctx.arc(0, 0, 13 * levelScale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-13 * levelScale, 0);
      ctx.lineTo(13 * levelScale, 0);
      ctx.moveTo(0, -13 * levelScale);
      ctx.lineTo(0, 13 * levelScale);
      ctx.stroke();
      break;
    case 'stormbreaker_cleave':
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(-18 * levelScale, 0);
      ctx.lineTo(12 * levelScale, -12 * levelScale);
      ctx.lineTo(18 * levelScale, 0);
      ctx.lineTo(12 * levelScale, 12 * levelScale);
      ctx.closePath();
      ctx.stroke();
      break;
    case 'thunder_caller':
    case 'bifrost_forge_surge':
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      ctx.lineTo((tailX + x) / 2, (tailY + y) / 2 - 16 * levelScale);
      ctx.lineTo(x, y);
      ctx.stroke();
      break;
    case 'bolt_of_balthakk':
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      ctx.lineTo(tailX + (x - tailX) * 0.35, tailY + (y - tailY) * 0.35 + 10);
      ctx.lineTo(tailX + (x - tailX) * 0.7, tailY + (y - tailY) * 0.7 - 10);
      ctx.lineTo(x, y);
      ctx.stroke();
      break;
    case 'astral_portals':
    case 'eye_of_agamotto':
      ctx.setLineDash([5, 7]);
      ctx.beginPath();
      ctx.arc(x, y, 15 * levelScale, 0, Math.PI * 2);
      ctx.stroke();
      break;
    default:
      break;
  }
  ctx.restore();
}

/** Mark the body part Enter will target, on the deterministic stage clock. */
function drawAimMarker(ctx: CanvasRenderingContext2D, frame: RtFrame): void {
  if (frame.aimedPartId === null) {
    return;
  }
  const part = findBodyPart(frame.state.rules, frame.aimedPartId);
  const placement = villainPlacement(frame.state);
  const zone = rigZones(villainRigKind(frame.state.villain_id), frame.villainPose, placement).find(
    (entry) => entry.region === part.region,
  );
  if (zone === undefined) {
    return;
  }
  const pulse = 0.5 + 0.5 * Math.sin(frame.time * 9);
  const inset = 4 - pulse * 3;
  ctx.save();
  ctx.strokeStyle = RIG_PALETTE.perfectGold;
  ctx.lineWidth = 4;
  ctx.setLineDash([12, 7]);
  ctx.strokeRect(zone.x + inset, zone.y + inset, zone.width - inset * 2, zone.height - inset * 2);
  ctx.setLineDash([]);
  ctx.fillStyle = hexToRgba(RIG_PALETTE.perfectGold, 0.1 + pulse * 0.08);
  ctx.fillRect(zone.x, zone.y, zone.width, zone.height);
  ctx.font = `18px ${displayFontStack()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = 5;
  ctx.strokeStyle = RIG_PALETTE.ink;
  ctx.strokeText('TARGET', zone.x + zone.width / 2, zone.y - 4);
  ctx.fillStyle = RIG_PALETTE.perfectGold;
  ctx.fillText('TARGET', zone.x + zone.width / 2, zone.y - 4);
  ctx.restore();
}

/** Paint one frame of a real-time fight. */
export function drawRtStage(
  ctx: CanvasRenderingContext2D,
  rules: GameRules,
  frame: RtFrame,
  drawPopups: (ctx: CanvasRenderingContext2D) => void,
): void {
  const sprites = glowSprites();
  const state = frame.state;

  ctx.save();
  ctx.translate(frame.shake.x, frame.shake.y);

  drawArena(ctx, state);
  drawTelegraph(ctx, state);

  // Entities are painted back to front by their arena y, so the nearer one overlaps.
  const hero = heroPlacement(state);
  const villain = villainPlacement(state);
  const villainFirst = villain.y <= hero.y;

  const paintHero = (): void => {
    drawRig(ctx, heroRigKind(state.hero.hero_id), frame.heroPose, hero, sprites);
  };
  const paintVillain = (): void => {
    drawRig(ctx, villainRigKind(state.villain_id), frame.villainPose, villain, sprites);
  };

  if (villainFirst) {
    paintVillain();
    paintHero();
  } else {
    paintHero();
    paintVillain();
  }

  drawAimMarker(ctx, frame);

  for (const visual of frame.visuals) {
    drawVisual(ctx, sprites, visual);
  }

  drawPopups(ctx);
  ctx.restore();

  // A named villain is drawn on the stage itself, so the HUD and the arena agree.
  const definition = findVillain(rules, state.villain_id);
  if (definition !== undefined) {
    ctx.save();
    ctx.font = `26px ${displayFontStack()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 6;
    ctx.strokeStyle = RIG_PALETTE.ink;
    ctx.strokeText(definition.name, villain.x, villain.y + 150);
    ctx.fillStyle = RIG_PALETTE.cream;
    ctx.fillText(definition.name, villain.x, villain.y + 150);
    ctx.restore();
  }
}
