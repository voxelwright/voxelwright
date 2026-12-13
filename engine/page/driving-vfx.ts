// World-space high-speed driving VFX pass (#1567, merged into `overlayGraph` post-overlay Render Graph):
//   1. >160 km/h airflow condensation vortices streaming off the tracked hero car's side mirrors & rear spoiler tips
//      (4 f64-stored trailing ribbons with helical vapour cores, C1 soft depth fade, skipped on Mobile/Low & reducedMotion).
//   2. Mach-diamond nitrous & downshift/overrun exhaust backfire plumes (axis-aligned 3D supersonic shock-cell cones
//      with periodic Prandtl-Meyer Mach diamonds in linear HDR premultiplied alpha + `taa-reactive` output).
//
// Zero-cost idle guarantee: when `prepare()` returns `false` (stopped, < 160 km/h with no exhaust pop/boost,
// or skipped on Mobile/Low), 0 GPU uploads and 0 draw calls run.
// All WGSL helpers stay single-exit with zero dynamically-indexed local arrays for fast Metal/Dawn compilation.

import { FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

/** Minimum vehicle speed (km/h) for airflow condensation vortices off mirrors & spoilers (#1567). */
export const AERO_VORTEX_MIN_KMH = 160

const MAX_TRAILS = 4
const TRAIL_NODES = 20
const MAX_EXHAUSTS = 8
// Max quads: 4 trails * 19 segments + 8 exhaust plumes = 84 quads -> reserve 112 quads.
const MAX_QUADS = 112
// Vertex layout: pos(3), uv(2), color(4), meta(4) = 13 floats = 52 bytes.
// meta: x = kind (0 = aero vortex, 1 = nitrous Mach diamond, 2 = backfire Mach diamond), y = intensity, z = phase, w = radiusCells
const VERTEX_FLOATS = 13
const VERTEX_BYTES = VERTEX_FLOATS * 4
const MAX_VERTS = MAX_QUADS * 6

export interface DrivingVfxExhaust {
  /** Tailpipe tip position in world cells (10 cm). */
  readonly pos: readonly [number, number, number]
  /** Unit backward exhaust direction in world space. */
  readonly dir: readonly [number, number, number]
  /** `true` = cyan-white nitrous jet; `false` = orange-gold downshift/overrun backfire pop. */
  readonly boost: boolean
  /** Normalized strength in `(0, 1]`. */
  readonly strength: number
  /** Plume length in cells (default ~7.5 for nitrous, ~5.5 for backfire). */
  readonly length?: number
  /** Base nozzle half-width in cells (default ~0.95). */
  readonly radius?: number
  /** Per-pipe animation phase (seconds). */
  readonly phase?: number
}

export interface DrivingVfxInput {
  readonly view: View
  readonly target: Target
  readonly dt: number
  readonly worldRate: number
  readonly time: number
  readonly day: number
  readonly rain: number
  readonly fog: number
  readonly speedKmh: number
  /** Optional 4 anchor points in world cells: `[leftMirror, rightMirror, leftSpoiler, rightSpoiler]`. */
  readonly aeroAnchors?: readonly (readonly [number, number, number])[] | null
  /** Vehicle unit forward axis (for vortex trailing initialization). */
  readonly carForward?: readonly [number, number, number] | null
  /** Lateral slip / cornering load in `[0, 1]` amplifying spoiler tip condensation. */
  readonly cornerLoad?: number
  /** Active nitrous or downshift backfire plumes this frame. */
  readonly exhausts?: readonly DrivingVfxExhaust[]
  /** True on Mobile / Low tiers: skips aero condensation vortices cleanly. */
  readonly lowTier?: boolean
  /** True under `prefers-reduced-motion` / Reduced motion: skips aero vortices cleanly. */
  readonly reducedMotion?: boolean
  /** NDC jitter `[jx, jy]` matching the active render target. */
  readonly ndcJitter?: readonly [number, number]
}

export interface DrivingVfxStats {
  readonly active: boolean
  readonly vortexStrength: number
  readonly vortexQuads: number
  readonly exhaustQuads: number
  readonly vertexCount: number
}

export interface DrivingVfxPass {
  /** Trigger a short decaying downshift/overrun Mach-diamond backfire pop at a tailpipe tip (cells). */
  triggerBackfire(pos: readonly [number, number, number], dir: readonly [number, number, number], strength?: number): void
  /** Clears trailing vortex histories (e.g. teleport / vehicle swap / reset). */
  reset(): void
  /** Builds vertex geometry and uploads only when active; returns `false` (0 GPU work) when idle. */
  prepare(input: DrivingVfxInput): boolean
  /** Records draw into an active linear-HDR render pass (auto-merges with `post-puffs` / `post-ambient-air`). */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  stats(): DrivingVfxStats
  destroy(): void
}

/** Pure speed & humidity ramp for >160 km/h airflow condensation vortices (`0` below 160 km/h or on Low/Reduced). */
export function computeAeroVortexStrength(
  speedKmh: number,
  rain: number,
  fog: number,
  cornerLoad: number,
  lowTier: boolean,
  reducedMotion: boolean,
): number {
  if (lowTier || reducedMotion || !(Number.isFinite(speedKmh) && speedKmh > AERO_VORTEX_MIN_KMH)) return 0
  const spd = Math.max(0, Math.min(1, (speedKmh - AERO_VORTEX_MIN_KMH) / 70))
  const smooth = spd * spd * (3 - 2 * spd)
  const humidity = 0.65 + 0.45 * Math.max(0, Math.min(1, rain)) + 0.25 * Math.max(0, Math.min(1, fog))
  const load = 1 + 0.35 * Math.max(0, Math.min(1, cornerLoad))
  return Math.min(1, smooth * humidity * load)
}

const DRIVING_VFX_WGSL = /* wgsl */ `
struct VfxU {
  right: vec3f, tanHalf: f32,
  up: vec3f, aspect: f32,
  forward: vec3f, time: f32,
  res: vec2f, ndcJitter: vec2f,
  dayRain: vec4f, // x: day, y: rain, z: night, w: pad
}

@group(0) @binding(0) var<uniform> u: VfxU;
@group(0) @binding(1) var depthTex: texture_depth_2d;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) col: vec4f,
  @location(2) vfxInfo: vec4f,
  @location(3) linearZ: f32,
}

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

@vertex fn vs(
  @location(0) relPos: vec3f,
  @location(1) uv: vec2f,
  @location(2) col: vec4f,
  @location(3) vfxInfo: vec4f,
) -> VOut {
  let d = dot(relPos, u.forward);
  let cx = dot(relPos, u.right) / max(u.tanHalf * u.aspect, 1e-4);
  let cy = dot(relPos, u.up) / max(u.tanHalf, 1e-4);
  var out: VOut;
  out.pos = vec4f(cx - u.ndcJitter.x * d, cy - u.ndcJitter.y * d, NEAR_Z, d);
  out.uv = uv;
  out.col = col;
  out.vfxInfo = vfxInfo;
  out.linearZ = d;
  return out;
}

fn softDepthHermite(deltaZ: f32, fadeDist: f32) -> f32 {
  let t = clamp(deltaZ / max(fadeDist, 1e-4), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

struct ShadeOut {
  color: vec4f,
  reactive: f32,
}

fn evalDrivingVfx(in: VOut) -> ShadeOut {
  var result = ShadeOut(vec4f(0.0), 0.0);
  let maxCoord = vec2i(max(i32(u.res.x) - 1, 0), max(i32(u.res.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  let sceneZ = select(FAR_Z, min(NEAR_Z / max(sceneD, 1e-7), FAR_Z), sceneD > 0.0);
  let deltaZ = sceneZ - in.linearZ;
  if (in.linearZ > NEAR_Z * 0.5 && deltaZ > 0.0) {
    let kind = u32(in.vfxInfo.x + 0.5);
    let strength = clamp(in.vfxInfo.y, 0.0, 1.5);
    let phase = in.vfxInfo.z;
    let radius = max(in.vfxInfo.w, 0.35);
    let softFade = softDepthHermite(deltaZ, max(radius * 1.4, 0.8));

    if (kind == 0u) {
      // >160 km/h aerodynamic condensation vortex ribbon: helical vapour core + turbulent break-up tail.
      let along = clamp(in.uv.x, 0.0, 1.0); // 0 = mirror/spoiler tip, 1 = trailing dissipation tail
      let across = in.uv.y; // -1..+1 across ribbon width
      let spiral = sin(along * 26.0 - phase * 18.0 + across * 2.8) * 0.5 + 0.5;
      let spiral2 = sin(along * 48.0 - phase * 27.0 - across * 4.2) * 0.5 + 0.5;
      let coreWidth = mix(0.22, 0.62, along);
      let radial = exp(-(across * across) / max(coreWidth * coreWidth, 0.04));
      let strand = exp(-pow(abs(across - (spiral - 0.5) * 0.30 * along), 2.0) / max(coreWidth * 0.25, 0.02));
      let env = smoothstep(0.0, 0.08, along) * (1.0 - smoothstep(0.55, 1.0, along));
      // Fade cleanly very close to the chase camera so end-on vortex segments never expand into vertical slabs.
      let nearCamFade = smoothstep(18.0, 36.0, in.linearZ);
      let density = (radial * 0.48 + strand * (0.48 + 0.32 * spiral2)) * env * nearCamFade * strength * softFade;
      let alpha = clamp(density * in.col.a * 0.54, 0.0, 0.58);
      // Cool sunlit mist by day; crisp silver-blue ambient mist with gentle taillight sheen at night (never heavy rose slabs).
      let dayRgb = vec3f(0.92, 0.96, 1.02) * (0.55 + 0.65 * u.dayRain.x);
      let nightRgb = vec3f(0.28, 0.32, 0.40) + vec3f(0.22, 0.06, 0.05) * (1.0 - along) * 0.45;
      let rgb = mix(nightRgb, dayRgb, smoothstep(0.12, 0.65, u.dayRain.x)) * in.col.rgb;
      result = ShadeOut(vec4f(rgb * alpha, alpha), clamp(alpha * 1.1, 0.0, 0.88));
    } else {
      // Mach-diamond supersonic exhaust plume (kind 1 = nitrous cyan-white, kind 2 = backfire amber-orange + blue root).
      let along = clamp(in.uv.x, 0.0, 1.0); // 0 = tailpipe nozzle, 1 = plume tip
      let across = in.uv.y; // -1..+1 across plume diameter
      let isNitro = kind == 1u;

      // Supersonic expansion-compression boundary: pinches subtly at each shock diamond cell.
      let cellFreq = select(3.6, 4.4, isNitro);
      let wave = 0.5 + 0.5 * cos(along * cellFreq * 6.2831853 - phase * 22.0);
      let taper = mix(0.86, 0.14, pow(along, 0.82)) * (0.86 + 0.14 * wave);
      let rNorm = abs(across) / max(taper, 0.05);
      let sheath = exp(-rNorm * rNorm * 2.4) * (1.0 - smoothstep(0.72, 1.0, along)) * smoothstep(0.0, 0.035, along);

      // Periodic Prandtl-Meyer Mach shock diamonds along the centerline (4 crisp bright nodes decaying along jet).
      let cellCoord = fract(along * cellFreq - 0.12);
      let diamondAxial = exp(-pow((cellCoord - 0.5) / 0.19, 2.0));
      let diamondRadial = exp(-pow(rNorm / 0.46, 2.0));
      let diamondDecay = (1.0 - along * 0.72) * smoothstep(0.03, 0.11, along) * (1.0 - smoothstep(0.78, 0.98, along));
      let machDiamond = diamondAxial * diamondRadial * diamondDecay * (0.88 + 0.12 * sin(phase * 45.0 + along * 14.0));

      // Incandescent nozzle root glow.
      let rootGlow = exp(-along * 7.5) * exp(-rNorm * rNorm * 3.2);

      var hdr = vec3f(0.0);
      if (isNitro) {
        let sheathCol = vec3f(0.24, 1.35, 8.4);
        let diamondCol = vec3f(9.2, 12.8, 17.5);
        let rootCol = vec3f(6.5, 10.5, 16.0);
        hdr = sheathCol * sheath * 1.15 + diamondCol * machDiamond * 1.45 + rootCol * rootGlow * 0.95;
      } else {
        // Downshift / overrun backfire: intense blue-white unburned-fuel root shock -> roaring amber-orange Mach diamonds.
        let rootBlue = vec3f(3.8, 6.2, 12.0) * rootGlow;
        let sheathCol = mix(vec3f(5.2, 1.45, 0.10), vec3f(2.4, 0.28, 0.02), along);
        let diamondCol = mix(vec3f(11.5, 6.4, 1.45), vec3f(7.5, 2.6, 0.25), along);
        hdr = rootBlue + sheathCol * sheath * 1.10 + diamondCol * machDiamond * 1.40;
      }

      let plumeVis = clamp(sheath + machDiamond * 0.9 + rootGlow * 0.6, 0.0, 1.0) * strength * softFade;
      let outRgb = hdr * (strength * softFade);
      let outAlpha = clamp(plumeVis * 0.35, 0.0, 0.55);
      result = ShadeOut(vec4f(outRgb, outAlpha), clamp(plumeVis * 0.96, 0.0, 0.96));
    }
  }
  return result;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let s = evalDrivingVfx(in);
  if (s.color.a <= 0.0005 && dot(s.color.rgb, s.color.rgb) <= 1e-6) { discard; }
  return s.color;
}

struct ReactiveOut {
  @location(0) color: vec4f,
  @location(1) reactive: f32,
}

@fragment fn fs_reactive(in: VOut) -> ReactiveOut {
  let s = evalDrivingVfx(in);
  if (s.color.a <= 0.0005 && dot(s.color.rgb, s.color.rgb) <= 1e-6) { discard; }
  return ReactiveOut(s.color, s.reactive);
}
`

interface BackfireSlot {
  active: boolean
  px: number; py: number; pz: number
  dx: number; dy: number; dz: number
  age: number
  life: number
  strength: number
  phase: number
}

export async function createDrivingVfx(device: GPUDevice, colorFormat: GPUTextureFormat): Promise<DrivingVfxPass> {
  const mod = await shader(device, 'driving-vfx-wgsl', DRIVING_VFX_WGSL)
  const bgl = device.createBindGroupLayout({
    label: 'driving-vfx-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'driving-vfx-pl', bindGroupLayouts: [bgl] })
  const vertexBufferLayout: GPUVertexBufferLayout = {
    arrayStride: VERTEX_BYTES,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x2' },
      { shaderLocation: 2, offset: 20, format: 'float32x4' },
      { shaderLocation: 3, offset: 36, format: 'float32x4' },
    ],
  }
  const premulBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const maxBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  const [pipe, pipeReactive] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'driving-vfx-pipe',
      layout,
      vertex: { module: mod, entryPoint: 'vs', buffers: [vertexBufferLayout] },
      fragment: {
        module: mod,
        entryPoint: 'fs',
        targets: [{ format: colorFormat, blend: { color: premulBlend, alpha: premulBlend } }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'driving-vfx-pipe-reactive',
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
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
  ])

  const ubo = device.createBuffer({
    label: 'driving-vfx-ubo',
    size: 80, // 5 vec4f
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const vbo = device.createBuffer({
    label: 'driving-vfx-vbo',
    size: MAX_VERTS * VERTEX_BYTES,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const uboScratch = new Float32Array(20)
  const vboScratch = new Float32Array(MAX_VERTS * VERTEX_FLOATS)

  // f64 ring-buffered world trails (4 trails x TRAIL_NODES x 3 coords) so SF coordinates stay jitter-free.
  const trailPts = new Float64Array(MAX_TRAILS * TRAIL_NODES * 3)
  const trailCount = new Int32Array(MAX_TRAILS)
  const trailSampleAcc = new Float64Array(MAX_TRAILS)

  const backfires: BackfireSlot[] = Array.from({ length: MAX_EXHAUSTS }, () => ({
    active: false, px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: 1, age: 0, life: 0.16, strength: 0, phase: 0,
  }))
  let backfireCursor = 0

  let cachedDepth: GPUTextureView | null = null
  let cachedBg: GPUBindGroup | null = null
  let vertexCount = 0
  const statsScratch = { active: false, vortexStrength: 0, vortexQuads: 0, exhaustQuads: 0, vertexCount: 0 }
  let lastStats: DrivingVfxStats = statsScratch
  let destroyed = false

  const resetTrails = () => {
    trailCount.fill(0)
    trailSampleAcc.fill(0)
  }

  const pushVert = (
    idx: number,
    rx: number, ry: number, rz: number,
    u: number, v: number,
    cr: number, cg: number, cb: number, ca: number,
    kind: number, strength: number, phase: number, radius: number,
  ) => {
    const o = idx * VERTEX_FLOATS
    vboScratch[o + 0] = rx; vboScratch[o + 1] = ry; vboScratch[o + 2] = rz
    vboScratch[o + 3] = u; vboScratch[o + 4] = v
    vboScratch[o + 5] = cr; vboScratch[o + 6] = cg; vboScratch[o + 7] = cb; vboScratch[o + 8] = ca
    vboScratch[o + 9] = kind; vboScratch[o + 10] = strength; vboScratch[o + 11] = phase; vboScratch[o + 12] = radius
  }

  const pushQuad = (
    p0x: number, p0y: number, p0z: number,
    p1x: number, p1y: number, p1z: number,
    p2x: number, p2y: number, p2z: number,
    p3x: number, p3y: number, p3z: number,
    u0: number, u1: number,
    cr: number, cg: number, cb: number, ca: number,
    kind: number, strength: number, phase: number, radius: number,
  ): boolean => {
    if (vertexCount + 6 > MAX_VERTS) return false
    pushVert(vertexCount + 0, p0x, p0y, p0z, u0, -1, cr, cg, cb, ca, kind, strength, phase, radius)
    pushVert(vertexCount + 1, p1x, p1y, p1z, u1, -1, cr, cg, cb, ca, kind, strength, phase, radius)
    pushVert(vertexCount + 2, p2x, p2y, p2z, u1, 1, cr, cg, cb, ca, kind, strength, phase, radius)
    pushVert(vertexCount + 3, p0x, p0y, p0z, u0, -1, cr, cg, cb, ca, kind, strength, phase, radius)
    pushVert(vertexCount + 4, p2x, p2y, p2z, u1, 1, cr, cg, cb, ca, kind, strength, phase, radius)
    pushVert(vertexCount + 5, p3x, p3y, p3z, u0, 1, cr, cg, cb, ca, kind, strength, phase, radius)
    vertexCount += 6
    return true
  }

  const addExhaustPlume = (
    ex: number, ey: number, ez: number,
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    boost: boolean,
    strength: number,
    length: number,
    radius: number,
    phase: number,
  ): boolean => {
    const dl = Math.hypot(dx, dy, dz)
    if (!(dl > 1e-4) || !(strength > 0.01)) return false
    const nx = dx / dl, ny = dy / dl, nz = dz / dl
    const r0x = px - ex, r0y = py - ey, r0z = pz - ez
    const r1x = r0x + nx * length, r1y = r0y + ny * length, r1z = r0z + nz * length
    // Build camera-facing side axis perpendicular to the exhaust jet axis.
    const mx = (r0x + r1x) * 0.5, my = (r0y + r1y) * 0.5, mz = (r0z + r1z) * 0.5
    let sx = ny * mz - nz * my
    let sy = nz * mx - nx * mz
    let sz = nx * my - ny * mx
    let sl = Math.hypot(sx, sy, sz)
    if (sl < 1e-4) {
      // Looking straight down the tailpipe: fall back to horizontal perpendicular.
      sx = -nz; sy = 0; sz = nx
      sl = Math.hypot(sx, sy, sz) || 1
    }
    sx = (sx / sl) * radius
    sy = (sy / sl) * radius
    sz = (sz / sl) * radius
    const kind = boost ? 1 : 2
    return pushQuad(
      r0x - sx, r0y - sy, r0z - sz,
      r1x - sx, r1y - sy, r1z - sz,
      r1x + sx, r1y + sy, r1z + sz,
      r0x + sx, r0y + sy, r0z + sz,
      0, 1,
      1, 1, 1, 1,
      kind, strength, phase, radius,
    )
  }

  return {
    triggerBackfire(pos, dir, strength = 1.0) {
      const s = backfires[backfireCursor++ % MAX_EXHAUSTS]
      s.active = true
      s.px = pos[0]; s.py = pos[1]; s.pz = pos[2]
      s.dx = dir[0]; s.dy = dir[1]; s.dz = dir[2]
      s.age = 0
      s.life = 0.165
      s.strength = Math.max(0.1, Math.min(1.4, strength))
      s.phase = backfireCursor * 1.37
    },

    reset() {
      resetTrails()
      for (const b of backfires) b.active = false
      vertexCount = 0
      lastStats = { active: false, vortexStrength: 0, vortexQuads: 0, exhaustQuads: 0, vertexCount: 0 }
    },

    prepare(input) {
      if (destroyed) return false
      const worldDt = input.worldRate > 0 && Number.isFinite(input.dt) ? Math.min(0.1, Math.max(0, input.dt) * input.worldRate) : 0
      // Advance decaying downshift backfire pops on the world clock.
      let liveBackfires = 0
      for (const b of backfires) {
        if (!b.active) continue
        b.age += worldDt
        if (b.age >= b.life) { b.active = false; continue }
        liveBackfires++
      }

      const vortexStrength = computeAeroVortexStrength(
        input.speedKmh,
        input.rain,
        input.fog,
        input.cornerLoad ?? 0,
        Boolean(input.lowTier),
        Boolean(input.reducedMotion),
      )
      const hasAnchors = Boolean(input.aeroAnchors && input.aeroAnchors.length > 0 && vortexStrength > 0.01)
      if (!hasAnchors) resetTrails()

      const explicitExhausts = input.exhausts?.length ?? 0
      if (!hasAnchors && explicitExhausts === 0 && liveBackfires === 0) {
        vertexCount = 0
        statsScratch.active = false
        statsScratch.vortexStrength = 0
        statsScratch.vortexQuads = 0
        statsScratch.exhaustQuads = 0
        statsScratch.vertexCount = 0
        return false
      }

      const { view, target } = input
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      vertexCount = 0
      let vortexQuads = 0
      let exhaustQuads = 0

      // 1. Update and emit >160 km/h mirror & spoiler airflow condensation vortices.
      if (hasAnchors && input.aeroAnchors) {
        const nTrails = Math.min(MAX_TRAILS, input.aeroAnchors.length)
        const cf = input.carForward ?? [0, 0, -1]
        const trailLenCells = 34 + Math.min(55, (input.speedKmh - AERO_VORTEX_MIN_KMH) * 0.45)
        const stepDist = trailLenCells / (TRAIL_NODES - 1)
        const riseStep = 4.5 * worldDt
        for (let t = 0; t < nTrails; t++) {
          const anchor = input.aeroAnchors[t]
          const baseOff = t * TRAIL_NODES * 3
          const cnt = trailCount[t]
          if (cnt === 0) {
            // Seed a clean initial trailing ribbon along -carForward so the first frame above 160 km/h reads immediately.
            for (let n = 0; n < TRAIL_NODES; n++) {
              const o = baseOff + n * 3
              trailPts[o + 0] = anchor[0] - cf[0] * (n * stepDist)
              trailPts[o + 1] = anchor[1] - cf[1] * (n * stepDist) + n * 0.04
              trailPts[o + 2] = anchor[2] - cf[2] * (n * stepDist)
            }
            trailCount[t] = TRAIL_NODES
            trailSampleAcc[t] = 0
          } else {
            const dx0 = anchor[0] - trailPts[baseOff + 0]
            const dy0 = anchor[1] - trailPts[baseOff + 1]
            const dz0 = anchor[2] - trailPts[baseOff + 2]
            const moved = Math.hypot(dx0, dy0, dz0)
            if (moved > 120) {
              // Teleport / camera jump: re-seed cleanly.
              trailCount[t] = 0
              continue
            }
            // Rate-independent distance sampling: push a trail node per `stepDist` of anchor travel (same length at 30/60/120 fps).
            trailSampleAcc[t] += moved
            if (trailSampleAcc[t] >= stepDist) {
              const shifts = Math.min(TRAIL_NODES - 1, Math.floor(trailSampleAcc[t] / stepDist))
              trailSampleAcc[t] -= shifts * stepDist
              for (let s = 0; s < shifts; s++) {
                for (let n = TRAIL_NODES - 1; n >= 1; n--) {
                  const dst = baseOff + n * 3
                  const src = baseOff + (n - 1) * 3
                  trailPts[dst + 0] = trailPts[src + 0]
                  trailPts[dst + 1] = trailPts[src + 1]
                  trailPts[dst + 2] = trailPts[src + 2]
                }
              }
            }
            // Rate-independent subtle vortex wake lift (cells/sec * worldDt).
            if (riseStep > 0) {
              for (let n = 1; n < TRAIL_NODES; n++) {
                trailPts[baseOff + n * 3 + 1] += riseStep
              }
            }
            trailPts[baseOff + 0] = anchor[0]
            trailPts[baseOff + 1] = anchor[1]
            trailPts[baseOff + 2] = anchor[2]
          }

          const nodes = trailCount[t]
          if (nodes < 2) continue
          const isSpoiler = t >= 2
          const baseRadius = isSpoiler ? 0.38 : 0.28
          const alpha = isSpoiler ? 0.72 : 0.56
          for (let n = 0; n < nodes - 1; n++) {
            const o0 = baseOff + n * 3
            const o1 = baseOff + (n + 1) * 3
            const p0x = trailPts[o0 + 0] - ex, p0y = trailPts[o0 + 1] - ey, p0z = trailPts[o0 + 2] - ez
            const p1x = trailPts[o1 + 0] - ex, p1y = trailPts[o1 + 1] - ey, p1z = trailPts[o1 + 2] - ez
            const tx = p1x - p0x, ty = p1y - p0y, tz = p1z - p0z
            const tl = Math.hypot(tx, ty, tz)
            if (tl < 1e-4) continue
            const u0 = n / (nodes - 1)
            const u1 = (n + 1) / (nodes - 1)
            const r0 = baseRadius * (0.6 + u0 * 1.65)
            const r1 = baseRadius * (0.6 + u1 * 1.65)
            // Side vector perpendicular to ribbon tangent and view ray.
            const mx = (p0x + p1x) * 0.5, my = (p0y + p1y) * 0.5, mz = (p0z + p1z) * 0.5
            let sx = ty * mz - tz * my
            let sy = tz * mx - tx * mz
            let sz = tx * my - ty * mx
            const sl = Math.hypot(sx, sy, sz) || 1
            sx /= sl; sy /= sl; sz /= sl
            if (pushQuad(
              p0x - sx * r0, p0y - sy * r0, p0z - sz * r0,
              p1x - sx * r1, p1y - sy * r1, p1z - sz * r1,
              p1x + sx * r1, p1y + sy * r1, p1z + sz * r1,
              p0x + sx * r0, p0y + sy * r0, p0z + sz * r0,
              u0, u1,
              0.94, 0.97, 1.0, alpha,
              0, vortexStrength, input.time + t * 0.71, r1,
            )) {
              vortexQuads++
            }
          }
        }
      }

      // 2. Emit explicit Mach-diamond nitrous / backfire plumes.
      if (input.exhausts) {
        for (let i = 0; i < input.exhausts.length; i++) {
          const e = input.exhausts[i]
          const len = e.length ?? (e.boost ? 8.2 : 5.8)
          const rad = e.radius ?? (e.boost ? 1.12 : 0.96)
          if (addExhaustPlume(
            ex, ey, ez,
            e.pos[0], e.pos[1], e.pos[2],
            e.dir[0], e.dir[1], e.dir[2],
            e.boost, e.strength, len, rad, e.phase ?? (input.time + i * 0.53),
          )) {
            exhaustQuads++
          }
        }
      }

      // 3. Emit decaying triggered downshift/overrun Mach-diamond backfires.
      for (const b of backfires) {
        if (!b.active) continue
        const frac = Math.max(0, Math.min(1, b.age / b.life))
        const env = (1 - frac) * (1 - frac) * (frac < 0.15 ? frac / 0.15 : 1)
        if (env <= 0.01) continue
        const len = 5.4 * (0.65 + 0.55 * (1 - frac))
        const rad = 0.98 * (0.75 + 0.45 * (1 - frac))
        if (addExhaustPlume(
          ex, ey, ez,
          b.px, b.py, b.pz,
          b.dx, b.dy, b.dz,
          false, b.strength * env, len, rad, input.time + b.phase,
        )) {
          exhaustQuads++
        }
      }

      if (vertexCount === 0) {
        statsScratch.active = false
        statsScratch.vortexStrength = vortexStrength
        statsScratch.vortexQuads = 0
        statsScratch.exhaustQuads = 0
        statsScratch.vertexCount = 0
        return false
      }

      const vw = Math.max(1, target.size[0])
      const vh = Math.max(1, target.size[1])
      const jit = input.ndcJitter ?? [0, 0]
      uboScratch[0] = view.right[0]; uboScratch[1] = view.right[1]; uboScratch[2] = view.right[2]; uboScratch[3] = view.tanHalf
      uboScratch[4] = view.up[0]; uboScratch[5] = view.up[1]; uboScratch[6] = view.up[2]; uboScratch[7] = vw / vh
      uboScratch[8] = view.forward[0]; uboScratch[9] = view.forward[1]; uboScratch[10] = view.forward[2]; uboScratch[11] = input.time
      uboScratch[12] = vw; uboScratch[13] = vh; uboScratch[14] = jit[0]; uboScratch[15] = jit[1]
      uboScratch[16] = input.day; uboScratch[17] = input.rain; uboScratch[18] = Math.max(0, 1 - input.day); uboScratch[19] = 0

      device.queue.writeBuffer(ubo, 0, uboScratch)
      device.queue.writeBuffer(vbo, 0, vboScratch, 0, vertexCount * VERTEX_FLOATS)

      if (!cachedBg || cachedDepth !== target.depth) {
        cachedDepth = target.depth
        cachedBg = device.createBindGroup({
          label: 'driving-vfx-bg',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: target.depth },
          ],
        })
      }

      statsScratch.active = true
      statsScratch.vortexStrength = vortexStrength
      statsScratch.vortexQuads = vortexQuads
      statsScratch.exhaustQuads = exhaustQuads
      statsScratch.vertexCount = vertexCount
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
      return lastStats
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
