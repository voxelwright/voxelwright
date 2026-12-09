// The workbench source view for a generated car that is not in the registry (#961). Development only, behind
// `?husk=<name>` and the Studio workbench toggle; main.ts reaches it through stage-boot's joined import, so the player
// build never does. Not the #961 format: the first look at what the engine's light does with such a car.
//
// It draws an HSK1 pack (engine/sf/husk-pack.mjs: parts in the car's own frame, fine cells, x forward, y up, z right,
// y 0 the tyres' floor) with the source view's lit shader (oracle-glb.ts LIT_WGSL): `outside` with its colour, normal
// map and clear coat, `cabin` with its colour, rougher and uncoated (the vertex's kind), and the panes as dark glass,
// blended after everything opaque in the same overlay pass (premultiplied, no depth write, velocity untouched). The
// engine's own stock wheels stand at the manifest's centres, from a second `wheels()` instance stepped with one parked
// vehicle. The car stands at the staged asset's middle, facing the staged car's front, on the podium floor.
import { LIT_WGSL, LIT_WORDS, readContainer, writeLitViewProj, type SourceDisplayInput, type SourceDisplayPass } from './oracle-glb.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import type { Piece } from './pieces.ts'
import { wheels as createWheels, type WheelVehicle, type Wheels } from './wheels.ts'
import { DEPTH, FAR, NEAR } from '../probe/gpu.ts'

export const VERTEX_FLOATS = 9
const FINE = 0.25 // world cells per fine cell
const HUSK_VEHICLE_ID = -961

interface PartMeta {
  name: string
  kind: 'paint' | 'cabin' | 'glass'
  vertexCount: number
  indexCount: number
  triangles: number
  colour: string | null
  normal: string | null
  /** Its mask map (sf/husk-pack.mjs, #961): R glass, G head lamp, B tail lamp, A reflector stored inverted. */
  mask?: string | null
  frame: boolean
  tint: number[] | null
}
interface WheelMeta { name: string; axle: 'front' | 'rear'; centre: [number, number, number]; radius: number; width: number }
/** Each side's head and tail lamp centre (fine cells, left then right), from the mask map; null without one. */
export interface HuskLamps { head: ([number, number, number] | null)[] | null; tail: ([number, number, number] | null)[] | null }
/** One level of the pack (sf/husk-pack.mjs `HUSK_LEVELS`): its parts' counts; sections `<part>.L<n>.*` (level 0: `<part>.*`). A version 1 pack has none. */
export interface HuskLevelMeta { level: number; triangles: number; parts: { name: string; kind: PartMeta['kind']; vertexCount: number; indexCount: number; triangles: number; frame: boolean }[] }
export interface HuskHeader { parts: PartMeta[]; wheels: WheelMeta[]; lengthMm: number; lamps?: HuskLamps; levels?: HuskLevelMeta[] }
/** From this level the cabin is gone, the flat normal map is bound and panes draw as opaque dark parts. */
export const HUSK_FLAT_FROM = 2

/**
 * The world's light on the mesh car (#948), group 1: the march's globals and sun maps for the world's shadow on each
 * pixel, and the local lights (street lamps, shop fronts, other cars' lamps) the road and the voxel pieces take. The
 * rules are the engine's own (march.ts \`sunlit\`, lights.ts \`evalLocalLights\`), read with the same arguments
 * pieces.ts gives them. Both take the point in the march's frame, cells from its anchor (\`Math.floor(eye / 64) * 64\`,
 * march.ts): the frame \`in.world\` is already in, because the pass measures from the same anchor. Never the absolute
 * point: off the sun maps \`sunlit\` says -1 (read as lit) and off the light grid no lamp reaches it (#948).
 */
export const HUSK_WORLD_WGSL = /* wgsl */ `
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
${SUNLIT}
${LIGHT}
${localLightsEval()}
// In the world's shadow where the sun's maps say so; where they cannot say, in the sun (as pieces.ts reads them).
fn litSunSeen(p: vec3f, n: vec3f) -> f32 {
  let sunny = sunlit(p, n, 0u);
  return select(1.0, sunny, sunny >= 0.0);
}
// The light from all about the point besides the sun, as every voxel surface takes it (march.ts \`ambientLight\`): the
// sky by how far the face looks up, the street's bounce, the shaded face's room light and the night's fill. Not the
// overlay's flat \`u.ambient\` (the sky's fill alone): a door took a fifth of the voxel car's light at night (#948).
fn litAmbient(n: vec3f, v: vec3f, direct: f32, l: vec3f, fallback: vec3f) -> vec3f {
  return ambientLight(n, max(dot(n, v), 0.001), l, direct).irrad;
}
fn litLocal(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32, coat: f32) -> vec3f {
  if (localLights.info.x == 0u) { return vec3f(0.0); }
  return evalLocalLights(p, n, rd, albedo, rough, coat, 0.0);
}
// The part's mask map (#961, sf/husk-pack.mjs), alpha stored inverted; a part without one binds a texel of nothing.
@group(0) @binding(6) var maskTex: texture_2d<f32>;
fn litMask(uv: vec2f) -> vec4f {
  let m = textureSample(maskTex, albedoSampler, uv);
  return vec4f(m.rgb, 1.0 - m.a);
}
`

/** What group 1 binds: the march's globals uniform, its sun maps (\`march.sun.all\`) and the local lights' uniform. */
export interface HuskWorld { globals: GPUBuffer; sunMap: GPUTextureView; localLights: GPUBuffer }

export const GLASS_WGSL = /* wgsl */ `
// Glass (#961): a dark tint (the pane's 1x1 colour texture, alpha its cover) over Fresnel reflections of the same
// studio the paint's coat reflects. Premultiplied: what shows through is the cabin, at (1 - alpha).
@fragment fn fs_glass(in: LitV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  if (in.world.y < u.clipState.x) { discard; }
  let n = normalize(in.worldNormal) * select(-1.0, 1.0, front);
  let v = normalize(u.eye.xyz - in.world);
  let nv = max(dot(n, v), 0.001);
  let fres = schlickF(nv, vec3f(0.04)).r;
  let r = reflect(-v, n);
  let gloss = 0.05;
  let studio = 1.0 - min(tubeLights.header.w, 1.0) * 0.90;
  let l = u.sun.xyz;
  let nl = max(dot(n, l), 0.0) * litSunSeen(in.world, n);
  let amb = litAmbient(n, v, nl, l, u.ambient.rgb) * knobs.lighting0.z * studio;
  let solar = u.sunColour.rgb * u.sun.w * knobs.lighting0.y * PI * studio;
  var sky = amb * knobs.lamps0.w * studio;
  if (tubeLights.header.w > 1.2) {
    sky = evalZebraDome(r, gloss * gloss) * knobs.lamps0.w;
  } else if (tubeLights.header.y > 0.15) {
    sky += evalStudioSoftboxes(in.world, r, gloss) * knobs.lamps0.w * knobs.lighting0.w;
  } else if (studio > 0.11) {
    let ground = 0.058 * (amb + solar * max(u.sun.y, 0.0) / PI);
    sky = mix(ground, amb * 1.4, smoothstep(0.0, 0.4, r.y)) * knobs.lamps0.w * studio;
  }
  let h0 = v + l;
  let h = h0 * inverseSqrt(max(dot(h0, h0), 1e-12));
  let sunSpec = schlickF(max(dot(v, h), 0.0), vec3f(0.04)) * ggxSpec(gloss, nv, nl, clamp(dot(n, h), 0.0, 1.0)) * nl * solar;
  let tubes = evalTubeGlass(in.world, n, -v, fres) * knobs.lighting0.w;
  let exposure = u.ambient.w * knobs.lighting0.x;
  let tint = textureSample(albedoTex, albedoSampler, vec2f(0.5));
  let a = clamp(tint.a + (1.0 - tint.a) * fres, 0.0, 1.0);
  let body = (tint.rgb * (amb + solar * nl / PI) + litLocal(in.world, n, -v, tint.rgb, gloss, 1.0)) * exposure;
  let refl = (sky * fres + tubes + sunSpec) * knobs.paint1.y * exposure;
  return vec4f(body * a + refl, a);
}`

/**
 * A level's parts in draw order (opaque, then glass) packed into one vertex, frame and index range: what the GPU loads.
 * The header's `parts` give each part's textures; the level's own list gives its counts. From `HUSK_FLAT_FROM` the
 * panes that are left draw as opaque parts (nothing sits behind them once the cabin is gone) and no normal map is read.
 */
export function huskDrawPlan(header: HuskHeader, level = 0) {
  const meta = new Map(header.parts.map((p) => [p.name, p]))
  const src = header.levels?.find((l) => l.level === level)?.parts ?? header.parts
  if (header.levels && !header.levels.some((l) => l.level === level)) throw new Error(`husk pack has no level ${level}`)
  const flat = level >= HUSK_FLAT_FROM
  const order = src.map((p) => ({ ...meta.get(p.name)!, ...p })).sort((a, b) => Number(a.kind === 'glass') - Number(b.kind === 'glass'))
  let vertices = 0, indices = 0
  const stem = (name: string) => level === 0 ? name : `${name}.L${level}`
  const ranges = order.map((p) => {
    const r = { part: p, stem: stem(p.name), baseVertex: vertices, firstIndex: indices }
    vertices += p.vertexCount; indices += p.indexCount
    return r
  })
  // One draw per texture set: the opaque parts each have their own; panes sharing a tint are one draw.
  const draws: { key: string; glass: boolean; opaque: boolean; firstIndex: number; indexCount: number; parts: string[]; colour: string | null; normal: string | null; mask: string | null; tint: number[] | null }[] = []
  for (const r of ranges) {
    const glass = r.part.kind === 'glass'
    const key = glass ? `glass:${JSON.stringify(r.part.tint)}` : `part:${r.part.name}`
    const last = draws[draws.length - 1]
    if (last && last.key === key && last.firstIndex + last.indexCount === r.firstIndex) {
      last.indexCount += r.part.indexCount; last.parts.push(r.part.name)
    } else {
      draws.push({ key, glass: glass && !flat, opaque: glass && flat, firstIndex: r.firstIndex, indexCount: r.part.indexCount, parts: [r.part.name], colour: r.part.colour, normal: flat ? null : r.part.normal, mask: r.part.mask ?? null, tint: r.part.tint })
    }
  }
  return { level, order, ranges, draws, vertices, indices }
}

/** The parked vehicle the wheels instance steps: the pack's wheels, in world cells, in a 0..size box as wheels.ts expects. */
export function huskWheelVehicle(header: HuskHeader, pos: readonly [number, number, number], rot: readonly [number, number, number, number]): WheelVehicle {
  const L = 80, W = 40
  const ws = header.wheels.map((w) => ({ x: w.centre[0] * FINE, y: w.centre[1] * FINE, z: w.centre[2] * FINE, r: w.radius * FINE, width: w.width * FINE, front: w.axle === 'front' }))
  return {
    id: HUSK_VEHICLE_ID, pos, rot, size: [L, 20, W], low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: [L / 2, 0, W / 2],
    front: 0, steerLimit: 0.55, topSpeed: 0, hasFine: true, fwdSpeed: 0,
    feet: ws.map((w) => ({ at: [w.x + L / 2, w.y, w.z + W / 2] as [number, number, number], reach: 6, steers: w.front, drives: !w.front })),
    profile: { feet: ws.map((w) => ({ centerLat: w.z + W / 2, restHubY: w.y, minY: 0, maxBump: 0.85, radius: w.r, width: w.width })) },
  }
}

/** The world forward of a staged piece: its lamp state's front axis when it has one (1 +x, 2 -x, 3 +z, 4 -z), else +x. */
function pieceForward(piece: Piece): [number, number, number] {
  const axis = piece.lamps?.[3] ?? 1
  const local = axis === 2 ? [-1, 0, 0] : axis === 3 ? [0, 0, 1] : axis === 4 ? [0, 0, -1] : [1, 0, 0]
  const [x, y, z, w] = piece.rot
  const tx = 2 * (y * local[2] - z * local[1]), ty = 2 * (z * local[0] - x * local[2]), tz = 2 * (x * local[1] - y * local[0])
  return [local[0] + w * tx + (y * tz - z * ty), local[1] + w * ty + (z * tx - x * tz), local[2] + w * tz + (x * ty - y * tx)]
}

export interface HuskView extends SourceDisplayPass {
  load(url: string): Promise<{ bytes: number; parts: number; triangles: number; uploadMs: number; header: HuskHeader }>
  setDisplay(on: boolean): void
  /** The car's lamp state, as a street car's piece says it (pieces.ts `lamps`): head lamps 0..2, brake 0..1.5. Both 0 (the default) leaves the lamps dark. */
  setLamps(head: number, brake: number): void
  /** Where the car's middle stands (world cells, x and z): the staged asset's origin. Left unset, the piece's own. */
  setAnchor(xz: readonly [number, number] | null): void
  stats(): { draws: number; pipelines: number }
  unload(): void
}

/** A drawn pack's GPU side: its buffers, textures and one draw per texture set, with a bind group per slot. */
export interface HuskTextureSet { colour: GPUTextureView; normal: GPUTextureView; mask: GPUTextureView }
/** `set` is shared by every level that draws the part the same way, so a bind group is made once for it. */
export interface HuskDraw { glass: boolean; firstIndex: number; indexCount: number; colour: GPUTextureView; normal: GPUTextureView; mask: GPUTextureView; set: HuskTextureSet; groups: [GPUBindGroup | null, GPUBindGroup | null] }
export interface HuskLevelGpu { level: number; triangles: number; draws: HuskDraw[] }
/** `draws` are level 0's (the workbench view draws only it); `levels` hold every level's. */
export interface HuskLoaded { vertex: GPUBuffer; frame: GPUBuffer; index: GPUBuffer; textures: GPUTexture[]; draws: HuskDraw[]; levels: HuskLevelGpu[]; header: HuskHeader }

/** What a pack's views share: the lit shader, its layout, its pipelines by target, and the pack loader. */
export function createHuskGpu(device: GPUDevice) {
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16, addressModeU: 'repeat', addressModeV: 'repeat' })
  const bindLayout = device.createBindGroupLayout({
    label: 'husk-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  })
  const worldLayout = device.createBindGroupLayout({
    label: 'husk-world-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'husk-layout', bindGroupLayouts: [bindLayout, worldLayout] })
  const module = device.createShaderModule({ label: 'husk-lit', code: LIT_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL })
  // Group 1, made again only when the march hands over another sun map or buffer (a resize, a preset).
  let world: { key: HuskWorld; group: GPUBindGroup } | null = null
  const worldGroup = (w: HuskWorld) => {
    if (world?.key.globals !== w.globals || world.key.sunMap !== w.sunMap || world.key.localLights !== w.localLights) {
      world = { key: { ...w }, group: device.createBindGroup({ label: 'husk-world-bg', layout: worldLayout, entries: [
        { binding: 0, resource: { buffer: w.globals } }, { binding: 1, resource: w.sunMap }, { binding: 2, resource: { buffer: w.localLights } },
      ] }) }
    }
    return world.group
  }
  const vertex: GPUVertexState = {
    module, entryPoint: 'vs_nm',
    buffers: [
      { arrayStride: VERTEX_FLOATS * 4, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' }, { shaderLocation: 3, offset: 32, format: 'float32' },
      ] },
      { arrayStride: 36, attributes: [
        { shaderLocation: 4, offset: 0, format: 'float32x3' }, { shaderLocation: 5, offset: 12, format: 'float32x3' },
        { shaderLocation: 6, offset: 24, format: 'float32x3' },
      ] },
    ],
  }
  const primitive: GPUPrimitiveState = { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' }
  const pipelines = new Map<string, GPURenderPipeline>()
  const pipelineFor = (kind: 'lit' | 'glass' | 'aux', fmt: GPUTextureFormat, vel: boolean) => {
    const key = `${kind}:${fmt}:${vel ? 1 : 0}`
    let p = pipelines.get(key)
    if (p) return p
    const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
    const targets: GPUColorTargetState[] = kind === 'aux' ? [{ format: VIS_NORMAL_FORMAT }]
      : kind === 'glass' ? [{ format: fmt, blend }, ...(vel ? [{ format: VELOCITY_FORMAT, writeMask: 0 }] : [])]
        : [{ format: fmt }, ...(vel ? [{ format: VELOCITY_FORMAT }] : [])]
    p = device.createRenderPipeline({
      label: `husk-${key}`, layout, vertex, primitive,
      fragment: { module, entryPoint: kind === 'aux' ? 'fs_aux' : kind === 'glass' ? 'fs_glass' : vel ? 'fs_lit_vel' : 'fs_lit', targets },
      depthStencil: { format: DEPTH, depthWriteEnabled: kind === 'lit', depthCompare: kind === 'aux' ? 'less-equal' : 'less' },
    })
    pipelines.set(key, p)
    return p
  }

  const flat = device.createTexture({ label: 'husk-flat-normal', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: flat }, new Uint8Array([128, 128, 255, 255]), { bytesPerRow: 4 }, [1, 1])
  const flatView = flat.createView()
  // No mask: nothing is glass or lamp (alpha is stored inverted, so 255 is no reflector).
  const noMask = device.createTexture({ label: 'husk-no-mask', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: noMask }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1])
  const noMaskView = noMask.createView()
  const mipped = async (bytes: Uint8Array, label: string, fmt: GPUTextureFormat) => {
    const full = await createImageBitmap(new Blob([bytes.slice()], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
    const mips = Math.floor(Math.log2(Math.max(full.width, full.height))) + 1
    const tex = device.createTexture({ label, size: [full.width, full.height], format: fmt, mipLevelCount: mips, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
    for (let level = 0; level < mips; level++) {
      const w = Math.max(1, full.width >> level), h = Math.max(1, full.height >> level)
      const bitmap = level === 0 ? full : await createImageBitmap(full, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex, mipLevel: level }, [w, h])
      if (level > 0) bitmap.close()
    }
    full.close()
    return tex
  }
  const solid = (rgba: readonly number[], label: string) => {
    const tex = device.createTexture({ label, size: [1, 1], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    // The glTF factor is linear: encode it to sRGB bytes so the texture decodes it back.
    const enc = (c: number) => Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
    device.queue.writeTexture({ texture: tex }, new Uint8Array([enc(rgba[0]), enc(rgba[1]), enc(rgba[2]), Math.round(255 * (rgba[3] ?? 1))]), { bytesPerRow: 4 }, [1, 1])
    return tex
  }

  async function load(url: string) {
    const t0 = performance.now()
    const res = await fetch(url)
    if (!res.ok) throw new Error(`husk pack fetch failed (${res.status}): ${url}`)
    const buf = await res.arrayBuffer()
    const { header: raw, section } = readContainer(buf, 'HSK1')
    const header = raw as unknown as HuskHeader
    const levelNos = header.levels ? header.levels.map((l) => l.level) : [0]
    const plans = levelNos.map((n) => huskDrawPlan(header, n))
    const totalVertices = plans.reduce((a, pl) => a + pl.vertices, 0), totalIndices = plans.reduce((a, pl) => a + pl.indices, 0)
    const vertexData = new Float32Array(totalVertices * VERTEX_FLOATS)
    const frameData = new Float32Array(totalVertices * 9)
    const indexData = new Uint32Array(totalIndices)
    let vBase = 0, iBase = 0
    const placed = plans.map((plan) => {
      for (const r of plan.ranges) {
        const v = section(`${r.stem}.vertex`), ix = section(`${r.stem}.index`)
        if (v.byteLength !== r.part.vertexCount * VERTEX_FLOATS * 4 || ix.byteLength !== r.part.indexCount * 4) throw new Error(`husk pack: ${r.stem} does not match its header`)
        const gv = vBase + r.baseVertex, gi = iBase + r.firstIndex
        vertexData.set(new Float32Array(v.slice().buffer), gv * VERTEX_FLOATS)
        const src = new Uint32Array(ix.slice().buffer)
        for (let i = 0; i < src.length; i++) indexData[gi + i] = src[i] + gv
        // Parts without a normal map keep zero frames: the shader then falls back to the vertex normal.
        if (r.part.frame) frameData.set(new Float32Array(section(`${r.stem}.frame`).slice().buffer), gv * 9)
      }
      const at = iBase
      vBase += plan.vertices; iBase += plan.indices
      return at
    })
    device.pushErrorScope('validation')
    const make = (label: string, data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>, usage: number) => {
      const b = device.createBuffer({ label, size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(b, 0, data)
      return b
    }
    const vertex = make('husk-vertex', vertexData, GPUBufferUsage.VERTEX)
    const frame = make('husk-frame', frameData, GPUBufferUsage.VERTEX)
    const index = make('husk-index', indexData, GPUBufferUsage.INDEX)
    const textures: GPUTexture[] = []
    // A texture set is made once per part and shared by every level that draws it the same way.
    const sets = new Map<string, HuskTextureSet>()
    const levels: HuskLevelGpu[] = []
    for (let li = 0; li < plans.length; li++) {
      const plan = plans[li], draws: HuskDraw[] = []
      for (const d of plan.draws) {
        const setKey = `${d.key}|${d.normal ? 'n' : 'f'}`
        let set = sets.get(setKey)
        if (!set) {
          const colourTex = d.glass || d.opaque ? solid(d.tint ?? [0.02, 0.025, 0.03, 0.75], `husk-tint-${d.parts[0]}`) : await mipped(section(d.colour!), `husk-colour-${d.parts[0]}`, 'rgba8unorm-srgb')
          textures.push(colourTex)
          let normal = flatView
          if (d.normal) { const t = await mipped(section(d.normal), `husk-normal-${d.parts[0]}`, 'rgba8unorm'); textures.push(t); normal = t.createView() }
          let mask = noMaskView
          if (d.mask) { const t = await mipped(section(d.mask), `husk-mask-${d.parts[0]}`, 'rgba8unorm'); textures.push(t); mask = t.createView() }
          set = { colour: colourTex.createView(), normal, mask }
          sets.set(setKey, set)
        }
        draws.push({ glass: d.glass, firstIndex: placed[li] + d.firstIndex, indexCount: d.indexCount, colour: set.colour, normal: set.normal, mask: set.mask, set, groups: [null, null] })
      }
      levels.push({ level: plan.level, triangles: plan.indices / 3, draws })
    }
    await device.queue.onSubmittedWorkDone()
    const error = await device.popErrorScope()
    if (error) throw new Error(`husk load: ${error.message}`)
    const loaded: HuskLoaded = { vertex, frame, index, textures, draws: levels[0].draws, levels, header }
    return { loaded, bytes: buf.byteLength, parts: header.parts.length, triangles: plans[0].indices / 3, levelTriangles: levels.map((l) => l.triangles), uploadMs: Math.round(performance.now() - t0), header }
  }

  const destroy = (l: HuskLoaded) => { l.vertex.destroy(); l.frame.destroy(); l.index.destroy(); for (const t of l.textures) t.destroy() }
  return { sampler, bindLayout, worldGroup, pipelineFor, pipelines, load, destroy }
}

export function createHuskView(device: GPUDevice, world: () => HuskWorld, tubeLights: GPUBuffer): HuskView {
  const gpu = createHuskGpu(device)
  const { sampler, bindLayout, pipelineFor, pipelines } = gpu
  let loaded: HuskLoaded | null = null
  let displayOn = false
  let wheels: Wheels | null = null
  let wheelsPending: Promise<Wheels> | null = null
  let wheelsReady = false
  let lastStep = 0
  let lampHead = 0, lampBrake = 0
  let anchor: readonly [number, number] | null = null
  const slots = [0, 1].map((i) => ({ uniform: device.createBuffer({ label: `husk-u-${i}`, size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), tube: null as GPUBuffer | null, knobs: null as GPUBuffer | null }))
  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), model = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0]
  let active: { slot: number; lit: GPURenderPipeline; glass: GPURenderPipeline; wheels: boolean } | null = null
  const hubs: { x: number; y: number; z: number; r: number }[] = []

  async function load(url: string) {
    const { loaded: next, ...rest } = await gpu.load(url)
    unload()
    loaded = next
    return rest
  }

  function unload() {
    active = null
    if (!loaded) return
    gpu.destroy(loaded)
    loaded = null
    wheels?.clear()
  }

  // Made on the first main frame shown, for that frame's scene format, so a page that never shows the car never pays.
  function ensureWheels(format: GPUTextureFormat) {
    if (wheels || wheelsPending) return
    wheelsPending = createWheels(device, format, world().localLights, tubeLights, { world })
    void wheelsPending.then((w) => { wheels = w; wheelsReady = true }).catch((e: unknown) => console.warn(`husk wheels: ${e instanceof Error ? e.message : String(e)}`))
  }

  function prepare(input: SourceDisplayInput): boolean {
    if (!displayOn || !loaded) return false
    if (input.main) ensureWheels(input.format)
    const si = input.reflected ? 1 : 0
    const slot = slots[si]
    if (slot.tube !== input.tubeLights || slot.knobs !== input.knobs) {
      for (const d of loaded.draws) d.groups[si] = null
      slot.tube = input.tubeLights; slot.knobs = input.knobs
    }
    for (const d of loaded.draws) {
      d.groups[si] ??= device.createBindGroup({ layout: bindLayout, entries: [
        { binding: 0, resource: { buffer: slot.uniform } }, { binding: 1, resource: d.colour }, { binding: 2, resource: sampler },
        { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: d.normal },
        { binding: 6, resource: d.mask },
      ] })
    }
    const v = input.view
    const ox = Math.floor(v.eye[0] / 64) * 64, oy = Math.floor(v.eye[1] / 64) * 64, oz = Math.floor(v.eye[2] / 64) * 64
    eye[0] = v.eye[0] - ox; eye[1] = v.eye[1] - oy; eye[2] = v.eye[2] - oz
    const aspect = input.width / input.height
    writeLitViewProj(vp, eye, v, aspect, NEAR, FAR)
    // Its own pose (it has no bake): where the staged piece stands, turned to the piece's front, on the podium floor.
    // (With no staged piece, facing +x where the anchor and the stage's floor say.)
    const f = input.piece ? pieceForward(input.piece) : [1, 0, 0]
    const yaw = Math.atan2(-f[2], f[0]), c = Math.cos(yaw), s = Math.sin(yaw)
    const px = anchor?.[0] ?? input.piece?.pos[0] ?? 0, pz = anchor?.[1] ?? input.piece?.pos[2] ?? 0, floor = input.floorY ?? input.piece?.pos[1] ?? 0
    model.set([c * FINE, 0, -s * FINE, 0, 0, FINE, 0, 0, s * FINE, 0, c * FINE, 0, px - ox, floor - oy, pz - oz, 1])
    const usePrev = input.main && !input.cameraCut && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      prevEye[0] = pv.eye[0] - ox; prevEye[1] = pv.eye[1] - oy; prevEye[2] = pv.eye[2] - oz
      writeLitViewProj(prevVp, prevEye, pv, input.prevAspect ?? aspect, NEAR, FAR)
    } else prevVp.set(vp)
    words.set(vp, 0); words.set(model, 16); words.set(prevVp, 32); words.set(model, 48)
    words[64] = input.ndcJitter[0]; words[65] = input.ndcJitter[1]; words[66] = input.width; words[67] = input.height
    words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = usePrev ? 1 : 0
    words.set(input.sun, 72); words.set(input.sunColour, 76); words.set(input.ambient, 80)
    words[84] = input.clipBelowY; words[85] = 0.35; words[86] = 1.0; words[87] = 0.04
    words[88] = 1; words[89] = 1; words[90] = lampHead; words[91] = lampBrake
    device.queue.writeBuffer(slot.uniform, 0, words)

    let drawWheels = false
    if (wheels && wheelsReady && input.target) {
      const rot: [number, number, number, number] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]
      const pos: [number, number, number] = [px, floor, pz]
      if (input.main) {
        const vehicle = huskWheelVehicle(loaded.header, pos, rot)
        hubs.length = 0
        for (let i = 0; i < vehicle.feet.length; i++) {
          const ft = vehicle.feet[i], pf = vehicle.profile!.feet[i]
          const lx = ft.at[0] - vehicle.bornCom[0], lz = pf.centerLat - vehicle.bornCom[2]
          hubs.push({ x: px + c * lx + s * lz, y: floor + pf.restHubY, z: pz - s * lx + c * lz, r: pf.radius })
        }
        // A floor under each tyre that leaves its hub where the manifest puts it (wheels.ts settles hubs onto it).
        const groundUnder = (x: number, _y: number, z: number) => {
          let best = hubs[0], bd = Infinity
          for (const h of hubs) { const d = (h.x - x) ** 2 + (h.z - z) ** 2; if (d < bd) { bd = d; best = h } }
          return best ? best.y - best.r - 0.04 : floor
        }
        const now = performance.now()
        wheels.step(lastStep ? Math.min(0.1, (now - lastStep) / 1000) : 1 / 60, [vehicle], groundUnder)
        lastStep = now
        wheels.light(input.sun, 1, 1)
      }
      drawWheels = wheels.prepare(input.target, v, input.temporal, input.main)
    }
    active = { slot: si, lit: pipelineFor('lit', input.format, input.writeVelocity), glass: pipelineFor('glass', input.format, input.writeVelocity), wheels: drawWheels }
    return true
  }

  function drawRange(pass: GPURenderPassEncoder, glass: boolean, slot: number) {
    if (!loaded) return
    pass.setBindGroup(1, gpu.worldGroup(world()))
    pass.setVertexBuffer(0, loaded.vertex)
    pass.setVertexBuffer(1, loaded.frame)
    pass.setIndexBuffer(loaded.index, 'uint32')
    for (const d of loaded.draws) {
      if (d.glass !== glass || !d.groups[slot]) continue
      pass.setBindGroup(0, d.groups[slot]!)
      pass.drawIndexed(d.indexCount, 1, d.firstIndex)
    }
  }

  return {
    get active() { return displayOn && loaded !== null },
    // The staged hero's own wheels stand at its arches, not this car's: hide them and draw this car's.
    get bodyOnly() { return false },
    load,
    get standalone() { return displayOn },
    setDisplay(on: boolean) { displayOn = on; if (!on) active = null },
    setLamps(head: number, brake: number) { lampHead = Math.max(0, head); lampBrake = Math.max(0, brake) },
    setAnchor(xz) { anchor = xz },
    stats() {
      const draws = loaded?.draws.length ?? 0
      return { draws, pipelines: pipelines.size }
    },
    prepare,
    record(pass) {
      if (!active) return
      if (active.wheels && wheels) wheels.record(pass)
      pass.setPipeline(active.lit)
      drawRange(pass, false, active.slot)
    },
    recordGlass(pass) {
      if (!active || !loaded?.draws.some((d) => d.glass)) return
      pass.setPipeline(active.glass)
      drawRange(pass, true, active.slot)
    },
    recordAux(pass) {
      if (!loaded || !loaded.draws[0]?.groups[0]) return
      pass.setPipeline(pipelineFor('aux', VIS_NORMAL_FORMAT, false))
      drawRange(pass, false, 0)
    },
    unload,
  }
}
