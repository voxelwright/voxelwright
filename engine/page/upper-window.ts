// #1562 — #1443-compliant seeded upper-story parallax ray-box shader & deterministic lazy voxel room materializer.
//
// Strict #1443 boundary:
//   - ONLY sealed upper-story glass cells tagged by Rust (`GLASS`, not `POLISHED`, colour index `242..=247`)
//     ever enter the parallax path or trigger upper-story room materialization.
//   - Street-level shopfronts (`ci = 248, 254, 255`), walk-in interiors (`DISPLAY_PANE = (248<<8)|128|11`,
//     `GLASS_CLR = (11<<8)|11`), and ground-floor windows (`floor == 0`) NEVER satisfy `isSealedUpperWindowKind`
//     and remain 100% real breakable voxels at all times.
//
// Zero-mismatch deterministic parity:
//   - Both the GPU ~15-line parallax ray-box shader (`UPPER_WINDOW_PARALLAX_WGSL`) and the CPU lazy voxel
//     room builder (`buildUpperRoomEdit`) derive room depth, wall/floor palette, blind/curtain layout,
//     ceiling light layout, furniture silhouettes, and night lighting from the exact same `upperRoomSeed(buildingId, floor, bay)`
//     bit layout.
import { rows as editRows, type Edit } from './edits.ts'
import { palette } from './palette.ts'
import { NIGHT_LIFT, NIGHT_LIFT_FALLOFF, NIGHT_LIFT_UP, NIGHT_LIFT_WALL } from './style.ts'

/** Lowest GLASS colour index reserved for sealed upper-story parallax windows (242 = unlit, 243..247 = lit). */
export const UPPER_WINDOW_CI_MIN = 242
/** Highest GLASS colour index reserved for sealed upper-story parallax windows. */
export const UPPER_WINDOW_CI_MAX = 247
/** Plain non-parallax unlit window GLASS colour index (used for ground-floor & breached/materialized surviving panes). */
export const WINDOW_UNLIT_CI = 248

/** Diagnostic / A-B switch: `?upperparallax=0` disables upper-story parallax ray-box shading (for GPU cost measurement). */
export const UPPER_PARALLAX_ON = new URLSearchParams(globalThis.location?.search ?? '').get('upperparallax') !== '0'

/** Fallback world-grid room cell dimensions used for distant L1+ skyline towers (> 64 m) and non-Bay test towers. */
export const FALLBACK_BAY_W = 24
export const FALLBACK_BAY_H = 30

// Material & colour helpers matching engine/core/src/kinds.rs
const PLASTER = 9
const WOOD = 10
const GLASS = 11
const STEEL = 12
const LAMP = 15
const grey = (step: number) => 1 + Math.min(14, Math.max(0, step))
const colour = (hue: number, tone: number) => 16 + (hue % 24) * 10 + (tone % 10)
const kindOf = (mat: number, ci: number) => (mat & 15) | ((ci & 255) << 8)

/**
 * Hard `#1443` eligibility check on a packed 16-bit voxel `kind`.
 * Returns true ONLY for sealed upper-story panes (`GLASS`, unpolished, `ci` in `242..=247`).
 * Strictly false for `DISPLAY_PANE`, `GLASS_CLR`, `glassStock`, street-level shops (`248, 254, 255`),
 * ground-floor residential (`248..=253`), and breached/materialized surviving panes (`248`).
 */
export function isSealedUpperWindowKind(kind: number): boolean {
  const mat = kind & 15
  const polished = (kind & 128) !== 0
  const ci = (kind >>> 8) & 255
  return mat === GLASS && !polished && ci >= UPPER_WINDOW_CI_MIN && ci <= UPPER_WINDOW_CI_MAX
}

/**
 * Deterministic 23-bit non-zero room seed from `(buildingId, floor, bay)`.
 * Matches the WGSL `upperRoomSeed(buildingId, floor, bay)` bit-for-bit.
 */
export function upperRoomSeed(buildingId: number, floor: number, bay: number): number {
  const b = buildingId | 0
  const f = floor | 0
  const y = bay | 0
  let h = (Math.imul(b, 0x9e3779b1) ^ Math.imul(f, 0x85ebca6b) ^ Math.imul(y, 0xc2b2ae35)) >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x7feb352d) >>> 0
  h ^= h >>> 15
  h = Math.imul(h, 0x846ca68b) >>> 0
  h ^= h >>> 16
  const s = h & 0x7fffff
  return s === 0 ? 1 : s
}

/** Canonical fallback `(buildingId, floor, bay)` when a sealed upper window is outside `wall_planes` (L1+ or non-Bay tests). */
export function fallbackUpperCoords(wx: number, wy: number, wz: number, nx: number, nz: number): {
  buildingId: number
  floor: number
  bay: number
  u: number
  v: number
  bayStartAlong: number
  floorY: number
} {
  // Tangent matches WGSL `vec2f(n.z, -n.x)` on cardinal normals.
  const tx = nz
  const tz = -nx
  const along = wx * tx + wz * tz
  const bx = Math.floor(wx / 128)
  const bz = Math.floor(wz / 128)
  const buildingId = (((Math.imul(bx, 73856093) ^ Math.imul(bz, 19349663)) >>> 0) & 0x7fffff) || 1
  const floor = Math.floor(wy / FALLBACK_BAY_H)
  const bay = Math.floor(along / FALLBACK_BAY_W)
  const bayStartAlong = bay * FALLBACK_BAY_W
  const floorY = floor * FALLBACK_BAY_H
  const u = Math.min(0.999, Math.max(0.0, (along - bayStartAlong) / FALLBACK_BAY_W))
  const v = Math.min(0.999, Math.max(0.0, (wy - floorY) / FALLBACK_BAY_H))
  return { buildingId, floor, bay, u, v, bayStartAlong, floorY }
}

/** Normalized room box `[u0, u1, v0, v1, w0, w1]` in `[0, 1]^3` (`u` left->right, `v` floor->ceil, `w` glass->back). */
export interface RoomBox {
  readonly u0: number
  readonly u1: number
  readonly v0: number
  readonly v1: number
  readonly w0: number
  readonly w1: number
  readonly kind: number
  readonly role: 'furniture' | 'lamp' | 'art' | 'door'
}

export interface UpperRoomSpec {
  readonly seed: number
  readonly litStyle: number
  readonly depthClass: number
  /** Desired interior room depth in 10 cm cells (`24`, `32`, `40`, or `48`). */
  readonly depthCells: number
  readonly wallPalette: number
  readonly wallKind: number
  readonly floorKind: number
  readonly ceilKind: number
  readonly blindLayout: number
  /** Blind drop height in normalized `v` (`0..1`, `1.0` = fully open) for top-down blinds/shades. */
  readonly blindDrop: number
  readonly ceilingLayout: number
  readonly furnitureLayout: number
  /** Normalized `[u0, u1, w0, w1]` boxes of ceiling light panels. */
  readonly ceilingLights: readonly (readonly [number, number, number, number])[]
  /** Deterministic furniture / interior prop boxes matching the parallax silhouettes 1:1. */
  readonly props: readonly RoomBox[]
  /** Warm night emission RGB tint (linear) and power matching `windowGlow`. */
  readonly lampTint: readonly [number, number, number]
  readonly lampPower: number
  /** Voxel `LAMP` kind for ceiling light voxels when `litStyle > 0`. */
  readonly lampKind: number
}

const DEPTH_BY_CLASS = [24, 32, 40, 48] as const

const WALL_PALETTES = [
  { wall: kindOf(PLASTER, colour(3, 0)), floor: kindOf(WOOD, colour(2, 7)), ceil: kindOf(PLASTER, grey(1)) },
  { wall: kindOf(PLASTER, colour(10, 0)), floor: kindOf(WOOD, colour(2, 9)), ceil: kindOf(PLASTER, grey(1)) },
  { wall: kindOf(PLASTER, grey(3)), floor: kindOf(PLASTER, grey(8)), ceil: kindOf(PLASTER, grey(2)) },
  { wall: kindOf(PLASTER, colour(2, 1)), floor: kindOf(WOOD, colour(2, 8)), ceil: kindOf(PLASTER, grey(1)) },
] as const

const LIT_STYLES: readonly { power: number; tint: readonly [number, number, number]; lampCi: number }[] = [
  { power: 0.0, tint: [0.0, 0.0, 0.0], lampCi: grey(1) },
  { power: 0.45, tint: [1.0, 0.64, 0.30], lampCi: colour(2, 1) },
  { power: 0.68, tint: [1.0, 0.68, 0.36], lampCi: colour(3, 1) },
  { power: 0.90, tint: [1.0, 0.74, 0.42], lampCi: colour(3, 0) },
  { power: 0.78, tint: [1.0, 0.82, 0.56], lampCi: colour(3, 0) },
  { power: 0.72, tint: [0.64, 0.80, 1.0], lampCi: colour(15, 0) },
]

const DESK_WOOD = kindOf(WOOD, colour(2, 8))
const DARK_WOOD = kindOf(WOOD, colour(1, 9))
const MONITOR_STEEL = kindOf(STEEL, grey(12))
const SOFA_CLOTH = kindOf(PLASTER, colour(2, 8))
const ART_FRAME = kindOf(PLASTER, colour(1, 3))
const DOOR_WOOD = kindOf(WOOD, colour(2, 9))
const BLIND_WOOD = kindOf(WOOD, colour(3, 1))
const CURTAIN_CLOTH = kindOf(PLASTER, colour(3, 0))
const ROLLER_CLOTH = kindOf(PLASTER, colour(2, 2))

function buildProps(furnitureLayout: number, litStyle: number, lampKind: number): RoomBox[] {
  const shadeKind = litStyle > 0 ? lampKind : kindOf(PLASTER, colour(3, 1))
  switch (furnitureLayout) {
    case 0: // Office desk + monitor
      return [
        { u0: 0.24, u1: 0.76, v0: 0.0, v1: 0.34, w0: 0.46, w1: 0.64, kind: DESK_WOOD, role: 'furniture' },
        { u0: 0.40, u1: 0.60, v0: 0.34, v1: 0.52, w0: 0.54, w1: 0.58, kind: MONITOR_STEEL, role: 'furniture' },
      ]
    case 1: // Tall back-wall bookshelf + reading chair
      return [
        { u0: 0.12, u1: 0.44, v0: 0.0, v1: 0.76, w0: 0.80, w1: 1.0, kind: DARK_WOOD, role: 'furniture' },
        { u0: 0.60, u1: 0.84, v0: 0.0, v1: 0.38, w0: 0.50, w1: 0.70, kind: SOFA_CLOTH, role: 'furniture' },
      ]
    case 2: // Conference / dining table + center lamp
      return [
        { u0: 0.20, u1: 0.80, v0: 0.0, v1: 0.30, w0: 0.42, w1: 0.68, kind: DESK_WOOD, role: 'furniture' },
        { u0: 0.44, u1: 0.56, v0: 0.30, v1: 0.46, w0: 0.52, w1: 0.58, kind: shadeKind, role: 'lamp' },
      ]
    case 3: // Living room sofa + coffee table
      return [
        { u0: 0.16, u1: 0.84, v0: 0.0, v1: 0.36, w0: 0.64, w1: 0.88, kind: SOFA_CLOTH, role: 'furniture' },
        { u0: 0.16, u1: 0.84, v0: 0.24, v1: 0.46, w0: 0.78, w1: 0.88, kind: SOFA_CLOTH, role: 'furniture' },
        { u0: 0.30, u1: 0.70, v0: 0.0, v1: 0.18, w0: 0.36, w1: 0.54, kind: DARK_WOOD, role: 'furniture' },
      ]
    case 4: // Left L-desk + standing floor lamp
      return [
        { u0: 0.10, u1: 0.58, v0: 0.0, v1: 0.34, w0: 0.48, w1: 0.74, kind: DESK_WOOD, role: 'furniture' },
        { u0: 0.74, u1: 0.84, v0: 0.0, v1: 0.56, w0: 0.62, w1: 0.70, kind: MONITOR_STEEL, role: 'furniture' },
        { u0: 0.72, u1: 0.86, v0: 0.56, v1: 0.72, w0: 0.60, w1: 0.72, kind: shadeKind, role: 'lamp' },
      ]
    case 5: // Back-wall credenza + framed wall art
      return [
        { u0: 0.18, u1: 0.82, v0: 0.0, v1: 0.40, w0: 0.78, w1: 1.0, kind: DARK_WOOD, role: 'furniture' },
        { u0: 0.30, u1: 0.70, v0: 0.52, v1: 0.80, w0: 0.94, w1: 1.0, kind: ART_FRAME, role: 'art' },
      ]
    case 6: // Twin office workstations
      return [
        { u0: 0.10, u1: 0.44, v0: 0.0, v1: 0.34, w0: 0.50, w1: 0.68, kind: DESK_WOOD, role: 'furniture' },
        { u0: 0.56, u1: 0.90, v0: 0.0, v1: 0.34, w0: 0.50, w1: 0.68, kind: DESK_WOOD, role: 'furniture' },
      ]
    default: // 7: Open studio with back-wall doorway panel
      return [
        { u0: 0.38, u1: 0.62, v0: 0.0, v1: 0.78, w0: 0.94, w1: 1.0, kind: DOOR_WOOD, role: 'door' },
      ]
  }
}

function buildCeilingLights(ceilingLayout: number): readonly (readonly [number, number, number, number])[] {
  switch (ceilingLayout) {
    case 0: return [[0.22, 0.78, 0.28, 0.68]]
    case 1: return [[0.16, 0.40, 0.25, 0.75], [0.60, 0.84, 0.25, 0.75]]
    case 2: return [[0.36, 0.64, 0.35, 0.65]]
    default: return [[0.14, 0.86, 0.72, 0.95]]
  }
}

function blindDropOf(blindLayout: number): number {
  switch (blindLayout) {
    case 2: return 0.78
    case 3: return 0.66
    case 4: return 0.48
    case 7: return 0.66
    default: return 1.0
  }
}

/** Decodes deterministic interior room geometry & lighting from `(seed, litStyle)`. */
export function decodeUpperRoom(seed: number, litStyle: number): UpperRoomSpec {
  const s = (seed >>> 0) & 0x7fffff
  const lit = Math.min(5, Math.max(0, litStyle | 0))
  const depthClass = s & 3
  const wallPalette = (s >>> 2) & 3
  const blindLayout = (s >>> 4) & 7
  const ceilingLayout = (s >>> 7) & 3
  const furnitureLayout = (s >>> 9) & 7
  const pal = WALL_PALETTES[wallPalette]
  const ls = LIT_STYLES[lit]
  const lampKind = kindOf(LAMP, ls.lampCi)
  return {
    seed: s === 0 ? 1 : s,
    litStyle: lit,
    depthClass,
    depthCells: DEPTH_BY_CLASS[depthClass],
    wallPalette,
    wallKind: pal.wall,
    floorKind: pal.floor,
    ceilKind: pal.ceil,
    blindLayout,
    blindDrop: blindDropOf(blindLayout),
    ceilingLayout,
    furnitureLayout,
    ceilingLights: buildCeilingLights(ceilingLayout),
    props: buildProps(furnitureLayout, lit, lampKind),
    lampTint: ls.tint,
    lampPower: ls.power,
    lampKind,
  }
}

// Precompute linear RGB swatches from engine palette so WGSL parallax walls & floors match materialized voxels 1:1.
function palRgbWgsl(kind: number): string {
  const lin = palette()
  const ci = (kind >>> 8) & 255
  const r = lin[ci * 4] ?? 0.5
  const g = lin[ci * 4 + 1] ?? 0.5
  const b = lin[ci * 4 + 2] ?? 0.5
  return `vec3f(${r.toFixed(4)}, ${g.toFixed(4)}, ${b.toFixed(4)})`
}

/**
 * Shared WGSL deterministic seed helper included in both Pass 1 (`march-trace.ts`) and Pass 2 (`march-shade.ts`).
 */
export const UPPER_WINDOW_SEED_WGSL = /* wgsl */ `
fn isSealedUpperWindow(kind: u32) -> bool {
  let ci = (kind >> 8u) & 255u;
  return (kind & 15u) == 11u && (kind & 128u) == 0u && ci >= ${UPPER_WINDOW_CI_MIN}u && ci <= ${UPPER_WINDOW_CI_MAX}u;
}
fn upperRoomSeed(buildingId: u32, floorIdx: i32, bayIdx: i32) -> u32 {
  var h = (buildingId * 0x9e3779b1u) ^ (bitcast<u32>(floorIdx) * 0x85ebca6bu) ^ (bitcast<u32>(bayIdx) * 0xc2b2ae35u);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = (h ^ (h >> 16u)) & 0x7fffffu;
  return select(h, 1u, h == 0u);
}
`

/**
 * Cheap, single-exit ~15-line core parallax ray-box shader for sealed upper-story skyscraper windows (#1562).
 * Evaluated ONLY on pixels where `glass && isSealedUpperWindow(hit.kind)`. Zero texture/buffer reads, zero loops.
 */
export const UPPER_WINDOW_PARALLAX_WGSL = /* wgsl */ `
const UPPER_PARALLAX_ENABLED: bool = ${UPPER_PARALLAX_ON ? 'true' : 'false'};
const NIGHT_LIFT_HERE = vec3f(${NIGHT_LIFT.map((v) => v.toFixed(3)).join(', ')});
const UPPER_WALL_0 = ${palRgbWgsl(WALL_PALETTES[0].wall)};
const UPPER_WALL_1 = ${palRgbWgsl(WALL_PALETTES[1].wall)};
const UPPER_WALL_2 = ${palRgbWgsl(WALL_PALETTES[2].wall)};
const UPPER_WALL_3 = ${palRgbWgsl(WALL_PALETTES[3].wall)};
const UPPER_FLOOR_0 = ${palRgbWgsl(WALL_PALETTES[0].floor)};
const UPPER_FLOOR_1 = ${palRgbWgsl(WALL_PALETTES[1].floor)};
const UPPER_FLOOR_2 = ${palRgbWgsl(WALL_PALETTES[2].floor)};
const UPPER_FLOOR_3 = ${palRgbWgsl(WALL_PALETTES[3].floor)};
const UPPER_DESK_COL = ${palRgbWgsl(DESK_WOOD)};
const UPPER_DARK_WOOD_COL = ${palRgbWgsl(DARK_WOOD)};
const UPPER_SOFA_COL = ${palRgbWgsl(SOFA_CLOTH)};
const UPPER_ART_COL = ${palRgbWgsl(ART_FRAME)};
const UPPER_DOOR_COL = ${palRgbWgsl(DOOR_WOOD)};
const UPPER_BLIND_COL = ${palRgbWgsl(BLIND_WOOD)};
const UPPER_CURTAIN_COL = ${palRgbWgsl(CURTAIN_CLOTH)};
const UPPER_ROLLER_COL = ${palRgbWgsl(ROLLER_CLOTH)};

fn upperRoomParallax(
  rd: vec3f,
  n: vec3f,
  fine: vec3i,
  qc: vec3f,
  ci: u32,
  vis1Y: f32,
  vis1Z: f32,
  wgPower: f32,
  wgTint: vec3f,
  dark: f32,
) -> vec3f {
  // Resolve exact surveyed building frame from vis1 (L0 wall_planes) or world-bay fallback (L1+ / non-Bay).
  var u = 0.5;
  var v = 0.5;
  var wn = n;
  var seed = 1u;
  var aspect = ${FALLBACK_BAY_W}.0 / ${(FALLBACK_BAY_H - 13).toFixed(1)};
  if (vis1Y < -1.5 && vis1Z > 0.5) {
    let code = u32(round(-vis1Y - 2.0));
    u = f32(code & 127u) * (1.0 / 127.0);
    v = f32((code >> 7u) & 127u) * (1.0 / 127.0);
    let ang = f32((code >> 14u) & 63u) * ${(2 * Math.PI / 64).toFixed(8)};
    let asp2 = (code >> 20u) & 3u;
    aspect = select(select(0.90, 1.20, asp2 == 1u), select(1.50, 1.85, asp2 == 3u), asp2 >= 2u);
    wn = vec3f(sin(ang), 0.0, cos(ang));
    seed = max(u32(round(vis1Z)), 1u);
  } else {
    let wpos = vec3f(fine) + qc;
    let wt0 = vec2f(n.z, -n.x);
    let along = dot(wpos.xz, wt0);
    let bId = ((bitcast<u32>(i32(floor(wpos.x / 128.0))) * 73856093u) ^ (bitcast<u32>(i32(floor(wpos.z / 128.0))) * 19349663u)) & 0x7fffffu;
    let fl = i32(floor(wpos.y / ${FALLBACK_BAY_H}.0));
    let by = i32(floor(along / ${FALLBACK_BAY_W}.0));
    let fy = wpos.y - f32(fl * ${FALLBACK_BAY_H});
    u = clamp(fract(along / ${FALLBACK_BAY_W}.0), 0.001, 0.999);
    v = clamp((fy - 7.0) / ${(FALLBACK_BAY_H - 13).toFixed(1)}, 0.001, 0.999);
    seed = upperRoomSeed(select(bId, 1u, bId == 0u), fl, by);
  }

  let wt = vec3f(wn.z, 0.0, -wn.x);
  let depthRatio = 1.0 + f32(seed & 3u) * (1.0 / 3.0); // matches buildUpperRoomEdit depth = round(width * depthRatio)
  let palIdx = (seed >> 2u) & 3u;
  let blindLayout = (seed >> 4u) & 7u;
  let ceilLayout = (seed >> 7u) & 3u;
  let furnLayout = (seed >> 9u) & 7u;
  let litStyle = ci - ${UPPER_WINDOW_CI_MIN}u;

  // Core parallax ray-box intersection in unit room [0,1]^3.
  let dU = dot(rd, wt);
  let dV = rd.y * aspect;
  let dW = max(dot(rd, -wn), 0.03) / depthRatio;
  let tX = (select(0.0, 1.0, dU > 0.0) - u) / select(dU, 1e-5, abs(dU) < 1e-5);
  let tY = (select(0.0, 1.0, dV > 0.0) - v) / select(dV, 1e-5, abs(dV) < 1e-5);
  let tZ = 1.0 / dW;
  let tMin = max(min(min(tX, tY), tZ), 0.0);
  let q = clamp(vec3f(u + dU * tMin, v + dV * tMin, dW * tMin), vec3f(0.0), vec3f(1.0));

  // Register-only palette select (zero local var arrays -> zero Apple Silicon Metal stack spill).
  let wallAlb = select(select(UPPER_WALL_0, UPPER_WALL_1, palIdx == 1u), select(UPPER_WALL_2, UPPER_WALL_3, palIdx == 3u), palIdx >= 2u);
  let floorAlb = select(select(UPPER_FLOOR_0, UPPER_FLOOR_1, palIdx == 1u), select(UPPER_FLOOR_2, UPPER_FLOOR_3, palIdx == 3u), palIdx >= 2u);

  // Surface classification: back wall, ceiling (+ light fixture), floor, or side wall.
  let hitBack = tZ <= tX && tZ <= tY;
  let hitY = !hitBack && tY <= tX;
  let hitCeil = hitY && dV > 0.0;
  let hitFloor = hitY && dV <= 0.0;
  var surfAlb = wallAlb * (0.76 + 0.24 * (1.0 - q.z));
  var fixtureEmissive = 0.0;
  if (hitCeil) {
    surfAlb = vec3f(0.84, 0.83, 0.81) * (0.80 + 0.20 * (1.0 - q.z));
    var inFix = false;
    if (ceilLayout == 0u) { inFix = q.x > 0.22 && q.x < 0.78 && q.z > 0.28 && q.z < 0.68; }
    else if (ceilLayout == 1u) { inFix = ((q.x > 0.16 && q.x < 0.40) || (q.x > 0.60 && q.x < 0.84)) && q.z > 0.25 && q.z < 0.75; }
    else if (ceilLayout == 2u) { inFix = q.x > 0.36 && q.x < 0.64 && q.z > 0.35 && q.z < 0.65; }
    else { inFix = q.x > 0.14 && q.x < 0.86 && q.z > 0.72 && q.z < 0.95; }
    fixtureEmissive = select(0.0, 1.0, inFix);
  } else if (hitFloor) {
    surfAlb = floorAlb * (0.68 + 0.32 * (1.0 - q.z));
  } else if (hitBack) {
    let cornerAo = smoothstep(0.0, 0.14, min(q.x, 1.0 - q.x)) * smoothstep(0.0, 0.14, min(q.y, 1.0 - q.y));
    surfAlb = wallAlb * (0.68 + 0.32 * cornerAo);
    if (furnLayout == 1u && q.x > 0.12 && q.x < 0.44 && q.y < 0.76) { surfAlb = UPPER_DARK_WOOD_COL; }
    else if (furnLayout == 5u && q.x > 0.18 && q.x < 0.82 && q.y < 0.40) { surfAlb = UPPER_DESK_COL; }
    else if (furnLayout == 5u && q.x > 0.30 && q.x < 0.70 && q.y > 0.52 && q.y < 0.80) { surfAlb = UPPER_ART_COL; }
    else if (furnLayout == 7u && q.x > 0.38 && q.x < 0.62 && q.y < 0.78) { surfAlb = UPPER_DOOR_COL; }
  }

  // Mid-room 3D parallax furniture silhouette plane using the exact same palette swatches & boxes as materialized voxels.
  let furnW = select(select(0.55, 0.72, furnLayout == 3u), 0.60, furnLayout == 1u || furnLayout == 4u);
  let tFurn = furnW / dW;
  var hitFurn = false;
  var furnCol = UPPER_DESK_COL;
  var furnLamp = false;
  if (tFurn < tMin && furnLayout != 5u && furnLayout != 7u) {
    let fu = u + dU * tFurn;
    let fv = v + dV * tFurn;
    if (fu > 0.0 && fu < 1.0 && fv > 0.0 && fv < 1.0) {
      if (furnLayout == 0u) { hitFurn = (fu > 0.24 && fu < 0.76 && fv < 0.34) || (fu > 0.40 && fu < 0.60 && fv >= 0.34 && fv < 0.52); furnCol = UPPER_DESK_COL; }
      else if (furnLayout == 1u) { hitFurn = fu > 0.60 && fu < 0.84 && fv < 0.38; furnCol = UPPER_SOFA_COL; }
      else if (furnLayout == 2u) {
        hitFurn = fu > 0.20 && fu < 0.80 && fv < 0.30;
        furnCol = UPPER_DESK_COL;
        furnLamp = fu > 0.44 && fu < 0.56 && fv >= 0.30 && fv < 0.46;
      } else if (furnLayout == 3u) {
        hitFurn = fu > 0.16 && fu < 0.84 && fv < 0.46;
        furnCol = UPPER_SOFA_COL;
      } else if (furnLayout == 4u) {
        hitFurn = (fu > 0.10 && fu < 0.58 && fv < 0.34) || (fu > 0.74 && fu < 0.84 && fv < 0.56);
        furnCol = UPPER_DESK_COL;
        furnLamp = fu > 0.72 && fu < 0.86 && fv >= 0.56 && fv < 0.72;
      } else if (furnLayout == 6u) { hitFurn = ((fu > 0.10 && fu < 0.44) || (fu > 0.56 && fu < 0.90)) && fv < 0.34; furnCol = UPPER_DESK_COL; }
    }
  }
  // Living-room foreground coffee table (furnLayout == 3u at w = 0.45, matching buildProps(3) DARK_WOOD box).
  if (furnLayout == 3u) {
    let tTable = 0.45 / dW;
    if (tTable < tMin) {
      let tu = u + dU * tTable;
      let tv = v + dV * tTable;
      if (tu > 0.30 && tu < 0.70 && tv > 0.0 && tv < 0.20) {
        hitFurn = true;
        furnCol = UPPER_DARK_WOOD_COL;
      }
    }
  }
  if (hitFurn) { surfAlb = furnCol; fixtureEmissive = 0.0; }
  if (furnLamp) { surfAlb = vec3f(0.85, 0.78, 0.62); fixtureEmissive = 0.85; }

  // Match real voxel ambient irradiance from march.ts ambientLight() (skyLit=INDOORS=0.45 + nightFill + Style-C nightLift)
  // plus ceiling LAMP point light (emitPlacedLamps scale=1.85), so parallax and materialized rooms match seamlessly.
  let surfNy = select(select(0.0, -1.0, hitCeil), 1.0, hitFloor);
  let surfLum = dot(max(surfAlb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let nT2 = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
  let nightSq = nT2 * nT2 * dark;
  let skyFill = g.lightFill.rgb * (0.45 * (1.0 - 0.20 * nightSq)) + g.lightSun.rgb * g.lightSun.a * (0.14 * clamp(g.day, 0.0, 1.0));
  let nFill = vec3f(0.062, 0.074, 0.100) * dark * 0.85;
  let nLift = NIGHT_LIFT_HERE * (nightSq * mix(${NIGHT_LIFT_WALL.toFixed(2)}, ${NIGHT_LIFT_UP.toFixed(2)}, clamp(surfNy, 0.0, 1.0)) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * surfLum * surfLum));
  // (A real room's lamp comes back off its pale walls with some of its colour gone, as the opened room shows, #2591.)
  let roomTint = mix(wgTint, vec3f(dot(wgTint, vec3f(0.2126, 0.7152, 0.0722))), 0.25);
  let roomLight = select(vec3f(0.0), roomTint * wgPower * dark * (1.08 + 0.48 * smoothstep(0.05, 0.95, q.y)), litStyle > 0u);
  let dayHint = select(vec3f(0.0), wgTint * (0.06 * wgPower * clamp(g.day, 0.0, 1.0)), litStyle > 0u);
  var col = surfAlb * (skyFill + nFill + nLift + roomLight + dayHint);
  if (litStyle > 0u && fixtureEmissive > 0.0) {
    // Match real LAMP voxel emission (march-shade.ts stuff == 15u: vec3f(1.0, 0.85, 0.60) * 10.5 * dark).
    col += vec3f(1.0, 0.85, 0.60) * fixtureEmissive * (dark * 10.5 + 0.22 * wgPower * clamp(g.day, 0.0, 1.0));
  }

  // Front window blinds / curtains plane 1 cell behind the glass (w = 0.05), matching materialized blind/curtain slats 1:1.
  let vBlind = clamp(v + dV * 0.05, 0.0, 1.0);
  let uBlind = clamp(u + dU * 0.05, 0.0, 1.0);
  var blindCov = 0.0;
  var blindAlb = UPPER_BLIND_COL;
  if (blindLayout >= 2u && blindLayout <= 4u) {
    let drop = select(select(0.78, 0.66, blindLayout == 3u), 0.48, blindLayout == 4u);
    if (vBlind > drop && fract(vBlind * 8.5) < 0.54) {
      blindCov = 1.0;
      blindAlb = UPPER_BLIND_COL * 0.90;
    }
  } else if (blindLayout == 5u && (uBlind < 0.22 || uBlind > 0.78)) {
    let pleat = 0.82 + 0.18 * sin(uBlind * 48.0);
    blindCov = 0.96;
    blindAlb = UPPER_CURTAIN_COL * pleat;
  } else if (blindLayout == 6u && vBlind < 0.36) {
    blindCov = 0.92;
    blindAlb = UPPER_CURTAIN_COL;
  } else if (blindLayout == 7u && vBlind > 0.66) {
    blindCov = 0.96;
    blindAlb = UPPER_ROLLER_COL;
  }
  if (blindCov > 0.0) {
    // Front face of blinds faces outward (shadowed from interior ceiling lamp behind them), using the exact same march.ts night ambient.
    let blindLum = dot(max(blindAlb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    let blindLift = NIGHT_LIFT_HERE * (nightSq * ${NIGHT_LIFT_WALL.toFixed(2)} / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * blindLum * blindLum));
    let blindWrap = select(vec3f(0.0), wgTint * wgPower * 0.06 * dark, litStyle > 0u);
    col = mix(col, blindAlb * (skyFill + nFill + blindLift + blindWrap), blindCov);
  }
  return max(col, vec3f(0.0));
}
`

export interface UpperWindowQuery {
  readonly buildingId: number
  readonly side: number
  readonly floor: number
  readonly bay: number
  readonly litStyle: number
  readonly storey: number
  readonly module: number
  readonly bayWidth: number
  readonly bayHeight: number
  /** World-cell X of bay horizontal center on outer facade plane. */
  readonly originX: number
  /** World-cell Y of window sill. */
  readonly originY: number
  /** World-cell Z of bay horizontal center on outer facade plane. */
  readonly originZ: number
  /** Unit outward facade normal X. */
  readonly nx: number
  /** Unit outward facade normal Z. */
  readonly nz: number
  /** Safe inward room depth in 10 cm cells staying strictly inside the building footprint. */
  readonly maxDepth: number
  /** World-cell Y of interior room floor slab. */
  readonly floorY: number
}

export interface UpperWindowCore {
  readonly memory?: WebAssembly.Memory
  world_kind(x: number, y: number, z: number): number
  bay_upper_window_at?(wx: number, wy: number, wz: number): number
  bay_upper_window_ptr?(): number
}

/** Float stride of `UpperWindowInfo` returned by `bay_upper_window_ptr()`, locked in `abi_check.rs` & `ffi-abi.mjs`. */
export const UPPER_WINDOW_WORDS = 16
export const UPPER_WINDOW_LANES = {
  building_id: 0,
  side: 1,
  floor: 2,
  bay: 3,
  lit_style: 4,
  storey: 5,
  module: 6,
  bay_width: 7,
  bay_height: 8,
  origin_x: 9,
  origin_y: 10,
  origin_z: 11,
  nx: 12,
  nz: 13,
  max_depth: 14,
  floor_y: 15,
} as const

/** Reads `UpperWindowQuery` from Rust core if `(wx, wy, wz)` is an eligible surveyed Bay upper-story window. */
export function queryBayUpperWindow(core: UpperWindowCore, wx: number, wy: number, wz: number): UpperWindowQuery | null {
  if (!core.bay_upper_window_at || !core.bay_upper_window_ptr || !core.memory) return null
  const hit = core.bay_upper_window_at(wx | 0, wy | 0, wz | 0)
  if (!hit) return null
  const ptr = core.bay_upper_window_ptr()
  const f = new Float32Array(core.memory.buffer, ptr, UPPER_WINDOW_WORDS)
  return {
    buildingId: Math.round(f[UPPER_WINDOW_LANES.building_id]),
    side: Math.round(f[UPPER_WINDOW_LANES.side]),
    floor: Math.round(f[UPPER_WINDOW_LANES.floor]),
    bay: Math.round(f[UPPER_WINDOW_LANES.bay]),
    litStyle: Math.round(f[UPPER_WINDOW_LANES.lit_style]),
    storey: Math.round(f[UPPER_WINDOW_LANES.storey]),
    module: Math.round(f[UPPER_WINDOW_LANES.module]),
    bayWidth: Math.round(f[UPPER_WINDOW_LANES.bay_width]),
    bayHeight: Math.round(f[UPPER_WINDOW_LANES.bay_height]),
    originX: f[UPPER_WINDOW_LANES.origin_x],
    originY: Math.round(f[UPPER_WINDOW_LANES.origin_y]),
    originZ: f[UPPER_WINDOW_LANES.origin_z],
    nx: f[UPPER_WINDOW_LANES.nx],
    nz: f[UPPER_WINDOW_LANES.nz],
    maxDepth: Math.round(f[UPPER_WINDOW_LANES.max_depth]),
    floorY: Math.round(f[UPPER_WINDOW_LANES.floor_y]),
  }
}

/**
 * Infers outward horizontal cardinal normal `(nx, nz)` for a non-Bay glass cell `(wx, wy, wz)` by checking
 * which horizontal neighbor is open air (`world_kind == 0`).
 */
export function inferGlassOutwardNormal(
  worldKind: (x: number, y: number, z: number) => number,
  wx: number,
  wy: number,
  wz: number,
): readonly [number, number] | null {
  const dirs: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  for (const [nx, nz] of dirs) {
    if (worldKind(wx + nx, wy, wz + nz) === 0 && worldKind(wx - nx, wy, wz - nz) !== 0) {
      return [nx, nz]
    }
  }
  for (const [nx, nz] of dirs) {
    if (worldKind(wx + nx, wy, wz + nz) === 0) return [nx, nz]
  }
  return null
}

/**
 * Builds a fallback `UpperWindowQuery` ONLY for non-Bay synthetic towers (standalone GPU tests / non-Bay worlds).
 * Uses the exact same `(FALLBACK_BAY_W, FALLBACK_BAY_H, sill = floorY + 7, roomH = FALLBACK_BAY_H - 13)`
 * room frame as `UPPER_WINDOW_PARALLAX_WGSL`'s fallback branch, and refuses to carve if no solid backing exists.
 */
export function fallbackUpperWindowQuery(
  worldKind: (x: number, y: number, z: number) => number,
  wx: number,
  wy: number,
  wz: number,
  glassKind: number,
): UpperWindowQuery | null {
  if (!isSealedUpperWindowKind(glassKind)) return null
  const normal = inferGlassOutwardNormal(worldKind, wx, wy, wz)
  if (!normal) return null
  const [nx, nz] = normal
  const fb = fallbackUpperCoords(wx, wy, wz, nx, nz)
  const litStyle = ((glassKind >>> 8) & 255) - UPPER_WINDOW_CI_MIN
  const tx = nz
  const tz = -nx
  const alongCenter = fb.bayStartAlong + FALLBACK_BAY_W * 0.5
  // Place origin on the outer facade plane (1 cell outside the glass cell), matching bay_upper_window_at & bay/detail.rs.
  const perp = (wx + 0.5) * nx + (wz + 0.5) * nz + 1.0
  const originX = tx * alongCenter + nx * perp
  const originZ = tz * alongCenter + nz * perp
  // Measure safe inward solid depth (stay >= 2 cells from any opposite air opening).
  let maxDepth = 0
  for (let d = 2; d <= 52; d++) {
    const px = Math.round(originX - nx * (d + 2))
    const pz = Math.round(originZ - nz * (d + 2))
    if (worldKind(px, wy, pz) !== 0) maxDepth = d
    else break
  }
  if (maxDepth < 14) return null
  return {
    buildingId: fb.buildingId,
    side: ((nx + 2) * 4 + (nz + 2)) & 15,
    floor: fb.floor,
    bay: fb.bay,
    litStyle,
    storey: FALLBACK_BAY_H,
    module: FALLBACK_BAY_W,
    bayWidth: FALLBACK_BAY_W,
    bayHeight: FALLBACK_BAY_H - 13,
    originX,
    originY: fb.floorY + 7,
    originZ,
    nx,
    nz,
    maxDepth,
    floorY: fb.floorY,
  }
}

export interface MaterializedUpperRoom {
  readonly key: string
  readonly query: UpperWindowQuery
  readonly spec: UpperRoomSpec
  readonly edit: Edit
  readonly interiorCells: number
  readonly propCells: number
  readonly convertedPaneCells: number
}

/**
 * Generates the exact seed-matched breakable 10 cm voxel room `Edit` for an eligible breached upper-story window.
 * Every interior wall, floor, ceiling, ceiling lamp, blind/curtain, and mid-room/back-wall furniture box
 * uses the exact same normalized `(u, v, w)` coordinates as `UPPER_WINDOW_PARALLAX_WGSL`.
 */
export function buildUpperRoomEdit(
  query: UpperWindowQuery,
  worldKind: (x: number, y: number, z: number) => number,
  breachAt: readonly [number, number, number],
  breachRadius = 2,
): MaterializedUpperRoom {
  const seed = upperRoomSeed(query.buildingId, query.floor, query.bay)
  const spec = decodeUpperRoom(seed, query.litStyle)
  const width = Math.max(12, Math.min(48, query.bayWidth))
  const height = Math.max(10, Math.min(34, query.bayHeight))
  const depthRatio = 1.0 + (seed & 3) / 3.0
  const depth = Math.min(Math.max(14, query.maxDepth), Math.round(width * depthRatio))
  const halfW = width * 0.5

  // Local room basis: tangent `t = (nz, -nx)` matches WGSL `wt = vec3f(wn.z, 0.0, -wn.x)`.
  const nx = query.nx
  const nz = query.nz
  const tx = nz
  const tz = -nx

  // World-space bounding box of the room + front pane sweep (conservatively padded for rotated facades).
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  const y0 = query.originY - 1 // floor slab right below sill
  const y1 = query.originY + height + 1 // ceiling slab above window head
  const addCorner = (lu: number, lw: number) => {
    const cx = query.originX + tx * lu - nx * lw
    const cz = query.originZ + tz * lu - nz * lw
    minX = Math.min(minX, Math.floor(cx) - 1)
    maxX = Math.max(maxX, Math.ceil(cx) + 1)
    minZ = Math.min(minZ, Math.floor(cz) - 1)
    maxZ = Math.max(maxZ, Math.ceil(cz) + 1)
  }
  addCorner(-halfW - 2, -2)
  addCorner(halfW + 2, -2)
  addCorner(-halfW - 2, depth + 2)
  addCorner(halfW + 2, depth + 2)
  minY = y0
  maxY = y1

  const runs: number[] = []
  let interiorCells = 0
  let propCells = 0
  let convertedPaneCells = 0
  const bx = breachAt[0]
  const by = breachAt[1]
  const bz = breachAt[2]
  const r2 = breachRadius > 0 ? breachRadius * breachRadius : -1
  const plainGlass = kindOf(GLASS, WINDOW_UNLIT_CI)
  const blindWood = BLIND_WOOD
  const curtainCloth = CURTAIN_CLOTH
  const rollerCloth = ROLLER_CLOTH

  let boxX0 = Infinity, boxY0 = Infinity, boxZ0 = Infinity
  let boxX1 = -Infinity, boxY1 = -Infinity, boxZ1 = -Infinity
  const pushCell = (x: number, y: number, z: number, k: number) => {
    const len = runs.length
    if (len >= 5 && runs[len - 4] === x && runs[len - 3] === y && runs[len - 2] === z && runs[len - 1] === k) {
      runs[len - 4] = x + 1
    } else {
      runs.push(x, x + 1, y, z, k)
    }
    if (x < boxX0) boxX0 = x
    if (y < boxY0) boxY0 = y
    if (z < boxZ0) boxZ0 = z
    if (x + 1 > boxX1) boxX1 = x + 1
    if (y + 1 > boxY1) boxY1 = y + 1
    if (z + 1 > boxZ1) boxZ1 = z + 1
  }

  for (let y = minY; y < maxY; y++) {
    const lv = (y - query.originY) / height // 0 at sill, 1 at head
    const onFloor = y === y0
    const onCeil = y === y1 - 1
    for (let z = minZ; z < maxZ; z++) {
      for (let x = minX; x < maxX; x++) {
        const dx = x + 0.5 - query.originX
        const dz = z + 0.5 - query.originZ
        const lu = dx * tx + dz * tz // [-halfW..+halfW]
        const lw = -(dx * nx + dz * nz) // 0 at outer facade, +depth inward

        // 1. Front window pane sweep (lw in [0.3..1.99), matching bay/detail.rs glass at deep [1.0..2.0) across all wall angles):
        //    keep breached hole open (when breachRadius > 0), convert surviving sealed upper glass (242..247)
        //    to plain real glass (248) so cs_vis traces straight through into the newly materialized voxel room.
        if (lw >= 0.3 && lw < 1.99 && Math.abs(lu) <= halfW + 1.5 && y >= query.originY - 3 && y < query.originY + height + 3) {
          const cur = worldKind(x, y, z)
          if (isSealedUpperWindowKind(cur)) {
            const d2 = (x - bx) * (x - bx) + (y - by) * (y - by) + (z - bz) * (z - bz)
            pushCell(x, y, z, r2 >= 0 && d2 <= r2 ? 0 : plainGlass)
            convertedPaneCells++
          }
          continue
        }

        // 2. Interior room shell & breakable contents (immediately behind glass: lw in [1.99..depth+0.5]).
        if (lw < 1.99 || lw > depth + 0.5 || Math.abs(lu) > halfW + 0.5) continue
        // Never carve or place blinds directly behind a solid facade pier/spandrel on the immediate backing slice
        // (keeps window jambs crisp & un-notched without ever blocking the interior cavity behind the glass).
        if (lw < 2.95 && !onFloor && !onCeil) {
          const fCellX = Math.floor(query.originX + tx * lu - nx * 1.25)
          const fCellZ = Math.floor(query.originZ + tz * lu - nz * 1.25)
          const frontCell = worldKind(fCellX, y, fCellZ)
          if (frontCell !== 0 && !isSealedUpperWindowKind(frontCell) && (frontCell & 15) !== 11) {
            continue
          }
        }
        const u = Math.min(1, Math.max(0, (lu + halfW) / width))
        const v = Math.min(1, Math.max(0, lv))
        const w = Math.min(1, Math.max(0, (lw - 1.99) / Math.max(1, depth - 1.99)))

        const onSide = Math.abs(lu) >= halfW - 0.6
        const onBack = lw >= depth - 0.6

        let cellKind = 0
        if (onFloor) {
          cellKind = spec.floorKind
        } else if (onCeil) {
          cellKind = spec.ceilKind
          if (spec.litStyle > 0) {
            for (let i = 0; i < spec.ceilingLights.length; i++) {
              const [lu0, lu1, lw0, lw1] = spec.ceilingLights[i]
              if (u >= lu0 && u <= lu1 && w >= lw0 && w <= lw1) {
                cellKind = spec.lampKind
                break
              }
            }
          }
        } else if (onSide || onBack) {
          cellKind = spec.wallKind
          if (onBack) {
            for (let i = 0; i < spec.props.length; i++) {
              const pr = spec.props[i]
              if ((pr.role === 'art' || pr.role === 'door') && u >= pr.u0 && u <= pr.u1 && v >= pr.v0 && v <= pr.v1) {
                cellKind = pr.kind
                propCells++
                break
              }
            }
          }
        } else {
          // Interior air volume: place breakable window blinds/curtains (1 cell behind glass) and furniture.
          if (lw < 3.05) {
            if (spec.blindLayout >= 2 && spec.blindLayout <= 4 && v > spec.blindDrop && ((y - query.originY) & 1) === 0 && u >= 0.08 && u <= 0.92) {
              cellKind = blindWood
              propCells++
            } else if (spec.blindLayout === 5 && ((u >= 0.06 && u < 0.22) || (u > 0.78 && u <= 0.94))) {
              cellKind = curtainCloth
              propCells++
            } else if (spec.blindLayout === 6 && v < 0.36 && u >= 0.08 && u <= 0.92) {
              cellKind = curtainCloth
              propCells++
            } else if (spec.blindLayout === 7 && v > 0.66 && u >= 0.08 && u <= 0.92) {
              cellKind = rollerCloth
              propCells++
            }
          }
          if (cellKind === 0) {
            for (let i = 0; i < spec.props.length; i++) {
              const pr = spec.props[i]
              if (pr.role === 'art' || pr.role === 'door') continue
              if (u >= pr.u0 && u <= pr.u1 && v >= pr.v0 && v <= pr.v1 && w >= pr.w0 && w <= pr.w1) {
                cellKind = pr.kind
                propCells++
                break
              }
            }
          }
        }

        pushCell(x, y, z, cellKind)
        interiorCells++
      }
    }
  }

  const box: [number, number, number, number, number, number] = runs.length > 0
    ? [boxX0, boxY0, boxZ0, boxX1, boxY1, boxZ1]
    : [bx, by, bz, bx + 1, by + 1, bz + 1]
  const key = `${query.buildingId}:${query.side}:${query.floor}:${query.bay}`
  return {
    key,
    query,
    spec,
    edit: editRows(Int32Array.from(runs), box),
    interiorCells,
    propCells,
    convertedPaneCells,
  }
}

export interface UpperWindowMaterializer {
  /** Inspects a breach impact at world cell `(wx, wy, wz)` (radius `r`); materializes any newly breached sealed upper-story bay. */
  onBreachAt(wx: number, wy: number, wz: number, radius?: number): MaterializedUpperRoom | null
  /**
   * Inspects an impending blast at `at` with radius `radius` BEFORE the blast is posted to the mover worker,
   * materializing any sealed upper-story bays within glass-removal reach (`~2.85 * radius`) with `breachRadius = 0`
   * so both page and mover apply `room edit -> blast crater` in identical order.
   */
  onBeforeBlast(at: readonly [number, number, number], radius: number): readonly MaterializedUpperRoom[]
  /** Inspects a player-caused world `Edit` (rows/boxes carve) before `core` applies it; materializes any hit sealed upper-story bays. */
  onBeforeEdit(edit: Edit): readonly MaterializedUpperRoom[]
  /** Number of upper-story rooms materialized so far in this session. */
  readonly materializedCount: number
  /** Checks whether a room key (`buildingId:side:floor:bay`) has already been materialized. */
  hasMaterialized(key: string): boolean
  /** Release a prepared room when the containing edit is refused. */
  discard(key: string): void
  /** Clears materialized cache on world reset or Time Rewind. */
  reset(): void
}

/**
 * Stateful deduplicating controller that lazily materializes seed-matched breakable voxel rooms
 * the instant any bullet, explosion, laser, saber, or player interaction breaches a sealed upper-story pane.
 *
 * In Bay/SF worlds (`core.bay_upper_window_at` present), ONLY surveyed eligible upper bays materialize —
 * never falling back to a world-grid carve, so shallow setbacks, canted bays, and non-window creations
 * can never trigger unintended room carves (#1443). A building whose own rooms stand in the world never answers
 * the query, so its windows are only cut (#2580).
 */
export function createUpperWindowMaterializer(deps: {
  readonly getCore: () => UpperWindowCore
  readonly commitRoom: (room: MaterializedUpperRoom) => void
  readonly maxMaterialized?: number
  /** Enables non-Bay synthetic tower grid fallback ONLY when `core.bay_upper_window_at` is absent (e.g. unit tests). */
  readonly allowFallbackGrid?: boolean
}): UpperWindowMaterializer {
  const materialized = new Set<string>()
  const maxRooms = deps.maxMaterialized ?? 128
  const allowFallback = Boolean(deps.allowFallbackGrid)
  let inCommit = false

  const tryCell = (wx: number, wy: number, wz: number, radius: number): MaterializedUpperRoom | null => {
    if (inCommit || materialized.size >= maxRooms) return null
    const core = deps.getCore()
    const k = core.world_kind(wx, wy, wz)
    if (!isSealedUpperWindowKind(k)) return null
    const worldKind = (x: number, y: number, z: number) => core.world_kind(x, y, z)
    const hasBayQuery = typeof core.bay_upper_window_at === 'function' && typeof core.bay_upper_window_ptr === 'function' && Boolean(core.memory)
    const query = hasBayQuery
      ? queryBayUpperWindow(core, wx, wy, wz)
      : (allowFallback ? fallbackUpperWindowQuery(worldKind, wx, wy, wz, k) : null)
    if (!query) return null
    const key = `${query.buildingId}:${query.side}:${query.floor}:${query.bay}`
    if (materialized.has(key)) return null
    materialized.add(key)
    const holeR = radius <= 0 ? 0 : Math.max(2, Math.min(6, Math.round(radius)))
    const room = buildUpperRoomEdit(query, worldKind, [wx, wy, wz], holeR)
    inCommit = true
    try {
      deps.commitRoom(room)
    } finally {
      inCommit = false
    }
    return room
  }

  const onBreachAt = (wx: number, wy: number, wz: number, radius = 2): MaterializedUpperRoom | null => {
    const ix = Math.round(wx)
    const iy = Math.round(wy)
    const iz = Math.round(wz)
    const direct = tryCell(ix, iy, iz, radius)
    if (direct) return direct
    // Check immediate 1-cell neighborhood in case impact point landed on the adjacent air/mullion cell.
    const r = Math.min(3, Math.max(1, Math.round(radius)))
    for (let dy = -r; dy <= r; dy++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (dx === 0 && dy === 0 && dz === 0) continue
          if (dx * dx + dy * dy + dz * dz > r * r) continue
          const hit = tryCell(ix + dx, iy + dy, iz + dz, radius)
          if (hit) return hit
        }
      }
    }
    return null
  }

  const onBeforeBlast = (at: readonly [number, number, number], radius: number): readonly MaterializedUpperRoom[] => {
    if (inCommit || materialized.size >= maxRooms || radius <= 0) return []
    const cx = Math.round(at[0]), cy = Math.round(at[1]), cz = Math.round(at[2])
    // Glass shatters out to ~2.75x blast radius in core/src/scratch.rs; materialize with breachRadius = 0
    // so the impending blast crater punches the exact matching hole on both page and mover in lockstep.
    // Step 1 cell in (dx, dz) and stride in dy (always including dy = 0) so no 1-cell-thick vertical pane
    // is ever stepped over regardless of blast radius parity or facade angle.
    const reach = Math.min(14, Math.max(2, Math.ceil(radius * 2.85)))
    const stepY = reach > 6 ? 3 : 1
    const yOffsets: number[] = [0]
    for (let dy = stepY; dy <= reach; dy += stepY) {
      yOffsets.push(dy, -dy)
    }
    const out: MaterializedUpperRoom[] = []
    for (let yi = 0; yi < yOffsets.length; yi++) {
      const dy = yOffsets[yi]
      const r2xz = reach * reach - dy * dy
      for (let dz = -reach; dz <= reach; dz++) {
        for (let dx = -reach; dx <= reach; dx++) {
          if (dx * dx + dz * dz > r2xz) continue
          const hit = tryCell(cx + dx, cy + dy, cz + dz, 0)
          if (hit) out.push(hit)
        }
      }
    }
    return out
  }

  const onBeforeEdit = (edit: Edit): readonly MaterializedUpperRoom[] => {
    if (inCommit || materialized.size >= maxRooms) return []
    const words = edit.words
    if (words.length < 4) return []
    const out: MaterializedUpperRoom[] = []
    let pos = 0
    while (pos < words.length) {
      const tag = words[pos]
      if (tag === 0) {
        // Ball edit: [0, x, y, z, radius, kind]
        if (pos + 6 > words.length) break
        if (words[pos + 5] === 0) {
          const hitRooms = onBeforeBlast([words[pos + 1], words[pos + 2], words[pos + 3]], words[pos + 4])
          for (let i = 0; i < hitRooms.length; i++) out.push(hitRooms[i])
        }
        pos += 6
        continue
      }
      if (pos + 2 > words.length) break
      const count = words[pos + 1]
      if (count < 0) break
      const stride = tag === 5 ? 7 : 5
      const end = pos + 2 + count * stride
      if (end > words.length) break
      if (tag === 1) {
        // Row runs: [1, count, x0, x1, y, z, kind, ...]
        for (let i = pos + 2; i < end; i += 5) {
          if (words[i + 4] !== 0) continue
          const x0 = words[i], x1 = words[i + 1], y = words[i + 2], z = words[i + 3]
          const step = x1 - x0 > 12 ? 2 : 1
          for (let x = x0; x < x1; x += step) {
            const hit = tryCell(x, y, z, 0)
            if (hit) out.push(hit)
          }
        }
      } else if (tag === 5) {
        // Box runs: [5, count, x0, x1, y0, y1, z0, z1, kind, ...]
        for (let i = pos + 2; i < end; i += 7) {
          if (words[i + 6] !== 0) continue
          const x0 = words[i], x1 = words[i + 1], y0 = words[i + 2], y1 = words[i + 3], z0 = words[i + 4], z1 = words[i + 5]
          const step = Math.max(1, Math.floor(Math.max(x1 - x0, y1 - y0, z1 - z0) / 8))
          for (let y = y0; y < y1; y += step) {
            for (let z = z0; z < z1; z += step) {
              for (let x = x0; x < x1; x += step) {
                const hit = tryCell(x, y, z, 0)
                if (hit) out.push(hit)
              }
            }
          }
        }
      }
      pos = end
    }
    return out
  }

  return {
    onBreachAt,
    onBeforeBlast,
    onBeforeEdit,
    get materializedCount() { return materialized.size },
    hasMaterialized: (key: string) => materialized.has(key),
    discard: key => { materialized.delete(key) },
    reset: () => { materialized.clear() },
  }
}
