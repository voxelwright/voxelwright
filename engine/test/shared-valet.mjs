// The valet of a shared world (#2447): what a page may ask of it, whose cars it keeps and when they go (rules/valet.mjs,
// on made-up people), and the real server on the generated town: a car comes without a cell of the world changing, the
// next takes its place, a second person at the same kerb gets theirs beside it, one asked for too often is refused in
// words, and a car whose person has gone is cleared, out of the world's file too. No page, no GPU.
//
//   node test/shared-valet.mjs
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { here, serve } from './kit.mjs'
import { valetAsk, VALET_MOST } from '../serve/valet.mjs'
import { HERE } from '../serve/protocol.mjs'
import { meet, valet } from '../rules/valet.mjs'
import { parked } from '../page/living/parked.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return !!ok }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

/** A fleet car's record as a page asks for it (kits/vehicles/living/controller.ts `spawn`). */
const folder = join(here, 'page', 'valet')
const car = (model) => {
  const all = JSON.parse(readFileSync(join(folder, `${model}.json`), 'utf8')), m = { ...all, ...all.drive }, [w, h, d] = m.size
  const bytes = Buffer.from(m.body.runs, 'base64'), kinds = new Int32Array(w * h * d)
  for (let i = 0, at = 0; i < bytes.length;) {
    const leb = () => { let v = 0, shift = 1, b; do { b = bytes[i++]; v += (b & 127) * shift; shift *= 128 } while (b & 128); return v }
    const n = leb(), kind = m.body.palette[leb()]
    kinds.fill(kind, at, at += n)
  }
  const cells = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = kinds[x + w * (z + d * y)]
    if (!k) continue
    let x1 = x + 1
    while (x1 < w && kinds[x1 + w * (z + d * y)] === k) x1++
    cells.push(x, x1, y, z, k)
    x = x1 - 1
  }
  return { name: m.name ?? model, size: m.size, cells, controls: { scheme: 'drive', motor: m.motor, ...(m.seats ? { seats: m.seats.slice(0, 8), size: m.size } : {}), ...(m.eye ? { eye: m.eye } : {}), husk: { id: model, paint: { color: [0.1, 0.2, 0.8] } } } }
}
let n = 0
const asked = (by, model, spots, more = {}) => ({ by, id: `valet-test${String(++n).padStart(4, '0')}`, ...car(model), spots, ...more })

// ── What may be asked ──
const fleet = readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((f) => JSON.parse(readFileSync(join(folder, `${f}.json`), 'utf8')).body)
const refused = fleet.map((id) => { const ask = asked('ada', id, [[0, 0, 0, 0]]), said = valetAsk(ask); return typeof said === 'string' ? `${id}: ${said}` : Buffer.byteLength(JSON.stringify(ask)) > VALET_MOST ? `${id}: too many bytes` : null }).filter(Boolean)
check(fleet.length > 15 && !refused.length, `every car of the fleet may be asked for (${fleet.length - refused.length} of ${fleet.length})${refused.length ? `: ${refused.join('; ')}` : ''}`)
const good = asked('ada', 'saloon', [[0, 0, 0, 0]])
const bad = {
  'an id of something else': { id: 'the-tower' }, 'nobody': { by: '' }, 'a car as long as a street': { size: [900, 10, 10] }, 'cells outside its box': { cells: [0, 999, 0, 0, 12] },
  'cells that are no numbers': { cells: [0, 1, 0, 0, 'x'] }, 'no cells': { cells: [] }, 'a million rows': { cells: new Array(5 * 30_000).fill(1) }, 'a motor of no number': { controls: { ...good.controls, motor: { ...good.controls.motor, power: Infinity } } },
  'a thing that flies': { controls: { ...good.controls, scheme: 'fly' } }, 'a key nobody knows': { controls: { ...good.controls, script: 'x' } }, 'rims of another name': { controls: { ...good.controls, rims: 'gold' } }, 'a mesh from elsewhere': { controls: { ...good.controls, husk: { id: 'saloon', url: 'https://example.com/x.bin' } } },
  'no place': { spots: [] }, 'a place that is none': { spots: [[0, 0, 0]] }, 'a hundred places': { spots: new Array(100).fill([0, 0, 0, 0]) }, 'a car of no weight': { controls: { ...good.controls, motor: { ...good.controls.motor, mass: { mass: 0.001 } } } },
}
const passed = Object.entries(bad).filter(([, change]) => typeof valetAsk({ ...good, ...change }) !== 'string').map(([what]) => what)
check(!passed.length, `${Object.keys(bad).length} wrong asks are refused${passed.length ? `, but not: ${passed.join(', ')}` : ''}`)
check([null, 'x', 7, [], {}, { by: 'ada', mend: 7 }].every((v) => typeof valetAsk(v) === 'string') && valetAsk({ by: 'ada', mend: 'valet-abc123' }).op === 'mend', 'and what is no ask at all')

// ── Whose cars, and when they go ──
{
  const alive = new Map(), folk = new Map(), seats = new Map(), size = [46, 16, 22], motor = car('saloon').controls.motor
  const riders = (id) => [...seats.values()].includes(id), pose = (ask, spot) => parked(size, size.map((v) => v / 2), motor, spot)
  const v = valet({ alive, folk, riders, seatOf: (by) => seats.get(by) ?? null, pose, solid: (x, y, z) => y <= 0 || (x > 900 && x < 940 && y < 40), take: (id) => alive.delete(id), raise: (ask, spot) => { alive.set(ask.id, { size, pose: pose(ask, spot) }); return true }, left: 10, idle: 30, minute: 4 })
  const at = (x, z = 0) => ({ x, y: 0, z, heading: 0 }), ask = (by, id, ...spots) => ({ by, id: `valet-${id}`, size, spots })
  let now = 1_000_000
  check(v.bring(ask('ada', 'a1', at(50)), now).error, 'someone the world does not know gets no car')
  folk.set('ada', { at: [0, 1, 0] }); folk.set('bram', { at: [20, 1, 0] })
  v.bring(ask('ada', 'a1', at(100)), now)
  const second = v.bring(ask('bram', 'b1', at(100), at(200)), now)
  check(alive.has('valet-a1') && second.at?.[0] === 200, 'two who ask for the same place at once both get a car, side by side')
  check(v.bring(ask('ada', 'a2', at(100)), now += 1000).car && !alive.has('valet-a1') && alive.has('valet-a2'), 'a second car comes where the first stood, and the first is gone')
  check(v.bring(ask('ada', 'a9', at(20)), now).error?.startsWith('No space') && v.bring(ask('ada', 'a9', at(920)), now).error?.startsWith('No space') && v.bring(ask('ada', 'a9', at(2000)), now).error?.startsWith('No space') && alive.has('valet-a2'), 'none comes on top of a friend, into a wall or far away, and the one they have stays')
  seats.set('bram', 'valet-a2')
  v.bring(ask('ada', 'a3', at(300)), now += 1000)
  check(alive.has('valet-a2') && alive.has('valet-a3'), 'one somebody sits in is not taken from under them')
  seats.delete('bram'); v.sweep(now += 1000)
  const next = v.bring(ask('ada', 'a4', at(100), at(300)), now)
  check(alive.has('valet-a2') && next.at?.[0] === 300 && !alive.has('valet-a3'), 'a third call leaves the street car where the friend parked it')
  v.sweep(now += 11_000)
  check(!alive.has('valet-a2') && alive.has('valet-a4'), 'it is a street car then, and goes a while after they get out')
  now += 60_000
  for (const id of ['r1', 'r2', 'r3', 'r4']) v.bring(ask('ada', id, at(400)), now += 100)
  const over = v.bring(ask('ada', 'r5', at(400)), now += 100)
  check(over.status === 429 && /in \d+ s\.$/.test(over.error) && alive.has('valet-r4'), `the fifth in a minute is refused in words: "${over.error}"`)
  v.sweep(now); folk.delete('ada'); v.sweep(now += 5000); const still = alive.has('valet-r4'); v.sweep(now += 11_000)
  check(still && !alive.has('valet-r4'), 'a car whose person has gone is cleared after a while, not at once')
  v.sweep(now += 40_000)
  check(alive.has('valet-b1'), 'one nobody touches stays while its person is by it')
  folk.get('bram').at = [9000, 1, 0]; v.sweep(now)
  check(!alive.has('valet-b1') && !v.cars.size, 'and goes when nobody is near')
  const flat = (x, z, turn = 0) => ({ at: [x, 8, z], ways: [[Math.cos(turn), Math.sin(turn)], [-Math.sin(turn), Math.cos(turn)]], half: [23, 11], tall: 16 })
  check(meet(flat(0, 0), flat(40, 0)) && !meet(flat(0, 0), flat(0, 23)) && meet(flat(0, 0), flat(0, 23, Math.PI / 2)), 'cars side by side do not meet, and one across the other does')
}

// ── The real server ──
const file = join(mkdtempSync(join(tmpdir(), 'engine-valet-')), 'world.log'), flags = ['--world', file, '--valet-left', '3', '--valet-minute', '4']
let server = await serve('/dev/null', flags)
const post = async (path, body) => { const r = await fetch(`${server.url}/world/${path}`, { method: 'POST', body: JSON.stringify(body) }), text = await r.text(); return { status: r.status, text } }
const get = async (path) => { for (;;) { const r = await fetch(`${server.url}/world/${path}`); if (r.status !== 429) return r.json(); await wait(300) } }
const until = async (ask, ms = 15_000) => { for (const from = Date.now(); Date.now() - from < ms; await wait(150)) { const v = await ask(); if (v) return v } return null }
const cars = async () => (await get('things')).filter((t) => t.id.startsWith('valet-'))
try {
  // A stretch of road, as a page finds it: a gentle hill, with nothing over it.
  await post('join', { by: 'ada', at: [700, 4011] })
  await post('join', { by: 'bram', at: [705, 4030] })
  const spots = [], [road] = (await get('tops?x0=790&z0=4072&x1=791&z1=4073&y=400')).high
  for (const z of [4072, 4094]) for (let x = 610; x < 970 && spots.length < 12; x += 60) {
    const { high, material } = await get(`tops?x0=${x - 24}&z0=${z - 12}&x1=${x + 24}&z1=${z + 12}&y=400`)
    if (material.every((m) => m === material[0]) && Math.max(...high) - Math.min(...high) <= 5 && Math.abs(high[0] - road) < 20) spots.push([x, Math.max(...high), z, 0])
  }
  check(spots.length >= 3, `there are places to park (${spots.length})`)
  const under = async () => Promise.all(spots.slice(0, 3).flatMap(([x, y, z]) => [-1, 3, 9].map((up) => get(`at?x=${x}&y=${y + up}&z=${z}`).then((v) => v.kind ?? v.material))))
  const before = JSON.stringify(await under())
  const first = asked('ada', 'saloon', spots), came = await post('valet', first), hers = (await cars())[0]
  check(came.status === 202 && hers?.id === first.id && hers.by === 'ada' && hers.valet === true, `a car comes, and is Ada's (${came.status} ${came.text.slice(0, 120)})`)
  const second = asked('bram', 'suv', spots), both = await post('valet', second)
  check(both.status === 202 && (await cars()).length === 2 && JSON.stringify(JSON.parse(both.text).at) !== JSON.stringify(JSON.parse(came.text).at), 'Bram asks for the same place and gets the next')
  const next = asked('ada', 'furia', spots)
  const third = JSON.parse((await post('valet', next)).text)
  const now = (await cars()).map((c) => c.id)
  check(now.length === 2 && now.includes(next.id) && !now.includes(first.id), 'Ada\'s next takes the place of her first')
  // (The wheel is taken from beside the car, as any seat is: from where she joined, 11 m off, the world says no.)
  check((await post('drive', { by: 'ada', id: next.id, on: true })).status === 409, 'she does not get in from down the street')
  await post('walk', { by: 'ada', to: [third.at[0] + 14, third.at[2] - 18] })
  check(await until(async () => (await post('drive', { by: 'ada', id: next.id, on: true })).status < 300), 'she walks over and gets in')
  check((await post('valet', asked('ada', 'suv', spots))).status === 409, 'and is asked to get out before another comes')
  const mended = await post('valet', { by: 'ada', mend: next.id }), notHis = await post('valet', { by: 'bram', mend: next.id })
  check(mended.status === 202 && notHis.status === 409, `who drives it has it mended, and nobody else (${mended.status}, ${notHis.status})`)
  // A friend beside her (#2454): the record says where the seats are, and the wheel is hers alone.
  const [x, y, z] = (await cars()).find((c) => c.id === next.id).controls.rest.at
  await post('here', { by: 'cai', name: 'Cai', at: [x, y + 2, z + 14], yaw: 0, seq: Date.now() })
  await wait(400)
  const beside = await post('drive', { by: 'cai', id: next.id, on: true, seat: 'front' }), byFriend = await post('valet', { by: 'cai', mend: next.id })
  check(beside.status < 300 && byFriend.status === 409, `a friend gets in beside her, and leaves the mending to her (${beside.status} ${beside.text.slice(0, 80)}, ${byFriend.status})`)
  // A page at the wheel falls silent. Follow the very same HERE messages the passenger uses
  // to decide whether to offer the wheel. The server accepting a move alone is not enough.
  await post('drive', { by: 'ada', id: next.id, on: false })
  const told = new Map(), reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  const hearing = (async () => {
    let buf = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buf = Buffer.concat([buf, value])
      while (buf.length >= 12 && buf.length >= 12 + buf.readUInt32LE(8)) {
        const end = 12 + buf.readUInt32LE(8)
        if (buf.readUInt32LE(0) === HERE) {
          const who = JSON.parse(buf.subarray(12, end))
          told.set(who.by, who)
        }
        buf = buf.subarray(end)
      }
    }
  })()
  let car = [x, y, z]
  const present = (by) => post('here', { by, name: by, at: [car[0], car[1] + 18, car[2] - 14], yaw: 0, seq: Date.now() })
  const wheel = (by) => post('drive', { by, id: next.id, on: true, seat: 'driver' })
  const stay = setInterval(() => void present('cai'), 400)
  try {
    await present('dee')
    check((await wheel('dee')).status === 202 && await until(() => told.get('dee')?.riding === next.id), 'the passenger hears who drives')
    await wait(3000)
    await present('dee') // The same page back before its five seconds are up.
    await wait(2700)
    check(!told.get('dee')?.gone && (await wheel('cai')).status === 409, 'a brief interruption keeps the driver in place')
    await wait(3300)
    check(told.get('dee')?.gone, 'after six seconds the driver has gone')
    await present('dee')
    check(await until(() => !told.get('dee')?.gone && told.get('dee')?.riding === next.id, 1500) &&
      (await wheel('cai')).status === 409, 'the returning driver gets the unclaimed wheel back')
    const from = told.get('cai').at
    for (let i = 0; i < 7; i++) {
      await post('drive', { by: 'dee', id: next.id, go: -1 })
      await present('dee')
      await wait(150)
    }
    const travelled = () => Math.hypot(...told.get('cai').at.map((v, i) => v - from[i]))
    const start = travelled()
    await wait(1000)
    check(start > 2 && travelled() > start + 2, 'the driver drops at speed and the car rolls on')
    check(await until(() => told.get('dee')?.gone, 5500), 'the passenger hears that the driver has gone')
    check(await until(async () => {
      const was = travelled()
      await wait(1000)
      return Math.abs(travelled() - was) < 1
    }, 10_000), 'without a driver the car comes to rest')
    check(told.get('cai')?.sits === 'front' && (await wheel('cai')).status === 202, 'the passenger can take the wheel')
    await present('dee')
    check(await until(() => told.get('dee')?.lostRide === next.id && !told.get('dee').riding, 2000),
      'after a takeover the returning driver hears that the seat was taken')
    const parked = travelled()
    car = told.get('cai').at // It rolled on, and whoever wants it goes there.
    for (let i = 0; i < 7; i++) { await post('drive', { by: 'dee', id: next.id, go: 1 }); await wait(150) }
    check(Math.abs(travelled() - parked) < 2 && (await wheel('dee')).status === 409, 'the old driver cannot move the car')
    // The other way round, and then the car is left: whoever comes back does not sit in it again.
    clearInterval(stay)
    const beside = setInterval(() => void present('dee'), 400)
    try {
      check(await until(() => told.get('cai')?.gone, 7000) && (await wheel('dee')).status === 202, 'the friend falls silent too, and the wheel is taken from them')
      await post('drive', { by: 'dee', id: next.id, on: false })
      told.delete('cai')
      await present('cai')
      check(await until(() => told.get('cai'), 2000) && !told.get('cai').riding, 'back after the car was taken, driven and left, they are on foot')
      check((await wheel('cai')).status === 202, 'and may take it again')
    } finally { clearInterval(beside) }
  } finally { clearInterval(stay); await reader.cancel(); await hearing }
  await post('drive', { by: 'cai', id: next.id, on: false })
  check((await post('ask', { by: 'ada', gone: second.id })).status === 409, 'nobody takes the valet\'s cars out of the world by hand')
  for (let i = 0; i < 3; i++) await post('valet', asked('bram', 'suv', spots))
  const over = await post('valet', asked('bram', 'suv', spots))
  check(over.status === 429 && over.text.startsWith('Valet needs a break'), `asked for too often it says so (${over.status} ${over.text})`)
  await post('leave', { by: 'ada' }); await post('leave', { by: 'bram' })
  check(await until(async () => !(await cars()).length), 'they leave, and their cars are cleared')
  check(JSON.stringify(await under()) === before, 'the street is as it was')
  server.stop()
  await wait(500)
  server = await serve('/dev/null', flags)
  check(!(await cars()).length && !readFileSync(file).includes('"edit":[1,'), 'a world started again has none of them, nor any cell of theirs')
} catch (e) { check(false, String(e?.stack ?? e).slice(0, 600)) }
server.stop()
console.log(failures.length ? `\nshared-valet: ${failures.length} failed` : '\nshared-valet: ok')
process.exit(failures.length ? 1 : 0)
