// On-demand GPU Shader Probe for the Asset Workbench Pixel-to-Cause inspector (#584).
// Captures exact WGSL shading terms (albedo, roughness, diffuse, clearcoat, env, contactShadow,
// transmission, voidFade, preTonemapHdr) for 1..64 screen coordinates ONLY when `pick` is called.
// Zero GPU cost, zero memory allocation, and zero pipeline compiles during normal play.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).

export const SHADER_PROBE_MAX_SAMPLES = 64
/** ProbeQuery uniform: 16-byte header + 64 * vec4i = 1040 bytes. */
export const SHADER_PROBE_QUERY_BYTES = 16 + SHADER_PROBE_MAX_SAMPLES * 16
/** ProbeSample storage: 8 * vec4f = 128 bytes per sample. */
export const SHADER_PROBE_SAMPLE_FLOATS = 32
export const SHADER_PROBE_SAMPLE_BYTES = SHADER_PROBE_SAMPLE_FLOATS * 4
export const SHADER_PROBE_OUT_BYTES = SHADER_PROBE_MAX_SAMPLES * SHADER_PROBE_SAMPLE_BYTES

export type ShaderProbeSource = 'none' | 'world' | 'sky' | 'piece-solid' | 'piece-glass' | 'hero-solid' | 'hero-glass'

export interface ShaderProbeBreakdown {
  source: ShaderProbeSource
  hero?: { layer: number; subrole: number; velocity: [number, number]; depth: number }
  albedo: [number, number, number]
  roughness: number
  diffuse: [number, number, number]
  clearcoat: { rgb: [number, number, number]; factor: number }
  env: [number, number, number]
  contactShadow: number
  transmission: { rgb: [number, number, number]; opacity: number }
  voidFade: number
  preTonemapHdr: [number, number, number]
  postTonemapSrgb: [number, number, number]
  hdrClipped: boolean
}

export const SHADER_PROBE_STRUCTS_WGSL = /* wgsl */ `
struct ProbeQuery {
  count: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  coords: array<vec4i, ${SHADER_PROBE_MAX_SAMPLES}>,
}
struct ProbeSample {
  // xyz = albedo (linear RGB), w = roughness
  albedoRough: vec4f,
  // xyz = diffuse (linear RGB), w = source (0=none, 1=world, 2=sky, 3=piece-solid, 4=piece-glass, 5=hero-solid, 6=hero-glass)
  diffuseSource: vec4f,
  // xyz = clearcoat (linear RGB), w = clearcoat factor
  clearcoat: vec4f,
  // xyz = env/reflection (linear RGB), w = contactShadow (1.0 = unshadowed)
  envContact: vec4f,
  // xyz = glass transmission RGB, w = opacity (1.0 = opaque)
  transOpacity: vec4f,
  // xyz = preTonemapHdr (linear RGB), w = voidFade
  hdrVoid: vec4f,
  // x = hitFlag (>0 written), y = pieceKind, z = hero layer, w = hero subrole
  info: vec4f,
  reserved: vec4f,
}
`

export const SHADER_PROBE_FIND_WGSL = /* wgsl */ `
fn findProbeSlot(fragPos: vec2f) -> i32 {
  let px = vec2i(fragPos);
  let n = min(probeQuery.count, ${SHADER_PROBE_MAX_SAMPLES}u);
  for (var i = 0u; i < n; i++) {
    if (all(probeQuery.coords[i].xy == px)) { return i32(i); }
  }
  return -1;
}
`

const COPY_WORLD_WGSL = /* wgsl */ `
${SHADER_PROBE_STRUCTS_WGSL}
@group(0) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(0) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(0) @binding(2) var worldTex: texture_2d<f32>;

@compute @workgroup_size(64)
fn copyWorld(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= min(probeQuery.count, ${SHADER_PROBE_MAX_SAMPLES}u)) { return; }
  let row = i32(i);
  let info = textureLoad(worldTex, vec2i(6, row), 0);
  if (info.x > 0.5) {
    probeOut[i].albedoRough = textureLoad(worldTex, vec2i(0, row), 0);
    probeOut[i].diffuseSource = textureLoad(worldTex, vec2i(1, row), 0);
    probeOut[i].clearcoat = textureLoad(worldTex, vec2i(2, row), 0);
    probeOut[i].envContact = textureLoad(worldTex, vec2i(3, row), 0);
    probeOut[i].transOpacity = textureLoad(worldTex, vec2i(4, row), 0);
    probeOut[i].hdrVoid = textureLoad(worldTex, vec2i(5, row), 0);
    probeOut[i].info = info;
  }
}
`

const READ_HDR_WGSL = /* wgsl */ `
${SHADER_PROBE_STRUCTS_WGSL}
@group(0) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(0) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(0) @binding(2) var hdrTex: texture_2d<f32>;

@compute @workgroup_size(64)
fn readHdr(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= min(probeQuery.count, ${SHADER_PROBE_MAX_SAMPLES}u)) { return; }
  let dim = vec2i(textureDimensions(hdrTex));
  let px = clamp(probeQuery.coords[i].xy, vec2i(0), max(dim - vec2i(1), vec2i(0)));
  let hdr = max(textureLoad(hdrTex, px, 0).rgb, vec3f(0.0));
  probeOut[i].hdrVoid = vec4f(hdr, probeOut[i].hdrVoid.w);
}
`

const SOURCE_NAMES: readonly ShaderProbeSource[] = ['none', 'world', 'sky', 'piece-solid', 'piece-glass', 'hero-solid', 'hero-glass']
const r4 = (v: number) => Number((Number.isFinite(v) ? v : 0).toFixed(4))

/** Unpacks a single 32-float `ProbeSample` record plus sRGB readback into a clean JS breakdown object. */
export function unpackShaderProbeSample(
  floats: Float32Array,
  slot: number,
  postTonemapSrgb: readonly [number, number, number],
): ShaderProbeBreakdown {
  const o = slot * SHADER_PROBE_SAMPLE_FLOATS
  const srcIdx = Math.round(floats[o + 7])
  const source: ShaderProbeSource = SOURCE_NAMES[srcIdx] ?? 'none'
  const hdrR = r4(floats[o + 20])
  const hdrG = r4(floats[o + 21])
  const hdrB = r4(floats[o + 22])
  return {
    source,
    ...(source === 'hero-solid' || source === 'hero-glass' ? { hero: { layer: floats[o+26], subrole: floats[o+27],
      velocity: [r4(floats[o+28]),r4(floats[o+29])] as [number, number], depth: r4(floats[o+30]) } } : {}),
    albedo: [r4(floats[o + 0]), r4(floats[o + 1]), r4(floats[o + 2])],
    roughness: r4(floats[o + 3]),
    diffuse: [r4(floats[o + 4]), r4(floats[o + 5]), r4(floats[o + 6])],
    clearcoat: {
      rgb: [r4(floats[o + 8]), r4(floats[o + 9]), r4(floats[o + 10])],
      factor: r4(floats[o + 11]),
    },
    env: [r4(floats[o + 12]), r4(floats[o + 13]), r4(floats[o + 14])],
    contactShadow: r4(floats[o + 15]),
    transmission: {
      rgb: [r4(floats[o + 16]), r4(floats[o + 17]), r4(floats[o + 18])],
      opacity: r4(floats[o + 19]),
    },
    voidFade: r4(floats[o + 23]),
    preTonemapHdr: [hdrR, hdrG, hdrB],
    postTonemapSrgb: [postTonemapSrgb[0] | 0, postTonemapSrgb[1] | 0, postTonemapSrgb[2] | 0],
    hdrClipped: Math.max(hdrR, hdrG, hdrB) > 1.0,
  }
}

export interface ShaderProbeGpu {
  readonly queryBuffer: GPUBuffer
  readonly outBuffer: GPUBuffer
  /** Storage texture (8 x 64 rgba32float) for march-shade probe so Fragment stage stays within 8 storage buffers. */
  readonly worldTexView: GPUTextureView
  /** Uploads sample pixel coordinates and resets `outBuffer` & `worldTex` before probing. Returns scissor rect `[x, y, w, h]`. */
  prepare(coords: readonly (readonly [number, number])[], targetSize: readonly [number, number]): [number, number, number, number]
  /** Copies world/podium/sky probe samples written into `worldTex` into `outBuffer` before overlay passes. */
  copyWorldToOut(encoder: GPUCommandEncoder): void
  /** Dispatches 1-workgroup compute readback of final linear HDR `hdrTex` into `outBuffer.hdrVoid.xyz`. */
  captureHdr(encoder: GPUCommandEncoder, hdrView: GPUTextureView): void
  /** Copies `outBuffer` into the readback buffer inside `encoder`. */
  copyForReadback(encoder: GPUCommandEncoder): void
  /** Maps readback buffer after submit and unpacks `count` samples with their sRGB readback triples. */
  readback(count: number, srgbSamples: readonly (readonly [number, number, number])[]): Promise<ShaderProbeBreakdown[]>
  destroy(): void
}

/** Lazily instantiated GPU buffer & HDR-readback controller for `workbench.pick`. */
export function createShaderProbeGpu(device: GPUDevice): ShaderProbeGpu {
  const queryBuffer = device.createBuffer({
    label: 'shader-probe-query',
    size: SHADER_PROBE_QUERY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const outBuffer = device.createBuffer({
    label: 'shader-probe-out',
    size: SHADER_PROBE_OUT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const readBuffer = device.createBuffer({
    label: 'shader-probe-read',
    size: SHADER_PROBE_OUT_BYTES,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  })
  const worldTex = device.createTexture({
    label: 'shader-probe-world-tex',
    size: [8, SHADER_PROBE_MAX_SAMPLES],
    format: 'rgba32float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const worldTexView = worldTex.createView()
  const queryWords = new Int32Array(SHADER_PROBE_QUERY_BYTES / 4)
  const zeroOut = new Float32Array(SHADER_PROBE_MAX_SAMPLES * SHADER_PROBE_SAMPLE_FLOATS)
  const zeroWorld = new Float32Array(8 * SHADER_PROBE_MAX_SAMPLES * 4)
  // Default contactShadow = 1.0 and opacity = 1.0 in cleared buffer.
  for (let i = 0; i < SHADER_PROBE_MAX_SAMPLES; i++) {
    zeroOut[i * SHADER_PROBE_SAMPLE_FLOATS + 15] = 1.0
    zeroOut[i * SHADER_PROBE_SAMPLE_FLOATS + 19] = 1.0
  }

  let copyWorldPipe: GPUComputePipeline | null = null
  let copyWorldBgl: GPUBindGroupLayout | null = null
  const ensureCopyWorld = () => {
    if (copyWorldPipe) return
    const module = device.createShaderModule({ label: 'shader-probe-copy-world', code: COPY_WORLD_WGSL })
    copyWorldBgl = device.createBindGroupLayout({
      label: 'shader-probe-copy-world-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      ],
    })
    copyWorldPipe = device.createComputePipeline({
      label: 'shader-probe-copy-world-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [copyWorldBgl] }),
      compute: { module, entryPoint: 'copyWorld' },
    })
  }

  let readHdrPipe: GPUComputePipeline | null = null
  let readHdrBgl: GPUBindGroupLayout | null = null
  const ensureReadHdr = () => {
    if (readHdrPipe) return
    const module = device.createShaderModule({ label: 'shader-probe-hdr', code: READ_HDR_WGSL })
    readHdrBgl = device.createBindGroupLayout({
      label: 'shader-probe-hdr-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      ],
    })
    readHdrPipe = device.createComputePipeline({
      label: 'shader-probe-hdr-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [readHdrBgl] }),
      compute: { module, entryPoint: 'readHdr' },
    })
  }

  return {
    queryBuffer,
    outBuffer,
    worldTexView,
    prepare(coords, targetSize) {
      const n = Math.min(coords.length, SHADER_PROBE_MAX_SAMPLES)
      const w = Math.max(1, targetSize[0] | 0)
      const h = Math.max(1, targetSize[1] | 0)
      queryWords.fill(0)
      queryWords[0] = n
      let minX = w - 1, minY = h - 1, maxX = 0, maxY = 0
      for (let i = 0; i < n; i++) {
        const x = Math.max(0, Math.min(w - 1, Math.floor(coords[i][0])))
        const y = Math.max(0, Math.min(h - 1, Math.floor(coords[i][1])))
        queryWords[4 + i * 4] = x
        queryWords[4 + i * 4 + 1] = y
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
      device.queue.writeBuffer(queryBuffer, 0, queryWords)
      device.queue.writeBuffer(outBuffer, 0, zeroOut)
      device.queue.writeTexture({ texture: worldTex }, zeroWorld, { bytesPerRow: 8 * 16 }, [8, SHADER_PROBE_MAX_SAMPLES])
      // Expand scissor by 2px margin so 2x2 fragment derivative quads stay complete.
      const sx = Math.max(0, minX - 2)
      const sy = Math.max(0, minY - 2)
      const ex = Math.min(w, maxX + 3)
      const ey = Math.min(h, maxY + 3)
      return [sx, sy, Math.max(1, ex - sx), Math.max(1, ey - sy)]
    },
    copyWorldToOut(encoder) {
      ensureCopyWorld()
      if (!copyWorldPipe || !copyWorldBgl) return
      const bg = device.createBindGroup({
        layout: copyWorldBgl,
        entries: [
          { binding: 0, resource: { buffer: queryBuffer } },
          { binding: 1, resource: { buffer: outBuffer } },
          { binding: 2, resource: worldTexView },
        ],
      })
      const pass = encoder.beginComputePass({ label: 'shader-probe-copy-world' })
      pass.setPipeline(copyWorldPipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(1)
      pass.end()
    },
    captureHdr(encoder, hdrView) {
      ensureReadHdr()
      if (!readHdrPipe || !readHdrBgl) return
      const bg = device.createBindGroup({
        layout: readHdrBgl,
        entries: [
          { binding: 0, resource: { buffer: queryBuffer } },
          { binding: 1, resource: { buffer: outBuffer } },
          { binding: 2, resource: hdrView },
        ],
      })
      const pass = encoder.beginComputePass({ label: 'shader-probe-hdr' })
      pass.setPipeline(readHdrPipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(1)
      pass.end()
    },
    copyForReadback(encoder) {
      encoder.copyBufferToBuffer(outBuffer, 0, readBuffer, 0, SHADER_PROBE_OUT_BYTES)
    },
    async readback(count, srgbSamples) {
      const n = Math.min(count, SHADER_PROBE_MAX_SAMPLES)
      await readBuffer.mapAsync(GPUMapMode.READ)
      try {
        const copy = new Float32Array(readBuffer.getMappedRange().slice(0))
        const out: ShaderProbeBreakdown[] = []
        for (let i = 0; i < n; i++) {
          const srgb = srgbSamples[i] ?? [0, 0, 0]
          out.push(unpackShaderProbeSample(copy, i, srgb))
        }
        return out
      } finally {
        readBuffer.unmap()
      }
    },
    destroy() {
      queryBuffer.destroy()
      outBuffer.destroy()
      readBuffer.destroy()
      worldTex.destroy()
    },
  }
}
