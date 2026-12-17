// CPU host for the page's player and mover. Everything here is in 10 cm game cells except pose (metres).
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hold, holds, levels } from '../../../page/bay.ts'
import { BODY, person } from '../../../page/person.ts'
import { quatRotate } from '../../../page/ragdoll-bridge.ts'
import { read } from '../../../page/told.ts'
import { wasmView } from '../../../page/wasm.ts'

const dist = resolve(process.argv[2])
const file = name => readFileSync(join(dist, name))
const pack = name => Uint8Array.from(file('bay/' + name + '.bin')).buffer
const pointer = JSON.parse(file('sf/current.json'))
const disk = async url => new Response(readFileSync(new URL(url)), { headers: { 'Content-Type': 'application/wasm' } })
await hold({
  pointer: pathToFileURL(join(dist, 'sf/current.json')).href, read: disk,
  heroes: JSON.parse(file('bay/heroes.json')), squares: pack('marks-squares'),
  kerbs: pack('kerbs'), bridges: pack('bridges'), tunnels: pack('tunnels'),
  landmarks: pack('landmarks'), rules: pack('rules-' + pointer.rulesSha256),
})

// Deliver the worker's messages locally. Observe the very instance doing the stepping for cell diagnostics.
let core, receive
const fixtures = []
globalThis.matchMedia = () => ({ matches: false })
globalThis.self = { postMessage: msg => {
  if (msg.furnitureTile) for (let i = 0; i < msg.words.length; i += 8) fixtures.push(msg.words.slice(i, i+8))
  if (msg.failed || msg.bayReady || (msg.words && !msg.furnitureTile)) receive(msg)
} }
const send = data => self.onmessage({ data })
async function ask(data) {
  const result = await new Promise(done => { receive = done; send(data) })
  if (result.failed) throw Error(result.failed)
  return result
}
async function open(x, z) {
  const { instantiate } = WebAssembly, { fetch } = globalThis
  try {
    globalThis.fetch = disk
    WebAssembly.instantiate = async (...args) => {
      const opened = await instantiate(...args)
      if (opened.exports?.living_walk) core = opened.exports
      return opened
    }
    await import('../../../page/mover.ts')
    send({ roadMarks: file('bay/marks.bin') })
    const result = await ask({ bayReady: { id: 1, x, z } })
    if (!result.ok || !core) throw Error('Missing collision tiles or core')
  } finally {
    WebAssembly.instantiate = instantiate
    globalThis.fetch = fetch
  }
}
function ground(x, z) {
  x = Math.floor(x); z = Math.floor(z)
  const [type, surface, grade] = wasmView(Int32Array, core.memory, core.bay_street_probe(x, z), 3)
  if (type < 0) throw Error('No ground at ' + [x, z])
  return { free: grade + 1 + Number((surface & 7) === 1), paved: (surface & 7) === 1 }
}

async function spawn(start) {
  const [x, z] = start
  const { free, paved } = ground(x, z)
  if (!paved) throw Error('Unpaved start')
  const pose = { x: x / 10, y: (free + 16.5) / 10, z: z / 10, yaw: 0, pitch: 0 }
  let forward = false, request
  const me = person({
    own: true, folk: { from: [] }, pose, seed: 1, wake() {},
    input: { push() {}, turn: () => [0, 0], stick: [0, 0], held: key => forward && key === 'KeyW' },
    send(data) {
      if (data.figure || data.tick !== undefined) request = ask(data)
      else send(data)
    },
  })
  me.view = 'head'
  me.walk(true)
  let move, live
  async function reply() {
    if (!request) throw Error('No step requested')
    const answer = await request
    request = null
    const told = read(answer.words)
    me.heard(answer, told)
    move = told.moves.find(m => m.id === me.id) ?? move
    live = told.live.find(m => m.id === me.id) ?? live
    if (told.edits.length) throw Error('Walker edited the street')
  }
  await reply()
  async function tick(target) {
    forward = !!target
    if (target) {
      const [px, , pz] = me.feet.at
      pose.yaw = Math.atan2(target[0] - px, pz - target[1])
    }
    me.frame(1 / 60)
    await reply()
  }
  for (let i = 0; i < 30; i++) await tick()
  return { me, tick, pose, get move() { return move }, get live() { return live } }
}

const shift = ([x, z], [u, v], d) => [x + d*u, z + d*v]
const distance = ([x, z], [a, b]) => Math.hypot(a-x, b-z)
const xz = ([x, , z]) => [x, z]

// At a stalled pose probe the leading half of the rotated box, including a half-cell margin.
// Record stopping cells, including their packed material and colour. The solver reports a
// count of contacts, not their ids, so keep that count separately.
function obstruction(body, target) {
  const { pos: [px, py, pz], rot } = body.move
  const d = distance([px, pz], target), dx = (target[0]-px)/d, dz = (target[1]-pz)/d
  const found = new Map()
  for (let x = -BODY[0]/2; x <= BODY[0]/2; x += .5)
    for (let z = -BODY[2]/2; z <= BODY[2]/2; z += .5) {
      if (Math.abs(x) !== BODY[0]/2 && Math.abs(z) !== BODY[2]/2) continue
      for (let y = .5-BODY[1]/2; y < BODY[1]/2; y++) {
        const [u, v, t] = quatRotate(rot, [x, y, z])
        if (u*dx + t*dz < 0) continue
        for (const step of [0, .25, .5]) {
          const cell = [Math.floor(px+u+Math.sign(u)*step), Math.floor(py+v), Math.floor(pz+t+Math.sign(t)*step)]
          if (core.world_stops(...cell)) {
            const [x, y, z] = cell
            const post = fixtures.find(([,a,b,c,h]) => Math.abs(x-a) <= 1 && Math.abs(z-c) <= 1 && b <= y && y < b+h)
            found.set(cell.join(), [...cell, core.world_kind(...cell), post?.[0] ?? 0])
            break
          }
        }
      }
    }
  return [...found.values()]
}

async function walk(start, route, pavement = false, track) {
  const body = await spawn(start)
  const { me, tick } = body
  const result = { start, settled: me.feet.at, reached: false, offPavement: 0, end: route.at(-1) }
  try {
    if (distance(start, xz(me.feet.at)) > 3) return { ...result, feet: me.feet.at, reason: 'spawn moved' }
    for (const target of route) {
      const last = target === route.at(-1)
      let best = Infinity, stale = 0
      for (;;) {
        const feet = me.feet.at
        const gap = distance(xz(feet), target)
        if (gap <= (last ? 3 : 1) && !me.aloft) break
        if (gap < best - .5) { stale = 0; best = gap }
        if (++stale > 60) return { ...result, feet, target, gap, contacts: body.live.touches, cells: obstruction(body, target) }
        await tick(target)
        const next = me.feet.at
        if (track) track.push([body.pose.x, body.pose.y, body.pose.z])
        if (distance(xz(next), xz(feet)) > 2) return { ...result, feet, reason: 'relocated' }
        if (pavement && !ground(...xz(next)).paved) result.offPavement += distance(xz(next), xz(feet))
      }
    }
    return { ...result, feet: me.feet.at, reached: true }
  } finally {
    me.walk(false)
  }
}

async function entrance(row, line) {
  const { mouth, normal, leaf } = row
  const [a, b] = normal
  const centre = shift(mouth, normal, 20)
  const starts = [-30, 30].map(d => shift(centre, [b, -a], d))
  const pavementY = ground(...centre).free
  const result = { pavementY, trips: [], surveyTrips: [] }
  if (leaf) {
    result.rise = leaf.sill - pavementY
    result.nearRise = leaf.sill - ground(...shift(leaf.point, leaf.facing, 3)).free
    result.standing = leaf.columns.every(([x,z,y]) => {
      let count = 0
      for (let i=0; i<21; i++) if ([10,11,12].includes(core.world_kind(x,y+i,z)&15)) count++
      return count >= 18
    })
  }
  for (const requested of starts) {
    let start = requested
    // An intersecting alley can interrupt the pavement. Stay on the same cross section.
    for (let d = 1; !ground(...start).paved && d <= 20; d++) {
      start = [d,-d].map(k => shift(requested,normal,k)).find(p => ground(...p).paved) ?? requested
    }
    // Walk along the pavement before turning in. If that line is blocked, try
    // lining up one metre nearer the building from the same start.
    async function go(point) {
      const approach = d => [shift(point, normal, d + (mouth[0]-point[0])*a + (mouth[1]-point[1])*b), point]
      const first = await walk(start, approach(20))
      if (first.reached) return { requested, ...first }
      const retry = await walk(start, approach(10))
      return { requested, ...retry, first }
    }
    const survey = await go(row.at)
    result.surveyTrips.push(survey)
    if (leaf) result.trips.push(row.upper ? survey : await go(leaf.point))
  }
  // Two metres off a setback wall can still be in the yard or inside its neighbour.
  // Keep those results and try again from the continuous sidewalk line, if there is one.
  if (line) {
    const [x, z] = line.start, [u, v] = line.end
    const depth = ((x-mouth[0])*(v-z) - (z-mouth[1])*(u-x)) / (a*(v-z) - b*(u-x))
    if (depth > 30) {
      const at = shift(mouth, normal, depth)
      result.streetDistance = depth
      if (leaf) result.streetRise = leaf.sill - ground(...at).free
      result.streetTrips = []
      for (const d of [-30, 30]) {
        const start = shift(at, [b, -a], d)
        result.streetTrips.push(ground(...start).paved ? await walk(start, [at, leaf?.point ?? row.at])
          : { start, reached: false, reason: 'off pavement' })
      }
    }
  }
  return result
}

const { rows, paths, film } = JSON.parse(readFileSync(0, 'utf8'))
const ends = Object.values(paths).flat()
const centre = [0,1].map(i => ends.reduce((s,p) => s+p[i], 0)/ends.length)
await open(...centre)
for (const [x,z] of ends) if (!holds(core,x-100,z-100,x+100,z+100,1)) throw Error('Incomplete block')
if (film) {
  const track = []
  const trial = await walk(film[0], film.slice(1), false, track)
  if (!trial.reached) throw Error('No continuous walk ' + JSON.stringify(trial))
  console.log(JSON.stringify(track))
} else {
  const pavements = {}
  for (const [side,[start,end]] of Object.entries(paths)) {
    const len = distance(start,end), n = [(start[1]-end[1])/len, (end[0]-start[0])/len]
    for (const d of [0,-5,-10]) {
      const a = shift(start,n,d), b = shift(end,n,d)
      if (!ground(...a).paved && d) continue
      const trial = await walk(a, [b], true)
      pavements[side+d] = { side, offset: 20 + d, ...trial }
      if (trial.reached) break
    }
  }
  const doors = []
  for (const row of rows) {
    const line = Object.values(pavements).find(p => p.side === row.side && p.reached)
    doors.push(await entrance(row, line))
  }
  console.log(JSON.stringify({ release: pointer.release, tileSize: levels()[0].size, doors, pavements }))
}
