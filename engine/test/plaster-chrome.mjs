// CPU only. Plaster & Chrome Art Direction — Slice 1 Cohesion Foundation (#2648):
//   - wall-surface cladding is driven strictly by material metadata and never by paint hue
//   - wall joints/relief calm to Plaster & Chrome craft values and attenuate smoothly by 25 m
//   - asymmetric daytime greying (dayPaint) and compensating wall lift are gone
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
import { createAtmosphere, sunOf } from '../page/main/atmosphere.ts'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { lampsLit } from '../page/march/globals.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { SURFACE_CLASSES } from '../page/material/surface-class.ts'
import { wallRainCover, wetAlbedo, wetDamp, wetF0, wetFilm, wetRoughness } from '../page/material/wetness.ts'
import { SHOP_RAIN_WGSL } from '../page/shop-shading.ts'
import { shopIndirectFill, storefrontSignShaderCode } from '../page/storefront-signs.ts'
import { STREET_TRIM } from '../page/street-trim.ts'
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
  assert.match(wd, /let runGain = select\(select\(0\.025, 0\.04, stuff == 7u \|\| stuff == 10u\), 0\.12, roughWall\);/, 'stucco rain runs calmed to 0.025 (rough masonry stays 0.12)')
  assert.match(wd, /let worn = broad \* broadGain - smoothstep\(0\.52, 0\.86, runs\) \* runGain;/, 'material-scaled broad weathering and rain runs')
  assert.match(wd, /v \+= tone \* 0\.15 \* seen;/, 'brick unit tone 0.15')
  assert.match(wd, /joint \* 0\.20 \* seen/, 'painted brick joint 0.20')
  assert.match(wd, /v \+= \(tone \* 0\.10 \+ \(fract\(row\) - 0\.5\) \* 0\.05\) \* seen;/, 'board unit tone 0.10')
  assert.match(wd, /v -= \(bed\.x \* 0\.20 \+ seam\.x \* 0\.12\) \* seen;/, 'board bed 0.20')
  // Smooth stucco (PLASTER) carries fine grain and broad weathering, with zero periodic masonry block joints.
  const stuccoBranch = wd.slice(wd.lastIndexOf('else if (HAS_MASONRY)'))
  assert.match(stuccoBranch, /SURFACE_STUCCO/, 'final masonry branch is SURFACE_STUCCO')
  assert.doesNotMatch(stuccoBranch, /\bwallJoint\s*\(/, 'stucco branch must not draw periodic block joints')
  assert.doesNotMatch(stuccoBranch, /\bwallGrain\s*\(\s*floor\(/, 'stucco branch must not draw per-block tone patches')
  assert.match(stuccoBranch, /let bed = vec3f\(0\.0\);/, 'stucco bed joint is zero')
  assert.match(stuccoBranch, /let seam = vec3f\(0\.0\);/, 'stucco seam joint is zero')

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
  assert.equal(Object.keys(styleMod).some((k) => k.endsWith('_WALL_LIFT')), false, 'wall lift constant removed from style.ts')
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
  assert.doesNotMatch(shade(false), /0\.3924\d/, 'shadeCode must not carry removed daytime wall-lift gain')
})

test('day/dusk sky controls, GT7 toe, and atmosphere grade match Plaster & Chrome Slice 1', () => {
  const c = styleMod.SKY_CONTROLS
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

test('daytime coastal fog keeps lampsLit at 0 while dusk ramps smoothly to full night (#2648 S2)', () => {
  // Bright daytime coastal fog (Karl the Fog, fog <= 0.65) must NOT light streetlamps or fire ReSTIR.
  for (const hour of [10, 12.5, 13.5, 14.0, 16.0, 17.5]) {
    const { day } = sunOf(hour)
    assert.equal(day, 1, `hour ${hour} is full daylight`)
    for (const fog of [0, 0.1, 0.35, 0.55, 0.65]) {
      assert.equal(lampsLit(day, 0, fog, 0), 0, `hour ${hour}, fog ${fog} must keep lampsLit === 0`)
    }
  }
  // Extreme near-zero-visibility whiteout fog still ramps smoothly up to 0.45 at fog = 1.0.
  assert.ok(Math.abs(lampsLit(1, 0, 1, 0) - 0.45) < 1e-9, 'whiteout fog=1 reaches 0.45')
  let prevFog = 0
  for (let i = 1; i <= 1000; i++) {
    const v = lampsLit(1, 0, i / 1000, 0)
    assert.ok(v >= prevFog && v - prevFog < 0.004, `smooth fog ramp at ${i / 1000}: ${prevFog} -> ${v}`)
    prevFog = v
  }
  // Genuine dusk/twilight/night (17.5..21.0) ramps smoothly and monotonically from 0 to 1, clear or foggy.
  for (const fog of [0, 0.55]) {
    let prev = lampsLit(sunOf(17.5).day, 0, fog, 0)
    assert.equal(prev, 0, `hour 17.5, fog ${fog}: lamps still off before sunset`)
    for (let h = 17.55; h <= 19.501; h += 0.05) {
      const cur = lampsLit(sunOf(h).day, 0, fog, 0)
      assert.ok(cur >= prev - 1e-12, `dusk ramp monotonic at hour ${h.toFixed(2)}, fog ${fog}: ${prev} -> ${cur}`)
      assert.ok(cur - prev < 0.35, `dusk ramp pop-free at hour ${h.toFixed(2)}, fog ${fog}: step ${cur - prev}`)
      prev = cur
    }
    for (const hour of [18.4, 19.5, 21.0]) {
      assert.equal(lampsLit(sunOf(hour).day, 0, fog, 0), 1, `hour ${hour}, fog ${fog}: full dusk/night lamps`)
    }
  }
})

test('stone plinth and voxel wall-foot contrast stay grounded (<= 0.75) across noon, fog, rain, dusk, and night (#2648 S2)', () => {
  const smoothstep = (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
  }
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
  const mix = (a, b, t) => a + (b - a) * t
  const gt7Display = (x) => {
    const mid = 0.538, linearEnd = 0.444, k = (1 - linearEnd) / (1 - 0.25)
    const toeX = Math.min(Math.max(x, 0), mid)
    const toe = mix(mid * Math.pow(toeX / mid, 1.20), toeX, smoothstep(0, mid, toeX))
    const shoulder = linearEnd + k * (1 - Math.exp((linearEnd - x) / k))
    const y = clamp(x >= linearEnd ? shoulder : toe, 0, 1)
    const srgb = y > 0.0031308 ? 1.055 * Math.pow(y, 1 / 2.4) - 0.055 : 12.92 * y
    return srgb + (srgb * srgb * (3 - 2 * srgb) - srgb) * 0.16
  }

  // 1. Compile and execute real WGSL `plinthFootGrade` and `shopSheen` directly from STREET_TRIM & SHOP_RAIN_WGSL.
  const footFn = fnBody(STREET_TRIM, 'plinthFootGrade')
  assert.equal(footFn.match(/\breturn\b/g)?.length, 1, 'plinthFootGrade is single-exit')
  const footBody = footFn.slice(footFn.indexOf('{') + 1, footFn.lastIndexOf('}')).replace(/\blet\b/g, 'const')
  const evalFootGrade = new Function('over', 'mix', 'smoothstep', 'max', footBody)
  const plinthFoot = (over) => evalFootGrade(over, mix, smoothstep, Math.max)
  assert.ok(plinthFoot(0) < 0.85 && plinthFoot(0) > 0.55, `plinthFootGrade(0) grounded (${plinthFoot(0).toFixed(3)})`)
  assert.equal(plinthFoot(15), 1, 'plinthFootGrade(15 cells / 1.5 m) leaves wallMid untouched')

  const sheenFn = fnBody(SHOP_RAIN_WGSL, 'shopSheen')
  assert.equal(sheenFn.match(/\breturn\b/g)?.length, 1, 'shopSheen is single-exit')
  const sheenBody = sheenFn
    .slice(sheenFn.indexOf('{') + 1, sheenFn.lastIndexOf('}'))
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\blet\b/g, 'const')
  const evalSheen = new Function('sky', 'ndv', 'film', 'clamp', 'max', sheenBody)
  const shopSheenScalar = (sky, ndv, film) => evalSheen(sky, ndv, film, clamp, Math.max)

  // Rough wet stone at Clay St grazing angle (ndv=0.32, rain=1.0) must not add a mirror washout over splash darkening.
  const wetFootCover = wallRainCover(1.0, 2.5, 0, 1)
  const wetFootFilm = wetFilm(wetFootCover)
  const wetFootRough = wetRoughness(SURFACE_CLASSES.concrete.baseRough, wetDamp(wetFootCover), wetFootFilm, 0, 0)
  const wetFootF0 = wetF0(0.04, wetFootFilm, 0)
  const sheenOverFill = shopSheenScalar(1, 0.32, { x: wetFootFilm, y: wetFootRough, z: wetFootF0 })
  assert.ok(sheenOverFill > 0 && sheenOverFill < 0.025, `wet rough stone grazing sheen bounded (${sheenOverFill.toFixed(4)})`)

  // 2. Full Clay & Powell stone plinth display-space oracle across noon, fog, rain, dusk, and night.
  const dry = 1.48 * 0.39
  const por = SURFACE_CLASSES.concrete.porosity
  const baseR = SURFACE_CLASSES.concrete.baseRough
  const aoAt = (h) => 0.60 + 0.36 * smoothstep(0.5, 9.0, h)
  const measureBoxLuma = (hLo, hHi, sc) => {
    let sum = 0, n = 0
    for (let h = hLo; h <= hHi; h += 0.25) {
      const fill = shopIndirectFill({
        baseFill: [sc.baseFill, sc.baseFill, sc.baseFill],
        lamp: [sc.lamp, sc.lamp, sc.lamp],
        dusk: sc.dusk,
        ny: 0,
        isCanvas: false,
        ao: aoAt(h),
        giMix: 0.8,
      })[0]
      const cover = wallRainCover(sc.rain, h, 0, 1)
      const wetStone = wetAlbedo([dry, dry, dry], por, wetDamp(cover), 0, wetFilm(cover))[0] * plinthFoot(h)
      const f = wetFilm(cover)
      const r = wetRoughness(baseR, wetDamp(cover), f, 0, 0)
      const f0 = wetF0(0.04, f, 0)
      const sheen = shopSheenScalar(fill, 0.32, { x: f, y: r, z: f0 })
      const own = (wetStone * fill + sheen + sc.fogAdd) * sc.exposure
      sum += gt7Display(own) * 255
      n++
    }
    return sum / n
  }
  const scenes = [
    ['day-clear', { dusk: 0, rain: 0.0, baseFill: 0.72, lamp: 0.00, exposure: 1.00, fogAdd: 0.002 }],
    ['day-fog',   { dusk: 0, rain: 0.0, baseFill: 0.35, lamp: 0.00, exposure: 1.00, fogAdd: 0.005 }],
    ['dusk-dry',  { dusk: 1, rain: 0.0, baseFill: 0.16, lamp: 0.28, exposure: 0.65, fogAdd: 0.004 }],
    ['dusk-rain', { dusk: 1, rain: 0.7, baseFill: 0.16, lamp: 0.28, exposure: 0.65, fogAdd: 0.004 }],
    ['dusk-wet',  { dusk: 1, rain: 1.0, baseFill: 0.16, lamp: 0.28, exposure: 0.65, fogAdd: 0.004 }],
    ['night-wet', { dusk: 1, rain: 1.0, baseFill: 0.15, lamp: 0.29, exposure: 0.65, fogAdd: 0.004 }],
  ]
  for (const [name, sc] of scenes) {
    const foot = measureBoxLuma(1, 6, sc)
    const mid = measureBoxLuma(12, 18, sc)
    const ratio = foot / mid
    assert.ok(ratio <= 0.75, `${name}: wallFoot/wallMid=${ratio.toFixed(3)} must stay <= 0.75 (foot=${foot.toFixed(1)}, mid=${mid.toFixed(1)})`)
    assert.ok(foot >= 35, `${name}: wallFoot=${foot.toFixed(1)} must stay open and legible (not crushed)`)
  }
  const noonRatio = measureBoxLuma(1, 6, scenes[0][1]) / measureBoxLuma(12, 18, scenes[0][1])
  assert.ok(noonRatio >= 0.62, `day-clear plinth must not be over-darkened (ratio=${noonRatio.toFixed(3)})`)

  // 3. Voxel wall dusk/night invariance: `shadePbrAo` uses dry upright-wall luminance (`nightAlbedoRef`) so rain splash
  //    darkening is never cancelled or inverted by `1 / (1 + 40 * nightAlbedo^2)` in `nightLift` / `nightGlow`.
  for (const f16 of [false, true]) {
    const mod = shade(f16)
    assert.match(mod, /var<private> nightAlbedoRef: f32 = -1\.0;/, `f16=${f16}: nightAlbedoRef declared`)
    const sp = plain(fnBody(mod, 'shadePbrAo'))
    assert.match(sp, /nightAlbedo = select\(rawNightAlb, nightAlbedoRef, nightAlbedoRef >= 0\.0\);/, `f16=${f16}: shadePbrAo reads nightAlbedoRef`)
    const lp = plain(fnBody(mod, 'litPrimary'))
    assert.match(lp, /nightAlbedoRef = surface\.dryLuma;/, `f16=${f16}: litPrimary sets nightAlbedoRef from surface.dryLuma`)
    assert.match(lp, /nightAlbedoRef = -1\.0;/, `f16=${f16}: litPrimary resets nightAlbedoRef`)
    const sf = plain(fnBody(mod, 'surfaceOf'))
    assert.match(sf, /result\.dryLuma = dryLuma;/, `f16=${f16}: surfaceOf writes dryLuma`)
  }
  // Verify the numerical inversion bug stays fixed for pale plaster/stucco/concrete walls at dusk/night.
  for (const dryAlb of [0.35, 0.45, 0.55]) {
    const footAlb = wetAlbedo([dryAlb, dryAlb, dryAlb], SURFACE_CLASSES.concrete.porosity, wetDamp(0.85), 0, wetFilm(0.85))[0]
    const midAlb = wetAlbedo([dryAlb, dryAlb, dryAlb], SURFACE_CLASSES.concrete.porosity, wetDamp(0.25), 0, wetFilm(0.25))[0]
    const evalNight = (alb, ref, ao = 1) => {
      const lift = styleMod.NIGHT_LIFT[1] * styleMod.NIGHT_LIFT_WALL / (1 + styleMod.NIGHT_LIFT_FALLOFF * ref * ref)
      const glow = styleMod.NIGHT_GLOW[1] * (1 - smoothstep(styleMod.NIGHT_GLOW_PALE[0], styleMod.NIGHT_GLOW_PALE[1], ref)) / (1 + styleMod.NIGHT_LIFT_FALLOFF * ref * ref)
      return gt7Display(alb * (0.12 + lift + glow) * ao * 0.65)
    }
    const fixedRatio = evalNight(footAlb, dryAlb) / evalNight(midAlb, dryAlb)
    const brokenRatio = evalNight(footAlb, footAlb) / evalNight(midAlb, midAlb)
    assert.ok(brokenRatio > 0.88, `sanity: unfixed wet nightAlbedo inverted ratio (${brokenRatio.toFixed(3)})`)
    assert.ok(fixedRatio < brokenRatio - 0.15, `dry=${dryAlb}: dry nightAlbedoRef removes nightLift/nightGlow inversion (${brokenRatio.toFixed(3)} -> ${fixedRatio.toFixed(3)})`)
    const groundedRatio = evalNight(footAlb * 0.94, dryAlb, 0.78) / evalNight(midAlb, dryAlb, 0.96)
    assert.ok(groundedRatio <= 0.75, `dry=${dryAlb}: wet voxel wall foot stays <= 0.75 at dusk/night (${groundedRatio.toFixed(3)})`)
  }
})

const NAGA = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)

test('naga validates day and night shade shaders (f32 and f16), storefront signs, and fittings shader', { skip: NAGA ? false : 'naga binary not installed' }, () => {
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
    checkWgsl('storefront-signs-plain', storefrontSignShaderCode(false))
    checkWgsl('storefront-signs-atmo', storefrontSignShaderCode(true))
    checkWgsl('fittings', fittingsWgsl())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
