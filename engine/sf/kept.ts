// A kept living thing as a plain file a static page reads (#450): the shelf's record (make/cells.ts reads it, with
// its body, motor, seats and look in finer cells) written as living.ts `Making` has it, its cells as runs: a count
// and a kind, both unsigned LEB128, in base64 (`runs`), which the page reads back (main.ts `unrun`). A car's look is
// a few million cells, nearly all air, so this is about 40 times smaller than the cells themselves.
// The page sets it down where the realm says (local.ts `kept`) and it is driven as any living thing is: in the page's
// own solver, with no world's process and no helper.
//
//   node sf/kept.ts <record.json> <out.json> [--name "a grey saloon"]
import { readFileSync, writeFileSync } from 'node:fs'
import { read } from '../make/cells.ts'
import type { CoarseRuns } from './shapes.ts'
import { cleanInterior, cleanShell, clipInteriorToShell, paintOf, polishShelfCar } from './sculpt-cars.ts'

const [from, to] = process.argv.slice(2)
const at = process.argv.indexOf('--name'), named = at > 0 ? process.argv[at + 1] : null
if (!from || !to) { console.error('node sf/kept.ts <record.json> <out.json> [--name words]'); process.exit(1) }
// (The shelf's own record. `read` checks the reply it was `made` from.)
const record: { made: unknown } = JSON.parse(readFileSync(from, 'utf8'))
const t = read(record.made, { joined: true })
if (!t.living) { console.error(`${from} is not a living thing`); process.exit(1) }
/** Cells as their kinds (`palette`) and runs of the same one: a count and which kind, each unsigned LEB128, the bytes in base64. */
const runs = (values: Uint16Array): CoarseRuns => {
  const bytes: number[] = [], palette: number[] = [], which = new Map<number, number>()
  const leb = (v: number) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
  for (let i = 0; i < values.length;) {
    let j = i + 1
    while (j < values.length && values[j] === values[i]) j++
    const v = values[i] >>> 0
    if (!which.has(v)) { which.set(v, palette.length); palette.push(v) }
    leb(j - i); leb(which.get(v)!); i = j
  }
  return { palette, runs: Buffer.from(bytes).toString('base64') }
}
const rawLooks = t.living.look ?? []
const shelfKind = from.includes('1cb43f52cfc96e74e974e0a7') ? 'saloon' : from.includes('3fa7e950af55009f59480a4c') ? 'suv' : null
if (rawLooks[0]) {
  rawLooks[0].kinds = cleanShell(rawLooks[0].kinds, rawLooks[0].size).kinds
  if (shelfKind) rawLooks[0].kinds = polishShelfCar(shelfKind, rawLooks[0].kinds, rawLooks[0].size, paintOf(rawLooks[0].kinds)).kinds
}
for (let i = 1; i < rawLooks.length; i++) {
  rawLooks[i].kinds = cleanInterior(rawLooks[i].kinds, rawLooks[i].size).kinds
  if (shelfKind && rawLooks[0]) rawLooks[i].kinds = clipInteriorToShell(rawLooks[i], rawLooks[0]).kinds
}
const motor = t.living.motor
const look = rawLooks.map((f) => ({ size: f.size, per: f.per, low: f.low, ...runs(f.kinds) }))
const making = {
  // A make's name is a trademark: a kept library for visitors says what it is, not whose.
  name: named ?? t.name,
  size: t.size,
  body: runs(t.cells),
  motor,
  controls: t.living.scheme ?? 'drive',
  ...(t.living.seats ? { seats: t.living.seats } : {}),
  ...(t.living.eye ? { eye: t.living.eye } : {}),
  ...(look.length ? { fine: look } : {}),
}
writeFileSync(to, JSON.stringify(making))
console.log(`${to}: ${making.name}, body ${t.size.join('x')}, ${look.length} parts of look, ${(JSON.stringify(making).length / 1024).toFixed(0)} KB`)
