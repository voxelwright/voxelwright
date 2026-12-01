// The GPU rubble (#332, page/avbd-rubble.ts) on the ground under it, in headless Chrome's WebGPU, read back:
//   - thrown on a hill (a 30% grade) and into a crater, each box comes to rest on the ground under itself, not on one
//     flat floor;
//   - a box falling at 150 cells/s onto another stops on it, and one falling onto the ground bounces a little;
//   - a box lying flat on another stays flat and where it is, and both fall asleep;
//   - time stopped (a step of 0 s) moves nothing;
//   - after its life a burst is gone and nothing is stepped or drawn.
//
//   node test/rubble-ground.mjs
import { start } from './kit.mjs'

const { url, page: openPage, check, failures, finish } = await start()

try {
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-rubble-ground', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-rubble-ground`)

  const result = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const { createAvbdRubble, AVBD_BODY_FLOATS } = await import('/page/avbd-rubble.ts')
    const gpu = await openGpu()
    const { device, faults } = gpu
    const read = async (buf, count) => {
      const bytes = count * 4
      const staging = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(buf, 0, staging, 0, bytes)
      device.queue.submit([enc.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(staging.getMappedRange().slice(0))
      staging.unmap()
      staging.destroy()
      return out
    }
    const run = async (rubble, steps, dt, groundY) => {
      for (let s = 0; s < steps; s += 30) {
        const enc = device.createCommandEncoder()
        for (let k = s; k < Math.min(steps, s + 30); k++) rubble.step(enc, dt, groundY)
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
    }
    const bodiesOf = async (rubble, n) => {
      const d = await read(rubble.bodiesBuffer, n * AVBD_BODY_FLOATS)
      const out = []
      for (let i = 0; i < n; i++) {
        const o = i * AVBD_BODY_FLOATS
        out.push({ pos: [d[o], d[o + 1], d[o + 2]], alive: d[o + 3] > 0, quat: [d[o + 4], d[o + 5], d[o + 6], d[o + 7]], vel: [d[o + 8], d[o + 9], d[o + 10]], sleep: d[o + 15], half: [d[o + 16], d[o + 17], d[o + 18]] })
      }
      return out
    }
    const corners = (b) => {
      const [x, y, z, w] = b.quat
      const R = [[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]]
      const out = []
      for (let c = 0; c < 8; c++) {
        const l = [c & 1 ? b.half[0] : -b.half[0], c & 2 ? b.half[1] : -b.half[1], c & 4 ? b.half[2] : -b.half[2]]
        out.push([0, 1, 2].map((r) => b.pos[r] + R[r][0] * l[0] + R[r][1] * l[1] + R[r][2] * l[2]))
      }
      return out
    }
    /** How far each box's lowest corner is above the ground under that corner. */
    const gaps = (list, floor) => list.filter((b) => b.alive).map((b) => Math.min(...corners(b).map((c) => c[1] - floor(c[0], c[2]))))
    const body = ({ pos, half, vel = [0, 0, 0] }) => {
      const f = new Float32Array(AVBD_BODY_FLOATS)
      const invMass = 1 / Math.max(1, 8 * half[0] * half[1] * half[2] * 0.08)
      f.set([...pos, invMass, 0, 0, 0, 1, ...vel, 0, 0, 0, 0, 0, ...half, 0, 0.5, 0.5, 0.5, 0.72, ...pos, 0, 0, 0, 0, 1, ...pos, 0, 0, 0, 0, 1])
      return f
    }
    const place = (rubble, list) => {
      const all = new Float32Array(list.length * AVBD_BODY_FLOATS)
      list.forEach((b, i) => all.set(body(b), i * AVBD_BODY_FLOATS))
      device.queue.writeBuffer(rubble.bodiesBuffer, 0, all)
    }
    const out = {}

    // 1. A hill and a crater: thrown, settled for 6 s.
    for (const [name, floor] of [
      ['hill', (x) => 10 + 0.3 * x],
      ['crater', (x, z) => 10 - 12 * Math.max(0, 1 - (Math.hypot(x, z) / 30) ** 2)],
    ]) {
      const rubble = await createAvbdRubble(device, 'rgba16float', undefined, (x, _y, z) => floor(x, z))
      const n = rubble.spawnBurst([0, 30, 0], 12, 200, 10, [0.5, 0.45, 0.4], { seed: 7 })
      await run(rubble, 360, 1 / 60, 10)
      const g = gaps(await bodiesOf(rubble, n), floor)
      out[name] = { n: g.length, sunk: g.filter((v) => v < -1.5).length, onGround: g.filter((v) => Math.abs(v) <= 1.5).length, hovering: g.filter((v) => v > 1.5).length }
      rubble.dispose()
    }

    // 2. A fast fall onto a box, and onto the ground; 3. a box lying flat on another; 4. time stopped.
    {
      const rubble = await createAvbdRubble(device, 'rgba16float')
      rubble.spawnBurst([0, 30, 0], 2, 6, 10, undefined, { seed: 3 })
      place(rubble, [
        { pos: [0, 11, 0], half: [3, 1, 3] },
        { pos: [0, 14.5, 0], half: [2, 1, 2], vel: [0, -150, 0] },
        { pos: [60, 11.6, 0], half: [2, 1, 2], vel: [0, -150, 0] },
        { pos: [120, 11, 0], half: [3, 1, 3] },
        { pos: [120, 13.02, 0], half: [2, 1, 2] },
        { pos: [-120, 60, 0], half: [2, 1, 2] },
      ])
      await run(rubble, 30, 0, 10)
      const frozen = (await bodiesOf(rubble, 6))[5].pos[1]
      let upMost = -Infinity
      for (let s = 0; s < 4; s++) {
        await run(rubble, 1, 1 / 60, 10)
        upMost = Math.max(upMost, (await bodiesOf(rubble, 6))[2].vel[1])
      }
      await run(rubble, 176, 1 / 60, 10)
      const b = await bodiesOf(rubble, 6)
      const tilt = 2 * Math.acos(Math.min(1, Math.abs(b[4].quat[3]))) * 180 / Math.PI
      out.fast = { topY: b[1].pos[1], underY: b[0].pos[1], bounce: upMost }
      out.stack = { tilt, drift: Math.hypot(b[4].pos[0] - 120, b[4].pos[2]), y: b[4].pos[1], sleepTop: b[4].sleep, sleepUnder: b[3].sleep }
      out.frozen = frozen
      // 5. Its life: 55 s more of steps (1/30 s each).
      await run(rubble, 1650, 1 / 30, 10)
      const left = (await bodiesOf(rubble, 6)).filter((x) => x.alive).length
      out.life = { left, count: rubble.count }
      rubble.dispose()
    }
    await device.queue.onSubmittedWorkDone()
    return { faults, ...out }
  })

  check(result.faults.length === 0, `no WebGPU faults (${result.faults.join('; ')})`)
  for (const name of ['hill', 'crater']) {
    const r = result[name]
    check(r.sunk === 0 && r.onGround >= r.n * 0.5 && r.hovering <= r.n * 0.05,
      `${name}: boxes rest on the ground under themselves: ${r.onGround} of ${r.n} on it, ${r.sunk} sunk into it, ${r.hovering} above it (piled or hovering)`)
  }
  check(result.fast.topY > result.fast.underY + 1.5, `a box falling at 150 cells/s stops on the one under it: y ${result.fast.topY.toFixed(2)} over ${result.fast.underY.toFixed(2)}`)
  check(result.fast.bounce > 5, `a box falling at 150 cells/s onto the ground bounces: up to ${result.fast.bounce.toFixed(1)} cells/s`)
  check(result.stack.tilt < 3 && result.stack.drift < 0.5 && result.stack.y > 12.5,
    `a box lying flat on another stays flat and put: turned ${result.stack.tilt.toFixed(2)} degrees, slid ${result.stack.drift.toFixed(2)} cells, y ${result.stack.y.toFixed(2)}`)
  check(result.stack.sleepTop > 0.3 && result.stack.sleepUnder > 0.3, `both boxes of the stack fall asleep: ${result.stack.sleepTop.toFixed(2)}, ${result.stack.sleepUnder.toFixed(2)}`)
  check(result.frozen === 60, `time stopped moves nothing: y ${result.frozen} (was 60)`)
  check(result.life.left === 0 && result.life.count === 0, `after its life a burst is gone: ${result.life.left} boxes left, ${result.life.count} stepped and drawn`)
} catch (e) {
  failures.push(String(e))
}

await finish('rubble-ground')
