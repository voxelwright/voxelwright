// Offscreen Voxelwright-specific WebGPU micro-probe (#704, #811 follow-up).
//
// Measures the two actual GPU bottlenecks of Voxelwright's renderer without trusting GPU marketing names,
// vsync-capped rAF FPS, or jittery mobile `timestamp-query`:
//   - Probe A (`marchMpMs`): additive-blended 512x288 raymarch over a 4 MB GPU-initialized procedural
//     2-level octree storage buffer (exercising divergent DDA + DRAM/L3 storage reads + shade ALU).
//   - Probe B (`bwMpMs`): 640x360 compute pass cycling across a 4-texture `rgba16float` ring (~7.4 MB,
//     exceeding iGPU L2 cache) with 3x3 neighborhood sampling + variance clamp (exercising TSR/GTAO/GI
//     memory bandwidth, using `f16` math when `gpu.canF16` is true).
//
// Sync protocol (`raw-webgpu/SKILL.md`):
//   - Warm up 1 untimed pass per probe (wakes GPU P-states + absorbs WebKit lazy Metal compile).
//   - Synchronize batches with a 1-pixel `copyTextureToBuffer` + guarded `mapAsync(READ)` fence
//     (no global atomic contention, no Apple TBDR opaque discard, zero unhandled rejections on device loss).
//   - Compile all pipelines concurrently (`Promise.all`), enforce a hard wall-time cap (`90 ms` cold boot,
//     `200 ms` manual Settings Auto-detect), take the 25th percentile across batches, and `.destroy()` every
//     temporary buffer/texture in `finally` (zero `gpu.ledger` leak).
import type { Gpu } from '../probe/gpu.ts'
import type { GpuRates } from './auto-detect.ts'

export interface GpuProbeOptions {
  /** Hard wall-clock cap in ms for the timed phase (default `90` for cold boot; use `200` for manual Auto-detect). */
  readonly budgetMs?: number
  /** Number of timed batches per probe (default `3` on boot, `5` on manual Auto-detect). */
  readonly batches?: number
  /** Abort early if a device-loss callback fires or caller cancels. */
  readonly isLost?: () => boolean
}

export interface GpuProbeResult {
  readonly rates: GpuRates
  /** Raw unnormalized ms per probe megapixel (useful for empirical calibration & diagnostics). */
  readonly rawMarchMpMs: number
  readonly rawBwMpMs: number
  readonly wallMs: number
  readonly marchBatches: number
  readonly bwBatches: number
}

// 4 MB procedural octree buffer (1,048,576 u32 words) — large enough to spill past L1/L2 on iGPUs.
const OCTREE_WORDS = 1_048_576
const OCTREE_BYTES = OCTREE_WORDS * 4
const MARCH_W = 512
const MARCH_H = 288
const MARCH_MP = (MARCH_W * MARCH_H) / 1_000_000

// 4 x 640x360 rgba16float ring = 7.37 MB — forces DRAM bandwidth traffic on integrated/mobile GPUs.
const BW_W = 640
const BW_H = 360
const BW_MP = (BW_W * BW_H) / 1_000_000
const BW_RING = 4

// Calibration divisors mapping raw probe ms/MP to the analytical cost model's reference scale
// (`marchMpMs ≈ 1.0`, `bwMpMs ≈ 0.55` on M1 Pro; empirically measured on Intel UHD 770 `gen-12lp`:
// raw march = 8.88-9.02 ms/MP -> 7.1-7.2, raw bw = 1.07-1.36 ms/MP -> 2.4-3.0, predicting ~20 ms
// on `min` 720p and ~164 ms on `high` 3440x1440, matching PR #811's measured 4.8 fps -> 35-50 fps).
export const PROBE_MARCH_SCALE = 1.25
export const PROBE_BW_SCALE = 0.45

const INIT_OCTREE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> tree: array<u32>;

@compute @workgroup_size(64)
fn cs_init_octree(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= ${OCTREE_WORDS}u) { return; }
  var h = idx * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  tree[idx] = h;
}
`

// Compact single-exit fragment shader (<15 ms Metal compile on WebKit) performing 24 DDA-like octree
// steps with indirect storage-buffer reads across the 4 MB buffer + neighbor shading ALU.
const MARCH_PROBE_WGSL = /* wgsl */ `
struct Params {
  seed: u32,
  _p0: u32,
  _p1: u32,
  _p2: u32,
}
@group(0) @binding(0) var<storage, read> tree: array<u32>;
@group(0) @binding(1) var<uniform> params: Params;

@vertex
fn vs_tri(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let x = f32((vi & 1u) << 2u) - 1.0;
  let y = f32((vi & 2u) << 1u) - 1.0;
  return vec4f(x, y, 0.0, 1.0);
}

@fragment
fn fs_march(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = pos.xy / vec2f(${MARCH_W}.0, ${MARCH_H}.0);
  var rd = normalize(vec3f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 1.125 - 0.5625, 1.25));
  let invRd = 1.0 / select(rd, sign(rd) * 1e-4, abs(rd) < vec3f(1e-4));
  var p = vec3f(16.0 + f32(params.seed & 15u) * 0.37, 8.2, 12.0 + f32((params.seed >> 4u) & 15u) * 0.41);
  var acc = vec3f(0.0);
  var hitMask = 0.0;
  let mask = ${OCTREE_WORDS - 1}u;

  for (var step: u32 = 0u; step < 24u; step = step + 1u) {
    let cell = vec3u(abs(floor(p)));
    // 2-level indirect lookup: coarse sector word -> scattered leaf word across full 4 MB pool.
    let coarseIdx = (((cell.x >> 2u) * 73856093u) ^ ((cell.y >> 2u) * 19349663u) ^ ((cell.z >> 2u) * 83492791u) ^ (params.seed * 2654435761u)) & mask;
    let node = tree[coarseIdx];
    let subBit = ((cell.x & 3u) + ((cell.z & 3u) << 2u) + ((cell.y & 1u) << 4u)) & 31u;
    let occupied = ((node >> subBit) & 1u) != 0u;
    let leafIdx = (node ^ (cell.x * 1664525u + cell.y * 1013904223u + cell.z * 2246822519u + step * 3266489917u)) & mask;
    let leaf = tree[leafIdx];

    if (occupied) {
      // Neighbor tap + shade ALU (emulating fitted normal / shadow / material lookups).
      let n1 = tree[(leafIdx + 17u) & mask];
      let n2 = tree[(leafIdx + 257u) & mask];
      let n3 = tree[(leafIdx + 4099u) & mask];
      let nx = f32((n1 & 255u)) - f32((n2 & 255u));
      let ny = f32(((n1 >> 8u) & 255u)) - f32(((n3 >> 8u) & 255u)) + 16.0;
      let nz = f32(((n2 >> 16u) & 255u)) - f32(((n3 >> 16u) & 255u));
      let nrm = normalize(vec3f(nx, ny, nz) + vec3f(0.001));
      let ndl = max(0.0, dot(nrm, vec3f(0.52, 0.62, 0.59)));
      let col = vec3f(f32(leaf & 255u), f32((leaf >> 8u) & 255u), f32((leaf >> 16u) & 255u)) * (1.0 / 255.0);
      acc = acc + col * (0.25 + 0.75 * ndl) * (1.0 - hitMask * 0.5);
      hitMask = min(1.0, hitMask + 0.15);
    }
    let nextEdge = floor(p + select(vec3f(0.0), vec3f(1.0), rd > vec3f(0.0)));
    let tVec = (nextEdge - p) * invRd;
    let dt = clamp(min(tVec.x, min(tVec.y, tVec.z)), 0.125, 1.5);
    p = p + rd * (dt + 0.25);
  }
  return vec4f(acc * 0.04, 1.0);
}
`

function bwProbeWgsl(useF16: boolean): string {
  const enable = useF16 ? 'enable f16;\n' : ''
  const v3 = useF16 ? 'vec3<f16>' : 'vec3<f32>'
  const fT = useF16 ? 'f16' : 'f32'
  return /* wgsl */ `${enable}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var histTex: texture_2d<f32>;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn cs_bw(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${BW_W}u || gid.y >= ${BW_H}u) { return; }
  let coord = vec2i(gid.xy);
  let hi = vec2i(${BW_W - 1}, ${BW_H - 1});
  var m1 = ${v3}(${fT}(0.0));
  var m2 = ${v3}(${fT}(0.0));
  var center = ${v3}(${fT}(0.0));

  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let c = clamp(coord + vec2i(dx, dy), vec2i(0), hi);
      let s = ${v3}(textureLoad(srcTex, c, 0).rgb);
      m1 = m1 + s;
      m2 = m2 + s * s;
      if (dx == 0 && dy == 0) { center = s; }
    }
  }
  let inv9 = ${fT}(1.0 / 9.0);
  let mean = m1 * inv9;
  let sigma = sqrt(max(m2 * inv9 - mean * mean, ${v3}(${fT}(0.0))));
  let lo = mean - sigma * ${fT}(1.25);
  let hiBox = mean + sigma * ${fT}(1.25);
  let hist = clamp(${v3}(textureLoad(histTex, coord, 0).rgb), lo, hiBox);
  let outRgb = mix(hist, center, ${fT}(0.18));
  textureStore(dstTex, coord, vec4f(vec3f(outRgb), 1.0));
}
`
}

const INIT_BW_WGSL = /* wgsl */ `
@group(0) @binding(0) var dstTex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn cs_init_bw(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${BW_W}u || gid.y >= ${BW_H}u) { return; }
  let x = f32(gid.x) / ${BW_W}.0;
  let y = f32(gid.y) / ${BW_H}.0;
  textureStore(dstTex, vec2i(gid.xy), vec4f(x, y, fract(x * 13.7 + y * 7.3), 1.0));
}
`

/** 25th percentile (lower quartile) — rejects transient OS/background GPU spikes without overfitting to a single outlier. */
export function lowerQuartile(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.floor((sorted.length - 1) * 0.25)
  return sorted[idx]
}

async function readbackFence(
  device: GPUDevice,
  readBuf: GPUBuffer,
  isLost: () => boolean,
): Promise<boolean> {
  if (isLost()) return false
  try {
    await Promise.race([
      readBuf.mapAsync(GPUMapMode.READ),
      device.lost.then(() => { throw new Error('device lost') }),
    ])
    if (isLost()) {
      try { readBuf.unmap() } catch { /* already unmapped */ }
      return false
    }
    try {
      // Read 4 bytes so the browser cannot elide the map synchronization.
      void new Uint32Array(readBuf.getMappedRange(0, 4))[0]
      readBuf.unmap()
    } catch {
      try { readBuf.unmap() } catch { /* ignore */ }
      return false
    }
    return true
  } catch {
    try { readBuf.unmap() } catch { /* ignore */ }
    return false
  }
}

/**
 * Runs the offscreen WebGPU octree + compute bandwidth micro-probe and returns calibrated `GpuRates`,
 * or `null` if compute is unavailable, the device is lost, or timing fails.
 * Always destroys every temporary GPU texture and buffer in `finally`.
 */
export async function probeGpuCapacity(gpu: Gpu, opts: GpuProbeOptions = {}): Promise<GpuProbeResult | null> {
  const { device } = gpu
  if (typeof device.createComputePipelineAsync !== 'function') return null
  const isLost = opts.isLost ?? (() => false)
  if (isLost()) return null

  const budgetMs = Math.max(40, Math.min(400, opts.budgetMs ?? 90))
  const wantBatches = Math.max(2, Math.min(6, opts.batches ?? (budgetMs >= 150 ? 5 : 3)))
  const tStart = performance.now()
  const destroyList: Array<{ destroy(): void }> = []
  const track = <T extends { destroy(): void }>(res: T): T => { destroyList.push(res); return res }

  try {
    // Compile all probe shaders/pipelines in parallel so shader compilation never serializes.
    const initOctreeMod = device.createShaderModule({ label: 'probe-init-octree', code: INIT_OCTREE_WGSL })
    const marchMod = device.createShaderModule({ label: 'probe-march', code: MARCH_PROBE_WGSL })
    const initBwMod = device.createShaderModule({ label: 'probe-init-bw', code: INIT_BW_WGSL })
    const bwMod = device.createShaderModule({ label: 'probe-bw', code: bwProbeWgsl(gpu.canF16) })

    const [initOctreePipe, marchPipe, initBwPipe, bwPipe] = await Promise.all([
      device.createComputePipelineAsync({ label: 'probe-init-octree-pipe', layout: 'auto', compute: { module: initOctreeMod, entryPoint: 'cs_init_octree' } }),
      device.createRenderPipelineAsync({
        label: 'probe-march-pipe',
        layout: 'auto',
        vertex: { module: marchMod, entryPoint: 'vs_tri' },
        fragment: {
          module: marchMod,
          entryPoint: 'fs_march',
          targets: [{
            format: gpu.sceneFormat,
            // Additive blending prevents Apple TBDR GPUs from discarding repeated full-screen passes.
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      device.createComputePipelineAsync({ label: 'probe-init-bw-pipe', layout: 'auto', compute: { module: initBwMod, entryPoint: 'cs_init_bw' } }),
      device.createComputePipelineAsync({ label: 'probe-bw-pipe', layout: 'auto', compute: { module: bwMod, entryPoint: 'cs_bw' } }),
    ])
    if (isLost()) return null

    // Allocate Probe A resources (4 MB octree storage + 512x288 render target).
    const octreeBuf = track(device.createBuffer({
      label: 'probe-octree',
      size: OCTREE_BYTES,
      usage: GPUBufferUsage.STORAGE,
    }))
    const marchUbo = track(device.createBuffer({
      label: 'probe-march-ubo',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }))
    const marchTex = track(device.createTexture({
      label: 'probe-march-target',
      size: [MARCH_W, MARCH_H],
      format: gpu.sceneFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    }))
    const marchView = marchTex.createView()

    // Allocate Probe B resources (4 x 640x360 rgba16float ring = 7.37 MB, valid for STORAGE_BINDING).
    const bwTextures = Array.from({ length: BW_RING }, (_, i) => track(device.createTexture({
      label: `probe-bw-${i}`,
      size: [BW_W, BW_H],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })))
    const bwViews = bwTextures.map((t) => t.createView())

    // Single 256-byte staging buffer for 1-pixel `copyTextureToBuffer` synchronization fence.
    const readBuf = track(device.createBuffer({
      label: 'probe-fence-read',
      size: 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    }))

    const initOctreeBg = device.createBindGroup({
      layout: initOctreePipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: octreeBuf } }],
    })
    const marchBg = device.createBindGroup({
      layout: marchPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: octreeBuf } },
        { binding: 1, resource: { buffer: marchUbo } },
      ],
    })
    const initBwBgs = bwViews.map((v) => device.createBindGroup({
      layout: initBwPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: v }],
    }))
    const bwBgs = Array.from({ length: BW_RING }, (_, i) => device.createBindGroup({
      layout: bwPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: bwViews[i % BW_RING] },
        { binding: 1, resource: bwViews[(i + 1) % BW_RING] },
        { binding: 2, resource: bwViews[(i + 2) % BW_RING] },
      ],
    }))

    const uboSeed = new Uint32Array(4)

    const submitMarch = (reps: number, seed: number) => {
      uboSeed[0] = seed
      device.queue.writeBuffer(marchUbo, 0, uboSeed)
      const enc = device.createCommandEncoder({ label: 'probe-march-enc' })
      const rp = enc.beginRenderPass({
        colorAttachments: [{
          view: marchView,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
      })
      rp.setPipeline(marchPipe)
      rp.setBindGroup(0, marchBg)
      for (let i = 0; i < reps; i++) rp.draw(3)
      rp.end()
      enc.copyTextureToBuffer(
        { texture: marchTex, origin: { x: MARCH_W >> 1, y: MARCH_H >> 1, z: 0 } },
        { buffer: readBuf, bytesPerRow: 256 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      )
      device.queue.submit([enc.finish()])
    }

    const submitBw = (reps: number, startIdx: number) => {
      const enc = device.createCommandEncoder({ label: 'probe-bw-enc' })
      const cp = enc.beginComputePass()
      cp.setPipeline(bwPipe)
      const wx = Math.ceil(BW_W / 8)
      const wy = Math.ceil(BW_H / 8)
      let lastDst = 0
      for (let i = 0; i < reps; i++) {
        const slot = (startIdx + i) % BW_RING
        cp.setBindGroup(0, bwBgs[slot])
        cp.dispatchWorkgroups(wx, wy)
        lastDst = (slot + 2) % BW_RING
      }
      cp.end()
      enc.copyTextureToBuffer(
        { texture: bwTextures[lastDst], origin: { x: BW_W >> 1, y: BW_H >> 1, z: 0 } },
        { buffer: readBuf, bytesPerRow: 256 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      )
      device.queue.submit([enc.finish()])
    }

    // GPU-side initialization + 1 untimed warm-up pass for both probes (wakes GPU P-states & Metal pipeline state).
    {
      const enc = device.createCommandEncoder({ label: 'probe-init-enc' })
      const cp = enc.beginComputePass()
      cp.setPipeline(initOctreePipe)
      cp.setBindGroup(0, initOctreeBg)
      cp.dispatchWorkgroups(Math.ceil(OCTREE_WORDS / 64))
      cp.setPipeline(initBwPipe)
      const wx = Math.ceil(BW_W / 8), wy = Math.ceil(BW_H / 8)
      for (let i = 0; i < BW_RING; i++) {
        cp.setBindGroup(0, initBwBgs[i])
        cp.dispatchWorkgroups(wx, wy)
      }
      cp.end()
      device.queue.submit([enc.finish()])

      submitMarch(1, 1)
      if (!await readbackFence(device, readBuf, isLost)) return null
      submitBw(2, 0)
      if (!await readbackFence(device, readBuf, isLost)) return null
    }

    const halfBudget = budgetMs * 0.5
    const targetBatchMs = Math.min(22, Math.max(8, halfBudget / (wantBatches + 1)))

    // Timed Probe A: Octree Raymarch (always collect >= 2 post-pilot batches so one spike cannot poison the reading).
    const marchStart = performance.now()
    const marchPilotSamples: number[] = []
    const marchTimedSamples: number[] = []
    let marchReps = 2
    {
      const p0 = performance.now()
      submitMarch(1, 17)
      if (!await readbackFence(device, readBuf, isLost)) return null
      const pilotMs = Math.max(0.05, performance.now() - p0)
      marchPilotSamples.push(pilotMs / MARCH_MP)
      marchReps = Math.max(1, Math.min(16, Math.round(targetBatchMs / pilotMs)))
    }
    for (let b = 0; b < wantBatches; b++) {
      if (b >= 2 && performance.now() - marchStart >= halfBudget) break
      const t0 = performance.now()
      submitMarch(marchReps, 31 + b * 7)
      if (!await readbackFence(device, readBuf, isLost)) return null
      const dt = performance.now() - t0
      if (dt > 0 && Number.isFinite(dt)) marchTimedSamples.push(dt / (marchReps * MARCH_MP))
    }

    // Timed Probe B: Screen-Space Compute Bandwidth (independent budget + >= 2 post-pilot batches).
    const bwStart = performance.now()
    const bwPilotSamples: number[] = []
    const bwTimedSamples: number[] = []
    let bwReps = 4
    {
      const p0 = performance.now()
      submitBw(2, 0)
      if (!await readbackFence(device, readBuf, isLost)) return null
      const pilotMs = Math.max(0.05, performance.now() - p0)
      bwPilotSamples.push(pilotMs / (2 * BW_MP))
      bwReps = Math.max(2, Math.min(24, Math.round((targetBatchMs / pilotMs) * 2)))
    }
    for (let b = 0; b < wantBatches; b++) {
      if (b >= 2 && performance.now() - bwStart >= halfBudget) break
      const t0 = performance.now()
      submitBw(bwReps, b)
      if (!await readbackFence(device, readBuf, isLost)) return null
      const dt = performance.now() - t0
      if (dt > 0 && Number.isFinite(dt)) bwTimedSamples.push(dt / (bwReps * BW_MP))
    }

    const marchSamples = marchTimedSamples.length >= 2 ? marchTimedSamples : [...marchPilotSamples, ...marchTimedSamples]
    const bwSamples = bwTimedSamples.length >= 2 ? bwTimedSamples : [...bwPilotSamples, ...bwTimedSamples]
    if (!marchSamples.length || !bwSamples.length) return null
    const rawMarchMpMs = lowerQuartile(marchSamples)
    const rawBwMpMs = lowerQuartile(bwSamples)
    if (!(rawMarchMpMs > 0) || !(rawBwMpMs > 0)) return null

    const marchMpMs = Math.max(0.05, rawMarchMpMs / PROBE_MARCH_SCALE)
    const bwMpMs = Math.max(0.03, rawBwMpMs / PROBE_BW_SCALE)
    return {
      rates: { marchMpMs, bwMpMs, source: 'probe' },
      rawMarchMpMs,
      rawBwMpMs,
      wallMs: Math.round((performance.now() - tStart) * 10) / 10,
      marchBatches: marchSamples.length,
      bwBatches: bwSamples.length,
    }
  } catch {
    return null
  } finally {
    for (let i = destroyList.length - 1; i >= 0; i--) {
      try { destroyList[i].destroy() } catch { /* already destroyed or device lost */ }
    }
  }
}
