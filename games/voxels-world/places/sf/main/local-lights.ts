// Indoor room testing, placed lamp edit tracking, Broadway Tunnel lights, and unified per-frame local light updates (#163, #352, #584).
import { FURNITURE_ON, ON as BAY_ON, streetLamps } from '../../../../../engine/page/bay.ts'
import { furniture, furnitureView } from '../../../../../engine/page/street-furniture.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import { patrolPulseMask } from '../../../../../engine/page/hero-constants.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import { LIGHT_EXTRA, type LocalLightSink } from '../../../../../engine/page/lights.ts'
import { palette, type Marcher, type View } from '../../../../../engine/page/march.ts'
import type { QualityFeatures } from '../../../../../engine/page/perf-mode.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { nightWeight } from '../../../../../engine/page/style.ts'
import { SIDE } from '../../../../../engine/page/world.ts'
import { M, type Core, type PlayHooks } from '../../../../../engine/page/main/types.ts'

const DEFAULT_SPACE_Y = 6_000
const ROOM_SPEED = 15
const SIDES: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const SIDE_OFFSETS: readonly number[] = [0, 10, -10]
const FRONT_AXES: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]

// Overhead linear LED & emergency EXIT lights inside the 583.8 m Broadway Tunnel (#352).
const BW_PX = 518304.0
const BW_PZ = 665182.6
const BW_UX = -0.9859887
const BW_UZ = 0.1668122
const BW_VX = 0.1668122
const BW_VZ = 0.9859887
const BW_LEN = 5838.302

const bwHermite = (t: number, y0: number, y1: number, m0: number, m1: number, span: number): number => {
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * (m0 * span) + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * (m1 * span)
}

const bwFloorY = (d: number): number => {
  if (d <= 0) return 395.0
  if (d < 550) return bwHermite(d / 550, 395.0, 393.0, 0, 0, 550)
  if (d < 1100) return bwHermite((d - 550) / 550, 393.0, 405.0, 0, 0.0315, 550)
  if (d < 5250) return 405.0 + (d - 1100) * 0.0315
  if (d < BW_LEN) return bwHermite((d - 5250) / (BW_LEN - 5250), 535.725, 545.0, 0.0315, 0, BW_LEN - 5250)
  return 545.0
}

const addTunnelBay = (
  sink: LocalLightSink,
  d: number,
  threshold: boolean,
  ed: number,
  ew: number,
  inBore: boolean,
  dayBoost: number,
  ex: number,
  ey: number,
  ez: number,
  fx: number,
  fy: number,
  fz: number,
): void => {
  if (Math.abs(d - ed) > 1650) return
  const t = d / BW_LEN
  const boreOff = 48 - 1 * t
  // Omnidirectional point light at 3.95 m (75 cm beneath the 4.7 m flat ventilation ceiling) illuminates
  // ceiling undersides, coved haunches, beams, cream tile walls, and roadway evenly with zero dark ceiling stipple.
  const py = bwFloorY(d) + 39.5
  const power = threshold ? 2.2 + 1.1 * dayBoost : 2.1 + 0.4 * dayBoost
  const cr = 1.0 * power, cg = 0.90 * power, cb = 0.72 * power
  for (let s = -1; s <= 1; s += 2) {
    const w = s * boreOff
    const px = BW_PX + d * BW_UX + w * BW_VX
    const pz = BW_PZ + d * BW_UZ + w * BW_VZ
    const dx = px - ex, dy = py - ey, dz = pz - ez
    const ahead = dx * fx + dy * fy + dz * fz
    if (ahead < -260) continue
    const dist = Math.hypot(dx, dy, dz)
    const sameBore = inBore && ((ew < 0 && s < 0) || (ew > 0 && s > 0)) ? 45 : 0
    const prio = sameBore + (95 / (1 + dist * 0.005)) * (ahead > -30 ? 1.0 : 0.45)
    sink.addPoint(px, py, pz, cr, cg, cb, 200, 82, 0.85, prio, LIGHT_EXTRA)
  }
}

export interface PlacedLamp {
  x: number
  y: number
  z: number
  r: number
  g: number
  b: number
  range: number
}

export interface LocalLightsDeps {
  readonly core: Pick<Core, 'world_kind'>
  readonly pose: Pick<Pose, 'x' | 'y' | 'z'>
  readonly march: Pick<Marcher, 'localLights' | 'lights' | 'rain' | 'day'>
  readonly off: ReadonlySet<string>
  readonly started: number
  readonly features: { lights(sink: LocalLightSink): void }
  readonly spaceY?: number
  readonly getPlayHooks: () => PlayHooks | null
  readonly getActiveFeatures: () => Pick<QualityFeatures, 'fastShade' | 'gi'>
  readonly getInteriorSys: () => Pick<InteriorSystem, 'active'> | null
  readonly getPodiumActive: () => boolean
  readonly getStreetLife: () => Pick<Street, 'lights'> | null
  readonly getFalling: () => Pick<Pieces, 'emitLights'> | null
  readonly getSmoke: () => Pick<Puffs, 'lights'> | null
  readonly getCombat?: () => Pick<CombatTools, 'emitLights'> | null
  readonly getPillars: () => Pick<PillarsLoop, 'syncLocalLights'> | null
  readonly getClusterLightsEnabled: () => boolean
}

export interface LocalLightsController {
  readonly lampPhaseOverride: number | null
  readonly placedLamps: PlacedLamp[]
  inRoom(): boolean
  rainSheltered(): boolean
  roomedBy(dt: number, speed: number): number
  trackLampEdit(edit: Edit): void
  emitTunnelLights(sink: LocalLightSink, v: View): void
  updateLocalLights(v: View, phases: number): void
  setPortalLights(fn: ((sink: LocalLightSink) => void) | null): void
  setWorkbenchLights(fn: ((sink: LocalLightSink, phases: number) => void) | null): void
  setLampPhases(mask: number | null): number | null
  resolveLampPhases(seconds: number): number
  clear(): void
}

/** Creates the zero-allocation local-lights, indoor room detection, and lamp-edit tracker for `main.ts`. */
export function createLocalLights(deps: LocalLightsDeps): LocalLightsController {
  const {
    core, pose, march, off, started, features,
    getPlayHooks, getActiveFeatures, getInteriorSys, getPodiumActive,
    getStreetLife, getFalling, getSmoke, getCombat, getPillars, getClusterLightsEnabled,
  } = deps
  const spaceY = deps.spaceY ?? DEFAULT_SPACE_Y

  // How far one is in a room (#163), for the daylight a room is lit by (march.ts shade): something over one's head within
  // 8 m, something standing within 8 m on three of its four sides, and a metre each way either a wall or more cover.
  // Leaves and water are not counted. The last test is what keeps an awning out: under one on the pavement the
  // metre towards the street is open (swept over the start street at 1.5 to 2.5 m: none of the open air counted).
  // Eased over a quarter of a second or so, as eyes take to a room; 0 or 1 once settled.
  let roomed = 0, overhead = false, sheltered = false
  let roomX = NaN, roomY = NaN, roomZ = NaN, roomAt = -1e9, roomCached = false
  const stands = (x: number, y: number, z: number): boolean => {
    const k = core.world_kind(x, y, z) & 15
    return k !== 0 && k !== 5 && k !== 13
  }
  const covered = (x: number, y: number, z: number): boolean => {
    for (let k = 1; k <= 80; k++) if (stands(x, y + k, z)) return true
    return false
  }
  // A side stands if a wall is met along it, straight out or a metre to either hand: so a doorway and a window
  // across from it in line with one do not open the room.
  const hasSideWall = (x: number, y: number, z: number, dx: number, dz: number): boolean => {
    for (let oi = 0; oi < SIDE_OFFSETS.length; oi++) {
      const o = SIDE_OFFSETS[oi]
      for (let k = 1; k <= 80; k++) {
        if (stands(x + dx * k - dz * o, y, z + dz * k + dx * o)) return true
      }
    }
    return false
  }

  const inRoom = (): boolean => {
    // Asked at one's own head when afoot: the eye behind it is often still in the doorway.
    const f = getPlayHooks()?.me.feet ?? null
    const x = Math.floor(f ? f.at[0] : pose.x * M)
    const y = Math.floor(f ? f.at[1] + 16.5 : pose.y * M)
    const z = Math.floor(f ? f.at[2] : pose.z * M)
    const now = performance.now()
    if (x === roomX && y === roomY && z === roomZ && now - roomAt < 500) return roomCached
    // Moving slowly still throttles to ~12 Hz (roomed eases over ~250 ms anyway).
    if (Math.abs(x - roomX) <= 2 && Math.abs(y - roomY) <= 2 && Math.abs(z - roomZ) <= 2 && now - roomAt < 80) return roomCached
    roomX = x; roomY = y; roomZ = z; roomAt = now
    overhead = covered(x, y, z)
    if (!overhead) return (roomCached = false)
    let sides = 0
    for (let i = 0; i < SIDES.length; i++) {
      if (hasSideWall(x, y, z, SIDES[i][0], SIDES[i][1])) sides++
    }
    if (sides < 3) return (roomCached = false)
    for (let i = 0; i < SIDES.length; i++) {
      const dx = SIDES[i][0], dz = SIDES[i][1]
      let k = 1
      while (k <= 10 && !stands(x + dx * k, y, z + dz * k)) k++
      if (k > 10 && !covered(x + dx * 10, y, z + dz * 10)) return (roomCached = false)
    }
    return (roomCached = true)
  }

  // Not asked of an eye going faster than anyone runs (#73): each cell asked about is asked of the page's own core,
  // which makes the whole sector round it the first time, on this thread. With the eye alone at 180 km/h down Geary
  // Boulevard that was 570 ms of a 12 s pass, 17 to 19 ms in single frames (test/drive-smooth.mjs --sf --profile), to
  // learn that nobody at that speed is in a room: a room has walls on three sides within 8 m. (A car's tracks, wheels
  // and camera ask the core about the ground under it all the same, `groundUnder`: those sectors are still made here.)
  const roomedBy = (dt: number, speed: number): number => {
    const probe = pose.y < spaceY && speed < ROOM_SPEED
    const to = probe && inRoom() ? 1 : 0
    // Reuse the head column even under a bridge with all four sides open.
    sheltered = probe && overhead
    roomed += (to - roomed) * Math.min(1, dt * 4)
    if (Math.abs(to - roomed) < 0.01) roomed = to
    return roomed
  }

  /** Placed world LAMP (material 15) voxel edits tracked so player-built glowing blocks cast real local light. */
  const placedLamps: PlacedLamp[] = []
  let worldPal: Float32Array | null = null

  const trackLampEdit = (edit: Edit): void => {
    const w = edit.words
    if (!w.length) return
    const op = w[0]
    if (op === 0 && w.length >= 6) {
      const cx = w[1], cy = w[2], cz = w[3], radius = w[4], kind = w[5]
      if (kind === 0) {
        // Blast / clear: remove any placed lamps destroyed inside the blast reach.
        const r = Math.ceil((radius * 44) / 16) + 2, r2 = r * r
        for (let i = placedLamps.length - 1; i >= 0; i--) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz <= r2) placedLamps.splice(i, 1)
        }
      } else if ((kind & 15) === 15) {
        const ci = (kind >>> 8) & 255
        let r = 1.0, g = 0.78, b = 0.48
        if (ci !== 0 && ci !== 46) {
          const pal = (worldPal ??= palette())
          const o = ci * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        const range = Math.min(220, Math.max(95, 75 + radius * 18))
        // Merge with an existing nearby placed lamp rather than duplicating on repeated clicks.
        for (let i = 0; i < placedLamps.length; i++) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz < 225) {
            l.x = cx; l.y = cy; l.z = cz; l.r = r; l.g = g; l.b = b; l.range = Math.max(l.range, range)
            return
          }
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range })
      }
    } else if ((op === 1 || op === 3 || op === 4) && w.length >= 7) {
      const count = w[1], scale = op === 4 ? 0.125 : op === 3 ? 0.25 : 1
      let sx = 0, sy = 0, sz = 0, area = 0, lastCi = 0
      for (let i = 0, o = 2; i < count && o + 4 < w.length; i++, o += 5) {
        const kind = w[o + 4]
        if ((kind & 15) !== 15) continue
        const len = Math.max(1, w[o + 1] - w[o])
        sx += (w[o] + w[o + 1]) * 0.5 * scale * len
        sy += w[o + 2] * scale * len
        sz += w[o + 3] * scale * len
        area += len
        lastCi = (kind >>> 8) & 255
      }
      if (area > 0) {
        const cx = sx / area, cy = sy / area, cz = sz / area
        let r = 1.0, g = 0.78, b = 0.48
        if (lastCi !== 0 && lastCi !== 46) {
          const pal = (worldPal ??= palette())
          const o = lastCi * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range: Math.min(200, Math.max(95, 75 + Math.sqrt(area) * scale * 16)) })
      }
    } else if (op === 5 && w.length >= 9 && placedLamps.length) {
      const count = w[1]
      for (let i = 0, o = 2; i < count && o + 6 < w.length; i++, o += 7) {
        if (w[o + 6] !== 0) continue
        const x0 = w[o], x1 = w[o + 1], y0 = w[o + 2], y1 = w[o + 3], z0 = w[o + 4], z1 = w[o + 5]
        for (let j = placedLamps.length - 1; j >= 0; j--) {
          const l = placedLamps[j]
          if (l.x >= x0 && l.x < x1 && l.y >= y0 && l.y < y1 && l.z >= z0 && l.z < z1) placedLamps.splice(j, 1)
        }
      }
    }
  }

  const emitPlacedLamps = (sink: LocalLightSink): void => {
    if (!placedLamps.length) return
    const scale = 1.85 * (0.45 + 0.55 * Math.min(1, sink.dark * 1.4))
    for (let i = 0; i < placedLamps.length; i++) {
      const l = placedLamps[i]
      sink.addPoint(l.x, l.y, l.z, l.r * scale, l.g * scale, l.b * scale, l.range, l.range * 0.34, 1.05, 85, LIGHT_EXTRA)
    }
  }

  // Runs both day and night when the eye is within 140 m of the corridor (zero allocation, zero cost elsewhere in SF).
  const emitTunnelLights = (sink: LocalLightSink, v: View): void => {
    if (!BAY_ON) return
    const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
    const ed = (ex - BW_PX) * BW_UX + (ez - BW_PZ) * BW_UZ
    const ew = (ex - BW_PX) * BW_VX + (ez - BW_PZ) * BW_VZ
    if (ed < -1400 || ed > BW_LEN + 1400 || Math.abs(ew) > 1400) return
    const fx = v.forward[0], fy = v.forward[1], fz = v.forward[2]
    const inBore = ed >= 0 && ed <= BW_LEN && Math.abs(ew) <= 96 && ey <= bwFloorY(ed) + 64
    const dayBoost = Math.max(0, 1 - march.lights * 2)
    for (let d = 24; d <= 348; d += 60) addTunnelBay(sink, d, true, ed, ew, inBore, dayBoost, ex, ey, ez, fx, fy, fz)
    for (let d = 408; d <= 5448; d += 120) addTunnelBay(sink, d, false, ed, ew, inBore, dayBoost, ex, ey, ez, fx, fy, fz)
    for (let d = 5514; d <= 5814; d += 60) addTunnelBay(sink, d, true, ed, ew, inBore, dayBoost, ex, ey, ez, fx, fy, fz)
    for (let d = 900; d <= 5400; d += 900) {
      if (Math.abs(d - ed) > 700) continue
      const pierEdge = 9.5
      const py = bwFloorY(d) + 26.5
      for (let s = -1; s <= 1; s += 2) {
        const w = s * pierEdge
        const px = BW_PX + d * BW_UX + w * BW_VX
        const pz = BW_PZ + d * BW_UZ + w * BW_VZ
        sink.addPoint(px, py, pz, 0.14, 1.15, 0.36, 42, 16, 0.9, 75, LIGHT_EXTRA)
      }
    }
  }

  let portalLights: ((sink: LocalLightSink) => void) | null = null
  let workbenchLights: ((sink: LocalLightSink, phases: number) => void) | null = null
  /** The strobe mask every lens and light source draws instead of the clock's (`engine.setLampPhases`, #584); null follows the clock. */
  let lampPhaseOverride: number | null = null

  const updateLocalLights = (v: View, phases: number): void => {
    if (pose.y > spaceY || off.has('lights')) { march.localLights.clear(); return }
    const ancX = Math.floor(v.eye[0] / SIDE) * SIDE
    const ancY = Math.floor(v.eye[1] / SIDE) * SIDE
    const ancZ = Math.floor(v.eye[2] / SIDE) * SIDE
    const activeFeatures = getActiveFeatures()
    const lightQuality = activeFeatures.fastShade ? 'low' : activeFeatures.gi ? 'high' : 'medium'
    march.localLights.beginFrame(v, ancX, ancY, ancZ, lightQuality, march.lights, march.rain)
    const podiumActive = getPodiumActive()
    if (getInteriorSys()?.active) {
      // Indoors at y = 420 m: only interior room lights (ceiling lamps, pizza oven glow) and muzzle bounce affect the room.
      if (!podiumActive) features.lights(march.localLights)
      getCombat?.()?.emitLights(march.localLights)
      march.localLights.finishFrame()
      return
    }
    const ph = getPlayHooks()
    ph?.alive.lights(march.localLights)
    getStreetLife()?.lights(march.localLights)
    getFalling()?.emitLights(march.localLights)
    getSmoke()?.lights(march.localLights)
    getCombat?.()?.emitLights(march.localLights)
    portalLights?.(march.localLights)
    workbenchLights?.(march.localLights, phases)
    if (!podiumActive) features.lights(march.localLights)
    emitPlacedLamps(march.localLights)
    emitTunnelLights(march.localLights, v)
    // Localized flickering amber-orange firelight tightly centered in the burning wreck's front engine bay (#584):
    // scaled cleanly by daylight & tight 2.8m falloff so flames light the charred hood/engine without washing rear tires,
    // gutted cargo interiors, or window rims bright orange in noon sunlight!
    if (ph) {
      const tSec = (performance.now() - started) * 0.001
      const flicker = 0.84 + 0.16 * Math.sin(tSec * 19.3) * Math.cos(tSec * 11.7)
      const dayMul = 0.55 + 0.45 * march.lights
      const chunks = ph.alive.chunks()
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i]
        if (ch.cutKind !== 4) continue
        const p = ph.moving.get(ch.id)
        if (!p) continue
        const axis = (ch.hulkWheels?.motor.front ?? 0) & 3
        const fLocal = FRONT_AXES[axis]
        const q = p.rot
        const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
        const tx = 2 * (qy * fLocal[2] - qz * fLocal[1])
        const ty = 2 * (qz * fLocal[0] - qx * fLocal[2])
        const tz = 2 * (qx * fLocal[1] - qy * fLocal[0])
        const fwdX = fLocal[0] + qw * tx + (qy * tz - qz * ty)
        const fwdY = fLocal[1] + qw * ty + (qz * tx - qx * tz)
        const fwdZ = fLocal[2] + qw * tz + (qx * ty - qy * tx)
        const fx = p.pos[0] + fwdX * 15, fy = p.pos[1] + fwdY * 15 + 4.8, fz = p.pos[2] + fwdZ * 15
        const pwr = dayMul * flicker
        march.localLights.addPoint(fx, fy, fz, 6.5 * pwr, 2.2 * pwr, 0.35 * pwr, 28, 6.5, 0.85, 130, LIGHT_EXTRA)
      }
    }
    if (BAY_ON && FURNITURE_ON) furniture.lights(march.localLights, march.lights)
    if (BAY_ON && march.lights > 0.02) {
      const useClust = getClusterLightsEnabled() && march.localLights.clustered !== null && !off.has('clusterLights')
      const lampRadius = useClust
        ? (lightQuality === 'high' ? 3200 : lightQuality === 'medium' ? 2200 : 1200)
        : (lightQuality === 'high' ? 1450 : lightQuality === 'medium' ? 1050 : 650)
      // A lamp drawn as cells already shows up in the road's traced reflection.
      const known = FURNITURE_ON && furniture.known
      const lamps = known ? furniture.lamps(v.eye[0], v.eye[2], lampRadius) : streetLamps(v.eye[0], v.eye[2], lampRadius)
      const mesh = known && !!furnitureView() && !off.has('furniture') && !podiumActive
      march.localLights.addStreetLamps(lamps, undefined, nightWeight(march.day), mesh)
    }
    getPillars()?.syncLocalLights()
    march.localLights.finishFrame()
  }

  return {
    get lampPhaseOverride() { return lampPhaseOverride },
    placedLamps,
    inRoom,
    roomedBy,
    rainSheltered: () => sheltered,
    trackLampEdit,
    emitTunnelLights,
    updateLocalLights,
    setPortalLights: (fn) => { portalLights = fn },
    setWorkbenchLights: (fn) => { workbenchLights = fn },
    setLampPhases: (mask) => (lampPhaseOverride = mask === null ? null : mask & 15),
    resolveLampPhases: (seconds) => lampPhaseOverride ?? patrolPulseMask(seconds),
    clear: () => { placedLamps.length = 0 },
  }
}
