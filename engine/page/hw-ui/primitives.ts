// Hardware UI primitives (#1360): the framework-agnostic list Layer 1 draws. No DOM here: a game, a Studio page or a
// headless test builds the same list, and `packPrimitives` writes it into the instance buffer the WGSL reads
// (wgsl.ts `PrimIn`). Positions are pixels of the target the pass draws into, top-left origin.

import { WHEEL_BAYS, type WheelState } from './wheel-shape.ts'

/** Kind ids as the shader sees them (`kind` in `PrimIn.meta.x`). Order is part of the ABI: append only. */
export const HW_KIND = Object.freeze({
  panel: 0,
  cavity: 1,
  keycap: 2,
  grooveLed: 3,
  pinholeLed: 4,
  knob: 5,
  metalToggle: 6,
  fader: 7,
  roller: 8,
  paintChip: 9,
  aperture: 10,
  sceneWindow: 11,
  touchGlass: 12,
  /** The eight-bay weapon wheel (wheel-shape.ts), drawn by its own pass over the rest (gpu.ts `setWheel`). */
  wheel: 13,
})
export type HwKind = keyof typeof HW_KIND

/** Bits of `PrimIn.meta.y`. */
export const HW_FLAG = Object.freeze({
  /** The one Vermilion action key (`data-vx-kind="main"`). */
  primary: 1,
  /** Selected, checked or current: latched state the LED and cap read. */
  active: 2,
  /** Long axis runs top to bottom (faders, rollers, grooves). */
  vertical: 4,
  /** Keyboard focus ring. */
  focus: 8,
  /** Spectrum lighting cycles this primitive's LED hue. */
  spectrum: 16,
  /** Annular metal bezel of a round gauge. */
  ring: 32,
  /** A bank screwed to the case, with a countersink at every corner. */
  mounted: 64,
  /** Panel with full-depth removable side rails. */
  rails: 128,
  /** Key has a measured light guide. Its centre is in state.xw. A toggle has a lamp of its own beside it. */
  emitter: 256,
  /** The light guide runs along Y, perpendicular to a horizontal slot. */
  upright: 512,
  /** One-piece cover without contrasting trim. */
  flush: 2048,
  /** Winged enclosure around a central readout and two switch banks. */
  wings: 4096,
  /** A colour override belongs to the light guide only, leaving the key material alone. */
  lampTint: 8192,
  /** White scattering layer for dark legends on the ceramic workbench. */
  opal: 16384,
  /** Broad, low travel navigation key with a shallow skirt. */
  low: 32768,
  /** The pointer rests on this key. */
  hover: 65536,
  /** Cannot be used: the part is there, at the strength the CSS gives it. */
  disabled: 131072,
  /** The cap ends above a lamp slot milled in the foot of its bore (`.vx-craft-key > .vx-craft-led`). */
  slot: 262144,
  /** A rack module or a well in it (.vx-craft-module, .vx-craft-well): one plain part in its colour, not a console's case. */
  rack: 524288,
  /** A pod of the HUD in play: smoked glass over the live street in a thin rim of the finish, as the weapon wheel's panes are. */
  glass: 1048576,
})

/** Lacquer finishes a paint chip can wear (`PrimIn.meta.z`). Order is part of the ABI. */
export const HW_FINISH = Object.freeze(['gloss', 'matte', 'metallic', 'pearl', 'satin', 'brushed'] as const)
export type HwFinish = (typeof HW_FINISH)[number]

export interface HwPrimitive {
  kind: HwKind
  /** Rect in target pixels, top-left origin. */
  x: number
  y: number
  w: number
  h: number
  /** Corner radius, px. */
  radius?: number
  /** 45-degree chamfer, px (an octagon when it is half the short side). */
  chamfer?: number
  /** Thickness of a panel, depth of a cavity, rise of a keycap, px. */
  depth?: number
  /** How far a keycap travels down along Z, 0 (up) to 1 (bottomed out). */
  press?: number
  /** Knob turn, fader or toggle position, roller scroll: 0 to 1. */
  value?: number
  /** LED drive, 0 (dark, the groove still milled) to 1. */
  led?: number
  /** Local Y of the key's light guide, as a fraction of its height. */
  emitterY?: number
  /** Linear-light colour of a paint chip, the plastic a keycap is moulded in, or (with `lampTint`) an LED override. */
  color?: readonly [number, number, number]
  finish?: HwFinish
  flags?: number
  /** Scroll clip in target pixels [x0, y0, x1, y1]; none clips to the target. */
  clip?: readonly [number, number, number, number]
}

/** Words a primitive takes in the instance buffer: five float vec4s and one u32 vec4 (96 bytes). */
export const PRIM_WORDS = 24
export const PRIM_BYTES = PRIM_WORDS * 4
/** Primitives one frame may draw; more are dropped and counted (`packPrimitives` returns how many were written). */
export const MAX_PRIMS = 1024

/**
 * Byte offsets of each attribute in one instance, matching `PrimIn` (wgsl.ts) and the vertex buffer layout
 * (gpu.ts `PRIM_ATTRIBUTES`). engine/test/hw-ui-gpu.mjs holds the three together.
 */
export const PRIM_LAYOUT = Object.freeze({
  rect: { offset: 0, format: 'float32x4', location: 0 },
  shape: { offset: 16, format: 'float32x4', location: 1 },
  state: { offset: 32, format: 'float32x4', location: 2 },
  color: { offset: 48, format: 'float32x4', location: 3 },
  clip: { offset: 64, format: 'float32x4', location: 4 },
  meta: { offset: 80, format: 'uint32x4', location: 5 },
} as const)

const clamp01 = (v: number | undefined, fallback = 0) => {
  const n = v ?? fallback
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback
}
const nonNeg = (v: number | undefined, fallback = 0) => {
  const n = v ?? fallback
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Default depth (px at 1x) of each kind when the caller gives none: a keycap's rise, a cavity's well. */
export const DEFAULT_DEPTH: Readonly<Record<HwKind, number>> = Object.freeze({
  panel: 10, cavity: 6, keycap: 4, grooveLed: 2, pinholeLed: 2, knob: 6, metalToggle: 5,
  fader: 4, roller: 4, paintChip: 2, aperture: 4, sceneWindow: 2, touchGlass: 3, wheel: 10,
})

/** Where a wheel's flags hold its empty bays, one bit each: the top byte. */
export const WHEEL_EMPTY_SHIFT = 24

/** The wheel's primitive: its box in target pixels, its state, and the linear colour its LEDs light in. */
export function wheelPrimitive(x: number, y: number, size: number, state: WheelState, color: readonly [number, number, number]): HwPrimitive {
  return { kind: 'wheel', x, y, w: size, h: size, value: (state.lit + 1) / WHEEL_BAYS, emitterY: (state.held + 1) / WHEEL_BAYS, color, flags: (state.empty << WHEEL_EMPTY_SHIFT) >>> 0 }
}

/**
 * Writes `list` into `f32`/`u32` (two views of one buffer) and returns how many were written. Primitives with no
 * area, or not finite, are skipped; `scale` turns CSS-pixel depths and radii into target pixels.
 */
export function packPrimitives(
  list: readonly HwPrimitive[],
  f32: Float32Array,
  u32: Uint32Array,
  target: readonly [number, number],
  scale = 1,
): number {
  const cap = Math.min(MAX_PRIMS, Math.floor(f32.length / PRIM_WORDS))
  let n = 0
  for (const p of list) {
    if (n >= cap) break
    const kind = HW_KIND[p.kind]
    if (kind === undefined) continue
    if (!(p.w > 0 && p.h > 0) || !Number.isFinite(p.x + p.y + p.w + p.h)) continue
    const o = n * PRIM_WORDS
    const half = Math.min(p.w, p.h) * 0.5
    f32[o] = p.x; f32[o + 1] = p.y; f32[o + 2] = p.w; f32[o + 3] = p.h
    f32[o + 4] = Math.min(half, nonNeg(p.radius))
    f32[o + 5] = Math.min(half, nonNeg(p.chamfer))
    f32[o + 6] = nonNeg(p.depth, DEFAULT_DEPTH[p.kind]) * scale
    f32[o + 7] = clamp01(p.press)
    f32[o + 8] = clamp01(p.value)
    f32[o + 9] = clamp01(p.led)
    f32[o + 10] = scale
    f32[o + 11] = clamp01(p.emitterY)
    const c = p.color
    if (c && c.every(Number.isFinite)) {
      f32[o + 12] = Math.max(0, c[0]); f32[o + 13] = Math.max(0, c[1]); f32[o + 14] = Math.max(0, c[2]); f32[o + 15] = 1
    } else {
      f32[o + 12] = 0; f32[o + 13] = 0; f32[o + 14] = 0; f32[o + 15] = 0
    }
    const k = p.clip
    if (k && k.every(Number.isFinite) && k[2] > k[0] && k[3] > k[1]) {
      f32[o + 16] = k[0]; f32[o + 17] = k[1]; f32[o + 18] = k[2]; f32[o + 19] = k[3]
    } else {
      f32[o + 16] = 0; f32[o + 17] = 0; f32[o + 18] = target[0]; f32[o + 19] = target[1]
    }
    u32[o + 20] = kind
    u32[o + 21] = (p.flags ?? 0) >>> 0
    u32[o + 22] = Math.max(0, HW_FINISH.indexOf(p.finish ?? 'gloss'))
    u32[o + 23] = n
    n++
  }
  return n
}
