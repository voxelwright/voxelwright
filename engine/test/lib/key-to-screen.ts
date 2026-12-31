// How long a key press or a mouse move takes to reach the screen, for test/play-gate.mjs `--profile owner`.
//
// Each press is timed from the input event's own `timeStamp` to the first frame that began after it, to that frame
// finished by the GPU (`device.queue.onSubmittedWorkDone`, the fence frame-settler.ts `gpuFence` keeps), and on to the
// next refresh of the display. What it leaves out: the way from the keyboard to Chrome (the check's events are made
// inside the browser), and the compositor's own composite after Chrome hands it the frame, so the number is the least a
// player waits.

import type { Living } from '../../page/living.ts'
import type { Me } from '../../page/person.ts'

/** One timed press: the event, the first frame that had it, and that frame's end on the GPU. All in ms. */
export interface KeyRow { type: string; at: number; frameAt: number; doneAt: number }
/** What the probe in the page keeps. */
export interface KeyProbe { device: GPUDevice | null; armed: string | null; pending: { type: string; at: number } | null; rows: KeyRow[]; lost: number }

declare global {
  var __keys: KeyProbe
}

/** Added to the context before the page's own code: the page's GPU device, and a look at every animation frame. */
export function keyProbeScript() {
  const K: KeyProbe = (globalThis.__keys = { device: null, armed: null, pending: null, rows: [], lost: 0 })
  const asked = globalThis.GPUAdapter?.prototype?.requestDevice
  if (asked) globalThis.GPUAdapter.prototype.requestDevice = function () { return asked.apply(this, arguments as IArguments & [GPUDeviceDescriptor?]).then((d) => (K.device = d)) }
  for (const type of ['keydown', 'mousemove']) {
    addEventListener(type, (e) => {
      if (K.armed !== type || (e as KeyboardEvent).repeat) return
      K.armed = null
      K.pending = { type, at: e.timeStamp }
    }, true)
  }
  const raf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (callback) => raf.call(globalThis, (t) => {
    const press = K.pending, before = press ? globalThis.engine?.frames : null
    callback(t)
    // The first callback after the event that drew a frame: that frame began after the event and has it.
    if (!press || K.pending !== press || !K.device || globalThis.engine?.frames === before) return
    K.pending = null
    K.device.queue.onSubmittedWorkDone().then(() => K.rows.push({ type: press.type, at: press.at, frameAt: t, doneAt: performance.now() }), () => { K.lost++ })
  })
  // A display with no mouse device crashes Chrome on a real pointer lock, so the lock is played.
  let held: Element | null = null
  const say = () => document.dispatchEvent(new Event('pointerlockchange'))
  Object.defineProperty(Document.prototype, 'pointerLockElement', { get: () => held, configurable: true })
  Element.prototype.requestPointerLock = function () { held = this; queueMicrotask(say); return Promise.resolve() }
  Document.prototype.exitPointerLock = function () { if (held) { held = null; queueMicrotask(say) } }
}

/** The `p`th share of a list, or null when it is empty. */
const at = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null)
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10)

/** Each press's wait in ms, from its row and the display's refresh: to the GPU's end, and to the refresh after it. */
export function keyTimes(rows: KeyRow[], periodMs: number) {
  return rows.map((row) => {
    const gpu = row.doneAt - row.at
    const shown = row.frameAt + Math.ceil((row.doneAt - row.frameAt) / periodMs) * periodMs - row.at
    return { type: row.type, gpuMs: gpu, screenMs: shown }
  })
}

export function summarizeKeys(rows, periodMs, asked) {
  const times = keyTimes(rows, periodMs)
  const of = (list) => ({ n: list.length, p50: r1(at(list.map((x) => x.screenMs), 0.5)), p95: r1(at(list.map((x) => x.screenMs), 0.95)), gpuP50: r1(at(list.map((x) => x.gpuMs), 0.5)) })
  return { asked, ...of(times), key: of(times.filter((x) => x.type === 'keydown')), mouse: of(times.filter((x) => x.type === 'mousemove')) }
}

/**
 * On foot: `presses` presses, a turn of the camera by mouse and a jump in turn. A player in a car gets out first (F).
 * Returns the summary, or `{ why }` when the player could not be put on foot.
 */
export async function measureKeys(page, { periodMs, presses = 20 }) {
  const riding = () => page.evaluate(() => Boolean((globalThis.engine.alive as Living | undefined)?.riding))
  if (await riding()) {
    await page.waitForFunction(() => Math.abs((globalThis.engine.alive as Living).telemetry?.kmh ?? 0) < 3, null, { timeout: 15_000 }).catch(() => {})
    await page.keyboard.press('KeyF')
    await page.waitForFunction(() => !(globalThis.engine.alive as Living).riding, null, { timeout: 15_000 }).catch(() => {})
  }
  const onFoot = await page.waitForFunction(() => !(globalThis.engine.alive as Living | undefined)?.riding && (globalThis.engine.me as Me | undefined)?.feet, null, { timeout: 10_000 }).then(() => true, () => false)
  if (!onFoot) return { why: 'the player could not be put on foot' }
  await page.waitForTimeout(2000)
  let x = 1692
  const y = 640
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.up()
  await page.waitForTimeout(500)
  const yaw = () => page.evaluate(() => globalThis.engine.pose.yaw)
  let turned = 0
  for (let i = 0; i < presses; i++) {
    const mouse = i % 2 === 0, had = await page.evaluate(() => globalThis.__keys.rows.length)
    const before = mouse ? await yaw() : 0
    await page.evaluate((type) => { globalThis.__keys.pending = null; globalThis.__keys.armed = type }, mouse ? 'mousemove' : 'keydown')
    // (Not on the beat of the display: a press falls anywhere in a refresh.)
    await page.waitForTimeout(100 + Math.random() * 20)
    if (mouse) await page.mouse.move((x += i % 4 === 0 ? 120 : -120), y)
    else await page.keyboard.press('Space', { delay: 60 })
    await page.waitForFunction((n) => globalThis.__keys.rows.length > n, had, { timeout: 2000 }).catch(() => {})
    // (A jump lands before the next press.)
    await page.waitForTimeout(mouse ? 300 : 900)
    if (mouse && Math.abs(await yaw() - before) > 1e-4) turned++
  }
  const rows = await page.evaluate(() => globalThis.__keys.rows)
  return { ...summarizeKeys(rows, periodMs, presses), turned, turns: Math.ceil(presses / 2) }
}

export function sayKeys(k) {
  if (k.why) return `  key to screen: not measured (${k.why})`
  const one = (x) => `p50 ${x.p50 ?? '-'} ms · p95 ${x.p95 ?? '-'} ms`
  return `  key to screen (event to the refresh after the GPU finished the first frame that had it; ${k.n} of ${k.asked} presses): ${one(k)} (to the GPU's end p50 ${k.gpuP50 ?? '-'} ms) · jump ${one(k.key)} · mouse turn ${one(k.mouse)}; the camera turned on ${k.turned} of ${k.turns} mouse moves`
}
