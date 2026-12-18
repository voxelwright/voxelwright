// Flat faces that show a picture (#450): the screen of a digital billboard and the banner a plane tows. A face is a
// rectangle in the world with words, an image or a video on it (signs.ts `Content`), drawn over the marched picture
// and tested against its depth, as bodies are (pieces.ts).
//
// A billboard's screen is a panel of LEDs (`leds`: how many across and up): its picture is drawn at one pixel an LED,
// and each LED is a round lamp on a dark ground, seen as such from near and as the picture from far (the lamps give
// way to their mean as an LED grows smaller than two pixels of the picture, so nothing shimmers). It is lit of
// itself, by night as by day and under any sky, and by night it says so in the picture's alpha, which is what the
// last pass spreads into a glow (glow.ts). A banner is cloth: lit by the day and dulled by cloud, as a wall is, and by night by a lamp of its own (`least`).
// A screen is in tiles: one whose cells behind it are gone shows nothing, so a board broken by any tool has a hole in
// its picture where the hole in it is (boards.ts says which).
import { DEPTH, offscreen, shader, type Gpu, type Offscreen, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import type { Content } from './signs.ts'
import { paintGround, signPainter, type SignPainter, type SignWork } from './sign-paint.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

const SEGMENTS = 16
const CODE = /* wgsl */ `
struct U {
  right: vec3f, tanHalf: f32,
  up: vec3f, aspect: f32,
  forward: vec3f, time: f32,
  // Its middle from the eye, half its width and half its height as vectors (cells).
  at: vec3f, lit: f32,
  hu: vec3f, wave: f32,
  hv: vec3f, push: f32,
  // Which tiles show (a bit each, across then up from the lower left), how many across and up, and 1 if it reads from both sides.
  mask: u32, cols: u32, rows: u32, both: u32,
  // How many LEDs across and up (0: cloth), how far its picture glows by night, and helical ribbon twist (rad).
  leds: vec2f, glow: f32, twist: f32,
  // Midpoint 3D bow offset for trailing cloth along curved flight maneuvers (cells).
  bend: vec3f, pad: f32,
  ndcJitter: vec2f, feedMode: u32, pad1: f32,
  feedUV: vec2f, sceneSize: vec2f,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var picture: texture_2d<f32>;
@group(0) @binding(2) var smooth_: sampler;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) front: f32 }
const NEAR = 1.0;
const FAR = 100000.0;
@vertex fn vs(@builtin(vertex_index) v: u32) -> Out {
  let s = f32(v >> 1u) / ${SEGMENTS}.0;
  let t = f32(v & 1u);
  let rawN = cross(u.hu, u.hv);
  let baseN = rawN / max(length(rawN), 1e-5);
  let angle = u.twist * (s - 0.5);
  let hvRot = u.hv * cos(angle) + baseN * (length(u.hv) * sin(angle));
  let segN = cross(u.hu, hvRot);
  let n = segN / max(length(segN), 1e-5);
  // Cloth: held at its leading edge, bows smoothly along curved flight trails, twists with roll, and waves more the further along.
  var p = u.at + u.hu * (2.0 * s - 1.0) + u.bend * (4.0 * s * (1.0 - s)) + hvRot * (2.0 * t - 1.0) + n * u.wave * s * sin(s * 9.0 - u.time * 3.0);
  // A little towards the eye in depth, more from far off: its housing's cells are coarser there than the gap in front of them.
  // Keep x, y and w at the true point so screen alignment and far-model depth occlusion stay exact.
  let d = dot(p, u.forward);
  let dz = max(NEAR + 0.01, d - u.push);
  let clip = vec4f(dot(p, u.right) / (u.tanHalf * u.aspect), dot(p, u.up) / u.tanHalf, NEAR * d / dz, d);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.uv = vec2f(s, t);
  out.front = select(0.0, 1.0, dot(baseN, u.at) < 0.0);
  return out;
}
fn evalFs(in: Out) -> vec4f {
  // Compute derivatives in uniform control flow before any discard (#262 CarPlay crisp mipmapping).
  let across = select(1.0 - in.uv.x, in.uv.x, in.front > 0.5);
  let at = vec2f(across, 1.0 - in.uv.y);
  let dAtX = dpdx(at);
  let dAtY = dpdy(at);
  if (in.front < 0.5 && u.both == 0u) { discard; }
  let tile = min(vec2u(in.uv * vec2f(f32(u.cols), f32(u.rows))), vec2u(u.cols - 1u, u.rows - 1u));
  if (((u.mask >> (tile.y * u.cols + tile.x)) & 1u) == 0u) { discard; }
  if (u.feedMode != 0u) {
    var uv = at;
    if (u.feedMode == 2u) { uv = in.pos.xy / u.sceneSize + u.ndcJitter * vec2f(0.5, -0.5); }
    if (u.feedUV.x < 0.0) { uv.x = 1.0 - uv.x; }
    let extent = abs(u.feedUV);
    let halfTexel = 0.5 / vec2f(textureDimensions(picture));
    return vec4f(textureSampleLevel(picture, smooth_, clamp(uv * extent, halfTexel, extent - halfTexel), 0.0).rgb, 1.0);
  }
  if (u.leds.x < 1.0) {
    let c = textureSampleGrad(picture, smooth_, at, dAtX, dAtY);
    if (c.a < 0.5) { discard; }
    let lin = pow(max(c.rgb, vec3f(0.0)), vec3f(2.2));
    // Linear HDR radiance: cloth matches sunlit walls by day and dims naturally at night; glowing logos/faces lift into bloom.
    return vec4f(lin * pow(max(u.lit, 0.0), 1.7) * (1.55 + u.glow * 14.0), 1.0);
  }
  // LEDs: the one this pixel is on, its colour from its middle, and how far from its middle the pixel is.
  let grid = at * u.leds;
  let small = max(length(dAtX * u.leds), length(dAtY * u.leds));
  let led = pow(max(textureSampleLevel(picture, smooth_, (floor(grid) + 0.5) / u.leds, 0.0).rgb, vec3f(0.0)), vec3f(2.2));
  let lamp = 1.0 - smoothstep(0.26, 0.47, length(fract(grid) - 0.5));
  // From far the picture itself, as bright as its lamps and the dark between them come to together.
  let far = smoothstep(0.22, 0.6, small);
  let near = led * (0.035 + lamp * 1.9);
  let avg = pow(max(textureSampleLevel(picture, smooth_, at, 0.0).rgb, vec3f(0.0)), vec3f(2.2));
  let c = mix(near, avg, far) * u.lit * (1.5 + u.glow * 16.0);
  return vec4f(c, 1.0);
}
struct ScreenVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f { return evalFs(in); }
@fragment fn fs_vel(in: Out) -> ScreenVelOut { return ScreenVelOut(evalFs(in), vec2f(2.0, 2.0)); }
`

// A face hung on a wall (placements.ts) is lit as the wall is: by the sun on its own side, the sky, and its own lamps.
// That is a shader of its own with a longer uniform block, built only for who asks, so that a city without placements
// runs the screens' shader as it is above. Each change is `[after this, add this]`, and `litCode` fails where the text
// it follows is gone.
const LIT: readonly (readonly [string, string])[] = [
  ['  feedUV: vec2f, sceneSize: vec2f,\n', '  sun: vec3f, mode: u32,\n  lightParams: vec4f,\n'],
  ['@location(1) @interpolate(flat) front: f32', ', @location(2) @interpolate(flat) normal: vec3f'],
  ['  out.front = select(0.0, 1.0, dot(baseN, u.at) < 0.0);\n', '  out.normal = baseN;\n'],
  ['    let lin = pow(max(c.rgb, vec3f(0.0)), vec3f(2.2));\n', /* wgsl */ `    if (u.mode != 0u) {
      let n = select(-in.normal, in.normal, in.front > 0.5);
      let day = u.lightParams.x;
      let dull = u.lightParams.y;
      let nightL = u.lightParams.z;
      let lamps = max(1.0, u.lightParams.w);
      let ndotl = max(0.0, dot(n, u.sun));
      // Calibrated to the engine's linear HDR wall radiance (AgX exposure 0.43):
      // shaded print matches shaded plaster walls (~0.65 irrad), sunlit print matches sunlit walls (~1.9 irrad), never blooming by day.
      let sunIrrad = vec3f(1.02, 0.95, 0.84) * (1.25 * ndotl * day * (1.0 - 0.72 * dull));
      let skyHem = mix(vec3f(0.58, 0.56, 0.54), vec3f(0.62, 0.72, 0.88), 0.5 + 0.5 * n.y);
      let ambIrrad = skyHem * (0.95 * day * (1.0 - 0.25 * dull));
      let nightAmb = vec3f(0.055, 0.072, 0.115) * (1.0 - day);
      var col = lin * 0.82 * (sunIrrad + ambIrrad + nightAmb);
      if (u.mode == 2u) {
        let down = clamp(1.0 - in.uv.y, 0.0, 1.0);
        let phase = fract(in.uv.x * lamps) - 0.5;
        let cone = 0.62 + 0.38 * exp(-(phase * phase) * (7.5 / (0.30 + down)));
        let falloff = 1.0 / (0.55 + 1.20 * down * down);
        col += lin * 0.82 * vec3f(1.0, 0.86, 0.66) * (1.28 * nightL * cone * falloff);
      } else if (u.mode == 3u) {
        let edge = smoothstep(0.0, 0.07, in.uv.x) * smoothstep(0.0, 0.07, 1.0 - in.uv.x)
                 * smoothstep(0.0, 0.07, in.uv.y) * smoothstep(0.0, 0.07, 1.0 - in.uv.y);
        let diff = 0.76 + 0.24 * edge;
        col += lin * vec3f(0.98, 0.96, 0.90) * ((0.08 * day + 1.45 * nightL) * diff);
      }
      return vec4f(col, 1.0);
    }
`],
]
function litCode(): string {
  return LIT.reduce((code, [after, add]) => {
    if (!code.includes(after)) throw new Error(`the screens' shader has no ${after}`)
    return code.replace(after, () => after + add)
  }, CODE)
}
/** Where the sun stands for a lit face when the page does not say. */
const SUN: readonly [number, number, number] = [0.55, 0.72, 0.42]

export interface Style { /** Its ground and its letters, CSS colours; a second ground makes it a wash from the first, left to right. */ ground: string; ink: string; ground2?: string; /** Lit of itself (a screen), or by the day (cloth). */ glows: boolean; /** Cloth: the least light it has, 0 to 1, as a lamp on it gives by night. */ least?: number; /** Lit of itself: how much of a screen's glow by night it has (1 where not said), how bright it is by night (dim, 1) and by day (day, 1). */ glow?: number; dim?: number; day?: number; /** Physical placement face lighting mode: 'printed' (daylight only), 'front' (daylight + night floodlamps), 'back' (softly backlit shelter/kiosk panel). */ surface?: 'printed' | 'front' | 'back'; /** Number of overhead front-light fixtures across the width (for 'front' surface). */ lamps?: number }

export type CameraKind = 'rear-view' | 'left-mirror' | 'right-mirror' | 'dashcam' | 'backup' | 'security' | 'drone' | 'phone-director'
export interface CameraDescriptor {
  /** Stable per source. Include the entity id if multiple cameras of the same kind can coexist. */
  readonly id: string
  readonly kind: CameraKind
  readonly view: View
  readonly scale: 0.35 | 0.4 | 0.5
  /** Width divided by height for a physical display. Scene-projected mirrors inherit the reference aspect. */
  readonly aspect?: number
  /** Maximum update frequency, measured in wall-clock milliseconds between captures. */
  readonly intervalMs: number
  readonly projection?: 'surface' | 'scene'
  readonly mirrorX?: boolean
  /** World plane [normal, dot(normal, point)] in cells. Keep the side the normal points into. */
  readonly clip?: readonly [number, number, number, number]
}

export function worldCamera(kind: 'security' | 'drone' | 'phone-director', id: string, view: View): CameraDescriptor {
  return { id, kind, view, scale: kind === 'security' ? 0.35 : 0.5, intervalMs: kind === 'security' ? 100 : 50 }
}

/** The latest encoded frame. Resolve it again after capture, resize, or release. */
export interface CameraFeed {
  readonly view: GPUTextureView
  readonly uvScale: readonly [number, number]
  readonly projection?: CameraDescriptor['projection']
  readonly mirrorX?: boolean
}

/** Shared lazy color/depth targets. The budget counts retained backing pixels across all feeds. */
export function cameraFeeds(gpu: Gpu, { maxFeeds = 8, maxPixels = 2 * 1024 * 1024, maxFeedPixels = Math.floor(maxPixels / Math.min(maxFeeds || 1, 4)) } = {}) {
  interface Slot { target: Offscreen; feed: CameraFeed | null; last: number }
  const held = new Map<string, Slot>()
  const limit = gpu.device.limits.maxTextureDimension2D
  const area = (size: readonly [number, number]) => size[0] * size[1]
  let allocated = 0
  return {
    get allocatedPixels() { return allocated },
    read(id: string): CameraFeed | null { return held.get(id)?.feed ?? null },
    /**
     * Refresh one visible feed when due. `reference` uses the main viewport for projected mirrors and the
     * destination surface's aspect for other feeds. Return true from render after encoding its passes. Feed
     * passes must omit their own display surface and use independent uniforms or separate submissions.
     */
    capture(camera: CameraDescriptor, nowMs: number, reference: readonly [number, number], render: (to: Offscreen, camera: CameraDescriptor) => boolean): boolean {
      let slot = held.get(camera.id)
      if ((slot && nowMs - slot.last < camera.intervalMs) || (!slot && held.size >= maxFeeds)) return false
      if (!Number.isFinite(nowMs) || reference.some(n => !Number.isFinite(n) || n <= 0)) return false
      const previous = slot?.target.allocSize ?? [0, 0]
      const remaining = Math.min(maxFeedPixels, Math.floor(maxPixels - allocated + area(previous)))
      if (remaining < 1) return false
      const aspect = camera.aspect ?? reference[0] / reference[1]
      if (!Number.isFinite(aspect) || aspect <= 0) return false
      const wide = Math.min(reference[0], reference[1] * aspect) * camera.scale
      const high = wide / aspect
      let factor = Math.min(1, limit / wide, limit / high, Math.sqrt(remaining / wide / high))
      const dimensions = (): [number, number] => [Math.max(1, Math.floor(wide * factor)), Math.max(1, Math.floor(high * factor))]
      let size = dimensions()
      if (slot && Math.max(size[0], previous[0]) * Math.max(size[1], previous[1]) > remaining) {
        factor = Math.min(factor, previous[0] / wide, previous[1] / high)
        size = dimensions()
      }
      if (area(size) > remaining) return false
      if (!slot) {
        slot = { target: offscreen(gpu, size, gpu.sceneFormat), feed: null, last: -Infinity }
        held.set(camera.id, slot)
        allocated += area(slot.target.allocSize)
      } else if (slot.target.resize(size)) {
        allocated += area(slot.target.allocSize) - area(previous)
        slot.feed = null
      }
      if (!render(slot.target, camera)) return false
      slot.last = nowMs
      slot.feed = { view: slot.target.color, uvScale: slot.target.uvScale, projection: camera.projection, mirrorX: camera.mirrorX }
      return true
    },
    release(id: string) {
      const slot = held.get(id)
      if (!slot) return
      held.delete(id)
      allocated -= area(slot.target.allocSize)
      slot.target.destroy()
    },
    destroy() {
      for (const slot of held.values()) slot.target.destroy()
      held.clear()
      allocated = 0
    },
  }
}

export interface Screen {
  /** Its middle in the world's cells, and half its width and half its height as vectors: read every frame. */
  at: [number, number, number]
  hu: [number, number, number]
  hv: [number, number, number]
  /** Which tiles show (boards.ts): a bit each, across then up. */
  mask: number
  hidden: boolean
  /** Its own light off: lit only as the day lights cloth, and no glow by night (the eggs' pictures on the windows, eggs.ts). */
  unlit: boolean
  /** Nearest-neighbour sampling for hinted pixel-art faces (logos.ts `art`), so 1 px strokes do not blur into their halo. */
  crisp: boolean
  /** How far it waves, cells (a banner). */
  wave: number
  /** Extra depth bias towards the eye, cells: clears coarse marched voxels of the board itself when shown from far. */
  push: number
  /** World width/height ratio for text layout when a banner changes length dynamically (0: use texture pixel ratio). */
  aspect: number
  /** Midpoint 3D bow offset in cells so trailing cloth curves smoothly along 3D maneuvers. */
  bend: [number, number, number]
  /** End-to-end helical roll twist along the cloth (radians, leading edge minus trailing edge). */
  twist: number
  /** Optional linear scene capture. Set to null to show the screen's own picture again. */
  feed: CameraFeed | null
  show(content: Content | null): void
  /**
   * Shows what `draw` draws on its picture (clear where nothing is: the face is cut to it). A picture the GPU already
   * holds is not drawn with the pen: `draw` leaves its place clear and returns it as an `Under`, and it is laid under
   * the paint there on the GPU.
   */
  paint(draw: (pen: OffscreenCanvasRenderingContext2D, wide: number, high: number) => Under | null | void): void
  /**
   * Shows a picture the sign worker paints at its size (sign-paint.ts, #958: drawing it here held the page's thread),
   * and `crisp` with it. What it showed stays until the picture comes (a screen sent nothing yet is clear); one asked
   * for after it takes its place, and one not painted (said on the console) leaves what it showed.
   */
  painted(work: SignWork, crisp?: boolean): void
  /** What it shows now, as a word for the checks: 'text', 'image', 'video' or 'nothing', and whether its picture has come. */
  readonly showing: { kind: string; ready: boolean }
  destroy(): void
}
/**
 * A picture the GPU holds (a texture of the page's device), laid under what a screen's `paint` drew: it shows where
 * the paint is clear, inside `rect` (the picture's pixels: left, top, wide, high). `crop` is the part of the texture
 * shown, as shares of it (left, top, wide, high). Everything of `rect` outside the screen's own outline must be painted.
 */
export interface Under { view: GPUTextureView; rect: [number, number, number, number]; crop: [number, number, number, number] }
export interface Screens {
  add(o: { /** Across and up, in pixels of its picture: for a panel of LEDs, one each. */ pixels: [number, number]; tiles?: [number, number]; both?: boolean; /** A panel of LEDs, a pixel of its picture each. */ leds?: boolean; style: Style }): Screen
  /** Updates dirty mip chains on the GPU before an enclosing render pass begins (#957). */
  prepareMips(encoder: GPUCommandEncoder): boolean
  /** Records visible, in-frustum screens into an active render pass (e.g. `overlay-tbdr`) without opening a separate pass. */
  record(pass: GPURenderPassEncoder, to: Target, view: View, time: number, day: number, dull?: number, faced?: GPUTextureView | null, writeVel?: boolean, temporal?: OverlayTemporal, sun?: readonly [number, number, number], nightLights?: number): boolean
  /** `day` is how far it is day (0 to 1), `dull` how far cloud, rain or fog take the daylight off cloth (0 to 1). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time: number, day: number, dull?: number, /** The far model's depth, where there is one (far.ts). */ faced?: GPUTextureView | null, velocityView?: GPUTextureView | null, temporal?: OverlayTemporal, sun?: readonly [number, number, number], nightLights?: number): void
  readonly count: number
  /** Allocated GPU texture memory across live screens (bytes, including mip levels) and last-frame draw count. */
  stats(): { count: number; drawn: number; textureBytes: number }
}

/**
 * Where a sign's picture may come from (#81): this site's own (a path, or its own origin), any `https:` address, or a
 * raster picture drawn in the page (`data:image/png|jpeg|gif|webp;base64`). Nothing else: no `javascript:`, `blob:`,
 * `http:` from elsewhere, or SVG. The address to load, or null where it is refused.
 */
export function picture(url: unknown, base: string = globalThis.location?.href ?? 'https://invalid/'): string | null {
  if (typeof url !== 'string' || !url || url.length > 4_000_000) return null
  if (/^data:/i.test(url)) return /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i.test(url) ? url : null
  let at: URL
  try { at = new URL(url, base) } catch { return null }
  const here = new URL(base)
  return at.origin === here.origin && /^https?:$/.test(at.protocol) ? at.href : at.protocol === 'https:' ? at.href : null
}

const MIP_CODE = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let x = f32((vi & 1u) << 2u) - 1.0;
  let y = f32((vi & 2u) << 1u) - 1.0;
  return vec4f(x, y, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let dim = vec2i(textureDimensions(src, 0));
  let base = vec2i(pos.xy) * 2;
  let p00 = clamp(base, vec2i(0), dim - 1);
  let p10 = clamp(base + vec2i(1, 0), vec2i(0), dim - 1);
  let p01 = clamp(base + vec2i(0, 1), vec2i(0), dim - 1);
  let p11 = clamp(base + vec2i(1, 1), vec2i(0), dim - 1);
  let c00 = textureLoad(src, p00, 0);
  let c10 = textureLoad(src, p10, 0);
  let c01 = textureLoad(src, p01, 0);
  let c11 = textureLoad(src, p11, 0);
  let sumA = c00.a + c10.a + c01.a + c11.a;
  let rgb = select(vec3f(0.0), (c00.rgb * c00.a + c10.rgb * c10.a + c01.rgb * c01.a + c11.rgb * c11.a) / max(sumA, 1e-5), sumA > 1e-5);
  return vec4f(rgb, sumA * 0.25);
}
`

// Lays a texture under what is painted (`Under`): one triangle over the rect (the viewport), blended by how clear the
// paint is there. The paint's colours are not multiplied by their alpha (as `copyExternalImageToTexture` leaves them).
const UNDER_CODE = /* wgsl */ `
struct U { rect: vec4f, crop: vec4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let x = f32((vi & 1u) << 2u) - 1.0;
  let y = f32((vi & 2u) << 1u) - 1.0;
  return vec4f(x, y, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let at = (pos.xy - u.rect.xy) / u.rect.zw;
  return vec4f(textureSampleLevel(src, smp, u.crop.xy + at * u.crop.zw, 0.0).rgb, 1.0);
}
`

/** `lit`: the screens are faces on walls (placements.ts), lit by sun, sky and lamps and cropped to each face's own shape. */
export async function screens(device: GPUDevice, format: GPUTextureFormat, painter: SignPainter = signPainter(), lit = false): Promise<Screens> {
  const name = lit ? 'screens-lit' : 'screens'
  const [module, mipModule, underModule] = await Promise.all([shader(device, name, lit ? litCode() : CODE), shader(device, 'screens-mip', MIP_CODE), shader(device, 'screens-under', UNDER_CODE)])
  const bgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ],
  })
  const mipBgl = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } }],
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const mipPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [mipBgl] })
  const [pipeline, pipelineVel, mipPipeline, underPipeline] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: name, layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: `${name}-vel`, layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'screens-mip', layout: mipPipelineLayout,
      vertex: { module: mipModule, entryPoint: 'vs' },
      fragment: { module: mipModule, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'screens-under', layout: 'auto',
      vertex: { module: underModule, entryPoint: 'vs' },
      // Under the paint: the texture where the paint is clear, the paint where it is not, and the whole of it opaque.
      fragment: { module: underModule, entryPoint: 'fs', targets: [{ format: 'rgba8unorm', blend: { color: { srcFactor: 'one-minus-dst-alpha', dstFactor: 'dst-alpha' }, alpha: { srcFactor: 'one-minus-dst-alpha', dstFactor: 'one' } } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
  ])
  const underUniforms = device.createBuffer({ label: 'screens-under', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const underBlock = new Float32Array(8)
  const underBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 })
  const nearest = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })
  interface MipStep { bind: GPUBindGroup; dst: GPUTextureView }
  interface Held extends Screen { uniforms: GPUBuffer; bind(crisp: boolean): GPUBindGroup; tiles: [number, number]; both: boolean; leds: [number, number]; style: Style; tick(): void; mipsDirty: boolean; mipSteps: MipStep[]; textureBytes: number }
  const live = new Set<Held>()
  let totalTextureBytes = 0
  let lastDrawn = 0
  const block = new ArrayBuffer(lit ? 208 : 176), f = new Float32Array(block), u = new Uint32Array(block)
  const recordInto = (
    pass: GPURenderPassEncoder,
    to: Target,
    view: View,
    time: number,
    day: number,
    dull = 0,
    faced: GPUTextureView | null = null,
    writeVel = false,
    temporal?: OverlayTemporal,
    sun?: readonly [number, number, number],
    nightLights?: number,
  ): boolean => {
    lastDrawn = 0
    if (!live.size) return false
    const jx = temporal?.ndcJitter[0] ?? 0
    const jy = temporal?.ndcJitter[1] ?? 0
    const aspect = to.size[0] / to.size[1]
    const r0 = view.right[0], r1 = view.right[1], r2 = view.right[2]
    const u0 = view.up[0], u1 = view.up[1], u2 = view.up[2]
    const f0 = view.forward[0], f1 = view.forward[1], f2 = view.forward[2]
    const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
    const tanY = view.tanHalf * 1.05, tanX = tanY * aspect
    const secX = Math.hypot(1, tanX), secY = Math.hypot(1, tanY)
    let bound = false
    for (const s of live) {
      if (s.hidden || !s.mask) continue
      const fx = s.at[0] - ex, fy = s.at[1] - ey, fz = s.at[2] - ez
      const rad = Math.hypot(s.hu[0], s.hu[1], s.hu[2]) + Math.hypot(s.hv[0], s.hv[1], s.hv[2]) + Math.hypot(s.bend[0], s.bend[1], s.bend[2]) + Math.abs(s.wave) + 2
      const depth = fx * f0 + fy * f1 + fz * f2
      if (depth + rad < 1) continue
      const posD = depth > 0 ? depth : 0
      if (Math.abs(fx * r0 + fy * r1 + fz * r2) > posD * tanX + rad * secX) continue
      if (Math.abs(fx * u0 + fy * u1 + fz * u2) > posD * tanY + rad * secY) continue
      if (!bound) {
        pass.setPipeline(writeVel ? pipelineVel : pipeline)
        bound = true
      }
      const far = Math.hypot(fx, fy, fz)
      const glows = s.style.glows && !s.unlit
      f[0] = r0; f[1] = r1; f[2] = r2; f[3] = view.tanHalf
      f[4] = u0; f[5] = u1; f[6] = u2; f[7] = aspect
      f[8] = f0; f[9] = f1; f[10] = f2; f[11] = time
      f[12] = fx; f[13] = fy; f[14] = fz
      f[15] = glows ? 0.94 * (day * (s.style.day ?? 1) + (1 - day) * (s.style.dim ?? 1)) : Math.max(s.unlit ? 0 : s.style.least ?? 0, (0.2 + 0.58 * day) * (1 - 0.3 * dull))
      f[16] = s.hu[0]; f[17] = s.hu[1]; f[18] = s.hu[2]; f[19] = s.wave
      f[20] = s.hv[0]; f[21] = s.hv[1]; f[22] = s.hv[2]; f[23] = s.style.glows ? Math.max(0.6, far * 0.0015, s.push) : lit ? s.push : 0
      u[24] = s.mask >>> 0; u[25] = s.tiles[0]; u[26] = s.tiles[1]; u[27] = s.both ? 1 : 0
      // (By night a tenth of its light is over what a lit wall gives back: the last pass spreads that.)
      f[28] = s.leds[0]; f[29] = s.leds[1]; f[30] = glows ? 0.1 * (s.style.glow ?? 1) * (1 - day) : 0; f[31] = s.twist
      f[32] = s.bend[0]; f[33] = s.bend[1]; f[34] = s.bend[2]; f[35] = 0
      f[36] = jx; f[37] = jy; f[39] = 0
      const feed = s.feed
      u[38] = feed ? (feed.projection === 'scene' ? 2 : 1) : 0
      if (feed) { f[40] = feed.uvScale[0] * (feed.mirrorX ? -1 : 1); f[41] = feed.uvScale[1]; f[42] = to.size[0]; f[43] = to.size[1] }
      if (lit) {
        const [sx, sy, sz] = sun ?? SUN, length = Math.hypot(sx, sy, sz) || 1
        f[44] = sx / length; f[45] = sy / length; f[46] = sz / length
        const surf = s.style.surface
        u[47] = surf === 'printed' ? 1 : surf === 'front' ? 2 : surf === 'back' ? 3 : 0
        f[48] = day; f[49] = dull; f[50] = s.unlit ? 0 : nightLights ?? Math.max(0, Math.min(1, 1 - day)); f[51] = s.style.lamps ?? 2
      }
      device.queue.writeBuffer(s.uniforms, 0, block)
      pass.setBindGroup(0, s.bind(s.crisp))
      pass.draw((SEGMENTS + 1) * 2)
      lastDrawn++
    }
    return bound
  }

  return {
    get count() { return live.size },
    stats() { return { count: live.size, drawn: lastDrawn, textureBytes: totalTextureBytes } },
    add({ pixels, tiles = [1, 1], both = false, leds = false, style }) {
      const mipCount = leds ? 1 : Math.min(5, Math.floor(Math.log2(Math.max(pixels[0], pixels[1]))) + 1)
      let textureBytes = 0
      for (let lvl = 0; lvl < mipCount; lvl++) {
        textureBytes += Math.max(1, pixels[0] >> lvl) * Math.max(1, pixels[1] >> lvl) * 4
      }
      totalTextureBytes += textureBytes
      const texture = device.createTexture({ size: pixels, mipLevelCount: mipCount, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
      const uniforms = device.createBuffer({ size: block.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const pictured = texture.createView()
      const mipSteps: MipStep[] = []
      for (let lvl = 1; lvl < mipCount; lvl++) {
        const srcView = texture.createView({ baseMipLevel: lvl - 1, mipLevelCount: 1 })
        const dstView = texture.createView({ baseMipLevel: lvl, mipLevelCount: 1 })
        mipSteps.push({ bind: device.createBindGroup({ layout: mipBgl, entries: [{ binding: 0, resource: srcView }] }), dst: dstView })
      }
      let bound: { source: GPUTextureView; crisp: boolean; group: GPUBindGroup } | null = null
      const bind = (crisp: boolean) => {
        const source = held.feed?.view ?? pictured
        if (bound?.source === source && bound.crisp === crisp) return bound.group
        const group = device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: source }, { binding: 2, resource: crisp ? nearest : sampler }] })
        bound = { source, crisp, group }
        return group
      }
      // The paper is kept in memory (`willReadFrequently: true`): `copyExternalImageToTexture` is then a plain copy of
      // its bytes (0.3 to 0.9 ms for 1024 x 600 on an M1 Pro and on an AMD APU alike). Paper the GPU holds is quicker
      // still on Metal (0.2 ms) and far slower on Vulkan, where the browser's own renderer and WebGPU share no texture
      // and the page's thread waits for the picture to cross: 7 ms with the GPU idle, 40 ms with it busy, 105 ms in a
      // chase (#942). And a picture the GPU holds drawn on paper in memory is read back first, everywhere: 84 ms on
      // the M1 Pro with the GPU busy. So what the GPU holds is never drawn on the paper: a painter returns it as an
      // `Under` and it is laid under the paint on the GPU (`under`). Only a video's frames keep their paper on the
      // GPU. Changing where it is kept empties it; every painter fills it whole.
      // Mip levels 1..mipCount-1 are generated lazily on the GPU inside `draw()` before sampling.
      let paper!: OffscreenCanvas, pen!: OffscreenCanvasRenderingContext2D, paperOnGpu: boolean | null = null
      const lay = (onGpu: boolean) => {
        if (paperOnGpu === onGpu) return
        paper = new OffscreenCanvas(pixels[0], pixels[1])
        pen = paper.getContext('2d', { willReadFrequently: !onGpu })!
        paperOnGpu = onGpu
      }
      lay(false)
      // Whether nothing has been sent yet: words that are coming are shown on its ground, not on nothing.
      let blank = true
      const sent = () => {
        device.queue.copyExternalImageToTexture({ source: paper }, { texture, mipLevel: 0 }, pixels)
        held.mipsDirty = mipSteps.length > 0
        blank = false
      }
      /** A picture painted by the sign worker, sent as it is and let go. */
      const sentPicture = (bitmap: ImageBitmap) => {
        device.queue.copyExternalImageToTexture({ source: bitmap }, { texture, mipLevel: 0 }, pixels)
        bitmap.close()
        held.mipsDirty = mipSteps.length > 0
        blank = false
      }
      const level0 = texture.createView({ baseMipLevel: 0, mipLevelCount: 1 })
      /** Lays `u` under the paint just sent, where the paint is clear. */
      const under = (u: Under) => {
        const x = Math.max(0, Math.floor(u.rect[0])), y = Math.max(0, Math.floor(u.rect[1]))
        const w = Math.min(pixels[0], Math.ceil(u.rect[0] + u.rect[2])) - x, h = Math.min(pixels[1], Math.ceil(u.rect[1] + u.rect[3])) - y
        if (w <= 0 || h <= 0) return
        underBlock.set(u.rect, 0); underBlock.set(u.crop, 4)
        device.queue.writeBuffer(underUniforms, 0, underBlock)
        let group = underBinds.get(u.view)
        if (!group) underBinds.set(u.view, group = device.createBindGroup({ layout: underPipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: underUniforms } }, { binding: 1, resource: u.view }, { binding: 2, resource: sampler }] }))
        const enc = device.createCommandEncoder({ label: 'screens-under' })
        const pass = enc.beginRenderPass({ label: 'screens-under', colorAttachments: [{ view: level0, loadOp: 'load', storeOp: 'store' }] })
        pass.setPipeline(underPipeline)
        pass.setBindGroup(0, group)
        pass.setViewport(0, 0, pixels[0], pixels[1], 0, 1)
        pass.setScissorRect(x, y, w, h)
        pass.draw(3)
        pass.end()
        device.queue.submit([enc.finish()])
      }
      /** A picture laid over the whole of it, cut to fit and not squeezed: a lit face's to its own shape, whatever its picture's. */
      const cover = (source: CanvasImageSource, w: number, h: number) => {
        if (!lit) {
          const scale = Math.max(pixels[0] / w, pixels[1] / h)
          pen.drawImage(source, (pixels[0] - w * scale) / 2, (pixels[1] - h * scale) / 2, w * scale, h * scale)
          return
        }
        if (w <= 0 || h <= 0) return
        ground()
        const faceAspect = held.aspect > 0 ? held.aspect : pixels[0] / pixels[1]
        const srcAspect = w / h
        let sx = 0, sy = 0, sw = w, sh = h
        if (srcAspect > faceAspect) {
          sw = h * faceAspect
          sx = (w - sw) * 0.5
        } else {
          sh = w / faceAspect
          sy = (h - sh) * 0.5
        }
        pen.drawImage(source, sx, sy, sw, sh, 0, 0, pixels[0], pixels[1])
      }
      const ground = () => paintGround(pen, pixels[0], pixels[1], style)
      let video: HTMLVideoElement | null = null, frame = -1, asked = 0, showing = { kind: 'nothing', ready: false }
      // A picture from the sign worker. At most one is asked of it at a time: one asked for while another is painted
      // waits, and one asked for after it takes its place (a logo sharpened frame after frame as the eye comes near
      // would otherwise queue pictures nobody sees). Whatever else is shown after it is asked for (`asked`) drops it,
      // but for a picture (`painted`) that only a newer picture followed: it lands, and the newer is painted next (a
      // logo coming nearer shows each picture as it comes, not nothing until the eye stops).
      type Ask = { work: SignWork; kind: string; crisp: boolean; mine: number }
      let painting = false, next: Ask | null = null
      const fromWorker = (work: SignWork, kind: string, crisp = false) => {
        video = null
        showing = { kind, ready: false }
        next = { work, kind, crisp, mine: asked }
        if (!painting) void ask()
      }
      const ask = async () => {
        const job = next
        next = null
        if (!job || job.mine !== asked) return
        painting = true
        let bitmap: ImageBitmap | null = null
        try { bitmap = await painter.paint({ ...job.work, w: pixels[0], h: pixels[1] }) } catch { /* said on the console by the painter; what it showed stays */ }
        painting = false
        // (Read again after the wait: `next` may have been set while it was painted.)
        const after = next as Ask | null
        const current = job.mine === asked && !after, followed = job.kind === 'image' && after?.kind === 'image' && after.mine === asked
        if (bitmap && !current && !followed) bitmap.close()
        else if (bitmap) { sentPicture(bitmap); held.crisp = job.crisp; showing = { kind: job.kind, ready: current } }
        void ask()
      }
      const held: Held = {
        at: [0, 0, 0], hu: [1, 0, 0], hv: [0, 1, 0], mask: 0xffffffff, hidden: false, unlit: false, crisp: false, wave: 0, push: 0, aspect: 0, bend: [0, 0, 0], twist: 0, uniforms, bind, tiles, both, leds: leds ? pixels : [0, 0], style,
        feed: null, mipsDirty: false, mipSteps, textureBytes,
        get showing() { return held.feed ? { kind: 'camera', ready: true } : showing },
        show(content) {
          const mine = ++asked
          video = null
          // (A video's frames are the GPU's: its paper is kept there for as long as it plays.)
          lay('video' in (content ?? {}))
          if (!content) { showing = { kind: 'nothing', ready: true }; ground(); sent(); return }
          if ('text' in content) {
            // Words are painted by the sign worker (sign-paint.ts, #958: laying them out here held the page's thread
            // 40 ms on an AMD APU); until they come it shows what it showed, or its ground. Words asked for again
            // before these came are the ones shown.
            if (blank) { ground(); sent() }
            fromWorker({ words: { text: content.text, style: { ground: style.ground, ground2: style.ground2, ink: style.ink }, aspect: held.aspect } }, 'text')
            return
          }
          if ('video' in content) { showing = { kind: 'video', ready: false }; video = content.video; frame = -1; return }
          // An image: its ground until it has come; one that does not come is said on the console, and the ground stays.
          showing = { kind: 'image', ready: false }
          ground(); sent()
          const src = picture(content.image)
          if (!src) { console.warn('a sign\'s image was refused: only this site\'s own pictures, https: ones, and pictures drawn in the page are shown'); return }
          const image = new Image()
          image.crossOrigin = 'anonymous'
          image.onload = () => { if (mine !== asked) return; cover(image, image.naturalWidth, image.naturalHeight); sent(); showing = { kind: 'image', ready: true } }
          image.onerror = () => { if (mine === asked) console.warn(`a sign's image did not come: ${content.image}`) }
          image.src = src
        },
        painted(work, crisp = false) { asked++; fromWorker(work, 'image', crisp) },
        paint(draw) { asked++; video = null; lay(false); const below = draw(pen, pixels[0], pixels[1]); sent(); if (below) under(below); showing = { kind: 'image', ready: true } },
        tick() {
          // A video's frame, when it has a new one.
          if (!video || video.readyState < 2 || video.currentTime === frame) return
          frame = video.currentTime
          try { cover(video, video.videoWidth, video.videoHeight); sent(); showing = { kind: 'video', ready: true } } catch { /* a frame that may not be read (another origin's): the last one stays */ }
        },
        destroy() { if (!live.delete(held)) return; totalTextureBytes -= textureBytes; asked++; texture.destroy(); uniforms.destroy() },
      }
      live.add(held)
      return held
    },
    prepareMips(encoder) {
      if (!live.size) return false
      let anyVisible = false
      for (const s of live) {
        s.tick()
        if (!s.hidden && s.mask) anyVisible = true
        if (s.mipsDirty && !s.hidden && s.mask && !s.feed) {
          s.mipsDirty = false
          for (let i = 0; i < s.mipSteps.length; i++) {
            const step = s.mipSteps[i]
            const mp = encoder.beginRenderPass({ label: 'screens-mip', colorAttachments: [{ view: step.dst, loadOp: 'clear', storeOp: 'store' }] })
            mp.setPipeline(mipPipeline)
            mp.setBindGroup(0, step.bind)
            mp.draw(3)
            mp.end()
          }
        }
      }
      return anyVisible
    },
    record: recordInto,
    draw(encoder, to, view, time, day, dull = 0, faced = null, velocityView = null, temporal, sun, nightLights) {
      lastDrawn = 0
      if (!live.size) return
      const aspect = to.size[0] / to.size[1]
      const r0 = view.right[0], r1 = view.right[1], r2 = view.right[2]
      const u0 = view.up[0], u1 = view.up[1], u2 = view.up[2]
      const f0 = view.forward[0], f1 = view.forward[1], f2 = view.forward[2]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const tanY = view.tanHalf * 1.05, tanX = tanY * aspect
      const secX = Math.hypot(1, tanX), secY = Math.hypot(1, tanY)
      let anyInView = false
      for (const s of live) {
        s.tick()
        if (s.hidden || !s.mask) continue
        if (s.mipsDirty && !s.feed) {
          s.mipsDirty = false
          for (let i = 0; i < s.mipSteps.length; i++) {
            const step = s.mipSteps[i]
            const mp = encoder.beginRenderPass({ label: 'screens-mip', colorAttachments: [{ view: step.dst, loadOp: 'clear', storeOp: 'store' }] })
            mp.setPipeline(mipPipeline)
            mp.setBindGroup(0, step.bind)
            mp.draw(3)
            mp.end()
          }
        }
        const fx = s.at[0] - ex, fy = s.at[1] - ey, fz = s.at[2] - ez
        const rad = Math.hypot(s.hu[0], s.hu[1], s.hu[2]) + Math.hypot(s.hv[0], s.hv[1], s.hv[2]) + Math.hypot(s.bend[0], s.bend[1], s.bend[2]) + Math.abs(s.wave) + 2
        const depth = fx * f0 + fy * f1 + fz * f2
        if (depth + rad < 1) continue
        const posD = depth > 0 ? depth : 0
        if (Math.abs(fx * r0 + fy * r1 + fz * r2) > posD * tanX + rad * secX) continue
        if (Math.abs(fx * u0 + fy * u1 + fz * u2) > posD * tanY + rad * secY) continue
        anyInView = true
      }
      if (!anyInView) return
      const writeVel = Boolean(velocityView && temporal?.writeVelocity)
      const pass = encoder.beginRenderPass({
        colorAttachments: writeVel
          ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: velocityView!, loadOp: 'load', storeOp: 'store' }]
          : [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      recordInto(pass, to, view, time, day, dull, faced, writeVel, temporal, sun, nightLights)
      pass.end()
    },
  }
}
