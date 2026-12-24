// What the core knows of a struck car's panels, wheels and hull is told to the page in a world of one's own too (#2590). It was
// told by a shared world's server only: alone, no wheel stood bent and no side was pushed in after a crash. The page's worker
// (`mover.ts`) over the real core, a real car driven into a wall, and what the car is then drawn with.
//
//   node ../kits/test/solo-hurts.mjs
import { readFile } from 'node:fs/promises'
import { loadCar } from '../../engine/test/lib/drive-lab.mjs'
import { numbers } from '../../engine/page/living.ts'
import { read } from '../../engine/page/told.ts'
import { sculptedPoseDamageFields } from '../vehicles/living/state.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const posted = [], worker = { onmessage: null, addEventListener() {}, postMessage(m) { posted.push(m) }, close() {} }
const { instance: { exports: core } } = await WebAssembly.instantiate(await readFile(new URL('../../engine/page/core.wasm', import.meta.url)), {})
globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
globalThis.self = worker
await import('../../engine/page/mover.ts')
const ask = async (data) => {
  const from = posted.length
  worker.onmessage({ data })
  for (let i = 0; i < 400; i++) { const answer = posted.slice(from).find((m) => m && 'words' in m); if (answer) return answer; await new Promise((r) => setTimeout(r, 5)) }
  throw new Error(`no answer to ${Object.keys(data)}`)
}
const box = ([x0, x1, y0, y1, z0, z1, kind]) => { const rows = []; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) rows.push(x0, x1, y, z, kind); return new Int32Array([1, rows.length / 5, ...rows]) }
await ask({ edit: box([900, 1700, 2397, 2400, 3900, 4100, 6]), after: -1, tick: 0 })
await ask({ edit: box([1500, 1540, 2400, 2460, 3900, 4100, 1]), after: -1, tick: 0 })

const car = loadCar('valor_duelist')
const { spawned: id } = await ask({ spawn: { cells: car.cells, size: car.size, low: [1300, 2401, 3990], motor: numbers(car.motor), ...(car.motor.mass?.mass ? { mass: car.motor.mass } : {}) } })
check(id > 0, `the car lives (${id})`)
const thing = { id, motor: car.motor, state: undefined }
const drawn = () => sculptedPoseDamageFields(thing)
for (let i = 0; i < 40; i++) await ask({ tick: 1 / 60 })
check(!drawn().wheelHealth && !drawn().panelHealth, 'as new it is drawn whole')
const struck = async (kmh, off) => {
  worker.onmessage({ data: { place: { id, at: [1420, 2408, 4000 + off], rot: car.facing ?? [0, 0, 0, 1] } } })
  worker.onmessage({ data: { kick: { id, speed: [kmh / 0.36, 0, 0] } } })
  let hit = 0
  for (let i = 0; i < 40; i++) {
    const answer = await ask({ tick: 1 / 60 })
    if (answer.hurts) for (const { id: of, ...hurt } of answer.hurts) if (of === id) thing.coreHurt = hurt
    for (const s of read(answer.words).struck) if (s.a === id || s.b === id) { hit = Math.max(hit, s.speed); worker.onmessage({ data: { hurts: [id] } }) }
  }
  return hit
}
const hit = await struck(75, 0), { wheelHealth, panelHealth, hullCrush } = drawn()
console.log(`  struck at ${(hit * 0.36).toFixed(0)} km/h: panels ${panelHealth}, wheels ${wheelHealth}, hull ${hullCrush}`)
check(panelHealth?.some((h) => h < 0.95) || hullCrush?.some((c) => c > 0), 'after a wall at 75 km/h it is drawn with what the core knows of it')
const harder = await struck(110, 0), worse = drawn()
console.log(`  struck again at ${(harder * 0.36).toFixed(0)} km/h: panels ${worse.panelHealth}, wheels ${worse.wheelHealth}, hull ${worse.hullCrush}`)
check(Math.max(...worse.hullCrush ?? [0]) > Math.max(...hullCrush ?? [0]) && (worse.panelHealth || worse.wheelHealth), 'a harder blow after it shows more')
check((await ask({ tick: 1 / 60 })).hurts === undefined, 'and is told once for each time it is asked after')
thing.durableDamage = { wheel_health: [1, 1, 1, 0.5], panel_health: [1, 1, 1, 1, 1, 1], hull_crush: [0, 0, 0, 0, 0, 0] }
check(!drawn().panelHealth && drawn().wheelHealth?.includes(0.5), "a shared world's own record goes before it")
if (failures.length) { console.error(`\nsolo-hurts: ${failures.length} failed`); process.exit(1) }
console.log('solo-hurts: ok')
process.exit(0)
