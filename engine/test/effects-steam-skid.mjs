// Two #414 effects and the #2095 boost flame, checked in Node against the page's own modules on a stand-in GPU device (no drawing):
//   1. Steam from quenched fire is told by the core as dust of kind WATER (bodies.rs `step_dynamic_fire`). It must
//      go to a rising steam puff, not fall as white cubes from the debris.
//   2. A skid mark up a road that climbs in one-cell steps lies on each tread, split where the riser is, so that seen
//      low it neither floats a cell over the lower tread nor dips under the higher one.
//   3. A boosting car's flame, seen down the pipe, is a round disc and not two foreshortened fins (daggers), and the
//      smoke's own jet is left out while the Mach-diamond pass draws the plume (#2095).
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
    if (k === 'writeBuffer') return (buf, off, data, dOff = 0, size) => data.subarray && writes.push({ buf, data: Float32Array.from(data.subarray(dOff, size === undefined ? undefined : dOff + size)) })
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

// ── 3. Boost flame (#2095) ──
const vfxMod = await import(`${here}page/driving-vfx.ts`)
const vfx = await vfxMod.createDrivingVfx(device, 'rgba16float')
const chase = { eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.7 }
const target = { size: [1280, 720], depth: stub('depth') }
/** The plume's quads (13 floats a vertex, six vertices) for one boost pipe at `pos` blowing along `dir`. */
const plume = (pos, dir) => {
  writes.length = 0
  vfx.prepare({ view: chase, target, dt: 0.016, worldRate: 1, time: 1, day: 0, rain: 0, fog: 0, speedKmh: 100,
    exhausts: [{ pos, dir, boost: true, strength: 1 }] })
  const data = writes.map((w) => w.data).find((d) => d.length > 0 && d.length % 78 === 0) ?? new Float32Array(0)
  return Array.from({ length: data.length / 78 }, (_, q) => {
    const at = (i) => Array.from(data.subarray(q * 78 + i * 13, q * 78 + i * 13 + 3))
    const sub = (a, b) => a.map((c, i) => c - b[i])
    const e = sub(at(1), at(0)), f = sub(at(5), at(0))
    const area = Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0])
    return { kind: data[q * 78 + 9], strength: data[q * 78 + 10], area, width: Math.hypot(...e), height: Math.hypot(...f) }
  })
}
const share = (quads, core) => quads.filter((q) => (q.kind >= 3) === core).reduce((sum, q) => sum + q.strength, 0)
const endOn = plume([0, -1, 30], [0, 0, -1]) // the chase camera, straight behind the pipe
const disc = endOn.find((q) => q.kind === 3)
check(!!disc && Math.abs(disc.width - disc.height) < 1e-3 && disc.area > 4, `down the pipe the plume is a square-cut muzzle disc facing the eye (${disc ? disc.width.toFixed(2) + ' x ' + disc.height.toFixed(2) : 'none'})`)
check(share(endOn, false) < 0.01 && share(endOn, true) > 0.95, `and its fins are gone (fins ${share(endOn, false).toFixed(2)}, disc ${share(endOn, true).toFixed(2)})`)
const side = plume([0, -1, 30], [1, 0, 0])
check(side.length > 0 && share(side, true) === 0 && Math.abs(share(side, false) - 1) < 0.01, `from the side it is fins only, at full strength (fins ${share(side, false).toFixed(2)}, disc ${share(side, true).toFixed(2)})`)
check(side.every((q) => q.area > 1), 'and no fin is edge-on to the eye')
const q = vfxMod.computePlumeEndOnBlend
check(q?.(0.72) === 0 && q?.(0.92) === 1 && q?.(-1) === 1 && q?.(0.82) > 0.4 && q?.(0.82) < 0.6, 'the disc fades in from |dot(view, exhaust)| 0.72 to 0.92')
check(vfxMod.PLUME_HDR_PEAK <= 8, `the plume's HDR ceiling is at most 8 (${vfxMod.PLUME_HDR_PEAK})`)

// ── 4. Vapour behind a wing in a hard turn (#2451) ──
{
  // 57 m/s round a circle 40 m wide at a place as far from zero as San Francisco is, the eye behind and as fast.
  const turning = await vfxMod.createDrivingVfx(device, 'rgba16float'), dt = 1 / 60, wide = 400, far = [461_600, 30, 633_900]
  let quads = []
  for (let i = 0; i < 90; i++) {
    const a = i * dt * 570 / wide, on = (b, out) => [far[0] + Math.cos(b) * out, far[1], far[2] + Math.sin(b) * out]
    const ahead = [-Math.sin(a), 0, Math.cos(a)], tip = on(a, wide + 6), eye = on(a - 0.21, wide)
    eye[1] += 23
    writes.length = 0
    turning.prepare({ view: { eye, right: [Math.cos(a), 0, Math.sin(a)], up: [0, 1, 0], forward: ahead, tanHalf: 0.4 }, target, dt, worldRate: 1, time: i * dt, day: 1, rain: 0, fog: 0,
      speedKmh: 205, aeroAnchors: [tip], carForward: ahead, cornerLoad: 1, vapour: { strength: 1, wide: 1.7 } })
    const data = writes.map((w) => w.data).find((d) => d.length > 0 && d.length % 78 === 0) ?? new Float32Array(0)
    quads = Array.from({ length: data.length / 78 }, (_, q) => [0, 1, 2, 5].map((v) => Array.from(data.subarray(q * 78 + v * 13, q * 78 + v * 13 + 3))))
  }
  const apart = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
  const worst = Math.max(...quads.slice(1).map((q, i) => Math.max(apart(quads[i][1], q[0]), apart(quads[i][2], q[3]))))
  check(quads.length >= 15 && worst < 1e-3, `in a hard turn each piece of a trail begins on the edge the last one ended on (${quads.length} pieces, worst ${worst.toFixed(4)} cells apart)`)
}

const jets = await puffs(device, 'rgba16float')
/** How many puffs (12 floats each) one frame packs with these nozzles covered, a boost jet fed at each of `pipes`. */
const packed = (pipes, covered) => {
  jets.clear()
  for (const at of pipes) jets.exhaust(at, [0, 0, -1], false, true)
  jets.coverBoostJets?.(covered)
  writes.length = 0
  jets.prepare(stub('encoder'), { size: [1280, 720], depth: stub('depth') }, chase)
  return (writes.find((w) => w.data.length > 0 && w.data.length % 96 === 0)?.data.length ?? 0) / 12 // the instance buffer: the only typed write
}
const tip = [0, -1, 30], elsewhere = [300, 20, 30]
check(packed([tip], null) === 8, `with no plume pass the smoke draws the jet (${packed([tip], null)} puffs)`)
check(packed([tip], [tip]) === 0, `with the plume pass drawing that nozzle the jet is not drawn twice (${packed([tip], [tip])} puffs)`)
check(packed([tip], [[0, -1, 70]]) === 0, 'nor is last step\'s jet, left 40 cells behind a fast car')
check(packed([tip, elsewhere], [tip]) === 8, `a jet at another nozzle is still drawn (${packed([tip, elsewhere], [tip])} puffs)`)
check(/coverBoostJets\(drivingVfx && drivingVfxShown && dv\?\.boosting \? dv\.exhaustTips : null\)/.test(readFileSync(`${here}../games/voxels-world/places/sf/main/frame-post-fx.ts`, 'utf8')), 'main/frame-post-fx.ts covers the jets exactly when the plume pass draws')

if (failures.length) { console.log(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('effects-steam-skid: ok')
