// The GPU rubble (#332, page/avbd-rubble.ts) on the ground under it, in headless Chrome's WebGPU, read back:
//   - thrown on a hill (a 30% grade) and into a crater, each box comes to rest on the ground under itself, not on one
//     flat floor;
//   - real Wasm `rubble_tile` fills a 64 x 64 tile under 1 ms per blast (vs 5-17 ms via 4,096 `world_under` calls);
//   - a fresh blast crater in the core drops rubble into the crater, and `refresh(box)` drops sleeping rubble when a
//     crater opens beneath it later (Cleave / second blast);
//   - boxes thrown against a tall building wall or low roof rest at its foot or on top of it, never inside it;
//   - a box falling at 150 cells/s onto another stops on it, and one falling onto the ground bounces a little;
//   - a box lying flat on another stays flat and where it is, and both fall asleep;
//   - what comes down on somebody on foot, or is thrown at them, is pushed off them, and so is what they walk into (#2590);
//   - time stopped (a step of 0 s) moves nothing;
//   - after its life a burst is gone and nothing is stepped or drawn;
//   - a chunk fresh from a blast glows in patches, not all over nor along its edges, and by night a lamp lights it (#2590).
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
    const body = ({ pos, half, vel = [0, 0, 0], heat = 0 }) => {
      const f = new Float32Array(AVBD_BODY_FLOATS)
      const invMass = 1 / Math.max(1, 8 * half[0] * half[1] * half[2] * 0.08)
      f.set([...pos, invMass, 0, 0, 0, 1, ...vel, 0, 0, 0, 0, 0, ...half, heat, 0.5, 0.5, 0.5, 0.72, ...pos, 0, 0, 0, 0, 1, ...pos, 0, 0, 0, 0, 1])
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

    // 1b. Walls: boxes thrown directly at a tall building wall (x >= 20, y = 200) must bounce off and rest at its foot
    //     on the street (y = 10) without vanishing or entering the wall; against a low roof (x >= 16, y = 24), all
    //     boxes must survive and rest either at its foot or on its roof, never inside.
    {
      const wallFloor = (x) => (x >= 20 ? 200 : 10)
      const rubble = await createAvbdRubble(device, 'rgba16float', undefined, (x) => wallFloor(x))
      rubble.spawnBurst([12, 16, 0], 4, 10, 10, [0.5, 0.45, 0.4], { seed: 11 })
      place(rubble, Array.from({ length: 10 }, (_, k) => ({ pos: [12, 14, (k - 4.5) * 6], half: [1.5, 1.2, 1.5], vel: [55, 10, 0] })))
      await run(rubble, 240, 1 / 60, 10)
      const bs = (await bodiesOf(rubble, 10)).filter((b) => b.alive)
      const inside = bs.filter((b) => b.pos[0] > 20 && b.pos[1] < 190).length
      const atFoot = bs.filter((b) => b.pos[0] >= 4 && b.pos[0] <= 20 && Math.abs(Math.min(...corners(b).map((c) => c[1] - 10))) <= 2.0).length
      out.wall = { alive: bs.length, inside, atFoot }
      rubble.dispose()
    }
    {
      const roofFloor = (x) => (x >= 16 ? 24 : 10)
      const rubble = await createAvbdRubble(device, 'rgba16float', undefined, (x) => roofFloor(x))
      const n = rubble.spawnBurst([8, 18, 0], 6, 160, 10, [0.5, 0.45, 0.4], { seed: 13, speedScale: 1.1 })
      await run(rubble, 300, 1 / 60, 10)
      const bs = (await bodiesOf(rubble, n)).filter((b) => b.alive)
      const inside = bs.filter((b) => b.pos[0] > 17 && b.pos[1] < 22).length
      const onRoof = bs.filter((b) => b.pos[0] >= 16 && b.pos[1] >= 22 && Math.abs(Math.min(...corners(b).map((c) => c[1] - 24))) <= 2.5).length
      const onStreet = bs.filter((b) => b.pos[0] < 16 && Math.abs(Math.min(...corners(b).map((c) => c[1] - 10))) <= 2.5).length
      out.roof = { n, alive: bs.length, inside, onRoof, onStreet }
      rubble.dispose()
    }

    // 1d. Somebody on foot (#2590): slabs that come down on them and boxes thrown at them go round them, whoever walks
    //     into one that lies there pushes it aside, and nobody there is as it always was.
    {
      const feet = [0, 10, 0], tall = 17
      /** How deep a box is in the middle of the body: a line from shin to brow, sampled, against the box. */
      const inside = (b, at) => {
        const [x, y, z, w] = b.quat
        const R = [[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]]
        for (let h = 2; h <= tall - 2; h += 0.5) {
          const d = [at[0] - b.pos[0], at[1] + h - b.pos[1], at[2] - b.pos[2]]
          if ([0, 1, 2].every((k) => Math.abs(d[0] * R[0][k] + d[1] * R[1][k] + d[2] * R[2][k]) < b.half[k])) return true
        }
        return false
      }
      const slabs = [
        { pos: [0.4, 60, -0.3], half: [5, 1.5, 4], vel: [0, -60, 0] }, { pos: [2, 90, 1], half: [4, 4, 4], vel: [0, -40, 0] },
        { pos: [-40, 20, 0.5], half: [2.5, 2, 2.5], vel: [90, 25, 0] }, { pos: [1, 22, 45], half: [2, 2, 2], vel: [0, 20, -110] },
      ]
      const through = async (somebody) => {
        const rubble = await createAvbdRubble(device, 'rgba16float', undefined, () => 10)
        rubble.spawnBurst([0, 30, 0], 4, slabs.length, 10, [0.5, 0.45, 0.4], { seed: 5 })
        place(rubble, slabs)
        rubble.stand?.(somebody)
        let steps = 0
        for (let s = 0; s < 150; s++) {
          await run(rubble, 1, 1 / 60, 10)
          for (const b of await bodiesOf(rubble, slabs.length)) { if (inside(b, feet)) steps++ }
        }
        const last = (await bodiesOf(rubble, slabs.length)).filter((b) => b.alive)
        const lie = last.map((b) => Math.min(...corners(b).map((c) => c[1])) - 10), far = Math.max(...last.slice(0, 2).map((b) => Math.hypot(b.pos[0], b.pos[2])))
        return { rubble, steps, far, lie }
      }
      const alone = await through(null), met = await through(feet)
      // Then they walk 30 cells on, into a box that has long been asleep.
      const asleep = await createAvbdRubble(device, 'rgba16float', undefined, () => 10)
      asleep.spawnBurst([0, 30, 0], 4, 1, 10, undefined, { seed: 6 })
      place(asleep, [{ pos: [20, 11.6, 0.5], half: [2, 1.5, 2] }])
      await run(asleep, 90, 1 / 60, 10)
      const [lay] = await bodiesOf(asleep, 1)
      let trod = 0
      for (let s = 0; s < 90; s++) {
        const at = [Math.min(30, s * 0.5), 10, 0]
        asleep.stand?.(at)
        await run(asleep, 1, 1 / 60, 10)
        if (inside((await bodiesOf(asleep, 1))[0], at)) trod++
      }
      const [moved] = await bodiesOf(asleep, 1)
      out.person = { alone: alone.steps, met: met.steps, far: met.far, lie: met.lie, slept: lay.sleep, trod, moved: Math.hypot(moved.pos[0] - 20, moved.pos[2] - 0.5) }
      alone.rubble.dispose(); met.rubble.dispose(); asleep.dispose()
    }

    // 1c. Real Wasm core: ground fill speed (< 1 ms per blast across fresh sectors on /city slope with fresh crater),
    //     fresh crater landing, and `refresh(box)` waking & dropping sleeping boxes when a crater opens beneath them.
    {
      const { instance } = await WebAssembly.instantiateStreaming(fetch('/page/core.wasm'), {})
      const core = instance.exports
      const tellBlast = (x, y, z, r) => {
        const words = new Int32Array([0, x, y, z, r, 0])
        const room = core.edits_room(words.length)
        new Int32Array(core.memory.buffer, room, words.length).set(words)
        core.world_edit(-1)
      }
      const fillTile = (x0, z0, step, n, fromY, dst) => {
        const ptr = core.rubble_tile(x0, z0, step, n, fromY, 96, 64)
        dst.set(new Float32Array(core.memory.buffer, ptr, n * n))
      }
      const cx = 60, cz = 1820
      const gy = core.ground_at(cx, cz)
      // Timing: warm up Wasm/JS tiers, then time 5 fresh-crater bursts stepping across fresh sectors down the slope.
      const rubble = await createAvbdRubble(device, 'rgba16float', undefined, { fillTile })
      rubble.spawnBurst([cx, gy + 4, cz], 16, 160, gy, [0.5, 0.45, 0.4], { seed: 21 })
      rubble.spawnBurst([cx + 20, core.ground_at(cx + 20, cz) + 4, cz], 16, 160, gy, [0.5, 0.45, 0.4], { seed: 22 })
      const times = []
      for (let k = 0; k < 5; k++) {
        const bx = cx + (k + 1) * 64, bz = cz + (k + 1) * 64, bg = core.ground_at(bx, bz)
        tellBlast(bx, bg, bz, 22)
        const t0 = performance.now()
        rubble.spawnBurst([bx, bg + 4, bz], 16, 160, bg, [0.5, 0.45, 0.4], { seed: 30 + k })
        times.push(performance.now() - t0)
      }
      times.sort((a, b) => a - b)
      const sectorsBuilt = core.core_mem_stat(6)
      rubble.dispose()

      // Fresh crater in play: core already holds the blast edit when spawnBurst runs -> boxes settle inside the crater.
      core.world_forget()
      const cx2 = 1280 + 70, cz2 = 800 + 70 // flat street crossing
      const gy2 = core.ground_at(cx2, cz2)
      tellBlast(cx2, gy2, cz2, 22)
      const rCrater = await createAvbdRubble(device, 'rgba16float', undefined, { fillTile })
      const nc = rCrater.spawnBurst([cx2, gy2 + 4, cz2], 12, 160, gy2, [0.5, 0.45, 0.4], { seed: 41, speedScale: 0.45 })
      await run(rCrater, 240, 1 / 60, gy2)
      const cBodies = (await bodiesOf(rCrater, nc)).filter((b) => b.alive && Math.hypot(b.pos[0] - cx2, b.pos[2] - cz2) <= 14)
      const inCrater = cBodies.filter((b) => Math.min(...corners(b).map((c) => c[1])) < gy2 - 3).length
      const hoveringCrater = cBodies.filter((b) => Math.min(...corners(b).map((c) => c[1])) > gy2 - 1).length
      rCrater.dispose()

      // Refresh after deferred edit (Cleave cut or second blast under sleeping rubble).
      core.world_forget()
      const rRef = await createAvbdRubble(device, 'rgba16float', undefined, { fillTile })
      rRef.spawnBurst([cx2, gy2 + 4, cz2], 4, 8, gy2, undefined, { seed: 42 })
      place(rRef, [
        { pos: [cx2 - 2, gy2 + 2.5, cz2], half: [1.5, 1.0, 1.5] },
        { pos: [cx2 + 2, gy2 + 2.5, cz2], half: [1.5, 1.0, 1.5] },
        { pos: [cx2, gy2 + 2.5, cz2 - 2], half: [1.5, 1.0, 1.5] },
        { pos: [cx2, gy2 + 2.5, cz2 + 2], half: [1.5, 1.0, 1.5] },
      ])
      await run(rRef, 120, 1 / 60, gy2) // settle & sleep on intact street
      const beforeSleep = (await bodiesOf(rRef, 4)).map((b) => ({ y: b.pos[1], sleep: b.sleep }))
      tellBlast(cx2, gy2, cz2, 22)
      rRef.refresh([cx2 - 60, gy2 - 60, cz2 - 60, cx2 + 60, gy2 + 60, cz2 + 60])
      await run(rRef, 180, 1 / 60, gy2)
      const afterDrop = (await bodiesOf(rRef, 4)).map((b) => b.pos[1])
      rRef.dispose()
      core.world_forget()

      out.core = {
        medianMs: times[2],
        maxMs: times[4],
        sectorsBuilt,
        craterNear: cBodies.length,
        inCrater,
        hoveringCrater,
        beforeY: Math.min(...beforeSleep.map((b) => b.y)),
        beforeSleepMin: Math.min(...beforeSleep.map((b) => b.sleep)),
        afterDropMax: Math.max(...afterDrop),
        gy2,
      }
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
    // 6. As it is drawn, by night: a dozen chunks, cold and hot, then under a lamp.
    {
      const { DEPTH } = await import('/probe/gpu.ts')
      const { LIGHTS_BYTES } = await import('/page/lights.ts')
      const { GLOBALS_BYTES } = await import('/page/march.ts')
      const SIZE = 256
      const colour = device.createTexture({ size: [SIZE, SIZE], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const depth = device.createTexture({ size: [SIZE, SIZE], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
      const sun = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      const lights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const march = { globals, sun: { all: sun.createView({ dimension: '2d-array' }) }, localLights: { buffer: lights } }
      const rubble = await createAvbdRubble(device, 'rgba16float', march)
      rubble.light([0, 1, 0], 0)
      const e = Math.SQRT1_2, view = { eye: [0, 60, 40], forward: [0, -e, -e], right: [1, 0, 0], up: [0, e, -e], tanHalf: 0.5 }
      const half16 = (h) => { const x = (h >> 10) & 31, m = h & 1023; return (h & 0x8000 ? -1 : 1) * (x ? 2 ** (x - 15) * (1 + m / 1024) : m * 2 ** -24) }
      const drawn = async (heat) => {
        rubble.spawnBurst([0, 30, 0], 2, 12, 10, undefined, { seed: 3 })
        place(rubble, Array.from({ length: 12 }, (_, k) => ({ pos: [(k % 4) * 11 - 16.5, 20, Math.floor(k / 4) * 11 - 11], half: [3.6, 2.4, 3.6], heat })))
        const back = device.createBuffer({ size: SIZE * SIZE * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: colour.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }], depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } })
        rubble.draw(pass, view, undefined, 1)
        pass.end()
        enc.copyTextureToBuffer({ texture: colour }, { buffer: back, bytesPerRow: SIZE * 8 }, [SIZE, SIZE])
        device.queue.submit([enc.finish()])
        await back.mapAsync(GPUMapMode.READ)
        const px = new Uint16Array(back.getMappedRange().slice(0))
        back.destroy()
        rubble.clear()
        const luma = []
        for (let i = 0; i < px.length; i += 4) luma.push(half16(px[i + 3]) > 0.5 ? 0.2126 * half16(px[i]) + 0.7152 * half16(px[i + 1]) + 0.0722 * half16(px[i + 2]) : -1)
        return luma
      }
      const mean = (l) => { const on = l.filter((v) => v >= 0); return on.reduce((t, v) => t + v, 0) / on.length }
      const cold = await drawn(0), hot = await drawn(0.6)
      const over = hot.map((v, i) => (cold[i] >= 0 && v >= 0 ? v - cold[i] : -1)).filter((v) => v >= 0)
      const lamp = new Float32Array(LIGHTS_BYTES / 4), lampU = new Uint32Array(lamp.buffer)
      lamp.set([-64, -64, 1 / 16, 0], 0)
      lampU.set([1, 2, 0, 0], 4)
      lampU.fill(1, 8, 8 + 128)
      lamp.set([0, 60, 0, 1 / (120 * 120), 0, -1, 0, -2, 14, 11, 7, 1, 1 / 900, 0, 0, 0], 8 + 128)
      device.queue.writeBuffer(lights, 0, lamp)
      out.look = { pixels: over.length, glowing: over.filter((v) => v > 0.05).length / over.length, dark: mean(cold), lit: mean(await drawn(0)) }
      rubble.dispose()
      for (const t of [colour, depth, sun, globals, lights]) t.destroy()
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
  check(result.wall.alive === 10 && result.wall.inside === 0 && result.wall.atFoot >= 9,
    `wall: boxes thrown at a tall building bounce off and rest at its foot, not inside: ${result.wall.alive}/10 alive, ${result.wall.inside} inside, ${result.wall.atFoot} at foot`)
  check(result.roof.alive === result.roof.n && result.roof.inside === 0 && result.roof.onRoof >= 5 && result.roof.onStreet >= 20,
    `roof: boxes thrown at a low building all survive at its foot or on its roof, not inside: ${result.roof.alive}/${result.roof.n} alive, ${result.roof.inside} inside, ${result.roof.onRoof} on roof, ${result.roof.onStreet} on street`)
  const who = result.person
  check(who.alone >= 5 && who.met === 0, `of two slabs that come down on somebody and two boxes thrown at them none is ever inside the body (${who.met} box-steps; with nobody there ${who.alone})`)
  check(who.far < 40 && who.lie.length === 4 && who.lie.every((v) => Math.abs(v) < 4.5), `pushed off, they come down beside them and are not thrown: the two slabs lie within ${who.far.toFixed(0)} cells, their lowest corners above the road by ${who.lie.map((v) => v.toFixed(1)).join(', ')}`)
  check(who.slept > 0.3 && who.trod === 0 && who.moved > 3, `somebody who walks into a box asleep on the road pushes it aside (${who.moved.toFixed(1)} cells), and never stands in it (${who.trod} steps)`)
  check(result.core.medianMs < 1.0 && result.core.sectorsBuilt === 0,
    `rubble_tile speed: median ${result.core.medianMs.toFixed(2)} ms (max ${result.core.maxMs.toFixed(2)} ms, limit < 1.0 ms), ${result.core.sectorsBuilt} sectors built`)
  check(result.core.craterNear >= 10 && result.core.inCrater >= result.core.craterNear * 0.7 && result.core.hoveringCrater <= 2,
    `live crater: ${result.core.inCrater} of ${result.core.craterNear} near-center boxes landed inside crater, ${result.core.hoveringCrater} hovering`)
  check(result.core.beforeSleepMin > 0.3 && result.core.afterDropMax < result.core.gy2 - 5,
    `crater refresh: sleepers (sleep ${result.core.beforeSleepMin.toFixed(2)}, y ${result.core.beforeY.toFixed(1)}) woke and dropped into new crater (max y ${result.core.afterDropMax.toFixed(1)} vs street ${result.core.gy2})`)
  check(result.fast.topY > result.fast.underY + 1.5, `a box falling at 150 cells/s stops on the one under it: y ${result.fast.topY.toFixed(2)} over ${result.fast.underY.toFixed(2)}`)
  check(result.fast.bounce > 5, `a box falling at 150 cells/s onto the ground bounces: up to ${result.fast.bounce.toFixed(1)} cells/s`)
  check(result.stack.tilt < 3 && result.stack.drift < 0.5 && result.stack.y > 12.5,
    `a box lying flat on another stays flat and put: turned ${result.stack.tilt.toFixed(2)} degrees, slid ${result.stack.drift.toFixed(2)} cells, y ${result.stack.y.toFixed(2)}`)
  check(result.stack.sleepTop > 0.3 && result.stack.sleepUnder > 0.3, `both boxes of the stack fall asleep: ${result.stack.sleepTop.toFixed(2)}, ${result.stack.sleepUnder.toFixed(2)}`)
  check(result.frozen === 60, `time stopped moves nothing: y ${result.frozen} (was 60)`)
  check(result.life.left === 0 && result.life.count === 0, `after its life a burst is gone: ${result.life.left} boxes left, ${result.life.count} stepped and drawn`)
  const look = result.look
  check(look.pixels > 5000 && look.glowing > 0.02 && look.glowing < 0.35, `a hot chunk glows in patches, not all over or as a box of bright wire: ${(look.glowing * 100).toFixed(0)}% of ${look.pixels} pixels`)
  check(look.lit > look.dark * 1.5, `by night a lamp lights a chunk: ${look.dark.toFixed(3)} without, ${look.lit.toFixed(3)} with`)
} catch (e) {
  failures.push(String(e))
}

await finish('rubble-ground')
