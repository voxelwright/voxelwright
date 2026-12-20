// What a car's finish reflects from the street probe (#2212), read off the shipped shader text and the shipped prefilter.
//
// The four sculpted cars of December 2026 looked chrome-plated in the city and their charcoal cabins looked like patent
// leather, because roughness picked a probe mip by `rough * maxMip`. Nothing compared the blur that mip holds with the
// blur the roughness asks for. This does, on the CPU: it builds the probe at 64, 128 and 256 px from a made-up street,
// runs env-probe.ts's 13-tap prefilter on it, evaluates the WGSL of `litEnv` and the cabin hooks, and compares the
// result with a direct GGX integral of the same street (what a path-traced studio render shows). The old mapping is run
// beside the new one and has to fail. It is a swatch model, not a render: `wgsl-dawn-check` compiles the shaders.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cubeFaceDirCpu, envProbeMipsForSize } from '../page/env-probe.ts'
import { HERO_SHADER } from '../page/hero-mesh/shaders.ts'
import { HUSK_WORLD_WGSL } from '../page/husk-view.ts'
import { SCULPTED_CAR_COLOR_WGSL } from '../page/sculpted-car-shader.ts'
import { ENV_PROBE_LOBE_WGSL, ENV_PROBE_RUNGS } from '../page/vehicle-pbr-interior.ts'
import { WHEELS_WGSL } from '../page/wheels.ts'

const ok = (name) => console.log(`  ok   ${name}`)
const SIZES = [64, 128, 256]
const PI = Math.PI

// ── 1. The shipped WGSL as JS: enough of the language for litEnv and the cabin hooks ─────────────
const each = (fn) => (...xs) => {
  const v = xs.find(Array.isArray)
  return v ? v.map((_, i) => fn(...xs.map((x) => (Array.isArray(x) ? x[i] : x)))) : fn(...xs)
}
const vec = (n) => (...xs) => {
  const flat = xs.flat()
  return flat.length === 1 ? Array(n).fill(flat[0]) : flat.slice(0, n)
}
const LANES = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3 }
const RT = {
  PI,
  add: each((a, b) => a + b), sub: each((a, b) => a - b), mul: each((a, b) => a * b), div: each((a, b) => a / b),
  neg: each((a) => -a),
  get: (o, k) => (Array.isArray(o) ? (k.length === 1 ? o[LANES[k]] : [...k].map((c) => o[LANES[c]])) : o[k]),
  vec2f: vec(2), vec3f: vec(3), vec4f: vec(4),
  select: (f, t, c) => (c ? t : f),
  clamp: each((x, lo, hi) => Math.min(Math.max(x, lo), hi)),
  mix: each((a, b, t) => a * (1 - t) + b * t),
  smoothstep: each((a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t) }),
  min: each(Math.min), max: each(Math.max), abs: each(Math.abs), pow: each(Math.pow), exp2: each((x) => 2 ** x), log2: each(Math.log2), sqrt: each(Math.sqrt),
  dot: (a, b) => a.reduce((s, x, i) => s + x * b[i], 0),
  length: (a) => Math.hypot(...a),
}

/** The statements of a WGSL block as JS. Throws on anything outside the subset, so a new construct fails loudly. */
function toJs(src) {
  const toks = src.replace(/\/\/[^\n]*/g, '').match(/[A-Za-z_]\w*|(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?[fu]?|&&|\|\||[<>=!+\-*/]=|[^\s]/g)
  let i = 0
  const eat = (want) => {
    const t = toks[i++]
    if (want && t !== want) throw new Error(`WGSL subset: wanted ${want}, got ${t} after ${toks.slice(Math.max(0, i - 8), i).join(' ')}`)
    return t
  }
  const prim = () => {
    const t = eat()
    if (t === '(') { const e = expr(); eat(')'); return e }
    if (t === '-') return `R.neg(${post()})`
    if (t === '!') return `!${post()}`
    if (/^[\d.]/.test(t)) return String(Number(t.replace(/[fu]$/, '')))
    if (!/^[A-Za-z_]/.test(t)) throw new Error(`WGSL subset: unexpected ${t}`)
    if (toks[i] !== '(') return `S.${t}`
    eat('(')
    const args = []
    while (toks[i] !== ')') { args.push(expr()); if (toks[i] === ',') eat() }
    eat(')')
    return `S.${t}(${args.join(', ')})`
  }
  const post = () => { let e = prim(); while (toks[i] === '.') { eat(); e = `R.get(${e}, '${eat()}')` } return e }
  const level = (ops, next) => () => {
    let l = next()
    while (ops[toks[i]]) { const op = ops[eat()]; const r = next(); l = op.length > 2 ? `R.${op}(${l}, ${r})` : `(${l} ${op} ${r})` }
    return l
  }
  const mulE = level({ '*': 'mul', '/': 'div' }, post)
  const addE = level({ '+': 'add', '-': 'sub' }, mulE)
  const cmpE = level({ '<': '<', '>': '>', '<=': '<=', '>=': '>=', '==': '==', '!=': '!=' }, addE)
  const expr = level({ '&&': '&&', '||': '||' }, cmpE)
  const block = () => { eat('{'); let out = ''; while (toks[i] !== '}') out += stmt(); eat('}'); return `{ ${out} }` }
  const stmt = () => {
    const t = eat()
    if (t === 'return') { const e = expr(); eat(';'); return `return ${e};\n` }
    if (t === 'if') {
      eat('('); const c = expr(); eat(')')
      let out = `if (${c}) ${block()}`
      if (toks[i] === 'else') { eat(); out += toks[i] === 'if' ? ` else ${stmt()}` : ` else ${block()}` }
      return out
    }
    const name = t === 'let' || t === 'var' ? eat() : t
    const op = eat()
    const e = expr()
    eat(';')
    if (op === '=') return `S.${name} = ${e};\n`
    const fn = { '+=': 'add', '-=': 'sub', '*=': 'mul', '/=': 'div' }[op]
    if (!fn) throw new Error(`WGSL subset: ${name} ${op}`)
    return `S.${name} = R.${fn}(S.${name}, ${e});\n`
  }
  let out = ''
  while (i < toks.length) out += stmt()
  return out
}
/** From `at` in `src`, the text inside the next pair of braces. */
function braces(src, at) {
  const open = src.indexOf('{', at)
  let depth = 0
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++
    else if (src[k] === '}' && --depth === 0) return src.slice(open + 1, k)
  }
  throw new Error('unbalanced WGSL')
}
/** The named functions of `src`, callable, over `globals` (uniforms, texture reads, or a function to put in place of the shader's). */
function load(src, names, globals = {}) {
  const base = Object.assign(Object.create(null), RT, globals)
  for (const name of names) {
    if (globals[name]) continue
    const at = src.search(new RegExp(`\\bfn ${name}\\(`))
    assert.ok(at >= 0, `the shader has fn ${name}`)
    const params = src.slice(src.indexOf('(', at) + 1, src.indexOf(')', at)).split(',').map((p) => p.split(':')[0].trim()).filter(Boolean)
    const run = new Function('S', 'R', toJs(braces(src, at)))
    base[name] = (...args) => {
      const scope = Object.create(base)
      params.forEach((p, k) => { scope[p] = args[k] })
      return run(scope, RT)
    }
  }
  return base
}

// ── 2. The prefilter's numbers, read from env-probe.ts, and the shaders' own table of them ───────
const probeSrc = readFileSync(new URL('../page/env-probe.ts', import.meta.url), 'utf8')
const table = /PREFILTER_SPREAD_BY_SIZE[^=]*= \{([^}]*)\}/.exec(probeSrc)
assert.ok(table, 'env-probe.ts still has PREFILTER_SPREAD_BY_SIZE')
const SPREAD = Object.fromEntries([...table[1].matchAll(/(\d+): ([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]))
assert.deepEqual([4, 8, 16, 32, 64, 128].map((s) => SPREAD[s]), ENV_PROBE_RUNGS.slice(0, 6), 'ENV_PROBE_RUNGS is the prefilter table: change both together')
const num = (re) => { const m = re.exec(probeSrc); assert.ok(m, `env-probe.ts: ${re}`); return Number(m[1]) }
const TAP = {
  centre: num(/n, srcMip\)\.rgb \* ([\d.]+);/), inner: num(/srcMip\)\.rgb \* (0\.9\d*);/), outer: num(/srcMip\)\.rgb \* (0\.5\d*);/), rInner: num(/rInner = spread \* ([\d.]+);/),
}
// Any mip taken as a share of maxMip is the old fault, whichever way round and whatever the roughness is called.
const LINEAR = /\*\s*maxMip\b|\bmaxMip\s*\*/
for (const was of ['clamp(rough * maxMip, 0.0, maxMip)', 'clamp(m.rough * maxMip, 0.0, maxMip)', 'refl, coatR * maxMip)', 'maxMip * rough']) assert.match(was, LINEAR, `the guard knows ${was}`)
for (const [name, src] of [['husk-view', HUSK_WORLD_WGSL], ['wheels', WHEELS_WGSL], ['hero-mesh', HERO_SHADER], ['sculpted car', SCULPTED_CAR_COLOR_WGSL]]) {
  assert.equal(src.split('fn envProbeMip(').length - 1, 1, `${name} has the shared mapping once`)
  assert.ok(src.includes(ENV_PROBE_LOBE_WGSL), `${name} has it unchanged`)
  assert.match(src, /let baseMip = envProbeMip\((m\.)?rough, maxMip\);/, `${name} base`)
  assert.match(src, /let coatMip = envProbeMip\(coatR( \* mix\(1\.0, 0\.55, nightW\))?, maxMip\);/, `${name} coat`)
  assert.doesNotMatch(src, LINEAR, `${name} has no linear mapping left`)
  assert.match(src, /EnvProbe|envProbeTex/, `${name} reads the probe`)
  assert.match(src, /envProbeSampler, r\w*, baseMip\)[\s\S]{0,160}envProbeSampler, r\w*, coatMip\)/, `${name} samples at those mips`)
}
ok('the shared mapping is in the mesh car, wheel, hero and sculpted shaders and matches the prefilter table')

// ── 3. A made-up street, as a probe at each size ─────────────────────────────────────────────────
const unit = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l) }
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const along = (n, t, b, x, y, z) => unit([0, 1, 2].map((k) => n[k] * z + t[k] * x + b[k] * y))
const frame = (n) => { const t = unit(cross(Math.abs(n[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0], n)); return [t, cross(n, t)] }
/** rgb: blue sky, sunlit and shaded fronts with dark windows, asphalt. Fourth channel: a straight edge, x > 0. */
function street(d) {
  const az = Math.atan2(d[2], d[0]), up = d[1] / Math.hypot(d[0], d[2], 1e-9)
  const edge = d[0] > 0 ? 1 : 0
  if (up < -0.06) return [0.14, 0.14, 0.15, edge]
  const block = Math.floor((az + PI) / (PI / 9))
  if (up > 0.45 + 0.22 * ((block * 7) % 5) / 4) return [0.55 + 0.2 * (1 - d[1]), 0.85 + 0.15 * (1 - d[1]), 1.45, edge]
  const pane = ((az * 14) % 1 + 1) % 1 > 0.45 && ((up * 9) % 1 + 1) % 1 > 0.4
  if (pane) return [0.07, 0.09, 0.12, edge]
  return block % 2 ? [1.25, 1.1, 0.9, edge] : [0.24, 0.27, 0.33, edge]
}
function faceOf(d) {
  const [x, y, z] = d, ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z)
  const [f, s, t] = ax >= ay && ax >= az ? (x > 0 ? [0, -z / ax, -y / ax] : [1, z / ax, -y / ax])
    : ay >= az ? (y > 0 ? [2, x / ay, z / ay] : [3, x / ay, -z / ay]) : (z > 0 ? [4, x / az, -y / az] : [5, -x / az, -y / az])
  return [f, (s + 1) / 2, (t + 1) / 2]
}
for (let f = 0; f < 6; f++) {
  const back = faceOf(cubeFaceDirCpu(f, 0.3, 0.8))
  assert.ok(back[0] === f && Math.abs(back[1] - 0.3) < 1e-9 && Math.abs(back[2] - 0.8) < 1e-9, `cube face ${f} reads back where env-probe.ts wrote it`)
}
/** One mip, bilinear across the cube's seams. */
function read(mip, d) {
  const { size, data } = mip
  const [f, u, v] = faceOf(d)
  const x = u * size - 0.5, y = v * size - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), out = [0, 0, 0, 0]
  for (let k = 0; k < 4; k++) {
    let tx = x0 + (k & 1), ty = y0 + (k >> 1), tf = f
    const w = (k & 1 ? x - x0 : 1 - x + x0) * (k >> 1 ? y - y0 : 1 - y + y0)
    if (tx < 0 || ty < 0 || tx >= size || ty >= size) {
      const [g, gu, gv] = faceOf(cubeFaceDirCpu(f, (tx + 0.5) / size, (ty + 0.5) / size))
      tf = g; tx = Math.min(size - 1, Math.floor(gu * size)); ty = Math.min(size - 1, Math.floor(gv * size))
    }
    const o = ((tf * size + ty) * size + tx) * 4
    for (let c = 0; c < 4; c++) out[c] += data[o + c] * w
  }
  return out
}
function probe(size) {
  const fill = (n, at) => {
    const data = new Float32Array(n * n * 24)
    for (let f = 0, o = 0; f < 6; f++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++, o += 4) data.set(at(cubeFaceDirCpu(f, (x + 0.5) / n, (y + 0.5) / n)), o)
    return { size: n, data }
  }
  const mips = [fill(size, street)]
  for (let m = 1; m < envProbeMipsForSize(size); m++) {
    const n = size >> m, s = SPREAD[n], src = mips[m - 1], q = Math.SQRT1_2
    const taps = [[0, 0, TAP.centre], ...[[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([a, b]) => [[a * s * TAP.rInner, b * s * TAP.rInner, TAP.inner], [a * s, b * s, TAP.outer]]),
      ...[[q, q], [-q, q], [q, -q], [-q, -q]].map(([a, b]) => [a * s, b * s, TAP.outer])]
    const total = taps.reduce((a, t) => a + t[2], 0)
    mips.push(fill(n, (d) => {
      const [t, b] = frame(d), sum = [0, 0, 0, 0]
      for (const [a, c, w] of taps) read(src, along(d, t, b, a, c, 1)).forEach((v, k) => { sum[k] += v * w / total })
      return sum
    }))
  }
  return mips
}
const PROBE = Object.fromEntries(SIZES.map((s) => [s, probe(s)]))
const sampleAt = (mips, d, lod) => {
  const l = Math.min(Math.max(lod, 0), mips.length - 1), a = Math.floor(l), b = Math.min(a + 1, mips.length - 1)
  return RT.mix(read(mips[a], d), read(mips[b], d), l - a)
}

// ── 4. How wide is a reflection? The middle half of a straight edge, in radians ──────────────────
/** The angle between an edge's 25 % and 75 % levels: half of what a lobe holds, whatever its tails do. */
function width(value) {
  const cross25 = (want) => { let lo = -1.2, hi = 1.2; for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (value(m) < want) lo = m; else hi = m } return (lo + hi) / 2 }
  return cross25(0.75) - cross25(0.25)
}
/** Averaged over places on the cube, off the faces' own axes: one texel's phase is not a width. */
const probeWidth = (size, mip) => {
  const spots = [[0.31, 1], [0.12, 1], [-0.22, 1], [0.43, -1], [-0.37, -1], [0.05, -1]]
  return spots.reduce((a, [up, z]) => a + width((x) => sampleAt(PROBE[size], unit([Math.sin(x), up, z * Math.cos(x)]), mip)[3]), 0) / spots.length
}
const hammersley = Array.from({ length: 4096 }, (_, i) => { let b = 0; for (let k = i, f = 0.5; k; k >>= 1, f /= 2) b += (k & 1) * f; return [(i + 0.5) / 4096, b] })
/** GGX light directions about the reflection for a surface `n` seen from `v`, each with its weight. */
function ggxLobe(rough, n, v) {
  const a2 = rough ** 4, [t, b] = frame(n), nv = RT.dot(n, v), g = (c) => 2 * c / (c + Math.sqrt(a2 + (1 - a2) * c * c)), out = []
  for (const [u1, u2] of hammersley) {
    const cos = Math.sqrt((1 - u1) / (1 + (a2 - 1) * u1)), sin = Math.sqrt(1 - cos * cos)
    const h = along(n, t, b, sin * Math.cos(2 * PI * u2), sin * Math.sin(2 * PI * u2), cos), vh = RT.dot(v, h)
    const l = h.map((x, k) => 2 * vh * x - v[k]), nl = RT.dot(n, l)
    if (nl > 0 && vh > 0) out.push([l, g(nl) * g(nv) * vh / (nv * cos)])
  }
  return out
}
function ggxWidth(rough) {
  const n = [0, 0, 1], lobe = ggxLobe(rough, n, n), total = lobe.reduce((a, [, w]) => a + w, 0)
  return width((x) => lobe.reduce((a, [l, w]) => a + (Math.atan2(l[0], l[2]) + x > 0 ? w : 0), 0) / total)
}

const lobe = load(ENV_PROBE_LOBE_WGSL, ['envProbeLobe', 'envProbeMip', 'envProbeBlur'])
const linear = (rough, maxMip) => Math.min(Math.max(rough * maxMip, 0), maxMip) // what shipped before #2212
const DEG = 180 / PI
const top = (size) => envProbeMipsForSize(size) - 1

const ROUGH = [0.1, 0.14, 0.2, 0.264, 0.35, 0.45, 0.6, 0.75, 0.9]
console.log('  edge width (deg): GGX | new 64/128/256 | old 64/128/256')
const rows = [0.05, 0.065, 0.08, ...ROUGH].map((r) => ({
  r, ggx: ggxWidth(r), now: SIZES.map((s) => probeWidth(s, lobe.envProbeMip(r, top(s)))), old: SIZES.map((s) => probeWidth(s, linear(r, top(s)))),
}))
for (const q of rows) console.log(`    ${q.r.toFixed(3)}  ${(q.ggx * DEG).toFixed(2).padStart(6)} | ${q.now.map((x) => (x * DEG).toFixed(2).padStart(5)).join(' ')} | ${q.old.map((x) => (x * DEG).toFixed(2).padStart(5)).join(' ')}`)

// (a) The same blur on every probe size, unless the size has no mip that sharp (then it gives its sharpest).
for (const q of rows) {
  const fine = SIZES.map((_, k) => lobe.envProbeMip(q.r, top(SIZES[k])) > 0 ? q.now[k] : null).filter((x) => x !== null)
  if (q.r >= 0.14) assert.equal(fine.length, 3, `rough ${q.r} is above every probe's own texel`)
  assert.ok(Math.max(...fine) < Math.min(...fine) * 1.25, `rough ${q.r}: one blur on 64, 128 and 256 px (${q.now.map((x) => (x * DEG).toFixed(2))} deg)`)
  // 0.46 rad is as wide as the probe goes; past rough 0.48 the GGX lobe is wider still and the mapping stays at the last mip.
  if (q.r >= 0.14 && q.r <= 0.45) for (const w of q.now) assert.ok(w > q.ggx * 0.75 && w < q.ggx * 1.2, `rough ${q.r}: ${(w * DEG).toFixed(2)} deg against GGX ${(q.ggx * DEG).toFixed(2)}`)
}
const paint = rows.find((q) => q.r === 0.264)
assert.ok(Math.max(...paint.old) > Math.min(...paint.old) * 2, 'control: the old mapping is not the same on every size')
assert.ok(paint.old.every((w) => w < paint.ggx * 0.4), 'control: the old mapping is far sharper than GGX at metallic paint')
for (const m of [4, 5, 6]) {
  let last = -1
  for (let r = 0; r <= 1.0001; r += 0.01) {
    const mip = lobe.envProbeMip(r, m)
    assert.ok(mip >= last && mip >= 0 && mip <= m, `mip never falls as roughness rises (${r.toFixed(2)} of ${m})`)
    last = mip
  }
}
assert.equal(lobe.envProbeMip(0.5, 0), 0, 'a one-mip stand-in cube reads mip 0')
ok('one roughness, one blur: 64, 128 and 256 px agree and follow GGX up to the widest mip')

// (b) Paint is not a mirror. (c) Mirrors and lacquer still are, and the coat stays clearly sharper than the paint.
const spread = (r, size) => { // the mapping's own rungs, as an angle
  const depth = Math.min(top(size) - lobe.envProbeMip(r, top(size)), 6), k = Math.min(Math.floor(depth), 5)
  return ENV_PROBE_RUNGS[k] * (ENV_PROBE_RUNGS[k + 1] / ENV_PROBE_RUNGS[k]) ** (depth - k)
}
for (const size of SIZES) {
  for (const r of [0.249, 0.264, 0.29]) { // the four cars' metallic paints
    const want = 2 * r * r, got = spread(r, size)
    assert.ok(got >= 0.025 && Math.abs(got / want - 1) < 0.02, `paint ${r} on ${size} px spreads ${got.toFixed(3)} rad, its lobe is ${want.toFixed(3)}`)
  }
  for (const r of [0.04, 0.05, 0.065, 0.08]) assert.ok(probeWidth(size, lobe.envProbeMip(r, top(size))) * DEG < 1, `rough ${r} on ${size} px stays under a degree`)
  for (const [base, coat] of [[0.264, 0.14], [0.249, 0.105]]) {
    assert.ok(probeWidth(size, lobe.envProbeMip(coat, top(size))) < 0.4 * probeWidth(size, lobe.envProbeMip(base, top(size))), `coat ${coat} over paint ${base} on ${size} px is its own, sharper reflection`)
  }
}
assert.equal(lobe.envProbeMip(0.05, 4), 0, 'a phone gives a mirror its sharpest mip')
assert.ok(lobe.envProbeMip(0.05, 6) < 0.3, 'and so, nearly, does a desktop')
ok('metallic paint is broad, mirrors and lacquer stay crisp')

// ── 5. Swatches through the shipped litEnv and the shipped cabin block ───────────────────────────
const CABIN_FNS = ['vehiclePbrCabinSoftness', 'vehiclePbrCabinNeutral', 'vehiclePbrCabinProbe']
const ENV_FNS = ['litNightWeight', 'huskSpecularOcclusion', 'huskChassisVisibility', 'schlickF', 'schlickRoughF', 'litEnv']
const shaderFor = (size, { old = false, day = 1, probeOn = true } = {}) => load(SCULPTED_CAR_COLOR_WGSL, ['envProbeLobe', 'envProbeMip', 'envProbeBlur', ...ENV_FNS, ...CABIN_FNS], {
  ...(old ? { envProbeMip: linear } : {}),
  envProbeTex: PROBE[size], envProbeSampler: null, g: { day },
  huskEnv: { probe: [probeOn ? 1 : 0, top(size), 1, 1], sky: [1 / 0.45, 1, 0, 0] },
  textureSampleLevel: (mips, _s, d, lod) => sampleAt(mips, d, lod),
  evalSkyIrradianceSH: (n) => [0.6, 0.9, 1.45].map((c) => c * PI * (0.5 + 0.5 * n[1])),
  LitEnvResult: (fill, skyBase, skyCoat, specAO, coatAO) => ({ fill, skyBase, skyCoat, specAO, coatAO }),
})
const SUN = unit([0.4, 0.8, 0.3]), lum = (c) => RT.dot(c.slice(0, 3), [0.2126, 0.7152, 0.0722])
const envOf = (S, n, v, rough, coatR) => S.litEnv(n, v, RT.sub(RT.mul(n, 2 * RT.dot(n, v)), v), SUN, [3, 2.8, 2.5], [0.3, 0.4, 0.55], rough, coatR, 40)
/** A strip of a panel turning past the street: what the eye sees slide over a door. */
const STRIP = Array.from({ length: 72 }, (_, k) => {
  const a = (k / 72) * 2 * PI, n = unit([Math.cos(a), 0.22, Math.sin(a)])
  return { n, v: unit([Math.cos(a + 0.7), 0.1, Math.sin(a + 0.7)]) }
})
const stats = (cols) => {
  const l = cols.map(lum), mean = l.reduce((a, x) => a + x, 0) / l.length
  const sum = cols.reduce((a, c) => a.map((x, k) => x + c[k]), [0, 0, 0])
  return { mean, contrast: Math.sqrt(l.reduce((a, x) => a + (x - mean) ** 2, 0) / l.length) / mean, blue: sum[2] / sum[0] }
}
const show = (name, s) => console.log(`    ${name.padEnd(34)} luminance ${s.mean.toFixed(4)}  contrast ${s.contrast.toFixed(3)}  blue/red ${s.blue.toFixed(2)}`)

// Silver paint, as authored on the five-door: the reference integrates the street itself over the two GGX lobes.
const SILVER = { base: [0.473, 0.493, 0.546], rough: 0.249, metal: 0.78, coat: 0.45, coatR: 0.105 }
const S0 = shaderFor(256)
const paintOver = ({ n, v }, base, coat) => {
  const nv = RT.dot(n, v), f = S0.schlickRoughF(nv, SILVER.base.map((c) => 0.04 * (1 - SILVER.metal) + c * SILVER.metal), SILVER.rough), cf = S0.schlickF(nv, [0.04, 0.04, 0.04])[0] * SILVER.coat
  return [0, 1, 2].map((k) => base[k] * f[k] * (1 - cf) ** 2 + coat[k] * cf)
}
const truth = (rough, { n, v }) => {
  const L = ggxLobe(rough, n, v), total = L.reduce((a, [, w]) => a + w, 0)
  return L.reduce((a, [l, w]) => { const c = street(l); return a.map((x, k) => x + c[k] * w / total) }, [0, 0, 0])
}
const studioPaint = stats(STRIP.map((p) => paintOver(p, truth(SILVER.rough, p), truth(SILVER.coatR, p))))
console.log('  silver paint, a door turning past the street')
show('GGX integral', studioPaint)
for (const size of SIZES) {
  const strip = (opts) => { const S = shaderFor(size, opts); return stats(STRIP.map((p) => { const e = envOf(S, p.n, p.v, SILVER.rough, SILVER.coatR); return paintOver(p, e.skyBase, e.skyCoat) })) }
  const now = strip(), old = strip({ old: true })
  show(`${size} px`, now)
  show(`${size} px, old mapping`, old)
  assert.ok(Math.abs(now.mean / studioPaint.mean - 1) < 0.1, `silver on ${size} px is as bright as the integral`)
  assert.ok(Math.abs(now.blue / studioPaint.blue - 1) < 0.1, `silver on ${size} px is as blue`)
  assert.ok(Math.abs(now.contrast / studioPaint.contrast - 1) < 0.25, `silver on ${size} px has the integral's contrast: not chrome, not primer`)
  assert.ok(old.contrast > studioPaint.contrast * 1.25, `control: the old mapping is chrome on ${size} px`)
}
ok('silver paint in the street reads as the same paint under a direct GGX integral')

// The cabin. The block is cut out of the composer and run as it is, so moving or dropping it fails here.
const mark = '} else if (cabin && !glass) {'
assert.equal(SCULPTED_CAR_COLOR_WGSL.split(mark).length, 2, 'the composer shelters the cabin once')
const blockAt = SCULPTED_CAR_COLOR_WGSL.indexOf(mark)
assert.ok(blockAt > SCULPTED_CAR_COLOR_WGSL.indexOf('let env = litEnv(n, v, r') && blockAt < SCULPTED_CAR_COLOR_WGSL.indexOf('let litEnvState = SculptedLighting('), 'before the sheen and specular terms read sky')
assert.match(SCULPTED_CAR_COLOR_WGSL, /ambient,\n\s*fill,\n\s*sky,\n\s*lacquer,/, 'the sheen gets the sheltered light')
assert.match(SCULPTED_CAR_COLOR_WGSL, /let indirect = fill \* diffuse/, 'and so does the diffuse term')
const shelter = new Function('S', 'R', toJs(braces(SCULPTED_CAR_COLOR_WGSL, blockAt + 1)))
function cabinLight(S, p, m, sheltered = true) {
  const env = envOf(S, p.n, p.v, m.rough, m.coatR ?? 0.19)
  const scope = Object.assign(Object.create(S), { env, ibl: 1, surf: { coat: 0, coatR: 0.19, metal: 0, ...m }, sky: RT.mul(env.skyBase, env.specAO), lacquer: RT.mul(env.skyCoat, env.coatAO), fill: env.fill })
  const before = { sky: scope.sky, lacquer: scope.lacquer, fill: scope.fill }
  if (sheltered) shelter(scope, RT)
  return { before, sky: scope.sky, lacquer: scope.lacquer, fill: scope.fill }
}
// Cushions, backrests and door cards: some reflect open sky, some the fronts across the road.
const seat = STRIP.map(({ n, v }, k) => ({ n: unit([n[0], [0.1, 0.45, 1.1][k % 3], n[2]]), v: unit([v[0], 0.5, v[2]]) }))
/** What is left of all the light a finish reflected, over the whole strip. */
const gain = (m, what) => { const S = shaderFor(256), r = seat.map((p) => cabinLight(S, p, m)); return stats(r.map((x) => x[what])).mean / stats(r.map((x) => x.before[what])).mean }
// Authored cabin finishes of the four cars: [name, rough, metal, coat, coat rough].
const SOFT = [['graphite nappa', 0.465, 0], ['steering hide', 0.42, 0], ['graphite hide', 0.46, 0, 0.05, 0.19], ['soft touch', 0.435, 0], ['anthracite moulding', 0.49, 0], ['carbon nappa', 0.712, 0], ['suede', 0.875, 0], ['headliner', 0.82, 0]]
const CRISP = [['silvered mirror', 0.045, 0.99, 0.03, 0.19], ['chromium mirror', 0.052, 0.97, 0.03, 0.235], ['rear view silver', 0.046, 1], ['black glass', 0.146, 0.17, 0.35, 0.19], ['piano enamel', 0.16, 0.15, 0.92, 0.075], ['display glass', 0.205, 0.18, 0.17, 0.19], ['polished edge', 0.205, 0.89, 0.17, 0.19], ['dark nickel', 0.235, 0.84]]
const finish = ([, rough, metal, coat = 0, coatR = 0.19]) => ({ rough, metal, coat, coatR })
for (const row of SOFT) {
  const S = shaderFor(256), r = seat.map((p) => cabinLight(S, p, finish(row)))
  assert.ok(gain(finish(row), 'sky') < 0.65, `${row[0]} loses the street: ${gain(finish(row), 'sky').toFixed(2)}`)
  assert.ok(gain(finish(row), 'lacquer') < 0.75, `${row[0]}: its thin coat goes with it`)
  assert.ok(stats(r.map((x) => x.sky)).blue < 1.2, `${row[0]} reflects a neutral cabin, not the sky`)
  r.forEach((x) => assert.ok(Math.abs(lum(x.fill) / lum(x.before.fill) - 1) < 1e-6, `${row[0]}: its diffuse light changes colour, not brightness`))
}
for (const row of CRISP) assert.ok(gain(finish(row), 'sky') > 0.97 && gain(finish(row), 'lacquer') > 0.97, `${row[0]} keeps its reflection (${gain(finish(row), 'sky').toFixed(3)}, ${gain(finish(row), 'lacquer').toFixed(3)})`)
const brushed = gain(finish(['satin titanium', 0.31, 0.71]), 'sky')
assert.ok(brushed > 0.8 && brushed < 1, `brushed trim dims a little and does not go black (${brushed.toFixed(2)})`)
assert.ok(gain({ rough: 0.46, metal: 0, coat: 0.9, coatR: 0.07 }, 'lacquer') > 0.97, 'a thick polished coat over soft wood stays polished')
ok('the cabin shelters hide, cloth and plastic, and leaves mirrors, glass, piano black and bright trim alone')

// Charcoal hide, with its diffuse light, beside the same hide in a neutral room. The room is lit as brightly as the
// shader's own fill, so this judges colour and the street sliding over the seat; brightness is only printed.
const HIDE = { base: [0.033, 0.036, 0.042], rough: 0.465 }
const hide = ({ n, v }, fill, sky) => { const f = S0.schlickRoughF(RT.dot(n, v), [0.04, 0.04, 0.04], HIDE.rough); return [0, 1, 2].map((k) => fill[k] * HIDE.base[k] * (1 - f[k]) + sky[k] * f[k]) }
console.log('  charcoal hide, a seat turning under the street')
for (const size of SIZES) {
  const S = shaderFor(size), Sold = shaderFor(size, { old: true })
  const lit = seat.map((p) => cabinLight(S, p, HIDE))
  const studio = stats(seat.map((p, k) => { const f = lum(lit[k].fill); return hide(p, [f, f, f], [f / 2, f / 2, f / 2]) }))
  const now = stats(seat.map((p, k) => hide(p, lit[k].fill, lit[k].sky)))
  const old = stats(seat.map((p) => { const r = cabinLight(Sold, p, HIDE, false); return hide(p, r.fill, r.sky) }))
  show(`${size} px studio`, studio); show(`${size} px`, now); show(`${size} px, old`, old)
  assert.ok(Math.abs(now.blue / studio.blue - 1) < 0.2, `hide on ${size} px is charcoal, not navy`)
  assert.ok(now.contrast < 0.25, `no building slides over the hide on ${size} px`)
  assert.ok(old.blue / studio.blue > 1.2 && old.contrast > 0.25, `control: the old hide fails both bounds, navy and mirroring the street, on ${size} px`)
}
ok('charcoal hide keeps its own colour and does not mirror the street')

// ── 6. The same litEnv with no probe, and at night ───────────────────────────────────────────────
{
  const S = shaderFor(256, { probeOn: false }), p = { n: unit([0.3, 1, 0.1]), v: unit([0.5, 1, 0]) }
  const by = [0.05, 0.14, 0.264, 0.48, 0.9].map((r) => lum(envOf(S, p.n, p.v, r, r).skyBase))
  assert.ok(by.every((x, k) => Number.isFinite(x) && x > 0 && (!k || x <= by[k - 1] + 1e-9)), `with no probe the sky's glare only falls with roughness (${by.map((x) => x.toFixed(3))})`)
  assert.equal(by[3], by[4], 'and is all scattered light from the roughness the probe bottoms out at')
  for (const size of SIZES) {
    const seen = {}
    for (const day of [1, 0]) {
      const S2 = shaderFor(size, { day }), lods = []
      S2.textureSampleLevel = (mips, _s, d, lod) => { lods.push(lod); return sampleAt(mips, d, lod) }
      envOf(S2, p.n, p.v, 0.264, 0.14)
      seen[day] = lods
    }
    assert.equal(seen[0][0], seen[1][0], 'night leaves the paint lobe alone')
    assert.ok(seen[0][1] <= seen[1][1], 'night never blurs the coat')
    assert.ok(Math.abs(seen[0][1] - lobe.envProbeMip(0.14 * 0.55, top(size))) < 1e-9, `the night coat is the same smoother coat on ${size} px`)
  }
}
ok('no probe and night follow the same lobe')
console.log('env-probe calibration holds')
