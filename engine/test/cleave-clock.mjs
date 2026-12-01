// The Cleave's clock and gesture (#332, page/cleave.ts), without a page: the GPU is a stand-in that answers every
// call, since only `step`, the gesture and `postFx` are asked about here.
//   - Reset during the strike (`clear`, main.ts on a reset): nothing is cut afterwards, and the picture goes back to
//     plain (no circle, no focus, no seam). Cleared while aimed or drawn, likewise.
//   - Flying fast through the strike: the cut is still made. A teleport is told by main.ts (`jumpEye`), not guessed
//     from how far the eye went.
//   - A hitch of 90 ms as the rings are due: the rings, the wind and the quake still come.
//   - A flick: pressed, carried and let go between two frames, it cuts, from where the eye is.
//
//   node test/cleave-clock.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

const stub = () => new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : stub()), apply: () => stub() })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= new Proxy({}, { get: () => 1 })
globalThis.GPUTextureUsage ??= new Proxy({}, { get: () => 1 })
const device = new Proxy({}, {
  get: (_, k) => k === 'createRenderPipelineAsync' ? async () => stub()
    : k === 'createShaderModule' ? () => ({ getCompilationInfo: async () => ({ messages: [] }) })
    : stub(),
})
const { createCleave } = await import('../page/cleave.ts')
const made = () => createCleave({ device, sceneFormat: 'rgba16float' }, 'rgba16float', {})

const view = (eye = [100, 20, 50]) => ({ eye, forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 })
const fx = () => ({ rings: { at: [0, 0, 0], normal: [0, 0, 0], mid: [0, 0, 0] }, seam: { eye: [0, 0, 0], normal: [0, 0, 0], e1: [0, 0, 0], e2: [0, 0, 0] }, line: [0, 0, 0, 0] })
const left = [-0.6, 0, -1], right = [0.6, 0, -1]

test('reset during the strike: nothing is cut after it, and the picture is plain again', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([0, 10, 0], left, right)
  assert.equal(c.phase, 'strike')
  c.step(0.05, view())
  c.clear()
  let cuts = 0
  for (let i = 0; i < 60; i++) if (c.step(1 / 30, view()).executeCut) cuts++
  assert.equal(c.phase, 'idle', 'the strike is over once cleared')
  assert.equal(cuts, 0, 'no cut is made after a reset')
  const out = fx()
  c.postFx(out)
  assert.equal(out.mode, 0)
  assert.equal(out.circle, 0)
  assert.equal(out.focus, 0)
  assert.equal(out.seam.glow, 0)
  assert.equal(out.rings.age, 0)
})

test('flying fast through the strike: the cut is still made, and its rings and seam follow', async () => {
  // #332: a strike was called off when the eye went 20 m from where it was struck, which flying does at 60 m/s (and
  // faster high up, or at speed on wheels): the cut itself was lost.
  // 60 m/s, and 300 m/s (as flying goes high up): cells a frame at 30 frames a second.
  for (const per of [20, 100]) {
    const c = await made()
    const eye = [100, 20, 50]
    c.step(1 / 60, view(eye))
    c.strike(eye, left, right)
    let cuts = 0, glow = 0, rings = 0
    for (let i = 1; i <= 60; i++) {
      if (c.step(1 / 30, view([100 + i * per, 20, 50])).executeCut) cuts++
      const out = fx()
      c.postFx(out)
      if (cuts) { glow = Math.max(glow, out.seam.glow); rings = Math.max(rings, out.rings.age) }
    }
    assert.equal(cuts, 1, `the cut is made once, the eye going ${per * 3} m/s`)
    assert.ok(glow > 0, `and the seam glows after it, the eye going ${per * 3} m/s`)
    assert.ok(rings > 0, `and the rings go out, the eye going ${per * 3} m/s`)
  }
})

test('cleared while aimed or while drawn (a teleport, a reset): nothing is struck after, and the view is plain', async () => {
  for (const at of ['aim', 'draw']) {
    const c = await made()
    c.step(1 / 60, view())
    c.pointerDown()
    if (at === 'draw') { c.pointerDown(); c.steer(0.4, 0) }
    assert.equal(c.phase, at)
    c.clear()
    assert.equal(c.phase, 'idle', `cleared while ${at === 'aim' ? 'aimed' : 'drawn'}`)
    c.pointerUp()
    let cuts = 0
    for (let i = 0; i < 60; i++) if (c.step(1 / 30, view()).executeCut) cuts++
    assert.equal(cuts, 0, `no cut after a clear while ${at}`)
    const out = fx()
    c.postFx(out)
    assert.equal(out.focus, 0)
    assert.equal(out.circle, 0)
  }
})

test('every jump of the eye in main.ts clears the Cleave (#332)', async () => {
  // The Cleave is not told the eye jumped by how far it went (flying goes as far); main.ts tells it where it moves
  // the eye by a jump: an arrival, a trip on the map, a place given by the world, an interior's door, a reset.
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../page/main.ts', import.meta.url), 'utf8')
  const jump = src.match(/const jumpEye = [^\n]*\n/)
  assert.ok(jump, 'main.ts has one function that moves the eye by a jump')
  assert.match(jump[0], /cleave\?\.clear\(\)/, 'and it clears the Cleave')
  const rest = src.replace(jump[0], '')
  const moves = [...rest.matchAll(/Object\.assign\(pose, ([^)]*)\)/g)].filter((m) => !/^\{ yaw: [^}]*\}$/.test(m[1]))
  assert.deepEqual(moves.map((m) => m[0]), [], 'nothing else in main.ts puts the eye somewhere else')
  const door = src.slice(src.indexOf('interiorSys = createInteriorSystem('), src.indexOf('walkInSys = '))
  assert.match(door, /onEnterChanged: \(inside\) => \{\s*jumped\(\)/, 'an interior\'s door (in and out) clears it')
})

test('every jump of the eye in the way in and the way back clears the Cleave (#332)', async () => {
  // entry.ts and explore.ts move the eye on their own (a trip to a place, the way in to a roof, the way back home):
  // each moves it in one place, which tells main.ts (`jumped`), and main.ts hands them its own.
  const { readFile } = await import('node:fs/promises')
  const main = await readFile(new URL('../page/main.ts', import.meta.url), 'utf8')
  const entry = main.slice(main.indexOf('entryCtrl = createEntry({'), main.indexOf('entryCtrl = createEntry({') + 3000)
  assert.match(entry, /\bjumped\b/, 'main.ts hands the way in its jump')
  for (const file of ['entry.ts', 'explore.ts']) {
    const src = await readFile(new URL(`../page/${file}`, import.meta.url), 'utf8')
    const moves = [...src.matchAll(/Object\.assign\(pose, ([^\n]*)\)/g)].filter((m) => !/^\{ yaw: [^}]*\}$/.test(m[1]))
    assert.equal(moves.length, 1, `${file} puts the eye somewhere else in one place: ${moves.map((m) => m[0]).join('; ')}`)
    const line = src.slice(src.lastIndexOf('\n', moves[0].index) + 1, src.indexOf('\n', moves[0].index))
    assert.match(line, /o\.jumped\(\)/, `and there it clears the Cleave (${file}: ${line.trim()})`)
  }
})

test('a 90 ms hitch as the rings are due still sends them out, with the wind and the quake', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([0, 10, 0], left, right)
  for (let i = 0; i < 9; i++) c.step(0.05, view())
  c.step(0.09, view())
  const out = fx()
  c.postFx(out)
  assert.ok(out.rings.age > 0, 'the rings went out')
  let shake = 0
  for (let i = 0; i < 90; i++) shake = Math.max(shake, c.step(1 / 60, view()).shake)
  assert.ok(shake > 0, 'the blast of air reached the eye and shook the ground')
})

test('a flick pressed, carried and let go between two frames cuts, from where the eye is', async () => {
  const c = await made()
  const eye = [321, 45, -87]
  c.step(1 / 60, view(eye))
  assert.ok(c.pointerDown(), 'the point is taken out')
  c.pointerDown()
  assert.equal(c.phase, 'draw')
  c.steer(0.4, 0)
  c.pointerUp()
  assert.equal(c.phase, 'strike', 'the flick is a stroke, not too short a one')
  let cut
  for (let i = 0; i < 30 && !cut; i++) cut = c.step(1 / 30, view(eye)).executeCut
  assert.ok(cut, 'the cut is made')
  assert.deepEqual(cut.eye, eye, 'the sheet goes through the eye the stroke was drawn from')
})
