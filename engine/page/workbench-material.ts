// Loaded only for a preview. Groups 0 and 1 remain the mesh and world.
import { wgslNames } from '../shader/emit-wgsl.ts'
import { createPreview, diagnostic } from '../shader/preview.ts'
import type { ShaderIr } from '../shader/types.ts'
import { GLASS_WGSL, HUSK_WORLD_WGSL, type createHuskGpu } from './husk-view.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { litWgsl } from './oracle-glb.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

const inputs = new Map([
  ['uv', ['vec2', 'in.uv']],
  ['albedo', ['color', 'albedo']],
  ['roughness', ['unit', 'mat.g']],
  ['metallic', ['unit', 'mat.b']],
  ['paint_mask', ['unit', 'paintMask']],
  ['ndotv', ['unit', 'saturate(dot(normalize(in.worldNormal), normalize(u.eye.xyz - in.world)))']],
])

function surface(ir: ShaderIr) {
  const names = wgslNames(ir)
  const args = ir.inputs.map(field => {
    const input = inputs.get(field.name)
    if (!input || input[0] !== field.type) throw diagnostic(field.span, 'Unsupported car input ' + field.name)
    return input[1]
  })
  for (const field of ir.outputs) {
    if (!['albedo', 'roughness'].includes(field.name) || field.type !== inputs.get(field.name)?.[0]) {
      throw diagnostic(field.span, 'Unsupported car output ' + field.name)
    }
  }
  const output = (name: string, fallback: string) => ir.outputs.some(o => o.name === name) ? 'edited.' + name : fallback
  return litWgsl(true, true) + HUSK_WORLD_WGSL + GLASS_WGSL + `
@group(2) @binding(0) var<uniform> previewParams: ${names.params};
struct WorkbenchSurface { albedo: vec3f, roughness: f32, recoloured: bool, paint: f32 }
fn workbenchSurface(in: LitV, mask: vec4f, mat: vec4f) -> WorkbenchSurface {
  let albedo = litBaseAlbedo(in, mask, mat);
  let smooth_ = max(max(mask.r, mask.g), max(mask.b, mask.a));
  let paintMask = select(mat.r * (1.0 - smooth_), 0.0, in.wheelScuff.x > 0.5);
  let edited = ${names.evaluate}(${names.input}(${args.join(', ')}), previewParams);
  let colour = ${output('albedo', 'albedo')};
  return WorkbenchSurface(colour, ${output('roughness', 'mat.g')}, any(colour != albedo), paintMask);
}
struct Sample { @location(0) base: vec4f, @location(1) result: vec4f }
@fragment fn inspect_body(in: LitV) -> Sample {
  let mask = litMask(in.uv);
  let mat = litMaterial(in.uv);
  let angle = saturate(dot(normalize(in.worldNormal), normalize(u.eye.xyz - in.world)));
  let s = workbenchSurface(in, mask, mat);
  return Sample(vec4f(litBaseAlbedo(in, mask, mat), s.paint), vec4f(s.albedo, 1.0 + angle));
}`
}

export function createCarPreview(device: GPUDevice, gpu: ReturnType<typeof createHuskGpu>, format: GPUTextureFormat) {
  return createPreview(device, {
    meshLayouts: [gpu.bindLayout, gpu.worldLayout], surface,
    async pipelines(module, layout) {
      // The device's pipeline tracker schedules these asynchronously. The
      // reflection uses rgba16float when the podium needs alpha coverage.
      const build = (kind: 'lit' | 'lit-solid' | 'aux', fmt: GPUTextureFormat, velocity = false) => {
        const desc = gpu.describe(kind, fmt, velocity)
        return createRenderPipelineAsync(device, { ...desc, label: 'preview-' + kind, layout,
          fragment: { ...desc.fragment!, module } }, { warmPhase: 'studio' })
      }
      const [solid, motion, reflected, coverage, aux] = await Promise.all([
        build('lit-solid', format), build('lit-solid', format, true), build('lit', format),
        format === 'rgba16float' ? null : build('lit', 'rgba16float'), build('aux', VIS_NORMAL_FORMAT),
      ])
      let probe: Promise<GPURenderPipeline> | undefined
      return {
        aux,
        inspect() {
          return probe ??= createRenderPipelineAsync(device, {
            ...gpu.describe('lit-solid', format, false), layout,
            fragment: { module, entryPoint: 'inspect_body', targets: [{ format: 'rgba32float' }, { format: 'rgba32float' }] },
          }, { warmPhase: 'studio' }).catch(error => { probe = undefined; throw error })
        },
        forPass(fmt: GPUTextureFormat, velocity: boolean, clipped: boolean) {
          if (clipped && !velocity) return fmt === format ? reflected : fmt === 'rgba16float' ? coverage : null
          if (clipped || fmt !== format) return null
          return velocity ? motion : solid
        },
      }
    },
  })
}

// Replay the opaque body at the main camera's resolution. The scissor
// keeps derivatives and depth ordering intact. No readback during normal play.
export async function sampleBody(device: GPUDevice, pipeline: GPURenderPipeline, depthFormat: GPUTextureFormat,
  width: number, height: number, u: number, v: number, draw: (pass: GPURenderPassEncoder) => void) {
  if (!(u >= 0 && v >= 0 && u < 1 && v < 1 && width && height)) throw Error('Pick inside the view')
  const x = Math.floor(u * width), y = Math.floor(v * height)
  const size = [width, height]
  const colors = [0, 1].map(() => device.createTexture({ size, format: 'rgba32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }))
  const depth = device.createTexture({ size, format: depthFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const read = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  try {
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: colors.map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
      depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'discard' },
    })
    pass.setScissorRect(x, y, 1, 1)
    pass.setPipeline(pipeline)
    draw(pass)
    pass.end()
    colors.forEach((texture, i) => encoder.copyTextureToBuffer({ texture, origin: [x,y] }, { buffer: read, offset: 16*i }, [1,1]))
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const values = new Float32Array(read.getMappedRange())
    if (!values[7]) throw Error('No body here. Pick a panel.')
    return { mask: values[3], angle: values[7] - 1, before: [...values.slice(0,3)], after: [...values.slice(4,7)] }
  } finally {
    for (const t of colors) t.destroy()
    depth.destroy()
    read.destroy()
  }
}
