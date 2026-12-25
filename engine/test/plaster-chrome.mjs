// CPU only. Plaster & Chrome Art Direction — Slice 1 Cohesion Foundation (#2648):
//   - wall-surface cladding is driven strictly by material metadata and never by paint hue
//   - wall joints/relief calm to Plaster & Chrome craft values and attenuate smoothly by 25 m
//   - asymmetric daytime greying (dayPaint) and compensating wall lift (STYLE_C_WALL_LIFT) are gone
//   - sky/dusk shade (cool nightFillTint, clear SF rayleighScale), GT7 toe, and atmosphere grade match Slice 1
//   - naga validates day & night shade shaders (f32 and f16) and external LIGHT consumers (fittings)
//
//   node --test engine/test/plaster-chrome.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fittingsWgsl } from '../page/fittings-view.ts'
import { GT7_WGSL } from '../page/glow/tonemap.ts'
import { createAtmosphere } from '../page/main/atmosphere.ts'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { SURFACE_CLASSES } from '../page/material/surface-class.ts'
import * as styleMod from '../page/style.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WALL_DETAIL_WGSL } from '../page/wall-surface.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const fnBody = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, `expected fn ${name}`)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(start, i)
}

const shade = (f16) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: true } },
  {
    GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
    sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }, f16, false, true)

/** Extracts top-level `if / else if` branches from `fn wallDetail` and builds an executable JS classifier of the real WGSL. */
function compileWallDetailClassifier(wgsl) {
  const body = fnBody(wgsl, 'wallDetail')
  const open = body.indexOf('{'), close = body.lastIndexOf('}')
  const inner = body.slice(open + 1, close)
  // Parse the top-level if / else if chain inside wallDetail.
  const branches = []
  let i = 0
  while (i < inner.length) {
    const m = /(?:^|[\s}])(else\s+)?if\s*\(/.exec(inner.slice(i))
    if (!m) break
    const start = i + m.index + m[0].length - 1 // at '('
    let depth = 0, cEnd = start
    do { depth += inner[cEnd] === '(' ? 1 : inner[cEnd] === ')' ? -1 : 0; cEnd++ } while (depth)
    const cond = inner.slice(start + 1, cEnd - 1).trim()
    const bStart = inner.indexOf('{', cEnd)
    let bDepth = 0, bEnd = bStart
    do { bDepth += inner[bEnd] === '{' ? 1 : inner[bEnd] === '}' ? -1 : 0; bEnd++ } while (bDepth)
    const block = inner.slice(bStart + 1, bEnd - 1)
    branches.push({ cond, block })
    i = bEnd
  }
  assert.ok(branches.length >= 5, `expected >= 5 material cladding branches, got ${branches.length}`)
  const evalCond = (expr) => {
    const js = expr.replace(/\b(\d+)u\b/g, '$1')
    return new Function('HAS_MASONRY', 'HAS_SOFT', 'HAS_ROAD', 'stuff', 'ci', `return Boolean(${js});`)
  }
  const compiled = branches.map(({ cond, block }, index) => {
    const pred = evalCond(cond)
    const subMatch = /if\s*\(([^)]+)\)\s*\{([\s\S]*?)\}\s*else\s*\{([\s\S]*?)\}/.exec(block)
    if (subMatch) {
      const subPred = evalCond(subMatch[1])
      const thenCls = /SURFACE_(\w+)/.exec(subMatch[2])?.[1]
      const elseCls = /SURFACE_(\w+)/.exec(subMatch[3])?.[1]
      assert.ok(thenCls && elseCls, `branch ${index}: nested surfaces missing`)
      return {
        pred,
        block,
        pick: (stuff, ci) => (subPred(true, true, true, stuff, ci) ? { branch: `${index}.then`, surface: thenCls } : { branch: `${index}.else`, surface: elseCls }),
      }
    }
    const cls = /SURFACE_(\w+)/.exec(block)?.[1]
    assert.ok(cls, `branch ${index}: surface class missing`)
    return { pred, block, pick: () => ({ branch: `${index}`, surface: cls }) }
  })
  return {
    branches: compiled,
    classify(stuff, ci) {
      for (const b of compiled) {
        if (b.pred(true, true, true, stuff, ci)) return b.pick(stuff, ci)
      }
      return { branch: 'none', surface: 'NONE' }
    },
  }
}

test('wall-surface cladding depends strictly on material metadata and never on paint hue', () => {
  const wd = plain(fnBody(WALL_DETAIL_WGSL, 'wallDetail'))
  // No hue extraction or tone-modulo dispatch anywhere in wallDetail.
  assert.doesNotMatch(wd, /\bhue\b/, 'wallDetail must not reference paint hue')
  assert.doesNotMatch(wd, /\(\s*ci\s*-\s*16u\s*\)/, 'wallDetail must not unpack palette hue/tone from ci')
  assert.doesNotMatch(wd, /%\s*10u/, 'wallDetail must not dispatch cladding on palette tone')
  // Every reference to ci inside wallDetail may only distinguish unpainted (OWN, 0u) from painted (!= 0u).
  const ciOps = [...wd.matchAll(/\bci\b\s*([^\s;),]+)/g)].map((m) => m[1])
  for (const op of ciOps) assert.ok(op === '==' || op === '!=' || op === '=', `unexpected ci comparison/op in wallDetail: ci ${op}`)

  const { classify } = compileWallDetailClassifier(WALL_DETAIL_WGSL)
  const expectedByStuff = new Map([
    [7, (ci) => (ci >= 0 ? 'CONCRETE' : 'NONE')],
    [8, () => 'BRICK'],
    [9, () => 'STUCCO'],
    [10, (ci) => (ci === 0 ? 'WOOD' : 'PAINTED')],
    [14, () => 'STONE'],
  ])

  for (const [stuff, wantOf] of expectedByStuff) {
    // Check OWN (0), every grey (1..15), and every (hue 0..23 x tone 0..9).
    for (let ci = 0; ci < 256; ci++) {
      const got = classify(stuff, ci)
      assert.equal(got.surface, wantOf(ci), `stuff=${stuff} ci=${ci}: got ${got.surface}, want ${wantOf(ci)}`)
    }
    // Explicitly assert hue invariance: varying hue across 0..23 at any fixed tone changes neither branch nor class.
    for (let tone = 0; tone < 10; tone++) {
      const ref = classify(stuff, 16 + tone)
      for (let hue = 1; hue < 24; hue++) {
        const cur = classify(stuff, 16 + hue * 10 + tone)
        assert.deepEqual(cur, ref, `stuff=${stuff} tone=${tone}: hue ${hue} changed cladding from ${ref.surface} to ${cur.surface}`)
      }
    }
  }
})

test('wall-surface uses calmed Plaster & Chrome craft values and smooth 25 m distance attenuation', () => {
  assert.equal(SURFACE_CLASSES.stucco.baseRough, 0.78, 'stucco roughness calmed to 0.78')
  const wd = plain(fnBody(WALL_DETAIL_WGSL, 'wallDetail'))
  assert.match(wd, /let worn = broad \* 0\.14 - smoothstep\(0\.52, 0\.86, runs\) \* 0\.12;/, 'broad weathering ±0.07')
  assert.match(wd, /v \+= tone \* 0\.15 \* seen;/, 'brick unit tone 0.15')
  assert.match(wd, /joint \* 0\.20 \* seen/, 'painted brick joint 0.20')
  assert.match(wd, /v \+= \(tone \* 0\.10 \+ \(fract\(row\) - 0\.5\) \* 0\.05\) \* seen;/, 'board unit tone 0.10')
  assert.match(wd, /v -= \(bed\.x \* 0\.20 \+ seam\.x \* 0\.12\) \* seen;/, 'board bed 0.20')
  assert.match(wd, /v \+= tone \* 0\.06 \* seen;/, 'stucco unit tone 0.06')
  assert.match(wd, /v -= max\(bed\.x, seam\.x\) \* 0\.10 \* seen;/, 'stucco joint 0.10')

  const fadeM = wd.match(/let distFade = 1\.0 - smoothstep\(([\d.]+), ([\d.]+), dist\);/)
  assert.ok(fadeM, 'wallDetail defines distFade')
  const [lo, hi] = [Number(fadeM[1]), Number(fadeM[2])]
  assert.ok(lo >= 80 && lo < hi && hi >= 200 && hi <= 300, `distFade range ${lo}..${hi} cells (~25 m)`)
  const smoothstep = (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
  }
  const distFade = (cells) => 1 - smoothstep(lo, hi, cells)
  assert.equal(distFade(0), 1, 'full craft at 0 m')
  assert.equal(distFade(lo), 1, 'full craft at fade start')
  assert.ok(distFade((lo + hi) / 2) > 0.45 && distFade((lo + hi) / 2) < 0.55, 'smooth midpoint fade')
  assert.equal(distFade(hi), 0, 'clean zero-noise joints by 25 m')
  assert.equal(distFade(400), 0, 'clean far walls at 40 m')

  // Every `let seen = ...;` in wallDetail multiplies by distFade.
  const seenLines = [...wd.matchAll(/let seen = ([^;]+);/g)].map((m) => m[1])
  assert.equal(seenLines.length, 6, 'all six wall cladding branches define seen')
  for (const expr of seenLines) assert.match(expr, /\*\s*distFade\b/, `seen missing distFade: ${expr}`)
})

test('asymmetric dayPaint daytime greying and compensating wall lift are gone', () => {
  assert.equal('DAY_PAINT_GREY' in styleMod, false, 'DAY_PAINT_GREY removed from style.ts')
  assert.equal('STYLE_C_WALL_LIFT' in styleMod, false, 'STYLE_C_WALL_LIFT removed from style.ts')
  assert.equal('styleCWallWgsl' in styleMod, false, 'styleCWallWgsl removed from style.ts')
  for (const f16 of [false, true]) {
    const lib = lightWgsl(f16)
    const dp = plain(fnBody(lib, 'dayPaint'))
    assert.equal(dp, 'fn dayPaint(c: vec3f) -> vec3f { return c; }', `f16=${f16}: dayPaint must be a pure identity`)
    const sp = plain(fnBody(lib, 'shadePbrAo'))
    assert.doesNotMatch(sp, /\bdayPaint\(/, `f16=${f16}: shadePbrAo must not call dayPaint`)
    assert.match(sp, /^fn shadePbrAo\(albedo: vec3f,/, `f16=${f16}: shadePbrAo shades albedo directly`)
  }
  assert.doesNotMatch(PAINT, /g\.weather\.z \* 3\.0/, 'PAINT must not apply removed daytime wall lift')
  assert.doesNotMatch(shade(false), /0\.3924\d/, 'shadeCode must not carry removed STYLE_C_WALL_LIFT gain')
})

test('day/dusk sky controls, GT7 toe, and atmosphere grade match Plaster & Chrome Slice 1', () => {
  const c = styleMod.STYLE_C_SKY_CONTROLS
  const [r, g, b] = c.nightFillTint
  assert.ok(b > r && b >= g, `nightFillTint must be cool sky-tinted (b > r), got [${r}, ${g}, ${b}]`)
  assert.deepEqual([...c.nightFillTint], [0.90, 0.96, 1.0])
  assert.deepEqual([...c.rayleighScale], [0.42, 0.79, 1.10])
  assert.equal(c.aerialGain, 2.0)
  assert.equal(c.horizonWhiten, 0.35)
  assert.equal(c.clearCloudCover, 0.45)

  assert.match(GT7_WGSL, /pow\(toeX \/ mid, vec3f\(1\.20\)\)/, 'GT7 toe eased to 1.20')
  assert.doesNotMatch(GT7_WGSL, /pow\(toeX \/ mid, vec3f\(1\.28\)\)/, 'old 1.28 GT7 toe removed')

  const noop = () => {}
  const march = { light: noop, liveSun: false, sunFollows: false, moon: { sun: [0, 1, 0], disc: -1, light: 0, fade: 0 }, beacons: noop, span: noop, air: noop, rain: 0 }
  const core = { hero_night: () => 0, hero_reach: () => 0, hero_line: () => 0, hero_mark: () => 0, hero_light: () => 0, hero_lamp: () => 0 }
  const atmo = createAtmosphere({ march, core, query: new URLSearchParams(), resetTaa: noop, stageWorkbench: false, local: null, bayOn: false })
  for (const hour of [12, 18.5, 22]) {
    atmo.setHour(hour)
    assert.deepEqual([...atmo.grade], [1.00, 0.16], `hour ${hour}: atmosphere grade [1.00, 0.16]`)
  }
})

const NAGA = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)

test('naga validates day and night shade shaders (f32 and f16) and fittings shader', { skip: NAGA ? false : 'naga binary not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-plaster-chrome-naga-'))
  const checkWgsl = (name, wgsl) => {
    const file = join(dir, `${name}.wgsl`)
    writeFileSync(file, wgsl)
    const res = spawnSync(NAGA, [file], { encoding: 'utf8' })
    assert.equal(res.status, 0, `naga rejected ${name}:\n${res.stderr || res.stdout}`)
  }
  try {
    for (const f16 of [false, true]) {
      const mod = shade(f16)
      for (const night of [false, true]) {
        const specialized = mod.replace('override NIGHT: bool = false;', `const NIGHT: bool = ${night};`)
        assert.doesNotMatch(specialized, /override NIGHT:/)
        checkWgsl(`shade-${f16 ? 'f16' : 'f32'}-${night ? 'night' : 'day'}`, specialized)
      }
    }
    checkWgsl('fittings', fittingsWgsl())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
