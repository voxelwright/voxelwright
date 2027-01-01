// Frustum culling, readiness queries, lateness audit, whole-box growth, and column replanning for `World` (#840, #1613, #1883).
import { corridorWeight, type StreamHint } from './road-stream.ts'
import { SLOT, type Level } from './world-slots.ts'
import {
  WORLD_SIDE,
  askAway,
  columnAskRank,
  columnKey,
  type ColumnAsk,
  type WorldStats,
} from './world-types.ts'

const { MISSING, QUEUED, FLYING, READY, STALE } = SLOT

export interface WorldFrustumHost {
  readonly levels: readonly Level[]
  readonly stats: WorldStats
  readonly hasFrustum: boolean
  readonly frustumOnly: boolean
  readonly fEyeX: number
  readonly fEyeY: number
  readonly fEyeZ: number
  readonly fFwdX: number
  readonly fFwdZ: number
  readonly fPlanes: Float64Array
  readonly lastEye: [number, number, number] | null
  readonly road: Map<number, number>
  readonly express: boolean
  readonly leadX: number
  readonly leadZ: number
  readonly fineScale: number
  readonly farFrom: number
  readonly turnBurstActive: boolean
  readonly compactL0Enabled: boolean
  readonly streamHint: StreamHint | null
  readonly holdOff: Map<number, number>
  readonly asks: ColumnAsk[]
  readonly lateSeen: Set<number>
  lastAuditEye: [number, number, number] | null
  teleportGraceUntil: number
  l0AuditSettled: boolean
  plan: boolean
  isNearL0Ring(levelIndex: number, sx: number, sz: number): boolean
  protectedColumn(level: number, sx: number, sz: number): boolean
  inFarGuard(level: number, x0: number, z0: number, x1: number, z1: number): boolean
  inBoxXZ(level: Level, sx: number, sz: number, margin?: number): boolean
  noteTeleport(graceMs?: number): void
}

/** Whether column `(sx, sz)` in `level` lies inside the active camera frustum (always keeps the 3×3 ring round the eye). */
export function columnInFrustumOp(host: WorldFrustumHost, level: Level, sx: number, sz: number): boolean {
  if (!host.hasFrustum) return true
  const size = WORLD_SIDE << level.index
  const esx = Math.floor(host.fEyeX / size), esz = Math.floor(host.fEyeZ / size)
  if (Math.abs(sx - esx) <= 1 && Math.abs(sz - esz) <= 1) return true
  const l0 = sx * size - host.fEyeX, h0 = l0 + size
  const l1 = level.origin[1] * size - host.fEyeY, h1 = l1 + level.grid[1] * size
  const l2 = sz * size - host.fEyeZ, h2 = l2 + size
  const p = host.fPlanes
  for (let k = 0; k < 9; k += 3) {
    const nx = p[k], ny = p[k + 1], nz = p[k + 2]
    if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
  }
  return true
}

/** Whether column `(sx, sz)` of `level` is in view from `eye` now (#1737). */
export function columnInViewFromOp(
  host: WorldFrustumHost,
  level: Level,
  sx: number,
  sz: number,
  eye: readonly [number, number, number],
): boolean {
  if (!host.hasFrustum) return false
  const size = WORLD_SIDE << level.index
  if (Math.abs(sx - Math.floor(eye[0] / size)) <= 1 && Math.abs(sz - Math.floor(eye[2] / size)) <= 1) return true
  const l0 = sx * size - eye[0], h0 = l0 + size
  const l1 = level.origin[1] * size - eye[1], h1 = l1 + level.grid[1] * size
  const l2 = sz * size - eye[2], h2 = l2 + size
  const p = host.fPlanes
  for (let k = 0; k < 9; k += 3) {
    const nx = p[k], ny = p[k + 1], nz = p[k + 2]
    if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
  }
  return true
}

/** Axis-aligned sub-box `[bx0, bx1, bz0, bz1]` inside `level`'s inner half-box bounding all in-frustum columns (#840). */
export function frustumHalfBoxOp(host: WorldFrustumHost, level: Level): [number, number, number, number] {
  const g = level.grid, o = level.origin
  const hx0 = o[0] + (g[0] >> 2), hx1 = hx0 + (g[0] >> 1)
  const hz0 = o[2] + (g[2] >> 2), hz1 = hz0 + (g[2] >> 1)
  if (!host.hasFrustum) return [hx0, hx1, hz0, hz1]
  let bx0 = hx1, bx1 = hx0, bz0 = hz1, bz1 = hz0
  for (let sz = hz0; sz < hz1; sz++) {
    for (let sx = hx0; sx < hx1; sx++) {
      if (!columnInFrustumOp(host, level, sx, sz)) continue
      if (sx < bx0) bx0 = sx
      if (sx + 1 > bx1) bx1 = sx + 1
      if (sz < bz0) bz0 = sz
      if (sz + 1 > bz1) bz1 = sz + 1
    }
  }
  return bx0 < bx1 && bz0 < bz1 ? [bx0, bx1, bz0, bz1] : [hx0, hx1, hz0, hz1]
}

/** Readiness of the inner half-box across `levels`, scoped to the opening camera frustum's forward AABB when active (#840). */
export function frustumProgressOp(
  host: WorldFrustumHost,
  levels: readonly Level[],
): { ready: number; total: number; share: number; done: boolean } {
  let ready = 0, total = 0
  for (let li = 0; li < levels.length; li++) {
    const l = levels[li], g = l.grid, o = l.origin
    if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) return { ready: 0, total: 1, share: 0, done: false }
    const [x0, x1, z0, z1] = frustumHalfBoxOp(host, l)
    const y0 = o[1] + (g[1] >> 2), y1 = y0 + (g[1] >> 1)
    for (let sz = z0; sz < z1; sz++) {
      for (let sx = x0; sx < x1; sx++) {
        total++
        let colReady = true
        for (let sy = y0; sy < y1; sy++) {
          if (l.state[l.slot(sx, sy, sz)] < READY) { colReady = false; break }
        }
        if (colReady) ready++
      }
    }
  }
  return { ready, total, share: total > 0 ? ready / total : 0, done: total > 0 && ready === total }
}

/** Readiness of all L0/L1/L2 (and optional L3 `< farFrom`) sectors within `radiusCells` of `center`, plus optional corridor (#1611). */
export function spawnRadiusProgressOp(
  host: Pick<WorldFrustumHost, 'levels' | 'farFrom'>,
  center: readonly [number, number, number],
  radiusCells: number,
  levels?: readonly Level[],
  corridor?: { readonly to: readonly [number, number]; readonly halfWidthCells: number } | null,
): { readonly ready: number; readonly total: number; readonly share: number; readonly done: boolean } {
  const targetLevels = levels ?? host.levels.filter((l) => l.index <= 2 || (l.index === 3 && l.index < host.farFrom))
  if (targetLevels.length === 0) return { ready: 0, total: 0, share: 1, done: true }
  const cx0 = center[0], cz0 = center[2]
  const segDx = corridor ? corridor.to[0] - cx0 : 0
  const segDz = corridor ? corridor.to[1] - cz0 : 0
  const segLenSq = segDx * segDx + segDz * segDz
  let ready = 0, total = 0
  for (let li = 0; li < targetLevels.length; li++) {
    const l = targetLevels[li], g = l.grid, o = l.origin
    if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) {
      return { ready: 0, total: 1, share: 0, done: false }
    }
    const size = WORLD_SIDE << l.index
    const halfDiag = size * 0.75
    const maxDistSq = (radiusCells + halfDiag) * (radiusCells + halfDiag)
    const corrHalfSq = corridor ? (corridor.halfWidthCells + halfDiag) * (corridor.halfWidthCells + halfDiag) : 0
    const y0 = o[1], y1 = o[1] + g[1]
    for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
      const colZ = (sz + 0.5) * size
      for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
        const colX = (sx + 0.5) * size
        const dx = colX - cx0, dz = colZ - cz0
        let inside = dx * dx + dz * dz <= maxDistSq
        if (!inside && corridor && segLenSq > 1e-3) {
          const t = Math.max(0, Math.min(1, (dx * segDx + dz * segDz) / segLenSq))
          const px = dx - segDx * t, pz = dz - segDz * t
          inside = px * px + pz * pz <= corrHalfSq
        }
        if (!inside) continue
        total++
        let colReady = true
        for (let sy = y0; sy < y1; sy++) {
          if (l.state[l.slot(sx, sy, sz)] !== READY) { colReady = false; break }
        }
        if (colReady) ready++
      }
    }
  }
  return { ready, total, share: total > 0 ? ready / total : 1, done: total > 0 && ready === total }
}

/** Audits near-frustum L0 columns ahead of the eye after `seen.near` and outside teleport grace (#1613). */
export function auditFrustumLatenessOp(
  host: WorldFrustumHost,
  eye: readonly [number, number, number],
  maxDistCells = 200,
): number {
  const level = host.levels[0]
  if (!level || !Number.isFinite(level.origin[0]) || !host.hasFrustum) return 0
  const now = performance.now()
  if (host.lastAuditEye) {
    const jump = Math.hypot(eye[0] - host.lastAuditEye[0], eye[1] - host.lastAuditEye[1], eye[2] - host.lastAuditEye[2])
    if (jump > 100) {
      host.noteTeleport(3500)
      host.lastAuditEye = [eye[0], eye[1], eye[2]]
      return 0
    }
  }
  host.lastAuditEye = [eye[0], eye[1], eye[2]]
  if (now < host.teleportGraceUntil) return 0
  const g = level.grid, o = level.origin, size = WORLD_SIDE << level.index
  const eyeSy = Math.floor(eye[1] / size)
  const syLo = Math.max(o[1], eyeSy - 1)
  const syHi = Math.min(o[1] + g[1] - 1, eyeSy)
  if (!host.l0AuditSettled) {
    for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
      for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
        const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
        if (Math.hypot(cx - eye[0], cz - eye[2]) > maxDistCells || !columnInViewFromOp(host, level, sx, sz, eye)) continue
        for (let sy = syLo; sy <= syHi; sy++) {
          const st = level.state[level.slot(sx, sy, sz)]
          if (st === MISSING || st === QUEUED || st === FLYING) return 0
        }
      }
    }
    host.l0AuditSettled = true
    return 0
  }
  let newlyLate = 0
  for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
    for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
      const key = columnKey(0, sx, sz)
      const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
      const dx = cx - eye[0], dz = cz - eye[2]
      const dist = Math.hypot(dx, dz)
      if (dist > maxDistCells || !columnInViewFromOp(host, level, sx, sz, eye)) {
        host.lateSeen.delete(key)
        continue
      }
      let missing = false
      for (let sy = syLo; sy <= syHi; sy++) {
        const st = level.state[level.slot(sx, sy, sz)]
        if (st === MISSING || st === QUEUED || st === FLYING) { missing = true; break }
      }
      if (missing) {
        if (!host.lateSeen.has(key)) {
          host.lateSeen.add(key)
          host.stats.lateSectorInFrustum++
          newlyLate++
        }
      } else {
        host.lateSeen.delete(key)
      }
    }
  }
  if (host.lateSeen.size > 128) {
    for (const key of host.lateSeen) {
      const sx = ((Math.floor(key / 65536) & 0xffff) << 16) >> 16
      const sz = ((key & 0xffff) << 16) >> 16
      if (!host.inBoxXZ(level, sx, sz)) host.lateSeen.delete(key)
    }
  }
  return newlyLate
}

/** Returns true if there is more work to plan as the dispatch queue drains. */
export function replanOp(host: WorldFrustumHost, eye: readonly [number, number, number]): boolean {
  host.plan = false
  host.asks.length = 0
  const now = performance.now()
  host.road.clear()
  const express = host.express
  const driving = host.compactL0Enabled && host.streamHint && host.hasFrustum
  for (const level of host.levels) {
    const g = level.grid, o = level.origin, size = WORLD_SIDE << level.index
    const changed = level.unqueueAll()
    if (host.frustumOnly && level.index >= host.farFrom) {
      if (changed) level.statsDirty = true
      continue
    }
    const reach = (Math.min(g[0], g[2]) / 2 - 0.5) * size, lead = Math.hypot(host.leadX, host.leadZ), held = lead > reach ? reach / lead : 1
    const lx = eye[0] + host.leadX * held, lz = eye[2] + host.leadZ * held
    // At street speed fill around the eye. As the lead passes the 100 m
    // skirt, favour the road ahead up to the full 150 m phone lookahead.
    const skirtBias = Math.max(0.25, Math.min(1, (lead - 1000) / 500))
    const movingFast = lead > 0
    const hx = movingFast ? host.leadX / lead : 0, hz = movingFast ? host.leadZ / lead : 0
    const [sx0, sx1, sz0, sz1] = host.frustumOnly ? frustumHalfBoxOp(host, level) : [o[0], o[0] + g[0], o[2], o[2] + g[2]]
    for (let sz = sz0; sz < sz1; sz++) for (let sx = sx0; sx < sx1; sx++) {
      const inF = !host.hasFrustum || (level.index === 0 ? columnInViewFromOp(host, level, sx, sz, eye) : columnInFrustumOp(host, level, sx, sz))
      const nearL0Ring = level.index === 0 && host.isNearL0Ring(0, sx, sz)
      if (host.turnBurstActive && host.hasFrustum && !inF && !nearL0Ring && !host.protectedColumn(level.index, sx, sz)) continue
      // Include flying columns so the same priority reaches answer drain
      // and the worker, even when a held seed outlives the original plan.
      let roadRank = 0
      if (express && !level.index && inF) {
        const dx = (sx + 0.5) * size - eye[0], dz = (sz + 0.5) * size - eye[2]
        const along = dx * hx + dz * hz, across = Math.abs(dx * hz - dz * hx)
        const distance = Math.hypot(dx, dz)
        const path = along >= -size * 0.71 && across <= 125
        if (path || distance <= 320 || (along > 0 && across <= 232)) {
          // Protect the visible 20 m audit radius plus 200 ms at 60 m/s.
          // Beyond it, fill the path first, then its flanks including a
          // half-sector margin. All precede stale peripheral work (-1).
          roadRank = (distance <= 320 ? -5 : path ? -4 : -3) + distance / (distance + reach)
          host.road.set(columnKey(0, sx, sz), roadRank)
        }
      }
      if (host.holdOff.size) {
        const due = host.holdOff.get(columnKey(level.index, sx, sz))
        if (due !== undefined && due > now) continue
      }
      let y0 = Infinity, y1 = -Infinity, stale = false
      for (let sy = o[1]; sy < o[1] + g[1]; sy++) {
        const state = level.state[level.slot(sx, sy, sz)]
        if (state !== MISSING && state !== STALE) continue
        y0 = Math.min(y0, sy)
        y1 = Math.max(y1, sy)
        stale ||= state === STALE
      }
      if (y0 > y1) continue
      const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
      const far = askAway(cx, cz, eye[0], eye[2], lx, lz, size)
      const dx = cx - eye[0], dz = cz - eye[2], dist = Math.hypot(dx, dz)
      const inDriveCone = movingFast && (dist <= size * 1.5 || dx * hx + dz * hz >= dist * 0.5)
      const forwardNear200m = level.index <= 2 && inF && dist <= 2000 && (!movingFast || inDriveCone)
      const hint = host.streamHint
      const alongMove = movingFast ? dx * hx + dz * hz : (host.hasFrustum ? dx * host.fFwdX + dz * host.fFwdZ : 0)
      const crossMove = movingFast ? Math.abs(dx * hz - dz * hx) : (host.hasFrustum ? Math.abs(dx * host.fFwdZ - dz * host.fFwdX) : 0)
      const inCone30 = !!hint && level.index === 0 && (movingFast || host.hasFrustum) && alongMove >= -size * 0.5 && crossMove <= Math.max(size * 1.15, alongMove * 0.36)
      const corridor = hint && !level.index ? corridorWeight(hint, cx / 10, cz / 10, 14) : 0
      const skirt = !!hint && level.index >= 1 && level.index <= 2 && dist <= 1120 + size * 0.71
      const viewBand = !!hint && level.index === 0 && !nearL0Ring && !inCone30 && !corridor && dist <= 280 && host.hasFrustum && inF
      const l0SideFill = !!hint && level.index === 0 && !corridor && !inCone30 && !nearL0Ring && !viewBand
      const interior = !!hint && level.index >= 1 && level.index <= 2 && !skirt
      // On the two phone makers, protect the 20 m audit circle plus 4 m of travel and the
      // strip it sweeps to the velocity lead (clipped to the L0 box). Use distance from
      // the eye here: a column at the lead point can otherwise score zero ahead of it.
      const urgent = driving && level.index === 0 && inF && (dist <= 240 ||
        (alongMove > 0 && alongMove <= Math.min(lead, reach) && crossMove <= 200))
      let rank: number
      if (roadRank) rank = roadRank
      else if (stale) rank = -1
      else if (urgent) rank = 0.05 * dist / size
      // The L1 and L2 skirts share a physical deadline. Ranking in sectors from the
      // far lead can leave a hole beside the car while a distant L2 column bakes.
      else if (driving && skirt) rank = 1.8 + (dist - skirtBias * alongMove) / 1400
      else if (viewBand) rank = 2.2 + 0.1 * far
      else if (l0SideFill) rank = (host.compactL0Enabled ? 5.5 : 4.4) + far * 0.15 + (inF ? 0 : 0.6)
      else {
        const f = host.fineScale
        const inFarGuard = level.index >= host.farFrom && host.inFarGuard(
          level.index,
          Math.floor((sx * size) / f),
          Math.floor((sz * size) / f),
          Math.ceil(((sx + 1) * size) / f),
          Math.ceil(((sz + 1) * size) / f),
        )
        rank = columnAskRank({ corridor, skirt, interior, inCone30, far, levelIndex: level.index, inFrustum: inF, inDriveCone, movingFast, farFrom: host.farFrom, stale, forwardNear200m, nearL0Ring, inFarGuard })
        if (driving && level.index === 0) rank += 0.5
      }
      host.asks.push({ level: level.index, sx, sz, y0, y1, rank })
    }
    if (changed) level.statsDirty = true
  }
  const asks = host.asks
  asks.sort((a, b) => b.rank - a.rank)
  // Keep eight full batches for twelve desktop makers or sixteen on a phone,
  // plus any outstanding edits. Leave the rest MISSING so a turn can replace
  // them without queuing and unqueuing thousands of rear and coarse slots.
  let drop = express ? asks.length - 192 : driving && (host.leadX || host.leadZ) ? asks.length - 64 : 0
  while (drop > 0 && asks[drop - 1].rank < 0) drop--
  if (drop > 0) asks.splice(0, drop)
  for (const ask of asks) {
    const level = host.levels[ask.level]
    for (let sy = ask.y0; sy <= ask.y1; sy++) {
      if (level.queue(level.slot(ask.sx, sy, ask.sz))) level.statsDirty = true
    }
  }
  return drop > 0
}

/** How far ahead of the eye (as of the last `update`) box `level` is whole across the road, cells. */
export function wholeAheadOp(
  levels: readonly Level[],
  eye: readonly [number, number, number] | null,
  level: number,
  hx: number,
  hz: number,
  side = 80,
): number {
  const L = levels[level]
  if (!L || !eye) return 0
  const size = WORLD_SIDE << level, sy = Math.floor(eye[1] / size), step = size / 4
  let least = Infinity
  for (let k = -1; k <= 1; k++) {
    const x = eye[0] - hz * side * k, z = eye[2] + hx * side * k
    let d = 0
    for (; d < least; d += step) {
      const sx = Math.floor((x + hx * d) / size), sz = Math.floor((z + hz * d) / size)
      if (!L.holds(sx, sy, sz) || L.state[L.slot(sx, sy, sz)] < READY) break
    }
    if (d < least) least = d
  }
  return least
}

/** The biggest box round the eye's sector in which every sector is made. */
export function growLevelOp(level: Level, lastEye: readonly [number, number, number] | null): void {
  const g = level.grid, o = level.origin
  if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) {
    level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
    level.topOrigin = null
    return
  }
  level.topOrigin = [o[0], o[1], o[2]]
  // O(1) fast path when every slot in this level is already `>= READY` (`!statsDirty && wanted === 0`).
  if (!level.statsDirty && level.wanted === 0) {
    level.whole = { low: [o[0], o[1], o[2]], high: [o[0] + g[0], o[1] + g[1], o[2] + g[2]] }
    return
  }
  const size = WORLD_SIDE << level.index
  let lx = lastEye ? Math.max(o[0], Math.min(o[0] + g[0] - 1, Math.floor(lastEye[0] / size))) : o[0] + (g[0] >> 1)
  let ly = lastEye ? Math.max(o[1], Math.min(o[1] + g[1] - 1, Math.floor(lastEye[1] / size))) : o[1] + (g[1] >> 1)
  let lz = lastEye ? Math.max(o[2], Math.min(o[2] + g[2] - 1, Math.floor(lastEye[2] / size))) : o[2] + (g[2] >> 1)
  if (level.state[level.slot(lx, ly, lz)] < READY) {
    level.whole = { low: [lx, ly, lz], high: [lx, ly, lz] }
    return
  }
  let hx = lx + 1, hy = ly + 1, hz = lz + 1
  const ox = o[0], oy = o[1], oz = o[2]
  const oxEnd = ox + g[0], oyEnd = oy + g[1], ozEnd = oz + g[2]
  for (let grew = true; grew;) {
    grew = false
    if (lx > ox && level.allReady(lx - 1, lx, ly, hy, lz, hz)) { lx--; grew = true }
    if (hx < oxEnd && level.allReady(hx, hx + 1, ly, hy, lz, hz)) { hx++; grew = true }
    if (ly > oy && level.allReady(lx, hx, ly - 1, ly, lz, hz)) { ly--; grew = true }
    if (hy < oyEnd && level.allReady(lx, hx, hy, hy + 1, lz, hz)) { hy++; grew = true }
    if (lz > oz && level.allReady(lx, hx, ly, hy, lz - 1, lz)) { lz--; grew = true }
    if (hz < ozEnd && level.allReady(lx, hx, ly, hy, hz, hz + 1)) { hz++; grew = true }
  }
  level.whole = { low: [lx, ly, lz], high: [hx, hy, hz] }
}
