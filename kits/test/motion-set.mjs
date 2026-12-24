// #2498. Poses the Style C rig from the player's motion set (engine/sf/characters/player.mot) and asks what somebody watching
// would: shoes stand on the ground and stay there, the body moves at its gait's speed, no joint snaps, both sides are
// covered. The limits are in centimetres and metres a second, never the set's own numbers. The same checks are then run on
// takes broken on purpose, and must refuse each.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { brotliCompressSync } from 'node:zlib'
import { fromQuat, loadRig, pose, skin, treads } from '../../engine/sf/motion/rig.mjs'
import { parseMotionSet, rotationInto } from '../characters/motion-set.ts'

const STAND_CM = 2        // a carrying sole, off the ground either way
const SLIDE_CM = 2        // its tread, over one whole contact
const SINK_CM = 2         // any shoe under the road
const SPEED = { walk: [1.5, 0.15], jog: [3.7, 0.3], run: [5.3, 0.4], sprint: [7, 0.7] } // m/s: target, how far off a person would let pass
// How far a joint may be from where its last three frames were taking it. A shoe landing from a run does this too: the
// pack's recorded clips reach 12 cm at a walk and 21 in the sprint, so the limit grows with the body's speed: its most in
// the fifth of a second either side, since a shoe that stops a sprint lands as hard as the sprint was.
const SNAP_CM = 12, SNAP_CM_A_MPS = 2
const FLIP_DEG = 60       // a joint's turn in one frame of 1/30 s (the pack's recorded sprint reaches 73)

let passed = 0
const ok = msg => { passed++; console.log(`  ok  ${msg}`) }
const url = new URL('../../engine/sf/characters/player.mot', import.meta.url), file = readFileSync(url)
const set = parseMotionSet(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength))
const sources = JSON.parse(readFileSync(new URL('../../engine/sf/motion/sources.json', import.meta.url), 'utf8'))
const rig = loadRig(), soles = treads(rig)

// ── The file ──

assert.equal(set.fps, 30)
assert.deepEqual(set.joints, rig.names, 'the joints are the pack\'s, in its order')
let next = 0
for (const t of set.takes) { assert.equal(t.first, next, `${t.name} follows the take before it`); assert.ok(t.count >= 15, `${t.name} lasts half a second`); next += t.count }
assert.equal(next, set.frames)
assert.equal(new Set(set.takes.map(t => t.name)).size, set.takes.length, 'names are unique')
const packed = brotliCompressSync(file).length / 1e6
assert.ok(packed < 3, `${packed.toFixed(2)} MB after brotli`)
const told = new Map(sources.takes.flatMap(e => [[e.name, e], ...(e.mirror ? [[e.mirror, e]] : [])]))
for (const t of set.takes) {
  const e = told.get(t.name)
  assert.ok(e, `${t.name} has a source`)
  assert.equal(t.mirrored, e.mirror === t.name)
  for (const k of ['prompt', 'seed', 'sample', 'date', 'rights', 'rawSha256']) assert.ok(e[k] !== undefined, `${t.name}: its source says ${k}`)
}
ok(`${set.takes.length} takes, ${(set.frames / 30).toFixed(0)} s, ${packed.toFixed(2)} MB after brotli, every take with its source`)

// ── The motion ──

const read = t => Array.from({ length: t.count }, (_, i) => {
  const f = t.first + i, q = [0, 0, 0, 0]
  return {
    root: [set.root[f * 3] / 10, set.root[f * 3 + 1] / 10, set.root[f * 3 + 2]],
    hip: [0, 1, 2].map(k => set.hips[f * 3 + k] / 10),
    local: rig.names.map((_, j) => { rotationInto(set, f, j, q); return [...q] }),
    on: [set.contacts[f] & 3, set.contacts[f] >> 2 & 3],
  }
})
const extend = (t, frames) => {
  // A loop is checked over its seam: half a second of it again, from where `wrap` says it stands.
  if (!t.loop) return frames
  const [x, z, h] = [t.wrap[0] / 10, t.wrap[1] / 10, t.wrap[2]], c = Math.cos(h), s = Math.sin(h)
  return [...frames, ...frames.slice(0, 15).map(f => ({ ...f, root: [x + c * f.root[0] + s * f.root[1], z - s * f.root[0] + c * f.root[1], f.root[2] + h] }))]
}

function faults(t, given) {
  const frames = extend(t, given), P = frames.map(f => pose(rig, f.local.map(fromQuat), f.hip, f.root)), out = [], worst = { stand: 0, slide: 0, snap: 0, turn: 0 }
  soles.forEach((which, s) => {
    const T = P.map(p => skin(rig, p, which)), side = s ? 'right' : 'left'
    let at = null
    T.forEach((v, f) => {
      let low = Infinity
      for (let i = 1; i < v.length; i += 3) low = Math.min(low, v[i])
      low *= 100
      if (low < -SINK_CM) out.push(`${side} shoe ${(-low).toFixed(1)} cm under the ground at frame ${f}`)
      if (!frames[f].on[s]) { at = null; return }
      worst.stand = Math.max(worst.stand, Math.abs(low))
      if (Math.abs(low) > STAND_CM) out.push(`${side} shoe carries ${low.toFixed(1)} cm off the ground at frame ${f}`)
      if (at) {
        // The points of the tread on the road now and a frame ago, all of them alike, whatever the shoe does as a whole.
        let x = 0, z = 0, n = 0
        for (let i = 0; i < v.length; i += 3) if (v[i + 1] < low / 100 + 0.006 && T[f - 1][i + 1] < at.low + 0.006) { x += v[i] - T[f - 1][i]; z += v[i + 2] - T[f - 1][i + 2]; n++ }
        if (n) { at.x += x / n; at.z += z / n }
        const cm = Math.hypot(at.x, at.z) * 100
        worst.slide = Math.max(worst.slide, cm)
        if (cm > SLIDE_CM) out.push(`${side} shoe slid ${cm.toFixed(1)} cm by frame ${f}`)
        at.low = low / 100
      } else at = { x: 0, z: 0, low: low / 100 }
    })
  })
  const mps = frames.map((b, f) => f ? 30 * Math.hypot(b.root[0] - frames[f - 1].root[0], b.root[1] - frames[f - 1].root[1]) : 0)
  const near = mps.map((_, f) => Math.max(...mps.slice(Math.max(0, f - 6), f + 7)))
  for (let f = 1; f < P.length; f++) for (let j = 0; j < rig.names.length; j++) {
    const a = frames[f - 1].local[j], b = frames[f].local[j], turn = 2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]))) * 180 / Math.PI
    worst.turn = Math.max(worst.turn, turn)
    if (turn > FLIP_DEG) out.push(`${rig.names[j]} turns ${turn.toFixed(0)} degrees in frame ${f}`)
    if (f < 3) continue
    const at = k => P[f - k].pos[j], cm = 100 * Math.hypot(...[0, 1, 2].map(c => at(0)[c] - 3 * at(1)[c] + 3 * at(2)[c] - at(3)[c]))
    worst.snap = Math.max(worst.snap, cm)
    if (cm > SNAP_CM + SNAP_CM_A_MPS * near[f]) out.push(`${rig.names[j]} snaps ${cm.toFixed(1)} cm at frame ${f}`)
  }
  const gait = t.tags.find(g => SPEED[g])
  if (t.tags.includes('steady') && gait && !t.tags.includes('tired')) {
    const v = [], n = given.length
    for (let f = 1; f < n; f++) v.push(Math.hypot(given[f].root[0] - given[f - 1].root[0], given[f].root[1] - given[f - 1].root[1]) * 30)
    const mean = v.reduce((a, b) => a + b, 0) / v.length
    worst.speed = mean
    if (Math.abs(mean - SPEED[gait][0]) > SPEED[gait][1]) out.push(`${gait} goes ${mean.toFixed(2)} m/s, not ${SPEED[gait][0]}`)
    if (gait === 'jog' || gait === 'run' || gait === 'sprint') {
      // Clothed running strides keep knees separated (no knock-kneed pinch) and elbows/hands clear of the jacket/backpack.
      const I = rig.index
      let kneeSum = 0, worstArmIn = 0
      for (let f = 0; f < n; f++) {
        const p = P[f], h = frames[f].root[2], rx = Math.cos(h), rz = -Math.sin(h)
        const kL = p.pos[I.LeftLeg], kR = p.pos[I.RightLeg]
        kneeSum += (kR[0] - kL[0]) * rx + (kR[2] - kL[2]) * rz
        const c = [(p.pos[I.Spine1][0] + p.pos[I.Spine2][0]) / 2, (p.pos[I.Spine1][1] + p.pos[I.Spine2][1]) / 2, (p.pos[I.Spine1][2] + p.pos[I.Spine2][2]) / 2]
        for (const [side, fore, hand] of [[-1, I.LeftForeArm, I.LeftHand], [1, I.RightForeArm, I.RightHand]]) {
          for (const j of [fore, hand]) {
            const pt = p.pos[j], dx = pt[0] - c[0], dy = pt[1] - c[1], dz = pt[2] - c[2]
            if (dy < -0.45 || dy > 0.18) continue
            const outX = side * (dx * rx + dz * rz), backZ = dx * Math.sin(h) + dz * Math.cos(h)
            if (backZ > -0.16 && backZ < 0.22 && outX < 0.15) worstArmIn = Math.max(worstArmIn, 0.15 - outX)
          }
        }
      }
      const meanKneeCm = kneeSum / n * 100
      if (meanKneeCm < 17.5) out.push(`${gait} knees too narrow (${meanKneeCm.toFixed(1)} cm avg < 17.5 cm)`)
      if (worstArmIn > 0.001) out.push(`${gait} arm clips torso by ${(worstArmIn * 100).toFixed(1)} cm`)
    }
  }
  return { out, worst }
}

const all = set.takes.map(t => ({ t, ...faults(t, read(t)) }))
for (const { t, out, worst } of all) console.log(`      ${t.name.padEnd(26)} ${(t.count / 30).toFixed(1)} s  stand ${worst.stand.toFixed(1)}  slide ${worst.slide.toFixed(1)}  snap ${worst.snap.toFixed(1)} cm  turn ${worst.turn.toFixed(0)}°${worst.speed ? `  ${worst.speed.toFixed(2)} m/s` : ''}${out.length ? '  FAULTS ' + out.length : ''}`)
const bad = all.filter(a => a.out.length)
assert.equal(bad.length, 0, bad.map(a => `${a.t.name}: ${a.out.slice(0, 3).join('; ')}`).join('\n'))
ok('every take stands within 2 cm, slides under 2 cm a contact, snaps no joint and keeps its speed')

// ── What there is to search ──

const has = (...tags) => set.takes.filter(t => tags.every(g => t.tags.includes(g)))
for (const g of ['walk', 'jog', 'sprint']) for (const kind of ['steady', 'start', 'stop']) assert.ok(has(g, kind).length, `${kind} ${g}`)
assert.ok(has('idle').length, 'a standing idle')
const sided = ['start', 'turn', 'arc', 'spot'], TURNED = 0.5
for (const kind of sided) for (const t of has(kind)) {
  const side = t.tags.includes('left') ? 1 : t.tags.includes('right') ? -1 : 0
  if (!side) continue
  const f = read(t), h = f.at(-1).root[2] - f[0].root[2]
  assert.ok(h * side > TURNED, `${t.name} turns ${(h * 180 / Math.PI).toFixed(0)} degrees, positive is left`)
  const other = t.tags.map(g => g === 'left' ? 'right' : g === 'right' ? 'left' : g)
  assert.ok(has(...other).length, `${t.name} has its other side`)
}
for (const g of ['jog', 'sprint']) for (const kind of ['start', 'turn']) for (const a of ['90', '180']) for (const side of ['left', 'right']) assert.ok(has(g, kind, a, side).length, `${kind} ${g} ${a} ${side}`)
for (const g of ['walk', 'jog', 'sprint']) {
  // Either shoe is the last to land: a stop on one foot only makes half the stops wait a step.
  const last = new Set(has('stop', g).map(t => { const f = read(t); for (let i = f.length - 1; i > 0; i--) for (const s of [0, 1]) if (f[i].on[s] && !f[i - 1].on[s]) return s }))
  assert.equal(last.size, 2, `stops from ${g} end on either foot`)
}
ok('left and right alike for starts, turns and arcs; stops on either foot')

// ── It refuses a broken take ──

const jog = set.takes.find(t => t.tags.includes('steady') && t.tags.includes('jog') && !t.tags.includes('tired')), good = () => read(jog)
const refuse = (what, frames, want) => { const { out } = faults(jog, frames); assert.ok(out.some(o => want.test(o)), `${what}: not noticed (${out[0] ?? 'nothing found'})`) }
refuse('a body slowed under the same feet', good().map(f => ({ ...f, root: [f.root[0], f.root[1] * 0.8, f.root[2]] })), /slid/)
refuse('a body 3 cm up', good().map(f => ({ ...f, hip: [f.hip[0], f.hip[1] + 0.03, f.hip[2]] })), /off the ground/)
refuse('a body 3 cm down', good().map(f => ({ ...f, hip: [f.hip[0], f.hip[1] - 0.03, f.hip[2]] })), /under the ground/)
refuse('a knee from another frame', good().map((f, i, a) => i !== 20 ? f : { ...f, local: f.local.map((q, j) => j === rig.index.LeftLeg ? a[29].local[j] : q) }), /snaps|turns/)
refuse('a jog at a run', good().map(f => ({ ...f, root: [f.root[0], f.root[1] * 1.3, f.root[2]] })), /goes/)
ok('a slid, floating, sunk, snapped or hurried take is refused')

// ── It refuses a table that asks for what the file has not got ──

{
  const size = file.readUInt32LE(4), table = () => JSON.parse(file.subarray(8, 8 + size).toString()), rest = file.subarray((8 + size + 3) & ~3)
  const made = (t) => { const text = Buffer.from(JSON.stringify(t)), head = Buffer.alloc((8 + text.length + 3) & ~3); head.write('MOT1'); head.writeUInt32LE(text.length, 4); text.copy(head, 8); const all = Buffer.concat([head, rest]); return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength) }
  assert.equal(parseMotionSet(made(table())).frames, set.frames, 'written again it is read again')
  const bad = {
    'a take of a hundred million frames': (t) => { t.takes[0].count = 1e8 },
    'a take that begins past the end': (t) => { t.takes[0].first = t.frames },
    'a take that begins before the start': (t) => { t.takes[0].first = -1 },
    'takes that share frames': (t) => { t.takes[1].first = 0; t.takes[1].count = t.frames },
    'a take with no name': (t) => { delete t.takes[0].name },
    'a loop that goes nowhere': (t) => { Object.assign(t.takes[0], { loop: true, wrap: [0, null, 0] }) },
    'a million million frames a second': (t) => { t.fps = 1e12 },
    'no frames a second': (t) => { t.fps = 0 },
    'no takes': (t) => { t.takes = [] },
    'no joints': (t) => { t.joints = [] },
  }
  for (const [what, spoil] of Object.entries(bad)) { const t = table(); spoil(t); assert.throws(() => parseMotionSet(made(t)), /^Error: motion set/, what) }
  const long = Buffer.from(file); long.writeUInt32LE(0xfffffff0, 4)
  for (const b of [long, file.subarray(0, 6)]) assert.throws(() => parseMotionSet(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), /^Error: motion set/, 'cut short')
  ok(`${Object.keys(bad).length + 2} broken files are refused before anything is made of them`)
}
console.log(`motion-set: ${passed} checks passed`)
