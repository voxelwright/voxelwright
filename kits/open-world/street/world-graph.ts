// Streamed road/sidewalk/parking/rail graph, time-sliced square ingestion & eviction,
// terrain/bridge/tunnel surface queries, junctions, and signal heads (#1497 Unit 2).
import { BUDGET, DEVICE, streamCentre } from '../../../engine/page/bay.ts'
import { LOCAL } from '../../../engine/page/local.ts'
import { fetchStored } from '../../../engine/page/stored.ts'
import { PACKS_ENABLED, readPackedJson, squarePackName } from '../../../engine/page/pack.ts'
import { createRouteSpans } from '../../../engine/page/bus-route.ts'
import { buildSignalAxes, createWalkGraph, lightFor, type WalkGraph } from '../../../engine/sf-walks.mjs'
import { chance } from '../../../engine/page/residents.ts'
import { faces as facesOf } from '../../../engine/page/fine.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Born } from '../../../engine/page/told.ts'
import {
  BROADWAY_BORE_WAY,
  CABLE_TRACK_HALF,
  CYCLE,
  LANE_CELLS,
  GRID,
  TRAM_TRACK_HALF,
  cellKeyOf,
  idSeed,
  mix,
  type BusPiece,
  type Junction,
  type Line,
  type Model,
  type Ring,
  type Road,
  type RoadView,
  type SignalHead,
  type Slot,
  type StreetOptions,
  type StreetPlaceConfig,
  type TramLine,
} from './types.ts'
import {
  alignParkedSlot,
  along,
  inTrackEnvelope,
  isPlatformCell,
  laneOffset,
  lifeLine,
  lifeSquareBox,
  streamSquareDistance,
  railShiftFor,
  slotKey,
  streetSquaresToEvict,
  streetSquaresToLoad,
  withoutSpurs,
} from './geometry.ts'

export type LifeSquare = {
  walk: number[][]
  roads: (number | number[])[][]
  park: number[]
  rail: number[][]
  heads?: number[][]
  roadTags?: Record<string, { highway?: string; layer?: string | number; bridge?: string; tunnel?: string }>
}

export interface SquareRecord {
  roadList: Road[]
  roadGridKeys: Set<number>
  slotIdxs: number[]
  slotGridKeys: Set<number>
  headIdxs: number[]
  headGridKeys: Set<number>
}

export interface TrackEntry {
  p: Ring
  half: number
  box: readonly [number, number, number, number]
}

export interface WorldGraphHooks {
  onEvictSquare: (name: string, rec: SquareRecord, bounds: [number, number, number, number]) => void
  onGraphChanged: () => void
  isRoadOpen: (r: Road) => boolean
  grantProbes: (minProbes: number) => void
  turnOfHead: (m: Model, heading: number, pitch: number) => [number, number, number, number]
  rotateVec: (q: readonly number[], v: readonly number[]) => number[]
}

export interface StreetWorldGraph {
  readonly walkGraph: WalkGraph
  readonly roads: Map<string, Road>
  readonly roadsFrom: Map<number, Road[]>
  readonly roadsTo: Map<number, Road[]>
  readonly ways: Map<number, Set<number>>
  readonly slots: Map<number, Slot>
  readonly takenSlots: Set<string>
  readonly lines: Line[]
  readonly tramLines: TramLine[]
  readonly busPieces: BusPiece[]
  /** Lays the bus lines that are not laid yet, at most `keys` of their roads in one call; true when all are. */
  layRoutes(keys: number): boolean
  readonly busRoutes: ReturnType<typeof createRouteSpans<BusPiece, Road>>
  readonly heads: (SignalHead | null)[]
  readonly headsShown: Set<SignalHead>
  readonly headGrid: Map<number, number[]>
  readonly roadGrid: Map<number, Road[]>
  readonly slotGrid: Map<number, number[]>
  readonly trackGrid: Map<number, TrackEntry[]>
  readonly squares: Map<string, 'asked' | 'held' | 'failed'>
  readonly squareRecords: Map<string, SquareRecord>
  readonly junctions: Map<number, Junction>
  readonly blockedRoads: Set<string>
  readonly ingestErrors: readonly { name: string; error: string }[]
  readonly roadAsk: { scanned: number; probed: number; unknown: number }
  readonly index: { life: Record<string, { path: string }>; transit?: { path: string } } | null
  readonly trackGen: number
  lastFrameIngestAt: number
  wantedAt: number
  pendingWarm: readonly [number, number, number] | null

  markSlotTaken(key?: string): void
  roadsAroundSlot(px: number, pz: number, radius: number): readonly Road[]
  roadsNearPoint(x: number, z: number, reach: number): Road[]
  rebuildTrackGrid(): void
  stepIngest(budgetMs?: number): void
  hasPendingIngest(): boolean
  /** Whether every square of the map that comes within `reach` of a place is in. */
  settledAbout(x: number, z: number, reach: number): boolean
  wanted(eye: readonly number[]): void
  askLife(): void
  junctionOf(node: number): Junction
  busyJunction(node: number): boolean
  /** How far from a junction's centre the lanes that cross there reach along this lane of `r`: at its far end, or its near end with `out`. */
  mouthOf(r: Road, lane: number, out?: boolean): number
  runInto(r: Road): number
  railShiftOf(r: Road): number
  laneOff(r: Road, lane: number): number
  lanePoint(r: Road, lane: number, s: number, into: { x: number; z: number; tx: number; tz: number }): void
  inTrack(x: number, z: number, half?: number): boolean
  carInTrack(x: number, z: number, yaw: number, long: number, wide: number): boolean
  inLane(x: number, z: number, half: number): boolean
  queryRoads(x: number, z: number, r: number, probeBudget?: number): RoadView[]
  showHeads(view: View, t: number): void
  clearHeads(): void

  surfaceFoot(f: number, g: number): number
  groundAt(x: number, z: number): number
  feetAt(x: number, z: number): number
  smoothFeetAt(x: number, z: number, sx: number, sz: number, centerY: number): number
  clampPedY(y: number, x: number, z: number, maxAbove?: number): number
  changedNear(x: number, z: number): boolean
  tunnelSurfaceAt(r: Road | null | undefined, x: number, z: number): number
  bridgeSurfaceAt(r: Road | null | undefined, x: number, z: number): number
  specialSurfaceAt(r: Road | null | undefined, x: number, z: number): number
  roadSurfaceAt(r: Road | null | undefined, x: number, z: number): number
  wheelAt(x: number, z: number, r?: Road | null, r2?: Road | null): number
  wheelSurfaceAt(x: number, z: number, r?: Road | null, r2?: Road | null): number
  roadAt(x: number, z: number, fromY?: number, r?: Road | null): number
  hasLoadedGround(x: number, z: number, r?: Road | null, r2?: Road | null): boolean
}

export function createWorldGraph(
  o: StreetOptions,
  placeConfig: StreetPlaceConfig,
  hooks: WorldGraphHooks,
): StreetWorldGraph {
  const walkGraph: WalkGraph = createWalkGraph()
  let roadSeq = 0
  const roads = new Map<string, Road>()
  const roadsFrom = new Map<number, Road[]>()
  const roadsTo = new Map<number, Road[]>()
  const ways = new Map<number, Set<number>>()
  const slots = new Map<number, Slot>()
  const lines: Line[] = []
  let nextSlotId = 1
  const freeHeads: number[] = []
  const takenSlots = new Set<string>()
  const MAX_TAKEN_SLOTS = 4096
  const markSlotTaken = (key?: string) => {
    if (!key) return
    takenSlots.delete(key)
    takenSlots.add(key)
    if (takenSlots.size > MAX_TAKEN_SLOTS) {
      const oldest = takenSlots.values().next().value
      if (oldest !== undefined) takenSlots.delete(oldest)
    }
  }

  const heads: (SignalHead | null)[] = []
  const headGrid = new Map<number, number[]>()
  const roadGrid = new Map<number, Road[]>()
  const slotGrid = new Map<number, number[]>()
  const trackGrid = new Map<number, TrackEntry[]>()
  const blockedRoads = new Set<string>()
  let trackGen = 0

  const file = (grid: Map<number, unknown[]>, x0: number, z0: number, x1: number, z1: number, v: unknown, keysOut?: Set<number>) => {
    for (let gx = Math.floor(x0 / GRID); gx <= Math.floor(x1 / GRID); gx++) {
      for (let gz = Math.floor(z0 / GRID); gz <= Math.floor(z1 / GRID); gz++) {
        const k = cellKeyOf(gx, gz)
        let l = grid.get(k)
        if (!l) grid.set(k, l = [])
        l.push(v)
        if (keysOut) keysOut.add(k)
      }
    }
  }

  const EMPTY_ROADS: readonly Road[] = []
  const alignScratch: Road[] = []
  const roadsAroundSlot = (px: number, pz: number, radius: number): readonly Road[] => {
    const gx0 = Math.floor((px - radius) / GRID), gx1 = Math.floor((px + radius) / GRID)
    const gz0 = Math.floor((pz - radius) / GRID), gz1 = Math.floor((pz + radius) / GRID)
    if (gx0 === gx1 && gz0 === gz1) return roadGrid.get(cellKeyOf(gx0, gz0)) ?? EMPTY_ROADS
    alignScratch.length = 0
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const bucket = roadGrid.get(cellKeyOf(gx, gz))
        if (bucket) for (let i = 0; i < bucket.length; i++) alignScratch.push(bucket[i])
      }
    }
    return alignScratch
  }

  const roadsNearPoint = (x: number, z: number, reach: number): Road[] => {
    const out = new Set<Road>()
    for (let gx = Math.floor((x - reach) / GRID); gx <= Math.floor((x + reach) / GRID); gx++) {
      for (let gz = Math.floor((z - reach) / GRID); gz <= Math.floor((z + reach) / GRID); gz++) {
        for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) out.add(r)
      }
    }
    return [...out]
  }

  const boxOf = (p: Ring) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
    for (let i = 0; i < p.length; i += 2) {
      x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i])
      z0 = Math.min(z0, p[i + 1]); z1 = Math.max(z1, p[i + 1])
    }
    return [x0, z0, x1, z1] as const
  }

  const tramLines: TramLine[] = []
  const busPieces: BusPiece[] = []
  const busRoutes = createRouteSpans<BusPiece, Road>((key) => roads.get(key))
  const layRoutes = (keys: number) => busRoutes.lay(busPieces, keys)
  let routed = false

  const rebuildTrackGrid = () => {
    trackGrid.clear()
    trackGen++
    const addTracks = (list: readonly Line[], half: number) => {
      for (const l of list) {
        if (l.p.length < 4) continue
        const b = boxOf(l.p)
        const entry: TrackEntry = { p: l.p, half, box: b }
        file(trackGrid as Map<number, unknown[]>, b[0] - 50, b[1] - 50, b[2] + 50, b[3] + 50, entry)
      }
    }
    addTracks(tramLines, TRAM_TRACK_HALF)
    addTracks(lines, CABLE_TRACK_HALF)
  }

  let index: { life: Record<string, { path: string }>; transit?: { path: string } } | null = null
  const squares = new Map<string, 'asked' | 'held' | 'failed'>()
  const squareRecords = new Map<string, SquareRecord>()
  const rails: { a: number; b: number; p: Ring }[] = []
  const railKeys = new Set<string>()
  type SquareIngest = { name: string; step: (budgetMs: number) => boolean; cancel: () => void }
  const ingestQueue: { s: LifeSquare; name: string }[] = []
  const ingestErrors: { name: string; error: string }[] = []
  let activeIngest: SquareIngest | null = null
  let ingestPumpTimer: ReturnType<typeof setTimeout> | null = null
  let lastFrameIngestAt = 0

  const junctions = new Map<number, Junction>()
  const P = { x: 0, z: 0, tx: 0, tz: 0 }

  const junctionOf = (node: number): Junction => {
    let j = junctions.get(node)
    if (j) return j
    const ins = roadsTo.get(node) ?? [], outs = roadsFrom.get(node) ?? [], near = new Set<number>()
    for (const r of ins) near.add(r.a)
    for (const r of outs) near.add(r.b)
    const main = [...ins].sort((a, b) => b.cls - a.cls || b.len - a.len || a.way - b.way || a.a - b.a)[0]
    const approaches = ins.map((r) => {
      along(r.p, r.cum, r.len, P)
      return { cls: r.cls, len: r.len, way: r.way, a: r.a, tx: P.tx, tz: P.tz }
    })
    const axes = buildSignalAxes(approaches)
    let x = 0, z = 0
    if (main) { along(main.p, main.cum, main.len, P); x = P.x; z = P.z }
    j = {
      x, z, ax: axes[0][0], az: axes[0][1], axes,
      phases: Math.max(2, axes.length),
      offset: chance(idSeed(node), 11) * CYCLE,
      lights: ins.some((r) => r.ctl >= 2),
      stops: ins.some((r) => r.ctl === 1),
      allway: ins.length > 0 && ins.every((r) => r.ctl === 1),
      size: near.size,
    }
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) junctions.set(node, j)
    return j
  }
  const busyJunction = (node: number) => junctionOf(node).size >= 3

  const CAR_HALF = 10
  // A four-lane street reaches three times as far up the streets it crosses as an alley does, and where they cross at a slant
  // it reaches further up one lane than up the next. By lane, [far end, near end]; undefined is not asked yet.
  const mouths = new Map<Road, (number | undefined)[]>()
  const mouthOf = (r: Road, lane: number, out = false): number => {
    const at = Math.max(0, Math.min(lane, r.lanes - 1)), slot = at * 2 + (out ? 1 : 0), kept = mouths.get(r)
    const known = kept?.[slot]
    if (known !== undefined) return known
    const node = out ? r.a : r.b, off = laneOff(r, at)
    along(r.p, r.cum, out ? 0 : r.len, P)
    const tx = P.tx, tz = P.tz, dx = out ? tx : -tx, dz = out ? tz : -tz
    let mouth = 0
    const cross = (q: Road, s: number) => {
      along(q.p, q.cum, s, P)
      const across = dz * P.tx - dx * P.tz, slant = tx * P.tx + tz * P.tz
      if (q === r || Math.abs(across) < 0.6) return
      for (let l = 0; l < q.lanes; l++) mouth = Math.max(mouth, (laneOff(q, l) - off * slant) / across + (LANE_CELLS / 2 + CAR_HALF * Math.abs(slant)) / Math.abs(across))
    }
    for (const q of roadsTo.get(node) ?? []) cross(q, q.len)
    for (const q of roadsFrom.get(node) ?? []) cross(q, 0)
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) {
      if (kept) kept[slot] = mouth
      else { const all: (number | undefined)[] = []; all[slot] = mouth; mouths.set(r, all) }
    }
    return mouth
  }

  // A crosswalk's node cuts a street into pieces, so the run up to a crossing is often two or three roads, not one.
  const runs = new Map<Road, number>()
  /** Cells of road from the crossing before to the one at the end of `r`; Infinity where nothing near leads in. */
  const runInto = (r: Road): number => {
    const known = runs.get(r)
    if (known !== undefined) return known
    let run = r.len, at: Road | undefined = r
    while (at && run < 400 && !busyJunction(at.a)) {
      const before: Road = at
      at = (roadsTo.get(before.a) ?? []).find((q) => q.a !== before.b)
      run += at ? at.len : Infinity
    }
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) runs.set(r, run)
    return run
  }
  /** What is worked out from the roads and the lanes on them goes stale with either. */
  const forgetCrossings = () => { junctions.clear(); mouths.clear(); runs.clear() }

  const railShiftOf = (r: Road): number => {
    if (r.railShift !== undefined) return r.railShift
    if (r.tunnel || r.layer < 0) { r.railShift = 0; return 0 }
    if (!tramLines.length) return 0
    r.railShift = railShiftFor(r, tramLines, placeConfig.drivingSide)
    return r.railShift
  }

  const laneOff = (r: Road, lane: number) =>
    laneOffset(r.lanes, r.flags, lane, railShiftOf(r), placeConfig.drivingSide)

  const lanePoint = (r: Road, lane: number, s: number, into: { x: number; z: number; tx: number; tz: number }) => {
    along(r.p, r.cum, s, into)
    const off = laneOff(r, Math.min(lane, r.lanes - 1))
    into.x -= into.tz * off
    into.z += into.tx * off
  }

  const inTrack = (x: number, z: number, half = 10) => {
    if (!trackGrid.size) return false
    const list = trackGrid.get(cellKeyOf(Math.floor(x / GRID), Math.floor(z / GRID)))
    return Boolean(list && inTrackEnvelope(x, z, half, list))
  }

  const carInTrack = (x: number, z: number, yaw: number, long: number, wide: number) => {
    if (!trackGrid.size) return false
    const halfW = wide * 0.5
    if (inTrack(x, z, halfW)) return true
    const reach = Math.max(0, long * 0.5 - halfW)
    if (reach < 2) return false
    const fx = Math.cos(yaw) * reach, fz = Math.sin(yaw) * reach
    return inTrack(x + fx, z + fz, halfW) || inTrack(x - fx, z - fz, halfW)
  }

  const inLane = (x: number, z: number, half: number) => {
    if (inTrack(x, z, half)) return true
    for (const r of roadGrid.get(cellKeyOf(Math.floor(x / GRID), Math.floor(z / GRID))) ?? []) {
      if (r.layer > 0 || r.bridge || r.tunnel || r.layer < 0) continue
      for (let i = 0; i + 3 < r.p.length; i += 2) {
        const ax = r.p[i], az = r.p[i + 1], bx = r.p[i + 2] - ax, bz = r.p[i + 3] - az, l2 = bx * bx + bz * bz
        if (!l2) continue
        const t = ((x - ax) * bx + (z - az) * bz) / l2
        if (t < 0 || t > 1) continue
        const l = Math.sqrt(l2), right = ((x - ax) * -bz + (z - az) * bx) / l
        let lo = Infinity, hi = -Infinity
        for (let lane = 0; lane < r.lanes; lane++) {
          const off = laneOff(r, lane)
          lo = Math.min(lo, off - 16.5)
          hi = Math.max(hi, off + 16.5)
        }
        if (right + half > lo + 2 && right - half < hi - 2) return true
      }
    }
    return false
  }

  const joinRails = () => {
    lines.length = 0
    hooks.onGraphChanged()
    const ends = new Map<number, number[]>()
    rails.forEach((r, i) => {
      for (const n of [r.a, r.b]) { let l = ends.get(n); if (!l) ends.set(n, l = []); l.push(i) }
    })
    const used = new Set<number>()
    for (let i = 0; i < rails.length; i++) {
      if (used.has(i)) continue
      used.add(i)
      let pts = Array.from(rails[i].p), head = rails[i].b, tail = rails[i].a
      for (const forward of [true, false]) {
        for (;;) {
          const at = forward ? head : tail, on = (ends.get(at) ?? []).filter((j) => !used.has(j))
          if (on.length !== 1 || (ends.get(at) ?? []).length > 2) break
          const j = on[0], r = rails[j], q = Array.from(r.p)
          used.add(j)
          const flip = (r.a === at) !== forward
          const add = flip ? q.reduceRight((acc: number[], _v, k) => { if (k % 2 === 0) acc.push(q[k], q[k + 1]); return acc }, []) : q
          if (forward) { pts = pts.concat(add.slice(2)); head = flip ? r.a : r.b }
          else { pts = add.slice(0, -2).concat(pts); tail = flip ? r.b : r.a }
        }
      }
      const l = lifeLine(pts, 0)
      if (l.len > 3000) lines.push({ ...l, seed: mix(Math.round(pts[0]), Math.round(pts[1])), lights: [] })
    }
    rebuildTrackGrid()
  }

  const recordIngestError = (name: string, err: unknown) => {
    const error = err instanceof Error ? err.message : String(err)
    ingestErrors.push({ name, error })
    if (ingestErrors.length > 32) ingestErrors.shift()
    if (name) squares.set(name, 'failed')
    console.warn(`street life square ${name || '(unnamed)'} ingest failed: ${error}`)
  }

  const createSquareIngest = (s: LifeSquare, name: string): SquareIngest => {
    const rtags = s.roadTags ?? {}
    let walkStep: ReturnType<typeof walkGraph.beginSquare> | undefined
    let phase = 0
    let roadIdx = 0
    let parkIdx = 0
    const mid = { x: 0, z: 0, tx: 0, tz: 0 }
    const rec: SquareRecord = { roadList: [], roadGridKeys: new Set(), slotIdxs: [], slotGridKeys: new Set(), headIdxs: [], headGridKeys: new Set() }
    const step = (budgetMs: number): boolean => {
      const deadline = performance.now() + budgetMs
      if (phase === 0) {
        for (const [way, a, b, x, z] of s.heads ?? []) {
          const entry: SignalHead = { key: `${way}/${a}/${b}`, x, z, piece: null, shown: '' }
          const n = freeHeads.length > 0 ? freeHeads.pop()! : heads.length
          heads[n] = entry
          rec.headIdxs.push(n)
          file(headGrid as Map<number, unknown[]>, x, z, x, z, n, rec.headGridKeys)
        }
        phase = 1
      }
      if (phase === 1) {
        if (walkStep === undefined) walkStep = walkGraph.beginSquare(name || `sq:${squares.size}`, s)
        if (walkStep && !walkStep(Math.max(0.5, deadline - performance.now()))) return false
        phase = 2
        if (performance.now() >= deadline) return false
      }
      if (phase === 2) {
        while (roadIdx < s.roads.length) {
          const end = Math.min(s.roads.length, roadIdx + 64)
          for (; roadIdx < end; roadIdx++) {
            const r = s.roads[roadIdx]
            let [way, a, b, lanes, flags, next, ctl] = r as [number, number, number, number, number, number[], number]
            let geom = lifeLine(r as number[], 7)
            if (geom.len < 1) continue
            const key = `${way}/${a}/${b}`, nexts: string[] = []
            for (let i = 0; i < next.length; i += 2) nexts.push(`${next[i]}/${b}/${next[i + 1]}`)
            const tag = rtags[String(way)]
            const highway = tag?.highway
            const bridge = !!(tag?.bridge && tag.bridge !== 'no' && tag.bridge !== 'None')
            const tunnel = !!(tag?.tunnel && tag.tunnel !== 'no' && tag.tunnel !== 'None')
            const layer = Number(tag?.layer ?? 0) || 0
            let excavatedTunnel = false
            if (o.land.bay_tunnel_y) {
              const bwPt = (d: number, w: number): [number, number] => [
                518304.0 + d * -0.9859887 + w * 0.1668122,
                665182.6 + d * 0.1668122 + w * 0.9859887,
              ]
              if (way === BROADWAY_BORE_WAY) {
                excavatedTunnel = true
                lanes = 2
                flags |= 1
                const wb = geom.p[0] > geom.p[geom.p.length - 2]
                geom = wb
                  ? lifeLine([...bwPt(3, -46.0), ...bwPt(80, -46.0), ...bwPt(5760, -45.0), ...bwPt(5860, -45.0)], 0)
                  : lifeLine([...bwPt(5860, 45.0), ...bwPt(5760, 45.0), ...bwPt(80, 46.0), ...bwPt(3, 46.0)], 0)
              } else if (way === 26938401 && b === 65364716) {
                geom = lifeLine([geom.p[0], geom.p[1], ...bwPt(6380, -29), ...bwPt(6080, 22), ...bwPt(5860, 28.5)], 0)
              } else if (way === 133376103 && a === 295186045) {
                geom = lifeLine([...bwPt(3, 29.5), ...bwPt(-95, 24), ...bwPt(-155, 6), geom.p[geom.p.length - 2], geom.p[geom.p.length - 1]], 0)
              }
            }
            const { p, cum, len } = geom
            const isMotorway = highway === 'motorway'
            const isRamp = highway === 'motorway_link'
            const cls = isMotorway ? 5 : isRamp ? Math.max(flags >> 4, 4) : (flags >> 4)
            const weight = (isMotorway ? 2.6 : isRamp ? 1.5 : ([0.15, 0.5, 1, 1.5, 2, 0.4][flags >> 4] ?? 0.5)) * (flags & 4 ? 0.5 : 1) * Math.min(3, lanes) / 1000
            along(p, cum, len / 2, mid)
            const closedTunnel = !excavatedTunnel && (tunnel || layer < 0)
            const road: Road = {
              key, way, a, b, lanes: Math.max(1, Math.min(4, lanes)), flags, next: nexts,
              ctl: isMotorway || isRamp ? 0 : ctl, cls, wired: (flags & 8) !== 0, blocked: false,
              p, cum, len, open: closedTunnel ? false : null, weight, mx: mid.x, mz: mid.z,
              seq: roads.get(key)?.seq ?? roadSeq++, highway, bridge, tunnel,
              excavatedTunnel: excavatedTunnel || undefined, layer,
              hasBridge: bridge || layer > 0 ? true : undefined,
            }
            roads.set(key, road)
            busRoutes.changed(key)
            rec.roadList.push(road)
            let from = roadsFrom.get(a); if (!from) roadsFrom.set(a, from = []); from.push(road)
            let to = roadsTo.get(b); if (!to) roadsTo.set(b, to = []); to.push(road)
            for (const n of [a, b]) { let w = ways.get(n); if (!w) ways.set(n, w = new Set()); w.add(way) }
            const [x0, z0, x1, z1] = boxOf(p)
            file(roadGrid as Map<number, unknown[]>, x0, z0, x1, z1, road, rec.roadGridKeys)
          }
          if (roadIdx < s.roads.length && performance.now() >= deadline) return false
        }
        phase = 3
        if (performance.now() >= deadline) return false
      }
      if (phase === 3) {
        while (parkIdx < s.park.length) {
          const end = Math.min(s.park.length, parkIdx + 1024)
          for (; parkIdx < end; parkIdx += 4) {
            const px = s.park[parkIdx], pz = s.park[parkIdx + 1], mapped = s.park[parkIdx + 3] === 1
            if (o.noParking?.(px, pz) || isPlatformCell(o.land, px, pz)) continue
            const aligned = alignParkedSlot(px, pz, s.park[parkIdx + 2] / 100, mapped, roadsAroundSlot(px, pz, 240), placeConfig.drivingSide)
            if (!aligned.keep) continue
            const slot: Slot = { x: px, z: pz, yaw: aligned.yaw, mapped, seed: mix(px, pz), key: slotKey(px, pz), square: name }
            const n = nextSlotId++
            slots.set(n, slot)
            rec.slotIdxs.push(n)
            file(slotGrid as Map<number, unknown[]>, px, pz, px, pz, n, rec.slotGridKeys)
          }
          if (parkIdx < s.park.length && performance.now() >= deadline) return false
        }
        phase = 4
        if (performance.now() >= deadline) return false
      }
      for (const r of s.rail) {
        if (r[2] === 1) {
          const rk = `${r[0]}/${r[1]}`
          if (!railKeys.has(rk)) { railKeys.add(rk); rails.push({ a: r[0], b: r[1], p: lifeLine(r, 3).p }) }
        }
      }
      if (!routed) joinRails()
      forgetCrossings()
      hooks.onGraphChanged()
      if (name) { squares.set(name, 'held'); squareRecords.set(name, rec) }
      return true
    }
    return { name, step, cancel: () => { walkStep?.cancel() } }
  }

  const stepIngest = (budgetMs = 3.5) => {
    const deadline = performance.now() + budgetMs
    while (performance.now() < deadline) {
      if (!activeIngest) {
        const next = ingestQueue.shift()
        if (!next) break
        try {
          activeIngest = createSquareIngest(next.s, next.name)
        } catch (err) {
          activeIngest = null
          recordIngestError(next.name, err)
          continue
        }
      }
      const current = activeIngest
      try {
        if (current.step(Math.max(0.5, deadline - performance.now()))) {
          activeIngest = null
        } else {
          break
        }
      } catch (err) {
        activeIngest = null
        current.cancel()
        recordIngestError(current.name, err)
      }
    }
  }

  const scheduleIngestPump = () => {
    if (ingestPumpTimer !== null) return
    ingestPumpTimer = setTimeout(() => {
      ingestPumpTimer = null
      if (performance.now() - lastFrameIngestAt > 50) stepIngest(3.5)
      if (activeIngest || ingestQueue.length) scheduleIngestPump()
    }, 16)
  }

  const enqueueSquare = (s: LifeSquare, name = '') => {
    ingestQueue.push({ s, name })
    scheduleIngestPump()
  }

  let lifeComing = 0
  const LIFE_AT_ONCE = 3
  const lifePacks = PACKS_ENABLED ? LOCAL?.packs ?? null : null
  const lifeReleaseRoot = new URL('../', o.life)
  const lifeJson = async <T>(relPath: string, packUrl: string | null): Promise<T | null> => {
    if (packUrl) {
      const packed = await readPackedJson<T>(packUrl, `life/${relPath}`)
      if (packed) return packed
    }
    return fetchStored(new URL(relPath, o.life)).then((r) => (r.ok ? (r.json() as Promise<T>) : null), () => null)
  }

  const evictFarSquares = (eye: readonly number[], aheadX: number, aheadZ: number) => {
    if (!Number.isFinite(BUDGET.maxStreetSquares) || squareRecords.size === 0) return
    const drop = streetSquaresToEvict(squareRecords.keys(), eye[0], eye[2], aheadX, aheadZ, BUDGET)
    if (!drop.length) return
    for (const name of drop) {
      const rec = squareRecords.get(name)
      if (!rec) continue
      const bounds = lifeSquareBox(name)
      squareRecords.delete(name)
      squares.delete(name)
      walkGraph.removeSquare(name)
      const dropRoads = new Set(rec.roadList)
      for (const road of rec.roadList) {
        if (roads.get(road.key) === road) { roads.delete(road.key); busRoutes.changed(road.key) }
        blockedRoads.delete(road.key)
        const rf = roadsFrom.get(road.a)
        if (rf) { let w = 0; for (let i = 0; i < rf.length; i++) if (!dropRoads.has(rf[i])) rf[w++] = rf[i]; if (w === 0) roadsFrom.delete(road.a); else rf.length = w }
        const rt = roadsTo.get(road.b)
        if (rt) { let w = 0; for (let i = 0; i < rt.length; i++) if (!dropRoads.has(rt[i])) rt[w++] = rt[i]; if (w === 0) roadsTo.delete(road.b); else rt.length = w }
        if (!roadsFrom.has(road.a) && !roadsTo.has(road.a)) ways.delete(road.a)
        if (!roadsFrom.has(road.b) && !roadsTo.has(road.b)) ways.delete(road.b)
      }
      for (const k of rec.roadGridKeys) {
        const list = roadGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropRoads.has(list[i])) list[w++] = list[i]
        if (w === 0) roadGrid.delete(k)
        else list.length = w
      }
      const dropSlots = new Set(rec.slotIdxs)
      for (const k of rec.slotGridKeys) {
        const list = slotGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropSlots.has(list[i])) list[w++] = list[i]
        if (w === 0) slotGrid.delete(k)
        else list.length = w
      }
      const dropHeads = new Set(rec.headIdxs)
      for (const k of rec.headGridKeys) {
        const list = headGrid.get(k)
        if (!list) continue
        let w = 0
        for (let i = 0; i < list.length; i++) if (!dropHeads.has(list[i])) list[w++] = list[i]
        if (w === 0) headGrid.delete(k)
        else list.length = w
      }
      for (const idx of rec.headIdxs) {
        const h = heads[idx]
        if (h) { h.piece?.destroy(); h.piece = null; headsShown.delete(h) }
        heads[idx] = null
        freeHeads.push(idx)
      }
      forgetCrossings()
      hooks.onEvictSquare(name, rec, bounds)
      for (const idx of rec.slotIdxs) slots.delete(idx)
    }
  }

  let wantedEyeX = Infinity, wantedEyeZ = Infinity, wantedAheadX = Infinity, wantedAheadZ = Infinity, wantedAt = -Infinity
  const isHeld = (name: string) => squares.has(name)
  const STREAM_BIAS_FROM = 60
  const wanted = (eye: readonly number[]) => {
    if (!index) return
    let aheadX = eye[0], aheadZ = eye[2]
    const v = o.velocity?.()
    if (v && v[0] * v[0] + v[1] * v[1] > STREAM_BIAS_FROM * STREAM_BIAS_FROM) {
      const c = streamCentre(eye[0], eye[2], v[0], v[1])
      aheadX = c.x; aheadZ = c.z
    }
    const now = performance.now()
    if (squares.size > 0 && Math.hypot(eye[0] - wantedEyeX, eye[2] - wantedEyeZ) < 100 && Math.hypot(aheadX - wantedAheadX, aheadZ - wantedAheadZ) < 100 && now - wantedAt < 250) return
    wantedEyeX = eye[0]; wantedEyeZ = eye[2]; wantedAheadX = aheadX; wantedAheadZ = aheadZ; wantedAt = now
    evictFarSquares(eye, aheadX, aheadZ)
    if (lifeComing >= LIFE_AT_ONCE) return
    const near = streetSquaresToLoad(Object.keys(index.life), isHeld, eye[0], eye[2], aheadX, aheadZ, BUDGET)
    for (const { name } of near.slice(0, LIFE_AT_ONCE - lifeComing)) {
      squares.set(name, 'asked')
      lifeComing++
      const packName = lifePacks?.life ? squarePackName('life', name, lifePacks.life) : null
      const packUrl = packName ? new URL(`${lifePacks!.dir ?? 'packs/'}${packName}`, lifeReleaseRoot).href : null
      void lifeJson<LifeSquare>(index.life[name].path, packUrl)
        .then((s) => { if (s) enqueueSquare(s, name); else squares.delete(name) }, () => squares.delete(name))
        .finally(() => { lifeComing--; wantedAt = -Infinity })
    }
  }

  /** Whether every square of the map that comes within `reach` of a place is in, so that its streets are known. */
  const settledAbout = (x: number, z: number, reach: number): boolean => {
    if (!index || activeIngest || ingestQueue.length) return false
    for (const name of Object.keys(index.life)) {
      const at = squares.get(name)
      if (at !== 'held' && at !== 'failed' && streamSquareDistance(lifeSquareBox(name), x, z, x, z) < reach) return false
    }
    return true
  }

  let pendingWarm: readonly [number, number, number] | null = null
  let lifeAsked = false
  const askLife = () => {
    if (lifeAsked) return
    lifeAsked = true
    const metaPack = lifePacks?.lifeMeta ? new URL(lifePacks.lifeMeta, lifeReleaseRoot).href : null
    void lifeJson<typeof index>('index.json', metaPack).then((i) => {
      if (!i) return
      index = i
      wantedAt = -Infinity
      if (pendingWarm) wanted(pendingWarm)
      if (!i.transit) return
      void lifeJson<{
        routes: { ref: string; kind: string; lines: number[][] }[]
        buses?: { ref: string; kind: string; operator: string; hours: [number, number]; pieces: { roads: string[]; stops: [number, number][] }[] }[]
      }>(i.transit.path, metaPack).then((t) => {
        if (!t) return
        lines.length = 0
        for (const [routeId, route] of t.routes.entries()) {
          const first = route.lines.find((p) => p.length >= 4)
          if (!first) continue
          const seed = mix(Math.round(first[0]), Math.round(first[1]))
          let offset = 0
          for (const flat of route.lines) {
            if (flat.length < 4) continue
            const l = lifeLine(withoutSpurs(flat) as number[], 0)
            if (l.len >= 3000) {
              if (route.kind === 'cable') lines.push({ ...l, seed: mix(Math.round(flat[0]), Math.round(flat[1])), lights: [] })
              else tramLines.push({ ...l, seed, route: routeId, offset, lights: [], admitted: new Set() })
            }
            offset += l.len
          }
        }
        for (const b of t.buses ?? []) for (const p of b.pieces) {
          const seed = mix(idSeed(Number(p.roads[0].split('/')[0])), b.ref.split('').reduce((h, ch) => mix(h, ch.charCodeAt(0)), 7))
          busPieces.push({ keys: p.roads, stops: p.stops, seed, apart: (/muni/i.test(b.operator) ? 8 : 20) * 60 * 70, kind: b.kind === 'trolleybus' ? 'trolley' : 'bus', hours: b.hours, ref: b.ref })
        }
        for (const r of roads.values()) r.railShift = undefined
        forgetCrossings()
        rebuildTrackGrid()
        hooks.onGraphChanged()
        routed = true
      }, () => {})
    }, () => {})
  }

  // ── Ground & Surface Samplers ──────────────────────────────────────────────
  const surfaceFoot = (f: number, g: number) => (f - g > 25 || (g > -25 && f < g - 4)) ? g + 1 : f
  const groundAt = (x: number, z: number) => o.land.ground_at(Math.round(x), Math.round(z))
  const feetAt = (x: number, z: number) => {
    const ix = Math.round(x), iz = Math.round(z)
    return surfaceFoot(o.land.feet_at(ix, iz), o.land.ground_at(ix, iz))
  }
  const smoothFeetAt = (x: number, z: number, sx: number, sz: number, centerY: number) => {
    const g = groundAt(x, z)
    if (!Number.isFinite(g) || g <= -25) return -30
    const cf = feetAt(x, z)
    const c = Number.isFinite(centerY) && centerY >= g && centerY <= cf + 6 ? centerY : cf
    const f1 = feetAt(x + sx * 2, z + sz * 2)
    const f2 = feetAt(x - sx * 2, z - sz * 2)
    const s1 = Number.isFinite(f1) && f1 > -25 && Math.abs(f1 - c) <= 12 ? f1 : c
    const s2 = Number.isFinite(f2) && f2 > -25 && Math.abs(f2 - c) <= 12 ? f2 : c
    const avg = (s1 + s2 + c) / 3
    return avg < g ? Math.max(g + 1, cf) : avg
  }
  const clampPedY = (y: number, x: number, z: number, maxAbove = 10): number => {
    const g = groundAt(x, z)
    if (!Number.isFinite(g) || g <= -25) return -30
    const fy = feetAt(x, z)
    if (!Number.isFinite(y) || y < g || y > fy + maxAbove) return Math.max(g + 1, fy)
    return y
  }
  let shocksLen = -1, shocksTail: unknown = null
  let shocksMinX = Infinity, shocksMaxX = -Infinity, shocksMinZ = Infinity, shocksMaxZ = -Infinity
  let cutsLen = -1, cutsTail: unknown = null
  let cutsMinX = Infinity, cutsMaxX = -Infinity, cutsMinZ = Infinity, cutsMaxZ = -Infinity
  const changedNear = (x: number, z: number) => {
    const shocks = o.shocks
    const sn = shocks.length
    if (sn > 0) {
      const tail = shocks[sn - 1]
      if (sn !== shocksLen || tail !== shocksTail) {
        shocksLen = sn; shocksTail = tail
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
        for (let i = 0; i < sn; i++) {
          const s = shocks[i]
          if (s.kind === 'gunshot') continue
          const pad = s.radius * 2 + 80
          const sx = s.at[0], sz = s.at[2]
          if (sx - pad < minX) minX = sx - pad
          if (sx + pad > maxX) maxX = sx + pad
          if (sz - pad < minZ) minZ = sz - pad
          if (sz + pad > maxZ) maxZ = sz + pad
        }
        shocksMinX = minX; shocksMaxX = maxX; shocksMinZ = minZ; shocksMaxZ = maxZ
      }
      if (x > shocksMinX && x < shocksMaxX && z > shocksMinZ && z < shocksMaxZ) {
        for (let i = 0; i < sn; i++) {
          const s = shocks[i]
          if (s.kind === 'gunshot') continue
          const pad = s.radius * 2 + 80
          if (Math.abs(s.at[0] - x) < pad && Math.abs(s.at[2] - z) < pad) return true
        }
      }
    }
    const cuts = o.cuts
    const cn = cuts ? cuts.length : 0
    if (cn > 0) {
      const tail = cuts![cn - 1]
      if (cn !== cutsLen || tail !== cutsTail) {
        cutsLen = cn; cutsTail = tail
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
        for (let i = 0; i < cn; i++) {
          const s = cuts![i]
          const pad = s.radius + 60
          const sx = s.at[0], sz = s.at[2]
          if (sx - pad < minX) minX = sx - pad
          if (sx + pad > maxX) maxX = sx + pad
          if (sz - pad < minZ) minZ = sz - pad
          if (sz + pad > maxZ) maxZ = sz + pad
        }
        cutsMinX = minX; cutsMaxX = maxX; cutsMinZ = minZ; cutsMaxZ = maxZ
      }
      if (x > cutsMinX && x < cutsMaxX && z > cutsMinZ && z < cutsMaxZ) {
        for (let i = 0; i < cn; i++) {
          const s = cuts![i]
          const pad = s.radius + 60
          if (Math.abs(s.at[0] - x) < pad && Math.abs(s.at[2] - z) < pad) return true
        }
      }
    }
    return false
  }
  const tunnelSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    if (!o.land.bay_tunnel_y || !r?.excavatedTunnel) return -1_000_000_000
    const ty = o.land.bay_tunnel_y(Math.round(x), Math.round(z))
    return ty > -1_000_000 ? ty : -1_000_000_000
  }
  const bridgeSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    if (!o.land.bay_bridge_y || !r || r.tunnel || r.hasBridge === false) return -1_000_000_000
    const by = o.land.bay_bridge_y(Math.round(x), Math.round(z), r.layer)
    return by > -1_000_000 ? by : -1_000_000_000
  }
  const specialSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    const ty = tunnelSurfaceAt(r, x, z)
    return ty > -1_000_000 ? ty : bridgeSurfaceAt(r, x, z)
  }
  const roadSurfaceAt = (r: Road | null | undefined, x: number, z: number): number => {
    const sy = specialSurfaceAt(r, x, z)
    return sy > -1_000_000 ? sy : feetAt(x, z)
  }
  const wheelAt = (x: number, z: number, r?: Road | null, r2?: Road | null) => {
    let f = roadSurfaceAt(r, x, z)
    if (r2 && r2 !== r) {
      const s2 = specialSurfaceAt(r2, x, z)
      if (s2 > -1_000_000 && (r2.excavatedTunnel || s2 > f)) f = s2
    }
    const ix = Math.round(x), iz = Math.round(z)
    if (!changedNear(x, z)) return f
    if (o.land.world_kind(ix, f - 1, iz)) return f
    for (let y = f - 2; y >= f - 30; y--) if (o.land.world_kind(ix, y, iz)) return y + 1
    return f
  }
  const roadAt = (x: number, z: number, fromY?: number, r?: Road | null) => {
    const ix = Math.floor(x), iz = Math.floor(z)
    const sy = specialSurfaceAt(r, x, z)
    const base = sy > -1_000_000 ? sy : surfaceFoot(o.land.feet_at(ix, iz), o.land.ground_at(ix, iz))
    if (o.land.world_under) {
      const top = fromY !== undefined ? Math.floor(fromY) : base + 12
      const hit = o.land.world_under(ix, top, iz, 36)
      if (hit > -1_000_000) return hit
      return base
    }
    if (!changedNear(x, z)) return base
    if (o.land.world_kind(ix, base - 1, iz)) return base
    for (let y = base - 2; y >= base - 30; y--) if (o.land.world_kind(ix, y, iz)) return y + 1
    return base
  }
  const hasLoadedGround = (x: number, z: number, r?: Road | null, r2?: Road | null): boolean => {
    if (specialSurfaceAt(r, x, z) > -1_000_000) return true
    if (r2 && r2 !== r && specialSurfaceAt(r2, x, z) > -1_000_000) return true
    const g = o.land.ground_at(Math.round(x), Math.round(z))
    return Number.isFinite(g) && g > -25
  }
  /** Combined `hasLoadedGround` + `wheelAt` in a single pass, avoiding duplicate `ground_at` and bridge/tunnel lookups per wheel. Returns `-1_000_000_000` if unloaded. */
  const wheelSurfaceAt = (x: number, z: number, r?: Road | null, r2?: Road | null): number => {
    const sy = specialSurfaceAt(r, x, z)
    const ix = Math.round(x), iz = Math.round(z)
    let f: number
    if (sy > -1_000_000) {
      f = sy
      if (r2 && r2 !== r) {
        const s2 = specialSurfaceAt(r2, x, z)
        if (s2 > -1_000_000 && (r2.excavatedTunnel || s2 > f)) f = s2
      }
    } else {
      const s2 = r2 && r2 !== r ? specialSurfaceAt(r2, x, z) : -1_000_000_000
      if (s2 > -1_000_000) {
        if (r2!.excavatedTunnel) {
          f = s2
        } else {
          const g = o.land.ground_at(ix, iz)
          f = Number.isFinite(g) && g > -25 ? Math.max(surfaceFoot(o.land.feet_at(ix, iz), g), s2) : s2
        }
      } else {
        const g = o.land.ground_at(ix, iz)
        if (!Number.isFinite(g) || g <= -25) return -1_000_000_000
        f = surfaceFoot(o.land.feet_at(ix, iz), g)
      }
    }
    if (!changedNear(x, z)) return f
    if (o.land.world_kind(ix, f - 1, iz)) return f
    for (let y = f - 2; y >= f - 30; y--) if (o.land.world_kind(ix, y, iz)) return y + 1
    return f
  }

  // ── Signal Heads ───────────────────────────────────────────────────────────
  const HEAD_PER = 4
  const HEAD_POLE: [number, number] = [7, 8]
  const headLooks = (['red', 'amber', 'green'] as const).map((phase) => {
    const W = 26, D = 16, H = 160, cells = new Uint16Array(W * H * D)
    const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => {
      for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells[x + W * (z + D * y)] = v
    }
    const k = (material: number, colour: number) => material | (colour << 8)
    const hue = (h: number, tone: number) => 16 + h * 10 + tone
    const METAL = k(12, 1 + 9), HOUSING = k(12, 1 + 12), BLACK = k(14, 1 + 13)
    box(2, 13, 0, 2, 3, 14, METAL)
    box(4, 10, 0, 150, 5, 11, METAL)
    box(10, 12, 112, 116, 6, 10, METAL); box(10, 12, 140, 144, 6, 10, METAL)
    box(12, 13, 100, 156, 0, 16, BLACK)
    box(13, 21, 104, 152, 2, 14, HOUSING)
    const lamps: [number, number, number][] = [[143, 0, phase === 'red' ? 1 : 0], [128, 3, phase === 'amber' ? 1 : 0], [113, 8, phase === 'green' ? 1 : 0]]
    for (const [y, h, on] of lamps) {
      for (let dy = -5; dy <= 5; dy++) for (let dz = -5; dz <= 5; dz++) if (dy * dy + dz * dz <= 26) box(21, 22, y + dy, y + dy + 1, 8 + dz, 8 + dz + 1, on ? k(15, hue(h, 4)) : k(12, hue(h, 6)))
      box(21, 25, y + 6, y + 7, 2, 14, HOUSING); box(21, 24, y - 2, y + 6, 2, 3, HOUSING); box(21, 24, y - 2, y + 6, 13, 14, HOUSING)
    }
    let n = 0
    for (const c of cells) if (c) n++
    return { id: 0, cells: n, size: [W, H, D] as [number, number, number], com: [0, 0, 0] as [number, number, number], low: [0, 0, 0] as [number, number, number], faces: facesOf(cells, [W, H, D]) } satisfies Born
  })
  const headsShown = new Set<SignalHead>()
  const headsSeenScratch = new Set<SignalHead>()
  const HEAD_FRONT = { front: 0 } as Model

  const showHeads = (view: View, t: number) => {
    const eye = view.eye, R = DEVICE === 'phone' ? 1400 : 2200, R2 = R * R, keepR2 = (R + 150) * (R + 150), seen = headsSeenScratch
    const sideSign = placeConfig.drivingSign
    seen.clear()
    for (let gx = Math.floor((eye[0] - (R + 150)) / GRID); gx <= Math.floor((eye[0] + (R + 150)) / GRID); gx++) {
      for (let gz = Math.floor((eye[2] - (R + 150)) / GRID); gz <= Math.floor((eye[2] + (R + 150)) / GRID); gz++) {
        for (const i of headGrid.get(cellKeyOf(gx, gz)) ?? []) {
          const h = heads[i]
          if (!h) continue
          const dx = h.x - eye[0], dz = h.z - eye[2]
          if (dx * dx + dz * dz > (h.piece ? keepR2 : R2)) continue
          const r = roads.get(h.key)
          if (!r) continue
          const ahead = dx * view.forward[0] + dz * view.forward[2]
          if (ahead < -20 || Math.abs(dx * view.forward[2] - dz * view.forward[0]) > (ahead + 20) * view.tanHalf * 2 + 40) continue
          along(r.p, r.cum, r.len, P)
          const ax = P.tx, az = P.tz, phase = lightFor(junctionOf(r.b), ax, az, t), key = phase
          if (!h.curbed && o.land.top_at) {
            const m0 = o.land.top_at(Math.round(h.x), Math.round(h.z)) & 15
            if (m0 !== 4) {
              if (m0 === 6 || m0 === 12) {
                const rx = -az * sideSign, rz = ax * sideSign
                const isSidewalk = (px: number, pz: number) => { const m = o.land.top_at!(px, pz) & 15; return m !== 6 && m !== 12 && m !== 4 }
                let placed = false
                for (const back of [0, 40, 80, 120, 160]) {
                  for (let step = 4; step <= 130; step += 4) {
                    const px = Math.round(h.x - ax * back + rx * step), pz = Math.round(h.z - az * back + rz * step)
                    if (isSidewalk(px, pz)) {
                      const nx = px + Math.round(rx * 5), nz = pz + Math.round(rz * 5)
                      h.x = isSidewalk(nx, nz) ? nx : px; h.z = isSidewalk(nx, nz) ? nz : pz
                      placed = true
                      break
                    }
                  }
                  if (placed) break
                }
                if (!placed) {
                  for (let rad = 8; rad <= 140 && !placed; rad += 4) {
                    for (let a = 0; a < 16; a++) {
                      const ang = (a * Math.PI * 2) / 16
                      const px = Math.round(h.x + Math.cos(ang) * rad), pz = Math.round(h.z + Math.sin(ang) * rad)
                      if (isSidewalk(px, pz)) {
                        const nx = px + Math.round(Math.cos(ang) * 4), nz = pz + Math.round(Math.sin(ang) * 4)
                        h.x = isSidewalk(nx, nz) ? nx : px; h.z = isSidewalk(nx, nz) ? nz : pz
                        placed = true
                        break
                      }
                    }
                  }
                }
                h.curbed = placed
              } else {
                h.curbed = true
              }
            }
          }
          seen.add(h)
          if (h.shown !== key || !h.piece) {
            h.piece?.destroy()
            const born = headLooks[phase === 'red' ? 0 : phase === 'amber' ? 1 : 2]
            h.piece = o.pieces.add(born, true); h.shown = key; headsShown.add(h)
            const q = hooks.turnOfHead(HEAD_FRONT, Math.atan2(-az, -ax), 0)
            const off = hooks.rotateVec(q, [-HEAD_POLE[0] / HEAD_PER, 0, -HEAD_POLE[1] / HEAD_PER])
            h.piece.pos = [h.x + off[0], feetAt(h.x, h.z) + off[1], h.z + off[2]]
            h.piece.rot = q
            h.piece.cell = 1 / HEAD_PER
          }
        }
      }
    }
    for (const h of headsShown) if (!seen.has(h)) { h.piece?.destroy(); h.piece = null; h.shown = ''; headsShown.delete(h) }
  }

  const clearHeads = () => {
    for (const h of headsShown) { h.piece?.destroy(); h.piece = null; h.shown = '' }
    headsShown.clear()
  }

  // ── Budgeted `roads()` query ───────────────────────────────────────────────
  const roadAsk = { scanned: 0, probed: 0, unknown: 0 }
  let askOut: RoadView[] | null = null, askX = 0, askZ = 0, askR = 0, askBudget = 0, askGen = 0, askAt = 0
  const askTake = (road: Road) => {
    roadAsk.scanned++
    if (road.askGen === askGen) return
    road.askGen = askGen
    if (Math.hypot(road.mx - askX, road.mz - askZ) > askR + road.len / 2) return
    let ok: boolean | null
    if (road.open !== null || road.blocked || (!road.excavatedTunnel && (road.tunnel || road.layer < 0))) ok = hooks.isRoadOpen(road)
    else if (askBudget !== Infinity && road.dryAt !== undefined && askAt - road.dryAt < 1000) ok = false
    else if (roadAsk.probed < askBudget) {
      roadAsk.probed++; hooks.grantProbes(1); ok = hooks.isRoadOpen(road)
      if (road.open === null) road.dryAt = askAt
    } else { roadAsk.unknown++; ok = null }
    if (askBudget === Infinity) {
      askOut!.push({ key: road.key, name: road.way, a: road.a, b: road.b, ctl: road.ctl, lanes: road.lanes, flags: road.flags, next: road.next, line: Array.from(road.p), open: ok })
      return
    }
    const v = road.view ??= { key: road.key, name: road.way, a: road.a, b: road.b, ctl: road.ctl, lanes: road.lanes, flags: road.flags, next: road.next, line: Array.from(road.p), open: ok }
    v.lanes = road.lanes; v.next = road.next; v.open = ok
    askOut!.push(v)
  }
  const askCell = (gx: number, gz: number, gx0: number, gx1: number, gz0: number, gz1: number) => {
    if (gx < gx0 || gx > gx1 || gz < gz0 || gz > gz1) return
    const bucket = roadGrid.get(cellKeyOf(gx, gz))
    if (bucket) for (let i = 0; i < bucket.length; i++) askTake(bucket[i])
  }
  const queryRoads = (x: number, z: number, r: number, probeBudget = Infinity): RoadView[] => {
    const out: RoadView[] = []
    askOut = out; askX = x; askZ = z; askR = r; askBudget = probeBudget; askGen++; askAt = performance.now()
    roadAsk.scanned = 0; roadAsk.probed = 0; roadAsk.unknown = 0
    const gx0 = Math.floor((x - r) / GRID), gx1 = Math.floor((x + r) / GRID), gz0 = Math.floor((z - r) / GRID), gz1 = Math.floor((z + r) / GRID)
    if (probeBudget === Infinity || (gx1 - gx0 + 1) * (gz1 - gz0 + 1) > roadGrid.size) {
      for (const road of roads.values()) askTake(road)
    } else {
      const cx = Math.floor(x / GRID), cz = Math.floor(z / GRID)
      const rings = Math.max(cx - gx0, gx1 - cx, cz - gz0, gz1 - cz)
      for (let d = 0; d <= rings; d++) {
        if (d === 0) { askCell(cx, cz, gx0, gx1, gz0, gz1); continue }
        for (let i = -d; i <= d; i++) { askCell(cx + i, cz - d, gx0, gx1, gz0, gz1); askCell(cx + i, cz + d, gx0, gx1, gz0, gz1) }
        for (let j = 1 - d; j < d; j++) { askCell(cx - d, cz + j, gx0, gx1, gz0, gz1); askCell(cx + d, cz + j, gx0, gx1, gz0, gz1) }
      }
    }
    askOut = null
    return out
  }

  return {
    walkGraph,
    roads,
    roadsFrom,
    roadsTo,
    ways,
    slots,
    takenSlots,
    lines,
    tramLines,
    busPieces,
    layRoutes,
    busRoutes,
    heads,
    headsShown,
    headGrid,
    roadGrid,
    slotGrid,
    trackGrid,
    squares,
    squareRecords,
    junctions,
    blockedRoads,
    ingestErrors,
    roadAsk,
    get index() { return index },
    get trackGen() { return trackGen },
    get lastFrameIngestAt() { return lastFrameIngestAt },
    set lastFrameIngestAt(v: number) { lastFrameIngestAt = v },
    get wantedAt() { return wantedAt },
    set wantedAt(v: number) { wantedAt = v },
    get pendingWarm() { return pendingWarm },
    set pendingWarm(v: readonly [number, number, number] | null) { pendingWarm = v },

    markSlotTaken,
    roadsAroundSlot,
    roadsNearPoint,
    rebuildTrackGrid,
    stepIngest,
    hasPendingIngest: () => Boolean(activeIngest || ingestQueue.length),
    wanted,
    settledAbout,
    askLife,
    junctionOf,
    busyJunction,
    mouthOf,
    runInto,
    railShiftOf,
    laneOff,
    lanePoint,
    inTrack,
    carInTrack,
    inLane,
    queryRoads,
    showHeads,
    clearHeads,

    surfaceFoot,
    groundAt,
    feetAt,
    smoothFeetAt,
    clampPedY,
    changedNear,
    tunnelSurfaceAt,
    bridgeSurfaceAt,
    specialSurfaceAt,
    roadSurfaceAt,
    wheelAt,
    wheelSurfaceAt,
    roadAt,
    hasLoadedGround,
  }
}
