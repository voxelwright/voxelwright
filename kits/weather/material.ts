import { materialLibrary } from '../../engine/shader/material.ts'
import { formatWgslFloat, packParams } from '../../engine/shader/emit-wgsl.ts'
import asset from './rain.json' with { type: 'json' }

// Resolve once per pipeline. The two scalar controls become constants, so even
// a fully occupied world bind group can use the document without a new buffer.
export function rainMaterial(instance: keyof typeof asset.seed.instances): string {
  const library = materialLibrary({ getItem: () => null, setItem() { throw Error('Read-only package') } })
  const doc = library.import('rain', JSON.stringify(asset))
  const { ir, wgsl } = doc.program
  const fields = (list: readonly { name: string; type: string }[]) => list.map(f => f.name + ':' + f.type).join(',')
  if (ir.name !== 'rain' || ir.textures.length || fields(ir.inputs) !== 'albedo:color,roughness:unit,rain_amount:unit,retention:unit,marking:unit,ndotv:unit' ||
      fields(ir.params) !== 'absorption:unit,film_roughness:unit' || fields(ir.outputs) !== 'albedo:color,roughness:unit') throw Error('Unexpected rain contract')
  const params = new Float32Array(packParams(ir, doc.current.instances[instance]))
  return wgsl + `
fn applyRain(rgb: vec3f, rough: f32, amount: f32, retention: f32, marking: f32, nv: f32) -> vec4f {
  let result = rain_eval(RainIn(rgb, rough, saturate(amount), saturate(retention), saturate(marking), saturate(nv)),
                         RainParams(${formatWgslFloat(params[0])}, ${formatWgslFloat(params[1])}));
  return vec4f(result.albedo, result.roughness);
}`
}
