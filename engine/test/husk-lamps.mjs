// A mesh car's lamps light (#961): a small masked pack made here from synthetic data (a box with a head-lamp front and a
// tail-lamp back, mask map G and B), drawn by the workbench's mesh view at night. A GPU frame, not the shader's text:
//   - its head-lamp pixels are lit with the head lamps on, and not with them off;
//   - its tail-lamp pixels are lit by the tail lamps, and brighter again when it brakes.
// No real car asset. Before the mask map (main) the lamps never lit: the first assertion fails there.
//
//   node test/husk-lamps.mjs   (needs a GPU turn; about 20 s)

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { readPng } from '../sf/detail.mjs'
import { packHusk } from '../sf/husk-pack.mjs'
import { chrome, here, turn } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// ── A synthetic car: a box, the front a head lamp and the back a tail lamp in the mask map ──
const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
const crc32 = (b) => { let c = -1; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0 }
const png = (w, h, texel) => {
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
    b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
    return b
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(texel(x, y)).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}
// The mask map (4 x 4): texel (0,0) a head lamp (G), (2,0) a tail lamp (B), the rest nothing. A face whose UVs sit on
// one texel's middle is all that lamp, and no mip level blends it, so a frame reads the lamp and nothing else.
const mask = png(4, 4, (x, y) => (y === 0 && x === 0 ? [0, 255, 0, 0] : y === 0 && x === 2 ? [0, 0, 255, 0] : [0, 0, 0, 0]))
// Transmission follows the red lens. Neutral glass inside the same mask is a reversing strip.
const base = png(4, 4, (x, y) => x === 2 && y === 0 ? [150, 30, 30, 255] : [150, 150, 150, 255])

/** Metres, x forward, y up from the body's lowest point, z right (as test/husk-pack.mjs). */
const L = 2.3, W = 0.92, H = 1.0
function box() {
  const positions = [], normals = [], uvs = [], indices = []
  const quad = (a, b, c, d, n, uv) => {
    const i = positions.length / 3
    for (const p of [a, b, c, d]) { positions.push(...p); normals.push(...n); uvs.push(...uv) }
    indices.push(i, i + 1, i + 2, i, i + 2, i + 3)
  }
  const HEAD = [0.125, 0.125], TAIL = [0.625, 0.125], PLAIN = [0.875, 0.875]
  quad([L, 0, -W], [L, H, -W], [L, H, W], [L, 0, W], [1, 0, 0], HEAD)
  quad([-L, 0, W], [-L, H, W], [-L, H, -W], [-L, 0, -W], [-1, 0, 0], TAIL)
  quad([-L, H, -W], [-L, H, W], [L, H, W], [L, H, -W], [0, 1, 0], PLAIN)
  quad([-L, 0, W], [-L, 0, -W], [L, 0, -W], [L, 0, W], [0, -1, 0], PLAIN)
  quad([L, 0, -W], [-L, 0, -W], [-L, H, -W], [L, H, -W], [0, 0, -1], PLAIN)
  quad([-L, 0, W], [L, 0, W], [L, H, W], [-L, H, W], [0, 0, 1], PLAIN)
  return { name: 'outside', positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), basePng: base, maskPng: mask, roughness: 0.5 }
}
const TYRE = 0.37, HUB = 0.19, AXLE = 1.35
const wheel = (x, side) => ({ arch_centre_mm: [x * 1000, HUB * 1000], arch_radius_mm: 400, lip_plane_outboard_mm: W * 1000, radius_mm: { default: TYRE * 1000 }, width_mm: { default: 230 }, default_centre_y_mm: HUB * 1000, default_outer_face_outboard_mm: W * 1000 - 15, side })
const manifest = { car_length_mm: 4600, wheels: { wheels: { front_left: wheel(AXLE, -1), front_right: wheel(AXLE, 1), rear_left: wheel(-AXLE, -1), rear_right: wheel(-AXLE, 1) } } }
const pack = packHusk([box()], manifest)

const work = mkdtempSync(join(tmpdir(), 'husk-lamps-'))
mkdirSync(join(work, 'husk'), { recursive: true })
writeFileSync(join(work, 'husk', 'lamptest.bin'), pack)

const srv = await new Promise((resolveStart, rejectStart) => {
  const child = spawn(process.execPath, ['serve.mjs', '--port', '0', '--workbench', '--workbench-dir', work], { cwd: resolve(here), stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', done = false
  const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error('serve.mjs timed out')) } }, 15_000)
  const onData = (c) => { out += c.toString('utf8'); const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m && !done) { done = true; clearTimeout(timer); resolveStart({ url: m[1], proc: child }) } }
  child.stdout.on('data', onData); child.stderr.on('data', onData)
})
let browser = null
try {
  await turn()
  browser = await chrome()
  const page = await (await browser.newContext({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 })).newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('response', (r) => { if (r.status() >= 400) console.log(`  page ${r.status()}: ${r.url()}`) })
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`  page ${m.type()}: ${m.text().slice(0, 400)}`) })
  // Pin exposure and resolution. Under load the governor and the histogram otherwise move
  // the whole image between the two lamps-off controls.
  await page.goto(`${srv.url}/city?stage=workbench&headless=1&fly=0&people=0&fire=0&hour=23&scale=1&adapt=0`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => globalThis.engine?.workbench?.setHuskDisplay, null, { timeout: 45_000 }).catch((e) => { throw new Error(`the workbench page did not come up: ${e.message}; page errors: ${pageErrors.join(' | ')}`) })

  // The staged car is the synthetic pack, drawn at night under the street's lamps, from the front and from behind.
  const shown = await page.evaluate(async () => {
    const e = globalThis.engine
    await e.workbench.setLighting({ preset: 'street-night', rain: 0, fog: 0 })
    return e.workbench.setHuskDisplay(true, 'lamptest')
  })
  assert.equal(shown, true, 'the synthetic pack is drawn')

  /**
   * A frame from a camera: [r, g, b, a] per pixel, 8 bits, once the temporal filter has settled. Read by a screenshot of
   * the page: a WebGPU canvas copied with `drawImage` after its frame was shown comes back blank at random (raw-webgpu
   * skill), which made a lamps-off frame read as black and every pixel "rise" (230,400 of 230,400) even on main.
   */
  const frame = async (camera, head, brake) => {
    await page.evaluate(async ({ camera, head, brake }) => {
      const e = globalThis.engine
      await e.huskLamps?.(head, brake)
      if (camera) await e.workbench.setCamera(camera)
      for (let i = 0; i < (camera ? 30 : 12); i++) await new Promise(requestAnimationFrame)
    }, { camera, head, brake })
    return readPng(new Uint8Array(await page.screenshot({ type: 'png' })))
  }

  // Pixels brighter than they were with the lamps off: the lamp's glow, as the sum of the rise over the frame.
  const rise = (off, on, min = 12) => {
    let pixels = 0, sum = 0
    for (let i = 0; i < off.data.length; i += 4) {
      const d = (on.data[i] + on.data[i + 1] + on.data[i + 2]) - (off.data[i] + off.data[i + 1] + off.data[i + 2])
      if (d > min) { pixels++; sum += d }
    }
    return { pixels, sum }
  }
  const place = await page.evaluate(() => ({ origin: [...globalThis.engine.march.tubeLights.stageCenter] }))
  // Cameras beside the car's own: the front three-quarter and the rear, at its middle (the pack stands where the stage is).
  const [ox, oy, oz] = place.origin.map((c) => c / 10)   // the podium's middle, in cells; the camera is in metres
  const cameras = {
    front: { at: [ox + 4.4, oy + 1.2, oz + 1.6], lookAt: [ox + 1.0, oy + 0.5, oz] },
    rear: { at: [ox - 4.4, oy + 1.2, oz - 1.6], lookAt: [ox - 1.0, oy + 0.5, oz] },
  }

  // One camera at a time, so the temporal filter has settled when the lamps change: only the lamps differ between frames.
  const shots = process.env.HUSK_LAMPS_SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  const snap = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }) }
  const frontOff = await frame(cameras.front, 0, 0)
  await snap('front-off')
  const frontOn = await frame(null, 1, 0)
  await snap('front-on')
  const head = rise(frontOff, frontOn)
  check(head.pixels >= 400, `night, lamps on: the head-lamp face is lit (${head.pixels} px rose, sum ${head.sum}; at least 400 px)`)

  const rearOff = await frame(cameras.rear, 0, 0)
  await snap('rear-off')
  const rearTail = await frame(null, 1, 0)
  await snap('rear-tail')
  const rearBrake = await frame(null, 1, 1)
  await snap('rear-brake')
  const rearOff2 = await frame(null, 0, 0)
  const tail = rise(rearOff, rearTail), brake = rise(rearOff, rearBrake)
  check(tail.pixels >= 300, `night, lamps on: the tail-lamp face is lit (${tail.pixels} px rose, sum ${tail.sum}; at least 300 px)`)
  check(brake.sum >= tail.sum * 1.25, `braking: the brake pixels (sum ${brake.sum}) are at least 1.25 x the tail's (sum ${tail.sum})`)
  // The threshold is above the frame's own noise: a second lamps-off frame of the same view differs by almost nothing.
  const noise = rise(rearOff, rearOff2)
  check(noise.pixels < Math.min(head.pixels, tail.pixels) / 5, `a second lamps-off frame differs in only ${noise.pixels} px (the lamps lit ${head.pixels} and ${tail.pixels})`)
  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors[0]}` : ''}`)
} finally {
  await browser?.close().catch(() => {})
  srv.proc.kill('SIGTERM')
  rmSync(work, { recursive: true, force: true })
}
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('husk-lamps: ok')
process.exit(0)
