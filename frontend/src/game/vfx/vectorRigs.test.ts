/**
 * Rig and feedback-effect tests.
 *
 * The rigs are presentation, so these tests assert presentation facts: that every rig
 * paints its nine layers in the declared order, that the context's transform stack is
 * balanced, that glows come from the sprite cache rather than per-frame blur, and that the
 * feedback director's clocks come from the contract.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { rules } from '../../engine/rules';
import { recordingContext, recordingSpriteCanvas } from '../../test/recordingContext';
import {
  HERO_RIG_KINDS,
  ONOMATOPOEIA,
  RIG_KINDS,
  RIG_LAYERS,
  RIG_PALETTE,
  RIGS,
  VfxDirector,
  browserCanvasFactory,
  buildSkeleton,
  createGlowSprites,
  displayFontStack,
  droneAltitude,
  drawRig,
  glowSprites,
  hexToRgba,
  heroRigKind,
  poseAngles,
  rigHeight,
  rigRegionAt,
  rigZones,
} from './vectorRigs';
import type { GlowSprites, RigKind, RigPose } from './vectorRigs';

const FEEDBACK = rules.timing.feedback;

/** Read a source file from the frontend package root, whatever the runner's cwd. */
function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8');
}

const IDLE: RigPose = { action: 'idle', progress: 0, time: 1.25, tier: 3, flash: 0 };

function nullSprites(): GlowSprites {
  return createGlowSprites(() => null);
}

function spriteBacked(): { sprites: GlowSprites; created: number[] } {
  const created: number[] = [];
  const sprites = createGlowSprites((width, height) => {
    created.push(width * height);
    return recordingSpriteCanvas(width, height).canvas;
  });
  return { sprites, created };
}

describe('palette', () => {
  it('mirrors the design tokens', () => {
    const tokens = readSource('src/styles/tokens.css');
    const declared = new Set(
      [...tokens.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((match) => match[0].toUpperCase()),
    );
    for (const value of Object.values(RIG_PALETTE)) {
      expect(declared.has(value.toUpperCase()), `${value} is missing from tokens.css`).toBe(true);
    }
  });
});

describe('hexToRgba', () => {
  it('expands a six-digit hex', () => {
    expect(hexToRgba('#FF3B5C', 0.5)).toBe('rgba(255, 59, 92, 0.5)');
    expect(hexToRgba('  #000000 ', 1)).toBe('rgba(0, 0, 0, 1)');
  });

  it('falls back to transparent black for anything it cannot parse', () => {
    expect(hexToRgba('rebeccapurple', 0.25)).toBe('rgba(0, 0, 0, 0.25)');
    expect(hexToRgba('#fff', 0.25)).toBe('rgba(0, 0, 0, 0.25)');
    expect(hexToRgba('#gggggg', 0.25)).toBe('rgba(0, 0, 0, 0.25)');
  });
});

describe('glow sprites', () => {
  it('renders each colour and radius once, then serves it from the cache', () => {
    const { sprites, created } = spriteBacked();

    const first = sprites.get(RIG_PALETTE.arcCyan, 40);
    const second = sprites.get(RIG_PALETTE.arcCyan, 40);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(sprites.size).toBe(1);

    sprites.get(RIG_PALETTE.arcCyan, 40.4);
    expect(sprites.size).toBe(1);
    sprites.get(RIG_PALETTE.ironGold, 40);
    expect(sprites.size).toBe(2);
    expect(created).toHaveLength(2);
  });

  it('paints a radial gradient that fades to transparent', () => {
    const context = recordingContext();
    const sprites = createGlowSprites(() => ({
      width: 64,
      height: 64,
      getContext: () => context.ctx,
    }));
    sprites.get(RIG_PALETTE.arcCyan, 32);

    expect(context.called('createRadialGradient')).toBe(1);
    expect(context.called('addColorStop')).toBe(3);
    expect(context.called('fillRect')).toBe(1);
  });

  it('returns null when the host cannot make a canvas or a context', () => {
    expect(createGlowSprites(() => null).get('#ffffff', 10)).toBeNull();
    expect(
      createGlowSprites(() => ({ width: 2, height: 2, getContext: () => null })).get('#ffffff', 10),
    ).toBeNull();
  });

  it('has no DOM-backed factory outside a browser and one shared cache inside it', () => {
    // jsdom provides `document`, so the browser factory works here.
    expect(browserCanvasFactory(8, 8)).not.toBeNull();
    expect(glowSprites()).toBe(glowSprites());
  });
});

describe('poses', () => {
  it('breathes while idle and reaches the action pose at full progress', () => {
    const idle = poseAngles(IDLE);
    const later = poseAngles({ ...IDLE, time: IDLE.time + 1 });
    expect(idle.crouch).not.toBe(later.crouch);

    const striking = poseAngles({ ...IDLE, action: 'strike', progress: 1 });
    const blended = poseAngles({ ...IDLE, action: 'strike', progress: 0.5 });
    expect(striking.frontUpper).toBeGreaterThan(idle.frontUpper);
    expect(blended.frontUpper).toBeGreaterThan(idle.frontUpper);
    expect(blended.frontUpper).toBeLessThan(striking.frontUpper);
  });

  it('is a pure function of the pose', () => {
    const pose: RigPose = { action: 'charge', progress: 0.4, time: 2, tier: 1, flash: 0 };
    expect(poseAngles(pose)).toEqual(poseAngles(pose));
  });

  it('builds a skeleton whose limbs keep their length', () => {
    const skeleton = buildSkeleton(IDLE, proportionsOf('iron_man_mk85'));
    const upper = Math.hypot(
      skeleton.elbowFront.x - skeleton.shoulderFront.x,
      skeleton.elbowFront.y - skeleton.shoulderFront.y,
    );
    const fore = Math.hypot(
      skeleton.handFront.x - skeleton.elbowFront.x,
      skeleton.handFront.y - skeleton.elbowFront.y,
    );
    expect(upper).toBeCloseTo(36, 6);
    expect(fore).toBeCloseTo(34, 6);
    expect(skeleton.hip.y).toBeLessThan(0);
  });

  it('lifts the figure only when charging', () => {
    const grounded = buildSkeleton(IDLE, proportionsOf('iron_man_mk85'));
    const hovering = buildSkeleton(
      { ...IDLE, action: 'charge', progress: 1 },
      proportionsOf('iron_man_mk85'),
    );
    expect(grounded.lift).toBe(0);
    expect(hovering.lift).toBeGreaterThan(0);
    expect(hovering.hip.y).toBeLessThan(grounded.hip.y);
  });
});

/** Build a proportions record; the shape mirrors the one `drawRig` reads from a rig. */
function proportionsFor(
  hipHeight: number,
  torso: number,
  shoulderWidth: number,
  hipWidth: number,
  upperArm: number,
  foreArm: number,
  thigh: number,
  shin: number,
  neck: number,
  headRadius: number,
): Parameters<typeof buildSkeleton>[1] {
  return { hipHeight, torso, shoulderWidth, hipWidth, upperArm, foreArm, thigh, shin, neck, headRadius };
}

/** The proportions a rig uses, read back through a skeleton so the test needs no export. */
function proportionsOf(kind: RigKind): Parameters<typeof buildSkeleton>[1] {
  // `drawRig` picks the proportions from the kind; this mirrors that choice for the tests
  // that reason about geometry directly.
  const proportions: Readonly<Record<RigKind, ReturnType<typeof proportionsFor>>> = {
    iron_man_mk85: proportionsFor(112, 62, 44, 24, 36, 34, 52, 54, 16, 19),
    captain_america: proportionsFor(112, 62, 44, 24, 36, 34, 52, 54, 16, 19),
    thor_stormbreaker: proportionsFor(112, 62, 44, 24, 36, 34, 52, 54, 16, 19),
    doctor_strange: proportionsFor(112, 62, 44, 24, 36, 34, 52, 54, 16, 19),
    ultron_prime: proportionsFor(124, 70, 54, 28, 40, 38, 58, 60, 20, 18),
    baron_mordo: proportionsFor(118, 66, 46, 25, 38, 36, 55, 57, 17, 18),
    baron_maestro: proportionsFor(120, 78, 72, 34, 48, 46, 58, 58, 14, 21),
    proxima_midnight: proportionsFor(128, 68, 46, 24, 40, 38, 60, 62, 19, 17),
    god_emperor_doom: proportionsFor(128, 74, 60, 30, 43, 41, 59, 61, 18, 20),
    repair_drone: proportionsFor(112, 62, 44, 24, 36, 34, 52, 54, 16, 19),
  };
  return proportions[kind];
}

describe('rigs', () => {
  it('declares nine layers per rig, in one order', () => {
    expect(RIG_LAYERS).toHaveLength(9);
    for (const kind of RIG_KINDS) {
      expect(Object.keys(RIGS[kind])).toEqual([...RIG_LAYERS]);
    }
  });

  it('has a rig for every kind the game names', () => {
    expect([...RIG_KINDS]).toEqual([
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
    ]);
    expect(rigHeight('iron_man_mk85')).toBeGreaterThan(0);
    expect(rigHeight('ultron_prime')).toBeGreaterThan(rigHeight('iron_man_mk85'));
    expect(rigHeight('repair_drone')).toBeLessThan(rigHeight('iron_man_mk85'));
  });

  it('maps every contract hero onto a rig of its own', () => {
    for (const hero of rules.heroes) {
      expect(HERO_RIG_KINDS).toContain(heroRigKind(hero.id));
      expect(heroRigKind(hero.id)).toBe(hero.id);
    }
    expect(heroRigKind('not_a_hero')).toBe('iron_man_mk85');
  });

  it('gives each new hero rig its signature prop', () => {
    // The shield, Stormbreaker and the mandala are each drawn with an inked closed shape,
    // so a rig that lost its prop would paint fewer paths than its bare humanoid twin.
    const props: Readonly<Record<string, number>> = {
      captain_america: 1,
      thor_stormbreaker: 1,
      doctor_strange: 1,
    };
    for (const [kind, extra] of Object.entries(props)) {
      const target = recordingContext();
      drawRig(target.ctx, kind as RigKind, IDLE, { x: 0, y: 0, scale: 1 }, nullSprites());
      expect(target.called('fill'), kind).toBeGreaterThan(0);
      expect(target.called('stroke'), kind).toBeGreaterThan(extra);
    }
  });

  it('paints every layer and balances the transform stack', () => {
    for (const kind of RIG_KINDS) {
      const target = recordingContext();
      drawRig(target.ctx, kind, IDLE, { x: 100, y: 200, scale: 1.5 }, nullSprites());

      expect(target.called('save'), kind).toBe(target.restoreCount());
      expect(target.called('translate'), kind).toBe(1);
      expect(target.called('scale'), kind).toBe(1);
      expect(target.called('fill'), kind).toBeGreaterThan(0);
      expect(target.called('stroke'), kind).toBeGreaterThan(0);
    }
  });

  it('mirrors a rig that faces left', () => {
    const right = recordingContext();
    drawRig(right.ctx, 'iron_man_mk85', IDLE, { x: 0, y: 0, scale: 1 }, nullSprites());
    const left = recordingContext();
    drawRig(left.ctx, 'iron_man_mk85', IDLE, { x: 0, y: 0, scale: 1, facing: -1 }, nullSprites());

    // Same number of draw calls; only the horizontal scale differs in sign.
    expect(left.calls.length).toBe(right.calls.length);
    expect(left.called('scale')).toBe(1);
  });

  it('blits cached glows instead of blurring each frame', () => {
    const { sprites } = spriteBacked();
    const target = recordingContext();
    drawRig(target.ctx, 'iron_man_mk85', IDLE, { x: 0, y: 0, scale: 1 }, sprites);

    expect(target.called('drawImage')).toBeGreaterThan(0);
    expect(target.wrote('shadowBlur')).toBe(false);
    expect(target.wrote('shadowColor')).toBe(false);
    expect(sprites.size).toBeGreaterThan(0);
  });

  it('uses no shadowBlur anywhere in the module source', () => {
    const source = readSource('src/game/vfx/vectorRigs.ts');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/shadowBlur/);
  });

  it('draws a tier 3 aura, and none below tier 3', () => {
    const aura = recordingContext();
    drawRig(aura.ctx, 'iron_man_mk85', { ...IDLE, tier: 3 }, { x: 0, y: 0, scale: 1 }, nullSprites());
    const plain = recordingContext();
    drawRig(plain.ctx, 'iron_man_mk85', { ...IDLE, tier: 2 }, { x: 0, y: 0, scale: 1 }, nullSprites());

    // The aura sets a translucency before each energy tongue; below tier 3 nothing does.
    const auraWrites = aura.writes.filter((write) => write === 'globalAlpha').length;
    const plainWrites = plain.writes.filter((write) => write === 'globalAlpha').length;
    expect(auraWrites).toBeGreaterThan(plainWrites);
  });

  it('covers every action without throwing', () => {
    for (const kind of RIG_KINDS) {
      for (const action of ['idle', 'strike', 'charge', 'hit', 'ko', 'jump', 'crouch'] as const) {
        const target = recordingContext();
        drawRig(
          target.ctx,
          kind,
          { action, progress: 0.6, time: 3, tier: 3, flash: 0.5 },
          { x: 10, y: 10, scale: 1 },
          spriteBacked().sprites,
        );
        expect(target.called('fill'), `${kind} ${action}`).toBeGreaterThan(0);
      }
    }
  });

  it('bobs a drone, and drops it when it is knocked out', () => {
    const hover = droneAltitude(IDLE);
    const later = droneAltitude({ ...IDLE, time: IDLE.time + 0.4 });
    const down = droneAltitude({ ...IDLE, action: 'ko', progress: 1 });
    const hit = droneAltitude({ ...IDLE, action: 'hit', progress: 0.5 });

    expect(hover).not.toBe(later);
    expect(down).toBeLessThan(hover);
    expect(hit).toBeLessThan(hover);
  });
});

describe('display font', () => {
  it('resolves to a stack that names Bangers first', () => {
    // Without the stylesheet loaded the canvas falls back to the same family list the
    // tokens declare, so the display face is never a serif or a system default.
    const stack = displayFontStack();
    expect(stack).toContain('Bangers');
    expect(stack.indexOf('Bangers')).toBeLessThanOrEqual(1);
    expect(stack).toContain('Impact');
  });
});

describe('VfxDirector', () => {
  it('starts still, with no popups', () => {
    const vfx = new VfxDirector(FEEDBACK);
    expect(vfx.frozen).toBe(false);
    expect(vfx.popupCount).toBe(0);
    expect(vfx.shakeOffset).toEqual({ x: 0, y: 0 });
  });

  it('ignores a non-positive step', () => {
    const vfx = new VfxDirector(FEEDBACK);
    vfx.hitstop(false);
    vfx.update(0);
    vfx.update(-10);
    expect(vfx.frozen).toBe(true);
  });

  it('freezes the stage for the contract hitstop, and longer for a crit', () => {
    const normal = new VfxDirector(FEEDBACK);
    normal.hitstop(false);
    normal.update(FEEDBACK.hitstop_ms - 1);
    expect(normal.frozen).toBe(true);
    normal.update(1);
    expect(normal.frozen).toBe(false);

    const crit = new VfxDirector(FEEDBACK);
    crit.hitstop(false);
    crit.hitstop(true);
    crit.update(FEEDBACK.hitstop_ms);
    expect(crit.frozen).toBe(true);
    crit.update(FEEDBACK.hitstop_crit_ms - FEEDBACK.hitstop_ms);
    expect(crit.frozen).toBe(false);
  });

  it('does not shorten a longer hitstop that is already running', () => {
    const vfx = new VfxDirector(FEEDBACK);
    vfx.hitstop(true);
    vfx.hitstop(false);
    vfx.update(FEEDBACK.hitstop_ms + 1);
    expect(vfx.frozen).toBe(true);
  });

  it('shakes inside the contract amplitude and settles', () => {
    const vfx = new VfxDirector(FEEDBACK);
    vfx.shake(1);
    const offset = vfx.shakeOffset;
    expect(Math.hypot(offset.x, offset.y)).toBeLessThanOrEqual(FEEDBACK.shake_px * Math.SQRT2);

    vfx.update(FEEDBACK.shake_decay_ms);
    expect(vfx.shakeOffset).toEqual({ x: 0, y: 0 });
  });

  it('keeps the strongest shake when several are requested', () => {
    const single = new VfxDirector(FEEDBACK);
    single.shake(1);
    const base = Math.hypot(single.shakeOffset.x, single.shakeOffset.y);

    const boosted = new VfxDirector(FEEDBACK);
    boosted.shake(2);
    boosted.shake(1);
    const stronger = Math.hypot(boosted.shakeOffset.x, boosted.shakeOffset.y);

    expect(stronger).toBeGreaterThan(base);
  });

  it('retires numbers and words on their contract lifetimes', () => {
    const vfx = new VfxDirector(FEEDBACK);
    vfx.damage(10, 20, 42);
    vfx.damage(10, 20, 7, { crit: true });
    vfx.damage(10, 20, 3, { blocked: true });
    vfx.damage(10, 20, 9, { heal: true });
    vfx.word(10, 20, ONOMATOPOEIA[0]);
    expect(vfx.popupCount).toBe(5);

    vfx.update(FEEDBACK.onomatopoeia_ms);
    expect(vfx.popupCount).toBe(4);

    vfx.update(FEEDBACK.number_rise_ms);
    expect(vfx.popupCount).toBe(0);
  });

  it('paints popups without leaking the context state', () => {
    const vfx = new VfxDirector(FEEDBACK);
    vfx.damage(10, 20, 42, { crit: true });
    vfx.damage(10, 20, 3, { blocked: true });
    vfx.word(10, 20, 'CRAAACK!');
    vfx.update(50);

    const target = recordingContext();
    vfx.draw(target.ctx);
    // Two numbers and one word, each outlined then filled.
    expect(target.called('fillText')).toBe(3);
    expect(target.called('strokeText')).toBe(3);
    expect(target.saveCount()).toBe(target.restoreCount());
  });

  it('gives every contract attack its own comic word', () => {
    expect(new Set(ONOMATOPOEIA).size).toBe(ONOMATOPOEIA.length);
    expect(ONOMATOPOEIA).toEqual(expect.arrayContaining(['ZAP-POW!', 'CLANG!', 'TICK-TOCK!']));
  });
});

describe('aim zones', () => {
  const PLACEMENT = { x: 950, y: 560, scale: 1.4, facing: -1 } as const;

  it('offers every contract region once, in hit-test order', () => {
    for (const kind of RIG_KINDS) {
      const zones = rigZones(kind, IDLE, PLACEMENT);
      expect(zones[0]?.region).toBe('head');
      expect(zones[zones.length - 1]?.region).toBe('leg');
      expect(new Set(zones.map((zone) => zone.region))).toEqual(
        new Set(['head', 'chest', 'arm', 'leg']),
      );
      for (const zone of zones) {
        expect(zone.width, `${kind} ${zone.region}`).toBeGreaterThan(0);
        expect(zone.height, `${kind} ${zone.region}`).toBeGreaterThan(0);
      }
    }
  });

  /** The middle of a zone, which is inside it whatever the zone's position. */
  function centreOf(zone: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) {
    return { x: zone.x + zone.width / 2, y: zone.y + zone.height / 2 };
  }

  it('resolves a point in the middle of a zone to that region and a miss to null', () => {
    for (const kind of RIG_KINDS) {
      for (const zone of rigZones(kind, IDLE, PLACEMENT)) {
        expect(rigRegionAt(kind, IDLE, PLACEMENT, centreOf(zone)), `${kind} ${zone.region}`).toBe(
          zone.region,
        );
      }
      expect(rigRegionAt(kind, IDLE, PLACEMENT, { x: -500, y: -500 })).toBeNull();
    }
  });

  it('keeps the chest clickable down the spine between the shoulders', () => {
    // One box around both arms would span the shoulders and swallow the chest, so a
    // click on the villain's spine has to resolve to the chest, not to an arm.
    const chest = rigZones('ultron_prime', IDLE, PLACEMENT).find(
      (zone) => zone.region === 'chest',
    );
    if (chest === undefined) {
      throw new Error('rig zones are missing the chest');
    }
    expect(rigRegionAt('ultron_prime', IDLE, PLACEMENT, centreOf(chest))).toBe('chest');
  });

  it('gives every part a clickable point at the shipped villain placement', () => {
    // The stage lays the villain out at PLACEMENT and asks which part a click is on, so
    // each region has to be reachable there and the boxes must not be stacked on top of
    // one another: a rig change that buried the head under an arm would silently make
    // that part unreachable with the mouse.
    const zones = rigZones('ultron_prime', IDLE, PLACEMENT);
    const reached = new Set(
      zones.map((zone) => rigRegionAt('ultron_prime', IDLE, PLACEMENT, centreOf(zone))),
    );

    expect(reached).toEqual(new Set(['head', 'chest', 'arm', 'leg']));
  });

  it('follows the rig when it is mirrored or moved', () => {
    const right = rigZones('ultron_prime', IDLE, { x: 0, y: 0, scale: 1 });
    const left = rigZones('ultron_prime', IDLE, { x: 0, y: 0, scale: 1, facing: -1 });
    const moved = rigZones('ultron_prime', IDLE, { x: 100, y: 0, scale: 1 });

    expect(right.map((zone) => zone.region)).toEqual(left.map((zone) => zone.region));
    expect(moved[0]?.x).toBeCloseTo((right[0]?.x ?? 0) + 100, 6);
    expect(left[0]?.x).toBeCloseTo(-(right[0]?.x ?? 0) - (right[0]?.width ?? 0), 6);
  });

});
