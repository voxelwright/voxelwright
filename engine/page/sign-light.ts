// The light the street's lit signs throw (#2504). storefront-signs.ts draws the shop boards and the neon blades after
// the march, lit of themselves, so nothing in the world knew of them: at night a pink blade burned over a road that
// stayed the sky's blue. Here each sign is also a light in the sink every lamp uses (lights.ts). What follows is that
// path's own: the pool on the pavement, the long streak on wet asphalt (`wetLightSheen`), the glow in fog, the light
// on people and cars.
//
// A sign's light is the light of its face. A blade gives its tube's colour (shop-shading.ts `neonBlade`); a tall
// cabinet gives its letters' and tube's, for its enamel is unlit (cabinet-signs.ts); a board
// gives the mean of its ground, letters and accent, as bright as that mean, so a cream board lights the pavement and a
// near-black one hardly does. Nothing here touches exposure, the grade or the sky.
//
//   ?signlight=0      no light from the signs (as it was); a number up to 4 scales it
//
// Erasable TypeScript without imports of the page, so engine/test/sign-light.mjs runs it in Node as it is.
import type { LocalLightSink } from './lights.ts'
import type { SignSpec } from './storefront-signs.ts'

/** What the lights need of a sign (storefront-signs.ts `SignSpec`). */
export type LitSign = Pick<SignSpec, 'kind' | 'at' | 'hu' | 'hv' | 'normal' | 'style' | 'cabinet'>

/** Numbers a sign's light: where it starts (3, world cells), which way it shines (3), its colour (3), and its face (12) as `addSignFace` takes it. */
const STRIDE = 21
/** The panels' own stride and the material of a neon blade (shop-joinery.ts, shop-shading.ts). */
const PANEL = 20, BLADE = -9
/** Where a sign's light has halved, and how far it reaches at most (cells). */
export const SIGN_HALF = 44, SIGN_RANGE = 640
/** Signs further from the eye than this (cells) throw no light. Of the others the `MOST` that give the picture most do. */
const SIGN_REACH = 900
const MOST = { low: 0, medium: 10, high: 24 } as const
/** The power of a blade, and of a board whose face is white. */
const BLADE_POWER = 2.6, BOARD_POWER = 2.4
/**
 * What a wet road mirrors of them (#2504), against the same colours. A board is as bright as it is drawn. A blade is shown at
 * about twice its true average, on purpose: it is drawn at 1.0 over all of it, but at 4.6 along the tubes and at next to
 * nothing between them, and the eye judges it by the tubes. At the average its streak was lost beside a shop window's.
 */
const BLADE_FACE = 2.4, BOARD_FACE = 1.9
/**
 * A neon blade's halo on the wall it hangs from (#2591): how strong against its light on the street, where it has halved,
 * how far it reaches, and from how far the eye sees it (cells). Short, so the rooms behind the wall stay out of it, and so
 * that a street of blades costs little: every pixel within reach asks about each of them.
 */
const HALO = 1.5, HALO_HALF = 15, HALO_RANGE = 64, HALO_REACH = 380
/** A red wall gives back nothing of a green tube, so a share of the halo is the tube's glow without its colour. */
const HALO_WHITE = 0.22
/** Between a street lamp's 65 and nothing: a sign gives way to lamps, signals and cars where a tier runs out of lights. */
const PRIORITY = 42

/** The blade's light by its tube, its picture mixed in, in the order of `neonBlade`'s tubes: cyan, pink, amber, green, violet. The eye takes green for the brightest, so a green tube as strong as the pink turned the yellow house beside it lime: it and the amber give less. */
export const BLADE_LIGHTS = [[0.12, 0.78, 1], [1, 0.1, 0.42], [0.74, 0.33, 0.074], [0.078, 0.45, 0.22], [0.62, 0.2, 1]] as const

const linear = (hex: string, at: number): number => {
  const v = parseInt(hex.slice(at, at + 2), 16) / 255
  return Number.isFinite(v) ? v ** 2.2 : 0
}
/** The mean light of a board's face, linear, warmed as storefront-signs.ts warms it at night. A cabinet's ground gives none. */
export function boardLight(style: LitSign['style'], cabinet = false): [number, number, number] {
  const mean = (at: number) => (cabinet ? 0 : 0.82 * linear(style.bg, at)) + 0.1 * linear(style.ink, at) + (cabinet ? 0.2 : 0.08) * linear(style.accent, at)
  return [mean(1) * 1.08, mean(3) * 0.88, mean(5) * 0.64]
}

export interface SignLight {
  /** Scales every sign's light: 0 is none, 1 as made. */
  gain: number
  /** How many signs could throw light now, and how many did in the last frame. */
  readonly count: number
  readonly lit: number
  /** The signs drawn in the street now, and the panels round them (their blades). `owner` takes them down again. */
  show(owner: object, signs: readonly LitSign[], panels?: { originX: number; originZ: number; data: Float32Array }): void
  /** The owner's signs are gone. */
  drop(owner: object): void
  /** Hands the signs near the eye to the frame's lights. */
  lights(sink: LocalLightSink): void
}

export function createSignLight(gain = 1): SignLight {
  let from: object | null = null
  let at = new Float64Array(64 * STRIDE), count = 0, lit = 0
  let worth = new Float64Array(64), sorted = new Float64Array(64)

  const add = (x: number, y: number, z: number, nx: number, nz: number, r: number, g: number, b: number, ...face: readonly number[]) => {
    if (count === worth.length) {
      const was = at
      at = new Float64Array(was.length * 2); at.set(was)
      worth = new Float64Array(count * 2); sorted = new Float64Array(count * 2)
    }
    const o = count++ * STRIDE
    at[o] = x; at[o + 1] = y; at[o + 2] = z
    // Out over the pavement and down to the road: the wall behind it and the rooms in it take none.
    at[o + 3] = nx * 0.72; at[o + 4] = -0.69; at[o + 5] = nz * 0.72
    at[o + 6] = r; at[o + 7] = g; at[o + 8] = b
    at.set(face, o + 9)
  }

  return {
    gain,
    get count() { return count },
    get lit() { return lit },
    show(owner, signs, panels) {
      from = owner
      count = 0
      for (const s of signs) {
        if (!s.style.glow) continue
        // A directory blade hangs out from the wall and is read along it, so its `hu` is what points at the road.
        const wide = Math.hypot(s.hu[0], s.hu[2])
        const blade = s.kind === 'blade'
        const nx = blade ? s.hu[0] / (wide || 1) : s.normal[0], nz = blade ? s.hu[2] / (wide || 1) : s.normal[2]
        const out = blade ? wide + 1 : 6
        // Light goes with the face's area; an even board of 6 m by 60 cm is 1.
        const size = Math.min(1.4, Math.sqrt(4 * wide * s.hv[1] / 360)) * BOARD_POWER
        const [r, g, b] = boardLight(s.style, !!s.cabinet)
        add(s.at[0] + nx * out, s.at[1] - s.hv[1], s.at[2] + nz * out, nx, nz, r * size, g * size, b * size,
          s.at[0], s.at[1], s.at[2], s.hu[0] / (wide || 1), s.hu[2] / (wide || 1), wide, Math.abs(s.hv[1]),
          r * BOARD_FACE, g * BOARD_FACE, b * BOARD_FACE, blade ? 0 : s.normal[0], blade ? 0 : s.normal[2])
      }
      const data = panels?.data
      if (data) for (let i = 0; i < data.length; i += PANEL) {
        if (data[i + 3] !== BLADE) continue
        const wide = Math.hypot(data[i + 4], data[i + 6]) || 1
        const nx = data[i + 4] / wide, nz = data[i + 6] / wide
        const [r, g, b] = BLADE_LIGHTS[Math.trunc(data[i + 19] / 5)]
        add(panels.originX + data[i] + nx * (wide + 1), data[i + 1] - 4, panels.originZ + data[i + 2] + nz * (wide + 1), nx, nz,
          r * BLADE_POWER, g * BLADE_POWER, b * BLADE_POWER,
          panels.originX + data[i], data[i + 1], panels.originZ + data[i + 2], nx, nz, wide, data[i + 9],
          r * BLADE_FACE, g * BLADE_FACE, b * BLADE_FACE, 0, 0)
      }
    },
    drop(owner) { if (from === owner) { from = null; count = 0 } },
    lights(sink) {
      lit = 0
      const most = MOST[sink.quality]
      const power = this.gain * Math.min(1, sink.dark * 1.25)
      if (!count || !most || power <= 0.02) return
      for (let i = 0; i < count; i++) {
        const o = i * STRIDE
        const d = Math.hypot(at[o] - sink.eyeX, at[o + 1] - sink.eyeY, at[o + 2] - sink.eyeZ)
        // What a sign gives the picture: its brightest channel, less for being far. Past SIGN_REACH, nothing.
        worth[i] = sorted[i] = Math.max(at[o + 6], at[o + 7], at[o + 8]) / (1 + d / 250) * Math.min(1, Math.max(0, (SIGN_REACH - d) / 300))
      }
      // The first sign over the limit sets where the others start to show, so one coming in and one going out pass each other in the dark.
      const least = count > most ? sorted.subarray(0, count).sort()[count - 1 - most] : 0
      for (let i = 0; i < count; i++) {
        if (worth[i] <= least) continue
        const t = Math.min(1, (worth[i] - least) / (0.25 + 0.3 * least))
        const p = power * t * t * (3 - 2 * t), o = i * STRIDE
        // A wet road shows a far sign nearer the eye than the sign: about halfway. There a mirror would show it as bright
        // as it is, while a light has fallen off by the square, so a sign further off falls off more slowly. Not by much: at 0.3 the blades down a block washed whole house fronts pink.
        const d = Math.hypot(at[o] - sink.eyeX, at[o + 1] - sink.eyeY, at[o + 2] - sink.eyeZ)
        lit++
        // (A blade's face looks both ways: `add` gives it no normal.)
        if (at[o + 19] === 0 && at[o + 20] === 0 && d < HALO_REACH) {
          const h = p * HALO * Math.min(1, (HALO_REACH - d) / 160)
          const w = HALO_WHITE * Math.max(at[o + 6], at[o + 7], at[o + 8]), own = 1 - HALO_WHITE
          sink.addPoint(at[o + 9], at[o + 10], at[o + 11], (at[o + 6] * own + w) * h, (at[o + 7] * own + w) * h, (at[o + 8] * own + w) * h, HALO_RANGE, HALO_HALF, 0, PRIORITY - 8)
        }
        sink.addSpot(at[o], at[o + 1], at[o + 2], at[o + 3], at[o + 4], at[o + 5],
          at[o + 6] * p, at[o + 7] * p, at[o + 8] * p,
          Math.min(SIGN_RANGE, 200 + 0.75 * d), Math.max(SIGN_HALF, 0.17 * d), -0.1, 0.65, 0, 0, 1, PRIORITY, undefined, true)
        sink.addSignFace?.(at[o + 9], at[o + 10], at[o + 11], at[o + 12], at[o + 13], at[o + 14], at[o + 15],
          at[o + 16] * p, at[o + 17] * p, at[o + 18] * p, at[o + 19], at[o + 20])
      }
    },
  }
}

const asked = Number(new URLSearchParams(globalThis.location?.search ?? '').get('signlight') ?? 1)
/** The page's one set of sign lights. */
export const signLight: SignLight = createSignLight(Number.isFinite(asked) ? Math.max(0, Math.min(4, asked)) : 1)
