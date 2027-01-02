// Real draws, real velocity textures (#1682). The wheels pass (engine/page/wheels.ts) and the people pass
// (engine/page/people.ts) are drawn on the GPU into a colour target and the march's rg16float velocity target, and
// what they wrote is read back:
//   - A shop sign seen during a camera slide must move with the wall despite its depth bias.
//   - A wheel spinning on a parked car, seen down its axle: every pixel's motion must be the rotation about the hub by
//     the roll the wheel turned through (no injected velocity), the fixed brake caliper must stay still, a sideways
//     camera move must add the hub's own shift, a teleport must reset to the (2, 2) no-history sentinel, and the
//     history must come back the frame after.
//   - A figure walking in place, seen from its side: its swinging limbs must carry motion although its root does not
//     move, the previous frame reprojected through that motion must match the new frame better than without it, and a
//     teleport must reset it.
// Before #1682 both passes wrote zero motion for these pixels (the wheel reused this frame's roll for the last one, the
// figure only had its root's yaw and position).
//
//   node engine/test/temporal-velocity.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [320, 240], dpr: 1 })
  await page.route('**/temporal-velocity', (r) => r.fulfill({
    contentType: 'text/html',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>Temporal velocity</title>',
  }))
  await page.goto(`${url}/temporal-velocity`)

  const result = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const { VELOCITY_FORMAT, GLOBALS_BYTES, PANES_FORMAT } = await import('/page/march.ts')
    const { wheels } = await import('/page/wheels.ts')
    const { people } = await import('/page/people.ts')
    const { SunMaps, setSunSide } = await import('/page/sun.ts')
    const { LIGHTS_BYTES } = await import('/page/lights.ts')
    const gpu = await openGpu()
    const { device } = gpu
    const info = gpu.adapter?.info ?? {}
    device.pushErrorScope('validation')
    const W = 128, H = 128
    const size = [W, H]
    const tex = (format) => device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING })
    const colour = tex('rgba8unorm'), velocity = tex(VELOCITY_FORMAT), depth = tex('depth32float')
    const half = (h) => {
      const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023
      return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15)
    }
    /** Draws `record` into fresh colour and velocity targets and reads both back: rgb per pixel, velocity in pixels. */
    const draw = async (record) => {
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({
        colorAttachments: [colour, velocity].map((t) => ({ view: t.createView(), loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' })),
        depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      })
      record(pass)
      pass.end()
      const out = device.createBuffer({ size: W * H * 12, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      enc.copyTextureToBuffer({ texture: colour }, { buffer: out, bytesPerRow: W * 4 }, size)
      enc.copyTextureToBuffer({ texture: velocity }, { buffer: out, offset: W * H * 4, bytesPerRow: W * 4 }, size)
      enc.copyTextureToBuffer({ texture: depth, aspect: 'depth-only' }, { buffer: out, offset: W * H * 8, bytesPerRow: W * 4 }, size)
      device.queue.submit([enc.finish()])
      await out.mapAsync(GPUMapMode.READ)
      const raw = out.getMappedRange()
      const rgb = new Uint8Array(raw.slice(0, W * H * 4))
      const v16 = new Uint16Array(raw.slice(W * H * 4, W * H * 8))
      const depthOut = new Float32Array(raw.slice(W * H * 8))
      out.unmap(); out.destroy()
      const vel = new Float32Array(W * H * 2), raw2 = new Float32Array(W * H * 2)
      for (let i = 0; i < W * H; i++) {
        const vx = half(v16[2 * i]), vy = half(v16[2 * i + 1])
        raw2[2 * i] = vx; raw2[2 * i + 1] = vy
        vel[2 * i] = vx * W; vel[2 * i + 1] = vy * H
      }
      const covered = new Uint8Array(W * H)
      for (let i = 0; i < W * H; i++) covered[i] = rgb[4 * i + 3] > 0 ? 1 : 0
      return { rgb, vel, raw: raw2, covered, depth: depthOut }
    }
    const sentinel = (f, i) => f.raw[2 * i] === 2 && f.raw[2 * i + 1] === 2
    /** Mean colour error of `prev` fetched through each covered pixel's motion against `cur`, with and without it. */
    const reproject = (prev, cur) => {
      let withVel = 0, without = 0, n = 0, ghosts = 0, ghostsWithout = 0
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x
        if (!cur.covered[i] || sentinel(cur, i)) continue
        const px = Math.round(x + cur.vel[2 * i]), py = Math.round(y + cur.vel[2 * i + 1])
        const j = px >= 0 && py >= 0 && px < W && py < H ? py * W + px : -1
        const err = (k) => k < 0 || !prev.covered[k] ? 255 : (Math.abs(prev.rgb[4 * k] - cur.rgb[4 * i]) + Math.abs(prev.rgb[4 * k + 1] - cur.rgb[4 * i + 1]) + Math.abs(prev.rgb[4 * k + 2] - cur.rgb[4 * i + 2])) / 3
        const e1 = err(j), e0 = err(i)
        withVel += e1; without += e0; n++
        if (j < 0 || !prev.covered[j]) ghosts++
        if (!prev.covered[i]) ghostsWithout++
      }
      return { withVel: withVel / Math.max(1, n), without: without / Math.max(1, n), n, ghosts, ghostsWithout }
    }
    const basis = (forward) => {
      const f = forward.map((v) => v / Math.hypot(...forward))
      const up0 = [0, 1, 0], d = f[1]
      let up = [up0[0] - d * f[0], up0[1] - d * f[1], up0[2] - d * f[2]]
      const ul = Math.hypot(...up); up = up.map((v) => v / ul)
      const right = [up[1] * f[2] - up[2] * f[1], up[2] * f[0] - up[0] * f[2], up[0] * f[1] - up[1] * f[0]]
      return { forward: f, up, right }
    }
    const project = (view, p) => {
      const d = [p[0] - view.eye[0], p[1] - view.eye[1], p[2] - view.eye[2]]
      const z = d[0] * view.forward[0] + d[1] * view.forward[1] + d[2] * view.forward[2]
      const x = (d[0] * view.right[0] + d[1] * view.right[1] + d[2] * view.right[2]) / (view.tanHalf * (W / H) * z)
      const y = (d[0] * view.up[0] + d[1] * view.up[1] + d[2] * view.up[2]) / (view.tanHalf * z)
      return [(x * 0.5 + 0.5) * W, (0.5 - y * 0.5) * H]
    }
    const temporal = (prevView) => ({ ndcJitter: [0, 0], prevView, prevAspect: W / H, writeVelocity: true })
    const target = { size, format: 'rgba8unorm' }

    // The sign sits on a wall at z=24. Its depth is pulled forward to avoid
    // z-fighting, but a three-cell slide must produce exactly 16 pixels of motion.
    const { createStorefrontSigns } = await import('/page/storefront-signs.ts')
    const signs = await createStorefrontSigns(device, target.format, {
      slotW: 32, slotH: 16, rows: 1,
      painter: { async paint({ w, h }) {
        const canvas = new OffscreenCanvas(w, h)
        canvas.getContext('2d').fillRect(0, 0, w, h)
        return canvas.transferToImageBitmap()
      } },
    })
    const at = [0, 0, 24]
    signs.sync([{ id: 'test', title: 'Test', kind: 'fascia', at, hu: [8, 0, 0], hv: [0, 3, 0],
      normal: [0, 0, -1], both: true, style: { glow: false } }])
    await Promise.resolve() // atlas upload
    const signView = { ...basis([0, 0, 1]), eye: [0, 0, 0], tanHalf: 0.5 }
    const lastView = { ...signView, eye: [-3, 0, 0] }
    signs.prepare(target, signView, [0, 0, -1], 1, 0, null, temporal(lastView))
    const sign = await draw(pass => signs.record(pass))
    const slide = project(lastView, at)[0] - project(signView, at)[0]
    const signOut = { pixels: 0, minDepth: 1, maxError: 0 }
    for (let i = 0; i < W * H; i++) {
      if (!sign.covered[i]) continue
      signOut.pixels++
      signOut.minDepth = Math.min(signOut.minDepth, sign.depth[i])
      signOut.maxError = Math.max(signOut.maxError, Math.hypot(sign.vel[i * 2] - slide, sign.vel[i * 2 + 1]))
    }
    // A glazed sash and its virtual room move together for pure camera rotation.
    // With real translation their different depths require independent motion.
    signs.sync([], { data: new Float32Array([
      ...at, -10,  8, 0, 0, 1,  0, 8, 0, 0,  0, 0, -1, 0,  16, 12, 16, 250,
    ]) })
    const turn = { ...signView, ...basis([0.04, 0, 1]) }
    const sash = prev => {
      signs.prepare(target, signView, [0, 0, -1], 1, 0, null, temporal(prev))
      return draw(pass => signs.record(pass))
    }
    const translating = await sash(lastView), turning = await sash(turn), stopped = await sash(signView)
    const pane = { pixels: 0, turnError: 0, stopError: 0 }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x
      // Only the glass, identified by the parallax rejection during the slide.
      if (!translating.covered[i] || !sentinel(translating, i)) continue
      pane.pixels++
      const p = [((x + 0.5) / W - 0.5) * at[2], (0.5 - (y + 0.5) / H) * at[2], at[2]]
      const [tx, ty] = project(turn, p)
      pane.turnError = Math.max(pane.turnError,
        Math.hypot(turning.vel[2 * i] - (tx - x - 0.5), turning.vel[2 * i + 1] - (ty - y - 0.5)))
      pane.stopError = Math.max(pane.stopError, Math.hypot(stopped.vel[2 * i], stopped.vel[2 * i + 1]))
    }
    signOut.pane = pane
    signs.destroy()

    // ── An isolated spinning wheel ──
    const lights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const wheel = await wheels(device, 'rgba8unorm', lights)
    wheel.light([0.3, 0.8, 0.5], 1, 1)
    const FEET = [
      { at: [37.87, 3.55, 3.56], reach: 5.5, steers: true, drives: false },
      { at: [37.87, 3.55, 18.86], reach: 5.5, steers: true, drives: false },
      { at: [10.02, 3.55, 3.56], reach: 5.5, steers: false, drives: true },
      { at: [10.02, 3.55, 18.86], reach: 5.5, steers: false, drives: true },
    ]
    // San Francisco's coordinates, where an f32 is 0.06 cells apart: everything sent to the GPU must be anchored.
    const car = { id: 7, pos: [516000, 20, 664000], rot: [0, 0, 0, 1], size: [47, 18, 23], low: [0, 0, 0], bornLow: [0, 0, 0],
      bornCom: [23.5, 9, 11.5], front: 0, steerLimit: 0.54, topSpeed: 420, feet: FEET, hasFine: true, fwdSpeed: 0 }
    const ground = () => car.pos[1]
    let inst = null
    const write = device.queue.writeBuffer
    device.queue.writeBuffer = function (buffer, offset, data, ...rest) {
      if (buffer.label === 'wheels-instances') inst = Float32Array.from(data.subarray(rest[0] ?? 0, (rest[0] ?? 0) + 32))
      return write.call(this, buffer, offset, data, ...rest)
    }
    for (let i = 0; i < 30; i++) wheel.step(1 / 60, [car], ground)
    const look = { eye: [car.pos[0], car.pos[1] + 200, car.pos[2]], ...basis([0, -1, 0.001]), tanHalf: 0.5 }
    wheel.prepare(target, look)
    device.queue.writeBuffer = write
    const anchor = look.eye.map((v) => Math.floor(v / 64) * 64)
    const hub = [inst[0] + anchor[0], inst[1] + anchor[1], inst[2] + anchor[2]]
    const axle = [inst[12], inst[13], inst[14]]
    const radius = inst[3]
    // Down the axle from outside the car, far enough that the tyre fills about half the picture.
    const sideOut = Math.sign((hub[0] - car.pos[0] - 23.5) * axle[0] + (hub[2] - car.pos[2] - 11.5) * axle[2]) || 1
    const back = radius * 4.2
    const wheelView = (shift = 0) => {
      const b = basis(axle.map((v) => -v * sideOut))
      const eye = [hub[0] + axle[0] * sideOut * back + b.right[0] * shift, hub[1] + axle[1] * sideOut * back + b.right[1] * shift, hub[2] + axle[2] * sideOut * back + b.right[2] * shift]
      return { eye, ...b, tanHalf: 0.5 }
    }
    // Sunlit from over the camera's shoulder, so the spokes, lettering and rotor show in the colour picture.
    wheel.light([axle[0] * sideOut * 0.6 + 0.3, 0.7, axle[2] * sideOut * 0.6 + 0.2], 1, 1, [1, 0.95, 0.88, 2.5], [0.35, 0.37, 0.42, 1])
    const state = wheel.state.get(car.id).wheels[0]
    const view0 = wheelView()
    const dt = 1 / 60
    // Rolling at 4 m/s on the spot: a fifth of a radian a frame.
    car.fwdSpeed = 0.2 * Math.max(1.5, radius) / dt
    const roll0 = state.roll
    wheel.step(dt, [car], ground)
    const spin = state.roll - roll0
    const drawWheel = async (view, prev) => {
      if (!wheel.prepare(target, view, temporal(prev))) return null
      return draw((pass) => wheel.record(pass))
    }
    // First drawn frame after a teleport: the wheels' history is reset.
    car.pos = [car.pos[0] + 300, car.pos[1], car.pos[2]]
    hub[0] += 300
    wheel.step(dt, [car], ground)
    const fresh = await drawWheel(wheelView(), wheelView())
    const turned = state.roll
    wheel.step(dt, [car], ground)
    const rotation = state.roll - turned
    const cur = await drawWheel(wheelView(), wheelView())
    void spin; void view0
    // Each covered pixel against the rotation about the hub's projection by the roll turned (either sense).
    const h = project(wheelView(), hub)
    const rotErr = (frame, angle) => {
      let err = 0, mag = 0, n = 0, still = 0, moving = 0
      const c = Math.cos(angle), s = Math.sin(angle)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x
        if (!frame.covered[i] || sentinel(frame, i)) continue
        const rx = x + 0.5 - h[0], ry = y + 0.5 - h[1]
        const r = Math.hypot(rx, ry)
        if (r < 6) continue
        const ex = c * rx - s * ry - rx, ey = s * rx + c * ry - ry
        const e = Math.hypot(ex, ey)
        const got = Math.hypot(frame.vel[2 * i], frame.vel[2 * i + 1])
        if (got < 0.15 * e) { still++; continue }
        moving++
        err += Math.hypot(frame.vel[2 * i] - ex, frame.vel[2 * i + 1] - ey); mag += e; n++
      }
      return { err: err / Math.max(1, n), mag: mag / Math.max(1, n), n, still, moving }
    }
    const fit = [rotErr(cur, rotation), rotErr(cur, -rotation)].sort((a, b) => a.err - b.err)[0]
    let freshSentinel = 0, freshCovered = 0
    for (let i = 0; i < W * H; i++) if (fresh.covered[i]) { freshCovered++; if (sentinel(fresh, i)) freshSentinel++ }
    const wheelReproject = reproject(fresh, cur)
    // The wheel stops and the camera slides sideways 2 cells: each pixel moves by the parallax of its own depth.
    car.fwdSpeed = 0
    wheel.step(dt, [car], ground)
    const slid = await drawWheel(wheelView(2), wheelView(0))
    let slideErr = 0, slideMag = 0, slideN = 0
    for (let i = 0; i < W * H; i++) {
      if (!slid.covered[i] || sentinel(slid, i)) continue
      const d = 1 / slid.depth[i]
      const ex = 2 * W / (2 * 0.5 * (W / H) * d)
      slideErr += Math.hypot(slid.vel[2 * i] - ex, slid.vel[2 * i + 1]); slideMag += ex; slideN++
    }
    const hubExpect = [slideMag / Math.max(1, slideN), 0], hubGot = [slideErr / Math.max(1, slideN), 0], hubN = slideN
    // Moved 30 m in a frame: no wheel has history, then the next frame it does again.
    car.pos = [car.pos[0] + 300, car.pos[1], car.pos[2]]
    hub[0] += 300
    wheel.step(dt, [car], ground)
    const jumped = await drawWheel(wheelView(), wheelView())
    wheel.step(dt, [car], ground)
    const settled = await drawWheel(wheelView(), wheelView())
    const count = (f, pred) => { let n = 0; for (let i = 0; i < W * H; i++) if (f.covered[i] && pred(i)) n++; return n }
    const wheelOut = {
      radius, spinPerFrame: rotation, fit, freshSentinel, freshCovered, reproject: wheelReproject,
      hubExpect, hubGot, hubN,
      jumpedSentinel: count(jumped, (i) => sentinel(jumped, i)), jumpedCovered: count(jumped, () => true),
      settledSentinel: count(settled, (i) => sentinel(settled, i)), settledCovered: count(settled, () => true),
      covered: count(cur, () => true),
    }

    // ── A skinned carrier's held prop moving in place (`drawHandCarry` box velocity) ──
    setSunSide(512)
    const sun = new SunMaps(device, 1, [0.3, 0.8, 0.5])
    const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const panes = device.createTexture({ size, format: PANES_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING }).createView()
    const march = { globals, sun, panes: () => panes, localLights: { buffer: lights } }
    const crowd = await people(device, 'rgba8unorm', march)
    crowd.characters = { beginFrame() {}, claim: () => 'skinned', prepare: () => false, record() {}, recordAux() {}, castsOwnShadows: true }
    const handR = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 516000.5, 29, 664000.5])
    const setHandSwing = (angle) => {
      const c = Math.cos(angle), s = Math.sin(angle)
      // Pitch the hand frame forward/back and sweep its position across Z while the person's root stands still.
      handR[0] = 1; handR[1] = 0; handR[2] = 0
      handR[3] = 0; handR[4] = c; handR[5] = -s
      handR[6] = 0; handR[7] = s; handR[8] = c
      handR[9] = walker.at[0]
      handR[10] = walker.at[1] + 9 + Math.sin(angle) * 1.5
      handR[11] = walker.at[2] + Math.sin(angle) * 4.5
    }
    const walker = {
      at: [516000.5, 20, 664000.5], yaw: 0, seed: 4242, walking: 1, stride: 0.1,
      handR,
      look: {
        carry: [
          { on: 'handR', at: [0, 0, 0], size: [4.5, 6.5, 4.5], colour: '#cc5533' },
          { on: 'handR', at: [0, 3.8, 0], size: [3.2, 2.2, 3.2], colour: '#3366bb' },
        ],
      },
    }
    setHandSwing(0.0)
    crowd.from.push(() => [walker])
    // From the carrier's right, level with the prop: the hand swing moves across the picture while the root stands still.
    const personView = (shift = 0) => ({ eye: [walker.at[0] + 24, walker.at[1] + 9, walker.at[2] + shift], ...basis([-1, 0, 0]), tanHalf: 0.5 })
    const drawPerson = async (view, prev) => {
      if (!crowd.prepare(target, view, 0, true, temporal(prev))) return null
      return draw((pass) => crowd.record(pass))
    }
    const p0 = await drawPerson(personView(), personView())
    setHandSwing(0.18)
    const p1 = await drawPerson(personView(), personView())
    let moving = 0, covered = 0, maxMotion = 0, sentinels = 0
    for (let i = 0; i < W * H; i++) {
      if (!p1.covered[i]) continue
      covered++
      if (sentinel(p1, i)) { sentinels++; continue }
      const m = Math.hypot(p1.vel[2 * i], p1.vel[2 * i + 1])
      maxMotion = Math.max(maxMotion, m)
      if (m > 0.3) moving++
    }
    const firstSentinel = count(p0, (i) => sentinel(p0, i)), firstCovered = count(p0, () => true)
    const walkReproject = reproject(p0, p1)
    // The camera slides 1.5 cells as the hand swing goes on.
    setHandSwing(0.36)
    const p2 = await drawPerson(personView(1.5), personView(0))
    const slideReproject = reproject(p1, p2)
    // Teleported 30 m: no history for any box; then it comes back.
    walker.at = [walker.at[0], walker.at[1], walker.at[2] + 300]
    setHandSwing(0.45)
    const p3 = await drawPerson(personView(), personView())
    setHandSwing(0.60)
    const p4 = await drawPerson(personView(), personView())
    // Changing prop box topology keeps boxCount equal (2) while altering carry dimensions/colours: box history must invalidate
    // cleanly onto root motion (0 px on a still root) rather than smearing mismatched boxes.
    walker.look = {
      carry: [
        { on: 'handR', at: [0, 0, 0], size: [4.5, 6.5, 4.5], colour: '#cc5533' },
        { on: 'handR', at: [0, 3.8, 0], size: [3.2, 2.2, 3.2], colour: '#3366bb' },
      ],
    }
    await drawPerson(personView(), personView())
    await drawPerson(personView(), personView())
    walker.look = {
      carry: [
        { on: 'handR', at: [0, 0, 0], size: [4.5, 6.5, 4.5], colour: '#3366bb' },
        { on: 'handR', at: [0, 3.8, 0], size: [3.2, 2.2, 3.2], colour: '#cc5533' },
      ],
    }
    const pTopo = await drawPerson(personView(), personView())
    let topoMaxMotion = 0
    for (let i = 0; i < W * H; i++) {
      if (!pTopo.covered[i] || sentinel(pTopo, i)) continue
      topoMaxMotion = Math.max(topoMaxMotion, Math.hypot(pTopo.vel[2 * i], pTopo.vel[2 * i + 1]))
    }
    // Removing all sources clears history immediately, so reattaching the same seed starts fresh with sentinels.
    crowd.from.length = 0
    await drawPerson(personView(), personView())
    crowd.from.push(() => [walker])
    setHandSwing(0.75)
    const pReattach = await drawPerson(personView(), personView())
    const personOut = {
      covered, moving, maxMotion, sentinels, firstSentinel, firstCovered, walk: walkReproject, slide: slideReproject,
      jumpedSentinel: count(p3, (i) => sentinel(p3, i)), jumpedCovered: count(p3, () => true),
      settledSentinel: count(p4, (i) => sentinel(p4, i)), settledCovered: count(p4, () => true),
      topoMaxMotion, topoCovered: count(pTopo, () => true),
      reattachSentinel: count(pReattach, (i) => sentinel(pReattach, i)), reattachCovered: count(pReattach, () => true),
    }
    const error = (await device.popErrorScope())?.message
    device.destroy()
    return { adapter: `${info.vendor ?? '?'} ${info.architecture ?? ''} ${info.description ?? ''}`.trim(), wheel: wheelOut, person: personOut, sign: signOut, error }
  })

  const { wheel: w, person: p } = result
  console.log(`  adapter: ${result.adapter}`)
  console.log(`  wheel: ${JSON.stringify(w)}`)
  console.log(`  person: ${JSON.stringify(p)}`)
  check(!result.error, result.error ?? 'sign, wheel and people velocity passes validate')
  const { pixels, minDepth, maxError } = result.sign
  check(pixels > 2400 && minDepth > 1 / 24 && maxError < 0.02,
    `a wall sign keeps its depth bias without sliding across the wall (${pixels} px, depth ${minDepth.toFixed(5)}, max motion error ${maxError.toFixed(4)} px)`)
  check(w.covered > 2000, `the wheel fills ${w.covered} pixels seen down its axle`)
  const { pane } = result.sign
  check(pane.pixels > 1000 && pane.turnError < 0.02 && pane.stopError < 0.002,
    `glass rejects parallax, tracks a turn and settles (${pane.pixels} px, turn error ${pane.turnError.toFixed(4)} px, stop ${pane.stopError.toFixed(4)} px)`)
  check(w.freshCovered > 2000 && w.freshSentinel === w.freshCovered, `a wheel's first frame after a reset writes the no-history sentinel (${w.freshSentinel} of ${w.freshCovered})`)
  check(w.fit.n > 1500 && w.fit.mag > 2 && w.fit.err < 0.1 * w.fit.mag,
    `a spinning wheel's motion is its rotation about the hub: ${w.fit.n} px, mean ${w.fit.mag.toFixed(2)} px expected, mean error ${w.fit.err.toFixed(3)} px (spin ${w.spinPerFrame.toFixed(3)} rad)`)
  check(w.fit.still > 20 && w.fit.still < 0.3 * (w.fit.still + w.fit.moving),
    `the fixed caliper and shield stay still while the rest turns (${w.fit.still} still, ${w.fit.moving} moving)`)
  // A tyre lit by a fixed sun shades by where it is on screen, not by which part of it is there, so its colour is no
  // measure of the motion: what is measured is that the motion lands each pixel back on the wheel last frame.
  check(w.reproject.n > 2000 && w.reproject.ghosts < 0.02 * w.reproject.n,
    `the wheel's motion fetches last frame's wheel for all but ${w.reproject.ghosts} of ${w.reproject.n} pixels (rim rounding)`)
  check(w.hubN > 2000 && w.hubExpect[0] > 2 && w.hubGot[0] < 0.02 * w.hubExpect[0],
    `a camera slide moves each wheel pixel by its depth's parallax (mean ${w.hubExpect[0].toFixed(2)} px, mean error ${w.hubGot[0].toFixed(3)} px)`)
  check(w.jumpedCovered > 2000 && w.jumpedSentinel === w.jumpedCovered && w.settledSentinel === 0 && w.settledCovered > 2000,
    `a 30 m jump resets every wheel pixel to the sentinel (${w.jumpedSentinel}/${w.jumpedCovered}) and history returns the next frame (${w.settledSentinel} left)`)
  check(p.firstCovered > 300 && p.firstSentinel === p.firstCovered, `a carried prop's first frame writes the no-history sentinel (${p.firstSentinel} of ${p.firstCovered})`)
  check(p.covered > 300 && p.sentinels === 0 && p.moving > 0.1 * p.covered && p.maxMotion > 1,
    `a carried prop swinging in place moves on screen though its root stands still (${p.moving} of ${p.covered} px over 0.3 px, most ${p.maxMotion.toFixed(2)} px)`)
  check(p.walk.withVel < 0.8 * p.walk.without && p.walk.ghosts <= p.walk.ghostsWithout,
    `the prop's last frame fetched through its motion matches better (${p.walk.withVel.toFixed(1)} vs ${p.walk.without.toFixed(1)} mean error; ${p.walk.ghosts} vs ${p.walk.ghostsWithout} pixels landing off the prop)`)
  check(p.slide.withVel < 0.6 * p.slide.without,
    `with the camera sliding too (${p.slide.withVel.toFixed(1)} vs ${p.slide.without.toFixed(1)} mean error)`)
  check(p.jumpedCovered > 300 && p.jumpedSentinel === p.jumpedCovered && p.settledSentinel === 0 && p.settledCovered > 300,
    `a 30 m jump resets the prop to the sentinel (${p.jumpedSentinel}/${p.jumpedCovered}) and its history returns the next frame (${p.settledSentinel} left)`)
  check(p.topoCovered > 300 && p.topoMaxMotion < 0.05,
    `changing prop box topology invalidates mismatched box history onto still root motion (max ${p.topoMaxMotion.toFixed(3)} px)`)
  check(p.reattachCovered > 300 && p.reattachSentinel === p.reattachCovered,
    `clearing all people sources drops stale history before reattach (${p.reattachSentinel}/${p.reattachCovered})`)
} catch (e) {
  check(false, String(e?.stack ?? e))
}
await finish('temporal-velocity')
