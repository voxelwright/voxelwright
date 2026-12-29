// Where a storefront's signs go on its wall, and the check that no two signs share a slot (#255).
// A shop's wall is measured in neighborhood.ts (`buildShop`: its ground, its awning, how far it stands out); what
// that measure gives is laid out here, with no GPU and no land, so Node can lay out every shop in the city
// (test/storefront-slots.mjs) and the page can check the signs it has placed (`signConflicts`).
import type { RawShop } from './places-data.ts'
import type { SignSpec, SignStyle } from './storefront-signs.ts'
import { CABINET_PAINT, CABINET_FOOT, CABINET_REACH, cabinetArms, cabinetHeights, cabinetOf, cabinetWidth, hasTrade, inChinatown, tradeOf } from './cabinet-signs.ts'

/** Cells to a metre. */
const M = 10
/** A projecting blade sign's width (out from the wall) and height, metres. */
export const BLADE_W = 0.92, BLADE_H = 0.48

/** A deterministic hash of a string. */
export function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** A deterministic number in [0, 1) from a seed and a salt. */
export function hash01(seed: number, salt: number): number {
  let x = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b) >>> 0
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35) >>> 0
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

/** A shop's own seed: what its sign's side and its props come of. */
export const shopSeed = (s: RawShop) => hashStr(`${s.n}@${s.x},${s.z}`)

/** A shop's fascia: its width and height, metres. Only real flagship supermarkets get the oversized anchor fascia. */
export function fasciaSize(s: RawShop): { w: number; h: number } {
  const anchor = s.c === 'supermarket' && (!!s.br || s.w >= 14)
  // `fw`: the width its neighbours on the wall leave it (`settleSlots`); 0, none.
  return { w: s.fw ?? Math.max(2.1, Math.min(anchor ? 6.2 : 4.4, s.w * 0.68)), h: anchor ? 1.05 : 0.78 }
}

/** What `buildShop` measured of a shop's wall, metres: the ground, the fascia's middle and how far out it stands, the awning's top (0: none), and the building's height. */
export interface WallMeasure {
  groundM: number
  centerY: number
  outOffsetM: number
  awningTopM: number
  bldgH: number
}

/** A plain wall where a shop stands: the ground at 0, no awning, the fascia where buildShop puts it then, 24 cm proud. */
export function plainWall(s: RawShop): WallMeasure {
  const anchor = s.c === 'supermarket' && (!!s.br || s.w >= 14)
  const bldgH = Math.max(4.0, s.h || 8.0), { h } = fasciaSize(s)
  return { groundM: 0, centerY: Math.min(bldgH - h * 0.65 - 0.3, anchor ? 3.95 : 3.35), outOffsetM: 0.24, awningTopM: 0, bldgH }
}

/** A shop's signs on a wall as measured: its fascia unless it has none, and its blade where it has room for one. */
export function shopSpecs(s: RawShop, style: SignStyle, m: WallMeasure): SignSpec[] {
  const out: SignSpec[] = []
  if (fasciaSize(s).w > 0) out.push(fasciaSpec(s, style, m))
  const blade = bladePlace(s, m)
  if (blade) out.push(bladeSpec(s, style, m, blade))
  return out
}

/** The narrowest a fascia is kept before it is left off for its neighbour, metres. */
const FASCIA_LEAST = 1.6

/**
 * A cabinet with its band taken down to the fascias'. An awning lifts a real wall's fascia by up to a storey, into the
 * band of a tall sign beside it (New Honolulu's on Stockton), so a cabinet keeps clear along the wall of every
 * neighbour's fascia, however high that ends up.
 */
function overFascias(spec: SignSpec): SignSpec {
  const top = spec.at[1] + spec.hv[1], low = 2.5 * M
  return { ...spec, at: [spec.at[0], (top + low) / 2, spec.at[2]], hv: [0, (top - low) / 2, 0] }
}

/**
 * Gives every shop a slot of its own on its wall, laid out on a plain wall (`plainWall`): where two fascias would
 * come within `FASCIA_GAP` of each other, both are narrowed to share the wall between them (`fw`), and the smaller
 * shop's left off when that is under `FASCIA_LEAST`; where two blades would, the second's is left off (`bl`). A blade
 * in Chinatown, where a pharmacy has one too, is first asked for tall (`bl` 2, cabinet-signs.ts), and is an ordinary one
 * again before it is left off. Run
 * where the city's places are compiled (sf/places.mjs), so every page draws the same.
 */
export function settleSlots<T extends RawShop>(shops: T[]): T[] {
  const style = { bg: '', ink: '', accent: '', trim: '', font: 'clean', glow: false } as SignStyle
  for (const s of shops) if ((s.bl || hasTrade(s.c)) && inChinatown(s.x, s.z)) s.bl = 2
  for (let pass = 0; pass < 5; pass++) {
    const specs: SignSpec[] = [], owner: number[] = []
    shops.forEach((s, i) => { for (const sp of shopSpecs(s, style, plainWall(s))) { specs.push(sp.cabinet ? overFascias(sp) : sp); owner.push(i) } })
    const pairs = conflictPairs(specs).filter(([i, j]) => owner[i] !== owner[j])
    if (!pairs.length) break
    for (const [i, j] of pairs) {
      const a = shops[owner[i]], b = shops[owner[j]], ka = specs[i].kind, kb = specs[j].kind
      if (ka === 'blade' || kb === 'blade') {
        // The later blade gives way (a fascia keeps its place over a blade).
        const loser = ka === 'blade' && kb === 'blade' ? (owner[i] > owner[j] ? a : b) : ka === 'blade' ? a : b
        const tall = specs[loser === a ? i : j].cabinet ? loser : specs[i].cabinet ? a : specs[j].cabinet ? b : null
        if (tall) tall.bl = 1
        else loser.bl = 0
        continue
      }
      // Half of each fascia fits in the wall between their middles, less the gap: each as wide as that room at most.
      const room = Math.abs((b.x - a.x) * a.nz - (b.z - a.z) * a.nx) - FASCIA_GAP - 0.05
      if (room >= FASCIA_LEAST) for (const s of [a, b]) s.fw = Math.min(fasciaSize(s).w, room)
      else (a.w >= b.w ? b : a).fw = 0
    }
  }
  return shops
}

/** The viewer's right as they face the wall from the sidewalk. */
const rightOf = (s: RawShop): [number, number] => [s.nz, -s.nx]

/** The shop's fascia, as the measure places it. */
export function fasciaSpec(s: RawShop, style: SignStyle, m: WallMeasure): SignSpec {
  const { w, h } = fasciaSize(s), [rx, rz] = rightOf(s)
  return {
    id: `f:${s.x}:${s.z}:${s.n}`,
    title: s.n,
    subtitle: s.t || undefined,
    category: s.c,
    kind: 'fascia',
    at: [(s.x + s.nx * m.outOffsetM) * M, m.centerY * M, (s.z + s.nz * m.outOffsetM) * M],
    hu: [rx * w * 0.5 * M, 0, rz * w * 0.5 * M],
    hv: [0, h * 0.5 * M, 0],
    normal: [s.nx, 0, s.nz],
    both: false,
    style,
  }
}

/** How far a blade sign's band keeps from its fascia's, metres; the least a blade's bottom may be over the sidewalk, and under the roof. */
const BLADE_CLEAR = 0.15, BLADE_HEADROOM = 2.5, BLADE_EAVE = 0.35

/** `tall`: the whole height of a cabinet (cabinet-signs.ts) where the wall has room for one, metres. */
export interface BladePlace { along: number; y: number; tall?: number }

/** How far along its wall from its middle a shop's blade hangs, metres. */
export const bladeAlong = (s: RawShop) => s.ba ?? Math.min(s.w * 0.34, fasciaSize(s).w * 0.45 + 0.35) * (hash01(shopSeed(s), 3) < 0.5 ? 1 : -1)

/** Whether the world is solid at a point (x, height, z), metres. */
export type Solid = (x: number, y: number, z: number) => boolean

/** Whether a cabinet `tall` high from `foot` is clear of the building's own mouldings, with wall behind both its arms. */
function cabinetFits(s: RawShop, m: WallMeasure, along: number, foot: number, tall: number, solid: Solid): boolean {
  const [rx, rz] = rightOf(s)
  const at = (u: number, out: number, y: number) => solid(s.x + rx * (along + u) + s.nx * out, y, s.z + rz * (along + u) + s.nz * out)
  const outer = m.outOffsetM + CABINET_REACH, inner = outer - cabinetWidth(tall)
  for (let y = foot; y <= foot + tall; y += 0.2) for (let out = inner; out <= outer; out += 0.12) for (const u of [-0.14, 0, 0.14]) {
    if (at(u, out, y)) return false
  }
  return cabinetArms(foot, tall).every((y) => {
    for (let out = inner; out >= -0.75; out -= 0.1) if (at(0, out, y)) return true
    return false
  })
}

/**
 * Where a shop's blade sign goes: how far along its wall from its middle, its middle's height, metres. Null when the
 * shop has none, or its wall has no room for one. A blade stands a metre out from the wall, so from along the street
 * it covers what is beside it on the wall: it hangs in a band of its own, over the fascia (or under it, over the
 * awning, where the wall is too low), never at the fascia's height beside it (#255: the Caffe Trieste Annex's covered "ANNEX").
 * `solid` says whether the world has something at a point, metres: a cabinet then hangs only where its box is clear of
 * bay windows and fire escapes and both its arms have a wall behind them.
 */
export function bladePlace(s: RawShop, m: WallMeasure, solid?: Solid): BladePlace | null {
  if (!(s.bl && (s.bl === 2 || s.sw >= 1.5) && s.w >= 3.2)) return null
  const { h } = fasciaSize(s), along = bladeAlong(s)
  if (s.bl === 2) {
    const foot = Math.max(m.centerY + h / 2 + BLADE_CLEAR, m.groundM + CABINET_FOOT)
    const tall = cabinetHeights(shopSeed(s)).find((t) => foot + t + BLADE_EAVE <= m.groundM + m.bldgH && (!solid || cabinetFits(s, m, along, foot, t, solid)))
    if (tall) return { along, y: foot + tall / 2, tall }
    if (s.sw < 1.5) return null
  }
  const over = m.centerY + h / 2 + BLADE_CLEAR + BLADE_H / 2
  if (over + BLADE_H / 2 + BLADE_EAVE <= m.groundM + m.bldgH) return { along, y: over }
  const under = m.centerY - h / 2 - BLADE_CLEAR - BLADE_H / 2
  if (under - BLADE_H / 2 >= Math.max(m.groundM + BLADE_HEADROOM, m.awningTopM + 0.1)) return { along, y: under }
  return null
}

/** The shop's blade sign at its place: double-sided, standing out from the wall past the fascia's own offset. */
export function bladeSpec(s: RawShop, style: SignStyle, m: WallMeasure, place: BladePlace): SignSpec {
  const [rx, rz] = rightOf(s), w = place.tall ? cabinetWidth(place.tall) : BLADE_W, tall = place.tall ?? BLADE_H
  const mid = m.outOffsetM + (place.tall ? CABINET_REACH - w / 2 : w / 2 + 0.02)
  const x = s.x + rx * place.along, z = s.z + rz * place.along
  const cabinet = place.tall ? cabinetOf(tradeOf(s.n, s.c), shopSeed(s), mid - w / 2) : null
  return {
    id: `b:${s.x}:${s.z}:${s.n}`,
    title: s.n,
    category: s.c,
    kind: 'blade',
    at: [(x + s.nx * mid) * M, place.y * M, (z + s.nz * mid) * M],
    hu: [s.nx * w * 0.5 * M, 0, s.nz * w * 0.5 * M],
    hv: [0, tall * 0.5 * M, 0],
    normal: [rx, 0, rz],
    both: true,
    style: cabinet ? { ...style, ...CABINET_PAINT[cabinet.paint], glow: true } : style,
    ...(cabinet ? { cabinet } : {}),
  }
}

// ── The check: no two signs in one slot ──

/** How close along one wall two signs may come at the same height, metres: fascias may not abut; a blade stands out a metre, so from along the street it covers the wall for about that far on either side. */
const FASCIA_GAP = 0.25, BLADE_GAP = 1.0, BLADE_BLADE_GAP = 0.6
/** How far apart in height two signs' bands must be, metres. */
const BAND_GAP = 0.05

interface Slot {
  spec: SignSpec
  blade: boolean
  /** The wall's outward normal (x, z), a point on the wall, and the sign's span along the wall and up it, metres. */
  wall: [number, number]
  base: [number, number]
  u0: number; u1: number; y0: number; y1: number
  /** The sign as a thin box: middle, unit axes, half extents (metres). */
  c: [number, number, number]; axes: [number, number, number][]; half: [number, number, number]
}

const len3 = (v: readonly number[]) => Math.hypot(v[0], v[1], v[2])
const unit = (v: readonly number[]): [number, number, number] => { const l = len3(v) || 1; return [v[0] / l, v[1] / l, v[2] / l] }

function slotOf(spec: SignSpec): Slot {
  const blade = spec.kind === 'blade'
  const c: [number, number, number] = [spec.at[0] / M, spec.at[1] / M, spec.at[2] / M]
  const hu = spec.hu.map((v) => v / M), hv = spec.hv.map((v) => v / M)
  const u = unit(hu), v = unit(hv), n = unit(spec.normal)
  // A fascia's wall faces as it does; a blade's wall is where its width runs from, out along its width.
  const wall = unit(blade ? [hu[0], 0, hu[2]] : [n[0], 0, n[2]])
  const base: [number, number] = blade ? [c[0] - hu[0], c[2] - hu[2]] : [c[0], c[2]]
  const r: [number, number] = [wall[2], -wall[0]]
  const mid = c[0] * r[0] + c[2] * r[1]
  const reach = blade ? 0.02 : Math.hypot(hu[0], hu[2])
  const up = len3(hv)
  return { spec, blade, wall: [wall[0], wall[2]], base, u0: mid - reach, u1: mid + reach, y0: c[1] - up, y1: c[1] + up, c, axes: [u, v, n], half: [len3(hu), up, 0.03] }
}

/** Whether two thin boxes meet (separating axes). */
function boxesMeet(a: Slot, b: Slot): boolean {
  const d = [b.c[0] - a.c[0], b.c[1] - a.c[1], b.c[2] - a.c[2]]
  const axes: number[][] = [...a.axes, ...b.axes]
  for (const p of a.axes) for (const q of b.axes) {
    const x = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]]
    if (len3(x) > 1e-6) axes.push(unit(x))
  }
  for (const ax of axes) {
    const dot = (v: readonly number[]) => Math.abs(v[0] * ax[0] + v[1] * ax[1] + v[2] * ax[2])
    const ra = a.half[0] * dot(a.axes[0]) + a.half[1] * dot(a.axes[1]) + a.half[2] * dot(a.axes[2])
    const rb = b.half[0] * dot(b.axes[0]) + b.half[1] * dot(b.axes[1]) + b.half[2] * dot(b.axes[2])
    if (dot(d) > ra + rb) return false
  }
  return true
}

/** Why two signs share a slot, or null: on one wall at the same height too close along it, or anywhere touching. */
function conflict(a: Slot, b: Slot): string | null {
  if (boxesMeet(a, b)) return 'touch'
  const sameWall = a.wall[0] * b.wall[0] + a.wall[1] * b.wall[1] > 0.9
    && Math.abs((b.base[0] - a.base[0]) * a.wall[0] + (b.base[1] - a.base[1]) * a.wall[1]) < 1.8
  if (!sameWall) return null
  if (Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) <= -BAND_GAP) return null
  // Both spans along a's wall: b's middle measured on a's line.
  const bm = b.c[0] * a.wall[1] - b.c[2] * a.wall[0], bHalf = (b.u1 - b.u0) / 2
  const gap = Math.max(a.u0 - (bm + bHalf), (bm - bHalf) - a.u1)
  const need = a.blade && b.blade ? BLADE_BLADE_GAP : a.blade || b.blade ? BLADE_GAP : FASCIA_GAP
  return gap < need ? `same band ${gap.toFixed(2)} m apart along the wall` : null
}

/** Only the moved fascia can introduce a new conflict. */
export function signFits(specs: readonly SignSpec[], at: number, proposed: SignSpec): boolean {
  const slot = slotOf(proposed)
  return specs.every((s, i) => i === at || !(i < at ? conflict(slotOf(s), slot) : conflict(slot, slotOf(s))))
}

/**
 * Every pair of signs that share a slot: two on one wall at one height closer along it than they may be, or two
 * whose boards touch anywhere. Signs are bucketed by where they are, so all of a city's can be checked at once.
 */
export function signConflicts(specs: readonly SignSpec[]): string[] {
  return conflictPairs(specs).map(([i, j, why]) => `${specs[i].id} × ${specs[j].id}: ${why}`)
}

/** The pairs of `signConflicts`, by their index in `specs`, and why. */
export function conflictPairs(specs: readonly SignSpec[]): [number, number, string][] {
  const slots = specs.map(slotOf), cell = 12
  const grid = new Map<string, number[]>()
  slots.forEach((s, i) => {
    const k = `${Math.floor(s.c[0] / cell)},${Math.floor(s.c[2] / cell)}`
    let arr = grid.get(k)
    if (!arr) grid.set(k, (arr = []))
    arr.push(i)
  })
  const out: [number, number, string][] = []
  slots.forEach((a, i) => {
    const gx = Math.floor(a.c[0] / cell), gz = Math.floor(a.c[2] / cell)
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const j of grid.get(`${gx + dx},${gz + dz}`) ?? []) {
        if (j <= i) continue
        const why = conflict(a, slots[j])
        if (why) out.push([i, j, why])
      }
    }
  })
  return out
}
