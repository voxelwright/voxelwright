// Passes drawn over the march: the neon glow, SDF clay sculpts and the world decal system (#1603).
import type { MarchState } from './state.ts'
import { GLOBALS, AIR, NOISE, FOG } from './wgsl-lib.ts'
import { NEON_LIGHT } from './materials.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import { shader } from '../../probe/gpu.ts'
import { createRenderPipelineAsync } from '../pipeline-registry.ts'
import { SDF_SCULPT_WGSL } from '../sdf-sculpt.ts'
import { MAX_WORLD_DECALS, type DecalSystem, createDecalSystem } from '../decals.ts'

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

// The march's world decals: `decals.ts` owns the ring, the WGSL and the pass (its WGSL no longer uses the reserved
// word `meta`, so the march's renamed copy of that pass was retired).
export async function createMarchDecalSystem(st: MarchState, capacity: number = MAX_WORLD_DECALS): Promise<DecalSystem> {
  return createDecalSystem(st.device, capacity)
}
