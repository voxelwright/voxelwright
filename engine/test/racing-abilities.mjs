// Racing abilities: slipstream, nitrous, Zone, Roar and Agro (page/racing/nitro.ts, page/racing/abilities.ts).
// Pure Node, no page: the draft cone's edges, near misses (once a pass, at any frame rate, never on contact), the
// nitrous charges spent and refilled, the Zone's slow-down against its exact curve at 30, 60 and 120 fps, the Roar's
// falloff to exactly nothing at 18 m, and Agro's 5 s window of mass and damping.
//
//   node test/racing-abilities.mjs
import { createNitro, draftCone, DRAFT, emptyRacing, mergeRacing, NEAR_MISS, NITRO, passGap } from '../page/racing/nitro.ts'
import { AGRO, createAbilities, METER, ramImpact, roarImpulses, ROAR, ZONE } from '../page/racing/abilities.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const near = (a, b, tol) => Math.abs(a - b) <= tol
const ms = (kmh) => kmh / 3.6
/** A car at (x, y, z) going `kmh` along +z (or along `dir`). */
const car = (id, x, z, kmh, { y = 0, dir = [0, 0, 1], halfWidth } = {}) => ({
  id, at: [x, y, z], vel: [dir[0] * ms(kmh), 0, dir[2] * ms(kmh)], forward: dir, ...(halfWidth ? { halfWidth } : {}),
})
const FPS = [30, 60, 120]

// ── Draft cone geometry ──────────────────────────────────────────────────────
console.log('draft cone')
{
  const lead = car('lead', 0, 0, 100)
  const at = (x, z, kmh = 110, opts) => draftCone(car('me', x, z, kmh, opts), lead)
  check(at(0, -3.05).inside && at(0, -15).inside && at(0, -27.95).inside, 'right behind at 3.05, 15 and 27.95 m is in the cone')
  check(!at(0, -2.9).inside && !at(0, -28.1).inside, 'at 2.9 m and 28.1 m it is not')
  const halfAt15 = DRAFT.baseHalfWidth + 15 * Math.tan((DRAFT.halfAngleDeg * Math.PI) / 180)
  check(at(halfAt15 - 0.05, -15).inside && !at(halfAt15 + 0.05, -15).inside, `the wedge is ${halfAt15.toFixed(2)} m wide each side at 15 m, and no wider`)
  check(!at(0, 10).inside, 'ahead of the leader is not drafting')
  check(!at(2.5, 0).inside, 'alongside is not drafting')
  check(!at(0, -10, 110, { dir: [0, 0, -1] }).inside, 'an oncoming car behind it is not drafting')
  check(!at(0, -10, 59).inside && at(0, -10, 61).inside, 'below 60 km/h the wake does nothing; above it, it does')
  check(!at(0, -10, 110, { y: 3.5 }).inside, 'a car on a bridge 3.5 m above is not in it')
  const s = [3.5, 10, 20, 27].map((d) => at(0, -d).strength)
  check(s.every((v, i) => i === 0 || v < s[i - 1]) && near(s[0], 1 - 0.5 * (0.5 / 25), 1e-9), `the wake weakens with distance (${s.map((v) => v.toFixed(2)).join(' > ')})`)
  check(!draftCone(car('me', 0, -10, 110), car('parked', 0, 0, 20)).inside, 'a crawling car (20 km/h) makes no wake')
}

console.log('draft charge and burst')
{
  // Right behind (strength 1): fills in 2.5 s and bursts once at full.
  for (const fps of FPS) {
    const n = createNitro(), dt = 1 / fps
    let bursts = [], firstAt = -1
    for (let i = 0; i < Math.round(3 * fps); i++) {
      const o = n.step({ dt, self: car('me', 0, -3, 110), others: [car('lead', 0, 0, 100)] })
      for (const e of o.events) if (e.kind === 'draft-burst') { bursts.push(e.power); if (firstAt < 0) firstAt = (i + 1) * dt }
    }
    check(bursts.length === 1 && bursts[0] === 1 && near(firstAt, 2.5 / (1 - 0.5 * (0 / 25)), dt + 1e-9), `${fps} fps: a full charge bursts once at ${firstAt.toFixed(3)} s`)
  }
  // Leaving the cone part-charged fires a burst of that power; the boost and the view kick follow.
  const n = createNitro()
  for (let i = 0; i < 60; i++) n.step({ dt: 1 / 60, self: car('me', 0, -3, 110), others: [car('lead', 0, 0, 100)] })
  const charged = n.out.draft.charge
  const o = n.step({ dt: 1 / 60, self: car('me', 4, -3, 110), others: [car('lead', 0, 0, 100)] })
  const burst = o.events.find((e) => e.kind === 'draft-burst')
  check(near(charged, DRAFT.fill * 1, 1e-6) && burst && near(burst.power, charged, 1e-9), `pulling out with ${charged.toFixed(2)} charge bursts at that power`)
  // (Outputs are rewritten in place each step: keep what this step said before stepping on.)
  const first = { fov: o.fovDelta, charge: o.draft.charge }
  let fovPeak = o.fovDelta, accelPeak = o.accelBoost
  for (let i = 0; i < 120; i++) {
    const s = n.step({ dt: 1 / 60, self: car('me', 4, -3, 110), others: [] })
    fovPeak = Math.max(fovPeak, s.fovDelta); accelPeak = Math.max(accelPeak, s.accelBoost)
  }
  check(first.charge === 0 && first.fov > 0 && first.fov < 1, `the burst spends the charge and eases in (+${first.fov.toFixed(2)}° on its first step)`)
  check(accelPeak > 0.15 && fovPeak > 2 && n.out.draft.burst === 0 && n.out.accelBoost === 0, `it drives up to +${(accelPeak * 100).toFixed(0)}% and kicks the view to +${fovPeak.toFixed(1)}°, gone after ${DRAFT.burstSeconds} s`)
  // A taste of wake (below releaseMin) just drains away.
  const w = createNitro()
  for (let i = 0; i < 20; i++) w.step({ dt: 1 / 60, self: car('me', 0, -3, 110), others: [car('lead', 0, 0, 100)] })
  let quiet = true
  for (let i = 0; i < 60; i++) quiet &&= !w.step({ dt: 1 / 60, self: car('me', 0, -3, 110), others: [] }).events.some((e) => e.kind === 'draft-burst')
  check(quiet && w.out.draft.charge === 0, 'a third of a second of wake drains without a burst')
}

// ── Near misses ──────────────────────────────────────────────────────────────
console.log('near misses')
{
  // Overtake a car doing 50 km/h at 110 km/h with `gap` metres between the bodies; count events over the pass.
  const pass = (gap, kmh = 110, fps = 60, otherKmh = 50, rise = 0) => {
    const n = createNitro(), dt = 1 / fps
    const lateral = gap + 2 * NEAR_MISS.halfWidth
    let events = [], me = -30, them = 0
    for (let i = 0; i < Math.round(3 * fps); i++) {
      me += ms(kmh) * dt; them += ms(otherKmh) * dt
      const o = n.step({ dt, self: car('me', 0, me, kmh), others: [car(7, lateral, them, otherKmh, { y: rise })] })
      events.push(...o.events.filter((e) => e.kind === 'near-miss'))
    }
    return { events, n }
  }
  for (const fps of FPS) {
    const { events } = pass(1.5, 110, fps)
    check(events.length === 1 && near(events[0].gap, 1.5, 1e-6), `${fps} fps: one near miss for a 1.5 m pass (gap ${events[0]?.gap.toFixed(3)} m)`)
  }
  check(pass(2.45).events.length === 1 && pass(2.55).events.length === 0, 'a 2.45 m gap counts, 2.55 m does not')
  check(pass(1.5, 89).events.length === 0 && pass(1.5, 91).events.length === 1, 'at 89 km/h it does not count, at 91 it does')
  check(pass(0.05).events.length === 0, 'touching (5 cm) is a hit, not a near miss')
  check(pass(1.5, 110, 60, 50, 2.5).events.length === 1 && pass(1.5, 110, 60, 50, 4).events.length === 0, 'a car on a ramp 2.5 m up counts; one on a bridge 4 m up does not')
  const { n } = pass(1.5)
  check(n.out.refill === 0 && n.out.charges === NITRO.charges, 'a near miss at full charges adds nothing past full')
  // Side by side at the same speed: never a pass.
  const side = createNitro()
  let sideCount = 0
  for (let i = 0; i < 300; i++) sideCount += side.step({ dt: 1 / 60, self: car('me', 0, i * ms(110) / 60, 110), others: [car(3, 2.5, i * ms(110) / 60 + 0.01 * Math.sin(i), 110)] }).nearMisses
  check(sideCount === 0, 'running side by side never counts')
  // Weaving past the same car every 0.79 s: once per cooldown, then again after it.
  const weave = (seconds) => {
    const n = createNitro(), lat = 1.5 + 2 * NEAR_MISS.halfWidth
    let count = 0
    for (let i = 1; i <= seconds * 60; i++) {
      const t = i / 60, ph = 4 * t - 1 // alongside at t = 0.25, 1.04, 1.82, 2.61, 3.39 s
      count += n.step({ dt: 1 / 60, self: { id: 'me', at: [0, 0, 40 * t + 2.5 * Math.sin(ph)], vel: [0, 0, 40 + 10 * Math.cos(ph)], forward: [0, 0, 1] }, others: [{ id: 9, at: [lat, 0, 40 * t], vel: [0, 0, 40], forward: [0, 0, 1] }] }).nearMisses
    }
    return count
  }
  const w3 = weave(3), w4 = weave(4)
  check(w3 === 1 && w4 === 2, `passing one car four times inside ${NEAR_MISS.cooldown} s counts once (${w3}); the pass after the cooldown counts (${w4})`)
  check(passGap(car('me', 0, 0, 110), car(1, 0, 10, 50), 1 / 60) === -1, 'a car still ahead (closest approach not yet) is not judged')
}

// ── Nitrous ──────────────────────────────────────────────────────────────────
console.log('nitrous')
for (const fps of FPS) {
  const n = createNitro(), dt = 1 / fps
  const self = car('me', 0, 0, 120)
  n.step({ dt, self, others: [], boost: true })
  check(n.out.charges === 2 && n.out.events.some((e) => e.kind === 'nitro-start'), `${fps} fps: a press spends one of three charges`)
  let ended = -1, peak = 0, maxJump = 0, prevFov = n.out.fovDelta, blurPeak = 0
  let atHalf = null
  for (let i = 1; i <= Math.round(3 * fps); i++) {
    const o = n.step({ dt, self, others: [], boost: i === 10 })
    if (i === Math.round(fps * 1.25)) atHalf = { accel: o.accelBoost, fov: o.fovDelta }
    peak = Math.max(peak, o.accelBoost)
    blurPeak = Math.max(blurPeak, o.motionBlurDelta)
    maxJump = Math.max(maxJump, Math.abs(o.fovDelta - prevFov) * fps) // degrees a second
    prevFov = o.fovDelta
    if (o.events.some((e) => e.kind === 'nitro-end')) ended = (i + 1) * dt
  }
  // (The press is step 1, so loop step i ends at (i + 1) × dt.)
  check(n.out.charges === 2, `${fps} fps: pressing while it burns does not spend another`)
  check(near(ended, NITRO.seconds, 1e-9), `${fps} fps: it burns ${NITRO.seconds} s, press step included (ends at ${ended.toFixed(4)} s)`)
  check(near(peak, NITRO.accel, 1e-9) && near(atHalf.accel, NITRO.accel, 1e-9), `${fps} fps: full surge +${(peak * 100).toFixed(0)}% drive, +${(NITRO.topSpeed * 100).toFixed(0)}% top speed`)
  check(near(atHalf.fov, NITRO.fov, 0.01) && near(blurPeak, NITRO.blur, 0.01) && maxJump < 160, `${fps} fps: FOV rises to +${atHalf.fov.toFixed(2)}° smoothly (at most ${maxJump.toFixed(0)}°/s), blur to +${blurPeak.toFixed(2)}`)
  check(n.out.fovDelta < 0.05 && n.out.accelBoost === 0, `${fps} fps: and lets go after`)
}
{
  // Same moment, three frame rates, the same surge.
  const sample = (fps) => { const n = createNitro(); n.step({ dt: 1 / fps, self: car('me', 0, 0, 120), others: [], boost: true }); for (let i = 1; i < Math.round(fps * 0.1); i++) n.step({ dt: 1 / fps, self: car('me', 0, 0, 120), others: [] }); return n.out }
  const [a, b, c] = FPS.map(sample)
  check(near(a.accelBoost, b.accelBoost, 1e-9) && near(b.accelBoost, c.accelBoost, 1e-9) && near(a.fovDelta, c.fovDelta, 1e-9), `0.1 s in, the surge (${b.accelBoost.toFixed(4)}) and view (${b.fovDelta.toFixed(4)}°) agree at 30, 60 and 120 fps`)
}
{
  const n = createNitro(), self = car('me', 0, 0, 120)
  for (let k = 0; k < 4; k++) { n.step({ dt: 1 / 60, self, others: [], boost: true }); for (let i = 0; i < 160; i++) n.step({ dt: 1 / 60, self, others: [] }) }
  check(n.out.charges === 0 && n.out.nitro === 0, 'three presses spend three charges; a fourth does nothing')
  const drift = (seconds, crash = false) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) n.step({ dt: 1 / 60, self, others: [], drifting: true, crashed: crash && i === 5 })
    return n.step({ dt: 1 / 60, self, others: [] })
  }
  const r0 = n.out.refill
  drift(2)
  check(near(n.out.refill - r0, 2 * NITRO.driftPerSecond, 1e-6), `a clean 2 s drift refills ${(2 * NITRO.driftPerSecond).toFixed(2)} of a charge`)
  const r1 = n.out.refill
  drift(2, true)
  check(n.out.refill === r1, 'a drift spoiled by a crash refills nothing')
  drift(0.4)
  check(n.out.refill === r1, 'a 0.4 s flick refills nothing')
  const o = n.step({ dt: 1 / 60, self, others: [], smashes: 1 })
  check(n.out.charges === 1 && o.mixerFlags.pursuitBreakerSmash && o.events.some((e) => e.kind === 'charge-gained'), 'a pursuit-breaker smash gives a whole charge and tells the mixer')
  check(!n.step({ dt: 1 / 60, self, others: [] }).mixerFlags.pursuitBreakerSmash, 'the smash flag is a one-step pulse')
  n.refill(5, 'smash')
  check(n.out.charges === NITRO.charges && n.out.refill === 0, 'refills stop at three charges')
  const before = JSON.stringify([n.out.charges, n.out.refill, n.out.draft.charge])
  n.step({ dt: NaN, self, others: [] }); n.step({ dt: -1, self, others: [] })
  check(JSON.stringify([n.out.charges, n.out.refill, n.out.draft.charge]) === before, 'a NaN or negative dt moves nothing')
}

// ── Ability meter ────────────────────────────────────────────────────────────
console.log('ability meter')
{
  const a = createAbilities(), self = car('me', 0, 0, 100)
  for (let i = 0; i < 60; i++) a.step({ dt: 1 / 60, self, draft: 1 })
  check(near(a.out.meter, METER.draftPerSecond, 1e-9), `a second of full wake: ${a.out.meter.toFixed(2)}`)
  for (let i = 0; i < 60; i++) a.step({ dt: 1 / 60, self, drifting: true })
  check(near(a.out.meter, METER.draftPerSecond + METER.driftPerSecond, 1e-9), 'a second of drift adds its share')
  for (let i = 0; i < 60; i++) a.step({ dt: 1 / 60, self, airborne: true })
  check(near(a.out.meter, METER.draftPerSecond + METER.driftPerSecond + METER.airPerSecond, 1e-9), 'a second of air over a hill adds its share')
  a.step({ dt: 1 / 60, self, nearMisses: 2 })
  check(near(a.out.meter, METER.draftPerSecond + METER.driftPerSecond + METER.airPerSecond + 2 * METER.nearMiss, 1e-9), 'each near miss adds its share')
  let fulls = 0
  for (let i = 0; i < 20; i++) fulls += a.step({ dt: 1 / 60, self, nearMisses: 2 }).events.filter((e) => e.kind === 'meter-full').length
  check(a.out.meter === METER.max && fulls === 1, 'the meter stops at 100 and says so once')
  const b = createAbilities()
  b.step({ dt: 1 / 60, self, press: 'zone' })
  check(b.out.active === null && b.out.timeScale === 1, 'a press with a part meter does nothing')
}

// ── Zone ─────────────────────────────────────────────────────────────────────
console.log('zone')
{
  const curve = (t) => 1 - (1 - ZONE.timeScale) * (1 - Math.exp(-t / ZONE.tauIn))
  for (const fps of FPS) {
    const a = createAbilities(), dt = 1 / fps, self = car('me', 0, 0, 160)
    a.add(METER.max)
    a.step({ dt, self, press: 'zone' })
    let ended = -1, minScale = 1, flagged = false, atHalf = 0, atOne = 0, steerHalf = 0
    for (let i = 2; i <= 6 * fps; i++) {
      const o = a.step({ dt, self })
      if (i === fps / 2) { atHalf = o.timeScale; steerHalf = o.steeringBoost }
      if (i === fps) atOne = o.timeScale
      minScale = Math.min(minScale, o.timeScale)
      flagged ||= o.mixerFlags.zoneSlowMo
      if (ended < 0 && o.events.some((e) => e.kind === 'ability-end')) ended = i * dt
    }
    check(near(atHalf, curve(0.5), 1e-9) && near(atOne, curve(1), 1e-9), `${fps} fps: timeScale ${atHalf.toFixed(6)} at 0.5 s and ${atOne.toFixed(6)} at 1 s, on the exact curve`)
    check(minScale >= ZONE.timeScale && near(minScale, ZONE.timeScale, 0.001), `${fps} fps: it settles at ${minScale.toFixed(4)}, never below ${ZONE.timeScale}`)
    check(near(ended, ZONE.seconds, 1e-9), `${fps} fps: it ends after ${ended.toFixed(4)} s of real time`)
    check(steerHalf > 1.5 && flagged, `${fps} fps: steering ×${steerHalf.toFixed(2)} and the mixer's zoneSlowMo is raised`)
    check(a.out.timeScale > 0.999 && !a.out.mixerFlags.zoneSlowMo && a.out.meter === 0, `${fps} fps: the world is back to full pace after, meter empty`)
  }
  const a = createAbilities(), self = car('me', 0, 0, 160)
  a.add(METER.max)
  a.step({ dt: 1 / 60, self, press: 'zone' })
  for (let i = 0; i < 59; i++) a.step({ dt: 1 / 60, self })
  a.add(50)
  check(near(a.out.meter, 75, 1e-9), 'a bonus during the Zone adds nothing: the meter is its clock')
  a.step({ dt: 1 / 60, self, press: 'zone' })
  check(a.out.active === null && near(a.out.meter, 75, 1e-9), `a second press after 1 s ends it early and keeps the rest (${a.out.meter.toFixed(1)})`)
  for (let i = 0; i < 60; i++) a.step({ dt: 1 / 60, self, draft: 1 })
  check(a.out.meter > 75, 'and the meter fills again once it is over')
}

// ── Roar ─────────────────────────────────────────────────────────────────────
console.log('roar')
{
  const target = (id, x, z, kind = 'traffic', mass = 1400) => ({ id, kind, mass, at: [x, 0, z], vel: [0, 0, 0] })
  const ahead = [0, 4.5, 9, 13.5, 17.9, 18, 25].map((d, i) => target(i, 0, d))
  const imp = roarImpulses([0, 0, 0], [0, 0, 1], ahead)
  const byId = new Map(imp.map((i) => [i.id, i]))
  const strengths = [0, 1, 2, 3, 4].map((id) => byId.get(id)?.strength ?? 0)
  check(!byId.has(5) && !byId.has(6), 'nothing at or beyond 18 m is pushed')
  check(strengths.every((s, i) => i === 0 || s < strengths[i - 1]) && strengths[4] > 0, `the push falls with distance (${strengths.map((s) => s.toFixed(3)).join(' > ')})`)
  check(near(strengths[1], (1 - 4.5 / 18) ** 2, 1e-12) && near(strengths[2], 0.25, 1e-12), 'and falls as (1 - d/18)²: a quarter at 9 m')
  const z = byId.get(0)
  check(z.impulse.every(Number.isFinite) && z.impulse[2] > 0 && z.impulse[1] > 0, 'a target right on the car goes forward and up, no NaN')
  const front = roarImpulses([0, 0, 0], [0, 0, 1], [target('f', 0, 6)])[0]
  const back = roarImpulses([0, 0, 0], [0, 0, 1], [target('b', 0, -6)])[0]
  const side = roarImpulses([0, 0, 0], [0, 0, 1], [target('s', 6, 0)])[0]
  check(near(back.strength / front.strength, ROAR.rear, 1e-12) && near(side.strength, back.strength, 1e-12) && back.impulse[2] < 0 && side.impulse[0] > 0, 'behind and beside get a quarter of the push in front, outward')
  const dv = Math.hypot(...front.deltaV)
  check(near(Math.hypot(...front.impulse), 1400 * dv, 1e-6), `impulse is mass × Δv (${dv.toFixed(2)} m/s on a 1400 kg car)`)
  const parts = roarImpulses([0, 0, 0], [0, 0, 1], [target('p', 0, 4, 'support', 300), target('q', 0, 15, 'support', 300), target('r', 0, 4, 'traffic')])
  check(parts[0].breaks && !parts[1].breaks && !parts[2].breaks, 'a support close in front comes away; one far off does not; a car is pushed, not broken')
  // Through the ability: full meter, once, on the press's step.
  const a = createAbilities(), self = car('me', 0, 0, 100)
  a.add(METER.max)
  const o = a.step({ dt: 1 / 60, self, press: 'roar', targets: ahead })
  check(o.impulses.length === 5 && o.meter === 0 && o.fovDelta > 0, `the Roar pushes ${o.impulses.length} things, empties the meter and kicks the view`)
  check(a.step({ dt: 1 / 60, self, targets: ahead }).impulses.length === 0, 'and pushes only on its own step')
  check(a.step({ dt: 1 / 60, self, press: 'roar', targets: ahead }).impulses.length === 0, 'a second press with an empty meter pushes nothing')
}

// ── Agro ─────────────────────────────────────────────────────────────────────
console.log('agro')
for (const fps of FPS) {
  const a = createAbilities(), dt = 1 / fps, self = car('me', 0, 0, 140)
  a.add(METER.max)
  a.step({ dt, self, press: 'agro' })
  let ended = -1, mid = null
  for (let i = 2; i <= 6 * fps; i++) {
    const o = a.step({ dt, self })
    if (i === 2.5 * fps) mid = { mass: o.massScale, damp: o.impactDamping, smash: o.smashThrough, steer: o.steeringBoost, scale: o.timeScale }
    if (ended < 0 && o.events.some((e) => e.kind === 'ability-end')) ended = i * dt
  }
  check(near(mid.mass, AGRO.massScale, 1e-9) && near(mid.damp, AGRO.damping, 1e-9) && mid.smash && mid.scale === 1, `${fps} fps: mid-ram the car counts ×${mid.mass} mass, damps ${(mid.damp * 100).toFixed(0)}% of a hit, and time runs at full pace`)
  check(near(ended, AGRO.seconds, 1e-9) && a.out.massScale === 1 && a.out.impactDamping === 0 && !a.out.smashThrough, `${fps} fps: the window closes after ${ended.toFixed(4)} s`)
}
{
  const plain = ramImpact(1500, 1400, 30)
  const agro = ramImpact(1500, 1400, 30, AGRO.massScale, AGRO.damping)
  check(near(plain.selfSpeedLoss, 30 * 1400 / 2900, 1e-9), `ramming a 1400 kg car at 30 m/s costs ${plain.selfSpeedLoss.toFixed(1)} m/s normally`)
  check(agro.selfSpeedLoss < 0.6 && agro.otherDeltaV > 26, `under Agro it costs ${agro.selfSpeedLoss.toFixed(2)} m/s and throws the car at ${agro.otherDeltaV.toFixed(1)} m/s`)
}

// ── Merging ──────────────────────────────────────────────────────────────────
console.log('merge')
{
  const n = createNitro(), a = createAbilities(), self = car('me', 0, 0, 150)
  a.add(METER.max)
  n.step({ dt: 1 / 60, self, others: [], boost: true })
  a.step({ dt: 1 / 60, self, press: 'zone' })
  for (let i = 0; i < 60; i++) { n.step({ dt: 1 / 60, self, others: [] }); a.step({ dt: 1 / 60, self }) }
  const m = mergeRacing(emptyRacing(), n.out, a.out)
  check(m.timeScale === a.out.timeScale && m.accelBoost === n.out.accelBoost && near(m.fovDelta, n.out.fovDelta + a.out.fovDelta, 1e-12) && m.mixerFlags.zoneSlowMo, 'nitrous under the Zone merges: pace from one, boost from the other, view summed, flags kept')
}

console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
