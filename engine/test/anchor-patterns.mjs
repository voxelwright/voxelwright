// Patterns fixed to the world stay put when the eye crosses one of the march's anchor lines (#407). The march
// measures from a corner of 64 cells near the eye (march.ts `tell`); a ripple, a glint or a pane's bays fed a position
// from that corner jumped every time the eye crossed a line of 64. With the page resting and the world still, the
// march alone is drawn into a target of its own from eyes 2 mm apart: two across a line and two pairs that are
// not, at the same time of day and the same instant. How much the picture changes across the line must be about what
// it changes for the same step within one corner, for the wet street in the rain, the windows by night and the sea.
// One crossing is at x = 0, where the anchor's whole spans change too (and the floor division meets negatives).
//
//   node test/anchor-patterns.mjs [--out test/out/anchor]
import { mkdirSync, writeFileSync } from 'node:fs'
import { arg, start, still } from './kit.mjs'

/** How much more the picture may change across a line than for the same step within a corner. */
const MOST = 1.5
const out = arg('out', null)
const { city, check, finish } = await start()

/**
 * The scenes, in metres and radians: where the pose stands and looks, the hour and the rain, and the line crossed (cells,
 * along x). The pose is a little short of the line, so the world round it is the same for all four eyes.
 */
const SCENES = [
  { name: 'wet street', at: [0.3, 16, 407], yaw: Math.PI / 2, pitch: -0.6, hour: 13, rain: 1, line: 0 },
  { name: 'wet street', at: [70.1, 17.5, 407], yaw: Math.PI / 2, pitch: -0.6, hour: 13, rain: 1, line: 704 },
  { name: 'night windows', at: [70.1, 27.4, 407], yaw: 0.35, pitch: -0.14, hour: 22.5, rain: 0, line: 704 },
  { name: 'sea', at: [-1626.6, 4, 407], yaw: Math.PI / 2, pitch: -0.45, hour: 9, rain: 0, line: -16256 },
]

try {
  const page = await city('scale=0.5&fire=0', { size: [640, 360], dpr: 1 })
  await still(page)
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over { display: none }' })
  if (out) mkdirSync(out, { recursive: true })
  for (const s of SCENES) {
    await page.evaluate((s) => {
      const e = globalThis.engine
      e.resting = false
      e.hour = s.hour; e.rain = s.rain
      Object.assign(e.pose, { x: s.at[0], y: s.at[1], z: s.at[2], yaw: s.yaw, pitch: s.pitch })
    }, s)
    await page.waitForTimeout(500)
    await still(page, { sun: true })
    await page.waitForTimeout(1500)
    await still(page, { sun: true })
    const r = await page.evaluate(async ({ line, png }) => {
      const e = globalThis.engine
      const { offscreen } = await import('/probe/gpu.ts')
      const { device } = e.gpu, size = [480, 270]
      e.resting = true
      const v = e.view(), T = 7.25
      // The scene's own format: rg11b10ufloat where the device has it, else rgba16float.
      const packed = e.gpu.sceneFormat === 'rg11b10ufloat', bytes = packed ? 4 : 8, row = Math.ceil((size[0] * bytes) / 256) * 256
      const small = (m, ex, bits) => ex === 0 ? (m / 2 ** bits) * 2 ** -14 : ex === 31 ? 0 : (1 + m / 2 ** bits) * 2 ** (ex - 15)
      const texel = (words, halves, y, x, k) => {
        if (!packed) { const h = halves[(y * row) / 2 + x * 4 + k]; return small(h & 0x3ff, (h >> 10) & 31, 10) }
        const w = words[(y * row) / 4 + x], v = k === 2 ? w >>> 22 : (w >>> (11 * k)) & 0x7ff, bits = k === 2 ? 5 : 6
        return small(v & (2 ** bits - 1), v >>> bits, bits)
      }
      /** The march alone from an eye moved along x to `x` (cells), as tone-mapped linear colour. */
      const shot = async (x) => {
        const to = offscreen(e.gpu, size, e.gpu.sceneFormat)
        const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const encoder = device.createCommandEncoder()
        e.march.draw(encoder, to, { ...v, eye: [x, v.eye[1], v.eye[2]] }, e.flags, T)
        encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
        device.queue.submit([encoder.finish()])
        await read.mapAsync(GPUMapMode.READ)
        const raw = read.getMappedRange().slice(0), words = new Uint32Array(raw), halves = new Uint16Array(raw)
        read.unmap(); read.destroy(); to.destroy()
        const c = new Float32Array(size[0] * size[1] * 3)
        for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) for (let k = 0; k < 3; k++) {
          const l = texel(words, halves, y, x, k); c[(y * size[0] + x) * 3 + k] = l / (1 + l)
        }
        return c
      }
      const differ = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return (d / a.length) * 255 }
      const at = [line - 3.01, line - 2.99, line - 0.01, line + 0.01, line + 2.99, line + 3.01]
      const shots = []
      for (const x of at) shots.push(await shot(x))
      const within = (differ(shots[0], shots[1]) + differ(shots[4], shots[5])) / 2
      const across = differ(shots[2], shots[3])
      // The same eye drawn again: what changes from draw to draw alone.
      const again = differ(shots[2], await shot(line - 0.01))
      let mean = 0
      for (const c of shots[2]) mean += c
      // The two across the line, as pictures to look at.
      const pngs = []
      const gap = shots[2].map((c, i) => Math.min(1, Math.abs(c - shots[3][i]) * 20))
      if (png) for (const c of [shots[2], shots[3], gap]) {
        const canvas = new OffscreenCanvas(size[0], size[1]), g = canvas.getContext('2d'), img = g.createImageData(size[0], size[1])
        for (let i = 0; i < size[0] * size[1]; i++) {
          for (let k = 0; k < 3; k++) img.data[i * 4 + k] = Math.round(255 * Math.min(1, Math.max(0, c[i * 3 + k] / 0.8)) ** (1 / 2.2))
          img.data[i * 4 + 3] = 255
        }
        g.putImageData(img, 0, 0)
        const blob = await canvas.convertToBlob({ type: 'image/png' })
        pngs.push(Array.from(new Uint8Array(await blob.arrayBuffer())))
      }
      e.resting = false
      return { within, across, again, mean: (mean / shots[2].length) * 255, eye: v.eye, pngs }
    }, { line: s.line, png: !!out })
    if (out) r.pngs.forEach((bytes, k) => writeFileSync(`${out}/${s.name.replace(/ /g, '-')}-${s.line}-${['before', 'after', 'gap'][k]}-line.png`, Buffer.from(bytes)))
    const ratio = r.across / Math.max(r.within, 1e-6)
    check(r.mean > 3 && ratio <= MOST, `${s.name}, crossing x = ${s.line}: the picture changes ${r.across.toFixed(3)} across the line and ${r.within.toFixed(3)} within a corner (${ratio.toFixed(2)}x, at most ${MOST}x; ${r.again.toFixed(3)} drawn again; mean ${r.mean.toFixed(1)})`)
  }
} catch (err) {
  check(false, `the check could not run: ${err.message}`)
}
await finish('anchor-patterns')
