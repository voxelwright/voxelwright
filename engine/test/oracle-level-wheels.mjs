// The workbench source view's reduced copies (#947) are the body only, so the engine's own wheels must stay drawn
// beside them and stand in the copy's arches. No GPU: the draw decision is read off the pack header and the overlay
// source, and the fit off the pack's vertices against the baked car's registered wheels.
//
//   node test/oracle-level-wheels.mjs     synthetic arch always; the real level packs when a workbench bake is cached
//                                          (`VW_WORKBENCH_DIR`, else <tmpdir>/vw-workbench, with rove.json beside them)

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packIsBodyOnly } from '../page/oracle-glb.ts'
import { decodePack, PACK_VERTEX_FLOATS, packWheels, wheelArchFit } from '../sf/oracle-diff.mjs'

const ok = (name) => console.log(`  ok   ${name}`)
const here = new URL('..', import.meta.url).pathname

/** What a person would point at, in cm: off-centre along, cutting the arch, sunk or floating. */
const LIMITS = Object.freeze({ dx: 3, clearance: 0, bottom: 3 })
const faults = (fit) => [
  ...(!fit.found ? ['no arch opening found'] : []),
  ...(fit.found && Math.abs(fit.dx) > LIMITS.dx ? [`${fit.dx} cm off the opening's centre along`] : []),
  ...(fit.found && fit.clearance < LIMITS.clearance ? [`cuts the arch by ${-fit.clearance} cm`] : []),
  ...(fit.found && Math.abs(fit.bottom) > LIMITS.bottom ? [`bottom ${fit.bottom} cm from the floor`] : []),
]

// ── The draw decision ──
{
  assert.equal(packIsBodyOnly({ level: '60k', wheelTriangles: 0 }), true)
  assert.equal(packIsBodyOnly({ wheelTriangles: 560 }), false)
  assert.equal(packIsBodyOnly({}), false, 'a pack that does not say keeps the source view hiding the wheels')
  // The overlay pass hides the engine's wheels only for a pack with wheels of its own, in the main and reflected draws.
  const src = readFileSync(join(here, '../games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8')
  const hide = /const hideWheels = showSource && !sourceDisplay\?\.bodyOnly/.test(src)
  assert.ok(hide, 'frame-overlays.ts: the source view must hide the wheels only when the pack is not body only')
  assert.match(src, /const rw = !hideWheels && /, 'the podium reflection draws the wheels beside a body-only copy')
  assert.match(src, /const drawWheels = Boolean\(!hideWheels && /, 'the main pass draws the wheels beside a body-only copy')
  assert.doesNotMatch(src, /(rw|drawWheels) = (Boolean\()?!showSource/, 'no wheel draw is gated on the source view alone')
  ok('a body-only pack keeps the engine wheels drawn (main and reflection); the full source still hides them')
}

// ── Synthetic arch ──
// A side slab of body (fine cells) with a half-round opening of radius 17 around a hub at (40, 15), and a wheel of 15.
{
  const verts = []
  const put = (x, y, z) => verts.push(x, y, z, 0, 1, 0, 0, 0, 0)
  for (let x = 0; x <= 80; x += 0.5) for (let y = 0; y <= 40; y += 0.5) {
    if (Math.hypot(x - 40, y - 15) < 17 || y < 15) continue
    put(x, y, 2); put(x, y, 6)
  }
  const vertex = new Float32Array(verts)
  assert.equal(vertex.length % PACK_VERTEX_FLOATS, 0)
  const wheel = (dx, dy, radius = 15) => [{ centre: [40 + dx, 15 + dy, 4], radius, width: 6 }]
  const [good] = wheelArchFit(vertex, wheel(0, 0))
  assert.deepEqual(faults(good), [], JSON.stringify(good))
  assert.ok(Math.abs(good.archRadius - 17 * 2.5) < 2 && Math.abs(good.clearance - 5) < 2, JSON.stringify(good))
  const [ahead] = wheelArchFit(vertex, wheel(4, 0))
  assert.ok(Math.abs(ahead.dx - 10) < 1.5, `a wheel 10 cm ahead reads ${ahead.dx} cm`)
  assert.ok(faults(ahead).length > 0, 'a wheel 10 cm ahead fails')
  assert.ok(faults(wheelArchFit(vertex, wheel(0, 0, 18))[0]).some((f) => f.startsWith('cuts')), 'an oversized tyre cuts the arch')
  assert.ok(faults(wheelArchFit(vertex, wheel(0, 3))[0]).some((f) => f.startsWith('bottom')), 'a raised wheel floats')
  ok(`synthetic arch: centred wheel passes (clearance ${good.clearance} cm); 10 cm ahead, oversized and floating fail`)
}

// ── The real level packs (local bake only) ──
{
  const dir = process.env.VW_WORKBENCH_DIR || join(tmpdir(), 'vw-workbench')
  const carPath = join(dir, 'rove.json')
  const packs = existsSync(dir) ? readdirSync(dir).filter((f) => /^oracle-level-\w+-[0-9a-f]+-[0-9a-f]+\.bin$/.test(f)) : []
  if (!existsSync(carPath) || packs.length === 0) {
    console.log(`  skip real level packs (no rove.json and oracle-level-*.bin in ${dir}: run the workbench bake and ?source=60k first)`)
  } else {
    const car = JSON.parse(readFileSync(carPath, 'utf8'))
    const wheels = packWheels(car)
    const names = ['front left', 'front right', 'rear left', 'rear right']
    for (const file of packs.sort()) {
      const pack = decodePack(readFileSync(join(dir, file)).buffer)
      // Only the copies of this car: a pack's frame is the baked car's size in fine cells.
      if (!packIsBodyOnly(pack.header) || String(pack.header.size) !== String(car.size.map((c) => c * 4))) continue
      const fits = wheelArchFit(pack.vertex, wheels)
      const bad = fits.flatMap((fit, i) => faults(fit).map((f) => `${names[i] ?? i}: ${f}`))
      assert.deepEqual(bad, [], `${file}: ${JSON.stringify(fits)}`)
      ok(`${pack.header.level}: ${fits.map((f, i) => `${names[i]} dx ${f.dx} dy ${f.dy} gap ${f.clearance} floor ${f.bottom}`).join('; ')} (cm)`)
    }
  }
}
