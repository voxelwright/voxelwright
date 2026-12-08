// Wheel stance against the real car (#952): wheelbase and tracks within 2% of the published figures, the gap over
// each tyre within a third of a square-on photograph's. Synthetic cases always; the three cars of the new route when
// their split sources are on this machine (~/.village/engine/asset-bench), as engine/sf/wheel-stance.mjs measures them.
//
//   node test/wheel-stance.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tyreDims } from '../page/wheel-spec.ts'
import { heroVehicle } from '../sf/hero-vehicles.mjs'
import { compareStance, measureStance, STANCE_EXCEPTIONS, STANCE_LIMITS } from '../sf/wheel-stance.mjs'

const ok = (name) => console.log(`  ok   ${name}`)
const keyOf = (fault) => fault.startsWith('front arch') ? 'topGapFront' : fault.startsWith('rear arch') ? 'topGapRear' : fault.split(' ')[0]

// ── Synthetic: a car that matches, then the same car with its wheels moved 10 cm and a tyre a size up ──
{
  const dims = { length: 4595, width: 1855, wheelbase: 2690, trackFront: 1600, trackRear: 1619 }
  const R = tyreDims('225/60R18').outerRadius, up = tyreDims('225/65R18').outerRadius
  const photo = { frontOverRadius: 0.08, rearOverRadius: 0.08 }
  const car = (over = {}, r = R) => ({
    length: 4595, width: 1855, wheelbase: 2690, trackFront: 1600, trackRear: 1619,
    topGapFront: +(0.08 * R - (r - R)).toFixed(1), topGapRear: +(0.08 * R).toFixed(1),
    topGapFrontOverRadius: (0.08 * R - (r - R)) / R, topGapRearOverRadius: 0.08,
    wheels: { a: { axle: 'front', tyreRadiusMm: R }, b: { axle: 'rear', tyreRadiusMm: R } },
    ...over,
  })
  assert.deepEqual(compareStance(car(), dims, photo).faults, [])
  const moved = compareStance(car({ wheelbase: 2790 }), dims, photo)
  assert.equal(moved.faults.length, 1, JSON.stringify(moved.faults))
  assert.match(moved.faults[0], /^wheelbase 2790 mm against the real 2690 mm \(\+100 mm, 3\.7%/)
  const narrow = compareStance(car({ trackFront: 1500 }), dims, photo)
  assert.match(narrow.faults[0] ?? '', /^trackFront/)
  // One size up on the same rim, 225/65R18, stands 11 mm taller than 225/60R18: a 29 mm gap (8% of the radius) shrinks to 18.
  const bigger = compareStance(car({}, up), dims, photo)
  assert.equal(bigger.faults.length, 1, JSON.stringify(bigger.faults))
  assert.match(bigger.faults[0], /^front arch gap over the tyre/)
  // Inside the limits: 4 cm on the wheelbase, a tyre 8 mm taller.
  assert.deepEqual(compareStance(car({ wheelbase: 2650 }, R + 8), dims, photo).faults, [])
  // No photograph: the gap is reported, never gated.
  assert.deepEqual(compareStance(car({}, up), dims, null).faults, [])
  ok(`synthetic: wheels moved 10 cm (${moved.faults[0]}) and a tyre a size up (${bigger.faults[0]}) fail; 4 cm and 8 mm pass (limits ${STANCE_LIMITS.wheelbase * 100}%, ${STANCE_LIMITS.track * 100}%, a third)`)
}

// ── The three cars of the new route (local sources only) ──
for (const id of ['rove', 'steiner', 'pious']) {
  const hero = heroVehicle(id)
  assert.ok(hero?.wheels?.dims, `${id}: the entry needs the real car's published dimensions (wheels.dims)`)
  assert.match(hero.wheels.dims.source, /^https:\/\//, `${id}: wheels.dims needs a source link`)
  if (!existsSync(hero.glb)) { console.log(`  skip ${id} (no split source at ${hero.glb})`); continue }
  const model = await measureStance(readFileSync(hero.glb), hero.pose, hero.wheels)
  const { faults } = compareStance(model, hero.wheels.dims, hero.wheels.archPhoto)
  const listed = STANCE_EXCEPTIONS[id] ?? []
  const unlisted = faults.filter((f) => !listed.includes(keyOf(f)))
  assert.deepEqual(unlisted, [], `${id}: a person would see these (not a listed exception of #952)`)
  const fixed = listed.filter((k) => !faults.some((f) => keyOf(f) === k))
  assert.deepEqual(fixed, [], `${id}: these listed exceptions now pass: take them off STANCE_EXCEPTIONS`)
  ok(`${id}: wheelbase ${model.wheelbase} (real ${hero.wheels.dims.wheelbase}), tracks ${model.trackFront}/${model.trackRear} (real ${hero.wheels.dims.trackFront}/${hero.wheels.dims.trackRear}) mm; ${faults.length ? `listed exceptions (#952): ${faults.join('; ')}` : 'within limits'}`)
}

// ── The stretch rule against the bake's own output ──
// engine/sf/wheel-fit.mjs `bakeStretch` restates a rule of core/src/bake.rs `pose_and_fit`. Where a workbench bake of
// the rove is cached (`VW_WORKBENCH_DIR`, else <tmpdir>/vw-workbench), its tracks as the bake wrote them (`heroWheels`,
// 10 cm units across the car) must agree with what this tool measures, or the copy has drifted from the bake.
{
  const carPath = join(process.env.VW_WORKBENCH_DIR || join(tmpdir(), 'vw-workbench'), 'rove.json')
  const hero = heroVehicle('rove')
  if (!existsSync(carPath) || !existsSync(hero.glb)) console.log(`  skip the bake parity (no ${carPath} or no split source)`)
  else {
    const baked = JSON.parse(readFileSync(carPath, 'utf8')).heroWheels
    assert.equal(baked?.length, 4, 'the cached bake holds four hero wheels')
    const lat = baked.map((w) => w.centerLat * 100).sort((a, b) => a - b)
    const bakedTrack = (lat[2] + lat[3]) / 2 - (lat[0] + lat[1]) / 2
    const model = await measureStance(readFileSync(hero.glb), hero.pose, hero.wheels)
    for (const key of ['trackFront', 'trackRear']) {
      assert.ok(Math.abs(model[key] - bakedTrack) <= 5, `rove ${key} ${model[key]} mm against the bake's ${bakedTrack.toFixed(1)} mm: bakeStretch no longer matches the bake`)
    }
    ok(`the bake's own track (${bakedTrack.toFixed(1)} mm) agrees with the measured ${model.trackFront}/${model.trackRear} mm within 5 mm`)
  }
}
