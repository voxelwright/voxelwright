// What the arrival's held loader waits for (#1063, page/main/behind-loader.ts), without a page: a load said with
// `behind` is named until it settles, a failed one settles too (the game opens without it, never waiting forever),
// `behindSettled` waits for loads said while it waits, and `headway` stops waiting for the world or street life
// once they make no headway for STALL_MS (a pool with no room or a failed fetch must not hold the loader for 45 s).
// The page check (test/arrival-ready.mjs) runs it in San Francisco.
//
//   node test/behind-loader.mjs
import { mock } from 'node:test'
import { handoffFallback, STALL_MS, behind, behindNames, behindSettled, headway } from '../places/sf/main/behind-loader.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const tick = () => new Promise((r) => setTimeout(r, 0))
const warn = console.warn
console.warn = () => {}

console.log('behind')
{
  let ok, no
  const a = behind('a', new Promise((r) => { ok = r }))
  const b = behind('b', new Promise((_, r) => { no = r }))
  b.catch(() => {})
  check(behindNames().join() === 'a,b', `both are named while loading (${behindNames().join()})`)
  no(new Error('gone'))
  await tick()
  check(behindNames().join() === 'a', `a failed load is no longer waited for (${behindNames().join()})`)
  let settled = false
  const all = behindSettled().then(() => { settled = true })
  ok()
  await a
  // A load said as another ends is waited for too.
  let later
  behind('c', new Promise((r) => { later = r }))
  await tick(); await tick()
  check(!settled && behindNames().join() === 'c', `behindSettled waits for a load said while it waits (${behindNames().join()})`)
  later()
  await all
  check(settled && behindNames().length === 0, 'behindSettled settles once every load has')
}

console.log('headway')
{
  const w = headway(true)
  check(w(900, 0), 'the world is waited for at first')
  check(w(400, 3000) && w(400, 7900), 'it is waited for while a new low came within STALL_MS')
  check(!w(400, 3000 + STALL_MS), `it is not waited for once it stood still for ${STALL_MS} ms (a pool with no room)`)
  check(!w(420, 9000) && !w(400, 9500), 'churn back to where it was is no headway')
  check(w(399, 10_000), 'a new low is headway again')
  w.reset()
  check(w(600, 20_000) && w(600, 24_000), 'after reset, new work later is waited for afresh')
  const life = headway(false)
  check(life(0, 0) && !life(0, STALL_MS), 'street life that never comes (its index failed) is not waited for after STALL_MS')
  check(life(3, STALL_MS + 1) && life(3, 2 * STALL_MS), 'street life arriving is waited for')
}

{
  mock.timers.enable({ apis: ['setTimeout'] })
  let ready = false, dismissed = 0
  const start = () => handoffFallback(120_000, () => ready, () => dismissed++)
  start()
  mock.timers.tick(120_000)
  check(!dismissed, 'a slow shader batch keeps the loader after the shell deadline')
  ready = true
  mock.timers.tick(10_000)
  check(dismissed === 1, 'the fallback still covers a stuck handoff after a slow boot')
  const cancel = start()
  cancel()
  mock.timers.tick(120_000)
  check(dismissed === 1, 'a normal handoff cancels the fallback')
  mock.timers.reset()
}

console.warn = warn
console.log(failures.length ? `FAILED: ${failures.length}` : 'passed')
process.exit(failures.length ? 1 : 0)
