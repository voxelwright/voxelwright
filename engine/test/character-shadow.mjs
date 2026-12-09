// Skinned characters in the dynamic sun shadows (#1066), checked on the picture. Runs the page twice: as main drew it
// (`?charShadows=0`, which both checks must call broken) and as it is drawn now (which both must pass).
//
//   1. Shape: a walking character's shadow on open ground is compared, point by point on the ground, with the shadow
//      of the box proxy `people.ts` casts for a person (`castShadows`). A box's shadow matches its own proxy; a body's
//      (legs apart, arms swinging, a head on a neck) does not.
//   2. Occluder: a concrete slab stood between the sun and a character must darken the character's sunlit pixels.
//      The static sun map never holds such a thing; only the dynamic map does.
//
//   node test/character-shadow.mjs [--out dir]
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePng } from './sf-towers.mjs'
import { shotBuffer, start, still } from './kit.mjs'

const argOut = process.argv.indexOf('--out')
const out = argOut > 0 ? process.argv[argOut + 1] : join(tmpdir(), `character-shadow-${Date.now()}`)
mkdirSync(out, { recursive: true })

/** The box proxy `people.ts` casts for a standing person: centre 8.4 cells up, half extents, turned by `-yaw` about y. */
const PROXY = { up: 8.4, half: [1.65, 8.4, 1.35] }
/**
 * Shape: at least this share of the shadow seen lies beyond the box proxy's shadow (more than a cell outside it). A box
 * casts its proxy's shadow and leaves almost nothing beyond it (2% measured); an arm held out leaves 15%.
 */
const MIN_BEYOND = 0.08
/** Shape: the body's shadow must be at least this share of the size of the box's, so a missing shadow does not pass. */
const MIN_SEEN = 0.6
/** Occluder: the character's sunlit pixels behind the slab keep at most this share of their light. */
const MAX_OCCLUDED = 0.75

const luma = (png, x, y) => {
  const i = (Math.round(y) * png.w + Math.round(x)) * 4
  const lin = (c) => (c / 255) ** 2.2
  return 0.2126 * lin(png.data[i]) + 0.7152 * lin(png.data[i + 1]) + 0.0722 * lin(png.data[i + 2])
}
const boxLuma = (png, fx, fy, r) => {
  let s = 0, n = 0
  const cx = fx * png.w, cy = fy * png.h
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
    if (x < 0 || y < 0 || x >= png.w || y >= png.h) continue
    s += luma(png, x, y); n++
  }
  return n ? s / n : 0
}

/** Whether the ray from `p` toward the sun passes through the proxy box of a person at `at` turned `yaw`. */
function inProxyShadow(p, at, yaw, sun) {
  // Into the box's own frame: rotate by +yaw about y (the box is turned by -yaw).
  const c = Math.cos(yaw), s = Math.sin(yaw)
  const rel = [p[0] - at[0], p[1] - at[1] - PROXY.up, p[2] - at[2]]
  const toLocal = (v) => [c * v[0] - s * v[2], v[1], s * v[0] + c * v[2]]
  const o = toLocal(rel), d = toLocal(sun)
  let t0 = 0, t1 = Infinity
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-9) { if (Math.abs(o[a]) > PROXY.half[a]) return false; continue }
    let ta = (-PROXY.half[a] - o[a]) / d[a], tb = (PROXY.half[a] - o[a]) / d[a]
    if (ta > tb) [ta, tb] = [tb, ta]
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb)
    if (t0 > t1) return false
  }
  return true
}

const { city, check, failures, finish } = await start()
const results = {}
try {
  for (const mode of ['main', 'now']) {
    const page = await city(`quality=ultra&fire=0&rest=0&people=0&froxel_fog=0&vol_clouds=0&gtao=0${mode === 'main' ? '&charShadows=0' : ''}`)
    await still(page)
    // An open plaza south of the arrival street, in the afternoon sun, looking across the sun so shadows lie sideways.
    const stage = await page.evaluate(async () => {
      const e = globalThis.engine
      const settle = async () => {
        let last = ''
        for (let i = 0; i < 80; i++) {
          await new Promise((r) => setTimeout(r, 200))
          const v = e.view(), key = [...v.eye, ...v.forward].map((n) => n.toFixed(4)).join()
          if (key === last) return v
          last = key
        }
        return e.view()
      }
      e.hour = 15
      e.pose.x = 76; e.pose.z = 424.3; e.pose.y = e.ground(76, 424.3) + 1.7; e.pose.pitch = -0.3
      e.pose.yaw = 0
      const f0 = (await settle()).forward
      e.pose.yaw = Math.PI / 2
      const f1 = (await settle()).forward
      // forward(yaw) turns from f0 toward f1 as yaw grows.
      const a0 = Math.atan2(f0[2], f0[0]), a1 = Math.atan2(f1[2], f1[0])
      const turn = Math.sign(Math.sin(a1 - a0)) || 1
      const sun = e.march.sun.s, sunA = Math.atan2(sun[2], sun[0])
      // Look with the sun on the right: forward = sun direction turned a quarter away.
      const want = sunA + turn * Math.PI / 2
      e.pose.yaw = (want - a0) * turn
      const v = await settle()
      return { sun: [...sun], eye: [...v.eye], forward: [...v.forward], right: [...v.right], up: [...v.up], tanHalf: v.tanHalf, yaw: e.pose.yaw, turn, a0 }
    })
    const fl = Math.hypot(stage.forward[0], stage.forward[2]), fx = stage.forward[0] / fl, fz = stage.forward[2] / fl
    const at = [stage.eye[0] + fx * 70, 0, stage.eye[2] + fz * 70]
    // The cop faces the eye, so an arm held out reaches across the sun's way; the chef is half turned toward the sun,
    // so much of what the eye sees of them is sunlit.
    const personYaw = stage.yaw + Math.PI, chefYaw = personYaw + Math.PI / 4
    const ground = await page.evaluate(async ({ at, personYaw }) => {
      const e = globalThis.engine
      at[1] = e.feet(at[0], at[2])
      globalThis.shadowStage = []
      e.folk.from.push(() => globalThis.shadowStage)
      await e.avatar.setNpc(93001, '/characters/npc-s01-sfpd-patrol.chr')
      return at[1]
    }, { at, personYaw })
    at[1] = ground
    const project = (p, size) => {
      const d = [p[0] - stage.eye[0], p[1] - stage.eye[1], p[2] - stage.eye[2]]
      const depth = d[0] * stage.forward[0] + d[1] * stage.forward[1] + d[2] * stage.forward[2]
      const side = d[0] * stage.right[0] + d[1] * stage.right[1] + d[2] * stage.right[2]
      const up = d[0] * stage.up[0] + d[1] * stage.up[1] + d[2] * stage.up[2]
      const tanY = stage.tanHalf, tanX = tanY * size[0] / size[1]
      return [(0.5 + 0.5 * side / (depth * tanX)) * size[0], (0.5 - 0.5 * up / (depth * tanY)) * size[1]]
    }
    const shoot = async (people, name) => {
      await page.evaluate((people) => { globalThis.shadowStage.length = 0; globalThis.shadowStage.push(...people) }, people)
      await page.waitForTimeout(1500)
      await still(page, { sun: true })
      const buf = await shotBuffer(page)
      writeFileSync(join(out, `${mode}-${name}.png`), buf)
      return decodePng(buf)
    }
    // Standing still, holding a pistol out at the eye: the arm reaches across the sun's way, out of the box proxy.
    const cop = { seed: 93001, at, yaw: personYaw, walking: false, stride: 0 }
    await page.evaluate(() => globalThis.engine.avatar.playNpc(93001, 'Pistol Aim', { paused: true, time: 0.4 }))
    const empty = await shoot([], 'empty')
    const posed = await shoot([cop], 'posed')
    const status = await page.evaluate(() => ({ drawn: globalThis.engine.avatar.status().drawnInstances, casters: globalThis.engine.avatar.status().shadowCasters }))

    // 1. Shape, on a 0.5-cell ground grid in the corridor the shadow can fall in, leaving out what the body covers.
    const size = [empty.w, empty.h]
    const head = project([at[0], at[1] + 19, at[2]], size), foot = project([at[0], at[1], at[2]], size)
    const halfW = Math.abs(project([at[0] + stage.right[0] * 9, at[1], at[2] + stage.right[2] * 9], size)[0] - foot[0])
    const sunFlat = Math.hypot(stage.sun[0], stage.sun[2])
    const shadowDir = [-stage.sun[0] / sunFlat, -stage.sun[2] / sunFlat], shadowLen = 20 * sunFlat / stage.sun[1]
    // The ground here is stepped: each sample stands on the ground under it, not at the feet's height.
    const STEP = 0.5, REACH = 45, N = Math.round(2 * REACH / STEP) + 1
    const heights = await page.evaluate(({ at, STEP, REACH, N }) => {
      const e = globalThis.engine, h = []
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) h.push(e.feet(at[0] - REACH + i * STEP, at[2] - REACH + j * STEP))
      return h
    }, { at, STEP, REACH, N })
    let both = 0, either = 0, seen = 0, outside = 0
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const dx = -REACH + i * STEP, dz = -REACH + j * STEP
      const along = dx * shadowDir[0] + dz * shadowDir[1], across = Math.abs(dx * shadowDir[1] - dz * shadowDir[0])
      if (along < -6 || along > shadowLen + 6 || across > 16) continue
      const p = [at[0] + dx, heights[j * N + i] + 0.05, at[2] + dz]
      const [sx, sy] = project(p, size)
      if (sx < 0 || sy < 0 || sx >= size[0] || sy >= size[1]) continue
      if (Math.abs(sx - foot[0]) < halfW && sy > head[1] - 10 && sy < foot[1] + 20) continue
      const lit = luma(empty, sx, sy)
      if (lit < 0.02) continue
      const dark = luma(posed, sx, sy) / lit < 0.6
      const box = inProxyShadow(p, at, personYaw, stage.sun)
      // Within a cell of the proxy's shadow counts as inside it (filtering softens its edge).
      const nearBox = box || [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ox, oz]) => inProxyShadow([p[0] + ox, p[1], p[2] + oz], at, personYaw, stage.sun))
      if (dark) seen++
      if (dark && !nearBox) outside++
      if (dark && box) both++
      if (dark || box) either++
    }
    const iou = either ? both / either : 0, beyond = seen ? outside / seen : 0

    // 2. Occluder: the street chef (white clothes, so the sun is most of what they reflect) stands where the cop stood,
    // then a concrete slab 1 m toward the sun from them, 4 m wide across the sun and 3.5 m tall.
    // What is measured is every pixel of the character (where the picture with them differs from the one without).
    const chef = { seed: 93002, at, yaw: chefYaw, walking: false, stride: 0 }
    await page.evaluate(() => globalThis.engine.avatar.setNpc(93002, '/characters/npc-s05-street-chef.chr'))
    const lit = await shoot([chef], 'lit')
    const sunH = Math.hypot(stage.sun[0], stage.sun[2]), sx = stage.sun[0] / sunH, sz = stage.sun[2] / sunH
    const mask = []
    // Head to mid-thigh, within 0.55 m of the body's line: no ground (its shadow) and not the slab beside it.
    const thigh = head[1] + 0.65 * (foot[1] - head[1]), reach = 0.6 * halfW
    for (let y = Math.max(0, Math.floor(head[1])); y < Math.min(size[1], thigh); y++) {
      for (let x = Math.max(0, Math.floor(foot[0] - reach)); x < Math.min(size[0], foot[0] + reach); x++) {
        if (Math.abs(luma(lit, x, y) - luma(empty, x, y)) > 0.02) mask.push(x, y)
      }
    }
    const meanOver = (png) => { let s = 0; for (let k = 0; k < mask.length; k += 2) s += luma(png, mask[k], mask[k + 1]); return mask.length ? s / (mask.length / 2) : 0 }
    const before = meanOver(lit)
    await page.evaluate(({ at, sx, sz }) => {
      const e = globalThis.engine, w = 40, h = 35, d = 4
      const kinds = new Uint16Array(w * h * d).fill(7)
      let text = ''
      const bytes = new Uint8Array(kinds.buffer)
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      const x = at[0] + sx * 10, z = at[2] + sz * 10
      // Turned so its width lies across the sun.
      globalThis.shadowSlab = e.fine(btoa(text), [w, h, d], [x, e.feet(x, z), z], 1, Math.atan2(sx, sz))
    }, { at, sx, sz })
    const occluded = await shoot([chef], 'occluded')
    const after = meanOver(occluded)
    // The picture's exposure follows how much of it is dark: measure against the far facades, where the slab changes nothing.
    const facades = (png) => { let s = 0, n = 0; for (let y = 0.05; y < 0.25; y += 0.01) for (let x = 0.7; x < 0.95; x += 0.01) { s += luma(png, x * size[0], y * size[1]); n++ } return s / n }
    const exposure = facades(occluded) / facades(lit)
    const kept = before > 0 ? after / before / exposure : 1
    results[mode] = { iou, beyond, seen, kept, before, after, exposure, pixels: mask.length / 2, ...status }
    console.log(`  ${mode}: ${status.drawn} skinned, ${status.casters} skinned casters; shadow against box proxy IoU ${iou.toFixed(2)}, ${(beyond * 100).toFixed(0)}% of ${seen} shadow samples beyond it; behind the slab the character's ${mask.length / 2} pixels keep ${(kept * 100).toFixed(0)}% (${before.toFixed(3)} -> ${after.toFixed(3)}, exposure x${exposure.toFixed(2)})`)
    await page.close()
  }
  const { main, now } = results
  check(main.beyond < MIN_BEYOND, `main's skinned shadow is its box proxy (${(main.beyond * 100).toFixed(0)}% beyond it < ${MIN_BEYOND * 100}%): the shape check sees a box`)
  check(now.beyond >= MIN_BEYOND && now.seen >= MIN_SEEN * main.seen, `an arm held out shows in the skinned shadow (${(now.beyond * 100).toFixed(0)}% beyond the box proxy >= ${MIN_BEYOND * 100}%, ${now.seen} samples against the box's ${main.seen})`)
  check(main.kept > MAX_OCCLUDED, `on main a slab between sun and character leaves it lit (${(main.kept * 100).toFixed(0)}% > ${MAX_OCCLUDED * 100}%): the occluder check sees the fault`)
  check(now.kept <= MAX_OCCLUDED, `a slab between sun and character darkens it (${(now.kept * 100).toFixed(0)}% <= ${MAX_OCCLUDED * 100}%)`)
} catch (e) {
  failures.push(String(e.stack ?? e))
}
console.log(`  frames in ${out}`)
await finish('character-shadow')
