// Browser-side fixtures for vis-later.mjs. Use the real visibility pipeline
// and a second flat pipeline that corrupts only the three shortcuts (#2855).
import type { View } from '../../page/march/types.ts'
import type { pagedSectors } from './paged-sectors.ts'

export function captureFlatControl(device: GPUDevice) {
  const sources = new WeakMap<GPUShaderModule, string>()
  const shader = device.createShaderModule.bind(device)
  const compile = device.createComputePipelineAsync.bind(device)
  let flat: GPUComputePipelineDescriptor | undefined
  device.createShaderModule = desc => {
    const module = shader(desc)
    sources.set(module, desc.code)
    return module
  }
  device.createComputePipelineAsync = desc => {
    if (desc.compute.entryPoint === 'cs_vis_flat' && desc.compute.constants?.MIRRORS) flat = desc
    return compile(desc)
  }
  return async () => {
    device.createShaderModule = shader
    device.createComputePipelineAsync = compile
    const source = flat && sources.get(flat.compute.module)
    if (!flat || !source) throw new Error('No mirrored flat pipeline')
    // Restart behind the scene, erase the material on first-brick hits,
    // and put the clear-column sea behind the eye. The ordinary plane
    // fill, the edge fallback and the single-pass oracle stay intact.
    const code = source
      .replace('laterRW.list[most - 2u - i * 2u] = v0.y;', 'laterRW.list[most - 2u - i * 2u] = bitcast<u32>(1e6);')
      .replace('flatKind = hit.kind;', 'flatKind = 0u;')
      .replace('vec4f(sea.t, -1.0, 0.0,', 'vec4f(-1.0, -1.0, 0.0,')
    return compile({ ...flat, label: 'vis-later negative control', compute: { ...flat.compute, module: shader({ code }) } })
  }
}

// Reuse the tower buffers. The march reaches one sector below the ready
// box. That puts the sea floor inside the march while the ordinary flat
// probe at y=-1 falls outside the ready box and must defer.
export function installCoast(pages: ReturnType<typeof pagedSectors>, top: Uint32Array, stride: number, levels: number) {
  top.fill(0)
  const signed = new Int32Array(top.buffer)
  const slots = 4 ** 3, columns = slots + 2
  for (let i = 0; i < levels; i++) signed.fill(-1000000, i * stride + columns, (i + 1) * stride)
  function put(sx: number, sy: number, sz: number, cells: Uint16Array, trim: number[] = []) {
    const made = pages.put(cells, [sx, sy, sz], trim)
    if (!made) throw new Error('empty coast sector')
    const slot = sx + 4 * (sz + 4 * (sy & 3))
    top[slot] = made.root
    top[slots + (slot >> 5)] |= 1 << (slot & 31)
    const column = columns + sx + 4 * sz
    signed[column] = Math.max(signed[column], sy * 64 + made.high)
    signed[stride - 1] = Math.max(signed[stride - 1], signed[column])
  }
  const floor = new Uint16Array(64 ** 3)
  floor.fill(7, 60 * 4096, 61 * 4096)
  for (let sx = 0; sx < 4; sx++) for (let sz = 1; sz < 4; sz++) put(sx, -1, sz, floor)
  const pier = new Uint16Array(64 ** 3)
  for (let y = 0; y < 7; y++) for (let z = 8; z < 52; z++) {
    const row = 64 * (z + 64 * y)
    pier.fill(9, row + 3, row + 10)
  }
  put(2, 0, 2, pier)

  // z=63 leaves the two-cell beam pullback inside the same brick. Cut
  // a quarter-thick strip into the surveyed wall, recessed by 1/4 cell.
  for (const sx of [1, 2]) {
    const wall = new Uint16Array(64 ** 3)
    const trim: number[] = []
    for (let y = 16; y < 48; y++) {
      if (sx === 2 || (y >= 30 && y < 34)) {
        for (let sub = 0; sub < 4; sub++) trim.push(0, 256, y * 4 + sub, 63 * 4 + 1, 10)
      } else {
        const row = 64 * (63 + 64 * y)
        wall.fill(9, row, row + 64)
      }
    }
    put(sx, 0, 0, wall, trim)
  }
  // A partially returned L0 column. Some pixels still trace L0, others
  // continue in the next cascade. Neither may use the first-brick path.
  top[stride * levels + 2] = 4
}

export function wallSurvey(side: number, slots: number, plane: number) {
  const list = 4 + side * side, start = list + 2
  const field = new Float32Array(start + plane)
  field.set([0, 0, side, start])
  field.fill(list * slots + 1, 4, list)
  field.set([128, 63.125, 64, 0, -1, 16, 48, 16, 0, 0], start)
  return field
}

interface Frame { cells: Uint32Array; far: Float32Array; labels: string[] }

export function missedPaneRestarts(one: Frame, broken: Frame, width: number, height: number, pitch: number) {
  let missed = 0
  for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
    const at = y * pitch + x * 4
    if (one.far[at + 1] >= 0 && one.cells[at + 3] !== broken.cells[at + 3]) missed++
  }
  return missed
}

// Match all four words of both visibility textures. The only tolerance is
// for floating point roundoff, far smaller than the quarter-cell recess.
function same(one: Frame, frame: Frame, at: number) {
  for (let i = at; i < at + 4; i++) {
    if (one.cells[i] !== frame.cells[i] || !(Math.abs(one.far[i] - frame.far[i]) < 0.0001)) return false
  }
  return true
}

type Draw = (view: View, sparse: boolean, without?: string, broken?: GPUComputePipeline) => Promise<Frame>

export async function compareCoast(name: 'bay' | 'trim', draw: Draw, view: View, away: View, control: GPUComputePipeline,
    width: number, height: number, pitch: number) {
  const one = await draw(view, false)
  await draw(away, true)
  const parts = await draw(view, true)
  const broken = await draw(view, true, '', control)
  await draw(away, true)
  const noEdges = await draw(view, true, 'march-vis-edges')
  if (!one.labels.includes('march-vis') || !parts.labels.includes('march-vis-flat') || !parts.labels.includes('march-vis-edges')) {
    throw new Error(`${name} did not draw both visibility paths`)
  }
  const sample: string[] = []
  const counts = { name, off: 0, water: 0, pier: 0, blocked: 0, wall: 0, fine: 0, faded: 0, skipped: 0, invalid: 0, sample }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * pitch + x * 4
    const packed = one.cells[at + 3], kind = packed & 15
    if (!same(one, parts, at)) {
      counts.off++
      if (sample.length < 3) {
        const hit = (f: Frame) => [f.cells.slice(at, at + 4), f.far.slice(at, at + 4)].join(' ')
        sample.push(`${x},${y} ${hit(one)} vs ${hit(parts)}`)
      }
    }
    const sx = one.cells[at] >>> 6, sz = one.cells[at + 2] >>> 6
    const corrupted = !same(one, broken, at)
    if (name === 'bay') {
      const raised = sx === 2 && sz === 2
      if (raised && kind === 9) counts.pier++
      if (raised && kind === 5 && !same(one, noEdges, at)) counts.blocked++
      if (corrupted) {
        if (kind === 5 && !raised && broken.far[at] === -1) counts.water++
        else counts.invalid++
      }
    } else {
      // No other geometry lies in front of this wall. A miss or water
      // beyond the wall shows the fade actually handed the ray on.
      if (!(packed & 0x800000) || kind === 5) counts.skipped++
      if (sx === 2 && sz === 0 && (packed & 64) && !same(one, noEdges, at)) counts.faded++
      if (corrupted) {
        if (sz !== 0 || sx !== 1 || (broken.cells[at + 3] & 0xffff) !== 0) counts.invalid++
        // An axial view puts trim 20.25 cells from the eye. Count the
        // recessed face, excluding hits on the lip at the row boundary.
        else if ((packed & 64) && Math.abs(1 / one.far[at + 3] - 20.25) < 0.001) counts.fine++
        else if (packed & 0x20000000) counts.wall++
      }
    }
  }
  return counts
}
