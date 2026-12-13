// Unit proof for #1042 (`?style=c` switch, core `bay_style` flag, and sky/IBL/haze exposure decoupling).
// Proves without relying on noisy cross-session frame diffs (#1016):
//   1. `engine/page/style.ts` is the sole owner of `?style=c` and the five decoupled sky/IBL/haze controls.
//   2. `core.wasm` exports `bay_style(on)` which toggles without panicking and leaves generated town sectors unchanged.
//   3. `Globals` (`GLOBALS_BYTES`, `GLOBALS_SKY_GAIN_F32`) and `ShadeExtra` (`SHADE_EXTRA_BYTES`,
//      `SHADE_EXTRA_SKY_EXPOSURES_F32`) match WGSL struct layouts across both `march-shade.ts` and `march-trace.ts`.
//   4. In either style the low-level marcher has neutral gains when the caller omits the controls,
//      custom knobs move each of the 4 channels independently, and substituting the default uniform identities
//      reduces the generated WGSL back to main's exact expressions.
//   node test/style-flag.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { readSource } from './lib/page-source.mjs'

// The style and all its shader consumers are cached at import. Each launch needs a fresh module graph.
if (parentPort) {
  parentPort.postMessage(await captureMarcher(workerData))
  process.exit(0)
}

async function launch(search) {
  const worker = new Worker(new URL(import.meta.url), { workerData: search })
  const [result] = await once(worker, 'message')
  return result
}

const here = new URL('..', import.meta.url).pathname
let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`) }

// ── 1. style.ts parsing, defaults, resolution, live overrides, and single-owner query check ──
const styleMod = await import('../page/style.ts')

check('Style C is on unless the URL explicitly requests ?style=default', () => {
  assert.equal(styleMod.readVisualStyle(''), 'c')
  assert.equal(styleMod.readVisualStyle('?bay=1&hour=12'), 'c')
  assert.equal(styleMod.readVisualStyle('?style='), 'c')
  assert.equal(styleMod.readVisualStyle('?style=a'), 'c')
  assert.equal(styleMod.readVisualStyle('?style=C'), 'c')
  assert.equal(styleMod.readVisualStyle('?style=c'), 'c')
  assert.equal(styleMod.readVisualStyle('?bay=1&style=c&hour=14'), 'c')
  assert.equal(styleMod.readVisualStyle('?style=default'), 'default')
  assert.equal(styleMod.STYLE, 'c')
  assert.equal(styleMod.STYLE_C, true)
})

check('defaultSkyControls: the switch off is today\'s values; style=c takes the Style C sky (#1051)', () => {
  assert.equal(styleMod.DEFAULT_SKY_EXPOSURE, 1.12)
  assert.equal(styleMod.DEFAULT_ATMO_HAZE_FLOOR, 0.65)
  assert.deepEqual(styleMod.defaultSkyControls('default'), {
    visibleSkyGain: 1.0,
    reflectedSkyGain: 1.0,
    skyShGain: 1.0,
    aerialGain: 1.0,
    atmoHazeFloor: 0.65,
    rayleighScale: [1, 1, 1],
    horizonWhiten: 0,
    clearCloudCover: 0,
    fogLowLying: 0,
    reflectedSkyWhiten: 0,
    goldenHorizonWarm: 0,
    dawnHorizonWhiten: 0,
    nightZenith: [0.006, 0.01, 0.03],
    nightHorizon: [0.03, 0.045, 0.085],
    nightFill: 1,
    nightOvercast: [0.4, 0.43, 0.48],
    nightFillTint: [1, 1, 1],
    nightFillChroma: 0,
    nightFogTint: [0.07, 0.065, 0.075],
    fogBankBreakup: 0,
    fogBankReach: 0,
    fogBankWarm: 0,
    fogBankCloudCover: 0,
    bayWaterStyle: 0,
    foliageClean: 0,
  })
  assert.equal(styleMod.defaultSkyControls('c'), styleMod.STYLE_C_SKY_CONTROLS)
})

check('fogBankDayAmount & fogBankWarmAmount: daytime/dawn bank only; zero with the switch off, at night and without a bank (#1160)', () => {
  const off = styleMod.DEFAULT_SKY_CONTROLS, c = styleMod.STYLE_C_SKY_CONTROLS
  assert.equal(styleMod.fogBankDayAmount(off, 0.78, 1), 0, 'day amount switch off')
  assert.equal(styleMod.fogBankDayAmount(c, 0.78, 0), 0, 'day amount at night')
  assert.equal(styleMod.fogBankDayAmount(c, 0.04, 1), 0, 'day amount without bank')
  assert.equal(styleMod.fogBankDayAmount(c, 0.78, 1), 1, 'day amount on daytime bank')
  assert.equal(styleMod.fogBankWarmAmount(off, 0.02, 0.78, 1), 0, 'switch off')
  assert.equal(styleMod.fogBankWarmAmount(c, 0.02, 0.78, 0), 0, 'night (no daylight)')
  assert.equal(styleMod.fogBankWarmAmount(c, 0.6, 0.78, 1), 0, 'high sun')
  assert.equal(styleMod.fogBankWarmAmount(c, 0.02, 0.04, 1), 0, 'golden-hour haze is not a bank')
  assert.equal(styleMod.fogBankWarmAmount(c, 0.02, 0.78, 1), 1, 'dawn bank')
})

check('a Style C insert that is empty with the switch off leaves no blank line in the legacy shader text (#1117)', () => {
  // A line that holds only `${STYLE_C ? ... : ''}` and a newline adds an empty line to the legacy WGSL, so the
  // shader is no longer byte-identical to main's. Put the newline inside the insert instead. far.ts:368 predates this and is
  // not this check's to change.
  for (const file of ['march.ts', 'march-shade.ts', 'march-trace.ts', 'lights.ts', 'style.ts', 'hero-mesh.ts']) {
    const src = readSource(join(here, 'page', file), 'utf8'), lines = src.split('\n')
    let at = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], start = at
      at += line.length + 1
      if (!/^\s*\$\{STYLE_C \?/.test(line)) continue
      // The insert's own closing brace (braces in the WGSL it carries balance), then: is it empty when off, and alone on its line?
      let depth = 0, end = src.indexOf('${STYLE_C', start) + 1
      for (; end < src.length; end++) { if (src[end] === '{') depth++; else if (src[end] === '}' && --depth === 0) break }
      assert.ok(!(src.slice(end - 4, end + 1) === ": ''}" && src[end + 1] === '\n'), `${file}:${i + 1}: this Style C insert sits on its own line, so the legacy shader gets an empty line`)
    }
  }
})

check('march-shade water fallback matches cs_refl_trace skyWaterBasePhys under Style C (#1159, #1160)', () => {
  const shadeSrc = readSource(join(here, 'page/march-shade.ts'), 'utf8')
  assert.match(shadeSrc, /skyWaterBasePhys\(safe\)/, 'march-shade must evaluate skyWaterBasePhys past water reflection trace cutoff so no seam crosses the bay')
})

check('night-only looks are gated on the night weight, so dusk keeps today\'s lamps and sky (#1117)', () => {
  assert.deepEqual([0, 0.35, 0.5, 1].map(styleMod.nightWeight), [1, 0, 0, 0])
  const march = readSource(join(here, 'page/march.ts'), 'utf8')
  assert.doesNotMatch(march, /hour\(sc\.night|= sc\.nightHorizon/, 'the style\'s night sky must be blended in by nightW, not by day alone')
  assert.match(readFileSync(join(here, '../games/voxels-world/places/sf/main/local-lights.ts'), 'utf8'), /addStreetLamps\(.*nightWeight\(march\.day\)\)/, 'the lamps\' night gain follows daylight, not lamp activation')
  // Round 4: the night fill's tint, grey-out and fog colour are blended in by nightW, and the default controls leave the
  // fill and fog numbers exactly as they were (tint 1, grey 0.55, fog [0.07, 0.065, 0.075]).
  assert.match(march, /fillGrey = 0\.55 \* \(1 - sc\.nightFillChroma \* nightW\), fillTint = mix\(white, sc\.nightFillTint, nightW\)/, 'night fill tint and chroma follow nightW')
  assert.match(march, /mix\(DEFAULT_SKY_CONTROLS\.nightFogTint, sc\.nightFogTint, nightW\)/, 'night fog tint follows nightW')
  assert.match(readFileSync(join(here, '../games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8'), /const froxelNight = STYLE_C \? nightWeight\(march\.day\) : 0/, 'the froxel fog\'s cobalt night ambient follows the night weight, so dusk keeps today\'s')
})

check('the rain night\'s wall terms follow the rain amount and the car\'s GI-off fill follows the frame\'s GI, so the clear night keeps round 4 (#1117 round 5)', () => {
  const march = readSource(join(here, 'page/march.ts'), 'utf8')
  assert.match(march, /let rain = clamp\(g\.weather\.x, 0\.0, 1\.0\); return .*\(nightGlowW\.x \* \(1\.0 \+ \$\{NIGHT_RAIN_GLOW\.toFixed\(2\)\} \* rain \* nightRed\) \+ nightGlowW\.y \* rain \* nightRed\)/, 'the rain gain and the rain floor and spill are both multiplied by the rain amount and kept to red-dominant paint')
  assert.match(march, /nightRed = smoothstep\(0\.35, 0\.6, \(albedo\.r - max\(albedo\.g, albedo\.b\)\) \/ max\(albedo\.r, 1e-4\)\)/, 'grey walls (concrete, stone, steel) take none of the rain terms')
  for (const k of ['NIGHT_RAIN_GLOW', 'NIGHT_RAIN_FLOOR', 'NIGHT_RAIN_SPILL', 'HERO_NIGHT_NO_GI']) assert.ok(Number.isFinite(styleMod[k]) && styleMod[k] > 0, `${k} is a positive number`)
  const hero = readFileSync(join(here, 'page/hero-mesh/format.ts'), 'utf8') + readFileSync(join(here, 'page/hero-mesh/shaders.ts'), 'utf8') + readFileSync(join(here, 'page/hero-mesh/renderer.ts'), 'utf8')
  assert.match(hero, /export const HERO_VIEW_BYTES = STYLE_C \? 288 : 272/, 'the view grows by exactly the Style C `night` vec4f')
  assert.match(hero, /localLampFrame: vec4f,\$\{STYLE_C \? ' night: vec4f,' : ''\}/, 'the `night` vec4f is the view\'s last field, under Style C only')
  assert.match(hero, /viewWords\[68\] = view\.giActive === false \? 0 : 1/, 'GI counts as on unless a caller says it is off (workbench and podium keep today\'s car)')
  assert.match(hero, /select\(\$\{HERO_NIGHT_NO_GI\.toFixed\(2\)\}, 1\.0, view\.night\.x > 0\.5\)/, 'the GI-off boost fires only where the frame says GI is off')
  assert.match(readFileSync(join(here, '../games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8'), /heroViewScratch\.giActive = giActive/, 'the street car takes the frame\'s GI state')
})

check('fadeSkyControls: today\'s values at k = 0, the style\'s at k = 1, and the switch off is untouched at every k (#1051)', () => {
  const out = styleMod.makeSkyControlsScratch()
  const off = styleMod.DEFAULT_SKY_CONTROLS, c = styleMod.STYLE_C_SKY_CONTROLS
  for (const k of [-1, 0, 0.25, 0.5, 1, 7]) assert.deepEqual({ ...styleMod.fadeSkyControls(off, k, out) }, { ...off, rayleighScale: [1, 1, 1], nightZenith: [...off.nightZenith], nightHorizon: [...off.nightHorizon], nightOvercast: [...off.nightOvercast], nightFillTint: [...off.nightFillTint], nightFogTint: [...off.nightFogTint] }, `defaults stay at k=${k}`)
  assert.deepEqual({ ...styleMod.fadeSkyControls(c, 1, out) }, { ...c, rayleighScale: [...c.rayleighScale], nightZenith: [...c.nightZenith], nightHorizon: [...c.nightHorizon], nightOvercast: [...c.nightOvercast], nightFillTint: [...c.nightFillTint], nightFogTint: [...c.nightFogTint] }, 'k=1 is the style as set')
  const low = styleMod.fadeSkyControls(c, 0, out)
  assert.deepEqual([...low.rayleighScale], [1, 1, 1])
  assert.equal(low.horizonWhiten, 0); assert.equal(low.clearCloudCover, 0); assert.equal(low.atmoHazeFloor, 0.65); assert.equal(low.visibleSkyGain, 1); assert.equal(low.reflectedSkyWhiten, 0)
  assert.equal(low.fogLowLying, c.fogLowLying, 'a low fog bank holds at any sun height (dawn)')
  assert.deepEqual([...low.nightZenith], [...c.nightZenith], 'the night sky is the style\'s at any fade (#1117)'); assert.equal(low.nightFill, c.nightFill)
  assert.equal(low.bayWaterStyle, c.bayWaterStyle, 'Style C Bay water holds at any sun height (day-gated in shader)')
  assert.equal(low.foliageClean, c.foliageClean, 'Style C clean foliage holds at any sun height')
  const mid = styleMod.fadeSkyControls(c, 0.5, out)
  assert.ok(mid.rayleighScale[2] > 1 && mid.rayleighScale[2] < c.rayleighScale[2] && mid.horizonWhiten > 0 && mid.horizonWhiten < c.horizonWhiten, 'in between at k=0.5')
})

check('skyDayFade: none at the horizon, all of it by a sun 0.35 high, smooth between (#1051)', () => {
  assert.equal(styleMod.skyDayFade(-0.3), 0); assert.equal(styleMod.skyDayFade(0.1), 0)
  assert.equal(styleMod.skyDayFade(0.35), 1); assert.equal(styleMod.skyDayFade(0.887), 1); assert.equal(styleMod.skyDayFade(0.449), 1)
  const golden = styleMod.skyDayFade(0.106)
  assert.ok(golden < 0.01, `golden hour (C-04's sun, 0.106 high) keeps today's sky: ${golden}`)
  const mid = styleMod.skyDayFade(0.225)
  assert.ok(mid > 0.3 && mid < 0.7, `in between at 0.225: ${mid}`)
})

check('fogBank: thin haze is not a bank, a real bank is (#1051)', () => {
  assert.equal(styleMod.fogBank(0), 0); assert.equal(styleMod.fogBank(0.04), 0); assert.equal(styleMod.fogBank(0.78), 1); assert.equal(styleMod.fogBank(0.4), 1)
  assert.ok(styleMod.fogBank(0.25) > 0.4 && styleMod.fogBank(0.25) < 0.6)
})

check('frame-scene fades the Style C sky by sun height and keeps it for fog (golden hour must not turn cobalt, #1051)', () => {
  const src = readFileSync(join(here, '../games/voxels-world/places/sf/main', 'frame-scene.ts'), 'utf8')
  assert.match(src, /styleFade = Math\.max\(skyDayFade\(physSun\[1\]\), Math\.min\(1, fogLvl \* 2\)\)/)
  assert.match(src, /fadeSkyControls\(getSkyControls\(\), styleFade, skyControlsScratch\)/)
  assert.match(src, /horizonWarm = goldenWarmAmount\(skyControls, physSun\[1\], fogLvl\)/)
  assert.match(src, /horizonWhiten = horizonWhitenAmount\(skyControls, styleFade, physSun\[1\]\)/)
})

check('goldenWarmAmount and horizonWhitenAmount: golden-hour warm only at a low sun without fog, dawn whiten only under the full style at a low sun, off untouched (#1051)', () => {
  const off = styleMod.DEFAULT_SKY_CONTROLS, c = styleMod.STYLE_C_SKY_CONTROLS
  for (const y of [-0.2, 0.1, 0.3, 0.9]) for (const f of [0, 0.5, 1]) assert.equal(styleMod.goldenWarmAmount(off, y, f), 0, 'switch off: no warm')
  assert.equal(styleMod.goldenWarmAmount(c, 0.106, 0.04) > 0.4, true, 'golden hour (C-04 sun 0.106, thin haze) warms')
  assert.equal(styleMod.goldenWarmAmount(c, 0.45, 0), 0, 'a high sun does not')
  assert.equal(styleMod.goldenWarmAmount(c, 0.05, 0.6), 0, 'a fog bank keeps its own warm cream')
  const out = styleMod.makeSkyControlsScratch()
  for (const y of [-0.2, 0.1, 0.5]) assert.equal(styleMod.horizonWhitenAmount(off, 1, y), 0, 'switch off: no whiten')
  const faded = (k) => styleMod.fadeSkyControls(c, k, out)
  assert.equal(styleMod.horizonWhitenAmount(faded(1), 1, 0.05), c.dawnHorizonWhiten, 'dawn fog (full style, low sun): the dawn whiten')
  assert.equal(styleMod.horizonWhitenAmount(faded(1), 1, 0.6), c.horizonWhiten, 'high sun: the day band')
  assert.equal(styleMod.horizonWhitenAmount(faded(0), 0, 0.05), 0, 'golden hour (style faded out): nothing')
})

check('resolveSkyExposures is bit-exact identity at defaults and decouples independently', () => {
  const out = {
    visibleSkyGain: 0, reflectedSkyGain: 0, skyShGain: 0, aerialGain: 0,
    visibleSkyExposure: 0, reflectedSkyExposure: 0, skyShExposure: 0, aerialExposure: 0,
    atmoHazeFloor: 0,
  }
  const base = (styleMod.DEFAULT_SKY_EXPOSURE + 0.14 * 0.35) * (1 - 0.18 * 0.25)
  styleMod.resolveSkyExposures(base, styleMod.DEFAULT_SKY_CONTROLS, out)
  assert.equal(out.visibleSkyGain, 1.0)
  assert.equal(out.reflectedSkyGain, 1.0)
  assert.equal(out.skyShGain, 1.0)
  assert.equal(out.aerialGain, 1.0)
  assert.equal(out.visibleSkyExposure, base)
  assert.equal(out.reflectedSkyExposure, base)
  assert.equal(out.skyShExposure, base)
  assert.equal(out.aerialExposure, base)
  assert.equal(out.atmoHazeFloor, 0.65)

  const custom = { visibleSkyGain: 0.6, reflectedSkyGain: 0.9, skyShGain: 1.15, aerialGain: 0.75, atmoHazeFloor: 0.25 }
  styleMod.resolveSkyExposures(base, custom, out)
  assert.equal(out.visibleSkyExposure, base * 0.6)
  assert.equal(out.reflectedSkyExposure, base * 0.9)
  assert.equal(out.skyShExposure, base * 1.15)
  assert.equal(out.aerialExposure, base * 0.75)
  assert.equal(out.atmoHazeFloor, 0.25)
})

check('setSkyControls / resetSkyControls mutate safely and reject non-finite or negative values', () => {
  styleMod.resetSkyControls()
  const next = styleMod.setSkyControls({ visibleSkyGain: 0.5, atmoHazeFloor: 0.3, skyShGain: -1, aerialGain: Number.NaN, reflectedSkyGain: Infinity })
  assert.equal(next.visibleSkyGain, 0.5)
  assert.equal(next.atmoHazeFloor, 0.3)
  assert.equal(next.skyShGain, 1.0)
  assert.equal(next.aerialGain, 1.0)
  assert.equal(next.reflectedSkyGain, styleMod.STYLE_C_SKY_CONTROLS.reflectedSkyGain)
  const restored = styleMod.resetSkyControls()
  assert.deepEqual(restored, styleMod.STYLE_C_SKY_CONTROLS)
})

check('style.ts is the sole page module reading ?style from URL query params', () => {
  const pageDir = join(here, 'page')
  const walk = (dir) => {
    const files = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) files.push(...walk(p))
      else if (entry.name.endsWith('.ts')) files.push(p)
    }
    return files
  }
  const offenders = []
  for (const file of walk(pageDir)) {
    if (file.endsWith('/style.ts')) continue
    const src = readFileSync(file, 'utf8')
    if (/\.(?:get|has)\(\s*['"]style['"]\s*\)/.test(src)) offenders.push(file)
  }
  assert.deepEqual(offenders, [], `only style.ts may read ?style: found ${offenders.join(', ')}`)
  const frameSceneSrc = readFileSync(join(here, '../games/voxels-world/places/sf/main', 'frame-scene.ts'), 'utf8')
  assert.doesNotMatch(frameSceneSrc, /Math\.max\(\s*0\.65\s*,/, 'frame-scene.ts must use skyControls.atmoHazeFloor, not hardcoded 0.65')
  assert.match(frameSceneSrc, /Math\.max\(\s*skyControls\.atmoHazeFloor\s*,/, 'frame-scene.ts must clamp atmoHaze with skyControls.atmoHazeFloor')
})

// ── 2. Core WASM `bay_style` export and byte-identical sector output ──
const wasmBytes = readFileSync(join(here, 'page', 'core.wasm'))
const { instance } = await WebAssembly.instantiate(wasmBytes, {})
const core = instance.exports

check('core.wasm exports bay_style and leaves generated town sectors unchanged', () => {
  assert.equal(typeof core.bay_style, 'function', 'core.wasm must export bay_style')
  const readTree = () => {
    const words = core.make_sector(0, 0, 0, 0)
    const ptr = core.tree_words()
    return new Uint32Array(core.memory.buffer, ptr, words).slice()
  }
  core.bay_style(0)
  const treeOff = readTree()
  assert.ok(treeOff.length > 0, 'baseline sector should produce tree words')
  core.bay_style(1)
  const treeOn = readTree()
  assert.deepEqual(treeOn, treeOff, 'bay_style(1) must not alter a generated town sector')
  core.bay_style(0)
})

// ── 3. WGSL struct layout checker (Globals & ShadeExtra across march-shade.ts and march-trace.ts) ──
const parseWgslStructs = (source) => {
  const raw = new Map()
  for (const m of source.matchAll(/struct\s+([A-Za-z0-9_]+)\s*\{([^}]*)\}/g)) {
    raw.set(m[1], m[2].replace(/\/\/[^\n]*/g, ''))
  }
  const cache = new Map()
  const typeLayout = (t) => {
    t = t.trim()
    if (t === 'f32' || t === 'u32' || t === 'i32') return [4, 4]
    if (t === 'mat4x4f') return [64, 16]
    let m = /^vec([234])(f|u|i)$/.exec(t) ?? /^vec([234])<(f32|u32|i32)>$/.exec(t)
    if (m) { const n = +m[1]; return [n === 3 ? 12 : n * 4, n === 2 ? 8 : 16] }
    m = /^array<(.+),\s*(\d+)>$/.exec(t)
    if (m) {
      const [size, align] = typeLayout(m[1])
      const stride = Math.ceil(size / align) * align
      return [stride * +m[2], align]
    }
    if (raw.has(t)) {
      const s = layoutStruct(t)
      return [s.size, s.align]
    }
    throw new Error(`style-flag: unsupported WGSL type ${t}`)
  }
  const layoutStruct = (name) => {
    if (cache.has(name)) return cache.get(name)
    const body = raw.get(name)
    assert.ok(body !== undefined, `struct ${name} not found in WGSL`)
    let at = 0, maxAlign = 1
    const offsets = {}
    for (const field of body.split(/,(?![^<]*>)/).map((f) => f.trim()).filter(Boolean)) {
      const [fname, ftype] = field.split(/:(.*)/s)
      const [size, align] = typeLayout(ftype)
      at = Math.ceil(at / align) * align
      offsets[fname.trim()] = at
      at += size
      maxAlign = Math.max(maxAlign, align)
    }
    const res = { size: Math.ceil(at / maxAlign) * maxAlign, align: maxAlign, offsets }
    cache.set(name, res)
    return res
  }
  return layoutStruct
}

// ── 4. Stand-in WebGPU marcher capture for switch-off and ?style=c ──
async function captureMarcher(search) {
  const saved = {}
  const stubs = {
    navigator: { maxTouchPoints: 0, userAgent: 'node' },
    screen: { width: 1728, height: 924 },
    location: { search },
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  }
  for (const [k, v] of Object.entries(stubs)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k)
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  const shaders = []
  const writes = new Map()
  try {
    const { BAY, prepare } = await import('../page/bay.ts')
    const { getSkyControls } = await import('../page/style.ts')
    const { HERO_SHADER } = await import('../page/hero-mesh.ts')
    let coreStyle
    await prepare({ bay_style(on) { coreStyle = on } })
    const {
      GLOBALS, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32,
      SHADE_EXTRA_BYTES, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32, AIR, LIGHT, DEFAULT_SKY_EXPOSURE,
      marcher, MIRRORS, SHADOWS,
    } = await import('../page/march.ts')
    const buffer = (desc) => ({ label: desc?.label ?? '', size: desc?.size ?? 64, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(desc?.size ?? 64), unmap() {} })
    const device = {
      features: new Set(),
      limits: {},
      createShaderModule({ label, code }) {
        shaders.push({ label: label ?? '', code })
        return { label, async getCompilationInfo() { return { messages: [] } } }
      },
      createBuffer: (d) => buffer(d),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createBindGroup: () => ({}),
      createComputePipeline: () => ({}),
      createComputePipelineAsync: async () => ({}),
      createRenderPipeline: () => ({}),
      createRenderPipelineAsync: async () => ({}),
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {}, end() {} }),
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
        copyBufferToBuffer() {}, copyTextureToTexture() {}, copyBufferToTexture() {}, clearBuffer() {},
        finish: () => ({}),
      }),
      queue: {
        writeBuffer(buf, offset, data) {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
          writes.set(buf, { offset, bytes, label: buf.label ?? '', size: buf.size })
        },
        writeTexture() {},
        submit() {},
        onSubmittedWorkDone: () => Promise.resolve(),
      },
      lost: new Promise(() => {}),
    }
    const world = {
      options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
      levels: Array.from({ length: 8 }, (_, i) => ({ index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000] })),
      stride: 1024, poolBuffer: buffer({ size: 4096 }), topBuffer: buffer({ size: 4096 }), flush() {}, wholeFrom: () => 0,
      info: () => ({ origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] }),
    }
    const m = await marcher(device, 'rg11b10ufloat', world, false, true, [320, 200])
    await m.warmSecondary?.()
    const target = { color: {}, depth: {}, size: [320, 200], format: 'rg11b10ufloat' }
    const view = { eye: [100, 50, 100], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }

    const runDraw = (extra) => {
      writes.clear()
      const enc = device.createCommandEncoder()
      m.draw(enc, target, view, SHADOWS | MIRRORS, 1.0, undefined, undefined, undefined, extra)
      let globalsF32 = null, shadeExtraF32 = null
      for (const [buf, w] of writes.entries()) {
        if (buf === m.globals) globalsF32 = new Float32Array(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength / 4)
        if (w.label === 'march-shade-extra') shadeExtraF32 = new Float32Array(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength / 4)
      }
      return { globalsF32, shadeExtraF32 }
    }

    const defaultDraw = runDraw({ skyExposure: 1.21, skyLutBlend: 1, dayFade: 1 })
    const customDraw = runDraw({
      skyExposure: 1.2,
      visibleSkyGain: 0.65,
      reflectedSkyGain: 0.9,
      skyShExposure: 1.32,
      aerialExposure: 0.84,
      reflectedSkyWhiten: 0.4,
      bayWaterStyle: 0.25,
      foliageClean: 0.75,
      skyLutBlend: 1,
      dayFade: 1,
    })

    const shadeShader = shaders.find((s) => s.code.includes('fn skyBasePhys('))
    const reflShader = shaders.find((s) => s.code.includes('fn reflSkyBasePhys('))
    return {
      constants: { GLOBALS, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32, SHADE_EXTRA_BYTES, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32, AIR, LIGHT, DEFAULT_SKY_EXPOSURE },
      workerStyle: new URLSearchParams(BAY).get('style'), coreStyle, sky: getSkyControls(), hero: HERO_SHADER,
      shadeCode: shadeShader?.code ?? '',
      reflCode: reflShader?.code ?? '',
      defaultDraw,
      customDraw,
    }
  } finally {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
}

const [plain, styleCRun, offRun] = await Promise.all(['', '?style=c', '?style=default'].map(launch))

check('launch and explicit Style C agree on the sky, workers, core and shaders, and the previous look opts out', () => {
  for (const [run, on] of [[plain, true], [styleCRun, true], [offRun, false]]) {
    assert.equal(run.workerStyle, on ? 'c' : 'default')
    assert.equal(run.coreStyle, on ? 1 : 0)
    assert.deepEqual(run.sky, on ? styleMod.STYLE_C_SKY_CONTROLS : styleMod.DEFAULT_SKY_CONTROLS)
    for (const code of [run.constants.LIGHT, run.shadeCode, run.hero]) {
      assert.equal(/nightLift|nightGlow|nightNoGiSky|nightAmb/.test(code), on, 'Style C night shading')
    }
  }
  assert.equal(plain.shadeCode, styleCRun.shadeCode)
  assert.equal(plain.reflCode, styleCRun.reflCode)
})

check('Globals & ShadeExtra WGSL struct layouts match TS byte/offset constants across march-shade and march-trace', () => {
  const { constants, shadeCode, reflCode } = offRun
  assert.ok(shadeCode.length > 0, 'captured march-shade WGSL')
  assert.ok(reflCode.length > 0, 'captured march-trace refl WGSL')

  const globalsLayout = parseWgslStructs(constants.GLOBALS)('Globals')
  assert.equal(globalsLayout.size, constants.GLOBALS_BYTES, 'Globals WGSL size === GLOBALS_BYTES')
  assert.equal(globalsLayout.offsets.lightSun, constants.GLOBALS_LIGHT_SUN_F32 * 4, 'Globals.lightSun offset')
  assert.equal(globalsLayout.offsets.skyGain, constants.GLOBALS_SKY_GAIN_F32 * 4, 'Globals.skyGain offset')

  const shadeExtraShade = parseWgslStructs(shadeCode)('ShadeExtra')
  const shadeExtraRefl = parseWgslStructs(reflCode)('ShadeExtra')
  assert.equal(shadeExtraShade.size, constants.SHADE_EXTRA_BYTES, 'march-shade ShadeExtra size === SHADE_EXTRA_BYTES')
  assert.equal(shadeExtraRefl.size, constants.SHADE_EXTRA_BYTES, 'march-trace ShadeExtra size === SHADE_EXTRA_BYTES')
  assert.equal(shadeExtraShade.offsets.skyExposures, constants.SHADE_EXTRA_SKY_EXPOSURES_F32 * 4, 'march-shade ShadeExtra.skyExposures offset')
  assert.equal(shadeExtraRefl.offsets.skyExposures, constants.SHADE_EXTRA_SKY_EXPOSURES_F32 * 4, 'march-trace ShadeExtra.skyExposures offset')
  assert.equal(shadeExtraShade.offsets.skyReflect, constants.SHADE_EXTRA_SKY_REFLECT_F32 * 4, 'march-shade ShadeExtra.skyReflect offset')
  assert.equal(shadeExtraRefl.offsets.skyReflect, constants.SHADE_EXTRA_SKY_REFLECT_F32 * 4, 'march-trace ShadeExtra.skyReflect offset')
  assert.match(reflCode, /fn reflSkyBasePhys\(rd: vec3f\)[\s\S]*?let whiten = shadeExtra\.skyReflect\.x;[\s\S]*?mix\(phys, vec3f\(max\(phys\.r, max\(phys\.g, phys\.b\)\)\), whiten\)/, 'reflected sky whitening wired into reflSkyBasePhys')
  assert.deepEqual(shadeExtraRefl.offsets, shadeExtraShade.offsets, 'march-trace and march-shade ShadeExtra layouts must agree field-for-field')
})

check('omitted sky controls write neutral uniforms in both styles', () => {
  const { GLOBALS_SKY_GAIN_F32, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32 } = offRun.constants
  for (const [label, run] of [['default', offRun], ['style=c', styleCRun]]) {
    const { globalsF32, shadeExtraF32 } = run.defaultDraw
    assert.ok(globalsF32, `${label}: globals written`)
    assert.ok(shadeExtraF32, `${label}: shadeExtra written`)
    assert.deepEqual(
      Array.from(globalsF32.slice(GLOBALS_SKY_GAIN_F32, GLOBALS_SKY_GAIN_F32 + 4)),
      [1, 1, 1, 1],
      `${label}: Globals.skyGain defaults to [1, 1, 1, 1]`,
    )
    const baseF32 = Math.fround(1.21)
    assert.equal(shadeExtraF32[35], baseF32, `${label}: shadeExtra.skySunDir.w === base skyExposure`)
    assert.deepEqual(
      Array.from(shadeExtraF32.slice(SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_EXPOSURES_F32 + 4)),
      [baseF32, baseF32, baseF32, baseF32],
      `${label}: ShadeExtra.skyExposures equals base skyExposure bit-for-bit across all 4 lanes`,
    )
    assert.deepEqual(
      Array.from(shadeExtraF32.slice(SHADE_EXTRA_SKY_REFLECT_F32, SHADE_EXTRA_SKY_REFLECT_F32 + 3)),
      [0, 0, 0],
      `${label}: ShadeExtra.skyReflect.xyz defaults to [0, 0, 0] when omitted`,
    )
  }
})

check('decoupled custom knobs move all 4 uniform channels independently', () => {
  const { GLOBALS_SKY_GAIN_F32, SHADE_EXTRA_SKY_EXPOSURES_F32, SHADE_EXTRA_SKY_REFLECT_F32 } = offRun.constants
  const { globalsF32, shadeExtraF32 } = offRun.customDraw
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-5, `${msg}: got ${a}, want ${b}`)
  near(globalsF32[GLOBALS_SKY_GAIN_F32 + 0], 0.65, 'Globals.skyGain.x = visibleSkyGain')
  near(globalsF32[GLOBALS_SKY_GAIN_F32 + 1], 0.9, 'Globals.skyGain.y = reflectedSkyGain')
  near(globalsF32[GLOBALS_SKY_GAIN_F32 + 2], 1.32 / 1.2, 'Globals.skyGain.z = skyShGain')
  near(globalsF32[GLOBALS_SKY_GAIN_F32 + 3], 0.84 / 1.2, 'Globals.skyGain.w = hazeGain')

  near(shadeExtraF32[35], 1.2, 'shadeExtra.skySunDir.w stays base skyExposure')
  near(shadeExtraF32[SHADE_EXTRA_SKY_EXPOSURES_F32 + 0], 1.2 * 0.65, 'skyExposures.x = visibleSkyExposure')
  near(shadeExtraF32[SHADE_EXTRA_SKY_EXPOSURES_F32 + 1], 1.2 * 0.9, 'skyExposures.y = reflectedSkyExposure')
  near(shadeExtraF32[SHADE_EXTRA_SKY_EXPOSURES_F32 + 2], 1.32, 'skyExposures.z = skyShExposure')
  near(shadeExtraF32[SHADE_EXTRA_SKY_EXPOSURES_F32 + 3], 0.84, 'skyExposures.w = aerialExposure')
  near(shadeExtraF32[SHADE_EXTRA_SKY_REFLECT_F32 + 0], 0.4, 'skyReflect.x = reflectedSkyWhiten')
  near(shadeExtraF32[SHADE_EXTRA_SKY_REFLECT_F32 + 1], 0.25, 'skyReflect.y = bayWaterStyle')
  near(shadeExtraF32[SHADE_EXTRA_SKY_REFLECT_F32 + 2], 0.75, 'skyReflect.z = foliageClean')
})

check('generated WGSL wires each decoupled channel and reduces to main exact expressions at defaults', () => {
  const { shadeCode, reflCode, constants } = offRun

  // Verify each site reads its own decoupled lane.
  assert.match(constants.AIR, /fn skyBase\(rd: vec3f\) -> vec3f \{ return skyBaseRaw\(rd\) \* g\.skyGain\.x; \}/)
  assert.match(constants.AIR, /fn hazeColour\(rd: vec3f\) -> vec3f \{ return skyBaseRaw\(vec3f\(rd\.x, max\(rd\.y, 0\.02\) \* 0\.3, rd\.z\)\) \* \(1\.6 \* g\.skyGain\.w\); \}/)
  assert.match(constants.LIGHT, /let envSky = mix\(g\.skyHorizon\.rgb, g\.skyZenith\.rgb, pow\(max\(refl\.y, 0\.0\), max\(g\.skyZenith\.a, 0\.25\)\)\) \* g\.skyGain\.y;/)
  assert.match(shadeCode, /fn skyBasePhys\(rd: vec3f\)[\s\S]*?let expo = shadeExtra\.skyExposures\.x;/)
  assert.match(shadeCode, /let shRaw = evalSkyIrradianceSH\(n\) \* \(shadeExtra\.skyExposures\.z \* 0\.31830989\);/)
  assert.match(shadeCode, /var apScatter = ap\.rgb \* shadeExtra\.skyExposures\.w \* shadeExtra\.skyOvercast\.w;/)
  assert.match(reflCode, /fn reflSkyBasePhys\(rd: vec3f\)[\s\S]*?let analytic = skyBaseRaw\(rd\) \* g\.skyGain\.y;[\s\S]*?let expo = shadeExtra\.skyExposures\.y;/)

  // Substitute default uniform identities (`skyGain.{x,y,w} = 1.0`, `skyExposures.{x,y,z,w} = skySunDir.w`)
  // and verify exact reduction back to pre-#1042 main expressions.
  const simplifyDefaults = (wgsl) => wgsl
    .replace(/fn skyBaseRaw\(rd: vec3f\) -> vec3f \{/, 'fn skyBase(rd: vec3f) -> vec3f {')
    .replace(/\nfn skyBase\(rd: vec3f\) -> vec3f \{ return skyBaseRaw\(rd\) \* g\.skyGain\.x; \}/, '')
    .replace('skyBaseRaw(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z)) * (1.6 * g.skyGain.w)', 'skyBase(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z)) * 1.6')
    .replace(/skyBaseRaw\(rd\) \* g\.skyGain\.y/g, 'skyBase(rd)')
    .replace(/ \* g\.skyGain\.y;/g, ';')
    .replace(/shadeExtra\.skyExposures\.[xyzw]/g, 'shadeExtra.skySunDir.w')

  const reducedAir = simplifyDefaults(constants.AIR)
  assert.match(reducedAir, /fn hazeColour\(rd: vec3f\) -> vec3f \{ return skyBase\(vec3f\(rd\.x, max\(rd\.y, 0\.02\) \* 0\.3, rd\.z\)\) \* 1\.6; \}/)
  assert.doesNotMatch(reducedAir, /skyGain|skyBaseRaw/, 'AIR reduces completely with default skyGain=1')

  const reducedLight = simplifyDefaults(constants.LIGHT)
  assert.match(reducedLight, /let envSky = mix\(g\.skyHorizon\.rgb, g\.skyZenith\.rgb, pow\(max\(refl\.y, 0\.0\), max\(g\.skyZenith\.a, 0\.25\)\)\);/)

  const reducedShade = simplifyDefaults(shadeCode)
  assert.match(reducedShade, /fn skyBasePhys\(rd: vec3f\)[\s\S]*?let expo = shadeExtra\.skySunDir\.w;/)
  assert.match(reducedShade, /let shRaw = evalSkyIrradianceSH\(n\) \* \(shadeExtra\.skySunDir\.w \* 0\.31830989\);/)
  assert.match(reducedShade, /var apScatter = ap\.rgb \* shadeExtra\.skySunDir\.w \* shadeExtra\.skyOvercast\.w;/)

  const reducedRefl = simplifyDefaults(reflCode)
  assert.match(reducedRefl, /fn reflSkyBasePhys\(rd: vec3f\)[\s\S]*?let analytic = skyBase\(rd\);[\s\S]*?let expo = shadeExtra\.skySunDir\.w;/)
})

console.log(`style-flag: ${passed} passed`)
