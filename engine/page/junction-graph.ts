// Macro road graph and router: San Francisco's roads folded to junctions and the edges between them
// (`engine/bay/junction_graph.py`), searched by an edge-based A* with landmark (ALT) bounds whose weights
// move live with congestion, rain, craters and rubble, and with who is driving.
//
// One search is a few hundred microseconds across the whole city. Every buffer is allocated when the graph is
// read; a route, a crater, a congestion update and a nearest-edge query allocate nothing. Routes are written into
// caller-owned Int32Arrays as macro edge indices; `entryKey(e)` names the `way/a/b` road a car turns onto to start
// edge e, which is how `traffic-ai.ts` (`macroHandoff`) hands a route to the local driving code.

// ── File format (VJG1, written by junction_graph.write_junctions) ─────────────────────────────────────────────────

import { fetchStored } from './stored.ts'

export const J_TUNNEL = 1
export const J_BRIDGE = 2
export const J_ALLEY = 4
/** A destructible shortcut: a car-free carriageway (bollards, planters) or a pedestrian plaza (furniture). */
export const J_SHORTCUT = 8
export const J_PLAZA = 16
export const J_LANES_INFERRED = 32
export const J_UNPAVED = 64
export const J_RAMP = 128
export const J_PASSAGE = 256
export const J_ONEWAY = 512
export const J_CLOSED = 1024

/** Nominal free-flow speed of each speed class, m/s: service, living street, residential, tertiary, secondary,
 * primary, trunk, motorway. */
export const CLASS_SPEED: readonly number[] = [7, 6, 11, 13, 14, 16, 22, 29]

export interface JunctionGraph {
  readonly squares: number
  /** Street-graph road segments folded into these edges. */
  readonly segments: number
  readonly nodeCount: number
  readonly edgeCount: number
  readonly turnCount: number
  /** OSM node id of each junction (exceeds 2^32, so f64). */
  readonly nodeId: Float64Array
  readonly nodeX: Int32Array
  readonly nodeZ: Int32Array
  readonly nodeLayer: Int8Array
  readonly edgeFrom: Uint32Array
  readonly edgeTo: Uint32Array
  /** Length along the road, cells (10 cells = 1 m). */
  readonly edgeLen: Uint32Array
  readonly edgeFirstWay: Uint32Array
  readonly edgeFirstB: Float64Array
  readonly edgeLastWay: Uint32Array
  readonly edgeLastA: Float64Array
  readonly edgeFlags: Uint16Array
  readonly edgeLanes: Uint8Array
  readonly edgeCls: Uint8Array
  readonly turnStart: Uint32Array
  readonly turnTo: Uint32Array
  readonly pointStart: Uint32Array
  readonly pointX: Int32Array
  readonly pointZ: Int32Array
  // Derived when read.
  readonly outStart: Uint32Array
  readonly outEdge: Uint32Array
  readonly inStart: Uint32Array
  readonly inEdge: Uint32Array
  /** Unit direction at each edge's start and end (for turn costs and prediction). */
  readonly startDirX: Float32Array
  readonly startDirZ: Float32Array
  readonly endDirX: Float32Array
  readonly endDirZ: Float32Array
  /** Free-flow seconds at the fastest archetype's speed: the lower bound every live weight stays above. */
  readonly edgeFloor: Float32Array
  /** The edge back the way edge e came (same road, opposite direction), or -1: a car may turn round onto it when
   * every onward edge is closed. */
  readonly reverseOf: Int32Array
  /** Reverse turns: edge e may be reached from turnFrom[turnFromStart[e] .. turnFromStart[e + 1]). */
  readonly turnFromStart: Uint32Array
  readonly turnFrom: Uint32Array
  readonly gridX0: number
  readonly gridZ0: number
  readonly gridW: number
  readonly gridH: number
  readonly gridStart: Uint32Array
  readonly gridEdge: Uint32Array
  readonly nodeIndex: Map<number, number>
}

/** Grid bucket for spatial queries: 100 m. */
export const GRID_CELL = 1000

/** The fastest speed multiplier any archetype drives at; edge floors use it so ALT stays admissible for all. */
export const MAX_SPEED_FACTOR = 1.45

export function readJunctionGraph(src: ArrayBuffer | Uint8Array): JunctionGraph {
  let buf: ArrayBuffer
  if (src instanceof Uint8Array) {
    const copy = new Uint8Array(src.byteLength)
    copy.set(src)
    buf = copy.buffer
  } else buf = src
  const view = new DataView(buf)
  if (buf.byteLength < 32 || view.getUint32(0, true) !== 0x31474a56) throw new Error('junction graph: not a VJG1 file')
  const version = view.getUint32(4, true)
  if (version !== 1) throw new Error(`junction graph: version ${version}, expected 1`)
  const squares = view.getUint32(8, true)
  const n = view.getUint32(12, true), e = view.getUint32(16, true), t = view.getUint32(20, true), p = view.getUint32(24, true)
  const segments = view.getUint32(28, true)
  let at = 32
  const pad = () => { at += (8 - (at & 7)) & 7 }
  const f64 = (count: number) => { const a = new Float64Array(buf, at, count); at += count * 8; pad(); return a }
  const i32 = (count: number) => { const a = new Int32Array(buf, at, count); at += count * 4; pad(); return a }
  const u32 = (count: number) => { const a = new Uint32Array(buf, at, count); at += count * 4; pad(); return a }
  const nodeId = f64(n), edgeFirstB = f64(e), edgeLastA = f64(e)
  const nodeX = i32(n), nodeZ = i32(n)
  const edgeFrom = u32(e), edgeTo = u32(e), edgeLen = u32(e), edgeFirstWay = u32(e), edgeLastWay = u32(e)
  const turnStart = u32(e + 1), turnTo = u32(t), pointStart = u32(e + 1)
  const pointX = i32(p), pointZ = i32(p)
  const edgeFlags = new Uint16Array(buf, at, e); at += e * 2; pad()
  const edgeLanes = new Uint8Array(buf, at, e); at += e; pad()
  const edgeCls = new Uint8Array(buf, at, e); at += e; pad()
  const nodeLayer = new Int8Array(buf, at, n); at += n; pad()
  if (at !== buf.byteLength) throw new Error(`junction graph: ${buf.byteLength - at} bytes unaccounted for`)

  const csr = (key: Uint32Array) => {
    const start = new Uint32Array(n + 1), list = new Uint32Array(e)
    for (let i = 0; i < e; i++) start[key[i] + 1]++
    for (let i = 0; i < n; i++) start[i + 1] += start[i]
    const fill = start.slice(0, n)
    for (let i = 0; i < e; i++) list[fill[key[i]]++] = i
    return [start, list] as const
  }
  const [outStart, outEdge] = csr(edgeFrom)
  const [inStart, inEdge] = csr(edgeTo)

  const startDirX = new Float32Array(e), startDirZ = new Float32Array(e), endDirX = new Float32Array(e), endDirZ = new Float32Array(e)
  const edgeFloor = new Float32Array(e)
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
  for (let i = 0; i < e; i++) {
    const s = pointStart[i], f = pointStart[i + 1] - 1
    let dx = pointX[s + 1] - pointX[s], dz = pointZ[s + 1] - pointZ[s], l = Math.hypot(dx, dz) || 1
    startDirX[i] = dx / l; startDirZ[i] = dz / l
    dx = pointX[f] - pointX[f - 1]; dz = pointZ[f] - pointZ[f - 1]; l = Math.hypot(dx, dz) || 1
    endDirX[i] = dx / l; endDirZ[i] = dz / l
    edgeFloor[i] = edgeLen[i] / 10 / (CLASS_SPEED[edgeCls[i]] * MAX_SPEED_FACTOR)
    for (let k = s; k <= f; k++) {
      if (pointX[k] < minX) minX = pointX[k]
      if (pointX[k] > maxX) maxX = pointX[k]
      if (pointZ[k] < minZ) minZ = pointZ[k]
      if (pointZ[k] > maxZ) maxZ = pointZ[k]
    }
  }
  // Float32 rounds up as often as down; shave the floors so ALT never overestimates.
  for (let i = 0; i < e; i++) edgeFloor[i] *= 0.999

  // Spatial grid: each edge listed in every 100 m bucket its simplified line's bounding box touches.
  const gridX0 = Math.floor(minX / GRID_CELL), gridZ0 = Math.floor(minZ / GRID_CELL)
  const gridW = Math.max(1, Math.floor(maxX / GRID_CELL) - gridX0 + 1), gridH = Math.max(1, Math.floor(maxZ / GRID_CELL) - gridZ0 + 1)
  const gridStart = new Uint32Array(gridW * gridH + 1)
  const eachBucket = (i: number, visit: (b: number) => void) => {
    for (let k = pointStart[i]; k < pointStart[i + 1] - 1; k++) {
      const x0 = Math.floor(Math.min(pointX[k], pointX[k + 1]) / GRID_CELL) - gridX0, x1 = Math.floor(Math.max(pointX[k], pointX[k + 1]) / GRID_CELL) - gridX0
      const z0 = Math.floor(Math.min(pointZ[k], pointZ[k + 1]) / GRID_CELL) - gridZ0, z1 = Math.floor(Math.max(pointZ[k], pointZ[k + 1]) / GRID_CELL) - gridZ0
      for (let gz = z0; gz <= z1; gz++) for (let gx = x0; gx <= x1; gx++) visit(gz * gridW + gx)
    }
  }
  const mark = new Int32Array(gridW * gridH).fill(-1)
  for (let i = 0; i < e; i++) eachBucket(i, (b) => { if (mark[b] !== i) { mark[b] = i; gridStart[b + 1]++ } })
  for (let b = 0; b < gridW * gridH; b++) gridStart[b + 1] += gridStart[b]
  const gridEdge = new Uint32Array(gridStart[gridW * gridH])
  const fill = gridStart.slice(0, gridW * gridH)
  mark.fill(-1)
  for (let i = 0; i < e; i++) eachBucket(i, (b) => { if (mark[b] !== i) { mark[b] = i; gridEdge[fill[b]++] = i } })

  const turnFromStart = new Uint32Array(e + 1), turnFrom = new Uint32Array(t)
  for (let k = 0; k < t; k++) turnFromStart[turnTo[k] + 1]++
  for (let i = 0; i < e; i++) turnFromStart[i + 1] += turnFromStart[i]
  const turnFill = turnFromStart.slice(0, e)
  for (let a = 0; a < e; a++) for (let k = turnStart[a]; k < turnStart[a + 1]; k++) turnFrom[turnFill[turnTo[k]]++] = a

  const reverseOf = new Int32Array(e).fill(-1)
  for (let i = 0; i < e; i++) {
    for (let k = outStart[edgeTo[i]]; k < outStart[edgeTo[i] + 1]; k++) {
      const r = outEdge[k]
      if (edgeFirstWay[r] === edgeLastWay[i] && edgeFirstB[r] === edgeLastA[i]) { reverseOf[i] = r; break }
    }
  }

  const nodeIndex = new Map<number, number>()
  for (let i = 0; i < n; i++) nodeIndex.set(nodeId[i], i)

  return {
    squares, segments, nodeCount: n, edgeCount: e, turnCount: t,
    nodeId, nodeX, nodeZ, nodeLayer, edgeFrom, edgeTo, edgeLen, edgeFirstWay, edgeFirstB, edgeLastWay, edgeLastA,
    edgeFlags, edgeLanes, edgeCls, turnStart, turnTo, pointStart, pointX, pointZ,
    outStart, outEdge, inStart, inEdge, startDirX, startDirZ, endDirX, endDirZ, edgeFloor,
    turnFromStart, turnFrom, reverseOf,
    gridX0, gridZ0, gridW, gridH, gridStart, gridEdge, nodeIndex,
  }
}

/** Iterative Tarjan's strongly connected components over a CSR graph, skipping vertices where `allowed` is 0. */
function strongComponents(n: number, start: Uint32Array, list: Uint32Array, allowed: Uint8Array): Int32Array {
  const index = new Int32Array(n).fill(-1), low = new Int32Array(n), comp = new Int32Array(n).fill(-1)
  const stack = new Int32Array(n), onStack = new Uint8Array(n), callNode = new Int32Array(n), callNext = new Uint32Array(n)
  let counter = 0, sp = 0, cid = 0
  for (let root = 0; root < n; root++) {
    if (index[root] >= 0 || !allowed[root]) continue
    let depth = 0
    callNode[0] = root; callNext[0] = start[root]
    index[root] = low[root] = counter++; stack[sp++] = root; onStack[root] = 1
    while (depth >= 0) {
      const v = callNode[depth]
      if (callNext[depth] < start[v + 1]) {
        const w = list[callNext[depth]++]
        if (!allowed[w]) continue
        if (index[w] < 0) {
          index[w] = low[w] = counter++; stack[sp++] = w; onStack[w] = 1
          depth++; callNode[depth] = w; callNext[depth] = start[w]
        } else if (onStack[w] && index[w] < low[v]) low[v] = index[w]
        continue
      }
      if (low[v] === index[v]) {
        let w: number
        do { w = stack[--sp]; onStack[w] = 0; comp[w] = cid } while (w !== v)
        cid++
      }
      depth--
      if (depth >= 0) { const u = callNode[depth]; if (low[v] < low[u]) low[u] = low[v] }
    }
  }
  return comp
}

// ── Loading the release's graph (#704) ─────────────────────────────────────────────────────────────────────────

/** How long a race waits for the graph before it runs without rivals and police (ms). */
export const JUNCTIONS_WAIT_MS = 15_000
const junctionLoads = new Map<string, Promise<JunctionGraph>>()

/**
 * The junction graph at `url` (the release's `bay/junctions.bin`, sf/build.mjs), fetched and read once: every later
 * call has the same graph. It rejects, saying why, when the file is missing, cannot be read or takes longer than
 * `waitMs`; a failure is not kept, so the next race asks again. Nothing calls this until a race starts, so free roam
 * never fetches the graph (guide/macro-routing.md).
 */
export function loadJunctionGraph(url: string | URL, waitMs = JUNCTIONS_WAIT_MS): Promise<JunctionGraph> {
  const key = String(url)
  let load = junctionLoads.get(key)
  if (!load) {
    load = fetchStored(key, { signal: AbortSignal.timeout(waitMs) }).then(async (r) => {
      if (!r.ok) throw new Error(`junction graph: ${key} answered ${r.status}`)
      return readJunctionGraph(await r.arrayBuffer())
    })
    junctionLoads.set(key, load)
    load.catch(() => { if (junctionLoads.get(key) === load) junctionLoads.delete(key) })
  }
  return load
}

const routerLoads = new Map<string, Promise<JunctionRouter>>()

/** What junction-maker.ts asks for and answers: the graph's file, the router's options, and the graph read with the
 * router's tables built (`JunctionRouter.tables`), or why not. */
export interface JunctionMakerAsk {
  readonly url: string
  readonly waitMs: number
  readonly opts: RouterOptions
  readonly installedFiles?: Record<string, string> | null
}
export type JunctionMakerAnswer = { readonly graph: JunctionGraph; readonly tables: RouterTables } | { readonly error: string }

/** Every buffer under a graph and its tables, once each, for `postMessage`'s transfer list. */
export function junctionBuffers(graph: JunctionGraph, tables?: RouterTables): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>()
  const add = (v: unknown) => { if (ArrayBuffer.isView(v) && v.buffer instanceof ArrayBuffer) seen.add(v.buffer) }
  for (const v of Object.values(graph)) add(v)
  if (tables) for (const v of Object.values(tables)) Array.isArray(v) ? v.forEach(add) : add(v)
  return [...seen]
}

/**
 * The router for the junction graph at `url`, read and built off the page's thread when `worker` makes one
 * (junction-maker.ts): reading the city's graph and measuring its landmark tables takes about half a second and
 * passes some 170 MB through the young generation (test/junction-release.mjs), which the page's thread must not pay
 * during a race. The page's thread only adopts the tables it is sent. Without a worker (Node, or one that fails to
 * start) it builds here and says so. Once made, every later call has the same router; a failure is not kept.
 */
export function loadJunctionRouter(url: string | URL, opts: RouterOptions = {}, worker?: () => Worker, waitMs = JUNCTIONS_WAIT_MS): Promise<JunctionRouter> {
  const key = `${String(url)} ${JSON.stringify(opts)}`
  let load = routerLoads.get(key)
  if (!load) {
    const here = (why: string) => {
      console.warn(`junction graph: the router is built on the page's thread (${why}), a stall of about half a second`)
      return loadJunctionGraph(url, waitMs).then((g) => new JunctionRouter(g, opts))
    }
    let w: Worker | null = null
    try { w = worker ? worker() : null } catch (e) { w = null; console.warn('junction graph: no worker', e) }
    load = !w ? here(worker ? 'the worker did not start' : 'no worker here') : new Promise<JunctionRouter>((resolve, reject) => {
      const made = w!
      made.onmessage = (e: MessageEvent<JunctionMakerAnswer>) => {
        // Defer synchronous worker teardown (~2.7 ms) off the reply microtask so router adoption never stalls a frame (#2855).
        const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback
        if (typeof ric === 'function') ric(() => made.terminate(), { timeout: 1000 })
        else if (typeof setTimeout === 'function') setTimeout(() => made.terminate(), 0)
        else made.terminate()
        const a = e.data
        if ('error' in a) reject(new Error(a.error))
        else resolve(new JunctionRouter(a.graph, { ...opts, tables: a.tables }))
      }
      made.onerror = (e) => { e.preventDefault?.(); made.terminate(); here(`the worker failed: ${e.message}`).then(resolve, reject) }
      const installedFiles = (globalThis as { __vwInstalledCityFiles?: Record<string, string> | null }).__vwInstalledCityFiles ?? null
      made.postMessage({ url: new URL(String(url), typeof location !== 'undefined' ? location.href : undefined).href, waitMs, opts, installedFiles } satisfies JunctionMakerAsk)
    })
    routerLoads.set(key, load)
    load.catch(() => { if (routerLoads.get(key) === load) routerLoads.delete(key) })
  }
  return load
}
// ── Who is driving ──────────────────────────────────────────────────────────────────────────────────────────────

export type MacroArchetype = 'cautious' | 'commuter' | 'assertive' | 'hurried' | 'delivery' | 'emergency' | 'racer' | 'interceptor'
export const MACRO_ARCHETYPES: readonly MacroArchetype[] = ['cautious', 'commuter', 'assertive', 'hurried', 'delivery', 'emergency', 'racer', 'interceptor']

/** How an archetype weighs a road. Multipliers are >= 1 and speeds <= MAX_SPEED_FACTOR so edge floors bound every cost. */
export interface RouteCostProfile {
  /** Multiplier on each class's nominal speed. */
  readonly speed: number
  /** Time multiplier per speed class (service .. motorway), >= 1. */
  readonly classCost: readonly number[]
  /** Time multiplier on alleys (service, living streets, unnamed), >= 1. */
  readonly alley: number
  /** Time multiplier on destructible shortcuts; Infinity forbids them. */
  readonly shortcut: number
  /** Weight on live congestion: a fully congested edge costs (1 + 4 * congestion) times its free time. */
  readonly congestion: number
  /** Weight on rain slickness. */
  readonly rain: number
  /** Weight on crater rim and rubble seconds. */
  readonly rubble: number
  /** Seconds added for a left turn, a right turn and a hairpin (> ~115 degrees). */
  readonly left: number
  readonly right: number
  readonly hairpin: number
  /** Extra time multiplier per lane below two (narrow roads), >= 0. */
  readonly narrow: number
}

const CLASS_FLAT = [1, 1, 1, 1, 1, 1, 1, 1]
export const ROUTE_PROFILES: Readonly<Record<MacroArchetype, RouteCostProfile>> = {
  cautious: { speed: 0.9, classCost: [1.6, 1.5, 1.15, 1.05, 1, 1, 1, 1.05], alley: 2.2, shortcut: Infinity, congestion: 0.8, rain: 1.6, rubble: 1.4, left: 9, right: 3, hairpin: 25, narrow: 0.15 },
  commuter: { speed: 1, classCost: [1.5, 1.4, 1.1, 1.03, 1, 1, 1, 1], alley: 1.8, shortcut: Infinity, congestion: 1, rain: 1.1, rubble: 1.2, left: 6, right: 2, hairpin: 20, narrow: 0.1 },
  assertive: { speed: 1.08, classCost: [1.35, 1.3, 1.05, 1, 1, 1, 1, 1], alley: 1.4, shortcut: Infinity, congestion: 1.1, rain: 0.9, rubble: 1, left: 4, right: 1.5, hairpin: 16, narrow: 0.05 },
  hurried: { speed: 1.15, classCost: [1.25, 1.2, 1.03, 1, 1, 1, 1, 1], alley: 1.2, shortcut: Infinity, congestion: 1.3, rain: 0.8, rubble: 1, left: 3, right: 1, hairpin: 14, narrow: 0.04 },
  delivery: { speed: 0.92, classCost: [1.4, 1.6, 1.25, 1.08, 1, 1, 1, 1], alley: 1.3, shortcut: Infinity, congestion: 1, rain: 1.3, rubble: 1.5, left: 10, right: 3, hairpin: 30, narrow: 0.3 },
  emergency: { speed: 1.3, classCost: [1.2, 1.2, 1.05, 1, 1, 1, 1, 1], alley: 1.25, shortcut: 1.6, congestion: 0.35, rain: 0.7, rubble: 1, left: 2, right: 1, hairpin: 8, narrow: 0.05 },
  racer: { speed: 1.45, classCost: CLASS_FLAT, alley: 1.05, shortcut: 1.15, congestion: 1.6, rain: 0.7, rubble: 1.2, left: 1.4, right: 0.8, hairpin: 6, narrow: 0 },
  interceptor: { speed: 1.4, classCost: CLASS_FLAT, alley: 1.1, shortcut: 1.2, congestion: 0.6, rain: 0.6, rubble: 1, left: 1.2, right: 0.6, hairpin: 4, narrow: 0 },
}

export function archetypeIndex(a: MacroArchetype): number {
  const i = MACRO_ARCHETYPES.indexOf(a)
  if (i < 0) throw new Error(`unknown archetype ${a}`)
  return i
}

/** Surface slickness of an edge in rain, 0..1 (bridge decks, cobbles and plaza pavers, ramps). */
export function slickness(flags: number): number {
  let s = 0.12
  if (flags & J_BRIDGE) s += 0.18
  if (flags & J_UNPAVED) s += 0.35
  if (flags & J_PLAZA) s += 0.25
  if (flags & J_RAMP) s += 0.1
  if (flags & J_TUNNEL) s = 0
  return s
}


// ── Router ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RouterOptions {
  /** Landmarks for ALT bounds (0 for straight-line A*). Default 16. */
  readonly landmarks?: number
  /** Archetypes given their own landmark tables up front (others share the speed-only floor until `prepare`).
   * Default racer, interceptor and emergency: the drivers that route across the city. */
  readonly prepare?: readonly MacroArchetype[]
  /** Craters that may be live at once. Default 256. */
  readonly maxCraters?: number
  /** Unexcavated tunnels are dead ends until opened. Default true. */
  readonly closedTunnels?: boolean
  /** OSM ways of tunnels that are dug and drivable (street.ts `BORE_WAYS`, the Broadway Tunnel): their edges are open
   * however `closedTunnels` is set, as the street opens their roads. */
  readonly openWays?: readonly number[]
  /** Tables measured already (`tables` of a router over the same graph with the same options, junction-maker.ts):
   * adopted as they are, so building the router costs only its scratch. */
  readonly tables?: RouterTables
}

/** What a router measures when it is built (reachability and landmark tables), handed between threads. */
export interface RouterTables {
  readonly reach0: Uint8Array
  readonly reach1: Uint8Array
  readonly landmarkNode: Int32Array
  readonly floorFrom: Float32Array
  readonly floorTo: Float32Array
  /** Per archetype (`MACRO_ARCHETYPES` order), or null where it shares the floor. */
  readonly tableFrom: readonly (Float32Array | null)[]
  readonly tableTo: readonly (Float32Array | null)[]
  /** Optional precomputed per-edge rain slickness transferred from `junction-maker.ts` (#2855). */
  readonly slick?: Float32Array
}

const DEFAULT_PREPARED: readonly MacroArchetype[] = ['racer', 'interceptor', 'emergency']

/** Result codes of `route`. */
export const ROUTE_NONE = -1
export const ROUTE_TOO_LONG = -2
export const ROUTE_BUDGET = -3

// Per-edge reachability bits, for each mode (0: roads only, 1: roads and shortcuts).
const IN_CORE = 1
const TO_CORE = 2
const FROM_CORE = 4
/** Edges a reverse or forward flood looks at before a cratered search is allowed to run to exhaustion. */
const ISOLATION_PROBE = 384

/** Length of segment k of a polyline. (Math.hypot allocates in V8; the router must not.) */
function segLen(px: Int32Array, pz: Int32Array, k: number): number {
  const dx = px[k + 1] - px[k], dz = pz[k + 1] - pz[k]
  return Math.sqrt(dx * dx + dz * dz)
}

export class JunctionRouter {
  readonly graph: JunctionGraph
  /** Live congestion per edge, 0 (free) .. 1 (stopped). Write directly or through `setCongestion`. */
  readonly congestion: Float32Array
  /** Crater rim and rubble seconds per edge (accumulated by `addCrater`). */
  readonly rubble: Float32Array
  /** Craters, wrecks and closures covering each edge; > 0 is impassable. */
  readonly blocked: Uint16Array
  /** Extra seconds per edge while finding alternate lines; zero outside `alternates`. */
  readonly spread: Float32Array
  /** Rain slickness of each edge (`slickness` of its flags). */
  readonly slick: Float32Array
  /** Weather: 0 dry .. 1 downpour. */
  rain = 0
  /** Heuristic weight: 1 finds the fastest route; w > 1 returns one at most w times slower, sooner. The default
   * 1.15 costs under 1% of route time over random SF pairs and halves the slowest searches. */
  weight = 1.15
  /** A search that has expanded this many edges without arriving restarts once at `escalation` times the weight,
   * which bounds the slowest searches (congestion the landmark bounds cannot see). Measured on the SF release with
   * rain, congestion and craters live: p99 about 0.7 ms against 1 ms at 2000 x2, routes on average 8% slower than the
   * fastest and never more than 1.15 x 2.5 = 2.9x. 0 disables it. */
  escalateAfter = 1200
  escalation = 2.5
  /** Edges expanded by the last search (both passes when it escalated), and whether it escalated. */
  expansions = 0
  escalated = false
  /** Result of `nearest`: the edge (-1 for none); `nearT` and `nearDist` hold the fraction along it and distance. */
  nearEdge = -1

  // Doubles live in typed arrays: V8 boxes a double passed to, returned from or stored by code it did not inline,
  // and the search must not allocate. Slots of `f64`:
  private readonly f64 = new Float64Array(12)
  // 0 cost of the last route, 1 nearT, 2 nearDist, 3 nearX, 4 nearZ, 5 query x, 6 query z, 7 query radius,
  // 8 live cost of the edge `live` last looked at, 9 search limit
  private scratchReady = false
  private g!: Float64Array
  private parent!: Int32Array
  private seen!: Uint32Array
  private done!: Uint32Array
  private heapEdge!: Int32Array
  private heapKey!: Float64Array
  private heapSize = 0
  private stampValue = 0
  private nodeBest!: Float64Array
  private nodeSeen!: Uint32Array
  private nodeStamp = 0
  private queue!: Int32Array
  private touched!: Int32Array
  private entryKeys: (string | undefined)[] | null = null
  private blockedCount = 0
  // Craters.
  private readonly craterX: Float64Array
  private readonly craterZ: Float64Array
  private readonly craterBlock: Float32Array
  private readonly craterReach: Float32Array
  private readonly craterSec: Float32Array
  private readonly craterLayer: Int8Array
  private readonly craterLive: Uint8Array
  // Reachability over the turn graph, per mode.
  private readonly reachBits: [Uint8Array, Uint8Array]
  // Landmarks: shared nodes, a speed-only floor table and per-archetype tables.
  private readonly landmarkCount: number
  private readonly landmarkNode: Int32Array
  private readonly floorFrom: Float32Array
  private readonly floorTo: Float32Array
  private readonly tableFrom: (Float32Array | undefined)[]
  private readonly tableTo: (Float32Array | undefined)[]
  private dist!: Float64Array
  private openTunnels: boolean
  /** 1 on edges of a dug tunnel (`RouterOptions.openWays`): open whatever `openTunnels` says. */
  private readonly boreOpen: Uint8Array
  // The profile in use. `pf`: 0 alley, 1 shortcut, 2 4 x congestion weight, 3 rain x rain weight, 4 rubble,
  // 5 left, 6 right, 7 hairpin, 8 1 + narrow, 9 heuristic scale, 10 speed. `pInv`: seconds per cell by class.
  private readonly pf = new Float64Array(11)
  private readonly pInv = new Float64Array(8)
  private readonly pClass = new Float64Array(8)
  private pMode = 0
  private hFrom: Float32Array
  private hTo: Float32Array
  private searchTo = -1
  private pocket = false

  constructor(graph: JunctionGraph, opts: RouterOptions = {}) {
    this.graph = graph
    const e = graph.edgeCount, n = graph.nodeCount
    this.congestion = new Float32Array(e)
    this.rubble = new Float32Array(e)
    this.blocked = new Uint16Array(e)
    this.spread = new Float32Array(e)
    const t = opts.tables
    if (t?.slick && t.slick.length === e) {
      this.slick = t.slick
    } else {
      this.slick = new Float32Array(e)
      for (let i = 0; i < e; i++) this.slick[i] = slickness(graph.edgeFlags[i])
    }
    const maxCraters = opts.maxCraters ?? 256
    this.craterX = new Float64Array(maxCraters)
    this.craterZ = new Float64Array(maxCraters)
    this.craterBlock = new Float32Array(maxCraters)
    this.craterReach = new Float32Array(maxCraters)
    this.craterSec = new Float32Array(maxCraters)
    this.craterLayer = new Int8Array(maxCraters)
    this.craterLive = new Uint8Array(maxCraters)
    this.openTunnels = opts.closedTunnels === false
    this.boreOpen = new Uint8Array(e)
    if (opts.openWays?.length) {
      const ways = new Set(opts.openWays)
      for (let i = 0; i < e; i++) if (ways.has(graph.edgeFirstWay[i]) || ways.has(graph.edgeLastWay[i])) this.boreOpen[i] = 1
    }
    this.landmarkCount = Math.max(0, Math.min(32, opts.landmarks ?? 16))
    this.tableFrom = new Array(MACRO_ARCHETYPES.length)
    this.tableTo = new Array(MACRO_ARCHETYPES.length)
    if (t) {
      if (t.reach0.length !== e || t.landmarkNode.length !== this.landmarkCount || t.floorFrom.length !== this.landmarkCount * n) throw new Error('junction router: the tables were measured for another graph or landmark count')
      this.reachBits = [t.reach0, t.reach1]
      this.landmarkNode = t.landmarkNode
      this.floorFrom = t.floorFrom
      this.floorTo = t.floorTo
      for (let i = 0; i < MACRO_ARCHETYPES.length; i++) { this.tableFrom[i] = t.tableFrom[i] ?? undefined; this.tableTo[i] = t.tableTo[i] ?? undefined }
    } else {
      this.reachBits = [new Uint8Array(e), new Uint8Array(e)]
      this.landmarkNode = new Int32Array(this.landmarkCount)
      this.floorFrom = new Float32Array(this.landmarkCount * n)
      this.floorTo = new Float32Array(this.landmarkCount * n)
    }
    this.hFrom = this.floorFrom
    this.hTo = this.floorTo
    if (!t) {
      this.ensureScratch()
      this.computeReach()
      if (this.landmarkCount) {
        this.pickLandmarks()
        this.measure(-1, this.floorFrom, this.floorTo)
        for (const a of opts.prepare ?? DEFAULT_PREPARED) this.prepare(a)
      }
    }
    this.useProfile(1)
  }

  /** Lazily allocates A* / flood scratch buffers on first search or crater edit so adopting prebuilt
   * `RouterTables` on the main thread avoids ~11 MB of synchronous TypedArray allocation (#2855). */
  private ensureScratch(): void {
    if (this.scratchReady) return
    const g = this.graph, e = g.edgeCount, n = g.nodeCount
    this.g = new Float64Array(e)
    this.parent = new Int32Array(e)
    this.seen = new Uint32Array(e)
    this.done = new Uint32Array(e)
    // Lazy deletion pushes at most once per relaxation: every turn plus every start edge.
    this.heapEdge = new Int32Array(g.turnCount + e + 16)
    this.heapKey = new Float64Array(g.turnCount + e + 16)
    this.nodeBest = new Float64Array(n)
    this.nodeSeen = new Uint32Array(n)
    this.queue = new Int32Array(e)
    this.touched = new Int32Array(e)
    this.dist = new Float64Array(n)
    this.scratchReady = true
  }

  /** The tables this router measured when it was built, to hand to another thread's `new JunctionRouter(graph,
   * { tables })` (junction-maker.ts). They are this router's own arrays, not copies. */
  tables(): RouterTables {
    return {
      reach0: this.reachBits[0], reach1: this.reachBits[1], landmarkNode: this.landmarkNode, floorFrom: this.floorFrom, floorTo: this.floorTo,
      tableFrom: this.tableFrom.map((a) => a ?? null), tableTo: this.tableTo.map((a) => a ?? null),
      slick: this.slick,
    }
  }

  /** Seconds of the last route found. */
  get cost(): number { return this.f64[0] }
  get nearT(): number { return this.f64[1] }
  get nearDist(): number { return this.f64[2] }
  /** Point written by `pointAt`. */
  get nearX(): number { return this.f64[3] }
  get nearZ(): number { return this.f64[4] }

  /** Gives `archetype` its own landmark table (its class, alley and shortcut costs, not only speed): tighter bounds,
   * fewer expansions. About 2.5 MB and 50 ms for 16 landmarks over the city. */
  prepare(archetype: MacroArchetype): void {
    if (!this.landmarkCount) return
    const i = archetypeIndex(archetype), n = this.graph.nodeCount
    const from = this.tableFrom[i] ?? new Float32Array(this.landmarkCount * n)
    const to = this.tableTo[i] ?? new Float32Array(this.landmarkCount * n)
    this.measure(i, from, to)
    this.tableFrom[i] = from
    this.tableTo[i] = to
  }

  /** The `way/a/b` key of the first road of edge e, the road a car turns onto to begin it. Built once per edge. */
  entryKey(e: number): string {
    const g = this.graph
    const keys = (this.entryKeys ??= new Array(g.edgeCount))
    return (keys[e] ??= `${g.edgeFirstWay[e]}/${g.nodeId[g.edgeFrom[e]]}/${g.edgeFirstB[e]}`)
  }

  /** The edge arriving at junction `j` whose last road is `way` from node `a`, or -1. */
  arrivingEdge(j: number, way: number, a: number): number {
    const g = this.graph
    for (let k = g.inStart[j]; k < g.inStart[j + 1]; k++) {
      const e = g.inEdge[k]
      if (g.edgeLastWay[e] === way && g.edgeLastA[e] === a) return e
    }
    return -1
  }

  /** The edge leaving junction `j` whose first road is `way` towards node `b`, or -1. */
  leavingEdge(j: number, way: number, b: number): number {
    const g = this.graph
    for (let k = g.outStart[j]; k < g.outStart[j + 1]; k++) {
      const e = g.outEdge[k]
      if (g.edgeFirstWay[e] === way && g.edgeFirstB[e] === b) return e
    }
    return -1
  }

  /** Junction index of an OSM node, or -1 where the node is not a junction (a bend inside an edge). */
  junctionOf(node: number): number {
    return this.graph.nodeIndex.get(node) ?? -1
  }

  /** Whether edge e lies on the city's core: the largest set of edges that can all reach one another, turn
   * restrictions and closed tunnels respected (with destructible shortcuts when `shortcuts`). */
  inCore(e: number, shortcuts = false): boolean {
    return (this.reachBits[shortcuts ? 1 : 0][e] & IN_CORE) !== 0
  }

  setCongestion(e: number, value: number): void {
    this.congestion[e] = value < 0 ? 0 : value > 1 ? 1 : value
  }

  /** Opens unexcavated tunnels to routing (or closes them again). Re-measures reachability and landmarks: ~0.2 s. */
  setTunnelsOpen(open: boolean): void {
    if (open === this.openTunnels) return
    this.openTunnels = open
    this.computeReach()
    if (!this.landmarkCount) return
    this.measure(-1, this.floorFrom, this.floorTo)
    for (let i = 0; i < MACRO_ARCHETYPES.length; i++) if (this.tableFrom[i]) this.prepare(MACRO_ARCHETYPES[i])
  }

  /** Marks an edge closed (a wreck, a police block) or opens it again; counts nest. */
  block(e: number, closed: boolean): void {
    if (closed) { this.blocked[e]++; this.blockedCount++ } else if (this.blocked[e] > 0) { this.blocked[e]--; this.blockedCount-- }
  }

  // ── Craters and rubble ──

  /**
   * A crater at (x, z) cells. Every edge whose carriageway comes within `blockRadius` of it is impassable, and edges
   * within `reach` pay up to `seconds` of rubble, less with distance. `layer` keeps a crater in the street from
   * closing a deck above it. Returns a slot for `removeCrater`, or -1 when every slot is live.
   */
  addCrater(x: number, z: number, blockRadius: number, reach: number, seconds: number, layer = 0): number {
    let slot = -1
    for (let i = 0; i < this.craterLive.length; i++) if (!this.craterLive[i]) { slot = i; break }
    if (slot < 0) return -1
    this.craterX[slot] = x; this.craterZ[slot] = z
    this.craterBlock[slot] = blockRadius; this.craterReach[slot] = Math.max(reach, blockRadius)
    this.craterSec[slot] = seconds; this.craterLayer[slot] = layer
    this.craterLive[slot] = 1
    this.applyCrater(slot, 1)
    return slot
  }

  removeCrater(slot: number): void {
    if (slot < 0 || slot >= this.craterLive.length || !this.craterLive[slot]) return
    this.applyCrater(slot, -1)
    this.craterLive[slot] = 0
  }

  private applyCrater(slot: number, sign: number): void {
    this.ensureScratch()
    const g = this.graph, q = this.f64
    q[5] = this.craterX[slot]; q[6] = this.craterZ[slot]; q[7] = this.craterReach[slot]
    const count = this.collect(this.craterLayer[slot], this.touched)
    const block = this.craterBlock[slot], reach = this.craterReach[slot]
    for (let k = 0; k < count; k++) {
      const e = this.touched[k]
      this.project(e)
      const d = q[2] - g.edgeLanes[e] * 16.5
      if (d <= block) this.block(e, sign > 0)
      else {
        const add = this.craterSec[slot] * (1 - (d - block) / Math.max(1, reach - block))
        if (add > 0) this.rubble[e] = Math.max(0, this.rubble[e] + sign * add)
      }
    }
  }

  /** Edges whose carriageway (half its lanes either side of the line) comes within r cells of (x, z). */
  collectNear(x: number, z: number, r: number, layer: number, out: Int32Array): number {
    this.f64[5] = x; this.f64[6] = z; this.f64[7] = r
    return this.collect(layer, out)
  }

  private collect(layer: number, out: Int32Array): number {
    const g = this.graph, q = this.f64
    const x = q[5], z = q[6], r = q[7]
    const gx0 = Math.max(0, Math.floor((x - r) / GRID_CELL) - g.gridX0), gx1 = Math.min(g.gridW - 1, Math.floor((x + r) / GRID_CELL) - g.gridX0)
    const gz0 = Math.max(0, Math.floor((z - r) / GRID_CELL) - g.gridZ0), gz1 = Math.min(g.gridH - 1, Math.floor((z + r) / GRID_CELL) - g.gridZ0)
    const stamp = this.nextStamp()
    let count = 0
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const b = gz * g.gridW + gx
      for (let k = g.gridStart[b]; k < g.gridStart[b + 1]; k++) {
        const e = g.gridEdge[k]
        if (this.seen[e] === stamp) continue
        this.seen[e] = stamp
        if (g.nodeLayer[g.edgeFrom[e]] !== layer && g.nodeLayer[g.edgeTo[e]] !== layer) continue
        this.project(e)
        if (q[2] - g.edgeLanes[e] * 16.5 <= r && count < out.length) out[count++] = e
      }
    }
    return count
  }

  /** Distance (cells) from (x, z) to edge e's line; `nearT` becomes the fraction along it. */
  distanceTo(e: number, x: number, z: number): number {
    this.f64[5] = x; this.f64[6] = z
    this.project(e)
    return this.f64[2]
  }

  /** Distance from the query point (f64[5], f64[6]) to edge e into f64[2], the fraction along it into f64[1]. */
  private project(e: number): void {
    const g = this.graph, q = this.f64
    const x = q[5], z = q[6]
    let best = Infinity, bestAlong = 0, along = 0
    for (let k = g.pointStart[e]; k < g.pointStart[e + 1] - 1; k++) {
      const ax = g.pointX[k], az = g.pointZ[k], dx = g.pointX[k + 1] - ax, dz = g.pointZ[k + 1] - az
      const l2 = dx * dx + dz * dz, l = Math.sqrt(l2)
      let t = l2 > 0 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0
      t = t < 0 ? 0 : t > 1 ? 1 : t
      const px = ax + dx * t - x, pz = az + dz * t - z, d = px * px + pz * pz
      if (d < best) { best = d; bestAlong = along + l * t }
      along += l
    }
    q[1] = along > 0 ? bestAlong / along : 0
    q[2] = Math.sqrt(best)
  }

  /** The point at fraction t along edge e, into `nearX` and `nearZ`. */
  pointAt(e: number, t: number): void {
    const g = this.graph, q = this.f64
    let total = 0
    for (let k = g.pointStart[e]; k < g.pointStart[e + 1] - 1; k++) total += segLen(g.pointX, g.pointZ, k)
    let want = total * (t < 0 ? 0 : t > 1 ? 1 : t)
    const last = g.pointStart[e + 1] - 2
    for (let k = g.pointStart[e]; k <= last; k++) {
      const l = segLen(g.pointX, g.pointZ, k)
      if (want <= l || k === last) {
        const f = l > 0 ? Math.min(1, want / l) : 0
        q[3] = g.pointX[k] + (g.pointX[k + 1] - g.pointX[k]) * f
        q[4] = g.pointZ[k] + (g.pointZ[k + 1] - g.pointZ[k]) * f
        return
      }
      want -= l
    }
  }

  /** Nearest edge to (x, z) within `radius` cells on `layer` into `nearEdge`, `nearT` and `nearDist` (and returned).
   * A heading (hx, hz) keeps to edges running that way, so a car snaps to its own side of a two-way street. */
  nearest(x: number, z: number, radius: number, layer = 0, hx = 0, hz = 0): number {
    const s = this.query
    s[0] = x; s[1] = z; s[2] = radius; s[3] = hx; s[4] = hz
    return this.snap(layer)
  }

  /** Where `snap` looks: x, z, radius (cells) and heading x, z. Write it, then call `snap`: a call that passes
   * doubles may box them, so the per-frame snapping of many cars goes through this buffer instead. */
  readonly query = new Float64Array(5)

  /** `nearest` for the point, radius and heading in `query`. */
  snap(layer = 0): number {
    const g = this.graph, q = this.f64, s = this.query
    const x = s[0], z = s[1], radius = s[2], hx = s[3], hz = s[4]
    q[5] = x; q[6] = z
    const gx0 = Math.max(0, Math.floor((x - radius) / GRID_CELL) - g.gridX0), gx1 = Math.min(g.gridW - 1, Math.floor((x + radius) / GRID_CELL) - g.gridX0)
    const gz0 = Math.max(0, Math.floor((z - radius) / GRID_CELL) - g.gridZ0), gz1 = Math.min(g.gridH - 1, Math.floor((z + radius) / GRID_CELL) - g.gridZ0)
    const stamp = this.nextStamp()
    let bestE = -1, bestD = radius, bestT = 0
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const b = gz * g.gridW + gx
      for (let k = g.gridStart[b]; k < g.gridStart[b + 1]; k++) {
        const e = g.gridEdge[k]
        if (this.seen[e] === stamp) continue
        this.seen[e] = stamp
        if (g.nodeLayer[g.edgeFrom[e]] !== layer && g.nodeLayer[g.edgeTo[e]] !== layer) continue
        this.project(e)
        const d = q[2]
        if (d > bestD) continue
        if (hx !== 0 || hz !== 0) {
          // The segment under the point, not the chord, says which way this side of the street runs.
          const s = this.segmentAt(e)
          if ((g.pointX[s + 1] - g.pointX[s]) * hx + (g.pointZ[s + 1] - g.pointZ[s]) * hz < 0) continue
        }
        bestE = e; bestD = d; bestT = q[1]
      }
    }
    this.nearEdge = bestE
    q[1] = bestT
    q[2] = bestE < 0 ? Infinity : bestD
    return bestE
  }

  /** Index of the line segment of edge e at fraction f64[1]. */
  private segmentAt(e: number): number {
    const g = this.graph
    let total = 0
    for (let k = g.pointStart[e]; k < g.pointStart[e + 1] - 1; k++) total += segLen(g.pointX, g.pointZ, k)
    let want = total * this.f64[1]
    for (let k = g.pointStart[e]; k < g.pointStart[e + 1] - 1; k++) {
      want -= segLen(g.pointX, g.pointZ, k)
      if (want <= 0) return k
    }
    return g.pointStart[e + 1] - 2
  }

  // ── Costs ──

  private useProfile(i: number): void {
    const p = ROUTE_PROFILES[MACRO_ARCHETYPES[i]], pf = this.pf
    const speed = Math.min(p.speed, MAX_SPEED_FACTOR)
    pf[0] = Math.max(1, p.alley)
    pf[1] = Math.max(1, p.shortcut)
    this.pMode = pf[1] === Infinity ? 0 : 1
    pf[2] = 4 * p.congestion
    pf[3] = this.rain * p.rain
    pf[4] = p.rubble
    pf[5] = p.left; pf[6] = p.right; pf[7] = p.hairpin
    pf[8] = 1 + p.narrow
    pf[10] = speed
    for (let c = 0; c < 8; c++) {
      this.pClass[c] = Math.max(1, p.classCost[c] ?? 1)
      this.pInv[c] = 1 / (10 * CLASS_SPEED[c] * speed)
    }
    const own = this.tableFrom[i]
    if (own) {
      this.hFrom = own; this.hTo = this.tableTo[i]!; pf[9] = this.weight
    } else {
      // The floor assumes the fastest archetype; a slower one cannot beat floor * MAX / speed.
      this.hFrom = this.floorFrom; this.hTo = this.floorTo; pf[9] = (MAX_SPEED_FACTOR / speed) * this.weight
    }
  }

  /** Static seconds to drive edge e for profile i (-1: the speed-only floor), Infinity where it may not. */
  private staticCost(e: number, i: number): number {
    const g = this.graph, flags = g.edgeFlags[e]
    if (flags & J_TUNNEL && !this.openTunnels && !this.boreOpen[e]) return Infinity
    if (i < 0) return g.edgeFloor[e]
    const p = ROUTE_PROFILES[MACRO_ARCHETYPES[i]]
    let mult = Math.max(1, p.classCost[g.edgeCls[e]] ?? 1)
    if (flags & J_SHORTCUT) {
      if (!(p.shortcut < Infinity)) return Infinity
      mult *= Math.max(1, p.shortcut)
    } else if (flags & J_ALLEY) mult *= Math.max(1, p.alley)
    if (g.edgeLanes[e] < 2) mult *= 1 + p.narrow
    return (g.edgeLen[e] / 10 / (CLASS_SPEED[g.edgeCls[e]] * Math.min(p.speed, MAX_SPEED_FACTOR))) * mult * 0.999
  }

  /** Whether edge f can be driven now by the profile in use; its live seconds go to f64[8]. */
  private live(f: number): boolean {
    const g = this.graph, pf = this.pf
    if (this.blocked[f] > 0) return false
    const flags = g.edgeFlags[f]
    if (flags & J_TUNNEL && !this.openTunnels && !this.boreOpen[f]) return false
    const cls = g.edgeCls[f]
    let mult = this.pClass[cls]
    if (flags & J_SHORTCUT) {
      if (this.pMode === 0) return false
      mult *= pf[1]
    } else if (flags & J_ALLEY) mult *= pf[0]
    if (g.edgeLanes[f] < 2) mult *= pf[8]
    mult *= 1 + pf[2] * this.congestion[f]
    mult *= 1 + pf[3] * this.slick[f]
    this.f64[8] = g.edgeLen[f] * this.pInv[cls] * mult + this.rubble[f] * pf[4] + this.spread[f]
    return true
  }

  /** Live seconds to drive edge e for `archetype`, or Infinity where it cannot be driven now. */
  edgeCost(e: number, archetype: MacroArchetype = 'commuter'): number {
    this.useProfile(archetypeIndex(archetype))
    return this.live(e) ? this.f64[8] : Infinity
  }

  /** Seconds `archetype` adds for turning from edge a onto edge b. */
  turnCost(a: number, b: number, archetype: MacroArchetype = 'commuter'): number {
    this.useProfile(archetypeIndex(archetype))
    return this.turn(a, b)
  }

  private turn(a: number, b: number): number {
    const g = this.graph
    const ax = g.endDirX[a], az = g.endDirZ[a], bx = g.startDirX[b], bz = g.startDirZ[b]
    const dot = ax * bx + az * bz
    if (dot > 0.8) return 0
    if (dot < -0.42) return this.pf[7]
    // x east, z south: a left turn has a negative cross product.
    return ax * bz - az * bx < 0 ? this.pf[5] : this.pf[6]
  }

  // ── Search ──

  private nextStamp(): number {
    if (!this.scratchReady) this.ensureScratch()
    if (++this.stampValue === 0xffffffff) { this.seen.fill(0); this.done.fill(0); this.nodeSeen.fill(0); this.stampValue = 1 }
    return this.stampValue
  }

  private pop(): number {
    const he = this.heapEdge, hk = this.heapKey
    const top = he[0], n = --this.heapSize
    if (n > 0) {
      const e = he[n], key = hk[n]
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= n) break
        if (c + 1 < n && hk[c + 1] < hk[c]) c++
        if (hk[c] >= key) break
        he[i] = he[c]; hk[i] = hk[c]; i = c
      }
      he[i] = e; hk[i] = key
    }
    return top
  }

  /**
   * Relaxes edge f reached from edge `prev` (-1: a start edge with no turn), at the cost so far of `prev` or, for a
   * start edge (`start`), from zero; false when f cannot be driven. Integers in, a boolean out: every double stays
   * local or in a typed array.
   */
  private relax(prev: number, f: number, stamp: number, start: boolean): boolean {
    if (!this.live(f)) return false
    const g = this.graph, pf = this.pf
    let nf = (start ? 0 : this.g[prev]) + this.f64[8]
    if (prev >= 0) {
      const ax = g.endDirX[prev], az = g.endDirZ[prev], bx = g.startDirX[f], bz = g.startDirZ[f]
      const dot = ax * bx + az * bz
      if (dot <= 0.8) nf += dot < -0.42 ? pf[7] : ax * bz - az * bx < 0 ? pf[5] : pf[6]
    }
    if (this.seen[f] === stamp && this.g[f] <= nf) return true
    this.seen[f] = stamp
    this.g[f] = nf
    this.parent[f] = start ? -1 : prev
    let key = nf
    const t = this.searchTo
    if (t >= 0) {
      const v = g.edgeTo[f], L = this.landmarkCount
      let h = 0
      if (L) {
        const n = g.nodeCount, from = this.hFrom, to = this.hTo, end = L * n
        for (let o = 0; o < end; o += n) {
          // d(L,t) - d(L,v) and d(v,L) - d(t,L) both bound d(v,t) from below (triangle inequality).
          const a = from[o + t] - from[o + v], b = to[o + v] - to[o + t]
          if (a > h && a !== Infinity) h = a
          if (b > h && b !== Infinity) h = b
        }
      } else h = Math.sqrt((g.nodeX[v] - g.nodeX[t]) ** 2 + (g.nodeZ[v] - g.nodeZ[t]) ** 2) / (10 * CLASS_SPEED[7] * MAX_SPEED_FACTOR)
      key += h * pf[9]
    }
    let i = this.heapSize++
    const he = this.heapEdge, hk = this.heapKey
    while (i > 0) {
      const p = (i - 1) >> 1
      if (hk[p] <= key) break
      he[i] = he[p]; hk[i] = hk[p]; i = p
    }
    he[i] = f; hk[i] = key
    return true
  }

  /**
   * Fastest route for `archetype` from junction `from` to junction `to`, or, when `afterEdge` >= 0, onward from the
   * end of that edge (so its turn restrictions hold). Writes macro edges into out[offset ..] and returns how many,
   * or ROUTE_NONE (unreachable), ROUTE_TOO_LONG (`out` too short) or ROUTE_BUDGET (`maxExpansions` reached).
   */
  route(from: number, to: number, archetype: MacroArchetype, out: Int32Array, afterEdge = -1, maxExpansions = 1 << 30, offset = 0): number {
    this.useProfile(archetypeIndex(archetype))
    const g = this.graph
    const start = afterEdge >= 0 ? g.edgeTo[afterEdge] : from
    this.expansions = 0
    this.f64[0] = 0
    if (start === to) return 0
    // Static reachability on the turn graph: a start that reaches the city's core and a goal the core reaches are
    // connected; a goal the core cannot reach is only reachable through the start's own pocket, so search that alone.
    const bits = this.reachBits[this.pMode]
    let startToCore = false, goalFromCore = false
    if (afterEdge >= 0) {
      for (let k = g.turnStart[afterEdge]; k < g.turnStart[afterEdge + 1]; k++) if (bits[g.turnTo[k]] & TO_CORE) startToCore = true
    } else {
      for (let k = g.outStart[from]; k < g.outStart[from + 1]; k++) if (bits[g.outEdge[k]] & TO_CORE) startToCore = true
    }
    for (let k = g.inStart[to]; k < g.inStart[to + 1]; k++) if (bits[g.inEdge[k]] & FROM_CORE) goalFromCore = true
    this.pocket = startToCore && !goalFromCore
    // Craters can cut a goal or a start off; flood a few hundred edges around each before searching the city for it.
    if (this.blockedCount > 0 && this.cutOff(start, to)) return ROUTE_NONE
    this.f64[9] = Infinity
    this.escalated = false
    const first = this.escalateAfter > 0 && this.escalateAfter < maxExpansions ? this.escalateAfter : maxExpansions
    const n = this.search(start, to, afterEdge, out, offset, first)
    if (n !== ROUTE_BUDGET || first === maxExpansions) return n
    const spent = this.expansions
    this.escalated = true
    this.pf[9] *= this.escalation
    const m = this.search(start, to, afterEdge, out, offset, maxExpansions - spent)
    this.expansions += spent
    return m
  }

  /**
   * True when craters leave junction `to` unreachable from junction `from` within a small flood from either end. The
   * floods follow every open edge between junctions, ignoring turn rules, so they over-reach and "cut off" is only
   * claimed when it is certain; anything they cannot settle in ISOLATION_PROBE edges goes to the search.
   */
  private cutOff(from: number, to: number): boolean {
    const g = this.graph, q = this.queue
    // Backward from the goal.
    let stamp = this.nextStamp(), head = 0, tail = 0
    for (let k = g.inStart[to]; k < g.inStart[to + 1]; k++) {
      const e = g.inEdge[k]
      if (this.live(e)) { this.seen[e] = stamp; q[tail++] = e }
    }
    while (head < tail) {
      const e = q[head++], u = g.edgeFrom[e]
      if (u === from) return false
      if (tail >= ISOLATION_PROBE) break
      for (let k = g.inStart[u]; k < g.inStart[u + 1]; k++) {
        const p = g.inEdge[k]
        if (this.seen[p] !== stamp && this.live(p)) { this.seen[p] = stamp; q[tail++] = p }
      }
    }
    if (head === tail) return true
    // Forward from the start.
    stamp = this.nextStamp(); head = 0; tail = 0
    for (let k = g.outStart[from]; k < g.outStart[from + 1]; k++) {
      const e = g.outEdge[k]
      if (this.live(e)) { this.seen[e] = stamp; q[tail++] = e }
    }
    while (head < tail) {
      const e = q[head++], w = g.edgeTo[e]
      if (w === to) return false
      if (tail >= ISOLATION_PROBE) break
      for (let k = g.outStart[w]; k < g.outStart[w + 1]; k++) {
        const f = g.outEdge[k]
        if (this.seen[f] !== stamp && this.live(f)) { this.seen[f] = stamp; q[tail++] = f }
      }
    }
    return head === tail
  }

  /**
   * No allowed way on from edge e can be driven (cratered, closed, a shortcut this driver may not take): like
   * traffic's anti-deadlock, the car takes any open exit from the junction, turning round or against a turn rule,
   * rather than waiting forever.
   */
  private escape(e: number, stamp: number, start: boolean): void {
    const g = this.graph, v = g.edgeTo[e], bits = this.reachBits[this.pMode], pocket = this.pocket
    for (let k = g.outStart[v]; k < g.outStart[v + 1]; k++) {
      const f = g.outEdge[k]
      if (this.done[f] !== stamp && !(pocket && bits[f] & IN_CORE)) this.relax(e, f, stamp, start)
    }
  }

  /** Searches from `from` (or onward from `afterEdge`) to `to`, or, with `to` = -1, every junction within the limit
   * in f64[9] seconds. */
  private search(from: number, to: number, afterEdge: number, out: Int32Array, offset: number, maxExpansions: number): number {
    const g = this.graph
    const stamp = this.nextStamp()
    this.heapSize = 0
    this.searchTo = to
    const bits = this.reachBits[this.pMode], pocket = this.pocket
    if (afterEdge >= 0) {
      let onward = false
      for (let k = g.turnStart[afterEdge]; k < g.turnStart[afterEdge + 1]; k++) {
        const f = g.turnTo[k]
        if (pocket && bits[f] & IN_CORE) onward = true
        else if (this.relax(afterEdge, f, stamp, true)) onward = true
      }
      if (!onward) this.escape(afterEdge, stamp, true)
    } else {
      for (let k = g.outStart[from]; k < g.outStart[from + 1]; k++) {
        const f = g.outEdge[k]
        if (!(pocket && bits[f] & IN_CORE)) this.relax(-1, f, stamp, true)
      }
    }
    const gs = this.g, parent = this.parent, done = this.done, limit = this.f64[9]
    const trackNodes = to < 0
    while (this.heapSize > 0) {
      const e = this.pop()
      if (done[e] === stamp) continue
      done[e] = stamp
      if (gs[e] > limit) break
      const v = g.edgeTo[e]
      if (trackNodes && (this.nodeSeen[v] !== stamp || gs[e] < this.nodeBest[v])) { this.nodeSeen[v] = stamp; this.nodeBest[v] = gs[e] }
      if (v === to) {
        this.f64[0] = gs[e]
        let len = 0
        for (let x = e; x >= 0; x = parent[x]) len++
        if (offset + len > out.length) return ROUTE_TOO_LONG
        let i = offset + len
        for (let x = e; x >= 0; x = parent[x]) out[--i] = x
        return len
      }
      if (++this.expansions > maxExpansions) return ROUTE_BUDGET
      let onward = false
      for (let k = g.turnStart[e]; k < g.turnStart[e + 1]; k++) {
        const f = g.turnTo[k]
        if (done[f] === stamp || (pocket && bits[f] & IN_CORE)) { onward = true; continue }
        if (this.relax(e, f, stamp, false)) onward = true
      }
      if (!onward) this.escape(e, stamp, false)
    }
    return to < 0 ? 0 : ROUTE_NONE
  }

  /**
   * Seconds for `archetype` to reach every junction within `horizon` seconds of junction `from` (or of the end of
   * `afterEdge`). Read them with `reachSeconds(node)` until the next search.
   */
  reach(from: number, archetype: MacroArchetype, horizon: number, afterEdge = -1): void {
    this.ensureScratch()
    this.useProfile(archetypeIndex(archetype))
    this.pocket = false
    this.expansions = 0
    this.f64[9] = horizon
    const start = afterEdge >= 0 ? this.graph.edgeTo[afterEdge] : from
    this.search(start, -1, afterEdge, this.queue, 0, 1 << 30)
    this.nodeStamp = this.stampValue
    this.nodeSeen[start] = this.stampValue
    this.nodeBest[start] = 0
  }

  reachSeconds(node: number): number {
    return this.scratchReady && this.nodeSeen[node] === this.nodeStamp ? this.nodeBest[node] : Infinity
  }

  /** Seconds a stored route costs now for `archetype` (Infinity once any edge on it is blocked). */
  routeCost(route: Int32Array, start: number, end: number, archetype: MacroArchetype): number {
    this.useProfile(archetypeIndex(archetype))
    let c = 0
    for (let i = start; i < end; i++) {
      if (!this.live(route[i])) return Infinity
      c += this.f64[8]
      if (i > start) c += this.turn(route[i - 1], route[i])
    }
    return c
  }

  /**
   * Up to `k` distinct lines from `from` (or the end of `afterEdge`) to `to`: the fastest, then each next fastest
   * once edges already used cost `spreadFactor` more (searched at weight `altWeight`, as they are second choices).
   * Route i is out[starts[i] .. starts[i + 1]). A line sharing more than `maxShare` of its length with the lines
   * before it is skipped. Returns how many were found.
   */
  alternates(from: number, to: number, archetype: MacroArchetype, k: number, out: Int32Array, starts: Int32Array, afterEdge = -1, spreadFactor = 0.6, maxShare = 0.8, altWeight = 1.5): number {
    this.ensureScratch()
    const g = this.graph, weight = this.weight
    let found = 0, used = 0, touched = 0
    starts[0] = 0
    for (let attempt = 0; attempt < k * 2 && found < k && found + 1 < starts.length; attempt++) {
      this.weight = attempt ? Math.max(weight, altWeight) : weight
      const n = this.route(from, to, archetype, out, afterEdge, 1 << 30, used)
      if (n <= 0) break
      let shared = 0, total = 0
      for (let i = used; i < used + n; i++) {
        const e = out[i]
        total += g.edgeLen[e]
        if (this.spread[e] > 0) shared += g.edgeLen[e]
      }
      for (let i = used; i < used + n; i++) {
        const e = out[i]
        if (this.spread[e] === 0 && touched < this.touched.length) this.touched[touched++] = e
        if (this.live(e)) this.spread[e] += this.f64[8] * spreadFactor
      }
      if (found > 0 && shared > total * maxShare) continue
      used += n
      starts[++found] = used
    }
    this.weight = weight
    for (let i = 0; i < touched; i++) this.spread[this.touched[i]] = 0
    return found
  }

  // ── Reachability and landmarks (built when the graph is read or tunnels change, never while routing) ──

  private computeReach(): void {
    this.ensureScratch()
    const g = this.graph, e = g.edgeCount
    for (let mode = 0; mode < 2; mode++) {
      const allowed = new Uint8Array(e)
      for (let i = 0; i < e; i++) {
        const f = g.edgeFlags[i]
        allowed[i] = (f & J_TUNNEL && !this.openTunnels && !this.boreOpen[i]) || (mode === 0 && f & J_SHORTCUT) ? 0 : 1
      }
      const comp = strongComponents(e, g.turnStart, g.turnTo, allowed)
      const size = new Map<number, number>()
      let core = -1, coreSize = 0
      for (let i = 0; i < e; i++) {
        if (comp[i] < 0) continue
        const s = (size.get(comp[i]) ?? 0) + 1
        size.set(comp[i], s)
        if (s > coreSize) { coreSize = s; core = comp[i] }
      }
      const bits = this.reachBits[mode]
      bits.fill(0)
      const flood = (bit: number, start: Uint32Array, list: Uint32Array) => {
        let tail = 0
        for (let i = 0; i < e; i++) if (comp[i] === core) { bits[i] |= bit; this.queue[tail++] = i }
        for (let head = 0; head < tail; head++) {
          const x = this.queue[head]
          for (let k = start[x]; k < start[x + 1]; k++) {
            const y = list[k]
            if (allowed[y] && !(bits[y] & bit)) { bits[y] |= bit; this.queue[tail++] = y }
          }
        }
      }
      flood(FROM_CORE, g.turnStart, g.turnTo)
      flood(TO_CORE, g.turnFromStart, g.turnFrom)
      for (let i = 0; i < e; i++) if (comp[i] === core) bits[i] |= IN_CORE
    }
  }

  private pickLandmarks(): void {
    // Farthest-point landmarks among junctions on the core, starting from the one farthest from its centre.
    const g = this.graph, n = g.nodeCount, bits = this.reachBits[1]
    const core = new Uint8Array(n)
    for (let e = 0; e < g.edgeCount; e++) if (bits[e] & IN_CORE) core[g.edgeFrom[e]] = 1
    let cx = 0, cz = 0, cnt = 0
    for (let v = 0; v < n; v++) if (core[v]) { cx += g.nodeX[v]; cz += g.nodeZ[v]; cnt++ }
    cx /= Math.max(1, cnt); cz /= Math.max(1, cnt)
    const minD = new Float64Array(n).fill(Infinity)
    let pick = 0, far = -1
    for (let v = 0; v < n; v++) if (core[v]) { const d = Math.hypot(g.nodeX[v] - cx, g.nodeZ[v] - cz); if (d > far) { far = d; pick = v } }
    for (let l = 0; l < this.landmarkCount; l++) {
      this.landmarkNode[l] = pick
      let next = pick, best = -1
      for (let v = 0; v < n; v++) {
        if (!core[v]) continue
        const d = Math.hypot(g.nodeX[v] - g.nodeX[pick], g.nodeZ[v] - g.nodeZ[pick])
        if (d < minD[v]) minD[v] = d
        if (minD[v] > best) { best = minD[v]; next = v }
      }
      pick = next
    }
  }

  /** Landmark distances over static costs of profile i (-1: the speed-only floor), forward and backward. */
  private measure(i: number, from: Float32Array, to: Float32Array): void {
    this.ensureScratch()
    const g = this.graph, n = g.nodeCount
    const cost = new Float64Array(g.edgeCount)
    for (let e = 0; e < g.edgeCount; e++) cost[e] = this.staticCost(e, i)
    const heapNode = this.heapEdge, heapKey = this.heapKey, dist = this.dist
    for (let l = 0; l < this.landmarkCount; l++) {
      for (const forward of [true, false]) {
        dist.fill(Infinity)
        const src = this.landmarkNode[l]
        dist[src] = 0
        let size = 1
        heapNode[0] = src; heapKey[0] = 0
        const start = forward ? g.outStart : g.inStart, list = forward ? g.outEdge : g.inEdge, far = forward ? g.edgeTo : g.edgeFrom
        while (size > 0) {
          const v = heapNode[0], d = heapKey[0]
          const ln = heapNode[--size], lk = heapKey[size]
          let j = 0
          for (;;) { let c = 2 * j + 1; if (c >= size) break; if (c + 1 < size && heapKey[c + 1] < heapKey[c]) c++; if (heapKey[c] >= lk) break; heapNode[j] = heapNode[c]; heapKey[j] = heapKey[c]; j = c }
          if (size > 0) { heapNode[j] = ln; heapKey[j] = lk }
          if (d > dist[v]) continue
          for (let k = start[v]; k < start[v + 1]; k++) {
            const e = list[k], c = cost[e]
            if (c === Infinity) continue
            const w = far[e], nd = d + c
            if (nd < dist[w]) {
              dist[w] = nd
              let x = size++
              while (x > 0) { const p = (x - 1) >> 1; if (heapKey[p] <= nd) break; heapNode[x] = heapNode[p]; heapKey[x] = heapKey[p]; x = p }
              heapNode[x] = w; heapKey[x] = nd
            }
          }
        }
        const out = forward ? from : to, o = l * n
        // Round towards zero bounds in f32 so a stored distance never exceeds the true one.
        for (let v = 0; v < n; v++) out[o + v] = dist[v] === Infinity ? Infinity : Math.fround(dist[v] * 0.9999)
      }
    }
  }
}
