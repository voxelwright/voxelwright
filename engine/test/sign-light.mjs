// The light the street's lit signs throw (page/sign-light.ts, #2504), in Node with no GPU. Before it the signs burned
// over a road that knew nothing of them. The blades come from the real joinery, and what reaches the GPU is read back
// from the real light collector on a stub device, after every cap and clamp of its own.
//
//   node engine/test/sign-light.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const bits = new Proxy({}, { get: () => 1 })
for (const n of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[n] = bits
globalThis.location ??= { search: '', href: 'http://localhost/' }

const { createSignLight, boardLight, BLADE_LIGHTS } = await import('../page/sign-light.ts')
const { shopJoinery, neonPick, RUN_FLOATS } = await import('../page/shop-joinery.ts')
const { createLocalLights, LIGHTS_BYTES, MAX_SIGN_FACES } = await import('../page/lights.ts')

let n = 0
const ok = (what, fn) => { fn(); n++; console.log(`ok - ${what}`) }

/** What a sink is told, and nothing else of it. */
const sink = (over = {}) => ({ quality: 'high', dark: 1, eyeX: 0, eyeY: 30, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, spots: [], points: [],
  addPoint(...a) { this.points.push({ at: a.slice(0, 3), rgb: a.slice(3, 6), range: a[6] }) },
  addSpot(...a) { this.spots.push({ at: a.slice(0, 3), dir: a.slice(3, 6), rgb: a.slice(6, 9), range: a[9], keepHue: a[18] }) }, ...over })
const lit = (light, over) => { const s = sink(over); light.lights(s); return s.spots }
const peak = (s) => Math.max(...s.rgb)

const style = (bg, ink, accent) => ({ bg, ink, accent, trim: '#000000', font: 'clean', glow: true })
const cream = style('#f3efe6', '#222428', '#b07d52'), black = style('#1a1824', '#ffdf8c', '#e85d3f'), green = style('#006937', '#ffd200', '#ffffff')
const board = (at, st = cream) => ({ kind: 'fascia', at, hu: [30, 0, 0], hv: [0, 3, 0], normal: [0, 0, 1], style: st })

/** The joinery of one shop front facing +z with a neon blade over its awning. */
const front = (seed) => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  new Float32Array(memory.buffer, 0, RUN_FLOATS).set([0, 100, 0, 50, 0, 1, seed, 7, 0, 0, 0, 0])
  return shopJoinery({ memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1, world_kind: () => 9, bay_street_blade_edited: () => 0 }, 521_000, 668_000, [], [])
}

ok('a neon blade the joinery hangs is a light of its tube\'s colour, out over the pavement', () => {
  // The seeds the joinery hangs a blade for (seed % 7 is 4), one for each tube.
  const seeds = BLADE_LIGHTS.map((_, tube) => Array.from({ length: 200 }, (_, i) => 4 + 7 * i).find((s) => Math.trunc(neonPick(s) / 5) === tube))
  for (const [t, seed] of seeds.entries()) {
    const tube = BLADE_LIGHTS[t]
    const light = createSignLight(), panels = front(seed)
    light.show({}, [], panels)
    assert.equal(light.count, 1, `seed ${seed}`)
    const [s] = lit(light, { eyeX: 521_000, eyeY: 130, eyeZ: 668_100 })
    assert.deepEqual(s.rgb.map((v) => +(v / peak(s)).toFixed(3)), tube.map((v) => +(v / Math.max(...tube)).toFixed(3)))
    assert.ok(s.at[2] > 668_010, 'clear of the wall')
    assert.ok(s.dir[2] > 0.5 && s.dir[1] < -0.5, 'out and down, never into the wall behind')
    assert.ok(Math.abs(s.at[0] - 521_000) < 25 && s.at[1] > 130 && s.at[1] < 160, `on the front it hangs from: ${s.at}`)
  }
})

ok('a neon blade lights the wall it hangs from, in its own colour; a board on a wall and a far blade do not', () => {
  const light = createSignLight(); light.show({}, [], front(4 + 7 * 3))
  const near = sink({ eyeX: 521_000, eyeY: 130, eyeZ: 668_100 }), far = sink({ eyeX: 521_000, eyeY: 130, eyeZ: 668_900 })
  light.lights(near); light.lights(far)
  assert.equal(near.points.length, 1)
  const [halo] = near.points, [blade] = near.spots
  assert.ok(halo.range >= 40 && Math.max(...halo.rgb) >= 0.2 * peak(blade), `a glow a wall can show: ${halo.rgb.map((v) => v.toFixed(2))} over ${halo.range} cells`)
  const order = (c) => [0, 1, 2].sort((a, b) => c[b] - c[a]).join()
  assert.equal(order(halo.rgb), order(blade.rgb), 'of the tube\'s hue')
  assert.ok(Math.min(...halo.rgb) >= 0.15 * Math.max(...halo.rgb), 'and pale enough that a red wall shows a green tube')
  assert.equal(far.points.length, 0, 'one light only, past where a wall can show it')
  const wall = createSignLight(), seen = sink(); wall.show({}, [board([0, 60, 100])]); wall.lights(seen)
  assert.equal(seen.points.length, 0)
})

ok('the shader still paints the tubes the way the lights read them', () => {
  const src = readFileSync(new URL('../page/shop-shading.ts', import.meta.url), 'utf8')
  assert.match(src, /mat == 9\.0\) \{ return neonBlade\([^;]*u32\(i\.uvRect\.w\)/)
  const tubes = [...src.match(/let tubes = array<vec3f,5>\(([\s\S]*?)\);/)[1].matchAll(/vec3f\(([^)]*)\)/g)].map((m) => m[1].split(',').map(Number))
  assert.equal(tubes.length, BLADE_LIGHTS.length)
  const order = (c) => [0, 1, 2].sort((a, b) => c[b] - c[a]).join()
  const seen = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
  for (const [i, l] of BLADE_LIGHTS.entries()) assert.ok(seen(l) <= seen(BLADE_LIGHTS[0]) + 1e-9, `tube ${i} washes no house brighter than the cyan`)
  for (const [i, tube] of tubes.entries()) assert.equal(order(BLADE_LIGHTS[i]), order(tube), `tube ${i} and its light are one hue`)
})

ok('a board lights the road as bright as its face, and in its colour', () => {
  assert.ok(Math.max(...boardLight(cream)) > 2.5 * Math.max(...boardLight(black)), 'a cream board outshines a black one, which has its letters only')
  const [r, g, b] = boardLight(green)
  assert.ok(g > r && g > b, `a green board is green: ${[r, g, b]}`)
  const light = createSignLight()
  light.show({}, [{ ...board([0, 134, 0]), style: { ...cream, glow: false } }])
  assert.equal(light.count, 0, 'a painted board throws none')
})

ok('a cabinet lights by its letters and tube, not its enamel', () => {
  const box = style('#9c2420', '#fff1cf', '#ffc24a')
  assert.deepEqual(boardLight(box, true), boardLight({ ...box, bg: '#000000' }, true))
  const sign = { kind: 'blade', at: [0, 160, 20], hu: [0, 0, 3.5], hv: [0, 16, 0], normal: [1, 0, 0], style: box, cabinet: { paint: 0 } }
  const light = createSignLight()
  light.show({}, [sign])
  const [s] = lit(light)
  assert.ok(peak(s) > 0.1 && s.at[2] > 23 && s.dir[2] > 0.5, 'out over the pavement')
})

ok('none by day, none on Min, none when turned off', () => {
  const light = createSignLight()
  light.show({}, [board([0, 60, 100])])
  assert.equal(lit(light).length, 1)
  assert.equal(lit(light, { dark: 0 }).length, 0)
  assert.equal(lit(light, { quality: 'low' }).length, 0)
  light.gain = 0
  assert.equal(lit(light).length, 0)
})

ok('a crowded street keeps to its limit, blades before dim boards, and no sign pops as one walks', () => {
  const light = createSignLight()
  const signs = []
  for (let i = 0; i < 40; i++) signs.push(board([i % 2 ? 90 : -90, 60, 40 + i * 45], i % 3 ? black : cream))
  light.show({}, signs, front(32))
  let before = null, worst = 0
  for (let z = 0; z <= 900; z += 5) {
    const spots = lit(light, { eyeZ: z })
    assert.ok(spots.length <= 24, `${spots.length} lit`)
    assert.ok(lit(light, { eyeZ: z, quality: 'medium' }).length <= 10)
    const now = new Map(spots.map((s) => [s.at.join(), peak(s)]))
    if (before) for (const k of new Set([...before.keys(), ...now.keys()])) worst = Math.max(worst, Math.abs((before.get(k) ?? 0) - (now.get(k) ?? 0)))
    before = now
  }
  // Half a metre a step: a sprint does several of these a second, a car one a frame.
  assert.ok(worst < 0.25, `the most a sign changes in half a metre: ${worst.toFixed(3)} of ${(2.4).toFixed(1)}`)
})

ok('the collector keeps a pink sign its strength and reach; a traffic signal is still held back', () => {
  let bytes = null
  const device = { createBuffer: (d) => ({ ...d, destroy() {} }), queue: { writeBuffer(_b, _o, data, at = 0, size) {
    bytes = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset + at * data.BYTES_PER_ELEMENT, size === undefined ? undefined : data.byteOffset + (at + size) * data.BYTES_PER_ELEMENT) : data.slice(at)
  } } }
  const lights = createLocalLights(device)
  const view = { eye: [0, 30, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  const read = (add) => {
    lights.beginFrame(view, 0, 0, 0, 'high', 1, 1)
    add(lights)
    lights.finishFrame()
    const f = new Float32Array(bytes), o = 8 + 128
    return { count: lights.count, range: 1 / Math.sqrt(f[o + 3]), red: f[o + 8] }
  }
  const signs = createSignLight()
  signs.show({}, [{ ...board([0, 60, 200]), style: style('#d6006e', '#d6006e', '#d6006e') }])
  const sign = read((l) => signs.lights(l))
  assert.equal(sign.count, 1)
  assert.ok(sign.range > 200, `reaches the road between it and the eye: ${sign.range.toFixed(0)} cells`)
  const [wanted] = lit(signs)
  assert.ok(Math.abs(sign.red - wanted.rgb[0]) < 1e-3, 'all of its light')
  const signal = read((l) => l.addSpot(0, 60, 200, 0, 0, -1, 4, 0.1, 0.05, 200, 40, 0, 0.5, 0, 0, 1, 70))
  assert.ok(signal.range < 73 && signal.red < 1.2, 'a red signal does not flood the crossing')
})

ok('only the pass that showed the signs takes them down', () => {
  const light = createSignLight(), street = {}
  light.show(street, [board([0, 60, 100])])
  light.drop({})
  assert.equal(light.count, 1)
  light.drop(street)
  assert.equal(light.count, 0)
})

ok('the wet road is handed the face of every sign that lights it, where it hangs and in its colour', () => {
  const faces = (light, over = {}) => { const s = sink({ faces: [], addSignFace(...a) { this.faces.push(a) }, ...over }); light.lights(s); return s }
  const seed = Array.from({ length: 200 }, (_, i) => 4 + 7 * i).find((s) => Math.trunc(neonPick(s) / 5) === 4)
  const hung = createSignLight(), panels = front(seed); hung.show({}, [], panels)
  const near = faces(hung, { eyeX: 521_000, eyeY: 130, eyeZ: 668_100 })
  assert.equal(near.faces.length, 1)
  const [x, y, z, ux, uz, wide, high, r, g, b, nx, nz] = near.faces[0]
  assert.deepEqual([ux, uz, wide, high, nx, nz], [0, 1, 4.5, 9.5, 0, 0], 'a blade stands out from its wall, 90 cm by 190, and is seen from both sides')
  assert.ok(Math.abs(x - 521_000) < 25 && y > 140 && y < 155 && z > 668_005 && z < 668_015, `where it hangs: ${[x, y, z]}`)
  const [R, G, B] = BLADE_LIGHTS[4]
  assert.ok(Math.abs(r / b - R / B) < 1e-6 && Math.abs(g / b - G / B) < 1e-6 && b > 1, `violet: ${[r, g, b]}`)
  const wall = createSignLight(); wall.show({}, [board([0, 134, 0])])
  assert.deepEqual(faces(wall).faces[0].slice(0, 7).concat(faces(wall).faces[0].slice(10)), [0, 134, 0, 1, 0, 30, 3, 0, 1], 'a board lies on its wall and looks out from it')
  const many = createSignLight(); many.show({}, Array.from({ length: 60 }, (_, i) => board([i * 12 - 360, 134, 300])))
  const all = faces(many); assert.ok(all.faces.length <= MAX_SIGN_FACES && all.faces.length === all.spots.length, 'as many as light the road, and no more than the road has room for')
  assert.equal(faces(hung, { dark: 0 }).faces.length, 0, 'none by day')
})

ok('the faces reach the shader, on a wet street only, and are gone the frame after', () => {
  const put = (wet, n) => {
    const at = got.length, L = lights
    L.beginFrame(view, 520_960, 0, 667_968, 'high', 1, wet)
    for (let i = 0; i < n; i++) L.addSignFace(521_000, 148, 668_010, 0, 1, 4.5, 9.5, 1.5, 0.5, 2.4)
    L.finishFrame()
    return got.slice(at).filter((w) => w.offset === 0).at(-1)
  }
  const got = []
  const device = new Proxy({}, { get: (_, k) => k === 'queue' ? { writeBuffer: (_b, offset, data, from = 0, size) => got.push({ offset, bytes: (ArrayBuffer.isView(data) ? data.buffer : data).slice(from, from + size) }) } : k === 'createBuffer' ? (d) => ({ ...d, destroy() {} }) : () => ({}) })
  const lights = createLocalLights(device), view = { eye: [521_000, 130, 668_100], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  const count = (w) => new Uint32Array(w.bytes)[6] >>> 8
  const wet = put(1, 2)
  assert.equal(count(wet), 2)
  assert.ok(wet.bytes.byteLength <= LIGHTS_BYTES && LIGHTS_BYTES <= 16384, `one uniform of 16 KiB: ${LIGHTS_BYTES}`)
  const f = new Float32Array(wet.bytes), i = f.findIndex((v, k) => v === 40 && f[k + 1] === 148 && f[k + 2] === 42)
  assert.ok(i > 0, 'relative to the anchor'); assert.deepEqual([...f.slice(i + 3, i + 8)], [4.5, 0, 1, 9.5, 0])
  assert.equal(count(put(1, 0)), 0, 'none left once the signs are gone')
  assert.equal(put(0, 2) === undefined ? 0 : count(put(0, 2)), 0, 'a dry street mirrors nothing')
  assert.equal(count(put(1, 60)), MAX_SIGN_FACES)
})

// (That the game's frame asks for them: games/voxels-world/test/sign-light-frame.mjs.)
ok('the street\'s pass shows the signs it draws', () => {
  const pass = readFileSync(new URL('../page/storefront-signs.ts', import.meta.url), 'utf8')
  assert.match(pass, /if \(march\) signLight\.show\(self, shown, panels\)/)
  assert.match(pass, /clear\(\) \{\n\s+signLight\.drop\(self\)/)
})

console.log(`sign-light: ${n} passed`)
