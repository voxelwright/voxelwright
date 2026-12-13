import { createRenderPipelineAsync } from '../../engine/page/pipeline-registry.ts'
import { rainMaterial } from '../../kits/weather/material.ts'

// Metres from the courtyard centre, shared by the paving and the Canvas2D
// vehicle view. The pale ring and grout stay dry through the shower.
const pavingShader = () => rainMaterial('porous') + `
struct View { origin: vec2f, scale: f32, halfSize: f32, rain: f32, sun: f32 }
@group(0) @binding(0) var<uniform> view: View;
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}
fn grain(cell: vec2i) -> f32 {
  let seed = vec2u(cell);
  return f32((((seed.x * 151u) ^ (seed.y * 73u)) * 2654435761u) >> 24u) / 255.0;
}
fn mottling(p: vec2f) -> f32 {
  let cell = vec2i(floor(p));
  let w = smoothstep(vec2f(0), vec2f(1), fract(p));
  return mix(mix(grain(cell), grain(cell + vec2i(1, 0)), w.x),
             mix(grain(cell + vec2i(0, 1)), grain(cell + vec2i(1)), w.x), w.y);
}
@fragment fn fragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let p = (pixel.xy - view.origin) / view.scale;
  let tile = p / 1.2;
  let edge = abs(fract(tile) - 0.5);
  let joint = smoothstep(0.45, 0.49, max(edge.x, edge.y));
  let fired = grain(vec2i(floor(tile)));
  let grit = mottling(p * 9.0);
  let clay = vec3f(0.44, 0.23, 0.135) * (0.68 + 0.32 * fired + 0.16 * grit);
  let ring = 1.0 - smoothstep(0.05, 0.09, abs(length(p) - 4.2));
  let base = mix(mix(clay, vec3f(0.095), joint), vec3f(0.93, 0.81, 0.55), ring);
  let basin = 0.62 * mottling(p * 0.51) + 0.28 * mottling(p * 1.6) + 0.10 * grit;
  let pores = smoothstep(0.31, 0.65, basin) * (1.0 - joint);
  let m = applyRain(base, 0.86, view.rain, pores, ring, 1.0);
  let light = 0.48 + 0.42 * view.sun;
  let glint = pow(view.sun, 4.0 / m.a) * (1.0 - m.a) * 0.18;
  let rgb = pow(m.rgb * light + glint, vec3f(1.0 / 2.2));
  return vec4f(select(rgb, vec3f(20, 25, 33) / 255.0, max(abs(p.x), abs(p.y)) > view.halfSize), 1.0);
}`

export async function createPaving(width: number, height: number) {
  const adapter = await navigator.gpu?.requestAdapter()
  if (!adapter) throw Error('Courtyard rain requires WebGPU')
  const device = await adapter.requestDevice()
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('webgpu')!
  const format = navigator.gpu.getPreferredCanvasFormat()
  ctx.configure({ device, format })
  try {
    const module = device.createShaderModule({ code: pavingShader() })
    const pipeline = await createRenderPipelineAsync(device, {
      label: 'sandbox-paving',
      layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] },
    }, { warmPhase: 'boot' })
    const data = new Float32Array(6)
    const buffer = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }],
    })
    return {
      draw(x: number, y: number, scale: number, half: number, rain: number, sun: number) {
        data[0] = x
        data[1] = y
        data[2] = scale
        data[3] = half
        data[4] = rain
        data[5] = sun
        device.queue.writeBuffer(buffer, 0, data)
        const encoder = device.createCommandEncoder()
        const pass = encoder.beginRenderPass({ colorAttachments: [{
          view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store',
        }] })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, group)
        pass.draw(3)
        pass.end()
        device.queue.submit([encoder.finish()])
        return canvas
      },
      destroy() { ctx.unconfigure(); device.destroy() },
    }
  } catch (error) {
    device.destroy()
    throw error
  }
}
