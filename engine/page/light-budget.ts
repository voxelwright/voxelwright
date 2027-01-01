// The lighting budget (#704): how much local light and global light a frame may spend, as the governor's lighting
// quality steps (res-governor.ts `QUALITY_STEPS`: `giHalfRate`, `giFarLean`, `lightsBudget`, `restirOff`, `giOff`) set it.
//
// One owner for these numbers. main.ts sets the budget once a frame (`setLightBudget(lightBudgetFor(...))`) from the
// steps it sheds, and the passes read it where they dispatch, so march.ts passes them nothing new:
//   lights.ts         how many lights the clustered backend stages (`clusterLights`), in which order (`orderByBands`),
//                     and how many the froxel fog takes (`froxelLights`)
//   lights-cluster.ts how many lights one cluster keeps (`perCluster`; every reader of the lists loops that many)
//   gi.ts, gi-world.ts the cascades' re-trace stride (`giStride`), gather rays and SVGF's a-trous passes
//   main.ts           whether ReSTIR-DI runs (`restir` and, by day, `lampsWantRestir`: off, the shading loops the capped cluster lists instead) and
//                     whether GI runs (`gi`: off, the frame is lit as Graphics quality Medium lights it)
// With no step shed the budget is `FULL_LIGHT_BUDGET` and every pass draws exactly what it drew before.
// Strictly erasable TypeScript (Node strips the types): engine/test/light-budget.mjs imports it as it is.

export interface LightBudget {
  /** Lights the clustered backend stages (lights-cluster.ts MAX_CLUSTER_LIGHTS: 512). */
  readonly clusterLights: number
  /** Lights one cluster keeps (lights-cluster.ts MAX_LIGHTS_PER_CLUSTER: 64). The kept ones are the first staged. */
  readonly perCluster: number
  /** Lights the froxel fog scatters (froxel-fog.ts MAX_FROXEL_LIGHTS: 64); each froxel loops every one. */
  readonly froxelLights: number
  /** Whether ReSTIR-DI may run. */
  readonly restir: boolean
  /** Whether the voxel GI may run. */
  readonly gi: boolean
  /** The GI cascades' re-trace stride is multiplied by this for the medium and coarse cascades (1 and 2). */
  readonly giFarStride: number
  /** GI gather rays a re-traced voxel (at most). */
  readonly giGatherRays: number
  /** SVGF a-trous passes (at most). */
  readonly giAtrous: number
}

/** Nothing shed: every pass as it was before the budget (no cap below what the passes allow themselves). */
export const FULL_LIGHT_BUDGET: LightBudget = {
  clusterLights: 512,
  perCluster: 64,
  froxelLights: 64,
  restir: true,
  gi: true,
  giFarStride: 1,
  giGatherRays: 16,
  giAtrous: 8,
}

/**
 * The lean values each step sets. Chosen so a race at night still reads as a lit city: the player's beams, the street
 * lamps along the road ahead and the tunnel's lights rank first and keep their light; what goes is the far, the
 * off-axis and the behind, and the noise the fewer samples leave is carried by a longer history.
 */
export const LEAN = {
  /**
   * `lightsBudget`: 48 lights by importance (a night race stages 88-152), 8 in the fog.
   * Keep `perCluster` at 64 (`FULL_LIGHT_BUDGET.perCluster`, >= `clusterLights`): truncating per cluster below the staged
   * count drops lights inconsistently across `16x9x24` frustum cells and creates square shadow/light seams on streets.
   */
  clusterLights: 48,
  /** `fastShade` (`min`): 20 highest-importance lights (player beams, nearby police/traffic, closest street lamps, #941). */
  fastShadeClusterLights: 20,
  perCluster: 64,
  froxelLights: 8,
  /** `giFarLean`: the medium and coarse cascades re-traced 4 times less often, 4 gather rays, 2 a-trous passes. */
  giFarStride: 4,
  giGatherRays: 4,
  giAtrous: 2,
} as const

/** Which lighting steps are shed (res-governor.ts `QUALITY_STEPS`). */
export interface LightSteps {
  readonly giFarLean: boolean
  readonly lightsBudget: boolean
  readonly restirOff: boolean
  readonly giOff: boolean
  /** Tighter local-light cap on `min` / `fastShade` for integrated GPUs (#941). */
  readonly fastShade?: boolean
}

const made = new Map<number, LightBudget>()
/** The budget the shed steps give (one object for each set of steps, so a frame allocates nothing). */
export function lightBudgetFor(s: LightSteps): LightBudget {
  const key = (s.lightsBudget ? 1 : 0) | (s.restirOff ? 2 : 0) | (s.giFarLean ? 4 : 0) | (s.giOff ? 8 : 0) | (s.fastShade ? 16 : 0)
  let b = made.get(key)
  if (!b) made.set(key, b = key === 0 ? FULL_LIGHT_BUDGET : budgetOf(s))
  return b
}

function budgetOf(s: LightSteps): LightBudget {
  const f = FULL_LIGHT_BUDGET
  return {
    clusterLights: s.fastShade ? LEAN.fastShadeClusterLights : s.lightsBudget ? LEAN.clusterLights : f.clusterLights,
    perCluster: s.lightsBudget || s.fastShade ? LEAN.perCluster : f.perCluster,
    froxelLights: s.lightsBudget || s.fastShade ? LEAN.froxelLights : f.froxelLights,
    restir: !s.restirOff,
    gi: !s.giOff,
    giFarStride: s.giFarLean ? LEAN.giFarStride : f.giFarStride,
    giGatherRays: s.giFarLean ? LEAN.giGatherRays : f.giGatherRays,
    giAtrous: s.giFarLean ? LEAN.giAtrous : f.giAtrous,
  }
}

let current: LightBudget = FULL_LIGHT_BUDGET
/** The budget this frame draws with. */
export const lightBudget = (): LightBudget => current
export function setLightBudget(b: LightBudget): void { current = b }

/**
 * Whether the few lamps lit in full daylight are worth ReSTIR-DI (#2591). One parked car with its lamps on cost 0.5 ms a
 * frame at noon for a light nobody sees beside the sun; without it the shading loops the cluster's lists, which are then
 * all but empty. A tunnel or a hall (`roofed`), dusk and a street full of lamps keep it. `was` is last frame's answer:
 * the way back on is wider than the way off, so a car passing by does not switch it to and fro.
 */
export function lampsWantRestir(count: number, day: number, direct: number, roofed: number, was: boolean): boolean {
  if (count <= 0) return false
  const sunny = Math.min(day, direct) >= (was ? 0.9 : 0.8) && roofed < 0.25
  return !sunny || count > (was ? 24 : 40)
}

/** The largest stride a cascade is re-traced over (the flags carry it in 8 bits). */
export const GI_MAX_STRIDE = 64

/**
 * The stride cascade `cascade` is re-traced over, from the stride asked for (main.ts: 8, or 16 with `giHalfRate`) and
 * the budget's far multiplier. gi.ts (inject) and gi-world.ts (voxelize) both take it from here, so the slices one
 * re-voxelizes are the slices the other re-traces. (Before #704 both clamped at 8, so `giHalfRate`'s 16 did nothing.)
 */
export function giStride(asked: number | undefined, cascade: number, b: LightBudget = current): number {
  const base = Math.max(1, Math.round(asked ?? 1))
  const far = cascade > 0 && base > 1 ? Math.max(1, Math.round(b.giFarStride)) : 1
  return Math.min(GI_MAX_STRIDE, base * far)
}

/**
 * How much a light matters to this frame's picture, from its staged score (priority over distance, lights.ts) and
 * where it is against the view: lights off the side of the screen count for less, and lights over the road ahead
 * (near the line of the look, in front) for more, so a capped budget keeps what lights the racer's way.
 * `vx, vy, vz` is eye to light (cells), `dist` its length, `range` the light's reach, `fx, fy, fz` the unit forward.
 */
const smooth01 = (x: number): number => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x
  return t * t * (3 - 2 * t)
}

export function lightImportance(score: number, vx: number, vy: number, vz: number, dist: number, range: number, fx: number, fy: number, fz: number): number {
  if (!(score > 0)) return 0
  const d = Math.max(dist, 1)
  const ahead = vx * fx + vy * fy + vz * fz
  // How far off the look the light's reach lies, as a cosine: a light whose sphere crosses the view axis counts fully.
  // Smooth Hermite ramps avoid discontinuous rank jumps and lamp pop-in when turning or walking past a street (#3272).
  const off = ahead / d + Math.min(1, range / d)
  const onScreen = 0.25 + 0.75 * smooth01((off + 0.1) / 0.7)
  // Over the road ahead: in front, and within about a carriageway and a pavement (25 m) of the line of the look.
  const sx = vx - fx * ahead, sy = vy - fy * ahead, sz = vz - fz * ahead
  const side = Math.sqrt(sx * sx + sy * sy + sz * sz)
  const corridor = 250 + range * 0.5
  const roadAhead = smooth01((ahead + 40) / 140)
  const roadSide = 1 - smooth01((side - corridor * 0.7) / (corridor * 0.6))
  const road = 1 + 0.5 * roadAhead * roadSide
  return score * onScreen * road
}

/** Bands relative to the brightest: within a quarter, a sixteenth, a sixty-fourth, and the rest. */
const BAND_EDGES = [0.25, 1 / 16, 1 / 64] as const
export const LIGHT_BANDS = BAND_EDGES.length + 1
const starts = new Int32Array(LIGHT_BANDS + 1)

/**
 * Orders the kept candidates (`kept[i]` nonzero for candidate `i`, `count` candidates) by importance band, and within a
 * band by candidate order (the order they were added), into `out`; returns how many. A per-cluster cap keeps the first
 * ones, so the cap keeps the most important; and an order that does not follow small changes of score keeps a light's
 * index from frame to frame, which ReSTIR's temporal reuse needs (restir.ts drops a reservoir whose light index moved).
 * O(count), no allocation: `band` is scratch of `count` entries.
 */
export function orderByBands(kept: Uint8Array, imp: Float32Array, count: number, band: Uint8Array, out: Int32Array): number {
  let top = 0
  for (let i = 0; i < count; i++) if (kept[i] && imp[i] > top) top = imp[i]
  starts.fill(0)
  for (let i = 0; i < count; i++) {
    if (!kept[i]) continue
    const r = top > 0 ? imp[i] / top : 0
    const b = r >= BAND_EDGES[0] ? 0 : r >= BAND_EDGES[1] ? 1 : r >= BAND_EDGES[2] ? 2 : 3
    band[i] = b
    starts[b + 1]++
  }
  for (let b = 1; b <= LIGHT_BANDS; b++) starts[b] += starts[b - 1]
  const n = starts[LIGHT_BANDS]
  for (let i = 0; i < count; i++) if (kept[i]) out[starts[band[i]]++] = i
  return n
}
