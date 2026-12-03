// Real-time planar wet-floor studio reflection pass for the Studio Podium (#630).
// Renders the showcased vehicle (pieces + wheels) from an exact det=+1 Y-mirrored camera across the flat
// podium floor (`y = floorY`) into a half-res HDR target, then composites it onto the wet concrete floor
// inside the shared `overlay-tbdr` pass using roughness-matched multi-tap blur, Fresnel, and puddle mottling.
// Zero GPU cost and zero allocations outside glossy Studio Podium mode (`floorGloss > 0.2`).

import { offscreen, type Gpu, type Offscreen } from '../probe/gpu.ts'
import type { OverlayTemporal, View } from './march.ts'

const NEAR = 1.0
const FAR = 100000.0
const VELOCITY_FORMAT: GPUTextureFormat = 'rg16float'
/** Uniform layout: eye/tanHalf + right/aspect + up/floorY + forward/floorGloss + stageXZ/fadeR/dark + screen/reflUvScale + anchorXZ/jitter + knobs = 128 bytes. */
const UNIFORM_BYTES = 128

const REFL_COMPOSITE_WGSL = /* wgsl */ `
const NEAR = ${NEAR.toFixed(1)};
const FAR = ${FAR.toFixed(1)};

struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, floorY: f32,
  forward: vec3f, floorGloss: f32,
  stageXZ: vec2f, fadeR: f32, darkBackdrop: f32,
  screenSize: vec2f, reflUvScale: vec2f,
  anchorXZ: vec2f, jitter: vec2f,
  knobs: vec4f,
}

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var reflTex: texture_2d<f32>;
@group(0) @binding(2) var reflSamp: sampler;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) worldP: vec3f,
}

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn noise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2f(1.0, 0.0)), s.x),
    mix(hash21(i + vec2f(0.0, 1.0)), hash21(i + vec2f(1.0, 1.0)), s.x),
    s.y,
  );
}

@vertex fn vs(@builtin(vertex_index) vid: u32) -> Out {
  let sx = select(-1.0, 1.0, (vid & 1u) != 0u);
  let sz = select(-1.0, 1.0, (vid & 2u) != 0u);
  let span = max(u.fadeR * 1.15, 160.0);
  // 0.035 cells (3.5 mm) above the marched voxel floor so depthCompare:'less-equal' passes cleanly without hitting the car.
  let wp = vec3f(u.stageXZ.x + sx * span, u.floorY + 0.035, u.stageXZ.y + sz * span);
  let rel = wp - u.eye;
  let d = dot(rel, u.forward);
  let clip = vec4f(
    dot(rel, u.right) / (u.tanHalf * u.aspect),
    dot(rel, u.up) / u.tanHalf,
    FAR / (FAR - NEAR) * (d - NEAR),
    d,
  );
  var out: Out;
  out.pos = vec4f(clip.x - u.jitter.x * clip.w, clip.y - u.jitter.y * clip.w, clip.z, clip.w);
  out.worldP = wp;
  return out;
}

@fragment fn fs(in: Out) -> @location(0) vec4f {
  let rd = normalize(in.worldP - u.eye);
  if (rd.y >= -0.004) { discard; }
  let dStage = length(in.worldP.xz - u.stageXZ);
  let rOut = max(u.fadeR, 80.0);
  let radFade = 1.0 - smoothstep(rOut * 0.34, rOut * 0.96, dStage);
  if (radFade <= 0.001) { discard; }

  // Smooth large-scale wet epoxy/troweled concrete puddles matching march-shade.ts (zero blotchy high-freq noise).
  let wxz = in.worldP.xz + u.anchorXZ;
  let m0 = noise2(wxz * 0.024);
  let m1 = noise2(wxz * 0.068 + vec2f(17.3, 9.1));
  let m2 = noise2(wxz * 0.22 + vec2f(41.7, 23.4));
  let puddle = smoothstep(0.24, 0.78, m0 * 0.68 + m1 * 0.32);
  let mottle = clamp(puddle * 0.80 + m2 * 0.20, 0.0, 1.0);

  let screenUv = in.pos.xy / u.screenSize;
  let baseUv = vec2f(screenUv.x, 1.0 - screenUv.y);
  // Subtle micro-ripple + tight coherent vertical wet-concrete streak blur (never doubles/ghosts wheel silhouettes!).
  let ripX = ((m1 - 0.5) * 0.0011 + (m2 - 0.5) * 0.0007) * (0.35 + 0.65 * mottle);
  let ripY = ((m2 - 0.5) * 0.0014 + (m0 - 0.5) * 0.0010) * (0.35 + 0.65 * mottle);
  let blurY = (0.0012 + mottle * 0.0036) * (0.75 + 0.25 * u.floorGloss) * u.knobs.y;
  let blurX = (0.0006 + mottle * 0.0014) * u.knobs.y;

  let uvC = clamp(baseUv + vec2f(ripX, ripY), vec2f(0.002), vec2f(0.998));
  let uvU1 = clamp(baseUv + vec2f(ripX - blurX * 0.35, ripY + blurY * 0.55), vec2f(0.002), vec2f(0.998));
  let uvD1 = clamp(baseUv + vec2f(ripX + blurX * 0.35, ripY - blurY * 0.55), vec2f(0.002), vec2f(0.998));
  let uvU2 = clamp(baseUv + vec2f(ripX + blurX * 0.55, ripY + blurY * 1.15), vec2f(0.002), vec2f(0.998));
  let uvD2 = clamp(baseUv + vec2f(ripX - blurX * 0.55, ripY - blurY * 1.15), vec2f(0.002), vec2f(0.998));

  let s0 = textureSampleLevel(reflTex, reflSamp, uvC * u.reflUvScale, 0.0);
  let s1 = textureSampleLevel(reflTex, reflSamp, uvU1 * u.reflUvScale, 0.0);
  let s2 = textureSampleLevel(reflTex, reflSamp, uvD1 * u.reflUvScale, 0.0);
  let s3 = textureSampleLevel(reflTex, reflSamp, uvU2 * u.reflUvScale, 0.0);
  let s4 = textureSampleLevel(reflTex, reflSamp, uvD2 * u.reflUvScale, 0.0);
  let col = s0.rgb * 0.42 + (s1.rgb + s2.rgb) * 0.21 + (s3.rgb + s4.rgb) * 0.08;
  let cov = s0.a * 0.42 + (s1.a + s2.a) * 0.21 + (s3.a + s4.a) * 0.08;
  if (cov <= 0.001 && max(col.r, max(col.g, col.b)) <= 0.0005) { discard; }

  let ndv = clamp(-rd.y, 0.0, 1.0);
  let fres = 0.22 + 0.70 * pow(1.0 - ndv, 2.8);
  // Silky damp concrete studio floor with smooth subtle dry/wet gloss modulation (matching NFS Heat Ref A/C).
  let wetPatch = mix(0.88, 0.26, smoothstep(0.18, 0.80, mottle));
  let wetStrength = u.floorGloss * wetPatch * fres * radFade * mix(0.55, 0.92, u.darkBackdrop) * u.knobs.x;
  return vec4f(min(col * wetStrength, vec3f(16.0)), 0.0);
}
`

export interface PodiumReflection {
  /** Builds the exact det=+1 Y-mirrored camera view across `floorY` (zero face-culling inversion). */
  mirrorView(view: View, floorY: number): View
  /** Ensures the half-res reflection offscreen target matches `size` and returns it. */
  acquireTarget(size: readonly [number, number], coverage?: boolean): Offscreen
  /** Uploads floor-quad composite uniforms for the current frame. */
  prepareComposite(
    size: readonly [number, number],
    view: View,
    stageCenter: readonly [number, number, number],
    fadeRadius: number,
    floorGloss: number,
    darkBackdrop: number,
    temporal?: OverlayTemporal,
    reflGain?: number,
    reflBlur?: number,
  ): boolean
  /** Records the additive wet-floor reflection quad into the active `overlay-tbdr` pass. */
  recordComposite(pass: GPURenderPassEncoder): void
  destroy(): void
}

export function createPodiumReflection(gpu: Gpu, sceneFormat: GPUTextureFormat): PodiumReflection {
  const { device } = gpu
  let target: Offscreen | null = null
  let uBuf: GPUBuffer | null = null
  const uData = new Float32Array(UNIFORM_BYTES / 4)
  let sampler: GPUSampler | null = null
  let bgl: GPUBindGroupLayout | null = null
  let bindGroup: GPUBindGroup | null = null
  let boundView: GPUTextureView | null = null
  let pipeColor: GPURenderPipeline | null = null
  let pipeVel: GPURenderPipeline | null = null
  let failed = false
  let preparedVel = false

  const reflEye: [number, number, number] = [0, 0, 0]
  const reflFwd: [number, number, number] = [0, 0, 0]
  const reflRight: [number, number, number] = [0, 0, 0]
  const reflUp: [number, number, number] = [0, 0, 0]
  const reflView: View = { eye: reflEye, forward: reflFwd, right: reflRight, up: reflUp, tanHalf: 0.6 }

  const ensurePipelines = () => {
    if (pipeColor || failed) return
    try {
      const module = device.createShaderModule({ label: 'podium-refl-composite', code: REFL_COMPOSITE_WGSL })
      uBuf = device.createBuffer({ label: 'podium-refl-u', size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })
      bgl = device.createBindGroupLayout({
        label: 'podium-refl-bgl',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ],
      })
      const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
      const additive: GPUBlendState = {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      }
      const makePipe = (vel: boolean) => device.createRenderPipeline({
        label: vel ? 'podium-refl-vel' : 'podium-refl-color',
        layout,
        vertex: { module, entryPoint: 'vs' },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: vel
            ? [{ format: sceneFormat, blend: additive }, { format: VELOCITY_FORMAT, writeMask: 0 }]
            : [{ format: sceneFormat, blend: additive }],
        },
        primitive: { topology: 'triangle-strip', cullMode: 'none' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' },
      })
      pipeColor = makePipe(false)
      pipeVel = makePipe(true)
    } catch (err) {
      failed = true
      console.warn('podium-refl pipeline init failed:', err)
    }
  }

  return {
    mirrorView(view, floorY) {
      reflEye[0] = view.eye[0]
      reflEye[1] = 2 * floorY - view.eye[1]
      reflEye[2] = view.eye[2]
      reflFwd[0] = view.forward[0]
      reflFwd[1] = -view.forward[1]
      reflFwd[2] = view.forward[2]
      reflRight[0] = view.right[0]
      reflRight[1] = -view.right[1]
      reflRight[2] = view.right[2]
      // Negating M*up preserves right-handed det = +1 so every triangle keeps identical front-face winding!
      reflUp[0] = -view.up[0]
      reflUp[1] = view.up[1]
      reflUp[2] = -view.up[2]
      return { eye: reflEye, forward: reflFwd, right: reflRight, up: reflUp, tanHalf: view.tanHalf }
    },
    acquireTarget(size, coverage = false) {
      const rw = Math.max(2, Math.floor(size[0] * 0.5))
      const rh = Math.max(2, Math.floor(size[1] * 0.5))
      const format = coverage ? 'rgba16float' : sceneFormat
      if (target && target.format !== format) {
        target.destroy()
        target = null
      }
      if (!target) {
        target = offscreen(gpu, [rw, rh], format)
      } else {
        target.resize([rw, rh])
      }
      return target
    },
    prepareComposite(size, view, stageCenter, fadeRadius, floorGloss, darkBackdrop, temporal, reflGain = 1.0, reflBlur = 1.0) {
      if (!target || floorGloss <= 0.15) return false
      ensurePipelines()
      if (!pipeColor || !uBuf || !bgl || !sampler) return false
      if (boundView !== target.color) {
        boundView = target.color
        bindGroup = device.createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: uBuf } },
            { binding: 1, resource: boundView },
            { binding: 2, resource: sampler },
          ],
        })
      }
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const ax = Math.floor(ex / 64) * 64, ay = Math.floor(ey / 64) * 64, az = Math.floor(ez / 64) * 64
      uData[0] = ex - ax; uData[1] = ey - ay; uData[2] = ez - az; uData[3] = view.tanHalf
      uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = size[0] / Math.max(1, size[1])
      uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = stageCenter[1] - ay
      uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = floorGloss
      uData[16] = stageCenter[0] - ax; uData[17] = stageCenter[2] - az; uData[18] = fadeRadius; uData[19] = darkBackdrop
      uData[20] = size[0]; uData[21] = size[1]; uData[22] = target.uvScale[0]; uData[23] = target.uvScale[1]
      uData[24] = ax; uData[25] = az; uData[26] = temporal?.ndcJitter[0] ?? 0; uData[27] = temporal?.ndcJitter[1] ?? 0
      uData[28] = reflGain; uData[29] = reflBlur; uData[30] = 0; uData[31] = 0
      device.queue.writeBuffer(uBuf, 0, uData)
      preparedVel = Boolean(temporal?.writeVelocity)
      return true
    },
    recordComposite(pass) {
      const pipe = preparedVel ? pipeVel : pipeColor
      if (!pipe || !bindGroup) return
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bindGroup)
      pass.draw(4, 1)
    },
    destroy() {
      target?.destroy()
      target = null
      uBuf?.destroy()
      uBuf = null
      bindGroup = null
      boundView = null
    },
  }
}
