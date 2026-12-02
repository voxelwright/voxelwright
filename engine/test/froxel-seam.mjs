// Froxel fog's wisps have no seam in San Francisco (#407): the fog's density is a function of the world position
// alone, with no wall where it jumps. The old shader wrapped the eye every 65,536 cells before a noise that does not
// repeat, so at x = 524,288 (about 800 m from downtown) the fog's density changed in a straight vertical wall.
//
// Reads the fog's own volume: the eye looks along +x at a plane x = 524,288 that lies 2,500 cells ahead, and the
// density of each froxel is recovered from the integrated transmittance (sigma = -ln(T[k] / T[k-1]) / depth step).
// The fog's noise is 1,800 cells across, so from one slice to the next its density barely changes; across the plane
// it must change no more than across the slices beside it.
//
//   node engine/test/froxel-seam.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-froxel-seam', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-froxel-seam`)

  const result = await page.evaluate(async () => {
    const { openGpu, camera } = await import('/probe/gpu.ts')
    const { createFroxelFog, sliceToDepth, DEFAULT_FROXEL_DIMS } = await import('/page/froxel-fog.ts')
    const { device } = await openGpu()
    const [W, H, D] = DEFAULT_FROXEL_DIMS
    const f16 = (bits) => {
      const s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 0x1f, f = bits & 0x03ff
      if (e === 0) return s * (f / 1024) * 6.103515625e-5
      if (e === 31) return Number.NaN
      return s * (1 + f / 1024) * 2 ** (e - 15)
    }
    const bytesPerRow = Math.ceil((W * 8) / 256) * 256
    const readBuf = device.createBuffer({ size: bytesPerRow * H * D, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const fog = await createFroxelFog(device, DEFAULT_FROXEL_DIMS)
    const SEAM = 524288, AHEAD = 2500

    /** The froxels' transmittance, [z][y][x], with the eye `AHEAD` cells before x = `at`, looking along +x. */
    const transmittance = async (at) => {
      const eye = [at - AHEAD, 300, 655000]
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: camera(eye, [eye[0] + 100, eye[1], eye[2]], 60), aspect: 16 / 9, time: 0, wind: [0, 0, 0],
        baseDensity: 0, heightDensity: 0.006, heightBase: 0, heightTop: 900, heightFalloff: 300, noiseAmount: 1,
        extinctionScale: 1, localLights: [], reset: true, temporalJitter: false,
      })
      enc.copyTextureToBuffer({ texture: fog.integratedTexture }, { buffer: readBuf, bytesPerRow, rowsPerImage: H }, [W, H, D])
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0))
      readBuf.unmap()
      const row = bytesPerRow >> 1, t = new Float32Array(W * H * D)
      for (let z = 0; z < D; z++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) t[(z * H + y) * W + x] = f16(u16[(z * H + y) * row + x * 4 + 3])
      return t
    }

    // Which pair of slices the plane falls between (the froxel's depth is along the eye's forward, here +x).
    const mid = (k) => sliceToDepth(k + 0.5, D)
    let seamK = -1
    for (let k = 1; k < D; k++) if (mid(k - 1) < AHEAD && mid(k) >= AHEAD) seamK = k
    /** The mean change of density from one slice to the next, over the middle rows of the picture, for each pair. */
    const steps = (t) => {
      const sigma = (x, y, k) => -Math.log(Math.max(t[(k * H + y) * W + x], 1e-4) / Math.max(t[((k - 1) * H + y) * W + x], 1e-4)) / (mid(k) - mid(k - 1))
      const jump = new Float64Array(D)
      let n = 0
      for (let y = Math.floor(H * 0.35); y < Math.floor(H * 0.65); y++) {
        for (let x = 0; x < W; x++) for (let k = 2; k < D; k++) jump[k] += Math.abs(sigma(x, y, k) - sigma(x, y, k - 1))
        n++
      }
      return Array.from(jump, (j) => j / (n * W))
    }
    const around = (jumps) => {
      const near = [-6, -5, -4, -3, 3, 4, 5, 6].map((d) => jumps[seamK + d]).sort((a, b) => a - b)
      return { seam: jumps[seamK], usual: (near[3] + near[4]) / 2 }
    }
    const atSeam = around(steps(await transmittance(SEAM)))
    const elsewhere = around(steps(await transmittance(SEAM - 30000)))
    return { seamK, depth: [mid(seamK - 1), mid(seamK)], atSeam, elsewhere }
  })

  const ratio = (r) => r.seam / Math.max(r.usual, 1e-9)
  console.log(`  plane between slices ${result.seamK - 1} and ${result.seamK} (${result.depth.map((d) => d.toFixed(0)).join('..')} cells)`)
  console.log(`  density step across x = 524288: ${result.atSeam.seam.toExponential(2)} against ${result.atSeam.usual.toExponential(2)} beside it (x${ratio(result.atSeam).toFixed(2)})`)
  console.log(`  the same slices 30,000 cells away: ${result.elsewhere.seam.toExponential(2)} against ${result.elsewhere.usual.toExponential(2)} (x${ratio(result.elsewhere).toFixed(2)})`)
  check(result.seamK > 6 && result.elsewhere.usual > 0, 'the fog has density to read on both sides of the plane')
  check(ratio(result.atSeam) < 1.6, `the fog's density does not jump at x = 524,288 (x${ratio(result.atSeam).toFixed(2)}; the same slices elsewhere x${ratio(result.elsewhere).toFixed(2)})`)
} catch (e) {
  check(false, `the check ran: ${e?.stack ?? e}`)
}
await finish('froxel-seam')
