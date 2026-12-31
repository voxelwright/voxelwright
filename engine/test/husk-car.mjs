// A generated car drawn as its mesh on the street (#961, page/husk-car.ts): the model matrix built from a vehicle's
// pose puts the pack's wheel centres on the record's wheels, where wheels.ts draws them, at several headings and on a
// slope, and a wrong frame conversion fails. The street path stays off until `?huskCar=` asks. No GPU.
//
//   node test/husk-car.mjs   a synthetic manifest always; the real pair too when VW_HUSK_RECORD (a record from
//                            sf/bake-mesh.mjs --wheels) and VW_HUSK_PACK (its HSK1 pack from the same manifest) are set

import { runInNewContext } from 'node:vm'
import { judgeHuskLoad } from './play-verdict.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { UPHOLSTERY, upholsteryFor } from '../page/husk-materials.ts'
import * as huskCar from '../page/husk-car.ts'
import { decodeHuskPack, huskWheels } from '../sf/husk-read.ts'
import { drawHuskRanges, movingHuskDoors, writeHuskDoors, GLASS_WGSL, HUSK_WORLD_WGSL } from '../page/husk-view.ts'
import { CAR_REC_WORDS, LIT_INSTANCED_SHADER_WGSL, LIT_NO_WORLD_WGSL, LIT_WGSL, LIT_WORDS } from '../page/oracle-glb.ts'
import { crashGridShown, VehicleDeformation } from '../page/crash-field.ts'
import { manifestFloorMm, manifestWheelCells, readWheelManifest } from '../sf/wheel-manifest.ts'
import { assertStablePaint, assertStudioFinish } from './lib/car-inspection.ts'
import { readSource } from './lib/page-source.ts'

const { HUSK_UNIT, HUSK_STREET_MODELS, huskCarHasDamage, huskCarNeedsCarved, huskCarParam, huskCarsParam, huskModelMatrix, huskStreetModels, huskVariantFor, huskVisibleRanges, planHuskLevelsMulti, transformPoint } = huskCar
/** The budgets a level may hold, triangles (the spec, written here and not read from the builder). */
const LEVEL_BUDGETS = [{ body: 60000, cabin: 8000, glass: 8000 }, { body: 15000, cabin: 2000, glass: 2000 }, { body: 4000, cabin: 0, glass: 400 }, { body: 1200, cabin: 0, glass: 120 }, { body: 300, cabin: 0, glass: 0 }]
const ok = (name) => console.log(`  ok   ${name}`)
const here = new URL('..', import.meta.url).pathname
/** Body cells (10 cm): a centimetre off is the most a wheel may sit from its arch. */
const TOLERANCE = 0.1

// Run the gate's actual page probe with a synthetic refresh clock and queue.
{
  const gate = readFileSync(new URL('./play-gate.mjs', import.meta.url), 'utf8')
  const probe = gate.split('await context.addInitScript((LAPS) => {')[1].split('}, LAPS)')[0]
  let tick, now = 0, done = false
  class GPUQueue { writeTexture() { now += 3 } }
  const load = { startedAt: 100, readyAt: null }
  const engine = { frames: 0, huskLoad: load }
  const context = {
    GPUQueue, engine, performance: { now: () => now },
    document: { getElementById: id => id === 'loading' ? { classList: { contains: c => done && c === 'done' } } : null },
    requestAnimationFrame: fn => { tick = fn },
  }
  runInNewContext(`((LAPS) => {${probe}})([])`, context)
  const frame = at => { engine.frames++; engine.frameAt = now = at; tick(at) }
  const write = () => new GPUQueue().writeTexture({ texture: { label: 'husk-normal-oct-staging' } })
  frame(100)
  write(); write()
  frame(350)
  done = true
  frame(600)
  write()
  frame(616)
  const g = context.__play
  const verdict = () => judgeHuskLoad({
    gaps: Array(120).fill(16), gapAt: Array.from({ length: 120 }, (_, i) => 1000 + 16 * i),
    preChaseAt: Array.from(g.preChaseAt), calls: g.preChaseCalls,
    load: { ...load, readyAt: now }, cars: 1, drawn: 1,
  })
  assert.deepEqual(Array.from(g.preChaseAt), [600, 616])
  assert.equal(g.preChaseCalls.length, 1)
  assert.ok(verdict().ok, 'covered bursts and 250 ms loader gaps are invisible')
  write(); write()
  frame(716)
  assert.deepEqual(verdict().failures.map(f => f.rule), ['load', 'sliced'])
  ok('only visible pre-chase frames and uploads reach the husk verdict')
}

const qMul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
const qAxis = (axis, deg) => { const h = (deg * Math.PI) / 360, s = Math.sin(h); return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)] }
const rotate = (q, v) => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}
/** Where wheels.ts puts a record wheel's hub: pos + rot (hub - off), the hub (x, restHubY, centerLat) in body cells. */
const recordHub = (pose, hub) => { const r = rotate(pose.rot, [hub[0] - pose.off[0], hub[1] - pose.off[1], hub[2] - pose.off[2]]); return [pose.pos[0] + r[0], pose.pos[1] + r[1], pose.pos[2] + r[2]] }

const POSES = [
  ['heading 0', qAxis([0, 1, 0], 0)], ['heading 90', qAxis([0, 1, 0], 90)], ['heading 200', qAxis([0, 1, 0], 200)],
  ['heading -45', qAxis([0, 1, 0], -45)], ['heading 30 on a 7° slope, 4° roll', qMul(qAxis([0, 1, 0], 30), qMul(qAxis([0, 0, 1], 7), qAxis([1, 0, 0], 4)))],
]
/** The worst distance (body cells) between each pack wheel through the matrix and its record wheel, over every pose. */
function worstGap(pairs, size, matrixOf = huskModelMatrix) {
  let worst = 0
  for (const [, rot] of POSES) {
    // A sleeping car (its foot's middle at pos) and an awake one (pos its centre of mass, off from wheels.ts's sum).
    for (const off of [[size[0] / 2, 0, size[2] / 2], [size[0] / 2 - 0.7, 5.3, size[2] / 2 + 0.2]]) {
      const pose = { pos: [12345.5, 80.25, -6789.75], rot, off, size }
      const m = matrixOf(new Float64Array(16), pose, [12288, 64, -6848])
      for (const { pack, record } of pairs) {
        const a = transformPoint(m, pack), b = recordHub(pose, record)
        worst = Math.max(worst, Math.hypot(a[0] + 12288 - b[0], a[1] + 64 - b[1], a[2] - 6848 - b[2]))
      }
    }
  }
  return worst
}

// ── A synthetic manifest: the pack's wheels (sf/husk-read.ts) and the bake's (sf/wheel-manifest.ts) ──
const wheel = (x, hubY, r) => ({ arch_centre_mm: [x, hubY + 20], default_centre_y_mm: hubY, radius_mm: { default: r }, width_mm: { default: 230 }, default_outer_face_outboard_mm: 890, arch_radius_mm: r + 40, lip_plane_outboard_mm: 920 })
const manifest = { car_length_mm: 4600, wheels: { wheels: {
  front_left: wheel(1365, 392, 372), front_right: wheel(1365, 392, 372), rear_left: wheel(-1265, 380, 379), rear_right: wheel(-1265, 380, 379),
} } }
{
  const m = readWheelManifest(manifest)
  // The bake (sf/bake-mesh.mjs): 184 fine cells long, 4 to a body cell, posed after `pad` cells of air in a 47-cell box.
  const long = 184, per = 4, size = [47, 18, 24], pad = (size[0] * per - long) / 2, depth = size[2] * per
  const cells = manifestWheelCells(m, { long, pad, lift: manifestFloorMm(m) / (m.lengthMm / long), depth })
  const groundMm = Math.min(...Object.values(manifest.wheels.wheels).map((w) => w.default_centre_y_mm - w.radius_mm.default))
  const packWheels = huskWheels(manifest, { sx: 1, groundMm })
  // The bake's wheels: rear left, rear right, front left, front right (z ascending per axle); the pack's by name.
  const bakeOf = { rear_left: cells.wheels[0], rear_right: cells.wheels[1], front_left: cells.wheels[2], front_right: cells.wheels[3] }
  const pairs = packWheels.map((w) => { const b = bakeOf[w.name]; return { pack: w.centre, record: [b.x / per, b.y / per, b.z / per] } })
  const gap = worstGap(pairs, size)
  assert.ok(gap < TOLERANCE, `synthetic: wheels ${gap.toFixed(3)} cells off`)
  // Wrong conversions fail: the front turned to the back, the box's half length dropped, the turn read the other way.
  const flipX = (out, pose, origin) => { huskModelMatrix(out, pose, origin); for (const i of [0, 1, 2]) out[i] = -out[i]; return out }
  const noHalf = (out, pose, origin) => huskModelMatrix(out, { ...pose, size: [0, pose.size[1], pose.size[2]] }, origin)
  const inverse = (out, pose, origin) => huskModelMatrix(out, { ...pose, rot: [-pose.rot[0], -pose.rot[1], -pose.rot[2], pose.rot[3]] }, origin)
  const wrongScale = (out, pose, origin) => { huskModelMatrix(out, pose, origin); for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) out[i] *= 4; return out }
  for (const [name, f] of [['front flipped', flipX], ['half length dropped', noHalf], ['turn inverted', inverse], ['fine cells read as body cells', wrongScale]]) {
    assert.ok(worstGap(pairs, size, f) > 1, `${name} must put the wheels more than a cell off`)
  }
  // The wheels are symmetric, so a mirror would pass them: the pack's right (+z) must be the record's +z side too.
  const pose = { pos: [100, 10, 200], rot: POSES[4][1], off: [size[0] / 2, 0, size[2] / 2], size }
  const mtx = huskModelMatrix(new Float64Array(16), pose)
  const right = transformPoint(mtx, [0, 0, 40]), body = recordHub(pose, [size[0] / 2, 0, size[2] / 2 + 40 * HUSK_UNIT])
  assert.ok(Math.hypot(right[0] - body[0], right[1] - body[1], right[2] - body[2]) < 1e-9, 'pack +z is the record\'s +z')
  ok(`synthetic manifest: pack wheels on the record's within ${gap.toFixed(3)} cells (limit ${TOLERANCE}) at ${POSES.length} poses, asleep and awake; a flipped front, dropped half length, inverted turn or wrong unit is caught`)
}

// ── The world's light on the mesh (#948): the sun's maps per pixel and the local lights, as the pieces take them ──
// Before, the mesh had no binding for either: at night its paint stayed flat grey under street lamps that lit the road
// and its own wheels, and by day a whole car was dimmed at once from five rays at its roof. What a GPU frame shows
// (the colours) is not checked here; this holds the wiring a frame depends on.
{
  const read = (p) => readSource(join(here, p), 'utf8')
  const view = read('page/husk-view.ts'), pass = read('page/husk-street.ts'), overlays = read('../games/voxels-world/places/sf/main/frame-overlays.ts'), boot = read('../games/voxels-world/places/sf/main/stage-boot.ts')
  const shader = LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL
  // The shader's group 1 and the layout's entries agree, binding for binding; materialTex lives per-part in group 0.
  const bound = [...shader.matchAll(/@group\(1\) @binding\((\d)\) var(<uniform>)? (\w+): ([^;]+);/g)].map((m) => [Number(m[1]), m[3], m[4]])
  assert.deepEqual(bound, [
    [0, 'g', 'Globals'], [1, 'sunMap', 'texture_2d_array<f32>'], [2, 'localLights', 'LocalLights'],
    [3, 'envProbeTex', 'texture_cube<f32>'], [4, 'envProbeSampler', 'sampler'], [5, 'skySh', 'array<vec4f, 9>'],
    [6, 'huskEnv', 'HuskEnv'], [7, 'sceneColorTex', 'texture_2d<f32>'], [8, 'sceneColorSampler', 'sampler'],
  ], 'group 1 binds globals, sun maps, local lights, envProbe cubemap, sky SH, huskEnv, and scene-color snapshot')
  assert.match(shader, /@group\(0\) @binding\(8\) var materialTex: texture_2d<f32>;/, 'materialTex is bound per draw in group 0 next to mask')
  assert.match(view, /bindGroupLayouts: \[bindLayout, worldLayout\]/, 'the mesh pipelines carry group 1')
  assert.match(view, /label: 'husk-world-bgl',\n\s+entries: \[\n\s+\{ binding: 0, [^\n]*buffer: \{ type: 'uniform' \} \},\n\s+\{ binding: 1, [^\n]*sampleType: 'unfilterable-float', viewDimension: '2d-array' \} \},\n\s+\{ binding: 2, [^\n]*buffer: \{ type: 'uniform' \} \},\n\s+\{ binding: 3, [^\n]*sampleType: 'float', viewDimension: 'cube' \} \},\n\s+\{ binding: 4, [^\n]*sampler: \{ type: 'filtering' \} \},\n\s+\{ binding: 5, [^\n]*buffer: \{ type: 'uniform' \} \},\n\s+\{ binding: 6, [^\n]*buffer: \{ type: 'uniform' \} \},\n\s+\{ binding: 7, [^\n]*sampleType: 'float', viewDimension: '2d' \} \},\n\s+\{ binding: 8, [^\n]*sampler: \{ type: 'filtering' \} \},/, 'the layout matches what the shader declares')
  assert.match(view, /code: LIT_INSTANCED_SHADER_WGSL \+ HUSK_WORLD_WGSL \+ GLASS_WGSL/, 'the mesh module is built with the world hooks')
  // The engine's own rules, not a copy: sunlit (march.ts) and evalLocalLights (lights.ts), each defined once.
  assert.equal([...shader.matchAll(/\bfn sunlit\(/g)].length, 1)
  assert.equal([...shader.matchAll(/\bfn evalLocalLights\(/g)].length, 1)
  // The frame (#948, second round): sunlit and evalLocalLights take the point from the march's anchor
  // (Math.floor(eye / 64) * 64), the frame the sun maps, \`g.eye\` and the light buffer's positions and grid are in. The
  // mesh's \`in.world\` is measured from the same anchor, so the hooks pass it as it is. The first round added the
  // anchor back (an absolute point, ~66,000 cells off): \`sunlit\` found no map and said -1 (read as lit, so the body
  // never took the sun's shadow and at dawn missed the sun) and no lamp's grid cell held it (the body never took a
  // lamp: a test lamp beside the car added 0.000 to its door while lighting its wheels).
  assert.match(HUSK_WORLD_WGSL, /fn litSunSeen\([^)]*\) -> f32 \{\n\s+let sunny = sunlit\(p, n, 0u\);/, 'the sun hook reads the sun maps at the anchor-relative point')
  assert.match(HUSK_WORLD_WGSL, /return evalLocalLights\(p, n, rd, albedo, rough, coat, 0\.0\);/, 'the local-light hook reads the local lights at the anchor-relative point')
  assert.doesNotMatch(HUSK_WORLD_WGSL + LIT_WGSL, /u\.origin|origin: vec4f/, 'no absolute origin reaches the world hooks')
  const anchorOf = /\[?\s*Math\.floor\(v\.eye\[(\d)\] \/ 64\) \* 64/g
  for (const [name, src] of [['husk-street', pass]]) {
    assert.deepEqual([...src.matchAll(anchorOf)].map((m) => m[1]).slice(0, 3), ['0', '1', '2'], `${name} measures from the march's anchor`)
  }
  const march = read('page/march.ts'), lightsMain = read('../games/voxels-world/places/sf/main/local-lights.ts')
  assert.match(march, /const anchor = view\.eye\.map\(\(v\) => Math\.floor\(v \/ SIDE\) \* SIDE\)/, 'the march anchors at SIDE')
  assert.match(read('page/world.ts'), /export const SIDE = 64\n/, 'SIDE is the 64 cells the mesh passes anchor at')
  assert.match(lightsMain, /const ancX = Math\.floor\(v\.eye\[0\] \/ SIDE\) \* SIDE/, 'the light buffer is anchored as the march is')
  // The paint and the glass both use the hooks: the sun's direct light through the shadow, the local lights added.
  assert.match(LIT_WGSL, /let sunSeen = litSunSeen\(in\.world,[^\n]*\n[\s\S]*let sunIrrad = solar \* studio \* sunSeen;/, 'paint: the direct sun is shadowed per pixel')
  assert.match(LIT_WGSL, /let localLit = litLocal\([^\n]*\n\s+return diffuse \+ coatTerm \+ env \+ localLit \+ retroLit \+ litLampGlow\(mask, in\.lamps, baseCol0\) \* exposure;/, 'paint: local lights, lens transmission and retro-reflection are added')
  assert.match(GLASS_WGSL, /let nl = max\(dot\(n, l\), 0\.0\) \* litSunSeen\(in\.world, n\);/, 'glass: the sun is shadowed per pixel')
  assert.match(GLASS_WGSL, /litLocal\(in\.world, n, -v, tint\.rgb/, 'glass: local lights reach it')
  // The source view (no world) has the hooks as stubs; every LitU writer sizes its uniform by LIT_WORDS.
  assert.match(LIT_NO_WORLD_WGSL, /fn litSunSeen\([^)]*\) -> f32 \{ return 1\.0; \}/)
  assert.equal(LIT_WORDS, 92)
  assert.match(LIT_WGSL, /material: vec4f,\n\}/, 'LitU ends with the material, words 88..91')
  for (const [name, src] of [['husk-view', view], ['husk-street', pass]]) {
    assert.doesNotMatch(src, /new Float32Array\(9\d\)|size: 9\d \* 4|words\[9[2-5]\]/, `${name} sizes its uniform by LIT_WORDS and writes inside it`)
  }
  // The street pass hands the march's own buffers to the sculpted runtime; no whole-car dimming is left.
  assert.doesNotMatch(pass, /words\[75\]|huskSunlit|litAim/, 'no whole-car sun dimming')
  assert.match(overlays, /huskWorldScratch\.globals = march\.globals\n\s+huskWorldScratch\.sunMap = march\.sun\.all\n\s+huskWorldScratch\.localLights = march\.localLights\.buffer[\s\S]*h\.world = huskWorldScratch/)
  assert.match(boot, /createSculptedView\(device, \(\) => \(\{ globals: march\.globals, sunMap: march\.sun\.all, localLights: march\.localLights\.buffer \}\)/)
  ok('the world\'s light on the mesh: group 1 binds the sun maps and local lights, paint and glass read them through the engine\'s own sunlit and evalLocalLights, no whole-car dim')
}

// ── The wheels take the world's sun shadow, and the mesh the world's ambient (#948, third round) ──
// Before, wheels.ts lit its tyres and rims by the sun everywhere: in a building's shadow the body darkened and its wheels
// stayed sunlit. And the mesh's ambient was the overlay's flat fill alone: at night its door read a fifth of the voxel
// car's, which also takes the night's fill, the street's bounce and the room light (march.ts \`ambientLight\`).
{
  const read = (p) => readSource(join(here, p), 'utf8')
  const { WHEELS_WGSL } = await import('../page/wheels.ts')
  const src = read('page/wheels.ts')
  assert.match(WHEELS_WGSL, /@group\(1\) @binding\(0\) var<uniform> g: Globals;\n@group\(1\) @binding\(1\) var sunMap: texture_2d_array<f32>;/, 'wheels: group 1 binds the march globals and sun maps')
  assert.equal([...WHEELS_WGSL.matchAll(/\bfn sunlit\(/g)].length, 1, 'wheels: the engine\'s own sunlit, once')
  assert.match(WHEELS_WGSL, /let anchorP = in\.seen \+ u\.eye;[\s\S]*let sunny = sunlit\(anchorP, n, 0u\);[\s\S]*sunSeen = sunny;[\s\S]*let sunIrrad = [^\n]*\* sunSeen;/, 'wheels: the sun on the wheel is shadowed per pixel, in the anchor frame')
  assert.match(src, /bindGroupLayouts: \[bindLayout, worldLayout\]/, 'wheels: the pipelines carry group 1')
  assert.match(src, /pass\.setBindGroup\(1, worldGroup\(\)\)/, 'wheels: group 1 is bound when drawn')
  for (const f of ['../games/voxels-world/places/sf/main/pipelines.ts', '../games/voxels-world/places/sf/main/tier2.ts']) assert.match(read(f), /world: \(\) => \(\{ globals: march\.globals, sunMap: march\.sun\.all \}\)/, `${f} hands the wheels the march's sun maps`)
  assert.match(HUSK_WORLD_WGSL, /fn litAmbient\([^)]*\) -> vec3f \{\n\s+return ambientLight\(/, 'mesh: the ambient hook is the engine\'s own ambientLight')
  assert.match(LIT_WGSL, /let amb = litAmbient\(n, v, nl \* sunSeen, l, u\.ambient\.rgb\)/, 'paint: the ambient comes through the hook')
  assert.match(GLASS_WGSL, /let amb = litAmbient\(n, v, nl, l, u\.ambient\.rgb\)/, 'glass: the ambient comes through the hook')
  assert.match(LIT_NO_WORLD_WGSL, /fn litAmbient\([^)]*\) -> vec3f \{ return fallback; \}/, 'source view: the flat ambient as before')
  ok('the wheels read the sun maps through the engine\'s own sunlit; the mesh car\'s ambient is march.ts ambientLight')
}

// ── Levels of detail (#961): every car of the model gets a level, none is dropped ──
// Main kept the four nearest cars of the model as the mesh and left the rest voxels (62 of 66 on the street). Now the street
// pass plans a level for every car by its height on screen. No GPU: planHuskLevels is the pass's own planner.
{
  // The pass has no cap of its own and plans through the same function; the frame hands it the view and viewport.
  const pass = readFileSync(join(here, 'page/husk-street.ts'), 'utf8'), loop = readFileSync(join(here, '../games/voxels-world/places/sf/main/frame-loop.ts'), 'utf8')
  const printer = ts.createPrinter({ removeComments: true })
  const stripComments = source => printer.printFile(ts.createSourceFile('husk-street.ts', source, ts.ScriptTarget.Latest))
  const modelCap = /HUSK_MAX\b|huskMaxParam|\bcap\b/
  const literals = 'const paths = ["https://example.test", "/*", `//`];'
  const clean = stripComments(`/** Evict models over cap. */\n${literals} // cap`)
  assert.doesNotMatch(clean, modelCap)
  for (const literal of ['https://example.test', '/*', '`//`']) assert.ok(clean.includes(literal), clean)
  for (const code of ['const cap = 4', 'HUSK_MAX', 'huskMaxParam']) {
    assert.match(stripComments(`${literals} ${code}`), modelCap)
  }
  assert.doesNotMatch(stripComments(pass), modelCap, 'no cap on the cars of the model')
  assert.match(pass, /planHuskLevelsMulti\(activePlanGroups, cam, width, height, maxL0\)/, 'collectAll plans every model together under one global L0 cap')
  assert.match(pass, /for \(let h = 0; h < p\.car\.hide\.length; h\+\+\) \{ const piece = p\.car\.hide\[h\]; piece\.meshDrawn = true/, 'every planned intact car hides its voxel look')
  assert.match(loop, /husk\.collectAll\(collectHuskCars, v, to\.size\[0\], to\.size\[1\]\)/, 'the frame hands collectAll the view and the target size')
  assert.match(pass, /byLevel: \[\.\.\.byLevel\]/, 'stats reports the cars per level')
  // Instancing and the sliced upload (#961, part 2 + multi-model).
  const view = readFileSync(join(here, 'page/husk-view.ts'), 'utf8')
  assert.doesNotMatch(pass, /for \(let i = 0; i < count; i\+\+\)|slotAt/, 'no draw per car')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@group\(0\) @binding\(7\) var<storage, read> cars: array<CarRec>;/, 'the mesh shader reads each car from a storage buffer')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@vertex fn vs_nm\(\n\s+@builtin\(instance_index\) inst: u32,/, 'vs_nm takes its car by instance_index')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@location\(9\) @interpolate\(flat\) lamps: vec4f/, 'the car\'s lamps, and the red and blue of its strobes (#1972), reach the fragment stage flat')
  assert.doesNotMatch(LIT_WGSL, /var<storage/, 'the source view still draws one car from its uniform')

  assert.equal(typeof huskCar.planHuskLevels, 'function', 'the street plans a level for every car of the model')
  const { HUSK_LEVEL_COUNT, HUSK_MAX_L0, huskLevelFor, huskScreenPx, planHuskLevels } = huskCar
  const cam = { eye: [0, 0, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: Math.tan((50 * Math.PI) / 360) }
  const W = 1920, H = 1080, LENGTH = 44   // a 4.4 m car, in cells
  const pose = (key, dist, deg) => ({ key, pos: [Math.cos(deg * Math.PI / 180) * dist, 0, Math.sin(deg * Math.PI / 180) * dist], rot: [0, 0, 0, 1], off: [0, 0, 0], size: [44, 14, 20], hide: [] })
  // 66 cars, 5 m to 400 m (50 to 4000 cells) spread geometrically, most ahead, every fifth behind the camera.
  const cars = Array.from({ length: 66 }, (_, i) => pose(i, 50 * 80 ** (i / 65), i % 5 === 4 ? 170 : ((i * 37) % 70) - 35))
  const out = [], last = new Map()
  planHuskLevels(cars, cam, W, H, LENGTH, last, out)
  assert.equal(out.length, 66, 'every car is planned, none dropped')
  assert.ok(out.every((p) => Number.isInteger(p.level) && p.level >= 0 && p.level < HUSK_LEVEL_COUNT), 'every car has a level 0..4')
  const inView = out.filter((p) => p.visible)
  assert.ok(inView.length >= 40 && inView.length < 66, `most cars are in the frustum, those behind are not (${inView.length})`)
  assert.ok(out.filter((p) => p.level === 0).length <= HUSK_MAX_L0, 'at most two cars at level 0')
  assert.deepEqual([...new Set(out.map((p) => p.level))].sort(), [0, 1, 2, 3, 4], 'every level is used between 5 and 400 m')
  assert.equal(out.find((p) => p.car.key === 65).level, 4, 'a car at 400 m is the smallest level, not no mesh')
  // Level follows height on screen: farther never has more detail than nearer (ahead, same heading rule aside).
  const byDist = [...inView].sort((a, b) => a.d2 - b.d2)
  for (let i = 1; i < byDist.length; i++) assert.ok(byDist[i].level >= byDist[i - 1].level, `level never rises with distance (${byDist[i - 1].level} then ${byDist[i].level})`)
  // The frame's triangles at each level's budget (the pack's own counts when VW_HUSK_PACK names one): 1.0M desktop.
  const real = process.env.VW_HUSK_PACK ? decodeHuskPack(readFileSync(process.env.VW_HUSK_PACK)) : null
  const tris = LEVEL_BUDGETS.map((b, i) => real ? real.levels[i].triangles : b.body + b.cabin + b.glass)
  const frame = inView.reduce((a, p) => a + tris[p.level], 0)
  assert.ok(frame <= 1_000_000, `all cars in view draw ${frame} triangles, over 1.0M`)
  if (real) for (const [i, b] of LEVEL_BUDGETS.entries()) assert.ok(real.levels[i].triangles <= (b.body + b.cabin + b.glass) * 1.05, `real pack L${i} within its budget`)
  // Main's rule fails this: the nearest four only.
  const meshed = out.length
  assert.equal(meshed, cars.length, `${meshed} of ${cars.length} cars get a mesh level`)

  // Hysteresis: a car pacing across a threshold by 4 % each frame changes level at most once; without it, every frame.
  const flip = (thresholdPx) => {
    const d0 = LENGTH * H / (2 * cam.tanHalf) / thresholdPx
    const mem = new Map(), o = []
    let changes = 0, prev = -1
    for (let f = 0; f < 120; f++) {
      planHuskLevels([pose(1, d0 * (f % 2 ? 1.04 : 0.96), 0)], cam, W, H, LENGTH, mem, o, 8)
      if (prev >= 0 && o[0].level !== prev) changes++
      prev = o[0].level
    }
    return changes
  }
  for (const px of [150, 50, 15]) assert.ok(flip(px) <= 1, `a car at ${px} px does not flicker (${flip(px)} changes)`)
  assert.equal(huskLevelFor(150 * 1.04), 1, 'just over the threshold, no history: level 1')
  assert.equal(huskLevelFor(150 * 1.04, 2), 2, 'just over it, drawn at level 2 before: stays')
  assert.equal(huskLevelFor(150 * 1.2, 2), 1, 'well over it: level 1')
  // The cap: five cars within 10 m are two at level 0 and the same two next frame.
  const close = Array.from({ length: 5 }, (_, i) => pose(i, 60 + i * 4, i * 3))
  const mem = new Map(), o1 = [], o2 = []
  planHuskLevels(close, cam, W, H, LENGTH, mem, o1)
  const l0 = o1.filter((p) => p.level === 0).map((p) => p.car.key)
  planHuskLevels(close, cam, W, H, LENGTH, mem, o2)
  assert.equal(l0.length, 2, 'two cars at level 0 of five near ones')
  assert.deepEqual(o2.filter((p) => p.level === 0).map((p) => p.car.key), l0, 'the same two next frame')
  assert.ok(o2.filter((p) => p.level !== 0).every((p) => p.level === 1), 'the rest take level 1')
  assert.ok(huskScreenPx(LENGTH, 100, H, cam.tanHalf) > 450 && huskScreenPx(LENGTH, 100, H, cam.tanHalf) < 560, 'a 4.4 m car at 10 m is about 500 px tall at 1080p with a 50 degree view')

  ok(`levels: 66 cars at 5 to 400 m all planned (${out.map((p) => p.level).reduce((a, l) => (a[l]++, a), [0, 0, 0, 0, 0]).join('/')} by level, ${inView.length} in view, ${frame} triangles), at most 2 at L0, no flicker at a threshold`)

  // Multi-model global L0 budget + phone maxL0 = 0 (#961).
  const roveCars = [pose(101, 55, 0), pose(102, 70, 5), pose(103, 300, -10)]
  const patrolCars = [pose(201, 60, -3), pose(202, 80, 8), pose(203, 500, 12)]
  const furiaCars = [pose(301, 65, 2), pose(302, 90, -6), pose(303, 1200, 0)]
  const groups = [
    { cars: roveCars, lengthCells: 44, last: new Map(), out: [] },
    { cars: patrolCars, lengthCells: 46, last: new Map(), out: [] },
    { cars: furiaCars, lengthCells: 45, last: new Map(), out: [] },
  ]
  planHuskLevelsMulti(groups, cam, W, H, HUSK_MAX_L0)
  const allPlanned = groups.flatMap((g) => g.out)
  assert.equal(allPlanned.length, 9, 'all 9 cars across 3 models are planned')
  const l0Keys = allPlanned.filter((p) => p.level === 0).map((p) => p.car.key).sort((a, b) => a - b)
  assert.deepEqual(l0Keys, [101, 201], 'global L0 cap picks the 2 nearest visible cars across all models combined')
  planHuskLevelsMulti(groups, cam, W, H, 0)
  assert.equal(groups.flatMap((g) => g.out).filter((p) => p.level === 0).length, 0, 'phone maxL0 = 0 assigns 0 cars to L0')
  assert.ok(groups[0].out[0].level === 1 && groups[1].out[0].level === 1, 'closest cars on phone clamp to L1')
  planHuskLevelsMulti(groups, cam, 320, 480, 0)
  assert.ok(groups.flatMap(g => g.out).filter(p => p.visible && p.d2 <= 300 ** 2).every(p => p.level === 1),
    'a small phone render target keeps every nearby pack at its best available phone level')
  ok('multi-model LOD: 3 models share one global L0 cap (2 desktop, 0 phone)')
}

// ── Unified HSK1 mesh damage & Early-Z split (#1141): zero huskCarDamaged voxel pop-back ──
{
  assert.equal('huskCarDamaged' in huskCar, false, 'legacy huskCarDamaged voxel fallback is removed (#1141)')
  const intactDeform = { impactCount: 0, impacts: new Float32Array(64), health: 1, hoodDamage: 0, scuff: 0, cornerDamage: new Float32Array(4), glassCrack: new Float64Array(4), cabin: new Float64Array(6), fineSize: new Float64Array(3), per: 4, front: 0, revision: 0 }
  const intactPiece = { deform: intactDeform, charred: 0, cracks: [null, null, null, null] }
  assert.equal(huskCarHasDamage({ hide: [intactPiece] }), false, 'intact car has no damage')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, impactCount: 1 } }] }), true, 'dented car tracked as damaged while staying on mesh')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, health: 0.7 } }] }), true, 'health-damaged car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, hoodDamage: 0.2 } }] }), true, 'hood-damaged car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, scuff: 0.15 } }] }), true, 'scuffed car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, cornerDamage: Float32Array.from([0, 0.3, 0, 0]) } }] }), true, 'corner-damaged car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ deform: { ...intactDeform, glassCrack: Float64Array.from([0, 0, 0.4, 0]) } }] }), true, 'glass-cracked car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ charred: 0.25 }] }), true, 'charred car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ cracks: [null, [1, 2, 3], null, null] }] }), true, 'cracked-glass car tracked')
  assert.equal(huskCarHasDamage({ hide: [intactPiece], partMask: 0xfffffffb }), true, 'panel-detached car tracked')
  assert.equal(huskCarHasDamage({ hide: [intactPiece], shatteredGlass: 1 }), true, 'window-shattered car tracked')
  assert.equal(huskCarHasDamage({ hide: [intactPiece], planes: [[1, 0, 0, -20]] }), true, 'cleaved car tracked')
  assert.equal(huskCarHasDamage({ hide: [{ deform: intactDeform, charred: 0, cracks: [null, null, null, null] }] }), false, 'repaired car reports zero damage')

  // Early-Z split: only cleaved/carved cars require the carved pipeline; crumpled/charred/detached stay Early-Z solid.
  assert.equal(huskCarNeedsCarved({}), false, 'intact/crumpled car stays on Early-Z solid pipeline')
  assert.equal(huskCarNeedsCarved({ planes: [] }), false, 'empty planes stays Early-Z solid')
  assert.equal(huskCarNeedsCarved({ planes: [[1, 0, 0, -40]] }), true, 'cleaved car routes to carved pipeline')
  assert.equal(huskCarNeedsCarved({ carved: true }), true, 'carved car routes to carved pipeline')
  assert.equal(huskCarNeedsCarved({ coarseLive: { kinds: new Uint8Array(8), size: [2, 2, 2], origin: [0, 0, 0], revision: 1 } }), true, 'coarseLive crop routes to carved pipeline')

  // HSK1 v3 range visibility merging: skips detached panels & shattered panes without fragment discard.
  const ranges = [
    { part: 0, pane: -1, zone: -1, firstIndex: 0, indexCount: 12 },   // body
    { part: 1, pane: -1, zone: -1, firstIndex: 12, indexCount: 6 },   // hood (part 1)
    { part: 8, pane: 0, zone: 0, firstIndex: 18, indexCount: 6 },     // windshield (zone 0)
    { part: 8, pane: 1, zone: 1, firstIndex: 24, indexCount: 6 },     // rear window (zone 1)
  ]
  assert.deepEqual(huskVisibleRanges(ranges, 0xffffffff, 0), [{ firstIndex: 0, indexCount: 30 }], 'intact car merges all contiguous ranges into 1 span')
  assert.deepEqual(huskVisibleRanges(ranges, (0xffffffff & ~(1 << 1)) >>> 0, 1 << 0), [
    { firstIndex: 0, indexCount: 12 },
    { firstIndex: 24, indexCount: 6 },
  ], 'detached hood (part 1) + shattered windshield (zone 0) skip cleanly with zero discard')

  // Verify Early-Z solid entry points in WGSL contain ZERO discard statements and ZERO occTex fetches.
  const solidLitMatch = LIT_INSTANCED_SHADER_WGSL.match(/@fragment fn fs_lit_solid[\s\S]*?\n\}/)
  const solidVelMatch = LIT_INSTANCED_SHADER_WGSL.match(/@fragment fn fs_lit_vel_solid[\s\S]*?\n\}/)
  const solidGlassMatch = GLASS_WGSL.match(/@fragment fn fs_glass_solid[\s\S]*?\n\}/)
  assert.ok(solidLitMatch && !/\bdiscard\b/.test(solidLitMatch[0]), 'fs_lit_solid contains zero discard (Early-Z preserved)')
  assert.ok(solidVelMatch && !/\bdiscard\b/.test(solidVelMatch[0]), 'fs_lit_vel_solid contains zero discard (Early-Z preserved)')
  assert.ok(solidGlassMatch && !/\bdiscard\b/.test(solidGlassMatch[0]), 'fs_glass_solid contains zero discard (Early-Z preserved)')
  ok('unified HSK1 mesh damage (#1141): zero huskCarDamaged voxel pop-back, Early-Z zero-discard solid entry points, v3 range skipping')
}

// ── The real pair, when named ──
if (process.env.VW_HUSK_RECORD && process.env.VW_HUSK_PACK) {
  const record = JSON.parse(readFileSync(process.env.VW_HUSK_RECORD, 'utf8'))
  const pack = decodeHuskPack(readFileSync(process.env.VW_HUSK_PACK))
  assert.ok(Array.isArray(record.wheelProfile) && record.wheelProfile.length === 4, 'the record has the manifest\'s wheel profile')
  // wheels.ts: x from the foot, y the profile's rest hub, z its lateral centre; the pack's nearest wheel to each.
  const hubs = record.motor.feet.map((f, i) => [f.at[0], record.wheelProfile[i].restHubY, record.wheelProfile[i].centerLat])
  const pairs = hubs.map((h) => {
    const want = [(h[0] - record.size[0] / 2) / HUSK_UNIT, h[1] / HUSK_UNIT, (h[2] - record.size[2] / 2) / HUSK_UNIT]
    const near = pack.header.wheels.reduce((a, w) => Math.hypot(...w.centre.map((c, k) => c - want[k])) < Math.hypot(...a.centre.map((c, k) => c - want[k])) ? w : a)
    return { pack: near.centre, record: h }
  })
  assert.equal(new Set(pairs.map((p) => p.pack)).size, 4, 'each record wheel has its own pack wheel')
  const gap = worstGap(pairs, record.size)
  assert.ok(gap < TOLERANCE, `real pair: wheels ${gap.toFixed(3)} cells off`)
  ok(`real pair ${record.name ?? ''}: pack wheels on the record's within ${gap.toFixed(3)} cells at ${POSES.length} poses`)
} else console.log('  skip real pair (set VW_HUSK_RECORD and VW_HUSK_PACK)')

// ── Multi-model switches, phone variant selection, and off by default ──
{
  assert.equal(huskCarParam(new URLSearchParams('')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=0')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=../x')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=huskrove')), 'huskrove')
  assert.deepEqual(huskCarsParam(new URLSearchParams('')), [])
  assert.deepEqual(huskCarsParam(new URLSearchParams('huskCar=rove')), ['rove'])
  assert.deepEqual(huskCarsParam(new URLSearchParams('huskCars=rove,patrol,furia')), ['rove', 'patrol', 'furia'])
  assert.deepEqual(huskCarsParam(new URLSearchParams('huskCars=rove, patrol, rove, ../bad&huskCar=furia')), ['rove', 'patrol', 'furia'])
  assert.deepEqual(huskCarsParam(new URLSearchParams('huskCars=0&huskCar=rove')), [])
  assert.deepEqual(HUSK_STREET_MODELS, [], 'default rollout table is empty until look fixes land')
  assert.deepEqual(huskStreetModels(new URLSearchParams('')), [], 'off by default when query and defaults are empty')
  const sampleDefaults = [{ id: 'rove' }, { id: 'patrol', pack: 'patrol_v2' }, { id: 'furia', enabled: false }]
  assert.deepEqual(huskStreetModels(new URLSearchParams(''), sampleDefaults), [{ id: 'rove', pack: 'rove', enabled: true }, { id: 'patrol', pack: 'patrol_v2', enabled: true }], 'config table supplies enabled models when no query override is given')
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=0'), sampleDefaults), [], 'huskCars=0 disables even when config table is populated')
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=patrol,furia'), sampleDefaults), [{ id: 'patrol', pack: 'patrol_v2', enabled: true }, { id: 'furia', pack: 'furia', enabled: true }], 'query list inherits custom pack stem from defaults')
  // Sculpted packages shipped beside the build stream by themselves; the retired HSK1 `realm.husk` list is gone (#2239).
  assert.deepEqual(huskStreetModels(new URLSearchParams(''), [], [{ id: 'valor_duelist', format: 'vlod1' }]).map((m) => m.id), ['valor_duelist'], 'shipped sculpted cars auto-enable')
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=0'), [], [{ id: 'valor_duelist', format: 'vlod1' }]), [], 'huskCars=0 disables shipped sculpted cars')

  assert.equal(huskVariantFor(new URLSearchParams(''), false, 'desktop'), 'desktop')
  assert.equal(huskVariantFor(new URLSearchParams(''), true, 'desktop'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams(''), false, 'phone'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams('huskVariant=phone'), false, 'desktop'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams('huskVariant=desktop'), true, 'phone'), 'desktop')
  assert.equal('huskPackUrls' in huskCar, false, 'the HSK1 pack URL helper is retired (#2239)')

  const read = (p) => readSource(join(here, p), 'utf8')
  const boot = read('../games/voxels-world/places/sf/main/tier2.ts') + '\n' + read('../games/voxels-world/places/sf/main/tier2-husk-residency.ts'), loop = read('../games/voxels-world/places/sf/main/frame-loop.ts'), overlays = read('../games/voxels-world/places/sf/main/frame-overlays.ts'), pass = read('page/husk-street.ts'), streetSrc = read('../kits/open-world/street/models-render.ts') + '\n' + read('../kits/open-world/street/traffic-system.ts') + '\n' + read('../kits/open-world/street/traffic-wake.ts'), piecesSrc = read('page/pieces.ts'), sceneSrc = read('../games/voxels-world/places/sf/main/frame-scene.ts')
  assert.match(piecesSrc, /if \(!piece\.cell \|\| !piece\.count \|\| piece\.ghost \|\| \(piece\.meshDrawn && !piece\.cellsCast\) \|\| piece\.sbvDrawn \|\| piece\.hero\) continue/, 'pieces.castShadows skips mesh-drawn HSK1 and HMS1 hero cars (zero voxel shadow fallback, #1141)')
  assert.doesNotMatch(sceneSrc, /heroRef|heroShadowCasters/, 'frame-scene has no HMS1 shadow casters left (#2239)')
  assert.match(sceneSrc, /huskActive\?\.castShadows\?\.\(dynShadows\)/, 'frame-scene wires HSK1 LOD2/L3 mesh shadow casters')
  for (const [name, src] of [['tier2', boot], ['frame-loop', loop], ['frame-overlays', overlays]]) {
    const statics = src.split('\n').filter((l) => /from '[^']*\/husk-street\.ts'/.test(l))
    assert.ok(statics.every((l) => l.startsWith('import type ')), `${name} imports the street pass by type only`)
  }
  assert.equal([...boot.matchAll(/import\('[^']*\/husk-street\.ts'\)/g)].length, 1, 'tier2 imports the street pass in one place, lazily')
  assert.doesNotMatch(boot, /preloadFleetLod2|huskPackUrls/, 'tier2 neither preloads the retired backup fleet nor resolves HSK1 pack URLs (#2239)')
  assert.match(boot, /if \(!huskModels\.length\) return/, 'full HSK1 packs stream only when ?huskCar=, ?huskCars=, HUSK_STREET_MODELS or LOCAL.husk asks')
  assert.match(loop, /const husk = huskStreet\(\)\n\s+if \(to && husk\) \{\n\s+if \(off\.has\('husk'\)\) \{\n\s+husk\.clear\?\.\(\)\n\s+\} else \{\n\s+streetLifeForHusk = streetLife \?\? null\n\s+aliveForHusk = ph\?\.alive \?\? null\n\s+try \{ husk\.collectAll\(collectHuskCars, v, to\.size\[0\], to\.size\[1\]\) \} finally \{ streetLifeForHusk = null; aliveForHusk = null \}/, 'nothing is collected without the pass or with off.husk, and streetLifeForHusk / aliveForHusk are cleared immediately')
  assert.match(streetSrc, /husk\?\.lampAtFor\(c\.model\.id\) \?\? null/, 'street.ts resolves per-model lamp offsets for every loaded husk model')
  assert.match(streetSrc, /if \(husk && husk\.names\.includes\(m\.id\)\) \{[\s\S]*?const fullReady = husk\.hasFullPackReady \? husk\.hasFullPackReady\(m\.id\) : true[\s\S]*?meshWheelList\.push\(/, 'street.ts meshCars skips HMS1 double-draw when HSK1 owns a model and keeps 3D wheels active during HSK1 streaming')
  assert.doesNotMatch(streetSrc + overlays, /vehicleHero\(|m\.heroMesh|heroPiecesScratch/, 'no HMS1 hero mount on wake and no HMS1 hero draw in the overlays (#2239)')
  assert.match(overlays, /if \(husk && !podiumActive && !off\.has\('husk'\)\) \{/, 'nothing is prepared without the pass')
  assert.match(overlays, /if \(drawHusk && husk\) husk\.record\(pass\)/)
  // Both draws follow nested pass setup. Check the direct guard of each real call, ignoring comments.
  const overlayFile = ts.createSourceFile('frame-overlays.ts', overlays, ts.ScriptTarget.Latest, true)
  const printer = ts.createPrinter({ removeComments: true })
  const print = node => printer.printNode(ts.EmitHint.Unspecified, node, overlayFile)
  const glassGuards = {}, glassDraws = []
  function inspectGlass(node) {
    if (ts.isVariableDeclaration(node) && ['sculptedGlass', 'deferCockpit', 'earlyGlass'].includes(node.name.getText())) {
      glassGuards[node.name.getText()] = print(node.initializer)
    }
    if (ts.isCallExpression(node) && print(node.expression) === 'husk.recordGlass') {
      const statement = node.parent, block = statement.parent, guard = block.parent
      assert.ok(ts.isExpressionStatement(statement) && ts.isBlock(block) && ts.isIfStatement(guard) && guard.thenStatement === block,
        'each husk glass draw belongs directly to its guarded block')
      glassDraws.push([print(guard.expression), ...node.arguments.map(print)])
    }
    ts.forEachChild(node, inspectGlass)
  }
  inspectGlass(overlayFile)
  assert.deepEqual(glassGuards, {
    sculptedGlass: 'drawHusk && (husk?.hasGlass ?? true)',
    deferCockpit: 'sculptedGlass && cockpitKey !== undefined && streetGlass.hasCockpit',
    earlyGlass: 'sculptedGlass && (!deferCockpit || streetGlass.hasOther)',
  })
  assert.deepEqual(glassDraws, [
    ['earlyGlass && husk', 'tail', 'Boolean(glassReactiveView)', 'deferCockpit ? streetGlass : undefined'],
    ['deferCockpit && husk', 'pass', 'Boolean(glassReactiveView)', 'cockpitGlass'],
  ])
  assert.match(overlays, /const runOverlayAux = taaActive && overlayAuxNeeded && !off\.has\('heroAux'\)/)
  assert.match(overlays, /const drawHuskAux = Boolean\(runOverlayAux && drawHusk && husk\)[\s\S]*if \(drawHuskAux && husk\) \{/)
  assert.match(pass, /function prepare\(input: HuskStreetInput\): boolean \{[\s\S]*?if \(!totalVisible\) return false/, 'prepare draws nothing without a visible car')
  assert.match(pass, /record\(pass\) \{\n\s+if \(!active\) return/, 'record draws nothing without a prepared frame')
  const playFeatSrc = read('../games/voxels-world/places/sf/main/play-features.ts')
  const localUiSrc = read('../games/voxels-world/places/sf/main/local-ui.ts')
  const residency = read('../games/voxels-world/places/sf/main/tier2-husk-residency.ts')
  assert.doesNotMatch(residency + loop, /tickUploads/, 'no HSK1 upload pump is left (#2239)')
  assert.match(boot, /getEye:\s*\(\)\s*=>\s*camera\.ahead \?\? camera\.view\(\)\.eye/, 'tier2 aims HSK1 residency demand at camera.ahead during arrival and releases cleanly to camera.view().eye after landing (#1645)')
  assert.match(playFeatSrc, /if \(thing\.hero \|\| thing\.husk\) await waitForOpeningCar\(alive, thing\)/, 'opening car spawn waits for HSK1 Factory pack readiness before drive handoff (#1645)')
  assert.match(localUiSrc, /if \(thing\?\.husk\) await waitForHuskModelReady\(thing\.husk\.id\)/, 'arrival car restore waits for player HSK1 pack readiness behind cover (#1645)')
  ok('multi-model switches, phone variant selection, off-by-default lazy wiring, and #1645 close-range preload wiring verified')
}

// ── Driver door animation math, range filtering & street pass wiring (#1409) ──
{
  const { HUSK_ANIM_BODY, HUSK_ANIM_DOOR_FL, HUSK_DOOR_OPEN_EPS, huskCarHasOpenDoor, huskDoorModelMatrix } = huskCar
  const { HERO_PART_ID } = await import('../page/hero-limits.ts')

  const finishes = new Set()
  for (let seed = 0; seed < 128; seed++) {
    const trim = upholsteryFor({ key: -1 - seed, cabinSeed: seed })
    assert.equal(upholsteryFor({ key: seed + 137, cabinSeed: seed }), trim, 'waking a parked car keeps its trim')
    assert.equal(upholsteryFor({ key: seed }), trim, 'standalone cars use their own id')
    finishes.add(trim)
  }
  assert.deepEqual(finishes, new Set(UPHOLSTERY.map((_, i) => i + 1)), 'every finish, never the workbench fallback')
  // 1. huskDoorModelMatrix matches hero-mesh.ts Ry(-doorFL) around hinge for arbitrary car poses & origins.
  const hinge = [28.0, 26.0, -36.5]
  const carWorld = new Float64Array(16)
  const doorWorld = new Float64Array(16)
  const pose = {
    pos: [125.4, 18.2, -312.7],
    rot: [0.05, 0.38268343, -0.02, 0.92229622], // normalized below
    off: [21.5, 4.2, 10.8],
    size: [46, 18, 22],
  }
  const qLen = Math.hypot(...pose.rot)
  pose.rot = pose.rot.map((v) => v / qLen)
  const origin = [64, 0, -320]
  huskModelMatrix(carWorld, pose, origin)

  // Angle 0 equals carWorld identically.
  huskDoorModelMatrix(doorWorld, carWorld, hinge, 0)
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(doorWorld[i] - carWorld[i]) < 1e-12, `angle 0 element ${i}`)

  // Non-zero angle matches hero-mesh.ts vertex rotation (`Ry(-angle)` about hinge) + `carWorld`, and leaves hinge fixed.
  for (const angle of [0.15, 0.65, Math.PI / 2, 1.2]) {
    huskDoorModelMatrix(doorWorld, carWorld, hinge, angle)
    const h0 = transformPoint(carWorld, hinge)
    const h1 = transformPoint(doorWorld, hinge)
    assert.ok(Math.hypot(h0[0] - h1[0], h0[1] - h1[1], h0[2] - h1[2]) < 1e-10, `hinge invariant at ${angle} rad`)

    const c = Math.cos(-angle), s = Math.sin(-angle)
    for (const p of [[-12, 20, -36.5], [10, 42, -31.0], [28, 30, -33.0], [-5, 14, -37.2]]) {
      const rx = p[0] - hinge[0], ry = p[1] - hinge[1], rz = p[2] - hinge[2]
      const heroLocal = [hinge[0] + rx * c + rz * s, hinge[1] + ry, hinge[2] - rx * s + rz * c]
      const want = transformPoint(carWorld, heroLocal)
      const got = transformPoint(doorWorld, p)
      assert.ok(Math.hypot(want[0] - got[0], want[1] - got[1], want[2] - got[2]) < 1e-10, `matches hero-mesh.ts doorFL rotation at ${angle} rad`)
    }
  }

  // Physical direction at identity pose: rear of left door swings outward to -z, outward normal (-z) turns toward +x.
  const idWorld = new Float64Array(16)
  huskModelMatrix(idWorld, { pos: [0, 0, 0], rot: [0, 0, 0, 1], off: [23, 0, 11], size: [46, 18, 22] }, [0, 0, 0])
  const open90 = huskDoorModelMatrix(new Float64Array(16), idWorld, [20, 24, -36], Math.PI / 2)
  const rearClosed = transformPoint(idWorld, [-20, 24, -36])
  const rearOpen = transformPoint(open90, [-20, 24, -36])
  assert.ok(rearOpen[2] < rearClosed[2] - 9.9, 'at 90 deg, rear of driver door swings outward to -z by door length * HUSK_UNIT')
  assert.ok(Math.abs(rearOpen[0] - transformPoint(idWorld, [20, 24, -36])[0]) < 1e-10, 'at 90 deg, door lies perpendicular along -z from hinge')
  // Normal (0, 0, -1) transformed by upper-left 3x3 of open90 points along +x.
  const nx = -open90[8], ny = -open90[9], nz = -open90[10]
  assert.ok(nx > 0.24 && Math.abs(ny) < 1e-10 && Math.abs(nz) < 1e-10, 'left door outward normal rotates to +x at 90 deg')

  // Aliasing safety: out === carWorld produces identical output.
  const aliased = Float64Array.from(carWorld)
  huskDoorModelMatrix(aliased, aliased, hinge, 0.85)
  const fresh = huskDoorModelMatrix(new Float64Array(16), carWorld, hinge, 0.85)
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(aliased[i] - fresh[i]) < 1e-12, `aliasing safe element ${i}`)

  // 2. huskCarHasOpenDoor + huskVisibleRanges animFilter & damage interaction.
  assert.equal(huskCarHasOpenDoor({ doorFL: 0 }), false)
  assert.equal(huskCarHasOpenDoor({ doorFL: HUSK_DOOR_OPEN_EPS }), false)
  assert.equal(huskCarHasOpenDoor({ doorFL: 0.5 }), true)
  assert.equal(huskCarHasOpenDoor({ doorFL: 0.5, partMask: (0xffffffff & ~(1 << HERO_PART_ID.DOOR_FL)) >>> 0 }), false, 'detached DOOR_FL suppresses door animation')

  const surround = { part: HERO_PART_ID.DOOR_FL, pane: -1, zone: -1, firstIndex: 0, indexCount: 6 }
  const passenger = { ...surround, part: HERO_PART_ID.COCKPIT, anim: huskCar.HUSK_ANIM_ID.DOOR_FR }
  assert.deepEqual(huskVisibleRanges([passenger], ~(1 << HERO_PART_ID.DOOR_FR), 0), [])
  assert.deepEqual(huskVisibleRanges([passenger], 0xffffffff, 0, [], HUSK_ANIM_BODY, HUSK_ANIM_DOOR_FL),
    [{ firstIndex: 0, indexCount: 6 }], 'attached passenger card stays with the body while entering')
  const lostDoor = ~(1 << HERO_PART_ID.DOOR_FL)
  assert.deepEqual(huskVisibleRanges([surround], lostDoor, 0), [], 'old pack follows the damage label')
  assert.deepEqual(huskVisibleRanges([{ ...surround, anim: HUSK_ANIM_BODY }], lostDoor, 0),
    [{ firstIndex: 0, indexCount: 6 }], 'fixed metal outside the cut stays on the car')
  const animRanges = [
    { part: HERO_PART_ID.BODY, pane: -1, zone: -1, anim: HUSK_ANIM_BODY, firstIndex: 0, indexCount: 12 },
    { part: HERO_PART_ID.BODY, pane: -1, zone: -1, anim: HUSK_ANIM_DOOR_FL, firstIndex: 12, indexCount: 6 },
    { part: HERO_PART_ID.DOOR_FL, pane: -1, zone: -1, anim: HUSK_ANIM_DOOR_FL, firstIndex: 18, indexCount: 9 },
    { part: HERO_PART_ID.GLASS_FIXED, pane: 0, zone: 2, anim: HUSK_ANIM_BODY, firstIndex: 27, indexCount: 6 },
    { part: HERO_PART_ID.GLASS_FIXED, pane: 0, zone: 2, anim: HUSK_ANIM_DOOR_FL, firstIndex: 33, indexCount: 6 },
  ]
  assert.deepEqual(huskVisibleRanges(animRanges, 0xffffffff, 0), [{ firstIndex: 0, indexCount: 39 }], 'closed intact car merges all body+door ranges into 1 span')
  assert.deepEqual(huskVisibleRanges(animRanges, 0xffffffff, 0, [], HUSK_ANIM_BODY), [
    { firstIndex: 0, indexCount: 12 },
    { firstIndex: 27, indexCount: 6 },
  ], 'open-door body pass keeps only static ranges')
  assert.deepEqual(huskVisibleRanges(animRanges, 0xffffffff, 0, [], HUSK_ANIM_DOOR_FL), [
    { firstIndex: 12, indexCount: 15 },
    { firstIndex: 33, indexCount: 6 },
  ], 'open-door door pass keeps trim, door skin, and front-left glass')
  assert.deepEqual(huskVisibleRanges(animRanges, 0xffffffff, 1 << 2, [], HUSK_ANIM_DOOR_FL), [
    { firstIndex: 12, indexCount: 15 },
  ], 'shattered left glass still hides front-left door window while open')
  assert.deepEqual(huskVisibleRanges(animRanges, (0xffffffff & ~(1 << HERO_PART_ID.DOOR_FL)) >>> 0, 0), [
    { firstIndex: 0, indexCount: 12 },
    { firstIndex: 27, indexCount: 6 },
  ], 'detached DOOR_FL hides door trim and front-left door glass along with door panel')

  // 3. Street pass, street.ts, and living.ts wiring verification.
  const read = (p) => readSource(join(here, p), 'utf8')
  const streetSrc = read('../kits/open-world/street/models-render.ts'), livingSrc = read('../kits/vehicles/living/heard.ts')
  // Exercise the actual draw calls with only one side open, both sides, and missing parts.
  const doors = { fl: { hinge: [20, 24, -36] }, fr: { hinge: [20, 24, 35] } }
  const model = { header: { doors }, levels: [{ level: 0, doorMask: 3 }, { level: 3, doorMask: 1 }] }
  const doorPose = { doorFL: 0.7, doorFR: 1.08 }
  const lostRight = ~(1 << HERO_PART_ID.DOOR_FR)
  assert.equal(movingHuskDoors(model, 0, doorPose), 3)
  assert.equal(movingHuskDoors(model, 3, doorPose), 1)
  assert.equal(movingHuskDoors(model, 4, doorPose), 0)
  assert.equal(movingHuskDoors(model, 0, { ...doorPose, partMask: lostRight }), 1)
  assert.equal(movingHuskDoors(model, 0, { ...doorPose, partMask: lostDoor }), 2)
  assert.equal(movingHuskDoors({ ...model, header: { doors: { fl: doors.fl } } }, 0, { doorFR: 1 }), 0)
  const rec = new Float32Array(CAR_REC_WORDS * 4)
  rec.set(idWorld, CAR_REC_WORDS); rec.set(idWorld, CAR_REC_WORDS + 16)
  rec[CAR_REC_WORDS + 32] = 0.75
  writeHuskDoors(rec, 1, 3, doors, doorPose, 0.25, 0.5)
  for (const [slot, side, angle, prev, z] of [[2, -1, 0.7, 0.25, -36], [3, 1, 1.08, 0.5, 35]]) {
    assert.equal(rec[slot * CAR_REC_WORDS + 32], 0.75, 'paint and lamps follow the door')
    for (const [offset, rad] of [[0, angle], [16, prev]]) {
      const matrix = rec.subarray(slot * CAR_REC_WORDS + offset)
      const base = transformPoint(idWorld, [20, 24, z])
      assert.ok(Math.abs(transformPoint(matrix, [20, 24, z])[2] - base[2]) < 1e-5)
      const edge = transformPoint(matrix, [-20, 24, z])
      assert.ok(Math.abs(edge[2] - base[2] - side * 10 * Math.sin(rad)) < 1e-5, 'present and previous rear seams swing outwards')
    }
  }
  const both = [0, 1, 2, 2].map((anim, i) => ({ part: HERO_PART_ID.DOOR_FR, pane: i === 3 ? 1 : -1, zone: 3, anim, firstIndex: 3 * i, indexCount: 3 }))
  const drawn = (mask, parts = 0xffffffff, glass = 0) => {
    const result = []
    const pass = { drawIndexed: (n, _, first, base, slot) => {
      for (let i = first; i < first + n; i += 3) {
        assert.equal(result[i / 3], undefined, 'each triangle drawn only once')
        result[i / 3] = slot
      }
    } }
    drawHuskRanges(pass, { doorMask: 3, ranges: both, firstIndex: 0, indexCount: 12 }, 7, mask, parts, glass, [])
    return result
  }
  assert.deepEqual(drawn(0), [7, 7, 7, 7])
  assert.deepEqual(drawn(1), [7, 8, 7, 7])
  assert.deepEqual(drawn(2), [7, 7, 8, 8])
  assert.deepEqual(drawn(3), [7, 8, 9, 9])
  assert.deepEqual(drawn(3, 0xffffffff, 1 << 3), [7, 8, 9])
  assert.deepEqual(drawn(1, lostRight), [7, 8], 'passenger trim leaves, fixed surround stays')
  assert.match(streetSrc, /const doorFR = t\.doorFR \?\? c\.doorFR \?\? 0[\s\S]*doorFR: c\.doorFR/, 'awake and parked cars forward passenger angle')
  assert.match(livingSrc, /doorFR: t\.doorFR/, 'living cars forward passenger angle')
  assert.match(streetSrc, /key: t.id, cabinSeed: c.seed/, 'awake cars retain their seed')
  assert.match(streetSrc, /key: -1 - c.id, cabinSeed: c.seed/, 'parked cars retain their seed')
  assert.match(streetSrc, /const doorFL = t\.doorFL \?\? c\.doorFL \?\? 0[\s\S]*\.\.\.\(doorFL > 0 \? \{ doorFL \} : \{\}\)/, 'street.ts forwards doorFL for awake HSK1 cars')
  assert.match(streetSrc, /\.\.\.\(c\.doorFL && c\.doorFL > 0 \? \{ doorFL: c\.doorFL \} : \{\}\)/, 'street.ts forwards doorFL for parked/asleep HSK1 cars')
  assert.match(livingSrc, /\.\.\.\(t\.doorFL && t\.doorFL > 0 \? \{ doorFL: t\.doorFL \} : \{\}\)/, 'living.ts forwards doorFL for shared/living HSK1 cars')
  ok('both front doors swing independently with their previous poses, shattered glass and detached panels')
}

// ── Exact exhaust flame anchors from HSK1 header (#1970) ──
{
  const { huskExhaustTips } = huskCar
  assert.equal(huskExhaustTips(undefined), null, 'legacy pack without exhaustTips returns null so caller keeps heuristic')
  assert.deepEqual(huskExhaustTips([]), [], 'EV pack with empty exhaustTips returns [] to suppress flames')
  const scaled = huskExhaustTips([[-88, 12, -24], [-88, 12, 24], [Number.NaN, 12, 0], [1, 2]])
  assert.deepEqual(
    scaled,
    [[-22, 3, -6], [-22, 3, 6]],
    'valid fine-cell exhaust anchors scale by HUSK_UNIT and malformed/non-finite entries are filtered out',
  )
  // Numerical parity: body placement `[size[0]/2 + fwd, up, size[2]/2 + right]` matches `huskModelMatrix` across all poses.
  const tipSize = [47, 18, 24]
  const rawPackTips = [[-88, 12, -24], [-88, 12, 24]]
  for (const [, rot] of POSES) {
    for (const off of [[tipSize[0] / 2, 0, tipSize[2] / 2], [tipSize[0] / 2 - 0.7, 5.3, tipSize[2] / 2 + 0.2]]) {
      const pose = { pos: [1234.5, 42.25, -678.75], rot, off, size: tipSize }
      const m = huskModelMatrix(new Float64Array(16), pose, [0, 0, 0])
      for (let i = 0; i < rawPackTips.length; i++) {
        const meshPt = transformPoint(m, rawPackTips[i])
        const [fwd, up, right] = scaled[i]
        const framePt = recordHub(pose, [tipSize[0] * 0.5 + fwd, up, tipSize[2] * 0.5 + right])
        assert.ok(Math.hypot(meshPt[0] - framePt[0], meshPt[1] - framePt[1], meshPt[2] - framePt[2]) < 1e-9, 'exhaust anchor matches huskModelMatrix world point')
      }
    }
  }
  const read = (p) => readSource(join(here, p), 'utf8')
  assert.match(read('page/husk-street.ts'), /exhaustTipsFor:\s*\(modelName\)/, 'husk-street exposes exhaustTipsFor')
  assert.match(read('../kits/vehicles/living/frame.ts'), /huskStreet\(\)\?\.exhaustTipsFor\?\.\(meshId\)/, 'living frame reads exact pack exhaust anchors')
  assert.match(read('../kits/vehicles/living/frame.ts'), /ls\.placeOf\(ls\.riding, \[bx \+ fwd, up, bz \+ right\]\)/, 'living frame places exhaust anchors in canonical huskModelMatrix frame')
  ok('huskExhaustTips: legacy null fallback, EV empty [], HUSK_UNIT scaling, huskModelMatrix pose parity, finite filtering, and street/living wiring verified')
}

// Optional full-size workbench sequence, in capture order. Keep the camera and strip lights fixed.
const frames = process.argv.indexOf('--paint-frames')
if (frames !== -1) {
  const files = process.argv.slice(frames + 1)
  assert.ok(files.length >= 2, 'supply at least two PNG frames')
  let before = readFileSync(files[0])
  for (const file of files.slice(1)) {
    const after = readFileSync(file)
    assertStablePaint(before, after)
    before = after
  }
  console.log('stable paint across', files.length, 'frames')
}

const studio = process.argv.indexOf('--studio-frames')
if (studio !== -1) {
  const files = process.argv.slice(studio + 1).filter(arg => arg !== '--phone' && arg !== '--check-trim')
  assert.ok(files.length, 'supply a workbench frame')
  for (const file of files) assertStudioFinish(readFileSync(file), process.argv.includes('--phone'), process.argv.includes('--check-trim'))
  console.log('studio reflections and badge passed across', files.length, 'frames')
}
