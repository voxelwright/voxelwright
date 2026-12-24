// Every architectural form (#2580, core/src/bay/forms) on a made-up street, measured on the cells the game draws:
//   node test/facade-forms.mjs [Form ...] [--core core.wasm]
// 1. A shop's front keeps its shape under any form, so the room and the joinery behind it still fit.
// 2. Nothing floats: all that stands out from a wall is joined to the building.
// 3. Nothing new hangs over the pavement below the height of a raised hand.
// 4. Every upper storey has windows, and they leave a wall between them unless the form is glass.
// 5. A body walks into exactly what is drawn: the solid cells are the same through both ways to ask.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { FORMS } from '../sf/architecture.mjs'
import { openCore, madeUpStreet, world, FRONT, STOREY, LOTS } from '../sf/facade-street.mjs'

const args = process.argv.slice(2), given = args.indexOf('--core')
const wasm = given < 0 ? join(import.meta.dirname, '../page/core.wasm') : args.splice(given, 2)[1]
const forms = args.length ? args : FORMS
const OUT = 15, HAND = 25, GLASS = 11, GLASSY = ['CurtainWall']
const material = (k) => k & 15
/** Air, glass or solid. */
const sort = (k) => k === 0 ? 0 : material(k) === GLASS ? 1 : 2

const differs = (kindAt, core, x, y, z) => !kindAt(x, y, z) !== !(core.world_kind(x, y, z) & 15)

function street(form, plain, slope) {
  const core = openCore(wasm)
  const lots = madeUpStreet(core, { forms: [form], plain, lots: LOTS, slope })
  const { kindAt } = world(core)
  const x0 = lots[0].x0 - 20, x1 = lots.at(-1).x1 + 20, y1 = Math.max(...lots.map((l) => l.eave)) + 60
  const began = performance.now()
  for (let z = FRONT - 24; z < FRONT + 24; z += 8) for (let x = x0; x < x1; x += 8) for (let y = 0; y < y1; y += 8) kindAt(x, y, z)
  const took = performance.now() - began
  const walk = Int32Array.from({ length: x1 - x0 }, (_, i) => core.ground_at(x0 + i, FRONT + 6))
  return { core, lots, kindAt, x0, x1, y1, took, ground: (x) => walk[x - x0] }
}

for (const slope of [0, 0.14]) {
  const was = street('Plain', true, slope), where = slope ? 'on a hill' : 'on the flat'
  for (const form of forms) check(form, slope, was, where)
}

function check(form, slope, was, where) {
  const { core, lots, kindAt, x0, x1, y1, took, ground } = street(form, false, slope)
  const failed = [], told = {}
  const fail = (what, x, y, z) => { if ((told[what] = (told[what] ?? 0) + 1) <= 2) failed.push(`${what} at ${x - lots[0].x0} along, ${y - ground(x)} up, ${z - FRONT} out`) }

  for (const lot of lots.filter((l) => l.shop)) for (let x = lot.x0; x < lot.x1; x++) for (let y = ground(x); y < ground(x) + STOREY - 2; y++) for (let z = FRONT - 10; z < FRONT; z++) {
    if (sort(kindAt(x, y, z)) !== sort(was.kindAt(x, y, z))) fail('the shop front changed', x, y, z)
  }

  // Flood from the mass of the building and the ground through everything solid.
  const zs = [FRONT - 6, FRONT + OUT + 3], w = x1 - x0, d = zs[1] - zs[0], seen = new Uint8Array(w * d * y1), queue = []
  const visit = (x, y, z) => {
    if (x < x0 || x >= x1 || y < 0 || y >= y1 || z < zs[0] || z >= zs[1]) return
    const i = (y * d + z - zs[0]) * w + x - x0
    if (!seen[i] && kindAt(x, y, z)) { seen[i] = 1; queue.push(x, y, z) }
  }
  for (let x = x0; x < x1; x++) for (let y = 0; y < y1; y++) visit(x, y, zs[0])
  for (let x = x0; x < x1; x++) for (let z = zs[0]; z < zs[1]; z++) visit(x, 0, z)
  for (let i = 0; i < queue.length; i += 3) {
    const [x, y, z] = [queue[i], queue[i + 1], queue[i + 2]]
    visit(x - 1, y, z); visit(x + 1, y, z); visit(x, y - 1, z); visit(x, y + 1, z); visit(x, y, z - 1); visit(x, y, z + 1)
  }
  for (let y = 0; y < y1; y++) for (let z = FRONT; z < zs[1]; z++) for (let x = x0; x < x1; x++) {
    const solid = kindAt(x, y, z)
    if (!solid) continue
    const isNew = !was.kindAt(x, y, z), up = y - ground(x)
    if (!seen[(y * d + z - zs[0]) * w + x - x0] && isNew) fail('a loose piece', x, y, z)
    if (up > 1 && up < HAND && isNew) fail('it hangs over the pavement', x, y, z)
    if (z >= FRONT + OUT && isNew) fail('it stands out too far', x, y, z)
  }

  // Bands of a storey from the first that is clear of the pavement: each has windows and wall.
  for (const [n, lot] of lots.entries()) {
    const from = Math.max(ground(lot.x0), ground(lot.x1 - 1)) + STOREY + 8, bands = Math.round((lot.eave - 8 - from) / STOREY)
    for (let band = 0; band < bands; band++) {
      const pitch = (lot.eave - 8 - from) / bands
      let glass = 0, cells = 0
      for (let x = lot.x0; x < lot.x1; x++) for (let y = Math.round(from + band * pitch); y < Math.round(from + (band + 1) * pitch); y++) {
        let z = FRONT + OUT
        while (z > FRONT - 4 && !kindAt(x, y, z)) z--
        cells++
        glass += material(kindAt(x, y, z)) === GLASS
      }
      const share = glass / cells
      if (share < 0.07 || (share > 0.62 && !GLASSY.includes(form))) failed.push(`lot ${n + 1} (${lot.x1 - lot.x0} wide), storey band ${band + 1} of ${bands}, is ${(share * 100).toFixed(0)}% glass`)
    }
  }

  for (const lot of lots) for (let x = lot.x0 - 2; x < lot.x1 + 2; x += 3) for (let y = ground(x) + 2; y < y1; y += 3) for (let z = FRONT - 5; z < FRONT + OUT; z += 2) {
    if (differs(kindAt, core, x, y, z) && !differs(was.kindAt, was.core, x, y, z)) fail('drawn and solid differ', x, y, z)
  }
  assert.equal(failed.length, 0, `${form} ${where}:\n  ${failed.join('\n  ')}`)
  console.log(`facade-forms: ${form} holds ${where} (${took.toFixed(0)} ms to make, ${was.took.toFixed(0)} without a form)`)
}
