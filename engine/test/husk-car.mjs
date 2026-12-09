// A generated car drawn as its mesh on the street (#961, page/husk-car.ts): the model matrix built from a vehicle's
// pose puts the pack's wheel centres on the record's wheels, where wheels.ts draws them, at several headings and on a
// slope, and a wrong frame conversion fails. The street path stays off until `?huskCar=` asks. No GPU.
//
//   node test/husk-car.mjs   a synthetic manifest always; the real pair too when VW_HUSK_RECORD (a record from
//                            sf/bake-mesh.mjs --wheels) and VW_HUSK_PACK (its HSK1 pack from the same manifest) are set

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUSK_UNIT, huskCarParam, huskModelMatrix, transformPoint } from '../page/husk-car.ts'
import { GLASS_WGSL, HUSK_WORLD_WGSL } from '../page/husk-view.ts'
import { LIT_NO_WORLD_WGSL, LIT_WGSL, LIT_WORDS } from '../page/oracle-glb.ts'
import { decodeHuskPack, huskWheels } from '../sf/husk-pack.mjs'
import { manifestFloorMm, manifestWheelCells, readWheelManifest } from '../sf/wheel-manifest.mjs'

const ok = (name) => console.log(`  ok   ${name}`)
const here = new URL('..', import.meta.url).pathname
/** Body cells (10 cm): a centimetre off is the most a wheel may sit from its arch. */
const TOLERANCE = 0.1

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
  const read = (p) => readFileSync(join(here, p), 'utf8')
  const view = read('page/husk-view.ts'), pass = read('page/husk-street.ts'), overlays = read('page/main/frame-overlays.ts'), boot = read('page/main/stage-boot.ts')
  const shader = LIT_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL
  // The shader's group 1 and the layout's entries agree, binding for binding.
  const bound = [...shader.matchAll(/@group\(1\) @binding\((\d)\) var(<uniform>)? (\w+): ([\w<>]+);/g)].map((m) => [Number(m[1]), m[3], m[4]])
  assert.deepEqual(bound, [[0, 'g', 'Globals'], [1, 'sunMap', 'texture_2d_array<f32>'], [2, 'localLights', 'LocalLights']], 'group 1 binds the march globals, the sun maps and the local lights')
  assert.match(view, /bindGroupLayouts: \[bindLayout, worldLayout\]/, 'the mesh pipelines carry group 1')
  assert.match(view, /label: 'husk-world-bgl',\n\s+entries: \[\n\s+\{ binding: 0, [^\n]*buffer: \{ type: 'uniform' \} \},\n\s+\{ binding: 1, [^\n]*sampleType: 'unfilterable-float', viewDimension: '2d-array' \} \},\n\s+\{ binding: 2, [^\n]*buffer: \{ type: 'uniform' \} \},/, 'the layout matches what the shader declares')
  assert.match(view, /code: LIT_WGSL \+ HUSK_WORLD_WGSL \+ GLASS_WGSL/, 'the mesh module is built with the world hooks')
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
  const march = read('page/march.ts'), lightsMain = read('page/main/local-lights.ts')
  assert.match(march, /const anchor = view\.eye\.map\(\(v\) => Math\.floor\(v \/ SIDE\) \* SIDE\)/, 'the march anchors at SIDE')
  assert.match(read('page/world.ts'), /export const SIDE = 64\n/, 'SIDE is the 64 cells the mesh passes anchor at')
  assert.match(lightsMain, /const ancX = Math\.floor\(v\.eye\[0\] \/ SIDE\) \* SIDE/, 'the light buffer is anchored as the march is')
  // The paint and the glass both use the hooks: the sun's direct light through the shadow, the local lights added.
  assert.match(LIT_WGSL, /let sunSeen = litSunSeen\(in\.world,[^\n]*\n[\s\S]*let sunIrrad = solar \* studio \* sunSeen;/, 'paint: the direct sun is shadowed per pixel')
  assert.match(LIT_WGSL, /let localLit = litLocal\([^\n]*\n\s+return diffuse \+ coatTerm \+ env \+ localLit \+ litLampGlow\(mask\) \* exposure;/, 'paint: local lights are added')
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
  assert.match(pass, /function draw\([^)]*\) \{\n\s+if \(!loaded \|\| !active\) return\n\s+pass\.setBindGroup\(1, active\.world\)/)
  assert.doesNotMatch(pass, /words\[75\]|huskSunlit|litAim/, 'no whole-car sun dimming')
  assert.match(overlays, /h\.world = \{ globals: march\.globals, sunMap: march\.sun\.all, localLights: march\.localLights\.buffer \}/)
  assert.match(boot, /createHuskView\(device, \(\) => \(\{ globals: march\.globals, sunMap: march\.sun\.all, localLights: march\.localLights\.buffer \}\)/)
  ok('the world\'s light on the mesh: group 1 binds the sun maps and local lights, paint and glass read them through the engine\'s own sunlit and evalLocalLights, no whole-car dim')
}

// ── The wheels take the world's sun shadow, and the mesh the world's ambient (#948, third round) ──
// Before, wheels.ts lit its tyres and rims by the sun everywhere: in a building's shadow the body darkened and its wheels
// stayed sunlit. And the mesh's ambient was the overlay's flat fill alone: at night its door read a fifth of the voxel
// car's, which also takes the night's fill, the street's bounce and the room light (march.ts \`ambientLight\`).
{
  const read = (p) => readFileSync(join(here, p), 'utf8')
  const { WHEELS_WGSL } = await import('../page/wheels.ts')
  const src = read('page/wheels.ts')
  assert.match(WHEELS_WGSL, /@group\(1\) @binding\(0\) var<uniform> g: Globals;\n@group\(1\) @binding\(1\) var sunMap: texture_2d_array<f32>;/, 'wheels: group 1 binds the march globals and sun maps')
  assert.equal([...WHEELS_WGSL.matchAll(/\bfn sunlit\(/g)].length, 1, 'wheels: the engine\'s own sunlit, once')
  assert.match(WHEELS_WGSL, /let sunny = sunlit\(in\.seen \+ u\.eye, n, 0u\);[^\n]*\n\s+let sunCol = [^\n]*\* sunSeen;/, 'wheels: the sun on the wheel is shadowed per pixel, in the anchor frame')
  assert.match(src, /bindGroupLayouts: \[bindLayout, worldLayout\]/, 'wheels: the pipelines carry group 1')
  assert.match(src, /pass\.setBindGroup\(1, worldGroup\(\)\)/, 'wheels: group 1 is bound when drawn')
  for (const f of ['page/main/pipelines.ts', 'page/main/tier2.ts']) assert.match(read(f), /world: \(\) => \(\{ globals: march\.globals, sunMap: march\.sun\.all \}\)/, `${f} hands the wheels the march's sun maps`)
  assert.match(HUSK_WORLD_WGSL, /fn litAmbient\([^)]*\) -> vec3f \{\n\s+return ambientLight\(/, 'mesh: the ambient hook is the engine\'s own ambientLight')
  assert.match(LIT_WGSL, /let amb = litAmbient\(n, v, nl \* sunSeen, l, u\.ambient\.rgb\)/, 'paint: the ambient comes through the hook')
  assert.match(GLASS_WGSL, /let amb = litAmbient\(n, v, nl, l, u\.ambient\.rgb\)/, 'glass: the ambient comes through the hook')
  assert.match(LIT_NO_WORLD_WGSL, /fn litAmbient\([^)]*\) -> vec3f \{ return fallback; \}/, 'source view: the flat ambient as before')
  ok('the wheels read the sun maps through the engine\'s own sunlit; the mesh car\'s ambient is march.ts ambientLight')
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

// ── Off by default: nothing imported, fetched or drawn until `?huskCar=` ──
{
  assert.equal(huskCarParam(new URLSearchParams('')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=0')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=../x')), null)
  assert.equal(huskCarParam(new URLSearchParams('huskCar=huskrove')), 'huskrove')
  const read = (p) => readFileSync(join(here, p), 'utf8')
  const boot = read('page/main/tier2.ts'), loop = read('page/main/frame-loop.ts'), overlays = read('page/main/frame-overlays.ts'), pass = read('page/husk-street.ts')
  for (const [name, src] of [['tier2', boot], ['frame-loop', loop], ['frame-overlays', overlays]]) {
    const statics = src.split('\n').filter((l) => /from '\.\.\/husk-street\.ts'/.test(l))
    assert.ok(statics.every((l) => l.startsWith('import type ')), `${name} imports the street pass by type only`)
  }
  assert.equal([...boot.matchAll(/import\('\.\.\/husk-street\.ts'\)/g)].length, 1, 'tier2 imports the street pass in one place, lazily')
  assert.match(boot, /const huskCar = huskCarParam\(query\)\n\s+if \(huskCar\) \{/, 'only when ?huskCar= asks')
  assert.match(boot, /if \(!load\) return\n\s+setHuskStreet\(hs\)/, 'the slot is set only once a pack has loaded')
  assert.match(loop, /const husk = huskStreet\(\)\n\s+if \(husk && streetLife\) husk\.collect/, 'nothing is collected (or hidden) without the pass')
  assert.match(overlays, /if \(husk && !indoors && !podiumActive && !off\.has\('husk'\)\) \{/, 'nothing is prepared without the pass')
  assert.match(overlays, /if \(drawHusk && husk\) husk\.record\(pass\)/)
  assert.match(overlays, /if \(drawHusk && husk\) husk\.recordGlass\(tail\)/)
  assert.match(overlays, /if \(drawHusk && husk && taaActive\) \{/)
  assert.match(pass, /function prepare\(input: HuskStreetInput\): boolean \{\n\s+active = null\n\s+if \(!loaded \|\| !shown\.length\) return false/, 'prepare draws nothing without a pack or a car')
  assert.match(pass, /record\(pass\) \{\n\s+if \(!active\) return/, 'record draws nothing without a prepared frame')
  ok('off by default: the street pass is imported only by ?huskCar=, hides and draws nothing until its pack has loaded')
}
