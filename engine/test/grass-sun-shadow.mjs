// Grass samples the march's sun map from the march's 64-cell anchor, not grass's 512-cell tile anchor (#407 C21,
// #414 S2). Draws engine/page/grass.ts directly on a bare WebGPU page with a known sun shadow map and checks:
//   1. Reference at x mod 512 = 30 (grass and march anchors coincide): a shadow edge along x = eye.x darkens the
//      left half of the lawn while the right half stays sunlit.
//   2. Far offset at x mod 512 = 478 (44.8 m between grass anchor 0 and march anchor 448): the same shadow edge
//      still darkens the left half of the lawn instead of falling outside the sun-map window and turning sunlit.
//   3. Mid-tile offset at x mod 512 = 158 (12.8 m between anchors, still inside level 0's reach): a sunlit lawn
//      with shadow 12.8 m east stays bright instead of sampling the shadow 12.8 m away.
//   4. At night (#2591) the lawn takes the town's light, as the ground does: a tuft on a lit pavement was a black hole.
//
//   node engine/test/grass-sun-shadow.mjs
import { start } from './kit.mjs'

const { url, page: openPage, check, finish } = await start()

try {
  const page = await openPage({ size: [320, 180], dpr: 1 })
  await page.route('**/probe-grass-sun-shadow', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-grass-sun-shadow`)

  const r = await page.evaluate(async () => {
    const { openGpu, depthFor } = await import('/probe/gpu.ts')
    const { createGrass } = await import('/page/grass.ts')
    const { GLOBALS_BYTES, MAX_LEVELS } = await import('/page/march.ts')
    const { SUN_SIDE } = await import('/page/sun.ts')

    const { device } = await openGpu()
    const FORMAT = 'rgba16float'
    const SIZE = [256, 144]
    const colorTex = device.createTexture({
      size: SIZE,
      format: FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const depthTex = depthFor(device, SIZE)
    const to = { color: colorTex.createView(), depth: depthTex.createView(), size: SIZE, allocSize: SIZE }

    const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sunTex = device.createTexture({
      size: [SUN_SIDE, SUN_SIDE, 1],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    const sunView = sunTex.createView({ dimension: '2d-array' })
    const grass = await createGrass(device, FORMAT, { globals: globalsBuf, sun: { all: sunView } })
    grass.light([0, 1, 0], 1)
    grass.setWind(1, 0, 0)

    const bytesPerRow = Math.ceil((SIZE[0] * 8) / 256) * 256
    const readBuf = device.createBuffer({ size: bytesPerRow * SIZE[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const halfToFloat = (h) => {
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, m = h & 0x3ff
      if (e === 0) return s * (m / 1024) * 2 ** -14
      if (e === 31) return 0
      return s * (1 + m / 1024) * 2 ** (e - 15)
    }

    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
    const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l] }
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    const look = (eye, at, fovY = 60) => {
      const forward = norm(sub(at, eye)), right = norm(cross(forward, [0, 1, 0])), up = cross(right, forward)
      return { eye, forward, right, up, tanHalf: Math.tan((fovY * Math.PI) / 360) }
    }

    const sunData = new Float32Array(SUN_SIDE * SUN_SIDE)
    const uploadSunMap = (isShadowedAtWorldX) => {
      for (let wx = 0; wx < SUN_SIDE; wx++) {
        // sunlit compares `r <= d` where `d = y + sunFar + 0.35 ≈ 1000.35`: r = 2000 shadows, r = 0 is sunlit.
        const val = isShadowedAtWorldX(wx) ? 2000 : 0
        for (let wz = 0; wz < SUN_SIDE; wz++) sunData[wz * SUN_SIDE + wx] = val
      }
      device.queue.writeTexture({ texture: sunTex }, sunData, { bytesPerRow: SUN_SIDE * 4, rowsPerImage: SUN_SIDE }, [SUN_SIDE, SUN_SIDE, 1])
    }

    const gBlock = new ArrayBuffer(GLOBALS_BYTES)
    const gf = new Float32Array(gBlock), gu = new Uint32Array(gBlock)
    let day = 1
    const uploadGlobals = (view) => {
      gf.fill(0)
      const anchorX = Math.floor(view.eye[0] / 64) * 64
      const anchorY = Math.floor(view.eye[1] / 64) * 64
      const anchorZ = Math.floor(view.eye[2] / 64) * 64
      gf.set([view.eye[0] - anchorX, view.eye[1] - anchorY, view.eye[2] - anchorZ, view.tanHalf], 0)
      gf.set([...view.right, SIZE[0] / SIZE[1]], 4)
      gf.set([...view.up, 0], 8)
      gf.set(view.forward, 12)
      gu[15] = 1 // g.levels = 1
      gf.set([0, 1, 0], 16) // overhead sun
      gf[26] = day
      gf.set([1, 0, 0], 28) // sunU = +x
      gf[31] = 1000 // sunFar
      gf.set([0, 0, 1], 32) // sunV = +z
      gu[35] = 1 // sunMaps = 1
      gf[36 + 3] = 1 // level[0].scale = 1
      const sunAt = 36 + MAX_LEVELS * 20
      // With sunU = +x, sunV = +z, uv + sl.base wraps march-relative (q.x, q.z) back to world (wx, wz) mod SUN_SIDE.
      gf.set([anchorX, anchorZ], sunAt)
      for (let i = 0; i < 8; i++) gu[sunAt + 4 + i] = 0xffffffff
      const lightAt = 36 + MAX_LEVELS * 32
      gf.set([1.4 * day, 1.3 * day, 1.1 * day, 1], lightAt) // lightSun
      gf.set([0.12, 0.16, 0.24, 1].map((v, i) => (i < 3 ? v * Math.max(day, 0.05) : v)), lightAt + 4) // lightFill
      device.queue.writeBuffer(globalsBuf, 0, gBlock)
    }

    const flatGrass = () => ({ y: 0, kind: 3, grass: 1 })

    const measure = async (eyeX, isShadowedAtWorldX) => {
      uploadSunMap(isShadowedAtWorldX)
      const eye = [eyeX, 18, 60]
      const view = look(eye, [eyeX, 0, 0])
      uploadGlobals(view)
      grass.update(eye, flatGrass, { dt: 0, forceRefresh: true })
      const encoder = device.createCommandEncoder()
      const clear = encoder.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      clear.end()
      grass.draw(encoder, to, view)
      encoder.copyTextureToBuffer({ texture: colorTex }, { buffer: readBuf, bytesPerRow }, SIZE)
      device.queue.submit([encoder.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(readBuf.getMappedRange())
      let leftSum = 0, leftN = 0, rightSum = 0, rightN = 0, midSum = 0, midN = 0
      const rowStride = bytesPerRow / 2
      // Measure lit blade pixels (alpha > 0.5) cleanly away from the center shadow edge, plus a narrow center band.
      for (let y = 0; y < SIZE[1]; y++) {
        for (let x = 0; x < SIZE[0]; x++) {
          const i = y * rowStride + x * 4
          if (halfToFloat(u16[i + 3]) < 0.5) continue
          const lum = 0.2126 * halfToFloat(u16[i]) + 0.7152 * halfToFloat(u16[i + 1]) + 0.0722 * halfToFloat(u16[i + 2])
          if (x < SIZE[0] * 0.42) { leftSum += lum; leftN++ }
          else if (x > SIZE[0] * 0.58) { rightSum += lum; rightN++ }
          if (x >= SIZE[0] * 0.40 && x <= SIZE[0] * 0.60) { midSum += lum; midN++ }
        }
      }
      readBuf.unmap()
      return {
        left: leftN ? leftSum / leftN : 0,
        right: rightN ? rightSum / rightN : 0,
        leftN,
        rightN,
        mid: midN ? midSum / midN : 0,
        midN,
      }
    }

    // 1. Anchors coincide (eyeX = 30 -> grass anchor 0, march anchor 0): shadow for worldX < 30, sunlit for worldX >= 30.
    //    Use a cyclic half-plane around eyeX so wrapping mod SUN_SIDE (512) splits cleanly at eyeX.
    const halfShadow = (edge) => (wx) => (((wx - edge) % SUN_SIDE) + SUN_SIDE) % SUN_SIDE >= SUN_SIDE / 2
    const refEdge = await measure(30, halfShadow(30))

    // 2. Far offset (eyeX = 478 -> grass anchor 0, march anchor 448; 44.8 m apart): same shadow edge at worldX = 478.
    const farEdge = await measure(478, halfShadow(478))

    // 3. Mid-tile offset (eyeX = 158 -> grass anchor 0, march anchor 128; 12.8 m apart, inside level 0's 190-cell reach):
    //    center lawn around x = 158 is sunlit, while 12.8 m east (x in [240, 350]) is shadowed.
    const midClean = await measure(158, () => false)
    const midSunlit = await measure(158, (wx) => wx >= 240 && wx <= 350)

    day = 0
    const night = await measure(158, () => false)

    colorTex.destroy(); depthTex.destroy(); sunTex.destroy(); globalsBuf.destroy(); readBuf.destroy()
    return { refEdge, farEdge, midClean, midSunlit, night }
  })

  const refRatio = r.refEdge.right / Math.max(r.refEdge.left, 1e-6)
  const farRatio = r.farEdge.right / Math.max(r.farEdge.left, 1e-6)
  const midRatio = r.midSunlit.mid / Math.max(r.midClean.mid, 1e-6)

  check(
    r.refEdge.leftN > 200 && r.refEdge.rightN > 200 && refRatio > 2.5,
    `reference (x mod 512 = 30, anchors coincide): shadow edge darkens left vs right (${r.refEdge.left.toFixed(4)} vs ${r.refEdge.right.toFixed(4)}, ratio ${refRatio.toFixed(2)}x, n=${r.refEdge.leftN}/${r.refEdge.rightN})`,
  )
  check(
    r.farEdge.leftN > 200 && r.farEdge.rightN > 200 && farRatio > 2.5,
    `44.8 m offset (x mod 512 = 478): shadow edge still darkens left vs right (${r.farEdge.left.toFixed(4)} vs ${r.farEdge.right.toFixed(4)}, ratio ${farRatio.toFixed(2)}x, n=${r.farEdge.leftN}/${r.farEdge.rightN})`,
  )
  check(
    r.midSunlit.midN > 200 && midRatio > 0.95,
    `12.8 m offset (x mod 512 = 158): sunlit center lawn stays bright despite shadow 12.8 m east (${r.midSunlit.mid.toFixed(4)} vs unshadowed ${r.midClean.mid.toFixed(4)}, ratio ${midRatio.toFixed(2)}x)`,
  )
  check(
    r.night.midN > 200 && r.night.mid >= 0.02 && r.night.mid <= 0.12,
    `a lawn at night takes the town's light (${r.night.mid.toFixed(4)}, 0.02 to 0.12)`,
  )
} catch (err) {
  check(false, `the check could not run: ${err.message}`)
}
await finish('grass-sun-shadow')
