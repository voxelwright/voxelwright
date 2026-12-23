// Two people in one shared San Francisco see each other where they are (#2447): the smallest use of lib/together.mjs,
// and the check that the rig itself stands.
//
//   node test/together.mjs [--out <dir>] [--spot x,z] [--built]
import { together } from './lib/together.mjs'

const t = await together(['Ada', 'Bram'])
try {
  t.check(await t.ada.sees('Bram') && await t.bram.sees('Ada'), 'each has the other in their world')
  await t.shots('stand')
  const was = (await t.ada.feet()).at
  await t.ada.hold('KeyW', 900)
  await t.wait(600)
  const is = (await t.ada.feet()).at, seen = await t.bram.eval((e) => e.folkHere().find((o) => o.name === 'Ada')?.at)
  t.check(Math.hypot(is[0] - was[0], is[2] - was[2]) > 5, `Ada walked ${(Math.hypot(is[0] - was[0], is[2] - was[2]) / 10).toFixed(1)} m`)
  t.check(!!seen && Math.hypot(seen[0] - is[0], seen[2] - is[2]) < 3, `Bram sees Ada where Ada is (${seen ? (Math.hypot(seen[0] - is[0], seen[2] - is[2]) * 10).toFixed(0) : '?'} cm off)`)
  await t.shots('walked')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
await t.done()
