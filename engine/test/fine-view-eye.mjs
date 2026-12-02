// Under ?fine=1, View.eye stays in 10 cm world cells (not 5 cm fine cells), while View.eyeFine holds fine cells for
// the march only and pick()/blast() return world-cell distances and positions (#397).
//
//   node engine/test/fine-view-eye.mjs
import { start, still } from './kit.mjs'

const { city, check, finish } = await start()

try {
  const page = await city('fine=1&scale=0.5&fire=0', { size: [480, 270], dpr: 1 })
  await still(page)

  // 1. Real geometry pick() and blast() at the city start under ?fine=1: distance and struck cell must be in world cells.
  const geom = await page.evaluate(async () => {
    const e = globalThis.engine
    e.resting = false
    Object.assign(e.pose, { x: 70.1, y: 28, z: 407, yaw: 0, pitch: -1.55 })
    await new Promise((r) => setTimeout(r, 250))
    const hitHigh = await e.pick()
    Object.assign(e.pose, { x: 70.1, y: 18, z: 407, yaw: 0, pitch: -1.55 })
    await new Promise((r) => setTimeout(r, 250))
    const v = e.view()
    const hitLow = await e.pick()
    const b = await e.blast(6)
    return {
      pose: [e.pose.x, e.pose.y, e.pose.z],
      eye: v.eye,
      eyeFine: v.eyeFine ?? null,
      forward: v.forward,
      hitHigh,
      hitLow,
      blastAt: b?.at ?? null,
    }
  })

  const expectedCityEye = [geom.pose[0] * 10, geom.pose[1] * 10, geom.pose[2] * 10]
  const cityEyeErr = Math.hypot(
    geom.eye[0] - expectedCityEye[0],
    geom.eye[1] - expectedCityEye[1],
    geom.eye[2] - expectedCityEye[2],
  )
  check(
    cityEyeErr < 0.1,
    `city view().eye is in 10 cm world cells under ?fine=1 (got [${geom.eye.map((n) => n.toFixed(1)).join(', ')}], expected [${expectedCityEye.map((n) => n.toFixed(1)).join(', ')}])`,
  )
  const dt = geom.hitHigh && geom.hitLow ? geom.hitHigh.t - geom.hitLow.t : NaN
  check(
    Number.isFinite(dt) && Math.abs(dt - 100) < 12,
    `pick().t drops by ~100 world cells when eye lowers 10 m under ?fine=1 (got Δt=${Number.isFinite(dt) ? dt.toFixed(1) : 'NaN'}, high=${geom.hitHigh?.t.toFixed(1)}, low=${geom.hitLow?.t.toFixed(1)})`,
  )
  const expectedBlast = geom.hitLow
    ? expectedCityEye.map((e, a) => Math.round(e + geom.forward[a] * (geom.hitLow.t + 6 * 0.3)))
    : null
  const blastErr = geom.blastAt && expectedBlast
    ? Math.hypot(
        geom.blastAt[0] - expectedBlast[0],
        geom.blastAt[1] - expectedBlast[1],
        geom.blastAt[2] - expectedBlast[2],
      )
    : Infinity
  check(
    !!geom.blastAt && blastErr <= 3,
    `blast() under ?fine=1 strikes world-cell pick point (at ${geom.blastAt ? `[${geom.blastAt.join(', ')}]` : 'null'}, expected ${expectedBlast ? `[${expectedBlast.join(', ')}]` : 'null'}, err ${blastErr.toFixed(1)} cells)`,
  )

  // 2. San Francisco coordinates (51.6 km, 66.4 km) under ?fine=1: eye must be [516000, 200, 664000], eyeFine 2x.
  const sf = await page.evaluate(() => {
    const e = globalThis.engine
    e.resting = true
    Object.assign(e.pose, { x: 51600, y: 20, z: 66400, yaw: 0, pitch: -0.3 })
    const v = e.view()
    return { eye: v.eye, eyeFine: v.eyeFine ?? null }
  })

  const sfEyeErr = Math.hypot(sf.eye[0] - 516000, sf.eye[1] - 200, sf.eye[2] - 664000)
  const sfFineErr = sf.eyeFine
    ? Math.hypot(sf.eyeFine[0] - 1032000, sf.eyeFine[1] - 400, sf.eyeFine[2] - 1328000)
    : Infinity
  check(
    sfEyeErr < 0.1,
    `SF coordinates view().eye under ?fine=1 stays in world cells (got [${sf.eye.map((n) => n.toFixed(1)).join(', ')}], expected [516000, 200, 664000])`,
  )
  check(
    sfFineErr < 0.1,
    `SF coordinates view().eyeFine under ?fine=1 carries fine cells for the march (got ${sf.eyeFine ? `[${sf.eyeFine.map((n) => n.toFixed(1)).join(', ')}]` : 'null'}, expected [1032000, 400, 1328000])`,
  )
} catch (err) {
  check(false, `the check could not run: ${err.message}`)
}
await finish('fine-view-eye')
