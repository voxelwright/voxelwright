// Pure CPU wheel-well carving and tyre-cylinder helpers (#27, #584, #731): zero GPU/DOM dependencies so workers
// (`streetfaces.ts`) and Node tests/bakers can run them off the main thread.
import { outsideAir } from './car-sculpt.ts'
import type { Foot, Motor, WheelLook } from './living.ts'
import { releaseBuffer } from './wasm.ts'

/** Measured wheel-well dimensions for a vehicle's fine look so 3D wheels sit flush without z-fighting. */
export interface FootProfile {
  centerLat: number
  restHubY: number
  minY: number
  maxBump: number
  radius: number
  width: number
}

export interface WheelProfile {
  feet: FootProfile[]
}

const carvedCache = new WeakMap<Uint16Array, { kinds: Uint16Array<ArrayBuffer>; profile: WheelProfile; carvedMask: Uint8Array }>()

/**
 * Drops baked surface corner entries touching any cell carved by `carveWheelWells` (#262) so freshly carved
 * wheel-well liner walls fall back cleanly to cell-based smoothing while untouched painted fender lips keep
 * their exact baked true surface. `box`, when given, holds every carved cell: a corner outside it by more than its
 * own cell is kept without looking (#958: one pane of glass is a sliver of the car).
 */
export function filterCarvedSurface(
  surface: Uint32Array,
  size: readonly [number, number, number],
  carvedMask: Uint8Array,
  box?: { readonly low: readonly [number, number, number]; readonly size: readonly [number, number, number] },
): Uint32Array<ArrayBuffer> {
  const steps = filterCarvedSurfaceSteps(surface, size, carvedMask, box, Infinity)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/**
 * `filterCarvedSurface` a slice at a time (#958): it yields after about `chunk` corners, so a look arriving with its
 * blows (living.ts) spreads it over frames. Each yield says how many corners that slice looked at.
 */
export function* filterCarvedSurfaceSteps(
  surface: Uint32Array,
  [w, h, d]: readonly [number, number, number],
  carvedMask: Uint8Array,
  box: { readonly low: readonly [number, number, number]; readonly size: readonly [number, number, number] } | undefined,
  chunk: number,
): Generator<number, Uint32Array<ArrayBuffer>, void> {
  const cw = w + 1, cd = d + 1
  const packed = carvedMask.length < w * h * d
  // A corner touches the cells one below it to its own on each axis: it can touch the box only from low to high + 1.
  const x0 = box ? box.low[0] : 0, x1 = box ? box.low[0] + box.size[0] : cw
  const y0 = box ? box.low[1] : 0, y1 = box ? box.low[1] + box.size[1] : h + 1
  const z0 = box ? box.low[2] : 0, z1 = box ? box.low[2] + box.size[2] : cd
  const out = new Uint32Array(surface.length)
  try {
    let n = 0, done = 0
    for (let i = 0; i + 1 < surface.length; i += 2) {
      // (Yields the corners looked at since the last slice.)
      if (++done > chunk) { yield done - 1; done = 1 }
      const cIdx = surface[i]
      const cx = cIdx % cw, rem = (cIdx - cx) / cw, cz = rem % cd, cy = (rem - cz) / cd
      if (cx < x0 || cx > x1 || cy < y0 || cy > y1 || cz < z0 || cz > z1) { out[n++] = cIdx; out[n++] = surface[i + 1]; continue }
      let hit = false
      for (let dy = -1; dy <= 0 && !hit; dy++) {
        const yy = cy + dy
        if (yy < 0 || yy >= h) continue
        for (let dz = -1; dz <= 0 && !hit; dz++) {
          const zz = cz + dz
          if (zz < 0 || zz >= d) continue
          for (let dx = -1; dx <= 0; dx++) {
            const xx = cx + dx
            if (xx >= 0 && xx < w) {
              const idx = (yy * d + zz) * w + xx
              if (packed ? (carvedMask[idx >> 3] & (1 << (idx & 7))) !== 0 : carvedMask[idx] !== 0) { hit = true; break }
            }
          }
        }
      }
      if (!hit) { out[n++] = cIdx; out[n++] = surface[i + 1] }
    }
    return out.slice(0, n)
  } finally {
    releaseBuffer(out.buffer)
  }
}

/**
 * Whether a driven thing rolls on car wheels this pass draws (and carves wells for): two or more feet and nothing
 * keeping it upright. A thing kept upright balances (`upright > 0`): legs (`steer` 0) or a two-wheeler, the
 * scooter and the moped, whose two centerline physics feet are not car wheels. Those keep their own sculpted wheels (#333).
 */
export const rollsOnCarWheels = (motor: Pick<Motor, 'feet' | 'upright'>, controls: string = 'drive') =>
  controls === 'drive' && motor.feet.length >= 2 && motor.upright === 0

/**
 * Visits each cell of a look that lies in one of a mesh car's tyre cylinders (#584), the cylinders this pass draws its
 * wheels in (`profile`, the record's `heroWheels`, about `motor.feet`' hubs along the car). `share` is the cell's
 * distance from the hub over the tyre's radius, `angle` its angle round the hub (radians). The one owner of which cells a wheel takes: the bake fills them
 * (`fillTyres`) and a woken car empties them (`stripTyres`) before its arches are carved.
 */
function eachTyreCell(
  size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: TyreMotor, profile: WheelProfile, visit: (idx: number, share: number, angle: number) => void,
): void {
  const [w, h, d] = size
  const alongX = (motor.front & 3) < 2
  profile.feet.forEach((p, i) => {
    const foot = motor.feet[i]
    if (!foot) return
    const hub = alongX ? foot.at[0] : foot.at[2]
    const lowA = alongX ? low[0] : low[2], lowL = alongX ? low[2] : low[0]
    const a0 = Math.max(0, Math.floor((hub - p.radius - lowA) * per)), a1 = Math.min((alongX ? w : d) - 1, Math.ceil((hub + p.radius - lowA) * per))
    const l0 = Math.max(0, Math.floor((p.centerLat - p.width / 2 - lowL) * per)), l1 = Math.min((alongX ? d : w) - 1, Math.ceil((p.centerLat + p.width / 2 - lowL) * per))
    const y0 = Math.max(0, Math.floor((p.restHubY - p.radius - low[1]) * per)), y1 = Math.min(h - 1, Math.ceil((p.restHubY + p.radius - low[1]) * per))
    for (let y = y0; y <= y1; y++) {
      const up = (y + 0.5) / per + low[1] - p.restHubY
      for (let l = l0; l <= l1; l++) {
        if (Math.abs((l + 0.5) / per + lowL - p.centerLat) > p.width / 2) continue
        for (let a = a0; a <= a1; a++) {
          const da = (a + 0.5) / per + lowA - hub, r = Math.hypot(da, up)
          if (r > p.radius) continue
          visit(alongX ? (y * d + l) * w + a : (y * d + a) * w + l, r / p.radius, Math.atan2(up, da))
        }
      }
    }
  })
}

/**
 * Whether a cell of a wheel's rim disc (`share` of the tyre's radius, at `angle`) is metal: the hub, the lip and the
 * spokes as `look` draws them (`spokes`, `paired` arms 0.24 rad either side of each), the gaps between them dark. A
 * disc all of the rim's colour reads as a toy's hubcap (#584).
 */
export function rimMetal(share: number, angle: number, rimShare: number, look: Pick<WheelLook, 'spokes' | 'paired'> = {}): boolean {
  if (share <= rimShare * 0.28 || share >= rimShare * 0.86) return true
  const spokes = look.spokes ?? 5, step = (2 * Math.PI) / spokes
  // A spoke about 7 cm wide on a 25 cm rim: its half angle at this radius, never under a cell's worth.
  const half = Math.max(0.09, 0.075 / share)
  const off = (x: number) => { const m = ((x % step) + step) % step; return Math.min(m, step - m) }
  return look.paired ? Math.min(off(angle - 0.12), off(angle + 0.12)) < half * 0.6 : off(angle) < half
}

/**
 * Fills a mesh car's empty tyre cylinders in a look with `tyre` cells, and the inner `rim` share of each radius with
 * `rim` cells where it is metal (`rimMetal`), the rest `tyre`-dark (#584). A mesh car's arches are baked empty, for the
 * wheels this pass draws; but a parked car before it wakes, a traffic car and a garage portrait are drawn from its
 * looks alone, and without these they float. Only empty cells are filled. Returns how many it filled.
 */
export function fillTyres(
  kinds: Uint16Array, size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: TyreMotor, profile: WheelProfile, tyre: number, rim: number, rimShare: number,
  look: Pick<WheelLook, 'spokes' | 'paired'> = {},
): number {
  let n = 0
  eachTyreCell(size, per, low, motor, profile, (idx, share, angle) => {
    if (kinds[idx]) return
    kinds[idx] = share <= rimShare && rimMetal(share, angle, rimShare, look) ? rim : tyre
    n++
  })
  return n
}

/**
 * A copy of a mesh car's look with every cell in its drawn wheels' cylinders emptied (#584): what a woken car is
 * carved from, so its tyres are drawn once, by this pass, and its arches are carved as they were before the bake
 * filled them (`fillTyres`). The look itself (shared with the parked car and the street) is never changed.
 */
export function stripTyres(
  kinds: Uint16Array, size: readonly [number, number, number], per: number, low: readonly [number, number, number],
  motor: TyreMotor, profile: WheelProfile,
): Uint16Array<ArrayBuffer> {
  const out = new Uint16Array(kinds)
  eachTyreCell(size, per, low, motor, profile, (idx) => { out[idx] = 0 })
  return out
}

export type TyreMotor = Pick<Motor, 'front'> & { readonly feet: readonly Pick<Foot, 'at'>[] }
export type CarveMotor = Pick<Motor, 'front' | 'upright'> & { readonly feet: readonly Pick<Foot, 'at' | 'reach'>[] }

/**
 * Carves static baked wheel voxels out of a drivable vehicle's outer `fine` look so animated 3D wheels
 * steer, spin, and compress cleanly inside the wheel arches with zero z-fighting or double-wheel clipping.
 * Returns a cached copy (never mutates the source buffer used by parked street cars or ghosts).
 */
export function carveWheelWells(
  kinds: Uint16Array,
  size: readonly [number, number, number],
  per: number,
  low: readonly [number, number, number],
  motor: CarveMotor,
  thingSize: readonly [number, number, number],
  surface?: Uint32Array | null,
  opts?: { cache?: boolean; own?: WheelProfile },
): { kinds: Uint16Array<ArrayBuffer>; profile: WheelProfile; surface?: Uint32Array<ArrayBuffer> } | null {
  if (!rollsOnCarWheels(motor as Pick<Motor, 'feet' | 'upright'>)) return null
  // Only carve the full outside shell part, never an interior cabin sub-part.
  const spanX = size[0] / per, spanZ = size[2] / per
  if (spanX < thingSize[0] * 0.72 || spanZ < thingSize[2] * 0.72) return null

  const useCache = opts?.cache !== false
  const hit = useCache ? carvedCache.get(kinds) : undefined
  if (hit) {
    return {
      kinds: hit.kinds,
      profile: hit.profile,
      ...(surface && surface.length ? { surface: filterCarvedSurface(surface, size, hit.carvedMask) } : {}),
    }
  }

  const [w, h, d] = size
  const alongX = motor.front < 2
  const out = new Uint16Array(kinds)
  // Record which air cells were shut inside the watertight car shell before carving so we can seal the back of each
  // carved wheel-well arch with matte-black fender liner and keep `facesWithSmooth` outside-air flood out of the cabin/doors.
  const origOutside = outsideAir(kinds, size)
  // Pack carved cells as a 1-bit mask (8x smaller than Uint8Array, ~0.6 MB vs ~4.8 MB for fine car looks, #544).
  const carvedMask = new Uint8Array((out.length + 7) >> 3)
  const isCarvedCell = (idx: number) => (carvedMask[idx >> 3] & (1 << (idx & 7))) !== 0
  const markCarvedCell = (idx: number) => { carvedMask[idx >> 3] |= 1 << (idx & 7) }
  const minReach = Math.min(...motor.feet.map((f) => f.reach))
  const feetProfile: FootProfile[] = []
  try {
    // Detect dominant saturated hue of painted body panels so carving never bites into painted fenders.
    const hueCounts = new Int32Array(24)
    for (let i = 0; i < kinds.length; i += 4) {
      const k = kinds[i]
      const col = (k >> 8) & 255
      if (k && (k & 15) === 12 && col >= 16) hueCounts[Math.floor((col - 16) / 10) % 24]++
    }
    let bodyHue = -1, bestHueCount = 20
    for (let hu = 0; hu < 24; hu++) if (hueCounts[hu] > bestHueCount) { bestHueCount = hueCounts[hu]; bodyHue = hu }
    const isPaint = (k: number) => {
      if (bodyHue < 0) return false
      const col = (k >> 8) & 255
      if (col < 16) return false
      const hu = Math.floor((col - 16) / 10) % 24
      const diff = Math.abs(hu - bodyHue)
      return Math.min(diff, 24 - diff) <= 1
    }

    for (const foot of motor.feet) {
      const fAlong = alongX ? foot.at[0] : foot.at[2]
      const fLat = alongX ? foot.at[2] : foot.at[0]
      const latSpan = alongX ? thingSize[2] : thingSize[0]
      const sideLow = fLat < latSpan * 0.5

      // 1. Measure lowest occupied voxel (bottom of baked tire) and outermost lateral face near this foot.
      let minY = Infinity
      const aMin = Math.max(0, Math.floor((fAlong - 2.2 - (alongX ? low[0] : low[2])) * per))
      const aMax = Math.min((alongX ? w : d) - 1, Math.ceil((fAlong + 2.2 - (alongX ? low[0] : low[2])) * per))
      const lMin = Math.max(0, Math.floor((fLat - 3.0 - (alongX ? low[2] : low[0])) * per))
      const lMax = Math.min((alongX ? d : w) - 1, Math.ceil((fLat + 3.0 - (alongX ? low[2] : low[0])) * per))

      for (let y = 0; y < h; y++) {
        let found = false
        for (let l = lMin; l <= lMax && !found; l++) {
          for (let a = aMin; a <= aMax; a++) {
            const x = alongX ? a : l, z = alongX ? l : a
            if (kinds[(y * d + z) * w + x]) {
              minY = y / per + low[1]
              found = true
              break
            }
          }
        }
        if (found) break
      }
      if (!Number.isFinite(minY)) minY = low[1]

      // Outermost lateral face in the lower tire band [minY, minY + 3.0].
      let outerLat = sideLow ? Infinity : -Infinity
      const yScanHi = Math.min(h - 1, Math.ceil((minY + 3.0 - low[1]) * per))
      const yScanLo = Math.max(0, Math.floor((minY - low[1]) * per))
      for (let y = yScanLo; y <= yScanHi; y++) {
        for (let l = lMin; l <= lMax; l++) {
          for (let a = aMin; a <= aMax; a++) {
            const x = alongX ? a : l, z = alongX ? l : a
            if (!kinds[(y * d + z) * w + x]) continue
            const latPos = (l + (sideLow ? 0 : 1)) / per + (alongX ? low[2] : low[0])
            if (sideLow) outerLat = Math.min(outerLat, latPos)
            else outerLat = Math.max(outerLat, latPos)
          }
        }
      }
      if (!Number.isFinite(outerLat)) outerLat = sideLow ? 0 : latSpan

      // Measure baked rubber tire height (ROOFING dark grey >= 13) near this foot so cars with low foot mounts
      // (such as the Marconi 3 saloon & Richter K3 SUV) receive properly proportioned wheels that fill their real arches.
      let tyreTopY = minY
      const tLat0 = Math.max(0, Math.floor(((sideLow ? outerLat : outerLat - 1.4) - (alongX ? low[2] : low[0])) * per))
      const tLat1 = Math.min((alongX ? d : w) - 1, Math.ceil(((sideLow ? outerLat + 1.4 : outerLat) - (alongX ? low[2] : low[0])) * per))
      const tAlong0 = Math.max(0, Math.floor((fAlong - 1.2 - (alongX ? low[0] : low[2])) * per))
      const tAlong1 = Math.min((alongX ? w : d) - 1, Math.ceil((fAlong + 1.2 - (alongX ? low[0] : low[2])) * per))
      const tYMax = Math.min(h - 1, Math.ceil((minY + 9.2 - low[1]) * per))
      for (let y = yScanLo; y <= tYMax; y++) {
        let sawTyre = false
        for (let l = tLat0; l <= tLat1 && !sawTyre; l++) {
          for (let a = tAlong0; a <= tAlong1; a++) {
            const x = alongX ? a : l, z = alongX ? l : a
            const vk = kinds[(y * d + z) * w + x]
            if (vk && (vk & 15) === 14 && ((vk >> 8) & 255) >= 13) { sawTyre = true; break }
          }
        }
        if (sawTyre) tyreTopY = (y + 1) / per + low[1]
        else if (tyreTopY > minY + 3.0) break
      }
      const bakedR = tyreTopY > minY + 5.6 ? (tyreTopY - minY) * 0.47 : 0

      // 2. Derive universal wheel radius & width matching fineCar, SF saloons, SUVs, vans, and trucks.
      const baseMinY = Math.floor(minY)
      const maxCarR = thingSize[1] >= 16 ? 3.80 : 3.48
      const fitR = Math.max(foot.at[1] - baseMinY + 0.12, bakedR)
      // A record that says where its wheels are (`wheelProfile`, a body baked from a wheel manifest, #961) is not
      // measured: its tyres are carved and drawn where and as large as it says.
      const own = opts?.own && opts.own.feet.length === motor.feet.length ? opts.own.feet[motor.feet.indexOf(foot)] : undefined
      const radius = own ? own.radius : thingSize[1] >= 22
        ? Math.min(4.7, Math.max(3.2, thingSize[1] * 0.135))
        : Math.max(2.9, Math.min(maxCarR, Math.min(fitR, minReach * 0.67)))
      const width = own ? own.width : Math.max(2.2, Math.min(3.2, radius * 0.74))
      const centerLat = own ? own.centerLat : sideLow ? outerLat + width * 0.5 - 0.06 : outerLat - width * 0.5 + 0.06
      const restHubY = own ? own.restHubY : baseMinY + radius
      if (own) minY = own.minY

      // 3. Carve the static tire & hub cylinder cleanly out of the outside look.
      const carveR = radius + 0.20
      const carveDepth = width + 0.25
      const latLo = sideLow ? outerLat - 0.25 : outerLat - carveDepth
      const latHi = sideLow ? outerLat + carveDepth : outerLat + 0.25
      const cx = fAlong
      const cy = restHubY

      const ca0 = Math.max(0, Math.floor((cx - carveR - 0.4 - (alongX ? low[0] : low[2])) * per))
      const ca1 = Math.min((alongX ? w : d) - 1, Math.ceil((cx + carveR + 0.4 - (alongX ? low[0] : low[2])) * per))
      const cl0 = Math.max(0, Math.floor((latLo - (alongX ? low[2] : low[0])) * per))
      const cl1 = Math.min((alongX ? d : w) - 1, Math.ceil((latHi - (alongX ? low[2] : low[0])) * per))
      const cy0 = Math.max(0, Math.floor((baseMinY - 0.2 - low[1]) * per))
      const cy1 = Math.min(h - 1, Math.ceil((cy + carveR + 0.25 - low[1]) * per))

      for (let y = cy0; y <= cy1; y++) {
        const by = (y + 0.5) / per + low[1]
        const dy = by - cy
        for (let l = cl0; l <= cl1; l++) {
          for (let a = ca0; a <= ca1; a++) {
            const ba = (a + 0.5) / per + (alongX ? low[0] : low[2])
            const r = Math.hypot(ba - cx, dy)
            // On painted cars (bodyHue >= 0), carve non-paint tire voxels generously so no jagged crescent remains in the arch;
            // on greyscale cars (bodyHue < 0), keep a tight top boundary so dark fender flares remain intact.
            const lim = dy > radius * 0.45 ? (bodyHue >= 0 ? carveR : radius + 0.05) : dy > 0 ? carveR : carveR + 0.14
            if (r > lim) continue
            const x = alongX ? a : l, z = alongX ? l : a
            const idx = (y * d + z) * w + x
            const k = out[idx]
            if (!k) {
              // Air that was outside already (a baked car's arch gap, #262) is not carved: the painted fender lip and
              // arch cladding round it keep their baked true surface, and with it their detail picture. Marked, every
              // corner touching the gap lost its smooth word and the lip was drawn as a stair of bare paint cells.
              if (!origOutside[idx]) markCarvedCell(idx)
              continue
            }
            // Preserve painted fender skin all around the arch so carving never bites a stair-step into the body (#61).
            if (r > radius - 0.15 && isPaint(k)) continue
            out[idx] = 0
            markCarvedCell(idx)
          }
        }
      }

      // Line exposed recessed wheel-well walls with dark matte liner (#61) so no bright painted inner bulkhead peeks out behind the bent fender.
      const LINER = 14 | ((1 + 13) << 8)
      const linerDepth = width + 1.0
      const ll0 = Math.max(0, Math.floor(((sideLow ? outerLat + width * 0.65 : outerLat - linerDepth) - (alongX ? low[2] : low[0])) * per))
      const ll1 = Math.min((alongX ? d : w) - 1, Math.ceil(((sideLow ? outerLat + linerDepth : outerLat - width * 0.65) - (alongX ? low[2] : low[0])) * per))
      const outStep = sideLow ? -1 : 1
      for (let y = cy0; y <= cy1; y++) {
        const by = (y + 0.5) / per + low[1]
        const dy = by - cy
        for (let l = ll0; l <= ll1; l++) {
          const bLat = (l + 0.5) / per + (alongX ? low[2] : low[0])
          const distIn = sideLow ? bLat - outerLat : outerLat - bLat
          if (distIn < width * 0.65) continue
          const lOut = l + outStep
          if (lOut < 0 || lOut >= (alongX ? d : w)) continue
          for (let a = ca0; a <= ca1; a++) {
            const ba = (a + 0.5) / per + (alongX ? low[0] : low[2])
            if (Math.hypot(ba - cx, dy) > carveR + 0.2) continue
            const x = alongX ? a : l, z = alongX ? l : a
            const idx = (y * d + z) * w + x
            const k = out[idx]
            if (!k) continue
            const mat = k & 15
            if (mat === 11 || mat === 15) continue
            const ox = alongX ? a : lOut, oz = alongX ? lOut : a
            if (!out[(y * d + oz) * w + ox]) out[idx] = LINER
          }
        }
      }

      // Seal every shut-interior air cell directly bordering the carved wheel-well cylinder with dark matte fender liner
      // so outside air cannot flood through the wheel arch into hollow doors, hood, or cabin and bend smooth panel normals.
      const sa0 = Math.max(0, ca0 - 1), sa1 = Math.min((alongX ? w : d) - 1, ca1 + 1)
      const sl0 = Math.max(0, cl0 - 1), sl1 = Math.min((alongX ? d : w) - 1, cl1 + 1)
      const sy0 = Math.max(0, cy0 - 1), sy1 = Math.min(h - 1, cy1 + 1)
      for (let y = sy0; y <= sy1; y++) {
        for (let l = sl0; l <= sl1; l++) {
          for (let a = sa0; a <= sa1; a++) {
            const x = alongX ? a : l, z = alongX ? l : a
            const idx = (y * d + z) * w + x
            if (isCarvedCell(idx) || out[idx] || origOutside[idx]) continue
            if (
              (x > 0 && isCarvedCell(idx - 1))
              || (x + 1 < w && isCarvedCell(idx + 1))
              || (z > 0 && isCarvedCell(idx - w))
              || (z + 1 < d && isCarvedCell(idx + w))
              || (y > 0 && isCarvedCell(idx - w * d))
              || (y + 1 < h && isCarvedCell(idx + w * d))
            ) {
              out[idx] = LINER
            }
          }
        }
      }

      feetProfile.push({
        centerLat,
        restHubY,
        minY,
        maxBump: Math.min(0.85, radius * 0.24),
        radius,
        width,
      })
    }
  } finally {
    releaseBuffer(origOutside.buffer)
  }

  const profile = { feet: feetProfile }
  if (useCache) {
    const cached = { kinds: out, profile, carvedMask }
    carvedCache.set(kinds, cached)
  }
  const filteredSurface = surface && surface.length ? filterCarvedSurface(surface, size, carvedMask) : undefined
  if (!useCache) releaseBuffer(carvedMask.buffer)
  return {
    kinds: out,
    profile,
    ...(filteredSurface !== undefined ? { surface: filteredSurface } : {}),
  }
}
