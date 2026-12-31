// Analytic overhead catenary wire renderer (#836).
// Replaces jagged, stair-stepped 10 cm voxel overhead trolley/utility wires with smooth, depth-tested,
// screen-space anti-aliased catenary ribbons drawn directly into the linear HDR scene buffer before
// TAA and bloom (after the background composite when volumetric fog is active), with anchor-relative f64->f32 precision,
// minimum pixel half-width floor (Phone Wire AA), sunlit golden-hour cylindrical rim, atmospheric haze
// attenuation, and exact camera motion vectors for ghost-free TSR/TAA accumulation.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { FROXEL_FOG_WGSL, type FroxelFogPass } from './froxel-fog.ts'
import { WIND_SAMPLE_UNIFORM_BYTES, WIND_SAMPLE_WGSL, windFieldBindings, type WindFieldPass } from './wind-field.ts'

/** Subdivisions along each pole-to-pole / hanger-to-hanger catenary span (`2 * (N + 1)` strip verts/span). */
export const CATENARY_SEGMENTS = 12
export const WIRE_SIM_NODES = CATENARY_SEGMENTS + 1 // 13 nodes per span (0 and 12 pinned)
export const CATENARY_STRIP_VERTS = 2 * (CATENARY_SEGMENTS + 1)
/** Maximum instanced wire spans rendered in one frame (32 bytes/span -> 128 KB GPU buffer). */
export const MAX_CATENARY_SPANS = 4096
/** Default light-space wire shadow map resolution (texels per cascade side; 512 on constrained/phone). */
export const DEFAULT_WIRE_SHADOW_RESOLUTION = 1024
export const WIRE_SHADOW_CASCADE_COUNT = 2 as const
/** Half-width/height of Cascade 0 (28 m, 5.5 cm texels @ 1024) and Cascade 1 (102.4 m, 20 cm texels @ 1024) in 10 cm cells. */
export const WIRE_SHADOW_CASCADE_RADII: readonly [number, number] = [280, 1024]
/** Half-depth span along the sun ray for each wire shadow cascade in 10 cm cells. */
export const WIRE_SHADOW_DEPTH_HALVES: readonly [number, number] = [2400, 3600]
const INSTANCE_FLOATS = 8 // 2 x vec4f (32 bytes)
const UNIFORM_FLOATS = 60 // 240 bytes (16-byte aligned; adds simFlags vec4f)
const WIRE_SIM_UNIFORM_BYTES = 64 // 4 x vec4f
const WIRE_SIM_MAX_VEL = 240.0 // cells/s (24 m/s hard stability cap)
const WIRE_SIM_MAX_DISP_CAP = 22.0 // cells (2.2 m hard displacement cap)
import { WIRE_SHADOW_STRUCTS_WGSL, WIRE_SHADOW_UNIFORM_BYTES } from './march-shade-wgsl.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
export { WIRE_SHADOW_UNIFORM_BYTES, WIRE_SHADOW_WGSL, wireShadowBindings } from './march-shade-wgsl.ts'

/** Default visual tuning constants (pixels / cells) exposed for tests and calibration. */
export const CATENARY_DEFAULTS = {
  /** Minimum core half-width in render pixels so thin wires stay crisp without bloating in the far corridor. */
  minHalfPx: 0.58,
  /** Soft anti-aliasing fringe added outside `coreHalfPx` in render pixels. */
  aaPadPx: 0.50,
  /** Distance (cells, 10 cm) where far overhead wires begin tapering smoothly into skyline haze (150 m). */
  fadeStart: 1500,
  /** Distance (cells, 10 cm) where far overhead wires finish fading out inside the loaded L0 tile boundary (275 m). */
  maxDist: 2750,
  /** Maximum atmospheric fog blend applied to distant wires (`froxelFog` also runs after `overlay-tbdr`, so cap low to keep dark silhouettes crisp in golden-hour/morning light). */
  fogMax: 0.18,
} as const

/** Default analytic wire shadow tuning constants (exposed for tests and calibration). */
export const WIRE_SHADOW_DEFAULTS = {
  /** Beer-Lambert optical strength for a single full-coverage cable shadow at nominal street height (~52% direct sun attenuation at midday). */
  opticalStrength: 0.78,
  /** Minimum direct-sun visibility floor inside overlapping wire penumbras (real 3 cm cables never cast a 0.0 pitch-black umbra on the street). */
  minVisFloor: 0.24,
  /** Solar angular-diameter penumbra softening slope per 10 cm cell of ray distance beyond 5 m. */
  rayPenumbraSlope: 0.0032,
  /** Outer cascade blend fraction between Cascade 0 and Cascade 1. */
  cascadeBlendFraction: 0.15,
  /** Outer fade fraction at the edge of Cascade 1 so shadows dissolve invisibly to 1.0. */
  outerFadeFraction: 0.15,
} as const

export interface CatenaryWiresOptions {
  /** Resolution per cascade side of the 2-cascade light-space `rg16float` wire shadow map (default `1024`). */
  readonly shadowResolution?: number
}

/** Pure CPU evaluation of a catenary span at parameter `t` in `[0, 1]` (matches WGSL vertex shader exactly). */
export function evalCatenaryPoint(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  sagCells: number,
  t: number,
): [number, number, number] {
  const s = Math.max(0, Math.min(1, t))
  const drop = 4 * s * (1 - s) * sagCells
  return [
    ax + (bx - ax) * s,
    ay + (by - ay) * s - drop,
    az + (bz - az) * s,
  ]
}

/** Default parabolic catenary sag (cells) for a horizontal span of `lengthCells` (10 cm cells). */
export function catenarySagForLength(lengthCells: number): number {
  return Math.max(0.12, Math.min(3.2, lengthCells * lengthCells * 0.000025))
}

export interface CatenaryLighting {
  /** Unit direction toward the sun (or moon at night). */
  readonly sunDir: readonly [number, number, number]
  /** Linear HDR direct sun colour (from `march.overlaySun`). */
  readonly sunColor: readonly [number, number, number]
  /** Linear HDR ambient sky colour (from `march.overlayAmbient`). */
  readonly ambientColor: readonly [number, number, number]
  /** Linear HDR horizon / fog in-scatter colour matching the scene's sky & froxel haze. */
  readonly hazeColor: readonly [number, number, number]
  /** Atmospheric extinction coefficient per cell (10 cm). */
  readonly hazeDensity: number
  /** Fog/haze onset distance in cells (10 cm), matching `froxelFog` `nearDist`. */
  readonly hazeNear: number
  /** Daylight factor `0..1`. */
  readonly day: number
  /** Golden-hour low-sun factor `0..1`. */
  readonly goldenLow: number
  /** Optional override for minimum screen-space half-width in pixels (default `0.78`). */
  readonly minHalfPx?: number
  /** Optional override for far fade start/end distances in cells. */
  readonly fadeStart?: number
  readonly maxDist?: number
}

export interface CatenaryWiresStats {
  readonly spans: number
  readonly segments: number
  readonly active: boolean
  readonly uploads: number
  readonly shadowActive: boolean
  readonly shadowResolution: number
  readonly shadowRenders: number
  readonly physicsEnabled: boolean
  readonly physicsSteps: number
}

export interface CatenaryWires {
  /**
   * Updates the anchored GPU instance buffer from a flat stride-8 span array
   * `[ax, ay, az, bx, by, bz, sagCells, radiusCells, ...]` in world cells (10 cm).
   * Subtracts `anchor` in f64 before writing f32 GPU instances so SF coordinates never jitter.
   * Detects rapid endpoint movement / pole-knockdown snaps (#1450) to inject GPU whip impulses.
   */
  setSpans(spans: readonly number[], anchor: readonly [number, number, number]): number
  /** Enables or disables the GPU spring-mass compute pass (false on Mobile/Low for 0 ms physics cost, #1561). */
  setPhysicsEnabled(enabled: boolean): void
  /** Injects a localized snap-whip impulse (world 10 cm cells) into all wire spans near a knocked-down pole or blast. */
  triggerPoleSnap(
    worldPos: readonly [number, number, number],
    impulseDir: readonly [number, number, number],
    strengthCellsPerSec?: number,
    radiusCells?: number,
  ): void
  /**
   * Advances the GPU spring-mass compute solver (`cs_wire_step`, 2 substeps/frame) sampling the shared 3D
   * wind/shockwave field for wind sway, vehicle draft sag, and pole-snap whip (#1561).
   */
  stepPhysics(
    encoder: GPUCommandEncoder,
    dt: number,
    time: number,
    windField?: WindFieldPass | null,
    timestampWrites?: GPUComputePassTimestampWrites,
  ): boolean
  /**
   * Updates and renders the 2-cascade texel-snapped light-space analytic wire shadow map (`rg16float`)
   * storing coverage (`R`) and coverage-weighted signed sun-axis offset (`G`) for `march-shade.ts`.
   * Re-rasterizes only cascades whose snapped origin, sun direction, or span upload changed.
   */
  renderShadows(
    encoder: GPUCommandEncoder,
    eye: readonly [number, number, number],
    sunDir: readonly [number, number, number],
    marchAnchor: readonly [number, number, number],
    strength: number,
  ): boolean
  /** Uploads camera, lighting, and temporal uniforms before `overlay-tbdr` begins; returns true when spans will draw. */
  prepare(
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): boolean
  /** Draw the prepared strips once. Supply the volume only after compositing fog on the background. */
  record(pass: GPURenderPassEncoder, fog?: FroxelFogPass): void
  /** Standalone draw helper for unit tests and isolated GPU harnesses. */
  draw(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    velocityView?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): void
  /** Uniform buffer (`WireShadowUniforms`, anchored to `marchAnchor`) for `@group(3)` in `march-shade.ts`. */
  readonly shadowUniformBuffer: GPUBuffer
  /** 2-cascade `rg16float` `2d-array` view (`R = coverage`, `G = coverage * wireSunOffsetCells`) for `march-shade.ts`. */
  readonly shadowTextureView: GPUTextureView
  /** Linear clamp-to-edge sampler for `sampleCatenaryWireShadow`. */
  readonly shadowSampler: GPUSampler
  /** GPU storage buffer of per-node current displacements (`vec4f` x `WIRE_SIM_NODES` per span) for diagnostics/tests. */
  readonly simDispBuffer: GPUBuffer
  readonly shadowActive: boolean
  readonly physicsActive: boolean
  readonly count: number
  stats(): CatenaryWiresStats
  /** Exercises catenary wire velocity and colour pipelines on hidden warmup targets without mutating spans (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView },
  ): boolean
  clear(): void
  destroy(): void
}

/**
 * Generates WGSL bindings for `WIRE_SHADOW_WGSL`:
 *   - `@binding(start + 0)` `wireShadow`: `var<uniform> WireShadowUniforms`
 *   - `@binding(start + 1)` `wireShadowTex`: `texture_2d_array<f32>`
 *   - `@binding(start + 2)` `wireShadowSamp`: `sampler`
 */


/**
 * GPU spring-mass compute solver (`cs_wire_step`, `@workgroup_size(16, 1, 1)`) for overhead trolley/utility wires (#1561).
 * 1 workgroup per active span (`13` nodes: endpoints `0` and `12` pinned, `1..11` dynamic).
 * Integrates aerodynamic cross-wind drag from the shared 3D wind/shockwave field, vehicle draft sag,
 * neighbor tension springs, pendulum restoring stiffness, exponential damping, and pole-snap whip impulses.
 */
export const CATENARY_WIRE_SIM_WGSL = /* wgsl */ `
struct WireSpan {
  aSag: vec4f,
  bRad: vec4f,
}

struct WireSimU {
  // xyz: windGridOrigin - spanAnchor (cells), w: hasWindField (0 or 1)
  windOffset: vec4f,
  // x: dt (s, clamped <= 1/30), y: time (s), z: spanCount, w: resetAll (0 or 1)
  stepInfo: vec4f,
  // x: stretchK, y: lateralRestoreK, z: vertRestoreK, w: damping (1/s)
  springParams: vec4f,
  // x: maxVel (cells/s), y: maxDispCap (cells), z: aeroDrag, w: draftGain
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> simU: WireSimU;
@group(0) @binding(1) var<storage, read> spans: array<WireSpan>;
@group(0) @binding(2) var<storage, read_write> wireDisp: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> wirePrevDisp: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> wireVel: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> wireSnap: array<vec4f>;
${windFieldBindings(1, 0)}
${WIND_SAMPLE_WGSL}

const NODES: u32 = ${WIRE_SIM_NODES}u;
const SEGS: u32 = ${CATENARY_SEGMENTS}u;

var<workgroup> shD: array<vec3f, 16>;

@compute @workgroup_size(16, 1, 1)
fn cs_wire_step(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let spanIdx = wid.x;
  let k = lid.x;
  let totalSpans = u32(simU.stepInfo.z);
  let activeSpan = spanIdx < totalSpans;
  let activeNode = activeSpan && k < NODES;
  let base = spanIdx * NODES;
  let nodeIdx = base + k;

  var d = vec3f(0.0);
  var v = vec3f(0.0);
  var snap = vec4f(0.0);
  var aPos = vec3f(0.0);
  var bPos = vec3f(0.0);
  var sag = 0.5;
  var spanLen = 40.0;
  var t = 0.0;

  if (activeNode) {
    let sp = spans[spanIdx];
    aPos = sp.aSag.xyz;
    bPos = sp.bRad.xyz;
    sag = max(sp.aSag.w, 0.0);
    spanLen = max(length(bPos - aPos), 4.0);
    t = f32(k) / f32(SEGS);
    snap = wireSnap[spanIdx];
    // snap.w < -1.5 signals a clean per-span reset when slots shift during a restring (zero inherited state or phantom whip).
    let resetSpan = simU.stepInfo.w >= 0.5 || snap.w < -1.5;
    if (!resetSpan) {
      d = wireDisp[nodeIdx].xyz;
      v = wireVel[nodeIdx].xyz;
      // Guard against non-finite values from corrupted or uninitialized state.
      if (!(dot(d, d) >= 0.0 && dot(d, d) < 1e8)) { d = vec3f(0.0); }
      if (!(dot(v, v) >= 0.0 && dot(v, v) < 1e8)) { v = vec3f(0.0); }
    }
    // Preserve previous-frame displacement for exact TAA velocity vectors before stepping.
    wirePrevDisp[nodeIdx] = vec4f(d, 0.0);
  }
  shD[k] = d;
  workgroupBarrier();

  let fullDt = clamp(simU.stepInfo.x, 0.0, 0.0333333);
  let h = fullDt * 0.5;
  let isInterior = activeNode && k > 0u && k < SEGS;
  let maxDisp = clamp(spanLen * 0.14, 2.0, simU.limits.y);
  let maxVel = simU.limits.x;

  // Inject one-shot pole-snap whip impulse once per trigger, weighted toward the snapped pole.
  // snap.w < -1.5 resets slot state first; snap.w < -2.5 resets AND still applies a symmetric blast impulse.
  if (isInterior && (snap.w >= -1.5 || snap.w < -2.5) && dot(snap.xyz, snap.xyz) > 1e-4) {
    let arch = sin(3.14159265 * t);
    // snap.w in [-1.5, -0.25) => end A snapped; snap.w > 0.25 => end B snapped; ~0 or < -2.5 => symmetric blast/both.
    var endWeight = arch;
    if (snap.w >= -1.5 && snap.w < -0.25) {
      endWeight = arch * (1.45 - 0.95 * t);
    } else if (snap.w > 0.25) {
      endWeight = arch * (0.50 + 0.95 * t);
    }
    // Add transverse whip oscillation mode (sin 2*pi*t) so snapping lines visibly lash back & forth.
    let whipMode = sin(6.2831853 * t) * 0.32 * select(1.0, -1.0, snap.w > 0.25);
    v += snap.xyz * endWeight + vec3f(snap.z * whipMode, -abs(snap.y) * 0.18 * arch, -snap.x * whipMode);
  }
  if (activeSpan && k == 0u && (snap.w < -1.5 || dot(snap.xyz, snap.xyz) > 1e-4)) {
    wireSnap[spanIdx] = vec4f(0.0);
  }

  // Two symplectic substeps per frame: read-then-barrier-then-write prevents any shared-memory data race across backends.
  for (var sub = 0u; sub < 2u; sub++) {
    let dL = select(vec3f(0.0), shD[k - 1u], isInterior);
    let dR = select(vec3f(0.0), shD[k + 1u], isInterior);
    workgroupBarrier();
    if (isInterior && h > 1e-5) {
      let pRest = mix(aPos, bPos, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
      let tanRaw = (bPos - aPos) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
      let tanLen = length(tanRaw);
      let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

      // Sample shared 3D wind/shockwave velocity (m/s -> cells/s via * 10).
      var windCells = vec3f(0.0);
      var gustE = 0.0;
      if (simU.windOffset.w > 0.5) {
        let wf = sampleWindFieldAt(pRest + d, simU.windOffset.xyz);
        windCells = wf.xyz * 10.0;
        gustE = wf.a;
      }
      // Aerodynamic cross-wind drag acts perpendicular to the cable tangent.
      let relAir = windCells - v;
      let perpAir = relAir - tanW * dot(relAir, tanW);
      let perpSpd = min(length(perpAir), 350.0);
      let aeroForce = perpAir * (simU.limits.z * (0.45 + 0.008 * perpSpd));

      // Vehicle draft sag: downward air velocity pulls overhead cables into a smooth dynamic dip.
      let downDraft = min(windCells.y, 0.0) * simU.limits.w;
      // Subtle high-frequency Aeolian vortex flutter in strong gusts.
      let flutterPhase = simU.stepInfo.y * 5.2 + f32(spanIdx) * 1.7 + t * 9.42;
      let aeroFlutter = vec3f(0.0, sin(flutterPhase) * gustE * 6.5, 0.0);

      // Wind moves a wire about as far as it hangs, so a taut one keeps its line. The trolley wire is one long wire cut
      // into 12 m spans that hang 4 cm: swung like slack ones, each bowed on its own and the wire zigzagged (#2504).
      let slack = clamp(sag / (spanLen * 0.03), 0.05, 1.0);

      // Neighbor stretch coupling + geometric catenary pendulum restoring force.
      let fSpring = (dL + dR - 2.0 * d) * simU.springParams.x;
      let sagStiff = clamp(2.2 / max(sag, 0.8), 0.55, 2.2);
      let fRestore = -vec3f(
        d.x * simU.springParams.y * sagStiff,
        d.y * simU.springParams.z * sagStiff,
        d.z * simU.springParams.y * sagStiff,
      );

      let acc = fSpring + fRestore + (aeroForce + vec3f(0.0, downDraft, 0.0) + aeroFlutter) * slack;
      let damp = exp(-simU.springParams.w * h);
      v = (v + acc * h) * damp;

      // Hard physical velocity & displacement clamps + finite guard.
      let v2 = dot(v, v);
      if (!(v2 >= 0.0 && v2 < 1e9)) {
        v = vec3f(0.0);
      } else if (v2 > maxVel * maxVel) {
        v *= maxVel * inverseSqrt(v2);
      }
      d += v * h;
      let d2 = dot(d, d);
      if (!(d2 >= 0.0 && d2 < 1e9)) {
        d = vec3f(0.0);
        v = vec3f(0.0);
      } else if (d2 > maxDisp * maxDisp) {
        d *= maxDisp * inverseSqrt(d2);
        v *= 0.65;
      }
    }
    if (activeNode) {
      shD[k] = select(vec3f(0.0), d, isInterior);
    }
    workgroupBarrier();
  }

  if (activeNode) {
    let finalD = select(vec3f(0.0), d, isInterior);
    let finalV = select(vec3f(0.0), v, isInterior);
    wireDisp[nodeIdx] = vec4f(finalD, length(finalV));
    wireVel[nodeIdx] = vec4f(finalV, 0.0);
  }
}
`

/** Light-space orthographic analytic catenary wire shadow caster shader (`rg16float`, additive coverage + weighted sun-offset). */
export const CATENARY_WIRE_SHADOW_CASTER_WGSL = /* wgsl */ `
${WIRE_SHADOW_STRUCTS_WGSL}

struct WireCascadeSelect {
  index: u32,
  simEnabled: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> wireShadow: WireShadowUniforms;
@group(0) @binding(1) var<uniform> wireCascadeSel: WireCascadeSelect;
@group(0) @binding(2) var<storage, read> wireDispShadow: array<vec4f>;

struct ShadowOut {
  @builtin(position) pos: vec4f,
  @location(0) edgeCells: f32,
  @location(1) coreHalf: f32,
  @location(2) aaPad: f32,
  @location(3) energyScale: f32,
  @location(4) sPos: f32,
}

const SHADOW_SEGMENTS = ${CATENARY_SEGMENTS}u;
const SHADOW_NODES = ${WIRE_SIM_NODES}u;

@vertex fn vs_shadow(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32,
  @location(0) aSag: vec4f,
  @location(1) bRad: vec4f,
) -> ShadowOut {
  let c = wireShadow.cascades[wireCascadeSel.index];
  let segIdx = vid >> 1u;
  let side = select(-1.0, 1.0, (vid & 1u) != 0u);
  let t = f32(segIdx) / f32(SHADOW_SEGMENTS);

  let sag = aSag.w;
  var p = mix(aSag.xyz, bRad.xyz, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
  var tanRaw = (bRad.xyz - aSag.xyz) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
  if (wireCascadeSel.simEnabled != 0u) {
    let base = inst * SHADOW_NODES;
    p += wireDispShadow[base + segIdx].xyz;
    let prevIdx = select(segIdx - 1u, 0u, segIdx == 0u);
    let nextIdx = min(segIdx + 1u, SHADOW_SEGMENTS);
    let dDiff = wireDispShadow[base + nextIdx].xyz - wireDispShadow[base + prevIdx].xyz;
    tanRaw += dDiff * (f32(SHADOW_SEGMENTS) / f32(max(nextIdx - prevIdx, 1u)));
  }
  let tanLen = length(tanRaw);
  let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

  let rel = p - c.originInvR.xyz;
  let uPos = dot(rel, c.axisUTexel.xyz);
  let vPos = dot(rel, c.axisVInvDepth.xyz);
  let sPos = clamp(dot(rel, c.axisSDepthHalf.xyz), -c.axisSDepthHalf.w, c.axisSDepthHalf.w);

  let tanUV = vec2f(dot(tanW, c.axisUTexel.xyz), dot(tanW, c.axisVInvDepth.xyz));
  let tanUVLen = length(tanUV);
  let perpUV = select(vec2f(1.0, 0.0), vec2f(-tanUV.y, tanUV.x) / max(tanUVLen, 1e-5), tanUVLen > 1e-4);

  // Energy-conserving light-space AA: keep every cable at least ~1 texel wide so diagonal shadows
  // never break into dashes or shimmer, while scaling peak optical density inversely with widening
  // so Cascade 1 stays soft and subtle instead of bloating into thick dark bars.
  let texelSize = c.axisUTexel.w;
  let physHalf = max(abs(bRad.w), 0.15) + 0.35;
  let minCoreHalf = texelSize * 0.90;
  let aaPad = texelSize * 0.95;
  let coreHalf = max(physHalf, minCoreHalf);
  let drawHalf = coreHalf + aaPad;
  let energyScale = clamp(physHalf / coreHalf, 0.24, 1.0);

  let uvCorner = vec2f(uPos, vPos) + perpUV * (side * drawHalf);
  var out: ShadowOut;
  out.pos = vec4f(uvCorner.x * c.originInvR.w, uvCorner.y * c.originInvR.w, 0.5, 1.0);
  out.edgeCells = side * drawHalf;
  out.coreHalf = coreHalf;
  out.aaPad = aaPad;
  out.energyScale = energyScale;
  out.sPos = sPos;
  return out;
}

@fragment fn fs_shadow(in: ShadowOut) -> @location(0) vec4f {
  let d = abs(in.edgeCells);
  let profile = 1.0 - smoothstep(in.coreHalf * 0.12, in.coreHalf + in.aaPad, d);
  let cov = profile * in.energyScale;
  return vec4f(cov, cov * in.sPos, 0.0, 0.0);
}
`

export const CATENARY_WIRES_WGSL = /* wgsl */ `
struct CatenaryU {
  eyeRel: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, goldenLow: f32,
  sunDir: vec3f, hasPrevCam: f32,
  sunColor: vec3f, hazeNear: f32,
  ambientColor: vec3f, hazeDensity: f32,
  hazeColor: vec3f, maxDist: f32,
  viewport: vec2f, jitter: vec2f,
  minHalfPx: f32, aaPadPx: f32, fadeStart: f32, fogMax: f32,
  prevViewProj: mat4x4f,
  simFlags: vec4f, // x: simEnabled (0 or 1), yzw: pad
}
@group(0) @binding(0) var<uniform> u: CatenaryU;
@group(0) @binding(1) var<storage, read> wireDisp: array<vec4f>;
@group(0) @binding(2) var<storage, read> wirePrevDisp: array<vec4f>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) edgePx: f32,
  @location(1) coreHalfPx: f32,
  @location(2) coverage: f32,
  @location(3) dist: f32,
  @location(4) tanW: vec3f,
  @location(5) sideDir: vec3f,
  @location(6) viewDir: vec3f,
  @location(7) curClip: vec4f,
  @location(8) prevClip: vec4f,
}

const NEAR_Z = ${NEAR}.0;
const FAR_Z = ${FAR}.0;
const SEGMENTS = ${CATENARY_SEGMENTS}u;
const WIRE_NODES = ${WIRE_SIM_NODES}u;

@vertex fn vs(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32,
  @location(0) aSag: vec4f,
  @location(1) bRad: vec4f,
) -> Out {
  let segIdx = vid >> 1u;
  let side = select(-1.0, 1.0, (vid & 1u) != 0u);
  let t = f32(segIdx) / f32(SEGMENTS);

  let sag = aSag.w;
  let pRest = mix(aSag.xyz, bRad.xyz, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
  var curDisp = vec3f(0.0);
  var prevDisp = vec3f(0.0);
  var tanRaw = (bRad.xyz - aSag.xyz) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
  if (u.simFlags.x > 0.5) {
    let base = inst * WIRE_NODES;
    curDisp = wireDisp[base + segIdx].xyz;
    prevDisp = wirePrevDisp[base + segIdx].xyz;
    let prevIdx = select(segIdx - 1u, 0u, segIdx == 0u);
    let nextIdx = min(segIdx + 1u, SEGMENTS);
    let dDiff = wireDisp[base + nextIdx].xyz - wireDisp[base + prevIdx].xyz;
    tanRaw += dDiff * (f32(SEGMENTS) / f32(max(nextIdx - prevIdx, 1u)));
  }
  let p = pRest + curDisp;
  let tanLen = length(tanRaw);
  let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

  let rel = p - u.eyeRel;
  let dist = max(length(rel), 1.0);
  let viewDir = rel / dist;
  let dCenter = dot(rel, u.forward);

  let perpRaw = cross(tanW, viewDir);
  let perpLen = length(perpRaw);
  let fbRaw = cross(tanW, u.up);
  let fbLen = length(fbRaw);
  let sideDir = select(
    select(u.right, fbRaw / max(fbLen, 1e-5), fbLen > 1e-4),
    perpRaw / max(perpLen, 1e-5),
    perpLen > 1e-4,
  );

  // Phone-wire AA: enforce a solid opaque core in the foreground/midground so bright HDR sunlit
  // parapets (4-6 linear) cannot bleed through, while progressively thinning screen-space width
  // with distance so parallel pairs stay delicate hairlines instead of merging into a heavy band.
  let safeD = max(dCenter, NEAR_Z);
  let pixelWorld = (2.0 * safeD * u.tanHalf) / max(u.viewport.y, 1.0);
  let physHalfPx = abs(bRad.w) / max(pixelWorld, 1e-5);
  let distFade = 1.0 - smoothstep(u.fadeStart, u.maxDist, dist);
  let distThin = smoothstep(450.0, 2200.0, dist);
  let effMinHalfPx = mix(u.minHalfPx, u.minHalfPx * 0.62, distThin);
  let coreHalfPx = max(physHalfPx, effMinHalfPx);
  let drawHalfPx = coreHalfPx + mix(u.aaPadPx, u.aaPadPx * 0.76, distThin);
  let worldHalf = drawHalfPx * pixelWorld;
  let coverage = distFade;

  let pCorner = p + sideDir * (side * worldHalf);
  let prevCorner = (pRest + prevDisp) + sideDir * (side * worldHalf);
  let relCorner = pCorner - u.eyeRel;
  let d = dot(relCorner, u.forward);
  let clip = vec4f(
    dot(relCorner, u.right) / (u.tanHalf * u.aspect),
    dot(relCorner, u.up) / u.tanHalf,
    NEAR_Z,
    d,
  );

  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitter.x * clip.w, clip.y - u.jitter.y * clip.w, clip.z, clip.w);
  // A line that moved since the last picture (its radius is told negative) has no place in it to keep from ("fs_vel").
  out.prevClip = select(u.prevViewProj * vec4f(prevCorner, 1.0), vec4f(0.0), bRad.w < 0.0);
  out.edgePx = side * drawHalfPx;
  out.coreHalfPx = coreHalfPx;
  out.coverage = coverage;
  out.dist = dist;
  out.tanW = tanW;
  out.sideDir = sideDir;
  out.viewDir = viewDir;
  return out;
}

fn evalWireFs(in: Out) -> vec4f {
  let distPx = abs(in.edgePx);
  // Crisp hairline AA: keep centerline fully opaque while tapering cleanly to zero across the fringe.
  let aaEdge = 1.0 - smoothstep(max(0.0, in.coreHalfPx - 0.10), in.coreHalfPx + 0.50, distPx);
  let alpha = clamp(aaEdge * in.coverage, 0.0, 1.0);
  if (alpha < 0.008) { discard; }

  let vDir = normalize(in.viewDir);
  let tDir = normalize(in.tanW);
  let sDir = normalize(in.sideDir);
  let uCross = clamp(in.edgePx / max(in.coreHalfPx, 0.5), -1.0, 1.0);
  let zCyl = sqrt(max(0.0, 1.0 - uCross * uCross));
  let nCyl = normalize(sDir * uCross - vDir * zCyl);
  let ndl = max(dot(nCyl, u.sunDir), 0.0);

  // Dark weathered steel/oxidized copper overhead cable shaded in linear HDR on the scene's shared
  // light scale. Keep the core dark so backlit morning & golden-hour wires stay crisp graphic
  // silhouettes against bright facades and haze, with only a delicate sunlit edge rim.
  let upFace = clamp(nCyl.y * 0.5 + 0.5, 0.0, 1.0);
  let baseAlbedo = vec3f(0.014, 0.015, 0.018);
  var col = baseAlbedo * (u.ambientColor * (0.45 + 0.55 * upFace) + u.sunColor * (0.15 + 0.85 * ndl) * 0.42);

  // Delicate grazing specular + edge-only golden-hour rim (zero washout on the cable core).
  let halfVec = normalize(u.sunDir - vDir);
  let th = dot(tDir, halfVec);
  let sinTH = sqrt(max(0.0, 1.0 - th * th));
  let edgeMask = pow(abs(uCross), 2.0);
  let specCyl = pow(sinTH, 36.0) * (0.045 + 0.055 * u.goldenLow);
  let sunAlign = pow(max(dot(vDir, u.sunDir), 0.0), 5.0);
  let rim = edgeMask * (specCyl + 0.032 * sunAlign * u.goldenLow);
  col += u.sunColor * rim + u.ambientColor * (0.012 * upFace * edgeMask);

  // Restrained aerial perspective lift (froxelFog also runs after overlay-tbdr, so avoid washing
  // backlit morning/golden-hour mid-distance wires out to pale tan).
  let hazeDist = max(0.0, in.dist - u.hazeNear);
  let fogT = clamp(1.0 - exp(-hazeDist * u.hazeDensity), 0.0, u.fogMax);
  col = mix(col, u.hazeColor, fogT);

  // Premultiplied alpha for smooth coverage AA over linear HDR sky and buildings.
  return vec4f(col * alpha, alpha);
}

struct WireVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalWireFs(in);
}

fn wireVelocity(in: Out, col: vec4f) -> WireVelOut {
  if (u.hasPrevCam < 0.5) { return WireVelOut(col, vec2f(0.0)); }
  if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) { return WireVelOut(col, vec2f(2.0, 2.0)); }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return WireVelOut(col, prevUV - curUV);
}

@fragment fn fs_vel(in: Out) -> WireVelOut {
  return wireVelocity(in, evalWireFs(in));
}

@group(1) @binding(0) var froxelFogVolume: texture_3d<f32>;
@group(1) @binding(1) var froxelFogSampler: sampler;
@group(1) @binding(2) var<uniform> froxelFogParams: FroxelFogParams;
${FROXEL_FOG_WGSL}

fn foggedWire(in: Out) -> vec4f {
  let wire = evalWireFs(in);
  // The volume integrates ray length already. Slice by forward depth, including off-axis.
  let fog = sampleFroxelFog(in.pos.xy / u.viewport, NEAR_Z / in.pos.z);
  // Only the covered fraction gets wire scatter. The uncovered part already has background fog.
  return vec4f(wire.rgb * fog.a + fog.rgb * wire.a, wire.a);
}

@fragment fn fs_fog(in: Out) -> @location(0) vec4f {
  return foggedWire(in);
}

@fragment fn fs_fog_vel(in: Out) -> WireVelOut {
  return wireVelocity(in, foggedWire(in));
}
`

export async function createCatenaryWires(
  device: GPUDevice,
  format: GPUTextureFormat,
  options: CatenaryWiresOptions = {},
): Promise<CatenaryWires> {
  const shadowRes = Math.max(64, Math.floor(options.shadowResolution ?? DEFAULT_WIRE_SHADOW_RESOLUTION))
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const [module, shadowModule, simModule] = await Promise.all([
    shader(device, 'catenary-wires', CATENARY_WIRES_WGSL),
    shader(device, 'catenary-wire-shadows', CATENARY_WIRE_SHADOW_CASTER_WGSL),
    hasCompute ? shader(device, 'catenary-wire-sim', CATENARY_WIRE_SIM_WGSL) : Promise.resolve(null),
  ])
  const bgl = device.createBindGroupLayout({
    label: 'catenary-wires-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ label: 'catenary-wires-layout', bindGroupLayouts: [bgl] })
  const fogBgl = device.createBindGroupLayout({
    label: 'catenary-wires-fog-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const fogLayout = device.createPipelineLayout({ label: 'catenary-wires-fog-layout', bindGroupLayouts: [bgl, fogBgl] })
  const instanceBufferLayout: GPUVertexBufferLayout = {
    arrayStride: INSTANCE_FLOATS * 4,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' },
      { shaderLocation: 1, offset: 16, format: 'float32x4' },
    ],
  }
  const vertexState: GPUVertexState = {
    module,
    entryPoint: 'vs',
    buffers: [instanceBufferLayout],
  }
  const colorTarget: GPUColorTargetState = {
    format,
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    },
  }
  const depthStencil: GPUDepthStencilState = {
    format: DEPTH,
    depthWriteEnabled: false,
    depthCompare: 'greater',
  }

  const shadowBgl = device.createBindGroupLayout({
    label: 'catenary-wire-shadows-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const simBgl0 = hasCompute
    ? device.createBindGroupLayout({
        label: 'catenary-wire-sim-bgl0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: WIRE_SIM_UNIFORM_BYTES } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
    : null
  const simBgl1 = hasCompute
    ? device.createBindGroupLayout({
        label: 'catenary-wire-sim-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: WIND_SAMPLE_UNIFORM_BYTES } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        ],
      })
    : null
  const simPipelineLayout = simBgl0 && simBgl1
    ? device.createPipelineLayout({ label: 'catenary-wire-sim-layout', bindGroupLayouts: [simBgl0, simBgl1] })
    : null
  const shadowPipelineLayout = device.createPipelineLayout({
    label: 'catenary-wire-shadows-layout',
    bindGroupLayouts: [shadowBgl],
  })
  const shadowColorTarget: GPUColorTargetState = {
    format: 'rg16float',
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    },
  }

  const wirePipeline = (fog: boolean, vel: boolean) =>
    createRenderPipelineAsync(device, {
      label: `catenary-wires${fog ? '-fog' : ''}${vel ? '-vel' : ''}`,
      layout: fog ? fogLayout : pipelineLayout,
      vertex: vertexState,
      fragment: {
        module,
        entryPoint: `fs${fog ? '_fog' : ''}${vel ? '_vel' : ''}`,
        targets: vel ? [colorTarget, { format: VELOCITY_FORMAT }] : [colorTarget],
      },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil,
    }, { warmPhase: 'first5m' })

  const [pipeline, pipelineVel, fogPipeline, fogPipelineVel, shadowPipeline, simPipeline] = await Promise.all([
    wirePipeline(false, false),
    wirePipeline(false, true),
    wirePipeline(true, false),
    wirePipeline(true, true),
    createRenderPipelineAsync(device, {
      label: 'catenary-wire-shadows',
      layout: shadowPipelineLayout,
      vertex: { module: shadowModule, entryPoint: 'vs_shadow', buffers: [instanceBufferLayout] },
      fragment: { module: shadowModule, entryPoint: 'fs_shadow', targets: [shadowColorTarget] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
    simModule && simPipelineLayout
      ? createComputePipelineAsync(device, {
          label: 'catenary-wire-sim',
          layout: simPipelineLayout,
          compute: { module: simModule, entryPoint: 'cs_wire_step' },
        }, { warmPhase: 'first5m' })
      : Promise.resolve(null),
  ])

  const uniformBuf = device.createBuffer({
    label: 'catenary-wires-u',
    size: UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const instanceBuf = device.createBuffer({
    label: 'catenary-wires-inst',
    size: MAX_CATENARY_SPANS * INSTANCE_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const nodeBufBytes = MAX_CATENARY_SPANS * WIRE_SIM_NODES * 16
  const wireDispBuf = device.createBuffer({
    label: 'catenary-wires-sim-disp',
    size: nodeBufBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const wirePrevDispBuf = device.createBuffer({
    label: 'catenary-wires-sim-prev',
    size: nodeBufBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const wireVelBuf = device.createBuffer({
    label: 'catenary-wires-sim-vel',
    size: nodeBufBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const wireSnapBuf = device.createBuffer({
    label: 'catenary-wires-sim-snap',
    size: MAX_CATENARY_SPANS * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const simUniformBuf = device.createBuffer({
    label: 'catenary-wires-sim-u',
    size: WIRE_SIM_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const windFallbackU = device.createBuffer({
    label: 'catenary-wires-wind-fallback-u',
    size: WIND_SAMPLE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM,
  })
  const windFallbackTex = device.createTexture({
    label: 'catenary-wires-wind-fallback-3d',
    dimension: '3d',
    size: [1, 1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  const windFallbackView = windFallbackTex.createView({ dimension: '3d' })
  const windFallbackSamp = device.createSampler({
    label: 'catenary-wires-wind-fallback-samp',
    magFilter: 'linear',
    minFilter: 'linear',
  })
  const simBg0 = simBgl0
    ? device.createBindGroup({
        label: 'catenary-wire-sim-bg0',
        layout: simBgl0,
        entries: [
          { binding: 0, resource: { buffer: simUniformBuf } },
          { binding: 1, resource: { buffer: instanceBuf } },
          { binding: 2, resource: { buffer: wireDispBuf } },
          { binding: 3, resource: { buffer: wirePrevDispBuf } },
          { binding: 4, resource: { buffer: wireVelBuf } },
          { binding: 5, resource: { buffer: wireSnapBuf } },
        ],
      })
    : null
  let simBg1Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const resolveSimBg1 = (windField?: WindFieldPass | null): GPUBindGroup | null => {
    if (!simBgl1) return null
    const wView = windField?.textureView ?? windFallbackView
    let bg = simBg1Cache.get(wView)
    if (!bg) {
      bg = device.createBindGroup({
        label: 'catenary-wire-sim-bg1',
        layout: simBgl1,
        entries: [
          { binding: 0, resource: { buffer: windField?.sampleUniformBuffer ?? windFallbackU } },
          { binding: 1, resource: wView },
          { binding: 2, resource: windField?.sampler ?? windFallbackSamp },
        ],
      })
      simBg1Cache.set(wView, bg)
    }
    return bg
  }
  // 2-cascade light-space analytic wire shadow map (`rg16float`: R = cov, G = cov * wireSunOffsetCells).
  const shadowTex = device.createTexture({
    label: 'catenary-wire-shadows-tex',
    size: [shadowRes, shadowRes, WIRE_SHADOW_CASCADE_COUNT],
    format: 'rg16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const shadowTextureView = shadowTex.createView({
    label: 'catenary-wire-shadows-array-view',
    dimension: '2d-array',
    baseArrayLayer: 0,
    arrayLayerCount: WIRE_SHADOW_CASCADE_COUNT,
  })
  const shadowCascadeViews: readonly [GPUTextureView, GPUTextureView] = [
    shadowTex.createView({ label: 'catenary-wire-shadows-c0', dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }),
    shadowTex.createView({ label: 'catenary-wire-shadows-c1', dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 }),
  ]
  const shadowSampler = device.createSampler({
    label: 'catenary-wire-shadows-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })
  const shadowCasterUniformBuf = device.createBuffer({
    label: 'catenary-wire-shadows-caster-u',
    size: WIRE_SHADOW_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shadowRecvUniformBuf = device.createBuffer({
    label: 'catenary-wire-shadows-recv-u',
    size: WIRE_SHADOW_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shadowCascadeSelBufs: readonly [GPUBuffer, GPUBuffer] = [
    device.createBuffer({ label: 'catenary-wire-shadows-sel-0', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    device.createBuffer({ label: 'catenary-wire-shadows-sel-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
  ]
  device.queue.writeBuffer(shadowCascadeSelBufs[0], 0, new Uint32Array([0, 0, 0, 0]))
  device.queue.writeBuffer(shadowCascadeSelBufs[1], 0, new Uint32Array([1, 0, 0, 0]))
  const shadowBindGroups: readonly [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      label: 'catenary-wire-shadows-bg-0',
      layout: shadowBgl,
      entries: [
        { binding: 0, resource: { buffer: shadowCasterUniformBuf } },
        { binding: 1, resource: { buffer: shadowCascadeSelBufs[0] } },
        { binding: 2, resource: { buffer: wireDispBuf } },
      ],
    }),
    device.createBindGroup({
      label: 'catenary-wire-shadows-bg-1',
      layout: shadowBgl,
      entries: [
        { binding: 0, resource: { buffer: shadowCasterUniformBuf } },
        { binding: 1, resource: { buffer: shadowCascadeSelBufs[1] } },
        { binding: 2, resource: { buffer: wireDispBuf } },
      ],
    }),
  ]
  const shadowPassDescs: readonly [GPURenderPassDescriptor, GPURenderPassDescriptor] = [
    {
      label: 'catenary-wire-shadows-c0',
      colorAttachments: [{ view: shadowCascadeViews[0], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    },
    {
      label: 'catenary-wire-shadows-c1',
      colorAttachments: [{ view: shadowCascadeViews[1], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    },
  ]

  const uData = new Float32Array(UNIFORM_FLOATS)
  const instData = new Float32Array(MAX_CATENARY_SPANS * INSTANCE_FLOATS)
  const shadowCasterData = new Float32Array(new ArrayBuffer(WIRE_SHADOW_UNIFORM_BYTES))
  const shadowRecvData = new Float32Array(new ArrayBuffer(WIRE_SHADOW_UNIFORM_BYTES))
  const shadowTexelSizes: readonly [number, number] = [
    (2 * WIRE_SHADOW_CASCADE_RADII[0]) / shadowRes,
    (2 * WIRE_SHADOW_CASCADE_RADII[1]) / shadowRes,
  ]
  // Static shadow uniform header constants (shared by caster & receiver buffers).
  for (const buf of [shadowCasterData, shadowRecvData]) {
    buf[0] = 0 // activeStrength
    buf[1] = shadowRes
    buf[2] = 1 / shadowRes
    buf[3] = WIRE_SHADOW_DEFAULTS.cascadeBlendFraction
    buf[7] = WIRE_SHADOW_DEFAULTS.opticalStrength
    buf[8] = 0.75 // pcfRadiusTexels (updated per sun elevation)
    buf[9] = WIRE_SHADOW_DEFAULTS.outerFadeFraction
    buf[10] = WIRE_SHADOW_DEFAULTS.minVisFloor
    buf[11] = WIRE_SHADOW_DEFAULTS.rayPenumbraSlope
  }
  device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData)

  const wireBindGroup = device.createBindGroup({
    label: 'catenary-wires-bg',
    layout: bgl,
    entries: [
      { binding: 0, resource: { buffer: uniformBuf } },
      { binding: 1, resource: { buffer: wireDispBuf } },
      { binding: 2, resource: { buffer: wirePrevDispBuf } },
    ],
  })

  const simUData = new Float32Array(new ArrayBuffer(WIRE_SIM_UNIFORM_BYTES))
  const snapData = new Float32Array(MAX_CATENARY_SPANS * 4)
  const shadowSelU32 = new Uint32Array(4)
  let snapDirty = false
  let physicsEnabled = Boolean(simPipeline)
  let physicsStepped = false
  let physicsSteps = 0
  let simNeedsReset = true
  let lastShadowSimFlag = 0

  let spanAnchor: [number, number, number] = [0, 0, 0]
  let spanCount = 0
  /** Where each span was when it was last told, in the world, to know which have moved: a torn line falling (#1450). */
  const toldAt = new Float64Array(MAX_CATENARY_SPANS * 7)
  let told = false, moving = false
  let uploads = 0
  let prepared = false
  let preparedWriteVel = false
  let preparedBg: GPUBindGroup | null = null
  let shadowActive = false
  let shadowRenders = 0
  let shadowRecvDirty = true
  const renderedGen: [number, number] = [-1, -1]
  const renderedOrigins: [[number, number, number], [number, number, number]] = [
    [NaN, NaN, NaN],
    [NaN, NaN, NaN],
  ]
  const renderedSun: [number, number, number] = [NaN, NaN, NaN]
  const lastRecvAnchor: [number, number, number] = [NaN, NaN, NaN]
  let lastRecvStrength = -1

  const renderShadows: CatenaryWires['renderShadows'] = (encoder, eye, sunDir, marchAnchor, strength) => {
    const slen = Math.hypot(sunDir[0], sunDir[1], sunDir[2])
    const sx = slen > 1e-6 ? sunDir[0] / slen : 0
    const sy = slen > 1e-6 ? sunDir[1] / slen : 1
    const sz = slen > 1e-6 ? sunDir[2] / slen : 0
    const clampedStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0
    if (spanCount <= 0 || clampedStrength <= 0.005 || sy <= 0.03) {
      if (shadowActive || lastRecvStrength !== 0) {
        shadowRecvData[0] = 0
        device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData, 0, 4)
        shadowActive = false
        lastRecvStrength = 0
      }
      return false
    }

    // Orthonormal right-handed light basis (u, v, s) with u x v = s, matching sun.ts & dynamic-shadows.ts.
    const across = Math.hypot(sz, sx)
    let ux: number, uy: number, uz: number
    if (across > 1e-4) {
      ux = sz / across
      uy = 0
      uz = -sx / across
    } else {
      ux = 1
      uy = 0
      uz = 0
    }
    const vx = sy * uz - sz * uy
    const vy = sz * ux - sx * uz
    const vz = sx * uy - sy * ux

    const lowSun = Math.max(0, Math.min(1, 1 - (sy - 0.12) / 0.55))
    const pcfRadiusTexels = 0.65 + 1.05 * lowSun
    const sunChanged =
      !Number.isFinite(renderedSun[0]) ||
      Math.hypot(sx - renderedSun[0], sy - renderedSun[1], sz - renderedSun[2]) > 1e-4

    const ex = eye[0], ey = eye[1], ez = eye[2]
    const eyeU = ex * ux + ey * uy + ez * uz
    const eyeV = ex * vx + ey * vy + ez * vz
    const eyeS = ex * sx + ey * sy + ez * sz

    let dirtyMask = 0
    for (let c = 0; c < WIRE_SHADOW_CASCADE_COUNT; c++) {
      const radius = WIRE_SHADOW_CASCADE_RADII[c]
      const depthHalf = WIRE_SHADOW_DEPTH_HALVES[c]
      const texelSize = shadowTexelSizes[c]
      const depthSnap = texelSize * 16

      // Texel-snap cascade origin in light space (f64) so wire shadows never crawl or shimmer while driving.
      const cu = Math.floor(eyeU / texelSize) * texelSize
      const cv = Math.floor(eyeV / texelSize) * texelSize
      const cs = Math.floor(eyeS / depthSnap) * depthSnap

      const ox = ux * cu + vx * cv + sx * cs
      const oy = uy * cu + vy * cv + sy * cs
      const oz = uz * cu + vz * cv + sz * cs

      const ro = renderedOrigins[c]
      const originChanged =
        sunChanged ||
        renderedGen[c] !== uploads ||
        Math.abs(ox - ro[0]) > 1e-4 ||
        Math.abs(oy - ro[1]) > 1e-4 ||
        Math.abs(oz - ro[2]) > 1e-4
      if (originChanged) {
        dirtyMask |= 1 << c
        ro[0] = ox; ro[1] = oy; ro[2] = oz
        renderedGen[c] = uploads
      }

      const base = 12 + c * 16
      // Anchor-relative origins subtracted in f64 (Rendering Rule 3: zero absolute f32 SF coords on GPU).
      shadowCasterData[base + 0] = ox - spanAnchor[0]
      shadowCasterData[base + 1] = oy - spanAnchor[1]
      shadowCasterData[base + 2] = oz - spanAnchor[2]
      shadowCasterData[base + 3] = 1 / radius
      shadowRecvData[base + 0] = ox - marchAnchor[0]
      shadowRecvData[base + 1] = oy - marchAnchor[1]
      shadowRecvData[base + 2] = oz - marchAnchor[2]
      shadowRecvData[base + 3] = 1 / radius

      shadowCasterData[base + 4] = ux; shadowCasterData[base + 5] = uy; shadowCasterData[base + 6] = uz; shadowCasterData[base + 7] = texelSize
      shadowRecvData[base + 4] = ux; shadowRecvData[base + 5] = uy; shadowRecvData[base + 6] = uz; shadowRecvData[base + 7] = texelSize

      const invDepth = 1 / (2 * depthHalf)
      shadowCasterData[base + 8] = vx; shadowCasterData[base + 9] = vy; shadowCasterData[base + 10] = vz; shadowCasterData[base + 11] = invDepth
      shadowRecvData[base + 8] = vx; shadowRecvData[base + 9] = vy; shadowRecvData[base + 10] = vz; shadowRecvData[base + 11] = invDepth

      shadowCasterData[base + 12] = sx; shadowCasterData[base + 13] = sy; shadowCasterData[base + 14] = sz; shadowCasterData[base + 15] = depthHalf
      shadowRecvData[base + 12] = sx; shadowRecvData[base + 13] = sy; shadowRecvData[base + 14] = sz; shadowRecvData[base + 15] = depthHalf
    }

    if (dirtyMask !== 0) {
      const simFlag = physicsEnabled && physicsStepped ? 1 : 0
      if (simFlag !== lastShadowSimFlag) {
        shadowSelU32[0] = 0; shadowSelU32[1] = simFlag; shadowSelU32[2] = 0; shadowSelU32[3] = 0
        device.queue.writeBuffer(shadowCascadeSelBufs[0], 0, shadowSelU32)
        shadowSelU32[0] = 1
        device.queue.writeBuffer(shadowCascadeSelBufs[1], 0, shadowSelU32)
        lastShadowSimFlag = simFlag
      }
      renderedSun[0] = sx; renderedSun[1] = sy; renderedSun[2] = sz
      shadowCasterData[0] = clampedStrength
      shadowCasterData[4] = sx; shadowCasterData[5] = sy; shadowCasterData[6] = sz
      shadowCasterData[8] = pcfRadiusTexels
      device.queue.writeBuffer(shadowCasterUniformBuf, 0, shadowCasterData)
      for (let c = 0; c < WIRE_SHADOW_CASCADE_COUNT; c++) {
        if ((dirtyMask & (1 << c)) === 0) continue
        const pass = encoder.beginRenderPass(shadowPassDescs[c])
        pass.setViewport(0, 0, shadowRes, shadowRes, 0, 1)
        pass.setScissorRect(0, 0, shadowRes, shadowRes)
        pass.setPipeline(shadowPipeline)
        pass.setBindGroup(0, shadowBindGroups[c])
        pass.setVertexBuffer(0, instanceBuf, 0, spanCount * INSTANCE_FLOATS * 4)
        pass.draw(CATENARY_STRIP_VERTS, spanCount)
        pass.end()
        shadowRenders++
      }
    }

    const anchorChanged =
      marchAnchor[0] !== lastRecvAnchor[0] ||
      marchAnchor[1] !== lastRecvAnchor[1] ||
      marchAnchor[2] !== lastRecvAnchor[2]
    const strengthChanged = Math.abs(clampedStrength - lastRecvStrength) > 1e-4
    if (dirtyMask !== 0 || anchorChanged || strengthChanged || shadowRecvDirty || !shadowActive) {
      shadowRecvData[0] = clampedStrength
      shadowRecvData[4] = sx; shadowRecvData[5] = sy; shadowRecvData[6] = sz
      shadowRecvData[8] = pcfRadiusTexels
      device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData)
      lastRecvAnchor[0] = marchAnchor[0]; lastRecvAnchor[1] = marchAnchor[1]; lastRecvAnchor[2] = marchAnchor[2]
      lastRecvStrength = clampedStrength
      shadowRecvDirty = false
    }

    shadowActive = true
    return true
  }

  const prepare: CatenaryWires['prepare'] = (to, view, lighting, faced = null, temporal) => {
    if (moving && !told) {
      // None moved since the last picture: they keep their history again.
      for (let i = 0; i < spanCount; i++) instData[i * INSTANCE_FLOATS + 7] = Math.abs(instData[i * INSTANCE_FLOATS + 7])
      if (spanCount) device.queue.writeBuffer(instanceBuf, 0, instData.subarray(0, spanCount * INSTANCE_FLOATS))
      moving = false
    }
    told = false
    if (spanCount <= 0) {
      prepared = false
      return false
    }
    const aspect = to.size[0] / Math.max(1, to.size[1])
    // Subtract spanAnchor in f64 so San Francisco coordinates stay sub-millimetre accurate in f32.
    const ex = view.eye[0] - spanAnchor[0]
    const ey = view.eye[1] - spanAnchor[1]
    const ez = view.eye[2] - spanAnchor[2]
    const slen = Math.hypot(lighting.sunDir[0], lighting.sunDir[1], lighting.sunDir[2]) || 1

    uData[0] = ex; uData[1] = ey; uData[2] = ez; uData[3] = view.tanHalf
    uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = aspect
    uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = lighting.day
    uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = lighting.goldenLow
    uData[16] = lighting.sunDir[0] / slen; uData[17] = lighting.sunDir[1] / slen; uData[18] = lighting.sunDir[2] / slen
    uData[19] = temporal?.prevView ? 1 : 0
    uData[20] = lighting.sunColor[0]; uData[21] = lighting.sunColor[1]; uData[22] = lighting.sunColor[2]; uData[23] = lighting.hazeNear
    uData[24] = lighting.ambientColor[0]; uData[25] = lighting.ambientColor[1]; uData[26] = lighting.ambientColor[2]; uData[27] = lighting.hazeDensity
    uData[28] = lighting.hazeColor[0]; uData[29] = lighting.hazeColor[1]; uData[30] = lighting.hazeColor[2]; uData[31] = lighting.maxDist ?? CATENARY_DEFAULTS.maxDist
    uData[32] = to.size[0]; uData[33] = to.size[1]
    uData[34] = temporal?.ndcJitter[0] ?? 0; uData[35] = temporal?.ndcJitter[1] ?? 0
    uData[36] = lighting.minHalfPx ?? CATENARY_DEFAULTS.minHalfPx
    uData[37] = CATENARY_DEFAULTS.aaPadPx
    uData[38] = lighting.fadeStart ?? CATENARY_DEFAULTS.fadeStart
    uData[39] = CATENARY_DEFAULTS.fogMax

    if (temporal?.prevView) {
      const pv = temporal.prevView
      const prevLocal: View = {
        ...pv,
        eye: [pv.eye[0] - spanAnchor[0], pv.eye[1] - spanAnchor[1], pv.eye[2] - spanAnchor[2]],
      }
      uData.set(viewProjection(prevLocal, temporal.prevAspect, NEAR, FAR), 40)
    } else {
      uData.fill(0, 40, 56)
    }
    uData[56] = physicsEnabled && physicsStepped ? 1 : 0
    uData[57] = 0; uData[58] = 0; uData[59] = 0

    device.queue.writeBuffer(uniformBuf, 0, uData)
    preparedWriteVel = Boolean(temporal?.writeVelocity)
    preparedBg = wireBindGroup
    prepared = true
    return true
  }

  const fogGroup = (view: GPUTextureView, sampler: GPUSampler, buffer: GPUBuffer) => device.createBindGroup({
    label: 'catenary-wires-fog',
    layout: fogBgl,
    entries: [
      { binding: 0, resource: view },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer } },
    ],
  })
  let cachedFog: { view: GPUTextureView; sampler: GPUSampler; buffer: GPUBuffer; group: GPUBindGroup } | null = null
  const record: CatenaryWires['record'] = (pass, fog) => {
    if (!prepared || spanCount <= 0 || !preparedBg) return
    if (fog) {
      const { integratedView: view, sampler, samplingUniforms: buffer } = fog
      if (cachedFog?.view !== view || cachedFog.sampler !== sampler || cachedFog.buffer !== buffer) {
        cachedFog = { view, sampler, buffer, group: fogGroup(view, sampler, buffer) }
      }
      pass.setPipeline(preparedWriteVel ? fogPipelineVel : fogPipeline)
      pass.setBindGroup(1, cachedFog.group)
    } else {
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
    }
    pass.setBindGroup(0, preparedBg)
    pass.setVertexBuffer(0, instanceBuf, 0, spanCount * INSTANCE_FLOATS * 4)
    pass.draw(CATENARY_STRIP_VERTS, spanCount)
  }

  let pausedSynced = true
  const remapFrom = new Int32Array(MAX_CATENARY_SPANS).fill(-1)
  const remapTmp = new Int32Array(MAX_CATENARY_SPANS).fill(-1)
  let remapDirty = false
  let remapPrevCount = 0
  let remapScratchBuf: GPUBuffer | null = null
  const endKeyOf = (x: number, y: number, z: number) => `${Math.round(x)},${Math.round(y)},${Math.round(z)}`
  interface PrevSpanRec {
    ax: number; ay: number; az: number
    bx: number; by: number; bz: number
    sag: number; idx: number
  }
  const prevByEnd = new Map<string, PrevSpanRec[]>()
  const prevByExact = new Map<string, PrevSpanRec>()

  const stepPhysics: CatenaryWires['stepPhysics'] = (encoder, dt, time, windField = null, timestampWrites) => {
    if (!physicsEnabled || !simPipeline || !simBg0 || spanCount <= 0) return false
    const bg1 = resolveSimBg1(windField)
    if (!bg1) return false
    const safeDt = Math.max(0, Math.min(1 / 30, Number.isFinite(dt) ? dt : 0))
    // On transition to pause (dt == 0), run one zero-dt pass so wirePrevDisp == wireDisp (exact zero TAA velocity).
    if (safeDt <= 1e-6 && pausedSynced && !simNeedsReset && !snapDirty && !remapDirty) return physicsStepped

    if (remapDirty && !simNeedsReset && remapPrevCount > 0) {
      if (!remapScratchBuf) {
        remapScratchBuf = device.createBuffer({
          label: 'catenary-wires-sim-remap-scratch',
          size: nodeBufBytes,
          usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        })
      }
      const stride = WIRE_SIM_NODES * 16
      const copyBytes = Math.min(remapPrevCount, MAX_CATENARY_SPANS) * stride
      const bufs = [wireDispBuf, wirePrevDispBuf, wireVelBuf]
      for (let b = 0; b < bufs.length; b++) {
        const buf = bufs[b]
        encoder.copyBufferToBuffer(buf, 0, remapScratchBuf, 0, copyBytes)
        for (let i = 0; i < spanCount; i++) {
          const src = remapFrom[i]
          if (src >= 0 && src < remapPrevCount) {
            encoder.copyBufferToBuffer(remapScratchBuf, src * stride, buf, i * stride, stride)
          }
        }
      }
      remapDirty = false
      remapPrevCount = spanCount
    } else if (remapDirty) {
      remapDirty = false
      remapPrevCount = spanCount
    }

    if (snapDirty) {
      device.queue.writeBuffer(wireSnapBuf, 0, snapData.subarray(0, spanCount * 4))
      snapData.fill(0, 0, spanCount * 4)
      snapDirty = false
    }

    const hasWind = Boolean(windField && windField.enabled)
    const wOrig = windField?.gridOrigin
    simUData[0] = hasWind && wOrig ? wOrig[0] - spanAnchor[0] : 0
    simUData[1] = hasWind && wOrig ? wOrig[1] - spanAnchor[1] : 0
    simUData[2] = hasWind && wOrig ? wOrig[2] - spanAnchor[2] : 0
    simUData[3] = hasWind ? 1 : 0
    simUData[4] = safeDt
    simUData[5] = Number.isFinite(time) ? time % 3600 : 0
    simUData[6] = spanCount
    simUData[7] = simNeedsReset ? 1 : 0
    // Tuned CFL-safe spring-mass constants: stretchK=95, latRestoreK=18, vertRestoreK=32, damp=2.6 (1/s).
    simUData[8] = 95.0
    simUData[9] = 18.0
    simUData[10] = 32.0
    simUData[11] = 2.6
    simUData[12] = WIRE_SIM_MAX_VEL
    simUData[13] = WIRE_SIM_MAX_DISP_CAP
    simUData[14] = 1.65 // aerodynamic drag gain
    simUData[15] = 0.85 // vehicle downwash sag gain
    device.queue.writeBuffer(simUniformBuf, 0, simUData)

    const cpass = encoder.beginComputePass(
      timestampWrites ? { label: 'catenary-wire-sim', timestampWrites } : { label: 'catenary-wire-sim' },
    )
    cpass.setPipeline(simPipeline)
    cpass.setBindGroup(0, simBg0)
    cpass.setBindGroup(1, bg1)
    cpass.dispatchWorkgroups(spanCount, 1, 1)
    cpass.end()

    simNeedsReset = false
    pausedSynced = safeDt <= 1e-6
    physicsStepped = true
    physicsSteps++
    return true
  }

  const triggerPoleSnap: CatenaryWires['triggerPoleSnap'] = (worldPos, impulseDir, strengthCellsPerSec = 145, radiusCells = 36) => {
    if (spanCount <= 0) return
    const px = worldPos[0] - spanAnchor[0]
    const py = worldPos[1] - spanAnchor[1]
    const pz = worldPos[2] - spanAnchor[2]
    const dLen = Math.hypot(impulseDir[0], impulseDir[1], impulseDir[2])
    const radialBlast = dLen < 1e-4
    const r2 = radiusCells * radiusCells
    for (let i = 0; i < spanCount; i++) {
      const s = i * INSTANCE_FLOATS
      const dAx = instData[s] - px, dAy = instData[s + 1] - py, dAz = instData[s + 2] - pz
      const dBx = instData[s + 4] - px, dBy = instData[s + 5] - py, dBz = instData[s + 6] - pz
      const distA2 = dAx * dAx + dAy * dAy + dAz * dAz
      const distB2 = dBx * dBx + dBy * dBy + dBz * dBz
      const minD2 = Math.min(distA2, distB2)
      if (minD2 > r2) continue
      const falloff = Math.max(0.25, 1 - Math.sqrt(minD2) / Math.max(radiusCells, 1))
      let ux: number, uy: number, uz: number
      if (radialBlast) {
        const mx = 0.5 * (dAx + dBx), my = 0.5 * (dAy + dBy) - 6, mz = 0.5 * (dAz + dBz)
        const mLen = Math.hypot(mx, my, mz) || 1
        ux = mx / mLen; uy = my / mLen - 0.25; uz = mz / mLen
      } else {
        ux = impulseDir[0] / dLen; uy = impulseDir[1] / dLen; uz = impulseDir[2] / dLen
      }
      const o = i * 4
      const wasPendingReset = snapData[o + 3] < -1.5
      snapData[o] += ux * strengthCellsPerSec * falloff
      snapData[o + 1] += uy * strengthCellsPerSec * falloff
      snapData[o + 2] += uz * strengthCellsPerSec * falloff
      snapData[o + 3] = wasPendingReset ? -3 : (radialBlast ? 0 : (distA2 <= distB2 ? -1 : 1))
      snapDirty = true
    }
  }

  return {
    setSpans(spans, anchor) {
      const ax0 = anchor[0], ay0 = anchor[1], az0 = anchor[2]
      spanAnchor = [ax0, ay0, az0]
      const n = Math.min(MAX_CATENARY_SPANS, Math.floor(spans.length / INSTANCE_FLOATS))
      const prevCount = spanCount
      // Index previous spans by stable quantized world endpoints so camera-walk restrings never fire phantom whips.
      prevByEnd.clear()
      prevByExact.clear()
      for (let i = 0; i < prevCount; i++) {
        const p = i * 7
        const rec: PrevSpanRec = {
          ax: toldAt[p], ay: toldAt[p + 1], az: toldAt[p + 2],
          bx: toldAt[p + 3], by: toldAt[p + 4], bz: toldAt[p + 5],
          sag: toldAt[p + 6], idx: i,
        }
        const kA = endKeyOf(rec.ax, rec.ay, rec.az)
        const kB = endKeyOf(rec.bx, rec.by, rec.bz)
        prevByExact.set(`${kA}|${kB}`, rec)
        let listA = prevByEnd.get(kA)
        if (!listA) { listA = []; prevByEnd.set(kA, listA) }
        listA.push(rec)
        if (kB !== kA) {
          let listB = prevByEnd.get(kB)
          if (!listB) { listB = []; prevByEnd.set(kB, listB) }
          listB.push(rec)
        }
      }
      let needRemap = false
      for (let i = 0; i < n; i++) {
        const s = i * INSTANCE_FLOATS
        const ax = spans[s], ay = spans[s + 1], az = spans[s + 2]
        const bx = spans[s + 3], by = spans[s + 4], bz = spans[s + 5]
        const sagVal = spans[s + 6]
        instData[s] = ax - ax0
        instData[s + 1] = ay - ay0
        instData[s + 2] = az - az0
        instData[s + 3] = sagVal // sagCells
        instData[s + 4] = bx - ax0
        instData[s + 5] = by - ay0
        instData[s + 6] = bz - az0
        const kA = endKeyOf(ax, ay, az)
        const kB = endKeyOf(bx, by, bz)
        const exactPrev = prevByExact.get(`${kA}|${kB}`) ?? prevByExact.get(`${kB}|${kA}`)
        let gone = false
        let snappedEnd: -1 | 0 | 1 = 0
        let snappedPrevIdx = -1
        let jx = 0, jy = 0, jz = 0, bigJump = 0
        if (exactPrev) {
          if (Math.abs(exactPrev.sag - sagVal) > 0.02) gone = true
          const origIdx = remapDirty ? remapFrom[exactPrev.idx] : exactPrev.idx
          remapTmp[i] = origIdx
          if (origIdx >= 0 && origIdx !== i) needRemap = true
          if (origIdx < 0 && prevCount > 0) {
            const o = i * 4
            snapData[o] = 0; snapData[o + 1] = 0; snapData[o + 2] = 0; snapData[o + 3] = -2
            snapDirty = true
          }
        } else {
          // Check whether exactly one endpoint matches a previous span's intact pole while the other dropped (#1450).
          const candA = prevByEnd.get(kA)
          const candB = prevByEnd.get(kB)
          let bestJump = 450
          if (candA) {
            for (let c = 0; c < candA.length; c++) {
              const r = candA[c]
              // Endpoint A matched r.A -> check jump on B; or A matched r.B -> check jump on A-vs-r.A.
              const aIsA = Math.hypot(ax - r.ax, ay - r.ay, az - r.az) < 0.5
              const ox = aIsA ? bx - r.bx : bx - r.ax
              const oy = aIsA ? by - r.by : by - r.ay
              const oz = aIsA ? bz - r.bz : bz - r.az
              const j = Math.hypot(ox, oy, oz)
              if (j > 0.6 && j < bestJump) {
                bestJump = j; bigJump = j; jx = ox; jy = oy; jz = oz; snappedEnd = 1; snappedPrevIdx = r.idx
              }
            }
          }
          if (candB) {
            for (let c = 0; c < candB.length; c++) {
              const r = candB[c]
              const bIsB = Math.hypot(bx - r.bx, by - r.by, bz - r.bz) < 0.5
              const ox = bIsB ? ax - r.ax : ax - r.bx
              const oy = bIsB ? ay - r.ay : ay - r.by
              const oz = bIsB ? az - r.az : az - r.bz
              const j = Math.hypot(ox, oy, oz)
              if (j > 0.6 && j < bestJump) {
                bestJump = j; bigJump = j; jx = ox; jy = oy; jz = oz; snappedEnd = -1; snappedPrevIdx = r.idx
              }
            }
          }
          if (snappedEnd !== 0) {
            gone = true
            const origIdx = remapDirty ? remapFrom[snappedPrevIdx] : snappedPrevIdx
            remapTmp[i] = origIdx
            if (origIdx >= 0 && origIdx !== i) needRemap = true
            const gain = Math.min(180, bigJump * 16) / Math.max(bigJump, 1e-4)
            const o = i * 4
            snapData[o] = jx * gain
            snapData[o + 1] = jy * gain - Math.min(45, bigJump * 4)
            snapData[o + 2] = jz * gain
            snapData[o + 3] = snappedEnd
            snapDirty = true
          } else if (prevCount > 0) {
            // Both endpoints moved or a new span appeared at slot i: reject TAA history for 1 frame and clean zero-reset (zero phantom whip).
            gone = true
            remapTmp[i] = -1
            const o = i * 4
            snapData[o] = 0; snapData[o + 1] = 0; snapData[o + 2] = 0; snapData[o + 3] = -2
            snapDirty = true
          } else {
            remapTmp[i] = -1
          }
        }
        // Drawn as if it had stood still, a falling line was dashes: each pixel it came to kept some of the sky there.
        instData[s + 7] = gone ? -spans[s + 7] : spans[s + 7] // radiusCells
        if (gone) moving = true
      }
      if (!remapDirty) remapPrevCount = prevCount
      for (let i = 0; i < n; i++) remapFrom[i] = remapTmp[i]
      if (needRemap && prevCount > 0) remapDirty = true
      for (let i = 0; i < n; i++) {
        const s = i * INSTANCE_FLOATS
        for (let k = 0; k < 7; k++) toldAt[i * 7 + k] = spans[s + k]
      }
      if (prevCount === 0 && n > 0) simNeedsReset = true
      spanCount = n
      told = true
      if (n > 0) {
        device.queue.writeBuffer(instanceBuf, 0, instData.subarray(0, n * INSTANCE_FLOATS))
        uploads++
      } else {
        renderedGen[0] = -1
        renderedGen[1] = -1
        shadowRecvDirty = true
        simNeedsReset = true
      }
      return n
    },
    setPhysicsEnabled(enabled) {
      const next = Boolean(enabled && simPipeline)
      if (next !== physicsEnabled) {
        physicsEnabled = next
        if (!next) physicsStepped = false
        else simNeedsReset = true
      }
    },
    triggerPoleSnap,
    stepPhysics,
    renderShadows,
    prepare,
    record,
    draw(encoder, to, view, lighting, faced = null, velocityView = null, temporal) {
      const effTemporal = velocityView && temporal ? temporal : temporal ? { ...temporal, writeVelocity: false } : undefined
      if (!prepare(to, view, lighting, faced, effTemporal)) return
      const colorAttachments: GPURenderPassColorAttachment[] = [{ view: to.color, loadOp: 'load', storeOp: 'store' }]
      if (velocityView && effTemporal?.writeVelocity) {
        colorAttachments.push({ view: velocityView, loadOp: 'load', storeOp: 'store' })
      }
      const pass = encoder.beginRenderPass({
        label: 'catenary-wires-pass',
        colorAttachments,
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      record(pass)
      pass.end()
    },
    shadowUniformBuffer: shadowRecvUniformBuf,
    shadowTextureView,
    shadowSampler,
    simDispBuffer: wireDispBuf,
    get shadowActive() { return shadowActive },
    get physicsActive() { return physicsEnabled && physicsStepped },
    get count() { return spanCount },
    stats() {
      return {
        spans: spanCount,
        segments: spanCount * CATENARY_SEGMENTS,
        active: prepared && spanCount > 0,
        uploads,
        shadowActive,
        shadowResolution: shadowRes,
        shadowRenders,
        physicsEnabled,
        physicsSteps,
      }
    },
    warmDraw(encoder, ctx) {
      // The zeroed wind fallback has the same filterable volume and enough uniform bytes for disabled fog.
      const warmFog = fogGroup(windFallbackView, windFallbackSamp, windFallbackU)
      const velPass = encoder.beginRenderPass({
        label: 'warmup-catenary-wires-vel',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      velPass.setPipeline(pipelineVel)
      velPass.setBindGroup(0, wireBindGroup)
      velPass.setVertexBuffer(0, instanceBuf)
      velPass.draw(4, 1)
      velPass.setPipeline(fogPipelineVel)
      velPass.setBindGroup(1, warmFog)
      velPass.draw(4, 1)
      velPass.end()
      const colPass = encoder.beginRenderPass({
        label: 'warmup-catenary-wires',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      colPass.setPipeline(pipeline)
      colPass.setBindGroup(0, wireBindGroup)
      colPass.setVertexBuffer(0, instanceBuf)
      colPass.draw(4, 1)
      colPass.setPipeline(fogPipeline)
      colPass.setBindGroup(1, warmFog)
      colPass.draw(4, 1)
      colPass.end()
      return true
    },
    clear() {
      spanCount = 0
      prevByEnd.clear()
      prevByExact.clear()
      prepared = false
      physicsStepped = false
      simNeedsReset = true
      pausedSynced = true
      remapDirty = false
      remapPrevCount = 0
      snapDirty = false
      renderedGen[0] = -1
      renderedGen[1] = -1
      shadowRecvDirty = true
      if (shadowActive || lastRecvStrength !== 0) {
        shadowRecvData[0] = 0
        device.queue.writeBuffer(shadowRecvUniformBuf, 0, shadowRecvData, 0, 4)
        shadowActive = false
        lastRecvStrength = 0
      }
    },
    destroy() {
      uniformBuf.destroy()
      instanceBuf.destroy()
      wireDispBuf.destroy()
      wirePrevDispBuf.destroy()
      wireVelBuf.destroy()
      wireSnapBuf.destroy()
      remapScratchBuf?.destroy()
      simUniformBuf.destroy()
      windFallbackU.destroy()
      windFallbackTex.destroy()
      shadowTex.destroy()
      shadowCasterUniformBuf.destroy()
      shadowRecvUniformBuf.destroy()
      shadowCascadeSelBufs[0].destroy()
      shadowCascadeSelBufs[1].destroy()
    },
  }
}
