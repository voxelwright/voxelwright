// Wheels and tyres (#584, page/wheel-spec.ts): the size math, that the drawn wheel stands each car's tyre as its spec
// says (the m13 defect: every car drew a .338 sidewall from one `size: 0.72`, the patrol 41% taller than its
// reference's .24), that the foot's reach rests the hub a tyre's radius up, the fitment proposals and the swap rules.
//
//   node test/wheel-spec.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildWheelMesh, axleLook } from '../page/wheels.ts'
import {
  axleCells, axleOf, footStart, formatTyreSize, parseTyreSize, fitKeepingRim, proposeTyres, RIM_DESIGNS, RIM_FINISHES, rimShare, sizeProfile,
  specFaults, SUSPENSION_SAG, swapWheel, TYRE_KINDS, tyreDims, wheelLook,
} from '../page/wheel-spec.ts'
import { HERO_VEHICLES } from '../sf/hero-vehicles.mjs'
import { fitment } from '../sf/wheel-fit.mjs'

const VERT = 15, TREAD = 1, SIDEWALL = 2, MACHINED = 3
let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`) }

/** What sf/gates/tyres.mjs reads off a drawn wheel: (tread crown radius - rim lip radius) / rim lip radius. */
function drawnSidewall(mesh) {
  let outer = 0, lip = 0
  for (let o = 0; o < mesh.length; o += VERT) {
    const r = Math.hypot(mesh[o], mesh[o + 1]), kind = mesh[o + 13]
    if (kind === TREAD) outer = Math.max(outer, r)
    else if (kind === MACHINED) lip = Math.max(lip, r)
  }
  return (outer - lip) / lip
}

test('tyre sizes parse, print and measure', () => {
  assert.deepEqual(parseTyreSize('245/40R19'), { width: 245, aspect: 40, rim: 19 })
  assert.deepEqual(parseTyreSize('P245/40ZR19'), { width: 245, aspect: 40, rim: 19 })
  assert.equal(formatTyreSize(parseTyreSize('285/30 ZR 20')), '285/30R20')
  for (const bad of ['245/40', '24/40R19', 'R19', '245-40R19']) assert.throws(() => parseTyreSize(bad), /not a tyre size/)
  const d = tyreDims('245/40R19')
  assert.equal(d.sidewall, 98)
  assert.equal(+d.rimRadius.toFixed(1), 241.3)
  assert.equal(+d.outerRadius.toFixed(1), 339.3)
  // A 205/55R16 is 632 mm across (every tyre calculator).
  assert.equal(Math.round(tyreDims('205/55R16').outerRadius * 2), 632)
})

test('the two measured references read as their real tyres', () => {
  // sf/gates/tyres.mjs: the patrol's reference .24, the Richter's .333; FLANGE_MM is set from these.
  assert.ok(Math.abs(tyreDims('285/30R20').sidewallRatio - 0.24) < 0.01)
  assert.ok(Math.abs(tyreDims('245/45R20').sidewallRatio - 0.333) < 0.01)
})

test('every hero draws its own tyre (m13: one .72 rim drew .338 on every car)', () => {
  for (const h of Object.values(HERO_VEHICLES)) {
    assert.deepEqual(specFaults(h.wheels), [], h.id)
    const look = wheelLook(h.wheels)
    for (const [axle, l] of [['front', look], ['rear', look.rear ?? look]]) {
      const want = tyreDims((axle === 'rear' ? h.wheels.rear ?? h.wheels.front : h.wheels.front).tyre).sidewallRatio
      const got = drawnSidewall(buildWheelMesh(l))
      assert.ok(Math.abs(got - want) < 0.005, `${h.id} ${axle}: drawn sidewall ${got.toFixed(3)}, its tyre ${want.toFixed(3)}`)
    }
  }
  // The gate's limits for the two measured cars (sf/gates/tyres.mjs `limitsFor`: the reference within 15%).
  const patrol = drawnSidewall(buildWheelMesh(wheelLook(HERO_VEHICLES.patrol.wheels)))
  // The patrol's reference is the real Camaro SS 1LE's 285/30R20 (.244), the generated Camaro's .24 (the photos' Mustang GT wore 255/40R19, .319: the wrong car).
  const patrolRef = tyreDims(HERO_VEHICLES.patrol.wheels.oem.front).sidewallRatio
  assert.ok(patrol >= patrolRef / 1.15 && patrol <= patrolRef * 1.15, `patrol ${patrol}`)
  const suv = drawnSidewall(buildWheelMesh(wheelLook(HERO_VEHICLES.suv.wheels)))
  assert.ok(suv >= 0.333 / 1.15 && suv <= 0.333 * 1.15, `suv ${suv}`)
  // The old look fails it: .72 of the wheel draws .338, 41% over the .24 the first reference (a generated coupe) read.
  assert.ok(drawnSidewall(buildWheelMesh({ size: 0.72 })) > 0.24 * 1.15)
})

test('a staggered car draws its rear tyres on the feet that do not steer', () => {
  const look = wheelLook(HERO_VEHICLES.patrol.wheels)
  assert.ok(look.rear, 'the patrol is staggered')
  assert.equal(axleLook(look, { steers: true }), look)
  assert.equal(axleLook(look, { steers: false }).size, rimShare('305/30R20'))
  assert.equal(axleLook(look, { steers: false }), axleLook(look, { steers: false }), 'one rear look object, so one mesh')
  assert.equal(wheelLook(HERO_VEHICLES.pious.wheels).rear, undefined, 'square cars carry no rear look')
})

test('the wheel profile, the foot reach and the spec agree', () => {
  const spec = HERO_VEHICLES.patrol.wheels
  const feet = sizeProfile([2.03, 17.98, 2.03, 17.98].map((centerLat) => ({ radius: 3.37, width: 2.83, centerLat })), spec)
  assert.deepEqual(feet.map((f) => f.radius), [3.395, 3.395, 3.455, 3.455])
  assert.deepEqual(feet.map((f) => f.width), [2.85, 2.85, 3.05, 3.05])
  // Each wheel's outer face stays flush where the split had it (2.03 - 1.415 = 0.615 cells in from the left edge).
  assert.deepEqual(feet.map((f, i) => +(f.centerLat + (i % 2 ? 1 : -1) * f.width / 2).toFixed(3)), [0.615, 19.395, 0.615, 19.395])
  // A narrower tyre (the steiner's 255 mm front in a 343 mm split wheel) gives up its inner side, not its outer.
  const narrow = sizeProfile([{ radius: 3.34, width: 3.43, centerLat: 2.49 }, { radius: 3.34, width: 3.43, centerLat: 18.02 }], { ...HERO_VEHICLES.steiner.wheels, rear: undefined })
  assert.equal(+(narrow[0].centerLat - narrow[0].width / 2).toFixed(3), +(2.49 - 3.43 / 2).toFixed(3))
  assert.equal(+(narrow[1].centerLat + narrow[1].width / 2).toFixed(3), +(18.02 + 3.43 / 2).toFixed(3))
  // Standing still a foot settles (1 - SAG) of its reach under its start: the hub, at 3.38, rests the tyre's radius
  // over the road. (Every hero's feet used to start at the hub with reach 5.5: its hub rested 3.30 over the road
  // whatever its wheel, the polygon's 0.61 cells under its drawn radius.)
  for (const axle of ['front', 'rear']) {
    const start = footStart(spec, axle, 3.38, 5.5)
    assert.ok(Math.abs(3.38 - (start - 5.5 * (1 - SUSPENSION_SAG)) - axleCells(spec, axle).radius) < 0.002, axle)
  }
  // One SAG: the core's.
  const core = readFileSync(new URL('../core/src/bodies/living/mod.rs', import.meta.url), 'utf8')
  assert.equal(Number(/const SAG: f32 = ([\d.]+);/.exec(core)[1]), SUSPENSION_SAG)
})

test('the tyre kind shapes the tread, shoulder and lettering; the rim design the spokes', () => {
  const kindsOf = (mesh, kind) => { const out = []; for (let o = 0; o < mesh.length; o += VERT) if (mesh[o + 13] === kind) out.push(mesh[o + 14]); return out }
  const at = buildWheelMesh({ size: 0.6, tread: 'block', lettering: false, shoulder: 0.85 })
  assert.ok(kindsOf(at, TREAD).every((a) => a === 1), 'blocks on the crown')
  assert.ok(kindsOf(at, SIDEWALL).every((a) => a >= 1.5), 'no lettering band')
  assert.ok(kindsOf(buildWheelMesh({ tread: 'slick' }), TREAD).every((a) => a === 2))
  assert.ok(kindsOf(buildWheelMesh({}), SIDEWALL).some((a) => a > 0.4 && a < 0.7), 'road tyres keep their lettering')
  // A steel wheel under a hubcap has no spokes and no lug nuts showing; a mesh rim has twice the arms of its spokes.
  const n = (look) => buildWheelMesh(look).length / VERT
  // (Lug nuts are hexagons: 6 sides of 2 triangles and a 6-triangle cap, 54 vertices each.)
  const nuts = 5 * 54
  assert.equal(n({ shape: 'steelie' }) - n({ spokes: 0 }), 5 * 48 * 6 - nuts, 'a hubcap disc over the wheel, its lug nuts under it')
  assert.ok(n({ spokes: 10, paired: true, shape: 'mesh' }) > n({ spokes: 5, paired: true }))
  for (const id of Object.keys(RIM_DESIGNS)) assert.ok(n(wheelLook({ front: { tyre: '225/45R18', kind: 'performance', rim: id, finish: 'graphite', offset: 40 }, caliper: [1, 0, 0], cap: [0, 0, 0] })) > 1000, id)
  assert.ok(Object.keys(TYRE_KINDS).length >= 4 && Object.keys(RIM_FINISHES).length >= 5)
})

test('fitment proposes standard sizes for a measured wheel', () => {
  // The patrol's split (wheel-fit.mjs patrol): radius 333 mm, width 279 mm, arch 377.5 mm; its reference .24.
  const p = proposeTyres({ radiusMm: 333, widthMm: 279, archRadiusMm: 377.5, sidewall: 0.24 })
  assert.equal(p.length, 3)
  for (const s of p) {
    assert.ok(Math.abs(s.radiusErr) <= 0.04, s.size)
    assert.ok(Math.abs(s.sidewallRatio - 0.24) < 0.03, s.size)
    assert.ok(s.outerRadiusMm <= 377.5 - 8, s.size)
  }
  assert.ok(p[0].score <= p[1].score)
  // A tyre the arch cannot take is never proposed.
  assert.ok(proposeTyres({ radiusMm: 333, widthMm: 279, archRadiusMm: 335 }).every((s) => s.outerRadiusMm <= 327))
})

test('swaps keep the diameter and the arch, or say why not', () => {
  const stock = HERO_VEHICLES.patrol.wheels
  const ok = swapWheel(stock, stock, 'both', { rim: 'mesh-10', finish: 'bright-silver' })
  assert.ok(ok.ok)
  assert.equal(ok.spec.front.rim, 'mesh-10')
  assert.equal(ok.spec.rear.rim, 'mesh-10')
  assert.equal(stock.front.rim, 'split-5', 'the stock spec is untouched')
  // Down a rim size, same diameter (-0.6%), narrower: fits.
  const minus = swapWheel(stock, stock, 'front', { tyre: '275/35R19' })
  assert.ok(minus.ok, minus.reason)
  assert.equal(minus.spec.rear.tyre, '305/30R20')
  // Chained from the swapped car, still judged against stock.
  assert.ok(swapWheel(minus.spec, stock, 'front', { kind: 'all-season' }).ok)
  const refuse = (change, axle, re) => {
    const r = swapWheel(stock, stock, axle, change)
    assert.equal(r.ok, false, JSON.stringify(change))
    assert.match(r.reason, re)
  }
  refuse({ tyre: '305/40R19' }, 'front', /\d\.\d% taller than the stock 285\/30R20 on the front \(at most 3%\)/)
  refuse({ tyre: '255/30R19' }, 'front', /shorter/)
  refuse({ tyre: '335/25R20' }, 'front', /stand 25 mm out of their arches \(at most 10\)/)
  refuse({ offset: 0 }, 'rear', /out of their arches/)
  refuse({ offset: 70 }, 'rear', /further in, into the suspension/)
  refuse({ rim: 'wire-spoke' }, 'both', /no rim design "wire-spoke"/)
  refuse({ kind: 'snow' }, 'front', /no tyre kind "snow"/)
  refuse({ tyre: '285/30R13' }, 'front', /not a size anyone makes/)
  refuse({ tyre: 'big ones' }, 'front', /not a tyre size/)
})

// The fit keeps the real car's rim diameter (#584): the sidewall takes up the difference, never a smaller rim. Each
// case below fails on the old picker, which took the nearest standard size on any rim (`proposeTyres` alone, `oldPick`).
const rimOf = (size) => parseTyreSize(size).rim
const oldPick = (m, real) => { const d = tyreDims(real); return proposeTyres({ ...m, widthMm: d.width, sidewall: d.sidewallRatio }, 1)[0].size }

// The real size is worn whenever it clears the arch by 8 mm, whatever the split's wheel radius (the generated wheels
// run 4-11% small, which is the generator's error). Each case fails on the 4% rule, which picked a lower sidewall.
const realWorn = (id, measured, oem) => {
  const fit = fitment(measured, { oem })
  for (const axle of ['front', 'rear']) {
    const real = formatTyreSize(parseTyreSize(oem[axle] ?? oem.front))
    assert.equal(fit[axle].pick.tyre, real, `${id} ${axle} wears the real size`)
    assert.equal(fit[axle].pick.branch, 'real', `${id} ${axle} says it took the real size`)
    assert.match(fit[axle].pick.why, /clears the arch by/, `${id} ${axle} says why`)
    assert.equal(HERO_VEHICLES[id].wheels[axle === 'rear' && !HERO_VEHICLES[id].wheels.rear ? 'front' : axle].tyre, real, `${id} ${axle}: the registry holds it`)
  }
  return fit
}

test('the patrol wears its real Camaro SS 1LE 285/30R20 and 305/30R20', () => {
  // wheel-fit.mjs patrol: split wheel 333 mm radius, arches 377.5 front, 379.7 rear; the rear is 3.8% over the split's wheel.
  const measured = { front: { radiusMm: 333, widthMm: 279.4, archRadiusMm: 377.5 }, rear: { radiusMm: 333, widthMm: 279.4, archRadiusMm: 379.7 } }
  const fit = realWorn('patrol', measured, { front: '285/30R20', rear: '305/30R20' })
  assert.equal(fit.front.oem.archClearanceMm, 38)
  assert.equal(fit.rear.oem.archClearanceMm, 34.2)
  assert.equal(rimOf(fit.rear.pick.tyre), 20)
})

test('the Furia wears its real 245/40R17 and 335/35R17', () => {
  const measured = { front: { radiusMm: 296.6, widthMm: 278.6, archRadiusMm: 325.3 }, rear: { radiusMm: 304.2, widthMm: 278.6, archRadiusMm: 354.9 } }
  const fit = realWorn('furia', measured, { front: '245/40R17', rear: '335/35R17' })
  assert.equal(fit.front.oem.archClearanceMm, 11.4, 'the front clears its arch by 11.4 mm')
  assert.equal(fit.rear.oem.archClearanceMm, 21.8)
  assert.ok(fit.front.oem.radiusVsSplit > 4 && fit.rear.oem.radiusVsSplit > 4, 'both are over the 4% the old rule allowed')
})

test('the Steiner wears its real 315/30R21 rear, 10.1 mm under the arch', () => {
  const measured = { front: { radiusMm: 332.5, widthMm: 338.8, archRadiusMm: 371.8 }, rear: { radiusMm: 334.6, widthMm: 338.8, archRadiusMm: 371.3 } }
  const fit = realWorn('steiner', measured, { front: '255/35R20', rear: '315/30R21' })
  assert.equal(fit.rear.oem.archClearanceMm, 10.1)
})

test('the Pious wears its real 195/50R19 on both axles', () => {
  const measured = { front: { radiusMm: 317.1, widthMm: 205.8, archRadiusMm: 352.4 }, rear: { radiusMm: 317.1, widthMm: 205.8, archRadiusMm: 359.6 } }
  const fit = realWorn('pious', measured, { front: '195/50R19', rear: '195/50R19' })
  assert.ok(fit.front.pick.why.includes('13.6') && fit.rear.pick.why.includes('20.8'))
})

test('every registry car wears its real size, or says in its spec why not', () => {
  // The hub of each car now rests its real tyre's radius up (axleCells): the registry's pick is the real size on every axle.
  for (const [id, e] of Object.entries(HERO_VEHICLES)) {
    for (const axle of ['front', 'rear']) {
      const a = axleOf(e.wheels, axle), real = e.wheels.oem?.[axle] ?? e.wheels.oem?.front
      if (real) assert.equal(a.tyre, formatTyreSize(parseTyreSize(real)), `${id} ${axle}`)
    }
  }
})

test('a real size the arch cannot take keeps the real rim and lowers the sidewall', () => {
  // Wheel 330 mm radius under an arch 350 mm tall (a tyre may stand at most 342 mm): the real 275/40R19 (351 mm) does not clear it.
  const m = { radiusMm: 330, widthMm: 270, archRadiusMm: 350 }
  const fit = fitment({ front: m, rear: m }, { oem: { front: '275/40R19' } })
  for (const axle of ['front', 'rear']) {
    assert.equal(fit[axle].pick.branch, 'keep-rim', axle)
    assert.equal(rimOf(fit[axle].pick.tyre), 19, axle)
    assert.notEqual(fit[axle].pick.tyre, '275/40R19', axle)
    assert.ok(tyreDims(fit[axle].pick.tyre).outerRadius <= 342, `${axle} clears the arch`)
    assert.match(fit[axle].pick.why, /clears the arch by only 0?\.?\d*.* mm \(needs 8\)|only -?[\d.]+ mm/, axle)
  }
  // One axle with room wears the real size while the other falls back.
  const mixed = fitment({ front: { ...m, archRadiusMm: 380 }, rear: m }, { oem: { front: '275/40R19' } })
  assert.equal(mixed.front.pick.branch, 'real')
  assert.equal(mixed.rear.pick.branch, 'keep-rim')
})

test('a wheel whose arch cannot take the real rim drops one inch and says why', () => {
  // A wheel of 300 mm radius under an arch 315 mm tall (so a tyre may stand at most 307 mm): the lowest 20 in tyre within
  // 20 mm of 245 wide (225/25R20) is 254 + 56 = 310 mm, which the arch cannot take; a 19 in one (245/25R19, 302.5 mm) fits.
  const m = { radiusMm: 300, widthMm: 250, archRadiusMm: 315 }
  assert.equal(fitKeepingRim(m, '245/40R20').droppedRim, true)
  const dropped = fitKeepingRim(m, '245/40R20')
  assert.equal(dropped.rim, 19)
  assert.equal(rimOf(dropped.size), 19)
  assert.match(dropped.why, /no size on the real 20 in rim .* one inch down/)
  // Through the fitment: both axles say so, and the pick is flagged.
  const fit = fitment({ front: m, rear: m }, { oem: { front: '245/40R20' } })
  assert.equal(fit.front.pick.droppedRim, true)
  assert.equal(fit.front.pick.branch, 'drop-rim')
  assert.match(fit.front.pick.why, /one inch down/)
  assert.equal(rimOf(fit.rear.pick.tyre), rimOf(fit.front.pick.tyre), 'the axles stay the same size')
  // Where the real rim does fit, nothing drops; where nothing fits at all, there is no answer.
  assert.equal(fitKeepingRim({ radiusMm: 333, widthMm: 270, archRadiusMm: 380 }, '275/40R19').droppedRim, false)
  assert.equal(fitKeepingRim({ radiusMm: 100, widthMm: 270 }, '275/40R19'), null)
})

console.log(`wheel-spec: ${passed} passed`)
