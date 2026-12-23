// The other players and the player's own car on both maps (#2447), without a page or a GPU: where each mark goes on the
// corner map (at its place, or on the rim the way it lies), which way it points, where the names are written on the full
// map, what is done with a name a stranger typed, where one is set down beside a friend, and whose car is marked.
//
//   node games/voxels-world/test/map-people.mjs
import { cornerSpot, mapName, markTurn, placeNames } from '../../../engine/page/minimap/people.ts'
import { cameraMatrices, projectMapPoint } from '../../../engine/page/map-gpu.ts'
import { beside, createMapPeople } from '../places/sf/main/map-people.ts'
import { colourOf, COLOURS } from '../../../engine/rules/player-colour.mjs'
import * as presence from '../../../engine/page/presence.ts'

let failed = 0, checked = 0
const check = (ok, what) => { checked++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
const deg = (a) => a * 180 / Math.PI
const apart = (a, b) => Math.abs(deg(markTurn(a, b)))

console.log('the corner map: at their place, or on the rim the way they are')
const W = 210, H = 140, INSET = 5
/** The corner map's own camera (minimap/system.ts), standing at `me` and looking along `yaw`. */
const cornerCam = (me, yaw, span = 132) => ({ cx: me.x, cz: me.z, yaw, tilt: 0.88, span, style: 0, extrude: 0.92, targetOffsetY: -0.24, playerX: me.x, playerZ: me.z, routeAlong: 0, routeFadeLen: 18, time: 0, destActive: false, destX: 0, destZ: 0, night: 0 })
const on = (me, yaw, keeps = [], span) => {
  const vp = cameraMatrices(cornerCam(me, yaw, span), W / H).vp
  const project = (x, z) => projectMapPoint(vp, x, 1, z, W, H), [px, py] = project(me.x, me.z)
  return { px, py, project, at: (x, z) => cornerSpot(project, x, z, me, px, py, yaw, W, H, INSET, 7, keeps, 7.6) }
}
const me = { x: 6400, z: -2100 }
{
  const { px, py, at, project } = on(me, 0)
  check(px > 60 && px < W - 60 && py > 40 && py < H - 10, `(the player's own arrow is in the picture: ${px.toFixed(0)}, ${py.toFixed(0)})`)
  const near = at(me.x + 12, me.z - 20), true_ = project(me.x + 12, me.z - 20)
  check(!near.rim && Math.hypot(near.x - true_[0], near.y - true_[1]) < 1e-6, 'someone in the picture is at their own place')
  check(near.x > px && near.y < py, 'and north-east of the player is up and to the right with north up')
  for (const yaw of [0, 1.1, -2.4, Math.PI]) {
    const m = on(me, yaw)
    let worst = 0, off = 0
    for (let k = 0; k < 72; k++) {
      const b = k / 72 * Math.PI * 2, s = m.at(me.x + Math.sin(b) * 900, me.z - Math.cos(b) * 900)
      const edge = Math.min(s.x - INSET, W - INSET - s.x, s.y - INSET, H - INSET - s.y)
      if (!s.rim || edge < -0.01 || edge > 3) off++
      // Left, right, ahead and behind are never mixed up: tilted, the map squeezes the way ahead, so the angle itself is not kept.
      const true_ = markTurn(b, yaw), shown = Math.atan2(s.x - m.px, -(s.y - m.py))
      if (Math.sin(true_) * Math.sin(shown) < -1e-3 || Math.cos(true_) * Math.cos(shown) < -1e-3) worst++
    }
    check(!off && !worst, `facing ${deg(yaw).toFixed(0)}: 72 ways round at 900 m, each is on the rim (${off} not) and on its own side of the player (${worst} not)`)
  }
}
{
  // Walking out of the picture, a mark goes to the rim just where it left; also sideways and behind, on a turned map.
  let jump = 0
  for (const yaw of [0.6, -1.9]) for (let k = 0; k < 24; k++) {
    const m = on(me, yaw), b = k / 24 * Math.PI * 2
    let was = null
    for (let r = 4; r < 400; r += 0.5) { const s = m.at(me.x + Math.sin(b) * r, me.z - Math.cos(b) * r); if (was) jump = Math.max(jump, Math.hypot(s.x - was.x, s.y - was.y)); was = s }
  }
  check(jump < 6, `a mark never jumps as they walk away, in the picture or off it (most ${jump.toFixed(1)} px for half a metre)`)
}
{
  const keeps = [{ x: 105, y: 5, r: 6.8 }], { at } = on(me, 0, keeps)
  const a = at(me.x, me.z - 900)
  check(a.rim && Math.hypot(a.x - 105, a.y - 5) >= 14, `due north, a mark is slid off the compass (${Math.hypot(a.x - 105, a.y - 5).toFixed(1)} px apart)`)
  keeps.push({ x: a.x, y: a.y, r: 7.6 })
  const b = at(me.x + 1, me.z - 900)
  check(Math.hypot(b.x - a.x, b.y - a.y) >= 15 && b.rim, `and a second friend that way is beside the first, not under them (${Math.hypot(b.x - a.x, b.y - a.y).toFixed(1)} px)`)
  const same = on(me, 0).at(me.x, me.z)
  check(Number.isFinite(same.x + same.y + same.out) && !same.rim, 'someone standing on the player is on the player')
}
check(apart(markTurn(Math.PI / 2, 0), Math.PI / 2) < 1e-6 && apart(markTurn(0.3, 0.3), 0) < 1e-6 && apart(markTurn(-3.1, 3.1), 0.083) < 0.2, 'an arrow points east for someone facing east on a map north up, straight up for someone facing as the map does, and turns the short way')

console.log('names on the full map')
{
  const over = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  const crowd = (n, spread, seed = 7) => { let r = seed; const next = () => (r = (r * 16807) % 2147483647) / 2147483647; return Array.from({ length: n }, () => ({ x: 400 + (next() - 0.5) * spread, y: 300 + (next() - 0.5) * spread, r: 10, tw: 60 + next() * 70, th: 21 })) }
  for (const [n, spread, w, h, what] of [[7, 260, 800, 600, 'seven friends within a few streets'], [7, 90, 800, 600, 'seven in one crowd'], [3, 40, 390, 844, 'three together on a phone']]) {
    const marks = crowd(n, spread).map((m) => (w < 500 ? { ...m, x: m.x - 220, y: m.y + 80 } : m)), put = placeNames(marks, w, h)
    let names = 0, pins = 0, out = 0
    put.forEach((p, i) => { put.forEach((q, j) => { if (j > i && over(p.box, q.box) > 1) names++ }); marks.forEach((m, j) => { if (j !== i && over(p.box, [m.x - m.r, m.y - m.r, m.x + m.r, m.y + m.r]) > 40) pins++ }); if (p.box[0] < 0 || p.box[1] < 0 || p.box[2] > w || p.box[3] > h) out++ })
    check(put.length === n && names === 0 && out === 0, `${what}: every name is written, none on another (${names}) or off the map (${out}); on another's mark ${pins}`)
  }
  const edge = placeNames([{ x: 790, y: 300, r: 10, tw: 90, th: 21 }], 800, 600)[0]
  check(edge.box[2] <= 780, 'at the right edge a name goes to the left')
  const kept = placeNames([{ x: 400, y: 300, r: 10, tw: 90, th: 21, side: 1 }], 800, 600)[0]
  check(kept.side === 1, 'a name stays on the side it was on while there is room')
  check(mapName('Bram') === 'Bram' && [...mapName('x'.repeat(5000))].length === 18 && mapName('x'.repeat(5000)).endsWith('…'), 'a long name is cut to length')
  check(mapName('\u202Egnp\u0000\n\t a\u200B  b\u2028') === 'gnp a b' && mapName('') === 'Someone' && mapName('\u200B') === 'Someone' && mapName({}) === 'Someone', 'one with letters that turn the line round, or none that can be seen, does no harm')
  check(mapName('🙂'.repeat(40)) === `${'🙂'.repeat(17)}…`, 'and an emoji is not cut in half')
}

console.log('a player\'s own colour')
check(presence.colourOf === colourOf && COLOURS.includes(colourOf('someone')) && colourOf('a') !== colourOf('b'), 'the page and the door work it out by the same rule')
{
  // How far apart two colours look (OKLab): 0.02 is just seen side by side; on a map they are small and apart.
  const lab = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
  }
  const far = (a, b) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i])), least = (list) => list.reduce((a, b) => b[0] < a[0] ? b : a)
  const own = least(COLOURS.map((c) => [far(c, '#ff5533'), c])), two = least(COLOURS.flatMap((a, i) => COLOURS.slice(i + 1).map((b) => [far(a, b), `${a} and ${b}`])))
  check(own[0] > 0.12, `no friend is the colour of the player's own arrow (nearest ${own[1]}, ${own[0].toFixed(3)} away)`)
  check(two[0] > 0.08, `and no two friends' colours look the same (nearest ${two[1]}, ${two[0].toFixed(3)} apart)`)
}

console.log('set down beside a friend')
/** Level ground at 100: road where x < 0, pavement for 30 cells east of it, then a wall of a building. */
const land = (extra = () => 0, height = () => 100) => ({ within: () => true, feet: (x, z) => height(x, z), kind: (x, y, z) => { const e = extra(x, y, z); if (e) return e; const g = height(x, z); return y < g ? (x < 0 ? 6 : x < 30 ? 7 : 1) : x >= 30 && x < 90 && y < g + 200 ? 9 : 0 } })
const far = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]) / 10
{
  const him = [10, 100, 0], a = beside(land(), him, [[10, 0, 15]])
  check(a && a.at[0] >= 0 && a.at[0] < 30 && a.at[1] === 100 && far(a.at, him) >= 2 && far(a.at, him) <= 5, `on the pavement he stands on, a few metres off (${a && far(a.at, him).toFixed(1)} m)`)
  check(a && apart(a.yaw, Math.atan2(him[0] - a.at[0], -(him[2] - a.at[2]))) < 1, 'facing him')
  const b = beside(land(), him, [[10, 0, 15], [a.at[0], a.at[2], 34]])
  check(b && Math.hypot(b.at[0] - a.at[0], b.at[2] - a.at[2]) >= 34, 'not in the car that is parked there')
  const roof = beside(land(), [10, 260, 0], [])
  check(roof && roof.at[1] === 100, 'on the street under someone up on a roof or in the air')
  const room = beside(land((x, y, z) => (y >= 100 && Math.max(Math.abs(x - 10), Math.abs(z)) === 18 ? 9 : 0)), [10, 100, 0], [])
  check(room === null || far(room.at, him) <= 12.1, 'behind a wall only if there is nothing better')
  check(beside(land(() => 0, (x, z) => (Math.hypot(x - 10, z) < 20 ? 100 : 20)), him, []) === null, 'and nowhere rather than down a cliff')
  check(beside({ within: () => false, feet: () => NaN, kind: () => 0 }, him, []) === null, 'nor on ground that is not in yet')
}

console.log('who is here, and whose car is whose')
{
  const thing = (id, x, more = {}) => ({ id, alive: true, at: [x, 100, 0], ...more })
  const alive = { riding: null, driving: null, things: [], where: (t) => (t.at ? { at: t.at, rot: [0, 0, 0, 1], front: [1, 0, 0] } : null) }
  const self = { on: true, feet: { at: [0, 100, 0], yaw: 0, speed: 0 }, aloft: false, isDown: false }
  let list = null, kept = null, busy = null
  const p = createMapPeople({ everyone: () => list, alive, me: self, pose: { x: 0, z: 0 }, keptCar: () => kept, busy: () => busy })
  p.step(0.016)
  const none = p.people()
  p.step(0.016)
  check(none.length === 0 && p.people() === none && p.myCar() === null, 'alone and on foot: nobody, no car, and nothing made for it')
  const one = (by, at, more = {}) => ({ by, name: by, at, yaw: 1, player: true, colour: '#ffffff', ...more })
  list = [one('bram', [400, 100, -300], { riding: 'car-1', passive: true }), one('seat', [1, 1, 1], { player: false }), one('bad', [NaN, 0, 0]), one('cleo', [5, 100, 5])]
  p.step(0.016)
  check(p.people().map((m) => m.by).join() === 'bram,cleo' && p.people()[0].x === 40 && p.people()[0].z === -30 && p.people()[0].riding && !p.people()[1].riding && p.people()[0].passive === true && !p.people()[1].passive, 'players only, in metres, in a car or not; one with no place is left out')
  list = Array.from({ length: 5000 }, (_, i) => one(`p${i}`, [i, 0, 0]))
  p.step(0.016)
  check(p.people().length === 64, 'a server that tells of thousands is not believed')
  list = [one('bram', [400, 100, -300])]; p.step(0.016)
  check(p.why('bram') === null && p.why('nobody') !== null, 'one may go to a friend who is here')
  const refused = (set, back) => { set(); const w = p.why('bram'); back(); return typeof w === 'string' && w.length > 4 }
  const car = thing(1, 900, { ref: 'r1' })
  check(refused(() => { alive.riding = alive.driving = car }, () => { alive.riding = alive.driving = null }) && refused(() => { self.aloft = true }, () => { self.aloft = false }) && refused(() => { self.isDown = true }, () => { self.isDown = false }) && refused(() => { busy = 'Not now, please' }, () => { busy = null }) && refused(() => { list[0].at = [30, 100, 0] }, () => { list[0].at = [400, 100, -300] }), 'but not while driving, falling, knocked down or in a chase, nor when with them already')

  alive.things.push(car); p.step(0.016)
  check(p.myCar() === null, 'a car on the street is nobody\'s')
  alive.riding = alive.driving = car; p.step(0.016)
  check(p.myCar() === null, 'the one being driven has no mark')
  alive.riding = alive.driving = null; car.at = [950, 100, 20]; p.step(0.016)
  check(p.myCar()?.x === 95 && Math.abs(p.myCar().yaw - Math.PI / 2) < 1e-9, 'once out of it, it is marked where it stands, the way it points')
  const again = thing(9, 955, { ref: 'r1' })
  car.alive = false; alive.things.splice(0, 1); p.step(0.5)
  check(p.myCar()?.x === 95, 'while its record is made anew in a shared world the mark stays')
  alive.things.push(again); p.step(0.016)
  check(p.myCar()?.x === 95.5, 'and goes on with the new body of the same record')
  const other = thing(3, 100); alive.things.push(other); alive.riding = alive.driving = other; p.step(0.016); alive.riding = alive.driving = null; p.step(0.016)
  check(p.myCar()?.x === 10, 'taking another car makes that one the player\'s')
  other.alive = false; p.step(0.016)
  check(p.myCar() === null, 'a car that is destroyed is not marked')
  alive.riding = alive.driving = again; p.step(0.016); alive.riding = alive.driving = null; again.state = { wrecked: true }; p.step(0.016)
  check(p.myCar() === null, 'nor one that is wrecked')
  kept = thing(4, 700); alive.things.push(kept); p.step(0.016)
  check(p.myCar()?.x === 70, 'one brought by the garage is the player\'s before they have driven it')
  const board = thing(5, 10, { controls: 'board' }); alive.things.push(board); alive.riding = alive.driving = board; p.step(0.016); alive.riding = alive.driving = null; p.step(0.016)
  check(p.myCar()?.x === 70, 'and riding a board does not make it their car')
  const friends = thing(6, 300); alive.things.push(friends); alive.riding = friends; p.step(0.016)
  check(p.myCar()?.x === 70, 'a passenger in a friend\'s car still has their own marked where it stands')
  alive.riding = null; p.step(0.016)
  check(p.myCar()?.x === 70, 'and the friend\'s car is not theirs once they are out of it')
}
console.log(failed ? `\n${failed} of ${checked} failed` : `\nall ${checked} ok`)
process.exit(failed ? 1 : 0)
