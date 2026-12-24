// Draws the architectural fittings fittings.ts has chosen (#2647): awnings, sign boards, fire escapes, railings and
// brackets, in SF's shared overlay pass. Every template at both levels of detail sits in one storage buffer the vertex
// shader pulls from, so templates of one group share a draw. A template's corner is a base plus a slope times the
// record's size, which lets an awning grow without stretching its binding, hem or lining. Lettering is the street sign
// pass's (`Fittings.signs`). Pipelines are compiled only when somebody asks for them, which is behind `?fittings=1`.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { FITTING_BUDGETS, INSTANCE_WORDS, SORT, type Fittings, type FittingTier } from './fittings.ts'
import {
  awningMesh, bracketMesh, fireEscapeMesh, NOMINAL, railingMesh, signMesh, VERTEX_WORDS, type FittingLod, type FittingMesh,
} from './fittings-mesh.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsDiffuse } from './lights.ts'
import {
  AIR, FOG, GLOBALS, LIGHT, materials, NOISE, palette, SHADOWS, sunlitText, VELOCITY_FORMAT,
  type Marcher, type OverlayTemporal, type View,
} from './march.ts'
import { SHADE_EXTRA_WGSL, SKY_AERIAL_WGSL, SKY_IRRADIANCE_WGSL, SURFACE_AIR_WGSL, SURFACE_SKY_SH_WGSL } from './march-shade-wgsl.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import { shopSceneLightWgsl } from './storefront-signs.ts'
import { nightGlowAtWgsl, STYLE_C } from './style.ts'

const UNIFORM_FLOATS = 40
const LOOKS_FLOATS = (256 + 2 * 16) * 4
/** Floats a pulled corner takes: base.xyz, kinds slot, slope.xyz, 1 where a sign's face is printed. */
const CORNER_FLOATS = 8

type Kind = 'awning' | 'sign' | 'fire' | 'railing' | 'bracket'
const KIND: Partial<Record<number, Kind>> = {
  [SORT.Awning]: 'awning', [SORT.Fascia]: 'sign', [SORT.Blade]: 'sign',
  [SORT.FireEscape]: 'fire', [SORT.Railing]: 'railing', [SORT.Bracket]: 'bracket',
}
interface Template { first: number; count: number }

/** Every template at both levels of detail. Built once per view and let go when it is on the GPU. */
export function buildFittingTemplates() {
  const ranges: Template[] = [], corners: number[] = []
  const add = (corner: (at: number) => readonly number[], mesh: FittingMesh) => {
    const first = corners.length / CORNER_FLOATS
    for (let at = 0; at < mesh.length; at += VERTEX_WORDS) corners.push(...corner(at))
    ranges.push({ first, count: mesh.length / VERTEX_WORDS })
  }
  const rigid = (mesh: FittingMesh, size: readonly number[], fixed = false) => add((at) => [
    0, 0, fixed ? mesh[at + 2] : 0, mesh[at + 7],
    mesh[at] / size[0], mesh[at + 1] / size[1], fixed ? 0 : mesh[at + 2] / size[2], mesh[at + 8] >= 0 ? 1 : 0,
  ], mesh)
  const lods = [0, 1] as const
  for (const form of [0, 1, 2] as const) for (const lod of lods) {
    // An awning is linear in each of its sizes, so two sizes give every corner's base and slope.
    const a = awningMesh(form, lod, 20, 10, 10), b = awningMesh(form, lod, 40, 20, 20)
    add((at) => {
      const slope = [0, 1, 2].map(k => (b[at + k] - a[at + k]) / (k ? 10 : 20))
      return [a[at] - 20 * slope[0], a[at + 1] - 10 * slope[1], a[at + 2] - 10 * slope[2], a[at + 7], ...slope, 0]
    }, a)
  }
  for (const lod of lods) rigid(signMesh('Fascia', lod), NOMINAL.Fascia)
  for (const lod of lods) rigid(signMesh('Blade', lod), NOMINAL.Blade)
  for (const lod of lods) rigid(fireEscapeMesh(lod), NOMINAL.FireEscape)
  // A railing's record says how far it stands out, not how thick its bars are.
  for (const form of [0, 1, 2] as const) for (const lod of lods) rigid(railingMesh(form, lod), NOMINAL.Railing, true)
  for (const lod of lods) rigid(bracketMesh(lod), NOMINAL.Bracket)
  return { corners: Float32Array.from(corners), ranges }
}
function templateOf(sort: number, form: number, lod: FittingLod): number {
  const three = form < 3 ? form : 0
  if (sort === SORT.Awning) return three * 2 + lod
  if (sort === SORT.Fascia) return 6 + lod
  if (sort === SORT.Blade) return 8 + lod
  if (sort === SORT.FireEscape) return 10 + lod
  if (sort === SORT.Railing) return 12 + three * 2 + lod
  return 18 + lod
}

/** Which levels of detail a tier's kinds use, and which draw each goes in. Sharing a draw costs the shorter template
 * some collapsed triangles, so a phone joins only templates of like size. */
const GROUPS: Record<FittingTier, Record<Kind, readonly { group: number; lod: FittingLod }[]>> = {
  desktop: {
    awning: [{ group: 0, lod: 0 }, { group: 1, lod: 1 }], sign: [{ group: 2, lod: 0 }, { group: 3, lod: 1 }],
    fire: [{ group: 4, lod: 0 }, { group: 5, lod: 1 }], railing: [{ group: 6, lod: 0 }, { group: 7, lod: 1 }],
    bracket: [{ group: 8, lod: 0 }, { group: 9, lod: 1 }],
  },
  phone: {
    awning: [{ group: 0, lod: 0 }, { group: 1, lod: 1 }], sign: [{ group: 2, lod: 0 }, { group: 2, lod: 0 }],
    fire: [{ group: 3, lod: 0 }, { group: 4, lod: 1 }],
    railing: [{ group: 5, lod: 1 }, { group: 5, lod: 1 }], bracket: [{ group: 5, lod: 1 }, { group: 5, lod: 1 }],
  },
}
const GROUP_COUNT = { desktop: 10, phone: 6 } as const
const QUARTER = 16384

interface Batch { vertices: number; first: number; count: number }

/** Lays the store's fittings out as instances grouped by draw, within the tier's instances and triangles. */
export function createFittingLayout(tier: FittingTier, ranges: readonly Template[]) {
  const budget = FITTING_BUDGETS[tier]
  const batches: Batch[] = Array.from({ length: GROUP_COUNT[tier] }, () => ({ vertices: 0, first: 0, count: 0 }))
  for (const [sort, kind] of Object.entries(KIND)) for (const form of [0, 1, 2]) for (const { group, lod } of GROUPS[tier][kind!]) {
    batches[group].vertices = Math.max(batches[group].vertices, ranges[templateOf(Number(sort), form, lod)].count)
  }
  const triangles = (kind: Kind, level: number) => batches[GROUPS[tier][kind][level].group].vertices / 3
  const floats = new Float32Array(budget.instances * INSTANCE_WORDS), uints = new Uint32Array(floats.buffer)
  // Per fitting: how many metre lengths of railing, whether the railing returns to the wall, and its level of detail.
  const runs = new Uint8Array(budget.fittings), returns = new Uint8Array(budget.fittings), level = new Uint8Array(budget.fittings)
  const cursor = new Uint32Array(batches.length)
  function lay(store: Pick<Fittings, 'floats' | 'uints' | 'count'>) {
    const f = store.floats, u = store.uints, n = store.count
    const kindAt = (i: number) => KIND[(u[i * INSTANCE_WORDS + 3] >>> 20) & 15]!
    let instances = 0, total = 0
    // Nearest first, everything plain, and one instance held back for each fitting still to come.
    for (let i = 0; i < n; i++) {
      const o = i * INSTANCE_WORDS, kind = kindAt(i)
      const spare = budget.instances - instances - (n - i - 1)
      runs[i] = 1; returns[i] = 0; level[i] = 1
      if (kind === 'railing') {
        const wide = f[o + 4], deep = f[o + 6]
        runs[i] = Math.max(1, Math.min(8, spare, Math.round(Math.max(wide, deep) / NOMINAL.Railing[0])))
        // One round a window stands off the wall and comes back to it at both ends. A stoop's runs straight out.
        if (deep <= wide && deep > 1.5 && spare >= runs[i] + 2) returns[i] = 2
      }
      const parts = runs[i] + returns[i]
      instances += parts
      total += parts * triangles(kind, 1)
    }
    // Then full detail for the nearest, as far as the triangles go.
    for (let i = 0; i < n; i++) {
      const o = i * INSTANCE_WORDS, kind = kindAt(i)
      const more = runs[i] * (triangles(kind, 0) - triangles(kind, 1))
      if (total + more > budget.triangles || Math.hypot(f[o], f[o + 2]) > budget.detail) continue
      level[i] = 0
      total += more
    }
    for (const batch of batches) batch.count = 0
    for (let i = 0; i < n; i++) {
      const levels = GROUPS[tier][kindAt(i)]
      batches[levels[level[i]].group].count += runs[i]
      batches[levels[1].group].count += returns[i]
    }
    let first = 0
    batches.forEach((batch, g) => { cursor[g] = batch.first = first; first += batch.count })

    for (let i = 0; i < n; i++) {
      const o = i * INSTANCE_WORDS, meta = u[o + 3], sort = (meta >>> 20) & 15, form = (meta >>> 17) & 3
      const levels = GROUPS[tier][kindAt(i)]
      const put = (at: { group: number; lod: FittingLod }, turn: number, dx = 0, dz = 0, wide = f[o + 4]) => {
        const to = cursor[at.group]++ * INSTANCE_WORDS, { first, count } = ranges[templateOf(sort, form, at.lod)]
        uints.set(u.subarray(o, o + INSTANCE_WORDS), to)
        floats[to] += dx; floats[to + 2] += dz; floats[to + 4] = wide
        // (A turned run is one of a pair or stands alone, and is the same either way round.)
        if (turn) uints[to + 3] = (meta & ~0x1ffff) | (((meta & 65535) + turn) & 65535)
        uints[to + 11] = first | count << 16
      }
      if (sort !== SORT.Railing) { put(levels[level[i]], 0); continue }
      const yaw = (meta & 65535) * (Math.PI / 32768), s = Math.sin(yaw), c = Math.cos(yaw)
      const wide = f[o + 4], deep = f[o + 6], bar = NOMINAL.Railing[2], mirror = meta & 65536 ? -1 : 1
      const side = [c, -s]
      if (deep > wide) for (let k = 0; k < runs[i]; k++) {
        const far = (k + 0.5) / runs[i] * deep
        put(levels[level[i]], QUARTER, s * far - side[0] * bar / 2, c * far - side[1] * bar / 2, deep / runs[i])
      } else for (let k = 0; k < runs[i]; k++) {
        const along = ((k + 0.5) / runs[i] - 0.5) * wide * mirror, far = Math.max(0, deep - bar)
        put(levels[level[i]], 0, side[0] * along + s * far, side[1] * along + c * far, wide / runs[i])
      }
      for (let k = 0; k < returns[i]; k++) {
        const along = (k ? 1 : -1) * (wide / 2 - bar / 2) - bar / 2
        put(levels[1], QUARTER, side[0] * along + s * deep / 2, side[1] * along + c * deep / 2, deep)
      }
    }
    return { instances, triangles: total }
  }
  return { floats, uints, batches, lay }
}

/** Shared atmosphere and lighting bound at `@group(1)`. Without the last three the scene's own shade is left out. */
export type FittingWorld = Pick<Marcher, 'globals' | 'shadeExtra' | 'skySh' | 'aerialView' | 'sun' | 'localLights' | 'fineScale'>
  & Partial<Pick<Marcher, 'gtaoView' | 'giView' | 'vis1View'>>

/** Generated once the sun map's size is chosen. Every function has one way out, for Metal's compiler. */
export const fittingsWgsl = (): string => /* wgsl */ `
struct FitUniforms {
  shift: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, fineScale: f32,
  forward: vec3f, pad: f32,
  eyeDelta: vec3f, hasPrevCam: f32,
  jitterX: f32, jitterY: f32, timeSec: f32, prevTimeSec: f32,
  prevViewProj: mat4x4f,
}
struct FitLooks {
  palette: array<vec4f, 256>,
  stuff: array<vec4f, 16>,
  finish: array<vec4f, 16>,
}
struct FitCorner { base: vec4f, slope: vec4f }

@group(0) @binding(0) var<uniform> u: FitUniforms;
@group(0) @binding(1) var<uniform> looks: FitLooks;
@group(0) @binding(2) var<storage, read> corners: array<FitCorner>;

${GLOBALS}
${SHADE_EXTRA_WGSL}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(2) var skyAerialTex: texture_3d<f32>;
@group(1) @binding(3) var skyClampSampler: sampler;
@group(1) @binding(4) var sunMap: texture_2d_array<f32>;
@group(1) @binding(5) var<uniform> skySh: array<vec4f, 9>;
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(6) var<uniform> localLights: LocalLights;
@group(1) @binding(7) var gtaoTex: texture_2d<f32>;
@group(1) @binding(8) var giTex: texture_2d<f32>;
@group(1) @binding(9) var marchVis1Tex: texture_2d<f32>;
const NEAR: f32 = 1.0;
${localLightsDiffuse()}
${LIGHT}
${SKY_IRRADIANCE_WGSL}
${SURFACE_SKY_SH_WGSL}
${sunlitText(false)}
${NOISE}
${AIR}
${FOG}
${SKY_AERIAL_WGSL}
${SURFACE_AIR_WGSL}
${shopSceneLightWgsl()}

struct FitIn {
  @location(0) pos: vec3f,
  @location(1) turn: u32,
  @location(2) size: vec4f,
  @location(3) look: vec4u,
}
struct FitOut {
  @builtin(position) pos: vec4f,
  @location(0) receiver: vec3f,
  @location(1) @interpolate(flat) normal: vec3f,
  @location(2) @interpolate(flat) albedo: vec3f,
  // Roughness, metal, 1 on cloth, a lit face's own light.
  @location(3) @interpolate(flat) finish: vec4f,
  @location(4) lampAo: vec4f,
  @location(5) curClip: vec4f,
  @location(6) prevClip: vec4f,
  @location(7) @interpolate(flat) gone: f32,
}
struct FitVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

fn fitBayer4x4(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[(p.y << 2u) | p.x] + 0.5) * (1.0 / 16.0);
}

// A corner in the fitting's own wall frame: x along, y up, z out from the wall.
fn fitCorner(c: FitCorner, size: vec3f, sort: u32, form: u32) -> vec3f {
  var p = c.base.xyz + c.slope.xyz * size;
  // The lowest escape has no landing under it. Its ladder is drawn up clear of the street.
  let deck = -10.0 * size.y / 32.0;
  if (sort == 4u && form == 1u && p.y < deck) { p.y = deck + (p.y - deck) * 0.4; }
  return p;
}

// The nose of an awning lifts a few centimetres in the wind. Its fixing at the wall never moves.
fn fitSway(slopeZ: f32, seed: u32, t: f32) -> f32 {
  let wind = clamp(0.25 + shadeExtra.windInfo.z * 0.12 + shadeExtra.windInfo.w * 0.2, 0.0, 1.6);
  let phase = f32(seed & 1023u) * 0.00614;
  return slopeZ * slopeZ * wind * 0.16 * (sin(t * 1.7 + phase) * 0.7 + sin(t * 4.3 + phase * 3.0) * 0.3);
}

@vertex fn vs(@builtin(vertex_index) vertex: u32, in: FitIn) -> FitOut {
  var out: FitOut;
  let first = in.look.w & 0xffffu;
  let count = in.look.w >> 16u;
  // Groups draw their longest template. What a shorter one has not got collapses to a point.
  if (vertex < count) {
    let face = first + vertex / 3u * 3u;
    let mirrored = (in.turn & 0x10000u) != 0u;
    // Mirroring turns a triangle over, so its corners are taken the other way round.
    let corner = select(vertex % 3u, (3u - vertex % 3u) % 3u, mirrored);
    let form = (in.turn >> 17u) & 3u;
    let sort = (in.turn >> 20u) & 15u;
    let size = in.size.xyz;
    let ca = corners[face];
    let a = fitCorner(ca, size, sort, form);
    let b = fitCorner(corners[face + 1u], size, sort, form);
    let c = fitCorner(corners[face + 2u], size, sort, form);
    let mine = corners[face + corner];
    var p = a;
    if (corner == 1u) { p = b; }
    if (corner == 2u) { p = c; }
    let cr = cross(b - a, c - a);
    let ln = cr * inverseSqrt(max(dot(cr, cr), 1e-12));

    let angle = f32(in.turn & 0xffffu) * (6.28318530718 / 65536.0);
    let away = vec3f(sin(angle), 0.0, cos(angle));
    let along = vec3f(away.z, 0.0, -away.x) * select(1.0, -1.0, mirrored);
    let n = along * ln.x + vec3f(0.0, ln.y, 0.0) + away * ln.z;
    let base = in.pos + u.shift + along * p.x + away * p.z + vec3f(0.0, p.y, 0.0);

    let hasField = shadeExtra.windInfo.z > 0.001;
    let isAwning = sort == 1u;
    let slack = select(0.0, mine.slope.z, isAwning);
    let now = fitSway(slack, in.look.z, select(u.timeSec, shadeExtra.windState.x, hasField));
    let before = fitSway(slack, in.look.z, select(u.prevTimeSec, shadeExtra.windState.y, hasField));
    let lift = vec3f(0.0, 0.8, 0.0) + away * 0.6;
    let cur = base + lift * now;
    let prev = base + lift * before + u.eyeDelta;
    let clip = vec4f(
      dot(cur, u.right) / (u.tanHalf * u.aspect),
      dot(cur, u.up) / u.tanHalf,
      NEAR / u.fineScale,
      dot(cur, u.forward),
    );
    out.curClip = clip;
    out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);
    out.prevClip = u.prevViewProj * vec4f(prev, 1.0);
    out.receiver = cur * u.fineScale;
    out.normal = n;

    let slot = u32(ca.base.w + 0.5);
    var kind = in.look.x & 0xffffu;
    if (slot == 1u) { kind = in.look.x >> 16u; }
    if (slot == 2u) { kind = in.look.y & 0xffffu; }
    let own = (kind >> 8u) & 255u;
    let stuff = kind & 15u;
    let tone = 0.95 + 0.1 * f32((in.look.z >> 10u) & 255u) / 255.0;
    out.albedo = select(looks.stuff[stuff].rgb, looks.palette[own].rgb, own != 0u) * tone;
    let lit = (in.turn & 0x1000000u) != 0u && ca.slope.w > 0.5;
    out.finish = vec4f(looks.finish[stuff].xy, select(0.0, 1.0, isAwning && slot != 2u), select(0.0, 1.0, lit));
    var lamp = vec3f(0.0);
    if (nightT2() > 0.0) { lamp = localIrradiance(g.eye + out.receiver, n, 0.95); }
    // fittings-mesh.ts's own shade: darker beneath, and in the crease where the fitting meets the masonry.
    out.lampAo = vec4f(lamp, 0.68 + 0.2 * ln.y + 0.1 * clamp(p.z * 0.5, 0.0, 1.0));
    out.gone = in.size.w;
  }
  return out;
}

fn fitColour(in: FitOut) -> vec4f {
  let ndc = in.curClip.xy / max(in.curClip.w, 1e-4);
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let away = length(ray) * max(in.curClip.w, 0.0);
  let dist = away * u.fineScale;
  let band = max(in.gone * 0.12, 20.0);
  if (away > in.gone - band && fitBayer4x4(in.pos.xy) > (in.gone - away) / band) { discard; }

  let n = normalize(in.normal);
  let receiver = g.eye + in.receiver;
  var visible = 1.0;
  if ((g.flags & ${SHADOWS}u) != 0u && g.sunMaps != 0u) {
    let s = sunlit(receiver, n, 0u);
    if (s >= 0.0) { visible = s; }
  }
  let direct = max(dot(n, g.sun), 0.0) * visible;

  let scene = sampleShopLight(vec2i(in.pos.xy), max(in.curClip.w, NEAR), dist, u.fineScale);
  let under = smoothstep(-0.1, -0.5, n.y);
  let bounce = ${STYLE_C ? 'dayBounce(scene.giIrr)' : 'scene.giIrr'};
  let night = nightT2();
  let shade = clamp(in.lampAo.w, 0.4, 1.0);
  skyShIrr = surfaceSkySH(n);
  ${STYLE_C ? `nightAlbedo = dot(in.albedo, vec3f(0.2126, 0.7152, 0.0722));
  nightGlowW = ${nightGlowAtWgsl('receiver', 10)};` : ''}
  giOverride = vec4f(scene.giIrr, scene.giMix * (1.0 - under));
  var col = vec3f(0.0);
  if (in.finish.z > 0.5) {
    // Cloth takes light through itself, as the shopfronts' painted canvas does (shop-shading.ts).
    let ndv = abs(dot(n, rd));
    let fill = ambientLight(n, ndv, g.sun, direct).irrad;
    giOverride = vec4f(0.0);
    ${STYLE_C ? 'nightGlowW = vec2f(0.0);' : ''}
    skyShIrr = surfaceSkySH(-n);
    let behind = ambientLight(-n, ndv, g.sun, direct).irrad;
    let sky = shopIndirectFill(fill, behind, in.lampAo.xyz, night, n.y, true, scene.ao * shade, scene.giMix, bounce);
    col = ${STYLE_C ? 'dayPaint(in.albedo)' : 'in.albedo'} * (sky + g.lightSun.rgb * direct * 0.59);
  } else {
    let ao = max(scene.ao * shade, 0.18);
    col = shadePbrAo(in.albedo, n, rd, g.sun, direct, ao, vec3f(ao), ao, in.finish.x, 0.0, in.finish.y);
    col += in.albedo * (bounce * (0.28 * scene.giMix * under * ao) + in.lampAo.xyz * (0.72 * min(1.0, night * 4.0)));
    // A lit board past reading distance, or before its lettering is painted over it.
    col += in.albedo * (in.finish.w * night * 0.9);
  }
  col = surfaceAir(col, hazeColour(rd), rd, dist, ndc * vec2f(0.5, -0.5) + 0.5);
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

fn fitVelocity(in: FitOut) -> vec2f {
  var velocity = vec2f(0.0);
  if (u.hasPrevCam >= 0.5) {
    velocity = vec2f(2.0);
    if (in.curClip.w > 1e-4 && in.prevClip.w > 1e-4) {
      velocity = (in.prevClip.xy / in.prevClip.w - in.curClip.xy / in.curClip.w) * vec2f(0.5, -0.5);
    }
  }
  return velocity;
}

@fragment fn fs(in: FitOut) -> @location(0) vec4f { return fitColour(in); }

@fragment fn fs_vel(in: FitOut) -> FitVelOut {
  let colour = fitColour(in);
  return FitVelOut(colour, fitVelocity(in));
}
`

interface Pipelines { own: GPUBindGroupLayout; world: GPUBindGroupLayout; plain: GPURenderPipeline; velocity: GPURenderPipeline }
const pipelineMemo = new WeakMap<GPUDevice, Map<string, Promise<Pipelines>>>()

function pipelinesFor(device: GPUDevice, format: GPUTextureFormat): Promise<Pipelines> {
  let byFormat = pipelineMemo.get(device)
  if (!byFormat) pipelineMemo.set(device, byFormat = new Map())
  let made = byFormat.get(format)
  if (!made) {
    byFormat.set(format, made = buildPipelines(device, format))
    // The next asker may try again.
    made.catch(() => { if (byFormat.get(format) === made) byFormat.delete(format) })
  }
  return made
}

async function buildPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<Pipelines> {
  const module = await shader(device, 'fittings', fittingsWgsl())
  const { VERTEX, FRAGMENT } = GPUShaderStage, both = VERTEX | FRAGMENT
  const own = device.createBindGroupLayout({
    label: 'fittings-own',
    entries: [
      { binding: 0, visibility: both, buffer: {} },
      { binding: 1, visibility: VERTEX, buffer: {} },
      { binding: 2, visibility: VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const world = device.createBindGroupLayout({
    label: 'fittings-world',
    entries: [
      { binding: 0, visibility: both, buffer: {} },
      { binding: 1, visibility: both, buffer: {} },
      { binding: 2, visibility: FRAGMENT, texture: { viewDimension: '3d' } },
      { binding: 3, visibility: FRAGMENT, sampler: {} },
      { binding: 4, visibility: FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: FRAGMENT, buffer: {} },
      { binding: 6, visibility: both, buffer: {} },
      ...[7, 8, 9].map((binding) => ({ binding, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' as const } })),
    ],
  })
  const layout = device.createPipelineLayout({ label: 'fittings', bindGroupLayouts: [own, world] })
  const vertex: GPUVertexState = {
    module, entryPoint: 'vs',
    buffers: [{
      arrayStride: INSTANCE_WORDS * 4, stepMode: 'instance',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'uint32' },
        { shaderLocation: 2, offset: 16, format: 'float32x4' },
        { shaderLocation: 3, offset: 32, format: 'uint32x4' },
      ],
    }],
  }
  const primitive: GPUPrimitiveState = { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' }
  const depthStencil: GPUDepthStencilState = { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' }
  const [plain, velocity] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'fittings', layout, vertex, primitive, depthStencil,
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'fittings-vel', layout, vertex, primitive, depthStencil,
      fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
    }, { warmPhase: 'first5m' }),
  ])
  return { own, world, plain, velocity }
}

/** Compiles both pipelines once per device and format, and makes no buffer. */
export async function warmFittingPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  await pipelinesFor(device, format)
}

function looksData(): Float32Array<ArrayBuffer> {
  const out = new Float32Array(LOOKS_FLOATS), stuff = materials()
  out.set(palette())
  for (let i = 0; i < 16; i++) {
    out.set([...stuff.subarray(i * 8, i * 8 + 3), 1], (256 + i) * 4)
    out.set([stuff[i * 8 + 4], stuff[i * 8 + 7]], (272 + i) * 4)
  }
  return out
}

export interface FittingsView {
  readonly stats: {
    readonly tier: FittingTier; readonly fittings: number; readonly instances: number
    readonly draws: number; readonly triangles: number; readonly uploads: number; readonly bufferBytes: number
  }
  prepare(to: Target, view: View, fittings: Fittings, world: FittingWorld, seconds: number, temporal?: OverlayTemporal): boolean
  record(pass: GPURenderPassEncoder): void
  warmDraw(
    encoder: GPUCommandEncoder,
    ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView },
    world: FittingWorld,
  ): boolean
  destroy(): void
}

export async function createFittingsView(device: GPUDevice, format: GPUTextureFormat, options?: { readonly tier?: FittingTier }): Promise<FittingsView> {
  const tier = options?.tier ?? 'desktop'
  const pipelines = await pipelinesFor(device, format)
  const { corners, ranges } = buildFittingTemplates()
  const layout = createFittingLayout(tier, ranges)

  const buffers: GPUBuffer[] = []
  let bufferBytes = 0
  const buffer = (label: string, size: number, usage: number, data?: Float32Array<ArrayBuffer>) => {
    const made = device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST })
    if (data) device.queue.writeBuffer(made, 0, data)
    buffers.push(made)
    bufferBytes += size
    return made
  }
  const templates = buffer('fittings-templates', corners.byteLength, GPUBufferUsage.STORAGE, corners)
  const instances = buffer('fittings-inst', layout.floats.byteLength, GPUBufferUsage.VERTEX)
  const uniforms = buffer('fittings-u', UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM)
  const looks = buffer('fittings-looks', LOOKS_FLOATS * 4, GPUBufferUsage.UNIFORM, looksData())
  const sampler = device.createSampler({
    label: 'fittings-aerial', magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge',
  })
  const ownGroup = device.createBindGroup({
    label: 'fittings-own', layout: pipelines.own,
    entries: [uniforms, looks, templates].map((made, binding) => ({ binding, resource: { buffer: made } })),
  })

  // A march without scene light has no depth to match: a zero closes the shader's gate.
  let blank: GPUTexture | null = null, blankView: GPUTextureView | null = null
  const none = () => {
    blank ??= device.createTexture({ label: 'fittings-no-scene-light', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    return blankView ??= blank.createView()
  }
  let bound: { parts: readonly (GPUBuffer | GPUTextureView)[]; group: GPUBindGroup } | null = null
  const worldGroup = (world: FittingWorld): GPUBindGroup => {
    const parts = [
      world.globals, world.shadeExtra, world.aerialView, world.sun.all, world.skySh, world.localLights.buffer,
      world.gtaoView ?? none(), world.giView ?? none(), world.vis1View ?? none(),
    ] as const
    if (!bound || parts.some((part, i) => part !== bound!.parts[i])) {
      const [globals, shadeExtra, aerial, sun, skySh, lights, gtao, gi, vis1] = parts
      bound = {
        parts,
        group: device.createBindGroup({
          label: 'fittings-world', layout: pipelines.world,
          entries: [
            { binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: shadeExtra } },
            { binding: 2, resource: aerial }, { binding: 3, resource: sampler }, { binding: 4, resource: sun },
            { binding: 5, resource: { buffer: skySh } }, { binding: 6, resource: { buffer: lights } },
            { binding: 7, resource: gtao }, { binding: 8, resource: gi }, { binding: 9, resource: vis1 },
          ],
        }),
      }
    }
    return bound.group
  }

  const data = new Float32Array(UNIFORM_FLOATS)
  let destroyed = false, from: Fittings | null = null, revision = -1, lastSeconds = NaN
  let fittingCount = 0, instanceCount = 0, triangles = 0, uploads = 0
  let ready: { group: GPUBindGroup; pipeline: GPURenderPipeline } | null = null

  const draw = (pass: GPURenderPassEncoder, pipeline: GPURenderPipeline, group: GPUBindGroup) => {
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, ownGroup)
    pass.setBindGroup(1, group)
    pass.setVertexBuffer(0, instances)
  }

  return {
    stats: {
      tier, bufferBytes,
      get fittings() { return fittingCount },
      get instances() { return instanceCount },
      get draws() { return instanceCount ? layout.batches.filter(b => b.count).length : 0 },
      get triangles() { return triangles },
      get uploads() { return uploads },
    },
    prepare(to, view, fittings, world, seconds, temporal) {
      ready = null
      if (destroyed) return false
      const next = fittings.pack()
      if (next !== revision || fittings !== from) {
        const laid = layout.lay(fittings)
        fittingCount = fittings.count
        instanceCount = laid.instances
        triangles = laid.triangles
        if (instanceCount) {
          device.queue.writeBuffer(instances, 0, layout.floats, 0, instanceCount * INSTANCE_WORDS)
          uploads++
        }
        // Only now: an upload that threw is tried again.
        revision = next
        from = fittings
      }
      const before = temporal?.prevView ?? null
      const previousSeconds = before && Number.isFinite(lastSeconds) ? lastSeconds : seconds
      lastSeconds = seconds
      if (!instanceCount) return false

      // The eye leaves the anchor in f64, so the shader only ever sees short distances.
      data.set([fittings.anchorX - view.eye[0], -view.eye[1], fittings.anchorZ - view.eye[2], view.tanHalf], 0)
      data.set(view.right, 4); data[7] = to.size[0] / Math.max(1, to.size[1])
      data.set(view.up, 8); data[11] = world.fineScale ?? 1
      data.set(view.forward, 12)
      data.fill(0, 16)
      if (before) {
        for (let k = 0; k < 3; k++) data[16 + k] = view.eye[k] - before.eye[k]
        data[19] = 1
        data.set(viewProjection({ ...before, eye: [0, 0, 0] }, temporal!.prevAspect, NEAR, FAR), 24)
      }
      data.set([temporal?.ndcJitter[0] ?? 0, temporal?.ndcJitter[1] ?? 0, seconds, previousSeconds], 20)
      device.queue.writeBuffer(uniforms, 0, data)
      ready = { group: worldGroup(world), pipeline: temporal?.writeVelocity ? pipelines.velocity : pipelines.plain }
      return true
    },
    record(pass) {
      if (destroyed || !ready) return
      draw(pass, ready.pipeline, ready.group)
      for (const batch of layout.batches) if (batch.count) pass.draw(batch.vertices, batch.count, 0, batch.first)
    },
    warmDraw(encoder, ctx, world) {
      if (destroyed) return false
      const group = worldGroup(world)
      for (const pipeline of [pipelines.velocity, pipelines.plain]) {
        const views = pipeline === pipelines.velocity ? [ctx.colorView, ctx.velocityView] : [ctx.colorView]
        const pass = encoder.beginRenderPass({
          label: pipeline === pipelines.velocity ? 'warmup-fittings-vel' : 'warmup-fittings',
          colorAttachments: views.map((view) => ({ view, loadOp: 'load', storeOp: 'store' })),
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        draw(pass, pipeline, group)
        pass.draw(3, 1)
        pass.end()
      }
      return true
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      ready = bound = from = null
      instanceCount = 0
      for (const made of buffers) made.destroy()
      blank?.destroy()
      blank = blankView = null
    },
  }
}
