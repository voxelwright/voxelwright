// Cabin headroom/eye solver, landing impact, surface rolling, and ambient victim eviction (#1500).
import { FRONTS, HEAD_ROOM, EYE_CLEAR, type CabinFit } from "./types.ts"

export function clearEye(eye: readonly number[], front: number, parts: readonly { kinds: ArrayLike<number>; size: readonly number[]; per: number; low: readonly number[] }[]): [number, number, number] | null {
  const f = FRONTS[front] ?? FRONTS[0], r = [-f[2], 0, f[0]]
  /** The kind of its look at a place in its own cells: the first part with a cell there (0 for none). */
  const kindAt = (p: readonly number[]) => {
    for (const part of parts) {
      const x = Math.floor((p[0] - part.low[0]) * part.per), y = Math.floor((p[1] - part.low[1]) * part.per), z = Math.floor((p[2] - part.low[2]) * part.per)
      if (x < 0 || y < 0 || z < 0 || x >= part.size[0] || y >= part.size[1] || z >= part.size[2]) continue
      const k = part.kinds[x + part.size[0] * (z + part.size[2] * y)]
      if (k) return k
    }
    return 0
  }
  const solid = (p: readonly number[]) => { const k = kindAt(p); return k !== 0 && (k & 15) !== 11 }
  const rays: number[][] = []
  for (const side of [-20, -10, 0, 10, 20]) for (const up of [-12, -6, 0, 8]) {
    const a = (side * Math.PI) / 180, d = [f[0] * Math.cos(a) + r[0] * Math.sin(a), Math.tan((up * Math.PI) / 180), f[2] * Math.cos(a) + r[2] * Math.sin(a)], n = Math.hypot(d[0], d[1], d[2])
    rays.push(d.map((v) => v / n))
  }
  const clear = (p: readonly number[]) => {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (solid([p[0] + dx * 0.8, p[1] + dy * 0.8, p[2] + dz * 0.8])) return false
    for (const d of rays) for (let t = 0.25; t <= EYE_CLEAR; t += 1 / 8) {
      const k = kindAt([p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t])
      // (Glass met: what is past it is the street's, or the bonnet's seen through it.)
      if ((k & 15) === 11) break
      if (k) return false
    }
    return true
  }
  if (clear(eye)) return null
  for (const step of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6]) for (const [along, up] of [[step, 0], [step, 0.5], [step, -0.5], [-step, 0], [0, step / 2], [0, -step / 2]]) {
    const p: [number, number, number] = [eye[0] + f[0] * along, eye[1] + up, eye[2] + f[2] * along]
    if (clear(p)) return p.map((v) => +v.toFixed(2)) as [number, number, number]
  }
  return null
}

/**
 * Measures the interior cabin envelope around the driver's seat from the vehicle's look (or coarse body cells)
 * so a seated figure sits on the real cabin floorpan, stays strictly under the roof/glass headliner, and stays
 * inboard of the side door/glass. Open vehicles with no roof overhead return `enclosed: false`.
 */
export function fitCabin(
  size: readonly [number, number, number],
  front: number,
  seats: readonly (readonly [number, number, number])[] | undefined,
  eye: readonly [number, number, number] | undefined,
  parts: readonly { kinds: ArrayLike<number>; size: readonly number[]; per: number; low: readonly number[] }[],
): CabinFit {
  const f = FRONTS[front] ?? FRONTS[0], r = [-f[2], 0, f[0]]
  const fallbackSeat: [number, number, number] = seats?.[0]
    ? [seats[0][0], seats[0][1], seats[0][2]]
    : [size[0] / 2, 1, size[2] / 2]
  if (!parts.length) return { seat: fallbackSeat, enclosed: false, floorY: fallbackSeat[1], ceilY: size[1], halfW: 4 }

  // Prefer the exterior shell part (parts[0]) for measuring roof, floorpan and doors so interior sub-parts do not skew bounds.
  const shell = parts[0]
  const lowY = shell.low[1], maxY = shell.low[1] + shell.size[1] / shell.per
  const kindAt = (px: number, py: number, pz: number) => {
    const x = Math.floor((px - shell.low[0]) * shell.per)
    const y = Math.floor((py - shell.low[1]) * shell.per)
    const z = Math.floor((pz - shell.low[2]) * shell.per)
    if (x < 0 || y < 0 || z < 0 || x >= shell.size[0] || y >= shell.size[1] || z >= shell.size[2]) return 0
    return shell.kinds[x + shell.size[0] * (z + shell.size[2] * y)]
  }

  let headX = eye ? eye[0] : fallbackSeat[0]
  let headZ = eye ? eye[2] : fallbackSeat[2]
  const probeEyeY = eye ? Math.min(eye[1], maxY - 1) : Math.min(Math.max(fallbackSeat[1] + 7, size[1] * 0.62), maxY - 1.5)

  // 1. Check whether there is a roof/glass canopy directly over the driver's head footprint.
  const probeRoof = (hx: number, hz: number) => {
    let hits = 0, centerHit = false, minCeil = Infinity
    for (const da of [-1.0, 0, 0.8]) for (const dl of [-0.9, 0, 0.9]) {
      const px = hx + f[0] * da + r[0] * dl, pz = hz + f[2] * da + r[2] * dl
      for (let y = probeEyeY + 0.25; y <= maxY + 0.05; y += 0.25) {
        if (kindAt(px, y, pz)) {
          hits++
          if (da === 0 && dl === 0) centerHit = true
          if (y < minCeil) minCeil = y
          break
        }
      }
    }
    return { enclosed: centerHit && hits >= 5 && Number.isFinite(minCeil), ceilY: minCeil }
  }
  let roof = probeRoof(headX, headZ)
  if (!roof.enclosed) return { seat: fallbackSeat, enclosed: false, floorY: fallbackSeat[1], ceilY: maxY, halfW: 4 }

  // 2. Find the cabin floorpan top by scanning upward from the underbody in the footwell ahead of the seat cushion.
  let floorY = Infinity, botSolid = Infinity
  for (const ahead of [3.0, 4.0, 1.8]) {
    const px = headX + f[0] * ahead, pz = headZ + f[2] * ahead
    let sawSolid = false, airRun = 0, airStart = 0
    for (let y = lowY; y <= Math.min(probeEyeY - 1.5, maxY); y += 0.25) {
      const k = kindAt(px, y, pz)
      if (k) {
        if (!sawSolid && y < botSolid) botSolid = y
        sawSolid = true
        airRun = 0
      } else if (sawSolid) {
        if (airRun === 0) airStart = y
        airRun += 0.25
        if (airRun >= 2.25) {
          if (airStart < floorY) floorY = airStart
          break
        }
      }
    }
  }
  if (!Number.isFinite(botSolid)) botSolid = lowY + 1.2
  if (!Number.isFinite(floorY)) floorY = Math.max(botSolid + 0.6, fallbackSeat[1] > 1 ? fallbackSeat[1] : lowY + 2.2)
  floorY = Math.max(botSolid + 0.5, Math.min(floorY, roof.ceilY - 7.0))

  // 3. Measure lateral clearance to the nearer side door/glass at shoulder height and nudge gently inboard if tight.
  const midX = shell.low[0] + (shell.size[0] / shell.per) * 0.5
  const midZ = shell.low[2] + (shell.size[2] / shell.per) * 0.5
  const lat = (headX - midX) * r[0] + (headZ - midZ) * r[2]
  const outDir = lat < 0 ? -1 : 1
  let doorDist = 4.2
  for (const sy of [roof.ceilY - 4.2, roof.ceilY - 3.1, roof.ceilY - 2.1]) {
    if (sy <= floorY + 1) continue
    for (const da of [-0.6, 0, 0.6]) {
      for (let dist = 0.5; dist <= 6.5; dist += 0.25) {
        const px = headX + f[0] * da + r[0] * (outDir * dist)
        const pz = headZ + f[2] * da + r[2] * (outDir * dist)
        if (kindAt(px, sy, pz)) {
          if (dist < doorDist) doorDist = dist
          break
        }
      }
    }
  }
  if (doorDist < 3.1) {
    const nudge = Math.min(1.4, 3.1 - doorDist, Math.max(0, Math.abs(lat) - 2.0))
    if (nudge > 0.05) {
      headX -= r[0] * outDir * nudge
      headZ -= r[2] * outDir * nudge
      doorDist += nudge
      const nudgedRoof = probeRoof(headX, headZ)
      if (nudgedRoof.enclosed) roof = nudgedRoof
    }
  }

  // Place hip root slightly forward of headX so the reclined torso (~0.20 rad) centers the head right under the roof peak.
  const seatY = +(floorY + 0.15).toFixed(2)
  const seat: [number, number, number] = [+(headX + f[0] * 0.85).toFixed(2), seatY, +(headZ + f[2] * 0.85).toFixed(2)]
  return { seat, enclosed: true, floorY: seatY, ceilY: +roof.ceilY.toFixed(2), halfW: +Math.max(2.2, Math.min(4.2, doorDist)).toFixed(2) }
}

/** A driven car between leaving the ground and landing: in the air, and its fastest fall meanwhile (cells a second, below 0). */
export interface Air { up: boolean; fall: number }
/**
 * One frame of a landing (#333), from how many wheels touch and its speed up (cells a second). It is in the air from
 * when no wheel touches until two do, however many frames the wheels between take (a nose-first or tilted landing
 * goes 0, 1, 2, 4); the fall it lands with is its fastest downward speed meanwhile, not what is left of it by then.
 * The fall on the frame it lands, else 0.
 */
export function landed(air: Air, wheels: number, up: number): number {
  if (wheels === 0) air.up = true
  if (!air.up) return 0
  air.fall = Math.min(air.fall, up)
  if (wheels < 2) return 0
  const fall = air.fall
  air.up = false
  air.fall = 0
  return fall
}

/**
 * What a car rolls on, as the core reads it for grip (core living.rs `surface_factor`, #333): the top of the
 * column under its middle, unless its body is more than a metre over the ground (a bridge, a roof), which is
 * built; earth, grass, sand and leaves are loose, water is wet, and any rain at all wets the road.
 */
export function rollingOn(top: number, elevated: boolean, rain: number): { surface: 'paved' | 'wet' | 'offroad'; rough: number } {
  const mat = elevated ? 0 : top & 15
  if (mat === 1 || mat === 3 || mat === 4 || mat === 13) return { surface: 'offroad', rough: 0.9 }
  if (mat === 5) return { surface: 'wet', rough: 0.5 }
  return rain > 0 ? { surface: 'wet', rough: 0.32 } : { surface: 'paved', rough: 0.05 }
}

/** Radius (world cells, 25 m) within which an ambient vehicle is considered near the player and never auto-retired (#255). */
export const AMBIENT_PROTECT_CELLS = 250

/**
 * Picks the oldest ambient traffic/parked vehicle eligible for retirement when spawning a new ambient vehicle
 * would exceed `maxAmbient` (#255). Counts and retires ONLY `ambient` vehicles: never kept, summoned, or owned
 * cars (`!t.ambient`), and never one the player is riding, prompted to enter (`near`), or within `protectCells`.
 */
export function pickAmbientVictim<T extends { alive: boolean; ambient?: boolean }>(
  things: readonly T[],
  opts: {
    maxAmbient: number
    riding: T | null
    near: T | null
    playerCell?: readonly [number, number] | null
    where?: (t: T) => { at: readonly [number, number, number] } | null
    protectCells?: number
  },
): T | null {
  if (!Number.isFinite(opts.maxAmbient)) return null
  let ambientCount = 0
  for (let i = 0; i < things.length; i++) if (things[i].alive && things[i].ambient) ambientCount++
  if (ambientCount < opts.maxAmbient) return null
  const protect = opts.protectCells ?? AMBIENT_PROTECT_CELLS
  const px = opts.playerCell?.[0], pz = opts.playerCell?.[1]
  for (let i = 0; i < things.length; i++) {
    const t = things[i]
    if (!t.alive || !t.ambient || t === opts.riding || t === opts.near) continue
    if (px !== undefined && pz !== undefined && opts.where) {
      const w = opts.where(t)
      if (w && Math.hypot(w.at[0] - px, w.at[2] - pz) < protect) continue
    }
    return t
  }
  return null
}

/**
 * The drive HUD's panel, built once, and the update a driving frame calls. On a desk it is the round tachometer
 * (tachometer.ts, #1332, #1378): needle, N2O crown, gear and speed. By touch it is the compact read-out (speed, gear, RPM
 * bar, boost bar); index.html shows one set of parts or the other. The camera toast, the note and DRIFT belong to both.
 *
 * Speed and gear change most frames: each is written into its own kept text node, never `textContent`, so no child list
 * changes under the page. A child list change there made the browser restyle about sixty elements of other panels a
 * frame (#974); test/hud-mutations.mjs counts them. The needle moves by `transform`, on a spring (`needleStep`) stepped
 * by the time between frames (`now`, ms; the page's clock unless a test gives its own), still under reduced motion; the
 * crown by `stroke-dashoffset`; `.shift` marks the redline reached. Each is written only when it changes.
 *
 * The unit and whether the speedometer shows are the player's Settings (hud-shell.ts), read here and again on
 * `HUD_PREFS_EVENT`, which rewrites the panel at once: Settings is over the picture while they change. Hidden, the
 * whole tachometer goes (`.speedo-off`); by touch the speed, unit, gear and revs go and the boost bar stays.
 */
