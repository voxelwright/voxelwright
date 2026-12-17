// A pane off the grid's bearing is one sheet (#1867): the city page in the installed Chrome with WebGPU, nothing stubbed.
// Such a pane is a flight of cells, one deep every few along. The side of each step took its own normal and mirrored the
// sky, and where one-cell panes met along an edge the next cell was drawn as a second, shut pane: a bright line up every
// storey at an even spacing. Panes of four bearings are put up in the open yard before a wall, and the drawing's own
// record of what each pixel met is read: one face along the whole sheet, and never glass behind it across a step.
// A free edge of glass must keep its own side, and so must every face of a sheet at 30 to 60 degrees (a bay's side):
// there the face a pixel records must be one its ray crossed.
//
//   node test/glass-step.mjs [--out dir]
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { arg, shotBuffer, start, still } from './kit.mjs'

const out = arg('out', '') && resolve(arg('out', ''))
if (out) await mkdir(out, { recursive: true })
const { city, check, failures, finish } = await start()
const GLASS = 11, PLASTER = 9, FACES = ['none', '+x', '-x', '+y', '-y', '+z', '-z']
const LONG = 84, HIGH = 14
try {
  const page = await city('fire=0&sound=0&music=0&people=0&scale=1&taa=0&style=c&hour=14', { size: [960, 540], dpr: 1 })
  await still(page)
  const yard = await page.evaluate(() => {
    const e = globalThis.engine
    e.off.add('puffs'); e.off.add('crumbs')
    for (let z = 4420; z < 4780; z += 20) for (let x = 60; x < 880; x += 20) {
      const g = Math.round(e.ground(x / 10, z / 10) * 10)
      let clear = true
      for (let dx = -60; dx <= 60 && clear; dx += 5) for (let dz = -60; dz <= 60 && clear; dz += 5) {
        if (Math.abs(Math.round(e.ground((x + dx) / 10, (z + dz) / 10) * 10) - g) > 8) clear = false
        for (let y = 10; y < 46 && clear; y += 3) if (e.kind(x + dx, g + y, z + dz)) clear = false
      }
      if (clear) return [x, g, z]
    }
    return null
  })
  check(!!yard, `an open place in the yard (${yard})`)
  /** Puts up a pane \`step\` cells along for one deep, two cells thick below and one cell of two tints above (with
   *  `joint`, a second cell at each step, as the reconstruction's baker ties them); reads it. */
  const look = async (name, step, aside, joint, long = LONG, post = -1) => {
    const [x, g, z] = yard, low = g + 10, z0 = z - long / 2, x0 = x - 6, deep = Math.ceil(long / Math.abs(step[0] ?? step)) + 1
    // `step` as a list: rows of those many cells in turn, one deeper each, each sharing its first cell's place with the last.
    const rows = []
    if (Array.isArray(step)) for (let d = 0, start = 0; start < long; d++) { const end = start + step[d % step.length] - 1; for (let k = start; k <= Math.min(end, long - 1); k++) (rows[k] ??= []).push(d); start = end }
    const runs = []
    for (let y = low; y < low + HIGH * 2 + 1; y++) for (let k = 0; k < long; k++) {
      const at = x0 + (rows.length ? rows[k][0] : step > 0 ? Math.floor(k / step) : deep - 1 - Math.floor(k / -step)), row = y - low, more = rows.length ? rows[k].length - 1 : 0
      runs.push(x0 - 1, x0 + 44, y, z0 + k, 0)
      if (k === post) runs.push(at, at + 2, y, z0 + k, PLASTER)
      else if (row < HIGH) runs.push(at, at + 2 + more, y, z0 + k, GLASS | 12 << 8)
      else if (row > HIGH) runs.push(at - (joint && k && k % step === 0 ? 1 : 0), at + 1 + more, y, z0 + k, GLASS | (Math.floor(k / Math.abs(step[0] ?? step)) % 2 ? 12 : 155) << 8)
      runs.push(x0 + 40, x0 + 43, y, z0 + k, PLASTER)
    }
    await page.evaluate(({ runs, box, eye, to }) => {
      const e = globalThis.engine, flat = []
      for (let i = 0; i < runs.length; i += 5) flat.push(runs.slice(i, i + 5))
      // Later runs win within a row: cut the air round them instead of relying on it.
      const rows = new Map()
      for (const [a, b, y, z, kind] of flat) { const key = `${y},${z}`; if (!rows.has(key)) rows.set(key, { y, z, air: [a, b], solid: [] }); else rows.get(key).solid.push([a, b, kind]) }
      const words = []
      for (const { y, z, air, solid } of [...rows.values()].sort((p, q) => p.y - q.y || p.z - q.z)) {
        let from = air[0]
        for (const [a, b, kind] of solid.sort((p, q) => p[0] - q[0])) { if (a > from) words.push(from, a, y, z, 0); words.push(a, b, y, z, kind); from = b }
        if (from < air[1]) words.push(from, air[1], y, z, 0)
      }
      e.world.edit({ words: Int32Array.from([1, words.length / 5, ...words]), box })
      Object.assign(e.pose, { x: eye[0] / 10, y: eye[1] / 10, z: eye[2] / 10, yaw: Math.atan2(to[0] - eye[0], -(to[2] - eye[2])), pitch: Math.atan2(to[1] - eye[1], Math.hypot(to[0] - eye[0], to[2] - eye[2])) })
    }, { runs, box: [x0 - 1, low, z0, x0 + 44, low + HIGH * 2 + 1, z0 + long], eye: [x0 - 46, low + HIGH, z + aside], to: [x0 + 4, low + HIGH, z] })
    await page.waitForTimeout(300)
    await still(page, { sun: true })
    const png = await shotBuffer(page)
    if (out) await writeFile(join(out, `${name}.png`), png)
    return page.evaluate(async ([x0, low, z0, long, high, deep]) => {
      const e = globalThis.engine, { device } = e.gpu, a = e.march.vis0Texture, b = e.march.vis1Texture
      const w = e.gpu.canvas?.width ?? document.querySelector('canvas').width, h = e.gpu.canvas?.height ?? document.querySelector('canvas').height
      const row = Math.ceil(w * 16 / 256) * 256, read = [a, b].map(() => device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
      const to = device.createCommandEncoder()
      to.copyTextureToBuffer({ texture: a }, { buffer: read[0], bytesPerRow: row }, [w, h])
      to.copyTextureToBuffer({ texture: b }, { buffer: read[1], bytesPerRow: row }, [w, h])
      device.queue.submit([to.finish()])
      await Promise.all(read.map((r) => r.mapAsync(GPUMapMode.READ)))
      const v0 = new Uint32Array(read[0].getMappedRange().slice(0)), v1 = new Float32Array(read[1].getMappedRange().slice(0))
      for (const r of read) r.destroy()
      const v = e.view(), tally = { thick: {}, thin: {}, edge: {} }, shut = { thick: 0, thin: 0 }, worst = { thick: [99, 0], thin: [99, 0] }, uneven = { thick: {}, thin: {} }
      let seen = 0, marks = 0, rewrote = 0
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const at = (y * row / 16 + x) * 4, word = v0[at + 3], kind = word & 15
        if (!(word >>> 23 & 1)) continue
        const pane = word >>> 24 & 1
        if (!pane && kind !== 11) continue
        const t = pane ? v1[at + 1] : v1[at], sx = ((x + 0.5) / w * 2 - 1) * v.tanHalf * w / h, sy = (1 - (y + 0.5) / h * 2) * v.tanHalf
        const d = [0, 1, 2].map((i) => v.forward[i] + v.right[i] * sx + v.up[i] * sy), l = Math.hypot(...d), p = d.map((q, i) => v.eye[i] + q / l * t)
        if (p[0] < x0 - 0.1 || p[0] > x0 + deep + 2 || p[1] < low || p[1] > low + 2 * high + 1) continue
        const up = p[1] - low, part = up > 2 && up < high - 2 ? 'thick' : up > high + 3 && up < 2 * high - 1 ? 'thin' : null
        if (!part || p[2] < z0 - 0.01 || p[2] > z0 + long + 0.01) continue
        const face = pane ? Math.round(v1[at + 2]) >>> 12 & 7 : word >>> 20 & 7
        const free = p[2] < z0 + 0.02 || p[2] > z0 + long - 0.02
        const into = free ? tally.edge : tally[part]
        into[face] = (into[face] ?? 0) + 1
        seen++
        // The face a pixel records is one the ray crossed: its own coordinate sits on a cell boundary.
        const axis = face === 1 || face === 2 ? 0 : face === 3 || face === 4 ? 1 : 2
        if (!free && face && Math.abs(p[axis] - Math.round(p[axis])) > 0.03) rewrote++
        // (The yard's far side has towers of glass: only glass within the panes' own depth counts.)
        if (!free && pane && kind === 11 && v1[at] - t < 20) shut[part]++
        // Glass passed, straight through the sheet: 2 cells below, 1 above. A step must not add or take one.
        if (pane && p[2] > z0 + 5 && p[2] < z0 + long - 5) {
          const cells = (Math.round(v1[at + 2]) >>> 15 & 255) / 8 * Math.abs(d[0]) / l
          if (Math.abs(cells - (part === 'thick' ? 2 : 1)) > 0.3) uneven[part][face] = (uneven[part][face] ?? 0) + 1
          else worst[part] = [Math.min(worst[part][0], cells), Math.max(worst[part][1], cells)]
        }
        if (!free && !pane) marks++
      }
      return { tally, shut, seen, marks, worst, uneven, rewrote }
    }, [x0, low, z0, long, HIGH, deep])
  }
  const say = (t) => Object.entries(t).map(([f, n]) => `${FACES[f]} ${n}`).join(', ') || 'none'
  for (const [name, step, aside, joint, post] of [['one-in-twelve', 12, 0], ['one-in-twelve-with-joints', 12, 0, true], ['one-in-twelve-against-a-frame', 12, 0, false, 14], ['one-in-seven-the-other-way', -7, 0], ['one-in-twelve-from-the-side', 12, 60], ['one-in-seven-from-the-side', -7, -60]]) {
    const { tally, shut, seen, marks, worst, uneven } = await look(name, step, aside, joint, LONG, post)
    check(seen > 20_000, `${name}: the pane is in the picture (${seen} pixels, ${marks} of them shut)`)
    for (const part of ['thick', 'thin']) {
      // (A ray along a cell's very edge may name either face: a pixel or two in 20,000.)
      const all = Object.values(tally[part]).reduce((a, b) => a + b, 0), own = tally[part][2] ?? 0
      check(all > 5000 && all - own <= all * 0.0005 && shut[part] === 0, `${name}: the ${part === 'thick' ? 'two-cell' : 'one-cell, two-tint'} pane is one sheet (faces ${say(tally[part])}; ${shut[part]} pixels met glass again behind it)`)
      const cells = part === 'thick' ? 2 : 1, [least, most] = worst[part]
      const off = Object.values(uneven[part]).reduce((a, b) => a + b, 0)
      check(off <= all * 0.0005, `${name}: its tint is even, ${least.toFixed(2)} to ${most.toFixed(2)} cells of glass passed for ${cells} (${off} pixels outside it: faces ${say(uneven[part])})`)
    }
    if (aside) check((tally.edge[aside > 0 ? 5 : 6] ?? 0) > 20, `${name}: the pane's free end keeps its own side (${say(tally.edge)})`)
  }
  // A pane at 45 degrees or thereabouts steps every cell or two and has no long side to take a step's side into: every
  // face stays the one the ray crossed. (Folded into the sheet it was a bright mirror of the sky in a bay's side window.)
  for (const [name, step] of [['one-in-one', 1], ['two-in-three', 1.5], ['one-in-two', 2], ['rows-of-three-that-share', [3]]]) {
    const { seen, rewrote } = await look(name, step, 0, false, 30)
    check(seen > 3000, `${name}: the pane is in the picture (${seen} pixels)`)
    check(rewrote <= seen * 0.0005, `${name}: every face is one the ray crossed (${rewrote} of ${seen} pixels name another)`)
  }
} catch (e) {
  failures.push(String(e))
}
await finish('glass-step')
