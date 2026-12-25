// The street's lamps, stop signs and poles on the page (#1450), with no GPU: the list of what stands, what the core says
// as one falls, the arc's timing (two players see one arc; no strobe), what hangs from a pole that went, and the meshes.
// Run with node --test engine/test/street-furniture.mjs. In the game, drawn and driven into: test/sf-knock.mjs.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { within } from '../../../engine/page/outline.ts'
import { createFurniture, furnitureView, LAMP, openFurniture, POLE, rotate, setFurnitureView, sparksView, STOP } from '../../../engine/page/street-furniture.ts'
import { furnitureMesh, insulator, LAMP_LIGHT, MATTER, SHAPES, VERTEX_WORDS } from '../../../engine/page/street-furniture-mesh.ts'
import { bladesAt, createStreetNames, signName } from '../../../engine/page/street-names.ts'
import { read as readTold } from '../../../engine/page/told.ts'
import { auditInvisibleHits } from '../places/sf/main/physics-mover-effects.ts'
import { tieWires } from '../../../engine/page/wire-ties.ts'

const LAMP_AT = [1000, 100, 2000], POLE_AT = [1200, 100, 2000]
/** One tile's things as the core lists them: what, foot x y z, high, facing x z (thousandths), the pavement's top (tenths). */
const words = (...things) => Int32Array.from(things.flatMap(([what, at, high, toward = [1, 0]]) => [what, ...at, high, toward[0] * 1000, toward[1] * 1000, (at[1] + 1) * 10]))
const piece = () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], meshDrawn: false, born: { low: [0, 0, 0], com: [0, 0, 0] } })
/** A body whose middle is at the foot, so its turn is about the foot. */
const bodyAt = (at) => { const p = piece(); p.born.low = [at[0], at[1] + 1, at[2]]; p.pos = [at[0], at[1] + 1, at[2]]; return p }
const world = (f, over = {}) => (dt) => f.step(dt, [1000, 120, 2000], over.kind ?? (() => 1), () => true, () => 101, over.crackle ?? null)
const felled = (what, at, id = 7, toward = [1, 0]) => ({ id, what, at, toward, how: 1 })

test('a wall fitting that falls is not taken for a lamp or a pole', () => {
  const audit = (how) => auditInvisibleHits({ struck: [], felled: [{ ...felled(LAMP, LAMP_AT), how }] }, null, 0, 0, 5120, null)
  assert.equal(audit(1), 1, 'a lamp whose tile is not up is a hit on something unseen')
  assert.equal(audit(256 | 1), 0)
  assert.equal(audit(512 | 1), 0, 'nor is a street tree')
  // physics-bridge.ts hands each fall to one of the three.
  const bridge = readFileSync(new URL('../places/sf/main/physics-bridge.ts', import.meta.url), 'utf8')
  assert.match(bridge, /for \(const f of told\.felled\) if \(!fallenFittings\.felled\(f\) && !fallenTrees\.felled\(f, moving\.get\(f\.id\)\) && FURNITURE_ON\) furniture\.felled\(/)
})

test('a tile is listed once, and a lamp that stands lights the street from its head', () => {
  const f = createFurniture(), list = words([LAMP, LAMP_AT, 83])
  f.hear('0_0', list)
  const revision = f.revision
  f.hear('0_0', list)
  assert.equal(f.revision, revision)
  assert.equal([...f.things].length, 1)
  const at = f.lamps(1000, 2000, 500)
  assert.equal(at.length, 3)
  assert.ok(Math.hypot(at[0] - 1000 - LAMP_LIGHT[0], at[1] - 101 - LAMP_LIGHT[1], at[2] - 2000) < 1e-6, `${[...at]}`)
})

test('one turned to +z points its arm there', () => {
  const f = createFurniture()
  f.hear('0_0', words([LAMP, LAMP_AT, 83, [0, 1]]))
  const at = f.lamps(1000, 2000, 500)
  assert.ok(Math.abs(at[0] - 1000) < 0.01 && Math.abs(at[2] - 2000 - LAMP_LIGHT[0]) < 0.01, `${[...at]}`)
})

test('a lamp that falls goes dark, follows its body, and arcs the same for every player', () => {
  const one = () => {
    const f = createFurniture(), p = bodyAt(LAMP_AT), heard = [], step = world(f, { kind: () => 0, crackle: (at, size, kind) => heard.push(kind) })
    f.hear('0_0', words([LAMP, LAMP_AT, 83]))
    f.felled(felled(LAMP, LAMP_AT), p, true)
    assert.equal(f.lamps(1000, 2000, 500).length, 0, 'it still lights the street')
    assert.ok(p.meshDrawn, "its cells are drawn over the mesh")
    const lights = [], seen = new Map()
    let most = 0
    for (let t = 0; t < 6; t += 1 / 60) {
      step(1 / 60)
      for (const q of f.pops) seen.set(q.seed, q)
      most = Math.max(most, f.pops.reduce((n, q) => n + q.sparks, 0))
      f.lights({ addPoint: (...a) => lights.push(a) }, 1)
    }
    return { f, heard, lights, most, seen: [...seen.values()] }
  }
  const a = one(), b = one()
  assert.deepEqual(a.seen, b.seen)
  assert.ok(a.most > 120, `${a.most} sparks at most`)
  assert.ok(a.lights.length > 60, 'its arcs light nothing')
  assert.ok(a.lights.every((l) => l.every(Number.isFinite)))
  assert.ok(a.heard.includes('arc'))
  assert.equal(a.f.pops.length, 0, 'sparks that never go out')
  assert.equal(a.f.arcing, 0, 'it arcs for ever')
})

test('no arc flashes brightly more than three times in any second', () => {
  for (let k = 0; k < 40; k++) {
    const f = createFurniture(), at = [1000 + k * 37, 100, 2000 - k * 53], step = (dt) => f.step(dt, at, () => 0, () => true, () => 101, null), born = new Map()
    f.felled(felled(k & 1 ? POLE : LAMP, at), bodyAt(at), true)
    for (let t = 0; t < 6; t += 1 / 120) { step(1 / 120); for (const q of f.pops) if (q.size > 0.5) born.set(q.seed, q.born) }
    const bright = [...born.values()].sort((x, y) => x - y)
    for (let i = 1; i < bright.length; i++) assert.ok(bright[i] - bright[i - 1] > 0.42, `two bright flashes ${(bright[i] - bright[i - 1]).toFixed(3)} s apart at ${at}`)
    for (let i = 3; i < bright.length; i++) assert.ok(bright[i] - bright[i - 3] > 1, `four bright flashes in ${(bright[i] - bright[i - 3]).toFixed(2)} s at ${at}`)
  }
})

test('a stop sign falls without a spark', () => {
  const f = createFurniture()
  f.hear('0_0', words([STOP, LAMP_AT, 27]))
  f.felled(felled(STOP, LAMP_AT), bodyAt(LAMP_AT), true)
  for (let t = 0; t < 2; t += 1 / 60) { world(f, { kind: () => 0 })(1 / 60); assert.equal(f.pops.length, 0) }
})

test('one that was already down when its tile came is down, and does not arc', () => {
  const f = createFurniture()
  f.hear('0_0', words([LAMP, LAMP_AT, 83]))
  world(f, { kind: () => 0 })(1 / 60)
  assert.equal(f.lamps(1000, 2000, 500).length, 0)
  assert.equal(f.arcing, 0)
})

test('one listed before its ground came, or changed while the eye was away, is asked about once it can be', () => {
  const f = createFurniture()
  let has = false, gone = true, asked = 0, eye = [1000, 120, 2000]
  const step = (s) => { for (let t = 0; t < s; t += 0.1) f.step(0.1, eye, () => { asked++; return gone ? 0 : 12 }, () => has, () => 101, null) }
  f.hear('0_0', words([LAMP, LAMP_AT, 83]))
  step(3)
  assert.deepEqual([asked, f.lamps(1000, 2000, 500).length], [0, 3])
  has = true
  step(1)
  assert.equal(f.lamps(1000, 2000, 500).length, 0, 'it was gone when its ground came, and it lights the street')
  // Put back while the eye is elsewhere.
  eye = [9000, 120, 2000]; gone = false
  f.changed()
  step(3)
  eye = [1000, 120, 2000]
  step(1)
  assert.equal(f.lamps(1000, 2000, 500).length, 3, 'it stands again, and is dark')
  asked = 0
  step(5)
  assert.equal(asked, 0, 'what was answered is asked again')
})

test('its body gone, the page draws its cells again if it is born anew', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT)
  f.felled(felled(LAMP, LAMP_AT), p, true)
  f.gone(7)
  assert.equal(p.meshDrawn, false)
  assert.equal(f.fallen.size, 0)
})

test('a lamp that lies in the street has no light of its own cells', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT)
  f.felled(felled(LAMP, LAMP_AT), p, true)
  assert.equal(p.unlit, true)
  assert.equal(f.gone(7), true, 'who draws it anew is not told that it was one')
  assert.equal(f.gone(7), false)
})

test('with every lamp near by down, none is lit; only a page that was told of none asks the tiles', () => {
  const f = createFurniture()
  assert.equal(f.known, false)
  f.hear('0_0', words([LAMP, LAMP_AT, 83]))
  f.felled(felled(LAMP, LAMP_AT), bodyAt(LAMP_AT), true)
  assert.equal(f.known, true)
  assert.equal(f.lamps(1000, 2000, 500).length, 0)
})

test('past its tiles it lets go of the farthest, and the makers are told to list that one again', () => {
  const f = createFurniture(), forgotten = []
  f.onForget = (tile) => forgotten.push(tile)
  const tell = (x) => f.hear(`${x}_0`, words([STOP, [x * 2500 + 9, 100, 9], 27]))
  for (let x = 0; x < 500; x++) tell(x)
  assert.equal([...f.things].length, 400)
  assert.deepEqual(forgotten, Array.from({ length: 100 }, (_, x) => `${x}_0`))
  // Back where it began, its things come back as they are told again, and it is the far end that goes.
  tell(0)
  assert.ok([...f.things].some((t) => t.x === 9), 'a tile come back to has invisible posts')
  assert.equal(forgotten.at(-1), '499_0')
})

test('what draws it waits for no sparks, and if it fails to open the things are cells at once, with no page error', async () => {
  const said = [console.error, console.warn], errors = [], warns = []
  console.error = (why) => { errors.push(String(why)) }
  console.warn = (why) => { warns.push(String(why)) }
  try {
    for (const { fails, sparks } of [{ fails: false, sparks: true }, { fails: false, sparks: false }, { fails: true, sparks: true }]) {
      setFurnitureView(null)
      errors.length = warns.length = 0
      const f = createFurniture(), p = bodyAt(LAMP_AT)
      let tries = 0, cells = 0, threw = 0
      f.hear('0_0', words([LAMP, LAMP_AT, 83]))
      f.felled(felled(LAMP, LAMP_AT), p, true)
      await openFurniture({
        view: async () => { tries++; if (fails) throw new Error('no pipeline'); return { stats: {} } },
        sparks: async () => { threw++; assert.ok(furnitureView(), 'the sparks come first'); if (!sparks) throw new Error('no module'); return {} },
        cells: () => { cells++ }, lost: () => false,
      }, f)
      await new Promise((go) => setTimeout(go, 1))
      // By the time it answers, the things are seen one way or the other: nothing solid is left to a later try.
      assert.deepEqual([Boolean(furnitureView()), cells, p.meshDrawn, f.isCellsOnly], fails ? [false, 1, false, true] : [true, 0, true, false], `fails ${fails}: it is solid and nobody sees it`)
      assert.deepEqual([tries, threw, Boolean(sparksView())], [1, fails ? 0 : 1, !fails && sparks])
      if (fails) {
        const q = bodyAt(LAMP_AT)
        f.felled({ ...felled(LAMP, LAMP_AT), id: 8 }, q, true)
        assert.ok(!q.meshDrawn)
        // The night runs failed on this: a page that put the cells back has recovered, and says so as a warning.
        assert.deepEqual(errors, [])
        assert.match(warns.join(), /furniture/)
      }
    }
  } finally { [console.error, console.warn] = said; setFurnitureView(null) }
})

test('sparks that never come hold nobody up', async () => {
  const f = createFurniture(), said = console.error
  let told = ''
  console.error = (why) => { told = String(why) }
  try {
    const go = { cells: () => {}, lost: () => false, view: async () => ({ stats: {} }) }
    setFurnitureView(null)
    // (CodeRabbit on #1454: whatever shaders are made after these waited with them)
    assert.equal(await Promise.race([openFurniture({ ...go, sparks: () => new Promise(() => {}) }, f).then(() => 'open'), new Promise((late) => setTimeout(late, 200, 'late'))]), 'open')
    assert.ok(furnitureView() && !sparksView())
    await openFurniture({ ...go, sparks: async () => { throw new Error('no module') } }, f)
    await new Promise((turn) => setTimeout(turn, 1))
    assert.match(told, /sparks/)
  } finally { console.error = said; setFurnitureView(null) }
})

test('a view that does not answer in time gives cells back then, asks for no second one, and keeps none of the GPU', async () => {
  const said = [console.error, console.warn], errors = []
  console.error = (why) => { errors.push(String(why)) }
  console.warn = () => {}
  try {
    for (const late of ['never', 'comes', 'fails']) {
      setFurnitureView(null)
      let tries = 0, cells = 0, come, fail, freed = 0
      const f = createFurniture()
      // (CodeRabbit on #1454: the things stayed solid and unseen, and held up every shader after them. #1461: each
      // retry asked for the pipelines again, behind the first ones, for 40 s more of the same.)
      const open = openFurniture({ view: () => { tries++; return new Promise((go, no) => { come = go; fail = no }) }, sparks: async () => ({}), cells: () => { cells++ }, lost: () => false, patience: 5 }, f)
      assert.equal(await Promise.race([open.then(() => 'on'), new Promise((wait) => setTimeout(wait, 1000, 'late'))]), 'on')
      assert.deepEqual([tries, cells, f.isCellsOnly], [1, 1, true], 'cells are back as soon as it is given up')
      if (late === 'comes') come({ stats: {}, destroy() { freed++ } })
      if (late === 'fails') fail(new Error('after all'))
      await new Promise((go) => setTimeout(go, 20))
      assert.deepEqual([tries, cells, Boolean(furnitureView()), freed], [1, 1, false, late === 'comes' ? 1 : 0])
      assert.deepEqual(errors, [])
    }
  } finally { [console.error, console.warn] = said; setFurnitureView(null) }
})

test('it is opened as soon as the march is made, ahead of the shaders that would keep it waiting', () => {
  // Its patience runs while its pipelines wait for a compile slot (#1660: two at a time, first come first).
  const text = readFileSync(new URL('../places/sf/main/pipelines.ts', import.meta.url), 'utf8')
  const opened = text.indexOf('void ensureFurniture()')
  assert.ok(opened > 0 && opened < text.indexOf('createLazyPasses({') && opened < text.indexOf('createFirst5mPrewarm('), 'asked for only by the warm-up, behind every heavy pass')
})

test('a wall built where a lamp fell is not the lamp', () => {
  for (const seen of [true, false]) {
    const f = createFurniture(), p = bodyAt(LAMP_AT), steel = 12 | 9 << 8
    let is = steel
    const step = world(f, { kind: () => is })
    if (seen) f.hear('0_0', words([LAMP, LAMP_AT, 83]))
    step(1)
    is = 0
    f.felled(felled(LAMP, LAMP_AT), p, true)
    if (!seen) f.hear('0_0', words([LAMP, LAMP_AT, 83]))
    const stands = (kind) => { is = kind; f.changed(); for (let k = 0; k < 5; k++) step(1); return f.lamps(1000, 2000, 500).length }
    assert.deepEqual([stands(0), stands(7 | 1 << 8), stands(0), stands(steel)], [0, 0, 0, 3], `seen standing before: ${seen}`)
  }
})

test('the world put back, everything stands, nothing lies about and nothing arcs', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT), step = world(f)
  f.hear('0_0', words([LAMP, LAMP_AT, 83]))
  f.felled(felled(LAMP, LAMP_AT), p, true)
  step(1 / 60)
  assert.ok(f.arcing && f.pops.length && f.fallen.size)
  const was = [f.revision, f.stir]
  f.clear()
  assert.deepEqual([f.arcing, f.pops.length, f.fallen.size, f.lamps(1000, 2000, 500).length], [0, 0, 0, 3])
  assert.ok(f.revision !== was[0] && f.stir !== was[1], 'nobody hears of it')
  // The solver lost but the world kept: what fell is down, with nothing to show for it.
  const g = createFurniture()
  g.hear('0_0', words([LAMP, LAMP_AT, 83]))
  g.felled(felled(LAMP, LAMP_AT), bodyAt(LAMP_AT), true)
  g.bodiless()
  world(g, { kind: () => 0 })(1 / 60)
  assert.deepEqual([g.fallen.size, g.lamps(1000, 2000, 500).length], [0, 0])
})

test('one that fell before its tile came takes its true height when it comes', () => {
  const f = createFurniture(), p = bodyAt(POLE_AT)
  f.felled(felled(POLE, POLE_AT), p, false)
  const body = f.fallen.get(7), told = f.told, foot = f.foot(body)[1]
  const list = words([POLE, POLE_AT, 74])
  list[7] += 5
  f.hear('0_0', list)
  assert.equal([...f.things].length, 1)
  assert.deepEqual([body.thing.high, body.thing.top], [74, 101.5])
  assert.ok(Math.abs(f.foot(body)[1] - foot - 0.5) < 1e-9, 'its foot stays at the guess')
  assert.notEqual(f.told, told, 'its line is not tied again')
})

test('its sparks are thrown when they were due, however long a frame is', () => {
  const pops = (dt) => {
    const f = createFurniture(), seen = new Map()
    f.felled(felled(LAMP, LAMP_AT), bodyAt(LAMP_AT), true)
    for (let t = 0; t < 4.5; t += dt) { world(f, { kind: () => 0 })(dt); for (const q of f.pops) seen.set(q.seed, q.born) }
    return [...seen.values()]
  }
  const fine = pops(1 / 240)
  for (const dt of [1 / 60, 1 / 15, 1 / 4]) {
    const rough = pops(dt)
    assert.equal(rough.length, fine.length)
    for (let i = 0; i < fine.length; i++) assert.ok(Math.abs(rough[i] - fine[i]) < 1e-9, `at ${1 / dt} frames a second one is thrown ${(rough[i] - fine[i]).toFixed(3)} s late`)
  }
})

const SPAN = [1200, 190, 2000, 1500, 190, 2000, 8, 0.2]
const length = (s) => { const gap = Math.hypot(s[0] - s[3], s[1] - s[4], s[2] - s[5]); return gap + (8 * s[6] ** 2) / (3 * gap) }

test('the lines of a pole that stands hang as they were strung', () => {
  const f = createFurniture()
  f.hear('0_0', words([POLE, POLE_AT, 96]))
  const spans = [...SPAN]
  assert.equal(f.slack(spans), spans)
})

const lowestOf = (out, o = 0) => Math.min(...Array.from({ length: 65 }, (_, k) => { const t = k / 64; return out[o + 1] + (out[o + 4] - out[o + 1]) * t - 4 * out[o + 6] * t * (1 - t) }))

test('a line goes a little way with its pole, then parts from it and falls to the road', () => {
  // Towards the far pole, then away from it, over a second and a half.
  for (const way of [1, -1]) {
    const f = createFurniture(), p = bodyAt(POLE_AT), step = world(f, { kind: () => 0 })
    f.hear('0_0', words([POLE, POLE_AT, 96]))
    const other = [3000, 190, 2000, 3300, 190, 2000, 8, 0.2], spans = [...SPAN, ...other]
    f.slack(spans)
    f.felled(felled(POLE, POLE_AT), p, true)
    const ends = [], bright = []
    let corner = 0
    for (let t = 0; t < 4; t += 1 / 60) {
      const a = (-way * Math.min(90, 60 * t * t) * Math.PI) / 180
      p.rot = [0, 0, Math.sin(a / 2), Math.cos(a / 2)]
      step(1 / 60)
      const out = f.slack(spans), tip = f.at(f.fallen.get(7), [0, 89, 0])
      assert.deepEqual(out.slice(8, 16), other, 'a line nowhere near moved')
      assert.ok(out.every(Number.isFinite))
      assert.ok(length(out) < length(SPAN) * 1.06, `${length(out).toFixed(0)} cells of a line ${length(SPAN).toFixed(0)} long`)
      for (let o = 0; o < out.length; o += 8) assert.ok(o === 8 || lowestOf(out, o) > (o < 16 ? 100.9 : 100.3), `${t.toFixed(2)} s: it hangs ${(101 - lowestOf(out, o)).toFixed(1)} cells under the road`)
      assert.deepEqual(out.slice(3, 6), SPAN.slice(3, 6), 'the far pole lost it')
      // Torn, its free end is twelve pieces more, and the short end at the insulator the last.
      const torn = out.length > 16, loose = torn ? out.slice(16, -8) : []
      for (let o = 0; o < loose.length; o += 8) assert.deepEqual(loose.slice(o, o + 3), o ? loose.slice(o - 5, o - 2) : out.slice(0, 3), 'its loose end is not one line')
      // Where the loose end begins there is no corner in the line (the film of December 12: one of 40 degrees as it parted).
      if (torn && out[1] > 103) {
        const hang = [3, 4, 5].map((k) => out[k - 3] - out[k]), gone = [3, 4, 5].map((k) => loose[k] - loose[k - 3]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
        hang[1] += 4 * out[6]
        corner = Math.max(corner, (Math.acos(Math.min(1, dot(hang, gone) / Math.sqrt(dot(hang, hang) * dot(gone, gone)))) * 180) / Math.PI)
      }
      ends.push({ t, at: torn ? loose.slice(-5, -2) : out.slice(0, 3), off: Math.hypot(out[0] - tip[0], out[1] - tip[1], out[2] - tip[2]), torn, loose })
      if (f.pops.some((q) => q.size === 1)) bright.push(f.pops.find((q) => q.size === 1).on)
    }
    assert.ok(corner < 15, `the line has a corner of ${corner.toFixed(0)} degrees where its loose end begins`)
    const part = ends.findIndex((e) => e.off > 2)
    assert.ok(part > 5 && ends[part].at[1] > 150, `it parts up where it hung, not at ${ends[part].at[1].toFixed(0)}`)
    assert.ok(Math.hypot(...[0, 1, 2].map((k) => ends[part].at[k] - ends[part - 1].at[k])) < 6 && ends.every((e) => e.torn || e.off < 0.5), 'it is tied until then')
    assert.equal(ends.at(-1).loose.length, 12 * 8, 'it has no loose end')
    // The cold look of December 12: three torn lines lay as three straight strokes. Wire off a reel lies in a loop.
    const heads = (e, o) => Math.atan2(e.loose[o + 5] - e.loose[o + 2], e.loose[o + 3] - e.loose[o]), round = (e) => { let sum = 0; for (let o = 8; o < e.loose.length; o += 8) { let d = heads(e, o) - heads(e, o - 8); d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI; sum += d } return Math.abs(sum) }
    assert.ok(round(ends[part]) < 0.2 && round(ends.at(-1)) > 1.8, `its end lies ${round(ends.at(-1)).toFixed(1)} rad round`)
    const lands = ends.findIndex((e) => e.at[1] < 103)
    assert.ok(ends[lands].t - ends[part].t > 0.8 && ends[lands].t - ends[part].t < 1.8, `it takes ${(ends[lands].t - ends[part].t).toFixed(2)} s to fall 9 m`)
    for (let i = part + 1; i < ends.length; i++) assert.ok(Math.hypot(...[0, 1, 2].map((k) => ends[i].at[k] - ends[i - 1].at[k])) < 6, `it jumps at ${ends[i].t.toFixed(2)} s`)
    assert.ok(ends.at(-1).at[1] < 102)
    // And it burns where it parted, not at the top of the pole that went.
    assert.ok(bright.length && Math.hypot(...[0, 1, 2].map((k) => bright[0][k] - ends[part].at[k])) < 5, `the flash is at ${bright[0]}, the end at ${ends[part].at}`)
  }
})

test('on a hill a torn line lies on the street, all of it, and its sparks bounce there', () => {
  // The film of December 12: the line ended in the air at the height of the pole's foot, metres up the hill from where
  // it lay, went straight down from there and was under the pavement for the rest of its length.
  for (const grade of [-0.28, 0.28]) {
    const f = createFurniture(), p = bodyAt(POLE_AT), hill = (x) => 101 + (x - POLE_AT[0]) * grade
    const step = (dt) => f.step(dt, [1000, 120, 2000], () => 0, () => true, (x) => hill(x), null)
    f.hear('0_0', words([POLE, POLE_AT, 96]))
    const far = [SPAN[3], SPAN[4] + hill(SPAN[3]) - 101, SPAN[5]], spans = [...SPAN.slice(0, 3), ...far, ...SPAN.slice(6)]
    f.felled(felled(POLE, POLE_AT), p, true)
    let out, sparks = 0
    for (let t = 0; t < 5; t += 1 / 60) {
      const a = (-Math.min(90, 60 * t * t) * Math.PI) / 180
      p.rot = [0, 0, Math.sin(a / 2), Math.cos(a / 2)]
      step(1 / 60)
      out = f.slack(spans)
      if (t > 2) for (const q of f.pops) if (q.on[1] < hill(q.on[0]) + 8) { sparks++; assert.ok(Math.abs(q.ground[0] - hill(Math.round(q.on[0]))) < 1, `sparks bounce ${(q.ground[0] - hill(q.on[0])).toFixed(1)} cells off the street`) }
    }
    assert.ok(sparks > 0, 'it does not arc where it lies')
    for (let o = 16; o < out.length - 8; o += 8) for (const k of [0, 3]) {
      const over = out[o + k + 1] - hill(out[o + k])
      assert.ok(over > 0.1 && over < 2.5, `a piece of its loose end is ${over.toFixed(1)} cells over the street`)
    }
  }
})

test('a sign that comes down on its head stands on the plates over it', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT)
  f.hear('0_0', words([STOP, LAMP_AT, 27]))
  f.felled(felled(STOP, LAMP_AT), p, true)
  world(f, { kind: () => 0 })(1 / 60)
  const body = f.fallen.get(7)
  // Upside down, its face's top edge on the road.
  p.rot = [1, 0, 0, 0]
  p.pos = [1000, 100 + 29, 2000]
  assert.equal(f.foot(body)[1], 129, 'one without plates is drawn where it is')
  body.thing.blades = [{}, {}]
  assert.ok(f.at(body, [0, 34.6, 0])[1] >= 100 - 1e-6 && f.foot(body)[1] < 136)
  assert.ok(f.under(body) < 0.01)
  // Flat on the road, or up in the air, nothing lifts it.
  for (const [rot, y] of [[[0, 0, Math.SQRT1_2, Math.SQRT1_2], 101], [[1, 0, 0, 0], 150]]) { p.rot = rot; p.pos = [1000, y, 2000]; assert.equal(f.foot(body)[1], y) }
})

test('a line that tore before anyone saw it lies there', () => {
  const f = createFurniture(), p = bodyAt(POLE_AT)
  f.hear('0_0', words([POLE, POLE_AT, 96]))
  f.felled(felled(POLE, POLE_AT), p, false)
  const out = f.slack([...SPAN])
  assert.ok(out[1] < 102 && f.arcing === 0)
  // The world put back, it hangs again.
  f.clear()
  assert.deepEqual([...f.slack(SPAN)], SPAN)
})

test('a fallen thing is drawn no further on than where it meets the ground', () => {
  for (const [what, at, high, reach] of [[LAMP, LAMP_AT, 83, 85], [POLE, POLE_AT, 96, 96], [STOP, LAMP_AT, 27, 35]]) {
    const f = createFurniture(), p = bodyAt(at)
    f.hear('0_0', words([what, at, high]))
    f.felled(felled(what, at), p, true)
    world(f, { kind: () => 0 })(1 / 60)
    const turn = (deg) => { const a = (-deg * Math.PI) / 360; return [0, 0, Math.sin(a), Math.cos(a)] }, low = (rot, pos) => pos[1] + (1 - 2 * (rot[0] ** 2 + rot[2] ** 2)) * reach
    // Its last step left it at 80 degrees, and a tenth of a second on it would be at 104.
    const pos = [...p.pos], rot = turn(104)
    assert.ok(low(rot, pos) < 95, 'it would be through the road')
    assert.ok(f.under({ ...f.fallen.get(7), piece: { ...p, rot } }) > 5, `${what}: nobody sees that it is`)
    f.meet(p, p.pos, turn(80), pos, rot)
    const lean = (Math.acos(1 - 2 * (rot[0] ** 2 + rot[2] ** 2)) * 180) / Math.PI
    assert.ok(lean > 78 && lean < 92, `${what}: drawn at ${lean.toFixed(0)} degrees`)
    // Still high up, it is drawn on as it was.
    const free = turn(40)
    f.meet(p, p.pos, turn(30), [...p.pos], free)
    assert.deepEqual(free, turn(40))
  }
})

/** A car as the solver tells it: 44 by 18 cells, 8 high, with a cabin 6 high on it from 14 to 34. Only its walls are cells. */
const carBorn = () => {
  const faces = []
  // One face a run, as told.ts packs them: where, how long, across which axis, of what.
  const along = (x, y, z, long, axis) => faces.push((x | (y << 10) | (z << 20)) >>> 0, (long | (axis << 8) | (5 << 16)) >>> 0)
  for (let y = 0; y < 14; y++) {
    const [x0, x1] = y < 8 ? [0, 44] : [14, 34]
    along(x0, y, 0, x1 - x0, 2); along(x0, y, 17, x1 - x0, 2); along(x0, y, 0, 18, 0); along(x1 - 1, y, 0, 18, 0)
  }
  return { size: [44, 14, 18], com: [22, 5, 9], faces: Uint32Array.from(faces) }
}

test('how deep a place is in a car counts its hollow cabin, and not the air over its bonnet', () => {
  const car = carBorn(), at = (x, y, z) => within(car, x - 22, y - 5, z - 9)
  assert.equal(at(24, 11, 9), 3, 'the cabin, 3 cells under the roof')
  assert.equal(at(5, 11, 9), 0, 'over the bonnet')
  assert.equal(at(5, 7, 9), 1)
  assert.equal(at(24, 14.5, 9), 0, 'on the roof')
  assert.equal(at(45, 4, 9), 0)
})

// The cold look of December 12: the sign's plate was seen through the side window of the car it was landing on. The solver
// had it on the roof; the page draws each on from its last step by its own way, and drew the one through the other.
test('a thing that lands on a car is drawn on it, however far both are drawn on', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT), tilt = (deg) => { const a = (-deg * Math.PI) / 360; return [0, 0, Math.sin(a), Math.cos(a)] }
  f.hear('0_0', words([STOP, LAMP_AT, 27]))
  f.felled(felled(STOP, LAMP_AT), p, true)
  world(f, { kind: () => 0 })(1 / 60)
  // Its last step left it a hand over the roof and coming down fast, over a car at 50 km/h the other way.
  const born = carBorn(), roof = 100 + 9, pos = [1000, roof + 2, 2000], rot = tilt(84), flat = [0, 0, 0, 1]
  const car = { born, pos: [1018, 100, 2000], rot: flat, onPos: [1004, 100, 2000], onRot: flat }
  f.among(() => [car])
  const drawn = { ...f.fallen.get(7), piece: p }
  for (const on of [tilt(84), tilt(120), tilt(150)]) for (const drop of [0, 4, 9]) {
    p.pos = [1003, pos[1] - drop, 2000]; p.rot = [...on]
    const before = f.within(drawn)
    f.meet(p, pos, rot, p.pos, p.rot)
    const after = f.within(drawn)
    assert.ok(after < 0.5, `drawn ${after.toFixed(1)} cells deep in the car (${before.toFixed(1)} before)`)
    if (drop === 9) assert.ok(before > 2, `nobody sees that it would be in the car: ${before}`)
    assert.ok(Math.abs(Math.hypot(...p.rot) - 1) < 1e-6 && p.pos.every(Number.isFinite))
  }
  // With no car under it, it is drawn on as it was.
  f.among(() => [])
  p.pos = [1003, pos[1] - 4, 2000]; p.rot = tilt(100)
  f.meet(p, pos, rot, p.pos, p.rot)
  assert.deepEqual([p.pos, p.rot], [[1003, pos[1] - 4, 2000], tilt(100)])
})

/** A pole that fell before anyone saw it, over the ground `floor`, and what of its lines is drawn. */
const lain = (spans, { floor = () => 101, poles = [POLE_AT], high = 96 } = {}) => {
  const f = createFurniture(), step = () => f.step(1 / 60, [1000, 120, 2000], () => 0, () => true, (x, z) => floor(x, z), null)
  f.hear('0_0', words(...poles.map((at) => [POLE, at, high])))
  step()
  poles.forEach((at, k) => {
    const p = bodyAt(at)
    // (two fall away from each other)
    p.rot = [0, 0, poles.length > 1 && !k ? Math.SQRT1_2 : -Math.SQRT1_2, Math.SQRT1_2]
    f.felled(felled(POLE, at, 7 + k), p, false)
  })
  step()
  return { f, step, out: f.slack(spans) }
}

// The four below: the review of December 12 (#1454).
test('a torn line whose span is strung otherwise, or is out of reach, leaves no end behind', () => {
  const { f, out } = lain([...SPAN])
  assert.equal(out.length, 8 * (1 + 12 + 1), 'the line, its loose end, and the short one at the insulator')
  // Its neighbour's tile comes, and the one line is three, from crossarm to crossarm.
  const three = [-4, 0, 4].flatMap((aside) => [1200, 190, 2000 + aside, 1500, 190, 2000 + aside, 8, 0.2])
  assert.equal(f.slack(three).length, 8 * 3 * (1 + 12 + 1))
  assert.equal(f.slack([]).length, 0, 'ends of lines that nothing holds')
  // And strung again it lies as it lay.
  const again = f.slack(three)
  assert.equal(again.length, 8 * 3 * (1 + 12 + 1))
  assert.ok(lowestOf(again) > 100.9 && again[1] < 102)
})

test('a torn line too short to reach the road hangs from the pole that has it, as long as it was', () => {
  for (const gap of [60, 90, 110]) {
    const span = [1200, 190, 2000, 1200 + gap, 190, 2000, 2, 0.2], { out } = lain(span)
    let long = length(out)
    for (let o = 8; o < out.length - 8; o += 8) long += length(out.slice(o, o + 8))
    assert.ok(long < length(span) * 1.04 + 1, `${long.toFixed(0)} cells of a line ${length(span).toFixed(0)} long`)
    assert.ok(Math.min(...Array.from({ length: out.length / 8 }, (_, k) => lowestOf(out, k * 8))) > 100.9, 'under the road')
    // What hangs, hangs: it does not stand out in the air.
    const tip = out.slice(-13, -10)
    assert.ok(gap > 60 || Math.hypot(tip[0] - span[3], tip[2] - span[5]) < 12, `its end is ${Math.hypot(tip[0] - span[3], tip[2] - span[5]).toFixed(0)} cells out from under its pole`)
  }
})

test('a line down at both ends lies over the crest between them, not through it', () => {
  const crest = (x) => 161 - Math.abs(x - 1350) * 0.2, far = [1500, 100, 2000]
  const { out } = lain([...SPAN], { floor: crest, poles: [[1200, 130, 2000], [far[0], 130, far[2]]] })
  let low = Infinity, runs = 0
  for (let o = 0; o < out.length; o += 8) for (let k = 0; k <= 16; k++) {
    const t = k / 16, x = out[o] + (out[o + 3] - out[o]) * t, y = out[o + 1] + (out[o + 4] - out[o + 1]) * t - 4 * out[o + 6] * t * (1 - t)
    low = Math.min(low, y - crest(x))
    if (Math.abs(x - 1350) < 10) runs++
  }
  assert.ok(runs > 0, 'it does not go over the crest at all')
  assert.ok(low > -0.6, `it goes ${(-low).toFixed(1)} cells under the street`)
  assert.ok(out.length < 8 * 80, `${out.length / 8} pieces`)
})

// The five below: the review and the cold look that followed (#1454).
/** The places along every line of a list, some cells apart. */
const along = (out, by = 2) => {
  const on = []
  for (let o = 0; o < out.length; o += 8) for (let k = 0, n = Math.max(1, Math.ceil(Math.hypot(out[o + 3] - out[o], out[o + 4] - out[o + 1], out[o + 5] - out[o + 2]) / by)); k <= n; k++) {
    const t = k / n
    on.push([out[o] + (out[o + 3] - out[o]) * t, out[o + 1] + (out[o + 4] - out[o + 1]) * t - 4 * out[o + 6] * t * (1 - t), out[o + 2] + (out[o + 5] - out[o + 2]) * t])
  }
  return on
}
/** A pole that goes over in a second and a half, seen, and what is drawn of its lines at the end; `spans` by the second. */
const toppled = (spans, { poles = [POLE_AT], at = [0], lasts = 6, kind = () => 0, live = true } = {}) => {
  const f = createFurniture(), bodies = poles.map((p) => bodyAt(p))
  f.hear('0_0', words(...poles.map((p) => [POLE, p, 96])))
  let out = [], flashes = 0
  for (let k = 0; k < lasts * 60; k++) {
    const t = k / 60
    poles.forEach((p, i) => {
      if (k === Math.round(at[i] * 60)) f.felled(felled(POLE, p, 7 + i), bodies[i], live)
      // (Who comes late finds it lying.)
      const a = ((i ? -1 : 1) * (live ? Math.min(90, 60 * Math.max(0, t - at[i]) ** 2) : 90) * Math.PI) / 180
      if (t >= at[i]) bodies[i].rot = [0, 0, Math.sin(a / 2), Math.cos(a / 2)]
    })
    const seen = new Set(f.pops)
    f.step(1 / 60, [1000, 120, 2000], kind, () => true, (x, z) => { assert.ok(Number.isFinite(x) && Number.isFinite(z), 'the ground is asked for nowhere'); return 101 }, null)
    flashes += f.pops.filter((q) => !seen.has(q) && q.size > 0.5).length
    out = f.slack(spans(t))
  }
  return { f, out, flashes }
}

test('a short line whose two poles are down hangs from neither', () => {
  const span = [1200, 190, 2000, 1260, 190, 2000, 2, 0.2], poles = [POLE_AT, [1260, 100, 2000]]
  const highest = (out) => Math.max(...along(out).map((p) => p[1]))
  // Both before anyone came, one after the other, and the other way round.
  assert.ok(highest(lain(span, { poles }).out) < 125, `one that lay there hangs ${(highest(lain(span, { poles }).out) - 101).toFixed(0)} cells up`)
  for (const at of [[0, 2.5], [2.5, 0]]) {
    const { out } = toppled(() => span, { poles, at, lasts: 8 })
    assert.ok(highest(out) < 125, `a piece hangs ${(highest(out) - 101).toFixed(0)} cells over the road, ${at} s`)
  }
})

test('a line that is not strung for a moment lies where it would have, and arcs no more for it', () => {
  const whole = toppled(() => SPAN)
  const cut = toppled((t) => (t > 2.88 && t < 2.92 ? [] : SPAN))
  assert.equal(cut.flashes, whole.flashes, 'it arcs anew')
  assert.equal(cut.out.length, whole.out.length)
  assert.ok(whole.out.every((v, k) => Math.abs(v - cut.out[k]) < 1e-6), 'it lies elsewhere')
  // Nor does its neighbour's tile, which makes its far end another, start it over.
  const other = [...SPAN.slice(0, 3), 1500, 188, 2006, ...SPAN.slice(6)], moved = toppled((t) => (t > 2.9 ? other : SPAN))
  assert.equal(moved.flashes, whole.flashes, 'it arcs anew with another far end')
})

test('who comes later finds a line where those who saw it fall have it', () => {
  const saw = toppled(() => SPAN).out, late = toppled(() => SPAN, { live: false }).out
  // (but for the end that stays on the arm, the last)
  const off = Math.max(...saw.slice(0, -8).map((v, k) => Math.abs(v - late[k])))
  assert.ok(off < 1, `it lies ${off.toFixed(1)} cells from there`)
})

test('a line comes down beside a house and not through it', () => {
  // The film of December 12: the line on the side of the houses lay through the front of one.
  for (const side of [1, -1]) for (const far of [0, 6]) for (const front of [14, 8]) {
    const house = (x, y, z) => (x > 1230 && x < 1440 && (z - 2000) * side > front && y < 190 ? 8 : 0), spans = [-11, 0, 11].flatMap((aside) => [1200, 190, 2000 + aside * 0.6, 1500, 190, 2000 + side * far + aside * 0.6, 8, 0.2])
    for (const live of [true, false]) {
      const { out } = toppled(() => spans, { kind: house, live }), within = along(out).filter(([x, y, z]) => house(x, y, z + side * 3))
      assert.equal(within.length, 0, `${within.length} places of it are in the front of the house, as at ${within[0]?.map(Math.round)} (side ${side}, far ${far}, front ${front}, ${live ? 'seen' : 'late'})`)
      assert.ok(Math.max(...along(out.slice(24)).map((p) => p[1])) < 125, 'it does not come down')
    }
  }
})

test('what a car pushes out of itself it does not push under the street', () => {
  const f = createFurniture(), p = bodyAt(LAMP_AT), flat = [0, 0, 0, 1], slope = (x) => 101 + Math.max(0, x - 1000) * 0.3
  f.hear('0_0', words([STOP, LAMP_AT, 27]))
  f.felled(felled(STOP, LAMP_AT), p, true)
  f.step(1 / 60, [1000, 120, 2000], () => 0, () => true, (x) => slope(x), null)
  const lying = [0, 0, -Math.SQRT1_2, Math.SQRT1_2], born = carBorn(), body = f.fallen.get(7)
  for (const on of [4, 10, 16]) {
    const pos = [1000, 101, 2000], car = { born, pos: [975, 106, 2000], rot: flat, onPos: [975 + on, 106, 2000], onRot: flat }
    const tilted = (() => { const a = -Math.PI / 4 + Math.atan(0.3) / 2; return [0, 0, Math.sin(a), Math.cos(a)] })()
    for (const rot of [lying, tilted]) {
      p.pos = [...pos]; p.rot = [...rot]
      const was = f.under(body)
      f.meet(p, pos, rot, p.pos, p.rot, [car])
      assert.ok(f.under(body) < Math.max(0.35, was + 0.05), `${on} on: ${f.under(body).toFixed(1)} cells under the street (${was.toFixed(1)} before)`)
    }
  }
})

// Four poles in a row, 30 m apart, and their line in pieces of 10 m that sag 3 cells between two poles, as the bake has it.
const ROW = [0, 300, 600, 900].map((x) => [4000 + x, 100, 2000, 96])
const row = () => {
  const out = [], at = (i) => { const t = (i % 3) / 3; return [4000 + i * 100, 189 - 12 * t * (1 - t), 2000] }
  for (let i = 0; i < 9; i++) out.push(...at(i), ...at(i + 1), 0.25, 0.15)
  return out
}
const trolley = [4000, 157, 1950, 4100, 157, 1950, 0.25, 0.15, 4100, 157, 1950, 4200, 157, 1950, 0.25, 0.15]
const poleAt = ([x, y, z, high], dx = 0, dy = 0, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz, high })

test('a line runs from pole to pole, one span between two, where the poles stand', () => {
  // The second was moved 3.2 m off the road and a little down, and the third was taken away.
  const poles = [poleAt(ROW[0]), poleAt(ROW[1], 0, -2, 32), poleAt(ROW[3])]
  const out = tieWires([...row(), ...trolley], ROW.flat(), poles)
  assert.deepEqual(out.slice(-16), trolley, 'a line no pole carries moved')
  const spans = []
  for (let o = 0; o < out.length - 16; o += 8) spans.push(out.slice(o, o + 8))
  assert.deepEqual(spans[0].slice(0, 6), [4000, 189, 2000, 4300, 187, 2032])
  assert.ok(Math.abs(spans[0][6] - 3) < 0.4, `it hangs ${spans[0][6]} cells deep, of the bake's 3`)
  assert.equal(spans.length, 2, 'one from the first to the second, and one on past the pole that went')
  for (const p of poles) assert.ok(spans.some((s) => [0, 3].some((e) => s[e] === p.x && s[e + 2] === p.z && s[e + 1] === p.y + 89)), `no line at the pole at ${p.x}, ${p.z}`)
})

test('between two crossarms the line is three, each from insulator to insulator, and none crosses another', () => {
  // The second pole's arm looks the other way round, as half of them do.
  const arms = (i, toward) => { const f = createFurniture(); f.hear('0_0', words([POLE, ROW[i].slice(0, 3), 96, toward])); return f.poles(ROW[i][0], 2000, 9)[0] }
  const poles = [arms(0, [0, 1]), arms(1, [0, -1])]
  const out = tieWires([...row(), ...trolley], ROW.flat(), poles), spans = []
  for (let o = 0; o < out.length; o += 8) spans.push(out.slice(o, o + 8))
  const three = spans.filter((s) => Math.hypot(s[0] - s[3], s[2] - s[5]) > 250)
  assert.equal(three.length, 3, JSON.stringify(spans))
  for (const [end, pole] of [[0, poles[0]], [3, poles[1]]]) {
    const on = three.map((s) => { const a = insulator(96, 0), q = [0, pole.turnY, 0, pole.turnW]; return [-11, -7.4, -3.4, 3.4, 7.4, 11].findIndex((x) => { const o = rotate(q, insulator(96, x)); return Math.hypot(pole.x + o[0] - s[end], pole.top + a[1] - s[end + 1], pole.z + o[2] - s[end + 2]) < 1e-6 }) })
    assert.ok(!on.includes(-1) && new Set(on).size === 3, `two lines on one insulator, or one beside it: ${JSON.stringify(three)}`)
  }
  const side = (s, end) => s[end + 2]
  for (const a of three) for (const b of three) if (a !== b) assert.ok((side(a, 0) - side(b, 0)) * (side(a, 3) - side(b, 3)) > 0, 'two lines cross')
})

test('a pole the bake moved off the road has the line that ran past it', () => {
  // Release 97b6418b: a quarter of the poles stand 1 to 8 m from the joint of their line, on ground a little higher, and had bare arms.
  const moved = ROW.map(([x, y, z, high], k) => [x, y + (k === 1 ? 3 : 0), z + [0, 32, -20, 0][k], high]), f = createFurniture()
  f.hear('0_0', words(...moved.map(([x, y, z, high]) => [POLE, [x, y, z], high, [0, 1]])))
  const spans = [], all = tieWires([...row(), ...trolley], moved.flat(), f.poles(4450, 2000, 900))
  for (let o = 0; o < all.length; o += 8) spans.push(all.slice(o, o + 8))
  assert.deepEqual(spans.filter((s) => s[2] === 1950).flat(), trolley, 'a line no pole carries moved')
  const out = spans.filter((s) => s[2] !== 1950).flat()
  assert.equal(out.length, 3 * 3 * 8, 'three lines between each two of the four')
  const arm = moved.map(([x, y, z, high]) => [x, y + 1 + insulator(high, 0)[1], z])
  for (const at of arm) {
    const ends = []
    for (let o = 0; o < out.length; o += 8) for (const e of [o, o + 3]) if (Math.hypot(out[e] - at[0], out[e + 1] - at[1], out[e + 2] - at[2]) < 13) ends.push(e)
    assert.ok(ends.length === 3 || ends.length === 6, `${ends.length} lines at the pole at ${at}`)
  }
  // One with no line within reach stays bare, and takes nobody's.
  const far = tieWires(row(), [...ROW.flat(), 4150, 100, 2095, 96], ROW.map((m) => poleAt(m)).concat(poleAt([4150, 100, 2095, 96])))
  assert.deepEqual(far, tieWires(row(), ROW.flat(), ROW.map((m) => poleAt(m))))
})

test('every piece still meets the next where they are not one span', () => {
  const bent = row()
  // A hill between the first two: its pieces keep their own heights.
  bent[4] += 40; bent[9] += 40
  const out = tieWires(bent, ROW.flat(), ROW.map((m) => poleAt(m, 0, 0, 32)))
  assert.deepEqual(out.slice(3, 6), out.slice(8, 11))
  assert.ok(out[4] > 220 && out[5] === 2032)
  // And where the next pole is not known, it goes back to where the line was.
  const open = tieWires(row().slice(0, 16), ROW.slice(0, 1).flat(), [poleAt(ROW[0], 0, 0, 32)])
  assert.equal(open[2], 2032)
  assert.ok(Math.abs(open[5] - 2016) < 1e-6)
  assert.deepEqual(open.slice(3, 6), open.slice(8, 11))
  assert.equal(open[13], 2000)
})

test('a moved pole that falls takes its line down, whole', () => {
  const f = createFurniture(), stands = [4300, 100, 2032], p = bodyAt(stands)
  f.hear('0_0', words([POLE, stands, 96]))
  const told = f.told
  f.hear('1_0', words([LAMP, LAMP_AT, 83]))
  assert.equal(f.told, told, 'a lamp has no line')
  const tied = tieWires(row(), ROW.flat(), f.poles(4300, 2000, 900))
  f.felled(felled(POLE, stands), p, true)
  p.rot = [Math.sin(Math.PI / 4), 0, 0, Math.cos(Math.PI / 4)]
  const out = f.slack(tied)
  for (let o = 0; o < out.length; o += 8) for (const e of [o, o + 3]) assert.ok(Math.hypot(out[e] - 4300, out[e + 2] - 2032) > 12 || out[e + 1] < 110, 'a line still hangs where the pole stood')
})

test("the page hangs the lines again as the pole moves, and not while it lies still", () => {
  const f = createFurniture(), p = bodyAt(POLE_AT), step = world(f, { kind: () => 0 })
  f.felled(felled(POLE, POLE_AT), p, true)
  step(1 / 60)
  let was = f.stir
  p.rot = [0, 0, Math.sin(0.1), Math.cos(0.1)]
  step(1 / 60)
  assert.notEqual(f.stir, was)
  was = f.stir
  for (let i = 0; i < 30; i++) step(1 / 60)
  assert.equal(f.stir, was)
})

test('what the core says of a fall is read as it was written', () => {
  const buffer = new ArrayBuffer(10 * 4), u = new Uint32Array(buffer), i = new Int32Array(buffer), x = new Float32Array(buffer)
  u[0] = 18; u[1] = 8; u[2] = 42; u[3] = LAMP; i[4] = -5; i[5] = 100; i[6] = 2000; x[7] = -1; x[8] = 0; u[9] = 1
  assert.deepEqual(readTold(u).felled, [{ id: 42, what: LAMP, at: [-5, 100, 2000], toward: [-1, 0], how: 1 }])
})

test('the lamp glass exposes light along and across the road, including the distant mesh', () => {
  const { words, ranges } = furnitureMesh(), bits = new Uint32Array(words.buffer)
  for (const [first, count] of ranges.lamp) {
    // A flush underside vanishes behind the rim at street level. Project
    // the actual light-emitting triangles edge-on from all four directions.
    const sides = new Set()
    for (let i = first; i < first + count; i += 3) {
      const at = i * VERTEX_WORDS
      if (((bits[at + 6] >>> 8) & 255) !== MATTER.lens) continue
      const edge = (j, axis) => words[at + j * VERTEX_WORDS + axis] - words[at + axis]
      for (const axis of [0, 2]) {
        const area = edge(1, axis) * edge(2, 1) - edge(1, 1) * edge(2, axis)
        if (Math.abs(area) > 1e-5) sides.add(`${axis}/${Math.sign(area)}`)
      }
    }
    assert.equal(sides.size, 4, 'light disappears at a grazing angle')
  }
})

test('every face of every mesh looks the way its light falls', () => {
  const { words: w, ranges } = furnitureMesh(), bits = new Uint32Array(w.buffer)
  for (const shape of SHAPES) {
    const [near, far] = ranges[shape]
    assert.ok(near[1] > 0 && far[1] > 0 && far[1] <= near[1], `${shape}: ${near[1]} near, ${far[1]} far`)
    for (const [first, n] of [near, far]) {
      assert.equal(n % 3, 0)
      let wrong = 0
      for (let v = first; v < first + n; v += 3) {
        const p = [0, 1, 2].map((k) => w.subarray((v + k) * VERTEX_WORDS, (v + k) * VERTEX_WORDS + 3)), s = (b) => (b << 24) >> 24
        const a = [0, 1, 2].map((k) => p[1][k] - p[0][k]), b = [0, 1, 2].map((k) => p[2][k] - p[0][k])
        const face = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], size = Math.hypot(...face)
        assert.ok(Number.isFinite(size))
        if (size < 1e-5) continue
        let light = 0
        for (let k = 0; k < 3; k++) { const q = bits[(v + k) * VERTEX_WORDS + 4]; light += face[0] * s(q) + face[1] * s(q >> 8) + face[2] * s(q >> 16) }
        if (light < 0) wrong++
      }
      assert.equal(wrong, 0, `${shape}: ${wrong} of ${n / 3} triangles look the other way`)
    }
  }
})

/** Two streets crossing at (0, 0): Sanchez St along z with its 500s to the north (-z), 18th St along x with its 3500s to the west. */
const SQUARE = {
  square: '551.0_4179.0', at: [0, 0, 0], credit: '',
  names: ['Sanchez St', '18th St', 'Freeway Ramp', 'Far St'],
  ways: [{ name: 0, line: [[0, -2000], [0, 0], [0, 2000]] }, { name: 1, line: [[-2000, 10], [2000, -10]] }, { name: 2, line: [[60, -2000], [60, 2000]] }, { name: 3, line: [[-2000, 900], [2000, 900]] }],
  addresses: [[60, -300, 541, 'Sanchez St'], [-60, -900, 480, 'Sanchez St'], [60, 300, 612, 'Sanchez St'], [-400, 60, 3577, '18th St'], [400, 60, 3421, '18th St'], [90, -90, 7, 'Far St']],
}

test("a corner's plates say which streets cross there, and which way their blocks lie", () => {
  const [a, b] = bladesAt(70, -80, [SQUARE])
  assert.deepEqual([a.name, a.block, a.toward.map((v) => Math.round(v) + 0)], ['SANCHEZ', 500, [0, -1]])
  assert.deepEqual([b.name, b.block, b.toward.map((v) => Math.round(v) + 0)], ['18TH ST', 3400, [1, 0]])
  // Over the crossing from it the same two streets go the other way.
  const [c, d] = bladesAt(-70, 80, [SQUARE])
  assert.deepEqual([c.block, c.toward.map((v) => Math.round(v) + 0), d.block, d.toward.map((v) => Math.round(v) + 0)], [600, [0, 1], 3500, [-1, 0]])
})

test('where one street goes by, or none does, the post says no more than is there', () => {
  assert.deepEqual(bladesAt(1000, 70, [SQUARE]).map((b) => b.name), ['18TH ST'])
  assert.deepEqual(bladesAt(0, 5000, [SQUARE]), [])
})

test("a street's name as its sign has it", () => {
  for (const [raw, says] of [['Sanchez St', 'SANCHEZ'], ['09th Ave', '9TH AVE'], ['18th St', '18TH ST'], ["O'Farrell St", "O'FARRELL"], ['César Chávez St', 'CESAR CHAVEZ'], ['Geary Blvd', 'GEARY BLVD'], ['Broadway', 'BROADWAY'], ['St Francis Blvd', 'ST FRANCIS BLVD']]) assert.equal(signName(raw), says)
})

test('the posts near the eye are named once, and one in a square that has not come is asked about again', async () => {
  const f = createFurniture(), corner = [70, 100, -80]
  f.hear('0_0', words([STOP, corner, 27], [STOP, [1500, 100, 1500], 27]))
  for (const t of f.things) t.own = 1
  let loads = 0
  const names = createStreetNames(f, async () => { loads++; return [SQUARE] }), settle = () => new Promise((r) => setTimeout(r, 5)), revision = f.revision
  names.step(0, 0); await settle()
  assert.deepEqual([...f.things].map((t) => t.blades?.length ?? null), [2, null])
  assert.ok(f.revision > revision, 'the list is not drawn again')
  for (let i = 0; i < 20; i++) { names.step(i, 0); await settle() }
  assert.equal(loads, 1, `${loads} loads while it stood still`)
  names.step(1500, 1400); await settle()
  assert.deepEqual([...f.things].map((t) => t.blades?.length), [2, 0])
})

const source = (path) => readFileSync(new URL(`../../../engine/${path}`, import.meta.url), 'utf8')

test('what draws the fallen has room for as many as the solver keeps', () => {
  const kept = [...source('core/src/bodies/knock.rs').matchAll(/Tier::\w+ => (\d+),/g)].map((m) => Number(m[1]))
  const room = Number(/const FALLEN = (\d+)/.exec(source('page/street-furniture-view.ts'))[1])
  assert.equal(kept.length, 3)
  assert.ok(Math.max(...kept) <= room, `${Math.max(...kept)} kept, ${room} drawn`)
})

test('wherever the page lets go of every body, it lets go of what lies in the street', () => {
  const dir = new URL('../places/sf/main/', import.meta.url), places = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => [f, source(`../games/voxels-world/places/sf/main/${f}`)])
  const all = places.flatMap(([f, text]) => [...text.matchAll(/\bmoving\.clear\(\)/g)].map((m) => [f, text.slice(m.index, m.index + 60)]))
  assert.ok(all.length >= 4)
  for (const [f, after] of all) assert.match(after, /furniture\.(clear|bodiless)\(\)/, `${f} leaves the bodies' ghosts`)
})

// ── A step through the portal and back, with no GPU (#1461) ─────────────────────────────────────────────────────────
// The furniture's view and the portal are the page's own; the device records what is drawn, and the two worlds are only
// what matters of world.ts here: whether what their sectors hold has the things' cells. That `trade` leaves both
// worlds `corePending` when their makers differ is the next test's, on the real World.

/** A device that keeps what was written and drawn. Writes land before the encoder is submitted, so draws are read after. */
function fakeGpu() {
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, VERTEX: 32, UNIFORM: 64, STORAGE: 128 }
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  const paint = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k in t ? t[k] : (t[k] = paint())), apply: () => paint() })
  globalThis.OffscreenCanvas ??= class { constructor(w, h) { this.width = w; this.height = h } getContext() { return paint() } }
  globalThis.Path2D ??= class { constructor() { return paint() } }
  const thing = () => ({ destroy() {}, createView: () => ({}) })
  const device = {
    features: new Set(), limits: {},
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: thing, createPipelineLayout: thing, createSampler: thing,
    createBindGroup: (d) => ({ entries: d.entries }),
    createRenderPipelineAsync: async (d) => ({ label: d.label }),
    createBuffer: ({ label, size }) => ({ label, data: new Uint8Array(size), destroy() {} }),
    createTexture: thing,
    createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish: () => ({}) }),
    queue: {
      writeBuffer(buffer, at, data, from = 0, count) {
        const each = data.BYTES_PER_ELEMENT ?? 1
        buffer.data?.set(new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + from * each, count === undefined ? data.byteLength - from * each : count * each), at)
      },
      copyExternalImageToTexture() {}, submit() {},
    },
  }
  const encoder = () => {
    const passes = []
    return {
      passes,
      beginRenderPass(d) {
        const pass = { into: d.colorAttachments[0].view, draws: [], groups: [], vertices: [] }
        passes.push(pass)
        return {
          setPipeline() {}, setViewport() {}, setScissorRect() {}, end() {},
          setBindGroup(k, g) { pass.groups[k] = g }, setVertexBuffer(k, b) { pass.vertices[k] = b },
          draw(count, n = 1, first = 0, at = 0) { pass.draws.push({ count, n, first, at, instances: pass.vertices[1], group: pass.groups[0] }) },
        }
      },
    }
  }
  return { device, encoder }
}

/** Whether a standing lamp at `at` is drawn whole in any of those passes, by an eye there. */
function lampDrawn(passes, eye, at) {
  const ranges = furnitureMesh().ranges.lamp
  for (const pass of passes) for (const d of pass.draws) {
    if (!d.group || !ranges.some(([first, count]) => d.first === first && d.count === count)) continue
    const u = new Float32Array(d.group.entries[0].resource.buffer.data.buffer), data = new Float32Array(d.instances.data.buffer)
    for (let i = d.at; i < d.at + d.n; i++) {
      const o = i * 21, born = data[o + 20]
      // (Its entrance dissolve, as the shader works it out: one not yet whole is not seen yet.)
      if (born > 0 && u[47] > 0 && (u[47] - born) * 4 < 1) continue
      if ([0, 1, 2].every((k) => Math.abs(data[o + k] + u[32 + k] + (eye[k] - u[44 + k]) - at[k]) < 0.01)) return true
    }
  }
  return false
}

/** As much of a World as the portal asks, and what its resident sectors hold: `cells` of the things, or none. */
const realmWorld = (makesCells, tile) => ({
  makesCells, cells: null, corePending: false, onFurniture: undefined,
  levels: [{ index: 0, grid: [2, 2, 2], whole: { low: [0, 0, 0], high: [2, 2, 2] } }], moved: [], movedShifts: [],
  stats: { made: 0, wanted: 0, stale: 0, poolUsed: 0 }, poolBuffer: { size: 0 }, topBuffer: { size: 0 },
  /** Its makers make every sector again, listing what they come to first. */
  make() { this.onFurniture?.([tile]); this.cells = this.makesCells; this.corePending = false },
  update() { if (this.cells === null) this.make() },
  trade(other) {
    ;[this.cells, other.cells] = [other.cells, this.cells]
    if (this.makesCells !== other.makesCells) this.corePending = other.corePending = true
  },
  rebind() {}, swap() { return [] }, edit() {}, nearlyWhole: () => true,
})

test('a step through a portal and back beside a street lamp: it is drawn in every frame in both views', async () => {
  const said = globalThis.location
  globalThis.location = { search: '', href: 'http://localhost/' }
  globalThis.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 2)
  const gpu = fakeGpu()
  const { createFurnitureView } = await import('../../../engine/page/street-furniture-view.ts')
  const { portal } = await import('../../../engine/page/portal.ts')
  const { furniture } = await import('../../../engine/page/street-furniture.ts')
  try {
    // Home's window stands at z 2000 and the other realm's at z 5000. The person comes at each from its +z side, so
    // what is seen through one lies on the +z side of the place it leads to, or the -z side of the other.
    const HOME = [1000, 120, 2000], AWAY = [9000, 120, 5000]
    const BY_HOME = [1025, 101, 2030], BY_AWAY = [9025, 101, 4960], SHORT_OF_AWAY = [9025, 101, 5040], PAST_HOME = [1025, 101, 1960]
    const tileOf = (tile, ...lamps) => ({ tile, words: words(...lamps.map(([x, y, z]) => [LAMP, [x, y - 1, z], 83])) })
    const homeTile = tileOf('0_0', BY_HOME, PAST_HOME), awayTile = tileOf('2_1', BY_AWAY, SHORT_OF_AWAY)
    const hears = (tiles) => { for (const { tile, words: list } of tiles) furniture.hear(tile, list) }
    const main = realmWorld(false, homeTile), other = realmWorld(true, awayTile)
    main.onFurniture = hears
    main.make()
    setFurnitureView(await createFurnitureView(gpu.device, 'rgba16float', furniture))
    const sun = { age() {}, trade() {}, all: {} }
    const marcher = () => ({ draw() {}, tend() {}, rebind() {}, light() {}, sun, globals: {}, localLights: { buffer: {} }, lights: 0, day: 1 })
    let here = 'home'
    const pose = { x: 100, y: 11.7, z: 206, yaw: 0, pitch: 0 }
    const gate = await portal({
      gpu: { device: gpu.device, sceneFormat: 'rgba16float', format: 'rgba16float' },
      far: { me: 'me', ready: async () => ({}), held: () => [], release() {}, onheld: null },
      realms: {
        get here() { return here }, selected: 'b',
        // As realms-making.ts `leave` has it: everything stands again, and the worlds change places.
        step: async (to, _pose, entered) => { here = to; furniture.clear(); entered(); return {} },
      },
      world: main, march: marcher(), make: () => other, marcher: async () => marcher(),
      people: async () => ({ from: [], draw() {}, drawn: { people: 0 } }), residents: () => () => [], light() {}, pause() {},
      pose, feet: () => null, riding: () => 'behind', kind: () => 0, ground: () => 100, began: pose, notice() {},
    })
    const screen = { size: [800, 600], color: { screen: true }, depth: {} }
    /** One frame as the page draws it (frame-scene.ts: the window, then the street's own), by an eye looking along z. */
    const frame = (eye, ahead) => {
      furniture.step(1 / 60, eye, () => 1, () => true, () => 101, null)
      const view = { eye, right: [-ahead, 0, 0], up: [0, 1, 0], forward: [0, 0, ahead], tanHalf: 0.6 }
      const encoder = gpu.encoder(), from = gate.gate
      const through = eye.map((v, k) => v + from.to[k] - from.at[k])
      gate.draw(encoder, screen, view, 0, 0)
      const mine = furnitureView()
      if (mine.prepare(screen, view, { globals: {}, sunMap: {}, localLights: {} }, { lit: 0, tint: [1, 1, 1] }, null)) mine.record(encoder.beginRenderPass({ colorAttachments: [{ view: screen.color }] }))
      const street = encoder.passes.filter((p) => p.into === screen.color), window = encoder.passes.filter((p) => p.into !== screen.color)
      return {
        ahead: (at) => main.cells || lampDrawn(street, eye, at),
        inWindow: (at) => other.cells || lampDrawn(window, through, at),
        meshInWindow: (at) => lampDrawn(window, through, at),
      }
    }
    const frames = (n, eye, ahead, say, check) => { for (let k = 0; k < n; k++) check(frame(eye, ahead), `${say}, frame ${k}`) }

    await gate.open('b', { at: HOME, yaw: 0, size: [30, 40], to: AWAY }, true)
    const HERE = [1000, 117, 2060], THERE = [9000, 117, 4990]
    // (Half a second at the window: longer than a thing's entrance dissolve, as anyone takes who walks up to it.)
    frames(30, HERE, -1, 'before the step', (seen, when) => {
      assert.ok(seen.inWindow(BY_AWAY), `${when}: the lamp by the far window`)
      assert.ok(!seen.meshInWindow(BY_AWAY), `${when}: it is cells there, and no shape is drawn over them`)
    })

    // Through, and looking back: the window now shows home, whose sectors were made with no cells of the lamp by it.
    await gate.step()
    assert.equal(gate.to, 'home')
    const back = (seen, when) => {
      assert.ok(seen.inWindow(BY_HOME), `${when}: the lamp by the window, in the view back through it`)
      assert.ok(!seen.meshInWindow(PAST_HOME), `${when}: what is on the near side of the window is not seen through it`)
      assert.ok(seen.ahead(BY_AWAY), `${when}: the lamp by the window, on this side of it`)
    }
    frames(3, THERE, 1, 'just through', back)
    // This world's makers make their sectors again, with no cells; and then the other's, with them.
    main.make()
    frames(3, THERE, 1, 'this side made again', back)
    other.make()
    frames(3, THERE, 1, 'both made again', back)
    assert.ok(!frame(THERE, 1).meshInWindow(BY_HOME), 'once it is cells there, no shape is drawn over them')

    // Back again, at once: then again before either world is made again, which hands each its own sectors back.
    for (const [eye, ahead, lamp, seenThrough, when] of [
      [[1000, 117, 1990], 1, PAST_HOME, SHORT_OF_AWAY, 'back home'],
      [[9000, 117, 5010], -1, BY_AWAY, PAST_HOME, 'through again before anything was made'],
    ]) {
      await gate.step()
      frames(3, eye, ahead, when, (seen, at) => {
        assert.ok(seen.ahead(lamp), `${at}: the lamp on this side`)
        assert.ok(seen.inWindow(seenThrough), `${at}: the lamp through the window`)
      })
    }
  } finally {
    setFurnitureView(null)
    furniture.clear()
    globalThis.location = said
  }
})

// The page's compiles wait their turn, two at a time (pipeline-registry.ts), and the patience counts the wait.
test('behind a queue of slow compiles the view runs out of patience; in the queue ahead of them it opens', async () => {
  const { createRenderPipelineAsync } = await import('../../../engine/page/pipeline-registry.ts')
  const { createFurnitureView } = await import('../../../engine/page/street-furniture-view.ts')
  const said = console.warn
  console.warn = () => {}
  try {
    for (const [ahead, opens] of [[true, true], [false, false]]) {
      const { device } = fakeGpu(), of = createFurniture()
      let reached
      const queued = new Promise((r) => { reached = r })
      device.createRenderPipelineAsync = ({ label }) => { if (label === 'street-furniture') reached(); return new Promise((done) => setTimeout(() => done({ label }), 40)) }
      let cells = 0, open = null
      const ask = () => { open = openFurniture({ view: () => createFurnitureView(device, 'rgba16float', of), sparks: async () => ({ destroy() {} }), cells: () => { cells++ }, lost: () => false, patience: 200 }, of) }
      // Sixteen heavy passes, two at a time, 40 ms each: 320 ms of queue, over the 200 ms the view is given.
      // (It reaches the queue only after its module and its shader check, so it is ahead only of what is asked for later than that.)
      if (ahead) { ask(); await queued }
      const heavy = Array.from({ length: 16 }, (_, k) => createRenderPipelineAsync(device, { label: `heavy-${k}` }, { warmPhase: 'first5m' }))
      if (!ahead) ask()
      await open
      assert.deepEqual([furnitureView() !== null, cells], opens ? [true, 0] : [false, 1], ahead ? 'ahead of them' : 'behind them')
      await Promise.all(heavy)
      setFurnitureView(null)
    }
  } finally { console.warn = said }
})

test('two worlds whose makers differ over the cells are both left pending by a trade, the premise above', async () => {
  fakeGpu()
  const said = [globalThis.location, globalThis.Worker]
  globalThis.location = { search: '', href: 'http://localhost/' }
  globalThis.Worker = class { onmessage = null; onerror = null; postMessage() {} terminate() {} }
  try {
    const { World } = await import('../../../engine/page/world.ts')
    const { device } = fakeGpu()
    const make = (furnitureAsCells) => new World(device, { grid: [8, 4, 8], levels: 1, poolWords: 128 * 1024, workers: 1, furnitureAsCells, merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }) })
    for (const [a, b, pending] of [[false, true, true], [false, false, false]]) {
      const here = make(a), there = make(b)
      for (const w of [here, there]) w.levels[0].state.fill(3) // made (world.ts `READY`)
      here.trade(there)
      assert.deepEqual([here.corePending, there.corePending], [pending, pending], `makers with cells ${a} and ${b}`)
      // (Their makers' heartbeats would keep this process up.)
      here.destroy(); there.destroy()
    }
  } finally { [globalThis.location, globalThis.Worker] = said }
})
