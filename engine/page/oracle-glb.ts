// Diff oracle, page side (#696). Dev-only: main.ts imports it by a joined string from `engine.oracle()` on a
// `?stage=workbench` page, so the player build never reaches it.
//
// It draws the raw source GLB (an ORC1 pack from engine/sf/oracle-diff.mjs: the bake's own posed vertices, source
// normals, UVs, u32 indices, a wheel flag and the 4K base colour with mips) and the baked hero (through the hero
// renderer's own `role`, `material` and `normal` debug views) with one camera: the main view's `viewProjection`, the
// same 64-cell origin and the hero instance's `worldMat`, with no jitter. Each draws into its own float targets and
// depth; the planes are read back, packed and posted to serve.mjs (`/workbench/oracle/capture`).
import type { HeroInstance, HeroRenderer, ShaderDebugView } from './hero-mesh.ts'
import { heroInstance, heroSubMeshInstances } from './hero-vehicle.ts'
import type { View } from './march.ts'
import type { Piece } from './pieces.ts'
import { DEPTH, FAR, NEAR, viewProjection } from '../probe/gpu.ts'

export interface OracleHost {
  readonly device: GPUDevice
  renderer(): Promise<HeroRenderer>
  heroes(): readonly Piece[]
  view(): View
  size(): readonly [number, number]
  tubeLights(): GPUBuffer
  knobs(): GPUBuffer
}
export interface OracleCaptureOptions {
  /** Supersampling: the capture is `ss` times the canvas size on each axis. */
  readonly ss?: number
  readonly name: string
  readonly upload?: string
  /** The exterior HMS1 sidecar's URL: drawn once more for its per-pixel tags. */
  readonly heroMesh?: string
}
export interface OracleCaptureResult {
  readonly name: string
  readonly path: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly ms: number
}
export interface DiffOracle {
  load(url: string): Promise<{ vertexCount: number; indexCount: number; texture: readonly [number, number]; mips: number }>
  capture(opts: OracleCaptureOptions): Promise<OracleCaptureResult>
  unload(): void
}

/** `display` DEBUG 1 colours in hero-mesh.ts, by layer. */
const ROLE_COLOURS = [[.85, .21, .24], [.08, .65, .76], [.23, .37, .71], [.54, .57, .65], [1, .67, .13], [.38, .24, .16], [.84, .18, .50], [.34, .32, .30]] as const
const VERTEX_FLOATS = 9
const COLOUR = 'rgba16float' as const

const RAW_WGSL = /* wgsl */ `
struct U { vp: mat4x4f, world: mat4x4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var albedoTex: texture_2d<f32>;
@group(0) @binding(2) var albedoSampler: sampler;
struct V { @builtin(position) clip: vec4f, @location(0) n: vec3f, @location(1) uv: vec2f, @location(2) wheel: f32 }
@vertex fn vs(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) wheel: f32) -> V {
  var o: V;
  o.clip = u.vp * (u.world * vec4f(p, 1.0));
  o.n = (u.world * vec4f(n, 0.0)).xyz;
  o.uv = uv;
  o.wheel = wheel;
  return o;
}
struct F { @location(0) albedo: vec4f, @location(1) normal: vec4f }
@fragment fn fs(i: V, @builtin(front_facing) front: bool) -> F {
  var o: F;
  o.albedo = vec4f(textureSample(albedoTex, albedoSampler, i.uv).rgb, 1.0);
  o.normal = vec4f(normalize(i.n) * select(-1.0, 1.0, front), i.wheel);
  return o;
}`
const RESOLVE_WGSL = /* wgsl */ `
@group(0) @binding(0) var depthTex: texture_depth_2d;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return vec4f(textureLoad(depthTex, vec2i(p.xy), 0), 0.0, 0.0, 1.0);
}`

// The exterior HMS1 itself, drawn for its per-vertex tags (layer, flags, subrole, part): what the role view cannot say.
const TAG_WGSL = /* wgsl */ `
struct U { vp: mat4x4f, world: mat4x4f }
@group(0) @binding(0) var<uniform> u: U;
struct V { @builtin(position) clip: vec4f, @location(0) @interpolate(flat) tags: vec4u }
@vertex fn vs(@location(0) p: vec4f, @location(1) tags: vec4u) -> V {
  var o: V;
  o.clip = u.vp * (u.world * vec4f(p.xyz, 1.0));
  o.tags = tags;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4u { return i.tags; }`

const HALF = (() => {
  const t = new Float32Array(65536)
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023
    t[h] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)
  }
  return t
})()
const SRGB = (() => {
  const t = new Uint8Array(4096)
  for (let i = 0; i < 4096; i++) {
    const c = i / 4095
    t[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
  }
  return t
})()
const toSrgb8 = (linear: number) => SRGB[Math.max(0, Math.min(4095, Math.round(linear * 4095)))]
const toSnorm8 = (x: number) => Math.max(-127, Math.min(127, Math.round(x * 127)))

function readContainer(buf: ArrayBuffer, magic: string) {
  const bytes = new Uint8Array(buf)
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== magic) throw new Error(`not an ${magic} container`)
  const headLen = new DataView(buf).getUint32(4, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLen))) as { sections: Record<string, [number, number]> } & Record<string, unknown>
  const section = (name: string) => {
    const s = header.sections[name]
    if (!s) throw new Error(`${magic} has no ${name} section`)
    return new Uint8Array(buf, 8 + headLen + s[0], s[1])
  }
  return { header, section }
}

function writeContainer(magic: string, header: Record<string, unknown>, sections: Record<string, ArrayBufferView>): Uint8Array<ArrayBuffer> {
  let at = 0
  const placed: Record<string, [number, number]> = {}
  for (const [name, view] of Object.entries(sections)) { placed[name] = [at, view.byteLength]; at += Math.ceil(view.byteLength / 4) * 4 }
  const json = new TextEncoder().encode(JSON.stringify({ ...header, sections: placed }))
  const headLen = Math.ceil(json.length / 4) * 4
  const out = new Uint8Array(8 + headLen + at)
  out.set(new TextEncoder().encode(magic), 0)
  new DataView(out.buffer).setUint32(4, headLen, true)
  out.set(json, 8)
  out.fill(0x20, 8 + json.length, 8 + headLen)
  for (const [name, view] of Object.entries(sections)) out.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), 8 + headLen + placed[name][0])
  return out
}

interface Loaded {
  vertex: GPUBuffer
  index: GPUBuffer
  indexCount: number
  texture: GPUTexture
  bind: GPUBindGroup
  uniform: GPUBuffer
}

export function createDiffOracle(host: OracleHost): DiffOracle {
  const { device } = host
  let loaded: Loaded | null = null
  const rawModule = device.createShaderModule({ label: 'oracle-raw', code: RAW_WGSL })
  const rawPipeline = device.createRenderPipeline({
    label: 'oracle-raw', layout: 'auto',
    vertex: { module: rawModule, entryPoint: 'vs', buffers: [{ arrayStride: VERTEX_FLOATS * 4, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' }, { shaderLocation: 3, offset: 32, format: 'float32' },
    ] }] },
    fragment: { module: rawModule, entryPoint: 'fs', targets: [{ format: COLOUR }, { format: COLOUR }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
  })
  const resolveModule = device.createShaderModule({ label: 'oracle-depth-resolve', code: RESOLVE_WGSL })
  const resolvePipeline = device.createRenderPipeline({
    label: 'oracle-depth-resolve', layout: 'auto',
    vertex: { module: resolveModule, entryPoint: 'vs' },
    fragment: { module: resolveModule, entryPoint: 'fs', targets: [{ format: 'r32float' }] },
    primitive: { topology: 'triangle-list' },
  })
  const tagModule = device.createShaderModule({ label: 'oracle-tags', code: TAG_WGSL })
  const tagPipeline = device.createRenderPipeline({
    label: 'oracle-tags', layout: 'auto',
    vertex: { module: tagModule, entryPoint: 'vs', buffers: [{ arrayStride: 20, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float16x4' }, { shaderLocation: 1, offset: 16, format: 'uint8x4' },
    ] }] },
    fragment: { module: tagModule, entryPoint: 'fs', targets: [{ format: 'rgba8uint' }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
  })
  let tagMesh: { url: string; vertex: GPUBuffer; index: GPUBuffer; count: number } | null = null
  async function heroTagMesh(url: string) {
    if (tagMesh?.url === url) return tagMesh
    const res = await fetch(url)
    if (!res.ok) throw new Error(`hero mesh fetch failed (${res.status}): ${url}`)
    const buf = await res.arrayBuffer(), word = (at: number) => new DataView(buf).getUint32(at, true)
    if (word(0) !== 0x31534d48) throw new Error(`not an HMS1 payload: ${url}`)
    const vertexCount = word(8), indexCount = word(12), rangeCount = word(16)
    const vertexOffset = 32 + rangeCount * 16, indexOffset = vertexOffset + vertexCount * 20
    const indices = new Uint16Array(Math.ceil(indexCount / 2) * 2)
    indices.set(new Uint16Array(buf.slice(indexOffset, indexOffset + indexCount * 2)))
    tagMesh?.vertex.destroy(); tagMesh?.index.destroy()
    const vertex = device.createBuffer({ label: 'oracle-tag-vertex', size: vertexCount * 20, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(vertex, 0, buf, vertexOffset, vertexCount * 20)
    const index = device.createBuffer({ label: 'oracle-tag-index', size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(index, 0, indices)
    tagMesh = { url, vertex, index, count: indexCount }
    return tagMesh
  }
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16 })

  function unload() {
    if (!loaded) return
    loaded.vertex.destroy(); loaded.index.destroy(); loaded.texture.destroy(); loaded.uniform.destroy()
    loaded = null
  }

  async function load(url: string) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`oracle pack fetch failed (${res.status}): ${url}`)
    const { header, section } = readContainer(await res.arrayBuffer(), 'ORC1')
    const vertexBytes = section('vertex'), indexBytes = section('index'), png = section('png')
    const vertexCount = Number(header.vertexCount), indexCount = Number(header.indexCount)
    if (vertexBytes.byteLength !== vertexCount * VERTEX_FLOATS * 4 || indexBytes.byteLength !== indexCount * 4) throw new Error('oracle pack sections do not match its header')
    unload()
    device.pushErrorScope('validation')
    const vertex = device.createBuffer({ label: 'oracle-vertex', size: vertexBytes.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(vertex, 0, vertexBytes)
    const index = device.createBuffer({ label: 'oracle-index', size: indexBytes.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(index, 0, indexBytes)
    // Mips by the browser's own high-quality resize: no shader of ours, and minified albedo never aliases.
    const blob = new Blob([png.slice()], { type: 'image/png' })
    const full = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
    const mips = Math.floor(Math.log2(Math.max(full.width, full.height))) + 1
    const texture = device.createTexture({ label: 'oracle-albedo', size: [full.width, full.height], format: 'rgba8unorm-srgb', mipLevelCount: mips,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
    for (let level = 0; level < mips; level++) {
      const w = Math.max(1, full.width >> level), h = Math.max(1, full.height >> level)
      const bitmap = level === 0 ? full : await createImageBitmap(full, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      device.queue.copyExternalImageToTexture({ source: bitmap }, { texture, mipLevel: level }, [w, h])
      if (level > 0) bitmap.close()
    }
    const size = [full.width, full.height] as const
    full.close()
    const uniform = device.createBuffer({ label: 'oracle-uniform', size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const bind = device.createBindGroup({ layout: rawPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: texture.createView() }, { binding: 2, resource: sampler },
    ] })
    const error = await device.popErrorScope()
    if (error) throw new Error(`oracle load: ${error.message}`)
    loaded = { vertex, index, indexCount, texture, bind, uniform }
    return { vertexCount, indexCount, texture: size, mips }
  }

  async function capture(opts: OracleCaptureOptions): Promise<OracleCaptureResult> {
    const t0 = performance.now()
    if (!loaded) throw new Error('no oracle pack loaded: call load(url) first')
    if (!/^[\w.-]{1,96}$/.test(opts.name)) throw new Error(`bad capture name "${opts.name}"`)
    const piece = host.heroes()[0]
    if (!piece) throw new Error('no hero car on the stage to compare')
    const ss = Math.max(1, Math.min(4, Math.round(opts.ss ?? 1)))
    const [cw, ch] = host.size()
    const W = cw * ss, H = ch * ss
    // The main frame's camera (main.ts prepareHero): its origin snapping, view-projection and the full LOD0 skin.
    const v = host.view()
    const origin: [number, number, number] = [Math.floor(v.eye[0] / 64) * 64, Math.floor(v.eye[1] / 64) * 64, Math.floor(v.eye[2] / 64) * 64]
    const local: View = { ...v, eye: [v.eye[0] - origin[0], v.eye[1] - origin[1], v.eye[2] - origin[2]] }
    const vp = viewProjection(local, cw / ch, NEAR, FAR)
    const parent = heroInstance(piece, origin)
    if (!parent) throw new Error('the staged piece has no hero skin')
    const instances: HeroInstance[] = [parent, ...heroSubMeshInstances(piece, origin, { eye: v.eye, cameraDistCells: 0 })]
      .map((instance) => ({ ...instance, opaqueGlass: true }))
    const renderer = await host.renderer()
    const tags = opts.heroMesh ? await heroTagMesh(opts.heroMesh) : null
    const worldMat = Float32Array.from(parent.worldMat)

    const textures: GPUTexture[] = [], buffers: GPUBuffer[] = []
    const tex = (label: string, format: GPUTextureFormat, usage: number) => {
      const t = device.createTexture({ label, size: [W, H], format, usage })
      textures.push(t)
      return t
    }
    const RT = GPUTextureUsage.RENDER_ATTACHMENT
    const rowBytes = (bpp: number) => Math.ceil(W * bpp / 256) * 256
    const readback = (encoder: GPUCommandEncoder, texture: GPUTexture, bpp: number) => {
      const buffer = device.createBuffer({ label: `${texture.label}-read`, size: rowBytes(bpp) * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      buffers.push(buffer)
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: rowBytes(bpp), rowsPerImage: H }, [W, H])
      return buffer
    }
    const resolveDepth = (encoder: GPUCommandEncoder, depth: GPUTexture, label: string) => {
      const out = tex(label, 'r32float', RT | GPUTextureUsage.COPY_SRC)
      const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view: out.createView(), clearValue: [1, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }] })
      pass.setPipeline(resolvePipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: resolvePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: depth.createView() }] }))
      pass.draw(3)
      pass.end()
      return readback(encoder, out, 4)
    }

    device.pushErrorScope('validation')
    let bakedReads: GPUBuffer[] = [], bakedDepthRead: GPUBuffer | null = null
    try {
      // The bake: three debug views, each its own frame on the hero renderer (not the main one: history stays put).
      for (const debug of ['role', 'material', 'normal'] as const satisfies readonly ShaderDebugView[]) {
        const colour = tex(`oracle-baked-${debug}`, COLOUR, RT | GPUTextureUsage.COPY_SRC)
        const depth = tex(`oracle-baked-depth-${debug}`, DEPTH, RT | GPUTextureUsage.TEXTURE_BINDING)
        const frame = renderer.prepare({
          vp, eye: local.eye, origin, sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1], ambient: [1, 1, 1, 1],
          tubeAnchor: [0, 0, 0], tubeLights: host.tubeLights(), knobs: host.knobs(),
        }, { width: W, height: H, format: COLOUR }, { ndcJitter: [0, 0], writeVelocity: false, cameraCut: true, main: false }, instances, debug)
        const encoder = device.createCommandEncoder({ label: `oracle-baked-${debug}` })
        const pass = encoder.beginRenderPass({ label: `oracle-baked-${debug}`,
          colorAttachments: [{ view: colour.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        pass.setViewport(0, 0, W, H, 0, 1)
        try { frame.recordOpaque(pass) } catch (error) { pass.end(); frame.discard(); throw error }
        pass.end()
        bakedReads.push(readback(encoder, colour, 8))
        if (debug === 'role') bakedDepthRead = resolveDepth(encoder, depth, 'oracle-baked-depth')
        device.queue.submit([encoder.finish()])
        frame.submitted()
      }

      // The source: albedo and normal (+ wheel flag) together, depth32float.
      const words = new Float32Array(32)
      words.set(vp, 0)
      words.set(worldMat, 16)
      device.queue.writeBuffer(loaded.uniform, 0, words)
      const albedo = tex('oracle-raw-albedo', COLOUR, RT | GPUTextureUsage.COPY_SRC)
      const normal = tex('oracle-raw-normal', COLOUR, RT | GPUTextureUsage.COPY_SRC)
      const rawDepth = tex('oracle-raw-depth', 'depth32float', RT | GPUTextureUsage.TEXTURE_BINDING)
      const encoder = device.createCommandEncoder({ label: 'oracle-raw' })
      const pass = encoder.beginRenderPass({ label: 'oracle-raw',
        colorAttachments: [albedo, normal].map((t) => ({ view: t.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear' as const, storeOp: 'store' as const })),
        depthStencilAttachment: { view: rawDepth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, W, H, 0, 1)
      pass.setPipeline(rawPipeline)
      pass.setBindGroup(0, loaded.bind)
      pass.setVertexBuffer(0, loaded.vertex)
      pass.setIndexBuffer(loaded.index, 'uint32')
      pass.drawIndexed(loaded.indexCount)
      pass.end()
      const rawAlbedoRead = readback(encoder, albedo, 8), rawNormalRead = readback(encoder, normal, 8)
      const rawDepthRead = resolveDepth(encoder, rawDepth, 'oracle-raw-depth-r32')
      let tagRead: GPUBuffer | null = null
      if (tags) {
        const tagTex = tex('oracle-tags', 'rgba8uint', RT | GPUTextureUsage.COPY_SRC)
        const tagDepth = tex('oracle-tags-depth', 'depth32float', RT)
        const tpass = encoder.beginRenderPass({ label: 'oracle-tags',
          colorAttachments: [{ view: tagTex.createView(), clearValue: [255, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: tagDepth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        tpass.setViewport(0, 0, W, H, 0, 1)
        tpass.setPipeline(tagPipeline)
        tpass.setBindGroup(0, device.createBindGroup({ layout: tagPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: loaded.uniform } }] }))
        tpass.setVertexBuffer(0, tags.vertex)
        tpass.setIndexBuffer(tags.index, 'uint16')
        tpass.drawIndexed(tags.count)
        tpass.end()
        tagRead = readback(encoder, tagTex, 4)
      }
      device.queue.submit([encoder.finish()])
      const error = await device.popErrorScope()
      if (error) throw new Error(`oracle capture: ${error.message}`)

      const all = [...bakedReads, bakedDepthRead!, rawAlbedoRead, rawNormalRead, rawDepthRead, ...(tagRead ? [tagRead] : [])]
      await Promise.all(all.map((b) => b.mapAsync(GPUMapMode.READ)))
      const N = W * H
      const halves = (b: GPUBuffer) => new Uint16Array(b.getMappedRange())
      const floats = (b: GPUBuffer) => new Float32Array(b.getMappedRange())
      const [role, material, bakedNormalH] = bakedReads.map(halves)
      const rawA = halves(rawAlbedoRead), rawN = halves(rawNormalRead)
      const bD = floats(bakedDepthRead!), rD = floats(rawDepthRead)
      const planes = {
        bakedLayer: new Uint8Array(N), bakedAlbedo: new Uint8Array(N * 3), bakedNormal: new Int8Array(N * 3), bakedDepth: new Float32Array(N),
        rawAlbedo: new Uint8Array(N * 3), rawNormal: new Int8Array(N * 3), rawWheel: new Uint8Array(N), rawDepth: new Float32Array(N),
        bakedTags: new Uint8Array(N * 4).fill(255),
      }
      if (tagRead) {
        const t = new Uint8Array(tagRead.getMappedRange()), row = rowBytes(4)
        for (let y = 0; y < H; y++) planes.bakedTags.set(t.subarray(y * row, y * row + W * 4), y * W * 4)
      }
      const rowH = rowBytes(8) / 2, rowF = rowBytes(4) / 4
      const roleCounts = new Array<number>(9).fill(0)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const p = y * W + x, h = y * rowH + x * 4, f = y * rowF + x
        let layer = 255
        if (HALF[role[h + 3]] > .5) {
          const r = HALF[role[h]], g = HALF[role[h + 1]], b = HALF[role[h + 2]]
          let best = Infinity
          for (let k = 0; k < ROLE_COLOURS.length; k++) {
            const c = ROLE_COLOURS[k], d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2
            if (d < best) { best = d; layer = k }
          }
          if (best > 4e-3) layer = 254
        }
        planes.bakedLayer[p] = layer
        roleCounts[layer === 255 ? 8 : Math.min(layer, 7)]++
        for (let c = 0; c < 3; c++) {
          planes.bakedAlbedo[p * 3 + c] = toSrgb8(HALF[material[h + c]])
          planes.bakedNormal[p * 3 + c] = toSnorm8(HALF[bakedNormalH[h + c]] * 2 - 1)
          planes.rawAlbedo[p * 3 + c] = toSrgb8(HALF[rawA[h + c]])
          planes.rawNormal[p * 3 + c] = toSnorm8(HALF[rawN[h + c]])
        }
        planes.rawWheel[p] = HALF[rawN[h + 3]] > .5 ? 1 : 0
        planes.bakedDepth[p] = bD[f]
        planes.rawDepth[p] = rD[f]
      }
      const header = {
        version: 1, width: W, height: H, ss, canvas: [cw, ch], vp: Array.from(vp), worldMat: Array.from(worldMat),
        origin, eye: [...local.eye], near: NEAR, far: FAR, cellScale: Math.hypot(worldMat[0], worldMat[1], worldMat[2]),
        roleCounts, at: new Date().toISOString(),
      }
      const body = writeContainer('ORCC', header, planes)
      const CHUNK = 8 << 20
      let kept = { path: '', bytes: 0 }
      for (let at = 0; at < body.byteLength; at += CHUNK) {
        const last = at + CHUNK >= body.byteLength
        const res = await fetch(`${opts.upload ?? '/workbench/oracle/capture'}?name=${encodeURIComponent(opts.name)}&offset=${at}${last ? '&last=1' : ''}`,
          { method: 'POST', body: body.subarray(at, Math.min(body.byteLength, at + CHUNK)) })
        if (!res.ok) throw new Error(`oracle capture upload failed at ${at} (${res.status}): ${await res.text()}`)
        kept = await res.json() as { path: string; bytes: number }
      }
      return { name: opts.name, path: kept.path, bytes: kept.bytes, width: W, height: H, ms: Math.round(performance.now() - t0) }
    } catch (error) {
      await device.popErrorScope().catch(() => null)
      throw error
    } finally {
      for (const b of buffers) { try { b.unmap() } catch { /* not mapped */ } b.destroy() }
      for (const t of textures) t.destroy()
    }
  }

  return { load, capture, unload }
}
