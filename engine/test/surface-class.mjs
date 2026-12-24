// CPU only. As in asphalt-look.mjs, run the scalar WGSL bodies against their TS mirrors.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { materials } from '../page/march/materials.ts'
import { WALL_DETAIL_WGSL, WALL_FINISH_WGSL } from '../page/wall-surface.ts'
import {
  SURFACE_CLASSES, SURFACE_CLASS_WGSL, surfaceCavity, surfaceLampCavity, surfaceRoughness,
  surfaceSpecularAA, surfaceTilt, surfaceUnitHash,
} from '../page/material/surface-class.ts'

function scalar(name, source = SURFACE_CLASS_WGSL, helpers = {}) {
  const [, params, body] = source.match(new RegExp(`fn ${name}\\(([^)]*)\\) -> f32 \\{([^}]+)`))
  const args = params.split(',').map(p => p.split(':')[0].trim())
  const lib = {
    min: Math.min, max: Math.max, pow: Math.pow, floor: Math.floor, fract: x => x - Math.floor(x),
    clamp: (x, lo, hi) => Math.min(hi, Math.max(lo, x)), mix: (a, b, t) => a * (1 - t) + b * t, ...helpers,
  }
  return new Function(...Object.keys(lib), ...args, body).bind(null, ...Object.values(lib))
}

const aa = scalar('surfaceSpecularAA')
const rough = scalar('surfaceRoughness', SURFACE_CLASS_WGSL, { surfaceSpecularAA: aa })
const tilt = scalar('surfaceTilt')
const line = scalar('wallLine', WALL_DETAIL_WGSL)

test('the dry class table drives WGSL, preserves asphalt and keeps metal impermeable', () => {
  assert.deepEqual(Object.keys(SURFACE_CLASSES).sort(), ['asphalt', 'brick', 'canvas', 'concrete', 'metal', 'painted', 'stone', 'stucco', 'wood'])
  for (const [name, mat] of Object.entries(SURFACE_CLASSES)) {
    for (const x of Object.values(mat)) assert.ok(Number.isFinite(x) && x >= 0 && x <= 1, name)
    assert.ok(mat.baseRough - mat.roughVar >= 0.05 && mat.baseRough + mat.roughVar <= 1, name)
    const row = SURFACE_CLASS_WGSL.split('\n').find(s => s.startsWith(`const SURFACE_${name.toUpperCase()} =`))
    assert.deepEqual(row.match(/[\d.]+/g).map(Number), Object.values(mat))
    for (const hash of [-0.5, 0, 0.5]) for (const seen of [0, 0.4, 1]) {
      assert.equal(rough(mat, hash, seen, 0), surfaceRoughness(mat, hash, seen, 0))
    }
  }
  assert.equal(SURFACE_CLASSES.metal.porosity, 0)
  assert.equal(SURFACE_CLASSES.asphalt.porosity, 0.7)
  assert.equal(Math.fround(SURFACE_CLASSES.asphalt.baseRough), materials()[6 * 8 + 4])
  assert.equal(rough(SURFACE_CLASSES.brick, -0.5, 1, 1), 0.95)
  assert.doesNotMatch(SURFACE_CLASS_WGSL + WALL_DETAIL_WGSL, /texture|dpdx|dpdy|fwidth|@binding/)
})

test('variance never sharpens the lobe, including both saturation limits', () => {
  for (let i = 5; i <= 100; i++) for (let j = 0; j <= 50; j++) {
    const r = i / 100, strength = j / 100
    let previous = r
    for (let k = 100; k >= 0; k--) {
      const seen = k / 100
      const value = surfaceSpecularAA(r, strength, seen)
      assert.equal(aa(r, strength, seen), value)
      assert.ok(value >= previous && value >= r && value <= 1)
      const expected = Math.min(1, r ** 4 + Math.min(0.18, 2 * strength ** 2 * (1 - seen)))
      assert.ok(Math.abs(value ** 4 - expected) < 1e-14)
      previous = value
    }
  }
})

test('the fourth power is continuous through both caps and at full visibility', () => {
  // Clipping a linear ramp cannot increase its slope, and the fourth root is continuous for r >= 0.05.
  for (const r of [0.05, 0.34, 0.98, 1]) for (const t of [0.01, 0.1, 0.5]) {
    for (const pivot of [0, 0.5, 1, 1 - Math.min(0.18, 1 - r ** 4) / (2 * t * t)]) {
      if (pivot < 0) continue
      for (const delta of [1e-3, 1e-6, 1e-9]) {
        const a = Math.max(0, pivot - delta), b = Math.min(1, pivot + delta)
        assert.ok(aa(r, t, a) ** 4 - aa(r, t, b) ** 4 <= 2 * t * t * (b - a) + 1e-14)
      }
    }
  }
})

test('filtered lips have opposite slopes and shade only visible joints', () => {
  const cavity = scalar('surfaceCavity'), lamp = scalar('surfaceLampCavity')
  assert.equal(cavity(0), 1)
  assert.equal(lamp(1), 1)
  assert.equal(cavity(1), 0.4)
  assert.equal(lamp(cavity(1)), 0.64)
  for (let i = 0; i <= 100; i++) {
    const joint = i / 100, c = cavity(joint)
    assert.ok(c >= 0.4 && c <= 1)
    assert.equal(c, surfaceCavity(joint))
    assert.equal(lamp(c), surfaceLampCavity(c))
  }
  const lip = (u, seen) => {
    const plus = line(u + 0.07, 0.14, 0.03), minus = line(u - 0.07, 0.14, 0.03)
    const value = tilt(0.1, plus, minus, seen)
    assert.equal(value, surfaceTilt(0.1, plus, minus, seen))
    return value
  }
  assert.ok(lip(0, 1) > 0 && lip(0.14, 1) < 0)
  assert.equal(lip(0, 0.5), lip(0, 1) / 2)
  assert.equal(lip(0, 0), 0)
  assert.equal(lip(0.5, 1), 0)
})

test('the same centred grain moves colour and roughness across adjacent units', () => {
  assert.equal(surfaceUnitHash(-13, 27, 4), -0.21375221014022827) // hash3i(vec3i(-13, 27, 7), 4u) - 0.5
  for (const [name, seed] of [['brick', 4], ['wood', 5], ['painted', 12], ['concrete', 9]]) {
    const mat = SURFACE_CLASSES[name]
    for (let i = -32; i <= 32; i++) {
      const h = surfaceUnitHash(i, 27, seed)
      assert.equal(h, surfaceUnitHash(i, 27, seed))
      assert.ok(h >= -0.5 && h < 0.5)
      assert.notEqual(h, surfaceUnitHash(i + 1, 27, seed))
      assert.notEqual(h, surfaceUnitHash(i, 28, seed))
      assert.equal(Math.sign(rough(mat, h, 1, 0) - mat.baseRough), Math.sign(h))
      assert.equal(rough(mat, h, 0, 0), rough(mat, 0, 0, 0))
    }
  }
})

test('all seven wall finishes share albedo, with offset samples only in the detail variant', () => {
  assert.match(WALL_FINISH_WGSL, /fn wallFinish\(.*\) -> vec3f/)
  assert.doesNotMatch(WALL_FINISH_WGSL, /SurfaceClass|WallDetail|wallLine\(x [+-]/)
  assert.match(WALL_DETAIL_WGSL, /fn wallDetail\(.*\) -> WallDetail/)
  const colours = [...WALL_FINISH_WGSL.matchAll(/result = (.*);/g)].map(m => m[1])
  const detailed = [...WALL_DETAIL_WGSL.matchAll(/result = wallDetailResult\((.*), SURFACE_\w+, tone,/g)].map(m => m[1])
  assert.equal(colours.length, 7)
  assert.deepEqual(detailed, colours)
  assert.match(WALL_DETAIL_WGSL, /wallLine\(x, size, px\), wallLine\(x \+ w, size, px\), wallLine\(x - w, size, px\)/)
  assert.match(WALL_DETAIL_WGSL, /max\(bed.x, seam.x\) \* seen/)
})
