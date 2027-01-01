// The player's own body with the eye close behind its head (#3165), in the city page: what it uploads of them in each frame, and what it says of them in that frame.
// Whether the near plane cuts them is asked of their own triangles (motion/cut-open.ts), which near-eye.ts does not read.
//
//   node kits/test/near-eye-page.ts
import { start, still } from '../../engine/test/kit.mjs'
import { player as cast } from './motion/cast.mjs'
import { cutOpen } from './motion/cut-open.ts'

const player = cast!, { city, check, failures, finish } = await start()
interface Look { t: number; back: number; feet: number[]; hidden: boolean | null; fade: number | null; visible: boolean; hand: boolean; pose: number; anchor: number[]; view: { eye: number[]; right: number[]; up: number[]; forward: number[]; tanHalf: number; aspect: number }; instances: number[] | null; joints: number[] | null }
try {
  const page = await city('fire=0&people=0', { dpr: 1 })
  await still(page)
  // (On the street the page starts above, looking east along it.)
  await page.evaluate(() => { const e = (globalThis as any).engine; e.pose.x = 76; e.pose.z = 408.3; e.pose.y = e.ground(76, 408.3) + 3; e.pose.yaw = Math.PI / 2; e.pose.pitch = -0.15; e.me.walk(true) })
  await page.waitForFunction(() => { const f = (globalThis as any).engine.me.feet; return f && f.speed < 1 }, null, { timeout: 15_000 })
  await page.waitForTimeout(600)
  const face = await page.evaluate(() => Math.round((globalThis as any).engine.me.feet.at[0]) - 14)
  // Backed right up to a wall of balls of brick, 2.8 m across and set into the ground so that it stands, there is no room behind: the eye is close behind her head. Every frame of the page's is taken as it is drawn, looked up and
  // down and round from there: what it uploads of her, and what it says of her in that frame. Her own triangles say whether the near plane cuts her (cut-open.ts).
  // (Of a body with a shape: put on here, as the page a check opens has none of its own and draws boxes.)
  await page.evaluate((name) => (globalThis as any).engine.avatar.use(name), player.name)
  await page.waitForFunction((name) => (globalThis as any).engine.folk.characters?.stats().playerAvatar === name, player.name, { timeout: 30_000 })
  const balls = await page.evaluate((x) => {
    const e = (globalThis as any).engine, f = e.me.feet.at, all = [-42, -28, -14, 0, 14, 28, 42].flatMap((z) => [4, 16, 28, 40].map((y) => [x, Math.round(f[1]) + y, Math.round(f[2]) + z]))
    for (const at of all) e.set(at, 14, 8)
    const { folk, me } = e, { prepare } = folk, { writeBuffer } = GPUQueue.prototype, kept = (globalThis as any).__looks = { frames: [] as Look[], on: false }
    let sent: Record<string, Float32Array> | null = null
    GPUQueue.prototype.writeBuffer = function (this: GPUQueue, buffer: GPUBuffer, offset: number, data: any, start?: number, size?: number) {
      if (sent && (buffer.label === 'char-instances' || buffer.label === 'char-curr-joints')) sent[buffer.label] = data.slice(start!, start! + size!)
      return writeBuffer.call(this, buffer, offset, data, start, size)
    }
    folk.prepare = function (this: unknown, to: any, view: any, ...rest: unknown[]) {
      const got: Record<string, Float32Array> = sent = {}
      const drew = prepare.call(this, to, view, ...rest), near = me.figure.nearEye
      sent = null
      if (kept.on) kept.frames.push({
        t: rest[0] as number, back: me.back, feet: [...(me.feet?.at ?? [])], hidden: near?.hidden ?? null, fade: near?.fade ?? null, visible: me.visible, hand: !!me.handR, pose: e.pose.pitch, anchor: Array.from(view.eye as number[], (v) => Math.floor(v / 64) * 64),
        view: { eye: [...view.eye], right: [...view.right], up: [...view.up], forward: [...view.forward], tanHalf: view.tanHalf, aspect: to.size[0] / to.size[1] },
        instances: got['char-instances'] ? Array.from(got['char-instances']) : null, joints: got['char-curr-joints'] ? Array.from(got['char-curr-joints']) : null,
      })
      return drew
    }
    e.pose.yaw = Math.PI / 2
    return all
  }, face - 14)
  // (The eye comes in once the page has the brick: what it is before that is no matter here.)
  await page.waitForFunction((balls) => balls.every((at) => ((globalThis as any).engine.kind(...at) & 15) === 8), balls, { timeout: 10_000 })
  await page.waitForFunction(() => (globalThis as any).engine.me.back < 30, null, { timeout: 10_000 })
  await page.waitForTimeout(300)
  await page.evaluate(() => { (globalThis as any).__looks.on = true })
  await page.keyboard.down('KeyS'); await page.waitForTimeout(1500); await page.keyboard.up('KeyS')
  await page.waitForTimeout(400)
  // (By the page's own frames and not by a clock: a slow page looks at as many places.)
  // (From where she was pressed to, and from 5 to 14 cells off the brick.)
  const looks = await page.evaluate((face) => new Promise<{ frames: Look[] }>((done) => {
    const { pose, me } = (globalThis as any).engine, kept = (globalThis as any).__looks, first = kept.frames.length, most = 480, from = performance.now(), [, y, z] = me.feet.at
    let stood = 0
    const turn = () => {
      const u = (kept.frames.length - first) / most, place = Math.floor(u * 5)
      if (place > stood && place < 5) { stood = place; me.standAt([face + 2 + 3 * place, y, z]) }
      if (u >= 1 || performance.now() - from > 60_000) { kept.on = false; pose.pitch = 0; pose.yaw = Math.PI / 2; done(kept); return }
      pose.pitch = 1.1 * Math.cos(u * Math.PI * 10); pose.yaw = Math.PI / 2 + 0.5 * Math.sin(u * Math.PI * 25)
      requestAnimationFrame(turn)
    }
    turn()
  }), face)
  // (Nothing is judged by a wall that has fallen: loose balls are gone in a fifth of a second, and the eye goes where they were.)
  const standing = await page.evaluate((balls) => balls.filter(([x, y, z]) => [-8, 0, 8].every((a) => [-8, 0, 8].every((b) => ((globalThis as any).engine.kind(x! + 8, y! + a, z! + b) & 15) === 8))).length, balls)
  check(standing === balls.length, `the wall is still whole after that (${standing} of ${balls.length} balls)`)
  const cut = cutOpen(player), close = looks.frames.filter((f) => f.back < 9), there = close.filter((f) => f.instances)
  const gashed = there.filter((f) => cut({ outModel: f.instances!.slice(-44), currJoints: Float32Array.from(f.joints!).subarray(new Uint32Array(Float32Array.from(f.instances!.slice(-44)).buffer)[32]! * 16) }, f.anchor, f.view))
  let gear = true, enough = NaN
  const told = looks.frames.filter((f) => { const fade = f.instances?.at(-44 + 36) ?? 0; if (fade < 0.75) enough = NaN; else if (Number.isNaN(enough)) enough = f.t; gear = gear ? fade >= 0.5 : fade > 0.9999 || f.t - enough >= 0.2 - 1e-6; return f.visible !== fade > 0 || f.hidden === fade > 0 || f.hand !== gear })
  // (From the eye to the nearest of the brick, and never on the far side of it, however near her head the eye is.)
  const room = Math.min(...looks.frames.map(({ view: { eye } }) => Math.min(...balls.map((b) => Math.hypot(...eye.map((v, a) => v - b[a]!)) - 14)))), past = looks.frames.filter((f) => f.view.eye[0]! < face - 14)
  const fits = close.length > 200 && there.length > 20 && there.length < close.length && !gashed.length && !told.length && room > 0.5 && !past.length
  if (process.env.SHOW) looks.frames.forEach((f, i) => { if (i % 12 === 0 || past.includes(f) && i % 4 === 0) console.log('  #', i, f.back.toFixed(1), 'feet', f.feet.map((v) => v.toFixed(0)).join(), 'eye', f.view.eye.map((v) => v.toFixed(0)).join(), f.pose.toFixed(2)) })
  if (!fits) console.log('  against:', JSON.stringify({ first: [...gashed, ...told, ...looks.frames].slice(0, 3).map(({ instances, joints, ...f }) => ({ ...f, drawn: instances?.at(-44 + 36) })) }))
  check(fits, `backed up against brick, looked about: the eye is at her head in ${close.length} of ${looks.frames.length} frames, never nearer the brick than ${(room / 10).toFixed(2)} m nor behind it (${past.length}); she is left out of ${close.length - there.length}, cut open in ${gashed.length} of the other ${there.length}, and told otherwise than drawn in ${told.length}`)
} catch (e) {
  failures.push(String((e as Error).stack ?? e))
}
await finish('near-eye-page')
