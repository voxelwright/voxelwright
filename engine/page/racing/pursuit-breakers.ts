// Pursuit breakers and destructible shortcuts: things beside and over San Francisco's race corridors that a car (or a
// Roar) can knock down onto whoever is behind it, and timber barricades that close an alley until a car smashes them.
//
// Each breaker is made of the engine's own cells, a blueprint built here: a grid in support.rs `Region`'s layout
// (x + w * (z + d * y), kinds as kinds.rs has them, a material in the low four bits and a colour in the high byte),
// each cell labelled as one of the pillars that hold it up or as the mass they hold. Breaking is not scripted: a hit
// cuts the pillars its circle reaches, and only when too few of a mass's pillars are left does it come down. What the
// world does with the cut is the world's (support.rs judges what still stands, bodies.rs moves what falls). What is
// here is what the race needs to know before the world has finished: a rigid-body prediction of the fall (an inverted
// pendulum about the hinge the cut leaves, then a free fall), from which come
//   - a hazard zone that moves with the falling mass, for police and rivals to be taken down by or to steer round,
//   - the crater it leaves on the road for the junction router (`JunctionRouter.addCrater`'s arguments, in cells),
//   - the moment of the smash, for the racing mix (sound/mixer.ts `pursuitBreakerSmash`) and a nitro refill.
// A barricade is the other way round: while it stands the router has its alley closed (`block`), and once smashed it is
// open for the rest of the race, every lap.
//
// Units: world cells (10 to the metre) on the SF realm's frame (x east, z south, y up) unless a name says metres.
// A blueprint's voxels are STEP cells on a side. Placements (sf/races/breakers.json) are in metres, as the corridor
// views are. Allocation: blueprints and breakers allocate when made; what a frame calls (`step`, `hazardAt`,
// `takedowns`) does not. A smash (`hit` or `roar` bringing one down) may: it happens once a breaker.
import type { JunctionRouter } from '../junction-graph.ts'
import { MATRIX, type Mixer, type RacingFlag } from '../sound/mixer.ts'
import { BREAKER_SMASH, mark } from '../pace-probe.ts'

// ── Units and rules ─────────────────────────────────────────────────────────────────────────────────────────────

/** World cells in a metre. */
export const CELLS_PER_M = 10
/**
 * World cells on a side of one blueprint voxel (20 cm). Blueprints are kept coarse so the biggest grid stays under
 * 50K voxels: a denser sculptor belongs in engine/core (AGENTS.md). Stamping a voxel is filling a STEP^3 block.
 */
export const STEP = 2
/** Gravity, cells per second squared. */
const G = 9.81 * CELLS_PER_M
/** Falling mass whose underside is below this many cells above the road can take a car down: a car's roof. */
export const CAR_ROOF = 16
/** Carriageway per lane, metres: the router's half-carriageway is `lanes * 16.5` cells (junction-graph.ts). */
export const LANE_M = 3.3
/** Least gap between a roadside structure's road face and the carriageway, metres. */
export const KERB_GAP_M = 0.3
/** Least clear height over the carriageway under a gantry, metres (15 ft). */
export const GANTRY_CLEARANCE_M = 4.6
/** How far outside the carriageway a gantry's legs stand, metres. */
export const LEG_MARGIN_M = 0.6
/** A fall must land across at least this much carriageway (metres): more than half a car, so a lane is shut. */
export const MIN_BLOCK_M = 2
/** Least distance between two placements, metres. */
export const MIN_SPACING_M = 80
/** What a Roar counts as, in km/h of hit: it clips any pillar in its reach whatever the pillar is. */
export const ROAR_KMH = 60
/** The racing mix's flag a smash pulses, and how long it holds (the mixer's own row is the one owner of the hold). */
export const SMASH_FLAG: RacingFlag = 'pursuitBreakerSmash'
export const SMASH_HOLD_MS = Math.round(MATRIX[SMASH_FLAG].hold * 1000)
/** The fall is predicted in samples this far apart (s), up to this many. */
export const SAMPLE_DT = 1 / 60
export const MAX_SAMPLES = 300
/** How long after it lands a fallen mass can still take a car down, ms (it settles). */
const LETHAL_TAIL_MS = 250

/** The free fall's state on the way into its loop (`simulateFall`). */
const FLY = new Float64Array(6)

// The core's kinds (kinds.rs): a material in the low four bits, a colour in the high byte.
const PLASTER = 9, WOOD = 10, STEEL = 12, ROOFING = 14, LAMP = 15
const grey = (step: number) => 1 + Math.min(14, step)
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)
const kind = (material: number, colour: number) => material | (colour << 8)

// ── Blueprints ──────────────────────────────────────────────────────────────────────────────────────────────────

export type BreakerKind = 'donut' | 'gantry' | 'containers' | 'barricade'
export const BREAKER_KINDS: readonly BreakerKind[] = ['donut', 'gantry', 'containers', 'barricade']
/** How the held mass comes down: rotating over a hinge, straight down, or thrown forward in pieces. */
export type FallMode = 'topple' | 'drop' | 'burst'
/** Where it stands: beside the road (falls across it), over it, or across an alley's mouth. */
export type Mount = 'roadside' | 'over' | 'across'

/** A box of voxels, half-open: [x0, y0, z0, x1, y1, z1]. */
export type Box = readonly [number, number, number, number, number, number]

/** `parts` labels: no cell, or the held mass. A pillar's cells are labelled 1 + its index. */
export const PART_EMPTY = 0
export const PART_HEAD = 255

export interface BreakerGrid {
  /** World cells on a side of a voxel. */
  readonly step: number
  /** Voxels across (x, along the road), up (y) and deep (z, toward the side it falls to or across the road). */
  readonly size: readonly [number, number, number]
  /** Kinds, laid out x + w * (z + d * y) as support.rs `Region` is. */
  readonly cells: Uint16Array
  /** Which part each voxel is (`PART_EMPTY`, 1 + pillar index, `PART_HEAD`). */
  readonly parts: Uint8Array
  /** The voxel whose low corner is the local origin: the foot's middle at ground level. */
  readonly origin: readonly [number, number, number]
}

export interface SupportPillar {
  readonly name: string
  /** Its voxels' box. */
  readonly box: Box
  /** The band a hit clips (bumper height, the road face): cutting it takes the pillar out. */
  readonly weak: Box
  readonly material: number
  /** Least speed of a car hit that clips it, km/h. */
  readonly breakKmh: number
  readonly cells: number
}

export interface FallingMass {
  readonly box: Box
  readonly cells: number
  /** Centre of mass, cells from the origin: x along the road, y up, z toward the fall side. */
  readonly com: readonly [number, number, number]
  /** Half extents of its box, cells. */
  readonly half: readonly [number, number, number]
  /** The pillars it hangs on, and how many of them must stand for it to stay up. */
  readonly heldBy: readonly number[]
  readonly minHeld: number
}

export interface BreakerBlueprint {
  readonly kind: BreakerKind
  readonly title: string
  readonly grid: BreakerGrid
  readonly pillars: readonly SupportPillar[]
  readonly head: FallingMass
  /** Local box round every voxel that is set, cells from the origin. */
  readonly min: readonly [number, number, number]
  readonly max: readonly [number, number, number]
  readonly mount: Mount
  readonly fall: FallMode
  /** The hinge a topple turns on, cells from the origin: [y, z]. */
  readonly hinge: readonly [number, number]
  /** Spin a hit gives a topple, rad/s per m/s of hit. */
  readonly kick: number
  /** Seconds from the cut to the mass moving (the creak: long enough that a gantry falls behind the car). */
  readonly releaseSec: number
  /** Seconds the rubble shuts the road before it is cleared (0: it leaves no crater). */
  readonly rubbleSec: number
  /** Share of a full nitro tank a smash gives back. */
  readonly nitro: number
  /** Whether smashing it opens a way (a barricaded shortcut) rather than shutting one. */
  readonly opens: boolean
}

/** A box of voxels to sculpt in, addressed from a local origin so a model can sit either side of it. */
class Sculpt {
  readonly w: number
  readonly h: number
  readonly d: number
  readonly x0: number
  readonly z0: number
  readonly cells: Uint16Array
  readonly parts: Uint8Array
  constructor(x0: number, x1: number, h: number, z0: number, z1: number) {
    this.x0 = x0; this.z0 = z0; this.w = x1 - x0; this.h = h; this.d = z1 - z0
    this.cells = new Uint16Array(this.w * this.h * this.d)
    this.parts = new Uint8Array(this.w * this.h * this.d)
  }
  put(x: number, y: number, z: number, k: number, part: number): void {
    const gx = x - this.x0, gz = z - this.z0
    if (gx < 0 || y < 0 || gz < 0 || gx >= this.w || y >= this.h || gz >= this.d) return
    const i = gx + this.w * (gz + this.d * y)
    this.cells[i] = k; this.parts[i] = part
  }
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, k: (x: number, y: number, z: number) => number, part: number): void {
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) { const v = k(x, y, z); if (v) this.put(x, y, z, v, part) }
  }
  /** A hollow box: its faces one voxel thick. */
  shell(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, k: (x: number, y: number, z: number) => number, part: number): void {
    this.box(x0, x1, y0, y1, z0, z1, (x, y, z) => (x === x0 || x === x1 - 1 || y === y0 || y === y1 - 1 || z === z0 || z === z1 - 1 ? k(x, y, z) : 0), part)
  }
  /** A round post standing up about (cx, cz). */
  post(cx: number, cz: number, r: number, y0: number, y1: number, k: number, part: number): void {
    const R = Math.ceil(r)
    for (let y = y0; y < y1; y++) for (let z = Math.floor(cz) - R; z <= Math.floor(cz) + R; z++) for (let x = Math.floor(cx) - R; x <= Math.floor(cx) + R; x++) {
      if ((x + 0.5 - cx) ** 2 + (z + 0.5 - cz) ** 2 <= r * r) this.put(x, y, z, k, part)
    }
  }
  grid(): BreakerGrid {
    return { step: STEP, size: [this.w, this.h, this.d], cells: this.cells, parts: this.parts, origin: [-this.x0, 0, -this.z0] }
  }
}

interface Spec {
  kind: BreakerKind
  title: string
  pillars: { name: string; weak: (box: Box) => Box; material: number; breakKmh: number }[]
  minHeld: number
  mount: Mount
  fall: FallMode
  hinge: readonly [number, number]
  kick: number
  releaseSec: number
  rubbleSec: number
  nitro: number
  opens: boolean
}

/** Reads the labelled grid back into pillars and the mass they hold. */
function finish(s: Sculpt, spec: Spec): BreakerBlueprint {
  const grid = s.grid(), [w, h, d] = grid.size, [ox, , oz] = grid.origin
  const n = spec.pillars.length
  const lo = new Int32Array((n + 1) * 3).fill(1 << 30), hi = new Int32Array((n + 1) * 3).fill(-(1 << 30)), count = new Int32Array(n + 1)
  let sx = 0, sy = 0, sz = 0, x0 = w, x1 = 0, z0 = d, z1 = 0, y1 = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const p = grid.parts[x + w * (z + d * y)]
    if (p === PART_EMPTY) continue
    x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); z0 = Math.min(z0, z); z1 = Math.max(z1, z + 1); y1 = Math.max(y1, y + 1)
    const k = p === PART_HEAD ? n : p - 1
    count[k]++
    lo[k * 3] = Math.min(lo[k * 3], x); lo[k * 3 + 1] = Math.min(lo[k * 3 + 1], y); lo[k * 3 + 2] = Math.min(lo[k * 3 + 2], z)
    hi[k * 3] = Math.max(hi[k * 3], x + 1); hi[k * 3 + 1] = Math.max(hi[k * 3 + 1], y + 1); hi[k * 3 + 2] = Math.max(hi[k * 3 + 2], z + 1)
    if (k === n) { sx += x + 0.5; sy += y + 0.5; sz += z + 0.5 }
  }
  const boxOf = (k: number): Box => [lo[k * 3], lo[k * 3 + 1], lo[k * 3 + 2], hi[k * 3], hi[k * 3 + 1], hi[k * 3 + 2]]
  const pillars = spec.pillars.map((p, i): SupportPillar => ({ name: p.name, box: boxOf(i), weak: p.weak(boxOf(i)), material: p.material, breakKmh: p.breakKmh, cells: count[i] }))
  const hb = boxOf(n), m = count[n]
  const head: FallingMass = {
    box: hb, cells: m,
    com: [(sx / m - ox) * STEP, (sy / m) * STEP, (sz / m - oz) * STEP],
    half: [((hb[3] - hb[0]) * STEP) / 2, ((hb[4] - hb[1]) * STEP) / 2, ((hb[5] - hb[2]) * STEP) / 2],
    heldBy: pillars.map((_, i) => i), minHeld: spec.minHeld,
  }
  return {
    kind: spec.kind, title: spec.title, grid, pillars, head,
    min: [(x0 - ox) * STEP, 0, (z0 - oz) * STEP], max: [(x1 - ox) * STEP, y1 * STEP, (z1 - oz) * STEP],
    mount: spec.mount, fall: spec.fall, hinge: spec.hinge, kick: spec.kick, releaseSec: spec.releaseSec,
    rubbleSec: spec.rubbleSec, nitro: spec.nitro, opens: spec.opens,
  }
}

/** The bumper band of a pillar: its voxels below `top` (voxels above ground). */
const band = (top: number) => (b: Box): Box => [b[0], b[1], b[2], b[3], Math.min(b[4], top), b[5]]
/** Bumper height, voxels (1.4 m). */
const BUMPER = 7

/**
 * A giant roadside donut on twin timber stilts: a ring 6 m across, iced on top, standing 7 m up with its weight a
 * little toward the road. Each stilt holds one flank; clip either and the ring topples across the roadway.
 */
export function donutSign(): BreakerBlueprint {
  const R = 11, r = 4, cy = 36, cz = 1
  const s = new Sculpt(-16, 17, cy + R + r + 2, -4, 7)
  const pole = kind(WOOD, hue(2, 9)), band2 = kind(STEEL, grey(10))
  for (const [i, sx] of [[1, -11], [2, 11]] as const) {
    s.post(sx, 0, 1.5, 0, cy, pole, i)
    for (const y of [10, 22]) s.post(sx, 0, 1.6, y, y + 1, band2, i)
  }
  const dough = kind(PLASTER, hue(2, 7)), icing = kind(PLASTER, hue(22, 1)), lit = [kind(LAMP, hue(4, 4)), kind(LAMP, hue(12, 4)), kind(LAMP, hue(20, 4))]
  for (let y = cy - R - r - 1; y <= cy + R + r + 1; y++) for (let z = cz - r - 1; z <= cz + r + 1; z++) for (let x = -R - r - 1; x <= R + r + 1; x++) {
    const px = x + 0.5, py = y + 0.5 - cy, pz = z + 0.5 - cz
    const q = Math.hypot(px, py) - R, dist = Math.hypot(q, pz)
    if (dist > r || dist <= r - 1.25) continue
    // Icing over the top and down the face, with drips; a few lit sprinkles on it.
    const a = Math.atan2(py, px), iced = pz > -1.5 && py > -R * 0.35 + 2.2 * Math.sin(a * 7)
    const sprinkle = iced && ((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) % 23 === 0
    s.put(x, y, z, sprinkle ? lit[Math.abs(x + y) % 3] : iced ? icing : dough, PART_HEAD)
  }
  return finish(s, {
    kind: 'donut', title: 'Giant roadside donut on twin stilts',
    pillars: [0, 1].map((i) => ({ name: i ? 'right stilt' : 'left stilt', weak: band(BUMPER), material: WOOD, breakKmh: 30 })),
    minHeld: 2, mount: 'roadside', fall: 'topple', hinge: [0, 0], kick: 0.05,
    releaseSec: 0.15, rubbleSec: 20, nitro: 0.35, opens: false,
  })
}

/**
 * A neon gantry arch over the road (Chinatown's lit signs, or a builder's scaffold): two steel scaffold legs outside
 * the kerbs, a truss over the road at 4.8 m with a lit sign on its face, a plank deck and crates on top. Clip a leg and
 * truss, sign and crates come down across the whole road, after a creak long enough to land behind the car.
 */
export function neonGantry(spanM = 12): BreakerBlueprint {
  const half = Math.max(10, Math.round((spanM * CELLS_PER_M) / STEP / 2)), under = 24, top = 29
  const s = new Sculpt(-6, 7, top + 7, -half - 1, half + 2)
  const tube = kind(STEEL, grey(6)), chord = kind(STEEL, grey(4)), plank = kind(WOOD, hue(3, 8)), panel = kind(PLASTER, hue(0, 6))
  const neon = [kind(LAMP, hue(0, 4)), kind(LAMP, hue(4, 4)), kind(LAMP, hue(14, 4))]
  for (const [part, zl] of [[1, -half], [2, half]] as const) {
    for (const x of [-4, 4]) s.box(x, x + 1, 0, under, zl, zl + 1, () => tube, part)
    // Cross braces between the leg's two tubes, a zig-zag every 6 voxels.
    for (let y = 2; y < under - 1; y++) { const t = (y % 12) / 12, x = Math.round(-4 + 8 * (t < 0.5 ? 2 * t : 2 - 2 * t)); s.put(x, y, zl, tube, part) }
  }
  // The truss: two chords a side, verticals and diagonals, then the deck, the crates and the sign.
  for (const x of [-4, 4]) for (const y of [under, top]) s.box(x, x + 1, y, y + 1, -half, half + 1, () => chord, PART_HEAD)
  for (let z = -half; z <= half; z++) for (const x of [-4, 4]) {
    if (z % 5 === 0) s.box(x, x + 1, under, top, z, z + 1, () => chord, PART_HEAD)
    else { const y = under + (((z % 5) + 5) % 5); s.put(x, y, z, chord, PART_HEAD); s.put(x, y + 1, z, chord, PART_HEAD) }
  }
  s.box(-4, 5, top + 1, top + 2, -half, half + 1, (x) => (x % 2 ? plank : kind(WOOD, hue(3, 9))), PART_HEAD)
  for (let z = -half + 4, c = 0; z + 4 <= half - 3; z += 11, c++) s.shell(-3 + (c % 2), 1 + (c % 2), top + 2, top + 6, z, z + 4, () => kind(WOOD, hue(4 + c * 5, 8)), PART_HEAD)
  const sw = Math.round(half * 0.7)
  s.box(-5, -4, under, top + 1, -sw, sw, (_, y, z) => (y === under || y === top || z === -sw || z === sw - 1 ? neon[0] : (z + y) % 7 === 0 ? neon[1 + (Math.abs(z) % 2)] : panel), PART_HEAD)
  return finish(s, {
    kind: 'gantry', title: 'Neon gantry arch over the road',
    pillars: [0, 1].map((i) => ({ name: i ? 'right leg' : 'left leg', weak: band(BUMPER), material: STEEL, breakKmh: 40 })),
    minHeld: 2, mount: 'over', fall: 'drop', hinge: [0, 0], kick: 0,
    releaseSec: 0.45, rubbleSec: 15, nitro: 0.3, opens: false,
  })
}

/**
 * A gate of stacked shipping containers on the waterfront: two 2.4 m containers end to end with a walkway between,
 * and a 6 m container across both. Ram a lower one's road face and the stack leans: the upper box goes over into the
 * road on top of whoever follows.
 */
export function containerGate(): BreakerBlueprint {
  const s = new Sculpt(-15, 15, 26, -6, 7)
  const ribs = (base: number) => (x: number, _y: number, z: number) => kind(STEEL, hue(base, (x + z) % 3 === 0 ? 6 : 5))
  s.shell(-15, -3, 0, 13, -6, 6, ribs(0), 1)
  s.shell(3, 15, 0, 13, -6, 6, ribs(13), 2)
  s.shell(-15, 15, 13, 26, -5, 7, ribs(16), PART_HEAD)
  // Twist-lock castings at the upper box's corners, and its doors' rods at the far end.
  for (const x of [-15, 14]) for (const z of [-5, 6]) s.put(x, 13, z, kind(STEEL, grey(12)), PART_HEAD)
  for (const z of [-3, -1, 2, 4]) s.box(14, 15, 14, 25, z, z + 1, () => kind(STEEL, grey(3)), PART_HEAD)
  const face = (b: Box): Box => [b[0], 0, b[5] - 3, b[3], BUMPER, b[5]]
  return finish(s, {
    kind: 'containers', title: 'Stacked shipping container gate',
    pillars: [0, 1].map((i) => ({ name: i ? 'right container' : 'left container', weak: face, material: STEEL, breakKmh: 45 })),
    // Ground hinge at the lower boxes' road-side foot (6 voxels toward the road).
    minHeld: 2, mount: 'roadside', fall: 'topple', hinge: [0, 6 * STEP], kick: 0.06,
    releaseSec: 0.25, rubbleSec: 25, nitro: 0.4, opens: false,
  })
}

// Loose rails and posts, as opposed to a fixed wall. The mover ploughs
// through loose cells at bumper contact, emitting their actual coloured
// fragments and reporting the cuts to the page (solver_step.rs).
export const LOOSE = 16
/** Cross-braced work platform over a temporary striped rail. Its entire
 * frame is loose so a high landing is as real a contact as a low bumper. */
export function looseScaffold(): BreakerBlueprint {
  const s = new Sculpt(-3, 4, 19, -13, 14)
  const pine = kind(WOOD, hue(3, 6)) | LOOSE, shadow = kind(WOOD, hue(2, 9)) | LOOSE
  const stripe = (_x: number, _y: number, z: number) =>
    kind(WOOD, Math.floor((z + 18) / 3) % 2 ? grey(1) : hue(2, 4)) | LOOSE
  // Brace each side bay so the chase camera can follow a car through
  // the opening even before the next world edit reaches the renderer.
  const supports = [-13, -9, 8, 12]
  for (const [i, z] of supports.entries()) {
    for (const x of [-2, 2]) s.box(x, x + 1, 0, 17, z, z + 1, () => shadow, i + 1)
    for (const y of [3, 9, 15]) s.box(-2, 3, y, y + 1, z, z + 1, () => pine, i + 1)
  }
  for (const z of [-13, 8]) for (const y of [1, 9]) for (let i = 0; i < 8; i++) {
    const offset = z + Math.round(i * 4 / 7)
    s.put(1, y + i, offset, pine, PART_HEAD)
    s.put(1, y + 7 - i, offset, pine, PART_HEAD)
  }
  for (const y of [2, 5, 17]) s.box(-3, -2, y, y + 1, -13, 14, stripe, PART_HEAD)
  s.box(-3, 4, 16, 17, -13, 14, () => pine, PART_HEAD)
  s.box(-2, -1, 17, 19, -13, 14, () => shadow, PART_HEAD)
  return finish(s, {
    kind: 'barricade', title: 'Timber scaffold',
    pillars: supports.map((_, i) => ({ name: 'frame ' + i, weak: band(BUMPER), material: WOOD, breakKmh: 12 })),
    minHeld: 3, mount: 'across', fall: 'burst', hinge: [0, 0], kick: 0,
    releaseSec: 0, rubbleSec: 4, nitro: 0.3, opens: false,
  })
}

export function looseTimber(widthM: number, marker = false) {
  const bp = timberBarricade(widthM, marker)
  const cells = bp.grid.cells
  // Preserve the paint. Traffic treats plaster and roofing as a fallen building.
  for (let i = 0; i < cells.length; i++) if (cells[i]) cells[i] = (cells[i] & ~15) | WOOD | LOOSE
  return bp
}

/**
 * A timber construction barricade across an alley's mouth: four posts and three striped planks. It shuts the alley
 * to the router while it stands; any car through it at more than a walking pace smashes it open, for good.
 */
export function timberBarricade(widthM = 4.5, marker = false): BreakerBlueprint {
  const hw = Math.max(4, Math.round((widthM * CELLS_PER_M) / STEP / 2))
  const s = new Sculpt(-2, 2, marker ? 13 : BUMPER + 1, -hw, hw + 1)
  const post = kind(WOOD, hue(3, 9))
  const posts = [-hw, -Math.round(hw / 3), Math.round(hw / 3), hw]
  posts.forEach((z, i) => s.box(0, 1, 0, BUMPER, z, z + 1, () => post, i + 1))
  for (const y of [1, 3, 5]) s.box(-1, 0, y, y + 1, -hw, hw + 1, (_, __, z) => (Math.floor((z + hw) / 3) % 2 ? kind(ROOFING, grey(1)) : kind(PLASTER, hue(2, 4))), PART_HEAD)
  // On a dare the two roadside boards also mark where to start sliding
  // or cross the speed trap. Keep the chevron above the roof of traffic.
  if (marker) s.box(-1, 0, 6, 13, -hw, hw + 1, (_, y, z) => {
    const band = y + Math.floor(Math.abs(z) / 2)
    return band === 10 || band === 11 ? kind(PLASTER, hue(3, 3)) : kind(ROOFING, grey(12))
  }, PART_HEAD)
  return finish(s, {
    kind: 'barricade', title: 'Timber construction barricade',
    pillars: posts.map((_, i) => ({ name: `post ${i + 1}`, weak: (b: Box) => b, material: WOOD, breakKmh: 12 })),
    minHeld: posts.length, mount: 'across', fall: 'burst', hinge: [0, 0], kick: 0,
    releaseSec: 0, rubbleSec: 0, nitro: 0.1, opens: true,
  })
}

// ── Placements ──────────────────────────────────────────────────────────────────────────────────────────────────

export type Corridor = 'embarcadero' | 'broadway' | 'chinatown' | 'financial-district' | 'market' | 'russian-hill'
export const CORRIDORS: readonly Corridor[] = ['embarcadero', 'broadway', 'chinatown', 'financial-district', 'market', 'russian-hill']

/** One breaker in sf/races/breakers.json. */
export interface BreakerPlacement {
  readonly id: string
  readonly kind: BreakerKind
  readonly corridor: Corridor
  readonly title: string
  readonly road: {
    /** The road's name in the street graph. */
    readonly name: string
    /** Direction of travel past it, degrees clockwise from north. */
    readonly bearingDeg: number
    readonly lanes: number
    /** Kerb to kerb of the carriageway it falls on, metres, and the carriageway's middle right of the road line (m). */
    readonly widthM: number
    readonly centreM: number
    /** Where those come from: measured kerbs, or an estimate. */
    readonly edges?: string
  }
  /** The road line's point it stands by, metres (x east, z south) on the realm's frame. */
  readonly at: readonly [number, number]
  /** Its origin right of the road line, metres: positive stands right of travel and falls left, negative the other way. */
  readonly offsetM: number
  /** Street graph layer (0 at grade). */
  readonly layer?: number
  /** Where it is on a map, to catch a swapped axis, a wrong unit or a wrong frame. */
  readonly anchor: { readonly name: string; readonly lat: number; readonly lon: number; readonly radiusM: number }
}

/** The blueprint a placement is built from: a gantry spans the carriageway and its margins, a barricade the alley. */
export function blueprintFor(p: Pick<BreakerPlacement, 'kind' | 'road'>): BreakerBlueprint {
  switch (p.kind) {
    case 'donut': return donutSign()
    case 'gantry': return neonGantry(p.road.widthM + 2 * LEG_MARGIN_M)
    case 'containers': return containerGate()
    case 'barricade': return timberBarricade(p.road.widthM)
  }
}

// ── The fall ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Predicts the held mass's fall once its pillars are cut, from the moment it moves: `out` gets, every `SAMPLE_DT`,
 * its centre's distance along the fall from the hinge (cells), its height (cells) and how far it has turned (rad).
 * A topple is an inverted pendulum about the hinge (the mass's own spin about its centre counted, as a box's) set
 * going by `omega0` rad/s; past level, or for a drop, it falls free; a burst's pieces are thrown at `along0` cells/s
 * and a little up, without turning. Returns
 * the samples written; the last is where it lands (its lowest point on the road).
 */
export function simulateFall(bp: BreakerBlueprint, omega0: number, along0: number, out: Float32Array): number {
  const hy = bp.head.half[1], hz = bp.head.half[2], max = Math.min(MAX_SAMPLES, Math.floor(out.length / 3))
  const per = 16, sub = SAMPLE_DT / per
  let a = 0, y = bp.head.com[1], th = 0, spin = 0, va = 0, vy = 0, n = 0, step = 0
  // Two loops, not one with a phase switch: a velocity first set mid-loop is boxed by V8 on every step (it allocates).
  if (bp.fall === 'topple') {
    const along = bp.head.com[2] - bp.hinge[1], up = bp.head.com[1] - bp.hinge[0]
    const rho = Math.sqrt(along * along + up * up), phi0 = Math.atan2(along, up), k2 = (hy * hy + hz * hz) / 3
    let phi = phi0, omega = omega0
    a = along
    for (; n < max; step++) {
      if (step % per === 0) { out[n * 3] = a; out[n * 3 + 1] = y; out[n * 3 + 2] = th; n++ }
      // Its lowest point: the half height of its box as turned.
      const low = hy * Math.abs(Math.cos(th)) + hz * Math.abs(Math.sin(th))
      if (step > 0 && y <= low) { out[(n - 1) * 3 + 1] = low; return n }
      if (Math.abs(phi) >= Math.PI / 2) break
      omega += ((G * rho * Math.sin(phi)) / (rho * rho + k2)) * sub
      phi += omega * sub
      a = rho * Math.sin(phi); y = bp.hinge[0] + rho * Math.cos(phi); th = phi - phi0
    }
    // Past level it leaves the hinge: free, with the speed it had.
    va = omega * rho * Math.cos(phi); vy = -omega * rho * Math.sin(phi); spin = omega
  } else if (bp.fall === 'burst') { va = along0; vy = 25 }
  // Through a Float64Array so the free fall's loop sees only doubles whichever way it was reached.
  FLY[0] = a; FLY[1] = y; FLY[2] = th; FLY[3] = va; FLY[4] = vy; FLY[5] = spin
  a = FLY[0]; y = FLY[1]; th = FLY[2]; va = FLY[3]; vy = FLY[4]; spin = FLY[5]
  for (; n < max; step++) {
    if (step % per === 0) { out[n * 3] = a; out[n * 3 + 1] = y; out[n * 3 + 2] = th; n++ }
    const low = hy * Math.abs(Math.cos(th)) + hz * Math.abs(Math.sin(th))
    if (step > 0 && y <= low) { out[(n - 1) * 3 + 1] = low; break }
    vy -= G * sub; a += va * sub; y += vy * sub; th += spin * sub
  }
  return n
}

/** Distance along the fall from the hinge to the near and far edges of the landed mass, cells, written to `out`. */
export function landing(bp: BreakerBlueprint, samples: Float32Array, n: number, out: Float64Array): Float64Array {
  const a = samples[(n - 1) * 3], th = samples[(n - 1) * 3 + 2], hy = bp.head.half[1], hz = bp.head.half[2]
  const e = hz * Math.abs(Math.cos(th)) + hy * Math.abs(Math.sin(th))
  out[0] = a - e; out[1] = a + e
  return out
}

// ── Breakers in play ────────────────────────────────────────────────────────────────────────────────────────────

export type BreakerState = 'intact' | 'collapsing' | 'collapsed'
/** `hazardAt`'s answers: nothing, keep clear (it is coming down, or it is down), and it will take a car down. */
export const HAZARD_NONE = 0
export const HAZARD_WARN = 1
export const HAZARD_LETHAL = 2

/** The router's side of breakers: craters for fallen mass, closed edges for a standing barricade. */
export type CraterRouter = Pick<JunctionRouter, 'addCrater' | 'removeCrater' | 'block' | 'collectNear'>

export interface BreakerHooks {
  readonly router?: CraterRouter | null
  /** The racing mix (sound/world.ts `mixer`): a smash pulses `SMASH_FLAG`. */
  readonly mixer?: Pick<Mixer, 'pulse'> | null
  /** A smash's reward to whoever smashed it: `amount` of a full tank. */
  nitro?(by: number, amount: number, breaker: Breaker): void
  /** A pursuer or rival caught under falling mass. */
  takedown?(unit: number, breaker: Breaker): void
}

/** Most edges a barricade closes, and most units one fall takes down. */
const MAX_SEALED = 8, MAX_TAKEN = 32
/** Rim of rubble round a crater (cells) and the seconds it costs to drive through. */
const RIM = 80, RIM_SEC = 4

export class Breaker {
  readonly placement: BreakerPlacement
  readonly blueprint: BreakerBlueprint
  /** Origin (cells), the road's along unit, and the local z unit (toward the fall side, or across the road). */
  readonly ox: number
  readonly oz: number
  readonly ax: number
  readonly az: number
  readonly fx: number
  readonly fz: number
  readonly layer: number
  /** Bounding circle (cells) of the standing breaker, to pass over hits quickly. */
  readonly reach: number
  state: BreakerState = 'intact'
  /** Which pillars are cut (1). */
  readonly cut: Uint8Array
  /** Game clock (ms) of the cut that brought it down, of its moving, landing, and its rubble being cleared. */
  triggeredAt = -1
  releaseAt = -1
  landAt = -1
  clearAt = -1
  /** Who brought it down (the hit's `by`). */
  by = -1
  smashes = 0
  /** The router's crater slot for its rubble (-1 none), and the edges it holds closed while it stands. */
  craterSlot = -1
  readonly sealed = new Int32Array(MAX_SEALED)
  sealedCount = 0
  /** Units it has taken down this fall. */
  readonly taken = new Int32Array(MAX_TAKEN)
  takenCount = 0
  /** The predicted fall (`simulateFall`), its count, and where on the ground it runs: hinge and direction (cells). */
  readonly samples = new Float32Array(MAX_SAMPLES * 3)
  sampleCount = 0
  hingeX = 0
  hingeZ = 0
  dirX = 0
  dirZ = 0
  /** The keep-clear box over the whole fall, laid out as `mass` writes a box (middle, along unit, half lengths). */
  readonly warn = new Float64Array(6)
  private readonly q = new Float64Array(Q_SIZE)

  constructor(placement: BreakerPlacement, blueprint = blueprintFor(placement)) {
    this.placement = placement; this.blueprint = blueprint
    const b = (placement.road.bearingDeg * Math.PI) / 180
    // Along is the bearing (north is -z); right of travel is the bearing turned a quarter clockwise.
    this.ax = Math.sin(b); this.az = -Math.cos(b)
    const rx = Math.cos(b), rz = Math.sin(b)
    const roadside = blueprint.mount === 'roadside', side = roadside && placement.offsetM < 0 ? -1 : 1
    this.fx = roadside ? -side * rx : rx; this.fz = roadside ? -side * rz : rz
    this.ox = placement.at[0] * CELLS_PER_M + placement.offsetM * CELLS_PER_M * rx
    this.oz = placement.at[1] * CELLS_PER_M + placement.offsetM * CELLS_PER_M * rz
    this.layer = placement.layer ?? 0
    const m = blueprint.min, M = blueprint.max
    this.reach = Math.hypot(Math.max(-m[0], M[0]), Math.max(-m[2], M[2]))
    this.cut = new Uint8Array(blueprint.pillars.length)
  }

  /** The pillars still standing that hold the mass. */
  held(): number {
    let n = 0
    const by = this.blueprint.head.heldBy
    for (let k = 0; k < by.length; k++) if (!this.cut[by[k]]) n++
    return n
  }

  /**
   * A hit by a circle of `radius` cells at (x, z) at `kmh` going (dirX, dirZ); `roar` clips whatever it reaches.
   * Cuts each standing pillar whose weak band the circle reaches and the hit is hard enough for; returns whether the
   * mass is now coming down (and starts its fall).
   */
  hit(x: number, z: number, radius: number, kmh: number, dirX: number, dirZ: number, nowMs: number, by: number, roar: boolean): boolean {
    if (this.state !== 'intact') return false
    const dx = x - this.ox, dz = z - this.oz
    if (dx * dx + dz * dz > (this.reach + radius) ** 2) return false
    const lx = dx * this.ax + dz * this.az, lz = dx * this.fx + dz * this.fz
    const ox = this.blueprint.grid.origin[0], oz = this.blueprint.grid.origin[2]
    let cutNow = false
    for (let i = 0; i < this.blueprint.pillars.length; i++) {
      const p = this.blueprint.pillars[i]
      if (this.cut[i] || (!roar && kmh < p.breakKmh)) continue
      const x0 = (p.weak[0] - ox) * STEP, x1 = (p.weak[3] - ox) * STEP, z0 = (p.weak[2] - oz) * STEP, z1 = (p.weak[5] - oz) * STEP
      const cx = lx < x0 ? x0 : lx > x1 ? x1 : lx, cz = lz < z0 ? z0 : lz > z1 ? z1 : lz
      if ((lx - cx) ** 2 + (lz - cz) ** 2 > radius * radius) continue
      this.cut[i] = 1; cutNow = true
    }
    if (!cutNow || this.held() >= this.blueprint.head.minHeld) return false
    this.trigger(nowMs, roar ? ROAR_KMH : kmh, dirX, dirZ, by)
    return true
  }

  private trigger(nowMs: number, kmh: number, dirX: number, dirZ: number, by: number): void {
    const bp = this.blueprint, v = kmh / 3.6, len = Math.hypot(dirX, dirZ) || 1, hx = dirX / len, hz = dirZ / len
    this.state = 'collapsing'; this.by = by; this.triggeredAt = nowMs; this.smashes++
    mark(BREAKER_SMASH)
    this.releaseAt = nowMs + Math.round(bp.releaseSec * 1000)
    this.takenCount = 0
    // Where it falls: a topple over the fall side, a little the way it was hit; a burst the way it was hit.
    const sideways = (hx * this.ax + hz * this.az) * 0.25
    let fx = this.fx, fz = this.fz
    if (bp.fall === 'topple') { fx += this.ax * sideways; fz += this.az * sideways }
    else if (bp.fall === 'burst') { fx = hx; fz = hz }
    const fl = Math.hypot(fx, fz) || 1
    this.dirX = fx / fl; this.dirZ = fz / fl
    const cx = bp.head.com[0], h0 = bp.fall === 'topple' ? bp.hinge[1] : bp.head.com[2]
    this.hingeX = this.ox + cx * this.ax + h0 * this.fx
    this.hingeZ = this.oz + cx * this.az + h0 * this.fz
    this.sampleCount = simulateFall(bp, bp.kick * v, bp.fall === 'burst' ? v * CELLS_PER_M * 0.4 : 0, this.samples)
    this.landAt = this.releaseAt + Math.round((this.sampleCount - 1) * SAMPLE_DT * 1000)
    this.clearAt = bp.rubbleSec > 0 ? this.landAt + Math.round(bp.rubbleSec * 1000) : -1
    // The keep-clear box: from the standing mass to where it lands, as wide as it is and a car's half more.
    const a0 = this.samples[0], hxh = bp.head.half[0], hzh = bp.head.half[2], land = landing(bp, this.samples, this.sampleCount, this.q)
    const near = Math.min(a0 - hzh, land[0]), far = Math.max(a0 + hzh, land[1])
    const w = this.warn
    w[0] = this.hingeX + this.dirX * (near + far) / 2; w[1] = this.hingeZ + this.dirZ * (near + far) / 2
    w[2] = this.dirX; w[3] = this.dirZ; w[4] = (far - near) / 2; w[5] = hxh + 10
  }

  /**
   * Where the falling mass is at `nowMs`, as a box on the ground: writes its middle (x, z), the unit along the fall,
   * its half lengths along it and across, and its underside's height (cells), at `Q_X` to `Q_LOW` of `out`, and
   * returns whether it can take a car down now.
   */
  mass(nowMs: number, out: Float64Array): boolean {
    const bp = this.blueprint, hx = bp.head.half[0], hy = bp.head.half[1], hz = bp.head.half[2], n = this.sampleCount
    if (this.state === 'intact' || n === 0) {
      out[Q_X] = this.ox + bp.head.com[0] * this.ax + bp.head.com[2] * this.fx
      out[Q_Z] = this.oz + bp.head.com[0] * this.az + bp.head.com[2] * this.fz
      out[Q_UX] = this.fx; out[Q_UZ] = this.fz; out[Q_ALONG] = hz; out[Q_ACROSS] = hx; out[Q_LOW] = bp.head.com[1] - hy
      return false
    }
    const t = Math.max(0, nowMs - this.releaseAt) / 1000 / SAMPLE_DT
    const i = Math.min(n - 1, Math.floor(t)), j = Math.min(n - 1, i + 1), f = Math.min(1, t - i)
    const a = this.samples[i * 3] + (this.samples[j * 3] - this.samples[i * 3]) * f
    const y = this.samples[i * 3 + 1] + (this.samples[j * 3 + 1] - this.samples[i * 3 + 1]) * f
    const th = this.samples[i * 3 + 2] + (this.samples[j * 3 + 2] - this.samples[i * 3 + 2]) * f
    const c = Math.abs(Math.cos(th)), s = Math.abs(Math.sin(th))
    out[Q_X] = this.hingeX + this.dirX * a; out[Q_Z] = this.hingeZ + this.dirZ * a; out[Q_UX] = this.dirX; out[Q_UZ] = this.dirZ
    out[Q_ALONG] = hz * c + hy * s; out[Q_ACROSS] = hx; out[Q_LOW] = y - (hy * c + hz * s)
    return bp.fall !== 'burst' && nowMs >= this.releaseAt && nowMs <= this.landAt + LETHAL_TAIL_MS && out[Q_LOW] <= CAR_ROOF
  }

  /** How dangerous the circle at (x, z) of `radius` cells is near this breaker at `nowMs` (`HAZARD_*`). */
  hazardAt(x: number, z: number, radius: number, nowMs: number): number {
    if (this.state === 'intact') return HAZARD_NONE
    const q = this.q
    q[Q_PX] = x; q[Q_PZ] = z
    if (this.mass(nowMs, q) && inBox(q, radius)) return HAZARD_LETHAL
    if (this.state === 'collapsing') { q.set(this.warn); return inBox(q, radius) ? HAZARD_WARN : HAZARD_NONE }
    // Down: its rubble keeps the road shut until it is cleared (a burst leaves only splinters).
    if (this.blueprint.fall === 'burst' || (this.clearAt >= 0 && nowMs >= this.clearAt)) return HAZARD_NONE
    this.mass(this.landAt, q)
    return inBox(q, radius) ? HAZARD_WARN : HAZARD_NONE
  }
}

/**
 * A breaker's blueprint as the world's own cells (#704): every voxel of the 20 cm grid becomes one box of 10 cm cells
 * at its place beside the road, turned to the road's bearing, ready for edits.ts `boxes` (x0, x1, y0, y1, z0, z1, kind
 * each). `groundY` is the street's height under the origin, cells.
 *
 * Why a walk of boxes and not a 10 cm grid: the grids are 736 to 44,460 voxels at 20 cm, under AGENTS.md's 50K line
 * for a dense kernel in TypeScript, but 5,888 to 355,680 cells at 10 cm (a two-lane gantry), past it. The world takes
 * boxes with a kind (the core's `Edit::Boxes`), so the stamp never makes the 10 cm grid: it walks the filled voxels
 * (97 to 3,305) and writes one box each. A box holds every cell within a voxel's half-width (1 cell) of its centre on
 * each axis: 2 x 2 cells across on a quarter turn, where centres fall on cell corners, and 3 x 3 at any other bearing.
 * Neighbouring centres are `STEP` (2) cells apart, so every point between them is within a cell of one of them on both
 * axes, and the boxes leave no hole at any bearing.
 *
 * `kind` replaces every voxel's own (0 takes the breaker back out of the world); `only` keeps the voxels inside a box of
 * the blueprint's (a pillar's weak band: the cut that brings it down).
 */
/** How near a cell's edge (cells) a turned centre may land and still be on it: a quarter turn's arithmetic error. */
const EDGE = 1e-6
export function stampBoxes(b: Pick<Breaker, 'blueprint' | 'ax' | 'az' | 'fx' | 'fz' | 'ox' | 'oz'>, groundY: number, kind?: number, only?: Box): { data: Int32Array; box: [number, number, number, number, number, number] } {
  const g = b.blueprint.grid, [w, h, d] = g.size, [ox, , oz] = g.origin
  let n = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    if (!g.cells[x + w * (z + d * y)]) continue
    if (only && (x < only[0] || y < only[1] || z < only[2] || x >= only[3] || y >= only[4] || z >= only[5])) continue
    n++
  }
  const data = new Int32Array(n * 7)
  const box: [number, number, number, number, number, number] = [1 << 30, 1 << 30, 1 << 30, -(1 << 30), -(1 << 30), -(1 << 30)]
  let i = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = g.cells[x + w * (z + d * y)]
    if (!k) continue
    if (only && (x < only[0] || y < only[1] || z < only[2] || x >= only[3] || y >= only[4] || z >= only[5])) continue
    // The voxel's centre in the breaker's frame (cells): along the road, up, and toward its fall side.
    const lx = (x + 0.5 - ox) * STEP, lz = (z + 0.5 - oz) * STEP
    const cx = b.ox + b.ax * lx + b.fx * lz, cz = b.oz + b.az * lx + b.fz * lz, half = STEP / 2
    const x0 = Math.floor(cx - half + EDGE), x1 = Math.ceil(cx + half - EDGE), z0 = Math.floor(cz - half + EDGE), z1 = Math.ceil(cz + half - EDGE), y0 = groundY + y * STEP
    data[i] = x0; data[i + 1] = x1; data[i + 2] = y0; data[i + 3] = y0 + STEP; data[i + 4] = z0; data[i + 5] = z1
    data[i + 6] = kind ?? k
    if (x0 < box[0]) box[0] = x0
    if (y0 < box[1]) box[1] = y0
    if (z0 < box[2]) box[2] = z0
    if (x1 > box[3]) box[3] = x1
    if (y0 + STEP > box[4]) box[4] = y0 + STEP
    if (z1 > box[5]) box[5] = z1
    i += 7
  }
  return { data, box }
}

// A box on the ground and a point, in one Float64Array: what `mass` writes, then the point asked about. Hot paths pass
// this array rather than its numbers, because a double handed to a call V8 does not inline is boxed (it allocates).
export const Q_X = 0, Q_Z = 1, Q_UX = 2, Q_UZ = 3, Q_ALONG = 4, Q_ACROSS = 5, Q_LOW = 6, Q_PX = 7, Q_PZ = 8
const Q_SIZE = 9

/** Whether a circle of radius r at the point (`Q_PX`, `Q_PZ`) meets the box in `q`. */
function inBox(q: Float64Array, r: number): boolean {
  const dx = q[Q_PX] - q[Q_X], dz = q[Q_PZ] - q[Q_Z], ux = q[Q_UX], uz = q[Q_UZ]
  const u = dx * ux + dz * uz, v = dz * ux - dx * uz
  const du = Math.max(0, Math.abs(u) - q[Q_ALONG]), dv = Math.max(0, Math.abs(v) - q[Q_ACROSS])
  return du * du + dv * dv <= r * r
}

const OVERLAP = new Float64Array(Q_SIZE)
/** Whether a circle at (x, z) of radius r meets the box at (cx, cz) whose along unit is (ux, uz), half lengths ha, hc. */
export function overlaps(x: number, z: number, r: number, cx: number, cz: number, ux: number, uz: number, ha: number, hc: number): boolean {
  const q = OVERLAP
  q[Q_X] = cx; q[Q_Z] = cz; q[Q_UX] = ux; q[Q_UZ] = uz; q[Q_ALONG] = ha; q[Q_ACROSS] = hc; q[Q_PX] = x; q[Q_PZ] = z
  return inBox(q, r)
}

/**
 * Every breaker of a race. The game tells it of hits (`hit`, `roar`) and steps it once a frame (`step`); it tells the
 * router, the racing mix and the nitro tank through its hooks, and answers pursuers and rivals (`hazardAt`,
 * `takedowns`). One per race; `resetRace` stands everything back up for the next.
 */
export class BreakerField {
  readonly breakers: Breaker[]
  readonly hooks: BreakerHooks
  /** Game clock (ms) until which the smash flag is up. */
  smashUntil = -1
  private readonly q = new Float64Array(Q_SIZE)
  private readonly near = new Int32Array(MAX_SEALED)

  constructor(placements: readonly BreakerPlacement[], hooks: BreakerHooks = {}) {
    this.breakers = placements.map((p) => new Breaker(p))
    this.hooks = hooks
  }

  /** Closes each standing barricade's alley on the router. Run at the start of a race (and `resetRace` does). */
  seal(): void {
    const r = this.hooks.router
    if (!r) return
    for (const b of this.breakers) {
      if (!b.blueprint.opens || b.state !== 'intact' || b.sealedCount > 0) continue
      const n = r.collectNear(b.ox, b.oz, b.reach + 10, b.layer, this.near)
      for (let k = 0; k < n && b.sealedCount < MAX_SEALED; k++) { r.block(this.near[k], true); b.sealed[b.sealedCount++] = this.near[k] }
    }
  }

  /** A car's hit: a circle of `radius` cells at (x, z), going `kmh` toward (dirX, dirZ). Returns breakers brought down. */
  hit(x: number, z: number, radius: number, kmh: number, dirX: number, dirZ: number, nowMs: number, by = -1): number {
    return this.strike(x, z, radius, kmh, dirX, dirZ, nowMs, by, false)
  }

  /** A Roar: everything whose weak band is within `radius` cells of (x, z) is clipped, however hard it is. */
  roar(x: number, z: number, radius: number, nowMs: number, by = -1): number {
    return this.strike(x, z, radius, ROAR_KMH, 0, 0, nowMs, by, true)
  }

  private strike(x: number, z: number, radius: number, kmh: number, dirX: number, dirZ: number, nowMs: number, by: number, roar: boolean): number {
    let n = 0
    for (const b of this.breakers) {
      if (!b.hit(x, z, radius, kmh, dirX, dirZ, nowMs, by, roar)) continue
      n++
      this.smashUntil = Math.max(this.smashUntil, nowMs + SMASH_HOLD_MS)
      this.hooks.mixer?.pulse(SMASH_FLAG)
      this.hooks.nitro?.(by, b.blueprint.nitro, b)
      if (b.blueprint.opens) this.open(b)
    }
    return n
  }

  private open(b: Breaker): void {
    const r = this.hooks.router
    if (r) for (let k = 0; k < b.sealedCount; k++) r.block(b.sealed[k], false)
    b.sealedCount = 0
  }

  /** Moves every fall on to `nowMs`: what has landed becomes rubble on the router, and rubble that is cleared leaves it. */
  step(nowMs: number): void {
    const r = this.hooks.router, q = this.q
    for (const b of this.breakers) {
      if (b.state === 'collapsing' && nowMs >= b.landAt) {
        b.state = 'collapsed'
        if (b.blueprint.rubbleSec > 0) {
          b.mass(b.landAt, q)
          const block = Math.max(10, Math.round(Math.min(q[Q_ALONG], q[Q_ACROSS])))
          if (r && b.craterSlot < 0) b.craterSlot = r.addCrater(q[Q_X], q[Q_Z], block, block + RIM, RIM_SEC, b.layer)
        }
      }
      if (b.state === 'collapsed' && b.craterSlot >= 0 && b.clearAt >= 0 && nowMs >= b.clearAt) {
        r?.removeCrater(b.craterSlot)
        b.craterSlot = -1
      }
    }
  }

  /** The worst of every breaker's hazard to a circle at (x, z) of `radius` cells (`HAZARD_*`). */
  hazardAt(x: number, z: number, radius: number, nowMs: number): number {
    let worst = HAZARD_NONE
    for (const b of this.breakers) { const h = b.hazardAt(x, z, radius, nowMs); if (h > worst) worst = h }
    return worst
  }

  /**
   * Units under falling mass at `nowMs`: `count` circles of `radius` cells at (xs[i], zs[i]) named ids[i]. Each unit
   * is taken down at most once per fall. Writes the ids taken now to `out` and returns how many.
   */
  takedowns(nowMs: number, xs: ArrayLike<number>, zs: ArrayLike<number>, ids: ArrayLike<number>, count: number, radius: number, out: Int32Array): number {
    let n = 0
    const q = this.q
    for (const b of this.breakers) {
      if (b.state === 'intact' || !b.mass(nowMs, q)) continue
      for (let i = 0; i < count && n < out.length; i++) {
        const id = ids[i]
        q[Q_PX] = xs[i]; q[Q_PZ] = zs[i]
        if (id === b.by || !inBox(q, radius)) continue
        let seen = false
        for (let k = 0; k < b.takenCount; k++) if (b.taken[k] === id) { seen = true; break }
        if (seen || b.takenCount >= MAX_TAKEN) continue
        b.taken[b.takenCount++] = id
        out[n++] = id
        this.hooks.takedown?.(id, b)
      }
    }
    return n
  }

  /** Whether the racing mix's smash flag is up (it is pulsed on the mixer too, through `hooks.mixer`). */
  smashFlag(nowMs: number): boolean {
    return nowMs < this.smashUntil
  }

  /**
   * A new lap of a circuit: nothing stands back up. Fallen breakers stay down (the world keeps its damage), and a
   * smashed barricade's alley stays open. Returns how many shortcuts are open.
   */
  newLap(): number {
    let open = 0
    for (const b of this.breakers) {
      b.takenCount = 0
      if (b.blueprint.opens && b.state !== 'intact') open++
    }
    return open
  }

  /** A new race: every breaker stands again (the world has grown them back), rubble leaves the router, alleys close. */
  resetRace(): void {
    const r = this.hooks.router
    for (const b of this.breakers) {
      if (b.craterSlot >= 0) r?.removeCrater(b.craterSlot)
      b.craterSlot = -1
      // A barricade still standing keeps its alley shut; one smashed has none shut, and `seal` shuts it again below.
      b.state = 'intact'; b.cut.fill(0); b.triggeredAt = b.releaseAt = b.landAt = b.clearAt = b.by = -1
      b.sampleCount = 0; b.takenCount = 0
    }
    this.smashUntil = -1
    this.seal()
  }
}

// ── The manifest's check ────────────────────────────────────────────────────────────────────────────────────────

export const MANIFEST_SCHEMA = 'voxelwright.pursuit-breakers/1'
export const PLACEMENT_COUNT = 8
const MOUNTS: Readonly<Record<BreakerKind, Mount>> = { donut: 'roadside', gantry: 'over', containers: 'roadside', barricade: 'across' }

export interface BreakerManifest {
  readonly schema: string
  readonly frame: string
  readonly bounds: { readonly lat: readonly [number, number]; readonly lon: readonly [number, number] }
  readonly placements: readonly BreakerPlacement[]
}

export interface PlacementRow {
  readonly id: string
  /** Metres from its anchor; its road face's gap to the carriageway; how much carriageway its fall lands across. */
  readonly awayM: number | null
  readonly gapM: number | null
  readonly blocksM: number | null
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/**
 * Every problem with a breakers manifest, and a row per placement. `project` is the realm's lat/lon to metres
 * (sf/places.mjs `latLonToWorldM`). Checks the coordinates (inside the city's bounds, within the anchor's radius), the
 * orientation (a bearing, a mount that suits the kind), the clearance (a roadside structure stands off the carriageway
 * and a hit at its weakest pillar's breaking speed lands it across at least `MIN_BLOCK_M` of it; a gantry's legs stand
 * outside the kerbs with `GANTRY_CLEARANCE_M` under it; a barricade spans its alley) and the spacing. Nothing is thrown.
 */
export function validateBreakers(doc: BreakerManifest, project: (lat: number, lon: number) => readonly [number, number]): { problems: string[]; rows: PlacementRow[] } {
  const problems: string[] = [], rows: PlacementRow[] = []
  if (!doc || doc.schema !== MANIFEST_SCHEMA) return { problems: [`schema must be "${MANIFEST_SCHEMA}"`], rows }
  if (doc.frame !== '10n4250') problems.push('frame must be "10n4250" (x east of UTM 10N\'s middle meridian, z south of northing 4250 km, metres)')
  const b = doc.bounds
  if (!b || ![b.lat, b.lon].every((r) => Array.isArray(r) && r.length === 2 && r.every(finite) && r[0] < r[1])) return { problems: [...problems, 'bounds needs lat and lon as [min, max]'], rows }
  const corners = [b.lat[0], b.lat[1]].flatMap((lat) => [b.lon[0], b.lon[1]].map((lon) => project(lat, lon)))
  const box = { x0: Math.min(...corners.map((c) => c[0])), x1: Math.max(...corners.map((c) => c[0])), z0: Math.min(...corners.map((c) => c[1])), z1: Math.max(...corners.map((c) => c[1])) }
  const list: readonly BreakerPlacement[] = Array.isArray(doc.placements) ? doc.placements : []
  if (list.length !== PLACEMENT_COUNT) problems.push(`needs exactly ${PLACEMENT_COUNT} placements, has ${list.length}`)
  const ids = new Set<string>(), samples = new Float32Array(MAX_SAMPLES * 3), land = new Float64Array(2)
  for (const p of list) {
    const id = typeof p?.id === 'string' ? p.id : '(no id)'
    const bad = (what: string) => problems.push(`${id}: ${what}`)
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) bad('id must be lower-case words joined by hyphens')
    if (ids.has(id)) bad('id is used twice')
    ids.add(id)
    if (!BREAKER_KINDS.includes(p.kind)) { bad(`kind must be one of ${BREAKER_KINDS.join(', ')}`); continue }
    if (!CORRIDORS.includes(p.corridor)) bad(`corridor must be one of ${CORRIDORS.join(', ')}`)
    if (typeof p.title !== 'string' || !p.title.trim()) bad('needs a title')
    const r = p.road
    if (!r || typeof r.name !== 'string' || !r.name || !finite(r.bearingDeg) || !Number.isInteger(r.lanes) || !finite(r.widthM) || !finite(r.centreM)) { bad('road needs name, bearingDeg, lanes, widthM and centreM'); continue }
    if (!(r.bearingDeg >= 0 && r.bearingDeg < 360)) bad(`bearing ${r.bearingDeg} must be in [0, 360) degrees clockwise from north`)
    if (r.lanes < 1 || r.widthM < r.lanes * LANE_M || r.widthM > 40) bad(`width ${r.widthM} m must hold its ${r.lanes} lanes (${LANE_M} m each) and be at most 40 m`)
    if (!Array.isArray(p.at) || p.at.length !== 2 || !p.at.every(finite)) { bad('at must be [x, z] in metres'); continue }
    const [x, z] = p.at
    if (x < box.x0 || x > box.x1 || z < box.z0 || z > box.z1) bad(`at (${x}, ${z}) is outside San Francisco's box (x ${Math.round(box.x0)}..${Math.round(box.x1)}, z ${Math.round(box.z0)}..${Math.round(box.z1)}): metres, not cells?`)
    if (!finite(p.offsetM)) { bad('offsetM must be a number of metres'); continue }
    let away: number | null = null
    const a = p.anchor
    if (!a || !finite(a.lat) || !finite(a.lon) || !(a.radiusM > 0)) bad('anchor needs lat, lon and radiusM')
    else if (a.lat < b.lat[0] || a.lat > b.lat[1] || a.lon < b.lon[0] || a.lon > b.lon[1]) bad(`anchor ${a.lat}, ${a.lon} is outside San Francisco's bounds`)
    else {
      const [axm, azm] = project(a.lat, a.lon)
      away = Math.hypot(x - axm, z - azm)
      if (away > a.radiusM) bad(`is ${Math.round(away)} m from its anchor "${a.name}" (allowed ${a.radiusM} m)`)
    }
    const bp = blueprintFor(p), side = Math.abs(p.offsetM - r.centreM), halfW = r.widthM / 2
    let gap: number | null = null, blocks: number | null = null
    if (MOUNTS[p.kind] === 'roadside') {
      // Its road face (the most toward the road it reaches) must stand off the kerb; its fall must land on the road.
      gap = side - bp.max[2] / CELLS_PER_M - halfW
      if (gap < KERB_GAP_M) bad(`stands ${gap.toFixed(2)} m off the carriageway; needs ${KERB_GAP_M} m (offsetM is from the road line, right of travel)`)
      const weakest = Math.min(...bp.pillars.map((q) => q.breakKmh))
      const n = simulateFall(bp, bp.kick * (weakest / 3.6), 0, samples), [near, far] = landing(bp, samples, n, land)
      const hinge = side - bp.hinge[1] / CELLS_PER_M
      blocks = Math.min(halfW, hinge - near / CELLS_PER_M) - Math.max(-halfW, hinge - far / CELLS_PER_M)
      if (blocks < MIN_BLOCK_M) bad(`a ${weakest} km/h hit lands it across ${blocks.toFixed(2)} m of carriageway; needs ${MIN_BLOCK_M} m`)
    } else if (MOUNTS[p.kind] === 'over') {
      const legs = bp.pillars.map((q) => Math.min(Math.abs(q.box[2] - bp.grid.origin[2]), Math.abs(q.box[5] - bp.grid.origin[2])) * STEP / CELLS_PER_M)
      gap = Math.min(...legs) - side - halfW
      if (gap < KERB_GAP_M) bad(`a leg stands ${gap.toFixed(2)} m outside the kerb; needs ${KERB_GAP_M} m`)
      const under = (bp.head.box[1] * STEP) / CELLS_PER_M
      if (under < GANTRY_CLEARANCE_M) bad(`clears the road by ${under} m; needs ${GANTRY_CLEARANCE_M} m`)
      blocks = Math.min(r.widthM, (bp.head.half[2] * 2) / CELLS_PER_M)
    } else {
      const span = (bp.head.half[2] * 2) / CELLS_PER_M
      gap = span - r.widthM
      if (gap < 0) bad(`spans ${span} m of a ${r.widthM} m alley`)
      if (r.widthM > 8) bad(`a ${r.widthM} m way is not an alley a barricade can close (at most 8 m)`)
    }
    if ((MOUNTS[p.kind] !== 'roadside') !== (Math.abs(p.offsetM - r.centreM) < 1)) bad(MOUNTS[p.kind] === 'roadside' ? 'a roadside breaker must stand to one side (offsetM)' : `a ${p.kind} stands on the carriageway's middle (offsetM = centreM)`)
    rows.push({ id, awayM: away === null ? null : Math.round(away), gapM: gap === null ? null : Math.round(gap * 100) / 100, blocksM: blocks === null ? null : Math.round(blocks * 100) / 100 })
  }
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const p = list[i], q = list[j]
    if (!Array.isArray(p?.at) || !Array.isArray(q?.at)) continue
    const d = Math.hypot(p.at[0] - q.at[0], p.at[1] - q.at[1])
    if (d < MIN_SPACING_M) problems.push(`${p.id} and ${q.id} are ${Math.round(d)} m apart; needs ${MIN_SPACING_M} m`)
  }
  for (const k of BREAKER_KINDS) if (!list.some((p) => p?.kind === k)) problems.push(`no ${k} is placed`)
  for (const c of CORRIDORS) if (!list.some((p) => p?.corridor === c)) problems.push(`the ${c} corridor has no breaker`)
  return { problems, rows }
}
