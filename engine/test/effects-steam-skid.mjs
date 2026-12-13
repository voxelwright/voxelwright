// Two #414 effects, checked in Node against the page's own modules on a stand-in GPU device (no drawing):
//   1. Steam from quenched fire is told by the core as dust of kind WATER (bodies.rs `step_dynamic_fire`). It must
//      go to a rising steam puff, not fall as white cubes from the debris.
//   2. A skid mark up a road that climbs in one-cell steps lies on each tread, split where the riser is, so that seen
//      low it neither floats a cell over the lower tread nor dips under the higher one.
//
//   node test/effects-steam-skid.mjs
import { readFileSync } from 'node:fs'

const here = new URL('..', import.meta.url).pathname
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A WebGPU device that accepts everything and keeps what is written to its buffers. */
const writes = []
const stub = (name = 'gpu') => new Proxy(function () {}, {
  get(_t, k) {
    if (k === 'then') return undefined
    if (k === 'messages') return []
    if (k === 'has') return () => false
    if (k === Symbol.toPrimitive) return () => 1 << 20
    if (k === 'writeBuffer') return (buf, off, data, dOff = 0, size) => writes.push({ buf, data: Float32Array.from(data.subarray(dOff, size === undefined ? undefined : dOff + size)) })
    if (k === 'createBuffer') return (d) => { const b = stub('buffer'); b.size = d.size; return b }
    return stub(`${name}.${String(k)}`)
  },
  set(t, k, v) { t[k] = v; return true },
  apply() { return stub(`${name}()`) },
})
for (const g of ['GPUBufferUsage', 'GPUShaderStage', 'GPUTextureUsage', 'GPUMapMode']) globalThis[g] ??= new Proxy({}, { get: () => 1 })
const device = stub('device')

// ── 1. Steam ──
const { crumbs } = await import(`${here}page/crumbs.ts`)
const { puffs } = await import(`${here}page/puffs.ts`)
const debris = await crumbs(device, 'rgba16float')
const smoke = await puffs(device, 'rgba16float')
const STEAM = 5 | (1 << 8) // kind(WATER, WHITE), as bodies.rs records quenched fire's steam
let told = 0
debris.steam = (at, amount) => { told += amount; smoke.steam?.(at, amount) }
const cubes0 = debris.live, puffs0 = smoke.live
debris.dust([0, 40, 0], STEAM, 4, [0.9, 0.9, 0.9])
smoke.step(0.05)
check(debris.live === cubes0, `steam throws no cubes from the debris (${debris.live - cubes0} thrown)`)
check(typeof smoke.steam === 'function' && smoke.live > puffs0, `steam rises as puffs from the smoke (${smoke.live - puffs0} puffs, ${told} told)`)
debris.dust([0, 40, 0], 7, 4, [0.5, 0.5, 0.5])
check(debris.live > cubes0, `concrete dust still throws cubes (${debris.live - cubes0})`)
// Water that is not quenched fire (a bullet chipping a pond, a blasted water prop: kind(WATER, BLUE) and the like) still splashes.
const splash0 = debris.live, told0 = told
debris.dust([0, 40, 0], 5 | (3 << 8), 4, [0.3, 0.5, 0.8])
check(debris.live > splash0 && told === told0, `other water still splashes as drops, not steam (${debris.live - splash0} drops, ${told - told0} told as steam)`)
// The page joins the two where it makes them (main/tier2.ts); without that line steam would be dropped.
check(/debris\.steam\s*=.*smoke\.steam/.test(readFileSync(`${here}../games/voxels-world/places/sf/main/tier2.ts`, 'utf8')), 'main/tier2.ts hands the debris\'s steam to the smoke')

// ── 2. Skid marks over steps ──
const { tracks } = await import(`${here}page/tracks.ts`)
const RISE = 5 // a road climbing a cell every 5 cells (20 %), as in effects-compositing's stair
const stair = (x) => Math.floor(x / RISE)
const view = { eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.7 }
/** Lays a mark up the stair every `every` cells at an angle, and measures its centre line against the treads. */
const skid = async (every, ground = stair) => {
  const t = await tracks(device, 'rgba16float')
  for (let s = 0; s <= 90; s += every) { const x = s * 0.94, z = s * 0.34; t.mark(0, [x, ground(x), z], 1) }
  writes.length = 0
  t.prepare({ size: [1280, 720] }, view, (x) => ground(x))
  const data = writes.map((w) => w.data).find((d) => d.length >= 54 && d.length % 54 === 0)
  const F = 9, quads = data ? data.length / 54 : 0
  let samples = 0, off = 0, worst = 0, gaps = 0, prevEnd = null
  for (let q = 0; q < quads; q++) {
    const v = (i) => [data[q * 54 + i * F], data[q * 54 + i * F + 1], data[q * 54 + i * F + 2]]
    const p0 = v(0), p1 = v(1), p2 = v(2), p3 = v(5)
    const a = p0.map((c, i) => (c + p1[i]) / 2), b = p2.map((c, i) => (c + p3[i]) / 2)
    if (prevEnd && Math.hypot(a[0] - prevEnd[0], a[2] - prevEnd[2]) > 0.01) gaps++
    prevEnd = b
    for (let k = 1; k < 20; k++) {
      const f = k / 20, x = a[0] + (b[0] - a[0]) * f, y = a[1] + (b[1] - a[1]) * f
      // Within a twentieth of a cell of a riser the tread is either side's; leave those out.
      if (Math.abs(x / RISE - Math.round(x / RISE)) * RISE < 0.05) continue
      const err = Math.abs(y - (ground(x) + 0.35))
      samples++
      worst = Math.max(worst, err)
      if (err > 0.25) off++
    }
  }
  console.log(`  skid every ${every} cells: ${quads} quads, ${samples} centre-line samples, ${off} more than 0.25 cells off their tread, worst ${worst.toFixed(2)} cells, ${gaps} gaps`)
  return { quads, samples, off, worst, gaps }
}
// A mark every 3.3 cells (about 20 m/s at 60 frames a second): each segment crosses at most one riser.
const one = await skid(3.3)
check(one.quads > 0, 'the skid mark is drawn')
check(one.samples > 0 && one.off / one.samples < 0.01, `a skid mark up one-cell steps lies on each tread (${one.off} of ${one.samples} samples more than 0.25 cells off, worst ${one.worst.toFixed(2)})`)
check(one.gaps === 0, `and is unbroken along the road (${one.gaps} gaps)`)
// A mark every 12 cells (a fast car at 30 frames a second): each segment crosses two or three risers.
const many = await skid(12)
check(many.samples > 0 && many.off / many.samples < 0.01, `a mark crossing several risers lies on every tread between (${many.off} of ${many.samples} samples more than 0.25 cells off, worst ${many.worst.toFixed(2)})`)
check(many.gaps === 0, `and is unbroken (${many.gaps} gaps)`)

for (const slope of [-0.2, 0.2]) {
  const grade = await skid(12, x => 5.1 + x * slope)
  check(grade.quads === 7, 'each straight grade segment needs just one quad')
  check(grade.samples > 0 && grade.gaps === 0 && grade.worst < 0.01, `a continuous ${slope * 100}% grade leaves no flat or buried pieces (worst ${grade.worst.toFixed(3)} cells)`)
}

// A quadratic crest through 21, 24.5, 25 at 0, 10 and 20 cells.
const crest = await skid(20 / 0.94, x => x < 5 ? 21 + 0.4 * x : 25 - 0.02 * Math.max(0, 15 - x) ** 2)
check(crest.samples > 0 && crest.gaps === 0 && crest.worst < 0.15, 'tire rubber follows the crest within 15 mm')

if (failures.length) { console.log(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('effects-steam-skid: ok')
