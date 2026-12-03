// Car glow (#632): an underglow you switch on for the car you drive, its named colours, and graphic drift and boost
// accents in the same colour that answer what the car is really doing. This file has no DOM: the colours, the stored
// choice, the light under the car and the accents' pool and spawning, so `test/car-glow.mjs` runs them in Node.
// The menu and the drawing of the accents are car-glow-ui.ts's.
//
// Units: cells (10 cm) and seconds. The accents are cosmetic (visual-effects rule 1): spawned from the page's own
// driving telemetry, read by nothing in play, aged on the world's clock (rule 2: `dt × rate`, nothing at rate 0).
import { LIGHT_CAR, type LocalLightSink } from './lights.ts'

export interface GlowColour {
  id: string
  name: string
  /** For the menu's swatch and the accents' fill (sRGB). */
  hex: string
  /** For the light (linear, peak 1). */
  rgb: readonly [number, number, number]
}

/** The named colours, first the two the courier kits already use (delivery-vehicles.ts), so a kit's tone has a name here too. */
export const GLOW_COLOURS: readonly GlowColour[] = [
  { id: 'harbor', name: 'Harbor Cyan', hex: '#27e3ff', rgb: [0.15, 0.95, 1.0] },
  { id: 'mission', name: 'Mission Magenta', hex: '#ff3aa8', rgb: [1.0, 0.22, 0.68] },
  { id: 'bridge', name: 'Bridge Orange', hex: '#ff6a1f', rgb: [1.0, 0.36, 0.08] },
  { id: 'citrus', name: 'Citrus Lime', hex: '#b8ff2e', rgb: [0.62, 1.0, 0.12] },
  { id: 'kelp', name: 'Kelp Green', hex: '#24f59a', rgb: [0.1, 1.0, 0.5] },
  { id: 'fog', name: 'Fog Violet', hex: '#9d6bff', rgb: [0.55, 0.3, 1.0] },
  { id: 'ember', name: 'Ember Red', hex: '#ff2b3d', rgb: [1.0, 0.1, 0.14] },
  { id: 'ice', name: 'Ice White', hex: '#e9f4ff', rgb: [0.86, 0.93, 1.0] },
]

export const colourOf = (id: string): GlowColour => GLOW_COLOURS.find((c) => c.id === id) ?? GLOW_COLOURS[0]

export interface GlowPrefs {
  /** The light under the car. */
  glow: boolean
  colour: string
  /** The graphic drift and boost accents. */
  accents: boolean
}

export const GLOW_KEY = 'voxelwright.carGlow'
export const DEFAULT_PREFS: Readonly<GlowPrefs> = { glow: false, colour: 'harbor', accents: false }

/** Where the choice is kept: `localStorage`, or nothing where storage is blocked. Every access may throw (game-ux rule 21). */
export interface GlowStore { getItem(key: string): string | null; setItem(key: string, value: string): void }

export function loadPrefs(store: GlowStore | null): GlowPrefs {
  let raw: unknown = null
  try { const s = store?.getItem(GLOW_KEY); raw = s ? JSON.parse(s) : null } catch { raw = null }
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    glow: typeof o.glow === 'boolean' ? o.glow : DEFAULT_PREFS.glow,
    colour: typeof o.colour === 'string' && GLOW_COLOURS.some((c) => c.id === o.colour) ? o.colour : DEFAULT_PREFS.colour,
    accents: typeof o.accents === 'boolean' ? o.accents : DEFAULT_PREFS.accents,
  }
}

/** Keeps the choice; false where it could not be kept (it still holds for this visit). */
export function savePrefs(store: GlowStore | null, prefs: GlowPrefs): boolean {
  try { if (!store) return false; store.setItem(GLOW_KEY, JSON.stringify(prefs)); return true } catch { return false }
}

/** Where the driven car is and how it is turned, in cells: its middle, its front, its up, and half its length, width and height. */
export interface CarPose {
  at: readonly [number, number, number]
  front: readonly [number, number, number]
  up: readonly [number, number, number]
  halfLen: number
  halfWide: number
  halfHigh: number
}

/**
 * How the underglow lights the ground (#632): bars along the sills, about 30 cm up. A light at the road's own height
 * grazes it and lights nothing past the body (the first look, 6 cm up, was a faint tint); from the sills the road
 * beside the car faces it.
 */
export const UNDERGLOW = {
  /** Cells over the floor of the body's box (which reaches down to the tyres' feet). */
  lift: 3,
  /** Range and the distance at which the light has halved (cells): the pool reaches a metre or so past the sills. */
  range: 44,
  dHalf: 13,
  spec: 0.6,
  /** Under the player's own headlights (1000) and over a passing car's (120): the low tier keeps the player's lamps. */
  priority: 260,
  /** Brightness by day and how much more by night (`sink.dark`, 0..1); a boost lifts it smoothly, never in a pulse. */
  day: 2.2,
  night: 2.8,
  boost: 0.35,
} as const

/** Where the bars' lights are, as (along its length, across its width) in halves of each: four on the high light tier, one a side on medium, and on low one under the rear, where the chase view sees its pool (one under the middle lit nothing past the body). */
const SPOTS_HIGH = [0.45, 0.8, 0.45, -0.8, -0.45, 0.8, -0.45, -0.8] as const
const SPOTS_MEDIUM = [0, 0.8, 0, -0.8] as const
const SPOTS_LOW = [-0.7, 0] as const

/**
 * Emits the underglow's light into the frame's light sink: nothing when it is off, one pool on the lowest light
 * quality (so the player's own lamps keep their place in its budget of 12), two on medium and four on high. `lift` is 0..1, how
 * much a boost brightens it, eased by the caller. Returns how many lights it asked for.
 */
export function emitUnderglow(sink: LocalLightSink, pose: CarPose | null, prefs: GlowPrefs, lift = 0): number {
  if (!prefs.glow || !pose) return 0
  const [r, g, b] = colourOf(prefs.colour).rgb
  const power = (UNDERGLOW.day + sink.dark * UNDERGLOW.night) * (1 + Math.max(0, Math.min(1, lift)) * UNDERGLOW.boost)
  const { at, front, up } = pose
  const down = pose.halfHigh - UNDERGLOW.lift
  const bx = at[0] - up[0] * down, by = at[1] - up[1] * down, bz = at[2] - up[2] * down
  // Its right: front × up.
  const rx = front[1] * up[2] - front[2] * up[1], ry = front[2] * up[0] - front[0] * up[2], rz = front[0] * up[1] - front[1] * up[0]
  const spots = sink.quality === 'low' ? SPOTS_LOW : sink.quality === 'medium' ? SPOTS_MEDIUM : SPOTS_HIGH
  const n = spots.length / 2, share = 1 / Math.sqrt(n)
  for (let i = 0; i < spots.length; i += 2) {
    const a = spots[i] * pose.halfLen, s = spots[i + 1] * pose.halfWide
    sink.addPoint(bx + front[0] * a + rx * s, by + front[1] * a + ry * s, bz + front[2] * a + rz * s, r * power * share, g * power * share, b * power * share, UNDERGLOW.range, UNDERGLOW.dHalf, UNDERGLOW.spec, UNDERGLOW.priority, LIGHT_CAR)
  }
  return n
}

// ---------------------------------------------------------------------------------------------------------------
// Accents: flat graphic marks in the glow's colour, inked like a comic panel, laid in the world where the car makes
// them and drawn over the picture by car-glow-ui.ts. Original shapes: "flicks" (tapered brush strokes thrown off the
// outer rear wheel in a slide), "sparks" (four-point stars when a slide catches or holds), "kicks" (a ring of short
// rays behind the car when a boost lights) and "dashes" (speed streaks off the rear corners while it holds).

export const FLICK = 0, SPARK = 1, KICK = 2, DASH = 3
export type AccentKind = typeof FLICK | typeof SPARK | typeof KICK | typeof DASH

/** The pool's size, the same on every device (rule 13): the oldest is overwritten. */
export const ACCENT_CAP = 96
/** Floats an accent holds: kind, x y z, vx vy vz, dx dy dz (its direction, in cells), age, life, size, seed. */
export const ACCENT_STRIDE = 14
/** The longest step the accents take (s): a hitch does not throw a burst of them, nor carry them through walls. */
export const ACCENT_MAX_DT = 0.1

/** How many a second each spawns at full strength, and how long each lives (s). */
export const ACCENT_RATES = { flick: 16, dash: 22, sparkEvery: 0.7 } as const
export const ACCENT_LIFE = [0.5, 0.42, 0.38, 0.26] as const

/** What the car is doing this frame, from the page's driving telemetry (living.ts). */
export interface DriveSample {
  /** Riding a car from outside it (accents are not drawn from the seat). */
  driving: boolean
  drifting: boolean
  /** 0..1 */
  slip: number
  /** Its sideways speed (cells/s, + to its right): which side is the outside of the slide. */
  latSpeed: number
  boosting: boolean
  /** km/h */
  kmh: number
  pose: CarPose | null
}

export interface Accents {
  readonly data: Float32Array
  /** How many are alive. */
  readonly live: number
  /** Ages them by `dt × rate` and spawns from the sample; `reduced` keeps them still and calm (no rings, no thrown strokes). */
  step(sample: DriveSample, dt: number, rate: number, reduced: boolean): void
  clear(): void
}

/** A small, repeatable random in 0..1: the accents' look does not ask `Math.random`. */
const hash = (n: number) => { const s = Math.sin(n * 12.9898) * 43758.5453; return s - Math.floor(s) }

export function accents(): Accents {
  const data = new Float32Array(ACCENT_CAP * ACCENT_STRIDE)
  let next = 0, live = 0, serial = 0
  let flickAcc = 0, dashAcc = 0, sparkClock = 0, wasDrifting = false, wasBoosting = false
  const spawn = (kind: AccentKind, x: number, y: number, z: number, vx: number, vy: number, vz: number, dx: number, dy: number, dz: number, size: number) => {
    const o = next * ACCENT_STRIDE
    if (data[o + 12] <= 0 || data[o + 11] >= data[o + 12]) live++
    data[o] = kind
    data[o + 1] = x; data[o + 2] = y; data[o + 3] = z
    data[o + 4] = vx; data[o + 5] = vy; data[o + 6] = vz
    data[o + 7] = dx; data[o + 8] = dy; data[o + 9] = dz
    data[o + 10] = hash(++serial)
    data[o + 11] = 0
    data[o + 12] = ACCENT_LIFE[kind]
    data[o + 13] = size
    next = (next + 1) % ACCENT_CAP
  }
  const clear = () => { data.fill(0); next = 0; live = 0; flickAcc = 0; dashAcc = 0; sparkClock = 0; wasDrifting = false; wasBoosting = false }
  return {
    data,
    get live() { return live },
    clear,
    step(s, dtIn, rate, reduced) {
      const dt = Math.min(ACCENT_MAX_DT, Math.max(0, dtIn)) * (Number.isFinite(rate) && rate > 0 ? rate : 0)
      if (dt <= 0) return
      // Age and move what is there; drag eases the thrown strokes to a stop.
      const drag = Math.exp(-5 * dt)
      live = 0
      for (let i = 0; i < ACCENT_CAP; i++) {
        const o = i * ACCENT_STRIDE
        if (data[o + 12] <= 0) continue
        data[o + 11] += dt
        if (data[o + 11] >= data[o + 12]) { data[o + 12] = 0; continue }
        data[o + 1] += data[o + 4] * dt; data[o + 2] += data[o + 5] * dt; data[o + 3] += data[o + 6] * dt
        data[o + 4] *= drag; data[o + 5] *= drag; data[o + 6] *= drag
        live++
      }
      const p = s.pose
      if (!s.driving || !p) { wasDrifting = false; wasBoosting = false; flickAcc = 0; dashAcc = 0; return }
      const [fx, fy, fz] = p.front, [ux, uy, uz] = p.up
      // Its right: front × up.
      const rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux
      const floor = p.halfHigh * 0.72
      const at = (along: number, side: number, high: number): [number, number, number] => [
        p.at[0] + fx * along + rx * side + ux * high,
        p.at[1] + fy * along + ry * side + uy * high,
        p.at[2] + fz * along + rz * side + uz * high,
      ]
      const calm = reduced ? 0 : 1
      // A slide: strokes off the outer rear wheel, thrown outward and back; a star when it catches, and as it holds.
      const sliding = s.drifting && s.slip > 0.12
      if (sliding) {
        // The car slides towards the outside of its turn: its sideways speed points there, and so does its rear.
        const out = s.latSpeed >= 0 ? 1 : -1
        flickAcc += dt * ACCENT_RATES.flick * (reduced ? 0.35 : 1) * (0.45 + 0.55 * Math.min(1, s.slip))
        let n = 0
        while (flickAcc >= 1 && n < 3) {
          flickAcc -= 1; n++
          const j = hash(serial * 1.7 + 3) - 0.5
          const [x, y, z] = at(-p.halfLen * 0.68, out * p.halfWide * 1.02, -floor + 1.2 + j * 1.5)
          const throwOut = (28 + 30 * s.slip) * calm, back = 20 * calm
          spawn(FLICK, x, y, z, rx * out * throwOut - fx * back, 6 * calm, rz * out * throwOut - fz * back,
            rx * out * 0.55 - fx * 0.85, 0.12, rz * out * 0.55 - fz * 0.85, 7 + 5 * Math.min(1, s.slip) + j * 2)
        }
        sparkClock -= dt
        if (!wasDrifting || sparkClock <= 0) {
          sparkClock = ACCENT_RATES.sparkEvery
          const [x, y, z] = at(-p.halfLen * 0.9, out * p.halfWide * 1.25, -floor + 4)
          spawn(SPARK, x, y, z, 0, 8 * calm, 0, fx, fy, fz, 5.5 + 2 * Math.min(1, s.slip))
        }
      } else { flickAcc = 0; sparkClock = 0 }
      wasDrifting = sliding
      // A boost: a ring of rays as it lights, and streaks off the rear corners while it holds.
      if (s.boosting && !wasBoosting && !reduced) {
        const [x, y, z] = at(-p.halfLen * 1.15, 0, -floor + p.halfHigh * 0.7)
        spawn(KICK, x, y, z, -fx * 30, 0, -fz * 30, fx, fy, fz, p.halfWide * 1.4)
      }
      if (s.boosting && s.kmh > 8) {
        dashAcc += dt * ACCENT_RATES.dash * (reduced ? 0.3 : 1)
        let n = 0
        while (dashAcc >= 1 && n < 3) {
          dashAcc -= 1; n++
          const side = hash(serial * 2.3 + 1) < 0.5 ? -1 : 1, j = hash(serial * 3.1 + 7)
          const [x, y, z] = at(-p.halfLen * (1.0 + j * 0.2), side * p.halfWide * (0.55 + j * 0.5), -floor + p.halfHigh * (0.4 + j * 0.9))
          const sp = 60 * calm
          spawn(DASH, x, y, z, -fx * sp, 0, -fz * sp, -fx, -fy, -fz, 10 + j * 8)
        }
      } else dashAcc = 0
      wasBoosting = s.boosting
    },
  }
}
