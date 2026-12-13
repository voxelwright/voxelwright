// Passes drawn over the march: the neon glow, SDF clay sculpts and the world decal system (#1603).
import type { MarchState } from './state.ts'
import { GLOBALS, AIR, NOISE, FOG } from './wgsl-lib.ts'
import { NEON_LIGHT } from './materials.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import { shader } from '../../probe/gpu.ts'
import { createRenderPipelineAsync, createRenderPipeline } from '../pipeline-registry.ts'
import { SDF_SCULPT_WGSL } from '../sdf-sculpt.ts'
import { MAX_WORLD_DECALS, type DecalSystem, DECAL_WGSL, createDecalSystem, DecalRingBuffer, DECALS_BUFFER_BYTES, DECAL_HEADER_BYTES } from '../decals.ts'

export function neonPassCode(st: MarchState) {
  return `
${GLOBALS}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct NeonLooks { palette: array<vec4f, 256>, material: array<Material, 16> }
struct NeonExtra { prevViewProj: mat4x4f, info: vec4f, jitter: vec4f }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> looks: NeonLooks;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> shadeExtra: NeonExtra;
${AIR}
${NOISE}
${FOG}
${NEON_LIGHT}
fn neonFace(idx: u32) -> vec3f {
  switch idx {
    case 1u: { return vec3f(1.0, 0.0, 0.0); }
    case 2u: { return vec3f(-1.0, 0.0, 0.0); }
    case 3u: { return vec3f(0.0, 1.0, 0.0); }
    case 4u: { return vec3f(0.0, -1.0, 0.0); }
    case 5u: { return vec3f(0.0, 0.0, 1.0); }
    case 6u: { return vec3f(0.0, 0.0, -1.0); }
    default: { return vec3f(0.0); }
  }
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let dark = clamp(g.weather.z * 3.0, 0.0, 1.0);
  if (dark <= 0.0) { return vec4f(0.0); }
  let px = vec2i(at.xy);
  let v0 = textureLoad(vis0Tex, px, 0);
  let v1 = textureLoad(vis1Tex, px, 0);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  let hasPane = ((packed >> 24u) & 1u) != 0u && v1.y >= 0.0;
  if (!hitValid && !hasPane) { return vec4f(0.0); }
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  var rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  var t = v1.x;
  var n = neonFace((packed >> 20u) & 7u);
  var stuff = packed & 15u;
  var ci = (packed >> 8u) & 255u;
  if (hasPane) {
    let pMeta = u32(v1.z);
    t = v1.y;
    n = neonFace((pMeta >> 12u) & 7u);
    stuff = 11u;
    ci = pMeta & 255u;
  }
  if (t < 0.0) { return vec4f(0.0); }
  if (dot(n, n) < 0.5) { n = -rd; }
  let m = looks.material[stuff];
  let albedo = select(m.colour, looks.palette[ci].rgb, ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u));
  var add = neonLight(g.eye + rd * t, n, rd, albedo, m.rough) * dark;
  if (add.r + add.g + add.b <= 0.0) { return vec4f(0.0); }
  add *= 1.0 - haze(rd, t);
  if (g.fog.x > 0.0) { add *= 1.0 - fogged(rd, t).x; }
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
`
}

export function warmMarchNeon(st: MarchState, targetFormat: GPUTextureFormat) {
  if (st.neonPipelines.has(targetFormat) || st.neonMaking.has(targetFormat)) return
  st.neonMaking.add(targetFormat)
  st.neonModPromise ??= shader(st.device, 'march-neon', neonPassCode(st))
  void st.neonModPromise.then((module) => createRenderPipelineAsync(st.device, {
    label: `march-neon (${targetFormat})`,
    layout: st.neonPipelineLayout,
    vertex: { module, entryPoint: 'vs' },
    fragment: {
      module,
      entryPoint: 'fs',
      targets: [{
        format: targetFormat,
        blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } },
      }],
    },
  }, { warmPhase: 'first5m' })).then(
    (p) => { st.neonPipelines.set(targetFormat, p) },
    (error: unknown) => { console.error('The march-neon pipeline could not be compiled', error) },
  ).finally(() => { st.neonMaking.delete(targetFormat) })
}

export function sdfClayPassCode(st: MarchState) {
  return `
${GLOBALS}
struct ClayExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
  atmoInfo: vec4f,
  skySunDir: vec4f,
  skyOvercast: vec4f,
  anchorInfo: vec4f,
}
${SDF_SCULPT_WGSL}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> shadeExtra: ClayExtra;
@group(0) @binding(2) var<storage, read> sculpt: SculptList;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

fn clayNormal(p: vec3f) -> vec3f {
  let e = 0.14;
  let k0 = vec3f(1.0, -1.0, -1.0);
  let k1 = vec3f(-1.0, -1.0, 1.0);
  let k2 = vec3f(-1.0, 1.0, -1.0);
  let k3 = vec3f(1.0, 1.0, 1.0);
  let grad =
    k0 * sculptField(p + k0 * e, 1e6) +
    k1 * sculptField(p + k1 * e, 1e6) +
    k2 * sculptField(p + k2 * e, 1e6) +
    k3 * sculptField(p + k3 * e, 1e6);
  let g2 = dot(grad, grad);
  return select(vec3f(0.0, 1.0, 0.0), grad * inverseSqrt(max(g2, 1e-12)), g2 > 1e-12);
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  if (sculpt.header.x == 0u) { discard; }
  let px = vec2i(at.xy);
  let v1 = textureLoad(vis1Tex, px, 0);
  let maxT = select(600.0, min(v1.x, 600.0), v1.x >= 0.0);
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  let ro = g.eye + shadeExtra.anchorInfo.xyz;
  var t = 0.5;
  var hitT = -1.0;
  for (var i = 0u; i < 48u; i++) {
    let d = sculptField(ro + rd * t, 1e6);
    if (d < 0.08) { hitT = t; break; }
    t += max(d, 0.15);
    if (t >= maxT || d > 600.0) { break; }
  }
  if (hitT < 0.0) { discard; }
  let p = ro + rd * hitT;
  let n = clayNormal(p);
  let ndl = max(dot(n, g.sun), 0.0);
  let fres = pow(1.0 - max(dot(-rd, n), 0.0), 3.0);
  let clay = vec3f(0.86, 0.68, 0.52);
  let lit = clay * (g.lightFill.rgb * (0.55 + 0.45 * max(n.y, 0.0)) + g.lightSun.rgb * ndl * 0.9) + vec3f(0.28, 0.72, 0.95) * fres * 0.35;
  return vec4f(max(lit, vec3f(0.0)), 0.84);
}
`
}

export function warmSdfClay(st: MarchState, targetFormat: GPUTextureFormat) {
  if (st.sdfClayPipelines.has(targetFormat) || st.sdfClayMaking.has(targetFormat)) return
  st.sdfClayMaking.add(targetFormat)
  st.sdfClayModPromise ??= shader(st.device, 'march-sdf-clay', sdfClayPassCode(st))
  void st.sdfClayModPromise.then((module) => createRenderPipelineAsync(st.device, {
    label: `march-sdf-clay (${targetFormat})`,
    layout: st.sdfClayPipelineLayout,
    vertex: { module, entryPoint: 'vs' },
    fragment: {
      module,
      entryPoint: 'fs',
      targets: [{
        format: targetFormat,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        },
      }],
    },
  }, { warmPhase: 'lazy' })).then(
    (p) => { st.sdfClayPipelines.set(targetFormat, p) },
    (error: unknown) => { console.error('The march-sdf-clay pipeline could not be compiled', error) },
  ).finally(() => { st.sdfClayMaking.delete(targetFormat) })
}

// Compatibility wrapper around `createDecalSystem`: delegates directly once `decals.ts` renames WGSL reserved
// keyword `meta`, and meanwhile runs the exact `DecalRingBuffer` + sanitized `DECAL_WGSL` without touching `decals.ts`.
export async function createMarchDecalSystem(st: MarchState, capacity: number = MAX_WORLD_DECALS): Promise<DecalSystem> {
  if (!/\bmeta\s*:/.test(DECAL_WGSL)) return createDecalSystem(st.device, capacity)
  const ring = new DecalRingBuffer(capacity)
  const decalBuffer = st.device.createBuffer({ label: 'world-decals', size: DECALS_BUFFER_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  st.device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)
  const passUniforms = st.device.createBuffer({ label: 'world-decals-pass-u', size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const passBuf = new ArrayBuffer(96), passF32 = new Float32Array(passBuf), passI32 = new Int32Array(passBuf)
  const dummyVis1Tex = st.device.createTexture({ label: 'world-decals-vis1-dummy', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  st.device.queue.writeTexture({ texture: dummyVis1Tex }, new Float32Array([-1, -1, 0, 0]), { bytesPerRow: 16 }, [1, 1])
  const dummyVis1View = dummyVis1Tex.createView()
  const decalPassCode = /* wgsl */ `
struct DecalPassUniforms { fwdTan: vec4f, rightAspect: vec4f, upStrength: vec4f, resJitter: vec4f, eyeFracVis1: vec4f, eyeCellSpread: vec4u }
@group(0) @binding(0) var<uniform> dp: DecalPassUniforms;
@group(0) @binding(1) var<storage, read> worldDecals: WorldDecalBuffer;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
${DECAL_WGSL.replace(/\bmeta\b/g, 'decalMeta')}
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var out = vec4f(0.0);
  if (worldDecals.header.x >= 0.5 && dp.upStrength.w > 0.001) {
    let px = vec2i(at.xy);
    let v0 = textureLoad(vis0Tex, px, 0);
    if (decalVis0Valid(v0)) {
      let faceIdx = decalVis0FaceIdx(v0);
      let n = decalUnpackFace(faceIdx);
      let visDims = vec2f(textureDimensions(vis0Tex, 0));
      let res = select(visDims, dp.resJitter.xy, dp.resJitter.x > 1.5 && dp.resJitter.y > 1.5);
      let jitUV = (at.xy + dp.resJitter.zw) / max(res, vec2f(1.0));
      let ndc = jitUV * 2.0 - 1.0;
      let rd = normalize(dp.fwdTan.xyz + dp.rightAspect.xyz * (ndc.x * dp.fwdTan.w * dp.rightAspect.w) - dp.upStrength.xyz * (ndc.y * dp.fwdTan.w));
      var relPos = vec3f(0.0);
      var distT = 10.0;
      var validPos = false;
      if (dp.eyeFracVis1.w > 0.5) {
        let v1 = textureLoad(vis1Tex, px, 0);
        if (v1.x >= 0.0) { distT = v1.x; relPos = rd * distT; validPos = true; }
      }
      if (!validPos) {
        let eyeCell = bitcast<vec3i>(dp.eyeCellSpread.xyz);
        let cellWorld = decalVis0WorldCell(v0);
        let lvl = (v0.w >> 16u) & 15u;
        let cellSpan = f32(1u << lvl);
        let cellRel = vec3f(cellWorld - eyeCell) - dp.eyeFracVis1.xyz;
        relPos = cellRel + vec3f(cellSpan * 0.5) + n * (cellSpan * 0.5);
        distT = max(length(relPos), 1.0);
      }
      let spread = bitcast<f32>(dp.eyeCellSpread.w);
      let ev = evalDecals(relPos, faceIdx, n, max(distT * spread, 0.05));
      let effA = clamp(ev.alpha * dp.upStrength.w, 0.0, 0.96);
      out = vec4f(ev.albedo * effA + ev.emissive * dp.upStrength.w, effA);
    }
  }
  return out;
}
`
  const passModule = await shader(st.device, 'world-decals-pass', decalPassCode)
  const passLayout = st.device.createBindGroupLayout({
    label: 'world-decals-bgl',
    entries: [
      { binding: 0, visibility: st.F, buffer: { type: 'uniform' } },
      { binding: 1, visibility: st.F, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: st.F, texture: { sampleType: 'uint', viewDimension: '2d' } },
      { binding: 3, visibility: st.F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  })
  const passPipelineLayout = st.device.createPipelineLayout({ bindGroupLayouts: [passLayout] })
  const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  const decalDesc = (format: GPUTextureFormat): GPURenderPipelineDescriptor => ({
    label: `world-decals-${format}`,
    layout: passPipelineLayout,
    vertex: { module: passModule, entryPoint: 'vs' },
    fragment: {
      module: passModule,
      entryPoint: 'fs',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        },
      }],
    },
  })
  if (typeof st.device.createRenderPipelineAsync === 'function') {
    const warmFmts: GPUTextureFormat[] = st.device.features?.has('rg11b10ufloat-renderable')
      ? ['rg11b10ufloat', 'rgba16float']
      : ['rgba16float']
    for (const fmt of warmFmts) {
      void createRenderPipelineAsync(st.device, decalDesc(fmt), { warmPhase: 'first5m' }).then((p) => {
        if (!destroyed && !pipelines.has(fmt)) pipelines.set(fmt, p)
      }, () => {})
    }
  }
  let cachedVis0: GPUTextureView | null = null, cachedVis1: GPUTextureView | null = null, cachedBind: GPUBindGroup | null = null
  let destroyed = false
  const sys: DecalSystem = {
    buffer: decalBuffer,
    ring,
    get count() { return ring.count },
    add(input) { return ring.add(input) },
    addBlastScorch(pos, normal, radius, intensity, emberGlow) { return ring.addBlastScorch(pos, normal, radius, intensity, emberGlow) },
    addLaserBurn(start, end, normal, width, heatGlow) { return ring.addLaserBurn(start, end, normal, width, heatGlow) },
    addWallSkid(start, end, normal, width, strength) { return ring.addWallSkid(start, end, normal, width, strength) },
    addGraffiti(pos, normal, size, color, seed, upHint) { return ring.addGraffiti(pos, normal, size, color, seed, upHint) },
    addPoster(pos, normal, width, height, color, seed, upHint) { return ring.addPoster(pos, normal, width, height, color, seed, upHint) },
    addConcreteSpall(pos, normal, radius, intensity, edgeContrast) { return ring.addConcreteSpall(pos, normal, radius, intensity, edgeContrast) },
    addMetalSlag(pos, normal, radius, slagGlow, coolRate) { return ring.addMetalSlag(pos, normal, radius, slagGlow, coolRate) },
    addWoodSplinter(pos, normal, radius, grainHint) { return ring.addWoodSplinter(pos, normal, radius, grainHint) },
    step(dt, rainIntensity = 0) { ring.step(dt, rainIntensity) },
    sync(referencePos, rainWetness = 0, worldTime = 0) {
      if (destroyed) throw new Error('decals: cannot sync after destroy()')
      const { count, byteLength } = ring.pack(referencePos, rainWetness, worldTime)
      st.device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, byteLength)
      return count
    },
    apply(encoder, params) {
      if (destroyed) throw new Error('decals: cannot apply after destroy()')
      if (sys.sync(params.view.eye, params.rainWetness ?? 0, params.worldTime ?? 0) === 0) return
      const { view } = params
      const aspect = Math.max(params.aspect, 1e-3)
      const vw = params.viewportSize ? Math.max(1, params.viewportSize[0]) : 0
      const vh = params.viewportSize ? Math.max(1, params.viewportSize[1]) : 0
      const exCell = Math.floor(view.eye[0]), eyCell = Math.floor(view.eye[1]), ezCell = Math.floor(view.eye[2])
      passF32[0] = view.forward[0]; passF32[1] = view.forward[1]; passF32[2] = view.forward[2]; passF32[3] = view.tanHalf
      passF32[4] = view.right[0]; passF32[5] = view.right[1]; passF32[6] = view.right[2]; passF32[7] = aspect
      passF32[8] = view.up[0]; passF32[9] = view.up[1]; passF32[10] = view.up[2]; passF32[11] = Math.max(0, Math.min(1, params.strength ?? 1))
      passF32[12] = vw; passF32[13] = vh; passF32[14] = params.jitterPx ? params.jitterPx[0] : 0; passF32[15] = params.jitterPx ? params.jitterPx[1] : 0
      passF32[16] = view.eye[0] - exCell; passF32[17] = view.eye[1] - eyCell; passF32[18] = view.eye[2] - ezCell; passF32[19] = params.vis1 ? 1 : 0
      passI32[20] = exCell; passI32[21] = eyCell; passI32[22] = ezCell; passF32[23] = (2 * view.tanHalf) / Math.max(vh > 0 ? vh : 720, 1)
      st.device.queue.writeBuffer(passUniforms, 0, passBuf)
      const v1v = params.vis1 ?? dummyVis1View
      if (cachedVis0 !== params.vis0 || cachedVis1 !== v1v || !cachedBind) {
        cachedVis0 = params.vis0; cachedVis1 = v1v
        cachedBind = st.device.createBindGroup({
          label: 'world-decals-bg',
          layout: passLayout,
          entries: [
            { binding: 0, resource: { buffer: passUniforms } },
            { binding: 1, resource: { buffer: decalBuffer } },
            { binding: 2, resource: params.vis0 },
            { binding: 3, resource: v1v },
          ],
        })
      }
      let pipe = pipelines.get(params.format)
      if (!pipe) {
        pipe = createRenderPipeline(st.device, decalDesc(params.format), { warmPhase: 'first5m', allowSync: true })
        pipelines.set(params.format, pipe)
      }
      const pass = encoder.beginRenderPass({
        label: 'world-decals-apply',
        colorAttachments: [{ view: params.target, loadOp: 'load', storeOp: 'store' }],
        ...(params.timestampWrites ? { timestampWrites: params.timestampWrites } : {}),
      })
      if (params.viewportSize) { pass.setViewport?.(0, 0, vw, vh, 0, 1); pass.setScissorRect?.(0, 0, vw, vh) }
      pass.setPipeline(pipe)
      pass.setBindGroup(0, cachedBind)
      pass.draw(3)
      pass.end()
    },
    clear() {
      ring.clear()
      if (!destroyed) st.device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)
    },
    stats() { return { active: ring.count, capacity: ring.capacity, totalAdded: ring.totalAdded, evicted: ring.evicted, washedOff: ring.washedOff, vramBytes: DECALS_BUFFER_BYTES + 96 } },
    destroy() {
      if (destroyed) return
      destroyed = true
      decalBuffer.destroy(); passUniforms.destroy(); dummyVis1Tex.destroy()
      pipelines.clear(); cachedBind = null; cachedVis0 = null; cachedVis1 = null
    },
  }
  return sys
}
