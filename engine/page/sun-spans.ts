// The sun maps' spans (#704): for each 8 x 8 texels of a sun map, the least and the greatest depth held there and
// four texels round it. A soft shadow's lookup reads eight texels of the map to learn that a point is nowhere near a
// shadow's edge, which is what most points are; one texel of the spans says the same (`sunlitSoft` in march-shade.ts:
// at least six texels' slope past the greatest, lit; nearer than the least by as much, in shadow), and only a point
// the spans cannot answer for reads the map. The answers are the map's own, not an estimate: a span covers every
// texel the eight would have read.
//
// A span is written again whenever a texel under it is: after a batch of tiles is drawn (sun-compute.ts), a pass
// here goes over each drawn tile's 8 x 8 spans and the ring of spans round them, whose reach crosses into the tile.
// Maps drawn any other way (the render passes of a device with no compute) leave the spans stale, so the march
// says whether they are live (`Globals.sunMaps` bit 1) and the shading reads them only then.
import { SUN_SIDE, SUN_TILE, type SunTile } from './sun.ts'

/** Map texels to a span each way, and how far past its own texels a span reaches. */
export const SUN_SPAN = 8, SUN_SPAN_REACH = 4
/** Spans to a map's side, and to a tile's. */
export const SUN_SPAN_SIDE = SUN_SIDE / SUN_SPAN, TILE_SPANS = SUN_TILE / SUN_SPAN
export const SUN_SPANS_FORMAT: GPUTextureFormat = 'rg32float'
const MOST_TILES = 16

export const SUN_SPANS_WGSL = /* wgsl */ `
struct SpanTiles { count: u32, tile: array<vec4u, ${MOST_TILES}> }
@group(0) @binding(0) var<uniform> spanTiles: SpanTiles;
@group(0) @binding(1) var sunMap: texture_2d_array<f32>;
@group(0) @binding(2) var spansOut: texture_storage_2d_array<${SUN_SPANS_FORMAT}, write>;

// One workgroup a tile: its ${TILE_SPANS} x ${TILE_SPANS} spans and the one ring round them (two tiles side by side
// write the spans between them twice, to the same values: each reads the map as both left it).
@compute @workgroup_size(${TILE_SPANS + 2}, ${TILE_SPANS + 2}, 1)
fn cs_sun_spans(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  if (wid.z >= spanTiles.count) { return; }
  let tile = spanTiles.tile[wid.z];
  let at = (vec2i(tile.xy) * ${TILE_SPANS} - 1 + vec2i(lid.xy) + ${SUN_SPAN_SIDE}) & vec2i(${SUN_SPAN_SIDE - 1});
  let first = at * ${SUN_SPAN} - ${SUN_SPAN_REACH} + ${SUN_SIDE};
  var least = 3.0e38;
  var most = -3.0e38;
  for (var y = 0; y < ${SUN_SPAN + 2 * SUN_SPAN_REACH}; y++) {
    for (var x = 0; x < ${SUN_SPAN + 2 * SUN_SPAN_REACH}; x++) {
      let r = textureLoad(sunMap, (first + vec2i(x, y)) & vec2i(${SUN_SIDE - 1}), i32(tile.z), 0).r;
      least = min(least, r);
      most = max(most, r);
    }
  }
  textureStore(spansOut, at, i32(tile.z), vec4f(least, most, 0.0, 0.0));
}
`

export interface SunSpans {
  readonly texture: GPUTexture
  /** Every level's spans, for the shading to read. */
  readonly all: GPUTextureView
  /** Writes again the spans under and round the tiles just drawn into `map` (after the pass that drew them). */
  update(encoder: GPUCommandEncoder, tiles: readonly SunTile[], map: GPUTextureView): void
  /** Whether this device can write them (it has compute). */
  readonly writes: boolean
  /** Changes texels with another's (the portal: sun.ts `SunMaps.trade`). */
  trade(other: SunSpans): void
  /** How many tiles' spans have been written. */
  readonly written: number
  destroy(): void
}

/** The spans' texture and, where the device has compute (`compute`), the pass that writes them; without it `update` does nothing. */
export async function createSunSpans(device: GPUDevice, levels: number, compute = true): Promise<SunSpans> {
  const size = [SUN_SPAN_SIDE, SUN_SPAN_SIDE, levels]
  const texture = device.createTexture({ label: 'sun spans', size, format: SUN_SPANS_FORMAT, usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST })
  const all = texture.createView({ dimension: '2d-array' })
  const layout = device.createBindGroupLayout({
    label: 'sun-spans',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: SUN_SPANS_FORMAT, viewDimension: '2d-array' } },
    ],
  })
  const pipeline = compute
    ? await device.createComputePipelineAsync({
        label: 'sun-spans',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label: 'sun-spans', code: SUN_SPANS_WGSL }), entryPoint: 'cs_sun_spans' },
      })
    : null
  const words = new Uint32Array(4 + MOST_TILES * 4), buffer = device.createBuffer({ label: 'sun-spans tiles', size: words.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const binds = new WeakMap<GPUTextureView, GPUBindGroup>()
  let written = 0
  const self: SunSpans = {
    texture,
    all,
    update(encoder, tiles, map) {
      const count = Math.min(tiles.length, MOST_TILES)
      if (!count || !pipeline) return
      words[0] = count
      for (let i = 0; i < count; i++) { words[4 + i * 4] = tiles[i].slotX; words[5 + i * 4] = tiles[i].slotY; words[6 + i * 4] = tiles[i].level }
      device.queue.writeBuffer(buffer, 0, words)
      let bind = binds.get(map)
      if (!bind) { bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer } }, { binding: 1, resource: map }, { binding: 2, resource: all }] }); binds.set(map, bind) }
      const pass = encoder.beginComputePass({ label: 'sun-spans' })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bind)
      pass.dispatchWorkgroups(1, 1, count)
      pass.end()
      written += count
    },
    trade(other) {
      const spare = device.createTexture({ size, format: SUN_SPANS_FORMAT, usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST })
      const encoder = device.createCommandEncoder()
      encoder.copyTextureToTexture({ texture }, { texture: spare }, size)
      encoder.copyTextureToTexture({ texture: other.texture }, { texture }, size)
      encoder.copyTextureToTexture({ texture: spare }, { texture: other.texture }, size)
      device.queue.submit([encoder.finish()])
      spare.destroy()
    },
    get written() { return written },
    writes: pipeline !== null,
    destroy() { texture.destroy(); buffer.destroy() },
  }
  return self
}
