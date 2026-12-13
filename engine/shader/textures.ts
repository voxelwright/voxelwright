// Material textures occupy their own group. The caller retains the textures
// and can reuse the group across draws. No sampler or layout for plain shaders.
import type { TextureBinding } from './types.ts'

export interface BoundTextures {
  readonly index: number
  readonly layout: GPUBindGroupLayout
  readonly group: GPUBindGroup
}

export async function bindTextures(
  device: GPUDevice,
  maps: readonly TextureBinding[],
  inputs: Readonly<Record<string, GPUTexture>>,
  groupIndex?: number,
): Promise<BoundTextures | undefined> {
  for (const name of Object.keys(inputs)) {
    if (!maps.some(map => map.name === name)) throw new Error(`Unexpected texture '${name}'`)
  }
  if (!maps.length) return
  const textures = maps.map(({ name, format, span }) => {
    const where = `Texture '${name}' at ${span.start.line}:${span.start.col}`
    const texture = Object.hasOwn(inputs, name) && inputs[name]
    if (!texture) throw new Error(`${where} is missing`)
    if (texture.format !== format) throw new Error(`${where} requires ${format}, got ${texture.format}`)
    if (texture.dimension !== '2d' || texture.depthOrArrayLayers !== 1 || texture.sampleCount !== 1
        || !(texture.usage & GPUTextureUsage.TEXTURE_BINDING)) {
      throw new Error(`${where} requires a single-sampled 2D texture with TEXTURE_BINDING usage`)
    }
    return texture
  })

  const slots: GPUBindGroupLayoutEntry[] = []
  const entries: GPUBindGroupEntry[] = []
  const visibility = GPUShaderStage.FRAGMENT
  // Catch device-specific validation (including a texture from another
  // device) before handing a group to a render pass.
  device.pushErrorScope('validation')
  try {
    for (const [i, { binding, samplerBinding, filter }] of maps.entries()) {
      slots.push({ binding, visibility, texture: {} }, {
        binding: samplerBinding, visibility, sampler: { type: filter === 'linear' ? 'filtering' : 'non-filtering' },
      })
      const sampler = device.createSampler({ minFilter: filter, magFilter: filter, mipmapFilter: filter })
      entries.push({ binding, resource: textures[i].createView() }, { binding: samplerBinding, resource: sampler })
    }
    const layout = device.createBindGroupLayout({ entries: slots })
    return { index: groupIndex ?? maps[0].group, layout, group: device.createBindGroup({ layout, entries }) }
  } finally {
    const error = await device.popErrorScope()
    if (error) throw new Error(error.message)
  }
}
