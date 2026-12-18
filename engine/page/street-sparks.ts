// The electricity of a street lamp or a pole that was knocked down (#1450): the bolt that jumps between its torn ends,
// the flash round it, and the sparks it throws, which fly, bounce on the pavement and cool from white to red.
//
// Nothing here is kept from frame to frame. street-furniture.ts says when each pop was, how strong and where; a spark's
// whole flight is worked out from its pop's number and its age in the vertex shader, so two players see the same
// sparks, time that stops stops them, and a phone draws what a desktop does. They are added light in linear HDR,
// before TAA and bloom: a spark writes the overlays' own mark in the velocity target (taa.ts: no history there), or
// TAA would keep a tenth of it.
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import type { Furniture } from './street-furniture.ts'
import { createRenderPipelineAsync, registerWarmDraw, warmupTargets } from './pipeline-registry.ts'

/** Pops drawn at once, and the most sparks one throws. */
const POPS = 48, MOST = 160
/** Bolts at once, their pieces and how many fork off one. */
const BOLTS = 8, PIECES = 14, FORKS = 3
/** Seconds after which a pop's last spark is out. */
export const SPARK_LIFE = 2.1

export const STREET_SPARKS_WGSL = /* wgsl */ `
struct Pop { on: vec3f, age: f32, away: vec3f, size: f32, ground: vec3f, seed: f32, colour: vec3f, falls: f32 }
struct Bolt { a: vec3f, glow: f32, b: vec3f, seed: f32, colour: vec3f, floor: f32 }
struct U {
  viewProj: mat4x4f,
  jitter: vec2f, size: vec2f,
  eye: vec3f, pixel: f32,
  right: vec3f, day: f32,
  up: vec3f, pad: f32,
  pops: array<Pop, ${POPS}>,
  bolts: array<Bolt, ${BOLTS}>,
}
@group(0) @binding(0) var<uniform> u: U;

fn hash(seed: u32, k: u32) -> f32 {
  var h = (seed * 2654435761u) ^ ((k + 1u) * 73856093u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
/** What iron and copper glow as they cool, hottest at 1. */
fn heat(t: f32) -> vec3f {
  let a = mix(vec3f(0.42, 0.04, 0.004), vec3f(1.0, 0.30, 0.05), smoothstep(0.05, 0.4, t));
  let b = mix(a, vec3f(1.0, 0.66, 0.26), smoothstep(0.35, 0.68, t));
  return mix(b, vec3f(1.0, 0.93, 0.80), smoothstep(0.66, 0.95, t));
}

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) colour: vec3f,
  // Along the streak and across it from its head, and its length: pixels. Then how much of a star it is.
  @location(1) at: vec2f,
  @location(2) @interpolate(flat) long: f32,
  @location(3) @interpolate(flat) wide: f32,
  @location(4) @interpolate(flat) star: f32,
}
const CORNER = array<vec2f, 6>(vec2f(0.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0), vec2f(0.0, -1.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0));

/** A soft line between two places, at least a pixel and a bit wide. */
fn line(v: u32, head: vec3f, tail: vec3f, wide: f32, colour: vec3f, star: f32) -> Out {
  var out: Out;
  out.pos = vec4f(0.0, 0.0, 2.0, 1.0);
  let a = u.viewProj * vec4f(head, 1.0);
  let b = u.viewProj * vec4f(tail, 1.0);
  if (a.w < 1.5 || b.w < 1.5) { return out; }
  let pa = a.xy / a.w * 0.5 * u.size;
  let pb = b.xy / b.w * 0.5 * u.size;
  let gap = pb - pa;
  let long = length(gap);
  let along = select(vec2f(1.0, 0.0), gap / max(long, 1e-4), long > 0.05);
  let side = vec2f(-along.y, along.x);
  let px = max(wide / (u.pixel * a.w), 0.75);
  let reach = px * 3.0 + star * 8.0 * clamp(90.0 / a.w, 0.4, 1.6);
  let c = CORNER[v % 6u];
  let s = mix(-reach, long + reach, c.x);
  let p = pa + along * s + side * (c.y * reach);
  let w = mix(a.w, b.w, clamp(s / max(long, 1e-4), 0.0, 1.0));
  let z = mix(a.z / a.w, b.z / b.w, clamp(s / max(long, 1e-4), 0.0, 1.0));
  out.pos = vec4f((p / (0.5 * u.size) - u.jitter) * w, z * w, w);
  out.colour = colour;
  out.at = vec2f(s, c.y * reach);
  out.long = long;
  out.wide = px;
  out.star = star;
  return out;
}

@vertex fn vs_spark(@builtin(vertex_index) v: u32, @builtin(instance_index) which: u32) -> Out {
  let pop = u.pops[which >> 8u];
  let i = which & 255u;
  let seed = u32(pop.seed * 65535.0) * 257u + i * 7919u;
  let r0 = hash(seed, 0u); let r1 = hash(seed, 1u); let r2 = hash(seed, 2u); let r3 = hash(seed, 3u);
  let r4 = hash(seed, 4u); let r5 = hash(seed, 5u); let r6 = hash(seed, 6u);
  var none: Out;
  none.pos = vec4f(0.0, 0.0, 2.0, 1.0);
  let age = pop.age - r5 * 0.07;
  // A few live long: they are what is left bouncing on the road.
  let lives = mix(0.22, 1.75, r4 * r4) * mix(0.7, 1.12, pop.size);
  if (age <= 0.0 || age >= lives) { return none; }
  let turn = r0 * 6.2831853;
  let z = r1 * 2.0 - 1.0;
  let ball = vec3f(sqrt(max(1.0 - z * z, 0.0)) * cos(turn), z, sqrt(max(1.0 - z * z, 0.0)) * sin(turn));
  // Most are spat in a few sprays and the rest fly anywhere: a ball of them would be a firework.
  let jet = u32(hash(seed, 7u) * 4.0);
  let nozzle = u32(pop.seed * 65535.0) * 31u + jet * 5u;
  let spray = vec3f(hash(nozzle, 41u) * 2.0 - 1.0, hash(nozzle, 42u) * 1.5 - 0.6, hash(nozzle, 43u) * 2.0 - 1.0);
  let loose = select(0.34, 1.0, jet == 3u);
  let way = normalize(pop.away * mix(0.5, 1.25, r6) + spray * (1.0 - loose) * 1.7 + ball * loose);
  var vel = way * mix(18.0, mix(230.0, 130.0, loose), r2 * r2) * (0.5 + 0.55 * pop.size);
  var at = pop.on;
  // Its flight in steps of one length, so that where it bounces does not move as it ages.
  var left = age;
  let drag = mix(1.1, 2.6, r3);
  for (var k = 0; k < 64 && left > 0.0; k++) {
    let h = min(left, 1.0 / 30.0);
    left -= h;
    vel.y -= 98.0 * h;
    vel *= 1.0 - drag * h;
    at += vel * h;
    let ground = pop.ground.x + pop.ground.y * (at.x - pop.on.x) + pop.ground.z * (at.z - pop.on.z) + 0.12;
    if (at.y < ground) {
      at.y = ground;
      let way = hash(seed, 8u + u32(k));
      vel = vec3f(vel.x * 0.66 + (way - 0.5) * 14.0, abs(vel.y) * mix(0.22, 0.52, way), vel.z * 0.66 + (fract(way * 7.3) - 0.5) * 14.0);
    }
  }
  let old = age / lives;
  let t = (1.0 - old * 0.86) * mix(0.82, 1.0, r3);
  // Hot metal burns in fits; one in eight goes out in a star.
  let fit = 0.72 + 0.28 * sin(age * mix(50.0, 120.0, r1) + r0 * 40.0);
  let last = smoothstep(0.80, 0.9, old) * (1.0 - smoothstep(0.93, 1.0, old));
  let star = select(0.0, last, r6 > 0.88);
  let start = exp(-age * 22.0);
  let colour = mix(heat(t), pop.colour, start * 0.85) * (mix(5.5, 17.0, t * t) * fit + 14.0 * star + 5.0 * start);
  // As long as a shutter of a fortieth of a second would draw it.
  let tail = at - vel * min(age, 0.026);
  return line(v, at, tail, mix(0.05, 0.13, r3), colour * mix(0.7, 1.0, pop.size), star);
}

/** Where a bolt is at s of its way: a line thrown about, new every few hundredths of a second. */
fn bent(b: Bolt, s: f32, fork: u32) -> vec3f {
  let way = b.b - b.a;
  let long = max(length(way), 0.5);
  let d = way / long;
  let side = normalize(cross(d, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(d.y) > 0.9)));
  let up = cross(side, d);
  let n = u32(b.seed * 65535.0) + fork * 977u;
  var off = vec2f(0.0);
  var size = 0.22;
  var beats = 3.0;
  for (var k = 0u; k < 3u; k++) {
    let x = s * beats;
    let i = u32(floor(x));
    let f = fract(x);
    let p = vec2f(hash(n + k * 31u, i * 2u), hash(n + k * 31u, i * 2u + 1u)) - 0.5;
    let q = vec2f(hash(n + k * 31u, i * 2u + 2u), hash(n + k * 31u, i * 2u + 3u)) - 0.5;
    off += mix(p, q, f) * size;
    size *= 0.55;
    beats *= 2.3;
  }
  let held = sin(clamp(s, 0.0, 1.0) * 3.14159265);
  // Forks leave it part of the way along and never come home.
  let stray = f32(fork) * 0.36 * max(s - 0.2 * f32(fork), 0.0);
  let at = b.a + way * s + (side * off.x + up * (off.y + 0.12)) * long * (held * 1.5 + stray * 2.2);
  return vec3f(at.x, max(at.y, b.floor + 0.1), at.z);
}
@vertex fn vs_bolt(@builtin(vertex_index) v: u32, @builtin(instance_index) which: u32) -> Out {
  let b = u.bolts[which];
  let piece = v / 6u;
  let fork = piece / ${PIECES}u;
  let k = f32(piece % ${PIECES}u);
  var none: Out;
  none.pos = vec4f(0.0, 0.0, 2.0, 1.0);
  let ends = select(1.0, mix(0.45, 0.85, hash(u32(b.seed * 65535.0), 90u + fork)), fork > 0u);
  if ((k + 0.5) / ${PIECES}.0 > ends) { return none; }
  let power = b.glow * select(1.0, 0.4, fork > 0u);
  return line(v, bent(b, k / ${PIECES}.0, fork), bent(b, (k + 1.0) / ${PIECES}.0, fork), select(0.16, 0.08, fork > 0u), mix(b.colour, vec3f(1.0), 0.3) * 44.0 * power, 0.0);
}

fn glow(in: Out) -> vec3f {
  let s = in.at.x - clamp(in.at.x, 0.0, in.long);
  let d = length(vec2f(s, in.at.y)) / in.wide;
  // Brightest at its head, thinning down its tail.
  let fade = 1.0 - 0.8 * clamp(in.at.x / max(in.long, 1.0), 0.0, 1.0);
  var light = exp(-d * d * 1.1) * fade;
  if (in.star > 0.01) {
    let p = abs(in.at) / (in.star * 5.0 + 1.0);
    light += in.star * (exp(-p.x * 2.2 - p.y * 26.0) + exp(-p.y * 2.2 - p.x * 26.0)) * 0.8;
  }
  return in.colour * light;
}
struct Moving { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f { return vec4f(glow(in), 0.0); }
@fragment fn fs_vel(in: Out) -> Moving {
  let c = glow(in);
  if (max(c.r, max(c.g, c.b)) < 0.06) { discard; }
  return Moving(vec4f(c, 0.0), vec2f(2.0));
}

struct Halo { @builtin(position) pos: vec4f, @location(0) at: vec2f, @location(1) @interpolate(flat) colour: vec3f, @location(2) high: f32 }
@vertex fn vs_halo(@builtin(vertex_index) v: u32, @builtin(instance_index) which: u32) -> Halo {
  let b = u.bolts[which];
  let c = CORNER[v % 6u] * vec2f(2.0, 1.0) - vec2f(1.0, 0.0);
  let mid = mix(b.a, b.b, 0.35) + vec3f(0.0, 0.8, 0.0);
  let near = mid + normalize(u.eye - mid) * 5.0;
  let wide = 34.0 * sqrt(b.glow);
  let p = near + (u.right * c.x + u.up * c.y) * wide;
  var out: Halo;
  let clip = u.viewProj * vec4f(p, 1.0);
  out.pos = vec4f(clip.xy - u.jitter * clip.w, clip.zw);
  out.at = c;
  out.colour = b.colour * b.glow * mix(1.0, 0.55, u.day);
  // It does not end in a line where the sheet it is on goes into the ground.
  out.high = p.y - b.floor;
  return out;
}
@fragment fn fs_halo(in: Halo) -> @location(0) vec4f {
  let r = length(in.at);
  if (r >= 1.0) { discard; }
  let edge = (1.0 - r) * (1.0 - r);
  let soft = 0.11 / (r * r * 30.0 + 0.045) * edge;
  let p = abs(in.at);
  let rays = (exp(-p.x * 5.0 - p.y * 60.0) + 0.6 * exp(-p.y * 7.0 - p.x * 60.0)) * edge;
  return vec4f((in.colour * soft * 1.25 + mix(in.colour, vec3f(in.colour.b), 0.5) * rays * 5.0) * smoothstep(-1.0, 7.0, in.high), 0.0);
}
`

export interface SparksView {
  prepare(to: Target, view: View, day: number, temporal?: OverlayTemporal): boolean
  record(pass: GPURenderPassEncoder): void
  readonly stats: { sparks: number; bolts: number }
  destroy(): void
}

const FLOATS = 16 + 4 + 4 + 4 + 4 + POPS * 16 + BOLTS * 12

export async function createSparksView(device: GPUDevice, format: GPUTextureFormat, from: Furniture): Promise<SparksView> {
  const module = await shader(device, 'street-sparks', STREET_SPARKS_WGSL)
  const own = device.createBindGroupLayout({ label: 'street-sparks', entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] })
  const layout = device.createPipelineLayout({ label: 'street-sparks', bindGroupLayouts: [own] })
  const added: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } }
  const pipelineOf = (what: 'spark' | 'bolt' | 'halo', moving: boolean) => createRenderPipelineAsync(device, {
    label: `street-${what}${moving ? '-vel' : ''}`, layout, vertex: { module, entryPoint: `vs_${what}` },
    fragment: {
      module, entryPoint: what === 'halo' ? 'fs_halo' : moving ? 'fs_vel' : 'fs',
      // The flash is broad and faint at its edge: what it lies over keeps its own history.
      targets: moving ? [{ format, blend: added }, { format: VELOCITY_FORMAT, writeMask: what === 'halo' ? 0 : GPUColorWrite.ALL }] : [{ format, blend: added }],
    },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
  }, { warmPhase: 'first5m' })
  const kinds = ['halo', 'bolt', 'spark'] as const
  const [still, moving] = await Promise.all([Promise.all(kinds.map((k) => pipelineOf(k, false))), Promise.all(kinds.map((k) => pipelineOf(k, true)))])
  const uniform = device.createBuffer({ label: 'street-sparks-u', size: FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const group = device.createBindGroup({ label: 'street-sparks', layout: own, entries: [{ binding: 0, resource: { buffer: uniform } }] })
  const u = new Float32Array(FLOATS), counts: number[] = [], stats = { sparks: 0, bolts: 0 }
  let bolts = 0, withMotion = false
  registerWarmDraw(device, 'sparks', (ctx) => {
    for (const [pipes, velocity] of [[still, false], [moving, true]] as const) {
      const pass = warmupTargets(ctx, 'warmup-street-sparks', velocity)
      pass.setBindGroup(0, group)
      for (const pipe of pipes) {
        pass.setPipeline(pipe)
        pass.draw(6, 0)
      }
      pass.end()
    }
    return true
  })
  return {
    stats,
    prepare(to, view, day, temporal) {
      counts.length = 0
      bolts = 0
      stats.sparks = 0
      stats.bolts = 0
      const pops = from.pops
      if (!pops.length && !from.arcing) return false
      const eye = view.eye, anchor = [0, 1, 2].map((a) => Math.floor(eye[a] / 64) * 64)
      const at = (o: number, p: readonly number[]) => { u[o] = p[0] - anchor[0]; u[o + 1] = p[1] - anchor[1]; u[o + 2] = p[2] - anchor[2] }
      for (let i = Math.max(0, pops.length - POPS); i < pops.length; i++) {
        const p = pops[i], o = 32 + counts.length * 16
        at(o, p.on)
        u[o + 3] = from.clock - p.born
        u[o + 4] = p.away[0]; u[o + 5] = p.away[1]; u[o + 6] = p.away[2]; u[o + 7] = p.size
        u[o + 8] = p.ground[0] - anchor[1]; u[o + 9] = p.ground[1]; u[o + 10] = p.ground[2]; u[o + 11] = p.seed
        u[o + 12] = p.colour[0]; u[o + 13] = p.colour[1]; u[o + 14] = p.colour[2]; u[o + 15] = 0
        const n = Math.min(MOST, p.sparks)
        counts.push(n)
        stats.sparks += n
      }
      from.bolts((a, b, glow, seed, colour, floor) => {
        if (bolts >= BOLTS) return
        const o = 32 + POPS * 16 + bolts++ * 12
        at(o, a)
        u[o + 3] = glow
        at(o + 4, b)
        u[o + 7] = seed
        u[o + 8] = colour[0]; u[o + 9] = colour[1]; u[o + 10] = colour[2]; u[o + 11] = floor - anchor[1]
      })
      stats.bolts = bolts
      if (!counts.length && !bolts) return false
      u.set(viewProjection({ ...view, eye: [eye[0] - anchor[0], eye[1] - anchor[1], eye[2] - anchor[2]] }, to.size[0] / Math.max(1, to.size[1]), NEAR, FAR), 0)
      u[16] = temporal?.ndcJitter[0] ?? 0; u[17] = temporal?.ndcJitter[1] ?? 0; u[18] = to.size[0]; u[19] = to.size[1]
      at(20, eye)
      u[23] = (2 * view.tanHalf) / Math.max(1, to.size[1])
      u[24] = view.right[0]; u[25] = view.right[1]; u[26] = view.right[2]; u[27] = day
      u[28] = view.up[0]; u[29] = view.up[1]; u[30] = view.up[2]; u[31] = 0
      device.queue.writeBuffer(uniform, 0, u)
      withMotion = Boolean(temporal?.writeVelocity)
      return true
    },
    record(pass) {
      if (!counts.length && !bolts) return
      const [halo, bolt, spark] = withMotion ? moving : still
      pass.setBindGroup(0, group)
      if (bolts) {
        pass.setPipeline(halo)
        pass.draw(6, bolts)
        pass.setPipeline(bolt)
        pass.draw(6 * PIECES * FORKS, bolts)
      }
      pass.setPipeline(spark)
      for (let i = 0; i < counts.length; i++) if (counts[i]) pass.draw(6, counts[i], 0, i << 8)
    },
    destroy() { uniform.destroy() },
  }
}
