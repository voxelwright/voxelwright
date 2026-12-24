// What shots, blasts and tyres leave on the world (#2590): one call a hit, stamped into the marcher's decals (decals.ts).
//
// `worldMarks(march)` is that marcher's marks, made on the first call and the same ones after. The decal system itself
// (its buffer and pipelines) is made by `warm()` or by the first mark; marks made while it is on its way wait for it.
// A mark never edits a cell: what a shot chips out of the world is the mover's (core/src/bodies), and this is the hole's
// rim, the soot and the rubber around it.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/bullet-carve-decals.mjs).
import { DECAL_FACE_MASK_ALL, type DecalSystem, type TireSkidStamp, type WorldDecalInput } from './decals.ts'

type P3 = readonly [number, number, number]
type V3 = [number, number, number]

/** What this needs of the marcher (march.ts `Marcher`). */
export interface MarkedMarcher {
  readonly decalSystem: Pick<DecalSystem, 'add' | 'clear' | 'ring'> | null
  ensureDecalSystem(): Promise<unknown>
}

export interface WorldMarks {
  /** A round at `at` on a face of `normal`: a chipped hole in stone, a bright rim in steel, splinters in wood. Water, glass, leaves and people keep none. */
  bullet(at: P3, normal: P3, material?: number | string, caliber?: number): void
  /** A rocket's soot on the face it hit (the blast's own is on the ground). */
  rocket(at: P3, normal: P3, radius?: number): void
  /** A blast's soot under it. */
  blast(at: P3, radius: number): void
  /** A laser from `from` burning at `to`: a trench while it sweeps along one face. */
  laser(from: P3, to: P3, normal: P3): void
  /** A piece of tyre rubber (features/tire-rubber.ts). */
  rubber(stamp: TireSkidStamp): void
  /** Makes the decal system now, so the first mark has nothing to wait for. */
  warm(): Promise<void>
  /** The world was reset: every mark goes. */
  clear(): void
}

/** Material ids are core's (`kinds.rs`), or a name a hit gives. */
const NAMED: Readonly<Record<string, number>> = {
  rock: 2, water: 5, asphalt: 6, concrete: 7, brick: 8, plaster: 9, wood: 10, glass: 11, steel: 12, leaves: 13, lamp: 15,
}
const WATER = 5, BRICK = 8, PLASTER = 9, WOOD = 10, GLASS = 11, STEEL = 12, LEAVES = 13
/** A laser's scar is a piece this often, ms, and one sweep while the last piece is no older than `SWEEP_MS`. */
const LASER_EVERY_MS = 110, SWEEP_MS = 350
/** The longest a sweep's piece may be (cells): farther apart are two hits. */
const SWEEP_CELLS = 28

export function createWorldMarks(march: MarkedMarcher, nowMs: () => number = () => performance.now()): WorldMarks {
  let making: Promise<void> | null = null
  const warm = (): Promise<void> => (making ??= march.ensureDecalSystem().then(() => {}, (e: unknown) => {
    console.warn('world marks: no decals:', e)
    making = null
  }))
  /** Counts the resets: a mark still waiting for the decals when the world is reset is the old world's. */
  let world = 0
  /** Runs `lay` on the decals, now or once they are there. */
  const on = (lay: (d: NonNullable<MarkedMarcher['decalSystem']>) => void): void => {
    if (march.decalSystem) lay(march.decalSystem)
    else {
      const made = world
      void warm().then(() => { if (march.decalSystem && made === world) lay(march.decalSystem) })
    }
  }
  const stamp = (input: WorldDecalInput): void => on((d) => { d.add(input) })

  let burnedAt = -Infinity
  let burn: { at: V3; normal: V3; t: number } | null = null

  return {
    bullet(at, normal, material, caliber = 1) {
      if (material === 'flesh' || material === 'headshot') return
      const mat = typeof material === 'number' ? material & 15 : typeof material === 'string' ? NAMED[material] ?? -1 : -1
      if (mat === WATER || mat === GLASS || mat === LEAVES) return
      const cal = Number.isFinite(caliber) ? caliber : 1
      // Its dark middle is a third of it: a pistol's reads as a hole from 8 m, not from the end of the street.
      const size = cal >= 2 ? 3.6 : cal === 0 ? 2 : 2.6
      const place = { position: [at[0], at[1], at[2]] as V3, normal: [normal[0], normal[1], normal[2]] as V3, depth: 2.2, ttl: 110 }
      if (mat === STEEL) {
        stamp({ ...place, kind: 'metalSlag', halfWidth: size, color: [0.024, 0.028, 0.036], opacity: 0.94, emissive: cal >= 2 ? 2.25 : cal === 0 ? 1.45 : 1.85, coolRate: 0.68, washResist: 0.84 })
      } else if (mat === WOOD) {
        stamp({ ...place, kind: 'woodSplinter', halfWidth: size * 1.45, halfHeight: size * 0.62, color: [0.048, 0.032, 0.018], opacity: 0.92, emissive: 0.14, coolRate: 1.6, washResist: 0.58 })
      } else if (mat === BRICK || mat === PLASTER) {
        stamp({ ...place, kind: 'concreteSpall', halfWidth: size, color: [0.072, 0.044, 0.036], opacity: 0.90, emissive: 0.52, coolRate: 0.50, washResist: 0.55 })
      } else {
        stamp({ ...place, kind: 'concreteSpall', halfWidth: size, color: [0.052, 0.049, 0.045], opacity: 0.92, emissive: 0.45, coolRate: 0.55, washResist: 0.62 })
      }
    },
    rocket(at, normal, radius = 12) {
      stamp({
        kind: 'scorch', position: [at[0], at[1], at[2]], normal: [normal[0], normal[1], normal[2]],
        halfWidth: Math.max(9, radius * 1.35), depth: Math.max(5.5, radius * 0.65),
        opacity: 0.95, emissive: 2.0, coolRate: 0.35, ttl: 150, faceMask: DECAL_FACE_MASK_ALL,
      })
    },
    blast(at, radius) {
      stamp({
        kind: 'scorch', position: [at[0], at[1], at[2]], normal: [0, 1, 0],
        halfWidth: Math.max(8, radius * 1.4), depth: Math.max(6, radius * 0.8),
        emissive: 1.4, coolRate: 0.35, ttl: 120, faceMask: DECAL_FACE_MASK_ALL,
      })
    },
    laser(from, to, normal) {
      const t = nowMs()
      if (t - burnedAt < LASER_EVERY_MS) return
      burnedAt = t
      const l = Math.hypot(normal[0], normal[1], normal[2])
      const n: V3 = l > 1e-4 ? [normal[0] / l, normal[1] / l, normal[2] / l] : [0, 1, 0]
      const scar = { kind: 'laserBurn', normal: n, depth: 4.5, emissive: 2.4, coolRate: 0.55, ttl: 60 } as const
      // Between two places on one face: a piece of trench. (`from` is the muzzle unless it is on the face too.)
      const piece = (a: P3, longest: number): boolean => {
        const dx = to[0] - a[0], dy = to[1] - a[1], dz = to[2] - a[2], len = Math.hypot(dx, dy, dz)
        if (!(len > 0.5 && len <= longest) || Math.abs(dx * n[0] + dy * n[1] + dz * n[2]) > 2.5) return false
        stamp({ ...scar, position: [(a[0] + to[0]) / 2, (a[1] + to[1]) / 2, (a[2] + to[2]) / 2], tangent: [dx / len, dy / len, dz / len], halfWidth: Math.max(2.5, len / 2 + 1.5), halfHeight: 2.3 })
        return true
      }
      const swept = burn && t - burn.t <= SWEEP_MS && burn.normal[0] * n[0] + burn.normal[1] * n[1] + burn.normal[2] * n[2] > 0.7 ? burn.at : null
      if (!piece(from, 40) && !(swept && piece(swept, SWEEP_CELLS))) stamp({ ...scar, position: [to[0], to[1], to[2]], halfWidth: 2.4, halfHeight: 2.2 })
      burn = { at: [to[0], to[1], to[2]], normal: n, t }
    },
    rubber(piece) { on((d) => { d.ring.addTireSkid(piece) }) },
    warm,
    clear() {
      burn = null
      world++
      march.decalSystem?.clear()
    },
  }
}

const made = new WeakMap<MarkedMarcher, WorldMarks>()
/** The marcher that took over from one whose device was lost. */
const heirs = new WeakMap<MarkedMarcher, MarkedMarcher>()
/** After a device loss: whoever still asks for `from`'s marks gets `to`'s, the ones being drawn. */
export function moveWorldMarks(from: MarkedMarcher, to: MarkedMarcher): void {
  if (from !== to) heirs.set(from, to)
}
/** The marks of this marcher: the same ones for everybody who asks. */
export function worldMarks(march: MarkedMarcher): WorldMarks {
  for (let next = heirs.get(march); next; next = heirs.get(march)) march = next
  let marks = made.get(march)
  if (!marks) made.set(march, marks = createWorldMarks(march))
  return marks
}
