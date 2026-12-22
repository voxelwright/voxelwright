// The glow round a lit bridge's lamps and its red warning lights (#2325): from across the bay a lamp is smaller than a
// pixel, and what is seen of it is its light in the air. One additive quad a light, drawn over the marched scene as a race's
// beacons are (racing/checkpoints.ts): tested against the depth and writing none. Nothing is drawn, or sent, by day.
import { DEPTH, shader, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import type { Span } from './march/span.ts'
import { lampsOf } from './march/span-light.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

/** Floats a light: x, y, z (cells from the bridge's foot), how wide its glow is (cells), r, g, b, how much it beats. */
export const GLOW_FLOATS = 8
/** Sodium amber, and the red lights' red. Linear. */
const AMBER = [1, 0.46, 0.1] as const, RED = [1, 0.045, 0.03] as const
const AMBER_WIDE = 34, TOWER_WIDE = 50, CABLE_WIDE = 20

/** The bridge's lights as the pass draws them. */
export function glowPoints(span: Span): Float32Array<ArrayBuffer> {
  const out: number[] = [], [ax, az] = span.along
  const add = (u: number, w: number, y: number, wide: number, rgb: readonly number[], beat: number) =>
    out.push((u * ax - w * az) * 10, y * 10, (u * az + w * ax) * 10, wide, rgb[0], rgb[1], rgb[2], beat)
  for (const [u, w, y] of lampsOf(span)) add(u, w, y - 0.1, AMBER_WIDE, AMBER, 0)
  // (The towers' own come first in the list, the brighter ones, and beat.)
  const red = span.lights?.red ?? { across: 0, at: [] }
  for (const [i, [u, y]] of red.at.entries()) {
    for (const side of [-1, 1]) add(u, side * red.across, y, i < 2 ? TOWER_WIDE : CABLE_WIDE, RED, i < 2 ? 1 : 0)
  }
  return new Float32Array(out)
}

export const SPAN_GLOW_CODE = /* wgsl */ `
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, time: f32, foot: vec3f, power: f32, ndcJitter: vec2f, haze: f32, pad: f32 }
@group(0) @binding(0) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) col: vec3f }
const NEAR = 1.0;
// The narrowest a glow is drawn, as a share of half the picture's height.
const LEAST = 0.017;
@vertex fn vs(@builtin(vertex_index) k: u32, @location(0) light: vec4f, @location(1) col: vec4f) -> Out {
  let uv = vec2f(select(-1.0, 1.0, k == 1u || k == 2u || k == 4u), select(-1.0, 1.0, k == 2u || k == 4u || k == 5u));
  let at = u.foot + light.xyz;
  let away = max(length(at), 1.0);
  let d = dot(at, u.forward);
  let wide = light.w * (1.0 + 1.6 * u.haze);
  let own = wide / (away * u.tanHalf);
  let half = max(own, LEAST);
  // Where it is drawn wider than it is, there is that much less of it; and the air takes its share.
  let dim = pow(min(own / half, 1.0), 0.4) * exp(-away * (0.000008 + 0.00016 * u.haze)) * smoothstep(12.0, 50.0, away);
  let beat = mix(1.0, 0.35 + 1.3 * pow(0.5 + 0.5 * sin(u.time * 2.1), 3.0), col.a);
  var out: Out;
  // A little nearer than the lamp stands: what holds it does not cut its glow, and what stands well before it does.
  let near = max(d - (26.0 + 0.004 * away), NEAR);
  let shown = select(0.0, 1.0, d > 4.0);
  let ndc = vec2f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf) / max(d, 1.0) - u.ndcJitter + uv * vec2f(half / u.aspect, half) * shown;
  out.pos = vec4f(ndc, NEAR / near, 1.0);
  out.uv = uv;
  out.col = col.rgb * (u.power * dim * beat * shown);
  return out;
}
fn glowOf(in: Out) -> vec4f {
  let r2 = dot(in.uv, in.uv);
  if (r2 >= 1.0) { discard; }
  let edge = (1.0 - r2) * (1.0 - r2);
  let core = exp(-r2 * 70.0);
  // A tight core, nearly white, in a glow that thins as light in the air does.
  return vec4f(in.col * (edge * (1.0 / (1.0 + 20.0 * r2) + 3.6 * core)) + vec3f(dot(in.col, vec3f(0.33)) * core * 1.2), 0.0);
}
struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f { return glowOf(in); }
@fragment fn fs_vel(in: Out) -> VelOut { return VelOut(glowOf(in), vec2f(0.0)); }
`

export interface SpanGlow {
  /** Sends this frame's view; true when there is something to draw. `dark` is 0 by day, 1 by night; `haze` 0 to 1. */
  prepare(to: Target, view: View, span: Span | null, dark: number, haze: number, timeS: number, temporal?: OverlayTemporal): boolean
  /** Records the prepared glow into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  destroy(): void
}

export async function spanGlow(device: GPUDevice, format: GPUTextureFormat): Promise<SpanGlow> {
  const module = await shader(device, 'span-glow', SPAN_GLOW_CODE)
  const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const vertex: GPUVertexState = {
    module, entryPoint: 'vs',
    buffers: [{ arrayStride: GLOW_FLOATS * 4, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }, { shaderLocation: 1, offset: 16, format: 'float32x4' }] }],
  }
  // Added light: the colour adds to what is there, and the scene's alpha is left alone.
  const colour: GPUColorTargetState = { format, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }
  const depthStencil: GPUDepthStencilState = { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' }
  const primitive: GPUPrimitiveState = { topology: 'triangle-list', cullMode: 'none' }
  const [pipe, pipeVel] = await Promise.all([
    createRenderPipelineAsync(device, { label: 'span-glow', layout, vertex, fragment: { module, entryPoint: 'fs', targets: [colour] }, primitive, depthStencil }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, { label: 'span-glow-vel', layout, vertex, fragment: { module, entryPoint: 'fs_vel', targets: [colour, { format: VELOCITY_FORMAT, writeMask: 0 }] }, primitive, depthStencil }, { warmPhase: 'first5m' }),
  ])
  const uniforms = device.createBuffer({ label: 'span-glow-u', size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const bind = device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: uniforms } }] })
  const f = new Float32Array(20)
  let of: Span | null = null, lights: GPUBuffer | null = null, count = 0, writeVel = false
  return {
    prepare(to, view, span, dark, haze, timeS, temporal) {
      if (!span?.lights || dark <= 0.02) return false
      if (of !== span) {
        const points = glowPoints(span)
        lights?.destroy()
        lights = device.createBuffer({ label: 'span-glow-v', size: points.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(lights, 0, points)
        count = points.length / GLOW_FLOATS
        of = span
      }
      writeVel = Boolean(temporal?.writeVelocity)
      f.set(view.right, 0); f[3] = view.tanHalf
      f.set(view.up, 4); f[7] = to.size[0] / to.size[1]
      f.set(view.forward, 8); f[11] = timeS % 3600
      for (let i = 0; i < 3; i++) f[12 + i] = span.at[i] - view.eye[i]
      f[15] = Math.min(1, dark * 1.25)
      f[16] = temporal?.ndcJitter[0] ?? 0; f[17] = temporal?.ndcJitter[1] ?? 0; f[18] = Math.max(0, Math.min(1, haze)); f[19] = 0
      device.queue.writeBuffer(uniforms, 0, f)
      return true
    },
    record(pass) {
      if (!lights) return
      pass.setPipeline(writeVel ? pipeVel : pipe)
      pass.setBindGroup(0, bind)
      pass.setVertexBuffer(0, lights)
      pass.draw(6, count)
    },
    destroy() {
      uniforms.destroy()
      lights?.destroy()
      lights = null
    },
  }
}
