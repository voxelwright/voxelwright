// The marked patrol car (#1972, sf/patrol-livery.mjs): a finished car repainted, with a light bar added. On a small made-up
// car, what a repaint can get wrong without anybody being told:
//
//   1. The door reads the right way round from outside on both sides, and the letters of its picture do not run into each other.
//   2. Glass, lamps and dark trim keep their colour, the roof and the doors are white, and the rest is black.
//   3. The light bar faces outward all round, stands on the roof, and has its red lamps on the driver's side.
//   4. Its lenses, and nothing else on it, are marked as warning lamps the way the car's shader reads them.
//   5. The civilian car's file and shape are left as they were.
//   6. Only the police drive it: traffic, kerbs and the Valet leave it out.
//   7. It weighs what the civilian car does, and one nobody has weighed is not shipped.
//   8. Its body has cells where the bar is, so a damaged car keeps it.
//   9. Summoned, its lenses and its light flash together (off the street: games/voxels-world/test/traffic-ai.mjs).
//
//   node ../kits/test/patrol-car.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readPng, writePng } from '../../engine/sf/detail.mjs'
import { readGlbParts } from '../../engine/sf/husk-read.mjs'
import { onlyPolice, pickCivilianPaint } from '../open-world/street/geometry.ts'
import { MARKED_PATROL } from '../../engine/page/traffic-ai.ts'
import { checkLamps, checkWeight } from '../../engine/sf/factory-car.mjs'
import { withCurb } from '../../engine/page/living/motor.ts'
import { createLivingFrame } from '../vehicles/living/frame.ts'
import { createLivingHeard } from '../vehicles/living/heard.ts'
import { PATROL_CARS, lightBar, paintPatrol, patrolGlb } from '../../engine/sf/patrol-livery.mjs'

const ok = (what) => console.log(`  ok   ${what}`)
const decal = readPng(readFileSync(new URL('../../engine/sf/cars/patrol-door.png', import.meta.url)))
const car = PATROL_CARS.caliber_hawk, S = 512

// Four flat panels, each a quarter of the picture: right door, left door, roof, bonnet. Millimetres.
const panels = [
  { uv: [0, 0], at: (u, v) => [-760 + 1520 * u, 300 - 900 * v, 900], n: [0, 0, 1] },
  { uv: [0.5, 0], at: (u, v) => [-760 + 1520 * u, 300 - 900 * v, -900], n: [0, 0, -1] },
  { uv: [0, 0.5], at: (u, v) => [-1300 + 1600 * u, 580, -520 + 1040 * v], n: [0, 1, 0] },
  { uv: [0.5, 0.5], at: (u, v) => [900 + 1400 * u, 200, -800 + 1600 * v], n: [0, 1, 0] },
]
const positions = [], normals = [], uvs = [], indices = []
for (const p of panels) {
  const first = positions.length / 3
  for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { positions.push(...p.at(u, v)); normals.push(...p.n); uvs.push(p.uv[0] + u / 2, p.uv[1] + v / 2) }
  indices.push(first, first + 1, first + 2, first, first + 2, first + 3)
}
const picture = (f) => { const d = new Uint8Array(S * S * 4); for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) d.set(f(x, y), 4 * (y * S + x)); return writePng(S, S, d) }
// On the bonnet: a strip of glass, a lamp, dark trim and an orange marker.
const strip = (x, y) => (x >= 300 && x < 480 ? [[300, 'glass'], [330, 'lamp'], [360, 'trim'], [390, 'marker']].findLast(([from]) => x >= 256 + from - 256 && y >= 300 && y < 330 && x < from + 20)?.[1] : undefined)
const basePng = picture((x, y) => { const s = strip(x, y); return s === 'trim' ? [12, 12, 13, 255] : s === 'marker' ? [220, 110, 20, 255] : s ? [60, 62, 64, 255] : [150, 152, 151, 255] })
const maskPng = picture((x, y) => { const s = strip(x, y); return [s === 'glass' ? 255 : 0, s === 'lamp' ? 255 : 0, 0, 0] })
const materialPng = picture(() => [255, 80, 200, 255])

const outside = { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), basePng, maskPng, materialPng }
const { colour } = paintPatrol({ outside, toMm: (p) => p, car, decal }), before = readPng(basePng).data
const texel = (x, y) => Array.from(colour.subarray(4 * (y * S + x), 4 * (y * S + x) + 3)), light = (c) => (c[0] + c[1] + c[2]) / 3

{
  // What somebody beside the car sees, left to right: the front is on their right at its right side, and on their left at its left.
  const [dw, dh] = [900, 620], seen = (side) => Array.from({ length: 60 * 90 }, (_, i) => {
    const u = ((i % 90) + 0.5) / 90, v = (Math.floor(i / 90) + 0.5) / 60, X = car.decal[0] + side * (u - 0.5) * dw, Y = car.decal[1] - (v - 0.5) * dh
    return light(texel(Math.floor(((X + 760) / 1520) * 256) + (side > 0 ? 0 : 256), Math.floor(((300 - Y) / 900) * 256)))
  })
  const drawn = (mirror) => Array.from({ length: 60 * 90 }, (_, i) => {
    const u = ((i % 90) + 0.5) / 90, v = (Math.floor(i / 90) + 0.5) / 60, j = 4 * (Math.floor(v * decal.height) * decal.width + Math.floor((mirror ? 1 - u : u) * decal.width)), a = decal.data[j + 3] / 255
    return 228 * (1 - a) + light([decal.data[j], decal.data[j + 1], decal.data[j + 2]]) * a
  })
  // (The lettering only: the star is the same either way round.)
  const off = (a, b) => a.slice(0, 27 * 90).reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / (27 * 90)
  for (const [side, name] of [[1, 'right'], [-1, 'left']]) assert.ok(off(seen(side), drawn(false)) < 0.6 * off(seen(side), drawn(true)), `the ${name} door reads the right way round (${off(seen(side), drawn(false)).toFixed(1)} off, mirrored ${off(seen(side), drawn(true)).toFixed(1)})`)
  // Letters: pieces of the picture above the star that do not touch. "HIGHWAY PATROL" has thirteen.
  const top = Math.floor(decal.height * 0.45), seenAt = new Uint8Array(decal.width * top), solid = (i) => decal.data[4 * i + 3] > 128
  let pieces = 0
  for (let i = 0; i < seenAt.length; i++) {
    if (seenAt[i] || !solid(i)) continue
    let n = 0, touchesEnd = false
    const todo = [i]; seenAt[i] = 1
    while (todo.length) {
      const j = todo.pop(), x = j % decal.width, y = (j - x) / decal.width
      n++; touchesEnd ||= y === top - 1
      for (const [a, b] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) if (a >= 0 && b >= 0 && a < decal.width && b < top && !seenAt[b * decal.width + a] && solid(b * decal.width + a)) { seenAt[b * decal.width + a] = 1; todo.push(b * decal.width + a) }
    }
    const star = touchesEnd && Math.abs((i % decal.width) - decal.width / 2) < decal.width * 0.2
    if (n > 400 && !star) pieces++
  }
  assert.equal(pieces, 13, 'each letter on the door stands by itself')
  ok('the door reads the right way round on both sides, and its thirteen letters stand apart')
}
{
  for (const [x, y, name] of [[310, 315, 'glass'], [340, 315, 'a lamp'], [370, 315, 'dark trim'], [400, 315, 'a coloured marker']]) assert.deepEqual(texel(x, y), Array.from(before.subarray(4 * (y * S + x), 4 * (y * S + x) + 3)), `${name} keeps its colour`)
  assert.ok(light(texel(128, 384)) > 200 && light(texel(5, 130)) < 40 && light(texel(450, 450)) < 40 && light(texel(60, 30)) > 200, 'white roof and doors on a black car')
  ok('glass, lamps, trim and markers keep their colour; roof and doors are white and the rest is black')
}
const bar = lightBar(car.bar)
{
  const at = (i) => bar.positions.slice(3 * i, 3 * i + 3), nor = (i) => bar.normals.slice(3 * i, 3 * i + 3)
  let volume = 0
  for (let t = 0; t < bar.indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => at(bar.indices[t + k])), e = b.map((v, k) => v - a[k]), f = c.map((v, k) => v - a[k])
    const face = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]], n = nor(bar.indices[t])
    assert.ok(Math.hypot(...face) < 1e-6 || face[0] * n[0] + face[1] * n[1] + face[2] * n[2] > 0, `triangle ${t / 3} faces the way its light does`)
    volume += (a[0] * face[0] + a[1] * face[1] + a[2] * face[2]) / 6
  }
  const ys = bar.positions.filter((_, i) => i % 3 === 1), zs = bar.positions.filter((_, i) => i % 3 === 2)
  for (const side of [-1, 1]) assert.ok(Math.min(...ys.filter((_, i) => side * zs[i] > 0)) < car.bar.y, 'a foot let into the roof on each side')
  assert.ok(volume > 0 && Math.max(...ys) > car.bar.y + 60 && Math.max(...zs) === -Math.min(...zs), 'a closed bar across the roof')
  ok(`the light bar faces outward all round (${bar.indices.length / 3} triangles) and stands on the roof`)

  // The shader: a texel is a warning lamp where head and tail lamp are both above .22, and follows the blue pulse where its lens is more blue than red.
  const count = { red: [0, 0], blue: [0, 0] }
  for (let i = 0; i < bar.width * bar.height; i++) {
    const [r, g, b] = bar.colour.subarray(4 * i, 4 * i + 3), lit = Math.min(bar.mask[4 * i + 1], bar.mask[4 * i + 2]) / 255 > 0.22, dark = Math.max(r, g, b) < 40
    assert.equal(lit, !dark, 'the lenses shine, and the housing does not')
    assert.equal(bar.mask[4 * i], 0, 'no glass in it')
    if (lit) count[b > r ? 'blue' : 'red'][(i % bar.width) * 2 < bar.width ? 0 : 1]++
  }
  // The picture runs along z, from the car's left to its right.
  const edge = Math.max(...zs), housing = (v) => v * bar.height < 8 || v * bar.height > bar.height - 8
  for (let i = 0; i < zs.length; i++) assert.ok(housing(bar.uvs[2 * i + 1]) || Math.abs(bar.uvs[2 * i] - (zs[i] / edge + 1) / 2) < 1e-6, `point ${i} shows the lens that lies there`)
  assert.ok(count.blue[0] === 0 && count.red[0] > 1000 && count.blue[1] > 1000, 'red on the driver\'s side, blue on the other')
  ok('its lenses, and nothing else, are warning lamps: red on the driver\'s side, blue on the other')
}
{
  // The same car as a file.
  const bin = [], views = [], view = (b) => { const bytes = Buffer.from(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength), pad = Buffer.alloc((4 - (bytes.length % 4)) % 4), at = bin.reduce((n, c) => n + c.length, 0); bin.push(bytes, pad); views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length }); return views.length - 1 }
  const unit = Float32Array.from(outside.positions, (v) => v / 1000), middle = [0, 1, 2].map((k) => { const l = unit.filter((_, i) => i % 3 === k); return (Math.min(...l) + Math.max(...l)) / 2 })
  for (let i = 0; i < unit.length; i++) unit[i] -= middle[i % 3]
  const accessors = [[unit, 'VEC3', 5126], [outside.normals, 'VEC3', 5126], [outside.uvs, 'VEC2', 5126], [outside.indices, 'SCALAR', 5125]].map(([d, type, componentType]) => ({ bufferView: view(d), componentType, type, count: d.length / { SCALAR: 1, VEC2: 2, VEC3: 3 }[type] }))
  const images = [basePng, maskPng, materialPng].map((p, i) => ({ bufferView: view(p), mimeType: 'image/png', name: ['base', 'mask', 'material'][i] }))
  const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'outside', mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }], accessors, bufferViews: views, images, textures: [{ source: 0 }, { source: 1 }, { source: 2 }], materials: [{ name: 'outside', pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extras: { maskTexture: { index: 1 }, materialTexture: { index: 2 } } }], buffers: [{ byteLength: bin.reduce((n, c) => n + c.length, 0) }] }
  let text = Buffer.from(JSON.stringify(json)); text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)])
  const body = Buffer.concat(bin), head = Buffer.alloc(20), mid = Buffer.alloc(8)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + body.length, 8); head.writeUInt32LE(text.length, 12); head.writeUInt32LE(0x4e4f534a, 16); mid.writeUInt32LE(body.length, 0); mid.writeUInt32LE(0x004e4942, 4)
  const glb = Buffer.concat([head, text, mid, body]), copy = Buffer.from(glb), xs = unit.filter((_, i) => i % 3 === 0)
  const made = readGlbParts(patrolGlb(glb, { car_length_mm: (Math.max(...xs) - Math.min(...xs)) * 1000 }, 'caliber_hawk').glb), was = readGlbParts(glb)
  assert.ok(glb.equals(copy), 'the civilian file is not written to')
  assert.deepEqual(made.map((p) => p.name), ['outside', 'lamp_bar'])
  for (const k of ['positions', 'normals', 'uvs', 'indices']) assert.deepEqual(Array.from(made[0][k]), Array.from(was[0][k]), `the car's ${k} are as they were`)
  assert.ok(Buffer.from(made[0].maskPng).equals(Buffer.from(was[0].maskPng)) && !Buffer.from(made[0].basePng).equals(Buffer.from(was[0].basePng)) && made[1].maskPng && made[1].materialPng, 'its mask is as it was, its colour is new, and the bar has pictures of its own')
  const lit = (png) => { const { data } = readPng(png); let n = 0; for (let i = 0; i < data.length; i += 4) if (Math.min(data[i + 1], data[i + 2]) > 56) n++; return n }
  assert.equal(lit(made[1].maskPng), bar.mask.reduce((n, _, i) => n + (i % 4 === 1 && Math.min(bar.mask[i], bar.mask[i + 1]) > 56 ? 1 : 0), 0), 'the file marks the lenses as warning lamps')
  assert.throws(() => patrolGlb(glb, { car_length_mm: 4600 }, 'rove'), /no patrol paint/, 'a car without an entry is refused')
  ok('the civilian car\'s file and shape are as they were; the patrol car has the bar as one more part')
}
{
  const of = (id, ...names) => ({ id, variants: names.map((name) => ({ name })) }), marked = of(MARKED_PATROL, 'patrol'), sedan = of('patrol', 'patrol', 'black', 'blue')
  assert.ok(onlyPolice(marked) && onlyPolice(of(MARKED_PATROL, 'patrol', 'black')) && onlyPolice({ id: MARKED_PATROL }) && !onlyPolice(sedan) && !onlyPolice(of('caliber_hawk', 'black')) && !onlyPolice(of('rove')), 'the marked car is the police\'s alone, and the cars people drive are not')
  assert.notEqual(sedan.variants[pickCivilianPaint(sedan, () => 0, () => 0)].name, 'patrol', 'the older police model is still parked in plain paint')
  // Each list that hands out cars asks that one rule.
  for (const [file, call] of [['kits/open-world/street/traffic-spawn.ts', '!onlyPolice(m)'], ['kits/open-world/street/models-render.ts', '!onlyPolice(m!)'], ['engine/sf/valet-fleet.mjs', 'onlyPolice({ ...rec, id })']]) assert.ok(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').includes(call), `${file} leaves the marked car out`)
  ok('only the police drive it: traffic, its cast and the Valet leave it out')
}
{
  const motor = { front: 0, feet: [] }
  assert.ok(withCurb(motor, MARKED_PATROL).mass?.mass > 1000)
  assert.deepEqual(withCurb(motor, MARKED_PATROL), withCurb(motor, 'caliber_hawk'), 'its weight and traits are the civilian car\'s')
  checkWeight(MARKED_PATROL, motor)
  checkWeight('bus', { ...motor, mass: { mass: 12500 } })
  assert.throws(() => checkWeight('a_new_car', motor), /a_new_car has no weight.*CURB/)
  // The centres of the first patrol pack, whose bar was counted with the head and tail lamps, beside the civilian car's.
  const lamps = (head, tail) => ({ lamps: { head: [[head, 30, -26], [head, 30, 26]], tail: [[tail, 35, -23], [tail, 35, 23]] } })
  checkLamps(lamps(81.6, -88.1), 49)
  checkLamps({ lamps: { head: null, tail: null } }, 49)
  for (const [head, tail] of [[5.3, -88.1], [81.6, -39.1]]) assert.throws(() => checkLamps(lamps(head, tail), 49), /lamps' centre is/)
  ok('it weighs what the civilian car does; a car with no weight, or with its beams starting on the roof, is not shipped')
}
{
  // A summoned car is drawn and lit by the player's own cars (kits/vehicles/living), each by its own clock.
  const body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], born: { low: [0, 0, 0], com: [0, 0, 0] }, lamps: [0, 0, 0, 0] }
  const thing = { id: 21, alive: true, strobes: true, size: [49, 16, 21], low: [0, 0, 0], motor: { front: 0 }, husk: { id: MARKED_PATROL } }
  const ls = { things: [thing], riding: thing, looks: new Map(), dents: new Map(), lampClock: 0, lampState: [0, 0, 0], dentId: (t) => t.id, isCarved: () => false, o: { piece: () => body }, where: () => ({ at: [0, 8, 0], rot: [0, 0, 0, 1] }), computeLampMask: () => 0 }
  const frame = createLivingFrame(ls), heard = createLivingHeard(ls)
  const lit = () => { const n = [0, 0]; frame.lights({ addVehicle() {}, addPoint: (_x, _y, _z, r, _g, b) => { n[r > b ? 0 : 1]++ } }); return n }
  let bright = 0
  for (let i = 0; i < 60; i++) {
    ls.lampClock = i / 30
    const seen = heard.huskCars(MARKED_PATROL, []), light = lit()
    assert.equal(seen.length, 1)
    seen[0].strobe.forEach((level, k) => { bright += level > 0.15; assert.equal(light[k] > 0, level > 0.15, `at ${ls.lampClock.toFixed(2)} s the ${k ? 'blue' : 'red'} lens and light agree`) })
  }
  thing.strobes = false
  assert.ok(bright > 30 && lit().every((n) => n === 0) && heard.huskCars(MARKED_PATROL, [])[0].strobe.every((v) => v === 0), 'and both are dark with the siren off')
  // One taken off the street is the street's to light: lit here too, it would be lit twice.
  Object.assign(thing, { strobes: true, husk: undefined, modelId: MARKED_PATROL })
  assert.ok(lit().every((n) => n === 0), 'a car off the street is not lit here as well')
  ok('summoned, its lenses and the light it throws flash together')
}
console.log('ok')
