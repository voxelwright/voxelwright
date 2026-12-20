// Verification suite for vehicle-agnostic sculpted-car interior PBR materials & spatial cabin AO (#2178).
// Evaluates actual WGSL functions from `engine/page/vehicle-pbr-interior.ts` on CPU for exhaustive
// mathematical & edge-case checks (Charlie sheen energy/monotonicity/no-NaN, leather micro-grain AA,
// anisotropic brushed metal tangent guard, piano-black clearcoat, and spatial cabin AO/shelter bounds),
// verifies modular composition, checks `pipeline-registry-lint`, and validates GLB material decoding.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeSculptedGlb, SCULPTED_MATERIAL_LAYOUT } from '../page/sculpted-car-decode.ts'
import { VALOR_DUELIST_MANIFEST } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_INTERIOR_WGSL } from '../page/vehicle-pbr-interior.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = dirname(dirname(HERE))
const ok = (name) => console.log(`  ok   ${name}`)

// ── 1. Lightweight WGSL interpreter executing VEHICLE_PBR_INTERIOR_WGSL directly ──
class Vec {
  constructor(data) { this.d = data }
  get x() { return this.d[0] }
  get y() { return this.d[1] }
  get z() { return this.d[2] }
  get w() { return this.d[3] }
  get r() { return this.d[0] }
  get g() { return this.d[1] }
  get b() { return this.d[2] }
  get a() { return this.d[3] }
}

const isVec = (v) => v instanceof Vec
const vec2f = (x = 0, y = x) => isVec(x) ? new Vec([x.d[0], x.d[1]]) : new Vec([x, y])
const vec3f = (x = 0, y = x, z = x) => {
  if (isVec(x) && x.d.length === 2) return new Vec([x.d[0], x.d[1], y])
  if (isVec(x) && x.d.length >= 3) return new Vec([x.d[0], x.d[1], x.d[2]])
  return new Vec([x, y, z])
}
const vec4f = (x = 0, y = x, z = x, w = x) => {
  if (isVec(x) && x.d.length === 3) return new Vec([x.d[0], x.d[1], x.d[2], y])
  if (isVec(x) && x.d.length === 4) return new Vec([...x.d])
  return new Vec([x, y, z, w])
}
const map1 = (v, fn) => isVec(v) ? new Vec(v.d.map(fn)) : fn(v)
const map2 = (a, b, fn) => {
  if (isVec(a) && isVec(b)) return new Vec(a.d.map((v, i) => fn(v, b.d[i])))
  if (isVec(a)) return new Vec(a.d.map((v) => fn(v, b)))
  if (isVec(b)) return new Vec(b.d.map((v) => fn(a, v)))
  return fn(a, b)
}
const map3 = (a, b, c, fn) => {
  const n = isVec(a) ? a.d.length : isVec(b) ? b.d.length : isVec(c) ? c.d.length : 0
  if (!n) return fn(a, b, c)
  const at = (v, i) => isVec(v) ? v.d[i] : v
  return new Vec(Array.from({ length: n }, (_, i) => fn(at(a, i), at(b, i), at(c, i))))
}
const swizzle = (v, prop) => {
  if (!isVec(v)) return v[prop]
  const idx = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3 }
  if (prop.length === 1) return v.d[idx[prop]]
  return new Vec([...prop].map((ch) => v.d[idx[ch]]))
}

function wgslBuiltins(envState) {
  const fract = (x) => x - Math.floor(x)
  const deformHash = (p) => fract(Math.sin(p.d[0] * 127.1 + p.d[1] * 311.7 + p.d[2] * 74.7) * 43758.5453)
  const deformNoise = (p) => {
    const cx = Math.floor(p.d[0]), cy = Math.floor(p.d[1]), cz = Math.floor(p.d[2])
    const fx = p.d[0] - cx, fy = p.d[1] - cy, fz = p.d[2] - cz
    const ex = fx * fx * (3 - 2 * fx), ey = fy * fy * (3 - 2 * fy), ez = fz * fz * (3 - 2 * fz)
    const h = (dx, dy, dz) => deformHash(vec3f(cx + dx, cy + dy, cz + dz))
    const mix1 = (a, b, t) => a + (b - a) * t
    return mix1(
      mix1(mix1(h(0, 0, 0), h(1, 0, 0), ex), mix1(h(0, 1, 0), h(1, 1, 0), ex), ey),
      mix1(mix1(h(0, 0, 1), h(1, 0, 1), ex), mix1(h(0, 1, 1), h(1, 1, 1), ex), ey),
      ez,
    )
  }
  const panelUV = (p, n) => {
    const ax = Math.abs(n.d[0]), ay = Math.abs(n.d[1]), az = Math.abs(n.d[2])
    if (ax > Math.max(ay, az)) return vec2f(p.d[1], p.d[2])
    if (ay > az) return vec2f(p.d[0], p.d[2])
    return vec2f(p.d[0], p.d[1])
  }
  return {
    PI: Math.PI,
    u: envState.u,
    sculptedPose: envState.sculptedPose,
    vec2f,
    vec3f,
    vec4f,
    f32: (x) => Number(x),
    u32: (x) => x >>> 0,
    select: (f, t, cond) => (cond ? t : f),
    clamp: (x, lo, hi) => map3(x, lo, hi, (v, l, h) => Math.max(l, Math.min(h, v))),
    mix: (a, b, t) => map3(a, b, t, (x, y, w) => x * (1 - w) + y * w),
    smoothstep: (e0, e1, x) => map3(e0, e1, x, (a, b, v) => {
      const t = Math.max(0, Math.min(1, (v - a) / (b - a)))
      return t * t * (3 - 2 * t)
    }),
    min: (a, b) => map2(a, b, Math.min),
    max: (a, b) => map2(a, b, Math.max),
    abs: (x) => map1(x, Math.abs),
    sign: (x) => map1(x, Math.sign),
    floor: (x) => map1(x, Math.floor),
    fract: (x) => map1(x, fract),
    pow: (a, b) => map2(a, b, Math.pow),
    exp: (x) => map1(x, Math.exp),
    sqrt: (x) => map1(x, Math.sqrt),
    inverseSqrt: (x) => map1(x, (v) => 1 / Math.sqrt(v)),
    dot: (a, b) => a.d.reduce((s, v, i) => s + v * b.d[i], 0),
    cross: (a, b) => vec3f(
      a.d[1] * b.d[2] - a.d[2] * b.d[1],
      a.d[2] * b.d[0] - a.d[0] * b.d[2],
      a.d[0] * b.d[1] - a.d[1] * b.d[0],
    ),
    length: (a) => Math.hypot(...a.d),
    normalize: (a) => {
      const len = Math.hypot(...a.d)
      return new Vec(a.d.map((v) => v / len))
    },
    deformNoise,
    panelUV,
  }
}

function tokenizeWgsl(src) {
  const clean = src.replace(/\/\/[^\n]*/g, '')
  const re = /\s+|([A-Za-z_]\w*)|((?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uf]?)|(&&|\|\||<=|>=|==|!=|\+=|-=|\*=|\/=|->|[+\-*/<>=!&|(){}[\],;:.])/g
  const tokens = []
  let m
  while ((m = re.exec(clean)) !== null) {
    if (m[1]) tokens.push({ t: 'id', v: m[1] })
    else if (m[2]) tokens.push({ t: 'num', v: m[2] })
    else if (m[3]) tokens.push({ t: 'op', v: m[3] })
  }
  return tokens
}

function parseWgslFunctions(src) {
  const tokens = tokenizeWgsl(src)
  let pos = 0
  const peek = () => tokens[pos]
  const eat = (v) => {
    const tok = tokens[pos++]
    if (v && tok?.v !== v) throw new Error(`expected "${v}", got "${tok?.v}" at ${pos}`)
    return tok
  }
  const fns = {}
  const structs = {}
  while (pos < tokens.length) {
    if (peek().v === 'struct') {
      eat('struct')
      const name = eat().v
      eat('{')
      const fields = []
      while (peek().v !== '}') {
        const fname = eat().v
        eat(':')
        while (peek().v !== ',' && peek().v !== '}') eat()
        if (peek().v === ',') eat(',')
        fields.push(fname)
      }
      eat('}')
      structs[name] = fields
    } else if (peek().v === 'fn') {
      eat('fn')
      const name = eat().v
      eat('(')
      const params = []
      while (peek().v !== ')') {
        const pname = eat().v
        eat(':')
        while (peek().v !== ',' && peek().v !== ')') eat()
        if (peek().v === ',') eat(',')
        params.push(pname)
      }
      eat(')')
      eat('->')
      while (peek().v !== '{') eat()
      eat('{')
      let depth = 1
      const bodyStart = pos
      while (depth > 0) {
        const tok = eat()
        if (tok.v === '{') depth++
        else if (tok.v === '}') depth--
      }
      const body = tokens.slice(bodyStart, pos - 1)
      fns[name] = { params, body }
    } else {
      pos++
    }
  }
  return { fns, structs }
}

function buildEvaluator(src, envState) {
  const { fns, structs } = parseWgslFunctions(src)
  const builtins = wgslBuiltins(envState)
  const structCtors = {}
  for (const [sName, fields] of Object.entries(structs)) {
    structCtors[sName] = (...args) => {
      const obj = {}
      fields.forEach((f, i) => { obj[f] = args[i] })
      return obj
    }
  }

  const mulVal = (a, b) => map2(a, b, (x, y) => x * y)
  const matMulVec = (m, v) => {
    const out = [0, 0, 0, 0]
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) out[r] += m[c].d[r] * v.d[c]
    }
    return new Vec(out)
  }
  const vecMulMat = (v, m) => {
    const out = [0, 0, 0, 0]
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) out[c] += v.d[r] * m[c].d[r]
    }
    return new Vec(out)
  }

  const api = {}
  function runBlock(tokens, scope) {
    let i = 0
    const peek = () => tokens[i]
    const eat = (v) => {
      const t = tokens[i++]
      if (v && t?.v !== v) throw new Error(`expected ${v}, got ${t?.v}`)
      return t
    }
    const resolve = (name) => {
      if (name in scope) return scope[name]
      if (name in api) return api[name]
      if (name in structCtors) return structCtors[name]
      if (name in builtins) return builtins[name]
      throw new Error(`unbound WGSL identifier: ${name}`)
    }
    const parseExpr = () => parseOr()
    const parseOr = () => {
      let l = parseAnd()
      while (peek()?.v === '||') { eat(); const r = parseAnd(); l = Boolean(l) || Boolean(r) }
      return l
    }
    const parseAnd = () => {
      let l = parseCmp()
      while (peek()?.v === '&&') { eat(); const r = parseCmp(); l = Boolean(l) && Boolean(r) }
      return l
    }
    const parseCmp = () => {
      let l = parseAdd()
      while (['<', '>', '<=', '>=', '==', '!='].includes(peek()?.v)) {
        const op = eat().v
        const r = parseAdd()
        if (op === '<') l = l < r
        else if (op === '>') l = l > r
        else if (op === '<=') l = l <= r
        else if (op === '>=') l = l >= r
        else if (op === '==') l = l === r
        else l = l !== r
      }
      return l
    }
    const parseAdd = () => {
      let l = parseMul()
      while (peek()?.v === '+' || peek()?.v === '-') {
        const op = eat().v
        const r = parseMul()
        l = op === '+' ? map2(l, r, (a, b) => a + b) : map2(l, r, (a, b) => a - b)
      }
      return l
    }
    const parseMul = () => {
      let l = parseUnary()
      while (peek()?.v === '*' || peek()?.v === '/') {
        const op = eat().v
        const r = parseUnary()
        if (op === '*') {
          if (Array.isArray(l) && isVec(r)) l = matMulVec(l, r)
          else if (isVec(l) && Array.isArray(r)) l = vecMulMat(l, r)
          else l = mulVal(l, r)
        } else {
          l = map2(l, r, (a, b) => a / b)
        }
      }
      return l
    }
    const parseUnary = () => {
      if (peek()?.v === '-') { eat(); return map1(parseUnary(), (v) => -v) }
      if (peek()?.v === '!') { eat(); return !parseUnary() }
      return parsePostfix()
    }
    const parsePostfix = () => {
      let v = parsePrimary()
      while (peek()?.v === '.' || peek()?.v === '[' || peek()?.v === '(') {
        if (peek().v === '.') {
          eat('.')
          const prop = eat().v
          v = isVec(v) ? swizzle(v, prop) : v[prop]
        } else if (peek().v === '[') {
          eat('[')
          const idx = parseExpr()
          eat(']')
          v = isVec(v) ? v.d[idx] : v[idx]
        } else if (peek().v === '(') {
          eat('(')
          const args = []
          while (peek().v !== ')') {
            args.push(parseExpr())
            if (peek().v === ',') eat(',')
          }
          eat(')')
          v = v(...args)
        }
      }
      return v
    }
    const parsePrimary = () => {
      const tok = eat()
      if (tok.t === 'num') {
        return Number(tok.v.replace(/[uf]$/, ''))
      }
      if (tok.t === 'id') {
        if (tok.v === 'true') return true
        if (tok.v === 'false') return false
        return resolve(tok.v)
      }
      if (tok.v === '(') {
        const val = parseExpr()
        eat(')')
        return val
      }
      throw new Error(`unexpected token: ${JSON.stringify(tok)}`)
    }

    while (i < tokens.length) {
      const tok = peek()
      if (tok.v === 'let' || tok.v === 'var') {
        eat()
        const name = eat().v
        if (peek()?.v === ':') { eat(); eat() }
        eat('=')
        const val = parseExpr()
        eat(';')
        scope[name] = isVec(val)
          ? new Vec([...val.d])
          : Array.isArray(val)
            ? [...val]
            : val && typeof val === 'object'
              ? { ...val }
              : val
      } else if (tok.v === 'if') {
        eat('if')
        eat('(')
        const cond = parseExpr()
        eat(')')
        eat('{')
        let depth = 1
        const start = i
        while (depth > 0) {
          const t = eat()
          if (t.v === '{') depth++
          else if (t.v === '}') depth--
        }
        const sub = tokens.slice(start, i - 1)
        if (cond) {
          const res = runBlock(sub, scope)
          if (res !== undefined) return res
        }
      } else if (tok.v === 'return') {
        eat('return')
        const val = parseExpr()
        eat(';')
        return val
      } else {
        // Assignment: target (.prop)* (= | *= | += | -= | /=) expr ;
        const targetName = eat().v
        const chain = []
        while (peek()?.v === '.') {
          eat('.')
          chain.push(eat().v)
        }
        const op = eat().v
        const rhs = parseExpr()
        eat(';')
        let obj = scope
        let key = targetName
        for (let k = 0; k < chain.length; k++) {
          obj = obj[key]
          key = chain[k]
        }
        const cur = obj[key]
        if (op === '=') obj[key] = rhs
        else if (op === '*=') obj[key] = mulVal(cur, rhs)
        else if (op === '+=') obj[key] = map2(cur, rhs, (a, b) => a + b)
        else if (op === '-=') obj[key] = map2(cur, rhs, (a, b) => a - b)
        else if (op === '/=') obj[key] = map2(cur, rhs, (a, b) => a / b)
        else throw new Error(`unsupported assignment op ${op}`)
      }
    }
    return undefined
  }

  for (const [name, fn] of Object.entries(fns)) {
    api[name] = (...args) => {
      const localScope = {}
      fn.params.forEach((p, idx) => { localScope[p] = args[idx] })
      return runBlock(fn.body, localScope)
    }
  }
  return api
}

// ── 2. Static, composition, and pipeline-registry-lint invariants ───────────
assert.equal(VEHICLE_PBR_INTERIOR_WGSL.includes('return surf;'), true, 'must preserve return surf; for wgsl-dawn-check uniform-CF probe')
assert.equal(VEHICLE_PBR_INTERIOR_WGSL.includes('pow(1.0 - litEnv.nv, 2.0)'), false, 'legacy sheen approximation must be removed')
assert.equal(VEHICLE_PBR_INTERIOR_WGSL.includes('0.32 + 0.36 * cabinHeight'), false, 'legacy flat height AO must be removed')
assert.equal(VEHICLE_PBR_INTERIOR_WGSL.includes('${'), false, 'WGSL must be strictly deterministic with zero template interpolation')
assert.equal(/\bdiscard\b/.test(VEHICLE_PBR_INTERIOR_WGSL), false, 'interior hooks must contain zero discard statements')
for (const forbidden of ['valor', 'duelist', 'marconi', 'VLR', 'VD.I']) {
  assert.equal(VEHICLE_PBR_INTERIOR_WGSL.toLowerCase().includes(forbidden.toLowerCase()), false, `must stay vehicle-agnostic (found ${forbidden})`)
}
for (const reserved of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from']) {
  const codeOnly = VEHICLE_PBR_INTERIOR_WGSL.replace(/\/\/[^\n]*/g, '')
  assert.equal(new RegExp(`\\b${reserved}\\b`).test(codeOnly), false, `WGSL must avoid reserved token "${reserved}"`)
}
assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('fn vehiclePbrInteriorSurface'))
assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('fn vehiclePbrInteriorSheen'))
assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('fn vehiclePbrCabinOcclusion'))
assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('fn vehiclePbrCabinShelter'))
assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('vs_sculpted_shadow'))

const customCompose = composeSculptedCarShaders({ interior: VEHICLE_PBR_INTERIOR_WGSL })
assert.equal(customCompose.color, SCULPTED_CAR_COLOR_WGSL)

const lintRun = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pipeline-registry-lint.mjs')], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
})
assert.equal(lintRun.status, 0, `pipeline-registry-lint failed:\n${lintRun.stdout}\n${lintRun.stderr}`)
ok('WGSL static invariants, vehicle-agnostic guards & pipeline-registry-lint')

// ── 3. Build live WGSL CPU evaluator for VEHICLE_PBR_INTERIOR_WGSL ───────────
const identityBone = (scale = 38) => [
  vec4f(scale, 0, 0, 0),
  vec4f(0, scale, 0, 0),
  vec4f(0, 0, scale, 0),
  vec4f(0, 0, 0, 1),
]
const yawBone = (scale = 38, angleRad = 0) => {
  const c = Math.cos(angleRad), s = Math.sin(angleRad)
  return [
    vec4f(scale * c, 0, -scale * s, 0),
    vec4f(0, scale, 0, 0),
    vec4f(scale * s, 0, scale * c, 0),
    vec4f(0, 0, 0, 1),
  ]
}
const makePose = (doorFlOpenRad = 0, doorFrOpenRad = 0, bodyYawRad = 0) => {
  const bone = Array.from({ length: 28 }, () => yawBone(38, bodyYawRad))
  if (doorFlOpenRad !== 0) bone[1] = yawBone(38, bodyYawRad + doorFlOpenRad)
  if (doorFrOpenRad !== 0) bone[2] = yawBone(38, bodyYawRad + doorFrOpenRad)
  return { bone }
}
const envState = {
  u: { eye: vec4f(0, 1.5, 4, 1), sun: vec4f(0.4, 0.8, 0.4, 1) },
  sculptedPose: [
    makePose(0, 0, 0),
    makePose(0.95, 0, 0),
    makePose(0, 0.95, 0),
    makePose(0, 0, (5 * Math.PI) / 180),
    makePose(0, 0, (45 * Math.PI) / 180),
  ],
}
const wgsl = buildEvaluator(VEHICLE_PBR_INTERIOR_WGSL, envState)

// ── 4. Charlie sheen BRDF invariants (including raw r = 0.0 and 1.0 in WGSL) ─
const PI = Math.PI
for (const r of [0.0, 0.001, 0.07, 0.15, 0.25, 0.5, 0.75, 1.0]) {
  const rr = Math.max(0.07, Math.min(1.0, r))
  const alpha = rr * rr
  // D_charlie edge cases & grazing profile
  const dMirror = wgsl.interiorCharlieD(1.0, alpha)
  const dMid = wgsl.interiorCharlieD(0.5, alpha)
  const dGraze = wgsl.interiorCharlieD(0.0, alpha)
  assert.ok(Number.isFinite(dMirror) && Number.isFinite(dMid) && Number.isFinite(dGraze), `D_charlie finite at r=${r}`)
  assert.ok(dGraze > dMirror, `grazing D(${r}) > mirror D(${r}): ${dGraze} > ${dMirror}`)

  // Albedo monotonicity from normal to grazing incidence
  let prevE = -1
  for (const nv of [0.99, 0.8, 0.6, 0.4, 0.2, 0.05, 0.01]) {
    const e = wgsl.interiorCharlieAlbedo(nv, alpha)
    assert.ok(Number.isFinite(e) && e >= 0 && e <= 0.96, `albedo in [0, 0.96] at r=${r}, nv=${nv}: ${e}`)
    assert.ok(e >= prevE - 1e-6, `albedo monotone increasing toward grazing (r=${r}, nv=${nv}: ${e} >= ${prevE})`)
    prevE = e
  }

  // Numerical hemisphere integration calling vehiclePbrInteriorSheen directly (sunlight = nl, fill = sky = 0)
  // Pass raw `r` (including 0.0 and 1.0) into m.pile.w so the WGSL clamp itself is tested.
  for (const nv of [0.05, 0.2, 0.5, 0.85, 0.99]) {
    const Nmu = 64, Nphi = 48
    const sinV = Math.sqrt(Math.max(0, 1 - nv * nv))
    let integral = 0
    const matRaw = {
      albedo: vec4f(0.5, 0.5, 0.5, 1),
      mr: vec4f(0.8, 0, 0, 0),
      emission: vec4f(0, 0, 0, 0),
      optics: vec4f(0.04, 0, 0, 0),
      pile: vec4f(1, 1, 1, r),
      flags: vec4f(0, 0, 0, 0), // exterior cabinScale=1.0 to verify raw BRDF energy <= 1.0
      extra0: vec4f(0, 0, 0, 0),
      extra1: vec4f(0, 0, 0, 0),
    }
    const surfRaw = {
      base: vec4f(0.5, 0.5, 0.5, 1),
      n: vec3f(0, 1, 0),
      rough: 0.8,
      metal: 0,
      coat: 0,
      coatR: 0.1,
      spec: 0.04,
      f0: vec3f(0.04, 0.04, 0.04),
      pile: vec3f(1, 1, 1),
      emissive: vec3f(0, 0, 0),
      ao: 1,
      aniso: 0,
      wear: 0,
      variance: 0,
    }
    for (let i = 0; i < Nmu; i++) {
      const nl = (i + 0.5) / Nmu
      const sinL = Math.sqrt(Math.max(0, 1 - nl * nl))
      for (let j = 0; j < Nphi; j++) {
        const phi = ((j + 0.5) / Nphi) * 2 * PI
        const hx = sinV + sinL * Math.cos(phi)
        const hy = sinL * Math.sin(phi)
        const hz = nv + nl
        const nh = hz / Math.hypot(hx, hy, hz)
        const lit = {
          v: vec3f(sinV, nv, 0),
          l: vec3f(sinL * Math.cos(phi), nl, sinL * Math.sin(phi)),
          h: vec3f(hx / Math.hypot(hx, hy, hz), nh, hy / Math.hypot(hx, hy, hz)),
          r: vec3f(0, 1, 0),
          nv,
          nl,
          nh,
          vh: 0.8,
          seen: 1,
          studio: 1,
          solar: vec3f(1, 1, 1),
          sunlight: vec3f(nl, nl, nl), // matches composer: sunlight = solar * nl * seen
          ambient: vec3f(0, 0, 0),
          fill: vec3f(0, 0, 0),
          sky: vec3f(0, 0, 0),
          lacquer: vec3f(0, 0, 0),
          exposure: 1,
          reflGain: 1,
        }
        const out = wgsl.vehiclePbrInteriorSheen(surfRaw, lit, matRaw)
        assert.ok(Number.isFinite(out.x) && out.x >= 0, `vehiclePbrInteriorSheen finite & >=0 at r=${r}`)
        integral += out.x * (1 / Nmu) * ((2 * PI) / Nphi)
      }
    }
    assert.ok(integral >= 0 && integral <= 1.0, `hemisphere vehiclePbrInteriorSheen integral <= 1.0 at r=${r}, nv=${nv}: ${integral.toFixed(4)}`)
    if (r >= 0.25 && nv >= 0.2 && nv <= 0.85) {
      const eFit = wgsl.interiorCharlieAlbedo(nv, alpha)
      assert.ok(Math.abs(integral - eFit) < 0.14, `direct integral (${integral.toFixed(3)}) tracks interiorCharlieAlbedo (${eFit.toFixed(3)}) at r=${r}, nv=${nv}`)
    }
  }
}

// Verify zero sheen returns 0, non-zero sheen has soft grazing rim > head-on, and diffuse attenuation reduces base albedo
const makeMat = (opts = {}) => ({
  albedo: vec4f(...(opts.albedo ?? [0.5, 0.5, 0.5, 1])),
  mr: vec4f(opts.rough ?? 0.5, opts.metal ?? 0, opts.coat ?? 0, opts.coatR ?? 0.1),
  emission: vec4f(...(opts.emissive ?? [0, 0, 0]), opts.normalScale ?? 0),
  optics: vec4f(0.04, opts.trans ?? 0, 0, 0),
  pile: vec4f(...(opts.sheenCol ?? [0, 0, 0]), opts.sheenRough ?? 0),
  flags: vec4f(0, opts.cabin ?? 1, opts.panel ?? 0, 0),
  extra0: vec4f(...(opts.extra0 ?? [0, 0, 0, 0])),
  extra1: vec4f(0, 0, 0, 0),
})
const makeVert = (opts = {}) => ({
  p: vec3f(...(opts.p ?? [0, 0.8, 0])),
  n: vec3f(...(opts.n ?? [0, 1, 0])),
  tangent: vec4f(...(opts.tangent ?? [1, 0, 0, 1])),
  uv: vec2f(0.5, 0.5),
  color: vec4f(1, 1, 1, 1),
  ids: vec4f(opts.bone ?? 0, 0, 0, 0),
  rest: vec3f(...(opts.rest ?? [0, 30, 10])),
  car: opts.car ?? 0,
  strain: 0,
})
const makeSurf = (opts = {}) => ({
  base: vec4f(...(opts.base ?? [0.5, 0.5, 0.5, 1])),
  n: vec3f(...(opts.n ?? [0, 1, 0])),
  rough: opts.rough ?? 0.5,
  metal: opts.metal ?? 0,
  coat: opts.coat ?? 0,
  coatR: opts.coatR ?? 0.1,
  spec: 0.04,
  f0: vec3f(0.04, 0.04, 0.04),
  pile: vec3f(...(opts.sheenCol ?? [0, 0, 0])),
  emissive: vec3f(...(opts.emissive ?? [0, 0, 0])),
  ao: 1,
  aniso: 0,
  wear: 0,
  variance: opts.variance ?? 0,
})
const makeLit = (nv, nl = 0.7, nh = 0.3) => ({
  v: vec3f(Math.sqrt(1 - nv * nv), nv, 0),
  l: vec3f(0, nl, Math.sqrt(1 - nl * nl)),
  h: vec3f(Math.sqrt(1 - nh * nh), nh, 0),
  r: vec3f(0, 1, 0),
  nv,
  nl,
  nh,
  vh: 0.8,
  seen: 1,
  studio: 1,
  solar: vec3f(1, 1, 1),
  sunlight: vec3f(2, 2, 2),
  ambient: vec3f(0.4, 0.4, 0.4),
  fill: vec3f(0.3, 0.3, 0.3),
  sky: vec3f(0.3, 0.3, 0.3),
  lacquer: vec3f(0.3, 0.3, 0.3),
  exposure: 1,
  reflGain: 1,
})

const noSheen = wgsl.vehiclePbrInteriorSheen(makeSurf({ sheenCol: [0, 0, 0] }), makeLit(0.1), makeMat({ sheenCol: [0, 0, 0], sheenRough: 0.5 }))
assert.deepEqual(noSheen.d, [0, 0, 0], 'zero sheenColor produces zero sheen')
const headSheen = wgsl.vehiclePbrInteriorSheen(makeSurf({ sheenCol: [0.6, 0.6, 0.65] }), makeLit(0.92, 0.7, 0.95), makeMat({ sheenCol: [0.6, 0.6, 0.65], sheenRough: 0.45 }))
const rimSheen = wgsl.vehiclePbrInteriorSheen(makeSurf({ sheenCol: [0.6, 0.6, 0.65] }), makeLit(0.08, 0.7, 0.15), makeMat({ sheenCol: [0.6, 0.6, 0.65], sheenRough: 0.45 }))
assert.ok(rimSheen.x > headSheen.x * 2.5, `Charlie sheen grazing rim (${rimSheen.x.toFixed(4)}) > head-on (${headSheen.x.toFixed(4)})`)

// Diffuse attenuation check at grazing eye (also tests raw sheenRough = 0.0 in WGSL)
envState.u.eye = vec4f(40, 0.82, 0, 1) // grazing angle to up-facing (0, 1, 0) surface at p=(0, 0.8, 0)
const alcSurf = wgsl.vehiclePbrInteriorSurface(
  makeVert({ p: [0, 0.8, 0], n: [0, 1, 0] }),
  makeMat({ sheenCol: [0.8, 0.8, 0.8], sheenRough: 0.45 }),
  makeSurf({ base: [1, 1, 1, 1], rough: 0.85, sheenCol: [0.8, 0.8, 0.8] }),
  0.1,
)
const alcZeroRough = wgsl.vehiclePbrInteriorSurface(
  makeVert({ p: [0, 0.8, 0], n: [0, 1, 0] }),
  makeMat({ sheenCol: [0.8, 0.8, 0.8], sheenRough: 0.0 }),
  makeSurf({ base: [1, 1, 1, 1], rough: 0.85, sheenCol: [0.8, 0.8, 0.8] }),
  0.1,
)
assert.ok(alcSurf.base.x < 0.75 && alcSurf.base.x >= 0.04, `diffuse attenuated under grazing Charlie sheen (${alcSurf.base.x.toFixed(3)})`)
assert.ok(Number.isFinite(alcZeroRough.base.x) && alcZeroRough.base.x >= 0.04 && alcZeroRough.base.x <= 1.0, 'raw sheenRough=0.0 produces finite bounded attenuation')
ok('Charlie / Estevez-Kulla sheen BRDF energy, monotonicity & edge-case invariants')

// ── 5. Leather micro-grain, smooth fw AA fade, real-asset exclusions & perforated hide ────
envState.u.eye = vec4f(0, 2.0, 2.0, 1)
const leatherTilts = [0.01, 0.04, 0.07, 0.12, 0.25, 0.5].map((fwVal) => {
  const s = wgsl.vehiclePbrInteriorSurface(
    makeVert({ rest: [3.17, 25.4, 8.23], n: [0, 1, 0] }),
    makeMat({ cabin: 1 }),
    makeSurf({ rough: 0.45, metal: 0, coat: 0, variance: 0 }),
    fwVal,
  )
  return Math.hypot(s.n.x, s.n.z)
})
assert.ok(leatherTilts[0] > 0.001, `close leather gets subtle pebble normal micro-detail (tilt=${leatherTilts[0].toFixed(5)})`)
for (let k = 1; k < leatherTilts.length; k++) {
  assert.ok(leatherTilts[k] <= leatherTilts[k - 1] + 1e-6, `leather fw AA fade monotone non-increasing (${leatherTilts[k]} <= ${leatherTilts[k - 1]})`)
}
assert.equal(leatherTilts[leatherTilts.length - 1], 0, 'distant leather grain fades smoothly to zero for zero shimmer')

const leatherStitch = wgsl.vehiclePbrInteriorSurface(
  makeVert({ rest: [3.17, 25.4, 8.23], n: [0, 1, 0] }),
  makeMat({ cabin: 1 }),
  makeSurf({ rough: 0.45, metal: 0, coat: 0, variance: 0.002 }),
  0.02,
)
const exteriorSame = wgsl.vehiclePbrInteriorSurface(
  makeVert({ rest: [3.17, 25.4, 8.23], n: [0, 1, 0] }),
  makeMat({ cabin: 0 }),
  makeSurf({ rough: 0.45, metal: 0, coat: 0, variance: 0 }),
  0.02,
)
assert.equal(Math.hypot(leatherStitch.n.x, leatherStitch.n.z), 0, 'high-variance stitching/seams preserve crisp normal contrast')
assert.equal(exteriorSame.rough, 0.45, 'exterior material untouched by interior grain')

// Verify real authored interior material parameter profiles:
// fabrics, speaker perforations, palette trim, inlays, displays, and crystal glass must NOT get leather grain.
const realNonLeatherMaterials = [
  ['Charcoal Alcantara', { rough: 0.724, sheenCol: [0.044, 0.041, 0.038], sheenRough: 0.66 }],
  ['Graphite headlining', { rough: 0.790, sheenCol: [0.023, 0.022, 0.020], sheenRough: 0.66 }],
  ['Herringbone webbing', { rough: 0.540, sheenCol: [0.019, 0.018, 0.017], sheenRough: 0.66 }],
  ['Tufted wool carpet', { rough: 0.840, sheenCol: [0.023, 0.021, 0.020], sheenRough: 0.66 }],
  ['Speaker perforations', { rough: 0.538 }],
  ['Solid trim (palette)', { rough: 0.45, panel: 1 }],
  ['Illuminated trim (palette)', { rough: 0.45, panel: 1, emissive: [1.4, 1.4, 1.4] }],
  ['Winged V inlay', { rough: 0.252, metal: 0.58, coat: 0.24, emissive: [0.265, 0.265, 0.265] }],
  ['Faceted idle display', { rough: 0.182, metal: 0.11, coat: 0.17, emissive: [0.456, 0.456, 0.456] }],
]
for (const [label, opts] of realNonLeatherMaterials) {
  const out = wgsl.vehiclePbrInteriorSurface(
    makeVert({ rest: [3.17, 25.4, 8.23], n: [0, 1, 0] }),
    makeMat({ cabin: 1, ...opts }),
    makeSurf({ ...opts, variance: 0 }),
    0.02,
  )
  assert.equal(Math.hypot(out.n.x, out.n.z), 0, `${label} must receive zero leather micro-grain tilt`)
}
for (const [label, rough] of [['Anthracite dash leather', 0.446], ['Perforated sport hide', 0.465], ['Perforated wheel grip', 0.413]]) {
  const out = wgsl.vehiclePbrInteriorSurface(
    makeVert({ rest: [3.17, 25.4, 8.23], n: [0, 1, 0] }),
    makeMat({ cabin: 1, rough }),
    makeSurf({ rough, variance: 0 }),
    0.02,
  )
  assert.ok(Math.hypot(out.n.x, out.n.z) > 0.001, `${label} receives subtle leather pebble grain`)
}

// Perforated hide center pore (opt-in pbrExtra0.y = 1.0)
const perfCenter = wgsl.vehiclePbrInteriorSurface(
  makeVert({ rest: [0.5 / 6, 25, 0.5 / 6], n: [0, 1, 0] }),
  makeMat({ cabin: 1, extra0: [0, 1, 0, 0] }),
  makeSurf({ base: [0.4, 0.4, 0.4, 1], rough: 0.45, metal: 0, coat: 0, variance: 0 }),
  0.02,
)
assert.ok(perfCenter.base.x < 0.25 && perfCenter.rough > 0.7 && perfCenter.ao < 0.8, 'perforated hide darkens & roughens pores cleanly')
ok('Leather micro-grain fw AA fade, real-asset exclusions, stitch preservation & perforated hide')

// ── 6. Anisotropic brushed metal tangent guard, yaw stability & piano-black/crystal clearcoat ─
const normalsToCheck = [
  [0, 1, 0],
  [0, -1, 0],
  [1, 0, 0],
  [0, 0, 1],
  [0.57735, 0.57735, 0.57735],
]
const tangentsToCheck = [
  [0, 0, 0, 0], // missing TANGENT attribute
  [1, 0, 0, 1], // valid +handed
  [1, 0, 0, -1], // valid -handed
  [0, 1, 0, 1], // collinear with Y pole normal
  [0.57735, 0.57735, 0.57735, 1], // collinear with diagonal normal
]
const testPose = envState.sculptedPose[0].bone[0]
for (const nArr of normalsToCheck) {
  const n = vec3f(...nArr)
  for (const tArr of tangentsToCheck) {
    const basis = wgsl.interiorTangentBasis(n, n, vec4f(...tArr), testPose, 38)
    for (const vec of [basis.t, basis.b]) {
      const len = Math.hypot(...vec.d)
      assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-4, `basis unit length for n=${nArr}, t=${tArr}: ${len}`)
    }
    const dotTN = basis.t.d[0] * n.d[0] + basis.t.d[1] * n.d[1] + basis.t.d[2] * n.d[2]
    const dotBN = basis.b.d[0] * n.d[0] + basis.b.d[1] * n.d[1] + basis.b.d[2] * n.d[2]
    const dotTB = basis.t.d[0] * basis.b.d[0] + basis.t.d[1] * basis.b.d[1] + basis.t.d[2] * basis.b.d[2]
    assert.ok(Math.abs(dotTN) < 1e-4 && Math.abs(dotBN) < 1e-4 && Math.abs(dotTB) < 1e-4, 'guarded basis stays orthonormal')
    const bent = wgsl.interiorAnisoBentNormal(n, vec3f(0.3, 0.8, 0.5), basis.t, basis.b, 0.74, 0.34)
    const bLen = Math.hypot(...bent.d)
    assert.ok(Number.isFinite(bLen) && Math.abs(bLen - 1) < 1e-4, 'aniso bent normal is finite & unit')
  }
}

const brushedMetal = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], tangent: [0, 0, 0, 0], rest: [10, 32, 5], car: 0 }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.85, 0.87, 0.90, 1], metal: 0.92, rough: 0.34 }),
  0.02,
)
assert.ok(brushedMetal.aniso > 0.5, `brushed metal activates anisotropy even with missing tangent (${brushedMetal.aniso})`)

// Yaw-invariance check: same rest point on near-horizontal trim with no tangent at yaw 0°, 5°, and 45°
// (moving eye with car so bentNormal local view matches, testing car-locked streak roughness & local normal).
const brushedYawTest = (carIdx, yawDeg) => {
  const rad = (yawDeg * Math.PI) / 180
  const c = Math.cos(rad), s = Math.sin(rad)
  // Rotate world eye around Y by +yawDeg matching yawBone
  envState.u.eye = vec4f(2.0 * s, 2.0, 2.0 * c, 1)
  const res = wgsl.vehiclePbrInteriorSurface(
    makeVert({ p: [0, 0.8, 0], n: [0, 1, 0], tangent: [0, 0, 0, 0], rest: [10.37, 32.11, 5.43], car: carIdx }),
    makeMat({ cabin: 1 }),
    makeSurf({ base: [0.85, 0.87, 0.90, 1], n: [0, 1, 0], metal: 0.92, rough: 0.347 }),
    0.02,
  )
  // Transform resulting world normal back to car-local frame (transpose of yawBone)
  const lx = c * res.n.x - s * res.n.z
  const ly = res.n.y
  const lz = s * res.n.x + c * res.n.z
  return { rough: res.rough, localN: [lx, ly, lz] }
}
const yaw0 = brushedYawTest(0, 0)
const yaw5 = brushedYawTest(3, 5)
const yaw45 = brushedYawTest(4, 45)
assert.ok(Math.abs(yaw0.rough - yaw5.rough) < 1e-5 && Math.abs(yaw0.rough - yaw45.rough) < 1e-5, `brushed streak roughness invariant under yaw (${yaw0.rough} vs ${yaw5.rough} vs ${yaw45.rough})`)
for (let k = 0; k < 3; k++) {
  assert.ok(Math.abs(yaw0.localN[k] - yaw5.localN[k]) < 1e-4 && Math.abs(yaw0.localN[k] - yaw45.localN[k]) < 1e-4, `brushed car-local normal invariant under yaw (axis ${k})`)
}
envState.u.eye = vec4f(0, 2.0, 2.0, 1)

// Brushed streak Nyquist fw fade check (completely gone by fw=0.07)
const brushFade02 = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], tangent: [0, 0, 0, 0], rest: [10.37, 32.11, 5.43] }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.85, 0.87, 0.90, 1], metal: 0.92, rough: 0.347 }),
  0.02,
)
const brushFade07 = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], tangent: [0, 0, 0, 0], rest: [10.37, 32.11, 5.43] }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.85, 0.87, 0.90, 1], metal: 0.92, rough: 0.347 }),
  0.07,
)
assert.equal(brushFade07.rough, 0.347, 'brushed hairline modulation fades out cleanly by fw=0.07')
assert.notEqual(brushFade02.rough, 0.347, 'brushed hairline modulation active at close range fw=0.02')

const mirrorChrome = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], tangent: [1, 0, 0, 1], rest: [10, 32, 5] }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.95, 0.95, 0.95, 1], metal: 1.0, rough: 0.055 }),
  0.02,
)
assert.equal(mirrorChrome.aniso, 0, 'mirror chrome stays isotropic')

const pianoBlack = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], rest: [10, 30, 0] }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.018, 0.018, 0.02, 1], metal: 0, rough: 0.12, coat: 0, coatR: 0.4, variance: 0 }),
  0.02,
)
const pianoBlackCurved = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], rest: [10, 30, 0] }),
  makeMat({ cabin: 1 }),
  makeSurf({ base: [0.018, 0.018, 0.02, 1], metal: 0, rough: 0.12, coat: 0, coatR: 0.234, variance: 0.003 }),
  0.02,
)
assert.ok(pianoBlack.coat >= 0.88 && pianoBlack.coatR >= 0.065 && pianoBlack.coatR <= 0.10, `piano-black gets crisp clearcoat (coat=${pianoBlack.coat}, coatR=${pianoBlack.coatR})`)
assert.ok(pianoBlackCurved.coatR > 0.22, `piano-black preserves Tokuyoshi-Kaplanyan variance AA on curved bezels (${pianoBlackCurved.coatR.toFixed(3)})`)

// Instrument crystal glass must keep its authored low clearcoat (not forced to 0.96)
const crystalGlass = wgsl.vehiclePbrInteriorSurface(
  makeVert({ n: [0, 1, 0], rest: [20, 35, -15] }),
  makeMat({ cabin: 1, trans: 0.998, rough: 0.057, coat: 0.045, coatR: 0.070 }),
  makeSurf({ base: [0.945, 0.974, 1.0, 1], metal: 0, rough: 0.057, coat: 0.045, coatR: 0.070, variance: 0 }),
  0.02,
)
assert.equal(crystalGlass.coat, 0.045, 'instrument crystal keeps authored low clearcoat instead of adding second mirror layer')
ok('Anisotropic brushed metal tangent guard, yaw invariance & piano-black/crystal clearcoat')

// ── 7. Spatial cabin cavity AO & local-light shelter bounds ──────────────────
assert.equal(wgsl.vehiclePbrCabinOcclusion(makeVert({ rest: [0, 12, 0] }), makeMat({ cabin: 0 })), 1.0, 'exterior occlusion is 1.0')

// Driver eye inside cabin at (0, 1.05, -0.35), looking at each surface from its visible side
envState.u.eye = vec4f(0, 1.05, -0.35, 1)
const aoFootwell = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0.3, 0.3, -0.25], rest: [12, 12, -10], n: [0, 1, 0] }), makeMat({ cabin: 1 }))
const aoUnderDash = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0.45, 0.50, -0.25], rest: [18, 20, -10], n: [-0.75, -0.66, 0] }), makeMat({ cabin: 1 }))
const aoConsole = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0.1, 0.60, 0.05], rest: [4, 24, 2], n: [0, 1, 0] }), makeMat({ cabin: 1 }))
const aoHeadliner = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0, 1.25, -0.2], rest: [0, 48, -8], n: [0, -0.96, 0] }), makeMat({ cabin: 1 }))
// Single-sided headliner whose authored normal points +Y (up) viewed from below (eye at y=1.05, p at y=1.25 -> dot < 0)
const aoBackHeadliner = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0, 1.25, -0.2], rest: [0, 48, -8], n: [0, 0.96, 0] }), makeMat({ cabin: 1 }))
// Dash top viewed from slightly above cowl (eye at y=1.18, x=0.1)
envState.u.eye = vec4f(0.1, 1.18, -0.3, 1)
const aoDashTop = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0.4, 0.95, -0.3], rest: [16, 38, -12], n: [0.45, 0.89, 0] }), makeMat({ cabin: 1 }))
envState.u.eye = vec4f(0, 1.05, 0, 1)
// Side-matched door boost: car 1 has FL door (-Z) open, car 2 has FR door (+Z) open
const aoLeftClosed = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0, 0.75, -0.65], rest: [0, 30, -26], n: [0, 0.4, 0.9], car: 0 }), makeMat({ cabin: 1 }))
const aoLeftFlOpen = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0, 0.75, -0.65], rest: [0, 30, -26], n: [0, 0.4, 0.9], car: 1 }), makeMat({ cabin: 1 }))
const aoRightFlOpen = wgsl.vehiclePbrCabinOcclusion(makeVert({ p: [0, 0.75, 0.65], rest: [0, 30, 26], n: [0, 0.4, -0.9], car: 1 }), makeMat({ cabin: 1 }))
envState.u.eye = vec4f(0, 2.0, 2.0, 1)

for (const [label, v] of [
  ['footwell', aoFootwell],
  ['underDash', aoUnderDash],
  ['console', aoConsole],
  ['headliner', aoHeadliner],
  ['backHeadliner', aoBackHeadliner],
  ['dashTop', aoDashTop],
  ['leftClosed', aoLeftClosed],
  ['leftFlOpen', aoLeftFlOpen],
  ['rightFlOpen', aoRightFlOpen],
]) {
  assert.ok(Number.isFinite(v) && v >= 0.14 && v <= 0.94, `${label} AO in [0.14, 0.94]: ${v}`)
}
assert.ok(aoFootwell < aoConsole && aoConsole < aoDashTop, `AO ordering footwell(${aoFootwell.toFixed(3)}) < console(${aoConsole.toFixed(3)}) < dashTop(${aoDashTop.toFixed(3)})`)
assert.ok(aoUnderDash < aoDashTop * 0.45, `under-dash overhang (${aoUnderDash.toFixed(3)}) much darker than dash top (${aoDashTop.toFixed(3)})`)
assert.ok(aoHeadliner > aoFootwell && aoHeadliner < aoDashTop, `headliner (${aoHeadliner.toFixed(3)}) softer than dashTop (${aoDashTop.toFixed(3)}) and brighter than footwell (${aoFootwell.toFixed(3)})`)
assert.ok(Math.abs(aoBackHeadliner - aoHeadliner) < 0.01, `back-facing headliner matches front-facing headliner (${aoBackHeadliner.toFixed(3)} vs ${aoHeadliner.toFixed(3)})`)
assert.ok(aoLeftFlOpen > aoRightFlOpen && aoLeftFlOpen > aoLeftClosed, `FL open door boosts FL (-Z) side (${aoLeftFlOpen.toFixed(3)}) more than closed FR (+Z) side (${aoRightFlOpen.toFixed(3)})`)

// Shelter preserves hue & stays finite, monotonic, and attenuated
const sh0 = wgsl.vehiclePbrCabinShelter(vec3f(0, 0, 0), 1.0, false, false)
assert.deepEqual(sh0.d, [0, 0, 0])
const shLow = wgsl.vehiclePbrCabinShelter(vec3f(0.2, 0.1, 0.05), 1.0, false, false)
const shHigh = wgsl.vehiclePbrCabinShelter(vec3f(8.0, 4.0, 2.0), 1.0, false, false)
const shCrystal = wgsl.vehiclePbrCabinShelter(vec3f(8.0, 4.0, 2.0), 1.0, false, true)
assert.ok(shHigh.x > shLow.x && shHigh.x < 8.0 && shCrystal.x < shHigh.x, 'shelter monotonic and bounds crystal < interior < raw')
assert.ok(Math.abs(shLow.x / shLow.y - 2.0) < 1e-4 && Math.abs(shHigh.x / shHigh.y - 2.0) < 1e-4, 'shelter preserves RGB hue ratio')
ok('Spatial cabin cavity AO & smooth local-light shelter bounds')

// ── 8. Synthetic GLB interior material packing check ─────────────────────────
function buildInteriorMatGlb() {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const nor = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  const idx = new Uint16Array([0, 1, 2])
  const binBytes = pos.byteLength + nor.byteLength + idx.byteLength
  const padBin = Math.ceil(binBytes / 4) * 4
  const bin = new Uint8Array(padBin)
  bin.set(new Uint8Array(pos.buffer), 0)
  bin.set(new Uint8Array(nor.buffer), pos.byteLength)
  bin.set(new Uint8Array(idx.buffer), pos.byteLength + nor.byteLength)

  const doc = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_materials_sheen'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Cabin.Seat', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [
      {
        name: 'VD.I.Alcantara',
        pbrMetallicRoughness: { baseColorFactor: [0.06, 0.06, 0.07, 1], roughnessFactor: 0.9, metallicFactor: 0 },
        extensions: { KHR_materials_sheen: { sheenColorFactor: [0.22, 0.22, 0.24], sheenRoughnessFactor: 0.45 } },
      },
      {
        name: 'VD.I.PerfLeather',
        pbrMetallicRoughness: { baseColorFactor: [0.08, 0.05, 0.04, 1], roughnessFactor: 0.45, metallicFactor: 0 },
        extras: { cabin: true, pbrExtra0: [0, 1, 0, 0] },
      },
      {
        name: 'VD.I.BrushedAlu',
        pbrMetallicRoughness: { baseColorFactor: [0.85, 0.87, 0.9, 1], roughnessFactor: 0.34, metallicFactor: 0.94 },
        extras: { cabin: true },
      },
    ],
    buffers: [{ byteLength: padBin }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: nor.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + nor.byteLength, byteLength: idx.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  }
  const jsonText = JSON.stringify(doc)
  const jsonPad = Math.ceil(Buffer.byteLength(jsonText) / 4) * 4
  const total = 12 + 8 + jsonPad + 8 + padBin
  const out = new ArrayBuffer(total)
  const dv = new DataView(out)
  const u8 = new Uint8Array(out)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, total, true)
  dv.setUint32(12, jsonPad, true)
  dv.setUint32(16, 0x4e4f534a, true)
  u8.set(Buffer.from(jsonText), 20)
  u8.fill(0x20, 20 + Buffer.byteLength(jsonText), 20 + jsonPad)
  const binHdr = 20 + jsonPad
  dv.setUint32(binHdr, padBin, true)
  dv.setUint32(binHdr + 4, 0x004e4942, true)
  u8.set(bin, binHdr + 8)
  return out
}

const decoded = await decodeSculptedGlb(buildInteriorMatGlb(), { materials: VALOR_DUELIST_MANIFEST.materials })
const P = SCULPTED_MATERIAL_LAYOUT.PILE_OFFSET
const F = SCULPTED_MATERIAL_LAYOUT.FLAGS_OFFSET
const E0 = SCULPTED_MATERIAL_LAYOUT.EXTRA0_OFFSET
assert.ok(Math.abs(decoded.mats[P + 0] - 0.22) < 1e-5 && Math.abs(decoded.mats[P + 3] - 0.45) < 1e-5, 'sheenColorFactor & sheenRoughnessFactor packed into m.pile')
assert.equal(decoded.mats[F + 1], 1, 'cabin flag set for interior material')
assert.equal(decoded.mats[1 * SCULPTED_MATERIAL_LAYOUT.TOTAL_FLOATS + E0 + 1], 1, 'pbrExtra0.y perforation weight packed cleanly')
ok('GLB interior material packing (KHR_materials_sheen + cabin + pbrExtra0)')

console.log('vehicle-pbr-interior ok')
