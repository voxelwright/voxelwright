// Unified dynamic local lights (vehicles, spinning robotaxi LiDAR domes, traffic signals, charging depots,
// fire/explosions/flames, portals, placed LAMP voxels, and real San Francisco street lamps) shared across
// march.ts, pieces.ts, people.ts, and wheels.ts.
//
// Performance design:
// - Dual-backend zero-GC architecture:
//   1. Compact 4,640-byte uniform buffer (fits in L1 constant cache) with an 8x8 horizontal XZ spatial tile
//      bitmask (64 bits per cell) holding the top 12 / 28 / 48 priority lights for pieces.ts, people.ts,
//      wheels.ts, puffs.ts, water.ts, and Low preset / fallback shading.
//   2. Optional 512-light GPU Compute 3D Frustum-Clustered backend (`lights-cluster.ts`, 16 x 9 x 24 = 3,456
//      clusters with logarithmic Z-slices) initialized via `initClustered()` and dispatched via `dispatchCluster()`,
//      separating skyscraper floors vertically and near/far streets in depth without CPU binning.
// - Zero-GC CPU frame packing using pre-allocated flat typed-array pools (zero per-frame JS object allocations).
// - Zero daytime GPU cost via WGSL `override NIGHT` + `override LOCAL_OCCLUDE` pipeline specialization in march.ts.
// - Scales across graphics presets:
//     low    (0): up to 12 lights (max 5 street, 3 extra), diffuse only.
//     medium (1): up to 28 lights (max 12 street, 8 extra), diffuse + clearcoat/wet specular.
//     high   (2): up to 48 lights (max 20 street, 14 extra), left+right head and tail lights on nearby cars too,
//                 diffuse + clearcoat specular + wet asphalt streaks + 2-tap level-1 world occlusion in march.ts
//                 (compiled only on High via LOCAL_OCCLUDE, skipped on mirror/through-pane rays and past 60 m).
// The player's car (every living vehicle with its lamps on) has a light at each head and tail lamp on Medium and High
// (#1984). On Low it, like other cars, has one head and one tail light between its lamps, except near ones on High.
import type { View } from './march.ts'
import type { FroxelFogPass } from './froxel-fog.ts'
import { lightBudget, lightImportance, orderByBands } from './light-budget.ts'
import { STREET_LAMP_GAIN, STREET_LAMP_TINT } from './style.ts'
import {
  CLUSTER_COUNT,
  CLUSTER_LIGHTS_WGSL,
  CLUSTER_X,
  CLUSTER_Y,
  CLUSTER_Z,
  DEFAULT_CLUSTER_Z_FAR,
  DEFAULT_CLUSTER_Z_NEAR,
  LOCAL_DIFFUSE_KNEE,
  LOCAL_DIFFUSE_SLOPE,
  MAX_CLUSTER_LIGHTS,
  clusterLightsBindings,
  clusterZToDepth,
  depthToClusterZ,
  localPbrGgxWgsl,
} from './march-shade-wgsl.ts'
import type {
  ClusterCameraParams,
  ClusterLightKind,
  ClusterTimingWrites,
  ClusteredLights,
  ClusteredLightsStats,
} from './lights-cluster.ts'

export {
  CLUSTER_COUNT,
  CLUSTER_LIGHTS_WGSL,
  CLUSTER_X,
  CLUSTER_Y,
  CLUSTER_Z,
  DEFAULT_CLUSTER_Z_FAR,
  DEFAULT_CLUSTER_Z_NEAR,
  MAX_CLUSTER_LIGHTS,
  clusterLightsBindings,
  clusterZToDepth,
  depthToClusterZ,
}
export type { ClusterCameraParams, ClusterTimingWrites, ClusteredLights, ClusteredLightsStats }

export type LightQuality = 'low' | 'medium' | 'high'

export const MAX_LOCAL_LIGHTS = 64
const GRID_DIM = 8
const HEADER_FLOATS = 8 // grid(4) + info(4)
const CELLS_U32 = (GRID_DIM * GRID_DIM) * 2 // 64 cells * 2 u32 (64-bit mask each) = 128 u32 = 512 bytes
const LIGHT_FLOATS = 16 // 4 vec4f = 64 bytes per light
const LAMP_DROP = 1.5 // cells between the lamp glass and the light below its housing
/** How long a car's brake, reversing and hazard lamps take to come up or go once the street shows them (#1880). */
const WASHED_FADE_MS = 300
// Append a grid of the standing lenses, independent of the budget for
// direct light pools. The whole uniform still fits within 16 KiB.
const LAMP_GRID = HEADER_FLOATS + CELLS_U32 + MAX_LOCAL_LIGHTS * LIGHT_FLOATS
const BUCKETS = LAMP_GRID + 8 // origin, inverse cell size, tint and height bounds
// The faces of the lit signs, for the wet road's mirror (lamp-reflections.ts `wetLitSigns`): drawn after the march, so its
// trace never meets them. How many there are stands in `info.z`, from bit 8.
const FACES = BUCKETS + GRID_DIM * GRID_DIM
const FACE_FLOATS = 12
export const MAX_SIGN_FACES = 24
const HEADS = FACES + MAX_SIGN_FACES * FACE_FLOATS
const MAX_HEADS = 512
export const LIGHTS_BYTES = (HEADS + MAX_HEADS * 4) * 4

/** Light category codes for fair budget sharing across vehicles, street lamps, and world/FX emitters. */
export const LIGHT_CAR = 0
export const LIGHT_STREET = 1
export const LIGHT_EXTRA = 2
const lampTint: [number, number, number] = [1, 0.78, 0.48]
/** The colour of a street lamp's light, for `night` as `addStreetLamps` takes it. One array, written anew. */
export function streetLampTint(nightW: number): readonly [number, number, number] {
  lampTint[0] = 1.0 + (STREET_LAMP_TINT[0] - 1.0) * nightW
  lampTint[1] = 0.78 + (STREET_LAMP_TINT[1] - 0.78) * nightW
  lampTint[2] = 0.48 + (STREET_LAMP_TINT[2] - 0.48) * nightW
  return lampTint
}
export type LightKind = typeof LIGHT_CAR | typeof LIGHT_STREET | typeof LIGHT_EXTRA

export type VehicleLampRole = 'head' | 'tail' | 'reverse' | 'hazard' | 'boost'
const LAMP_ROLES: readonly VehicleLampRole[] = ['head', 'tail', 'reverse', 'hazard', 'boost']
const ROLE_HEAD = 0, ROLE_TAIL = 1, ROLE_REVERSE = 2, ROLE_HAZARD = 3, ROLE_BOOST = 4
/** One light a car's `addVehicle` emitted this frame, for checks (#1984). World cells. */
export interface VehicleEmitter {
  readonly role: VehicleLampRole
  /** Which of the pair it is: the left (-1) or right (1) lamp's own light, or 0 for one that stands for both. */
  readonly side: -1 | 0 | 1
  /** Where the light starts. */
  readonly at: readonly [number, number, number]
  /** The bottom middle of the car's box, as the caller passed it: which car the light is. */
  readonly base: readonly [number, number, number]
}
/** A record's side of the car, kept above its role in the one number. */
const SIDE_LEFT = 1 << 4, SIDE_RIGHT = 2 << 4
const sideBit = (side: number) => (side < 0 ? SIDE_LEFT : SIDE_RIGHT)
/** Records kept a frame while `recordVehicleEmitters` is on: role and side, at, base. */
const EMITTER_STRIDE = 7, MAX_EMITTERS = 512

export interface LocalLightsStats {
  total: number
  car: number
  street: number
  extra: number
  quality: LightQuality
  budget: number
  /** Total lights staged into the 512-light GPU 3D frustum-clustered backend (0 when uninitialized). */
  clustered: number
}

/** Zero-GC per-frame sink passed to vehicles, pieces, puffs, portals, world edits, and SF street lamps. */
export interface LocalLightSink {
  readonly quality: LightQuality
  readonly dark: number
  readonly eyeX: number
  readonly eyeY: number
  readonly eyeZ: number
  readonly fwdX: number
  readonly fwdY: number
  readonly fwdZ: number
  /** Emits an omnidirectional point light (fire, LiDAR ring, portal, charging halo, placed lamp voxel). */
  addPoint(
    px: number, py: number, pz: number,
    cr: number, cg: number, cb: number,
    range: number, dHalf: number, spec: number,
    priority: number, kind?: LightKind,
  ): void
  /** Emits a directional cone/spot light (traffic signals, canopy downlights, rotating LiDAR aperture, backlit signs). */
  addSpot(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, dHalf: number, cosOuter: number, cosInner: number,
    focus: number, shadow: number, spec: number,
    priority: number, kind?: LightKind,
    /** A saturated light that means to light the street (a neon sign): keep its strength and reach. */
    keepHue?: boolean,
  ): void
  /**
   * The face of a lit sign, for the wet road to mirror (#2504): its middle, the way it is wide (level, unit), its half width
   * and half height (cells), its light as one sees it, and the way it looks (level; none for a blade, seen from both sides).
   */
  addSignFace?(
    px: number, py: number, pz: number, ux: number, uz: number, halfWide: number, halfHigh: number,
    cr: number, cg: number, cb: number, nx?: number, nz?: number,
  ): void
  /**
   * Emits headlights (low/high, twin on High), taillights/brakes, reverse, hazards, and boost glow for one vehicle.
   * Without `player` the low beams are taken as automatic and give way to a bright sky (`beamUnderSky`), as far as
   * the car is not `covered` by a tunnel's roof (0 to 1).
   */
  addVehicle(
    bx: number, by: number, bz: number,
    fx: number, fy: number, fz: number,
    rx: number, ry: number, rz: number,
    ux: number, uy: number, uz: number,
    halfLen: number, halfWide: number, height: number,
    head: number, brake: number, rev: number, hazard: number, boost: number,
    player: boolean,
    lampMask?: readonly [number, number, number, number],
    lampAt?: VehicleLampAt | null,
    exhaustTips?: readonly LampPoint[] | null,
    covered?: number,
  ): void
  /** Emits nearby San Francisco street lamps `[x, y, z, ...]` extracted from `.bay` `SFST` trailers. */
  /** `night` is `nightWeight(day)`: how far the lamps take the Style C night gain and tint; `reach` fades the outer query radius smoothly (#3272). */
  addStreetLamps(lamps: readonly number[], count?: number, night?: number, meshHeads?: boolean, reach?: number): void
}

export interface LocalLights extends LocalLightSink {
  readonly buffer: GPUBuffer
  readonly count: number
  readonly stats: LocalLightsStats
  /** Off unless a check turns it on: keep what each car's lamps emit, for `vehicleEmitters()` (#1984). */
  recordVehicleEmitters: boolean
  /** This frame's car lamp lights, in the order emitted, before the budget drops any. Empty unless recording. */
  vehicleEmitters(): VehicleEmitter[]
  /** Active 512-light GPU compute 3D frustum clustering backend, or `null` until `initClustered()` completes. */
  readonly clustered: ClusteredLights | null
  /** Releases GPU buffers and any active clustered-lights backend (#1495). */
  destroy?(): void
  /** Total lights staged into the 3D clustered backend this frame (up to 512). */
  readonly clusterCount: number
  /** Fragment/compute bind group layout matching `clusterLightsBindings()` (0=params, 1=lights, 2=grid, 3=indices). */
  readonly clusterBindGroupLayout: GPUBindGroupLayout | null
  /** Bind group for `CLUSTER_LIGHTS_WGSL` evaluation in render or compute passes, or `null` until initialized. */
  readonly clusterBindGroup: GPUBindGroup | null
  /** Lazily creates (or returns the existing) 512-light GPU compute 3D frustum-clustered backend. */
  initClustered(maxLights?: number): Promise<ClusteredLights>
  /** Uploads staged lights (<= 512) and dispatches `cs_cluster_bounds` (dirty-cached) + `cs_cluster_cull`. */
  dispatchCluster(
    encoder: GPUCommandEncoder,
    view: View,
    aspect: number,
    zNear?: number,
    zFar?: number,
    timing?: ClusterTimingWrites,
  ): void
  /** Releases GPU buffers owned by the 3D clustered backend (no-op if uninitialized). */
  destroyClustered(): void
  /** Begins a frame of light collection. `anchor` must match march.ts (`Math.floor(eye / 64) * 64`). */
  beginFrame(
    view: View,
    anchorX: number, anchorY: number, anchorZ: number,
    quality: LightQuality,
    dark: number,
    wet: number,
    /** How much of the sky the eye's roof keeps off (0 to 1). By day, under an open sky, a car's headlamps are washed out like its tail. */
    roofed?: number,
    /** How bright the sky is (`skyLight` in march/globals.ts), which automatic low beams give way to. 0, as by night, if left out. */
    sky?: number,
  ): void
  /** Prioritizes collected lights into the preset budget, builds the 8x8 XZ tile bitmask, and uploads to the GPU. */
  finishFrame(): void
  /** Feeds up to `maxLights` (default 64) nearest prioritized local lights into a 3D froxel fog volume with zero GC. */
  feedFroxel(froxel: FroxelFogPass, maxLights?: number): void
  /** Clears all active lights (e.g. daytime with nothing active, space view, or `off.has('lights')`). */
  clear(): void
}

/** WGSL uniform struct definitions shared by march.ts, pieces.ts, people.ts, and wheels.ts. */
/**
 * One lamp's centre, world cells from the bottom middle of its car's box: forward (back, for a tail lamp), up, and to
 * the car's right (the left side is negative).
 */
export type LampPoint = readonly [number, number, number]
/**
 * The share of an automatic low beam that lands (#3120), by how bright the sky is (`skyLight` in march/globals.ts: 0 by
 * night, 1 at a clear noon) and how far the car is under a tunnel's roof (0 to 1). Beside daylight a real beam is lost: a
 * dipped one puts some 60 lux on a back 10 m ahead and a foggy sky several thousand. Here a pair puts 5 units of red there
 * against about 1 of daylight, and overlapping cars add up. So 5% is left at a clear noon, 6% in the densest fog and 21%
 * under full cloud or rain, where a jacket ahead still shows its own colour, and all of it by night or well inside a tunnel.
 */
export function beamUnderSky(sky: number, covered = 0): number {
  const open = 1 / (1 + 19 * sky)
  return open + (1 - open) * covered
}

/** A car's left and right lamp of one class; null on a side that has none. */
export type LampPair = readonly [LampPoint | null, LampPoint | null]
/**
 * Where a car's lamps are, when its model knows (a mesh car's mask map, #961). Without it the lights start where the
 * box says (about 0.44 of the height, two cells behind the nose).
 */
export interface VehicleLampAt {
  readonly head: LampPair | null
  readonly tail: LampPair | null
}

/**
 * What a lit vehicle lamp's lens shows (#26), HDR: one rule for the voxel cars (pieces.ts `vehicleLamp`) and the
 * mesh cars (#961, oracle-glb.ts `litShade` through the mask map). `head` 0..2 (1 low beam, above 1 high), `brake`
 * 0..1.5: the tail lamp glows with the head lamps and blazes past bloom's threshold when braking.
 */
export const VEHICLE_LAMP_GLOW_WGSL = /* wgsl */ `
fn headLampGlow(head: f32) -> vec3f {
  if (head <= 0.01) { return vec3f(0.0); }
  let hi = clamp(head - 1.0, 0.0, 1.0);
  let tint = mix(vec3f(0.96, 0.97, 1.02), vec3f(1.0, 0.99, 0.96), hi);
  return tint * (min(head, 1.0) * 2.65 + hi * 4.5);
}
fn tailLampGlow(head: f32, brake: f32) -> vec3f {
  let redPower = max(min(head, 1.0) * 2.5, brake * 10.5);
  if (redPower <= 0.01) { return vec3f(0.0); }
  let hot = clamp(brake, 0.0, 1.0);
  return vec3f(1.0, 0.004 + hot * 0.003, 0.001 + hot * 0.001) * redPower;
}
`

export const LOCAL_LIGHTS_STRUCT = /* wgsl */ `
struct LocalLight {
  // xyz: anchor-relative position (cells); w: 1 / (range * range)
  posRange: vec4f,
  // xyz: unit direction; w: cosOuter (< -1.5 for omnidirectional)
  dirCone: vec4f,
  // rgb: pre-multiplied linear colour/intensity; w: 1 / max(cosInner - cosOuter, 0.001)
  colSpot: vec4f,
  // x: 1 / (dHalf * dHalf), y: beam focus (0 smooth, 1 shaped dual-lobe headlight), z: shadowable (1 yes), w: specular boost
  shape: vec4f,
}
struct SignFace {
  at: vec4f, // xyz anchor-relative middle, w half width
  way: vec4f, // xy the unit way it is wide (x, z), z half height, w the side it is seen from (0 both)
  rgb: vec4f,
}
struct LocalLights {
  // xy: XZ origin of the 8x8 spatial grid (anchor-relative cells); z: 1 / gridCellSize; w: wet (0..1)
  grid: vec4f,
  // x: active light count; y: quality (0=low, 1=medium, 2=high); z: flags (bit 0 = occlusion, from bit 8 the sign faces); w: mesh lens count
  info: vec4u,
  // 8x8 spatial grid of 64-bit masks (two cells packed per vec4u -> 32 vec4u)
  cells: array<vec4u, 32>,
  items: array<LocalLight, ${MAX_LOCAL_LIGHTS}>,
  lampGrid: vec4f, // origin XZ, inverse cell size, lowest lens Y
  lampTint: vec4f, // radiance RGB, highest lens Y
  lampBuckets: array<vec4u, 16>,
  signFaces: array<SignFace, ${MAX_SIGN_FACES}>,
  lampHeads: array<vec4f, ${MAX_HEADS}>, // xyz anchor-relative, w previous head in bucket (1 based)
}
`

/**
 * Generates the shared WGSL local-lighting evaluation helper.
 * When `withOcclusion` is true (march.ts), `worldClear(p, n, lPos)` is guarded by the WGSL `override LOCAL_OCCLUDE`
 * constant plus `allowOcc` (skipping mirror/through-pane rays where `shadows == 2u`) and `hitDist < 600.0` (60 m),
 * so Daytime, Low, and Medium pipelines compile out 100% of octree-probe code.
 * When `withWet` is true (march.ts), wet roads reflect elongated specular streaks from car lights and street lamps,
 * through restir.ts `wetLightSheen`: the same streak the clustered and ReSTIR paths draw (rendering rule 13), so the
 * caller must also include `NIGHT_SURFACE_WGSL` (march-shade.ts does).
 */
export const localLightsEval = (opts: { withOcclusion?: boolean; withWet?: boolean } = {}) => /* wgsl */ `
${localPbrGgxWgsl('ll_')}

fn localLightMask(p: vec3f) -> vec2u {
  let gxy = vec2i(floor((p.xz - localLights.grid.xy) * localLights.grid.z));
  if (gxy.x < 0 || gxy.x >= ${GRID_DIM} || gxy.y < 0 || gxy.y >= ${GRID_DIM}) { return vec2u(0u, 0u); }
  let idx = u32(gxy.y * ${GRID_DIM} + gxy.x);
  let packed = localLights.cells[idx >> 1u];
  return select(packed.xy, packed.zw, (idx & 1u) != 0u);
}

// Evaluates all local lights (vehicles, spinning LiDAR domes, traffic signals, depots, fire, portals, street lamps)
// overlapping the spatial tile containing anchor-relative point \`p\`, using shared energy-conserving GGX + clearcoat
// PBR and separated diffuse/specular HDR compression (#1492).
// \`clearcoat\`: 0 for matte world/people, 1 for glossy car paint (adds sharp GGX clearcoat lobe).
// \`wetGround\`: 0..1 on wet paving and upright walls in rain (adds a streak down the road, or down the wall).
fn evalLocalLights(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32, clearcoat: f32, wetGround: f32${opts.withOcclusion ? ', allowOcc: bool, hitDist: f32' : ''}) -> vec3f {
  if (localLights.info.x == 0u) { return vec3f(0.0); }
  let masks = localLightMask(p);
  if ((masks.x | masks.y) == 0u) { return vec3f(0.0); }
  let quality = localLights.info.y;
  let V = -rd;
  ${opts.withOcclusion ? 'let occOn = LOCAL_OCCLUDE && allowOcc && hitDist < 600.0 && (localLights.info.z & 1u) != 0u;' : ''}
  var diffSum = vec3f(0.0);
  var specSum = vec3f(0.0);
  ${opts.withWet ? `let wet = wetGround * localLights.grid.w;
  let back = wetSheenBack(rd, n);
  let side = wetSheenSide(rd, n);` : ''}
  for (var word = 0u; word < 2u; word++) {
    var mask = select(masks.x, masks.y, word == 1u);
    let baseIdx = word * 32u;
    while (mask != 0u) {
      let bit = countTrailingZeros(mask);
      mask &= mask - 1u;
      let l = localLights.items[baseIdx + bit];
      let toL = l.posRange.xyz - p;
      let d2 = dot(toL, toL);
      let norm2 = d2 * l.posRange.w;
      if (norm2 >= 1.0 || d2 <= 1e-6) { continue; }
      let invD = inverseSqrt(d2);
      let L = toL * invD;
      var spot = 1.0;
      if (l.dirCone.w > -1.5) {
        let cosA = dot(-L, l.dirCone.xyz);
        if (cosA <= l.dirCone.w) { continue; }
        let u = clamp((cosA - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
        let cone = u * u * (3.0 - 2.0 * u);
        // Dual-lobe automotive beam shaping: soft wide near-bumper scatter + crisp focused central headlight cone.
        spot = mix(cone, cone * (0.38 + 0.62 * cone * cone), l.shape.y);
      }
      // Smooth windowed inverse-square falloff (reaches exact 0 at range -> no boundary pop).
      let win = 1.0 - norm2 * norm2;
      let att = (win * win) / (1.0 + d2 * l.shape.x);
      let ndl = dot(n, L);
      if (ndl <= -0.04) { continue; }
      var rad = l.colSpot.rgb * (att * spot);
      ${opts.withOcclusion ? `if (occOn && l.shape.z > 0.5 && (abs(n.y) < 0.5 || d2 > 10000.0) && d2 > 900.0 && (rad.r + rad.g + rad.b) * max(pow(max(ndl, 0.0), 0.72), 0.12) > 0.10) {
        let vis = worldClear(p, n, l.posRange.xyz);
        if (vis <= 0.01) { continue; }
        rad *= vis;
      }` : ''}
      if (quality >= 1u) {
        let brdf = ll_evalLocalGgxBrdf(n, V, L, albedo, rough, 0.0, clearcoat);
        diffSum += albedo * rad * brdf.diffFactor;
        if (ndl > 0.0) {
          let specMul = select(1.0, l.shape.w, l.shape.w > 0.0);
          let specBoost = ll_localLightSpecBoost(l.shape.y) * specMul;
          specSum += rad * (brdf.specFactor * specBoost);
          ${opts.withWet ? `if (wet > 0.02) {
            // Elongated wet-asphalt reflection streak toward the eye for car lights, signals, and street lamps (#2096: shared wet scale across uniform, clustered & ReSTIR).
            specSum += rad * (wetLightSheen(back, side, L, brdf.ndh, wet) * ll_wetLightSpecScale(l.shape.y));
          }` : ''}
        }
      } else {
        diffSum += albedo * rad * pow(max(ndl, 0.0), 0.72);
      }
    }
  }
  // A lacquered panel is a mirror to a lamp: on a flat plate the whole lobe lands at once and a car behind turned the
  // player's black tail panel white (#2591). Coated surfaces keep the glint and lose the flood.
  ${opts.withWet ? 'if (clearcoat > 0.05) { specSum = specSum * 0.3 / (1.0 + 0.6 * max(specSum.r, max(specSum.g, specSum.b))); }' : `// Black trim shows nothing but that flood, and went grey beside its glossier black edge. It gives up what is weaker than a
  // glint by the square, and what is left is a glint on gloss black but on satin, whose lobe is as wide as the plate, a sheen.
  let glare = max(specSum.r, max(specSum.g, specSum.b));
  let trim = 1.0 - smoothstep(0.02, 0.15, dot(albedo, vec3f(0.2126, 0.7152, 0.0722)));
  let satin = smoothstep(0.10, 0.22, rough) * (1.0 - smoothstep(0.70, 0.95, clearcoat));
  specSum *= mix(select(1.0, 0.3 / (1.0 + 0.6 * glare), clearcoat > 0.05), mix(0.45, 0.05, satin) * glare / (9.0 + glare * glare), trim);`}
  return ll_compressLocalLightHdr(diffSum, specSum);
}
`

/**
 * The lamps' diffuse light on a face, for a pass that paints its own materials with one irradiance (storefront-signs.ts):
 * the same mask, falloff and shoulder as `evalLocalLights`, without the highlight. `paint` is the albedo the shoulder
 * is taken at, so a cornice under a lamp stops where the wall behind it does.
 */
export const localLightsDiffuse = () => /* wgsl */ `
fn localIrradiance(p: vec3f, n: vec3f, paint: f32) -> vec3f {
  let gxy = vec2i(floor((p.xz - localLights.grid.xy) * localLights.grid.z));
  if (localLights.info.x == 0u || any(gxy < vec2i(0)) || any(gxy >= vec2i(${GRID_DIM}))) { return vec3f(0.0); }
  let idx = u32(gxy.y * ${GRID_DIM} + gxy.x);
  let packed = localLights.cells[idx >> 1u];
  let masks = select(packed.xy, packed.zw, (idx & 1u) != 0u);
  var sum = vec3f(0.0);
  for (var word = 0u; word < 2u; word++) {
    var mask = select(masks.x, masks.y, word == 1u);
    while (mask != 0u) {
      let l = localLights.items[word * 32u + countTrailingZeros(mask)];
      mask &= mask - 1u;
      let toL = l.posRange.xyz - p;
      let d2 = dot(toL, toL);
      let norm2 = d2 * l.posRange.w;
      if (norm2 >= 1.0 || d2 <= 1e-6) { continue; }
      let L = toL * inverseSqrt(d2);
      let ndl = dot(n, L);
      if (ndl <= 0.0) { continue; }
      var spot = 1.0;
      if (l.dirCone.w > -1.5) {
        let k = clamp((dot(-L, l.dirCone.xyz) - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
        spot = k * k * (3.0 - 2.0 * k);
        spot = mix(spot, spot * (0.38 + 0.62 * spot * spot), l.shape.y);
      }
      let win = 1.0 - norm2 * norm2;
      sum += l.colSpot.rgb * (win * win / (1.0 + d2 * l.shape.x) * spot * ndl);
    }
  }
  let peak = paint * max(sum.r, max(sum.g, sum.b));
  return sum / (1.0 + max(peak - ${LOCAL_DIFFUSE_KNEE.toFixed(2)}, 0.0) * ${LOCAL_DIFFUSE_SLOPE.toFixed(2)});
}
`

const QUALITY_LEVEL: Record<LightQuality, number> = { low: 0, medium: 1, high: 2 }

/** How far the player's low beam reaches (cells: 100 m), past the 30 m it reached before #662's retroreflection needed it. */
export const PLAYER_LOW_BEAM_RANGE = 1000
/** How far the player's high beam reaches (cells: 150 m). Other cars keep 30 m and 48 m: their beams light the road round them, not lane paint far ahead. */
export const PLAYER_HIGH_BEAM_RANGE = 1500

/** Per-preset lighting budgets, guaranteed reserves, & ranges (cells; 10 cells = 1 m). */
const TIER: Record<LightQuality, {
  maxLights: number
  maxStreet: number
  maxExtra: number
  carReserve: number
  streetReserve: number
  extraReserve: number
  carReach: number
  streetReach: number
  extraReach: number
  twinReach: number
  gridCell: number
}> = {
  low: { maxLights: 12, maxStreet: 5, maxExtra: 3, carReserve: 6, streetReserve: 3, extraReserve: 2, carReach: 550, streetReach: 580, extraReach: 420, twinReach: 0, gridCell: 150 },
  medium: { maxLights: 28, maxStreet: 12, maxExtra: 8, carReserve: 14, streetReserve: 7, extraReserve: 6, carReach: 950, streetReach: 900, extraReach: 750, twinReach: 0, gridCell: 190 },
  high: { maxLights: 48, maxStreet: 20, maxExtra: 14, carReserve: 24, streetReserve: 12, extraReserve: 10, carReach: 1300, streetReach: 1150, extraReach: 1050, twinReach: 240, gridCell: 220 },
}

// Pre-allocated flat candidate pool (zero per-frame JS heap allocations).
const MAX_CANDIDATES = 512
const MAX_CLUSTER_CANDIDATES = 2048
/** How far behind the eye a street lamp still counts (cells): its light reaches 215. */
const LAMP_BEHIND = 220
/** A lamp given less gloss than this is a dull one on the clustered path too. */
const DULL = 0.5
const CAND_STRIDE = 16 // px,py,pz, dx,dy,dz, cr,cg,cb, range, dHalf, cosOuter, cosInner, focus, shadow, spec
const CLUSTER_CAND_STRIDE = 15 // px,py,pz, dx,dy,dz, cr,cg,cb, range, dHalf, cosOuter, cosInner, focus, shadow
/** How far behind its lamp a tail light starts (cells: 30 mm), clear of the lens it would light from inside. */
const TAIL_STAND_OFF = 0.3
/** How far behind the midpoint of a car's tail lamps the one light for the pair starts (cells: 120 mm). */
const TAIL_PAIR_STAND_OFF = 1.2
/** World-space reach (cells) for the 512-light 3D frustum-clustered backend (400 m = DEFAULT_CLUSTER_Z_FAR). */
const CLUSTER_REACH = DEFAULT_CLUSTER_Z_FAR

/** Partial insertion/selection of top-K candidate indices by descending score (zero allocations). */
function selectTop(indices: Int32Array, count: number, scores: Float32Array, k: number): number {
  const n = Math.min(count, k)
  for (let i = 0; i < n; i++) {
    let best = i
    let bestS = scores[indices[i]]
    for (let j = i + 1; j < count; j++) {
      const s = scores[indices[j]]
      if (s > bestS) { bestS = s; best = j }
    }
    if (best !== i) {
      const tmp = indices[i]
      indices[i] = indices[best]
      indices[best] = tmp
    }
  }
  return n
}

/** O(N) average-time in-place quickselect placing the top-K highest-scoring indices in `indices[0..k)` (zero allocations). */
function partitionTopK(indices: Int32Array, count: number, scores: Float32Array, k: number): number {
  if (count <= k) return count
  let lo = 0, hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const pivot = scores[indices[mid]]
    let i = lo, j = hi
    while (i <= j) {
      while (scores[indices[i]] > pivot) i++
      while (scores[indices[j]] < pivot) j--
      if (i <= j) {
        const tmp = indices[i]
        indices[i] = indices[j]
        indices[j] = tmp
        i++; j--
      }
    }
    if (j >= k - 1) hi = j
    else if (i <= k - 1) lo = i
    else break
  }
  return k
}

export function createLocalLights(device: GPUDevice): LocalLights {
  const buffer = device.createBuffer({
    label: 'local lights',
    size: LIGHTS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const raw = new ArrayBuffer(LIGHTS_BYTES)
  const f32 = new Float32Array(raw)
  const u32 = new Uint32Array(raw)
  let headCount = 0
  const lampInvCell = GRID_DIM / (2 * CLUSTER_REACH)
  let faceCount = 0
  const writeLights = (words: number) => {
    u32[6] = u32[6] & 1 | faceCount << 8
    u32[7] = headCount
    device.queue.writeBuffer(buffer, 0, raw, 0, (headCount ? HEADS + headCount * 4 : faceCount ? FACES + faceCount * FACE_FLOATS : words) * 4)
  }

  // Flat candidate storage reused every frame.
  const candF32 = new Float32Array(MAX_CANDIDATES * CAND_STRIDE)
  const candScore = new Float32Array(MAX_CANDIDATES)
  const candKind = new Uint8Array(MAX_CANDIDATES)
  const carIdx = new Int32Array(MAX_CANDIDATES)
  const streetIdx = new Int32Array(MAX_CANDIDATES)
  const extraIdx = new Int32Array(MAX_CANDIDATES)
  const mergedIdx = new Int32Array(MAX_CANDIDATES)

  let candCount = 0
  let carCandCount = 0
  let streetCandCount = 0
  let extraCandCount = 0

  let activeCount = 0
  const emitted = new Float64Array(MAX_EMITTERS * EMITTER_STRIDE)
  let emittedCount = 0, carX = 0, carY = 0, carZ = 0
  let frameEyeX = 0, frameEyeY = 0, frameEyeZ = 0
  let frameFwdX = 0, frameFwdY = 0, frameFwdZ = -1
  let frameAncX = 0, frameAncY = 0, frameAncZ = 0
  let frameQuality: LightQuality = 'high'
  let frameTier = TIER.high
  let frameDark = 0
  let frameWet = 0
  let frameDayScale = 0.48
  // By full day a car's brake, reversing and hazard lamps add a faint blush to the street at most (two cars 9 m ahead
  // with all three lit move 0.7% of the picture by over 16 of 255): the lens glows, the street is the sun's. They used
  // to be counted all the same, and one car braking 170 m off put the whole screen on the night shader (#1880: 7.8 ms on
  // an integrated GPU). So by day they light nothing on their own. Once there is dusk, or anything that lights the
  // street by day too (a tunnel, a fire, a blast's flash, a strobe), they fade in over WASHED_FADE_MS, and
  // fade out again after it: a switch would be seen on the road behind the player's own car.
  // Head lamps are the same under an open sky (#2591): a car parked with its lamps on cost 0.6 ms a frame at noon for a pool
  // nobody sees. Under a roof they count.
  let washedUp = 0
  let washedAt = NaN
  let othersLit = false
  let headsWashed = false
  let skyNow = 0

  // Optional 512-light GPU compute 3D frustum-clustered backend (lazily initialized via initClustered()).
  // Staged into a priority-scored candidate pool and top-K selected in finishFrame() so nearby/in-view lights
  // never pop or drop out in dense neighborhoods when >512 street lamps fall within CLUSTER_REACH.
  let clustered: ClusteredLights | null = null
  let lightsDestroyed = false
  let clusterInitPromise: Promise<ClusteredLights> | null = null
  let clusterBindGroupLayout: GPUBindGroupLayout | null = null
  let clusterBindGroup: GPUBindGroup | null = null
  let clusterStagedCount = 0
  const clCandF32 = new Float32Array(MAX_CLUSTER_CANDIDATES * CLUSTER_CAND_STRIDE)
  const clCandScore = new Float32Array(MAX_CLUSTER_CANDIDATES)
  const clCandKind = new Uint8Array(MAX_CLUSTER_CANDIDATES)
  const clCandIdx = new Int32Array(MAX_CLUSTER_CANDIDATES)
  let clCandCount = 0
  // The lighting budget's scratch (light-budget.ts, `lightsBudget`): importance, kept flags, bands and the staged order.
  const clCandImp = new Float32Array(MAX_CLUSTER_CANDIDATES)
  const clCandKept = new Uint8Array(MAX_CLUSTER_CANDIDATES)
  const clCandBand = new Uint8Array(MAX_CLUSTER_CANDIDATES)
  const clCandOrder = new Int32Array(MAX_CLUSTER_CANDIDATES)
  const fogImp = new Float32Array(MAX_CANDIDATES)
  const fogIdx = new Int32Array(MAX_CANDIDATES)

  // Pre-allocated mutable camera parameter struct reused every frame in dispatchCluster() (zero GC).
  const camEye: [number, number, number] = [0, 0, 0]
  const camFwd: [number, number, number] = [0, 0, -1]
  const camRight: [number, number, number] = [1, 0, 0]
  const camUp: [number, number, number] = [0, 1, 0]
  const clusterCam = {
    eye: camEye,
    forward: camFwd,
    right: camRight,
    up: camUp,
    tanHalf: 0.577350269,
    aspect: 16 / 9,
    zNear: DEFAULT_CLUSTER_Z_NEAR,
    zFar: DEFAULT_CLUSTER_Z_FAR,
  }

  const stats: LocalLightsStats = {
    total: 0,
    car: 0,
    street: 0,
    extra: 0,
    quality: 'high',
    budget: TIER.high.maxLights,
    clustered: 0,
  }

  const pushUniform = (
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, dHalf: number, cosOuter: number, cosInner: number,
    focus: number, shadow: number, spec: number,
    score: number, kind: LightKind,
  ) => {
    if (candCount >= MAX_CANDIDATES) return
    const i = candCount++
    const o = i * CAND_STRIDE
    candF32[o] = px; candF32[o + 1] = py; candF32[o + 2] = pz
    candF32[o + 3] = dx; candF32[o + 4] = dy; candF32[o + 5] = dz
    candF32[o + 6] = cr; candF32[o + 7] = cg; candF32[o + 8] = cb
    candF32[o + 9] = range; candF32[o + 10] = dHalf
    candF32[o + 11] = cosOuter; candF32[o + 12] = cosInner
    candF32[o + 13] = focus; candF32[o + 14] = shadow; candF32[o + 15] = spec
    candScore[i] = score
    candKind[i] = kind
    if (kind === LIGHT_CAR) carIdx[carCandCount++] = i
    else if (kind === LIGHT_STREET) streetIdx[streetCandCount++] = i
    else extraIdx[extraCandCount++] = i
  }

  // Stages a candidate for the 512-light 3D frustum-clustered backend with priority scoring so finishFrame()
  // selects the highest-priority lights (matching uniform-tier priority instead of arbitrary insertion order).
  const pushCluster = (
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, dHalf: number, cosOuter: number, cosInner: number,
    focus: number, shadow: number,
    score: number, kind: LightKind,
  ) => {
    if (clustered === null || clCandCount >= MAX_CLUSTER_CANDIDATES) return
    const i = clCandCount++
    const o = i * CLUSTER_CAND_STRIDE
    clCandF32[o + 0] = px; clCandF32[o + 1] = py; clCandF32[o + 2] = pz
    clCandF32[o + 3] = dx; clCandF32[o + 4] = dy; clCandF32[o + 5] = dz
    clCandF32[o + 6] = cr; clCandF32[o + 7] = cg; clCandF32[o + 8] = cb
    clCandF32[o + 9] = range; clCandF32[o + 10] = dHalf
    clCandF32[o + 11] = cosOuter; clCandF32[o + 12] = cosInner
    clCandF32[o + 13] = focus; clCandF32[o + 14] = shadow
    clCandScore[i] = score
    clCandKind[i] = kind
    clCandIdx[i] = i
  }

  const flushClusterCandidates = () => {
    if (clustered === null) { clusterStagedCount = 0; stats.clustered = 0; return }
    const count = clCandCount
    if (count === 0) { clusterStagedCount = 0; stats.clustered = 0; return }
    const budget = lightBudget().clusterLights
    let order = clCandIdx
    let take: number
    let metric = clCandScore
    if (budget >= clustered.maxLights) {
      take = partitionTopK(clCandIdx, count, clCandScore, clustered.maxLights)
    } else {
      // Under the budget: the most important lights to this picture (light-budget.ts `lightImportance`), staged by
      // importance band so a cluster's cap keeps the brightest, in an order that holds from frame to frame.
      for (let i = 0; i < count; i++) {
        const o = i * CLUSTER_CAND_STRIDE
        const vx = clCandF32[o] - frameEyeX, vy = clCandF32[o + 1] - frameEyeY, vz = clCandF32[o + 2] - frameEyeZ
        clCandImp[i] = lightImportance(clCandScore[i], vx, vy, vz, Math.hypot(vx, vy, vz), clCandF32[o + 9], frameFwdX, frameFwdY, frameFwdZ)
      }
      metric = clCandImp
      const kept = partitionTopK(clCandIdx, count, clCandImp, Math.max(1, budget))
      clCandKept.fill(0, 0, count)
      for (let i = 0; i < kept; i++) clCandKept[clCandIdx[i]] = 1
      take = orderByBands(clCandKept, clCandImp, count, clCandBand, clCandOrder)
      order = clCandOrder
    }
    // Smoothly fade lights approaching the clustered budget cutoff (matching sign-light.ts & shop-light.ts)
    // so street lamps entering or leaving the cap glide in/out instead of popping at full brightness (#3272).
    let cutoff = 0
    if (count > take) {
      let best = 0
      for (let i = 0; i < take; i++) {
        const v = metric[order[i]]
        if (v > best) best = v
      }
      for (let i = take; i < count; i++) {
        const v = metric[clCandIdx[i]]
        if (v > cutoff) cutoff = v
      }
      if (!(best > cutoff)) cutoff = 0
    }
    const fadeBand = cutoff > 0 ? Math.max(cutoff * 0.5, 1.0) : 0
    let staged = 0
    for (let i = 0; i < take; i++) {
      const ci = order[i]
      const o = ci * CLUSTER_CAND_STRIDE
      const dHalf = clCandF32[o + 10]
      const scale = dHalf > 1 ? dHalf * dHalf : 1
      let fade = 1
      if (cutoff > 0) {
        const u = Math.min(1, Math.max(0, (metric[ci] - cutoff) / fadeBand))
        fade = u * u * (3 - 2 * u)
      }
      const gain = scale * fade
      const r = clCandF32[o + 6] * gain
      const g = clCandF32[o + 7] * gain
      const b = clCandF32[o + 8] * gain
      const cosOuter = clCandF32[o + 11]
      const kind = clCandKind[ci] as ClusterLightKind
      const shadowTag = clCandF32[o + 14] === 0 ? -1 : clCandF32[o + 14]
      const idx = cosOuter < -1.5
        ? clustered.addPoint(
            clCandF32[o + 0], clCandF32[o + 1], clCandF32[o + 2],
            r, g, b, clCandF32[o + 9], dHalf, shadowTag, kind, clCandF32[o + 13],
          )
        : clustered.addSpot(
            clCandF32[o + 0], clCandF32[o + 1], clCandF32[o + 2],
            clCandF32[o + 3], clCandF32[o + 4], clCandF32[o + 5],
            r, g, b, clCandF32[o + 9], cosOuter, clCandF32[o + 12], dHalf, shadowTag, kind, clCandF32[o + 13],
          )
      if (idx >= 0) staged++
    }
    clusterStagedCount = staged
    stats.clustered = staged
  }

  const pushEmit = (
    inUniform: boolean, inCluster: boolean,
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    cr: number, cg: number, cb: number,
    range: number, dHalf: number, cosOuter: number, cosInner: number,
    focus: number, shadow: number, spec: number,
    score: number, kind: LightKind, role: number, washed = false,
  ) => {
    if (!washed) othersLit = true
    else if (washedUp === 0) return
    else { cr *= washedUp; cg *= washedUp; cb *= washedUp }
    if (self.recordVehicleEmitters && emittedCount < MAX_EMITTERS) {
      const o = emittedCount++ * EMITTER_STRIDE
      emitted[o] = role
      emitted[o + 1] = px; emitted[o + 2] = py; emitted[o + 3] = pz
      emitted[o + 4] = carX; emitted[o + 5] = carY; emitted[o + 6] = carZ
    }
    if (inUniform) {
      pushUniform(px, py, pz, dx, dy, dz, cr, cg, cb, range, dHalf, cosOuter, cosInner, focus, shadow, spec, score, kind)
    }
    if (inCluster) {
      pushCluster(px, py, pz, dx, dy, dz, cr, cg, cb, range, dHalf, cosOuter, cosInner, focus, shadow, score, kind)
    }
  }

  const clearUniform = () => {
    if (activeCount === 0 && stats.total === 0 && !headCount && !u32[7] && !faceCount && !(u32[6] >>> 8)) return
    activeCount = 0
    stats.total = 0; stats.car = 0; stats.street = 0; stats.extra = 0
    u32[4] = 0
    writeLights(HEADER_FLOATS)
  }

  const clear = () => {
    headCount = 0
    faceCount = 0
    emittedCount = 0
    clearUniform()
    clCandCount = 0
    if (clustered !== null) {
      clustered.beginFrame(frameAncX, frameAncY, frameAncZ)
      clusterStagedCount = 0
      stats.clustered = 0
    }
  }

  const self: LocalLights = {
    buffer,
    get count() { return activeCount },
    stats,
    recordVehicleEmitters: false,
    vehicleEmitters() {
      const out: VehicleEmitter[] = []
      for (let i = 0; i < emittedCount; i++) {
        const o = i * EMITTER_STRIDE, tag = emitted[o]
        const side = tag >= SIDE_RIGHT ? 1 : tag >= SIDE_LEFT ? -1 : 0
        out.push({ role: LAMP_ROLES[tag & 15], side, at: [emitted[o + 1], emitted[o + 2], emitted[o + 3]], base: [emitted[o + 4], emitted[o + 5], emitted[o + 6]] })
      }
      return out
    },
    get clustered() { return clustered },
    get clusterCount() { return clusterStagedCount },
    get clusterBindGroupLayout() { return clusterBindGroupLayout },
    get clusterBindGroup() { return clusterBindGroup },
    get quality() { return frameQuality },
    get dark() { return frameDark },
    get eyeX() { return frameEyeX },
    get eyeY() { return frameEyeY },
    get eyeZ() { return frameEyeZ },
    get fwdX() { return frameFwdX },
    get fwdY() { return frameFwdY },
    get fwdZ() { return frameFwdZ },
    initClustered(maxLights = MAX_CLUSTER_LIGHTS) {
      if (lightsDestroyed) return Promise.reject(new Error('local lights destroyed'))
      if (clustered !== null) return Promise.resolve(clustered)
      if (clusterInitPromise !== null) return clusterInitPromise
      clusterInitPromise = import('./lights-cluster.ts').then(({ createClusteredLights }) => createClusteredLights(device, maxLights)).then((c) => {
        if (lightsDestroyed) {
          c.destroy()
          throw new Error('local lights destroyed')
        }
        const bgl = device.createBindGroupLayout({
          label: 'local-lights-cluster-bgl',
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          ],
        })
        const bg = device.createBindGroup({
          label: 'local-lights-cluster-bg',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: c.paramsBuffer } },
            { binding: 1, resource: { buffer: c.lightsBuffer } },
            { binding: 2, resource: { buffer: c.clusterGridBuffer } },
            { binding: 3, resource: { buffer: c.lightIndexBuffer } },
          ],
        })
        c.beginFrame(frameAncX, frameAncY, frameAncZ)
        clustered = c
        clusterBindGroupLayout = bgl
        clusterBindGroup = bg
        clusterStagedCount = 0
        stats.clustered = 0
        return c
      }, (err) => {
        clusterInitPromise = null
        throw err
      })
      return clusterInitPromise
    },
    dispatchCluster(encoder, view, aspect, zNear = DEFAULT_CLUSTER_Z_NEAR, zFar = DEFAULT_CLUSTER_Z_FAR, timing) {
      if (clustered === null) return
      camEye[0] = view.eye[0]; camEye[1] = view.eye[1]; camEye[2] = view.eye[2]
      camFwd[0] = view.forward[0]; camFwd[1] = view.forward[1]; camFwd[2] = view.forward[2]
      camRight[0] = view.right[0]; camRight[1] = view.right[1]; camRight[2] = view.right[2]
      camUp[0] = view.up[0]; camUp[1] = view.up[1]; camUp[2] = view.up[2]
      clusterCam.tanHalf = view.tanHalf
      clusterCam.aspect = aspect
      clusterCam.zNear = zNear
      clusterCam.zFar = zFar
      clustered.dispatch(encoder, clusterCam, timing)
    },
    destroyClustered() {
      if (clustered !== null) {
        clustered.destroy()
        clustered = null
      }
      clusterInitPromise = null
      clusterBindGroupLayout = null
      clusterBindGroup = null
      clusterStagedCount = 0
      stats.clustered = 0
    },
    destroy() {
      lightsDestroyed = true
      clusterInitPromise = null
      try {
        if (clustered !== null) {
          clustered.destroy()
          clustered = null
        }
      } catch { /* ignore */ }
      try { buffer.destroy() } catch { /* ignore */ }
    },
    clear,
    beginFrame(view, anchorX, anchorY, anchorZ, quality, dark, wet, roofed = 0, sky = 0) {
      candCount = 0
      emittedCount = 0
      carCandCount = 0
      streetCandCount = 0
      extraCandCount = 0
      clCandCount = 0
      clusterStagedCount = 0
      frameEyeX = view.eye[0]; frameEyeY = view.eye[1]; frameEyeZ = view.eye[2]
      frameFwdX = view.forward[0]; frameFwdY = view.forward[1]; frameFwdZ = view.forward[2]
      frameAncX = anchorX; frameAncY = anchorY; frameAncZ = anchorZ
      frameQuality = quality
      frameTier = TIER[quality]
      frameDark = dark
      frameWet = wet
      headsWashed = dark <= 0 && roofed < 0.25
      skyNow = sky
      const now = performance.now(), washedTo = dark > 0 || othersLit ? 1 : 0, step = (now - washedAt) / WASHED_FADE_MS
      washedUp = step >= 0 ? Math.max(washedUp - step, Math.min(washedUp + step, washedTo)) : washedTo
      washedAt = now
      othersLit = false
      headCount = 0
      faceCount = 0
      // Brake, hazard, flame & high-energy lights remain visible in daylight (0.48x), full strength at dusk/night.
      frameDayScale = 0.48 + 0.52 * Math.min(1, dark * 1.4)
      stats.quality = quality
      stats.budget = frameTier.maxLights
      stats.clustered = 0
      if (clustered !== null) {
        clustered.beginFrame(anchorX, anchorY, anchorZ)
      }
    },
    addPoint(px, py, pz, cr, cg, cb, range, dHalf, spec, priority, kind = LIGHT_EXTRA) {
      const vx = px - frameEyeX, vy = py - frameEyeY, vz = pz - frameEyeZ
      const dist = Math.hypot(vx, vy, vz)
      const reach = kind === LIGHT_CAR ? frameTier.carReach : kind === LIGHT_STREET ? frameTier.streetReach : frameTier.extraReach
      const inUniform = dist <= reach + range
      const inCluster = clustered !== null && dist <= CLUSTER_REACH + range
      if (!inUniform && !inCluster) return
      const ahead = vx * frameFwdX + vy * frameFwdY + vz * frameFwdZ
      if (ahead < -(range + 40)) return
      const inView = ahead > -30 ? 1.0 : 0.45
      const score = (priority / (1 + dist * 0.008)) * inView
      othersLit = true
      if (inUniform) {
        pushUniform(px, py, pz, 0, -1, 0, cr, cg, cb, range, dHalf, -2.0, -1.0, 0.0, 0.0, spec, score, kind)
      }
      if (inCluster) {
        pushCluster(px, py, pz, 0, -1, 0, cr, cg, cb, range, dHalf, -2.0, -1.0, 0.0, 0.0, score, kind)
      }
    },
    addSpot(px, py, pz, dx, dy, dz, cr, cg, cb, range, dHalf, cosOuter, cosInner, focus, shadow, spec, priority, kind = LIGHT_EXTRA, keepHue = false) {
      if (kind === LIGHT_EXTRA && !keepHue) {
        const peak = Math.max(cr, cg, cb)
        const minC = Math.min(cr, cg, cb)
        const satRatio = peak > 1e-4 ? (peak - minC) / peak : 0
        // Saturated chromatic street spotlights (traffic signals) keep crisp wet-road glint without flooding buildings/trucks.
        if (satRatio > 0.72 && range >= 70) {
          const lum = cr * 0.299 + cg * 0.587 + cb * 0.114
          const scale = 0.28
          cr = (cr * 0.82 + lum * 0.18) * scale
          cg = (cg * 0.82 + lum * 0.18) * scale
          cb = (cb * 0.82 + lum * 0.18) * scale
          range = Math.min(range, 72)
          dHalf = Math.min(dHalf, 16)
          cosOuter = Math.max(cosOuter, 0.35)
          cosInner = Math.max(cosInner, cosOuter + 0.35)
          spec = Math.min(spec * 1.45, 1.8)
        }
      }
      const vx = px - frameEyeX, vy = py - frameEyeY, vz = pz - frameEyeZ
      const dist = Math.hypot(vx, vy, vz)
      const reach = kind === LIGHT_CAR ? frameTier.carReach : kind === LIGHT_STREET ? frameTier.streetReach : frameTier.extraReach
      const inUniform = dist <= reach + range
      const inCluster = clustered !== null && dist <= CLUSTER_REACH + range
      if (!inUniform && !inCluster) return
      const ahead = vx * frameFwdX + vy * frameFwdY + vz * frameFwdZ
      const facing = dx * frameFwdX + dy * frameFwdY + dz * frameFwdZ
      // A light behind the camera counts if its cone points forward into the view, and a lamp, which shines down, while its
      // pool may still be seen (as `addStreetLamps` has it): a bridge's went out as one drove out from under it (#2325).
      if (kind === LIGHT_STREET ? ahead < -LAMP_BEHIND : ahead < -50 && (dist > range + 60 || facing < 0.2)) return
      const inv = 1 / (Math.hypot(dx, dy, dz) || 1)
      const ndx = dx * inv, ndy = dy * inv, ndz = dz * inv
      const inView = ahead > -40 ? 1.0 : 0.45
      const score = (priority / (1 + dist * 0.008)) * inView
      othersLit = true
      if (inUniform) {
        pushUniform(px, py, pz, ndx, ndy, ndz, cr, cg, cb, range, dHalf, cosOuter, cosInner, focus, shadow, spec, score, kind)
      }
      if (inCluster) {
        // (The clusters keep no gloss of a light's own: a dull one's is what its focus, which it has none of, is under 0.)
        pushCluster(px, py, pz, ndx, ndy, ndz, cr, cg, cb, range, dHalf, cosOuter, cosInner, focus === 0 && spec < DULL ? spec - 1 : focus, shadow, score, kind)
      }
    },
    addSignFace(px, py, pz, ux, uz, halfWide, halfHigh, cr, cg, cb, nx = 0, nz = 0) {
      // A dry street mirrors nothing.
      if (frameWet <= 0.01 || faceCount >= MAX_SIGN_FACES) return
      const at = FACES + faceCount++ * FACE_FLOATS
      f32[at] = px - frameAncX; f32[at + 1] = py - frameAncY; f32[at + 2] = pz - frameAncZ; f32[at + 3] = halfWide
      f32[at + 4] = ux; f32[at + 5] = uz; f32[at + 6] = halfHigh; f32[at + 7] = Math.sign(nz * ux - nx * uz)
      f32[at + 8] = cr; f32[at + 9] = cg; f32[at + 10] = cb; f32[at + 11] = 0
    },
    addVehicle(
      bx, by, bz,
      fx, fy, fz,
      rx, ry, rz,
      ux, uy, uz,
      halfLen, halfWide, height,
      head, brake, rev, hazard, boost,
      player,
      lampMask,
      lampAt,
      exhaustTips,
      covered = 0,
    ) {
      const vx = bx - frameEyeX, vy = by - frameEyeY, vz = bz - frameEyeZ
      const dist = Math.hypot(vx, vy, vz)
      const inUniform = player || dist <= frameTier.carReach
      const inCluster = clustered !== null && (player || dist <= CLUSTER_REACH)
      if (!Number.isFinite(dist) || (!inUniform && !inCluster)) return
      const ahead = vx * frameFwdX + vy * frameFwdY + vz * frameFwdZ
      const behind = ahead < -60
      const facingView = fx * frameFwdX + fz * frameFwdZ
      // Skip cars far behind the camera unless their forward beam shines into the view.
      if (!player && behind && (dist > 340 || facingView < 0.25)) return

      if (self.recordVehicleEmitters) { carX = bx; carY = by; carZ = bz }
      const lampY = Math.min(height * 0.44, 8.8)
      const tailY = Math.min(height * 0.50, 10.2)
      const baseScore = (player ? 1000 : 120) / (1 + dist * 0.008) * (behind ? 0.45 : 1.0)
      const maskAt = (idx: 0 | 1 | 2 | 3) => {
        if (!lampMask) return 1
        const v = lampMask[idx]
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1
      }
      const fl = maskAt(0)
      const fr = maskAt(1)
      const rl = maskAt(2)
      const rr = maskAt(3)
      // A light at each lamp for the player's car on Medium and High, and on High for cars near enough to tell them
      // apart; one between the lamps otherwise, so Low's 12 lights are not taken from the street (#1984).
      const twin = (player && frameQuality !== 'low') || (frameQuality === 'high' && dist < frameTier.twinReach)
      const latOff = Math.max(3.5, halfWide * 0.68)

      // 1. Headlights (low beam & high beam).
      // Use shadow = 0.0 on car headlights so low-mounted lamps (~0.75 m) glide smoothly across SF's 10 cm sloped
      // street voxel steps instead of slicing the light pool off at 2 m with a jagged staircase shadow (#262).
      if (head > 0.02 && (fl > 0.02 || fr > 0.02)) {
        const hi = Math.max(0, Math.min(1, head - 1.0))
        const low = Math.min(head, 1.0)
        // The player's own beams reach as a real low beam does (#662): far enough down the road that retroreflective
        // lane paint and signs light 50-100 m ahead. Light still falls off by inverse square past the beam's `dHalf`, so
        // dark asphalt at 60 m takes about a twentieth of what it takes at 15 m; only the retro lobe brings the paint back.
        // Other cars keep the #584 reach; every car uses the #584 spread and pitch.
        const range = player ? (hi > 0.2 ? PLAYER_HIGH_BEAM_RANGE : PLAYER_LOW_BEAM_RANGE) : hi > 0.2 ? 540 : 380
        const dHalf = hi > 0.2 ? 115 : 82
        const pitchDown = hi > 0.2 ? 0.135 : 0.195
        const d0x = fx - ux * pitchDown, d0y = fy - uy * pitchDown, d0z = fz - uz * pitchDown
        const inv0 = 1 / (Math.hypot(d0x, d0y, d0z) || 1)
        const dx = d0x * inv0, dy = d0y * inv0, dz = d0z * inv0
        const heads = lampAt?.head
        const left = heads?.[0] ?? null, right = heads?.[1] ?? null
        const boxFwd = Math.max(0, halfLen - 2.0)
        // A car with one marked lamp has no place for the other side's light: its one light is lit by that lamp alone.
        const lone = !!heads && !(left && right)
        const loneCorner = !lone ? 1 : left ? fl : fr
        // Each lamp of a pair takes 0.76 of one beam. A lone marked lamp keeps a whole beam's strength, never more than
        // the pair threw for the same damage.
        const pairShare = twin && !lone ? 0.76 : 1.0
        // A street car's lamps come on by themselves in fog, under a sky far brighter than their beams (#3120). Only what
        // they throw gives way: the lens and the tail lamps are lit by `head`. A flash (`hi`) and the player's own lamps
        // throw what they always did. A broken or lone lamp gives way like any other, or it would outshine every whole car.
        const share = player || hi > 0 ? 1 : beamUnderSky(skyNow, covered)
        const power = (low * 8.4 + hi * 4.2) * pairShare * share
        // Ranked by what it throws, so a washed-out beam takes no slot from a brake light or a tunnel lamp.
        const headScore = baseScore * share
        const cr = 1.0 * power
        const cg = (0.93 + 0.05 * hi) * power
        const cb = (0.82 + 0.14 * hi) * power
        const cosOuter = twin ? 0.77 : hi > 0.2 ? 0.34 : 0.42
        const cosInner = twin ? (hi > 0.2 ? 0.96 : 0.92) : hi > 0.2 ? 0.88 : 0.78
        const focus = 1.0
        const spec = hi > 0.2 ? 1.45 : 1.15

        if (twin) {
          const sc = headScore * (1.35 + hi * 0.35)
          for (let side = -1; side <= 1; side += 2) {
            const corner = side === -1 ? fl : fr
            const own = side === -1 ? left : right
            if (corner <= 0.02 || (heads && !own)) continue
            const fwdOff = own ? own[0] : boxFwd, up = own ? own[1] : lampY, lat = own ? own[2] : latOff * side
            const toe = side * 0.085
            const sx = dx + rx * toe, sy = dy + ry * toe, sz = dz + rz * toe
            const invS = 1 / (Math.hypot(sx, sy, sz) || 1)
            const lit = lone ? Math.min(corner, 0.76 * (fl + fr)) : corner
            pushEmit(
              inUniform, inCluster,
              bx + fx * fwdOff + ux * up + rx * lat, by + fy * fwdOff + uy * up + ry * lat, bz + fz * fwdOff + uz * up + rz * lat,
              sx * invS, sy * invS, sz * invS,
              cr * lit, cg * lit, cb * lit, range, dHalf, cosOuter, cosInner,
              focus, 0.0, spec, sc, LIGHT_CAR, ROLE_HEAD | sideBit(side), headsWashed,
            )
          }
        } else {
          const oneEyed = Math.abs(fl - fr) > 0.3
          const beamScale = oneEyed ? 0.55 * Math.max(fl, fr) : 0.5 * (fl + fr)
          if (beamScale > 0.02 && loneCorner > 0.02) {
            // Between the lamps, or in the one still working.
            const a = left ?? right, b = right ?? left
            const only = oneEyed ? (fr > fl ? right : left) : null
            const fwdOff = only ? only[0] : a && b ? (a[0] + b[0]) * 0.5 : boxFwd
            const up = only ? only[1] : a && b ? (a[1] + b[1]) * 0.5 : lampY
            // One light for a pair sits on the centreline, as it always has: lamp centres that differ a little from
            // side to side must not pull it off.
            const lat = only ? only[2] : left && right ? 0 : a ? a[2] : oneEyed ? (fr > fl ? latOff : -latOff) : 0
            pushEmit(
              inUniform, inCluster,
              bx + fx * fwdOff + ux * up + rx * lat, by + fy * fwdOff + uy * up + ry * lat, bz + fz * fwdOff + uz * up + rz * lat, dx, dy, dz,
              cr * beamScale, cg * beamScale, cb * beamScale, range, dHalf, cosOuter, cosInner,
              focus, 0.0, spec, headScore * (1.3 + hi * 0.3), LIGHT_CAR, ROLE_HEAD, headsWashed,
            )
          }
        }
      }

      const nightFade = Math.min(1, frameDark * 1.4)
      const lampDayScale = 0.15 + 0.85 * nightFade

      // 2. Taillights & brake lights (rear crimson glow).
      const tailUniform = inUniform && (player || dist < Math.min(frameTier.carReach, 850))
      const tailCluster = inCluster && (player || dist < Math.min(CLUSTER_REACH, 2200))
      const tailMask = 0.5 * (rl + rr)
      if ((head > 0.02 || brake > 0.04) && tailMask > 0.02 && (tailUniform || tailCluster)) {
        const stop = Math.min(brake, 1.35)
        const tail = Math.min(head, 1.0)
        const braking = stop > 0.05
        const wetTailBoost = 1 + frameWet * 0.65 * nightFade
        const wetBrakeBoost = 1 + frameWet * 0.90 * nightFade
        const full = Math.max(tail * 0.85 * wetTailBoost, stop * (7.4 - 5.2 * nightFade) * (0.03 + 0.97 * nightFade) * wetBrakeBoost)
        if (full * tailMask > 0.12) {
          const tails = lampAt?.tail
          const left = tails?.[0] ?? null, right = tails?.[1] ?? null
          const lone = !!tails && !(left && right)
          const loneCorner = !lone ? 1 : left ? rl : rr
          const d0x = -fx - ux * 0.42, d0y = -fy - uy * 0.42, d0z = -fz - uz * 0.42
          const inv0 = 1 / (Math.hypot(d0x, d0y, d0z) || 1)
          const green = 0.012
          const blue = 0.003
          const brakeRange = braking ? Math.round(52 + 44 * nightFade) : Math.round(64 + 36 * nightFade)
          const brakeHalf = braking ? Math.round(14 + 11 * nightFade) : Math.round(16 + 12 * nightFade)
          const spec = (braking ? 1.65 + 0.65 * nightFade : 1.15 + 0.35 * nightFade) * (1 + frameWet * 0.70 * nightFade)
          const score = baseScore * (braking ? 1.15 : 0.85)
          if (twin) {
            // Each lamp takes half, so the pair throws what the one light between them did.
            for (let side = -1; side <= 1; side += 2) {
              const corner = side === -1 ? rl : rr
              const own = side === -1 ? left : right
              if (corner <= 0.02 || (tails && !own)) continue
              const back = own ? own[0] + TAIL_STAND_OFF : halfLen + 1.2, up = own ? own[1] : tailY, lat = own ? own[2] : latOff * side
              const power = full * (lone ? Math.min(corner, tailMask) : 0.5 * corner)
              pushEmit(
                tailUniform, tailCluster,
                bx - fx * back + ux * up + rx * lat, by - fy * back + uy * up + ry * lat, bz - fz * back + uz * up + rz * lat,
                d0x * inv0, d0y * inv0, d0z * inv0,
                power, green * power, blue * power,
                brakeRange, brakeHalf, 0.08, 0.55,
                0.0, 0.0, spec, score, LIGHT_CAR, ROLE_TAIL | sideBit(side), true,
              )
            }
          } else if (loneCorner > 0.02) {
            const a = left ?? right, b = right ?? left
            // The middle of a car's tail stands further back than its lamps on most bodies, so one light for the pair
            // keeps the old clearance: 30 mm behind the lamps' midpoint is inside the body on three of the fleet.
            const back = a && b ? (a[0] + b[0]) * 0.5 + TAIL_PAIR_STAND_OFF : halfLen + 1.2
            const up = a && b ? (a[1] + b[1]) * 0.5 : tailY
            const lat = left && right ? 0 : a ? a[2] : 0
            const power = full * tailMask
            pushEmit(
              tailUniform, tailCluster,
              bx - fx * back + ux * up + rx * lat, by - fy * back + uy * up + ry * lat, bz - fz * back + uz * up + rz * lat,
              d0x * inv0, d0y * inv0, d0z * inv0,
              power, green * power, blue * power,
              brakeRange, brakeHalf, 0.08, 0.55,
              0.0, 0.0, spec, score, LIGHT_CAR, ROLE_TAIL, true,
            )
          }
        }
      }

      // 3. Reverse lights (paired crisp cool white at rear tail/reverse lamp housings, #2096).
      const revUniform = inUniform && (player || dist < 550)
      const revCluster = inCluster && (player || dist < 1200)
      if (rev > 0.05 && tailMask > 0.02 && (revUniform || revCluster)) {
        const tails = lampAt?.tail
        const left = tails?.[0] ?? null, right = tails?.[1] ?? null
        const d0x = -fx - ux * 0.58, d0y = -fy - uy * 0.58, d0z = -fz - uz * 0.58
        const inv0 = 1 / (Math.hypot(d0x, d0y, d0z) || 1)
        const wetRevBoost = 1 + frameWet * 0.90 * nightFade
        const full = rev * 8.4 * lampDayScale * wetRevBoost
        const spec = 1.65 * (1 + frameWet * 0.55 * nightFade)
        const revLat = Math.max(3.2, halfWide * 0.58)
        const lone = tails ? !left !== !right : false
        if (twin) {
          for (let side = -1; side <= 1; side += 2) {
            const corner = side === -1 ? rl : rr
            const own = side === -1 ? left : right
            if (corner <= 0.02 || (tails && !own)) continue
            const back = own ? own[0] + TAIL_STAND_OFF : halfLen + 1.2
            const up = own ? own[1] : tailY
            const lat = own ? own[2] : revLat * side
            const power = full * (lone ? Math.min(corner, tailMask) : 0.5 * corner)
            pushEmit(
              revUniform, revCluster,
              bx - fx * back + ux * up + rx * lat, by - fy * back + uy * up + ry * lat, bz - fz * back + uz * up + rz * lat,
              d0x * inv0, d0y * inv0, d0z * inv0,
              0.85 * power, 0.94 * power, 1.0 * power,
              165, 48, 0.0, 0.52, 0.0, 0.0, spec, baseScore * 1.05, LIGHT_CAR, ROLE_REVERSE | sideBit(side), true,
            )
          }
        } else {
          const a = left ?? right, b = right ?? left
          const back = a && b ? (a[0] + b[0]) * 0.5 + TAIL_PAIR_STAND_OFF : halfLen + 1.2
          const up = a && b ? (a[1] + b[1]) * 0.5 : tailY
          const lat = left && right ? 0 : a ? a[2] : 0
          const power = full * tailMask
          pushEmit(
            revUniform, revCluster,
            bx - fx * back + ux * up + rx * lat, by - fy * back + uy * up + ry * lat, bz - fz * back + uz * up + rz * lat,
            d0x * inv0, d0y * inv0, d0z * inv0,
            0.85 * power, 0.94 * power, 1.0 * power,
            165, 48, 0.0, 0.52, 0.0, 0.0, spec, baseScore * 1.05, LIGHT_CAR, ROLE_REVERSE, true,
          )
        }
      }

      // 4. 4-way amber hazard blinkers (complements stuck robotaxi's amber roof LiDAR dome).
      const hazUniform = inUniform && (player || dist < 600)
      const hazCluster = inCluster && (player || dist < 1400)
      if (hazard > 0.05 && (hazUniform || hazCluster)) {
        const power = hazard * 1.25 * frameDayScale
        pushEmit(
          hazUniform, hazCluster,
          bx + ux * lampY, by + uy * lampY, bz + uz * lampY,
          0, -1, 0,
          1.0 * power, 0.28 * power, 0.01 * power,
          105, 34, -2.0, -1.0, 0.0, 0.0, 0.85, baseScore * 0.90, LIGHT_CAR, ROLE_HAZARD, true,
        )
      }

      // 5. Nitrous boost exhaust glow (player boost): split outboard left/right clusters so quad/dual pipes cast twin road reflections (#2096).
      if (boost > 0.05) {
        const emitBoostPoint = (cf: number, cu: number, cr: number, scale: number, range: number, dHalf: number, spec: number, roleTag: number) => {
          const power = boost * 5.0 * scale
          pushEmit(
            inUniform, inCluster,
            bx + fx * cf + ux * cu + rx * cr,
            by + fy * cf + uy * cu + ry * cr,
            bz + fz * cf + uz * cu + rz * cr,
            0, -1, 0,
            0.16 * power, 0.74 * power, 1.0 * power,
            range, dHalf, -2.0, -1.0, 0.0, 0.0, spec, baseScore * 1.4, LIGHT_CAR, roleTag,
          )
        }
        if (Array.isArray(exhaustTips)) {
          let sumF = 0, sumU = 0, sumR = 0, tipCount = 0
          let lF = 0, lU = 0, lR = 0, lCount = 0
          let rF = 0, rU = 0, rR = 0, rCount = 0
          for (let i = 0; i < exhaustTips.length; i++) {
            const tip = exhaustTips[i]
            if (tip && Number.isFinite(tip[0]) && Number.isFinite(tip[1]) && Number.isFinite(tip[2])) {
              sumF += tip[0]; sumU += tip[1]; sumR += tip[2]; tipCount++
              if (tip[2] < -4) { lF += tip[0]; lU += tip[1]; lR += tip[2]; lCount++ }
              else if (tip[2] > 4) { rF += tip[0]; rU += tip[1]; rR += tip[2]; rCount++ }
            }
          }
          if (lCount > 0 && rCount > 0) {
            emitBoostPoint(lF / lCount - 1.5, lU / lCount, lR / lCount, 0.58, 125, 34, 1.35, ROLE_BOOST | SIDE_LEFT)
            emitBoostPoint(rF / rCount - 1.5, rU / rCount, rR / rCount, 0.58, 125, 34, 1.35, ROLE_BOOST | SIDE_RIGHT)
          } else if (tipCount > 0) {
            emitBoostPoint(sumF / tipCount - 1.5, sumU / tipCount, sumR / tipCount, 1.0, 145, 40, 1.25, ROLE_BOOST)
          }
        } else {
          const backOff = halfLen + 2.5
          emitBoostPoint(-backOff, 4.5, 0, 1.0, 155, 44, 1.2, ROLE_BOOST)
        }
      }
    },
    addStreetLamps(lamps, count = lamps.length, nightW = 0, meshHeads = false, reach) {
      if (frameDark <= 0.02 || count < 3) return
      const uniformReach = frameTier.streetReach
      const uniformReach2 = uniformReach * uniformReach
      const hasCluster = clustered !== null
      const baseReach = hasCluster ? Math.max(uniformReach, CLUSTER_REACH) : uniformReach
      const maxReach = reach !== undefined && Number.isFinite(reach) && reach > 0 ? Math.min(baseReach, reach) : baseReach
      const maxReach2 = maxReach * maxReach
      const fadeStart = maxReach * 0.8
      const fadeSpan = Math.max(1, maxReach - fadeStart)
      const uniformFadeStart = uniformReach * 0.8
      const uniformFadeSpan = Math.max(1, uniformReach - uniformFadeStart)
      // Style C (#1117): at full night the lamp pools carry the contrast, so they outshine the unlit walls; dusk keeps today's.
      // The colour warms to sodium amber on the same gate, so the pool reads warm under the indigo lift. The gate is the
      // daylight, not `frameDark`: the lamps are already fully on at dusk and in a downpour.
      const style = 1 + (STREET_LAMP_GAIN - 1) * nightW
      const power = 2.6 * Math.min(1, frameDark * 1.25) * style
      const tint = streetLampTint(nightW), cr = tint[0] * power, cg = tint[1] * power, cb = tint[2] * power
      for (let i = 0; i < count; i += 3) {
        const lx = lamps[i], ly = lamps[i + 1], lz = lamps[i + 2]
        const dx = lx - frameEyeX, dy = ly - frameEyeY, dz = lz - frameEyeZ
        const d2 = dx * dx + dy * dy + dz * dz
        const ahead = dx * frameFwdX + dy * frameFwdY + dz * frameFwdZ
        if (ahead < -LAMP_BEHIND) continue
        if (meshHeads && frameWet > 0.01 && headCount < MAX_HEADS && d2 <= CLUSTER_REACH * CLUSTER_REACH) {
          if (!headCount) {
            u32.fill(0, BUCKETS, HEADS)
            f32[LAMP_GRID] = frameEyeX - frameAncX - CLUSTER_REACH
            f32[LAMP_GRID + 1] = frameEyeZ - frameAncZ - CLUSTER_REACH
            f32[LAMP_GRID + 2] = lampInvCell
            f32[LAMP_GRID + 3] = f32[LAMP_GRID + 7] = ly - frameAncY
            f32[LAMP_GRID + 4] = cr
            f32[LAMP_GRID + 5] = cg * 0.55 + cr * 0.45
            f32[LAMP_GRID + 6] = cb * 0.55 + cr * 0.45
          }
          f32[LAMP_GRID + 3] = Math.min(f32[LAMP_GRID + 3], ly - frameAncY)
          f32[LAMP_GRID + 7] = Math.max(f32[LAMP_GRID + 7], ly - frameAncY)
          const x = Math.min(GRID_DIM - 1, Math.floor((dx + CLUSTER_REACH) * lampInvCell))
          const z = Math.min(GRID_DIM - 1, Math.floor((dz + CLUSTER_REACH) * lampInvCell))
          const bucket = BUCKETS + x + GRID_DIM * z, at = HEADS + headCount * 4
          f32[at] = lx - frameAncX
          f32[at + 1] = ly - frameAncY
          f32[at + 2] = lz - frameAncZ
          f32[at + 3] = u32[bucket]
          u32[bucket] = ++headCount
        }
        if (d2 > maxReach2) continue
        const dist = Math.sqrt(d2)
        const tAhead = ahead >= -20 ? 1 : ahead <= -LAMP_BEHIND ? 0 : (ahead + LAMP_BEHIND) / (LAMP_BEHIND - 20)
        const inView = 0.7 + 0.3 * tAhead * tAhead * (3 - 2 * tAhead)
        const score = (65 / (1 + dist * 0.008)) * inView
        // Smooth outer-radius & behind-camera fade so street lamps glide in/out at `lampRadius` instead of popping (#3272).
        let behindFade = 1
        if (ahead < -60) {
          const u = Math.max(0, (ahead + LAMP_BEHIND) / (LAMP_BEHIND - 60))
          behindFade = u * u * (3 - 2 * u)
        }
        let outerFade = behindFade
        if (dist > fadeStart) {
          const u = Math.max(0, (maxReach - dist) / fadeSpan)
          outerFade *= u * u * (3 - 2 * u)
        }
        if (outerFade <= 1e-4) continue
        if (d2 <= uniformReach2) {
          let uFade = outerFade
          if (dist > uniformFadeStart) {
            const u = Math.max(0, (uniformReach - dist) / uniformFadeSpan)
            uFade = Math.min(uFade, behindFade * u * u * (3 - 2 * u))
          }
          if (uFade > 1e-4) {
            pushUniform(
              lx, ly - LAMP_DROP, lz,
              0, -1, 0, cr * uFade, cg * uFade, cb * uFade,
              215, 82, -0.05, 0.58, 0.0, 0, 1.0,
              score, LIGHT_STREET,
            )
          }
        }
        if (hasCluster) {
          pushCluster(
            lx, ly - LAMP_DROP, lz,
            0, -1, 0, cr * outerFade, cg * outerFade, cb * outerFade,
            215, 82, -0.05, 0.58, 0.0, 0,
            score, LIGHT_STREET,
          )
        }
      }
    },
    finishFrame() {
      flushClusterCandidates()
      if (candCount === 0) { clearUniform(); return }

      // Fair per-category reservations so dense traffic/depots never starve street lamps, signals, canopies, or LiDAR domes,
      // while redistributing any unused reserve slots to the highest-scoring remaining lights across all categories.
      const capCar = selectTop(carIdx, carCandCount, candScore, frameTier.maxLights)
      const capStreet = selectTop(streetIdx, streetCandCount, candScore, frameTier.maxStreet)
      const capExtra = selectTop(extraIdx, extraCandCount, candScore, frameTier.maxExtra)
      const takeCar = Math.min(capCar, frameTier.carReserve)
      const takeStreet = Math.min(capStreet, frameTier.streetReserve)
      const takeExtra = Math.min(capExtra, frameTier.extraReserve)

      let n = 0
      for (let i = 0; i < takeCar; i++) mergedIdx[n++] = carIdx[i]
      for (let i = 0; i < takeStreet; i++) mergedIdx[n++] = streetIdx[i]
      for (let i = 0; i < takeExtra; i++) mergedIdx[n++] = extraIdx[i]

      let spare = 0
      const overflowBase = n
      for (let i = takeCar; i < capCar; i++) mergedIdx[overflowBase + spare++] = carIdx[i]
      for (let i = takeStreet; i < capStreet; i++) mergedIdx[overflowBase + spare++] = streetIdx[i]
      for (let i = takeExtra; i < capExtra; i++) mergedIdx[overflowBase + spare++] = extraIdx[i]

      const room = frameTier.maxLights - n
      if (room > 0 && spare > 0) {
        const extraTake = Math.min(room, spare)
        for (let i = 0; i < extraTake; i++) {
          let best = overflowBase + i
          let bestS = candScore[mergedIdx[best]]
          for (let j = i + 1; j < spare; j++) {
            const s = candScore[mergedIdx[overflowBase + j]]
            if (s > bestS) { bestS = s; best = overflowBase + j }
          }
          if (best !== overflowBase + i) {
            const tmp = mergedIdx[overflowBase + i]
            mergedIdx[overflowBase + i] = mergedIdx[best]
            mergedIdx[best] = tmp
          }
        }
        n += extraTake
      }

      if (n === 0) { clearUniform(); return }
      activeCount = n

      // 8x8 XZ spatial grid centered ahead of the camera so visible street space gets full grid coverage.
      const cellSize = frameTier.gridCell
      const halfSpan = (GRID_DIM * cellSize) * 0.5
      const fl = Math.hypot(frameFwdX, frameFwdZ) || 1
      const bias = cellSize * 1.15
      const gridOrigX = (frameEyeX - frameAncX) + (frameFwdX / fl) * bias - halfSpan
      const gridOrigZ = (frameEyeZ - frameAncZ) + (frameFwdZ / fl) * bias - halfSpan
      const invCell = 1 / cellSize

      f32[0] = gridOrigX
      f32[1] = gridOrigZ
      f32[2] = invCell
      f32[3] = frameWet
      u32[4] = n
      u32[5] = QUALITY_LEVEL[frameQuality]
      u32[6] = frameQuality === 'high' ? 1 : 0 // (and the sign faces, writeLights)

      // Clear 8x8 spatial tile 64-bit masks.
      u32.fill(0, HEADER_FLOATS, HEADER_FLOATS + CELLS_U32)

      let carN = 0, streetN = 0, extraN = 0
      const itemsBase = HEADER_FLOATS + CELLS_U32
      for (let i = 0; i < n; i++) {
        const ci = mergedIdx[i]
        const o = ci * CAND_STRIDE
        const k = candKind[ci]
        if (k === LIGHT_CAR) carN++
        else if (k === LIGHT_STREET) streetN++
        else extraN++

        const px = candF32[o] - frameAncX
        const py = candF32[o + 1] - frameAncY
        const pz = candF32[o + 2] - frameAncZ
        const dx = candF32[o + 3], dy = candF32[o + 4], dz = candF32[o + 5]
        const range = candF32[o + 9]
        const dHalf = candF32[o + 10]
        const cosOuter = candF32[o + 11]
        const cosInner = candF32[o + 12]

        const dst = itemsBase + i * LIGHT_FLOATS
        f32[dst + 0] = px; f32[dst + 1] = py; f32[dst + 2] = pz; f32[dst + 3] = 1 / Math.max(range * range, 1)
        f32[dst + 4] = dx; f32[dst + 5] = dy; f32[dst + 6] = dz; f32[dst + 7] = cosOuter
        f32[dst + 8] = candF32[o + 6]; f32[dst + 9] = candF32[o + 7]; f32[dst + 10] = candF32[o + 8]
        f32[dst + 11] = 1 / Math.max(cosInner - cosOuter, 0.001)
        f32[dst + 12] = 1 / Math.max(dHalf * dHalf, 1)
        f32[dst + 13] = candF32[o + 13]
        f32[dst + 14] = candF32[o + 14]
        f32[dst + 15] = candF32[o + 15]

        // Tight horizontal XZ footprint for directional spotlights (avoids wasting tile bits behind headlights).
        let minX = px - range, maxX = px + range, minZ = pz - range, maxZ = pz + range
        if (cosOuter > 0.15) {
          const sinA = Math.sqrt(Math.max(0, 1 - cosOuter * cosOuter))
          const tipX = px + dx * range, tipZ = pz + dz * range
          const pad = range * sinA + 18
          minX = Math.min(px - 18, tipX - pad)
          maxX = Math.max(px + 18, tipX + pad)
          minZ = Math.min(pz - 18, tipZ - pad)
          maxZ = Math.max(pz + 18, tipZ + pad)
        }
        const gx0 = Math.max(0, Math.floor((minX - gridOrigX) * invCell))
        const gx1 = Math.min(GRID_DIM - 1, Math.floor((maxX - gridOrigX) * invCell))
        const gz0 = Math.max(0, Math.floor((minZ - gridOrigZ) * invCell))
        const gz1 = Math.min(GRID_DIM - 1, Math.floor((maxZ - gridOrigZ) * invCell))
        const word = i >>> 5
        const bit = (1 << (i & 31)) >>> 0
        for (let gz = gz0; gz <= gz1; gz++) {
          let cellOff = HEADER_FLOATS + (gz * GRID_DIM + gx0) * 2 + word
          for (let gx = gx0; gx <= gx1; gx++, cellOff += 2) {
            u32[cellOff] = (u32[cellOff] | bit) >>> 0
          }
        }
      }

      stats.total = n; stats.car = carN; stats.street = streetN; stats.extra = extraN
      // Upload header + 8x8 tile masks + active lights only (never copies unused tail slots).
      writeLights(itemsBase + n * LIGHT_FLOATS)
    },
    feedFroxel(froxel, maxLights = 64) {
      froxel.beginLights()
      if (activeCount <= 0) return
      const limit = Math.min(activeCount, Math.max(0, maxLights), lightBudget().froxelLights)
      // Under the lighting budget the fog takes the most important lights (light-budget.ts), not the first: the uniform
      // list puts every car's lamps before the street's.
      let pick = mergedIdx
      if (limit < Math.min(activeCount, Math.max(0, maxLights))) {
        for (let i = 0; i < activeCount; i++) {
          const ci = mergedIdx[i]
          const o = ci * CAND_STRIDE
          const vx = candF32[o] - frameEyeX, vy = candF32[o + 1] - frameEyeY, vz = candF32[o + 2] - frameEyeZ
          fogImp[i] = lightImportance(candScore[ci], vx, vy, vz, Math.hypot(vx, vy, vz), candF32[o + 9], frameFwdX, frameFwdY, frameFwdZ)
          fogIdx[i] = i
        }
        selectTop(fogIdx, activeCount, fogImp, limit)
        for (let i = 0; i < limit; i++) fogIdx[i] = mergedIdx[fogIdx[i]]
        pick = fogIdx
      }
      for (let i = 0; i < limit; i++) {
        const ci = pick[i]
        const o = ci * CAND_STRIDE
        const kind = candKind[ci]
        const px = candF32[o], py = candF32[o + 1], pz = candF32[o + 2]
        const dx = candF32[o + 3], dy = candF32[o + 4], dz = candF32[o + 5]
        const cr = candF32[o + 6], cg = candF32[o + 7], cb = candF32[o + 8]
        const range = candF32[o + 9]
        const dHalf = candF32[o + 10]
        const cosOuter = candF32[o + 11]
        const cosInner = candF32[o + 12]
        const isHeadlight = kind === LIGHT_CAR && cosOuter > 0.3
        const aniso = isHeadlight ? 0.72 : kind === LIGHT_CAR ? 0.56 : kind === LIGHT_STREET ? 0.50 : 0.45
        const volScale = isHeadlight ? 1.45 : kind === LIGHT_CAR ? 0.72 : kind === LIGHT_STREET ? 0.85 : 0.95
        if (cosOuter < -1.5) {
          froxel.addPoint(px, py, pz, cr, cg, cb, range, dHalf, aniso, volScale)
        } else {
          froxel.addSpot(px, py, pz, dx, dy, dz, cr, cg, cb, range, cosOuter, cosInner, dHalf, aniso, volScale)
        }
      }
    },
  }
  return self
}
