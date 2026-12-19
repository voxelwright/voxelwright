// Hot-asphalt heat mirage pre-bloom HDR Render Graph pass (#1568).
//
// Lazily allocated on first active sunlit street frame:
//   - Strictly 0 passes, 0 transients, and 0 ms GPU cost when inactive (night, rain/wet asphalt,
//     overcast, Mobile/Low tier, reducedMotion, indoors, or high altitude).
//   - Auto-trims lazily allocated GPU textures after 60 consecutive idle frames.
//   - Reads unified reversed-Z `depth32float` (`NEAR / rawDepth`) to restrict convective refraction
//     strictly to distant grazing-angle sunlit street/asphalt horizons (18 m .. 260 m) while
//     depth-validating the displaced sample so foreground cars/pedestrians never bleed.
import { NEAR } from '../probe/gpu.ts'
import type { GlowSource } from './glow.ts'
import { isReducedMotion } from './hud-shell.ts'
import type { QualityProfile, QualityTier } from './perf-mode.ts'
import { createRenderGraph, type RenderGraph } from './render-graph.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'
import { fittedAllocationSize } from './target-fit.ts'

const HEAT_MIRAGE_UNIFORM_BYTES = 112
const IDLE_TRIM_FRAMES = 60

export interface AtmosphereOpticsInput {
  /** Master heat-mirage intensity in `[0, 1]` (`0` disables completely at 0 ms). */
  readonly heatMirage: number
  /** World-clock seconds driving convective shimmer oscillation. */
  readonly time: number
  /** Active scene depth view (unified reversed-Z `depth32float`). */
  readonly depthView: GPUTextureView
  /** Active depth texture sub-rect size `[w, h]` matching `to.size`. */
  readonly depthSize: readonly [number, number]
  /** Camera basis vectors & tanHalf for horizon grazing pitch gating. */
  readonly forward: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  readonly tanHalf: number
  /** Camera altitude above local ground/street in world cells (mirage fades above ~12 m). */
  readonly eyeAboveGroundCells: number
  /** Horizontal wind XZ (m/s) drifting the rising heat waves slightly sideways. */
  readonly windXZ?: readonly [number, number]
  /** True on Mobile / Low tier or `reducedMotion` (hard gates mirage off at 0 ms). */
  readonly disabled?: boolean
}

export interface AtmosphereOpticsStats {
  readonly active: boolean
  readonly dispatches: number
  readonly idleFrames: number
  readonly allocatedBytes: number
}

export interface AtmosphereOpticsPass {
  readonly ready: boolean
  warm(): Promise<void>
  whenReady(): Promise<void>
  apply(encoder: GPUCommandEncoder, src: GlowSource, input: AtmosphereOpticsInput | null): GlowSource
  stats(): AtmosphereOpticsStats
  /** Destroys screen-sized optics output and transient pool targets immediately (#1733). */
  releaseTargets?(): void
  destroy(): void
}

export function isAtmosphereOpticsActive(input: AtmosphereOpticsInput | null | undefined): input is AtmosphereOpticsInput {
  if (!input || input.disabled) return false
  if (!Number.isFinite(input.heatMirage) || input.heatMirage <= 0.005) return false
  if (input.eyeAboveGroundCells > 140) return false
  return true
}

/** Matches `frame-optics.ts` heat-mirage gating so only sessions that can run mirage prewarm it before handoff. */
export function shouldWarmAtmosphereOptics(opts: {
  readonly hasCompute: boolean
  readonly phone: boolean
  readonly tier: QualityTier
  readonly fastShade: boolean
  readonly podiumActive: boolean
  readonly gpuFluids: QualityProfile['gpuFluids']
  readonly query: Pick<URLSearchParams, 'get'>
  readonly reducedMotion?: boolean
  readonly off?: { has(name: string): boolean } | null
}): boolean {
  const mirage = opts.query.get('mirage')
  if (mirage === '0' || mirage === 'off' || opts.off?.has('mirage')) return false
  if (!opts.hasCompute || opts.phone || opts.tier === 'min' || opts.fastShade || opts.podiumActive) return false
  if (opts.reducedMotion ?? isReducedMotion()) return false
  return opts.gpuFluids === 'full' || mirage === '1'
}

const HEAT_MIRAGE_WGSL = /* wgsl */ `
struct HeatMirageU {
  // xy: srcSize (px), zw: srcAllocSize (px)
  srcInfo: vec4f,
  // xy: depthSize (px), z: nearPlane, w: time (s)
  depthTime: vec4f,
  // xyz: camera forward, w: tanHalf
  fwdTan: vec4f,
  // xyz: camera right, w: aspect
  rightAspect: vec4f,
  // xyz: camera up, w: intensity (0..1)
  upStr: vec4f,
  // xy: windXZ (m/s), z: eyeAboveGroundCells, w: pad
  envInfo: vec4f,
  // xy: srcUvScale (srcSize / srcAllocSize), zw: invSrcSize
  uvInfo: vec4f,
}

@group(0) @binding(0) var<uniform> u: HeatMirageU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var linSamp: sampler;
@group(0) @binding(4) var dstTex: texture_storage_2d<rgba16float, write>;

fn hmHash21(p: vec2f) -> f32 {
  let q = fract(p * vec2f(0.1031, 0.1030));
  let r = q + dot(q, q.yx + 33.33);
  return fract((r.x + r.y) * r.x);
}

fn hmNoise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = hmHash21(i);
  let b = hmHash21(i + vec2f(1.0, 0.0));
  let c = hmHash21(i + vec2f(0.0, 1.0));
  let d = hmHash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

@compute @workgroup_size(8, 8, 1)
fn cs_heat_mirage(@builtin(global_invocation_id) gid: vec3u) {
  let outW = u32(u.srcInfo.x);
  let outH = u32(u.srcInfo.y);
  if (gid.x >= outW || gid.y >= outH) {
    return;
  }

  let px = vec2i(gid.xy);
  let baseCol = textureLoad(srcTex, px, 0);
  let strength = u.upStr.w;
  if (strength <= 0.002) {
    textureStore(dstTex, px, baseCol);
    return;
  }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) * u.uvInfo.zw;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let rd = normalize(
    u.fwdTan.xyz +
    u.rightAspect.xyz * (ndc.x * u.rightAspect.w * u.fwdTan.w) +
    u.upStr.xyz * (ndc.y * u.fwdTan.w)
  );

  // Restrict mirage strictly to low grazing angles right above distant road asphalt (-0.18 .. +0.025).
  let horizonMask = (1.0 - smoothstep(-0.005, 0.032, rd.y)) * smoothstep(-0.22, -0.02, rd.y);
  if (horizonMask <= 0.005) {
    textureStore(dstTex, px, baseCol);
    return;
  }

  let dMax = vec2i(max(i32(u.depthTime.x) - 1, 0), max(i32(u.depthTime.y) - 1, 0));
  let dPx = clamp(vec2i(uv * u.depthTime.xy), vec2i(0), dMax);
  let rawD = textureLoad(depthTex, dPx, 0);
  let fwdDist = select(1e6, u.depthTime.z / rawD, rawD > 1e-6);

  // Check vertical depth gradient to confirm a receding horizontal road/asphalt plane (not a vertical building facade).
  let rawDUp = textureLoad(depthTex, clamp(dPx + vec2i(0, -2), vec2i(0), dMax), 0);
  let rawDDown = textureLoad(depthTex, clamp(dPx + vec2i(0, 2), vec2i(0), dMax), 0);
  let distUp = select(1e6, u.depthTime.z / rawDUp, rawDUp > 1e-6);
  let distDown = select(1e6, u.depthTime.z / rawDDown, rawDDown > 1e-6);
  // On horizontal receding asphalt, higher screen pixels (dPx.y - 2) are farther away than lower pixels (dPx.y + 2).
  let roadSlope = (distUp - distDown) / max(fwdDist, 50.0);
  let roadMask = smoothstep(0.008, 0.045, roadSlope);

  // Mirage builds past 18 m (180 cells) over sun-baked asphalt and peaks along distant road stretches (45-240 m).
  let distMask = smoothstep(180.0, 520.0, fwdDist) * (1.0 - smoothstep(2600.0, 4800.0, fwdDist));
  let altFade = 1.0 - smoothstep(35.0, 110.0, u.envInfo.z);
  let weight = strength * horizonMask * distMask * altFade * roadMask;
  if (weight <= 0.005) {
    textureStore(dstTex, px, baseCol);
    return;
  }

  // Rising convective thermal ripples drifted gently by wind.
  let t = u.depthTime.w;
  let drift = vec2f(u.envInfo.x * 0.08 * t, t * 2.35);
  let waveCoord = vec2f(uv.x * 46.0, uv.y * 28.0) + drift;
  let n0 = hmNoise2(waveCoord) - 0.5;
  let n1 = hmNoise2(waveCoord * 2.15 + vec2f(4.7, -t * 3.1)) - 0.5;
  let rippleX = (n0 * 0.65 + n1 * 0.35) * 1.85 * weight;
  let rippleY = (sin(uv.y * 165.0 + t * 11.5 + n0 * 4.2) * 0.5 + n1) * 1.65 * weight;

  let dispPx = clamp(vec2f(gid.xy) + vec2f(rippleX, rippleY), vec2f(0.5), u.srcInfo.xy - vec2f(0.5));
  let dispUv = dispPx * u.uvInfo.zw;

  // Depth-validate displaced sample so near foreground cars/characters never smear into background mirage.
  let dispDPx = clamp(vec2i(dispUv * u.depthTime.xy), vec2i(0), dMax);
  let dispRawD = textureLoad(depthTex, dispDPx, 0);
  let dispDist = select(1e6, u.depthTime.z / dispRawD, dispRawD > 1e-6);
  let validDisp = dispDist >= fwdDist * 0.82;

  var outCol = baseCol;
  if (validDisp) {
    let refrCol = textureSampleLevel(srcTex, linSamp, dispUv * u.uvInfo.xy, 0.0);
    // Subtle grazing-angle inferior-mirage sky-glint sheen on distant hot asphalt.
    let sheen = smoothstep(0.35, 0.95, weight) * smoothstep(-0.08, 0.01, rd.y) * 0.09;
    let skySheen = vec3f(0.68, 0.80, 0.95) * sheen;
    outCol = vec4f(refrCol.rgb + skySheen, baseCol.a);
  }
  textureStore(dstTex, px, outCol);
}
`

export function createAtmosphereOptics(device: GPUDevice): AtmosphereOpticsPass {
  const mod = device.createShaderModule({ label: 'atmosphere-heat-mirage', code: HEAT_MIRAGE_WGSL })
  const bgl = device.createBindGroupLayout({
    label: 'atmosphere-heat-mirage-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const pipeLayout = device.createPipelineLayout({ label: 'atmosphere-heat-mirage-pl', bindGroupLayouts: [bgl] })
  let pipe: GPUComputePipeline | null = null
  let pipePromise: Promise<void> | null = null
  const startPipe = (prewarm: boolean): Promise<void> => {
    if (destroyed || pipe) return Promise.resolve()
    if (!pipePromise) {
      pipePromise = createComputePipelineAsync(device, {
        label: 'atmosphere-heat-mirage',
        layout: pipeLayout,
        compute: { module: mod, entryPoint: 'cs_heat_mirage' },
      }, { warmPhase: prewarm ? 'first5m' : 'idle', minTier: 'med' }).then(
        (p) => {
          if (!destroyed) pipe = p
        },
        (err: unknown) => {
          pipePromise = null
          console.warn('atmosphere-optics async pipeline compile failed:', err)
        },
      )
    }
    return pipePromise
  }
  const ensurePipe = () => {
    if (pipe) return pipe
    void startPipe(false)
    return null
  }

  const linSamp = device.createSampler({
    label: 'atmosphere-mirage-lin',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })
  const uBuf = device.createBuffer({
    label: 'atmosphere-mirage-u',
    size: HEAT_MIRAGE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uRaw = new ArrayBuffer(HEAT_MIRAGE_UNIFORM_BYTES)
  const uF32 = new Float32Array(uRaw)
  const rg: RenderGraph = createRenderGraph(device)

  let outTex: GPUTexture | null = null
  let outView: GPUTextureView | null = null
  let capW = 0
  let capH = 0
  let bgCache: { src: GPUTextureView; depth: GPUTextureView; dst: GPUTextureView; group: GPUBindGroup } | null = null
  let dispatches = 0
  let idleFrames = 0
  let lastActive = false
  let destroyed = false

  const releaseTargets = () => {
    outTex?.destroy()
    outTex = null
    outView = null
    capW = 0
    capH = 0
    bgCache = null
  }

  const ensureOut = (w: number, h: number) => {
    if (!outTex || capW < w || capH < h) {
      outTex?.destroy()
      const { size } = fittedAllocationSize([capW, capH], [w, h])
      capW = size[0]
      capH = size[1]
      outTex = device.createTexture({
        label: 'atmosphere-mirage-out',
        size: [capW, capH],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      outView = outTex.createView()
      bgCache = null
    }
  }

  const outTarget: {
    texture: GPUTexture
    color: GPUTextureView
    size: [number, number]
    allocSize: [number, number]
    bloomSize: [number, number]
    bloomAllocSize: [number, number]
  } = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: [1, 1],
    allocSize: [1, 1],
    bloomSize: [1, 1],
    bloomAllocSize: [1, 1],
  }

  return {
    get ready() { return pipe !== null && !destroyed },
    warm() { return startPipe(true) },
    whenReady() { return startPipe(true) },
    apply(encoder, src, input) {
      if (destroyed || !isAtmosphereOpticsActive(input)) {
        lastActive = false
        if (outTex) {
          idleFrames++
          if (idleFrames >= IDLE_TRIM_FRAMES) {
            releaseTargets()
          }
        }
        return src
      }

      const p = ensurePipe()
      if (!p) {
        lastActive = false
        return src
      }

      idleFrames = 0
      lastActive = true
      const w = src.size[0]
      const h = src.size[1]
      const srcAlloc = src.allocSize ?? src.size
      ensureOut(w, h)

      uF32[0] = w
      uF32[1] = h
      uF32[2] = srcAlloc[0]
      uF32[3] = srcAlloc[1]
      uF32[4] = input.depthSize[0]
      uF32[5] = input.depthSize[1]
      uF32[6] = NEAR
      uF32[7] = input.time
      uF32[8] = input.forward[0]
      uF32[9] = input.forward[1]
      uF32[10] = input.forward[2]
      uF32[11] = input.tanHalf
      uF32[12] = input.right[0]
      uF32[13] = input.right[1]
      uF32[14] = input.right[2]
      uF32[15] = w / Math.max(1, h)
      uF32[16] = input.up[0]
      uF32[17] = input.up[1]
      uF32[18] = input.up[2]
      uF32[19] = Math.max(0, Math.min(1, input.heatMirage))
      uF32[20] = input.windXZ?.[0] ?? 4.0
      uF32[21] = input.windXZ?.[1] ?? 2.0
      uF32[22] = Math.max(0, input.eyeAboveGroundCells)
      uF32[23] = 0
      uF32[24] = w / Math.max(1, srcAlloc[0])
      uF32[25] = h / Math.max(1, srcAlloc[1])
      uF32[26] = 1 / Math.max(1, w)
      uF32[27] = 1 / Math.max(1, h)
      device.queue.writeBuffer(uBuf, 0, uRaw)

      if (!bgCache || bgCache.src !== src.color || bgCache.depth !== input.depthView || bgCache.dst !== outView!) {
        bgCache = {
          src: src.color,
          depth: input.depthView,
          dst: outView!,
          group: device.createBindGroup({
            label: 'atmosphere-mirage-bg',
            layout: bgl,
            entries: [
              { binding: 0, resource: { buffer: uBuf } },
              { binding: 1, resource: src.color },
              { binding: 2, resource: input.depthView },
              { binding: 3, resource: linSamp },
              { binding: 4, resource: outView! },
            ],
          }),
        }
      }

      const bg = bgCache.group
      rg.beginFrame()
      rg.addPass({
        name: 'atmosphere-heat-mirage',
        kind: 'compute',
        sideEffect: true,
        execute: ({ encoder: enc }) => {
          const cp = enc.beginComputePass({ label: 'atmosphere-heat-mirage' })
          cp.setPipeline(p)
          cp.setBindGroup(0, bg)
          cp.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
          cp.end()
        },
      })
      rg.execute(encoder)
      dispatches++

      outTarget.texture = outTex!
      outTarget.color = outView!
      outTarget.size[0] = w
      outTarget.size[1] = h
      outTarget.allocSize[0] = capW
      outTarget.allocSize[1] = capH
      outTarget.bloomSize[0] = src.bloomSize ? src.bloomSize[0] : w
      outTarget.bloomSize[1] = src.bloomSize ? src.bloomSize[1] : h
      outTarget.bloomAllocSize[0] = src.bloomAllocSize ? src.bloomAllocSize[0] : capW
      outTarget.bloomAllocSize[1] = src.bloomAllocSize ? src.bloomAllocSize[1] : capH
      return outTarget
    },
    stats() {
      return {
        active: lastActive,
        dispatches,
        idleFrames,
        allocatedBytes: outTex ? capW * capH * 8 : 0,
      }
    },
    releaseTargets() {
      if (destroyed) return
      releaseTargets()
      rg.releaseAll()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      releaseTargets()
      uBuf.destroy()
      rg.destroy()
    },
  }
}
