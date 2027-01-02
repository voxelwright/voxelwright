// Characters in the world's light (#1066): stages two skinned characters (the chosen pack and the canonical donor)
// in six lights (noon sun, building shade, night under a street lamp, a storefront at night, a sunny plaza and a rainy street)
// at play distance, saves the frames and the luminance of both characters, the wall behind them and the ground.
//
// At night (the lamp and the storefront) it fails when the skinned body reads much brighter than the street it stands
// in: a body can be no brighter than its clothes' albedo (at most about 4 times the street's) lets it be under the
// same light, plus a little for its rim. Main's strong night fill read 0.14 to 0.18 against about 0 (#1066); with the
// voxel GI ambient it is off (`?charGi=0` brings it back for the "before" frames). The check needs the GI, so it reads
// only frames where the world's GI ran (Ultra here), and passes there only when the bodies are lit by it too.
//
//   node test/character-light.mjs [--out dir] [--query 'charGi=0'] [--pack resident-01-tech-founder]
//
// Without --out it writes to the system temp folder and prints where.
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shotBuffer, start, still } from './kit.mjs'
import { mirrorPage } from './lib/mirror.ts'
import { decodePng } from './sf-towers.mjs'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const out = arg('out', join(tmpdir(), `character-light-${Date.now()}`))
const extra = arg('query', '')
const pack = arg('pack', 'resident-01-tech-founder')
mkdirSync(out, { recursive: true })

// Each light: where the eye stands (metres), which way it looks (degrees) and the hour. The two people stand
// `ahead` metres in front of the eye, `apart` metres either side of the line of sight, facing the eye.
export const LIGHTS = [
  { name: 'noon', x: 76, z: 408.3, yaw: 0, pitch: -8, hour: 12.5, ahead: 5, apart: 0.9 },
  // The street at 17:00 lies in the shadow of its own block.
  { name: 'shade', x: 76, z: 408.3, yaw: 0, pitch: -14, hour: 17, ahead: 5, apart: 1.2 },
  { name: 'lamp', x: 76, z: 408.3, yaw: 270, pitch: -8, hour: 22, ahead: 6, apart: 0.9 },
  { name: 'neon', x: 76, z: 408.3, yaw: 90, pitch: -8, hour: 22, ahead: 5, apart: 0.9 },
  // An open plaza at noon, where both people throw whole shadows onto open ground.
  { name: 'plaza', x: 76, z: 408.3, yaw: 180, pitch: -8, hour: 12.5, ahead: 5, apart: 0.9, walk: 16 },
  { name: 'rain', x: 76, z: 408.3, yaw: 90, pitch: -8, hour: 22, ahead: 5, apart: 0.9, rain: 0.85 },
]

/** Waits until the eye has stopped turning and moving (the camera eases toward a set pose over several frames). */
const settledView = (page) => page.waitForFunction(() => {
  const v = globalThis.engine.view(), key = [...v.eye, ...v.forward].map((n) => n.toFixed(4)).join()
  const same = globalThis.lightLastView === key
  globalThis.lightLastView = key
  return same
}, null, { polling: 250, timeout: 20_000 })

const { city, check, failures, finish } = await start()
const results = []
/** Linear luminance, the mean of a 20 x 20 pixel box round a point given in fractions of the frame. */
const boxLuma = (img, at) => {
  const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
  const cx = Math.round(at[0] * img.w), cy = Math.round(at[1] * img.h)
  let sum = 0, n = 0
  for (let y = cy - 10; y < cy + 10; y++) for (let x = cx - 10; x < cx + 10; x++) {
    if (x < 0 || y < 0 || x >= img.w || y >= img.h) continue
    const o = (y * img.w + x) * 4
    sum += 0.2126 * lin(img.data[o]) + 0.7152 * lin(img.data[o + 1]) + 0.0722 * lin(img.data[o + 2])
    n++
  }
  return n ? sum / n : NaN
}
/** Clothes against the street: the most a body's albedo outweighs asphalt and pavement (0.5 against 0.12), and its rim. */
const NIGHT_ALBEDO_RATIO = 4
const NIGHT_RIM = 0.03
try {
  const page = await city(`quality=ultra&fire=0&rest=0${extra ? `&${extra}` : ''}`, { beforeGoto: (p) => mirrorPage(p.context()) })
  await still(page)
  await page.waitForFunction(() => !!globalThis.engine.avatar)
  await page.evaluate(async (pack) => {
    const e = globalThis.engine
    globalThis.lightStage = []
    e.folk.from.push(() => globalThis.lightStage)
    await e.avatar.setNpc(91001, `/characters/${pack}.chr?shipped=1`)
    await e.avatar.setNpc(91002, '/characters/style-c.chr?shipped=1')
  }, pack)
  for (const L of LIGHTS) {
    await page.evaluate((L) => {
      const e = globalThis.engine
      e.hour = L.hour
      e.rain = L.rain ?? 0
      e.pose.x = L.x; e.pose.z = L.z; e.pose.y = e.ground(L.x, L.z) + 1.7
      e.pose.yaw = L.yaw * Math.PI / 180; e.pose.pitch = L.pitch * Math.PI / 180
    }, L)
    await settledView(page)
    // `walk` metres along the look, from the given spot.
    if (L.walk) {
      await page.evaluate((L) => {
        const e = globalThis.engine, v = e.view(), fl = Math.hypot(v.forward[0], v.forward[2])
        const x = L.x + v.forward[0] / fl * L.walk, z = L.z + v.forward[2] / fl * L.walk
        e.pose.x = x; e.pose.z = z; e.pose.y = e.ground(x, z) + 1.7
      }, L)
      await settledView(page)
    }
    await page.evaluate((L) => {
      const e = globalThis.engine, v = e.view()
      // Horizontal forward and right, in cells.
      const fl = Math.hypot(v.forward[0], v.forward[2]), fx = v.forward[0] / fl, fz = v.forward[2] / fl
      const put = (seed, side) => {
        const x = v.eye[0] + fx * L.ahead * 10 - fz * side * 10, z = v.eye[2] + fz * L.ahead * 10 + fx * side * 10
        return { seed, at: [x, e.feet(x, z), z], yaw: e.pose.yaw + Math.PI, walking: false, stride: 0 }
      }
      globalThis.lightStage.length = 0
      globalThis.lightStage.push(put(91001, -L.apart), put(91002, L.apart))
    }, L)
    await still(page)
    // Shader compilation can outlast a wall-clock delay. Require an actual
    // lit frame before taking the measurement, even on a busy integrated GPU.
    await page.waitForFunction((disabled) => {
      const e = globalThis.engine, s = e.avatar.status()
      return e.gi?.active && s.drawnInstances > 0 && (disabled || s.giProbed > 0)
    }, extra.includes('charGi=0'), { timeout: 60_000 })
    await page.evaluate(async () => {
      for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame)
    })
    const png = await shotBuffer(page, { requireCanvas: true })
    writeFileSync(join(out, `${L.name}.png`), png)
    // Screen points of interest, in fractions of the frame.
    const spots = await page.evaluate(() => {
      const e = globalThis.engine, v = e.view(), c = document.querySelector('body > canvas')
      const aspect = c.width / c.height, tanY = v.tanHalf, tanX = tanY * aspect
      const proj = (p) => {
        const d = [p[0] - v.eye[0], p[1] - v.eye[1], p[2] - v.eye[2]]
        const depth = d[0] * v.forward[0] + d[1] * v.forward[1] + d[2] * v.forward[2]
        const side = d[0] * v.right[0] + d[1] * v.right[1] + d[2] * v.right[2]
        const up = d[0] * v.up[0] + d[1] * v.up[1] + d[2] * v.up[2]
        return [0.5 + 0.5 * side / (depth * tanX), 0.5 - 0.5 * up / (depth * tanY)]
      }
      const [a, b] = globalThis.lightStage
      const mid = [(a.at[0] + b.at[0]) / 2, (a.at[1] + b.at[1]) / 2, (a.at[2] + b.at[2]) / 2]
      const s = e.avatar.status(), d = e.dynShadows?.stats?.()
      return {
        skinnedChest: proj([a.at[0], a.at[1] + 13, a.at[2]]),
        skinnedLegs: proj([a.at[0], a.at[1] + 5, a.at[2]]),
        donorChest: proj([b.at[0], b.at[1] + 13, b.at[2]]),
        wall: proj([mid[0], mid[1] + 13, mid[2]]),
        ground: proj(mid),
        drawn: s.drawnInstances,
        giProbed: s.giProbed ?? 0,
        giActive: Boolean(e.gi?.active),
        charError: s.lastError ?? null,
        dynActive: Boolean(d?.active),
        preset: e.graphics?.preset,
      }
    })
    const img = decodePng(png)
    const luma = Object.fromEntries(['skinnedChest', 'skinnedLegs', 'donorChest', 'wall', 'ground'].map((k) => [k, +boxLuma(img, spots[k]).toFixed(4)]))
    results.push({ light: L.name, ...spots, luma })
    console.log(`  ${L.name}: skinned ${spots.drawn} (${spots.giProbed} GI-lit, world GI ${spots.giActive ? 'on' : 'off'}), dynamic shadows ${spots.dynActive ? 'on' : 'off'}, preset ${spots.preset}, luminance ${JSON.stringify(luma)}`)
    // A probe pass that failed to build leaves the bodies on the old ambient with only `lastError` to say so.
    if (spots.giActive && !extra.includes('charGi=0')) {
      check(spots.giProbed > 0, `${L.name}: the world's GI ran and ${spots.giProbed} bodies were lit by it${spots.charError ? ` (character error: ${spots.charError})` : ''}`)
    }
    // Wherever the world's GI runs, whatever the characters do with it (main and `?charGi=0` fail here).
    if ((L.name === 'lamp' || L.name === 'neon' || L.name === 'rain') && spots.giActive) {
      const street = Math.max(luma.wall, luma.ground)
      const most = NIGHT_ALBEDO_RATIO * street + NIGHT_RIM
      check(luma.skinnedChest <= most, `${L.name}: the skinned chest reads ${luma.skinnedChest} against the street's ${street}, at most ${most.toFixed(3)} (no glow in the dark, #1066)`)
    }
  }
} catch (e) {
  failures.push(String(e.stack ?? e))
}
writeFileSync(join(out, 'spots.json'), JSON.stringify(results, null, 2))
console.log(`  frames and spots in ${out}`)
check(results.length === LIGHTS.length, `staged ${results.length} of ${LIGHTS.length} lights`)
await finish('character-light')
