// CPU only. The night and day contrast of #2648 (Slice 8), read from the shaders as built: how dark shade may go, how much
// hue it keeps, and how far a lamp's pool is held back. The small WGSL bodies are run, not matched, where they can be.
// It cannot say how a street looks: test/clay-tone.mjs judges a captured frame.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { localLightsDiffuse } from '../page/lights.ts'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { SPAN_LIGHT } from '../page/march/span-light.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { SURFACE_SKY_SH_WGSL, localPbrGgxWgsl } from '../page/march-shade-wgsl.ts'
import { NIGHT_GLOW } from '../page/style.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WALL_DETAIL_WGSL } from '../page/wall-surface.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const shade = (f16, { bricks = true, probe = false } = {}) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls: true } },
  {
    GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
    sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }, f16, probe, true)
const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const fn = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, `fn ${name}`)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return plain(wgsl.slice(start, i))
}
const near = (got, want, what, by = 1e-6) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not ${want}`)

const both = [false, true].map((f16) => ({ name: f16 ? 'f16' : 'f32', code: shade(f16) }))

test('the painted street glow is about 35% of what stood in for the shop fronts', () => {
  const before = [0.70, 0.42, 0.20]
  NIGHT_GLOW.forEach((v, i) => near(v / before[i], 0.35, `channel ${i}`, 0.005))
  for (const { name, code } of both) assert.ok(fn(code, 'nightGlow').includes(`vec3f(${NIGHT_GLOW.map((v) => v.toFixed(3)).join(', ')})`), name)
})

test('occlusion reaches 0.05 of the ambient, and the GI hands none of it back', () => {
  for (const { name, code } of both) {
    const lit = fn(code, 'litPrimary')
    assert.deepEqual([...lit.matchAll(/ambientAo = max\(gtaoMultiBounce\(ao, albedo\), vec3f\(([\d.]+)\)\)/g)].map((m) => m[1]), ['0.05'], name)
    // Every blend of the ambient occlusion toward open: the far hills' and the studio knob's, none weighted by the GI.
    const eased = [...lit.matchAll(/\w*[aA]mbientAo = mix\([^;]*;/g)].map((m) => m[0])
    assert.deepEqual(eased.map((s) => /farHillW|wbKnobs/.test(s) && !/giMix/.test(s)), [true, true], `${name}: ${eased.join(' ')}`)
  }
})

test('a face the GI finds half as bright as the open sky is partly sheltered', () => {
  const bodies = both.map(({ code }) => fn(code, 'giOpenness'))
  assert.equal(bodies[0], bodies[1], 'one rule for both precisions')
  const gain = Number(bodies[0].match(/clamp\(([\d.]+) \* dot\(giOverride\.rgb, lum\) \/ max\(dot\(outdoor, lum\), 1e-3\), 0\.0, 1\.0\)/)[1])
  assert.equal(gain, 1.25)
})

test('a shaded wall keeps half the hue of its light by day and all of it by night', () => {
  const share = Number(fn(WALL_DETAIL_WGSL, 'wallLight').match(/^fn wallLight\(c: vec3f\) -> vec3f \{ return mix\(c, vec3f\(dot\(c, vec3f\(0\.2126, 0\.7152, 0\.0722\)\)\), ([\d.]+) \* clamp\(g\.day, 0\.0, 1\.0\)\); \}$/)[1])
  assert.equal(share, 0.5)
})

test("the sky's fill keeps 0.45 of its hue, the same for both precisions", () => {
  assert.match(fn(SURFACE_SKY_SH_WGSL, 'surfaceSkySH'), /let shToned = mix\(vec3f\(refLum\), shBalanced, 0\.45\);/)
  for (const { name, code } of both) assert.equal(fn(code, 'surfaceSkySH'), fn(SURFACE_SKY_SH_WGSL, 'surfaceSkySH'), name)
  // The hue is set there and nowhere else: each precision takes skyShIrr as it comes.
  assert.match(fn(both[0].code, 'shadePbrAo') + fn(both[0].code, 'ambientLight'), /mix\(skylightBase, skyShIrr\.rgb, skyShIrr\.a\)/)
  assert.match(fn(both[1].code, 'shadePbrAo'), /mix\(skylightBase, vec3<f16>\(min\(max\(skyShIrr\.rgb, vec3f\(0\.0\)\), vec3f\(60000\.0\)\)\), f16\(skyShIrr\.a\)\)/)
})

test('four times the light reads about 1.8 times as bright, on a wall, its trim and a bridge alike', () => {
  const held = (source, name, pattern) => {
    const [, knee, slope] = fn(source, name).match(pattern) ?? assert.fail(`${name}: no roll-off`)
    return (d) => d / (1 + Math.max(d - Number(knee), 0) * Number(slope))
  }
  const rolls = {
    wall: held(localPbrGgxWgsl(''), 'compressLocalLightHdr', /let dOut = d \/ \(1\.0 \+ max\(dPeak - ([\d.]+), 0\.0\) \* ([\d.]+)\);/),
    car: held(localPbrGgxWgsl('ll_'), 'll_compressLocalLightHdr', /let dOut = d \/ \(1\.0 \+ max\(dPeak - ([\d.]+), 0\.0\) \* ([\d.]+)\);/),
    trim: held(localLightsDiffuse(), 'localIrradiance', /return sum \/ \(1\.0 \+ max\(peak - ([\d.]+), 0\.0\) \* ([\d.]+)\);/),
    bridge: held(SPAN_LIGHT, 'spanHeld', /return lamps \/ \(1\.0 \+ max\(lamps \* peak - ([\d.]+), 0\.0\) \* ([\d.]+)\);/),
  }
  for (const [name, roll] of Object.entries(rolls)) {
    near(roll(0.55), 0.55, `${name}: nothing is held back up to the knee`)
    near(roll(1), 1 / 1.225, name)
    near(roll(4) / roll(1), 1.8, `${name}: 4 times the light`, 0.02)
    assert.ok(roll(1e6) < 2.001, `${name}: its ceiling`)
  }
})

const NAGA = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)

test('naga accepts the primary shade in both precisions', { skip: NAGA ? false : 'naga binary not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-contrast-naga-'))
  try {
    for (const f16 of [false, true]) for (const bricks of [false, true]) for (const probe of [false, true]) {
      const name = `shade-${f16 ? 'f16' : 'f32'}-bricks${+bricks}-probe${+probe}`
      const file = join(dir, `${name}.wgsl`)
      writeFileSync(file, shade(f16, { bricks, probe }))
      const r = spawnSync(NAGA, [file], { encoding: 'utf8' })
      assert.equal(r.status, 0, `naga rejected ${name}:\n${r.stderr || r.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
