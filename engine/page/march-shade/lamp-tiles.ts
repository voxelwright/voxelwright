// By day a shop's lamps still burn, and one of them in view used to put the whole screen on the night shaders (#2855).
// These two dispatches find the 16x16 tiles a lamp can reach, so that only those are drawn by the night set
// (`NIGHT`, with the clustered lights) and all others by the day set, which has no such code in it.
//
//   cs_lamp_tiles : one workgroup a tile. A box round what the tile's pixels hit, against the sphere of every lamp.
//   cs_lamp_spans : one invocation a row, in place of `cs_shade_tile_spans`: spans of one bucket and one set.
//
// A tile is lit if its box meets a lamp's sphere. That is never less than the shader's own test, `d2 < range * range`
// at each pixel (lights.ts), so no pixel a lamp adds light to is drawn by the day set.
import {
  SHADE_TILE_ARGS_RESET, SHADE_TILE_ARGS_STRIDE_U32, SHADE_TILE_BUCKETS, SHADE_TILE_BUCKET_WGSL, SHADE_TILE_LAMP_LIT,
  SHADE_TILE_LAMP_SHIFT, SHADE_TILE_LAMP_UNLIT, SHADE_TILE_SIZE, packShadeTileSpan,
} from './tile-lists.ts'
import { SHADE_CLASS_WGSL } from './shade-class.ts'
import { CLUSTER_SHARED_STRUCTS_WGSL } from '../march-shade-wgsl.ts'
import { GLOBALS } from '../march/wgsl-lib.ts'
import { MAX_LEVELS } from '../march/config.ts'
import { createComputePipelineAsync } from '../pipeline-registry.ts'
import { withShader } from '../../probe/gpu.ts'

/** The `engine.off` name (`march.ablate`) that draws the whole day with the night set again, for a paired A/B. */
export const LAMP_TILES_OFF = 'lampTiles'

/** Set in a tile's word of the bucket grid between the two dispatches. The second takes it out again. */
export const LAMP_TILE_BIT = 8

/** Rows one workgroup of `cs_lamp_spans` takes. */
export const LAMP_SPAN_ROWS = 64

/**
 * How far from a hit the shader may light from. Two offsets add up, and the box allows for both, whichever way they point:
 * a smoothed brick's point stands 1.5 of the hit level's cells out along its normal (surface.ts), and at a quarter-cell hit
 * lit-primary.ts moves it another 1.8 cells toward the sun, at any level. The margin, in cells, is for rounding.
 */
export const LAMP_REACH_CELLS = 2
export const LAMP_REACH_SUN = 1.8
export const LAMP_REACH_MARGIN = 0.05

/** `lit-primary.ts` and `finish.ts` light nothing by the clustered lamps from here on. */
export const LAMP_FAR = 4000

export const LAMP_TILES_WGSL = /* wgsl */ `${GLOBALS}
${SHADE_CLASS_WGSL}
${SHADE_TILE_BUCKET_WGSL}
${CLUSTER_SHARED_STRUCTS_WGSL}
// The head of \`ShadeExtra\` (march-shade-wgsl.ts), as far as the jitter.
struct LampView { prevViewProj: mat4x4f, info: vec4f, jitter: vec4f }
struct LampTileArgs { vertexCount: u32, instanceCount: atomic<u32>, firstVertex: u32, firstInstance: u32 }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> lampView: LampView;
@group(0) @binding(2) var lampVis0: texture_2d<u32>;
@group(0) @binding(3) var lampVis1: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> lampGrid: array<u32>;
@group(0) @binding(5) var<storage, read_write> lampLists: array<u32>;
@group(0) @binding(6) var<storage, read_write> lampArgs: array<LampTileArgs, ${SHADE_TILE_BUCKETS}>;
@group(1) @binding(0) var<uniform> clusterParams: ClusterParams;
@group(1) @binding(1) var<storage, read> clusterLights: array<ClusterLight>;

var<workgroup> partLo: array<vec3f, 64>;
var<workgroup> partHi: array<vec3f, 64>;
var<workgroup> tileLo: vec3f;
var<workgroup> tileHi: vec3f;
var<workgroup> tileLit: atomic<u32>;

@compute @workgroup_size(8, 8) fn cs_lamp_tiles(
  @builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lidx: u32,
) {
  let size = vec2u(g.res);
  let base = tile.xy * ${SHADE_TILE_SIZE}u + lid.xy * 2u;
  var lo = vec3f(1e9);
  var hi = vec3f(-1e9);
  for (var i = 0u; i < 4u; i++) {
    let px = base + vec2u(i & 1u, i >> 1u);
    if (any(px >= size)) { continue; }
    let packed = textureLoad(lampVis0, px, 0).w;
    if ((packed & 0x1800000u) == 0u) { continue; }
    let v1 = textureLoad(lampVis1, px, 0);
    // The ray of the shade pass (finish.ts), jitter and all.
    let uv = (vec2f(px) + 0.5 + lampView.jitter.xy) / g.res * 2.0 - 1.0;
    let aim = g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf);
    var rd = aim * inverseSqrt(max(dot(aim, aim), 1e-12));
    rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
    if (((packed >> 23u) & 1u) != 0u && v1.x >= 0.0 && v1.x < ${LAMP_FAR}.0) {
      let p = g.eye + rd * v1.x;
      let slack = ${LAMP_REACH_CELLS}.0 / g.level[min((packed >> 16u) & 15u, ${MAX_LEVELS - 1}u)].scale + ${LAMP_REACH_SUN};
      lo = min(lo, p - slack);
      hi = max(hi, p + slack);
    }
    // The pane before it is lit too.
    if (((packed >> 24u) & 1u) != 0u && v1.y >= 0.0 && v1.y < ${LAMP_FAR}.0) {
      let p = g.eye + rd * v1.y;
      lo = min(lo, p);
      hi = max(hi, p);
    }
  }
  partLo[lidx] = lo;
  partHi[lidx] = hi;
  workgroupBarrier();
  if (lidx == 0u) {
    for (var i = 1u; i < 64u; i++) {
      lo = min(lo, partLo[i]);
      hi = max(hi, partHi[i]);
    }
    tileLo = lo - ${LAMP_REACH_MARGIN};
    tileHi = hi + ${LAMP_REACH_MARGIN};
  }
  workgroupBarrier();
  let boxLo = tileLo;
  let boxHi = tileHi;
  if (boxLo.x <= boxHi.x) {
    let count = min(clusterParams.counts.x, arrayLength(&clusterLights));
    for (var i = lidx; i < count; i += 64u) {
      let at = clusterLights[i].posRange;
      let range = max(at.w, 1e-4);
      let away = at.xyz - clamp(at.xyz, boxLo, boxHi);
      if (dot(away, away) < range * range) { atomicStore(&tileLit, 1u); break; }
    }
  }
  workgroupBarrier();
  if (lidx == 0u && atomicLoad(&tileLit) != 0u) {
    let idx = tile.y * ((size.x + ${SHADE_TILE_SIZE - 1}u) / ${SHADE_TILE_SIZE}u) + tile.x;
    if (idx < arrayLength(&lampGrid)) { lampGrid[idx] |= ${LAMP_TILE_BIT}u; }
  }
}

fn lampSpan(word: u32, tx0: u32, spanLen: u32, ty: u32) {
  let raw = word & ${LAMP_TILE_BIT - 1}u;
  let bucket = select(raw, CLASS_ALL, raw >= SHADE_TILE_BUCKETS);
  let stride = arrayLength(&lampLists) / SHADE_TILE_BUCKETS;
  let slot = atomicAdd(&lampArgs[bucket].instanceCount, 1u);
  if (slot < stride) {
    let drawnBy = select(${SHADE_TILE_LAMP_UNLIT}u, ${SHADE_TILE_LAMP_LIT}u, (word & ${LAMP_TILE_BIT}u) != 0u);
    lampLists[bucket * stride + slot] = packShadeTileSpan(tx0, spanLen, ty) | (drawnBy << ${SHADE_TILE_LAMP_SHIFT}u);
  }
}

@compute @workgroup_size(${LAMP_SPAN_ROWS}) fn cs_lamp_spans(@builtin(global_invocation_id) id: vec3u) {
  let tiles = (vec2u(g.res) + ${SHADE_TILE_SIZE - 1}u) / ${SHADE_TILE_SIZE}u;
  let row = id.x * tiles.x;
  if (id.x < tiles.y && tiles.x > 0u && row + tiles.x <= arrayLength(&lampGrid)) {
    var word = lampGrid[row];
    var first = 0u;
    for (var tx = 1u; tx <= tiles.x; tx++) {
      // (No tile's word is this: the row's end closes the last span.)
      var next = 0xffffffffu;
      if (tx < tiles.x) { next = lampGrid[row + tx]; }
      if (next != word) {
        lampSpan(word, first, tx - first, id.x);
        first = tx;
        word = next;
      }
      // The grid's other readers know the buckets alone.
      lampGrid[row + tx - 1u] &= ${LAMP_TILE_BIT - 1}u;
    }
  }
}
`

export interface LampTiles {
  readonly tiles: GPUComputePipeline
  readonly spans: GPUComputePipeline
  readonly layout: GPUBindGroupLayout
}

/** What `lampTilesBind` was made of. A new texture or a grown list makes a new one. */
export interface LampTilesBind {
  readonly group: GPUBindGroup
  readonly of: readonly unknown[]
}

export function lampTilesLayout(device: GPUDevice): GPUBindGroupLayout {
  const C = GPUShaderStage.COMPUTE
  return device.createBindGroupLayout({
    label: 'march-lamp-tiles-bgl',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, buffer: { type: 'uniform' } },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: C, buffer: { type: 'storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
    ],
  })
}

/** Both dispatches' pipelines. `clusterLayout` is the shade pass's `@group(2)`, whose bind group the first one reads. */
export async function makeLampTiles(device: GPUDevice, clusterLayout: GPUBindGroupLayout): Promise<LampTiles> {
  const layout = lampTilesLayout(device)
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, clusterLayout] })
  return withShader(device, 'march-lamp-tiles', LAMP_TILES_WGSL, async (module) => {
    const make = (label: string, entryPoint: string) =>
      createComputePipelineAsync(device, { label, layout: pipelineLayout, compute: { module, entryPoint } }, { warmPhase: 'upgrade' })
    const [tiles, spans] = await Promise.all([make('march-lamp-tiles', 'cs_lamp_tiles'), make('march-lamp-spans', 'cs_lamp_spans')])
    return { tiles, spans, layout }
  })
}

/** A lamp as the first four words of `ClusterLight`: its place and its range, in cells from the frame's corner. */
export type LampSphere = readonly [x: number, y: number, z: number, range: number]

/** The slack `cs_lamp_tiles` gives a hit on a level whose cells are `cell` wide. */
export const lampReachSlack = (cell: number): number => LAMP_REACH_CELLS * cell + LAMP_REACH_SUN

/** CPU mirror of `cs_lamp_tiles`: whether a lamp reaches the box round `points` (each a place and its slack). */
export function lampReachesTile(points: readonly (readonly [x: number, y: number, z: number, slack: number])[], lamps: readonly LampSphere[]): boolean {
  if (points.length === 0) return false
  const side = (axis: 0 | 1 | 2): [number, number] => [
    Math.min(...points.map((p) => p[axis] - p[3])) - LAMP_REACH_MARGIN,
    Math.max(...points.map((p) => p[axis] + p[3])) + LAMP_REACH_MARGIN,
  ]
  const box = [side(0), side(1), side(2)] as const
  return lamps.some((lamp) => {
    const away = ([0, 1, 2] as const).map((axis) => lamp[axis] - Math.min(Math.max(lamp[axis], box[axis][0]), box[axis][1]))
    return away.reduce((sum, d) => sum + d * d, 0) < Math.max(lamp[3], 1e-4) ** 2
  })
}

/** CPU mirror of `cs_lamp_spans`, one row after another. The GPU fills a bucket's slots in any order. */
export function lampTileSpans(grid: Uint32Array, cols: number, rows: number, stride = cols * rows): { args: Uint32Array; lists: Uint32Array; grid: Uint32Array } {
  const args = new Uint32Array(SHADE_TILE_ARGS_RESET)
  const lists = new Uint32Array(SHADE_TILE_BUCKETS * stride)
  for (let ty = 0; ty < rows; ty++) {
    let from = 0
    for (let tx = 1; tx <= cols; tx++) {
      const word = grid[ty * cols + from] ?? 0
      if (tx < cols && grid[ty * cols + tx] === word) continue
      const raw = word & (LAMP_TILE_BIT - 1)
      const bucket = raw < SHADE_TILE_BUCKETS ? raw : 0
      const count = bucket * SHADE_TILE_ARGS_STRIDE_U32 + 1
      const slot = args[count] ?? 0
      args[count] = slot + 1
      const set = (word & LAMP_TILE_BIT) !== 0 ? SHADE_TILE_LAMP_LIT : SHADE_TILE_LAMP_UNLIT
      if (slot < stride) lists[bucket * stride + slot] = (packShadeTileSpan(from, tx - from, ty) | (set << SHADE_TILE_LAMP_SHIFT)) >>> 0
      from = tx
    }
  }
  return { args, lists, grid: grid.map((word) => word & (LAMP_TILE_BIT - 1)) }
}
