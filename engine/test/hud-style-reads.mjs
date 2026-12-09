// The HUD reads the safe area off a probe's computed style (play-hud.ts `safe`, #974). It read it every frame: a read of
// a computed style makes the browser bring every pending style change up to date there and then, on the page's thread,
// 0.5 ms a frame on a ROG Ally in a chase. Now it is read once and kept until the window's size, turn or full screen
// changes (`keptRead`). This counts the reads over frames with a stand-in window and document: one, then one more after
// each change, and none between.
//
//   node test/hud-style-reads.mjs
import { keptRead } from '../page/play-hud.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A stand-in for the window or the document: keeps its listeners, and `fire(name)` calls them. */
const target = () => {
  const on = new Map()
  return { addEventListener: (name, fn) => on.set(name, [...(on.get(name) ?? []), fn]), fire: (name) => { for (const fn of on.get(name) ?? []) fn() } }
}
const win = target(), doc = target()
let reads = 0, inset = 0
const safe = keptRead(() => { reads++; return { top: inset, right: 0, bottom: inset, left: 0 } }, win, doc)

const FRAMES = 600
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 1, `${FRAMES} frames, nothing changed: ${reads} computed-style read (want 1)`)
inset = 47
win.fire('resize')
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 2 && safe().top === 47, `the window resized: read again once (${reads - 1}), and the new inset is used (${safe().top} px)`)
win.fire('orientationchange')
doc.fire('fullscreenchange')
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 3, `turned and full screen in one frame: one more read (${reads - 2})`)

console.log(failures.length ? `hud-style-reads: ${failures.length} failed` : 'hud-style-reads: ok')
process.exit(failures.length ? 1 : 0)
