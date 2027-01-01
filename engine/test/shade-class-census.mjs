// How the shading classes share out the picture's 16 x 16 pixel tiles (WS1 Slice S0b, #2646), which decides whether tiled
// class shading is built. The class picture (march-shade.ts `CLASS_VIEW`) paints every pixel its class: sky, ground, wall,
// soft or clear. A tile is drawn once for each class in it, so where more than 45 % of the tiles that are not all sky
// hold three classes or more, the plan drops the idea ("DROP A": slices S5, S6 and S7).
//
//   node test/shade-class-census.mjs --cpu     the rule, the tile count and the shader as built; no browser, no GPU
//   node test/shade-class-census.mjs [--dist dist-sf [--built | --code <engine folder>]] [--size 3384x1289] [--png <folder>]
//        Clay St from Powell on Ultra at render scale 1, by day, at dusk and on a rainy night. Needs a built SF folder
//        (`node sf/build.ts --fast --out <dir>`) and a GPU turn. This checkout's page is laid over it unless `--built`.
//
// What is counted is the frame's own shade pass: its next draw goes to a texture of this check's, with the page's own flags,
// jitter and leaf meshes, and is read back in linear light. The same frame's packed surface words are read with it, and the
// TypeScript rule must name the class of every pixel the shader named.
//
// GO and DROP A are both answers, and both exit 0. Exit 1 means nothing was decided: a pixel of no class, a pixel the two
// rules disagree on, or a page that was not in the state asked for.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import {
  CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, SHADE_CLASS_COLOURS, SHADE_CLASS_NAMES, SHADE_CLASS_OF_STUFF,
  SHADE_CLASS_WGSL, shadeClassOf,
} from '../page/march-shade/shade-class.ts'
import { BARE_WOOD } from '../page/march/materials.ts'

const TILE = 16
/** WS1 §7: the most of the tiles that are not all sky that may hold three classes or more. */
export const THREE_PLUS_MAX = 0.45

/**
 * The classes in each 16 x 16 tile of a picture (one class a pixel, 1 to 5, by rows). The tiles cut by the right and
 * bottom edges count as tiles, as the GPU would draw them. Sky is a class of a tile it shares: only a tile of nothing
 * else is left out. The shares are of the tiles left, but `perClassPixelShare`, which is of every pixel.
 */
export function countTiles16(classGrid, width, height) {
  if (!(width > 0 && height > 0) || classGrid.length !== width * height) throw new RangeError(`${classGrid.length} pixels are not ${width} x ${height}`)
  const across = Math.ceil(width / TILE), masks = new Uint8Array(across * Math.ceil(height / TILE)), pixels = [0, 0, 0, 0, 0, 0]
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const c = classGrid[y * width + x]
    if (!(c >= CLASS_SKY && c <= CLASS_CLEAR)) throw new RangeError(`pixel ${x},${y} is of no class (${c})`)
    pixels[c]++
    masks[(y >> 4) * across + (x >> 4)] |= 1 << c
  }
  const holding = [0, 0, 0, 0, 0, 0]
  let nonSkyTiles = 0
  for (const mask of masks) {
    if (mask === 1 << CLASS_SKY) continue
    nonSkyTiles++
    let n = 0
    for (let bits = mask; bits; bits &= bits - 1) n++
    holding[n]++
  }
  const share = (n) => (nonSkyTiles ? n / nonSkyTiles : 0), threePlusClassShare = share(holding[3] + holding[4] + holding[5])
  return {
    totalTiles: masks.length, nonSkyTiles, singleClassShare: share(holding[1]), twoClassShare: share(holding[2]), threePlusClassShare,
    perClassPixelShare: Object.fromEntries(SHADE_CLASS_NAMES.slice(1).map((name, i) => [name, pixels[i + 1] / classGrid.length])),
    // (A picture of nothing but sky says nothing for the tiles.)
    pass: nonSkyTiles > 0 && threePlusClassShare <= THREE_PLUS_MAX,
  }
}

/** The const line of a switch in the shader, swapped as `march.reshade`'s callers swap it. */
const swapClassView = (wgsl) => wgsl.replace('const CLASS_VIEW: bool = false;', 'const CLASS_VIEW: bool = true;')

/**
 * Another table, printed beside the verdict and never judged: concrete that is not a floor and wood that is not a trunk or a pole
 * counted as wall. A material has one class, so the shipped rule calls a concrete front ground and a wooden door soft.
 */
export function classByUse(packed, c) {
  const stuff = packed & 15, face = (packed >>> 20) & 7
  const built = (c === CLASS_GROUND && stuff === 7 && face !== 3) || (c === CLASS_SOFT && stuff === 10 && !BARE_WOOD.includes((packed >>> 8) & 255))
  return built ? CLASS_WALL : c
}

async function cpuTests() {
  const { test } = await import('node:test')
  const { spawnSync } = await import('node:child_process')
  const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { homedir, tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } = await import('../page/march/config.ts')
  const { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } = await import('../page/march/materials.ts')
  const { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } = await import('../page/march/wgsl-lib.ts')
  const { shadeCode } = await import('../page/march-shade.ts')
  const { SUN_AROUND, SUN_SIDE, SUN_TILE } = await import('../page/sun.ts')
  const { WATER_CAUSTICS_WGSL, waterCausticsBinding } = await import('../page/water.ts')
  const shade = ({ surveyedWalls = true, bricks = false, f16 = false, probe = false, trails = true } = {}) => shadeCode(
    { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } },
    {
      GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
      sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
      WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
    }, f16, probe, trails)
  const HIT = 1 << 23

  test('every material has the class meant for it, by the names in materials()', () => {
    const table = readFileSync(new URL('../page/march/materials.ts', import.meta.url), 'utf8').split('export function materials()')[1].split('const out')[0]
    const names = [...table.matchAll(/^\s*\['#[0-9a-f]{6}'.*?\],(?: \/\/ (\w+))?/gm)].map((m) => m[1] ?? 'nothing')
    const meant = {
      nothing: CLASS_WALL, earth: CLASS_SOFT, rock: CLASS_SOFT, grass: CLASS_SOFT, sand: CLASS_SOFT, water: CLASS_CLEAR, asphalt: CLASS_GROUND, concrete: CLASS_GROUND,
      brick: CLASS_WALL, plaster: CLASS_WALL, wood: CLASS_SOFT, glass: CLASS_CLEAR, steel: CLASS_WALL, leaves: CLASS_SOFT, roofing: CLASS_WALL, lamp: CLASS_WALL,
    }
    assert.deepEqual(names, Object.keys(meant), 'materials() lists the sixteen in this order')
    names.forEach((name, stuff) => {
      // Whatever else the word holds: paint, looks, level, face, a smooth wall's bits.
      for (const rest of [0, 0xfff0, 0x007f0000, 0xe0000000]) assert.equal(shadeClassOf((HIT | rest | stuff) >>> 0, 12.5, false), meant[name], name)
    })
  })

  test('a miss is sky, and a pane looked through is clear whatever is behind it', () => {
    for (let stuff = 0; stuff < 16; stuff++) {
      assert.equal(shadeClassOf(stuff, -1, false), CLASS_SKY)
      assert.equal(shadeClassOf(HIT | stuff, -1, false), CLASS_SKY)
      assert.equal(shadeClassOf(stuff, 4, false), CLASS_SKY)
      assert.equal(shadeClassOf(HIT | stuff, 0, false), SHADE_CLASS_OF_STUFF[stuff])
      for (const packed of [stuff, HIT | stuff]) assert.equal(shadeClassOf(packed, packed & HIT ? 4 : -1, true), CLASS_CLEAR)
    }
  })

  test('the WGSL holds the same table and colours, and leaves its helper by one return', () => {
    const word = (name) => Number(new RegExp(`const ${name} = (0x[0-9a-f]+)u;`).exec(SHADE_CLASS_WGSL)[1])
    const [lo, hi] = [word('SHADE_CLASS_LO'), word('SHADE_CLASS_HI')]
    for (let stuff = 0; stuff < 16; stuff++) assert.equal(((stuff >= 8 ? hi : lo) >>> (4 * (stuff & 7))) & 15, SHADE_CLASS_OF_STUFF[stuff])
    SHADE_CLASS_NAMES.forEach((name, c) => assert.ok(SHADE_CLASS_WGSL.includes(`const CLASS_${name.toUpperCase()} = ${c}u;`), name))
    assert.equal(SHADE_CLASS_WGSL.match(/\breturn\b/g).length, 1)
    assert.doesNotMatch(SHADE_CLASS_WGSL, /textureLoad|pool\[|@binding|override/)
    const colours = [...SHADE_CLASS_WGSL.split('array<vec3f, 6>(')[1].matchAll(/vec3f\(([^)]+)\)/g)].map((m) => m[1].split(', ').map(Number))
    assert.deepEqual(colours, SHADE_CLASS_COLOURS)
    assert.equal(new Set(colours.map(String)).size, 6)
    for (const c of colours) assert.ok(c.every((v) => v === 0 || v === 1), 'exact in every colour format')
  })

  test('off as shipped, the picture is one dead block and the shader is otherwise the same', () => {
    for (const options of [{}, { f16: true }, { surveyedWalls: false }, { probe: true }]) {
      const wgsl = shade(options), line = 'const CLASS_VIEW: bool = false;'
      assert.equal(wgsl.split(line).length, 2, 'one const line, off')
      const block = /\n  if \(CLASS_VIEW\) \{\n    return Drawn\([^\n]+\);\n  \}/g
      assert.equal(wgsl.match(block)?.length ?? 0, options.probe ? 0 : 1)
      // All of it taken out, nothing of it is left in what is drawn. (The class pipelines' own gates are shade-class-gates.mjs's.)
      const rest = wgsl.replace(line, '').replace(SHADE_CLASS_WGSL, '').replace(block, '')
      assert.doesNotMatch(rest, /\bCLASS_VIEW\b|SHADE_CLASS_COLOUR/)
    }
    // Ahead of the sky's early way out, or the sky would keep its own colour.
    const fs = shade().split('@fragment fn fs(')[1]
    const view = fs.indexOf('if (CLASS_VIEW)'), sky = fs.search(/if \(CLASS == CLASS_SKY \|\| .*!hasPane && hit\.t < 0\.0\)+ \{/)
    assert.ok(view > 0 && sky > 0, `both are there: the picture at ${view}, the sky's way out at ${sky}`)
    assert.ok(view < sky)
  })

  test('naga accepts the shade with the picture off and on', () => {
    const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
    assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')
    const dir = mkdtempSync(join(tmpdir(), 'shade-class-naga-'))
    try {
      const modules = [{}, { f16: true }, { bricks: true }, { probe: true }, { trails: false }, { surveyedWalls: false }]
      const modes = [{}, { MIRRORS: false }, { FAST_SHADE: true }, { USE_GTAO: true, USE_GI: true, NIGHT: true, USE_RESTIR: true, SPLIT_REFL: true }]
      for (const [m, module] of modules.entries()) for (const [k, mode] of modes.entries()) for (const on of [false, true]) {
        let wgsl = shade(module)
        for (const [name, value] of Object.entries(mode)) {
          const was = `override ${name}: bool = ${!value};`
          assert.ok(wgsl.includes(was), was)
          wgsl = wgsl.replace(was, `override ${name}: bool = ${value};`)
        }
        const file = join(dir, `shade-${m}-${k}-${on}.wgsl`)
        writeFileSync(file, on ? swapClassView(wgsl) : wgsl)
        const got = spawnSync(naga, [file], { encoding: 'utf8' })
        assert.equal(got.status, 0, `${JSON.stringify(module)} ${JSON.stringify(mode)} CLASS_VIEW=${on}:\n${got.stderr || got.stdout}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** A picture of whole tiles, each given by the classes in it (the first fills it, the others take a pixel each). */
  const picture = (tiles, across) => {
    const width = across * TILE, height = (tiles.length / across) * TILE, grid = new Uint8Array(width * height)
    tiles.forEach((classes, t) => {
      const x0 = (t % across) * TILE, y0 = Math.floor(t / across) * TILE
      for (let y = 0; y < TILE; y++) grid.fill(classes[0], (y0 + y) * width + x0, (y0 + y) * width + x0 + TILE)
      classes.slice(1).forEach((c, i) => { grid[(y0 + TILE - 1) * width + x0 + TILE - 1 - i] = c })
    })
    return [grid, width, height]
  }
  const fill = (n, classes) => Array(n).fill(classes)

  test('tiles are counted by the classes in them, those of sky alone aside', () => {
    const got = countTiles16(...picture([[1], [1], [2], [1, 3], [2, 3], [2, 3, 4], [1, 2, 3, 4], [5, 1, 2, 3, 4]], 4))
    assert.deepEqual({ ...got, perClassPixelShare: null }, { totalTiles: 8, nonSkyTiles: 6, singleClassShare: 1 / 6, twoClassShare: 2 / 6, threePlusClassShare: 3 / 6, perClassPixelShare: null, pass: false })
    const pixels = Object.values(got.perClassPixelShare)
    assert.ok(Math.abs(pixels.reduce((a, b) => a + b) - 1) < 1e-12)
    assert.equal(got.perClassPixelShare.clear, (256 - 4) / (8 * 256))
  })

  test('the tiles the edges cut are tiles', () => {
    const grid = new Uint8Array(17 * 18).fill(CLASS_WALL)
    grid[17 * 18 - 1] = CLASS_GROUND
    const got = countTiles16(grid, 17, 18)
    assert.equal(got.totalTiles, 4)
    assert.deepEqual([got.singleClassShare, got.twoClassShare], [3 / 4, 1 / 4])
  })

  test('45 % of the tiles with three classes passes, more does not, and sky tiles do not dilute it', () => {
    const at = (three) => countTiles16(...picture([...fill(three, [2, 3, 5]), ...fill(100 - three, [3]), ...fill(100, [1])], 10))
    assert.equal(at(45).threePlusClassShare, 0.45)
    assert.equal(at(45).pass, true)
    assert.equal(at(46).pass, false)
    assert.equal(at(0).pass, true)
    assert.equal(countTiles16(...picture(fill(4, [1]), 2)).pass, false, 'nothing but sky decides nothing')
  })

  test('a pixel of no class, or a picture of another size, is refused', () => {
    for (const bad of [0, 6, 255]) assert.throws(() => countTiles16(Uint8Array.of(3, bad), 2, 1), /of no class/)
    assert.throws(() => countTiles16(new Uint8Array(5), 2, 2), /are not 2 x 2/)
  })

  test('the other table moves upright concrete and joinery to the walls and nothing else', () => {
    const word = (stuff, face, paint = 0) => (HIT | stuff | (paint << 8) | (face << 20)) >>> 0
    const by = (packed) => classByUse(packed, shadeClassOf(packed, 1, false))
    assert.equal(by(word(7, 3)), CLASS_GROUND)
    assert.equal(by(word(7, 1)), CLASS_WALL)
    assert.equal(by(word(6, 1)), CLASS_GROUND)
    assert.equal(by(word(10, 1, 9)), CLASS_WALL)
    for (const paint of BARE_WOOD) assert.equal(by(word(10, 1, paint)), CLASS_SOFT)
    assert.equal(classByUse(word(7, 1), CLASS_CLEAR), CLASS_CLEAR, 'behind a pane it stays clear')
  })
}

/**
 * In the page: the next frame drawn, with its shade pass's colour kept. Nothing from outside it, so its text runs there.
 * Answers each pixel's colour as three bits (red 4, green 2, blue 1; 255 where a channel is neither 0 nor 1) and its surface word.
 */
async function classFrame() {
  const e = globalThis.engine, m = e.march, device = e.gpu.device, draw = m.draw
  let got = null, late = false
  try {
    await new Promise((done, fail) => {
      const limit = setTimeout(() => fail(new Error('the page drew no frame in 30 s')), 30_000)
      m.draw = (encoder, to, view, flags, ...rest) => {
        if (got) { late = true; return draw.call(m, encoder, to, view, flags, ...rest) }
        const format = to.format ?? e.gpu.sceneFormat, size = to.allocSize ?? to.size
        const texture = device.createTexture({ label: 'shade-class-census', size: [size[0], size[1]], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
        got = { texture, color: texture.createView(), width: to.size[0], height: to.size[1], mirrors: (flags & 2) !== 0 }
        // The wash of the neon signs is added over the shade by a pass of its own.
        const neon = m.neonLights
        m.neonLights = []
        try {
          return draw.call(m, encoder, { color: got.color, depth: to.depth, size: to.size, allocSize: to.allocSize, uvScale: to.uvScale, format }, view, flags, ...rest)
        } finally {
          m.neonLights = neon
          // (The frame submits before this runs, and the page rests: the surface words stay this frame's.)
          queueMicrotask(() => { e.resting = true; clearTimeout(limit); done() })
        }
      }
    })
    const { width, height } = got, glass = got.mirrors && m.glassReady
    const { samples, vis0 } = await m.captureBuffers({ color: got.color, width, height })
    if (late) throw new Error('another frame was drawn before this one was read')
    const bits = new Uint8Array(width * height), words = new Uint32Array(width * height)
    for (let i = 0; i < bits.length; i++) {
      const [r, g, b] = [samples[i * 9], samples[i * 9 + 1], samples[i * 9 + 2]]
      bits[i] = [r, g, b].every((v) => v === 0 || v === 1) ? r * 4 + g * 2 + b : 255
      words[i] = vis0.values[i * 4 + 3]
    }
    const text = (bytes) => { const parts = []; for (let i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000))); return btoa(parts.join('')) }
    return { width, height, glass, bits: text(bits), words: text(new Uint8Array(words.buffer)), hour: e.hour, rain: e.rain, scale: e.scale, decals: m.decalSystem?.count ?? 0, faults: (e.gpu.faults ?? []).slice(0, 3) }
  } finally {
    m.draw = draw
    got?.texture.destroy()
    e.resting = false
  }
}

async function gpuCensus() {
  const { existsSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { arg, CHROME, has, here, launchChrome, turn } = await import('./kit.mjs')
  const { ROUTES, ROUTE_START_M, routeMath, routeQuery } = await import('./play-route.mjs')
  const { encodePngRgba } = await import('./clay-tone.mjs')
  const dist = resolve(here, arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf')), png = arg('png', ''), size = arg('size', '3384x1289').split('x').map(Number)
  if (size.length !== 2 || !size.every((n) => Number.isInteger(n) && n >= TILE)) { console.error('--size is <width>x<height> in pixels'); return 1 }
  if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`nothing was counted: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.ts --fast --out <dir>, and pass --dist <dir>)`); return 1 }
  if (png) mkdirSync(png, { recursive: true })
  const failures = []
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  const STATIONS = [{ name: 'day', hour: 13, rain: 0 }, { name: 'dusk', hour: 18.4, rain: 0 }, { name: 'rain-night', hour: 22, rain: 0.6 }]
  const route = ROUTES.clay, math = routeMath(), [x, z] = math.pointAt(route.line, ROUTE_START_M), yaw = math.along(route.line, x, z).heading + Math.PI / 2
  const classOfBits = new Uint8Array(256)
  SHADE_CLASS_COLOURS.forEach(([r, g, b], c) => { classOfBits[r * 4 + g * 2 + b] = c })
  const pct = (v) => `${(100 * v).toFixed(1)} %`, rows = []

  const back = await turn()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
  let site = null, browser = null
  try {
    site = has('built') ? await (await import('../player/serve.ts')).plain(dist, '127.0.0.1') : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
    browser = await launchChrome({ ...CHROME })
    const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, deviceScaleFactor: 1, bypassCSP: true })
    await context.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
    const page = await context.newPage()
    page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
    await page.goto(`${site.url}/sf/index.html?${routeQuery(route, { ...STATIONS[0], query: 'intro=0&cars=0&people=0&scale=1' })}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || globalThis.engine?.seen?.whole > 0, null, { timeout: 300_000 })
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('the page failed to open')
    const stand = (at) => page.evaluate(({ x, z, yaw, hour, rain }) => {
      const e = globalThis.engine
      e.realmControls?.fold?.(true) // opened at a place, the page starts on its settings
      e.me.walk(false)
      Object.assign(e.pose, { x, z, y: e.ground(x, z) + 3, yaw, pitch: -0.05 })
      e.scale = 1; e.hour = hour; e.rain = rain
    }, { x, z, yaw, ...at })
    const whole = () => page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.ready > 0 && s.wanted === 0 && s.stale === 0 }, null, { timeout: 120_000 })
    await stand(STATIONS[0]); await page.waitForTimeout(1000); await whole()

    const met = await page.evaluate(async () => {
      let met = 0
      // (The same swap as `swapClassView`, which the page does not have.)
      const swap = (wgsl) => wgsl.replace('const CLASS_VIEW: bool = false;', () => { met++; return 'const CLASS_VIEW: bool = true;' })
      await globalThis.engine.march.reshade(swap)
      return met
    })
    if (!met) throw new Error('the page\'s shade has no `const CLASS_VIEW` line: the build is older than this check')

    for (const station of STATIONS) {
      await stand(station); await page.waitForTimeout(3000); await whole(); await stand(station)
      // The shade asked for, with glass, and not another standing in while it compiles.
      await page.waitForFunction(() => { const m = globalThis.engine.march; return m.shadeDrawn.wanted && m.glassReady }, null, { timeout: 120_000 })
      const got = await page.evaluate(classFrame), { width, height } = got
      const bits = Buffer.from(got.bits, 'base64'), bytes = Buffer.from(got.words, 'base64'), grid = new Uint8Array(width * height), byUse = new Uint8Array(width * height)
      let odd = 0, apart = 0
      for (let i = 0; i < grid.length; i++) {
        const packed = bytes.readUInt32LE(i * 4), c = classOfBits[bits[i]]
        const told = shadeClassOf(packed, packed & (1 << 23) ? 1 : -1, (packed & (1 << 24)) !== 0)
        if (!c) odd++; else if (c !== told) apart++
        grid[i] = c; byUse[i] = classByUse(packed, c)
      }
      if (png) {
        const rgba = new Uint8Array(grid.length * 4)
        grid.forEach((c, i) => rgba.set([...SHADE_CLASS_COLOURS[c].map((v) => v * 255), 255], i * 4))
        writeFileSync(join(png, `shade-class-${station.name}.png`), encodePngRgba(width, height, rgba))
      }
      check(odd === 0, `${station.name}: every pixel is of one class (${odd} of ${grid.length} are of none; ${got.decals} decals are drawn over the shade)`)
      check(apart === 0, `${station.name}: the shader and the TypeScript rule name the same class (${apart} pixels apart)`)
      check(got.glass, `${station.name}: panes are looked through`)
      check(width === size[0] && height === size[1], `${station.name}: drawn at ${width} x ${height}, render scale 1`)
      check(Math.abs(got.hour - station.hour) < 0.2 && Math.abs(got.rain - station.rain) < 0.1, `${station.name}: ${Number(got.hour).toFixed(1)} h with rain ${Number(got.rain).toFixed(2)}, as asked`)
      check(got.faults.length === 0, `${station.name}: no WebGPU fault${got.faults.length ? ` (${got.faults.join('; ').slice(0, 400)})` : ''}`)
      if (!odd) rows.push({ name: station.name, tiles: countTiles16(grid, width, height), byUse: countTiles16(byUse, width, height) })
    }
  } catch (error) {
    failures.push(String(error?.stack ?? error))
  } finally {
    await browser?.close().catch(() => {})
    site?.stop?.()
    back()
  }

  if (rows.length) {
    console.log(`\n| station | tiles | not all sky | 1 class | 2 classes | 3 or more | ${SHADE_CLASS_NAMES.slice(1).map((n) => `${n} px`).join(' | ')} | 3 or more, by use |`)
    console.log(`|${'---|'.repeat(12)}`)
    for (const { name, tiles: t, byUse } of rows) console.log(`| ${name} | ${t.totalTiles} | ${t.nonSkyTiles} | ${pct(t.singleClassShare)} | ${pct(t.twoClassShare)} | ${pct(t.threePlusClassShare)} | ${Object.values(t.perClassPixelShare).map(pct).join(' | ')} | ${pct(byUse.threePlusClassShare)} |`)
    console.log('(By use: upright concrete and joinery counted as wall. Not judged.)\n')
  }
  if (rows.some((r) => !r.tiles.nonSkyTiles)) failures.push('a station showed nothing but sky')
  if (failures.length) { console.error(`VERDICT: none, nothing was decided\n  ${failures.join('\n  ')}`); return 1 }
  const worst = rows.reduce((a, b) => (b.tiles.threePlusClassShare > a.tiles.threePlusClassShare ? b : a))
  console.log(`VERDICT: ${rows.every((r) => r.tiles.pass) ? 'GO' : 'DROP A'} (at most ${pct(worst.tiles.threePlusClassShare)} of the tiles that are not all sky hold three classes or more, at ${worst.name}; the limit is ${pct(THREE_PLUS_MAX)})`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--cpu')) await cpuTests()
  else process.exit(await gpuCensus())
}
