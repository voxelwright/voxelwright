// CPU only. WS1 Slice S3 (#2646): in the primary shade, GI, ReSTIR and GTAO read their half-size textures with one set of
// weights. Reads the shader as built: where the weights are solved, what may use them, that `SHARED_UPSAMPLE = false` is the
// separate read again (what scripts/frame-ledger.mjs times it against), and that naga accepts every variant both ways.
// What it cannot see is the picture: the shared read weighs AO by GI's depth and normal, so its edges move a little.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const shade = ({ surveyedWalls = true, bricks = false, f16 = false, probe = false, trails = true } = {}) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } },
  {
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
/** The conditions of the blocks that hold the character at `at`, outermost first. */
const guards = (source, at) => {
  const open = []
  for (let i = 0; i < at; i++) {
    if (source[i] === '{') open.push(source.slice(Math.max(source.lastIndexOf(';', i), source.lastIndexOf('{', i - 1), source.lastIndexOf('}', i)) + 1, i).trim())
    else if (source[i] === '}') open.pop()
  }
  return open
}
const count = (source, text) => source.split(text).length - 1
const places = (source, text) => [...Array(count(source, text))].reduce((at) => [...at, source.indexOf(text, (at.at(-1) ?? -1) + 1)], [])

/** A switch's const line swapped as the ledger swaps it. */
const swap = (wgsl, name, value) => {
  let met = 0
  const out = wgsl.replace(new RegExp(`const ${name}: (\\w+) = [^;]+;`), (_, type) => { met++; return `const ${name}: ${type} = ${value};` })
  assert.equal(met, 1, `one \`const ${name}\` line`)
  return out
}

const raw = shade(), built = plain(raw), lit = body(built, 'litPrimary')

test('the switch is one const line, on as shipped, that the frame ledger can turn off', () => {
  const ledger = readFileSync(new URL('../../scripts/frame-ledger.mjs', import.meta.url), 'utf8')
  assert.ok(ledger.includes('new RegExp(`(const|override) ${name}: (\\\\w+) = [^;]+;`)'), 'the ledger still swaps a const line this way')
  assert.equal(count(raw, 'const SHARED_UPSAMPLE: bool = true;'), 1)
  assert.equal(swap(raw, 'SHARED_UPSAMPLE', 'false'), raw.replace('const SHARED_UPSAMPLE: bool = true;', 'const SHARED_UPSAMPLE: bool = false;'))
  assert.doesNotMatch(raw, /override SHARED_UPSAMPLE/, 'an override would be another pipeline key')
})

test('the half-size geometry is read in one helper, four texels, with one way out', () => {
  assert.equal(count(built, 'textureLoad(halfGeomTex,'), 4)
  assert.equal(count(body(built, 'computeHalfBilateral'), 'textureLoad(halfGeomTex,'), 4)
  for (const name of ['computeHalfBilateral', 'sampleGtaoWithPlanes', 'gtaoOnHalfGrid', 'sampleGtaoShared', 'sampleHalfWithWeights', 'sampleHalfPairWithWeights']) {
    assert.equal(body(built, name).match(/\breturn\b/g).length, 1, `${name} is single-exit`)
  }
})

test('on: solved once before the AO, and GTAO, GI and ReSTIR read with it', () => {
  assert.match(lit, /let halfEarly = SHARED_UPSAMPLE && \(wantGi \|\| wantRestir\);/)
  const [early, late, ...more] = places(lit, 'hb = computeHalfBilateral(')
  assert.deepEqual(more, [])
  assert.equal(guards(lit, early).at(-1), 'if (halfEarly)')
  assert.equal(guards(lit, late).at(-1), 'if (!SHARED_UPSAMPLE)', 'never both')
  const ao = lit.indexOf('ao = sampleGtaoShared(hb)')
  assert.ok(early < ao && ao < late)
  for (const read of ['sampleHalfWithWeights(giTex, hb)', 'sampleHalfPairWithWeights(restirTex, hb)']) assert.ok(lit.indexOf(read) > late, read)
  // What the early solve is given is what the late one is: nothing between them turns the normal.
  assert.doesNotMatch(lit.slice(early, late), /[;{}] n = /)
  const shared = body(built, 'sampleGtaoShared')
  assert.equal(count(shared, 'textureLoad('), 4)
  assert.equal(count(shared, 'textureLoad(gtaoTex,'), 4)
  assert.doesNotMatch(shared, /exp\(|vis0Tex|halfGeomTex/)
})

test('GTAO of another size keeps its own coordinates and weights', () => {
  const at = lit.indexOf('ao = sampleGtaoShared(hb)')
  assert.equal(guards(lit, at).at(-1), 'if (halfEarly && gtaoOnHalfGrid())')
  assert.match(lit, /ao = sampleGtaoShared\(hb\); \} else \{ gtaoCache = sampleGtaoWithPlanes\(px, linZPrimary, v0Center\); ao = gtaoCache\.ao; \}/)
  assert.match(body(built, 'gtaoOnHalfGrid'), /return shadeExtra\.gtaoInfo\.z > 0\.5 && all\(vec2i\(shadeExtra\.gtaoInfo\.xy\) == vec2i\(shadeExtra\.moonshotInfo\.xy\)\);/)
})

test('reflections keep their own Bayer texels and weights', () => {
  const refl = body(built, 'sampleReflBilateral')
  assert.doesNotMatch(refl, /HalfBilateral|\bhb\b|halfGeomTex/)
  for (const c of ['c00', 'c10', 'c01', 'c11']) assert.ok(refl.includes(`min(${c} * 2 + bOff, maxFull)`), c)
})

test('off, and with no GI or ReSTIR, GTAO is read as before', () => {
  // With halfEarly false, all that is left is GTAO's own read, then a solve that takes its planes.
  assert.match(lit, /if \(!SHARED_UPSAMPLE\) \{ hb = computeHalfBilateral\(px, halfN, linZPrimary, v0Center, gtaoCache\); \}/)
  // Both wants start from an override, so a phone's pipeline drops every solve as it compiles.
  assert.match(lit, /let wantGi = USE_GI && /)
  assert.match(lit, /let wantRestir = NIGHT && USE_RESTIR && /)
  for (const at of places(lit, 'computeHalfBilateral(')) assert.ok(guards(lit, at).some((g) => g === 'if (halfEarly)' || g === 'if (wantGi || wantRestir)'))
})

test('naga accepts every variant with the switch on and off', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')
  const dir = mkdtempSync(join(tmpdir(), 'shared-upsample-naga-'))
  const set = (wgsl, names) => names.reduce((w, name) => {
    const line = `override ${name}: bool = false;`
    assert.ok(w.includes(line), line)
    return w.replace(line, `override ${name}: bool = true;`)
  }, wgsl)
  try {
    const modules = [{}, { f16: true }, { bricks: true }, { probe: true }, { trails: false }, { surveyedWalls: false }, { surveyedWalls: false, f16: true }]
    const modes = [[], ['USE_GTAO'], ['USE_GTAO', 'USE_GI'], ['USE_GTAO', 'NIGHT', 'USE_RESTIR'], ['USE_GTAO', 'USE_GI', 'NIGHT', 'USE_RESTIR', 'SPLIT_REFL'], ['FAST_SHADE']]
    for (const [m, module] of modules.entries()) for (const [k, mode] of modes.entries()) for (const on of ['true', 'false']) {
      const file = join(dir, `shade-${m}-${k}-${on}.wgsl`)
      writeFileSync(file, swap(set(shade(module), mode), 'SHARED_UPSAMPLE', on))
      const got = spawnSync(naga, [file], { encoding: 'utf8' })
      assert.equal(got.status, 0, `${JSON.stringify(module)} ${mode.join('+')} SHARED_UPSAMPLE=${on}:\n${got.stderr || got.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
