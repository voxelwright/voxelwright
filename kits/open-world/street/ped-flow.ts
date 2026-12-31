import type { Shock } from '../../../engine/page/residents.ts'
import { DEVICE } from '../../../engine/page/bay.ts'
import { UPKEEP_CELLS } from '../../../engine/page/nav-warm.ts'
import { wasmView } from '../../../engine/page/wasm.ts'
import type { ActiveThreat, StreetOptions } from './types.ts'
import type { StreetWorldGraph } from './world-graph.ts'

export const AWNING_DIRS: readonly (readonly [number, number])[] = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707],
]

/** Tiles read round a threat, each way; and how far from the eye a threat may be for it (cells: a phone keeps only the ground nearer than that). */
const FILL_TILES = 2, FILL_WITHIN = DEVICE === 'phone' ? 380 : 900
/** Spans and edges of the field worked out in a step (`nav_flow_step`): about 0.4 ms, some twenty steps for the field round a shot. */
export const FLOW_SLICE = 50_000

/** Shelter probes and the navigation flow field shared by fleeing pedestrians. */
export function createPedFlow(o: StreetOptions, graph: StreetWorldGraph, getCrashShocks: () => readonly Shock[]) {
  const awningCache = new Map<number, { x: number; z: number; y: number } | null>()
  let lastFlowSig = '', lastFlowRefresh = -99, flowSpansActive = 0, lastAwningShockLen = 0
  /**
   * What the ground round is still to be read for, a slice a step: read all at once it held the frame of a crash up for 13 ms, and a
   * tile at a time each of the next frames for up to 10 (#2590). `late`: some has been read since the field was laid.
   */
  let unread: ActiveThreat[] = [], late = false
  /** The field is to be laid anew (`due`), or is being laid, a slice a step (`laying`); until it is whole the one before serves. */
  let due = false, laying = false
  /** Whose step it is while both wait: a man who fires on and on has a field to lay every step, and the ground ahead of him would stay unread. */
  let readNext = false
  let lastDidNavWork = false
  const hasWasmFlow = (): boolean => !!(o.land.memory && o.land.nav_flow_clear && o.land.nav_flow_add_threat && o.land.nav_flow_anew && o.land.nav_flow_step && o.land.nav_flow_sample && o.land.nav_flow_vec_ptr)

  const hasAwningAt = (cx: number, cz: number, baseY: number): number | null => {
    const ix = Math.round(cx), iz = Math.round(cz), fy = graph.feetAt(ix, iz)
    if (Math.abs(fy - baseY) > 10) return null
    for (const [ox, oz] of [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3]] as const) {
      if (o.land.world_kind(ix + ox, fy + 4, iz + oz) !== 0 || o.land.world_kind(ix + ox, fy + 14, iz + oz) !== 0) return null
    }
    for (let oy = 20; oy <= 56; oy += 4) {
      if (o.land.world_kind(ix, fy + oy, iz) !== 0) return fy
    }
    return null
  }

  const findAwningNear = (bx: number, by: number, bz: number): { x: number; z: number; y: number } | null => {
    const gx = Math.floor(bx / 16), gz = Math.floor(bz / 16)
    const key = gx * 100003 + gz
    const cached = awningCache.get(key)
    if (cached !== undefined) return cached
    const here = !graph.inLane(bx, bz, 6) ? hasAwningAt(bx, bz, by) : null
    if (here !== null) {
      const hit = { x: bx, z: bz, y: here }
      awningCache.set(key, hit)
      return hit
    }
    let best: { x: number; z: number; y: number } | null = null
    for (let r = 8; r <= 72 && !best; r += 8) {
      for (let i = 0; i < AWNING_DIRS.length; i++) {
        const tx = Math.round(bx + AWNING_DIRS[i][0] * r), tz = Math.round(bz + AWNING_DIRS[i][1] * r)
        if (graph.inLane(tx, tz, 6)) continue
        const fy = hasAwningAt(tx, tz, by)
        if (fy !== null) { best = { x: tx, z: tz, y: fy }; break }
      }
    }
    if (awningCache.size > 256) awningCache.clear()
    awningCache.set(key, best)
    return best
  }

  const syncPanicFlow = (eye: readonly number[], t: number): ActiveThreat[] => {
    lastDidNavWork = false
    const active: ActiveThreat[] = []
    const crashShocks = getCrashShocks()
    for (let i = o.shocks.length - 1; i >= 0; i--) {
      const s = o.shocks[i]
      const gunshot = s.kind === 'gunshot'
      const maxAge = gunshot ? 18 : 28
      const age = t - s.t
      if (age < 0 || age > maxAge) continue
      if (Math.hypot(s.at[0] - eye[0], s.at[2] - eye[2]) > 900) continue
      const radius = gunshot ? Math.max(150, Math.min(340, s.radius * 7 + 120)) : Math.max(150, Math.min(300, s.radius * 3.8 + 110))
      active.push({ x: s.at[0], y: s.at[1], z: s.at[2], radius, age, maxAge, crash: false, gunshot })
      if (active.length >= 6) break
    }
    for (let i = crashShocks.length - 1; i >= 0 && active.length < 8; i--) {
      const s = crashShocks[i]
      const age = t - s.t
      if (age < 0 || age > 14) continue
      if (Math.hypot(s.at[0] - eye[0], s.at[2] - eye[2]) > 700) continue
      active.push({ x: s.at[0], y: s.at[1], z: s.at[2], radius: Math.max(120, s.radius * 3.2 + 80), age, maxAge: 14, crash: true, gunshot: false })
    }
    if (!active.length) {
      if (lastFlowSig) {
        lastFlowSig = ''
        flowSpansActive = 0
        unread = []; late = due = laying = false
        o.land.nav_flow_clear?.()
      }
      return active
    }
    const sig = active.map((a) => `${Math.round(a.x / 8)},${Math.round(a.z / 8)},${Math.round(a.radius / 8)}`).join('|')
    const wantRefresh = sig !== lastFlowSig || (t - lastFlowRefresh >= 1.0 && flowSpansActive === 0 && !laying)
    if (!hasWasmFlow()) return active
    if (wantRefresh) {
      lastFlowSig = sig
      lastFlowRefresh = t
      due = true
      unread = o.land.nav_fill ? active.filter((th) => Math.hypot(th.x - eye[0], th.z - eye[2]) <= FILL_WITHIN) : []
    }
    // (One of the two a step: the ground is read, or the field laid; by turns while both wait.)
    readNext = !readNext || !(laying || due)
    while (unread.length && readNext) {
      if (o.land.nav_fill!(unread[0].x, unread[0].z, FILL_TILES, UPKEEP_CELLS)) { late = true; lastDidNavWork = true; return active }
      unread.shift()
    }
    // (The ways out are laid over what is read by now, and once more when the rest of it is.)
    if (late && !unread.length) { late = false; due = true }
    if (due && !laying) {
      due = false
      laying = true
      o.land.nav_flow_anew!()
      for (const th of active) o.land.nav_flow_add_threat!(th.x, th.y, th.z, th.radius)
    }
    if (laying) {
      lastDidNavWork = true
      const spans = o.land.nav_flow_step!(FLOW_SLICE)
      if (spans >= 0) { laying = false; flowSpansActive = spans }
    }
    return active
  }

  const sampleFlow = (x: number, y: number, z: number, th: ActiveThreat): [number, number] => {
    if (flowSpansActive > 0 && hasWasmFlow()) {
      const ok = o.land.nav_flow_sample!(x, y, z)
      if (ok) {
        const v = wasmView(Float32Array, o.land.memory!, o.land.nav_flow_vec_ptr!(), 2)
        const vx = v[0], vz = v[1]
        if (vx * vx + vz * vz > 0.04) return [vx, vz]
      }
    }
    const dx = x - th.x, dz = z - th.z, d = Math.hypot(dx, dz) || 1
    return [dx / d, dz / d]
  }

  function updateAwnings() {
    let blastShockCount = 0
    for (let i = 0; i < o.shocks.length; i++) if (o.shocks[i].kind !== 'gunshot') blastShockCount++
    if (blastShockCount !== lastAwningShockLen) {
      awningCache.clear()
      lastAwningShockLen = blastShockCount
    }
  }

  function reset() {
    awningCache.clear()
    lastFlowSig = ''; lastFlowRefresh = -99; flowSpansActive = 0; unread = []; late = due = laying = false
    lastAwningShockLen = o.shocks.filter((s) => s.kind !== 'gunshot').length
  }

  return {
    updateAwnings, hasAwningAt, findAwningNear, syncPanicFlow, sampleFlow, reset,
    clearAwnings: () => awningCache.clear(),
    get flowSpansActive() { return flowSpansActive },
    get didNavWork() { return lastDidNavWork },
  }
}

export type PedFlow = ReturnType<typeof createPedFlow>
