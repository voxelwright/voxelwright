// node test/span-light.mjs [--gpu]: the Golden Gate's lamps and floodlights by night (#2325, page/march/span-light.ts).
//
//   Without --gpu, from the landmark that ships and this checkout's core: every lamp stands over its own kerb from landing to
//   landing, and the ones near the eye are given to the street's local lights, fading out with distance. The real list
//   (lights.ts) keeps the one just driven past while its pool may be seen, and a broken pack's thousand million are none.
//   With --gpu, the shader's own `spanLight` and `spanMirror`, and the shader's own local lights from the real list: what
//   they stop giving the rule gives, so the road under a lamp is as bright from 3 m off as from 150, and in a reflection,
//   where there are no local lights, the rule gives it all; the road is brightest under a lamp, a tower's light thins as it climbs,
//   and nothing off the bridge is lit. The lamps lie on the water from the headland as photographs have them: dim, not a beam.
//   Either way, that no tree's trunk and no street pole is taken for a wall with lit windows, as a hill of them was.
//
// The lamps were first told straight out from the roadway's middle, which at its bends is half a metre from their posts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { landmarksBin } from '../sf/landmarks.mjs'
import { stand } from '../sf/far/landmark-faces.mjs'
import { SPAN_F32, SPAN_LINE, SPAN_STRUCT, packSpan, roadAt, spanOf } from '../page/march/span.ts'
import { SPAN_LIGHT, SPAN_LIT_F32, SPAN_LIT_STRUCT, lampsOf, packSpanLit, spanLamps, spanLightsOf } from '../page/march/span-light.ts'
import { GLOW_FLOATS, glowPoints } from '../page/span-glow.ts'
import { BARE_WOOD } from '../page/march/materials.ts'
import { litPrimaryWgsl } from '../page/march-shade/lit-primary.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, createLocalLights, localLightsEval } from '../page/lights.ts'
import { has, here, start } from './kit.mjs'

const GOLDEN_GATE = 2
const { exports: core } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page/core.wasm'))))
const pack = landmarksBin()
core.bay_begin()
const room = core.bay_room(pack.length) // (It may move the memory, so before that is looked at.)
new Uint8Array(core.memory.buffer, room, pack.length).set(pack)
assert.ok(core.world_landmark_load() > 0, 'the core reads the landmarks that ship')
const hero = JSON.parse(readFileSync(join(here, 'sf/heroes.json'), 'utf8')).find((h) => h.sort === GOLDEN_GATE)
const lights = spanLightsOf(core, GOLDEN_GATE)
assert.ok(lights, 'the bridge is lit')
assert.equal(spanLightsOf(core, 1), null, 'a landmark without lamps has none')
// A broken pack: the page goes through the lamps one by one every frame, and may not hang on it.
const broken = (which, v) => spanLightsOf({ hero_light: (_, i) => (i < lights.list.length ? (i === which ? v : lights.list[i]) : NaN) }, GOLDEN_GATE)
assert.ok(broken(-1, 0), 'the list as it is is taken')
for (const [which, v] of [[3, 1e9], [3, 0], [3, 2.5], [3, -4], [2, 0], [2, -45], [2, 1e-6], [0, -1e30], [7, 1e30]]) assert.equal(broken(which, v), null, `a list whose number ${which} is ${v} is none`)
const span = spanOf(core, GOLDEN_GATE, [0, 0, 0], stand(hero).turn, lights), [ax, az] = span.along
const world = ([u, w, y]) => [(u * ax - w * az) * 10, y * 10, (u * az + w * ax) * 10]
const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

const lamps = [...lampsOf(span)], [, , step, count, high, out] = lights.list
assert.ok(lamps.length === count * 2 && count > 50, `${lamps.length} lamps`)
for (const [u, w, y] of lamps) {
  // Measured square to the core's own line at its place, as the bridge's rails and posts are laid. (That a post is there is the baker's to check, landmark-baker/src/bridge.rs.)
  const line = (v) => core.hero_line(GOLDEN_GATE, v, 0), turn = Math.atan(line(u + 0.5) - line(u - 0.5)), stands = Math.abs(w - line(u)) * Math.cos(turn)
  assert.ok(Math.abs(stands - out) < 0.05, `the lamp at u ${u.toFixed(0)} stands ${stands.toFixed(2)} m from the roadway's middle, not ${out.toFixed(2)}`)
  assert.ok(Math.abs(y - roadAt(span, u)[1] - high) < 0.01)
}

/** The local lights an eye at (u, w, y) is given: where each is, and how much of a lamp it is. */
function given(eye, over = {}) {
  const [eyeX, eyeY, eyeZ] = world(eye), told = []
  spanLamps(span, { quality: 'high', dark: 1, eyeX, eyeY, eyeZ, addSpot: (x, y, z, dx, dy, dz, r) => told.push({ at: [x, y, z], share: r }), ...over })
  return told
}
const driver = (u) => [u, roadAt(span, u)[0] + 4, roadAt(span, u)[1] + 1.4]
const whole = given(driver(lamps[count + 40][0]))[0] && Math.max(...given(driver(lamps[count + 40][0])).map((l) => l.share))
for (const u of [-1250, -640, 0, 333, 1380]) {
  const eye = driver(u), told = given(eye), seen = lamps.map(world).filter((l) => apart(l, world(eye)) < 900)
  for (const l of seen) assert.ok(told.some((t) => apart(t.at, l) < 3), `at u ${u} the lamp ${(apart(l, world(eye)) / 10).toFixed(0)} m off is a local light`)
  assert.ok(told.length <= 24, `${told.length} local lights are no more than a street of them`)
  assert.ok(told.every((t) => t.share <= whole + 1e-6 && apart(t.at, world(eye)) <= 1000))
}
assert.equal(given(driver(0), { dark: 0 }).length, 0, 'by day none is lit')
// The list the shaders are given, as lights.ts makes it for an eye at (u, w, y) that looks along the bridge.
globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8 }
let wrote = null
const list = createLocalLights({ createBuffer: () => ({}), queue: { writeBuffer: (_, __, raw, from, size) => { wrote = raw.slice(from, from + size) } } })
function listed(eye, quality) {
  list.beginFrame({ eye: world(eye), forward: [ax, 0, az] }, 0, 0, 0, quality, 1, 0)
  spanLamps(span, list)
  list.finishFrame()
  const bytes = new Uint8Array(LIGHTS_BYTES)
  bytes.set(new Uint8Array(wrote))
  const f32 = new Float32Array(bytes.buffer), at = Array.from({ length: list.count }, (_, i) => [...f32.subarray(136 + i * 16, 139 + i * 16)])
  return { bytes, at }
}
for (const quality of ['low', 'medium', 'high']) {
  for (const past of [1, 4, 6, 10, 15, 21]) {
    // (Its light reaches 21.5 m: driven past it by so much, the road before one is lit by it still.)
    const lamp = lamps[count + 40], eye = [lamp[0] + past, lamp[1] - 5, lamp[2] - 9]
    assert.ok(listed(eye, quality).at.some((at) => apart(at, world(lamp)) < 3), `${past} m past a lamp it still lights the road (${quality})`)
  }
}
assert.equal(given([0, 3000, 60]).length, 0, 'from afar none is a local light')
assert.ok(given(driver(0), { quality: 'low' }).length < given(driver(0)).length, 'a lower quality takes fewer')
assert.ok(packed({ ...span, lights: null }).lit.every((v) => v === 0), 'nothing is told where no bridge is lit')
// What shines through the air of it: every lamp, and the red lights, the highest on the towers' tops (227 m) and beating.
const glows = glowPoints(span), glow = Array.from({ length: glows.length / GLOW_FLOATS }, (_, i) => [...glows.subarray(i * GLOW_FLOATS, (i + 1) * GLOW_FLOATS)])
const reds = glow.slice(lamps.length), beating = reds.filter((l) => l[7] > 0)
assert.ok(glow.flat().every(Number.isFinite) && reds.length === lights.list.length - 45 && reds.length >= 4, `${reds.length} red lights`)
assert.ok(beating.length === 4 && beating.every((l) => l[1] > 2250 && l[1] < 2400) && reds.every((l) => l[1] <= beating[0][1]), "the towers' own stand highest and beat")
console.log(`${lamps.length} lamps, ${step.toFixed(1)} m apart, ${reds.length} red lights, ${given(driver(0)).length} lamps local lights to a driver: ok`)

// Wood that is no wall: the paints are the core's and the city baker's own, and the march's rule for a coarse wall's windows leaves them out.
const text = (path) => readFileSync(join(here, path), 'utf8'), trees = text('core/src/bay/query.rs').split('fn tree_cell(')[1].split('\nfn ')[0].split('\npub')[0]
const barks = [...trees.matchAll(/colour\((\d+), (\d+)\)/g)].filter((m) => /kind\(WOOD,[^\n]*$/.test(trees.slice(trees.lastIndexOf('\n', m.index), m.index))).map(([, hue, tone]) => 16 + hue * 10 + Number(tone))
const pole = Number(text('bay/street_furniture.py').match(/WOOD = .*\b10 \| (\d+) << 8/)[1])
assert.ok(barks.length >= 3, `${barks.length} trunk paints are read from the core`)
assert.deepEqual([...new Set([...barks, pole])].sort(), [...BARE_WOOD], 'every trunk and pole paint is known as no wall')
const coarse = litPrimaryWgsl({ options: { surveyedWalls: true } }, false, false).match(/if \([^\n]*\bfaced && [^\n]*stuff == 9u[^\n]*spanBare\(p\)\) \{/)?.[0]
assert.ok(coarse && BARE_WOOD.every((paint) => coarse.includes(`ci != ${paint}u`)), 'a coarse trunk has no lit windows')

function packed(of) {
  const line = new Float32Array(SPAN_F32), lit = new Float32Array(SPAN_LIT_F32)
  packSpan(line, 0, of, [0, 0, 0])
  packSpanLit(lit, 0, of.lights)
  return { line, lit }
}

if (has('gpu')) {
  given(driver(0)) // (It sets where the local lights hand over.)
  const asks = [], LIGHT = 0, MIRROR = 1, BOTH = 2, sets = [], up = [0, 1, 0], far = [0, 20000, 100], [lampU, lampW] = lamps[count + 40]
  const ask = (what, eye, at, normal, more = {}) => asks.push({ what, given: 1, set: 0, paint: 0.1, near: [550, 1000], ...more, eye: world(eye), at: world(at), normal: [normal[0] * ax - normal[2] * az, normal[1], normal[0] * az + normal[2] * ax] }) - 1
  const road = (u, off) => [u, roadAt(span, u)[0] + off, roadAt(span, u)[1]]
  const across = Math.sign(lampW - roadAt(span, lampU)[0])
  const under = ask(LIGHT, far, road(lampU, across * 8), up), between = ask(LIGHT, far, road(lampU + step / 2, across * 8), up)
  const below = ask(LIGHT, far, [lampU, roadAt(span, lampU)[0], roadAt(span, lampU)[1] - 40], up)
  // Along the bridge up to the lamp, and on the road under it: what the local lights give of it, from the list as it is, and
  // the rule, on asphalt and on a white line.
  const drives = ['low', 'medium', 'high'].flatMap((quality) => [0.08, 0.6].map((paint) => ({ quality, paint, seen: Array.from({ length: 50 }, (_, i) => {
    const back = 3 + i * 3, eye = [lampU - back, lampW - across * 5, roadAt(span, lampU)[1] + 1.4], { bytes } = listed(eye, quality)
    return { back, i: ask(BOTH, eye, road(lampU, across * 8), up, { paint, near: lights.near, set: sets.push(bytes) - 1 }) }
  }) })))
  given(driver(0)) // (High again, as all the rest is asked.)
  const mirrored = ask(LIGHT, driver(lampU - 10), road(lampU, across * 8), up, { given: 0 })
  // The south tower: its face along the bridge, from its foot on the roadway to over its top.
  const tower = lights.list.slice(8 + 0, 8 + 36), towers = Array.from({ length: 6 }, (_, i) => tower.slice(i * 6, i * 6 + 6)).filter((t) => t[2] > 200)
  assert.equal(towers.length, 2, 'two of the uprights are towers')
  const [tu, , top, half] = towers[0], face = (y) => ask(LIGHT, far, [tu, roadAt(span, tu)[0] + half - 2, y], [-1, 0, 0])
  const climb = [80, 110, 140, 170, 200, top - 2].map(face), over = face(top + 10)
  const off = [[-1500, 0, 60], [1600, 0, 60], [0, 60, 70], [0, 0, 2]].map((p) => ask(LIGHT, far, p, up))
  // The anchorages under the approaches, concrete from the roadway to the ground, 20 m to either side; and the hill past them.
  const anchorages = [1060, 1080, 1108, -1095, -1120, -1148].flatMap((u) => [-1, 1].flatMap((side) => [12, 30, 48].map((y) => ask(LIGHT, far, [u, roadAt(span, u)[0] + side * 20.1, y], [0, 0, side]))))
  const hill = [[1080, 60, 30], [-1120, -45, 20]].map((p) => ask(LIGHT, far, p, up))
  // The water as it is seen from the city's shore: under the tower, beside it, and with one's back to the bridge.
  const shore = [-300, 1500, 12], wave = (p) => ask(MIRROR, shore, p, up)
  const toTower = [0.2, 0.35, 0.5].map((f) => wave([-300 + (tu + 300) * f, 1500 * (1 - f), 0])), beside = [0.2, 0.35, 0.5].map((f) => wave([-300 + (tu - 160 + 300) * f, 1500 * (1 - f), 0])), behind = wave([-300, 2000, 0])
  const sea = []
  for (let u = -2500; u < 2500; u += 170) for (let w = -2000; w < 1500; w += 130) sea.push(ask(MIRROR, shore, [u, w, 0], up))

  // From the Marin headland the look runs along the bridge: the water right round under it, half a degree at a time.
  const headland = [980, -260, 175], rounds = [600, 800, 1000, 1300].map((away) => Array.from({ length: 100 }, (_, i) => { const turn = (150 + i * 0.5) / 180 * Math.PI; return ask(MIRROR, headland, [980 + Math.cos(turn) * away, -260 + Math.sin(turn) * away, 0], up) }))

  // Water that is not the bay: a pond up on a hill, under the roadway's height, at its lamps' and over them.
  const ponds = [30, 66, 79, 88, 140, 230].flatMap((y) => [60, 300, 900].map((w) => ask(MIRROR, [0, w + 400, y + 40], [0, w, y], up)))

  const code = /* wgsl */ `
${SPAN_STRUCT}
${SPAN_LIT_STRUCT}
struct Given { eye: vec3f, span: Span, spanLit: SpanLit }
struct Ask { eye: vec3f, what: u32, at: vec3f, given: f32, normal: vec3f, list: u32, paint: f32, near: vec2f }
@group(0) @binding(0) var<uniform> span: Span;
@group(0) @binding(1) var<uniform> spanLit: SpanLit;
@group(0) @binding(2) var<storage, read> asks: array<Ask>;
@group(0) @binding(3) var<storage, read_write> told: array<vec4f>;
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(4) var<storage, read> sets: array<LocalLights>;
var<private> localLights: LocalLights;
${localLightsEval()}
var<private> g: Given;
${SPAN_LINE}
${SPAN_LIGHT}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&asks)) { return; }
  let a = asks[id.x];
  g.eye = a.eye;
  g.span = span;
  g.spanLit = spanLit;
  g.spanLit.lamp = vec4f(spanLit.lamp.xy, a.near);
  if (a.what == ${LIGHT}u) { told[id.x] = vec4f(spanLight(a.at, a.normal, vec3f(a.paint), a.given), f32(spanBare(a.at))); }
  else if (a.what == ${BOTH}u) {
    localLights = sets[a.list];
    let own = evalLocalLights(a.at, a.normal, normalize(a.at - a.eye), vec3f(a.paint), 0.9, 0.0, 0.0);
    told[id.x] = vec4f(own + spanLight(a.at, a.normal, vec3f(a.paint), 1.0), own.r);
  }
  else { told[id.x] = vec4f(spanMirror(a.at, normalize(a.at - a.eye), a.normal), 0.0); }
}`
  const bytes = new ArrayBuffer(asks.length * 64), f32 = new Float32Array(bytes), u32 = new Uint32Array(bytes)
  asks.forEach((a, i) => { f32.set(a.eye, i * 16); u32[i * 16 + 3] = a.what; f32.set(a.at, i * 16 + 4); f32[i * 16 + 7] = a.given; f32.set(a.normal, i * 16 + 8); u32[i * 16 + 11] = a.set; f32[i * 16 + 12] = a.paint; f32.set(a.near, i * 16 + 14) })
  const b64 = (view) => Buffer.from(view.buffer ?? view).toString('base64')
  const { url, page: open, finish } = await start(), page = await open()
  await page.route('**/blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(`${url}/blank`)
  const run = async (of) => {
    const { line, lit } = packed(of)
    const got = await page.evaluate(async ({ code, line, lit, asks, sets, count }) => {
      const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
      const device = await (await navigator.gpu.requestAdapter()).requestDevice()
      const buffer = (data, usage) => { const b = device.createBuffer({ size: data.length, usage: usage | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, data); return b }
      const module = device.createShaderModule({ code }), said = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
      if (said.length) return { said }
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module } })
      const size = count * 16, told = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), back = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [buffer(bytes(line), GPUBufferUsage.UNIFORM), buffer(bytes(lit), GPUBufferUsage.UNIFORM), buffer(bytes(asks), GPUBufferUsage.STORAGE), told, buffer(bytes(sets), GPUBufferUsage.STORAGE)].map((b, binding) => ({ binding, resource: { buffer: b } })) })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(count / 64)); pass.end()
      encoder.copyBufferToBuffer(told, 0, back, 0, size)
      device.queue.submit([encoder.finish()])
      await back.mapAsync(GPUMapMode.READ)
      return { told: [...new Float32Array(back.getMappedRange())] }
    }, { code, line: b64(line), lit: b64(lit), asks: b64(bytes), sets: b64(Buffer.concat(sets)), count: asks.length })
    assert.deepEqual(got.said ?? [], [])
    assert.ok(got.told.every((v) => Number.isFinite(v) && v >= 0), 'every light is a number and none is taken away')
    return asks.map((_, i) => ({ red: got.told[i * 4], sum: got.told[i * 4] + got.told[i * 4 + 1] + got.told[i * 4 + 2], bare: got.told[i * 4 + 3] }))
  }
  const told = await run(span), dark = await run({ ...span, lights: null }), sums = (is) => is.map((i) => told[i].sum)
  assert.ok(dark.every((t, i) => asks[i].what === BOTH || (t.sum === 0 && t.bare === 0)), 'a bridge that is not lit gives no light')
  if (has('print')) console.log({ under: told[under].sum, between: told[between].sum, below: told[below].sum, climb: sums(climb), over: told[over].sum, off: sums(off), toTower: sums(toTower), beside: sums(beside), behind: told[behind].sum, sea: Math.max(...sums(sea)) })
  assert.ok(told[under].sum > 1.5 * told[between].sum && told[between].sum > 0.05 * told[under].sum, `the road is lit under a lamp (${told[under].sum.toFixed(3)}) and less between two (${told[between].sum.toFixed(3)})`)
  for (const { quality, paint, seen } of drives) {
    // Together they are the one lamp, as one drives up to it: no brighter on the way than at either end of it, nor darker.
    // (Held back apart, the two halves were 1.44 of it half way, and the road under every lamp swelled as one came.)
    const all = seen.map(({ i }) => told[i].sum), [least, most] = [Math.min(...all), Math.max(...all)], ends = [all[0], all.at(-1)]
    if (has('print')) console.log(quality, paint, all.map((v) => v.toFixed(3)).join(' '))
    assert.ok(told[seen[0].i].bare > 0.02 && told[seen.at(-1).i].bare === 0, 'near, it is a local light, and far none')
    assert.ok(most < 1.05 * Math.max(...ends) && least > 0.95 * Math.min(...ends) && most < 1.25 * least, `under a lamp the road is ${least.toFixed(3)} to ${most.toFixed(3)} on the way to it (${quality}, paint ${paint})`)
  }
  assert.ok(Math.abs(told[mirrored].sum / told[under].sum - 1) < 0.02, 'a reflection, where no local light is, has the near lamps from the rule')
  climb.slice(1).forEach((c, i) => assert.ok(told[c].sum < told[climb[i]].sum && told[c].sum > 0.2 * told[climb[0]].sum, "a tower's light thins as it climbs, and reaches its top"))
  assert.ok(told[climb[2]].bare === 1 && told[off[2]].bare === 0, 'the tower has no lit windows, a house beside it may')
  for (const i of anchorages) assert.equal(told[i].bare, 1, `the anchorage has no lit windows at ${asks[i].at.map((v) => (v / 10).toFixed(0))}`)
  for (const i of hill) assert.equal(told[i].bare, 0, 'and the hill beside it is no part of the bridge')
  for (const i of [over, ...off]) assert.ok(told[i].sum < 1e-6, 'nothing off the bridge is lit')
  for (const i of ponds) assert.equal(told[i].sum, 0, 'a pond on a hill shows none of its lamps')
  toTower.forEach((t, i) => assert.ok(told[t].sum > 1.5 * told[beside[i]].sum, 'the water shows the tower where it stands'))
  assert.equal(told[behind].sum, 0, 'and nothing with the bridge behind one')
  assert.ok(Math.max(...sums(sea)) < 4, 'the water is never a sheet of white')
  const glare = rounds.map((round) => { const lit = sums(round).filter((v) => v > 0.05); return lit.reduce((a, v) => a + v, 0) / lit.length })
  if (has('print')) console.log({ glare })
  // (1.06 to 1.31 before a wave too steep to mirror much was counted as one: a searchlight's beam on the bay, and no photograph's.)
  assert.ok(glare.every((v) => v > 0.2 && v < 0.9), `from the headland the lamps lie dim on the water: ${glare.map((v) => v.toFixed(2)).join(', ')}`)
  console.log(`  a lamp's light is handed over whole, and ${sea.length} places on the water are lit no brighter than ${Math.max(...sums(sea)).toFixed(2)}: ok`)
  await finish('span-light')
}
