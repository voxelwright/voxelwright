// Check the Marconi as drawn, including the reduced meshes in the shipping pack.
//   node engine/test/marconi-3.mjs [directory of release cars or loose packages]
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runDriverFitCheck } from '../factory/sculpt/sf-verify.mjs'
import { SCULPTED_BONE, SCULPTED_VERTEX_STRIDE, decodeSculptedGlb, decodeSculptedVlod } from '../page/sculpted-car-decode.ts'
import { getSculptedCarManifest } from '../page/sculpted-car-manifest.ts'
import { parseGlb } from '../sf/source-fair.mjs'
import { resolvePortraitTarget } from '../sf/valet-podium.mjs'

const { materials, rig, cabin, door, wheelbaseMeters } = getSculptedCarManifest('saloon')
const corners = ['FL', 'FR', 'RL', 'RR']
const pin = JSON.parse(readFileSync(new URL('../sf/pilot/current.json', import.meta.url)))
const assets = process.argv[2] ?? join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')
const near = (x, target, tolerance, label) => assert.ok(Math.abs(x - target) <= tolerance,
  `${label} expected ${target} ± ${tolerance}, got ${x}`)

function driver(bytes) {
  const { json } = parseGlb(bytes)
  function pivot(node) {
    const part = json.nodes.find(n => n.name === node)
    return { node, pivot: part.translation, axis: part.extras?.axis }
  }
  const all = fn => Object.fromEntries(corners.map(c => [c.toLowerCase(), fn(c)]))
  const pedal = (name, maxTravelRad) => ({ ...pivot('Cabin.Pedal.' + name), maxTravelRad,
    materials: ['Interior.SoftBlackRubber.Smooth', 'Interior.HairlineSatin.Smooth'] })
  const fit = runDriverFitCheck(bytes, {
    id: 'saloon', axes: { forward: '+X', up: '+Y', right: '+Z' },
    driver: { seatHip: [0, 0.51, -0.39], animOrigin: cabin.seatOffsetMeters, eye: cabin.eyeMeters,
      cabinHeightMeters: cabin.ceilHeightCells / 10, cabinHalfWidthMeters: cabin.halfWidthCells / 10 },
    steering: { ...pivot('Cabin.Steering'), radiusMeters: cabin.steeringWheel.radiusMeters,
      rimMaterials: ['Interior.SteeringHide'], gripOffsetMeters: 0, gripAngleRad: cabin.steeringWheel.baseAngleRad },
    pedals: { accelerator: pedal('Accelerator', rig.accelTravelRad), brake: pedal('Brake', rig.brakeTravelRad) },
    roof: { node: 'Interior.Salon', materials: ['Interior.LimestoneHeadliner.Smooth'] },
    doors: all(c => ({ ...pivot('Door_' + c), axis: [0, 1, 0], openRadians: door.defaultOpenDegrees * Math.PI / 180 })),
    wheels: all(c => ({ ...pivot('Wheel_' + c), radiusMeters: c[0] === 'F' ? 0.3565 : 0.3531 })),
  })
  assert.ok(fit.ok, JSON.stringify([fit.specErrors, fit.failures]))
  assert.ok(fit.metricsMm.headToRoofClearanceMm > 50, 'driver needs headroom')
}

// Sample the outboard sheet of paint at a given station, in millimetres.
// Intersect actual triangles so a long chord cutting across the rolled lip fails.
function section(sheet, x, side) {
  const column = sheet.filter(([a, b, c]) => side * a[2] > 770 &&
    Math.min(a[0], b[0], c[0]) <= x && Math.max(a[0], b[0], c[0]) >= x)
  return y => {
    let width = 0
    for (const [a, b, c] of column) {
      const dx = b[0] - a[0], dy = b[1] - a[1], ex = c[0] - a[0], ey = c[1] - a[1]
      const area = dx * ey - dy * ex
      if (Math.abs(area) < 1e-7) continue
      const u = ((x - a[0]) * ey - (y - a[1]) * ex) / area
      const v = (dx * (y - a[1]) - dy * (x - a[0])) / area
      if (Math.min(u, v, 1 - u - v) < -1e-6) continue
      width = Math.max(width, side * (a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2])))
    }
    return width
  }
}

function arches(sheet, level) {
  for (const [hub, lip, halfWidth] of [[1484.75, 767, 923], [-1365, 761, 933]]) {
    for (const side of [-1, 1]) for (const dx of [-195, -95, 0, 95, 195]) {
      const width = section(sheet, hub + dx, side)
      const label = `L${level} arch x=${hub + dx} side=${side}`
      const y = lip - (dx === 0 ? 0 : Math.abs(dx) === 95 ? 10.5 : 46.5)
      const tolerance = [2, 3, 6, 14, 40][level]
      assert.ok(width(y - tolerance) < 805 && width(y + tolerance) > 860, label + ' opening')
      if (level > 2) continue
      if (dx === 0) near(width(y + 35), halfWidth, 5, label + ' crown')
      // From the rolled edge to the shoulder each section turns inward once.
      // A second outward turn gives the false crease visible over both wheels.
      let previous = width(y + 6), tangent = Infinity
      for (let h = 16; h <= 86; h += 10) {
        const w = width(y + h)
        assert.ok(w > 840, label + ' broken seam')
        const slope = Math.atan2(w - previous, 10) * 180 / Math.PI
        assert.ok(slope - tangent < [4, 7, 12][level], label + ' reverse bend at ' + h + ' mm')
        previous = w
        tangent = slope
      }
    }
  }
}

function checkTier({ geo, batches, indices }, table, level) {
  const bytes = new Uint8Array(geo), pos = new Float32Array(geo)
  const count = geo.byteLength / SCULPTED_VERTEX_STRIDE
  const sheet = [], crest = [], letters = [], attached = new Set(), bones = new Set()
  const names = table.map(m => m.name)
  const ids = i => (i + 1) * SCULPTED_VERTEX_STRIDE - 4
  const point = i => {
    const j = i * SCULPTED_VERTEX_STRIDE / 4
    return [pos[j] * 1000, pos[j + 1] * 1000, pos[j + 2] * 1000]
  }
  for (let i = 0; i < count; i++) {
    const k = ids(i), material = names[bytes[k + 1]]
    const bone = bytes[k]
    bones.add(bone)
    if (material.startsWith('Interior.')) attached.add(bone)
    if (material === 'Exterior.Inlay.Satin') {
      const p = point(i)
      if (p[0] > 2000) crest.push(p)
      if (p[0] < -2000) letters.push(p)
    }
    if (material === 'Exterior.HeadLens') assert.equal(bytes[k + 2], 0, 'clear headlamp cover emits')
  }
  for (const batch of batches) {
    if (batch.cabin) continue
    for (let i = batch.first; i < batch.first + batch.count; i += 3) {
      const a = indices[i]
      if (names[bytes[ids(a) + 1]] !== 'Exterior.Paint') continue
      sheet.push([point(a), point(indices[i + 1]), point(indices[i + 2])])
    }
  }
  arches(sheet, level)
  const span = (points, axis) => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]))
  near(span(crest, 2), level === 1 ? 120 : 118, 1, 'five-blade hood crest width')
  if (level < 4) {
    const stem = letters.filter(p => p[2] > 186 && p[2] < 207)
    const raised = letters.filter(p => p[2] > 207)
    near(span(stem, 2), 4.2, 1.3, 'I stroke width')
    near(span(stem, 1), 28, 1.3, 'cap height')
    near(span(raised, 1), 23, 1, 'superscript height')
    near(Math.max(...raised.map(p => p[1])), 976, 1, 'superscript top')
    near(span(letters, 2), 474.5, 2, 'centred MARCONI³')
  }
  if (level < 3) for (const c of ['RL', 'RR']) {
    assert.ok(attached.has(SCULPTED_BONE['DOOR_' + c]), 'rear door card must follow ' + c)
  }
  for (const c of corners) {
    assert.ok(bones.has(SCULPTED_BONE['WHEEL_' + c + '_ROLL']), 'missing rolling wheel ' + c)
    assert.ok(bones.has(SCULPTED_BONE['ROTOR_' + c]), 'rotor must stay on the hub ' + c)
  }
  console.log(`  ok L${level} Marconi 3 arches, badging, lighting and trim`)
}

near(wheelbaseMeters, 2.84975, 0.00001, 'wheelbase')
if (process.argv[2] || existsSync(join(assets, 'saloon.json'))) {
  const { hiPath, basePath, corePath } = resolvePortraitTarget('saloon', { assets })
  const bytes = readFileSync(hiPath)
  const hero = await decodeSculptedGlb(new Uint8Array(bytes).buffer,
    { materials, rig, tierKind: 'hero', expectedWheelbaseMeters: wheelbaseMeters })
  checkTier(hero, hero.materials, 0)
  const base = await decodeSculptedVlod(new Uint8Array(readFileSync(basePath)).buffer)
  assert.equal(base.tiers.length, 4)
  for (const tier of base.tiers) checkTier(tier, base.materials, tier.level)
  const { motor, wheelProfile } = JSON.parse(readFileSync(corePath))
  assert.equal(motor.wheels?.wheelId, undefined, 'Podium must not request a separate wheel for a sculpted Marconi')
  assert.equal(wheelProfile.length, 4)
  assert.ok(wheelProfile.every(w => w.maxBump > 0 && w.maxBump <= 0.50), 'keep full bump inside the arch')
  driver(bytes)
  console.log('  ok Marconi 3 driver and wheel travel')
} else console.log('  skip Marconi 3 geometry (release cars absent)')
