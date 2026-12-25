// Style C 2C.3 polish (#1288, tracker #1039) as written, without a GPU. The look itself is judged at the Style C anchor
// cameras (pier-day, pier-boardwalk, fog-dawn, hill-day-car) on a GPU; this proves what a program can see in the text:
//
//   - Bay water sparkle (evalStyleCWater) reads only unwarped octaves: the domain-warped n0..n4 bent its peaks into
//     broad white hooks and loops beside the foreground piers.
//   - Every sparkle octave is settled to its mean before it is half its wavelength a pixel, so it cannot alias into
//     shimmer while the camera pans (pxSpan is the cells a pixel spans).
//   - Every water lattice reads a phase the CPU writes at the same frequency (march.ts, wrapped in f64 at the anchor):
//     a new frequency without its phase would jump at every 64-cell anchor hop, which no still frame shows.
//   - The Bay water reflection range (BAY_WATER_REFL) has one owner and reaches a Bay Bridge tower 2.5 km off
//     in both the inline (march-shade.ts) and split (march-trace.ts) mirrors.
//   - The hillside fold band (HILL_FOLDS) runs at every hour and never reaches the street and park trees within 600 m.
//
//   node engine/test/style-c-polish.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SHADE_EXTRA_WGSL, BAY_WATER_NORMAL_WGSL, BAY_WATER_REFL } from '../page/march-shade-wgsl.ts'
import { readSource } from './lib/page-source.mjs'

const read = (p) => readSource(new URL(p, import.meta.url), 'utf8')
const water = BAY_WATER_NORMAL_WGSL.replace(/\/\/[^\n]*/g, '')
const shadeSrc = read('../page/march-shade.ts')
const traceSrc = read('../page/march-trace.ts')
const marchSrc = read('../page/march.ts')

/** `let name = ...;` in the water helper (one statement). */
const stmt = (name) => {
  const m = water.match(new RegExp(`let ${name} = ([^;]+);`))
  assert.ok(m, `${name} is defined`)
  return m[1]
}
/** The lattice each `qK` reads: scale, component order and the phase it adds. */
const lattices = Object.fromEntries([...water.matchAll(/let (q\w*) = p\.(xz|zx) \* ([\d.]+) \+ shadeExtra\.(\w+)\.(xy|zw);/g)]
  .map((m) => [m[1], { order: m[2], scale: Number(m[3]), field: m[4], comp: m[5] }]))
/** An octave `styleCNoiseGrad(vec2f(qK.x * a +- qK.y * b, ...) ...)`: its lattice and its wavelength in cells. */
const octave = (name) => {
  const s = stmt(name)
  const m = s.match(/styleCNoise(?:Grad|Val)\(vec2f\((q\w*)\.x(?: \* ([\d.]+))? ([+-]) \1\.y(?: \* ([\d.]+))?,/)
  assert.ok(m, `${name} is one rotated octave: ${s}`)
  const a = Number(m[2] ?? 1), b = Number(m[4] ?? 1), q = lattices[m[1]]
  assert.ok(q, `${name}'s lattice ${m[1]} is declared`)
  return { q: m[1], src: s, wavelength: 1 / (q.scale * Math.hypot(a, b)) }
}

test('the sparkle reads unwarped octaves only (no hooks or loops from the warped n0..n4)', () => {
  const sparkle = ['pMidSpark', 'pNearSpark', 'glintMid', 'glintNear'].map(stmt).join(' ')
  assert.doesNotMatch(sparkle, /\bn[0-4]\b/, `sparkle inputs: ${sparkle}`)
  const used = [...new Set([...sparkle.matchAll(/mix\(0\.5, (\w+)(?:\.x)?, (\w+)\)/g)].map((m) => m[1]))]
  assert.ok(used.length >= 3, `at least three sparkle octaves (${used.join(', ')})`)
  for (const name of used) {
    const src = stmt(name)
    assert.doesNotMatch(src, /\.yz\s*\*/, `${name} is unwarped: ${src}`)
  }
})

test('each sparkle octave is gone before it is half its wavelength a pixel (no shimmer while panning)', () => {
  const pairs = [...['pMidSpark', 'pNearSpark'].map(stmt).join(' ').matchAll(/mix\(0\.5, (\w+)(?:\.x)?, (\w+)\)/g)]
  assert.ok(pairs.length >= 3)
  for (const [, name, weight] of pairs) {
    const o = octave(name)
    const w = stmt(weight).match(/smoothstep\(([\d.]+), ([\d.]+), pxSpan\)/)
    assert.ok(w, `${weight} fades by pxSpan: ${stmt(weight)}`)
    const gone = Number(w[2])
    assert.ok(gone <= o.wavelength / 2 + 1e-6, `${name} (${(o.wavelength / 10).toFixed(3)} m) is settled by pxSpan ${(o.wavelength / 2).toFixed(3)}, not ${gone}`)
  }
  // The near glints are the issue's tiny pinpoints: 0.17-0.37 m.
  for (const name of ['sA', 'sB']) {
    const m = octave(name).wavelength / 10
    assert.ok(m >= 0.17 && m <= 0.375, `${name} is ${m.toFixed(3)} m`)
  }
})

test('every water lattice reads a phase march.ts writes at its own frequency (seamless across anchor hops)', () => {
  // ShadeExtra's floats: a mat4x4f, then vec4s, in the shared struct's order.
  const body = SHADE_EXTRA_WGSL.match(/struct ShadeExtra \{([\s\S]*?)\n\}/)[1].replace(/\/\/[^\n]*/g, '')
  const fields = [...body.matchAll(/(\w+): (\w+),/g)]
  let at = 0
  const index = {}
  const subStructFloats = (structName) => {
    const sub = SHADE_EXTRA_WGSL.match(new RegExp(`struct ${structName} \\{([\\s\\S]*?)\\n\\}`))
    if (!sub) return null
    const fs = [...sub[1].replace(/\/\/[^\n]*/g, '').matchAll(/(\w+): (\w+),/g)]
    for (const [, fn, ft] of fs) assert.match(ft, /^vec4[fu]$/, `${structName}.${fn} is a vec4`)
    return fs.length * 4
  }
  for (const [, name, type] of fields) {
    index[name] = at
    if (type === 'mat4x4f') at += 16
    else {
      const subFloats = subStructFloats(type)
      if (subFloats !== null) at += subFloats
      else { assert.match(type, /^vec4[fu]$/, `${name} is a vec4`); at += 4 }
    }
  }
  assert.equal(index.patWet, 48, 'the phases start at float 48 (march.ts)')
  assert.ok(Object.keys(lattices).length >= 4, 'found the lattices')
  const writes = Object.fromEntries([...marchSrc.matchAll(/shadeExtraBuf\[(\d+)\] = wrap\((a[xz]) \* ([\d.]+)/g)].map((m) => [Number(m[1]), { axis: m[2], scale: Number(m[3]) }]))
  for (const [q, l] of Object.entries(lattices)) {
    const i = index[l.field] + (l.comp === 'xy' ? 0 : 2)
    const first = writes[i], second = writes[i + 1]
    assert.ok(first && second, `${q}: ${l.field}.${l.comp} is written (floats ${i}, ${i + 1})`)
    const want = l.order === 'xz' ? ['ax', 'az'] : ['az', 'ax']
    assert.deepEqual([first.axis, second.axis], want, `${q}: p.${l.order} reads the phase in the same order`)
    assert.equal(first.scale, l.scale, `${q}: ${l.field}.${l.comp} is wrapped at ${l.scale}, the lattice's own scale`)
    assert.equal(second.scale, l.scale, `${q}: both components at ${l.scale}`)
  }
})

test('Bay water reflections reach the Bay Bridge towers, with one owner for both mirrors', () => {
  const R = BAY_WATER_REFL
  // A tower 1.5-2.5 km off is seen in water near the eye: the reflected ray must reach 2.5 km before it fades out.
  assert.ok(R.hitFrom >= 3500 && R.hitEnd >= 25000, `traced reflections last to 2.5 km (${R.hitFrom}..${R.hitEnd})`)
  assert.ok(R.askEnd >= R.distEnd && R.distEnd > R.distFrom, 'water asks for a trace wherever a traced reflection still shows')
  assert.ok(R.stepCap > 64, 'more steps than the 64 that stopped short of the far towers')
  assert.ok(R.occludedNear <= 0.36 && R.occludedFar > R.occludedNear, 'darker reflections: soft near the eye, stronger far')
  assert.ok(R.occludedFrom <= 300 && R.occludedTo <= 1200, 'soft within 30 m, strong past 120 m')
  assert.ok(R.occludedFadeTo <= R.askEnd, 'the occluded pull ends where traces end')
  for (const [file, src, sites] of [['march-shade.ts', shadeSrc, ['askEnd', 'distEnd', 'hitEnd', 'distFrom', 'hitFrom', 'stepCap', 'occludedFar']], ['march-trace.ts', traceSrc, ['askEnd', 'distEnd', 'hitEnd', 'distFrom', 'hitFrom', 'stepCap']]]) {
    for (const k of sites) assert.match(src, new RegExp(`BAY_WATER_REFL\\.${k}\\b`), `${file} reads BAY_WATER_REFL.${k}`)
    assert.doesNotMatch(src, /\b(?:14500|13500)\.0\b/, `${file}: no water range written by hand`)
  }
})

test('the hillside fold band runs at every hour and stops short of the street and park trees', () => {
  const { HILL_FOLDS } = { HILL_FOLDS: Function(`return ${shadeSrc.match(/export const HILL_FOLDS = (\{[^}]*\})/)[1]}`)() }
  assert.ok(HILL_FOLDS.midFrom >= 6000, `nothing within 600 m (${HILL_FOLDS.midFrom / 10} m)`)
  assert.ok(HILL_FOLDS.midTo <= 22000, `the Marin ridge (2.0-2.8 km) is all folds (${HILL_FOLDS.midTo / 10} m)`)
  const m = shadeSrc.match(/let midHillW = ([^;]+);/)
  assert.ok(m, 'midHillW is defined')
  assert.doesNotMatch(m[1], /g\.day/, 'every hour (fog-dawn is before the day gate)')
  assert.match(shadeSrc, /farHillW = max\(dayHillW, midHillW\) \* shadeExtra\.skyReflect\.z;/, 'by max with the day band (Angel Island unchanged) and only under Style C')
})
