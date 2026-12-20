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
import { UPHOLSTERY, upholsteryFor } from '../page/husk-materials.ts'
import * as huskCar from '../page/husk-car.ts'
import * as huskPack from '../sf/husk-pack.mjs'
import { drawHuskRanges, movingHuskDoors, writeHuskDoors, GLASS_WGSL, HUSK_WORLD_WGSL, huskChunkBytes, huskDrawPlan, huskMaskGlassSplit } from '../page/husk-view.ts'
import { CAR_REC_WORDS, LIT_INSTANCED_SHADER_WGSL, LIT_NO_WORLD_WGSL, LIT_WGSL, LIT_WORDS } from '../page/oracle-glb.ts'
import { crashGridShown, VehicleDeformation } from '../page/crash-field.ts'
import { manifestFloorMm, manifestWheelCells, readWheelManifest } from '../sf/wheel-manifest.mjs'
import { assertStablePaint, assertStudioFinish } from './lib/car-inspection.mjs'
import { readSource } from './lib/page-source.mjs'

const { HUSK_UNIT, HUSK_STREET_MODELS, huskCarHasDamage, huskCarNeedsCarved, huskCarParam, huskCarsParam, huskModelMatrix, huskPackUrls, huskStreetModels, huskVariantFor, huskVisibleRanges, planHuskLevelsMulti, transformPoint } = huskCar
const { decodeHuskPack, huskWheels } = huskPack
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

// ── A synthetic manifest: the pack's wheels (sf/husk-pack.mjs) and the bake's (sf/wheel-manifest.mjs) ──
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
  assert.match(view, /\{ binding: 8, resource: d\.set\.material \}/, 'husk-view binds each part\'s material view in group 0')
  assert.match(pass, /\{ binding: 8, resource: set\.material \}/, 'husk-street binds each part\'s material view in group 0')
  assert.match(pass, /writeCarPaintRec\(recs, o, paintOverrides\.get\(car\.key\) \?\? car\.paint \?\? null, loaded\.paintRefLum\)/, 'husk-street writes per-instance paint and finish into CarRec')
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
  for (const [name, src] of [['husk-view', view], ['husk-street', pass]]) {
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
  // The street pass binds group 1 for every draw, from the march's own buffers; no whole-car dimming is left.
  assert.match(pass, /function draw\([^)]*\) \{\n\s+if \(!active \|\| !drawInput\) return\n\s+pass\.setBindGroup\(1, active\.world\)/)
  assert.doesNotMatch(pass, /words\[75\]|huskSunlit|litAim/, 'no whole-car sun dimming')
  assert.match(overlays, /huskWorldScratch\.globals = march\.globals\n\s+huskWorldScratch\.sunMap = march\.sun\.all\n\s+huskWorldScratch\.localLights = march\.localLights\.buffer[\s\S]*h\.world = huskWorldScratch/)
  assert.match(boot, /createHuskView\(device, \(\) => \(\{ globals: march\.globals, sunMap: march\.sun\.all, localLights: march\.localLights\.buffer \}\)/)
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
  assert.doesNotMatch(pass, /HUSK_MAX\b|huskMaxParam|\bcap\b/, 'no cap on the cars of the model')
  assert.match(pass, /planHuskLevelsMulti\(activePlanGroups, cam, width, height, maxL0\)/, 'collectAll plans every model together under one global L0 cap')
  assert.match(pass, /for \(let h = 0; h < p\.car\.hide\.length; h\+\+\) \{ const piece = p\.car\.hide\[h\]; piece\.meshDrawn = true/, 'every planned intact car hides its voxel look')
  assert.match(loop, /husk\.collectAll\(collectHuskCars, v, to\.size\[0\], to\.size\[1\]\)/, 'the frame hands collectAll the view and the target size')
  assert.match(pass, /byLevel: \[\.\.\.byLevel\]/, 'stats reports the cars per level')
  // Instancing and the sliced upload (#961, part 2 + multi-model).
  const view = readFileSync(join(here, 'page/husk-view.ts'), 'utf8')
  assert.match(pass, /pass\.drawIndexed\(d\.indexCount, n, d\.firstIndex, 0, m\.firstOf\[L\.level\]\)/, 'one draw per model, level and texture set, with the level\'s cars as its instances')
  assert.doesNotMatch(pass, /for \(let i = 0; i < count; i\+\+\)|slotAt/, 'no draw per car')
  assert.match(pass, /for \(let l = level; l < HUSK_LEVEL_COUNT; l\+\+\) if \(isLevelReady\(m, l\)\) return l/, 'a car takes the best level that is on the GPU, at or below the one asked for')
  assert.match(pass, /m\.slice\.step\(\)\n\s+uploadCursor = \(idx \+ 1\) % models\.length\n\s+stepped = true\n\s+break/, 'sliced upload budget unconditionally steps at most one model per frame across all loaded models')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@group\(0\) @binding\(7\) var<storage, read> cars: array<CarRec>;/, 'the mesh shader reads each car from a storage buffer')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@vertex fn vs_nm\(\n\s+@builtin\(instance_index\) inst: u32,/, 'vs_nm takes its car by instance_index')
  assert.match(LIT_INSTANCED_SHADER_WGSL, /@location\(9\) @interpolate\(flat\) lamps: vec4f/, 'the car\'s lamps, and the red and blue of its strobes (#1972), reach the fragment stage flat')
  assert.doesNotMatch(LIT_WGSL, /var<storage/, 'the source view still draws one car from its uniform')
  assert.match(view, /HUSK_UPLOAD_CHUNK = 1 << 20/, 'a geometry chunk is at most 1 MB')
  assert.match(view, /HUSK_COPY_PIXELS = 1 << 20/, 'a texture copy is at most 4 MB of texels: a 2K mip is four bands (10 ms in one copy on an integrated GPU)')
  assert.match(view, /const order = \[\.\.\.uploads\]\.sort\(\(a, b\) => b\.level - a\.level\)/, 'the coarsest level uploads first')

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

  // Verify numeric pane.zone (0..3) emitted by sf/husk-bindings.mjs flows through huskDrawPlan -> huskVisibleRanges.
  const planHeader = {
    parts: [{ name: 'outside', kind: 'paint', vertexCount: 6, indexCount: 12, triangles: 4, colour: 'c', normal: null, frame: false, tint: null,
      ranges: [[0, -1, 0, 6], [8, 0, 6, 3], [8, 1, 9, 3]] }],
    wheels: [],
    lengthMm: 4400,
    bindings: { panes: [{ id: 0, zone: 0, zoneName: 'front' }, { id: 1, zone: 1, zoneName: 'rear' }] },
  }
  const planned = huskDrawPlan(planHeader, 0)
  assert.deepEqual(planned.draws[0].ranges.map((r) => r.zone), [-1, 0, 1], 'huskDrawPlan resolves numeric pane.zone from husk-bindings.mjs')
  assert.deepEqual(huskVisibleRanges(planned.draws[0].ranges, 0xffffffff, 1 << 0), [
    { firstIndex: 0, indexCount: 6 },
    { firstIndex: 9, indexCount: 3 },
  ], 'shattering front zone hides numeric-zone pane 0 while keeping body and rear pane 1')

  // #1214: with a cabin part, the paint part's mask-glass pane tail draws see-through in the glass pass (one draw);
  // without one (an empty shell) or from HUSK_FLAT_FROM, it stays in the opaque paint draw.
  assert.equal(planned.draws.filter((d) => d.glass).length, 0, 'no cabin: mask glass stays opaque')
  const cabinHeader = { ...planHeader, parts: [...planHeader.parts, { name: 'cabin', kind: 'cabin', vertexCount: 3, indexCount: 3, triangles: 1, colour: 'k', normal: null, frame: false, tint: null, ranges: [[10, -1, 0, 3]] }] }
  const seen = huskDrawPlan(cabinHeader, 0)
  const separate = huskDrawPlan(cabinHeader, 0, true)
  assert.equal(seen.vertices, 9)
  assert.equal(separate.vertices, 15)
  assert.deepEqual(separate.ranges.map(r => [r.baseVertex, r.separate]), [[0, true], [12, false]])
  assert.deepEqual(separate.draws, seen.draws, 'separate paint vertices leave the index ranges, doors and glass unchanged')
  const paintDraw = seen.draws.find((d) => d.parts.includes('outside') && !d.glass), glassDraw = seen.draws.find((d) => d.glass)
  assert.deepEqual([paintDraw.firstIndex, paintDraw.indexCount, paintDraw.ranges.length], [0, 6, 1], 'cabin: the paint draw keeps only the body range')
  assert.deepEqual([glassDraw.firstIndex, glassDraw.indexCount, glassDraw.ranges.map((r) => r.zone)], [6, 6, [0, 1]], 'cabin: both mask panes draw as one see-through glass draw')
  assert.deepEqual(huskVisibleRanges(glassDraw.ranges, 0xffffffff, 1 << 0), [{ firstIndex: 9, indexCount: 3 }], 'a shattered front pane still drops out of the see-through draw')
  assert.equal(huskDrawPlan({ ...cabinHeader, levels: [{ level: 2, parts: cabinHeader.parts }] }, 2).draws.filter((d) => d.glass).length, 0, 'flat levels keep mask glass opaque')
  assert.equal(huskMaskGlassSplit([{ part: 0, pane: -1, zone: -1, firstIndex: 0, indexCount: 3 }, { part: 8, pane: 0, zone: 0, firstIndex: 3, indexCount: 3 }, { part: 1, pane: -1, zone: -1, firstIndex: 6, indexCount: 3 }], 0, 9), null, 'panes that are not one tail are left alone')

  // Verify Early-Z solid entry points in WGSL contain ZERO discard statements and ZERO occTex fetches.
  const solidLitMatch = LIT_INSTANCED_SHADER_WGSL.match(/@fragment fn fs_lit_solid[\s\S]*?\n\}/)
  const solidVelMatch = LIT_INSTANCED_SHADER_WGSL.match(/@fragment fn fs_lit_vel_solid[\s\S]*?\n\}/)
  const solidGlassMatch = GLASS_WGSL.match(/@fragment fn fs_glass_solid[\s\S]*?\n\}/)
  assert.ok(solidLitMatch && !/\bdiscard\b/.test(solidLitMatch[0]), 'fs_lit_solid contains zero discard (Early-Z preserved)')
  assert.ok(solidVelMatch && !/\bdiscard\b/.test(solidVelMatch[0]), 'fs_lit_vel_solid contains zero discard (Early-Z preserved)')
  assert.ok(solidGlassMatch && !/\bdiscard\b/.test(solidGlassMatch[0]), 'fs_glass_solid contains zero discard (Early-Z preserved)')
  ok('unified HSK1 mesh damage (#1141): zero huskCarDamaged voxel pop-back, Early-Z zero-discard solid entry points, v3 range skipping')
}

// ── Non-GPU execution test of husk-street.ts: phone budget rejection, round-robin 1-slice/frame upload, collectAll & damage handoff ──
{
  const { createHuskStreet } = await import('../page/husk-street.ts')
  const { packHusk } = huskPack
  const { readContainer, writeContainer } = await import('../sf/oracle-diff.mjs')
  const { deflateSync, crc32 } = await import('node:zlib')
  const makePng = (w, h, rgba) => {
    const chunk = (type, data) => {
      const b = Buffer.alloc(12 + data.length)
      b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
      b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
      return b
    }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
    const raw = Buffer.alloc((w * 4 + 1) * h)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(rgba).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
    return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
  }
  const quadPart = (basePng, normalPng, maskPng = null) => ({
    name: 'outside',
    positions: Float32Array.from([-2.3, 0, -0.9, 2.3, 0, -0.9, 2.3, 1, 0.9, -2.3, 1, 0.9]),
    normals: Float32Array.from([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
    basePng, normalPng, maskPng, roughness: 0.4,
  })
  const bigPack = packHusk([quadPart(makePng(2048, 2048, [180, 90, 60, 255]), makePng(2048, 2048, [128, 128, 255, 255]))], manifest, { variant: 'desktop' })
  const smallPhonePack = packHusk([quadPart(makePng(16, 16, [180, 90, 60, 255]), makePng(16, 16, [128, 128, 255, 255]))], manifest, { variant: 'phone' })
  const cabinQuad = (basePng) => ({
    name: 'cabin',
    positions: Float32Array.from([-1, 0.3, -0.5, 1, 0.3, -0.5, 1, 0.9, 0.5, -1, 0.9, 0.5]),
    normals: Float32Array.from([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
    basePng, normalPng: null, roughness: 0.6,
  })
  // Two PNG textures across two levels (outside.colour at L2, cabin.colour at L1) alongside the octahedral normal map (#976, which builds on the GPU, not via createImageBitmap).
  const maskedPhonePack = packHusk([quadPart(makePng(16, 16, [180, 90, 60, 255]), makePng(16, 16, [128, 128, 255, 255])), cabinQuad(makePng(16, 16, [40, 40, 45, 255]))], manifest, { variant: 'phone' })
  const glassPanePart = {
    name: 'pane_windscreen',
    positions: Float32Array.from([-0.5, 0.8, -0.6, 0.5, 0.8, -0.6, 0.5, 1.3, 0.6, -0.5, 1.3, 0.6]),
    normals: Float32Array.from([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: null,
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
    basePng: null, normalPng: null, baseColor: [0.02, 0.025, 0.03, 0.75], roughness: 0.06, blend: true,
  }
  const glassPhonePack = packHusk([quadPart(makePng(16, 16, [180, 90, 60, 255]), makePng(16, 16, [128, 128, 255, 255])), glassPanePart], manifest, { variant: 'phone' })

  const prevGlobals = { GPUBufferUsage: globalThis.GPUBufferUsage, GPUTextureUsage: globalThis.GPUTextureUsage, GPUShaderStage: globalThis.GPUShaderStage, createImageBitmap: globalThis.createImageBitmap, fetch: globalThis.fetch }
  globalThis.GPUBufferUsage = { VERTEX: 1, INDEX: 2, UNIFORM: 4, STORAGE: 8, COPY_DST: 16 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 }
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.createImageBitmap = async (_src, opts) => ({ width: opts?.resizeWidth ?? 16, height: opts?.resizeHeight ?? 16, close() {} })
  const l4Raw = readContainer(smallPhonePack, huskPack.HUSK_MAGIC)
  const { sections: _l4Meta, ...l4Head } = l4Raw.header
  const l4OnlyPack = writeContainer(
    huskPack.HUSK_MAGIC,
    { ...l4Head, levels: l4Head.levels.filter((l) => l.level === 4) },
    Object.fromEntries(Object.keys(_l4Meta).map((k) => [k, l4Raw.section(k)])),
  )
  const packs = new Map([['/big.bin', bigPack], ['/p1.phone.bin', smallPhonePack], ['/p2.phone.bin', glassPhonePack], ['/p3.phone.bin', maskedPhonePack], ['/l4-only.bin', l4OnlyPack]])
  globalThis.fetch = async (url) => {
    const b = packs.get(String(url))
    return b ? { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) } : { ok: false, status: 404 }
  }
  const makeFakeDevice = () => {
    const destroyed = []
    const texWrites = []
    let uploadCallsThisFrame = 0
    const device = {
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createShaderModule: () => ({}),
      createRenderPipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
      // The normal map's convert and mip passes (#976, page/normal-oct.ts).
      createRenderPipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
      createCommandEncoder: () => ({ beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }), finish: () => ({}) }),
      createBindGroup: (d) => ({ label: d.label }),
      createBuffer: (d) => ({ label: d.label, size: d.size, destroyed: false, destroy() { this.destroyed = true; destroyed.push(d.label) } }),
      createTexture: (d) => ({ label: d.label, size: d.size, width: d.size[0], height: d.size[1], format: d.format, mipLevelCount: d.mipLevelCount ?? 1, destroyed: false, createView: () => ({ label: d.label }), destroy() { this.destroyed = true; destroyed.push(d.label) } }),
      pushErrorScope: () => {},
      popErrorScope: async () => null,
      queue: {
        writeBuffer: (buf) => { if (/^husk-(vertex|frame|index)$/.test(buf.label)) uploadCallsThisFrame++ },
        writeTexture: (dst, data, layout, size) => {
          // A normal map's band of rows into its staging texture is an upload like a colour map's copy.
          if (/-oct-staging$/.test(dst.texture.label)) uploadCallsThisFrame++
          texWrites.push({ origin: dst.origin, label: dst.texture.label, texSize: dst.texture.size, bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), layout, size })
        },
        submit: () => {},
        copyExternalImageToTexture: () => { uploadCallsThisFrame++ },
        onSubmittedWorkDone: async () => {},
      },
      resetFrameUploads: () => { const n = uploadCallsThisFrame; uploadCallsThisFrame = 0; return n },
      destroyed,
      texWrites,
    }
    return device
  }
  try {
    // Use the real pack decoder and band writer against a CPU queue.
    const desktop = makeFakeDevice()
    const large = createHuskStreet(desktop, ['rove'], { variant: 'desktop' })
    await large.loadModel('rove', '/big.bin')
    desktop.resetFrameUploads()
    for (let f = 0; f < 120 && !large.hasFullPackReady('rove', true); f++) {
      large.tickUploads(1)
      assert.ok(desktop.resetFrameUploads() <= 1, 'visible arrival drains one slice per frame')
      await new Promise((r) => setTimeout(r, 0))
    }
    assert.ok(large.hasFullPackReady('rove', true))
    const bands = desktop.texWrites.filter(w => /-oct-staging$/.test(w.label))
    assert.ok(bands.length > 0, 'desktop pack must exercise normalOct staging')
    let rows = 0
    for (const { size: [width, height], origin } of bands) {
      assert.ok(width * height <= 262_144, `normalOct write of ${width * height} texels exceeds 1 MiB`)
      assert.equal(origin[1], rows)
      rows += height
    }
    assert.equal(rows, bands[0].texSize[1], 'staging covers the full normal map without gaps')
    large.unload()

    const dev = makeFakeDevice()
    const hs = createHuskStreet(dev, ['rove', 'patrol'], { variant: 'phone' })
    // 1. Over-budget desktop pack is rejected on phone and its GPU resources are immediately destroyed.
    await assert.rejects(() => hs.loadModel('rove', '/big.bin'), /over 30 MB phone budget/)
    assert.match(hs.packError('rove'), /over 30 MB phone budget/, 'a failed pack does not leave the starter waiting')
    assert.ok(dev.destroyed.includes('husk-vertex') && dev.destroyed.some((l) => l.startsWith('husk-colour')), 'rejected over-budget phone pack destroys all allocated GPU buffers and textures')

    // 2. Two <=30 MB phone packs (one uncut, one with glass pane) load, match pack-side `huskGpuBytes` byte-for-byte,
    // and step strictly <=1 upload call per frame across both models.
    const r1 = await hs.loadModel('rove', '/p1.phone.bin')
    assert.equal(hs.packError('rove'), null, 'a new request clears the previous error')
    const r2 = await hs.loadModel('patrol', '/p2.phone.bin')
    assert.ok(r1.gpuBytes <= huskCar.HUSK_PHONE_MAX_BYTES && r2.gpuBytes <= huskCar.HUSK_PHONE_MAX_BYTES)
    assert.equal(r1.gpuBytes, huskPack.huskGpuBytes(smallPhonePack).total, 'loader gpuBytes matches huskGpuBytes byte-for-byte on uncut phone pack')
    assert.equal(r2.gpuBytes, huskPack.huskGpuBytes(glassPhonePack).total, 'loader gpuBytes matches huskGpuBytes byte-for-byte on glass-pane phone pack')
    assert.equal(hs.stats().gpuBytes, r1.gpuBytes + r2.gpuBytes, 'aggregate stats.gpuBytes sums all loaded models')
    const cam = { eye: [0, 2, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.466 }
    const input = {
      width: 1280, height: 720, format: 'rgba16float', view: cam, ndcJitter: [0, 0], writeVelocity: false, cameraCut: false,
      sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1], ambient: [0.3, 0.3, 0.3, 1],
      tubeLights: dev.createBuffer({ label: 'tubes', size: 64 }), knobs: dev.createBuffer({ label: 'knobs', size: 64 }),
      world: { globals: dev.createBuffer({ label: 'g', size: 64 }), sunMap: {}, localLights: dev.createBuffer({ label: 'll', size: 64 }) },
    }
    dev.resetFrameUploads()
    let hasDistantOnly = false
    let maxUploadsPerFrame = 0
    for (let f = 0; f < 120; f++) {
      hs.prepare(input)
      maxUploadsPerFrame = Math.max(maxUploadsPerFrame, dev.resetFrameUploads())
      await new Promise((r) => setTimeout(r, 0))
      if (hs.hasFullPackReady('rove') && !hs.stats().models.rove.levelsReady[1]) {
        assert.equal(hs.hasFullPackReady('rove', true), false, 'a distant mesh cannot stand in for the starter close-up')
        hasDistantOnly = true
      }
      if (hs.stats().uploadQueueBytes === 0) break
    }
    await hs.whenReady()
    assert.equal(hs.stats().uploadQueueBytes, 0, 'both phone models finish uploading')
    assert.ok(maxUploadsPerFrame <= 1, `at most 1 upload call per frame across multiple models (saw ${maxUploadsPerFrame})`)
    assert.ok(hasDistantOnly && hs.hasFullPackReady('rove', true), 'the phone preview waits for L1 but does not require desktop L0')
    assert.deepEqual(hs.stats().levelsReady, [false, true, true, true, true], 'phone levelsReady has L0 false and L1..L4 true')

    // 2b. #1645: knowsModel, priority upload ordering, and covered multi-slice tickUploads draining.
    const devPrio = makeFakeDevice()
    const hsPrio = createHuskStreet(devPrio, ['rove', 'patrol'], { variant: 'phone' })
    assert.equal(hsPrio.knowsModel('rove'), true, 'knowsModel recognises configured HSK1 slots')
    assert.equal(hsPrio.knowsModel('patrol'), true)
    assert.equal(hsPrio.knowsModel('not_shipped'), false, 'knowsModel rejects unconfigured models so ?huskCars=0 never hangs')
    assert.equal(hsPrio.knowsModel('fleet:saloon'), false, 'knowsModel excludes preloaded fleet fallback slots')
    await hsPrio.loadModel('rove', '/p1.phone.bin')
    await hsPrio.loadModel('patrol', '/p2.phone.bin')
    hsPrio.setPriorityModels(['patrol'])
    devPrio.resetFrameUploads()
    let patrolReadyAt = -1
    let roveReadyAt = -1
    let prioMaxPerFrame = 0
    const prioInput = {
      ...input,
      tubeLights: devPrio.createBuffer({ label: 'tubes', size: 64 }),
      knobs: devPrio.createBuffer({ label: 'knobs', size: 64 }),
      world: { globals: devPrio.createBuffer({ label: 'g', size: 64 }), sunMap: {}, localLights: devPrio.createBuffer({ label: 'll', size: 64 }) },
    }
    for (let f = 0; f < 160; f++) {
      hsPrio.prepare(prioInput)
      prioMaxPerFrame = Math.max(prioMaxPerFrame, devPrio.resetFrameUploads())
      await new Promise((r) => setTimeout(r, 0))
      if (patrolReadyAt < 0 && hsPrio.hasFullPackReady('patrol', true)) patrolReadyAt = f
      if (roveReadyAt < 0 && hsPrio.hasFullPackReady('rove', true)) roveReadyAt = f
      if (hsPrio.stats().uploadQueueBytes === 0) break
    }
    assert.ok(prioMaxPerFrame <= 1, `priority prepare() still runs <= 1 upload call per frame (saw ${prioMaxPerFrame})`)
    assert.ok(patrolReadyAt >= 0 && roveReadyAt >= 0 && patrolReadyAt < roveReadyAt, `priority model patrol finished all levels (${patrolReadyAt}) before rove (${roveReadyAt})`)
    hsPrio.unload()

    // Covered tickUploads(16) drains a pack in a handful of ticks instead of stalling at 1 slice/frame.
    const devCov = makeFakeDevice()
    const hsCov = createHuskStreet(devCov, ['rove'], { variant: 'phone' })
    await hsCov.loadModel('rove', '/p1.phone.bin')
    devCov.resetFrameUploads()
    let covTicks = 0
    let covMaxBatch = 0
    while (covTicks < 40 && !hsCov.hasFullPackReady('rove', true)) {
      hsCov.tickUploads(16)
      covMaxBatch = Math.max(covMaxBatch, devCov.resetFrameUploads())
      covTicks++
      await new Promise((r) => setTimeout(r, 0))
    }
    assert.equal(hsCov.hasFullPackReady('rove', true), true, 'tickUploads(16) drains pack to full readiness behind cover')
    assert.ok(covMaxBatch > 1, `tickUploads(16) uploads multiple slices per covered tick (saw max ${covMaxBatch})`)
    assert.ok(covTicks < 12, `tickUploads(16) completes phone pack in < 12 covered ticks (took ${covTicks})`)
    // Normal eviction leaves packError null; upload failure followed by demoteToLod2 preserves packError until retry (#1645).
    assert.equal(hsCov.demoteToLod2('rove'), true)
    assert.equal(hsCov.packError('rove'), null, 'normal demoteToLod2 does not set a synthetic packError')
    await hsCov.loadModel('rove', '/p1.phone.bin')
    devCov.popErrorScope = async () => ({ message: 'simulated upload OOM' })
    hsCov.tickUploads(1)
    await new Promise((r) => setTimeout(r, 0))
    assert.match(hsCov.packError('rove') ?? '', /simulated upload OOM/, 'upload failure surfaces via packError')
    assert.equal(hsCov.demoteToLod2('rove'), true)
    assert.match(hsCov.packError('rove') ?? '', /simulated upload OOM/, 'demoteToLod2 preserves real upload failure for waiting callers (#1645)')
    devCov.popErrorScope = async () => null
    await hsCov.loadModel('rove', '/p1.phone.bin')
    assert.equal(hsCov.packError('rove'), null, 'fresh loadModel clears preserved upload error')
    hsCov.unload()

    // 3. collectAll keeps BOTH intact and damaged cars on their poly mesh (zero voxel pop-back!),
    // routes crumpled/detached cars to Early-Z solid pipelines (binding a crash_field.rs 3D texture, #1147),
    // and routes cleaved/carved cars to the carved pipeline (#1141).
    assert.equal(CAR_REC_WORDS, 84, 'CarRec appends four surface floats after crashInfo (#1564), then four strobe floats (#1972)')
    const pRoveOk = { meshDrawn: false }
    const hitTracker = new VehicleDeformation()
    const hitDeform = hitTracker.recordImpact(42, { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 0.25, born: { com: [0, 0, 0], size: [176, 56, 80] }, front: 0 }, [40, 5, 10], [1, 0, 0], 110, 9000, { min: [56, 18, 16], max: [124, 52, 64] })
    const pRoveHit = { meshDrawn: false, deform: hitDeform }
    const pRoveCleaved = { meshDrawn: false }
    const pPatrolOk = { meshDrawn: false }
    const carList = {
      rove: [
        { key: 1, pos: [120, 0, 0], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pRoveOk] },
        { key: 2, pos: [150, 0, 10], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pRoveHit] },
      ],
      patrol: [
        { key: 3, pos: [140, 0, -10], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pPatrolOk] },
      ],
    }
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    assert.equal(pRoveOk.meshDrawn, true, 'intact rove hides voxel piece')
    assert.equal(pRoveHit.meshDrawn, true, 'dented/crumpled rove STAYS on poly mesh with zero voxel pop-back (#1141)')
    assert.equal(pPatrolOk.meshDrawn, true, 'intact patrol hides voxel piece')
    const st = hs.stats()
    assert.equal(st.cars, 3)
    assert.equal(st.drawn, 3, 'all 3 cars (including damaged) draw on HSK1 mesh')
    assert.equal(st.damaged, 1, 'stats still reports damaged count for telemetry')
    assert.equal(st.byLevel[0], 0, 'phone never assigns L0')
    assert.equal(hs.prepare(input), true)
    assert.ok(hs.stats().solidDraws > 0 && hs.stats().carvedDraws === 0, 'intact + crumpled cars use Early-Z solid pipeline exclusively')
    assert.ok(crashGridShown(hitDeform), 'crumpled HSK1 car uploads and registers its crash_field.rs grid for wheels and CPU readers (#1147)')
    const crashWrite = dev.texWrites.filter((w) => w.label === 'husk-crash-rove').at(-1)
    assert.ok(crashWrite && crashWrite.texSize[0] > 1, 'crumpled HSK1 car uploads 3D crash_field.rs displacement texture')
    const drawnCalls = []
    const usedPipes = []
    hs.record({ setPipeline(p) { usedPipes.push(p.label) }, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, drawIndexed: (...a) => drawnCalls.push(a) })
    assert.equal(drawnCalls.length, 3, 'intact cars batch per model/level and crumpled car draws with its crash_field.rs 3D texture on Early-Z solid')
    assert.ok(usedPipes.every((l) => l.startsWith('husk-lit-solid:')), `crumpled cars bind lit-solid Early-Z pipeline (got ${usedPipes.join(', ')})`)

    // Chase-cam (~5 m from center, ~2.8 m from bumper) stays strictly on Early-Z solid batch (#1557 M2),
    // while camera within 45 cm of the car's OBB switches cleanly to the dither-enabled carved pipeline.
    const chaseSaved = carList.rove.splice(0)
    const chaseCar = { key: 91, pos: [50, 0, 0], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [{ meshDrawn: false }] }
    carList.rove.push(chaseCar)
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    assert.equal(hs.prepare(input), true)
    assert.ok(hs.stats().solidDraws > 0 && hs.stats().carvedDraws === 0, 'chase-cam intact car at 5 m stays on Early-Z solid batch')
    chaseCar.pos = [24, 0, 0] // bumper at x = 2 cells (20 cm from eye [0, 0, 0]) -> inside VEHICLE_NEAR_FADE_START (4.5 cells)
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    assert.equal(hs.prepare(input), true)
    assert.ok(hs.stats().carvedDraws > 0, 'camera within 45 cm of car OBB routes to near-dither carved pipeline')
    carList.rove.splice(0, carList.rove.length, ...chaseSaved)

    // Adding a carved car with non-square coarseLive (h=4 != d=6) verifies [w, d, h] 3D upload layout & baseline-diff rim tagging.
    const [cw, ch, cd] = [8, 4, 6]
    const pristineCoarse = new Uint16Array(cw * ch * cd)
    for (let y = 1; y < 3; y++) for (let z = 1; z < 5; z++) for (let x = 1; x < 7; x++) pristineCoarse[(y * cd + z) * cw + x] = 12
    const carvedCoarse = pristineCoarse.slice()
    carvedCoarse[(1 * cd + 2) * cw + 3] = 0 // single crater cell in interior
    carList.rove.push({
      key: 4, pos: [120, 0, -5], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pRoveCleaved],
      planes: [[-1, 0, 0, 100]],
      coarseLive: { kinds: carvedCoarse, size: [cw, ch, cd], origin: [0, 0, 0], revision: 1, pristine: pristineCoarse, pristineSize: [cw, ch, cd] },
    })
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    assert.equal(pRoveCleaved.meshDrawn, true, 'cleaved/carved car stays on HSK1 mesh with zero voxel pop-back')
    assert.equal(hs.prepare(input), true)
    assert.ok(hs.stats().solidDraws > 0 && hs.stats().carvedDraws > 0, 'carved car activates carved pipeline alongside Early-Z solid batch')
    const occWrite = dev.texWrites.filter((w) => w.label === 'husk-occ-rove-4').at(-1)
    assert.ok(occWrite, 'coarse 10 cm occupancy uploaded for non-planar carved HSK1 car')
    assert.deepEqual(occWrite.texSize, [cw, cd, ch], '3D texture uses [w, d, h] matching y-z-x voxel array layout')
    assert.deepEqual(occWrite.size, [cw, cd, ch], 'writeTexture copy extent uses [w, d, h]')
    assert.deepEqual(occWrite.layout, { bytesPerRow: cw, rowsPerImage: cd }, 'writeTexture layout matches y-z-x stride')
    assert.equal(occWrite.bytes.byteLength, cw * cd * ch, 'uploaded byte count equals w * d * h')
    // Only cells bordering the removed pristine solid cell (3,1,2) get rim bits (face neighbors carry 2 | (faceMask << 2);
    // diagonal neighbors carry 3 | (diagMask << 2)); outer air-bordering cell (1,1,1) stays 1.
    assert.equal(occWrite.bytes[(1 * cd + 2) * cw + 2], 2 | (2 << 2), 'face neighbor (-X of carved hole) gets crater rim bit + +X carved-face mask')
    assert.equal(occWrite.bytes[(1 * cd + 1) * cw + 2], 3 | ((2 | 32) << 2), 'diagonal 26-connected neighbor of carved hole gets diagonal rim tag + direction mask')
    assert.equal(occWrite.bytes[(1 * cd + 1) * cw + 1], 1, 'outer air-bordering intact cell stays 1u (no false rim soot)')
    // Sparse diagonal-only shell (zero surviving face neighbors of removed cell) still tags its diagonal surviving neighbor.
    const sparsePristine = new Uint16Array(cw * ch * cd)
    sparsePristine[(1 * cd + 1) * cw + 2] = 12
    sparsePristine[(1 * cd + 2) * cw + 3] = 12
    const sparseCarved = sparsePristine.slice()
    sparseCarved[(1 * cd + 2) * cw + 3] = 0
    carList.rove.push({
      key: 7, pos: [60, 0, -20], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [{ meshDrawn: false }],
      coarseLive: { kinds: sparseCarved, size: [cw, ch, cd], origin: [0, 0, 0], revision: 1, pristine: sparsePristine, pristineSize: [cw, ch, cd] },
    })
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    hs.prepare(input)
    const sparseOcc = dev.texWrites.filter((w) => w.label === 'husk-occ-rove-7').at(-1)
    assert.ok(sparseOcc, 'sparse diagonal-only carved shell uploads occupancy')
    assert.equal(sparseOcc.bytes[(1 * cd + 1) * cw + 2], 3 | ((2 | 32) << 2), 'sparse diagonal-only surviving neighbor still gets diagonal rim tag + direction mask')
    carList.rove.pop()
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    hs.prepare(input)
    usedPipes.length = 0
    hs.record({ setPipeline(p) { usedPipes.push(p.label) }, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, drawIndexed() {} })
    assert.ok(usedPipes.some((l) => l.startsWith('husk-lit-solid:')) && usedPipes.some((l) => l.startsWith('husk-lit:')), 'record() binds both lit-solid and carved lit pipelines')

    // HSK1 LOD2 (Cascade 0) / LOD3 (Cascade 1) mesh shadow casting (#1141), including off-screen car behind camera and mid-range Cascade 1 car.
    const pBehind = { meshDrawn: false }
    const pMid = { meshDrawn: false }
    carList.rove.push({ key: 5, pos: [-80, 0, 0], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pBehind] })
    carList.rove.push({ key: 6, pos: [400, 0, 0], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], hide: [pMid] })
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    const mockShadows = {
      uniformBuffer: { label: 'mock-dyn-shadow-u' },
      stats: () => ({
        sunDir: [0, 1, 0],
        snappedOrigins: [[0, 0, 0], [0, 0, 0]],
        cascadeRadii: [220, 1100],
        cascade0Alone: 180,
      }),
    }
    const hasHuskShadows = hs.castShadows(mockShadows)
    assert.equal(hasHuskShadows, true, 'castShadows activates for HSK1 cars in Cascade 0/1')
    assert.ok((hs.stats().shadowCasters ?? 0) >= 5, 'off-screen car behind camera and mid-range car are included in shadow casters')
    // Shadow pipelines compile asynchronously. Record after the same warmup used at boot.
    await hs.warm('rgba16float')
    const shadowPipesC0 = []
    const shadowDrawsC0 = []
    hs.recordShadow({
      setPipeline(p) { shadowPipesC0.push(p.label) },
      setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {},
      drawIndexed(count, instances, firstIndex) { shadowDrawsC0.push({ count, instances, firstIndex }) },
    }, 0)
    const shadowPipesC1 = []
    const shadowDrawsC1 = []
    let boundGroup1 = ''
    hs.recordShadow({
      setPipeline(p) { shadowPipesC1.push(p.label) },
      setBindGroup(slot, bg) { if (slot === 1) boundGroup1 = bg?.label ?? '' },
      setVertexBuffer() {}, setIndexBuffer() {},
      drawIndexed(count, instances, firstIndex, _baseVertex, firstInstance) {
        shadowDrawsC1.push({ count, instances, firstIndex, firstInstance, group: boundGroup1 })
      },
    }, 1)
    assert.ok(shadowPipesC0.includes('husk-shadow-solid') && shadowPipesC0.includes('husk-shadow-carved'), 'Cascade 0 binds vertex-only husk-shadow-solid for intact/crumpled cars and husk-shadow-carved for carved car')
    assert.ok(shadowDrawsC0.some((d) => d.instances >= 2), 'intact HSK1 cars shadow-draw in an instanced batch')
    assert.ok(shadowPipesC1.includes('husk-shadow-solid') && !shadowPipesC1.includes('husk-shadow-carved'), 'Cascade 1 binds husk-shadow-solid only (near carved car skipped)')
    assert.equal(shadowDrawsC1.length, 1, 'Cascade 1 emits exactly one batch draw for the single mid-range Rove')
    assert.equal(shadowDrawsC1[0].instances, 1, 'Cascade 1 draws 1 instance (mid-range Rove)')
    assert.equal(shadowDrawsC1[0].firstInstance, 2, 'Cascade 1 draws mid-range Rove slot (after 2 intact C0 Rove cars), not Patrol (slot 0) or near cars')
    carList.rove.pop()
    carList.rove.pop()
    carList.rove.pop()

    // Repair clears damage count; skipping castShadows resets published shadow stats to 0; unload restores all voxel pieces.
    hitTracker.repairVehicle(42)
    hs.collectAll((id, out) => { out.length = 0; out.push(...(carList[id] ?? [])); return out }, cam, 1280, 720)
    assert.equal(hs.stats().shadowCasters, 0, 'collectAll clears published shadowCasters when dynamic shadows are skipped')
    assert.equal(hs.stats().shadowDraws, 0, 'collectAll clears published shadowDraws when dynamic shadows are skipped')
    assert.equal(pRoveHit.meshDrawn, true, 'repaired car stays on mesh')
    assert.equal(hs.stats().damaged, 0)
    assert.ok(hs.stats().pipelines >= 7, 'warm() pre-compiles solid and carved lit/glass/aux pipelines across turns')
    hs.unload()
    assert.equal(pRoveOk.meshDrawn, false)
    assert.equal(pRoveHit.meshDrawn, false)
    assert.equal(pPatrolOk.meshDrawn, false)
    ok('husk-street non-GPU runtime test: phone >30 MB rejection + destroy, <=1 upload slice/frame, unified mesh damage + Early-Z split + carved routing + unload')

    // 4. On a page, textures are decoded in the decode worker (#961): Chrome makes a resized ImageBitmap on the thread
    // that asks, and a 2K map's mips held the page's thread ~400 ms over a three-car load. The page's own
    // `createImageBitmap` is never called; a worker that fails hands its textures back to the page's thread, and the
    // load still finishes.
    const decodeRun = async (mode) => {
      let onThread = 0, closed = 0
      const asks = []
      const prevDoc = globalThis.document, prevWorker = globalThis.Worker, prevCib = globalThis.createImageBitmap
      globalThis.createImageBitmap = async (_src, opts) => { onThread++; return { width: opts?.resizeWidth ?? 16, height: opts?.resizeHeight ?? 16, close() {} } }
      globalThis.document = { createElement: () => ({ getContext: () => null }) }
      globalThis.Worker = class {
        constructor(url) { assert.match(String(url), /husk-decode\.ts$/, 'the worker is husk-decode.ts') }
        postMessage(m, transfer) {
          asks.push(m)
          assert.ok(transfer?.[0] === m.bytes && m.bytes instanceof ArrayBuffer, 'the PNG bytes are a transferred copy, not the pack')
          setTimeout(() => {
            if (mode === 'die') { this.onerror?.({ preventDefault() {} }); return }
            if (mode === 'reply-error') { this.onmessage?.({ data: { id: m.id, error: 'the worker could not decode it' } }); return }
            for (let level = m.mips - 1; level >= 0; level--) this.onmessage?.({ data: { id: m.id, level, bitmap: { width: 16 >> level || 1, height: 16 >> level || 1, close() { closed++ } }, ...(level === 0 && m.refLum ? { refLum: 0.2 } : {}) } })
            // Dying after the last mip but before `done`: the texture is whole and must not be decoded again.
            if (mode === 'die-after') { this.onerror?.({ preventDefault() {} }); return }
            this.onmessage?.({ data: { id: m.id, done: true } })
          }, 0)
        }
        terminate() {}
      }
      try {
        const d2 = makeFakeDevice()
        const hs2 = createHuskStreet(d2, ['rove'], { variant: 'phone' })
        await hs2.loadModel('rove', '/p3.phone.bin')
        for (let f = 0; f < 200 && hs2.stats().uploadQueueBytes > 0; f++) { hs2.prepare(input); await new Promise((r) => setTimeout(r, 0)) }
        await hs2.whenReady()
        const queue = hs2.stats().uploadQueueBytes, decodes = hs2.stats().decodes
        hs2.unload()
        return { onThread, asks, decodes, queue, closed }
      } finally {
        globalThis.document = prevDoc; globalThis.Worker = prevWorker; globalThis.createImageBitmap = prevCib
      }
    }
    const inWorker = await decodeRun('ok')
    assert.equal(inWorker.onThread, 0, 'no createImageBitmap on the page\'s thread when the decode worker runs')
    assert.ok(inWorker.asks.length >= 2 && inWorker.decodes?.worker === inWorker.asks.length && inWorker.decodes.thread === 0, `every texture went to the worker (${JSON.stringify(inWorker.decodes)})`)
    const died = await decodeRun('die')
    assert.ok(died.onThread > 0 && died.decodes?.fellBack > 0 && died.decodes.thread >= died.decodes.fellBack, `a failed worker hands its textures back to the page's thread and the load finishes (${JSON.stringify(died.decodes)})`)
    const replyError = await decodeRun('reply-error')
    assert.ok(replyError.queue === 0 && replyError.decodes?.fellBack === replyError.asks.length && replyError.decodes.thread === replyError.asks.length, `a texture the worker reports it could not decode is decoded once on the page's thread and the load finishes (${JSON.stringify(replyError.decodes)})`)
    const diedAfter = await decodeRun('die-after')
    assert.ok(diedAfter.decodes?.fellBack === 0 && diedAfter.decodes.worker === 1 && diedAfter.decodes.thread === 1 && diedAfter.queue === 0, `a worker that dies after a texture's last mip does not decode it again (only the next texture goes to the page's thread) and leaves no bytes queued (${JSON.stringify(diedAfter)})`)
    ok('husk textures decode off the page\'s thread, with a page-thread fallback when the worker fails')

    // 5. Replacing a model mid-upload (both while begin() is pending and after stepping a band) rejects the old
    //    whenModelReady() waiter with AbortError instead of stranding it (#976 review).
    const d3 = makeFakeDevice()
    const hs3 = createHuskStreet(d3, ['rove'], { variant: 'phone' })
    await hs3.loadModel('rove', '/p1.phone.bin')
    const pPending = hs3.whenModelReady('rove')
    hs3.prepare(input) // begins upload without draining
    await hs3.loadModel('rove', '/p1.phone.bin') // replace while begin() is pending
    await assert.rejects(pPending, (e) => e?.name === 'AbortError', 'replacing a model while upload is pending rejects prior whenModelReady with AbortError')
    const pBand = hs3.whenModelReady('rove')
    hs3.prepare(input)
    await new Promise((r) => setTimeout(r, 0))
    hs3.prepare(input) // step one band
    await hs3.loadModel('rove', '/p1.phone.bin') // replace mid-upload
    await assert.rejects(pBand, (e) => e?.name === 'AbortError', 'replacing a model after stepping a band rejects prior whenModelReady with AbortError')
    // #1644: an already visible fleet car upgrades when its phone pack reaches the GPU.
    hs3.preloadFleetLod2(['suv'])
    const parked = { ...carList.rove[0], key: -2, pos: [42, 2, 0], hide: [] }
    const collectParked = () => {
      const slot = hs3.hasFullPackReady('rove') ? 'rove' : huskCar.fleetLod2SlotName('suv')
      hs3.collectAll(id => id === slot ? [parked] : [], cam, 440, 764)
      assert.equal(hs3.stats().drawn, 1)
      return hs3.stats().byLevel
    }
    assert.equal(collectParked()[2], 1, 'pending HSK1 upload uses the preloaded fleet')
    for (let f = 0; f < 200 && hs3.stats().uploadQueueBytes > 0; f++) { hs3.prepare(input); await new Promise((r) => setTimeout(r, 0)) }
    await hs3.whenModelReady('rove')
    assert.equal(collectParked()[1], 1, 'the parked car at 4.2 m takes the full phone pack at LOD1')
    assert.ok(hs3.demoteToLod2('rove'))
    assert.equal(collectParked()[2], 1, 'memory pressure returns the same car to the fleet')
    ok('parked car at 4.2 m: fleet to HSK1 LOD1 on phone and back')
    hs3.unload()
    ok('replacing a husk model mid-upload rejects prior whenModelReady with AbortError instead of stranding it')

    // 6. #1924 P9b: fleet:* -> full pack handoff waits for L3+ so street cars never flicker 3 -> 4 -> 3 on L4-only upload.
    const d4 = makeFakeDevice()
    const hs4 = createHuskStreet(d4, ['rove'], { variant: 'phone' })
    hs4.preloadFleetLod2(['suv'])
    await hs4.loadModel('rove', '/p1.phone.bin')
    const handoffInput = {
      ...input,
      tubeLights: d4.createBuffer({ label: 'tubes', size: 64 }),
      knobs: d4.createBuffer({ label: 'knobs', size: 64 }),
      world: { globals: d4.createBuffer({ label: 'g', size: 64 }), sunMap: {}, localLights: d4.createBuffer({ label: 'll', size: 64 }) },
    }
    const midStreetCar = { ...carList.rove[0], key: -10, pos: [1000, 2, 0], hide: [] } // ~100 m -> ~34 px -> planned L3
    const nearStreetCar = { ...carList.rove[0], key: -11, pos: [120, 2, 0], hide: [] } // 12 m -> ~283 px -> planned L1
    const drawnLevelOf = (car) => {
      const slot = hs4.hasFullPackReady('rove') ? 'rove' : huskCar.fleetLod2SlotName('suv')
      hs4.collectAll(id => id === slot ? [car] : [], cam, 1280, 720)
      assert.equal(hs4.stats().drawn, 1)
      return hs4.stats().byLevel.findIndex(n => n === 1)
    }
    const midHistory = []
    const nearHistory = []
    let sawL4Only = false
    let sawL3Ready = false
    for (let f = 0; f < 160; f++) {
      const ready = hs4.stats().models.rove.levelsReady
      const full = hs4.hasFullPackReady('rove', false)
      if (ready[4] && !ready[3]) {
        sawL4Only = true
        assert.equal(full, false, 'hasFullPackReady(model, false) stays false while only L4 is uploaded')
      }
      if (ready[3] && !ready[1]) {
        sawL3Ready = true
        assert.equal(full, true, 'hasFullPackReady(model, false) flips true as soon as L3 finishes uploading')
        assert.equal(hs4.hasFullPackReady('rove', true), false, 'allLevels still waits for finer levels')
      }
      midHistory.push(drawnLevelOf(midStreetCar))
      nearHistory.push(drawnLevelOf(nearStreetCar))
      if (hs4.stats().uploadQueueBytes === 0) break
      hs4.prepare(handoffInput)
      await new Promise((r) => setTimeout(r, 0))
    }
    assert.ok(sawL4Only, 'sliced upload exercised the L4-only intermediate state')
    assert.ok(sawL3Ready, 'sliced upload exercised the L3-ready intermediate state')
    assert.equal(midHistory[0], 3, 'mid-distance street car starts at L3 on preloaded fleet:*')
    assert.equal(midHistory[midHistory.length - 1], 3, 'mid-distance street car finishes at L3 on full pack')
    assert.ok(!midHistory.includes(4), `mid-distance street car never dips to L4 during fleet:* -> full handoff (history: ${midHistory.join('->')})`)
    assert.ok(!nearHistory.includes(4), `nearby street car never dips to L4 during fleet:* -> full handoff (history: ${nearHistory.join('->')})`)
    hs4.unload()

    // Synthetic pack with only L4 still reports ready once L4 uploads (never hangs).
    const d5 = makeFakeDevice()
    const hs5 = createHuskStreet(d5, ['rove'], { variant: 'phone' })
    await hs5.loadModel('rove', '/l4-only.bin')
    assert.equal(hs5.hasFullPackReady('rove', false), false, 'L4-only synthetic pack starts unready before upload')
    for (let f = 0; f < 60 && !hs5.hasFullPackReady('rove', false); f++) {
      hs5.tickUploads(1)
      await new Promise((r) => setTimeout(r, 0))
    }
    assert.equal(hs5.hasFullPackReady('rove', false), true, 'L4-only synthetic pack falls back cleanly once L4 uploads')
    hs5.unload()
    ok('fleet:* -> full pack handoff waits for L3+ (zero 3 -> 4 -> 3 flicker) with safe L4-only synthetic fallback (#1924)')
  } finally {
    Object.assign(globalThis, prevGlobals)
  }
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
  // Shipped packs (`realm.husk`, written by `sf/build.mjs --husk` / `--husk-dir`): auto-enabled by variant, kill-switchable.
  const shipped = [{ id: 'rove', desktop: true, phone: true }, { id: 'patrol', desktop: true, phone: false }, { id: 'furia', desktop: false, phone: true }, { id: '../evil', desktop: true, phone: true }]
  assert.deepEqual(huskStreetModels(new URLSearchParams(''), [], shipped, 'desktop'), [{ id: 'rove', pack: 'rove', enabled: true }, { id: 'patrol', pack: 'patrol', enabled: true }], 'desktop auto-enables shipped desktop packs')
  assert.deepEqual(huskStreetModels(new URLSearchParams(''), [], shipped, 'phone'), [{ id: 'rove', pack: 'rove', enabled: true }, { id: 'furia', pack: 'furia', enabled: true }], 'phone auto-enables only models with a shipped .phone.bin (zero 404s)')
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=0'), [], shipped, 'desktop'), [], 'huskCars=0 disables shipped realm.husk packs')
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCar=0'), [], shipped, 'phone'), [], 'huskCar=0 disables shipped realm.husk packs')
  assert.deepEqual(huskStreetModels(new URLSearchParams(''), [{ id: 'rove', enabled: false }], shipped, 'desktop'), [{ id: 'patrol', pack: 'patrol', enabled: true }], 'defaults enabled:false opts a model out of realm.husk')

  assert.equal(huskVariantFor(new URLSearchParams(''), false, 'desktop'), 'desktop')
  assert.equal(huskVariantFor(new URLSearchParams(''), true, 'desktop'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams(''), false, 'phone'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams('huskVariant=phone'), false, 'desktop'), 'phone')
  assert.equal(huskVariantFor(new URLSearchParams('huskVariant=desktop'), true, 'phone'), 'desktop')
  assert.deepEqual(huskPackUrls('rove', 'desktop'), ['husk/rove.bin', '/workbench/asset/husk/rove.bin'])
  assert.deepEqual(huskPackUrls('rove', 'phone'), ['husk/rove.phone.bin', '/workbench/asset/husk/rove.phone.bin'])
  assert.equal(huskPack.HUSK_PHONE_MAX_BYTES, huskCar.HUSK_PHONE_MAX_BYTES, 'single owner for HUSK_PHONE_MAX_BYTES')

  const read = (p) => readSource(join(here, p), 'utf8')
  const boot = read('../games/voxels-world/places/sf/main/tier2.ts') + '\n' + read('../games/voxels-world/places/sf/main/tier2-husk-residency.ts'), loop = read('../games/voxels-world/places/sf/main/frame-loop.ts'), overlays = read('../games/voxels-world/places/sf/main/frame-overlays.ts'), pass = read('page/husk-street.ts'), streetSrc = read('../kits/open-world/street/models-render.ts') + '\n' + read('../kits/open-world/street/traffic-system.ts') + '\n' + read('../kits/open-world/street/traffic-wake.ts'), piecesSrc = read('page/pieces.ts'), sceneSrc = read('../games/voxels-world/places/sf/main/frame-scene.ts')
  assert.match(piecesSrc, /if \(!piece\.cell \|\| !piece\.count \|\| piece\.ghost \|\| piece\.meshDrawn \|\| piece\.sbvDrawn \|\| piece\.hero\) continue/, 'pieces.castShadows skips mesh-drawn HSK1 and HMS1 hero cars (zero voxel shadow fallback, #1141)')
  assert.match(sceneSrc, /heroRef\.castShadows\(dynShadows, heroShadowCastersScratch\)/, 'frame-scene wires HMS1 mesh LOD shadow casters')
  assert.match(sceneSrc, /huskActive\?\.castShadows\?\.\(dynShadows\)/, 'frame-scene wires HSK1 LOD2/L3 mesh shadow casters')
  for (const [name, src] of [['tier2', boot], ['frame-loop', loop], ['frame-overlays', overlays]]) {
    const statics = src.split('\n').filter((l) => /from '[^']*\/husk-street\.ts'/.test(l))
    assert.ok(statics.every((l) => l.startsWith('import type ')), `${name} imports the street pass by type only`)
  }
  assert.equal([...boot.matchAll(/import\('[^']*\/husk-street\.ts'\)/g)].length, 1, 'tier2 imports the street pass in one place, lazily')
  assert.match(boot, /const fleetInfo = hs\.preloadFleetLod2\(\)\n\s+setHuskStreet\(hs\)/, 'tier2 preloads the LOD2/LOD3 polygon fleet and sets huskStreet immediately at boot (#1612)')
  assert.match(boot, /if \(!huskModels\.length\) return/, 'full HSK1 packs stream only when ?huskCar=, ?huskCars=, HUSK_STREET_MODELS or LOCAL.husk asks')
  assert.match(loop, /const husk = huskStreet\(\)\n\s+if \(to && husk\) \{\n\s+if \(off\.has\('husk'\)\) \{\n\s+husk\.clear\?\.\(\)\n\s+\} else \{\n\s+streetLifeForHusk = streetLife \?\? null\n\s+aliveForHusk = ph\?\.alive \?\? null\n\s+try \{ husk\.collectAll\(collectHuskCars, v, to\.size\[0\], to\.size\[1\]\) \} finally \{ streetLifeForHusk = null; aliveForHusk = null \}/, 'nothing is collected without the pass or with off.husk, and streetLifeForHusk / aliveForHusk are cleared immediately')
  assert.match(streetSrc, /husk\?\.lampAtFor\(c\.model\.id\) \?\? null/, 'street.ts resolves per-model lamp offsets for every loaded husk model')
  assert.match(streetSrc, /if \(husk && husk\.names\.includes\(m\.id\)\) \{[\s\S]*?const fullReady = husk\.hasFullPackReady \? husk\.hasFullPackReady\(m\.id\) : true[\s\S]*?meshWheelList\.push\(/, 'street.ts meshCars skips HMS1 double-draw when HSK1 owns a model and keeps 3D wheels active during HSK1 streaming')
  assert.match(streetSrc, /const huskModel = isHuskModel\(m\.id\)\n\s+if \(!huskModel && m\.heroMesh\) \{/, 'street.ts wake skips HMS1 hero mount when HSK1 owns a model (wakes on 10 cm coarse core)')
  assert.match(overlays, /if \(p\.hero && p\.cell > 0 && !huskOwns\?\.ownsPiece\?\.\(p\)\) heroPiecesScratch\.push\(p\)/, 'frame-overlays skips HMS1 hero draw for any woken piece claimed by HSK1 (zero double-draw on wake-before-load)')
  assert.match(overlays, /if \(husk && !indoors && !podiumActive && !off\.has\('husk'\)\) \{/, 'nothing is prepared without the pass')
  assert.match(overlays, /if \(drawHusk && husk\) husk\.record\(pass\)/)
  assert.match(overlays, /if \(drawHusk && husk\) husk\.recordGlass\(tail\)/)
  assert.match(overlays, /const runOverlayAux = taaActive && overlayAuxNeeded && !off\.has\('heroAux'\)/)
  assert.match(overlays, /const drawHuskAux = Boolean\(runOverlayAux && drawHusk && husk\)[\s\S]*if \(drawHuskAux && husk\) \{/)
  assert.match(pass, /function prepare\(input: HuskStreetInput\): boolean \{\n\s+active = null\n[\s\S]*?stepUploads\(\)\n\s+if \(!totalVisible\) return false/, 'prepare draws nothing without a visible car')
  assert.match(pass, /record\(pass\) \{\n\s+if \(!active\) return/, 'record draws nothing without a prepared frame')
  const playFeatSrc = read('../games/voxels-world/places/sf/main/play-features.ts')
  const localUiSrc = read('../games/voxels-world/places/sf/main/local-ui.ts')
  const residency = read('../games/voxels-world/places/sf/main/tier2-husk-residency.ts')
  assert.match(residency, /if \(opaqueLoaderUp\(\)\) hs\.tickUploads\?\.\(16\)/, 'the starter waiter must not add a second upload pump during arrival')
  const loader = residency.split('function opaqueLoaderUp()')[1].split('\n}')[0]
  assert.doesNotMatch(loader, /arriving/, 'the visible dive cannot authorize a burst')
  assert.match(loader, /!el\.classList\.contains\('done'\) && !el\.classList\.contains\('failed'\)/)
  assert.match(loop, /huskStreet\(\)\?\.tickUploads\?\.\(16\)/, 'frame-loop drains HSK1 uploads behind the loading cover (#1645)')
  assert.match(loop, /huskStreet\(\)\?\.tickUploads\?\.\(1\)/, 'frame-loop drains HSK1 uploads during overhead arrival map dive (#1645)')
  assert.match(boot, /getEye:\s*\(\)\s*=>\s*camera\.ahead \?\? camera\.view\(\)\.eye/, 'tier2 aims HSK1 residency demand at camera.ahead during arrival and releases cleanly to camera.view().eye after landing (#1645)')
  assert.match(playFeatSrc, /if \(thing\.hero \|\| thing\.husk\) await waitForOpeningCar\(alive, thing\)/, 'opening car spawn waits for HSK1 Factory pack readiness before drive handoff (#1645)')
  assert.match(localUiSrc, /if \(thing\?\.husk\) await waitForHuskModelReady\(thing\.husk\.id\)/, 'arrival car restore waits for player HSK1 pack readiness behind cover (#1645)')
  ok('multi-model switches, phone variant selection, off-by-default lazy wiring, and #1645 close-range preload wiring verified')
}

// ── Unbounded upload budget (`Infinity`, used by workbench `load()`) must not mask to 0 (`Infinity & ~3 === 0`) ──
{
  assert.equal(huskChunkBytes(6_000_000, Infinity), 6_000_000, 'Infinity uploads the whole chunk, not 4 bytes per tick')
  assert.equal(huskChunkBytes(6_000_000, 2 ** 31), 6_000_000, '2^31 finite budget does not wrap via 32-bit bitwise ops')
  assert.equal(huskChunkBytes(6_000_000, 65_539), 65_536, 'finite budgets align down to 4 bytes')
  assert.equal(huskChunkBytes(6_000_000, 2), 4, 'tiny budgets clamp to 4 bytes')
  assert.equal(huskChunkBytes(12, 65_536), 12, 'small chunks are not over-read')
  ok('huskChunkBytes handles Infinity without 32-bit bitmask underflow and 4-byte aligns finite budgets')
}

// ── Driver door animation math, range filtering & street pass wiring (#1409) ──
{
  const { HUSK_ANIM_BODY, HUSK_ANIM_DOOR_FL, HUSK_DOOR_OPEN_EPS, huskCarHasOpenDoor, huskDoorModelMatrix } = huskCar
  const { HERO_PART_ID } = await import('../page/hero-limits.mjs')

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
  const passSrc = read('page/husk-street.ts'), streetSrc = read('../kits/open-world/street/models-render.ts'), livingSrc = read('../kits/vehicles/living/heard.ts')
  assert.match(passSrc, /if \(!huskCarNeedsCarved\(p\.car\) && !huskCarHasHiddenRanges\(p\.car\) && !ce && !doors\) m\.batchedByLevel\[p\.level\]\+\+/, 'closed intact cars keep 1-call instanced batching')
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
  ok('both front doors swing independently with their previous poses, shattered glass and detached panels, closed batching unaffected')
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
