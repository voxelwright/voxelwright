// The Cleave's clock and gesture (#332, page/cleave.ts), without a page: the GPU is a stand-in that answers every
// call, since only `step`, the gesture and `postFx` are asked about here.
//   - Reset during the strike (`clear`, main.ts on a reset): nothing is cut afterwards, and the picture goes back to
//     plain (no circle, no focus, no seam). Cleared while aimed or drawn, likewise.
//   - Flying fast through the strike: the cut is still made. A teleport is told by main.ts (`jumpEye`), not guessed
//     from how far the eye went.
//   - A hitch of 90 ms as the rings are due: the rings, the wind and the jolt still come.
//   - A flick: pressed, carried and let go between two frames, it cuts, from where the eye is.
//   - A trip on the 3D Map (entry.ts, driven with stubs for the page): the Cleave is over when the trip is asked for,
//     and a strike while diving is called off by the next frame of the dive.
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
const { createCleave } = await import('../../../engine/page/cleave.ts')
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
  // The Cleave is not told the eye jumped by how far it went (flying goes as far); main/tier2.ts tells it where it
  // moves the eye by a jump: an arrival, a trip on the map, a place given by the world, an interior's door, a reset.
  const { readdir, readFile } = await import('node:fs/promises')
  const mainDir = new URL('../places/sf/main/', import.meta.url)
  const mainFiles = (await readdir(mainDir)).filter((f) => f.endsWith('.ts')).sort()
  const tier2 = await readFile(new URL('tier2.ts', mainDir), 'utf8')
  const jump = tier2.match(/const jumpEye = [^\n]*\n/)
  assert.ok(jump, 'main/tier2.ts has one function that moves the eye by a jump')
  assert.match(jump[0], /cleave\?\.clear\(\)/, 'and it clears the Cleave')
  const allMain = [
    await readFile(new URL('../places/sf/main.ts', import.meta.url), 'utf8'),
    ...(await Promise.all(mainFiles.map((f) => readFile(new URL(f, mainDir), 'utf8')))),
  ].join('\n').replace(jump[0], '')
  const moves = [...allMain.matchAll(/Object\.assign\(pose, ([^)]*)\)/g)].filter((m) => !/^\{ yaw: [^}]*\}$/.test(m[1]))
  assert.deepEqual(moves.map((m) => m[0]), [], 'nothing else in main.ts or main/*.ts puts the eye somewhere else')
  const playFeatures = await readFile(new URL('play-features.ts', mainDir), 'utf8')
  const door = playFeatures.slice(playFeatures.indexOf('interiorSys = createInteriorSystem('), playFeatures.indexOf('walkInSys = '))
  assert.match(door, /onEnterChanged: \(inside\) => \{\s*jumped\(\)/, 'an interior\'s door (in and out) clears it')
  // (Source-level, #332 third review: a trip from the map is held to clear it from when it is asked for until the eye
  // is there, by whichever way it goes; the way in's dive is driven for real below.)
  const mapNav = await readFile(new URL('map-nav.ts', mainDir), 'utf8')
  const visit = mapNav.slice(mapNav.indexOf('onVisit: async'), mapNav.indexOf('interior: () =>', mapNav.indexOf('onVisit: async')))
  assert.match(visit, /^onVisit: async \([^)]*\) => \{\s*(\/\/[^\n]*\n\s*)*(?:getCleave\(\)|cleave)\?\.clear\(\)\s*visiting\+\+\s*try \{[\s\S]*\} finally \{ visiting-- \}/, 'a trip from the map clears the Cleave first, and counts itself under way until it is done, whatever happens')
  const combatSpells = await readFile(new URL('combat-spells.ts', mainDir), 'utf8')
  const spells = combatSpells.slice(combatSpells.indexOf('const stepSpells'), combatSpells.indexOf('cleave.step(dt', combatSpells.indexOf('const stepSpells')))
  assert.match(spells, /if \((?:getVisiting\(\)|visiting) > 0\) cleave\.clear\(\)/, 'and while one is under way, nothing is struck')
})

test('every jump of the eye in the way in and the way back clears the Cleave (#332)', async () => {
  // entry.ts and explore.ts move the eye on their own (a trip to a place, the way in to a roof, the way back home):
  // each moves it in one place, which tells main (`jumped`), and main/local-ui.ts hands them its own.
  const { readFile } = await import('node:fs/promises')
  const localUi = await readFile(new URL('../places/sf/main/local-ui.ts', import.meta.url), 'utf8')
  const entry = localUi.slice(localUi.indexOf('entryCtrl = createEntry({'), localUi.indexOf('entryCtrl = createEntry({') + 3000)
  assert.match(entry, /\bjumped\b/, 'main/local-ui.ts hands the way in its jump')
  for (const file of ['entry.ts', 'explore.ts']) {
    const src = await readFile(new URL(`../../../engine/page/${file}`, import.meta.url), 'utf8')
    const moves = [...src.matchAll(/Object\.assign\(pose, ([^\n]*)\)/g)].filter((m) => !/^\{ yaw: [^}]*\}$/.test(m[1]))
    assert.equal(moves.length, 1, `${file} puts the eye somewhere else in one place: ${moves.map((m) => m[0]).join('; ')}`)
    const line = src.slice(src.lastIndexOf('\n', moves[0].index) + 1, src.indexOf('\n', moves[0].index))
    assert.match(line, /o\.jumped\(\)/, `and there it clears the Cleave (${file}: ${line.trim()})`)
  }
})

test('a 90 ms hitch as the rings are due still sends them out, with the wind and the jolt', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([0, 10, 0], left, right)
  for (let i = 0; i < 9; i++) c.step(0.05, view())
  c.step(0.09, view())
  const out = fx()
  c.postFx(out)
  assert.ok(out.rings.age > 0, 'the rings went out')
  let maxJolt = 0, maxFovJump = 0, prevFov = null
  for (let i = 0; i < 90; i++) {
    const s = c.step(1 / 60, view())
    maxJolt = Math.max(maxJolt, Math.hypot(s.jolt[0], s.jolt[1], s.jolt[2]))
    if (prevFov !== null) maxFovJump = Math.max(maxFovJump, s.fovDelta - prevFov)
    prevFov = s.fovDelta
  }
  assert.ok(maxJolt > 0.04 && maxFovJump > 4, `the blast of air reached the eye and jolted the view (jolt=${maxJolt.toFixed(4)}, fovJump=${maxFovJump.toFixed(2)})`)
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

test('a trip on the 3D Map calls the Cleave off when it is asked for, and holds it so on the way (#332)', async () => {
  // #332 third review: the dive moved the eye frame by frame (`syncWorldToMap`) without telling `jumped`, and the
  // still way (reduced motion) waited 4.5 s before it did: a strike under way fired mid-trip, after the mover's world
  // had gone ahead to where the trip ends. Driven through the way in itself (`createEntry`), with a real Cleave.
  const el = () => {
    const e = { style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, hidden: false, textContent: '', width: 1, height: 1 }
    return Object.assign(e, { append() {}, prepend() {}, before() {}, remove() {}, setAttribute() {}, hasAttribute: () => false, addEventListener() {}, querySelector: () => el(), getContext: () => ({ drawImage() {} }), blur() {} })
  }
  const saved = { document: globalThis.document, matchMedia: globalThis.matchMedia, addEventListener: globalThis.addEventListener, removeEventListener: globalThis.removeEventListener, requestAnimationFrame: globalThis.requestAnimationFrame, innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight }
  const realTimeout = globalThis.setTimeout
  try {
    for (const still of [false, true]) {
      Object.assign(globalThis, {
        document: { createElement: el, getElementById: () => null, querySelector: () => null, head: el(), body: el(), documentElement: el(), activeElement: null },
        matchMedia: () => ({ matches: still }), addEventListener() {}, removeEventListener() {},
        requestAnimationFrame: (f) => realTimeout(f, 0), innerWidth: 1280, innerHeight: 720,
      })
      const { createEntry } = await import('../../../engine/page/entry.ts')
      const c = await made()
      let frame = null
      const pose = { x: 100, y: 20, z: 50, yaw: 0, pitch: 0 }
      const entry = createEntry({
        board: { id: 'b' }, boards: {}, first: { engaged: true, engage() {}, back() {} }, input: { always() {}, push: () => () => {}, held: () => false }, canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720 },
        pose, view: () => view(), fov: () => 60, setFov() {}, me: { on: false, walk() {} }, feet: () => 0,
        near: () => new Promise(() => {}), hold: () => new Promise(() => {}), focus() {}, whole: () => false, shot: (by) => { frame = by }, hush() {}, watch: () => () => {},
        ui: null, home: () => ({ at: [0, 0, 0], yaw: 0, pitch: 0, fov: 60 }), alight() {}, jumped: () => c.clear(),
        map: null, ensureMap: async () => true, leaveFar() {}, ground: {}, terrainAt: () => 100, day: () => 1,
      })
      const eye = () => [pose.x * 10, pose.y * 10, pose.z * 10]
      c.step(1 / 60, view(eye()))
      c.strike(eye(), left, right)
      assert.equal(c.phase, 'strike')
      void entry.visit(52125, 66340, 'North Beach', { cx: 100, cz: 50, yaw: 0, tilt: 0.9, span: 600, extrude: 1 })
      assert.equal(c.phase, 'idle', `the strike is over once the trip is asked for (${still ? 'still' : 'dive'})`)
      let cuts = 0, moved = 0
      const from = eye()
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => realTimeout(r, 4))
        // A strike while diving: the eye moved by the dive the next frame calls it off (main.ts also holds the Cleave
        // over while the way in is going, `stepSpells`, which covers the still way's wait).
        if (i === 40 && !still) c.strike(eye(), left, right)
        frame?.after(1 / 60)
        if (c.step(1 / 30, view(eye())).executeCut) cuts++
      }
      moved = Math.hypot(...eye().map((v, a) => v - from[a]))
      assert.equal(entry.state, 'going', 'it is still on its way')
      if (!still) assert.ok(moved > 1000, `the eye went a long way while diving: ${moved.toFixed(0)} cells`)
      assert.equal(cuts, 0, `nothing is cut on the way (${still ? 'still' : 'dive'})`)
      entry.cancelDive()
    }
  } finally {
    // (What Node has no own of is left stubbed: the still way's timers still run after this.)
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) globalThis[k] = v
  }
})
