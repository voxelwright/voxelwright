// Draws San Francisco's street lamps, stop signs and poles in their true shapes (#1450), from the list
// street-furniture.ts keeps: one vertex buffer of shapes (street-furniture-mesh.ts), one instance buffer, a draw call a
// shape and distance, inside the shared `overlay-tbdr` pass. Lit as a loose piece is (march.ts `shadePbr`, the sun's
// maps, lights.ts `evalLocalLights`), so a lamp stands in the same light as the wall behind it.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { GLOBALS, LIGHT, SUNLIT, VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { NIGHT_SURFACE_WGSL } from './march-shade-wgsl.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { LAMP, POLE, rotate, STOP, times, type Fallen, type Furniture, type Thing } from './street-furniture.ts'
import { armDrop, BLADES_AT, furnitureMesh, LAMP_LIGHT, LENS_DEPTH, MATTER, NOMINAL, paintAtlas, paintName, PLATE, plateLength, SHAPES, SIGN_HALF, VERTEX_WORDS, type Shape } from './street-furniture-mesh.ts'
import { getTextureCompressor } from './tex-compress.ts'
import type { Blade } from './street-names.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

/** An instance: foot and height; turn; the frame before's foot and lamp glow; its turn; how it is (fallen, plaque, crossarm's drop, its own number; of a street's name: fallen, its slot and what it has, its length, its own number); bornAt (s) for 0.25 s Bayer entrance fade (#1613). */
const INSTANCE_FLOATS = 21
const MOST = 2048
/** Room kept among them for what lies about (the solver keeps 48, core/src/bodies/knock.rs `lie_about`), each with two streets' names. */
const FALLEN = 64
const UNIFORM_FLOATS = 52
/** Near shapes to here, then far ones; gone past the last (cells). */
const NEAR_TO = 420, NEAR_PHONE = 220
/** The streets' names: a slot of the atlas each, in columns and rows; how far off they are printed and how far drawn; and how many are printed a frame. Slot 0 is a plate too far off to read. */
const NAME_COLUMNS = 4, NAME_ROWS = 16, SLOT_W = 512, SLOT_H = 96, NAME_LEVELS = 5
const READ_TO = 700, BLADES_TO = 1700, PRINTS = 3

export interface FurnitureWorld { globals: GPUBuffer; sunMap: GPUTextureView; localLights: GPUBuffer }
export interface FurnitureLight {
  /** How far the lamps are lit, 0 to 1, and how far the night's own colour has them (lights.ts `nightWeight`). */
  readonly lit: number
  readonly tint: readonly [number, number, number]
}
export interface FurnitureView {
  prepare(to: Target, view: View, world: FurnitureWorld, light: FurnitureLight, faced: GPUTextureView | null, temporal?: OverlayTemporal): boolean
  record(pass: GPURenderPassEncoder): void
  /** Queues what throws the sun's shadow near the eye, before the maps are made. */
  castShadows(into: DynamicShadows, eye: readonly number[]): number
  readonly stats: { drawn: number; near: number; vertices: number; uploads: number }
  /** The same shapes for the eye that looks through a portal (#1461), with instances and uniforms of its own: two eyes in one frame would write over each other. */
  beyond(): FurnitureWindow
  /** Exercises street-furniture velocity and colour pipelines on hidden warmup targets without mutating live instances (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView },
    world: FurnitureWorld,
  ): boolean
  destroy(): void
}
export interface FurnitureWindow {
  /** As the view's `prepare`, of what `seen` lets through, all of it standing. Nothing of the mover's lockstep, the fallen or their motion. */
  prepare(to: Target, view: View, world: FurnitureWorld, light: FurnitureLight, seen: (thing: Thing) => boolean): boolean
  record(pass: GPURenderPassEncoder): void
  destroy(): void
}

export const STREET_FURNITURE_WGSL = /* wgsl */ `
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
struct U {
  viewProj: mat4x4f,
  prevViewProj: mat4x4f,
  // From the list's own corner to the march's; how far the lamps are lit.
  shift: vec3f, lit: f32,
  tint: vec3f, hasPrev: f32,
  jitter: vec2f, pixel: f32, fadeTo: f32,
  eye: vec3f, clock: f32,
  textureScale: f32,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var atlasSamp: sampler;
@group(0) @binding(4) var names: texture_2d<f32>;
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var<uniform> localLights: LocalLights;
${SUNLIT}
${LIGHT}
${NIGHT_SURFACE_WGSL}
${localLightsEval()}

struct In {
  @location(0) at: vec3f,
  @location(1) radius: f32,
  @location(2) normalArm: vec4f,
  @location(3) colour: vec4f,
  @location(4) matter: vec4u,
  @location(5) uv: vec2f,
  @location(6) foot: vec4f,
  @location(7) turn: vec4f,
  @location(8) footWas: vec4f,
  @location(9) turnWas: vec4f,
  @location(10) how: vec4f,
  @location(11) bornAt: f32,
}
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) normal: vec3f,
  @location(2) colour: vec4f,
  @location(3) own: vec3f,
  @location(4) uv: vec2f,
  @location(5) @interpolate(flat) matter: vec4u,
  @location(6) @interpolate(flat) how: vec4f,
  @location(7) cur: vec3f,
  @location(8) was: vec3f,
  @location(9) @interpolate(flat) fade: f32,
}
fn turned(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }

@vertex fn vs(in: In) -> Out {
  let mat = in.matter.y;
  let stretch = f32(in.matter.z) / 255.0;
  let n = normalize(in.normalArm.xyz);
  var p = in.at;
  p.y += in.foot.w * stretch;
  if (in.normalArm.w > 0.5) { p.y -= in.how.z; }
  // What was under the pavement stays there when it breaks off.
  if (in.how.x > 0.5) { p.y = max(p.y, 0.0); }
  // A bar thinner than a pixel is drawn a pixel wide: a lamp down the street is a line and not a row of dots.
  let mid = turned(in.turn, p) + in.foot.xyz + u.shift;
  let away = max(distance(mid, u.eye), 1.0);
  if (in.radius > 0.0) { p += n * max(away * u.pixel * 0.62 - in.radius, 0.0); }
  // Keep the standing lamp's lit aperture at least a pixel deep, as for
  // the pole. A fallen lamp keeps its physical size as the light dies.
  if (mat == ${MATTER.lens}u && in.how.x < 0.5 && p.y < ${LAMP_LIGHT[1]}) {
    p.y -= in.footWas.w * max(away * u.pixel * 1.8 - ${LENS_DEPTH}, 0.0);
  }
  // What this one has not: its plaque, its transformer.
  let flags = u32(in.how.y + 0.5);
  if ((mat == ${MATTER.plaque}u && (flags & 1u) == 0u) || (mat == ${MATTER.can}u && (flags & 2u) == 0u)) { p = vec3f(0.0, -4.0, 0.0); }
  // A street's plate is as long as its name; the block's hangs over it where a house says which, and the finial over the upper.
  if (mat == ${MATTER.name}u) { p.z *= in.how.z; }
  if ((mat == ${MATTER.cap}u && (flags & 1u) == 0u) || (mat == ${MATTER.block}u && (flags & 2u) == 0u)) { p = vec3f(0.0, 1.0, 0.0); }
  let here = turned(in.turn, p) + in.foot.xyz + u.shift;
  let before = turned(in.turnWas, p) + in.footWas.xyz + u.shift;
  var out: Out;
  let clip = u.viewProj * vec4f(here, 1.0);
  let old = u.prevViewProj * vec4f(before, 1.0);
  out.pos = vec4f(clip.xy - u.jitter * clip.w, clip.zw);
  out.cur = clip.xyw;
  out.was = old.xyw;
  out.seen = here;
  out.normal = turned(in.turn, n);
  out.colour = vec4f(in.colour.rgb * in.colour.rgb, in.colour.a);
  // (A street's name is up its post: how.x is -1 standing, 2 fallen.)
  out.own = p + vec3f(0.0, select(0.0, 29.5, in.how.x < -0.5 || in.how.x > 1.5), 0.0);
  out.uv = in.uv;
  out.matter = in.matter;
  out.how = vec4f(in.how.xy, in.footWas.w, in.how.w);
  out.fade = select(1.0, clamp((u.clock - in.bornAt) * 4.0, 0.0, 1.0), in.bornAt > 0.0 && u.clock > 0.0);
  return out;
}

fn grain(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let h = vec4f(hashed(i), hashed(i + vec2i(1, 0)), hashed(i + vec2i(0, 1)), hashed(i + vec2i(1, 1)));
  return mix(mix(h.x, h.y, s.x), mix(h.z, h.w, s.x), s.y);
}
fn hashed(p: vec2i) -> f32 {
  var h = (u32(p.x) * 73856093u) ^ (u32(p.y) * 19349663u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}

// A sign's sheeting sends a lamp's light back to the lamp: a driver's own head lamps light it from far off.
fn returned(p: vec3f, n: vec3f, rd: vec3f) -> vec3f {
  var sum = vec3f(0.0);
  if (localLights.info.x == 0u) { return sum; }
  let masks = localLightMask(p);
  for (var word = 0u; word < 2u; word++) {
    var mask = select(masks.x, masks.y, word == 1u);
    while (mask != 0u) {
      let l = localLights.items[word * 32u + countTrailingZeros(mask)];
      mask &= mask - 1u;
      let to = l.posRange.xyz - p;
      let d2 = dot(to, to);
      let far = d2 * l.posRange.w;
      if (far >= 1.0 || l.dirCone.w <= -1.5) { continue; }
      let L = to * inverseSqrt(max(d2, 4.0));
      let c = clamp((dot(-L, l.dirCone.xyz) - l.dirCone.w) * l.colSpot.w, 0.0, 1.0);
      // Wider than a car's plate takes it: the eye is a car's height over its lamps and a chase view more.
      let back = exp((dot(L, -rd) - 1.0) * 34.0) * smoothstep(0.1, 0.5, dot(n, L));
      let win = 1.0 - far * far;
      sum += l.colSpot.rgb * (win * win * c * c * back / (1.0 + d2 * l.shape.x));
    }
  }
  return sum;
}

fn bayer4x4(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  let idx = (p.y << 2u) | p.x;
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[idx] + 0.5) * (1.0 / 16.0);
}

fn lit(in: Out) -> vec4f {
  let uvX = dpdx(in.uv) * u.textureScale;
  let uvY = dpdy(in.uv) * u.textureScale;
  let to = in.seen - u.eye;
  let dist = length(to);
  let rd = to / max(dist, 1e-3);
  let dither = bayer4x4(in.pos.xy);
  // Zero-cost 4x4 Bayer screen-door cross-fade: 0.25 s prop entrance + ~20 m (200 cells) outer dissolve (#1613).
  if (in.fade < 0.999 && dither > in.fade) { discard; }
  if (dist > u.fadeTo - 200.0 * dither) { discard; }
  let n = normalize(in.normal);
  let mat = in.matter.y;
  var albedo = in.colour.rgb;
  var rough = in.colour.a;
  var metal = f32(in.matter.x) / 255.0;
  var bright = vec3f(0.0);
  var face = false;
  // A pixel's width here, in cells: what is finer is left out.
  let wide = dist * u.pixel;
  let near = clamp(1.0 - wide * 2.2, 0.0, 1.0);
  let around = atan2(in.own.z, in.own.x);
  if (mat == ${MATTER.atlas}u || mat == ${MATTER.plaque}u) {
    let t = textureSampleGrad(atlas, atlasSamp, in.uv, uvX, uvY);
    face = t.r > 0.0 && metal < 0.3;
    albedo *= select(t.rgb * 1.45, t.rgb, face);
    // Rain has run down it and the top is dusty.
    albedo *= 1.0 - 0.1 * grain(vec2f(in.own.z * 5.0 + in.how.w * 40.0, in.own.y * 0.35));
  } else if ((mat == ${MATTER.name}u || mat == ${MATTER.block}u) && metal < 0.3) {
    let slot = u32(in.how.y + 0.5) / 4u;
    let grid = vec2f(${NAME_COLUMNS}.0, ${NAME_ROWS}.0);
    let cell = vec2f(f32(slot % ${NAME_COLUMNS}u), f32(slot / ${NAME_COLUMNS}u));
    let at = (cell + clamp(in.uv, vec2f(0.002, 0.01), vec2f(0.998, 0.99))) / grid;
    albedo = vec3f(textureSampleGrad(names, atlasSamp, at, uvX / grid, uvY / grid).r) * vec3f(0.80, 0.81, 0.78);
    albedo *= 1.0 - 0.14 * grain(vec2f(in.own.z * 3.0 + in.how.w * 40.0, in.own.y * 0.5));
    face = true;
  } else if (mat == ${MATTER.wood}u) {
    // Checks and long grain, darker to the ground where the creosote has sunk, grey where the sun has been.
    // (The grain wanders as it goes up, and a check is as long as it is: straight and even it was a striped pole.)
    let sway = grain(vec2f(around * 1.3 + in.how.w * 7.0, in.own.y * 0.045)) * 3.2;
    let along = select(vec2f(around * 7.0 + sway, in.own.y * 0.13 + around * 2.1), vec2f(in.own.y * 9.0 + in.own.z * 7.0, in.own.x * 0.22), abs(in.own.x) > 1.7);
    let long = grain(along + vec2f(in.how.w * 91.0, 0.0));
    let fine = grain(along * vec2f(3.7, 1.9) + vec2f(13.0, in.how.w * 57.0));
    albedo *= mix(1.0, 0.62 + 0.5 * long + 0.36 * fine, 0.35 + 0.65 * near);
    albedo *= 1.0 - 0.62 * smoothstep(0.80, 0.92, fine) * near * smoothstep(0.35, 0.6, long);
    albedo = mix(albedo, vec3f(dot(albedo, vec3f(0.34))) * vec3f(1.12, 1.06, 0.98), 0.45 * grain(vec2f(around * 1.7 + in.how.w * 23.0, in.own.y * 0.06)));
    albedo = mix(albedo, albedo * vec3f(0.62, 0.56, 0.5), smoothstep(14.0, 2.0, in.own.y) * 0.5);
  } else if (mat == ${MATTER.lens}u) {
    // Resolve individual diodes only when several pixels cover each one.
    // Light in the bevel is diffuse. Its vertices have no LED coordinates.
    let cell = in.uv * vec2f(14.0, 8.0);
    let dot2 = length(fract(cell) - 0.5);
    let resolved = select(1.0 - smoothstep(0.04, 0.12, wide), 0.0, all(in.uv == vec2f(0.0)));
    let led = mix(0.42, smoothstep(0.34, 0.16, dot2), resolved);
    albedo = mix(vec3f(0.33, 0.33, 0.31), vec3f(0.75, 0.62, 0.28), led * 0.8);
    bright = mix(u.tint, vec3f(1.0), 0.45) * (in.how.z * (15.0 + 60.0 * led));
  } else if (metal > 0.3 && in.own.y > -1.0 && mat < ${MATTER.name}u) {
    // Zinc's frost, faint, and the streaks under its joints.
    let spangle = grain(vec2f(around * 5.0, in.own.y * 1.3) + in.how.w * 31.0);
    albedo *= mix(1.0, 0.86 + 0.28 * spangle, 0.35 + 0.65 * near);
    rough = clamp(rough + (spangle - 0.5) * 0.16 * near, 0.2, 1.0);
    let rust = smoothstep(0.62, 0.95, grain(vec2f(around * 3.0 + in.how.w * 17.0, in.own.y * 0.8))) * smoothstep(3.2, 0.2, in.own.y);
    albedo = mix(albedo, vec3f(0.16, 0.07, 0.03), rust * 0.65);
    metal *= 1.0 - rust * 0.8;
  }
  let worldP = in.seen;
  var direct = max(dot(n, g.sun), 0.0);
  if (direct > 0.0) {
    let sunny = sunlit(worldP, n, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  // The pavement's own shade on the foot of it.
  let open = mix(0.55, 1.0, smoothstep(-0.2, 3.0, in.own.y + select(0.0, 6.0, in.how.x > 0.5)));
  var col = shadePbr(albedo, n, rd, g.sun, direct, open, rough, 0.0, metal);
  if (localLights.info.x > 0u) {
    col += evalLocalLights(worldP, n, rd, albedo, rough, 0.0, 0.0);
    if (face) { col += albedo * returned(worldP, n, rd) * 7.0; }
  }
  return vec4f(max(col, vec3f(0.0)) + bright, 1.0);
}
struct Moving { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f { return lit(in); }
@fragment fn fs_vel(in: Out) -> Moving {
  let col = lit(in);
  if (u.hasPrev < 0.5) { return Moving(col, vec2f(0.0)); }
  if (in.cur.z <= 1e-4 || in.was.z <= 1e-4) { return Moving(col, vec2f(2.0)); }
  let a = in.cur.xy / in.cur.z;
  let b = in.was.xy / in.was.z;
  return Moving(col, vec2f(b.x - a.x, a.y - b.y) * 0.5);
}
`

const mipmapped = (device: GPUDevice, w: number, h: number): GPUTexture => {
  const compressor = getTextureCompressor(device)
  // Sharp lettering/sign plates use 4x4 block compression (ASTC 4x4 on Apple Silicon, BC7 on desktop) for 4x VRAM savings.
  const spec = compressor.choose(w, h, true, 'detail')
  const levels = spec.mipLevelCount
  const tex = device.createTexture({
    label: 'street-furniture-atlas',
    size: [spec.width, spec.height],
    format: spec.format,
    mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (spec.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
  })
  const canvas = new OffscreenCanvas(w, h), ink = canvas.getContext('2d', { alpha: false })!
  ink.imageSmoothingQuality = 'high'
  paintAtlas(ink, w, h)
  // Each level is painted anew, not shrunk: letters stay letters a level further.
  for (let level = 0; level < levels; level++) {
    const lw = Math.max(1, spec.width >> level), lh = Math.max(1, spec.height >> level)
    if (level) {
      canvas.width = lw; canvas.height = lh
      const small = canvas.getContext('2d', { alpha: false })!
      paintAtlas(small, lw, lh)
    }
    if (spec.compressed) {
      const band = Math.max(spec.blockH, Math.floor(Math.max(spec.blockH, Math.floor(131_072 / Math.max(1, lw))) / spec.blockH) * spec.blockH)
      for (let y = 0; y < lh; y += band) {
        compressor.encodeBand(canvas, tex, spec, level, y, Math.min(band, lh - y))
      }
    } else {
      device.queue.copyExternalImageToTexture({ source: canvas }, { texture: tex, mipLevel: level }, [lw, lh])
    }
  }
  return tex
}

/** A thing of the list to draw, and which of its streets' names, if it is one. */
interface Standing { shape: Shape; thing: Thing; far: boolean; over: number; d: number }

/** The turn that lays a plate along its street, the block's houses at its +z. */
const alongStreet = (b: Blade): [number, number, number, number] => { const a = Math.atan2(b.toward[0], b.toward[1]) / 2; return [0, Math.sin(a), 0, Math.cos(a)] }

/** The streets' names as they are read near the eye: each printed once, and its place given up when another needs it. */
function createPrints(device: GPUDevice) {
  const w = NAME_COLUMNS * SLOT_W, h = NAME_ROWS * SLOT_H
  const texture = device.createTexture({ label: 'street-furniture-names', size: [w, h], format: 'r8unorm', mipLevelCount: NAME_LEVELS, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
  const canvas = new OffscreenCanvas(SLOT_W, SLOT_H), ink = canvas.getContext('2d', { alpha: false, willReadFrequently: true })!
  const keyOf = (b: Blade) => `${b.name}|${b.block}`
  const held = new Map<string, number>(), free = Array.from({ length: NAME_COLUMNS * NAME_ROWS - 1 }, (_, k) => k + 1)
  const print = (slot: number, paint: (w: number, h: number) => void) => {
    const x = (slot % NAME_COLUMNS) * SLOT_W, y = Math.floor(slot / NAME_COLUMNS) * SLOT_H
    for (let level = 0; level < NAME_LEVELS; level++) {
      const lw = SLOT_W >> level, lh = SLOT_H >> level
      paint(lw, lh)
      device.queue.copyExternalImageToTexture({ source: canvas }, { texture, mipLevel: level, origin: [x >> level, y >> level] }, [lw, lh])
    }
  }
  // Too far off to read: a plate's white with its print run together.
  print(0, (lw, lh) => { ink.fillStyle = '#e9eae4'; ink.fillRect(0, 0, lw, lh); ink.fillStyle = '#b4b5b0'; ink.fillRect(lw * 0.08, lh * 0.26, lw * 0.52, lh * 0.48) })
  return {
    texture,
    slot: (b: Blade): number => held.get(keyOf(b)) ?? 0,
    /** Prints what is wanted and not held, the first first, a few at a time: whether there is more to do. */
    want(blades: readonly Blade[]): boolean {
      const wanted = new Map(blades.slice(0, NAME_COLUMNS * NAME_ROWS - 1).map((b) => [keyOf(b), b]))
      let left = PRINTS
      for (const [key, b] of wanted) {
        if (held.has(key)) continue
        if (left-- === 0) return true
        let slot = free.pop()
        if (slot === undefined) for (const [old, s] of held) if (!wanted.has(old)) { held.delete(old); slot = s; break }
        if (slot === undefined) return false
        held.set(key, slot)
        print(slot, (lw, lh) => paintName(ink, 0, 0, lw, lh, b.name, b.block))
      }
      return false
    },
  }
}

export async function createFurnitureView(device: GPUDevice, format: GPUTextureFormat, from: Furniture, o: { phone?: boolean } = {}): Promise<FurnitureView> {
  const module = await shader(device, 'street-furniture', STREET_FURNITURE_WGSL)
  const own = device.createBindGroupLayout({
    label: 'street-furniture-own', entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    ],
  })
  const worldly = device.createBindGroupLayout({
    label: 'street-furniture-world', entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const layout = device.createPipelineLayout({ label: 'street-furniture', bindGroupLayouts: [own, worldly] })
  const buffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: VERTEX_WORDS * 4, attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32' },
        { shaderLocation: 2, offset: 16, format: 'snorm8x4' }, { shaderLocation: 3, offset: 20, format: 'unorm8x4' },
        { shaderLocation: 4, offset: 24, format: 'uint8x4' }, { shaderLocation: 5, offset: 28, format: 'unorm16x2' },
      ],
    },
    {
      arrayStride: INSTANCE_FLOATS * 4,
      stepMode: 'instance',
      attributes: [
        ...[0, 1, 2, 3, 4].map((k) => ({ shaderLocation: 6 + k, offset: 16 * k, format: 'float32x4' as const })),
        { shaderLocation: 11, offset: 80, format: 'float32' as const },
      ],
    },
  ]
  const pipelineOf = (moving: boolean) => createRenderPipelineAsync(device, {
    label: moving ? 'street-furniture-vel' : 'street-furniture', layout, vertex: { module, entryPoint: 'vs', buffers },
    fragment: { module, entryPoint: moving ? 'fs_vel' : 'fs', targets: moving ? [{ format }, { format: VELOCITY_FORMAT }] : [{ format }] },
    primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
  }, { warmPhase: 'first5m' })
  const [still, moving] = await Promise.all([pipelineOf(false), pipelineOf(true)])
  const mesh = furnitureMesh()
  const vertices = device.createBuffer({ label: 'street-furniture-mesh', size: mesh.words.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(vertices, 0, mesh.words)
  const atlas = mipmapped(device, o.phone ? 1024 : 2048, o.phone ? 512 : 1024)
  const sampler = device.createSampler({ label: 'street-furniture', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 })
  const atlasView = atlas.createView()
  const prints = createPrints(device), printsView = prints.texture.createView()
  const reach = o.phone ? 2600 : 5600, nearTo = o.phone ? NEAR_PHONE : NEAR_TO
  /** What one eye is drawn by: its instances, its uniforms and what stands within its reach. `through` is the eye that looks through a portal. */
  const eyeOf = (through: boolean) => {
    const instances = device.createBuffer({ label: 'street-furniture-inst', size: MOST * INSTANCE_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    const uniform = device.createBuffer({ label: 'street-furniture-u', size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const ownBindGroup = device.createBindGroup({ label: 'street-furniture-own', layout: own, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: atlasView }, { binding: 2, resource: sampler }, { binding: 4, resource: printsView }] })
    /** What a portal's eye is let see. */
    let seen: ((thing: Thing) => boolean) | null = null
    let world: (FurnitureWorld & { group: GPUBindGroup }) | null = null
    const worldGroup = (w: FurnitureWorld) => {
      if (!world || world.globals !== w.globals || world.sunMap !== w.sunMap || world.localLights !== w.localLights) {
        world = { ...w, group: device.createBindGroup({ label: 'street-furniture-world', layout: worldly, entries: [{ binding: 0, resource: { buffer: w.globals } }, { binding: 1, resource: w.sunMap }, { binding: 2, resource: { buffer: w.localLights } }] }) }
      }
      return world.group
    }

    const data = new Float32Array(MOST * INSTANCE_FLOATS), u = new Float32Array(UNIFORM_FLOATS)
    const stats = { drawn: 0, near: 0, vertices: 0, uploads: 0 }
    let corner = [0, 0, 0], listed = -1, listedAt = [Infinity, Infinity], standing: Standing[] = []
    let draws: { first: number; count: number; from: number; n: number }[] = []
    let group: GPUBindGroup | null = null, lightGroup: GPUBindGroup | null = null, withMotion = false, glowWas = -1, hadFallen = 0

    /** What stands within reach, each shape's near ones and then its far ones. */
    const truncatedTiles = new Set<string>()
    const drawnTiles = new Set<string>()
    const list = (eye: readonly number[]) => {
      listed = from.revision
      listedAt = [eye[0], eye[2]]
      corner = [Math.floor(eye[0] / 64) * 64, Math.floor(eye[1] / 64) * 64, Math.floor(eye[2] / 64) * 64]
      standing = []
      truncatedTiles.clear()
      drawnTiles.clear()
      for (const thing of from.things) {
        if (seen && !seen(thing)) continue
        // (What lies in this world stands, for all the page knows, in the one past a portal.)
        const d = Math.hypot(thing.x - eye[0], thing.z - eye[2]), down = !through && thing.down
        if (d > reach) {
          // Do NOT add `thing.tile` to `truncatedTiles` here (#1659): on phones, `reach` (260 m) is shorter
          // than an L0 tile's 353 m diagonal, so a pole at the far corner of the car's own tile has `d > reach`
          // while every nearby pole is uploaded. Poisoning `truncatedTiles` caused `markUploaded` to toggle the
          // player's current tile off/on asynchronously against the mover (ghosting visible poles and raising
          // false `invisible_hit` races). Tiles whose props are ALL outside `reach` stay absent from `drawnTiles`,
          // so `markUploaded` still keeps them locked.
          continue
        }
        const far = d > nearTo, put = (shape: Shape, over = -1) => standing.push({ shape, thing, far, over, d })
        if (thing.what === LAMP) {
          if (d < 1600) put('lampFoot')
          if (!down) put('lamp')
          else if (!far) put('torn')
        } else if (thing.what === STOP) {
          if (!down) {
            if (d < 3200) put('stop')
            if (d < BLADES_TO) for (let k = 0; k < (thing.blades?.length ?? 0); k++) put('blade', k)
          } else if (!far) put('stopStub')
        } else if (!down) put(thing.what === POLE ? 'pole' : 'steelPole')
        else if (!far) put('poleStub')
      }
      const maxStanding = MOST - FALLEN * 3
      if (standing.length > maxStanding) {
        // Keep the nearest poles/lamps inside the cap so close collision-relevant props always upload first (#1613).
        // Only lock tiles whose dropped standing props sit within 120 m (`1200` cells) so distant overflow never
        // un-readies the player's active tile mid-step (#1659).
        standing.sort((a, b) => a.d - b.d)
        for (let i = maxStanding; i < standing.length; i++) {
          const t = standing[i].thing
          if (!t.down && t.tile && standing[i].d <= 1200) truncatedTiles.add(t.tile)
        }
        standing.length = maxStanding
      }
      for (let i = 0; i < standing.length; i++) {
        const t = standing[i].thing
        if (t.tile) drawnTiles.add(t.tile)
      }
      const order = (s: { shape: Shape; far: boolean }) => SHAPES.indexOf(s.shape) * 2 + (s.far ? 1 : 0)
      standing.sort((a, b) => order(a) - order(b))
      // The names near enough to read, the nearest first, and those of signs that lie about. Only the page's own eye has
      // them printed: a portal's reads those that are there.
      if (through) return
      const read: Blade[] = []
      for (const f of from.fallen.values()) if (f.thing.blades) read.push(...f.thing.blades)
      for (const s of standing.filter((s) => s.over >= 0 && s.d < READ_TO).sort((a, b) => a.d - b.d)) read.push(s.thing.blades![s.over])
      if (prints.want(read)) listed = -1
    }
    const write = (i: number, foot: readonly number[], turn: readonly number[], was: readonly number[], turnWas: readonly number[], thing: Thing, glow: number, down: boolean) => {
      const at = i * INSTANCE_FLOATS, wood = thing.what === POLE
      const nominal = thing.what === LAMP ? NOMINAL.lamp : thing.what === STOP ? NOMINAL.stop : NOMINAL.pole
      data.set([foot[0] - corner[0], foot[1] - corner[1], foot[2] - corner[2], thing.high - nominal, ...turn, was[0] - corner[0], was[1] - corner[1], was[2] - corner[2], glow, ...turnWas], at)
      data[at + 16] = down ? 1 : 0
      data[at + 17] = (thing.allWay ? 1 : 0) | (wood && thing.own > 0.68 && thing.high > 84 ? 2 : 0)
      data[at + 18] = armDrop(thing.high)
      data[at + 19] = thing.own
      data[at + 20] = down ? 0 : thing.bornAt
    }
    /** A street's name: along its street, at its height up the post. */
    const writeBlade = (i: number, thing: Thing, k: number, foot: readonly number[], turn: readonly number[], was: readonly number[], turnWas: readonly number[], down: boolean) => {
      const b = thing.blades![k], at = i * INSTANCE_FLOATS
      data.set([foot[0] - corner[0], foot[1] - corner[1], foot[2] - corner[2], 0, ...turn, was[0] - corner[0], was[1] - corner[1], was[2] - corner[2], 0, ...turnWas], at)
      data[at + 16] = down ? 2 : -1
      data[at + 17] = prints.slot(b) * 4 + (k === thing.blades!.length - 1 ? 1 : 0) + (b.block ? 2 : 0)
      data[at + 18] = plateLength(b.name)
      data[at + 19] = thing.own
      data[at + 20] = down ? 0 : thing.bornAt
    }
    const shapeOf = (thing: Thing): Shape => (thing.what === LAMP ? 'lamp' : thing.what === STOP ? 'stop' : thing.what === POLE ? 'pole' : 'steelPole')

    return {
      stats,
      see(may: (thing: Thing) => boolean) { seen = may },
      prepare(to: Target, view: View, w: FurnitureWorld, light: FurnitureLight, temporal?: OverlayTemporal): boolean {
        const eye = view.eye
        const moved = Math.hypot(eye[0] - listedAt[0], eye[2] - listedAt[1]) > 60
        // A portal's window moves, and is drawn for a few seconds after a step: it lists anew each frame.
        const relist = through || listed !== from.revision || moved
        if (relist) list(eye)
        const fallen: Fallen[] = []
        if (!through) for (const f of from.fallen.values()) if (f.piece.cell && Math.hypot(f.piece.pos[0] - eye[0], f.piece.pos[2] - eye[2]) < reach && fallen.length < FALLEN) fallen.push(f)
        const glow = light.lit
        if (relist || glow !== glowWas) {
          for (let i = 0; i < standing.length; i++) {
            const { thing, over } = standing[i], foot = [thing.x, thing.top, thing.z], turn = [0, thing.turnY, 0, thing.turnW]
            if (over >= 0) {
              const up = [thing.x, thing.top + BLADES_AT[over], thing.z], q = alongStreet(thing.blades![over])
              writeBlade(i, thing, over, up, q, up, q, false)
            } else write(i, foot, turn, foot, turn, thing, glow, false)
          }
          if (standing.length) device.queue.writeBuffer(instances, 0, data, 0, standing.length * INSTANCE_FLOATS)
          // (What the mover may collide with goes by what the page's own eye has, and no other.)
          if (!through) from.markUploaded(truncatedTiles, drawnTiles)
          stats.uploads++
          glowWas = glow
        }
        if (relist || fallen.length || hadFallen) {
          draws = []
          for (let i = 0; i < standing.length;) {
            const { shape, far } = standing[i]
            let n = 1
            while (i + n < standing.length && standing[i + n].shape === shape && standing[i + n].far === far) n++
            const [first, count] = mesh.ranges[shape][far ? 1 : 0]
            draws.push({ first, count, from: i, n })
            i += n
          }
        }
        let i = standing.length
        for (const f of fallen) {
          const foot = from.foot(f), turn = from.turn(f), seen = f.was.set
          write(i, foot, turn, seen ? f.was.pos : foot, seen ? f.was.rot : turn, f.thing, f.thing.what === LAMP ? from.dying(f) * glow : 0, true)
          const far = Math.hypot(foot[0] - eye[0], foot[2] - eye[2]) > nearTo, [first, count] = mesh.ranges[shapeOf(f.thing)][far ? 1 : 0]
          draws.push({ first, count, from: i, n: 1 })
          i++
          // The streets' names go with their post: `rot` is the body's own turn, from how it stood.
          for (let k = 0; k < Math.min(2, f.thing.blades?.length ?? 0); k++) {
            const un = [0, -f.thing.turnY, 0, f.thing.turnW], q = alongStreet(f.thing.blades![k]), up = [0, BLADES_AT[k], 0], lift = (p: readonly number[], r: readonly number[]) => { const o = rotate(r, up); return [p[0] + o[0], p[1] + o[1], p[2] + o[2]] }
            const rot = times(times(turn, un), q), rotWas = seen ? times(times(f.was.rot, un), q) : rot
            writeBlade(i, f.thing, k, lift(foot, turn), rot, seen ? lift(f.was.pos, f.was.rot) : lift(foot, turn), rotWas, true)
            const [from0, n] = mesh.ranges.blade[far ? 1 : 0]
            draws.push({ first: from0, count: n, from: i, n: 1 })
            i++
          }
          f.was.pos = foot; f.was.rot = times([0, 0, 0, 1], turn); f.was.set = true
        }
        if (fallen.length) device.queue.writeBuffer(instances, standing.length * INSTANCE_FLOATS * 4, data, standing.length * INSTANCE_FLOATS, (i - standing.length) * INSTANCE_FLOATS)
        hadFallen = fallen.length
        stats.drawn = i
        stats.near = draws.length
        stats.vertices = draws.reduce((s, d) => s + d.count * d.n, 0)
        if (!i) return false
        // The march's own corner, for its sun maps and its lights.
        const anchor: [number, number, number] = [Math.floor(eye[0] / 64) * 64, Math.floor(eye[1] / 64) * 64, Math.floor(eye[2] / 64) * 64]
        const of = (v: View): View => ({ ...v, eye: [v.eye[0] - anchor[0], v.eye[1] - anchor[1], v.eye[2] - anchor[2]] })
        u.set(viewProjection(of(view), to.size[0] / Math.max(1, to.size[1]), NEAR, FAR), 0)
        if (temporal?.prevView) u.set(viewProjection(of(temporal.prevView), temporal.prevAspect, NEAR, FAR), 16)
        u[32] = corner[0] - anchor[0]; u[33] = corner[1] - anchor[1]; u[34] = corner[2] - anchor[2]; u[35] = light.lit
        u[36] = light.tint[0]; u[37] = light.tint[1]; u[38] = light.tint[2]; u[39] = temporal?.prevView ? 1 : 0
        u[40] = temporal?.ndcJitter[0] ?? 0; u[41] = temporal?.ndcJitter[1] ?? 0; u[42] = (2 * view.tanHalf) / Math.max(1, to.size[1]); u[43] = reach
        u[44] = eye[0] - anchor[0]; u[45] = eye[1] - anchor[1]; u[46] = eye[2] - anchor[2]; u[47] = from.clock
        u[48] = temporal?.textureScale ?? 1
        device.queue.writeBuffer(uniform, 0, u)
        group = ownBindGroup
        lightGroup = worldGroup(w)
        withMotion = Boolean(temporal?.writeVelocity)
        return true
      },
      record(pass: GPURenderPassEncoder) {
        if (!group || !lightGroup) return
        pass.setPipeline(withMotion ? moving : still)
        pass.setBindGroup(0, group)
        pass.setBindGroup(1, lightGroup)
        pass.setVertexBuffer(0, vertices)
        pass.setVertexBuffer(1, instances)
        for (const d of draws) pass.draw(d.count, d.n, d.first, d.from)
      },
      warmDraw(
        encoder: GPUCommandEncoder,
        ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView },
        w: FurnitureWorld,
      ) {
        const wGroup = worldGroup(w)
        const velPass = encoder.beginRenderPass({
          label: 'warmup-street-furniture-vel',
          colorAttachments: [
            { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
            { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
          ],
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        velPass.setPipeline(moving)
        velPass.setBindGroup(0, ownBindGroup)
        velPass.setBindGroup(1, wGroup)
        velPass.setVertexBuffer(0, vertices)
        velPass.setVertexBuffer(1, instances)
        velPass.draw(3, 1)
        velPass.end()
        const colPass = encoder.beginRenderPass({
          label: 'warmup-street-furniture',
          colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        colPass.setPipeline(still)
        colPass.setBindGroup(0, ownBindGroup)
        colPass.setBindGroup(1, wGroup)
        colPass.setVertexBuffer(0, vertices)
        colPass.setVertexBuffer(1, instances)
        colPass.draw(3, 1)
        colPass.end()
        return true
      },
      destroy() { instances.destroy(); uniform.destroy() },
    }
  }
  const mine = eyeOf(false), windows = new Set<ReturnType<typeof eyeOf>>()

  return {
    stats: mine.stats,
    prepare: (to, view, w, light, _faced, temporal) => mine.prepare(to, view, w, light, temporal),
    record: mine.record,
    warmDraw: mine.warmDraw,
    castShadows(into, eye) {
      let n = 0
      const box = (foot: readonly number[], q: readonly number[], mid: readonly [number, number, number], half: readonly [number, number, number], tilt?: readonly number[]) => {
        const o = rotate(q, mid), r = tilt ? times(q, tilt) : q
        if (into.addBoxCasterRaw(foot[0] + o[0], foot[1] + o[1], foot[2] + o[2], half[0], half[1], half[2], r[0], r[1], r[2], r[3])) n++
      }
      const cast = (thing: Thing, foot: readonly number[], q: readonly number[]) => {
        const high = thing.high
        if (thing.what === LAMP) {
          box(foot, q, [0, high / 4, 0], [0.86, high / 4, 0.86])
          box(foot, q, [0, high * 0.75, 0], [0.66, high / 4, 0.66])
          box(foot, q, [3, 81.8, 0], [4.4, 0.34, 0.34], ARM_LOW)
          box(foot, q, [9.4, 84.6, 0], [3.8, 0.32, 0.32], ARM_HIGH)
          box(foot, q, [15.6, 85.1, 0], [3.1, 0.5, 1.5])
        } else if (thing.what === STOP) {
          box(foot, q, [0, high / 2 + 1, 0], [0.3, high / 2 + 1, 0.3])
          box(foot, q, [0.46, 25, 0], [0.06, SIGN_HALF, SIGN_HALF * 0.42])
          box(foot, q, [0.46, 25, 0], [0.06, SIGN_HALF * 0.42, SIGN_HALF])
          box(foot, q, [0.46, 25, 0], [0.06, SIGN_HALF * 0.72, SIGN_HALF * 0.72])
          if (thing.blades?.length) box(foot, q, [0, 33.4, 0], [0.3, 4.2, 0.3])
          for (let k = 0; k < (thing.blades?.length ?? 0); k++) {
            const b = thing.blades![k]
            box(foot, q, [0, BLADES_AT[k] + 1.5, 0], [0.4, PLATE.h / 2, (PLATE.w / 2) * plateLength(b.name)], times([0, -thing.turnY, 0, thing.turnW], alongStreet(b)))
          }
        } else {
          box(foot, q, [0, high / 4, 0], [1.4, high / 4, 1.4])
          box(foot, q, [0, high * 0.75, 0], [1.1, high / 4, 1.1])
          if (thing.what === POLE) box(foot, q, [0, high - armDrop(high), 1.5], [12, 0.58, 0.46])
        }
      }
      for (const thing of from.things) {
        if (thing.down || Math.abs(thing.x - eye[0]) > 1250 || Math.abs(thing.z - eye[2]) > 1250) continue
        if (thing.what === STOP && Math.abs(thing.x - eye[0]) + Math.abs(thing.z - eye[2]) > 900) continue
        cast(thing, [thing.x, thing.top, thing.z], [0, thing.turnY, 0, thing.turnW])
      }
      for (const f of from.fallen.values()) if (f.piece.cell && Math.abs(f.piece.pos[0] - eye[0]) < 1250 && Math.abs(f.piece.pos[2] - eye[2]) < 1250) cast(f.thing, from.foot(f), from.turn(f))
      return n
    },
    beyond() {
      const window = eyeOf(true)
      windows.add(window)
      return {
        prepare(to, view, w, light, seen) { window.see(seen); return window.prepare(to, view, w, light) },
        record: window.record,
        destroy() { if (windows.delete(window)) window.destroy() },
      }
    },
    destroy() {
      for (const eye of [mine, ...windows]) eye.destroy()
      windows.clear()
      vertices.destroy(); atlas.destroy(); prints.texture.destroy()
    },
  }
}

const about = (z: number): [number, number, number, number] => [0, 0, Math.sin(z / 2), Math.cos(z / 2)]
const ARM_LOW = about(0.78), ARM_HIGH = about(0.2)
