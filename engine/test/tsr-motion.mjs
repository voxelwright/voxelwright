// Read the unsharpened HDR resolve and its confidence (#1844). Test changes in depth, lighting,
// exposure, surface identity and reactive coverage, including a camera crossing a 64-cell anchor.
// Pans, zooms and moving railings use a separate 8x8 integration of the scene at each output pixel.
//   node engine/test/tsr-motion.mjs [--capture <directory>] [--only shadows] [--switch <name>]
// --only shadows runs the moving shadows of #3308 alone. --switch changes one rule of the resolve in this test's copy of
// the shader, to see what that rule does to any case here. It is an experiment and never a fix.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, has, parseOnly, start } from './kit.mjs'

const only = parseOnly(['shadows'])
// Each is [text in finishTsr or validateHistory of page/taa.ts, what stands there instead].
const SWITCHES = {
  // Hold the finer samples inside the light of the pixels round them on plain ground too, not only at edges of things.
  bound: ['if (bounded) {', 'if (cur.sigma.x >= 0.008) {'],
  // Trust the finer samples less where the colour history at the same place had to be clipped.
  clipped: ['let clipped = clipTowardMu(lo, hi, cur.mean, histYcc);', 'let clipped = clipTowardMu(lo, hi, cur.mean, histYcc);\n    useDetail *= 1.0 - clipped.amount;'],
  // Call it a change of light when one end of the local range has moved, not only when both have.
  'one-end': ['min(shift, sharedEnd)', 'max(abs(delta.x) - margin.x, abs(delta.y) - margin.y)'],
  // The rule of #3308 off: what a shadow going by leaves without it.
  'no-light': ['&& leftByLight(', '&& false && leftByLight('],
  // No rule but the whole of the finer samples. Specks that stay with this on come from the colour history instead.
  'no-detail': ['useDetail = coverage * (1.0 - v.left)', 'useDetail = 0.0 * coverage * (1.0 - v.left)'],
}
const switchName = has('switch') ? arg('switch', '') : null
if (switchName !== null && !Object.hasOwn(SWITCHES, switchName)) {
  console.error(`--switch takes one of: ${Object.keys(SWITCHES).join(', ')}`)
  process.exit(2)
}
if (switchName) console.log(`EXPERIMENT: the resolve runs with the switch "${switchName}", not as it ships`)

const { url, page: open, check, failures, finish } = await start()
const capture = arg('capture', null)
run: try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/tsr-motion', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TSR motion</title>' }))
  await page.goto(`${url}/tsr-motion`)
  const report = await page.evaluate(async ({ capture, only, edit }) => {
    const { openGpu, shader, camera } = await import('/probe/gpu.ts')
    const { createTaa: shippedTaa, createUpscaleJitter, upscaleJitter, halton64Jitter, jitterPhaseCount } = await import('/page/taa.ts')
    const gpu = await openGpu()
    const { device } = gpu
    // With --switch every resolve is made from a changed copy of the shader. Both ways through it hold the same text.
    const createTaa = async (on, ...rest) => {
      if (!edit) return shippedTaa(on, ...rest)
      let changed = 0
      const taa = await shippedTaa(new Proxy(on, { get(d, k) {
        if (k === 'createShaderModule') return desc => {
          if (!desc.code.includes('fn finishTsr(')) return d.createShaderModule(desc)
          const parts = desc.code.split(edit[0])
          if (parts.length !== 2) throw new Error(`--switch: ${parts.length - 1} matches, not one, in ${desc.label} for: ${edit[0]}`)
          changed++
          return d.createShaderModule({ ...desc, code: parts.join(edit[1]) })
        }
        const v = Reflect.get(d, k, d)
        return typeof v === 'function' ? v.bind(d) : v
      } }), ...rest)
      if (changed !== 2) throw new Error(`--switch: changed ${changed} shaders, not the two that resolve`)
      return taa
    }
    device.pushErrorScope('validation')
    const W = 320, H = 160, size = [W, H]
    // Deliberately cross a wrap, then extend and shorten the cycle mid-sequence.
    // Recomputing a global frame index modulo each new period would skip phases here.
    const nextJitter = createUpscaleJitter()
    const phase = (w, i, reset = false) => nextJitter(w, W, reset) === upscaleJitter(i, w, W)
    let jitterOK = true
    for (const [width, first, count] of [[W, 0, 10], [W / 2, 2, 12], [256, 0, 4], [112, 4, 50]]) {
      const unique = new Set()
      for (let i = 0; i < count; i++) {
        if (!phase(width, first + i)) jitterOK = false
        unique.add(upscaleJitter(i, width, W).join(','))
      }
      if (unique.size !== Math.min(count, jitterPhaseCount(width, W))) jitterOK = false
    }
    jitterOK &&= phase(112, 0, true) && phase(112, 1) && phase(W, 2) &&
      halton64Jitter(0)[0] === 0 && halton64Jitter(1)[0] === -0.25 && halton64Jitter(2)[0] === 0.25

    const tex = format => device.createTexture({
      format, size, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const color = tex('rgba16float'), velocity = tex('rg16float'), depth = tex('depth32float'), ref = tex('rgba16float')
    const vis0 = tex('rgba32uint'), vis1 = tex('rgba32float')
    const visibility = { vis0: vis0.createView(), vis1: vis1.createView(), marchScale: 4 }
    const uniform = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const module = await shader(device, 'tsr-motion-test', /* wgsl */ `
struct Scene {
  size: vec2f, jitter: vec2f,
  mode: f32, z: f32, prevZ: f32, gain: f32,
  offset: vec2f, stepPx: vec2f,
}
@group(0) @binding(0) var<uniform> u: Scene;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
const OUTPUT = vec2f(320, 160);
fn wires(p: vec2f) -> vec3f {
  // Alternating colours with equal luminance exercise colour history alone.
  if (u.mode == 18.0) {
    let d = abs(fract((p.x + 0.4 * p.y) / 7.0) - 0.5);
    return select(vec3f(0.06, 0.42, 0.70), vec3f(0.75, 0.36, 0.13), d < 0.18);
  }
  // Sunlit cables, dark mullions, and pairs of fine horizontal dividers.
  let h = abs(fract((p.y + p.x * 0.13) / 11.0) - 0.5) * 11.0;
  let v = abs(fract((p.x - p.y * 0.28) / 17.0) - 0.5) * 17.0;
  let a = select(vec3f(0.18, 0.24, 0.31), vec3f(0.95, 0.91, 0.80), h < 0.47 || abs(h - 2.3) < 0.31);
  return select(a, vec3f(0.035, 0.045, 0.06), v < 0.55) * u.gain;
}
// Two intersecting families of narrow treads and posts over a second surface.
fn railing(p: vec2f) -> bool {
  let tread = abs(fract((p.y - 0.45 * p.x) / 5.5) - 0.5) * 5.5;
  let post = abs(fract((p.x + 0.08 * p.y) / 9.0) - 0.5) * 9.0;
  return tread < 0.74 || post < 0.82;
}
fn railingColour(front: bool) -> vec3f { return vec3f(select(0.68, 0.075, front)); }
// A plate for a slow change of light: grain, stripes and 1.2 px lettering, in
// thirds. The first two are filtered textures, the letters are point sampled.
const FONT = array<u32, 28>(14, 17, 31, 17, 17, 17, 17, 30, 17, 30, 17, 17, 17, 30, 15, 16, 16, 16, 16, 16, 15, 31, 16, 30, 16, 16, 16, 31);
fn plateTexel(p: vec2f) -> f32 {
  if (p.x >= 108.0) { return select(1.65, 0.35, (i32(p.x) & 4) != 0); }
  return 0.82 + 0.36 * fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453);
}
fn plate(p: vec2f) -> f32 {
  if (p.x < 212.0) {
    let q = floor(p - 0.5);
    let f = fract(p - 0.5);
    return mix(mix(plateTexel(q), plateTexel(q + vec2f(1.0, 0.0)), f.x),
               mix(plateTexel(q + vec2f(0.0, 1.0)), plateTexel(q + 1.0), f.x), f.y);
  }
  let c = vec2i(floor((p - vec2f(212.0, 0.0)) / 1.2));
  let cell = c / vec2i(7, 9);
  let at = c - cell * vec2i(7, 9);
  let ink = all(at < vec2i(5, 7)) && ((FONT[((cell.x + cell.y) % 4) * 7 + min(at.y, 6)] >> u32(max(0, 4 - at.x))) & 1u) == 1u;
  return select(1.6, 0.2, ink);
}
// Cyan letters on a white plate, equal in green and blue.
fn cyanSign(p: vec2f) -> vec3f { return mix(vec3f(0.05, 0.8, 0.8), vec3f(0.8), step(1.0, plate(vec2f(212.0 + p.x, p.y)))); }
// A sunlit metal edge 1.2 px wide on dark cloth.
fn glint(p: vec2f) -> f32 { return select(0.012, u.gain, abs(fract((p.x + 0.22 * p.y) / 13.0) - 0.5) * 13.0 < 0.6); }
// A shadow on a sunlit road (#3308): how far a pixel is outside its edge, in pixels, negative inside. offset.y says whose:
// 0 a runner's, its limbs swinging with offset.x in strides, 1 a car's, 2 nobody's, 3 all in shade. 4 is nobody's on a road
// with thin cracks and scratches in its right half. 5 and 6 have thin lines beside things that stand still on the ground
// (beside()).
fn limb(p: vec2f, a: vec2f, b: vec2f, r: f32) -> f32 {
  let along = clamp(dot(p - a, b - a) / dot(b - a, b - a), 0.0, 1.0);
  return length(p - a - along * (b - a)) - r;
}
fn armEdge(p: vec2f) -> f32 {
  return limb(p, vec2f(190.0, 50.0), vec2f(168.0, 52.0 + 22.0 * sin(6.2831853 * u.offset.x)), 5.5);
}
fn shadowEdge(p: vec2f) -> f32 {
  if (u.offset.y > 1.5) { return select(1000.0, -1000.0, u.offset.y == 3.0); }
  if (u.offset.y > 0.5) {
    let q = abs(p - vec2f(160.0, 58.0)) - vec2f(84.0, 26.0) + 12.0;
    return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - 12.0;
  }
  let swing = sin(6.2831853 * u.offset.x);
  let body = min(limb(p, vec2f(140.0, 62.0), vec2f(205.0, 48.0), 12.0), armEdge(p));
  let legs = min(limb(p, vec2f(140.0, 64.0), vec2f(104.0 + 22.0 * swing, 90.0), 6.5), limb(p, vec2f(140.0, 64.0), vec2f(104.0 - 22.0 * swing, 90.0), 6.5));
  return min(body, legs);
}
// Four strips of things with a line of 1 to 1.2 px beside them, 3 px away: a crack by a painted stripe 5 px wide, a crack by
// the edge of a shadow that stands on the ground, a wire over a roof against the sky, and a glazing bar by a window's frame.
// With offset.y 6 the line runs from 1.5 to 4.5 px away along its strip. So a rule that looks for a contrast at any one
// distance meets the edge of the thing itself somewhere, at each scale. With 7 the line is also as light or dark as the thing
// it is beside, as a thin white line by a crosswalk bar is: a rule that reads the line's own past takes it for the bar's light.
// (The grain is the usual sine hash, whose last digits are the card's own: readings can differ a little on another card.)
// Gives the light, 1 within 2 px of such a line, and 1 where there is only sky.
fn beside(q: vec2f) -> vec3f {
  let strip = floor(q.x / 80.0);
  let y = fract((q.y + 0.13 * q.x) / 36.0) * 36.0;
  let grain = 0.88 + 0.24 * fract(sin(dot(floor(q / 1.5), vec2f(12.9898, 78.233))) * 43758.5453);
  var light = 0.26 * grain;
  let thick = select(16.0, 5.0, strip == 0.0 || strip == 3.0);
  let line = abs(y - thick - select(3.5, 2.0 + 3.0 * fract(q.x / 80.0), u.offset.y > 5.5));
  let solid = y < thick;
  if (strip == 0.0) { light = select(light, 0.62 * grain, solid); }
  if (strip == 1.0) { light *= select(1.0, 0.2, solid); }
  if (strip == 2.0) { light = select(0.55, 0.12 * grain, solid); }
  if (strip == 3.0) { light = select(0.05, 0.5, solid); }
  if (line < select(0.5, 0.6, strip == 2.0)) {
    light = select(light * 0.4, 0.3, strip == 3.0);
    if (u.offset.y > 6.5) { light = array<f32, 4>(0.62 * grain, 0.052 * grain, 0.12 * grain, 0.5)[u32(strip)]; }
  }
  return vec3f(light, select(0.0, 1.0, line < 2.0), select(0.0, 1.0, strip == 2.0 && !solid));
}
// Mode 26 is the same road from a camera that drives on over it, 2 m up. Depth runs level to the horizon, as it does below
// the middle of a 1280x720 picture with a view 70 degrees high: this plate is the piece of it from 250 to 410 px below the
// horizon, pixel for pixel. Lengths are in cells of 10 cm, and the step is how far it drives a frame.
const HORIZON = 250.0;
fn roadDepth(p: vec2f) -> f32 { return 20.0 * 514.0 / (p.y + HORIZON); }
// Where the road at p was in the last picture, in pixels from here.
fn flow(p: vec2f) -> vec2f {
  if (u.mode != 26.0) { return u.stepPx; }
  let d = roadDepth(p);
  return (p - vec2f(160.0, -HORIZON)) * (d / (d + u.stepPx.y) - 1.0);
}
// In the game's pictures sunlit asphalt is about 130 of 255 with a grain of 8 either way, and 58 in the shade. That is 0.2 of
// the light here. The shadow's edge is 2 px wide.
fn asphalt(p: vec2f) -> f32 {
  var q = p + u.stepPx * u.gain;
  // Grains 1 cm wide and 1.5 cm long, which is 1 to 2 px here.
  if (u.mode == 26.0) { q = 1.5 * vec2f((p.x - 160.0) * roadDepth(p) / 51.4, (roadDepth(p) + u.stepPx.y * u.gain) / 0.15); }
  if (u.offset.y > 4.5) { return beside(q).x; }
  let grain = fract(sin(dot(floor(q / 1.5), vec2f(12.9898, 78.233))) * 43758.5453);
  var tone = 0.26 * (0.88 + 0.24 * grain);
  if (u.offset.y > 3.5 && p.x > 160.0) {
    tone *= select(1.0, 0.4, abs(fract((q.y + 0.31 * q.x) / 14.0) - 0.5) * 14.0 < 0.5);
    tone *= select(1.0, 1.8, abs(fract((q.x - 0.23 * q.y) / 19.0) - 0.5) * 19.0 < 0.5);
  }
  return tone * mix(0.2, 1.0, smoothstep(-1.0, 1.0, shadowEdge(p)));
}
@fragment fn planes(@builtin(position) pixel: vec4f) -> @location(0) vec4u {
  if (u.mode == 20.0) {
    // Even columns alternate between thin facets at different depths.
    // The farther wall in between stays in place when one facet is edited.
    let front = i32(pixel.x) % 2 == 0;
    return vec4u(vec3u(select(12u, u32(u.gain), front)), (1u << 23u) | (select(1u, 3u, front) << 20u));
  }
  if (u.mode == 16.0 || u.mode == 14.0) {
    // At a mixed edge, vary the two plane IDs independently of the depth.
    let face = select(1u, 3u, i32(pixel.x) % 2 == 0);
    return vec4u(vec3u(u32(u.gain)), (1u << 23u) | (face << 20u));
  }
  if (u.mode == 25.0 && u.offset.y > 4.5 && beside((pixel.xy + u.jitter) / u.size * OUTPUT + u.stepPx * u.gain).z > 0.5) { return vec4u(0u); }
  if (u.mode >= 21.0) { return vec4u(vec3u(48u), (1u << 23u) | (1u << 20u)); }
  if (u.mode != 15.0) { return vec4u(0u); }
  let front = railing((pixel.xy + u.jitter) / u.size * OUTPUT + u.offset);
  return select(vec4u(48u, 48u, 48u, (1u << 23u) | (1u << 20u)),
                vec4u(18u, 18u, 18u, (1u << 23u) | (3u << 20u)), front);
}
struct Pixel { @location(0) color: vec4f, @location(1) velocity: vec2f, @location(2) vis: vec4f, @location(3) reactive: f32, @builtin(frag_depth) depth: f32 }
@fragment fn scene(@builtin(position) pixel: vec4f) -> Pixel {
  let uv = (pixel.xy + u.jitter) / u.size;
  var vel = (uv - 0.5) * (u.z / u.prevZ - 1.0);
  var z = u.z;
  var col = vec3f(0.32);
  if (u.mode == 1.0) { vel = vec2f(0.0); } // moving at exactly the speed of the camera
  if (u.mode == 2.0 && floor(pixel.x) == 160.0) {
    z = 2.0;
    vel = vec2f(2.0);
    col = vec3f(1.0);
  }
  if (u.mode == 17.0) {
    // A fixed wall grows as the camera approaches. The previous and
    // current views give the same motion as the analytic depth ratio.
    col = wires((uv - 0.5) * OUTPUT * (u.z / 30.0) + 0.5 * OUTPUT);
  }
  if (u.mode == 3.0 || u.mode == 18.0) {
    col = wires(uv * OUTPUT + u.offset);
    vel = u.stepPx / OUTPUT;
  }
  if (u.mode == 19.0) {
    // A thin gold inlay on a shop sign. The blue radiance changes very
    // little even across the stroke. Its coverage can fall between rows.
    let p = uv * OUTPUT + u.offset;
    let d = abs(fract((p.y + 0.10 * p.x) / 9.0) - 0.5) * 9.0;
    let coverage = 1.0 - smoothstep(0.10, 0.70, d);
    col = mix(vec3f(0.015, 0.085, 0.030), vec3f(0.797, 0.422, 0.037),
              vec3f(coverage, sqrt(coverage), coverage)) * u.gain;
    vel = u.stepPx / OUTPUT;
  }
  if (u.mode == 13.0) {
    let p = uv * OUTPUT + u.offset;
    let d = abs(p.x - 160.0 + (p.y - 80.0) * 0.76);
    col = select(vec3f(0.18), vec3f(0.94, 0.78, 0.038), abs(d - 2.75) < 1.3);
    vel = u.stepPx / OUTPUT;
  }
  if (u.mode == 4.0) {
    // A high-contrast texture stays detailed as a light switches off. The old radiance still lies
    // within the new local bounds on many pixels so a max/min or variance clip alone will ghost.
    col = vec3f(select(0.18, 0.72, i32(pixel.x + pixel.y) % 2 == 0) * u.gain);
  }
  if (u.mode == 5.0 || u.mode == 6.0 || u.mode == 8.0 || u.mode == 12.0) {
    // A cable with real foreground depth against a sky moving at a different
    // rate. Colour-only wire patterns cannot expose a fan trailing the edge.
    let p = uv * OUTPUT;
    let d = abs(p.x + u.offset.x - 242.0 - (p.y - 80.0) * 0.47);
    let coverage = select(select(0.0, 1.0, d < 1.4), 1.0 - smoothstep(0.87, 1.93, d), u.mode == 12.0);
    let front = coverage > 0.008;
    // Antialiased overhead lines blend over the retained background depth.
    z = select(1e8, 7.0, front && u.mode != 8.0 && u.mode != 12.0);
    let skyMotion = select(vec2f(2.375, 0.0), vec2f(0.0), u.stepPx.x == 0.0);
    vel = select(skyMotion, u.stepPx, front) / OUTPUT;
    col = mix(vec3f(0.2, 0.38, 0.8), vec3f(0.018), coverage);
  }
  if (u.mode == 9.0) {
    // Same luminance bounds as the old checkerboard. Swap its phase as a new surface
    // enters, including a stationary edit with foreground and background at one edge.
    col = vec3f(select(0.72, 0.18, i32(pixel.x + pixel.y) % 2 == 0));
    z = select(u.z, u.z * 0.25, u.z == 30.0 && i32(pixel.x) % 2 == 0);
  }
  if (u.mode == 20.0) {
    let front = i32(pixel.x) % 2 == 0;
    z = select(5400.0, u.z, front);
    // A third layer brackets both facets, even when a sector arrives elsewhere.
    if (u.offset.x > 0.0 && !front && i32(pixel.y) % 2 == 0) { z = 2200.0; }
    col = select(vec3f(0.55), vec3f(0.56, 0.095, 0.045), front && u.gain == 32.0);
    if (i32(pixel.y) % 3 == 0) { col = vec3f(0.055); }
  }
  if (u.mode == 16.0) {
    let bright = (i32(pixel.x + pixel.y) % 2 == 0) == (u.gain == 32.0);
    let light = select(1.0, u.offset.y, u.offset.y > 0.0);
    col = vec3f(select(0.18, 0.72, bright) * light);
  }
  if (u.mode == 14.0) {
    // Both frames already have a sharp depth edge. A stationary edit
    // replaces BOTH layers without changing the local luminance bounds.
    z = select(u.z, u.z * 0.25, i32(pixel.x) % 2 == 0);
    let bright = (i32(pixel.x + pixel.y) % 2 == 0) == (u.z == 30.0);
    col = vec3f(select(0.18, 0.72, bright));
  }
  if (u.mode == 7.0) {
    col = vec3f(0.2, 0.4, 0.8) * u.gain;
  }
  if (u.mode == 15.0) {
    let front = railing(uv * OUTPUT + u.offset);
    col = railingColour(front);
    z = select(u.z, 10.0, front);
    vel = select(vec2f(u.gain, 0.0), u.stepPx, front) / OUTPUT;
  }
  // A sunlit white shoe crosses grainy asphalt as the eye follows, and comes down.
  let shoe = u.mode == 21.0 && all(abs(uv * OUTPUT + u.offset - vec2f(242.0, 80.0)) < vec2f(17.0, 9.0));
  if (u.mode == 21.0) {
    let road = vec2f(u.prevZ, 0.3 * u.prevZ);
    let grain = floor((uv * OUTPUT + road * u.gain) / 1.5);
    col = select(vec3f(0.05 + 0.07 * fract(sin(dot(grain, vec2f(12.9898, 78.233))) * 43758.5453)), vec3f(u.z / 30.0), shoe);
    z = select(30.0, 29.6, shoe);
    vel = select(road, u.stepPx, shoe) / OUTPUT;
  }
  if (u.mode == 22.0) {
    // The step holds the light's colour: 1 is an orange street lamp with next to no blue.
    col = plate(uv * OUTPUT) * u.gain * mix(vec3f(1.0), vec3f(1.0, 0.55, 0.04), u.stepPx.x);
    vel = vec2f(0.0);
  }
  if (u.mode == 23.0) { col = cyanSign(uv * OUTPUT + u.offset) * u.gain; vel = u.stepPx / OUTPUT; }
  if (u.mode == 24.0) { col = vec3f(glint(uv * OUTPUT)); vel = vec2f(0.0); }
  if (u.mode == 25.0) {
    // Only the light on the road changes: its depth, plane and motion are the road's own, and nothing covers it.
    col = vec3f(asphalt(uv * OUTPUT));
    vel = u.stepPx / OUTPUT;
    if (u.offset.y > 4.5 && beside(uv * OUTPUT + u.stepPx * u.gain).z > 0.5) { z = 1e8; }
  }
  if (u.mode == 26.0) {
    col = vec3f(asphalt(uv * OUTPUT));
    vel = flow(uv * OUTPUT) / OUTPUT;
    z = roadDepth(uv * OUTPUT);
  }
  var mask = 0.0;
  if (u.mode == 11.0) {
    // A reactive sprite crosses the sky without changing its depth or motion.
    // Once gone, the revealed background has no reaction mask of its own.
    let d = uv * OUTPUT + u.offset - vec2f(242.0, 80.0);
    let sprite = abs(d.x) < 2.75 && abs(d.y) < 2.5;
    z = 1e8;
    // u.z supplies the strength for this sky-only case.
    mask = select(0.0, u.z, sprite);
    col = mix(vec3f(0.20, 0.38, 0.8), vec3f(u.gain), mask);
    vel = vec2f(2.375, 0.0) / OUTPUT;
  }
  // The same wall in 2.5 cm march cells on the left and 10 cm raster units
  // on the right. Only a matching vis1.w means that the march supplied depth.
  let fine = u.mode == 10.0 && pixel.x < 160.0;
  let depth = 1.0 / select(z, z * 4.0, fine);
  return Pixel(vec4f(col, 1.0), vel, vec4f(0.0, 0.0, 0.0, select(0.0, depth, fine || u.mode == 14.0 || u.mode == 15.0 || u.mode == 16.0 || u.mode == 20.0 || u.mode >= 22.0 || (u.mode == 21.0 && !shoe))), mask, depth);
}
@fragment fn reference(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  if (u.mode >= 25.0 && u.offset.y < 3.5) { return vec4f(shadowEdge(pixel.xy), armEdge(pixel.xy), flow(pixel.xy)); }
  var sum = vec3f(0.0);
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      let at = floor(pixel.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0;
      let p = at + u.offset;
      if (u.mode == 25.0) { sum += vec3f(asphalt(at)); continue; }
      let wall = (p - 0.5 * OUTPUT) * (u.z / 30.0) + 0.5 * OUTPUT;
      if (u.mode == 22.0) { sum += vec3f(plate(p) * u.gain); continue; }
      sum += select(wires(select(p, wall, u.mode == 17.0)), railingColour(railing(p)), u.mode == 15.0);
    }
  }
  return vec4f(sum / 64.0, select(1.0, beside(pixel.xy + u.stepPx * u.gain).y, u.mode == 25.0 && u.offset.y > 4.5));
}`)
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
    const bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniform } }] })
    const reactive = tex('r8unorm')
    const targets = [color, velocity, vis1, reactive]
    const pipeline = (entryPoint, colors) => device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint, targets: colors.map(t => ({ format: t.format })) },
      depthStencil: entryPoint === 'scene' ? { format: depth.format, depthWriteEnabled: true, depthCompare: 'always' } : undefined,
    })
    // The two 16-byte visibility attachments cannot share one pass with the HDR inputs.
    const draw = await pipeline('scene', targets), drawRef = await pipeline('reference', [ref]), drawPlanes = await pipeline('planes', [vis0])
    const read = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const eye = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
    const input = { color: color.createView(), velocity: velocity.createView(), depth: depth.createView(), allocSize: size, outputSize: size, sharpness: 0 }
    // The two cameras of mode 26. Its plate lies below the middle of their picture, 330 px at its centre, which camera() has no
    // way to say: here the line of sight leans down to it and depth is still measured level.
    const LEAN = 330 / 514, road26 = { right: [1, 0, 0], tanHalf: 80 / 514 }
    const driving = step => ({ view: { ...road26, eye: [516000, 13, 663998 - step], up: [0, 1, 0], forward: [0, -LEAN, -1] },
      prevView: { ...road26, eye: [516000, 13, 663998], up: [0, 1, -LEAN], forward: [0, 0, -1] } })
    const view = z => camera([516000.03, 13.12, 663998.01 + z], [516000.03, 13.12, 663998.01], 70)
    const render = async (taa, frame, { z = 30, prevZ = z, delta = prevZ - z, mode = 0, gain = 1, scale = 1,
      jitter = [0, 0], step = [0, 0], offset = [step[0] * frame, step[1] * frame], reference = false, pixels = true, exposure, dt,
      voxelHistory } = {}) => {
      const renderSize = size.map(s => Math.round(s * scale))
      device.queue.writeBuffer(uniform, 0, new Float32Array([...renderSize, ...jitter, mode, z, prevZ, gain, ...offset, ...step]))
      const enc = device.createCommandEncoder()
      const scene = (pipe, colors) => {
        const pass = enc.beginRenderPass({
          colorAttachments: colors.map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
          depthStencilAttachment: pipe !== draw ? undefined : { view: input.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, bind)
        if (pipe !== drawRef) pass.setViewport(0, 0, ...renderSize, 0, 1)
        pass.draw(3)
        pass.end()
      }
      scene(draw, targets)
      const tagged = voxelHistory || mode === 15 || mode === 16 || mode === 20 || mode >= 21 || (mode === 14 && gain !== 1)
      if (mode === 10 || tagged) scene(drawPlanes, [vis0])
      if (reference) scene(drawRef, [ref])
      if (exposure !== undefined) device.queue.writeBuffer(eye, 0, new Float32Array([exposure]))
      taa.resolve(enc, {
        ...input, reactive: mode === 11 ? reactive.createView() : null,
        ...(mode === 10 && visibility), ...(tagged && { ...visibility, marchScale: 1 }),
        renderSize, jitter, voxelHistory, reset: frame === 0, ...(mode === 26 ? driving(step[1]) : { view: view(30 - delta), prevView: view(30) }), prevAspect: W / H,
        dt, exposureBuffer: exposure !== undefined ? eye : null,
      })
      if (pixels) {
        const copy = (texture, offset) => enc.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: W * 8, offset }, size)
        copy(taa.texture, 0)
        if (reference) copy(ref, W * H * 8)
      }
      device.queue.submit([enc.finish()])
      if (!pixels) return
      await read.mapAsync(GPUMapMode.READ)
      const data = new Float16Array(read.getMappedRange().slice(0, W * H * (reference ? 16 : 8)))
      read.unmap()
      if (!data.every(Number.isFinite)) throw new Error('non-finite output')
      return data
    }

    const images = {}
    const save = (data, name, offset = 0) => {
      if (!capture) return
      const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d'), image = ctx.createImageData(W, H)
      for (let i = 0; i < W * H * 4; i++) image.data[i] = i % 4 === 3 ? 255 : 255 * data[offset + i] ** (1 / 2.2)
      ctx.putImageData(image, 0, 0)
      return canvas.convertToBlob().then(async blob => { images[name] = new Uint8Array(await blob.arrayBuffer()).toBase64() })
    }
    const level = (data, i) => 255 * Math.sqrt(data[i * 4 + 1])

    // A runner's and a car's shadow go over the road as the camera follows them: they stay where they are on the screen and
    // the road goes by (#3308). The plate is a 320x160 piece of the 1280x720 picture, pixel for pixel. With a view 70
    // degrees high (514 px to the unit) from h above the road and d away, v m/s at 60 fps is 514 * h * (v / 60) / d^2 px a frame:
    // runner h 2, d 5, v 7: 4.80; car h 2.5, d 6, v 5: 2.97, and v 13: 7.74.
    // The truth for a pixel is the same frame and motion with the light always what it is there now, as for #3121. A speck
    // is over 10 levels of 255 (#3143) beyond what the grain round that pixel shows there.
    const movingShadows = async () => {
      const FRAMES = 28, FROM = 20, LEFT = 8, CLEAR = 4, STRIDE = 40, results = [], detail = [], lines = []
      const RUNNER = 0, CAR = 1, SUN = 2, SHADE = 3, CRACKED = 4, BESIDE = 5, SLANTED = 6, ALIKE = 7
      for (const [path, prepared] of [['prepared', true], ['full-resolution', false]]) {
        const pass = await createTaa(device, size, { prepared, depthHistory: true })
        // Nothing here changes its light, so a line beside something keeps what the finer samples give it.
        for (const scale of [0.67, 1]) for (const shape of [BESIDE, SLANTED, ALIKE]) for (const speed of [0.61, 2.97, 4.8, 7.74]) {
          const off = [0, 0, 0, 0], n = [0, 0, 0, 0], label = `beside-${['', 'slanted-', 'alike-'][shape - BESIDE]}${speed}-${path}-${scale}`
          let last
          for (let f = 0; f < FRAMES; f++) {
            const data = await render(pass, f, { mode: 25, gain: f, step: [0, -speed], offset: [0, shape], delta: 0, scale,
              jitter: upscaleJitter(f, Math.round(scale * W), W), voxelHistory: 'steady', reference: f >= FROM, pixels: f >= FROM })
            if (!data) continue
            last = data
            for (let y = 12; y < H - 12; y++) for (let x = 12; x < W - 12; x++) {
              const i = y * W + x, strip = Math.floor(x / 80)
              if (x % 80 < 4 || x % 80 > 75 || data[(i + W * H) * 4 + 3] < 0.5) continue
              off[strip] += (level(data, i) - level(data, i + W * H)) ** 2; n[strip]++
            }
          }
          await save(last, label)
          await save(last, `${label}-truth`, W * H * 4)
          lines.push({ path, scale, speed, slanted: shape !== BESIDE, alike: shape === ALIKE, off: off.map((v, i) => Math.sqrt(v / n[i])) })
        }
        for (const scale of [0.67, 1]) for (const [road, shapes, drive = 0] of [
          [[0.6, -4.8], [['runner', RUNNER]]], [[0.3, -2.97], [['car', CAR]]], [[0.6, -7.74], [['car', CAR]]],
          [[0, 0], [['runner', RUNNER], ['car', CAR]]], // the control: in the game a shadow that stands still is clean
          // Driving on over the road, whose depth changes from frame to frame: 25 m/s at 60 frames a second, 13 m/s at 30.
          [null, [['car', CAR]], 4.17],
        ]) {
          const still = !drive && !road[1], speed = drive || -road[1]
          const picture = (f, shape, more) => render(pass, f, { mode: drive ? 26 : 25, gain: f, step: drive ? [0, drive] : road, offset: [still ? 0.15 : f / STRIDE, shape], delta: 0, scale,
            jitter: upscaleJitter(f, Math.round(scale * W), W), voxelHistory: 'steady', ...more })
          const film = async shape => {
            const frames = []
            for (let f = 0; f < FRAMES; f++) frames.push(await picture(f, shape, { reference: shape < SUN, pixels: f >= (shape < SUN ? FROM - LEFT : FROM) }))
            return frames
          }
          const sun = await film(SUN), shade = await film(SHADE)
          if (!still && !drive) {
            // What the road itself must keep as it goes by: its grain, and thin cracks and scratches, against 64 samples.
            const off = [0, 0], count = [0, 0]
            let last
            for (let f = 0; f < FRAMES; f++) {
              const data = await picture(f, CRACKED, { reference: f >= FROM, pixels: f >= FROM })
              if (!data) continue
              last = data
              for (let y = 12; y < H - 12; y++) for (let x = 12; x < W - 12; x++) {
                const half = x < 156 ? 0 : x > 164 ? 1 : -1, i = y * W + x
                if (half >= 0) { off[half] += (level(data, i) - level(data, i + W * H)) ** 2; count[half]++ }
              }
            }
            const label = `road-${-road[1]}-${path}-${scale}`
            await save(last, label)
            await save(last, `${label}-truth`, W * H * 4)
            detail.push({ path, scale, speed: -road[1], grain: Math.sqrt(off[0] / count[0]), cracks: Math.sqrt(off[1] / count[1]) })
          }
          for (const [name, shape] of shapes) {
            const frames = await film(shape)
            const edge = (f, x, y) => x < 0 || y < 0 || x >= W || y >= H ? NaN : frames[f][(y * W + x + W * H) * 4]
            // Where this piece of road was k frames ago. Driving on, every place has a motion of its own.
            const back = (f, x, y, k) => {
              if (!drive) return [x + Math.round(road[0] * k), y + Math.round(road[1] * k)]
              let [u, v] = [x, y]
              for (; k > 0; k--) {
                const [h, w] = [Math.round(u), Math.round(v)]
                if (!(h >= 0 && w >= 0 && h < W && w < H)) return [-1, -1]
                const i = (w * W + h + W * H) * 4
                u += frames[f][i + 2]; v += frames[f][i + 3]
              }
              return [Math.round(u), Math.round(v)]
            }
            // Was this piece of road on the other side of the edge in the last frames? Of a shadow that stands, take a strip.
            const crossed = (f, x, y, lit) => {
              if (still) return Math.abs(edge(f, x, y)) < 20
              for (let k = 1; k <= LEFT; k++) {
                const before = edge(f - k, ...back(f, x, y, k))
                if (lit ? before < 0 : before > 0) return true
              }
              return false
            }
            // The streak an arm leaves is wide and faint. It shows in the mean of 3x3 pixels, in which grain is small.
            const arm = { n: 0, over: 0, faint: 0, worst: 0, mean: 0 }, armAt = (f, x, y) => x < 0 || y < 0 || x >= W || y >= H ? NaN : frames[f][(y * W + x + W * H) * 4 + 1]
            const streak = (data, f) => {
              for (let y = 12; y < H - 12; y++) for (let x = 12; x < W - 12; x++) {
                if (!(edge(f, x, y) >= 3)) continue
                let was = false
                for (let k = 1; k <= LEFT; k++) was ||= armAt(f - k, ...back(f, x, y, k)) < 0
                if (!was) continue
                let dark = 0
                for (let v = -1; v <= 1; v++) for (let h = -1; h <= 1; h++) dark += (level(sun[f], (y + v) * W + x + h) - level(data, (y + v) * W + x + h)) / 9
                arm.n++; arm.mean += dark
                if (dark > 10) arm.over++
                if (dark > 5) arm.faint++
                arm.worst = Math.max(arm.worst, dark)
              }
            }
            const count = (data, f, total) => {
              for (let y = 12; y < H - 12; y++) for (let x = 12; x < W - 12; x++) {
                const d = edge(f, x, y), lit = d > 0
                // The soft edge itself is left out, and what the resolve mixes across it.
                if (Math.abs(d) < CLEAR || !crossed(f, x, y, lit)) continue
                const truth = (lit ? sun : shade)[f], side = lit ? total.dark : total.light
                let beyond = Infinity
                for (let v = -1; v <= 1; v++) for (let h = -1; h <= 1; h++) {
                  const off = level(data, y * W + x) - level(truth, (y + v) * W + x + h)
                  beyond = Math.min(beyond, lit ? -off : off)
                }
                side.n++
                if (beyond > 10) side.over++
                side.worst = Math.max(side.worst, beyond)
              }
              return total
            }
            const none = () => ({ dark: { n: 0, over: 0, worst: 0 }, light: { n: 0, over: 0, worst: 0 } })
            const total = none()
            for (let f = FROM; f < FRAMES; f++) { count(frames[f], f, total); if (shape === RUNNER && !still) streak(frames[f], f) }
            const last = FRAMES - 1, label = `shadow-${name}-${still ? 'still' : drive ? 'driving' : speed}-${path}-${scale}`
            await save(frames[last], label)
            if (capture) await save(frames[last].map((v, i) => i >= W * H * 4 ? v : (frames[last][(i >> 2) * 4 + W * H * 4] > 0 ? sun : shade)[last][i]), `${label}-truth`)
            // The last frame again with no history at all. No fix can ask for less than this leaves.
            const fresh = count(await picture(0, shape, { gain: last, offset: [still ? 0.15 : last / STRIDE, shape], jitter: upscaleJitter(last, Math.round(scale * W), W) }), last, none())
            results.push({ name, path, scale, speed, drive, ...total, fresh, arm })
          }
        }
        pass.destroy()
      }
      return { shadows: results, roads: detail, lines }
    }
    const { shadows, roads, lines } = await movingShadows()
    if (only) {
      read.destroy(); uniform.destroy(); eye.destroy()
      for (const t of [color, velocity, depth, ref, vis0, vis1, reactive]) t.destroy()
      const error = await device.popErrorScope()
      return { shadows, roads, lines, images, faults: [...gpu.faults, ...(error ? [error.message] : [])] }
    }

    const mean = (data, c = 3, x0 = 48, x1 = 136) => {
      let sum = 0
      for (let y = 44; y < 116; y++) for (let x = x0; x < x1; x++) sum += data[(y * W + x) * 4 + c]
      return sum / ((x1 - x0) * 72)
    }
    const spriteTrail = async (taa, gain, strength) => {
      const sky = [0.2, 0.38, 0.8].map(Math.sqrt)
      let worst = 0
      const speed = 7.375
      for (let f = 0; f < 20; f++) {
        const data = await render(taa, f, { mode: 11, z: strength, step: [speed, 0], scale: 0.8, jitter: upscaleJitter(f, 256, W), gain })
        const center = 242 - f * speed
        for (let y = 74; y < 86; y++) for (let x = Math.ceil(center + 5); x < center + 26; x++) {
          const i = (y * W + x) * 4
          for (let k = 0; k < 3; k++) {
            worst = Math.max(worst, Math.abs(Math.sqrt(data[i + k]) - sky[k]))
          }
        }
      }
      return worst
    }
    const railingError = async (taa, z, backgroundSpeed) => {
      let sq = 0, n = 0, maxChange = 0, previous
      // A hard stop leaves the rails fixed, with the sampling jitter still cycling.
      for (let f = 0; f < 34; f++) {
        const moving = f <= 10
        const data = await render(taa, f, { mode: 15, z, gain: moving ? backgroundSpeed : 0,
          step: [moving ? 1.375 : 0, 0], offset: [1.375 * Math.min(f, 10), 0], scale: 0.8,
          jitter: upscaleJitter(f, 256, W), reference: moving && f >= 5, pixels: f >= 5 })
        if (!data) continue
        for (let y = 10; y < H - 10; y++) for (let x = 14; x < W - 14; x++) {
          const i = (y * W + x) * 4
          if (moving) {
            sq += (Math.sqrt(data[i]) - Math.sqrt(data[i + W * H * 4])) ** 2
            n++
          } else if (f >= 14) {
            maxChange = Math.max(maxChange, Math.abs(Math.sqrt(data[i]) - Math.sqrt(previous[i])))
          }
        }
        previous = data
      }
      return { error: Math.sqrt(sq / n), maxChange }
    }
    // Adjacent half-pixel facets. Every phase sees a different pair of faces,
    // even though the surface is fixed. The same IDs changing on an actual
    // edit must instead replace all history (planeError below).
    const facets = async (taa, grazing = false, streaming = false) => {
      let sum = 0, n = 0, previous
      for (let f = 0; f < 28; f++) {
        const right = f % 2 === 1
        const data = await render(taa, f, { mode: grazing ? 20 : 16, scale: grazing ? 0.8 : 1,
          z: grazing ? (right ? 3170 : 2750) : 30, gain: right ? 32 : 71,
          jitter: [right ? 0.25 : -0.25, 0], offset: [streaming ? 1 : 0, 0],
          voxelHistory: streaming ? 'streaming' : 'steady', pixels: f >= 11 })
        if (!data) continue
        if (previous) for (let x = 12; x < W - 12; x++) {
          const i = (72 * W + x) * 4 + 1
          sum += (Math.sqrt(data[i]) - Math.sqrt(previous[i])) ** 2
          n++
        }
        previous = data
      }
      return Math.sqrt(sum / n)
    }
    const controls = []
    for (const [prepared, depthHistory] of [[true, true], [false, true], [true, false], [false, false]]) {
      const taa = await createTaa(device, size, { prepared, depthHistory })
      const run = async (change, base = {}) => {
        for (let i = 0; i < 12; i++) await render(taa, i, { ...base, pixels: false })
        return render(taa, 12, change)
      }
      // The reveal has identical camera motion and velocities, but the old depth belongs
      // to a different surface. The chase instead has real object motion and a stationary image.
      const zoom = mean(await run({ z: 12, prevZ: 30 }))
      const fine = await run({ mode: 10, z: 12, prevZ: 30 }, { mode: 10 })
      const marched = mean(fine), raster = mean(fine, 3, W - 136, W - 48)
      const reveal = mean(await run({ z: 12, prevZ: 30 }, { z: 12 }))
      const chase = mean(await run({ mode: 1, delta: 18, z: 12 }, { z: 12 }))
      const still = mean(await run({ z: 12 }, { z: 12 }))
      const overlay = await run({ mode: 2 })
      const beside = mean(overlay, 3, 159, 160), centre = mean(overlay, 3, 160, 161)
      const light = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4 }), 0)
      const dark = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4, gain: 0.55 }), 0)
      const compareFresh = async (change, base, stride) => {
        const result = await run(change, base), fresh = await render(taa, 0, change)
        let max = 0
        for (let y = 24; y < 136; y++) for (let x = 64; x < 128; x += stride) {
          const i = (y * W + x) * 4
          for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(result[i + c] - fresh[i + c]))
        }
        return max
      }
      const revealError = await compareFresh({ mode: 9, z: 12, prevZ: 30 }, { mode: 4, z: 12 }, 1)
      const editError = await compareFresh({ mode: 9, jitter: [-0.125, -0.125] }, { mode: 4 }, 2)
      const layered = { mode: 14, jitter: [-0.125, -0.125] }
      const layeredError = await compareFresh({ ...layered, z: 12 }, layered, 1)
      // Tags are 8-bit hashes. An edit can keep the same hash at a different depth.
      const reused = { ...layered, gain: 32 }
      const reusedError = await compareFresh({ ...reused, z: 12 }, reused, 1)
      const pair = { mode: 16, gain: 32, jitter: [-0.125, -0.125] }
      const planeError = await compareFresh({ ...pair, gain: 71 }, pair, 1)
      const facetChange = depthHistory ? await facets(taa) : null
      const grazingChange = depthHistory ? await facets(taa, true) : null
      const streamChange = depthHistory ? await facets(taa, true, true) : null
      // At the same static pixel an edit replaces just the nearer facet.
      // The far wall and the luminance bounds of the neighbourhood persist.
      const wall = { mode: 20, z: 2750, gain: 71, jitter: [-0.125, -0.125] }
      const singleError = depthHistory ? await compareFresh({ ...wall, z: 3170, gain: 32 }, wall, 2) : null
      // A new sector can also reveal a wall nearer than anything in the old
      // picture. Depth agreement must hold both ways, even during streaming.
      const incoming = { ...wall, z: 2210, gain: 32, voxelHistory: 'streaming' }
      const streamError = depthHistory ? await compareFresh(incoming, wall, 2) : null
      const illumination = { mode: 4, jitter: [0.25, 0.125], voxelHistory: 'steady' }
      const lightError = depthHistory ? await compareFresh({ ...illumination, gain: 0.55 }, illumination, 1) : null
      const facetLight = { ...pair, voxelHistory: 'steady' }
      const edgeLightError = depthHistory ? await compareFresh({ ...facetLight, gain: 71, offset: [0, 0.55] }, facetLight, 1) : null
      const vfx = Math.max(await spriteTrail(taa, 0.95, 0.875), await spriteTrail(taa, 0.012, 0.875), await spriteTrail(taa, 1, 0.1))
      const rail = depthHistory ? await railingError(taa, 18, 0.75) : null
      const flush = depthHistory ? await railingError(taa, 10, 1.375) : null
      controls.push({
        prepared, depthHistory, rail, flush, vfx, facetChange, grazingChange, streamChange, singleError, streamError,
        lightError, edgeLightError, reusedError, layeredError, planeError, marched, raster,
        revealError, editError, zoom, reveal, chase, still, beside, centre, light, dark,
      })
      taa.destroy()
    }

    const motion = []
    const residual = (p, j) => Math.sqrt(p[j]) - Math.sqrt(p[j + W * H * 4])
    const taa = await createTaa(device, size, { prepared: true, depthHistory: true })
    const phone = await createTaa(device, size, { prepared: true, depthHistory: false })
    const phoneLegacy = await createTaa(device, size, { prepared: false, depthHistory: false })
    const switches = [1, 0.8, 0.67, 0.59, 0.8]
    for (const [scale, step, ratio = 1, pattern = 3, pass = taa, phoneTag = ''] of [
      [0.67, [7, 1]], [0.8, [3.375, -0.25]], [1, [1.5, 0.5]],
      [0.8, [0, 0], 1.08], [0.8, [0, 0], 0.93],
      [0.8, [1.375, -0.25], 1, 18], [switches, [7, 1]],
      [0.67, [7, 1], 1, 3, phone, 'phone-prep'], [switches, [7, 1], 1, 3, phone, 'phone-prep'], [0.8, [1.375, -0.25], 1, 18, phone, 'phone-prep'],
      [0.67, [7, 1], 1, 3, phoneLegacy, 'phone-legacy'], [switches, [7, 1], 1, 3, phoneLegacy, 'phone-legacy'], [0.8, [1.375, -0.25], 1, 18, phoneLegacy, 'phone-legacy'],
    ]) {
      const dolly = ratio !== 1
      const changing = Array.isArray(scale)
      const name = dolly ? (ratio > 1 ? 'approach' : 'retreat') : pattern === 18 ? 'equal-luminance' : 'pan'
      const label = changing ? 'scale-switch' : `${name}-${scale}`
      let err = 0, changes = 0, n = 0, first = 0, border = 0, samples = 0, previous = null
      for (let f = 0; f < (dolly ? 22 : 32); f++) {
        // Change scale mid-cycle and keep the live phase cursor across transitions.
        const active = changing ? scale[Math.floor(f / 4) % scale.length] : scale
        const jitter = nextJitter(Math.round(active * W), W, f === 0)
        const z = 30 * ratio ** (12 - f), measure = f >= (dolly ? 7 : 15)
        const data = await render(pass, f, { mode: dolly ? 17 : pattern, step, scale: active, jitter, z, prevZ: z * ratio,
          reference: measure, pixels: measure })
        if (!data) continue
        // Residual vs the 8x8 reference in display space. Reproject the residual by integer motion
        // for the whole-pixel pan. Fractional pans measure spatial error, avoiding a second filter.
        if (previous) for (let y = 10; y < H - 10; y++) for (let x = 12; x < W - 12; x++) {
          const i = (y * W + x) * 4
          for (let j = i; j < i + 3; j++) {
            const d = residual(data, j)
            err += d * d
            if (!dolly && Number.isInteger(step[0])) changes += (d - residual(previous, j + (step[0] + W * step[1]) * 4)) ** 2
            n++
          }
        }
        // On the 7 px pan, measure the unseen strip and its next four
        // frames separately from the interior. Each strip has equal area.
        if (previous && step[0] === 7) for (let y = 10; y < H - 10; y++) for (let x = W - 35; x < W; x++) {
          const i = (y * W + x) * 4
          const sq = residual(data, i) ** 2 + residual(data, i + 1) ** 2 + residual(data, i + 2) ** 2
          if (x >= W - 7) {
            first += sq
            samples += 3
          } else border += sq
        }
        previous = data
      }
      await save(previous, phoneTag ? `${phoneTag}-${label}` : label)
      await save(previous, `ref-${changing ? label : name === 'pan' ? scale : name}`, W * H * 4)
      motion.push({ scale, name, phone: Boolean(phoneTag), phoneTag, rmse: Math.sqrt(err / n), shimmer: Math.sqrt(changes / n),
        first: samples ? Math.sqrt(first / samples) : null, border: samples ? Math.sqrt(border / (4 * samples)) : null })
    }
    // A one-pixel sample exactly in the centre of the asphalt gap cannot
    // contain either yellow line, even after a full pixel box integration.
    const stripeTint = async pass => {
      let tint = 0, count = 0
      for (let f = 0; f < 22; f++) {
        const step = [3.375, -0.25]
        const data = await render(pass, f, { mode: 13, scale: 0.8, jitter: upscaleJitter(f, 256, W), step, pixels: f >= 9 })
        if (!data) continue
        for (let y = 12; y < H - 12; y++) {
          const x = Math.floor(160 - step[0] * f - (y + 0.5 - 80 + step[1] * f) * 0.76)
          const i = (y * W + x) * 4
          tint += (Math.sqrt(data[i]) - Math.sqrt(data[i + 2])) ** 2
          count++
        }
      }
      return Math.sqrt(tint / count)
    }
    const gapTint = await stripeTint(taa), phoneTint = await stripeTint(phone), phoneLegacyTint = await stripeTint(phoneLegacy)
    phone.destroy()
    phoneLegacy.destroy()
    // Track both the colour of the moving sign and its stability after
    // stopping. No mixture of the two colours can leave their blue range.
    const sign = []
    for (const scale of [0.67, 0.8]) {
      let previous, chromaSq = 0, pairs = 0, worstBlue = 0
      for (let f = 0; f < 32; f++) {
        const data = await render(taa, f, { mode: 19, scale, jitter: upscaleJitter(f, Math.round(scale * W), W),
          offset: [Math.min(10, f) * 3.375, 0], step: [f <= 10 ? 3.375 : 0, 0], pixels: f >= 4 })
        if (!data) continue
        for (let y = 10; y < H - 10; y++) for (let x = 12; x < W - 12; x++) {
          const i = (y * W + x) * 4
          const blue = Math.sqrt(data[i + 2])
          worstBlue = Math.max(worstBlue, Math.sqrt(0.030) - blue, blue - Math.sqrt(0.037))
          if (f >= 16) {
            const red = Math.sqrt(data[i]) - Math.sqrt(previous[i])
            chromaSq += (red - (blue - Math.sqrt(previous[i + 2]))) ** 2
            pairs++
          }
        }
        previous = data
      }
      sign.push({ scale, worstBlue, shimmer: Math.sqrt(chromaSq / pairs) })
    }
    const cable = []
    for (const [mode, speed] of [[5, 7.375], [6, 0], [8, 7.375], [8, 3.125], [12, 7.375], [12, 2.95]]) {
      let prev = null, maxTrail = 0, trail = 0, n = 0, edge = 0, ne = 0
      for (let f = 0; f < 24; f++) {
        const jitter = upscaleJitter(f, 256, W)
        // The last four frames are a hard stop. The line and its background
        // stay at their final positions, with both velocities set to zero.
        const dx = Math.min(f, 19) * speed
        const data = await render(taa, f, { mode, step: [f > 19 ? 0 : speed, 0], offset: [dx, 0], scale: 0.8, jitter, pixels: f >= 8 })
        if (prev) for (let y = 8; y < H - 8; y++) {
          const center = 242 + (y + 0.5 - 80) * 0.47 - dx
          for (let x = Math.floor(center) - 3; x < center + 32; x++) {
            const i = (y * W + x) * 4 + 1
            if (x + 0.5 - center > 4) {
              const d = Math.abs(Math.sqrt(data[i]) - Math.sqrt(0.38))
              trail += d * d
              maxTrail = Math.max(maxTrail, d)
              n++
            } else if (!speed) {
              edge += (Math.sqrt(data[i]) - Math.sqrt(prev[i])) ** 2
              ne++
            }
          }
        }
        prev = data
      }
      await save(prev, `cable-${mode}-${speed}`)
      cable.push({ mode, speed, maxTrail, trail: Math.sqrt(trail / n), edge: Math.sqrt(edge / Math.max(1, ne)) })
    }

    // The road a sunlit shoe has left, four pixels and more from it. The road has a grain of its own, so finer samples are
    // kept there for its detail, and the shoe's edge must not be taken for some of it (#2498): hardly a pixel is brighter
    // than the lightest grain (0.12).
    const steps = [], legacy = await createTaa(device, size, { prepared: false, depthHistory: true })
    for (const [pass, name] of [[taa, 'prepared'], [legacy, 'full-resolution']]) for (const [scale, speed, road] of [[0.67, 3.375, 1.3], [0.8, 5.25, 1.3], [1, 1.375, 1.3], [0.8, 5.25, 4.2]]) {
      let worst = 0, over = 0, n = 0, last
      for (let f = 0; f < 26; f++) {
        const going = f <= 16, dx = Math.min(f, 16) * speed
        const data = await render(pass, f, { mode: 21, gain: f, z: 90, prevZ: road, delta: 0, scale, jitter: upscaleJitter(f, Math.round(scale * W), W),
          step: [going ? speed : 0, 0], offset: [dx, 0], voxelHistory: 'steady', pixels: f >= 6 })
        if (!data) continue
        last = data
        for (let y = 66; y < 94; y++) for (let x = 100; x < 300; x++) {
          const ax = Math.abs(x + 0.5 + dx - 242) - 17, ay = Math.abs(y + 0.5 - 80) - 9
          if (Math.max(ax, ay) < 4) continue
          const bright = Math.sqrt(data[(y * W + x) * 4 + 1]) - Math.sqrt(0.12)
          worst = Math.max(worst, bright); n++
          if (bright > 0.04) over++
        }
      }
      await save(last, `step-${name}-${road}-${scale}`)
      steps.push({ name, road, scale, speed, worst, over: over / n })
    }
    legacy.destroy()

    // Headlights or a cloud change the light on a still street over half a second. Its stored detail must arrive at the
    // same picture as if the light had always been so (#3121), and lettering in constant light must not wander to get there.
    const relit = async (from, to, scale = 1, { mode = 22, step = [0, 0] } = {}) => {
      const frames = [], width = Math.round(scale * W)
      for (let f = 0; f < 312; f++) {
        const gain = from + (to - from) * Math.min(1, Math.max(0, (f - 63) / 32))
        const data = await render(taa, f, { mode, step, offset: [0, 0], gain, scale, jitter: upscaleJitter(f, width, W), voxelHistory: 'steady', reference: f === 311, pixels: f >= 304 || (f >= 264 && f < 272) })
        if (data) frames.push(data)
      }
      return { early: frames.slice(0, 8), late: frames.slice(8) }
    }
    const plate = (x0, x1, fn) => {
      let sum = 0, peak = 0, n = 0
      for (let y = 12; y < H - 12; y++) for (let x = x0; x < x1; x++) { const d = fn(y * W + x); sum += d; peak = Math.max(peak, d); n++ }
      return { mean: sum / n, peak }
    }
    const relightStart = performance.now(), relight = []
    const bright = await relit(0.25, 0.25), dim = await relit(0.15, 0.15)
    for (const [name, ramp, always] of [['rise', await relit(0.15, 0.25), bright], ['fall', await relit(0.25, 0.15), dim]]) {
      const settled = (x0, x1) => plate(x0, x1, i => ramp.late.reduce((s, d, k) => s + Math.abs(level(d, i) - level(always.late[k], i)), 0) / 8)
      relight.push({ name, grain: settled(12, 96).mean, stripes: settled(120, 200).mean, letters: settled(224, 308).mean,
        // The same jitter phases 40 frames apart, then the spread across one cycle of phases.
        wander: plate(224, 308, i => Math.max(...always.late.map((d, k) => Math.abs(level(d, i) - level(always.early[k], i))))),
        shimmer: plate(224, 308, i => { const v = always.late.map(d => level(d, i)); return Math.max(...v) - Math.min(...v) }).mean })
      await save(ramp.late[7], `relight-${name}`)
      await save(always.late[7], `relight-${name}-always`)
    }
    // The 8x8 reference has no history to bias. A mean over the whole patch of grain leaves out what reconstruction does
    // to single pixels, and shows a slow pull of the stored average towards black or white.
    const bias = data => {
      let out = 0, ref = 0, n = 0
      for (let y = 12; y < H - 12; y++) for (let x = 12; x < 96; x++) { const i = y * W + x; out += data[i * 4 + 1]; ref += data[(i + W * H) * 4 + 1]; n++ }
      return 255 * (Math.sqrt(out / n) - Math.sqrt(ref / n))
    }
    const levelBias = [bias(bright.late[7]), bias(dim.late[7])]
    const small = { bright: await relit(0.25, 0.25, 0.67), rise: await relit(0.15, 0.25, 0.67), dim: await relit(0.15, 0.15, 0.67), fall: await relit(0.25, 0.15, 0.67) }
    const upscaled = [['rise', 'bright'], ['fall', 'dim']].map(([a, b]) => ({ name: a, regions: [[12, 96], [120, 200], [224, 308]].map(([x0, x1]) =>
      plate(x0, x1, i => small[a].late.reduce((t, d, k) => t + Math.abs(level(d, i) - level(small[b].late[k], i)), 0) / 8).mean) }))
    // The same grain under an orange lamp that comes up, and the two signs of the next test in a changing light.
    const after = async (from, to, options, x0, x1, channel = 1) => {
      const a = await relit(from, to, 1, options), b = await relit(to, to, 1, options)
      return plate(x0, x1, i => a.late.reduce((t, d, k) => t + 255 * Math.abs(Math.sqrt(d[i * 4 + channel]) - Math.sqrt(b.late[k][i * 4 + channel])), 0) / 8).mean
    }
    const lamp = [await after(0.15, 0.25, { step: [1, 0] }, 12, 96), await after(0.15, 0.25, { step: [1, 0] }, 120, 200)]
    const signs = { gold: await after(0.6, 1, { mode: 19 }, 12, 100), cyan: await after(0.6, 1, { mode: 23 }, 12, 100, 0) }
    // Two colours of a sign share a channel, which the resolve holds at its local mean. A sign must not go on changing
    // after the camera has stopped. Compare whole cycles of the jitter 160 frames apart.
    const drift = []
    for (const [name, mode] of [['gold on green', 19], ['cyan on white', 23]]) {
      const sums = [new Float64Array(W * H), new Float64Array(W * H)]
      for (let f = 0; f < 208; f++) {
        const at = f >= 200 ? 1 : f >= 40 && f < 48 ? 0 : -1
        const data = await render(taa, f, { mode, step: [f <= 10 ? 3.375 : 0, 0], offset: [Math.min(10, f) * 3.375, 0], jitter: upscaleJitter(f, W, W),
          voxelHistory: 'steady', pixels: at >= 0 })
        if (data) for (let i = 0; i < W * H; i++) sums[at][i] += (mode === 19 ? level(data, i) : 255 * Math.sqrt(data[i * 4])) / 8
      }
      drift.push({ name, ...plate(12, 100, i => Math.abs(sums[1][i] - sums[0][i])) })
    }
    const relightSeconds = (performance.now() - relightStart) / 1000

    // Read the stored quartet itself. Bright metal beside dark cloth at a low exposure is where giving rounding back could
    // take a quadrant below zero, which packs as the brightest code (#3121).
    let accumulate = ''
    const quartets = []
    const watched = new Proxy(device, { get(d, k) {
      if (k === 'createShaderModule') return desc => { if (desc.code.includes('fn cs_accumulate(')) accumulate = desc.code; return d.createShaderModule(desc) }
      if (k === 'createTexture') return desc => {
        if (!/^taa-meta-/.test(desc.label ?? '')) return d.createTexture(desc)
        const t = d.createTexture({ ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC })
        quartets.push(t)
        return t
      }
      const v = Reflect.get(d, k, d)
      return typeof v === 'function' ? v.bind(d) : v
    } })
    const codesOf = async texture => {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: W * 8 }, size)
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ, 0, W * H * 8)
      const bytes = new Uint8Array(read.getMappedRange(0, W * H * 8).slice(0))
      read.unmap()
      let lo = 255, hi = 0
      for (let y = 12; y < H - 12; y++) for (let x = 12; x < W - 12; x++) for (let q = 4; q < 8; q++) {
        const c = bytes[(y * W + x) * 8 + q]
        lo = Math.min(lo, c); hi = Math.max(hi, c)
      }
      return [lo, hi]
    }
    const seen = await createTaa(watched, size, { prepared: true, depthHistory: true })
    const glints = []
    for (const [gain, exposure] of [[36, 0.05], [36, 0.1], [9, 0.05], [3, 0.25], [0.9, 1]]) {
      let lo = 255, hi = 0
      for (let f = 0; f < 96; f++) {
        const show = f >= 24
        await render(seen, f, { mode: 24, gain, exposure, jitter: upscaleJitter(f, W, W), voxelHistory: 'steady', pixels: false })
        if (show) for (const t of quartets.slice(-2)) { const [a, b] = await codesOf(t); lo = Math.min(lo, a); hi = Math.max(hi, b) }
      }
      glints.push({ gain, exposure, lo, hi, most: Math.round(255 * gain / (1 + gain)) })
    }
    seen.destroy()
    // The shader's own function on one pixel, for each phase of the jitter. Whatever the colour history says, a quadrant may
    // take back half a code and then move towards its samples. It can end neither below nor above both.
    const probe = device.createShaderModule({ code: accumulate + `
@group(1) @binding(0) var<storage, read_write> probe: array<vec4f, 3>;
@compute @workgroup_size(1) fn probe_sub() {
  probe[2] = accumulateSub(vec2f(0.5), vec2f(0.5), probe[0], probe[1].x, probe[1].y);
}` })
    const probePipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: probe, entryPoint: 'probe_sub' } })
    const one = device.createTexture({ format: 'rg32uint', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const paramsBuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const inout = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    const at = name => Number(new RegExp(`@group\\(0\\) @binding\\((\\d+)\\) var(?:<uniform>)? ${name}:`).exec(accumulate)[1])
    const groups = [device.createBindGroup({ layout: probePipe.getBindGroupLayout(0), entries: [
      { binding: at('params'), resource: { buffer: paramsBuf } }, { binding: at('metaIn'), resource: one.createView() }] }),
    device.createBindGroup({ layout: probePipe.getBindGroupLayout(1), entries: [{ binding: 0, resource: { buffer: inout } }] })]
    const mean4 = list => list.reduce((a, b) => a + b, 0) / 4
    const quadrants = { cases: 0, below: 0, above: 0, worst: null }
    const subPixel = async (codes, exposure, histY, taps, prior, f) => {
      const params = new Float32Array(40)
      params.set([1, 1, 1, 1, 14.8, 14.8, exposure, 0, 1, 1, 1, 1, 1, 1, 1, 1, ...upscaleJitter(f, W, W)])
      device.queue.writeBuffer(paramsBuf, 0, params)
      device.queue.writeTexture({ texture: one }, new Uint32Array([0, codes[0] | codes[1] << 8 | codes[2] << 16 | codes[3] << 24]), { bytesPerRow: 8 }, [1, 1])
      device.queue.writeBuffer(inout, 0, new Float32Array([...taps.map(y => y * exposure / (1 + y * exposure)), prior, histY, 0, 0]))
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
      pass.setPipeline(probePipe)
      groups.forEach((g, k) => pass.setBindGroup(k, g))
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(inout, 32, read, 0, 16)
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ, 0, 16)
      const out = [...new Float32Array(read.getMappedRange(0, 16))]
      read.unmap()
      return out
    }
    for (const codes of [[59, 3, 3, 248], [0, 0, 1, 250], [248, 59, 3, 3], [33, 34, 33, 80]]) for (const exposure of [0.05, 0.1, 1]) {
      for (const histY of [0.293, 0.02, 0.8]) for (const taps of [[0, 0, 0, 36], [36, 0, 0, 0], [0.25, 0.2, 0.2, 0.3]]) for (let f = 0; f < 8; f++) {
        const out = await subPixel(codes, exposure, histY, taps, 96, f)
        quadrants.cases++
        out.forEach((v, q) => {
          const old = codes[q] / (255 - codes[q]), half = (1 + old) ** 2 / 510
          // 1% of a code for the 8-bit and Karis round trips.
          const under = Math.max(0, Math.min(old - half, ...taps)) - v - half / 50, over = v - Math.max(old + half, ...taps) - half / 50
          if (under > 0) quadrants.below++
          if (over > 0) quadrants.above++
          if (Math.max(under, over) > (quadrants.worst?.by ?? 0)) quadrants.worst = { by: Math.max(under, over), v, codes, exposure, histY, taps, phase: f, q }
        })
      }
    }
    // With a prior so strong that the samples move nothing, what is left is the rounding given back. Where the quartet has
    // room for all of it, its mean is the colour history's again, also when the quadrants that go first cannot hold it.
    const returned = { cases: 0, off: 0, worst: null }
    for (const codes of [[59, 3, 3, 248], [248, 59, 3, 3], [33, 34, 33, 80], [120, 20, 90, 20]]) for (const exposure of [0.1, 1]) {
      const old = codes.map(c => c / (255 - c)), before = mean4(old)
      for (const part of [-0.8, -0.3, 0.3, 0.8]) for (const taps of [[0, 0, 0, 36], [36, 0, 0, 0], [0.25, 0.2, 0.2, 0.3]]) for (let f = 0; f < 8; f++) {
        const room = mean4(old.map(o => part < 0 ? Math.min((1 + o) ** 2 / 510, o) : (1 + o) ** 2 / 510)), want = before + part * room
        const got = mean4(await subPixel(codes, exposure, want * exposure / (1 + want * exposure), taps, 1e9, f)), off = Math.abs(got - want) / room
        returned.cases++
        if (off > 0.02) returned.off++
        if (off > (returned.worst?.off ?? 0)) returned.worst = { off, got, want, codes, exposure, part, taps, phase: f }
      }
    }
    for (const x of [one, paramsBuf, inout]) x.destroy()

    // Known input radiance and nontrivial exposure steps make accidental pre-exposure or
    // double tone mapping observable. Exposure alone must never drop the surface's confidence.
    let exposureError = 0, lastConfidence = 0
    for (const [f, exposure] of [1, 0.25, 0.125, 2, 4, 1, 0.5, 1, 4, 1, 0.25, 2].entries()) {
      const data = await render(taa, f, { mode: 7, exposure })
      exposureError = Math.max(exposureError, Math.abs(mean(data, 0) - 0.2), Math.abs(mean(data, 2) - 0.8))
      lastConfidence = mean(data)
    }

    // At pixel (100,80) these phases land exactly on the sample centre. After
    // four native samples + one half-scale sample alpha must encode five samples
    // against the new area-dependent cap. A refresh change re-encodes it again.
    const i = (80 * W + 100) * 4 + 3
    for (let f = 0; f < 4; f++) await render(taa, f, { pixels: false })
    const half = (await render(taa, 4, { scale: 0.5, jitter: [-0.25, -0.25] }))[i]
    const native = (await render(taa, 5, { dt: 1 / 120 }))[i]
    const stats = taa.stats()
    taa.releaseTargets()
    const trimmed = taa.stats()
    const resumed = await render(taa, 6, { mode: 7 })
    const drs = { half, native, trimmed, confidence: resumed[i], value: resumed[i - 3], reset: taa.stats().resets - stats.resets }
    taa.destroy()
    read.destroy(); uniform.destroy(); eye.destroy()
    for (const t of [color, velocity, depth, ref, vis0, vis1, reactive]) t.destroy()
    const error = await device.popErrorScope()
    return { shadows, roads, lines, relight, relightSeconds, levelBias, upscaled, lamp, signs, drift, glints, quadrants, returned, steps, gapTint, phoneTint, phoneLegacyTint, sign, motion, controls, stats, drs, jitterOK, cable, exposureError, lastConfidence, images, faults: [...gpu.faults, ...(error ? [error.message] : [])] }
  }, { capture: Boolean(capture), only: Boolean(only), edit: switchName && SWITCHES[switchName] })
  if (capture) {
    mkdirSync(capture, { recursive: true })
    for (const [name, image] of Object.entries(report.images)) writeFileSync(join(capture, name + '.png'), Buffer.from(image, 'base64'))
  }
  // A person sees a spot 10 levels off (#3143). One pixel in 1,000 of the road beside the edge is a few lone pixels in a
  // frame, which pass for grain. None of them may stand out by more than twice what can just be seen.
  for (const s of report.shadows) {
    const say = ({ n, over, worst }) => `${(1000 * over / n).toFixed(1)} of 1,000 pixels, worst ${worst.toFixed(0)} levels`
    const ok = [s.dark, s.light].every(({ n, over, worst }) => n > 0 && over / n <= 1e-3 && worst <= 20)
    check(ok, `${s.path} ${s.name}'s shadow ${s.drive ? `driving on at ${(s.drive * 6).toFixed(0)} m/s` : s.speed ? `with the road going by at ${s.speed} px a frame` : 'standing still'} at ${s.scale}x: dark specks on sunlit road ${say(s.dark)}; light specks in the shadow ${say(s.light)}`)
    // The arm by itself, in means of 3x3 pixels: among the whole wake its narrow streak is too few pixels to count.
    const { n, over, faint, worst, mean } = s.arm
    if (n) check(over / n <= 2e-3 && faint / n <= 0.025, `${s.path} the streak behind the runner's arm at ${s.scale}x: ${(1000 * over / n).toFixed(1)} of 1,000 places over 10 levels dark and ${(1000 * faint / n).toFixed(1)} over 5, worst ${worst.toFixed(0)}, mean ${(mean / n).toFixed(1)}`)
    console.log(`       with no history: dark ${say(s.fresh.dark)}; light ${say(s.fresh.light)}`)
  }
  // Half of what can just be seen for the thin lines, a quarter for the grain. Without the finer samples the lines are 6 to 8 off.
  for (const r of report.roads) {
    check(r.grain <= 2.5 && r.cracks <= 5, `${r.path} road going by at ${r.speed} px a frame at ${r.scale}x keeps its detail, RMS levels of 255 from 64 samples: grain ${r.grain.toFixed(2)}, cracks and scratches ${r.cracks.toFixed(2)}`)
  }
  // The same lines keep what they have with no rule for a passing shadow at all, and up to half a level for noise. At 0.67x a
  // rule that only looks for a contrast beside a pixel leaves 9 to 10 by paint and by a shadow, and 18 to 19 by a window.
  // Slanted lines lie 1.5 to 4.5 px from the contrast, so every distance the rule looks at meets them. Their readings with no rule
  // (--switch no-light) differ by speed and stand here, so that the half level on top can be checked against them. What keeps
  // them is that the rule compares one spot of the ground with itself: 0.61 px a frame at 0.67x has the crack by paint at 5.2
  // with no rule, at 7.0 if the last picture is read right at the spot, and at 5.3 half a pixel nearer the centre.
  const unruled = {
    0.67: { 0.61: [5.23, 5.16, 15.91, 10.98], 2.97: [4.20, 4.18, 9.82, 7.91], 4.8: [5.84, 5.76, 13.93, 10.97], 7.74: [6.58, 6.68, 13.99, 12.56] },
    1: { 0.61: [5.99, 5.94, 12.43, 10.86], 2.97: [3.04, 2.99, 4.55, 5.24], 4.8: [4.40, 4.29, 8.59, 7.59], 7.74: [4.61, 4.59, 9.08, 8.29] },
  }
  // The same with each line as light or dark as what it is beside. 4.8 px a frame at 0.67x has the stripe by paint at 8.5 with
  // no rule, at 10.7 if the rule does not ask for the old light to reach the pixel without a gap, and at 8.7 if it does.
  const unruledAlike = {
    0.67: { 0.61: [7.33, 7.56, 22.78, 18.38], 2.97: [5.94, 6.32, 14.32, 14.56], 4.8: [8.45, 8.48, 19.88, 18.15], 7.74: [9.72, 9.81, 19.97, 19.98] },
    1: { 0.61: [8.72, 8.69, 17.83, 16.00], 2.97: [4.21, 4.61, 6.99, 8.29], 4.8: [6.31, 6.38, 12.60, 11.45], 7.74: [6.74, 6.82, 13.28, 12.55] },
  }
  for (const r of report.lines) {
    const [paint, shadow, roof, window] = r.off.map(v => v.toFixed(2))
    const most = r.slanted ? (r.alike ? unruledAlike : unruled)[r.scale][r.speed].map(v => v + 0.5) : r.scale < 1 ? [7, 7, 17, 12] : [6.4, 6.4, 10.3, 10.6]
    check(r.off.every((v, i) => v <= most[i]), `${r.path} at ${r.speed} px a frame at ${r.scale}x, a thin line beside something${r.slanted ? ', 1.5 to 4.5 px from it,' : ''}${r.alike ? ' and as light or dark,' : ''} keeps its detail, RMS levels of 255 from 64 samples: ${r.alike ? 'stripe' : 'crack'} by paint ${paint}, by a standing shadow ${shadow}, wire by a roof ${roof}, bar by a window frame ${window}`)
  }
  if (only) {
    check(report.faults.length === 0, `no device errors ${report.faults.join(' ')}`)
    break run
  }
  const fmt = x => x.toFixed(4)
  for (const r of report.controls) {
    const path = `${r.prepared ? 'prepared' : 'single pass'} ${r.depthHistory ? 'depth' : 'no meta'}`
    check(r.vfx < 0.015, `${path} no residual when a reactive particle leaves the sky, max ${fmt(r.vfx)}`)
    if (r.depthHistory) {
      check(r.facetChange < 0.025, `${path} stationary half-pixel facets, RMS display change ${fmt(r.facetChange)}`)
      check(r.grazingChange < 0.025, `${path} grazing facets at different depths, RMS green change ${fmt(r.grazingChange)}`)
      check(r.streamChange < 0.025, `${path} distant facets while streaming, RMS green change ${fmt(r.streamChange)}`)
      check(r.streamError < 0.003, `${path} newly loaded wall, max radiance error ${fmt(r.streamError)}`)
      check(r.singleError < 0.003, `${path} replacing only the nearer facet, max radiance error ${fmt(r.singleError)}`)
      check(r.lightError < 0.003, `${path} relighting a stationary jittered surface, max radiance error ${fmt(r.lightError)}`)
      check(r.edgeLightError < 0.003, `${path} relighting a stationary mixed edge, max radiance error ${fmt(r.edgeLightError)}`)
      check(r.rail.error < 0.075 && r.flush.error < 0.075,
        `${path} moving railing vs 64 samples, display RMSE ${fmt(r.rail.error)} with parallax, ${fmt(r.flush.error)} flush to the wall`)
      const worst = Math.max(r.rail.maxChange, r.flush.maxChange)
      check(worst < 0.08, `${path} no flashing rail after stopping, max display change ${fmt(worst)}`)
      check(r.zoom > r.reveal * 2 && r.reveal < 0.2, `${path} dolly retains the wall and rejects a reveal, confidence ${fmt(r.zoom)} vs ${fmt(r.reveal)}`)
      check(Math.abs(r.zoom - r.marched) < 0.01 && Math.abs(r.zoom - r.raster) < 0.01,
        `${path} same wall at 4x march scale and 1x raster scale, confidence ${fmt(r.marched)} and ${fmt(r.raster)}`)
      check(r.revealError < 0.003 && r.editError < 0.003, `${path} newly visible pixels match a fresh resolve, max radiance error ${fmt(r.revealError)} in motion, ${fmt(r.editError)} on edit`)
      check(r.layeredError < 0.003, `${path} replacing an existing pair of depth edges, max radiance error ${fmt(r.layeredError)}`)
      check(r.reusedError < 0.003, `${path} changed depth with reused plane IDs, max radiance error ${fmt(r.reusedError)}`)
      check(r.planeError < 0.003, `${path} replacing both plane IDs at one depth, max radiance error ${fmt(r.planeError)}`)
      check(r.chase > 0.8 * r.still, `${path} object moving with the camera keeps its own vector ${fmt(r.chase)} vs ${fmt(r.still)}`)
      check(Math.abs(r.light - r.dark) < 0.015, `${path} switched light settles within 1.5% radiance on first frame ${fmt(r.light)} vs ${fmt(r.dark)}`)
    }
    check(r.beside > 0.8 * r.still && r.centre < 0.05, `${path} no-history mask stays on its surface, neighbour ${fmt(r.beside)}, centre ${fmt(r.centre)}`)
  }
  for (const m of report.motion) {
    const scales = Array.isArray(m.scale) ? m.scale.join('x → ') : m.scale
    const path = m.phoneTag ? `${m.phoneTag} ` : ''
    // The low-memory path has no subpixel grid. Still require stable motion
    // below 2.5% and the same fidelity on stripes of constant luminance.
    const limit = m.phone && m.name === 'pan' ? 0.105 : 0.075
    check(m.rmse < limit, `${path}${m.name} at ${scales}x, display RMSE ${fmt(m.rmse)} against 64 samples`)
    if (m.border !== null) {
      check(m.shimmer < 0.025, `${path}world-aligned shimmer under 2.5% on the 7 px pan at ${scales}x, RMS ${fmt(m.shimmer)}`)
      if (!m.phone) {
        check(m.first < 0.135, `newly seen strip at ${scales}x, display RMSE ${fmt(m.first)}`)
        check(m.border < 0.105, `first four reprojected frames at ${scales}x, display RMSE ${fmt(m.border)}`)
      }
    }
  }
  check(report.phoneTint < 0.05, `phone-prep neutral asphalt between moving yellow lines, RMS red/blue difference ${fmt(report.phoneTint)}`)
  check(report.phoneLegacyTint < 0.05, `phone-legacy neutral asphalt between moving yellow lines, RMS red/blue difference ${fmt(report.phoneLegacyTint)}`)
  for (const s of report.sign) {
    check(s.shimmer < 0.025 && s.worstBlue < 0.025,
      `gold sign at ${s.scale}x, peak blue outside source range ${fmt(s.worstBlue)}, RMS colour change after stopping ${fmt(s.shimmer)}`)
  }
  check(report.gapTint < 0.05, `neutral asphalt between moving yellow lines, RMS red/blue difference ${fmt(report.gapTint)}`)
  for (const c of report.cable) {
    if (!c.speed) {
      check(c.edge < 0.025, `stationary foreground edge shimmer under 2.5%, RMS ${fmt(c.edge)}`)
    } else {
      const surface = c.mode === 5 ? 'opaque' : c.mode === 12 ? 'antialiased' : 'retained sky depth'
      check(c.trail < 0.005 && c.maxTrail < 0.03,
        `no trail during motion or after stopping, ${surface}, ${fmt(c.speed - 2.375)} px relative speed, RMS ${fmt(c.trail)}, max ${fmt(c.maxTrail)}`)
    }
  }
  for (const s of report.steps) {
    check(s.worst < 0.1 && s.over < 5e-4, `${s.name} no outline of a shoe on the asphalt it left, ${s.speed} px a frame at ${s.scale}x with the road going by at ${s.road}, brightest ${fmt(s.worst)} over the grain, ${(s.over * 1e4).toFixed(1)} of 10,000 pixels`)
  }
  for (const r of report.relight) {
    check(r.grain <= 3 && r.stripes <= 6 && r.letters <= 6,
      `detail follows a slow ${r.name} of light, mean levels of 255 from constant light: grain ${r.grain.toFixed(2)}, stripes ${r.stripes.toFixed(2)}, lettering ${r.letters.toFixed(2)}`)
    check(r.wander.mean <= 0.25 && r.wander.peak <= 3 && r.shimmer <= 0.8,
      `still lettering holds in the ${r.name === 'rise' ? 'brighter' : 'dimmer'} constant light, levels of 255: ${r.wander.mean.toFixed(2)} mean and ${r.wander.peak.toFixed(2)} peak after 40 frames, ${r.shimmer.toFixed(2)} across the jitter`)
  }
  const [biasUp, biasDown] = report.levelBias
  // Storage writes that truncate to half float pull it 0.6 of a level down. Where the hardware rounds to nearest by itself
  // this cannot fail, so there it does not guard the shader's own rounding.
  check(Math.abs(biasUp) < 0.25 && Math.abs(biasDown) < 0.25, `still grain keeps the mean level of 64 samples, off by ${biasUp.toFixed(2)} and ${biasDown.toFixed(2)} of 255`)
  for (const d of report.drift) {
    check(d.mean < 0.3 && d.peak < 3, `${d.name} sign stays put after the camera stops, 40 to 200 frames, levels of 255: ${d.mean.toFixed(3)} mean and ${d.peak.toFixed(2)} peak`)
  }
  for (const g of report.glints) {
    check(g.lo >= 2 && g.hi <= g.most + 1, `stored quadrants of a thin edge of ${g.gain} at exposure ${g.exposure} stay within the scene, codes ${g.lo} to ${g.hi} for 3 to ${g.most}`)
  }
  const q = report.quadrants
  check(q.below === 0 && q.above === 0, `a quadrant takes back at most half a code, ${q.cases} cases with ${q.below} quadrants too low and ${q.above} too high${q.worst ? `, worst ${JSON.stringify(q.worst)}` : ''}`)
  const back = report.returned
  check(back.off === 0, `the rounding given back restores the mean of the colour history, ${back.cases} cases with ${back.off} off${back.worst ? `, worst ${(100 * back.worst.off).toFixed(2)}% of the room` : ''}`)
  check(report.lamp[0] <= 3 && report.lamp[1] <= 6, `detail follows an orange lamp coming up, levels of 255 from constant light: grain ${report.lamp[0].toFixed(2)}, stripes ${report.lamp[1].toFixed(2)}`)
  console.log(`info slow rise on signs: gold on green ${report.signs.gold.toFixed(2)}, cyan on white ${report.signs.cyan.toFixed(2)} in red`)
  for (const u of report.upscaled) console.log(`info slow ${u.name} at 0.67x: grain ${u.regions[0].toFixed(2)}, stripes ${u.regions[1].toFixed(2)}, lettering ${u.regions[2].toFixed(2)}`)
  console.log(`slow light: 5,408 frames in ${report.relightSeconds.toFixed(1)} s`)
  check(report.exposureError < 0.003 && report.lastConfidence > 0.9, `exposure changes keep scene radiance and history, max error ${fmt(report.exposureError)}, confidence ${fmt(report.lastConfidence)}`)
  check(report.jitterOK, 'per-view jitter continues across scale changes, resets on cuts, and leaves photo phases in order')
  const d = report.drs
  check(Math.abs(d.half - 5 / 14.8) < 0.003 && Math.abs(d.native - 6 * (1 - Math.sqrt(0.9))) < 0.003,
    `confidence survives 1x to 0.5x at 60 Hz then 1x at 120 Hz, alpha ${fmt(d.half)} then ${fmt(d.native)}`)
  check(!d.trimmed.historyValid && d.trimmed.capacity.every(n => n === 1) && d.reset === 1 &&
    Math.abs(d.confidence - 0.1) < 0.002 && Math.abs(d.value - 0.2) < 0.002, 'GPU trim releases history and resume starts with only the new frame')
  check(report.stats.reallocs === 0 && report.faults.length === 0, `no scale reallocations or device errors ${report.faults.join(' ')}`)
} catch (error) {
  failures.push(error.stack ?? String(error))
} finally {
  await finish('tsr-motion')
}
