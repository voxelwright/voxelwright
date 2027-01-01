// The page's own renderers, `people()` and the characters, up to their uploads: with no GPU and no private recordings (#3054).
import assert from 'node:assert/strict'
import type { CharacterAsset } from '../../../engine/page/character-format.ts'
import type { Marcher, View } from '../../../engine/page/march.ts'
import { people, type Person } from '../../../engine/page/people.ts'
import type { Target } from '../../../engine/probe/gpu.ts'
import { createCharacterRenderer } from '../../characters/characters.ts'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { file } from './cast.mjs'

export const motion = file('sf/characters/player.mot')
const takes = parseMotionSet(motion).takes.length
Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
  GPUTextureUsage: { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
  createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
  fetch: async url => url === '/characters/player.mot' ? new Response(motion) : url.startsWith('/weapons/') ? new Response(file('sf' + url)) : new Response(null, { status: 404 }),
})
export const uploads = new Map<string, Float32Array>()
const blank = () => ({})
const device = {
  features: new Set(), limits: { maxTextureDimension2D: 8192 },
  createBuffer: d => ({ ...d, destroy() {}, getMappedRange: () => new ArrayBuffer(d.size), unmap() {} }),
  createTexture: () => ({ createView: blank, destroy() {} }),
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipelineAsync: async () => ({ getBindGroupLayout: blank }),
  createComputePipelineAsync: async () => ({ getBindGroupLayout: blank }),
  createBindGroupLayout: blank, createPipelineLayout: blank, createBindGroup: blank, createSampler: blank,
  pushErrorScope() {}, popErrorScope: async () => null,
  queue: {
    copyExternalImageToTexture() {}, writeTexture() {}, onSubmittedWorkDone: async () => {},
    writeBuffer({ label }, offset, data, start, size) {
      if (['people-shadows', 'char-instances', 'char-curr-joints', 'weapon hand frames'].includes(label)) {
        assert.equal(offset, 0)
        assert.ok(start + size <= data.length, label + ' upload fits its buffer')
        uploads.set(label, data.slice(start, start + size))
      }
    },
  },
} as unknown as GPUDevice
export const march = { day: 0.2, direct: 0, sun: { s: [0.6, 0.05, 0.8] }, panes: blank, localLights: {}, dynShadowSource: blank }
const world = march as unknown as Marcher
export const folk = await people(device, 'rgba8unorm', world)
export const chars = folk.characters = createCharacterRenderer(device, world)
/** Loads a body as the page does and puts the player in it, with the motion set on. */
export async function wear(mesh: CharacterAsset) {
  await chars.loadBuffer(mesh.name, file('sf/characters/' + mesh.name + '.chr'))
  await chars.setPlayerAvatar(mesh.name)
  chars.beginFrame([0, 0, 0], 0)
  await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; i < 2 * takes + 2; i++) chars.beginFrame([0, 0, 0], 0)
}
let actors: Person[] = []
folk.from.push(() => actors)
const target: Target = { size: [1280, 720], format: 'rgba8unorm', color: {} as GPUTextureView, depth: {} as GPUTextureView }
let last = 0, ahead = 0
/** One frame of the page's with nobody in it but `p`: what it uploads of them, or null for somebody it leaves out. For `course({ render })`, whose every run starts its clock anew: the page's only goes on. */
export function render(p: Person | null, view: View, t: number, size: Target['size'] = [1280, 720]) {
  uploads.clear()
  actors = p ? [p] : []
  if (t + ahead < last) ahead = last - t + 1
  last = t + ahead
  folk.prepare({ ...target, size }, view, last)
  actors = []
  const instances = uploads.get('char-instances'), palette = uploads.get('char-curr-joints')
  if (!instances || !palette || !instances.length) return null
  const outModel = instances.slice(-44)
  return { outModel, currJoints: palette.slice(new Uint32Array(outModel.buffer)[32] * 16), anchor: view.eye.map(v => Math.floor(v / 64) * 64) }
}
/** As `me.treads` is told in the page. */
export const treads = () => chars.playerTreads()
