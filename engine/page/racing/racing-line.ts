// Asphalt-conforming dynamic braking-zone racing ribbon (#1567, post-v1 street-racing world HUD):
//   - Pure curvature & backward kinematic deceleration solver (`computeBrakingZones`) colouring the upcoming
//     racing line smoothly green (full throttle) -> amber (lift/feather) -> red (hard brake) by player entry
//     speed vs corner target speed (adjusted for rain/wet grip).
//   - Screen-space reversed-Z depth-projected road-surface decal volumes (`createRacingRibbon`) merged into
//     `overlayGraph` (`post-racing-line`): reconstructs the exact rendered 3D asphalt surface point from `to.depth`
//     and paints animated directional chevrons flush onto undulating hills with zero floating cards, zero
//     z-fighting, vertical road-surface tolerance (never painting onto cars, curbs, or walls), and 0 GPU cost
//     when no race is active.
//
// All WGSL helpers stay single-exit with zero dynamically-indexed local arrays for fast Metal/Dawn compilation.

import { FAR, NEAR, shader, type Target } from '../../probe/gpu.ts'
import type { View } from '../march.ts'
import { REACTIVE_FORMAT } from '../taa.ts'
import type { GroundAt } from './checkpoints.ts'
import { createRenderPipelineAsync } from '../pipeline-registry.ts'

const CELLS_PER_M = 10
/** Maximum number of road-hugging segments projected ahead of the car per frame. */
export const MAX_RIBBON_SEGMENTS = 96
/** Default lookahead length along the racing line (metres). */
export const RIBBON_LOOKAHEAD_M = 190
/** Default sample spacing along the ribbon (metres). */
export const RIBBON_STEP_M = 2.5
/** Default total ribbon width painted on the asphalt (metres). */
export const RIBBON_WIDTH_M = 2.6

// Box volume per segment: 12 triangles = 36 vertices.
const VERTS_PER_BOX = 36
const MAX_VERTS = MAX_RIBBON_SEGMENTS * VERTS_PER_BOX
// Vertex layout:
//   pos (3)     : camera-relative box corner (cells)
//   segOrigin(3): camera-relative segment start on road surface (cells)
//   segDirLen(4): xyz = unit segment forward, w = segment length (cells)
//   segStyle(4) : x = brake0 (0..1), y = brake1 (0..1), z = arcStartM, w = halfWidthCells
// Total = 14 floats = 56 bytes per vertex.
const VERTEX_FLOATS = 14
const VERTEX_BYTES = VERTEX_FLOATS * 4

export interface BrakingZoneOptions {
  /** Dry peak lateral grip acceleration in m/s² (default `12.5`). */
  readonly dryLatAccel?: number
  /** Dry peak braking deceleration in m/s² (default `13.5`). */
  readonly dryBrakeDecel?: number
  /** Maximum target speed cap on straights in m/s (default `85` = 306 km/h). */
  readonly maxTargetMps?: number
  /** Rain / road wetness in `[0, 1]` reducing available cornering & braking grip. */
  readonly rainWet?: number
}

export interface BrakingZoneResult {
  /** Target corner/braking speed at each polyline point (m/s). */
  readonly targetSpeedMps: Float32Array
  /** Normalized braking severity at each point in `[0, 1]`: `0` = green, `0.5` = amber, `1` = red. */
  readonly severity: Float32Array
  /** Cumulative arc length along the sampled slice (metres). */
  readonly arcM: Float32Array
}

/**
 * Pure dynamic braking-zone solver along an upcoming road polyline `(xM, zM)` in metres.
 * Computes discrete curvature -> corner grip speed -> backward kinematic deceleration envelope,
 * then maps player entry speed `speedMps` to `[0, 1]` (`0` green / throttle, `0.5` amber / lift, `1` red / brake).
 */
export function computeBrakingZones(
  pointsXZ: ArrayLike<number>,
  pointCount: number,
  speedMps: number,
  opts: BrakingZoneOptions = {},
  out?: BrakingZoneResult,
): BrakingZoneResult {
  const n = Math.max(0, Math.floor(pointCount))
  const targetSpeedMps = out && out.targetSpeedMps.length >= n ? out.targetSpeedMps : new Float32Array(n)
  const severity = out && out.severity.length >= n ? out.severity : new Float32Array(n)
  const arcM = out && out.arcM.length >= n ? out.arcM : new Float32Array(n)
  if (n === 0) return { targetSpeedMps, severity, arcM }

  const wet = Math.max(0, Math.min(1, opts.rainWet ?? 0))
  const gripScale = 1 - 0.34 * wet
  const aLat = Math.max(3, (opts.dryLatAccel ?? 12.5) * gripScale)
  const aBrake = Math.max(3, (opts.dryBrakeDecel ?? 13.5) * gripScale)
  const maxTarget = Math.max(15, opts.maxTargetMps ?? 85)
  const vCar = Math.max(0, Number.isFinite(speedMps) ? speedMps : 0)

  arcM[0] = 0
  for (let i = 1; i < n; i++) {
    const dx = pointsXZ[i * 2] - pointsXZ[(i - 1) * 2]
    const dz = pointsXZ[i * 2 + 1] - pointsXZ[(i - 1) * 2 + 1]
    arcM[i] = arcM[i - 1] + Math.hypot(dx, dz)
  }

  // Pass 1: estimate curvature kappa(i) over a 2-step chord to smooth minor road-node jitter while catching hairpins.
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(0, i - 2)
    const i1 = Math.min(n - 1, i + 2)
    if (i === i0 || i === i1) {
      targetSpeedMps[i] = maxTarget
      continue
    }
    const ax = pointsXZ[i * 2] - pointsXZ[i0 * 2]
    const az = pointsXZ[i * 2 + 1] - pointsXZ[i0 * 2 + 1]
    const bx = pointsXZ[i1 * 2] - pointsXZ[i * 2]
    const bz = pointsXZ[i1 * 2 + 1] - pointsXZ[i * 2 + 1]
    const la = Math.hypot(ax, az)
    const lb = Math.hypot(bx, bz)
    if (la < 0.25 || lb < 0.25) {
      targetSpeedMps[i] = maxTarget
      continue
    }
    const cross = Math.abs(ax * bz - az * bx)
    const cx = pointsXZ[i1 * 2] - pointsXZ[i0 * 2]
    const cz = pointsXZ[i1 * 2 + 1] - pointsXZ[i0 * 2 + 1]
    const lc = Math.max(0.25, Math.hypot(cx, cz))
    // Menger curvature: kappa = 2 * |a x b| / (|a| * |b| * |a + b|)
    const kappa = (2 * cross) / (la * lb * lc)
    const vCorner = kappa > 1e-4 ? Math.sqrt(aLat / kappa) : maxTarget
    targetSpeedMps[i] = Math.min(maxTarget, Math.max(8, vCorner))
  }

  // Pass 2: backward kinematic braking sweep so braking zones begin at the true stopping distance before each apex.
  for (let i = n - 2; i >= 0; i--) {
    const ds = Math.max(0, arcM[i + 1] - arcM[i])
    const vNext = targetSpeedMps[i + 1]
    const vAllowed = Math.sqrt(vNext * vNext + 2 * aBrake * ds)
    if (vAllowed < targetSpeedMps[i]) targetSpeedMps[i] = vAllowed
  }

  // Pass 3: map player entry speed vs local target speed -> green (0) / amber (0.5) / red (1).
  for (let i = 0; i < n; i++) {
    const ratio = vCar / Math.max(targetSpeedMps[i], 4)
    // <= 0.90 -> 0 (green); 1.00 -> ~0.42 (amber); >= 1.15 -> 1.0 (red hard brake)
    const raw = (ratio - 0.88) / 0.28
    severity[i] = raw <= 0 ? 0 : raw >= 1 ? 1 : raw * raw * (3 - 2 * raw)
  }

  return { targetSpeedMps, severity, arcM }
}

export interface RacingRibbonInput {
  readonly view: View
  readonly target: Target
  /** Course racing polyline in cells (`[x0, z0, x1, z1, ...]`, from `racing.racingLine()`), or null when inactive. */
  readonly lineCells: ArrayLike<number> | null
  /** Driven car center in cells (`[x, y, z]`), or null when not driving. */
  readonly carPosCells: readonly [number, number, number] | null
  /** Driven car speed in m/s (`kmh / 3.6`). */
  readonly speedMps: number
  /** Ground height lookup in metres under `[xM, zM]`. */
  readonly ground: GroundAt
  readonly time: number
  readonly day: number
  readonly rain: number
  readonly ndcJitter?: readonly [number, number]
  /** Optional explicit width in metres (default `2.6`). */
  readonly widthM?: number
}

export interface RacingRibbonStats {
  readonly active: boolean
  readonly segmentCount: number
  readonly vertexCount: number
  readonly maxSeverity: number
}

export interface RacingRibbonPass {
  /** Builds road-conforming decal boxes ahead of the car; returns `false` (0 GPU work) when no race is active. */
  prepare(input: RacingRibbonInput): boolean
  /** Records draw into an active linear-HDR render pass (auto-merges with `post-puffs` / `post-driving-vfx`). */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  stats(): RacingRibbonStats
  destroy(): void
}

const RACING_RIBBON_WGSL = /* wgsl */ `
struct RibbonU {
  right: vec3f, tanHalf: f32,
  up: vec3f, aspect: f32,
  forward: vec3f, time: f32,
  res: vec2f, ndcJitter: vec2f,
  // x: day, y: rain, z: carRelX, w: carRelZ
  carInfo: vec4f,
  // x: carRelY, y: carMaskRadiusSq (cells^2), z: speedMps, w: pad
  carMask: vec4f,
}

@group(0) @binding(0) var<uniform> u: RibbonU;
@group(0) @binding(1) var depthTex: texture_depth_2d;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) segOrigin: vec3f,
  @location(1) @interpolate(flat) segDirLen: vec4f,
  @location(2) @interpolate(flat) segStyle: vec4f,
}

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

@vertex fn vs(
  @location(0) relPos: vec3f,
  @location(1) segOrigin: vec3f,
  @location(2) segDirLen: vec4f,
  @location(3) segStyle: vec4f,
) -> VOut {
  let d = dot(relPos, u.forward);
  let cx = dot(relPos, u.right) / max(u.tanHalf * u.aspect, 1e-4);
  let cy = dot(relPos, u.up) / max(u.tanHalf, 1e-4);
  var out: VOut;
  out.pos = vec4f(cx - u.ndcJitter.x * d, cy - u.ndcJitter.y * d, NEAR_Z, max(d, 0.001));
  out.segOrigin = segOrigin;
  out.segDirLen = segDirLen;
  out.segStyle = segStyle;
  return out;
}

fn ribbonColorForSeverity(sev: f32) -> vec3f {
  // Linear HDR racing-line palette: emerald green -> bright amber -> vivid crimson braking zone.
  let green = vec3f(0.06, 1.35, 0.42);
  let amber = vec3f(1.85, 0.92, 0.05);
  let red = vec3f(2.15, 0.10, 0.06);
  let lo = mix(green, amber, smoothstep(0.08, 0.52, sev));
  return mix(lo, red, smoothstep(0.48, 0.92, sev));
}

fn asphaltGrain(p: vec2f) -> f32 {
  let h = fract(sin(dot(floor(p), vec2f(127.1, 311.7))) * 43758.5453);
  return 0.78 + 0.22 * h;
}

struct RibbonShade {
  color: vec4f,
  reactive: f32,
}

fn evalRibbon(in: VOut) -> RibbonShade {
  var result = RibbonShade(vec4f(0.0), 0.0);
  let maxCoord = vec2i(max(i32(u.res.x) - 1, 0), max(i32(u.res.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  let sceneZ = select(FAR_Z, min(NEAR_Z / max(sceneD, 1e-7), FAR_Z), sceneD > 0.0);

  // Reconstruct exact camera-relative 3D surface position from reversed-Z scene depth (zero floating / zero z-fighting).
  // Evaluate dpdx/dpdy unconditionally in uniform control flow so reconstructed surface normal is valid across all lanes.
  let uv = (in.pos.xy) / max(u.res, vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0) + u.ndcJitter;
  let ray = u.forward + u.right * (ndc.x * u.tanHalf * u.aspect) + u.up * (ndc.y * u.tanHalf);
  let pCam = ray * sceneZ;
  let dpdxP = dpdx(pCam);
  let dpdyP = dpdy(pCam);
  let crossN = cross(dpdxP, dpdyP);
  let crossLen = length(crossN);
  let surfNormalY = select(0.0, abs(crossN.y) / crossLen, crossLen > 1e-6);

  if (sceneD > 0.0 && sceneZ <= 2400.0 && surfNormalY > 0.85) {
    // Exclude surfaces near the driven car's chassis (including lower bumpers/skirts) so the ribbon paints ONLY asphalt.
    let toCar = pCam - vec3f(u.carInfo.z, u.carMask.x, u.carInfo.w);
    let carHorizSq = toCar.x * toCar.x + toCar.z * toCar.z;
    let inCarMask = u.carMask.y > 0.0 && carHorizSq < u.carMask.y && toCar.y > -3.5;

    let dir = in.segDirLen.xyz;
    let segLen = max(in.segDirLen.w, 1.0);
    let halfW = max(in.segStyle.w, 1.0);
    let rel = pCam - in.segOrigin;
    let along = dot(rel, dir);
    let horizDir = normalize(vec2f(dir.x, dir.z) + vec2f(1e-6, 0.0));
    let segRight = vec3f(-horizDir.y, 0.0, horizDir.x);
    let across = dot(rel, segRight);
    let absAcross = abs(across);

    // Clip strictly to [0, segLen) so adjacent decal volumes never double-blend bright seams at joints.
    if (!inCarMask && along >= 0.0 && along < segLen && absAcross < halfW) {
      let tSeg = clamp(along / segLen, 0.0, 1.0);
      let segPoint = in.segOrigin + dir * (tSeg * segLen);
      let deltaY = abs(pCam.y - segPoint.y);
      // Tight vertical tolerance (1.2..2.5 cells = 12..25 cm) rejects curbs, rival wheels, and bumpers.
      let roadMask = 1.0 - smoothstep(1.2, 2.5, deltaY);

      let latNorm = absAcross / halfW; // 0 = center, 1 = outer edge
      let sev = clamp(mix(in.segStyle.x, in.segStyle.y, tSeg), 0.0, 1.0);
      let arcM = in.segStyle.z + along * 0.1;

      // Animated asphalt-painted directional chevrons + sleek edge guide rails + subtle asphalt aggregate bleed.
      let scrollSpeed = 5.5 + clamp(u.carMask.z * 0.25, 0.0, 12.0);
      let chevCoord = fract((arcM - u.time * scrollSpeed) * 0.22 - latNorm * 0.62);
      let chevron = smoothstep(0.08, 0.18, chevCoord) * (1.0 - smoothstep(0.46, 0.62, chevCoord));
      let centerBody = (1.0 - smoothstep(0.68, 0.96, latNorm)) * (0.28 + 0.72 * chevron);
      let edgeRail = exp(-pow((latNorm - 0.86) / 0.085, 2.0)) * 0.85;

      // Fade gently near the car's bumper and far down the horizon so the line merges smoothly into the road.
      let nearFade = smoothstep(1.2, 5.5, arcM);
      let farFade = 1.0 - smoothstep(140.0, 188.0, arcM);
      let grain = asphaltGrain(vec2f(arcM * 7.5, across * 1.4));
      let pattern = max(centerBody, edgeRail) * roadMask * nearFade * farFade * grain;
      if (pattern > 0.005) {
        // Calibrate luminance so the ribbon reads vividly in bright SF daylight (#1407) AND glows crisply on wet night asphalt.
        let dayGain = mix(1.12, 0.88, u.carInfo.x);
        let wetSheen = 1.0 + 0.24 * u.carInfo.y;
        let rgb = ribbonColorForSeverity(sev) * dayGain * wetSheen;
        let alpha = clamp(pattern * mix(0.68, 0.84, sev), 0.0, 0.86);
        result = RibbonShade(vec4f(rgb * alpha, alpha), clamp(alpha * 0.85, 0.0, 0.78));
      }
    }
  }
  return result;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let s = evalRibbon(in);
  if (s.color.a <= 0.002) { discard; }
  return s.color;
}

struct ReactiveOut {
  @location(0) color: vec4f,
  @location(1) reactive: f32,
}

@fragment fn fs_reactive(in: VOut) -> ReactiveOut {
  let s = evalRibbon(in);
  if (s.color.a <= 0.002) { discard; }
  return ReactiveOut(s.color, s.reactive);
}
`

// 12 triangles (36 indices) for an axis-aligned box in local (u in [0,1], v in [-1,1], w in [-1,1]) space.
const BOX_CORNERS: readonly (readonly [number, number, number])[] = [
  [0, -1, -1], [1, -1, -1], [1, 1, -1], [0, 1, -1], // bottom (w = -1)
  [0, -1, 1], [1, -1, 1], [1, 1, 1], [0, 1, 1],     // top    (w = +1)
]
const BOX_TRIS: readonly number[] = [
  // top, bottom, left, right, front, back
  4, 5, 6, 4, 6, 7,
  0, 2, 1, 0, 3, 2,
  0, 1, 5, 0, 5, 4,
  3, 6, 2, 3, 7, 6,
  1, 2, 6, 1, 6, 5,
  0, 4, 7, 0, 7, 3,
]

export async function createRacingRibbon(device: GPUDevice, colorFormat: GPUTextureFormat): Promise<RacingRibbonPass> {
  const mod = await shader(device, 'racing-ribbon-wgsl', RACING_RIBBON_WGSL)
  const bgl = device.createBindGroupLayout({
    label: 'racing-ribbon-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'racing-ribbon-pl', bindGroupLayouts: [bgl] })
  const vertexBufferLayout: GPUVertexBufferLayout = {
    arrayStride: VERTEX_BYTES,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x4' },
      { shaderLocation: 3, offset: 40, format: 'float32x4' },
    ],
  }
  const premulBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const maxBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  const [pipe, pipeReactive] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'racing-ribbon-pipe',
      layout,
      vertex: { module: mod, entryPoint: 'vs', buffers: [vertexBufferLayout] },
      fragment: {
        module: mod,
        entryPoint: 'fs',
        targets: [{ format: colorFormat, blend: { color: premulBlend, alpha: premulBlend } }],
      },
      // Backface culling on the decal volume box ensures each screen pixel is shaded at most ONCE per segment!
      primitive: { topology: 'triangle-list', cullMode: 'front' },
    }, { warmPhase: 'lazy' }),
    createRenderPipelineAsync(device, {
      label: 'racing-ribbon-pipe-reactive',
      layout,
      vertex: { module: mod, entryPoint: 'vs', buffers: [vertexBufferLayout] },
      fragment: {
        module: mod,
        entryPoint: 'fs_reactive',
        targets: [
          { format: colorFormat, blend: { color: premulBlend, alpha: premulBlend } },
          { format: REACTIVE_FORMAT, blend: { color: maxBlend, alpha: maxBlend } },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'front' },
    }, { warmPhase: 'lazy' }),
  ])

  const ubo = device.createBuffer({
    label: 'racing-ribbon-ubo',
    size: 96, // 6 vec4f
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const vbo = device.createBuffer({
    label: 'racing-ribbon-vbo',
    size: MAX_VERTS * VERTEX_BYTES,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const uboScratch = new Float32Array(24)
  const vboScratch = new Float32Array(MAX_VERTS * VERTEX_FLOATS)

  // Zero-GC scratch buffers for resampling the upcoming racing line slice ahead of the car.
  const maxPts = MAX_RIBBON_SEGMENTS + 1
  const sampleXZ = new Float64Array(maxPts * 2)
  const sampleY = new Float64Array(maxPts)
  const brakeScratch: BrakingZoneResult = {
    targetSpeedMps: new Float32Array(maxPts),
    severity: new Float32Array(maxPts),
    arcM: new Float32Array(maxPts),
  }

  let cachedDepth: GPUTextureView | null = null
  let cachedBg: GPUBindGroup | null = null
  let lastLineRef: ArrayLike<number> | null = null
  let lastNearestSeg = 0
  let vertexCount = 0
  const statsScratch = { active: false, segmentCount: 0, vertexCount: 0, maxSeverity: 0 }
  let destroyed = false

  const clearStats = (): false => {
    vertexCount = 0
    statsScratch.active = false
    statsScratch.segmentCount = 0
    statsScratch.vertexCount = 0
    statsScratch.maxSeverity = 0
    return false
  }

  const pushSample = (ground: GroundAt, count: number, xm: number, zm: number): number => {
    if (count >= maxPts) return count
    const gy = ground(xm, zm)
    if (gy === null || !Number.isFinite(gy)) return count
    sampleXZ[count * 2] = xm
    sampleXZ[count * 2 + 1] = zm
    sampleY[count] = gy
    return count + 1
  }

  return {
    prepare(input) {
      if (destroyed || !input.lineCells || input.lineCells.length < 4 || !input.carPosCells) {
        lastLineRef = null
        lastNearestSeg = 0
        return clearStats()
      }

      const line = input.lineCells
      const nLine = Math.floor(line.length / 2)
      const carXM = input.carPosCells[0] / CELLS_PER_M
      const carZM = input.carPosCells[2] / CELLS_PER_M

      // Start nearest-segment search locally around lastNearestSeg (O(1) steady-state), falling back to full scan if far.
      let bestSeg = 0
      let bestU = 0
      let bestD2 = Infinity
      const scanRange = (i0: number, i1: number) => {
        for (let i = i0; i < i1; i++) {
          const ax = line[i * 2] / CELLS_PER_M
          const az = line[i * 2 + 1] / CELLS_PER_M
          const dx = line[(i + 1) * 2] / CELLS_PER_M - ax
          const dz = line[(i + 1) * 2 + 1] / CELLS_PER_M - az
          const len2 = dx * dx + dz * dz
          const u = len2 > 1e-6 ? Math.max(0, Math.min(1, ((carXM - ax) * dx + (carZM - az) * dz) / len2)) : 0
          const px = ax + dx * u - carXM
          const pz = az + dz * u - carZM
          const d2 = px * px + pz * pz
          if (d2 < bestD2) { bestD2 = d2; bestSeg = i; bestU = u }
        }
      }
      if (lastLineRef === line && lastNearestSeg < nLine - 1) {
        scanRange(Math.max(0, lastNearestSeg - 8), Math.min(nLine - 1, lastNearestSeg + 24))
      }
      if (bestD2 > 30 * 30) {
        bestD2 = Infinity
        scanRange(0, nLine - 1)
      }
      lastLineRef = line
      lastNearestSeg = bestSeg
      // Hide ribbon cleanly if car has wandered > 75 m off the course route.
      if (bestD2 > 75 * 75) {
        return clearStats()
      }

      // Resample up to RIBBON_LOOKAHEAD_M metres ahead at ~RIBBON_STEP_M spacing (zero per-frame closures).
      let count = 0
      let seg = bestSeg
      let segU = bestU
      let accumM = 0
      let curX = (line[seg * 2] + (line[(seg + 1) * 2] - line[seg * 2]) * segU) / CELLS_PER_M
      let curZ = (line[seg * 2 + 1] + (line[(seg + 1) * 2 + 1] - line[seg * 2 + 1]) * segU) / CELLS_PER_M
      count = pushSample(input.ground, count, curX, curZ)

      while (seg < nLine - 1 && accumM < RIBBON_LOOKAHEAD_M && count < maxPts) {
        const bx = line[(seg + 1) * 2] / CELLS_PER_M
        const bz = line[(seg + 1) * 2 + 1] / CELLS_PER_M
        const rx = bx - curX
        const rz = bz - curZ
        const rem = Math.hypot(rx, rz)
        if (rem < 0.05) {
          seg++
          if (seg < nLine - 1) {
            curX = line[seg * 2] / CELLS_PER_M
            curZ = line[seg * 2 + 1] / CELLS_PER_M
          }
          continue
        }
        const step = Math.min(RIBBON_STEP_M, rem)
        curX += (rx / rem) * step
        curZ += (rz / rem) * step
        accumM += step
        count = pushSample(input.ground, count, curX, curZ)
        if (rem <= RIBBON_STEP_M + 1e-4) seg++
      }

      if (count < 2) {
        return clearStats()
      }

      const zones = computeBrakingZones(sampleXZ, count, input.speedMps, { rainWet: input.rain }, brakeScratch)

      const { view, target } = input
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const halfWCells = ((input.widthM ?? RIBBON_WIDTH_M) * 0.5) * CELLS_PER_M
      const halfHCells = 8.5 // +/- 0.85 m vertical volume envelope catches undulating asphalt while shader clips >0.25 m
      vertexCount = 0
      let segCount = 0
      let maxSeverity = 0

      for (let i = 0; i < count - 1 && segCount < MAX_RIBBON_SEGMENTS; i++) {
        const ax = sampleXZ[i * 2] * CELLS_PER_M - ex
        const ay = sampleY[i] * CELLS_PER_M - ey
        const az = sampleXZ[i * 2 + 1] * CELLS_PER_M - ez
        const bx = sampleXZ[(i + 1) * 2] * CELLS_PER_M - ex
        const by = sampleY[i + 1] * CELLS_PER_M - ey
        const bz = sampleXZ[(i + 1) * 2 + 1] * CELLS_PER_M - ez
        const dx = bx - ax, dy = by - ay, dz = bz - az
        const len = Math.hypot(dx, dy, dz)
        if (len < 0.5) continue
        const ux = dx / len, uy = dy / len, uz = dz / len
        const hLen = Math.hypot(dx, dz) || 1
        const rx = (-dz / hLen) * halfWCells
        const rz = (dx / hLen) * halfWCells
        const sev0 = zones.severity[i]
        const sev1 = zones.severity[i + 1]
        if (sev0 > maxSeverity) maxSeverity = sev0
        if (sev1 > maxSeverity) maxSeverity = sev1
        const arc0 = zones.arcM[i]

        // Small box overhang covers curvature gaps while shader strictly clips along in [0, segLen) for zero bright seams.
        const pad = 0.25
        for (let t = 0; t < VERTS_PER_BOX; t++) {
          const c = BOX_CORNERS[BOX_TRIS[t]]
          const alongC = c[0] === 0 ? -pad : len + pad
          const px = ax + ux * alongC + rx * c[1]
          const py = ay + uy * alongC + halfHCells * c[2]
          const pz = az + uz * alongC + rz * c[1]
          const o = vertexCount * VERTEX_FLOATS
          vboScratch[o + 0] = px; vboScratch[o + 1] = py; vboScratch[o + 2] = pz
          vboScratch[o + 3] = ax; vboScratch[o + 4] = ay; vboScratch[o + 5] = az
          vboScratch[o + 6] = ux; vboScratch[o + 7] = uy; vboScratch[o + 8] = uz; vboScratch[o + 9] = len
          vboScratch[o + 10] = sev0; vboScratch[o + 11] = sev1; vboScratch[o + 12] = arc0; vboScratch[o + 13] = halfWCells
          vertexCount++
        }
        segCount++
      }

      if (vertexCount === 0) {
        return clearStats()
      }

      const vw = Math.max(1, target.size[0])
      const vh = Math.max(1, target.size[1])
      const jit = input.ndcJitter ?? [0, 0]
      uboScratch[0] = view.right[0]; uboScratch[1] = view.right[1]; uboScratch[2] = view.right[2]; uboScratch[3] = view.tanHalf
      uboScratch[4] = view.up[0]; uboScratch[5] = view.up[1]; uboScratch[6] = view.up[2]; uboScratch[7] = vw / vh
      uboScratch[8] = view.forward[0]; uboScratch[9] = view.forward[1]; uboScratch[10] = view.forward[2]; uboScratch[11] = input.time
      uboScratch[12] = vw; uboScratch[13] = vh; uboScratch[14] = jit[0]; uboScratch[15] = jit[1]
      uboScratch[16] = input.day; uboScratch[17] = input.rain
      uboScratch[18] = input.carPosCells[0] - ex
      uboScratch[19] = input.carPosCells[2] - ez
      uboScratch[20] = input.carPosCells[1] - ey
      uboScratch[21] = 28 * 28 // ~2.8 m horizontal radius mask around car body
      uboScratch[22] = input.speedMps
      uboScratch[23] = 0

      device.queue.writeBuffer(ubo, 0, uboScratch)
      device.queue.writeBuffer(vbo, 0, vboScratch, 0, vertexCount * VERTEX_FLOATS)

      if (!cachedBg || cachedDepth !== target.depth) {
        cachedDepth = target.depth
        cachedBg = device.createBindGroup({
          label: 'racing-ribbon-bg',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: target.depth },
          ],
        })
      }

      statsScratch.active = true
      statsScratch.segmentCount = segCount
      statsScratch.vertexCount = vertexCount
      statsScratch.maxSeverity = maxSeverity
      return true
    },

    record(pass, withReactive = false) {
      if (destroyed || vertexCount === 0 || !cachedBg) return
      pass.setPipeline(withReactive ? pipeReactive : pipe)
      pass.setBindGroup(0, cachedBg)
      pass.setVertexBuffer(0, vbo)
      pass.draw(vertexCount)
    },

    stats() {
      return statsScratch
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      ubo.destroy()
      vbo.destroy()
      cachedBg = null
      cachedDepth = null
    },
  }
}
