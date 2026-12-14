// Pedestrian glitch detection & `engine.folk.from` passive observer probe (#1686).
// Owns ref-counted wrapping of `engine.folk.from[i]` entries and restores exact original functions on last detach.
import type { PedestrianSnap, RecorderDeps, Severity } from '../recorder.ts'
import { MAT_LEAVES, MAT_WATER, r1, r2, type PushAnomalyFn, type RecorderProbe } from './shared.ts'

export interface PedTrackEntry {
  x: number
  y: number
  z: number
  t: number
  stuckS: number
}

export interface PedGlitchFinding {
  subtype: 'nan' | 'sunk' | 'teleport' | 'stuck' | 'overlap'
  severity: Severity
  summary: string
  at: [number, number, number]
  detail: Record<string, unknown>
  cooldownKey: string
}

/** Pure pedestrian anomaly detector: NaN, subsurface-sunk, teleporting, stuck, or persistently overlapping pedestrians. */
export function detectPedestrianGlitches(
  peds: readonly PedestrianSnap[],
  prevMap: Map<number, PedTrackEntry>,
  overlapMap: Map<string, number>,
  nowMs: number,
  groundAt: (x: number, z: number) => number,
  topAt: (x: number, z: number) => number,
  center?: readonly [number, number, number],
  maxRadius = 600,
  excludeSeed?: number,
): PedGlitchFinding[] {
  const findings: PedGlitchFinding[] = []
  const seenSeeds = new Set<number>()
  const activePairs = new Set<string>()
  const nearby: PedestrianSnap[] = []

  for (let i = 0; i < peds.length && nearby.length < 120; i++) {
    const p = peds[i]
    if (!p || !Array.isArray(p.at) || p.at.length < 3) continue
    if (excludeSeed !== undefined && p.seed === excludeSeed) continue
    if (p.inCar) continue
    const [x, y, z] = p.at
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      findings.push({
        subtype: 'nan',
        severity: 'high',
        summary: `Pedestrian #${p.seed} has non-finite coordinates`,
        at: [0, 0, 0],
        detail: { subtype: 'nan', seed: p.seed, name: p.name ?? null, at: [x, y, z] },
        cooldownKey: `ped_glitch:nan:${p.seed}`,
      })
      continue
    }
    if (center && Math.hypot(x - center[0], z - center[2]) > maxRadius) continue
    if (seenSeeds.has(p.seed)) continue
    seenSeeds.add(p.seed)
    nearby.push(p)

    const gx = Math.round(x), gz = Math.round(z)
    const ground = groundAt(gx, gz)
    const topMat = topAt(gx, gz) & 15
    if (y < -200 || (Number.isFinite(ground) && ground > -25 && topMat !== MAT_WATER && topMat !== MAT_LEAVES && y < ground - 6)) {
      findings.push({
        subtype: 'sunk',
        severity: 'medium',
        summary: `Pedestrian #${p.seed} sunk ${((ground - y) / 10).toFixed(1)} m below ground`,
        at: [x, y, z],
        detail: { subtype: 'sunk', seed: p.seed, name: p.name ?? null, y: r1(y), ground: r1(ground), deltaCells: r1(y - ground) },
        cooldownKey: `ped_glitch:sunk:${p.seed}`,
      })
    }

    const prev = prevMap.get(p.seed)
    if (prev) {
      const dtS = (nowMs - prev.t) / 1000
      if (dtS >= 0.2 && dtS <= 3.0) {
        const horiz = Math.hypot(x - prev.x, z - prev.z)
        const speedCells = horiz / dtS
        if (speedCells > 140) {
          findings.push({
            subtype: 'teleport',
            severity: 'medium',
            summary: `Pedestrian #${p.seed} teleported ${(horiz / 10).toFixed(1)} m in ${dtS.toFixed(2)} s`,
            at: [x, y, z],
            detail: { subtype: 'teleport', seed: p.seed, name: p.name ?? null, jumpCells: r1(horiz), dtS: r2(dtS), from: [r1(prev.x), r1(prev.y), r1(prev.z)], to: [r1(x), r1(y), r1(z)] },
            cooldownKey: `ped_glitch:teleport:${p.seed}`,
          })
          prev.stuckS = 0
        } else if ((p.walking ?? 0) > 0.5 && !(p.down && p.down > 0.3)) {
          if (horiz < 0.5) {
            prev.stuckS += dtS
            if (prev.stuckS >= 4.0) {
              findings.push({
                subtype: 'stuck',
                severity: 'low',
                summary: `Pedestrian #${p.seed} walking in place for ${prev.stuckS.toFixed(1)} s`,
                at: [x, y, z],
                detail: { subtype: 'stuck', seed: p.seed, name: p.name ?? null, seconds: r1(prev.stuckS), movedCells: r2(horiz), walking: r2(p.walking ?? 0), pace: r1(p.pace ?? 0) },
                cooldownKey: `ped_glitch:stuck:${p.seed}`,
              })
              prev.stuckS = 0
            }
          } else {
            prev.stuckS = 0
          }
        } else {
          prev.stuckS = 0
        }
      } else {
        prev.stuckS = 0
      }
      prev.x = x; prev.y = y; prev.z = z; prev.t = nowMs
    } else {
      prevMap.set(p.seed, { x, y, z, t: nowMs, stuckS: 0 })
    }
  }

  if (prevMap.size > 240) {
    for (const [seed, entry] of prevMap) {
      if (nowMs - entry.t > 10_000) prevMap.delete(seed)
    }
  }

  for (let i = 0; i < nearby.length; i++) {
    const a = nearby[i]
    for (let j = i + 1; j < nearby.length; j++) {
      const b = nearby[j]
      const dx = a.at[0] - b.at[0], dz = a.at[2] - b.at[2], dy = Math.abs(a.at[1] - b.at[1])
      if (dy > 12 || Math.abs(dx) > 3 || Math.abs(dz) > 3) continue
      const d = Math.hypot(dx, dz)
      if (d < 2.2) {
        const pairKey = a.seed < b.seed ? `${a.seed}:${b.seed}` : `${b.seed}:${a.seed}`
        activePairs.add(pairKey)
        const streak = (overlapMap.get(pairKey) ?? 0) + 1
        overlapMap.set(pairKey, streak)
        if (streak >= 2) {
          const mid: [number, number, number] = [(a.at[0] + b.at[0]) * 0.5, (a.at[1] + b.at[1]) * 0.5, (a.at[2] + b.at[2]) * 0.5]
          findings.push({
            subtype: 'overlap',
            severity: 'medium',
            summary: `Pedestrians #${a.seed} & #${b.seed} overlapping (${(d / 10).toFixed(2)} m apart)`,
            at: mid,
            detail: { subtype: 'overlap', aSeed: a.seed, bSeed: b.seed, distCells: r2(d), streak },
            cooldownKey: `ped_glitch:overlap:${pairKey}`,
          })
        }
      }
    }
  }
  for (const k of overlapMap.keys()) if (!activePairs.has(k)) overlapMap.delete(k)

  return findings
}

type FolkFn = (viewArg: unknown, secArg: unknown) => readonly PedestrianSnap[]
type FolkListener = (res: readonly PedestrianSnap[] | null) => void

interface FolkWrapRecord {
  readonly from: FolkFn[]
  readonly orig: FolkFn
  readonly wrapper: FolkFn
  readonly listeners: Set<FolkListener>
}

const folkWrappers = new WeakMap<FolkFn, FolkWrapRecord>()

export interface PedestrianProbeOptions {
  perf: RecorderDeps['perf']
  pedestrians?: RecorderDeps['pedestrians']
  groundAt: RecorderDeps['groundAt']
  topAt: RecorderDeps['topAt']
  me: RecorderDeps['me']
  playerCell: () => [number, number, number]
  getHiddenUntil: () => number
  pushAnomaly: PushAnomalyFn
  /** Optional `folk.from` accessor for unit tests (defaults to `globalThis.engine?.folk?.from`). */
  getFolkFrom?: () => FolkFn[] | undefined
}

export interface PedestrianProbe extends RecorderProbe {
  check(now: number): void
  resetTracking(clearBatches?: boolean): void
  clear(): void
}

export function createPedestrianProbe(opts: PedestrianProbeOptions): PedestrianProbe {
  let attached = false
  const pedTrack = new Map<number, PedTrackEntry>()
  const pedOverlapStreak = new Map<string, number>()
  let lastPedCheckCenter: [number, number, number] | null = null
  const latestFolk: (readonly PedestrianSnap[] | null)[] = []
  const subscriptions = new Map<FolkFn, { record: FolkWrapRecord; listener: FolkListener }>()

  const getFrom = (): FolkFn[] | undefined => {
    if (opts.getFolkFrom) return opts.getFolkFrom()
    const folk = (globalThis as unknown as { engine?: { folk?: { from?: FolkFn[] } } }).engine?.folk
    return Array.isArray(folk?.from) ? folk.from : undefined
  }

  const syncFolkObservers = () => {
    if (!attached) return
    const from = getFrom()
    if (!Array.isArray(from)) return
    for (let i = 0; i < from.length; i++) {
      const fn = from[i]
      if (typeof fn !== 'function') continue
      let record = folkWrappers.get(fn)
      if (!record) {
        const listeners = new Set<FolkListener>()
        const wrapper: FolkFn = (viewArg: unknown, secArg: unknown) => {
          const res = fn(viewArg, secArg)
          const batch = Array.isArray(res) ? res : null
          for (const listener of listeners) {
            try { listener(batch) } catch { /* passive observer */ }
          }
          return res
        }
        record = { from, orig: fn, wrapper, listeners }
        folkWrappers.set(wrapper, record)
        from[i] = wrapper
      }
      if (!subscriptions.has(record.wrapper)) {
        const slot = i
        const listener: FolkListener = (batch) => {
          latestFolk[slot] = batch
        }
        record.listeners.add(listener)
        subscriptions.set(record.wrapper, { record, listener })
      }
    }
    if (latestFolk.length > from.length) latestFolk.length = from.length
  }

  const detachFolkObservers = () => {
    for (const [wrapper, { record, listener }] of subscriptions) {
      record.listeners.delete(listener)
      if (record.listeners.size === 0) {
        folkWrappers.delete(wrapper)
        const idx = record.from.indexOf(wrapper)
        if (idx >= 0) record.from[idx] = record.orig
      }
    }
    subscriptions.clear()
    latestFolk.length = 0
  }

  const resetTracking = (clearBatches = false) => {
    pedTrack.clear()
    pedOverlapStreak.clear()
    lastPedCheckCenter = null
    if (clearBatches) latestFolk.fill(null)
  }

  return {
    name: 'pedestrian',
    get attached() { return attached },

    attach() {
      if (attached) return
      attached = true
      if (!opts.pedestrians) syncFolkObservers()
    },

    dispose() {
      if (!attached && subscriptions.size === 0) return
      attached = false
      detachFolkObservers()
      resetTracking(false)
    },

    resetTracking,

    check(now) {
      const p = opts.perf()
      if (p.paused || p.resting || p.mapOpen || p.firstStill) return
      if (now <= opts.getHiddenUntil()) {
        resetTracking(true)
        return
      }
      const gEng = (globalThis as { engine?: { rewind?: { state?: string }; interiors?: { active?: boolean } } }).engine
      if (gEng?.rewind?.state === 'frozen' || gEng?.interiors?.active) {
        resetTracking(false)
        return
      }
      let peds: PedestrianSnap[] = []
      if (opts.pedestrians) {
        peds = [...opts.pedestrians()]
      } else {
        syncFolkObservers()
        for (const batch of latestFolk) {
          if (!batch || !batch.length) continue
          for (let i = 0; i < batch.length; i++) peds.push(batch[i])
        }
      }
      if (!peds.length) return
      const center = opts.playerCell()
      if (lastPedCheckCenter && Math.hypot(center[0] - lastPedCheckCenter[0], center[2] - lastPedCheckCenter[2]) > 500) {
        pedTrack.clear()
        pedOverlapStreak.clear()
      }
      lastPedCheckCenter = [center[0], center[1], center[2]]
      const findings = detectPedestrianGlitches(peds, pedTrack, pedOverlapStreak, now, opts.groundAt, opts.topAt, center, 600, opts.me.figure?.seed)
      for (const f of findings) {
        opts.pushAnomaly('pedestrian_glitch', f.severity, f.summary, f.detail, f.at, f.cooldownKey, 8000)
      }
    },

    clear() {
      resetTracking(false)
    },
  }
}
