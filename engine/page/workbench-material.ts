// Loaded only for a preview. Groups 0 and 1 remain the mesh and world.
import { wgslNames } from '../shader/emit-wgsl.ts'
import { createPreview, diagnostic } from '../shader/preview.ts'
import type { ShaderIr } from '../shader/types.ts'
import { GLASS_WGSL, HUSK_WORLD_WGSL, type createHuskGpu } from './husk-view.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { litWgsl } from './oracle-glb.ts'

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
struct WorkbenchSurface { albedo: vec3f, roughness: f32, recoloured: bool }
fn workbenchSurface(in: LitV, mask: vec4f, mat: vec4f) -> WorkbenchSurface {
  let albedo = litBaseAlbedo(in, mask, mat);
  let smooth_ = max(max(mask.r, mask.g), max(mask.b, mask.a));
  let paintMask = select(mat.r * (1.0 - smooth_), 0.0, in.wheelScuff.x > 0.5);
  let edited = ${names.evaluate}(${names.input}(${args.join(', ')}), previewParams);
  let colour = ${output('albedo', 'albedo')};
  return WorkbenchSurface(colour, ${output('roughness', 'mat.g')}, any(colour != albedo));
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
        return device.createRenderPipelineAsync({ ...desc, label: 'preview-' + kind, layout,
          fragment: { ...desc.fragment!, module } })
      }
      const [solid, motion, reflected, coverage, aux] = await Promise.all([
        build('lit-solid', format), build('lit-solid', format, true), build('lit', format),
        format === 'rgba16float' ? null : build('lit', 'rgba16float'), build('aux', VIS_NORMAL_FORMAT),
      ])
      return {
        aux,
        forPass(fmt: GPUTextureFormat, velocity: boolean, clipped: boolean) {
          if (clipped && !velocity) return fmt === format ? reflected : fmt === 'rgba16float' ? coverage : null
          if (clipped || fmt !== format) return null
          return velocity ? motion : solid
        },
      }
    },
  })
}
