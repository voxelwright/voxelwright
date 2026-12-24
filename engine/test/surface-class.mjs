// CPU only. As in asphalt-look.mjs, run the scalar WGSL bodies against their TS mirrors. The second half reads the
// primary shade as built: what a surveyed wall, an indoor wall, a quarter cell and cloth take from the class table, and
// that naga accepts every variant in both styles. test/brick-surface.mjs and test/style-c-walls.mjs look at frames.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EDITS, LIT_LETTERS, PANES, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT, materials } from '../page/march/materials.ts'
import { AIR, EDITED, FOG, GLASS, GLOBALS, HANDOVER, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { visCode } from '../page/march-trace/vis.ts'
import { STYLE_C } from '../page/style.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WALL_DETAIL_WGSL, WALL_PACK_WGSL, WALL_SURFACE } from '../page/wall-surface.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'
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

test('all seven wall finishes give a class, and two lips for every joint', () => {
  assert.match(WALL_DETAIL_WGSL, /fn wallDetail\(.*\) -> WallDetail/)
  const classes = [...WALL_DETAIL_WGSL.matchAll(/result = wallDetailResult\(.*, SURFACE_(\w+), tone, bed, seam, seen, (true|false)\);/g)].map(m => `${m[1]} ${m[2]}`)
  assert.deepEqual(classes, ['BRICK true', 'STONE false', 'WOOD false', 'CONCRETE false', 'BRICK true', 'PAINTED false', 'STUCCO false'])
  assert.match(WALL_DETAIL_WGSL, /wallLine\(x, size, px\), wallLine\(x \+ w, size, px\), wallLine\(x - w, size, px\)/)
  assert.match(WALL_DETAIL_WGSL, /max\(bed.x, seam.x\) \* seen/)
})

// ── The primary shade as built (Slice 6, #2648 and #2580) ────────────────────

const world = (surveyedWalls, bricks = false) => ({ stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } })
const shade = (at, { f16 = false, probe = false, trails = true } = {}) => shadeCode(at, {
  GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
  sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
  WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
}, f16, probe, trails)
const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const body = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, name)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(start, i)
}
/** The conditions of the `if`s whose block holds `text`, outermost first. */
const guards = (source, text, from = 0) => {
  const at = source.indexOf(text, from), open = []
  assert.ok(at >= 0, text)
  for (let i = 0; i < at; i++) {
    if (source[i] === '{') open.push(source.slice(Math.max(source.lastIndexOf(';', i), source.lastIndexOf('{', i - 1), source.lastIndexOf('}', i)) + 1, i).trim())
    else if (source[i] === '}') open.pop()
  }
  return open
}

const built = plain(shade(world(true)))
const surface = body(built, 'surfaceOf'), lit = body(built, 'litPrimary')

test('a surveyed wall takes albedo, roughness, tilt and cavity from its class', () => {
  for (const surveyed of [true, false]) {
    const code = shade(world(surveyed))
    assert.equal(code.split(SURFACE_CLASS_WGSL).length, 2, 'the class table is spliced once')
    assert.equal(code.split(WALL_DETAIL_WGSL).length, surveyed ? 2 : 1)
  }
  const cladding = guards(surface, 'let cladding = wallDetail(')
  assert.ok(cladding.includes('if (onWall && !FAST_SHADE)'), cladding.join(' > '))
  assert.match(surface, /albedo = cladding\.albedo; classRough = cladding\.rough; wallTilt = cladding\.tilt; cavity = surfaceCavity\(cladding\.joint\);/)
  assert.match(surface, /result\.rough = select\(pagedSurf\.roughness, classRough, classRough >= 0\.0 && !bwSmooth\);/)
  // The tangent wallDetail measures along, and up.
  assert.match(WALL_DETAIL_WGSL, /let tangent = vec2f\(n\.z, -n\.x\);/)
  assert.match(surface, /normalize\(n \+ vec3f\(n\.z \* wallTilt\.x, wallTilt\.y, -n\.x \* wallTilt\.x\)\)/)
})

test('triplanar noise stays off surveyed walls, and mortar off quarter cells', () => {
  const noise = guards(surface, 'archTriplanarDetail(').at(-1)
  assert.match(noise, /&& !onWall &&/)
  assert.match(surface, /archTriplanarDetail\([^;]*, archSharp, quarterCell\);/)
  assert.match(surface, /let quarterCell = \(hit\.kind & 64u\) != 0u;/)
  assert.match(surface, /if \(quarterCell \|\| wallIndoor\(roadMeta\)\) \{ albedo = plain; if \(!quarterCell\) \{ classRough = SURFACE_STUCCO\.baseRough; \} \} else \{/)
  for (const surveyed of [true, false]) assert.match(body(plain(shade(world(surveyed))), 'surfaceOf'), /paint\(paintKind, [^;]*hit\.level == 0u && faced && !quarterTrim\), qc,/)
})

test('a joint keeps its whole cavity from the sky and part of it from every lamp path', () => {
  const softened = lit.indexOf('ambientAo = mix(ambientAo, mix(vec3f(1.0), ambientAo, 0.76), giMix);')
  const cavity = lit.indexOf('ambientAo *= surface.cavity; specAo *= surface.cavity;')
  assert.ok(softened > 0 && cavity > softened && lit.indexOf('var effAmbientAo = ambientAo;') > cavity, 'the bounce does not soften a joint')
  assert.match(lit, /let lampCavity = surfaceLampCavity\(surface\.cavity\);/)
  assert.match(lit, /\* ptGainPre \* lampCavity;/)
  assert.match(lit, /let ptGain = [^;]*\* lampCavity;/)
  for (const lamps of ['evalClusteredLocalLights', 'evalLocalLights']) assert.match(lit, new RegExp(`= ${lamps}\\([^;]*\\) \\* ptGain;`))
})

test('flat walls and quarter cells take no crevice or bent normal from the brickmap', () => {
  assert.match(lit, /let flatWall = onWall \|\| \(hit\.kind & 64u\) != 0u;/)
  // The gather's and the lean path's crevice, then the ambient's bent normal.
  let at = -1
  for (let i = 0; i < 2; i++) {
    at = lit.indexOf('let cAo =', at + 1)
    assert.match(guards(lit, 'let cAo =', at).at(-1), /&& !flatWall\)$/)
  }
  assert.equal(lit.indexOf('let cAo =', at + 1), -1)
  assert.match(guards(lit, 'brickOctDecode(').at(-1), /&& !flatWall &&/)
  assert.equal(lit.split('brickOctDecode(').length, 2)
})

test('cloth hangs still and is matte', () => {
  assert.match(surface, /let cloth = stuff == 13u && \(hit\.kind & 128u\) != 0u;/)
  assert.match(surface, /var classRough = select\(-1\.0, SURFACE_CANVAS\.baseRough, cloth\);/)
  for (const sway of ['evalLeafClusterDetail(', 'let fl = sin(']) assert.ok(guards(surface, sway).some(g => /stuff == 13u && !cloth/.test(g)), sway)
  assert.match(lit, /min\(surface\.rough, 0\.22\), \(hit\.kind & 128u\) != 0u && stuff != 13u\)/)
})

test("a wall's packed word tells a room's side without moving its angle, shade or sunlight", () => {
  // WALL_PACK_WGSL in JavaScript, with its own shifts and masks. An f32 holds whole numbers up to 2^24.
  const field = (name) => WALL_PACK_WGSL.match(new RegExp(`fn ${name}\\([^{]*\\{[^]*?\\n?\\}`))[0]
  const [turnMask] = field('wallNormal').match(/& (\d+)u/).slice(1).map(Number)
  const [[a, am], [b, bm]] = [...field('wallShade').matchAll(/>> (\d+)u\) & (\d+)u/g)].map(m => [Number(m[1]), Number(m[2])])
  const indoorBit = Number(field('wallIndoor').match(/0x[0-9a-f]+/)[0])
  assert.match(WALL_SURFACE, /let indoor = \(u32\(roadField\[won \+ 9u\]\) >> 10u\) & 1u;/)
  const at = Number(WALL_SURFACE.match(/\(indoor << (\d+)u\)/)[1])
  assert.equal(2 ** at, indoorBit)
  for (const indoor of [0, 1]) for (const turn of [0, 1, 2048, 4095]) for (const dim of [0, 17, 31]) for (const sun of [0, 40, 63]) {
    const word = 1 + turn + dim * 2 ** a + sun * 2 ** b + indoor * 2 ** at
    assert.equal(Math.fround(word), word)
    const code = word - 1
    assert.deepEqual([code & turnMask, (code >> a) & am, (code >> b) & bm, (code & indoorBit) !== 0], [turn, dim, sun, indoor === 1])
  }
})

const NAGA = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)

test(`naga accepts every variant of the primary shade, and the pass that tells the walls (style ${STYLE_C ? 'c' : 'default'})`, { skip: NAGA ? false : 'naga binary not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-surface-class-naga-'))
  const modules = {}
  for (const surveyed of [true, false]) for (const bricks of [true, false]) {
    const at = world(surveyed, bricks), name = `sw${+surveyed}-bricks${+bricks}`
    modules[`vis-${name}`] = visCode(at, { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES })
    modules[`shade-${name}-f16`] = shade(at, { f16: true })
    modules[`shade-${name}-probe`] = shade(at, { probe: true })
    modules[`shade-${name}-no-trails`] = shade(at, { trails: false })
    const base = shade(at)
    for (const fast of [true, false]) for (const layered of [true, false]) {
      const fixed = base.replace('override FAST_SHADE: bool = false;', `const FAST_SHADE: bool = ${fast};`)
        .replace('override USE_LAYERED_ASPHALT: bool = true;', `const USE_LAYERED_ASPHALT: bool = ${layered};`)
      assert.doesNotMatch(fixed, /override (?:FAST_SHADE|USE_LAYERED_ASPHALT)/)
      modules[`shade-${name}-fast${+fast}-layered${+layered}`] = fixed
    }
  }
  try {
    for (const [name, code] of Object.entries(modules)) {
      const file = join(dir, `${name}.wgsl`)
      writeFileSync(file, code)
      const r = spawnSync(NAGA, [file], { encoding: 'utf8' })
      assert.equal(r.status, 0, `naga rejected ${name}:\n${r.stderr || r.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The style is read once as a module loads, so the other one needs its own process.
if (STYLE_C) {
  test('the same holds in the default style', () => {
    const location = `data:text/javascript,globalThis.location={search:'?style=default',href:'http://localhost/'}`
    const { NODE_TEST_CONTEXT: _, ...env } = process.env
    const r = spawnSync(process.execPath, ['--import', location, fileURLToPath(import.meta.url)], { encoding: 'utf8', env })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /style default/)
  })
}
