// Generated lots on the 081c45d3 survey, in cells. The first is the 165 m high-rise at
// the Market Street end of the Financial District. The others face each other in the Mission.
// x, foot, z, frontage heading, frontage length
const tower = [528659, 39, 672603, -0.792, 566]
const shops = [
  [509530, 155, 706923, 1.505, 82], [509543, 157, 706992, 1.494, 85],
  [509552, 156, 707075, 1.504, 90], [509790, 155, 707163, -1.650, 153],
  [509785, 152, 707012, -1.656, 153],
]

/** A sweep of the base, another at the podium and one across the shaft. In the
 * Mission, ten shots through each frontage, including the floor above the shops. */
export function demolitionShots(scene) {
  if (scene !== 'tower' && scene !== 'shops') throw new Error('demolition scene must be tower or shops')
  return Array.from({ length: 50 }, (_, i) => {
    const high = scene === 'tower'
    const [x, y, z, turn, width] = high ? tower : shops[Math.floor(i / 10)]
    const c = Math.cos(turn), s = Math.sin(turn)
    const at = (u, h, depth) => [x + c * u - s * depth, y + h, z + s * u + c * depth].map(Math.round)
    const u = high ? (i < 28 ? i / 27 : i < 40 ? (39 - i) / 11 : (i - 40) / 9) : (i % 5) / 4
    const h = high ? (i < 28 ? 11 : i < 40 ? 52 : 710) : (i % 10 < 5 ? 11 : 43)
    const eye = at(width * (0.3 + 0.4 * u), high ? 65 : 34, high ? -150 : -95)
    return { eye, target: at(4 + (width - 8) * u, h, 3) }
  })
}

export async function prepareDemolition(page, shots) {
  await page.evaluate(([x, y, z]) => {
    const e = globalThis.engine
    if (e.me.on) e.me.walk(false)
    Object.assign(e.pose, { x: x / 10, y: y / 10, z: z / 10 })
    e.street?.warmAt?.(x, z)
  }, shots[0].eye)
  await page.waitForFunction(([x, , z]) => globalThis.engine.ground(x / 10, z / 10) > -2.5, shots[0].eye)
  await page.waitForTimeout(2500)
}

// Run in the page. Count accepted shots, including misses, so a slow session
// cannot pass by firing fewer rockets. On a route the car owns the camera.
export function startDemolition(shots) {
  const e = globalThis.engine, combat = e.combat
  combat.select('rocket')
  const initial = combat.state().rocket, start = performance.now(), samples = []
  let fired = 0, last = -Infinity, id, sampled = -Infinity
  function sample(now) {
    const w = e.world, p = w.paged?.stats, gl = e.gpuLedger?.()
    samples.push({ ms: now - start, fired, blasts: combat.state().rocket.blasts - initial.blasts,
      js: performance.memory?.usedJSHeapSize, gpu: gl?.totalBytes, wasm: e.coreMem?.().wasmBytes,
      pool: w.stats.poolUsed * 4, pending: p?.pending, worker: p?.workerWasmBytes, impacts: p?.impacts?.count })
    sampled = now
  }
  function tick(now) {
    id = requestAnimationFrame(tick)
    if (now - sampled >= 1000) sample(now)
    if (fired >= 50) return
    const shot = shots?.[fired]
    if (shot) {
      const a = shots[Math.max(0, fired - 1)].eye, b = shot.eye, t = Math.min(1, (now - last) / 350)
      const x = a[0] + t * (b[0] - a[0]), z = a[2] + t * (b[2] - a[2])
      const dx = shot.target[0] - x, dz = shot.target[2] - z
      const pose = e.pose
      pose.x = x / 10
      pose.y = b[1] / 10
      pose.z = z / 10
      pose.yaw = Math.atan2(dx, -dz)
      pose.pitch = Math.atan2(shot.target[1] - b[1], Math.hypot(dx, dz))
    }
    if (now - last < 350) return
    const { eye, forward } = e.view()
    if (shot) combat.fireRocket(eye, forward)
    else {
      const side = fired % 2 ? 1 : -1
      combat.fireRocket(eye, [forward[0] - side * forward[2], -0.08, forward[2] + side * forward[0]])
    }
    const count = combat.state().rocket.fired - initial.fired
    if (count > fired) { fired = count; last = now }
  }
  globalThis.__stopDemolition = () => {
    cancelAnimationFrame(id)
    sample(performance.now())
    const { blasts, inFlight } = combat.state().rocket
    const alerts = (e.recorder?.anomalies ?? []).filter(a => Date.parse(a.at) >= performance.timeOrigin + start).map(a => a.kind)
    return { fired, blasts: blasts - initial.blasts, inFlight, lastShotMs: last - start, samples, alerts, paged: e.world.paged?.stats }
  }
  id = requestAnimationFrame(tick)
}

// A short run or an idle page must never earn a passing demolition verdict.
export function judgeDemolition(scene, result, preset, gaps) {
  const limitMs = { ultra: 25, high: 50, med: 50, min: 150 }[preset]
  const over = gaps.filter(ms => ms > limitMs).length
  const failures = []
  if (!limitMs || result?.fired !== 50 || !(result?.blasts >= 25)) {
    failures.push({ rule: 'demolition', message: `${scene} on ${preset} needs 50 shots and at least 25 explosions` })
  }
  if (over) failures.push({ rule: 'demolition-gap', message: `${over} gaps over ${limitMs} ms during ${scene}` })
  for (const rule of ['worker_lost', 'paged_stall', 'asleep_unsupported']) {
    if (result?.alerts?.includes(rule)) failures.push({ rule, message: `recorder reported ${rule} during ${scene}` })
  }
  return { report: { ...result, scene, limitMs, over }, failures }
}
