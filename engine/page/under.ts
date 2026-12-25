// The shade under a living thing (#245). A body is drawn as pieces (pieces.ts) and casts nothing into the sun's
// maps, so a car stood on the road as if pasted on it. This is the cheap honest part of its shadow: the ground under
// its footprint darkened, softly at the edges, as the sky's light is kept from under a thing whatever the sun does,
// fading as it rises off the ground and at night. One quad a thing, laid on the ground at its corners, tested
// against the depth of what is marched, darkening what is drawn there. Its shadow cast across the street by a low sun
// is not this: that is the body's cells in the sun's maps, or the moving things' own (dynamic-shadows.ts).
import { DEPTH, shader, type Target } from '../probe/gpu.ts'
import { GLOBALS, GLOBALS_BYTES, SHADOWS, sunlitText, VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL } from './shader-probe.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/** How far past its outline a thing keeps the sky off the ground (cells): a car's side, 1.4 m high, hides a fifth of it 1 m off. */
const REACH = 16
/** How much nearer than it lies the shade is tested against the ground: 4 % is 3 cells at the chase eye's 7 m. */
const NEARER = 1.04

// Written when the pass is first warmed: the sun maps' size is chosen after boot (sun.ts), as for the wheels.
const code = () => /* wgsl */ `
${GLOBALS}
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, standsIn: f32, ndcJitter: vec2f, pad1: vec2f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<uniform> g: Globals;
@group(0) @binding(2) var sunMap: texture_2d_array<f32>;
${sunlitText(false)}
struct Out { @builtin(position) pos: vec4f, @location(0) local: vec2f, @location(1) @interpolate(flat) dark: f32, @location(2) @interpolate(flat) body: vec3f, @location(3) at: vec3f }
const NEAR = 1.0;
const FAR = 100000.0;
// A corner: where it is from the eye (the world's cells), where it is from the thing's middle in the thing's own turn
// (cells), how dark the middle is, and half the thing's width along its own x and z and its height (cells).
@vertex fn vs(@location(0) at: vec3f, @location(1) local: vec2f, @location(2) dark: f32, @location(3) body: vec3f) -> Out {
  let d = dot(at, u.forward);
  // Tested a little nearer than it lies: a road swells between the corners, and where it met the quad the shade broke into specks.
  let clip = vec4f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf, NEAR * ${NEARER}, d);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.local = local;
  out.dark = dark;
  out.body = body;
  out.at = at;
  return out;
}
// How much of the sky's light the ground loses beside and under a body that stands on it. Beside: what an endless wall as
// high hides of the sky, half of it at the wall's foot. Under: from that to nearly all within half a metre of its edge.
fn skyHidden(local: vec2f, body: vec3f) -> f32 {
  let round = min(3.0, min(body.x, body.y) * 0.5);
  let q = abs(local) - (body.xy - vec2f(round));
  let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - round;
  let out = max(d, 0.0);
  let beside = 0.5 * (1.0 - out / sqrt(out * out + body.z * body.z)) * (1.0 - smoothstep(${(REACH * 0.4).toFixed(1)}, ${REACH.toFixed(1)}, out));
  return mix(beside, 0.94, smoothstep(0.0, 5.0, -d));
}
// How much of the sun a place on the ground sees, over a patch four cells wide. One look at the sun's map goes from sun to shade
// within a cell, and the road's own sun (sunlitSoft) over as many as ten: where a house's shade crossed the road beside a car, this
// shade began at a stair of cells that the road itself did not have (#2612). The looks keep the height of the place, and lie on a
// turned square, so an edge along either axis meets them one cell after another.
const SUN_LOOKS = array<vec2f, 4>(vec2f(-0.5, -1.5), vec2f(1.5, -0.5), vec2f(0.5, 1.5), vec2f(-1.5, 0.5));
fn sunOnGround(p: vec3f) -> f32 {
  var lit = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let o = SUN_LOOKS[k];
    lit += max(sunlit(vec3f(p.x + o.x, p.y, p.z + o.y), vec3f(0.0, 1.0, 0.0), 0u), 0.0);
  }
  return lit * 0.25;
}
// The share of the light on open ground here that is the sky's. Only that share is kept off beside a body: where the sun
// stands on the street the body's own shadow is drawn by the sun's pass (dynamic-shadows.ts).
fn skyShare(at: vec3f) -> f32 {
  if ((g.flags & ${SHADOWS}u) == 0u || g.sunMaps == 0u || g.sun.y <= 0.0) { return 1.0; }
  let lum = vec3f(0.2126, 0.7152, 0.0722);
  // Asked above the quad by more than the road may swell past it (NEARER, so more with distance): a point that lay in the road
  // was shaded by the road itself, in specks round every car beyond a few metres.
  let sun = sunOnGround(at + g.eye + vec3f(0.0, 2.0 + ${(NEARER - 1).toFixed(2)} * length(at), 0.0)) * 3.6 * g.sun.y * dot(g.lightSun.rgb, lum);
  let sky = 0.5 * dot(g.lightFill.rgb, lum);
  return sky / max(sky + sun, 1e-4);
}
fn evalFs(in: Out) -> vec4f {
  // Negative in.dark encodes a blast/fire ground scorch stain: radial soot ring with organic charred edge (#584).
  if (in.dark < 0.0) {
    let scorch = -in.dark;
    let uv = in.local / in.body.xy;
    let r = length(uv);
    let ang = atan2(uv.y, uv.x);
    let edge = 0.09 * sin(ang * 5.0 + 0.7) + 0.06 * cos(ang * 9.0 - 1.3) + 0.04 * sin(ang * 13.0 + 2.1);
    let a = scorch * (1.0 - smoothstep(0.28, 0.96, r + edge));
    let linA = 1.0 - pow(1.0 - clamp(a, 0.0, 0.94), 2.0);
    return vec4f(0.0, 0.0, 0.0, linA);
  }
  let hidden = skyHidden(in.local, in.body);
  // (Where it stands in for the sun's shadow of the thing, on the presets that draw none, it keeps the sun off too.)
  // The sun is asked for only where the answer shows.
  let whole = max(u.standsIn, smoothstep(0.5, 0.9, hidden));
  var share = 1.0;
  if (hidden > 0.0 && whole < 1.0) { share = mix(skyShare(in.at), 1.0, whole); }
  return vec4f(0.0, 0.0, 0.0, clamp(hidden * in.dark * share, 0.0, 0.95));
}
struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}
@fragment fn fs_vel(in: Out) -> VelOut {
  return VelOut(evalFs(in), vec2f(0.0));
}
`

/** What lies under a thing: its middle (the world's cells), its turn about y, half its width along its own x and z, how high it is and how high its underside is over the ground there (cells). Optional `scorch` draws a radial blast/soot stain (#584). */
export interface Shade { at: readonly [number, number, number]; yaw: number; half: readonly [number, number]; high: number; lift: number; scorch?: number }

export interface Under {
  /** Prepares vertex and uniform buffers before a render pass begins; returns true when at least one shadow quad will draw. */
  prepare(to: Target, view: View, shades: readonly Shade[], ground: (x: number, y: number, z: number) => number, light: number, sun: readonly [number, number, number], temporal?: OverlayTemporal, contactScale?: number, scorchScale?: number, sunDrawn?: boolean): boolean
  /** Records the prepared shadow quads into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Workbench-only lazy probe pass: multiplies `probeOut[slot].envContact.w` by `(1 - linA)` at probed pixels matching `depthView`. */
  probe(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** Darkens the ground under each thing; `ground(x, y, z)` is the height of what is under a place (cells), looked for down from `y`; `light` how much of the sky's light there is to keep out (0 to 1). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, shades: readonly Shade[], ground: (x: number, y: number, z: number) => number, light: number, sun: readonly [number, number, number], sharedPass?: GPURenderPassEncoder): void
  warm?(): Promise<void>
  destroy?(): void
}

const MOST = 96, FLOATS = 9

/** What the shade reads of the world: whether the sun stands on the ground beside a thing (march's globals and sun maps). */
export interface UnderWorld { globals: GPUBuffer; sunMap: GPUTextureView }

/**
 * How far the shade under a thing `high` cells tall is moved the way its shadow falls (cells, x and z), with `sun` towards the sun: as
 * far as half its height would throw it. Not where the frame draws the sun's own shadow of it (`sunDrawn`): that one knows where the
 * sun is kept off by the houses, and this one beside it was a second, black, on a street that lay in shade already (#1972).
 * Nor with no sun up, at night and in a dark studio.
 */
export function thrown(high: number, sun: readonly [number, number, number], sunDrawn: boolean): [number, number] {
  if (sunDrawn || sun[1] <= 0.05) return [0, 0]
  const flat = Math.hypot(sun[0], sun[2]) || 1, far = Math.min(8, high / 2 / Math.max(sun[1], 0.25)) * Math.min(1, flat * 2)
  return [-(sun[0] / flat) * far, -(sun[2] / flat) * far]
}

export async function under(device: GPUDevice, format: GPUTextureFormat, options?: { defer?: boolean; world?: () => UnderWorld | null | undefined }): Promise<Under> {
  const bgl = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
  ] })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const vertexBuffers: GPUVertexBufferLayout[] = [{ arrayStride: FLOATS * 4, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x2' }, { shaderLocation: 2, offset: 20, format: 'float32' }, { shaderLocation: 3, offset: 24, format: 'float32x3' }] }]
  const colorTarget: GPUColorTargetState = { format, blend: { color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }
  let pipeline: GPURenderPipeline | null = null
  let pipelineVel: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (pipeline && pipelineVel) return Promise.resolve()
    return (warming ??= shader(device, 'under', code()).then((module) => {
      const vertexState: GPUVertexState = { module, entryPoint: 'vs', buffers: vertexBuffers }
      return Promise.all([
        createRenderPipelineAsync(device, {
          label: 'under', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module, entryPoint: 'fs', targets: [colorTarget] },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'under-vel', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module, entryPoint: 'fs_vel', targets: [colorTarget, { format: VELOCITY_FORMAT, writeMask: 0 }] },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
      ])
    }).then(
      ([p, pv]) => { pipeline = p; pipelineVel = pv },
      (e) => { warming = null; console.error('under pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  const uniforms = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const corners = device.createBuffer({ size: MOST * 6 * FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  // (Before the march is up, and in a test, there is no world: a dummy whose flags say so.)
  let none: UnderWorld | null = null, noneTex: GPUTexture | null = null, bound: (UnderWorld & { group: GPUBindGroup }) | null = null
  const bindFor = (): GPUBindGroup => {
    const w = options?.world?.() ?? (none ??= (() => {
      noneTex = device.createTexture({ label: 'under-no-sun', size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      return { globals: device.createBuffer({ label: 'under-no-globals', size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM }), sunMap: noneTex.createView({ dimension: '2d-array' }) }
    })())
    if (!bound || bound.globals !== w.globals || bound.sunMap !== w.sunMap) {
      bound = { globals: w.globals, sunMap: w.sunMap, group: device.createBindGroup({ label: 'under', layout: bgl, entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: { buffer: w.globals } }, { binding: 2, resource: w.sunMap }] }) }
    }
    return bound.group
  }
  const data = new Float32Array(MOST * 6 * FLOATS)
  const uData = new Float32Array(16)
  let prepared = 0
  let preparedWriteVel = false
  // Lazily initialized probe pipeline (zero compile cost outside workbench pick).
  let probeBgl1: GPUBindGroupLayout | null = null
  let probePipeColor: GPURenderPipeline | null = null
  const ensureProbe = () => {
    if (probePipeColor) return
    const probeCode = `${code()}
${SHADER_PROBE_STRUCTS_WGSL}
@group(1) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(1) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(1) @binding(2) var probeDepthTex: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
@fragment fn fs_probe(in: Out) -> @location(0) vec4f {
  let slot = findProbeSlot(in.pos.xy);
  if (slot < 0) { discard; }
  let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
  if (in.pos.z < zBuf - max(1e-5, zBuf * 2e-2)) { discard; }
  let c = evalFs(in);
  let i = u32(slot);
  if (probeOut[i].diffuseSource.w < 1.5) {
    probeOut[i].envContact.w *= (1.0 - c.a);
  }
  return vec4f(0.0);
}
`
    const probeMod = device.createShaderModule({ label: 'under-probe', code: probeCode })
    probeBgl1 = device.createBindGroupLayout({
      label: 'under-probe-bgl1',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const probeLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl, probeBgl1] })
    probePipeColor = createRenderPipeline(device, {
      label: 'under-probe',
      layout: probeLayout,
      vertex: { module: probeMod, entryPoint: 'vs', buffers: vertexBuffers },
      fragment: {
        module: probeMod,
        entryPoint: 'fs_probe',
        targets: [{ format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'studio', allowSync: true })
  }
  const self: Under = {
    warm,
    prepare(to, view, shades, ground, light, sun, temporal, contactScale = 1.0, scorchScale = 1.0, sunDrawn = false) {
      if (!pipeline || !pipelineVel) { prepared = 0; void warm(); return false }
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      let n = 0
      const near = shades.length <= MOST ? shades : [...shades].sort((a, b) => Math.hypot(a.at[0] - view.eye[0], a.at[2] - view.eye[2]) - Math.hypot(b.at[0] - view.eye[0], b.at[2] - view.eye[2]))
      for (const s of near) {
        if (n === MOST) break
        const isScorch = (s.scorch ?? 0) > 0.01
        // Dark under a thing on the ground, none for one a couple of metres up; as wide as the thing keeps the sky off.
        const dark = isScorch
          ? Math.min(0.92, s.scorch! * scorchScale) * Math.max(0, 1 - s.lift / 28)
          : Math.min(1, light * contactScale) * Math.max(0, 1 - s.lift / 20)
        if (dark <= 0.01) continue
        const c = Math.cos(s.yaw), sn = Math.sin(s.yaw), pad = isScorch ? 14 : Math.min(REACH, 3 + s.high)
        const hx = s.half[0] + pad, hz = s.half[1] + pad
        const [tx, tz] = thrown(isScorch ? 0 : s.high, sun, sunDrawn), mx = s.at[0] + tx, mz = s.at[2] + tz
        const encDark = isScorch ? -dark : dark, bx = isScorch ? hx : s.half[0], bz = isScorch ? hz : s.half[1], high = Math.max(1, s.high)
        // Laid a cell over the ground at each corner: a road climbs in steps of a cell, and lower it was cut by each step.
        const corner = (u: number, v: number) => {
          const x = mx + c * u * hx + sn * v * hz, z = mz - sn * u * hx + c * v * hz
          return [x - view.eye[0], ground(x, s.at[1], z) + (isScorch ? 1.02 : 1.05) - view.eye[1], z - view.eye[2], u * hx, v * hz, encDark, bx, bz, high]
        }
        const [a, b, cc, d] = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)]
        data.set([...a, ...b, ...cc, ...a, ...cc, ...d], n * 6 * FLOATS)
        n++
      }
      prepared = n
      if (!n) return false
      uData[0] = view.right[0]; uData[1] = view.right[1]; uData[2] = view.right[2]; uData[3] = view.tanHalf
      uData[4] = view.up[0]; uData[5] = view.up[1]; uData[6] = view.up[2]; uData[7] = to.size[0] / to.size[1]
      uData[8] = view.forward[0]; uData[9] = view.forward[1]; uData[10] = view.forward[2]; uData[11] = sunDrawn || sun[1] <= 0.05 ? 0 : 1
      uData[12] = temporal?.ndcJitter[0] ?? 0; uData[13] = temporal?.ndcJitter[1] ?? 0; uData[14] = 0; uData[15] = 0
      device.queue.writeBuffer(uniforms, 0, uData)
      device.queue.writeBuffer(corners, 0, data, 0, n * 6 * FLOATS)
      return true
    },
    record(pass) {
      if (!prepared || !pipeline || !pipelineVel) return
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, bindFor())
      pass.setVertexBuffer(0, corners)
      pass.draw(prepared * 6)
    },
    probe(pass, queryBuf, outBuf, depthView) {
      if (!prepared) return
      ensureProbe()
      if (!probeBgl1 || !probePipeColor) return
      const bg1 = device.createBindGroup({
        layout: probeBgl1,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probePipeColor)
      pass.setBindGroup(0, bindFor())
      pass.setBindGroup(1, bg1)
      pass.setVertexBuffer(0, corners)
      pass.draw(prepared * 6)
    },
    draw(encoder, to, view, shades, ground, light, sun, sharedPass) {
      if (!self.prepare(to, view, shades, ground, light, sun)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({ label: 'under', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    destroy() {
      try { uniforms.destroy() } catch { /* ignore */ }
      try { corners.destroy() } catch { /* ignore */ }
      try { none?.globals.destroy(); noneTex?.destroy() } catch { /* ignore */ }
    },
  }
  return self
}
