// CPU only. WS1 slice S6 (#2646): the shade as one module that is the monolith (`CLASS` 0) or the code of one class of pixel
// (1 to 5, march-shade/shade-class.ts). Reads the shader as built: that the shipped one drops no pixel, what each class
// compiles out, that scripts/frame-ledger.ts can swap the switches, and that naga accepts every class by day and by night.
// Every rule about a guard is also run on a shader with that guard taken out, and has to fail there.
// What it can't see is the picture. That a class draws its own pixels as the monolith does is S7b's to compare, on a GPU.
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
import {
  CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, SHADE_CLASS_GATES, SHADE_CLASS_GATES_WGSL, SHADE_CLASS_NAMES,
  SHADE_CLASS_OF_STUFF, shadeClassConstants,
} from '../page/march-shade/shade-class.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const shade = ({ surveyedWalls = true, bricks = false, f16 = false, probe = false } = {}) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } },
  {
    GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
    sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }, f16, probe, true)
const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const count = (source, text) => source.split(text).length - 1
const body = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, name)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(start, i)
}

// ── What is known of a condition once the class is ──
const CLASSES = [CLASS_ALL, CLASS_SKY, CLASS_GROUND, CLASS_WALL, CLASS_SOFT, CLASS_CLEAR]
const GATES = Object.keys(SHADE_CLASS_GATES)
/** `text` cut at `op` where no bracket is open. */
const cut = (text, op) => {
  const parts = ['']
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && text.startsWith(op, i)) { parts.push(''); i += op.length - 1; continue }
    depth += '([{'.includes(text[i]) ? 1 : ')]}'.includes(text[i]) ? -1 : 0
    parts[parts.length - 1] += text[i]
  }
  return parts.map((p) => p.trim())
}
/** Whether the bracket `text` opens with closes at its end. */
const wrapped = (text) => {
  let depth = 0
  for (let i = 0; i < text.length; i++) { depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0; if (depth === 0) return i === text.length - 1 && text[0] === '(' }
  return false
}
/** True or false where the known names settle a WGSL condition, undefined where the pixel does. */
const settle = (text, known) => {
  const t = text.trim()
  const ors = cut(t, '||')
  if (ors.length > 1) { const got = ors.map((p) => settle(p, known)); return got.includes(true) ? true : got.includes(undefined) ? undefined : false }
  const ands = cut(t, '&&')
  if (ands.length > 1) { const got = ands.map((p) => settle(p, known)); return got.includes(false) ? false : got.includes(undefined) ? undefined : true }
  if (wrapped(t)) return settle(t.slice(1, -1), known)
  if (/^![^=]/.test(t)) { const got = settle(t.slice(1), known); return got === undefined ? undefined : !got }
  if (t in known) return Boolean(known[t])
  const compare = /^(\w+) (==|!=) (\w+)$/.exec(t)
  if (compare && compare[1] in known && compare[3] in known) return (known[compare[1]] === known[compare[3]]) === (compare[2] === '==')
  return undefined
}
const CONSTS = Object.fromEntries(SHADE_CLASS_NAMES.map((name, c) => [`CLASS_${name.toUpperCase()}`, c]))
/** What the shader's own lines make of the switches: the gates are worked out from their WGSL, not from the table. */
const knownFor = (cls, { exact = false, only = 0, discardCheck = true, tileSurveyed = false } = {}) => {
  const known = { ...CONSTS, true: true, false: false, CLASS: cls, SHADE_ONLY: only, CLASS_EXACT: exact, CLASS_CHECK_DISCARD: discardCheck, TILE_SURVEYED: tileSurveyed }
  for (const [, name, value] of SHADE_CLASS_GATES_WGSL.matchAll(/^override (\w+): bool = (.+);$/gm)) known[name] = settle(value, known)
  return known
}
/** The conditions that hold in the blocks round the character at `at`, outermost first: an `else` has the negation of what came before it. */
const guards = (source, at) => {
  const open = []
  let shut = []
  for (let i = 0; i < at; i++) {
    if (source[i] === '{') {
      const head = source.slice(Math.max(source.lastIndexOf(';', i), source.lastIndexOf('{', i - 1), source.lastIndexOf('}', i)) + 1, i).trim()
      const own = /^(?:else )?if (\(.*\))$/.exec(head)?.[1]
      open.push({ conditions: [...(/^else\b/.test(head) ? shut : []), ...(own ? [own] : [])] })
    } else if (source[i] === '}') {
      const { conditions } = open.pop()
      shut = conditions.length ? [...conditions.slice(0, -1), `!${conditions.at(-1)}`] : []
    }
  }
  return open.flatMap((block) => block.conditions)
}
/** Whether a class's code still holds `text`: a call in a block, or a `let` whose value is not settled false. */
const holds = (source, text, known) => {
  const at = source.indexOf(text)
  assert.ok(at >= 0, `the shader has \`${text}\``)
  assert.equal(count(source, text), 1, `one \`${text}\``)
  if (guards(source, at).some((g) => settle(g, known) === false)) return false
  return !text.startsWith('let ') || settle(source.slice(at + text.length, source.indexOf(';', at)), known) !== false
}

// ── What each part is known by, and the materials that can reach it ──
const PARTS = {
  HAS_ROAD: { stuff: [6, 7], marks: [
    ['surfaceOf', 'sidewalkLook('], ['surfaceOf', 'marked('], ['surfaceOf', 'finishRoad('], ['surfaceOf', 'exposedCourse('], ['litPrimary', 'let kerb ='],
    ['litPrimary', 'KRING_OFF[i].y'], ['litPrimary', 'let kerbLip ='], ['litPrimary', 'let needWetAsph ='], ['fs', 'coatingFilm('], ['wallDetail', 'SURFACE_CONCRETE'],
  ] },
  HAS_TREADS: { stuff: [1, 3, 4, 6, 7], marks: [['litPrimary', 'let ground =']] },
  HAS_MASONRY: { stuff: [8, 9, 14], marks: [
    ['wallDetail', 'let across = u / 2.2'], ['wallDetail', 'SURFACE_STONE'], ['wallDetail', 'SURFACE_STUCCO'],
    ['litPrimary', 'cellThickness(cLocal, g.sun, hit.level, 9u, 3)'], ['litPrimary', 'mortarM = max('], ['surfaceOf', 'evalAwningWindNormal('],
  ] },
  HAS_SOFT: { stuff: [1, 2, 3, 4, 10, 13], marks: [
    ['surfaceOf', 'let hillDetail ='], ['surfaceOf', 'evalLeafClusterDetail('], ['litPrimary', 'cellThickness(cLocal, g.sun, hit.level, 13u, 5)'],
    ['litPrimary', 'leafNight('], ['fs', 'let isSwayLeaf ='], ['wallDetail', 'SURFACE_PAINTED'], ['wallDetail', 'SURFACE_WOOD'],
  ] },
  HAS_OPAQUE: { stuff: [7, 8, 9, 10, 12, 14], marks: [['surfaceOf', 'wallDetail('], ['litPrimary', 'stepWall(']] },
  HAS_CLEAR: { stuff: [5, 11], marks: [
    ['fs', 'let hasPane ='], ['fs', 'let glass =', 'HAS_GLASS'], ['fs', 'let isWater =', 'HAS_WATER'], ['fs', 'let seawallWater =', 'HAS_WATER'], ['litPrimary', 'let seawallWater =', 'HAS_WATER'], ['litPrimary', 'nightPanePattern(', 'HAS_GLASS'],
  ] },
  // (Whatever has a level top but water, glass and lamps.)
  HAS_TRAILS: { stuff: [1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14], marks: [['surfaceOf', 'evalGroundTrail(']] },
  HAS_PUDDLES: { stuff: [2, 6, 7, 8, 9, 10, 12, 14], marks: [['fs', 'surfaceWet(']] },
  HAS_NIGHT_FRONT: { stuff: Array.from({ length: 16 }, (_, i) => i), marks: [['litPrimary', 'lettered('], ['litPrimary', 'nightWall(']] },
}
const MARKS = Object.entries(PARTS).flatMap(([gate, { marks }]) => marks.map(([fn, text, guard = gate]) => ({ gate, guard, fn, text })))
/** The classes whose code holds a part, by the shader's own guards. */
const holders = (source, { fn, text }, exact) => CLASSES.filter((c) => {
  const known = knownFor(c, { exact })
  return !(c === CLASS_SKY) && holds(body(source, fn), text, known)
})
const wanted = (gate, exact) => [CLASS_ALL, ...SHADE_CLASS_GATES[gate].keeps, ...(exact ? SHADE_CLASS_GATES[gate].reached : [])].sort()

const raw = shade(), built = plain(raw), fs = body(built, 'fs')

test('the switches ship as the monolith, a line each', () => {
  for (const line of ['override CLASS: u32 = 0u;', 'const SHADE_ONLY: u32 = 0u;', 'override CLASS_EXACT: bool = false;', 'override CLASS_CHECK_DISCARD: bool = true;']) assert.equal(count(raw, line), 1, line)
  assert.deepEqual(shadeClassConstants(CLASS_ALL), {}, 'the monolith is described as it was before there were classes')
  for (const c of CLASSES.slice(1)) assert.deepEqual(shadeClassConstants(c), { CLASS: c })
  for (const c of [-1, 6, 1.5, NaN]) assert.throws(() => shadeClassConstants(c), RangeError)
})

test("the frame ledger's own swap finds them, and changes nothing else", () => {
  const ledger = readFileSync(new URL('../../scripts/frame-ledger.ts', import.meta.url), 'utf8')
  const partLine = /const constsOf = .+/.exec(ledger)[0].replace('(part: string | null): Record<string, string> =>', '(part) =>')
  const swapLine = /const swap = \(w(?:: string)?\) => .+/.exec(ledger)[0].replace('(w: string)', '(w)')
  const constsOf = new Function('CUTS', `${partLine}; return constsOf`)({})
  const swapWith = (consts, wgsl) => { const met = new Set(); return { out: new Function('consts', 'met', `${swapLine}; return swap`)(consts, met)(wgsl), met: [...met] } }
  for (const c of CLASSES.slice(1)) {
    const only = swapWith(constsOf(`wgsl:SHADE_ONLY=${c}`), raw)
    assert.deepEqual(only.met, ['SHADE_ONLY'])
    assert.equal(only.out, raw.replace('const SHADE_ONLY: u32 = 0u;', `const SHADE_ONLY: u32 = ${c};`))
    const both = swapWith(constsOf(`wgsl:SHADE_ONLY=${c}&CLASS=${c}&CLASS_EXACT=true`), raw)
    assert.deepEqual(both.met, ['SHADE_ONLY', 'CLASS', 'CLASS_EXACT'])
    assert.equal(both.out, only.out.replace('override CLASS: u32 = 0u;', `override CLASS: u32 = ${c};`).replace('override CLASS_EXACT: bool = false;', 'override CLASS_EXACT: bool = true;'))
  }
  assert.deepEqual(swapWith({ NO_SUCH: '1' }, raw), { out: raw, met: [] })
})

test('the shipped shade drops no pixel, and a class drops the others before it shades', () => {
  assert.equal(count(built, 'discard;'), 1)
  const at = fs.indexOf('discard;'), [outer, inner] = guards(fs, at)
  assert.equal(guards(fs, at).length, 2)
  assert.equal(settle(outer, knownFor(CLASS_ALL)), false, 'as shipped the filter is compiled out')
  for (const c of CLASSES.slice(1)) for (const [cls, only] of [[c, 0], [0, c], [c, c]]) assert.equal(settle(outer, knownFor(cls, { only })), true, `CLASS ${cls}, SHADE_ONLY ${only}`)
  for (const c of CLASSES.slice(1)) assert.equal(settle(outer, knownFor(c, { exact: true, discardCheck: false })), false, `tiled pure CLASS ${c} compiles out discard`)
  // The same pixels whichever code draws them: SHADE_ONLY names them where it is set.
  assert.equal(inner, '(shadeClassOf(packed, hit.t, paneMet) != select(CLASS, SHADE_ONLY, SHADE_ONLY != CLASS_ALL))')
  assert.match(fs.slice(at), /^discard; return Drawn\(/)
  // The pane is asked for as hasPane is in the monolith.
  assert.equal(/let hasPane = HAS_CLEAR && ([^;]+);/.exec(fs)[1].replace(/^MIRRORS && \((.+?)\) && v1/, 'MIRRORS && $1 && v1'), /let paneMet = ([^;]+);/.exec(fs)[1])
  assert.ok(fs.indexOf('let v1 = ') < at)
  for (const work of ['sky(', 'deep(', 'litPane(', 'litPrimary(', 'surfaceAirLazy(', 'compositeVolumetricCloudsSky(']) assert.ok(at < fs.indexOf(work), work)
  // The probe reads one pixel of any class, and draws none.
  const probe = plain(shade({ probe: true }))
  assert.doesNotMatch(probe, /shadeClassOf\([^)]*paneMet/)
  assert.equal(count(probe, 'discard;'), 1, "the probe's own")
})

test('the sky is all that a sky pipeline holds, and no surface has it', () => {
  const early = /if (\(CLASS == CLASS_SKY \|\| [^{]+\)) \{/.exec(fs)
  assert.equal(settle(early[1], knownFor(CLASS_SKY)), true, 'it always leaves here')
  assert.equal(settle(early[1], knownFor(CLASS_ALL)), undefined)
  for (const c of [CLASS_GROUND, CLASS_WALL, CLASS_SOFT, CLASS_CLEAR]) {
    assert.equal(settle(early[1], knownFor(c)), false)
    assert.equal(settle(early[1], knownFor(c, { exact: true, discardCheck: false })), undefined, `tiled CLASS ${c} keeps sky early-out for sky+solid mixed tiles`)
  }
  assert.equal(guards(fs, early.index).length, 0)
  for (const work of ['litPane(', 'litPrimary(', 'sampleReflBilateral(', 'shadeTrace(', 'surfaceAirLazy(']) assert.ok(early.index < fs.indexOf(work), work)
  for (const gate of GATES) assert.equal(knownFor(CLASS_SKY, { exact: true })[gate], false, gate)
})

test('each class holds the parts its table gives it, and no more', () => {
  assert.deepEqual(Object.keys(PARTS), GATES, 'every gate is looked at')
  for (const exact of [false, true]) for (const mark of MARKS) assert.deepEqual(holders(built, mark, exact), wanted(mark.gate, exact), `${mark.gate} ${mark.text} exact=${exact}`)
})

test('the table leaves a part out of a class silently only where none of its materials gets there', () => {
  for (const [gate, { stuff }] of Object.entries(PARTS)) {
    const { keeps, reached } = SHADE_CLASS_GATES[gate]
    assert.equal(new Set([...keeps, ...reached]).size, keeps.length + reached.length, `${gate}: a class is in one list`)
    const reaching = new Set([CLASS_CLEAR, ...stuff.map((s) => SHADE_CLASS_OF_STUFF[s])]) // (anything may stand behind a pane)
    assert.deepEqual([...keeps, ...reached].sort(), [...reaching].sort(), gate)
  }
})

test('a guard taken out is caught', () => {
  for (const mark of MARKS) {
    const fn = body(built, mark.fn), at = fn.indexOf(mark.text)
    // The nearest use of the gate before the mark's end is the one that guards it.
    const from = fn.lastIndexOf(mark.guard, mark.text.startsWith('let ') ? fn.indexOf(';', at) : at)
    assert.ok(from >= 0, `${mark.guard} ${mark.text}`)
    const broken = built.replace(fn, () => fn.slice(0, from) + 'true' + fn.slice(from + mark.guard.length))
    assert.notDeepEqual(holders(broken, mark, false), wanted(mark.gate, false), `${mark.guard} ${mark.text}`)
  }
})

test("the shade's layouts bind the tile list in the vertex stage only, adding zero fragment bindings", () => {
  const source = readFileSync(new URL('../page/march/pipelines.ts', import.meta.url), 'utf8')
  const entries = [0, 1, 2, 3].flatMap((n) => [...source.split(`st.shadeLayout${n} = st.device.createBindGroupLayout(`)[1].split('\n  })')[0].matchAll(/\{ binding: \d+, visibility: ([^,]+), (.+) \},/g)])
  assert.ok(entries.length > 30)
  // (st.F is FRAGMENT, C is COMPUTE, V is VERTEX: S7a adds only the vertex-stage tileListsBuf storage binding + g uniform visibility.)
  for (const [line, stages] of entries) assert.ok(['st.F', 'st.F | C', 'st.F | V', 'V'].includes(stages), line)
  const fragEntries = entries.filter(([, stages]) => stages.includes('st.F'))
  const vertEntries = entries.filter(([, stages]) => stages.includes('V'))
  assert.equal(fragEntries.filter(([, , what]) => /^texture:/.test(what)).length, 16)
  assert.equal(fragEntries.filter(([, , what]) => /storage/.test(what)).length, 8)
  assert.equal(vertEntries.filter(([, , what]) => /storage/.test(what)).length, 1)
  assert.equal(vertEntries.filter(([, , what]) => /^texture:/.test(what)).length, 0)
})

test('naga compiles every class by day and by night, f32 and f16', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')
  const day = ['USE_GTAO', 'USE_GI', 'SPLIT_REFL', 'USE_VOL_CLOUDS', 'USE_BRICK_SURFACE', 'USE_GROUND_TRAILS', 'USE_FOLIAGE_SHADE']
  const times = { day, night: [...day, 'NIGHT', 'USE_CLUSTER_LIGHTS', 'USE_CLUSTER_GOBO', 'USE_RESTIR', 'LOCAL_OCCLUDE'] }
  const dir = mkdtempSync(join(tmpdir(), 'shade-class-gates-'))
  const accept = (name, wgsl, ...out) => {
    const file = join(dir, `${name}.wgsl`)
    writeFileSync(file, wgsl)
    const got = spawnSync(naga, [file, ...out.map((o) => join(dir, o))], { encoding: 'utf8' })
    assert.equal(got.status, 0, `${name}:\n${got.stderr || got.stdout}`)
  }
  try {
    for (const f16 of [false, true]) for (const bricks of [false, true]) {
      const module = shade({ f16, bricks })
      accept(`module-${f16}-${bricks}`, module)
      for (const [time, on] of Object.entries(times)) for (const cls of CLASSES) for (const exact of cls === CLASS_ALL ? [false] : [false, true]) {
        // The overrides become consts, as a pipeline's constants make them, so naga works the gates out and writes real code.
        // (Its own --override fails on wetLampHeads, classes or none.)
        const set = { CLASS: `${cls}u`, CLASS_EXACT: `${exact}`, ...Object.fromEntries(on.map((name) => [name, 'true'])) }
        for (const name of Object.keys(set)) assert.equal(count(module, `override ${name}: `), 1, name)
        const wgsl = module.replace(/override (\w+): (\w+) = ([^;]+);/g, (_, name, type, value) => `const ${name}: ${type} = ${set[name] ?? value};`)
        const name = `${f16 ? 'f16' : 'f32'}-${bricks}-${time}-${cls}-${exact}`
        accept(name, wgsl, 'out.spv')
      }
    }
    accept('plain-walls', shade({ surveyedWalls: false }))
    accept('probe', shade({ probe: true }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
