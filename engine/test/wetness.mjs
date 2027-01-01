// Unit, physical-invariant, and CPU = WGSL parity tests for the unified Lagarde porosity wetness module (#2648, Slice 3).
// Pure Node (CPU-only, no GPU required). Run with: node --test engine/test/wetness.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  compileShader,
  emitComputeHarness,
  formatDiagnostic,
  packInputs,
  packParams,
  unpackOutputs,
} from '../shader/index.ts'
import {
  SURFACE_WETNESS_WGSL,
  WETNESS,
  evalSurfaceWetness,
  wallRainCover,
  wetAlbedo,
  wetDamp,
  wetFilm,
  wetNormal,
} from '../page/material/wetness.ts'
import { WALL_RAIN, WALL_RAIN_WGSL, wallHeightFromDamp, wallPorosity, wallRunoffColumn } from '../page/material/wall-rain.ts'
import { SURFACE_CLASSES } from '../page/material/surface-class.ts'
import { STREET_TRIM, packPavement } from '../page/street-trim.ts'
import { shopJoinery, RUN_FLOATS } from '../page/shop-joinery.ts'
import { DISPLAY_PANE } from '../page/storefront-layout.ts'
import { glassClassWgsl } from '../page/march-trace/core.ts'
import { NIGHT_SURFACE_WGSL } from '../page/march-shade-wgsl.ts'
import { surfaceWgsl } from '../page/march-shade/surface.ts'
import { shadeCode } from '../page/march-shade.ts'
import { reflCode } from '../page/march-trace/refl.ts'
import { WET_POOL_WGSL } from '../page/march-trace/sky.ts'
import { CAR_REFL_SHADERS } from '../page/car-reflections.ts'
import { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText } from '../page/march/wgsl-lib.ts'
import { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT } from '../page/march/materials.ts'
import { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH } from '../page/march/config.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const WETNESS_SHADER_URL = new URL('../shader/surface/wetness.vxshader', import.meta.url)
const WETNESS_SOURCE = readFileSync(WETNESS_SHADER_URL, 'utf8')

// ── Float32 Typed-IR interpreter for exact CPU = WGSL parity ──────────────────

const f32 = Math.fround
const v3 = (x, y, z) => [f32(x), f32(y), f32(z)]
const isVec = (x) => Array.isArray(x)

function clampF32(x, lo, hi) {
  return f32(Math.min(Math.max(f32(x), f32(lo)), f32(hi)))
}

function smoothstepF32(e0, e1, x) {
  const t = clampF32(f32(f32(x) - f32(e0)) / f32(f32(e1) - f32(e0)), 0, 1)
  return f32(f32(t * t) * f32(3 - f32(2 * t)))
}

function mixF32(a, b, t) {
  const ft = f32(t)
  if (isVec(a)) return a.map((av, i) => f32(f32(av) + f32(f32(f32(b[i]) - f32(av)) * ft)))
  return f32(f32(a) + f32(f32(f32(b) - f32(a)) * ft))
}

function createIrEvaluator(ir) {
  const fnTable = new Map(ir.functions.map((fn) => [fn.name, fn]))

  const evalExpr = (expr, env) => {
    switch (expr.kind) {
      case 'number':
        return f32(expr.value)
      case 'bool':
        return expr.value
      case 'var': {
        if (expr.scope === 'input') return env.inputs[expr.name]
        if (expr.scope === 'output') return env.outputs[expr.name]
        if (expr.scope === 'local') return env.locals.get(expr.name)
        if (expr.scope === 'fn_param') return env.fnParams.get(expr.name)
        throw new Error(`Unexpected var scope: ${expr.scope}`)
      }
      case 'unary': {
        const inner = evalExpr(expr.operand, env)
        if (expr.op === '!') return !inner
        return isVec(inner) ? inner.map((c) => f32(-c)) : f32(-inner)
      }
      case 'binary': {
        const l = evalExpr(expr.left, env)
        const r = evalExpr(expr.right, env)
        switch (expr.op) {
          case '+':
            return isVec(l) ? l.map((c, i) => f32(c + r[i])) : f32(l + r)
          case '-':
            return isVec(l) ? l.map((c, i) => f32(c - r[i])) : f32(l - r)
          case '*':
            if (isVec(l) && isVec(r)) return l.map((c, i) => f32(c * r[i]))
            if (isVec(l)) return l.map((c) => f32(c * r))
            if (isVec(r)) return r.map((c) => f32(l * c))
            return f32(l * r)
          case '/':
            if (isVec(l) && isVec(r)) return l.map((c, i) => f32(c / r[i]))
            if (isVec(l)) return l.map((c) => f32(c / r))
            return f32(l / r)
          case '>': return l > r
          case '>=': return l >= r
          case '<': return l < r
          case '<=': return l <= r
          case '==': return l === r
          case '!=': return l !== r
          case '&&': return l && r
          case '||': return l || r
          default:
            throw new Error(`Unsupported binary op ${expr.op}`)
        }
      }
      case 'if_expr': {
        const cond = evalExpr(expr.cond, env)
        const t = evalExpr(expr.thenExpr, env)
        const f = evalExpr(expr.elseExpr, env)
        return cond ? t : f
      }
      case 'call_fn': {
        const args = expr.args.map((a) => evalExpr(a, env))
        return callFn(expr.name, args)
      }
      case 'builtin': {
        const args = expr.args.map((a) => evalExpr(a, env))
        switch (expr.name) {
          case 'saturate': return clampF32(args[0], 0, 1)
          case 'invert': return f32(1 - args[0])
          case 'clamp': return clampF32(args[0], args[1], args[2])
          case 'smoothstep': return smoothstepF32(args[0], args[1], args[2])
          case 'mix': return mixF32(args[0], args[1], args[2])
          case 'min': return f32(Math.min(args[0], args[1]))
          case 'max': return f32(Math.max(args[0], args[1]))
          case 'pow': return f32(Math.pow(args[0], args[1]))
          case 'dot': return f32(args[0].reduce((acc, c, i) => f32(acc + f32(c * args[1][i])), f32(0)))
          case 'normalize': {
            const lenSq = args[0].reduce((acc, c) => f32(acc + f32(c * c)), f32(0))
            const invLen = f32(1 / f32(Math.sqrt(lenSq)))
            return args[0].map((c) => f32(c * invLen))
          }
          case 'color':
          case 'vec3':
            return args.length === 1 ? v3(args[0], args[0], args[0]) : v3(args[0], args[1], args[2])
          default:
            throw new Error(`Unsupported builtin ${expr.name}`)
        }
      }
      default:
        throw new Error(`Unsupported expr kind ${expr.kind}`)
    }
  }

  const callFn = (name, args) => {
    const fn = fnTable.get(name)
    assert.ok(fn, `Missing IR function '${name}'`)
    const fnParams = new Map()
    fn.params.forEach((p, i) => fnParams.set(p.name, args[i]))
    const locals = new Map()
    const env = { fnParams, locals }
    for (const stmt of fn.body) {
      if (stmt.kind === 'let') locals.set(stmt.name, evalExpr(stmt.init, env))
      else return evalExpr(stmt.value, env)
    }
    throw new Error(`Function '${name}' did not return`)
  }

  const evalShader = (input) => {
    const inputs = {
      wet_cover: f32(input.wetCover),
      pool_height: f32(input.poolHeight),
      porosity: f32(input.porosity),
      albedo: v3(input.albedo[0], input.albedo[1], input.albedo[2]),
      roughness: f32(input.roughness),
      f0: f32(input.f0),
      normal: v3(input.normal[0], input.normal[1], input.normal[2]),
      pool_edge: f32(input.poolEdge),
      footprint: f32(input.footprint),
      ripple: v3(input.ripple[0], input.ripple[1], input.ripple[2]),
      metal: f32(input.metal),
    }
    const outputs = {
      albedo: inputs.albedo,
      roughness: inputs.roughness,
      f0: inputs.f0,
      normal: inputs.normal,
      damp: f32(0),
      film: f32(0),
      pool: f32(0),
      damp_margin: f32(0),
    }
    const runStmts = (stmts, locals) => {
      const env = { inputs, outputs, locals }
      for (const stmt of stmts) {
        if (stmt.kind === 'let') locals.set(stmt.name, evalExpr(stmt.init, env))
        else if (stmt.kind === 'assign') outputs[stmt.target] = evalExpr(stmt.value, env)
        else if (stmt.kind === 'when' && evalExpr(stmt.cond, env)) runStmts(stmt.body, new Map(locals))
      }
    }
    for (const layer of ir.layers) {
      if (!layer.guard || evalExpr(layer.guard, { inputs, outputs, locals: new Map() })) {
        runStmts(layer.body, new Map())
      }
    }
    return outputs
  }

  return { evalShader, callFn }
}

const makeInput = (overrides = {}) => ({
  wetCover: 0.0,
  poolHeight: 0.2,
  porosity: 0.7,
  albedo: [0.08, 0.08, 0.08],
  roughness: 0.86,
  f0: 0.04,
  normal: [0, 1, 0],
  poolEdge: 0.5,
  footprint: 0.022,
  ripple: [0, 0, 0],
  metal: 0.0,
  ...overrides,
})

test('wetness.vxshader compiles deterministically, stays synced with SURFACE_WETNESS_WGSL, and is single-exit', () => {
  const a = compileShader(WETNESS_SOURCE)
  const b = compileShader(WETNESS_SOURCE)
  assert.equal(a.ok, true, a.diagnostics.map((d) => formatDiagnostic(WETNESS_SOURCE, d)).join('\n'))
  assert.equal(b.ok, true)
  assert.equal(a.wgsl, b.wgsl, 'repeated compiles must emit byte-identical WGSL')
  assert.deepEqual(a.graph, b.graph, 'graph projection must be deterministic')
  assert.equal(
    SURFACE_WETNESS_WGSL.trim(),
    a.wgsl.trim(),
    'SURFACE_WETNESS_WGSL in engine/page/material/wetness.ts must exactly match compiled wetness.vxshader',
  )

  // Comment-only edit produces byte-identical WGSL.
  const commented = compileShader('// review comment\n\n' + WETNESS_SOURCE)
  assert.equal(commented.ok, true)
  assert.equal(commented.wgsl, a.wgsl)

  // Single-exit WGSL functions (obeys WebKit Metal AGX single-exit rule).
  const fnBlocks = a.wgsl.match(/fn [a-zA-Z0-9_]+\([\s\S]*?\n\}/g) ?? []
  assert.ok(fnBlocks.length >= 10, `expected eval + helper functions, got ${fnBlocks.length}`)
  for (const block of fnBlocks) {
    const returns = block.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `WGSL function must be single-exit:\n${block}`)
  }

  // Compute harness and host struct packing work cleanly.
  const harness = emitComputeHarness(a.ir)
  assert.match(harness, /@compute @workgroup_size\(64\)/)
  assert.match(harness, /surface_wetness_eval\(buf_in\[idx\], u_params\)/)
  assert.match(a.wgsl, /fn fn_wall_rain_cover\(/)

  const inBuf = packInputs(a.ir, [{
    wet_cover: 0.8,
    pool_height: 0.6,
    porosity: 0.7,
    albedo: [0.08, 0.08, 0.08],
    roughness: 0.86,
    f0: 0.04,
    normal: [0, 1, 0],
    pool_edge: 0.5,
    footprint: 0.022,
    ripple: [0.01, 0, -0.01],
    metal: 0,
  }])
  assert.equal(inBuf.byteLength, a.ir.inputLayout.byteSize)
  const pBuf = packParams(a.ir)
  assert.equal(pBuf.byteLength, 16)
  const outBuf = new ArrayBuffer(a.ir.outputLayout.byteSize)
  const unpacked = unpackOutputs(a.ir, outBuf, 1)
  assert.equal(unpacked.length, 1)
})

test('monotonicity: albedo never rises as w increases across 0..1 for all porosities 0..1 and dry albedos 0.04..0.95', () => {
  const poolHeights = [0.1, 0.44, 0.48, 0.5, 0.54, 0.8]
  for (let ai = 4; ai <= 95; ai += 5) {
    const a = ai / 100
    for (let pi = 0; pi <= 20; pi++) {
      const p = pi / 20
      for (const h of poolHeights) {
        let prev = evalSurfaceWetness(makeInput({ wetCover: 0, poolHeight: h, porosity: p, albedo: [a, a, a] }))
        for (let wi = 1; wi <= 100; wi++) {
          const cur = evalSurfaceWetness(makeInput({ wetCover: wi / 100, poolHeight: h, porosity: p, albedo: [a, a, a] }))
          for (let ch = 0; ch < 3; ch++) {
            assert.ok(
              cur.albedo[ch] <= prev.albedo[ch] + 1e-12,
              `albedo rose at a=${a}, p=${p}, h=${h}, w=${wi / 100}: ${prev.albedo[ch]} -> ${cur.albedo[ch]}`,
            )
            assert.ok(cur.albedo[ch] >= 0, `albedo must stay non-negative at a=${a}, p=${p}`)
          }
          assert.ok(
            cur.roughness <= prev.roughness + 1e-12,
            `roughness rose at a=${a}, p=${p}, h=${h}, w=${wi / 100}: ${prev.roughness} -> ${cur.roughness}`,
          )
          prev = cur
        }
      }
    }
  }
})

test('continuity: no step > 2% along w (step 0.01) in albedo or roughness (zero scissor jumps)', () => {
  const materials = [
    { name: 'asphalt', albedo: 0.08, porosity: 0.70, roughness: 0.86 },
    { name: 'concrete', albedo: 0.40, porosity: 0.65, roughness: 0.80 },
    { name: 'brick', albedo: 0.35, porosity: 0.75, roughness: 0.85 },
    { name: 'stucco', albedo: 0.70, porosity: 0.60, roughness: 0.78 },
    { name: 'stone', albedo: 0.52, porosity: 0.70, roughness: 0.82 },
    { name: 'painted-wood', albedo: 0.55, porosity: 0.35, roughness: 0.65 },
    { name: 'metal', albedo: 0.80, porosity: 0.0, roughness: 0.25, metal: 1.0, f0: 0.80 },
    { name: 'bright-srgb240-porous', albedo: 0.87, porosity: 0.90, roughness: 0.95 },
  ]
  const poolHeights = [0.1, 0.44, 0.47, 0.50, 0.53, 0.80]
  for (const m of materials) {
    for (const h of poolHeights) {
      let prev = evalSurfaceWetness(makeInput({
        wetCover: 0,
        poolHeight: h,
        porosity: m.porosity,
        albedo: [m.albedo, m.albedo, m.albedo],
        roughness: m.roughness,
        metal: m.metal ?? 0,
        f0: m.f0 ?? 0.04,
      }))
      for (let wi = 1; wi <= 100; wi++) {
        const cur = evalSurfaceWetness(makeInput({
          wetCover: wi / 100,
          poolHeight: h,
          porosity: m.porosity,
          albedo: [m.albedo, m.albedo, m.albedo],
          roughness: m.roughness,
          metal: m.metal ?? 0,
          f0: m.f0 ?? 0.04,
        }))
        const dAlbedo = Math.abs(cur.albedo[0] - prev.albedo[0])
        const dRough = Math.abs(cur.roughness - prev.roughness)
        assert.ok(
          dAlbedo <= 0.02,
          `albedo step ${dAlbedo.toFixed(5)} > 0.02 for ${m.name} at h=${h}, w=${wi / 100}`,
        )
        assert.ok(
          dRough <= 0.02,
          `roughness step ${dRough.toFixed(5)} > 0.02 for ${m.name} at h=${h}, w=${wi / 100}`,
        )
        prev = cur
      }
    }
  }

  // Also verify smooth C1 continuity across extreme mathematical corner (albedo=0.95, p=1.0, r=0.95) at fine step 0.005.
  let prevExt = evalSurfaceWetness(makeInput({ wetCover: 0, poolHeight: 0.8, porosity: 1.0, albedo: [0.95, 0.95, 0.95], roughness: 0.95 }))
  for (let wi = 1; wi <= 200; wi++) {
    const curExt = evalSurfaceWetness(makeInput({ wetCover: wi / 200, poolHeight: 0.8, porosity: 1.0, albedo: [0.95, 0.95, 0.95], roughness: 0.95 }))
    assert.ok(Math.abs(curExt.albedo[0] - prevExt.albedo[0]) <= 0.02)
    assert.ok(Math.abs(curExt.roughness - prevExt.roughness) <= 0.02)
    prevExt = curExt
  }
})

test('realistic darkening bounds: asphalt keeps ~0.46 and concrete keeps ~0.58 (never crushed to 0.006)', () => {
  // Dry identity check.
  const dry = evalSurfaceWetness(makeInput({ wetCover: 0, albedo: [0.08, 0.08, 0.08], porosity: 0.70, roughness: 0.86 }))
  assert.deepEqual(dry.albedo, [0.08, 0.08, 0.08])
  assert.equal(dry.roughness, 0.86)
  assert.equal(dry.f0, 0.04)
  assert.equal(dry.damp, 0)
  assert.equal(dry.film, 0)
  assert.equal(dry.pool, 0)
  assert.equal(dry.dampMargin, 0)

  // Wet asphalt (outside puddle, damp = 1.0): P = 0.80 * 0.70 = 0.56 -> (1 - 0.56) * (1 + 0.56 * 0.08) = 0.4597.
  const wetAsphalt = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: 0.1, porosity: 0.70, albedo: [0.08, 0.08, 0.08] }))
  const asphaltRatio = wetAsphalt.albedo[0] / 0.08
  assert.ok(Math.abs(asphaltRatio - 0.459712) < 1e-5, `expected asphalt keep ~0.46, got ${asphaltRatio}`)
  assert.ok(wetAsphalt.albedo[0] > 0.035, `asphalt must never crush toward albedo^2=0.0064, got ${wetAsphalt.albedo[0]}`)

  // Wet concrete (outside puddle, damp = 1.0): P = 0.80 * 0.65 = 0.52 -> (1 - 0.52) * (1 + 0.52 * 0.40) = 0.57984.
  const wetConcrete = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: 0.1, porosity: 0.65, albedo: [0.40, 0.40, 0.40] }))
  const concreteRatio = wetConcrete.albedo[0] / 0.40
  assert.ok(Math.abs(concreteRatio - 0.57984) < 1e-5, `expected concrete keep ~0.58, got ${concreteRatio}`)

  // Broken control: naive albedo^2 crushes asphalt to 0.0064 (far outside Lagarde bounds).
  const naiveAsphaltKeep = (0.08 * 0.08) / 0.08
  assert.ok(naiveAsphaltKeep < 0.10, 'control check: naive albedo^2 crushes asphalt')

  // Non-porous material (porosity = 0) never darkens.
  const nonPorous = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: 0.8, porosity: 0.0, albedo: [0.5, 0.3, 0.2] }))
  assert.deepEqual(nonPorous.albedo, [0.5, 0.3, 0.2])
})

test('damp-margin (~0.10 wide around pool edge) shifts albedo and roughness without widening mirror pool edge', () => {
  const e = 0.50
  const fp = 0.022
  const farOutside = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: e - 0.25, poolEdge: e, footprint: fp }))
  const inMargin = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: e - 0.05, poolEdge: e, footprint: fp }))
  const inPool = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: e + 0.05, poolEdge: e, footprint: fp }))

  // Mirror pool edge stays strictly narrow: zero pool in damp margin!
  assert.equal(farOutside.pool, 0)
  assert.equal(inMargin.pool, 0, 'damp margin must NOT widen mirror pool edge')
  assert.equal(inPool.pool, 1)

  // Damp margin smoothly darkens albedo and lowers roughness around the puddle while staying non-mirror.
  assert.equal(farOutside.dampMargin, 0)
  assert.ok(inMargin.dampMargin > 0.2 && inMargin.dampMargin < 0.9, `expected partial dampMargin, got ${inMargin.dampMargin}`)
  assert.ok(inMargin.albedo[0] < farOutside.albedo[0], 'damp margin should gently darken albedo near puddle rim')
  assert.ok(inMargin.roughness < farOutside.roughness, 'damp margin should gently smooth roughness near puddle rim')
  assert.ok(inMargin.roughness >= WETNESS.marginRoughFloor, `damp margin must stay matte/satin (>= ${WETNESS.marginRoughFloor}), got ${inMargin.roughness}`)
  assert.ok(Math.abs(inPool.roughness - WETNESS.poolRoughness) < 1e-6, 'pool roughness must settle to 0.045')

  // Footprint floor k = max(0.022, footprint): tiny or negative footprint stays safe, large footprint widens pool edge.
  const zeroFp = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: e, poolEdge: e, footprint: -1.0 }))
  assert.ok(Number.isFinite(zeroFp.pool) && Math.abs(zeroFp.pool - 0.5) < 1e-6)
  const wideFp = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: e - 0.05, poolEdge: e, footprint: 0.12 }))
  assert.ok(wideFp.pool > 0.1 && wideFp.pool < 0.5, 'large pixel footprint must soften pool edge to avoid aliasing')
})

test('dielectric vs metal F0: dielectric moves to 0.02 under film while metal keeps its own F0', () => {
  const dryDielectric = evalSurfaceWetness(makeInput({ wetCover: 0.30, f0: 0.04, metal: 0 }))
  assert.equal(dryDielectric.film, 0)
  assert.equal(dryDielectric.f0, 0.04, 'before film forms (w <= 0.45), dielectric keeps dry F0')

  const halfFilm = evalSurfaceWetness(makeInput({ wetCover: 0.70, f0: 0.04, metal: 0 }))
  assert.ok(halfFilm.f0 > 0.02 && halfFilm.f0 < 0.04)

  const wetDielectric = evalSurfaceWetness(makeInput({ wetCover: 1.0, f0: 0.04, metal: 0 }))
  assert.ok(Math.abs(wetDielectric.f0 - 0.02) < 1e-6)

  for (const metalF0 of [0.56, 0.77, 0.91, 0.96]) {
    for (const w of [0, 0.4, 0.7, 1.0]) {
      const res = evalSurfaceWetness(makeInput({ wetCover: w, f0: metalF0, metal: 1.0 }))
      assert.ok(Math.abs(res.f0 - metalF0) < 1e-6, `metal must preserve F0=${metalF0} at w=${w}, got ${res.f0}`)
    }
  }
})

test('normal flattening & unit length: |n\'| == 1 within 1e-5, approaches up in pools, finite on zero/degenerate/NaN inputs', () => {
  const len = (n) => Math.hypot(n[0], n[1], n[2])

  // Dry tilted normal stays unchanged (unit length) and ignores ripples.
  const tilted = [0.6, 0.8, 0.0]
  const dryN = evalSurfaceWetness(makeInput({ wetCover: 0.0, normal: tilted, ripple: [0.25, 0.0, -0.25] }))
  assert.ok(Math.abs(len(dryN.normal) - 1) < 1e-5)
  assert.ok(Math.abs(dryN.normal[0] - 0.6) < 1e-5 && Math.abs(dryN.normal[1] - 0.8) < 1e-5)

  // Inside pool with zero ripple: strongly flattened toward up (0, 1, 0).
  const pooled = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: 0.9, normal: tilted, ripple: [0, 0, 0] }))
  assert.ok(Math.abs(len(pooled.normal) - 1) < 1e-5)
  assert.ok(pooled.normal[1] > 0.995, `expected pool normal near +Y up, got ${pooled.normal}`)

  // Inside pool with ripple: perturbed yet strictly unit length.
  const rippled = evalSurfaceWetness(makeInput({ wetCover: 1.0, poolHeight: 0.9, normal: tilted, ripple: [0.18, 0.0, -0.14] }))
  assert.ok(Math.abs(len(rippled.normal) - 1) < 1e-5)
  assert.ok(Math.hypot(rippled.normal[0] - pooled.normal[0], rippled.normal[2] - pooled.normal[2]) > 0.1)

  // Degenerate / adversarial inputs: zero normal, antiparallel cancellation (0, -1, 0) at 0.9 * pool = 0.5, NaN / Inf.
  const cases = [
    wetNormal([0, 0, 0], 0, [0, 0, 0]),
    wetNormal([0, 0, 0], 1, [0, 0, 0]),
    wetNormal([0, -1, 0], 0.5 / 0.9, [0, 0, 0]),
    wetNormal([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], Number.NaN, [Number.NaN, 0, 0]),
  ]
  for (const n of cases) {
    assert.ok(n.every(Number.isFinite), `normal must be finite, got ${n}`)
    assert.ok(Math.abs(len(n) - 1) < 1e-5, `normal must be unit length, got ${n} (|n|=${len(n)})`)
  }
})

test('wallRainCover matches exact formula, clamps to [0, 1], and is zero-NaN/Inf safe', () => {
  for (const rain of [0, 0.3, 0.7, 1.0]) {
    for (const h of [0, 1, 4, 6.5, 8, 20, 60]) {
      for (const runoff of [0, 0.4, 1.0]) {
        for (const openness of [0, 0.5, 1.0]) {
          const got = wallRainCover(rain, h, runoff, openness)
          const expected = Math.min(1, Math.max(0, rain * Math.max(0.85 * (1 - smooth(5, 8, h)), Math.max(0.70 * runoff, 0.25 * openness))))
          assert.ok(Math.abs(got - expected) < 1e-7, `wallRainCover(${rain},${h},${runoff},${openness}): ${got} vs ${expected}`)
        }
      }
    }
  }

  // The splash soaks the lowest 5 cells, is half gone at 6.5 and never passes 8. Openness floors high walls.
  assert.ok(Math.abs(wallRainCover(1.0, 0, 0, 0) - 0.85) < 1e-7)
  assert.ok(Math.abs(wallRainCover(1.0, 5, 0, 0) - 0.85) < 1e-7)
  assert.ok(Math.abs(wallRainCover(1.0, 6.5, 0, 0) - 0.425) < 1e-7)
  assert.equal(wallRainCover(1.0, 8, 0, 0), 0)
  assert.ok(Math.abs(wallRainCover(1.0, 40, 0, 1.0) - 0.25) < 1e-6)
  assert.ok(Math.abs(wallRainCover(1.0, 40, 1.0, 1.0) - 0.70) < 1e-6)

  // Adversarial / non-finite / negative height inputs stay clamped in [0, 1] with zero NaN/Inf.
  const edgeCases = [
    wallRainCover(1.0, -100, 0, 0),
    wallRainCover(2.0, 0, 3.0, 4.0),
    wallRainCover(-0.5, 5, -1.0, -1.0),
    wallRainCover(Number.NaN, Number.NaN, Number.NaN, Number.NaN),
    wallRainCover(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY),
  ]
  for (const v of edgeCases) {
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, `expected finite [0, 1], got ${v}`)
  }
})

test('CPU TypeScript mirror matches compiled .vxshader IR (WGSL f32 semantics) within 1e-6', () => {
  const compiled = compileShader(WETNESS_SOURCE)
  assert.equal(compiled.ok, true)
  const { evalShader, callFn } = createIrEvaluator(compiled.ir)

  const albedos = [
    [0.04, 0.04, 0.05],
    [0.08, 0.08, 0.08],
    [0.40, 0.38, 0.35],
    [0.85, 0.78, 0.62],
  ]
  const ws = [0.0, 0.02, 0.25, 0.55, 0.75, 1.0]
  const hs = [0.1, 0.45, 0.50, 0.80]
  const normals = [
    [0, 1, 0],
    [0.6, 0.8, 0],
    [0, 0, 0],
    [0, -1, 0],
  ]

  let maxErr = 0
  let count = 0
  for (const albedo of albedos) {
    for (const wetCover of ws) {
      for (const poolHeight of hs) {
        for (const metal of [0.0, 1.0]) {
          const normal = normals[count % normals.length]
          const input = makeInput({
            wetCover,
            poolHeight,
            porosity: metal > 0.5 ? 0.0 : 0.70,
            albedo,
            roughness: metal > 0.5 ? 0.25 : 0.86,
            f0: metal > 0.5 ? 0.82 : 0.04,
            normal,
            poolEdge: 0.5,
            footprint: 0.022,
            ripple: [0.05, 0.0, -0.04],
            metal,
          })
          const cpu = evalSurfaceWetness(input)
          const gpuIr = evalShader(input)
          for (let i = 0; i < 3; i++) {
            maxErr = Math.max(maxErr, Math.abs(cpu.albedo[i] - gpuIr.albedo[i]))
            maxErr = Math.max(maxErr, Math.abs(cpu.normal[i] - gpuIr.normal[i]))
          }
          maxErr = Math.max(
            maxErr,
            Math.abs(cpu.roughness - gpuIr.roughness),
            Math.abs(cpu.f0 - gpuIr.f0),
            Math.abs(cpu.damp - gpuIr.damp),
            Math.abs(cpu.film - gpuIr.film),
            Math.abs(cpu.pool - gpuIr.pool),
            Math.abs(cpu.dampMargin - gpuIr.damp_margin),
          )
          count++
        }
      }
    }
  }
  assert.ok(count >= 192)
  assert.ok(maxErr < 1e-6, `CPU vs compiled .vxshader IR max error ${maxErr} exceeded 1e-6 across ${count} samples`)

  // Verify wall_rain_cover helper parity between TS and compiled .vxshader IR.
  let wallMaxErr = 0
  for (const rain of [0, 0.35, 0.8, 1.0]) {
    for (const h of [-5, 0, 2, 4, 12, 32, 80, 120]) {
      for (const runoff of [0, 0.5, 1.0]) {
        for (const openness of [0, 0.6, 1.0]) {
          const cpu = wallRainCover(rain, h, runoff, openness)
          const irVal = callFn('wall_rain_cover', [f32(rain), f32(h), f32(runoff), f32(openness)])
          wallMaxErr = Math.max(wallMaxErr, Math.abs(cpu - irVal))
        }
      }
    }
  }
  assert.ok(wallMaxErr < 1e-6, `wallRainCover CPU vs .vxshader IR max error ${wallMaxErr} exceeded 1e-6`)
})

// ── Slice 4 wiring & Naga WGSL validation (#2648) ────────────────────────────

const NAGA_PATH = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version'], { encoding: 'utf8' }).status === 0 ? 'naga' : null)

function validateWithNaga(dir, name, wgsl) {
  const file = join(dir, `${name}.wgsl`)
  writeFileSync(file, wgsl)
  const r = spawnSync(NAGA_PATH, [file], { encoding: 'utf8' })
  assert.equal(
    r.status,
    0,
    `naga rejected ${name}.wgsl:\n${r.stderr || r.stdout}`,
  )
}

test('Slice 4 wiring: fake wet-paving blue tint & legacy ad-hoc wetness overrides removed; WET_POOL_WGSL is single-exit', () => {
  const finishSrc = readFileSync(new URL('../page/march-shade/finish.ts', import.meta.url), 'utf8')
  const surfaceSrc = readFileSync(new URL('../page/march-shade/surface.ts', import.meta.url), 'utf8')
  const skySrc = readFileSync(new URL('../page/march-trace/sky.ts', import.meta.url), 'utf8')
  const carReflSrc = readFileSync(new URL('../page/car-reflections.ts', import.meta.url), 'utf8')

  // No fake blue wet-paving tint anywhere in finish.ts.
  assert.doesNotMatch(finishSrc, /vec3f\(0\.58,\s*0\.66,\s*0\.80\)/, 'fake wet-paving blue tint must be deleted')
  assert.doesNotMatch(finishSrc, /\basphWetAlbedo\(/, 'finish.ts must not call legacy asphWetAlbedo')
  assert.match(finishSrc, /\bfn_wet_f0\(/, 'finish.ts uses Lagarde dielectric/metal fn_wet_f0')

  // No ad-hoc lean fallback (1 - 0.26 * wet) in surface.ts; uses Lagarde helpers.
  assert.doesNotMatch(surfaceSrc, /1\.0\s*-\s*0\.26\s*\*\s*result\.wet/, 'surface.ts must not use legacy 0.26 lean wet fallback')
  assert.match(surfaceSrc, /\bfn_wet_albedo\(/, 'surface.ts applies Lagarde fn_wet_albedo')
  assert.match(surfaceSrc, /\bfn_wet_roughness\(/, 'surface.ts applies Lagarde fn_wet_roughness')
  assert.match(surfaceSrc, /\bwetPorosity\(/, 'surface.ts maps material classes via wetPorosity')

  // Car reflections share WET_POOL_WGSL and wetPoolEval with sky.ts (no duplicate crPuddleCover).
  assert.match(carReflSrc, /\bWET_POOL_WGSL\b/)
  assert.match(carReflSrc, /\bwetPoolEval\(/)
  assert.match(carReflSrc, /\bfn_wet_roughness\(/)
  assert.match(carReflSrc, /\bfn_wet_f0\(/)
  assert.match(carReflSrc, /\bfn_wet_normal\(/)
  assert.doesNotMatch(carReflSrc, /\bfn\s+crPuddleCover\b/)

  // Every helper in WET_POOL_WGSL (including SURFACE_WETNESS_WGSL) and surfaceWet is strictly single-exit (Metal AGX rule).
  const poolFns = [...WET_POOL_WGSL.matchAll(/fn\s+(\w+)\([\s\S]*?\n\}/g)]
  assert.ok(poolFns.length >= 14, `expected >= 14 helpers in WET_POOL_WGSL, got ${poolFns.length}`)
  for (const m of poolFns) {
    const returns = m[0].match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `WET_POOL_WGSL helper ${m[1]} must be single-exit`)
  }
  const surfWetBlock = skySrc.match(/fn\s+surfaceWet\([\s\S]*?\n\}/)?.[0]
  assert.ok(surfWetBlock, 'surfaceWet found in sky.ts')
  assert.equal((surfWetBlock.match(/\breturn\b/g) ?? []).length, 1, 'surfaceWet must be single-exit')
})

// ── Slice 9: rain on upright walls, kerb faces and hung cloth ─────────────────

const saturate = (x) => Math.max(0, Math.min(1, x))
const smooth = (a, b, x) => { const t = saturate((x - a) / (b - a)); return t * t * (3 - 2 * t) }
const uncommented = (src) => src.replace(/\/\/[^\n]*/g, '')
const pageSource = (path) => uncommented(readFileSync(new URL(`../page/${path}`, import.meta.url), 'utf8'))

/** The text of one WGSL function's body. */
function wgslBody(src, name) {
  const at = src.indexOf(`fn ${name}(`)
  assert.ok(at >= 0, `found fn ${name}`)
  const open = src.indexOf('{', at)
  let depth = 1, i = open + 1
  for (; depth > 0 && i < src.length; i++) depth += src[i] === '{' ? 1 : src[i] === '}' ? -1 : 0
  return src.slice(open + 1, i - 1)
}

/** Runs a scalar WGSL helper as JavaScript, so the mirror is held to the shader's own text. */
function scalarWgsl(src, name, params) {
  const js = wgslBody(uncommented(src), name)
    .replace(/\blet\b/g, 'const')
    .replace(/hash2i\(vec2i\(([^)]*)\)\)/g, 'hash2i($1)')
    .replace(/\bi32\(/g, 'Math.trunc(')
  const hash2i = (x, y) => {
    let h = Math.imul(x, 73856093) ^ Math.imul(y, 83492791)
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995)
    return ((h ^ (h >>> 15)) >>> 8) / 16777216
  }
  const lib = {
    hash2i, smoothstep: smooth, floor: Math.floor, abs: Math.abs, log: Math.log, max: Math.max,
    fract: (x) => x - Math.floor(x), select: (f, t, c) => (c ? t : f), mix: (x, y, t) => x + (y - x) * t,
    clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
  }
  const run = new Function(...Object.keys(lib), ...params, js)
  return (...args) => run(...Object.values(lib), ...args)
}

test('wall runoff: 3-cell columns whose fronts slide down slowly, seamless at the 2048 wraps, mirrored exactly from WGSL', () => {
  const wgslColumn = scalarWgsl(WALL_RAIN_WGSL, 'wallRunoffColumn', ['along', 'height', 'time', 'sharp'])
  const wgslHeight = scalarWgsl(WALL_RAIN_WGSL, 'wallHeightFromDamp', ['damp', 'inCell'])
  for (const cells of [WALL_RAIN.pitchCells, WALL_RAIN.frontCells]) assert.equal(WALL_RAIN.wrapCells % cells, 0, `${cells} cells divide the wrap`)
  for (const s of [WALL_RAIN.fastSeconds, WALL_RAIN.slowSeconds]) assert.equal(2048 % s, 0, `${s} s divide the wrap`)
  assert.equal(2 * WALL_RAIN.edgeHalf, 3, 'a column is three cells wide at its foot')

  let sum = 0, count = 0
  for (let a = 0; a < 2048; a += 1.37) for (const h of [0.2, 9.7, 31.4, 55.1]) for (const t of [0, 3.3, 11.9]) {
    const got = wallRunoffColumn(a, h, t)
    assert.ok(got >= 0 && got <= 1)
    assert.ok(Math.abs(got - wgslColumn(a, h, t, 1)) < 1e-9, 'CPU mirror = WGSL text')
    assert.ok(Math.abs(got - wallRunoffColumn(a + 2048, h, t)) < 1e-9, 'no seam where the cells wrap')
    assert.ok(Math.abs(got - wallRunoffColumn(a, h + 2048, t)) < 1e-9, 'no seam up the wall')
    assert.ok(Math.abs(got - wallRunoffColumn(a, h, t + 2048)) < 1e-6, 'no seam in time')
    sum += got; count++
  }
  assert.ok(Math.abs(sum / count - WALL_RAIN.mean) < 0.03, `far mean ${WALL_RAIN.mean} is the pattern's own (${(sum / count).toFixed(3)})`)
  assert.equal(wallRunoffColumn(17, 5, 1, 0), WALL_RAIN.mean, 'an unresolved column is its mean')

  // What stands at height h now stood higher before: the pattern moves down at 0.2 or 0.4 m/s.
  let moved = 0
  for (let a = 2; a < 400; a += 4) for (const h of [10, 40]) {
    const now = wallRunoffColumn(a, h, 5)
    const slow = wallRunoffColumn(a, h + WALL_RAIN.frontCells / WALL_RAIN.slowSeconds, 4)
    const fast = wallRunoffColumn(a, h + WALL_RAIN.frontCells / WALL_RAIN.fastSeconds, 4)
    assert.ok(Math.min(Math.abs(now - slow), Math.abs(now - fast)) < 1e-9, 'fronts slide down')
    if (Math.abs(now - wallRunoffColumn(a, h, 4)) > 1e-4) moved++
  }
  assert.ok(moved > 60, `the water moves (${moved})`)

  // Continuous along the wall, up it and in time (a front's edge is the steepest: 0.04 of 64 cells).
  for (let x = 0; x < 128; x += 0.05) assert.ok(Math.abs(wallRunoffColumn(x + 0.05, 7, 2) - wallRunoffColumn(x, 7, 2)) < 0.17)
  for (let y = 0; y < 128; y += 0.05) assert.ok(Math.abs(wallRunoffColumn(2, y + 0.05, 2) - wallRunoffColumn(2, y, 2)) < 0.03)

  // Height over the ground comes back out of the baked damp, and no damp means no splash.
  for (const h of [0, 1, 3, 6]) {
    const damp = Math.exp(-WALL_RAIN.dampDecay * h)
    assert.ok(Math.abs(wallHeightFromDamp(damp, 0) - h) < 1e-6)
    assert.equal(wallHeightFromDamp(damp, 0.4), wgslHeight(damp, 0.4))
  }
  assert.equal(wallHeightFromDamp(0, 0.5), WETNESS.wallHeightClamp)
  assert.ok(wallRainCover(1, wallHeightFromDamp(0, 0), 0, 0) < 1e-6)
  assert.ok(readFileSync(new URL('../page/brick-surface.ts', import.meta.url), 'utf8').includes(`exp(-f32(dy - 1) * ${WALL_RAIN.dampDecay})`), 'the bake still decays at the rate read back')
})

// The stone foundation at Clay and Powell measured wallFoot / wallMid = 0.99 in rain (#2648): the splash had faded to
// nothing at knee height, and the foundation is a drawn panel (street-trim.ts, material 24) that never asked for rain.
const SPLASH_RAIN = 0.7
const lumaOf = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
const wetLuma = (paint, porosity, cover) => lumaOf(wetAlbedo(paint, porosity, wetDamp(cover), 0, wetFilm(cover)))

test('splash band: brick and stone walls darken at 0.25 m against 1.5 m, through the brickmap\'s own rounding, and not at all when dry', () => {
  // What the brickmap keeps of the height: 4 bits of exp(-0.38 per cell), dulled by its noise, and nothing past 8 cells.
  const readBack = (cells, noise) => {
    const cell = Math.floor(cells)
    const damp = cell < 8 ? Math.round(Math.exp(-cell * WALL_RAIN.dampDecay) * noise * 15) / 15 : 0
    return wallHeightFromDamp(damp, cells - cell)
  }
  const ratio = (paint, porosity, rain, noise) => {
    const at = (cells) => wetLuma(paint, porosity, wallRainCover(rain, readBack(cells, noise), 0, 1))
    return at(2.5) / at(15)
  }
  for (const noise of [0.52, 0.76, 1]) {
    const brick = ratio([0.417, 0.146, 0.10], wallPorosity(8), SPLASH_RAIN, noise)
    const stone = ratio([0.44, 0.44, 0.43], wallPorosity(14), SPLASH_RAIN, noise)
    const concrete = ratio([0.44, 0.44, 0.43], wallPorosity(7), SPLASH_RAIN, noise)
    assert.ok(brick <= 0.75, `brick ${brick.toFixed(3)} at noise ${noise}`)
    assert.ok(concrete <= 0.75, `concrete ${concrete.toFixed(3)} at noise ${noise}`)
    assert.ok(stone <= 0.88, `dense stone ${stone.toFixed(3)} at noise ${noise}`)
    for (const porosity of [wallPorosity(8), wallPorosity(14), wallPorosity(7)]) {
      assert.equal(ratio([0.44, 0.44, 0.43], porosity, 0, noise), 1, 'dry walls are one colour')
    }
  }
})

test('splash band: the drawn stone foundation is wetted over the pavement in front of it, up a hill and at both ends', () => {
  const trim = uncommented(STREET_TRIM)
  const overPavement = scalarWgsl(STREET_TRIM, 'trimOverPavement', ['packed', 'u', 'y'])
  assert.equal(wgslBody(trim, 'trimOverPavement').match(/\breturn\b/g)?.length, 1, 'one exit')
  assert.doesNotMatch(trim, /@group|@binding|\boverride\b|solidNear|kindNear/)
  const from = trim.indexOf('if (mat == 24.0) {')
  const block = trim.slice(from, trim.indexOf('if (mat == 21.0)', from))
  assert.match(block, /let cover = shopRainCover\(shopRain, i\.norm\.y, false, trimOverPavement\(pane, uv\.x, y\)\);/)
  assert.match(block, /shopFilm = shopWetFilm\(/, 'and it shines')
  const porosity = Number(block.match(/let stone = shopWetPaint\(tint \* \([^)]*\), ([\d.]+), cover\);/)?.[1])
  assert.equal(porosity, SURFACE_CLASSES.concrete.porosity, 'it soaks like the paving it stands on')
  assert.match(block, /return stone \* light \*/)

  // A foundation 60 cells long whose pavement climbs one cell in ten, as the core hands it over: level, and starting
  // six cells under the lower end.
  const pavement = (x) => 100 + Math.round(4 * (x + 30) / 10) / 4
  const width = 60, base = 94, height = 32
  const joinery = (nx, nz) => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const run = new Float32Array(memory.buffer, 0, RUN_FLOATS)
    run.set([0, base, 0, width, nx, nz, 4, 0, 0, 24, height, 0])
    const along = (x, z) => x * nz - z * nx
    const land = {
      memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1, world_kind: () => 9,
      ground_at: (x, z) => Math.floor(pavement(along(x, z))) - 1, surface4_at: (x, z) => pavement(along(x, z)) * 4,
    }
    const { data } = shopJoinery(land, 0, 0, [], [], undefined, true)
    const panels = []
    for (let i = 0; i < data.length; i += 20) if (data[i + 3] === -24) panels.push(data.slice(i, i + 20))
    return panels
  }
  for (const [nx, nz] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
    const panels = joinery(nx, nz)
    assert.equal(panels.length, 1)
    const p = panels[0], half = Math.hypot(p[4], p[6])
    const alongAt = (u) => (p[0] + p[4] * (2 * u - 1)) * nz - (p[2] + p[6] * (2 * u - 1)) * nx
    assert.ok(half > 29 && half < 31)
    for (const u of [0.02, 0.25, 0.5, 0.75, 0.98]) {
      const ground = 100 + (alongAt(u) + 30) / 10
      const cover = (cells, rain) => wallRainCover(rain, overPavement(p[19], u, ground + cells - base), 0, 1)
      assert.ok(Math.abs(overPavement(p[19], u, ground + 2.5 - base) - 2.5) < 0.5, `height over the pavement at ${u} (${nx},${nz})`)
      const paint = [1.58 * 0.39, 1.48 * 0.39, 1.35 * 0.39]
      const ratio = (rain) => wetLuma(paint, porosity, cover(2.5, rain)) / wetLuma(paint, porosity, cover(15, rain))
      assert.ok(ratio(SPLASH_RAIN) <= 0.75, `foundation foot ${ratio(SPLASH_RAIN).toFixed(3)} at ${u}`)
      assert.equal(ratio(0), 1, 'a dry day keeps its paint')
      assert.equal(wetLuma(paint, porosity, cover(2.5, 0)), lumaOf(paint))
    }
  }
  // Ten bits an end, held exactly by a float.
  for (const [l, r] of [[0, 0], [6.25, 12.75], [255.75, 255.75], [-3, 900], [NaN, 7]]) {
    const packed = Math.fround(packPavement(l, r)), want = (c) => Math.min(255.75, Math.max(0, c || 0))
    assert.equal(packed, packPavement(l, r))
    assert.equal(300 - overPavement(packed, 0, 300), want(l))
    assert.equal(300 - overPavement(packed, 1, 300), want(r))
  }
})

test('wall porosity follows the surface classes, and every wall helper is single-exit with no binding, override or probe', () => {
  const kind = (stuff, ci = 0) => stuff | (ci << 8)
  assert.equal(wallPorosity(kind(8)), 0.85)
  assert.equal(wallPorosity(kind(9)), 0.45)
  assert.equal(wallPorosity(kind(9, 18)), 0.20)
  assert.equal(wallPorosity(kind(9, 17)), 0.45)
  assert.equal(wallPorosity(kind(10)), 0.55)
  assert.equal(wallPorosity(kind(14)), 0.40)
  assert.equal(wallPorosity(kind(2)), 0.40)
  assert.equal(wallPorosity(kind(7)), 0.65)
  assert.equal(wallPorosity(kind(12)), 0)
  assert.equal(wallPorosity(kind(13) | 128), 0.75)
  const code = uncommented(WALL_RAIN_WGSL)
  const names = [...code.matchAll(/fn (\w+)\(/g)].map((m) => m[1])
  assert.equal(names.length, 4)
  for (const name of names) assert.equal(wgslBody(code, name).match(/\breturn\b/g)?.length, 1, `${name} has one exit`)
  assert.doesNotMatch(code, /@group|@binding|\boverride\b|solidNear|kindNear/)
  const takes = wgslBody(code, 'wallTakesRain')
  for (const dry of [1, 3, 4, 5, 6, 11, 13, 15]) assert.ok(!takes.includes(`stuff == ${dry}u`), `material ${dry} is no wet wall`)
})

test('upright faces: wetted once, dry indoors and under roofs, and no reflection ray, probe or mirror is added', () => {
  for (const surveyedWalls of [true, false]) {
    const surface = uncommented(surfaceWgsl({ options: { surveyedWalls } }, true))
    const from = surface.indexOf('var wallWet = 0.0;')
    const block = surface.slice(from, surface.indexOf('var trailAo = 1.0;', from))
    assert.ok(from > 0 && block.length > 400)
    assert.match(block, /g\.weather\.x > 0\.01 && rainReach > 0\.001 && abs\(geomN\.y\) < 0\.5 && faced && !bwSmooth && \(cloth \|\| wallTakesRain\(stuff\)\)/)
    assert.doesNotMatch(block, /shadeTrace|solidNear|kindNear|verticalSkyColumn|rainSkyVisibility|surfaceWet\(|texture(?:Load|Sample)/, 'no ray, sky column or neighbour probe')
    for (const call of ['fn_wet_albedo', 'fn_wet_roughness', 'fn_wet_f0', 'fn_wall_rain_cover']) {
      assert.equal(block.split(`${call}(`).length - 1, 1, `${call} runs once: no double darkening`)
    }
    if (surveyedWalls) {
      assert.match(block, /let sheltered = onWall && wallIndoor\(roadMeta\);/, 'indoor plaster is dry')
      assert.match(block, /wallShade\(roadMeta\)\.x/, 'a cornice keeps the weather off')
    }
    assert.match(block, /wallWet = select\(fn_wall_rain_cover\([^;]*\) \* rainReach \* fade, 0\.0, sheltered\);/)
    assert.match(block, /select\(wallHeightFromDamp\(damp, qc\.y\), 0\.0, kerb\)/, 'a kerb is all splash band')
  }
  // Rain cover 0 leaves the wall's paint and finish untouched.
  assert.equal(wallRainCover(0, 0, 1, 1), 0)
  const dry = evalSurfaceWetness({ wetCover: 0, poolHeight: -1, poolEdge: 0, footprint: 0, porosity: 0.85, albedo: [0.4, 0.2, 0.1], roughness: 0.82, f0: 0.04, normal: [1, 0, 0], ripple: [0, 0, 0], metal: 0 })
  assert.deepEqual([...dry.albedo], [0.4, 0.2, 0.1])
  assert.equal(dry.roughness, 0.82)

  const finish = pageSource('march-shade/finish.ts')
  assert.match(finish, /rainReach = 1\.0 - g\.weather\.w;/)
  assert.match(finish, /rainReach = g\.weather\.w;/, 'what stands behind a pane is on the other side of the wall')
  assert.doesNotMatch(finish, /wallWet/, 'the mirror never hears of a wet wall')
  assert.match(finish, /g\.weather\.y > 0\.01 && hit\.n\.y > 0\.5\)/, 'the wet mirror still asks for a level face')
  const classify = wgslBody(pageSource('march-trace/refl.ts'), 'classifyPixel')
  assert.doesNotMatch(classify, /wallWet|rainReach|wallTakesRain|fn_wall_rain_cover/)
  assert.match(wgslBody(pageSource('march-trace/sky.ts'), 'canWet'), /return faceIdx == 3u && /, 'only a level face can be a wet mirror')
})

test('awning cloth is never a polished mirror, in the shade pass or in the reflection passes', () => {
  const glassJs = uncommented(glassClassWgsl(true))
    .replace(/fn (\w+)\((\w+): u32\) -> \w+ \{/g, 'function $1($2) {')
    .replace(/(\d)u\b/g, '$1')
    .replace(/\bselect\(([^,]+), ([^,]+), (.+)\); \}/g, '(($3) ? ($2) : ($1)); }')
    .replace(/ (!=|==) /g, ' $1 ')
  const { displayPane, glassStock } = new Function(`${glassJs}; return { displayPane, glassStock }`)()
  // The kinds the 62% mirror takes, out of the line itself, using the real displayPane/glassStock WGSL.
  const mirrors = (line) => {
    const fn = new Function('kind', 'displayPane', 'glassStock', `
      const stuff = kind & 15;
      return ${line.replace(/\b(?:hit\.kind|packed)\b/g, 'kind').replace(/(\d)u\b/g, '$1').replaceAll('!=', '!==')}`)
    return (kind) => fn(kind, displayPane, glassStock)
  }
  const finishLines = [...pageSource('march-shade/finish.ts').matchAll(/let polished = ([^;]+);/g)].map((m) => m[1])
  const reflLines = [...pageSource('march-trace/refl.ts').matchAll(/let polished = ([^;]+);/g)].map((m) => m[1])
  assert.equal(finishLines.length, 1)
  assert.equal(reflLines.length, 2, 'classifyPixel and cs_refl_trace')
  assert.equal(mirrors(finishLines[0])(DISPLAY_PANE), false, `display pane is not a 62% mirror: ${finishLines[0]}`)
  assert.equal(mirrors(finishLines[0])(DISPLAY_PANE | 64), false, `quarter-cell display pane is not a 62% mirror: ${finishLines[0]}`)
  for (const line of [...finishLines, ...reflLines]) {
    const polished = mirrors(line)
    assert.equal(polished(13 | 128), false, `cloth is matte: ${line}`)
    assert.equal(polished(12 | 128), true, `polished metal still mirrors: ${line}`)
    assert.equal(polished(14 | 128), true)
    assert.equal(polished(12), false)
  }
})

test('wetLightSheen frame: the road keeps its own exactly, a wall draws the streak down itself', () => {
  const code = uncommented(NIGHT_SURFACE_WGSL)
  // Up-facing: the expressions every caller wrote out before.
  assert.match(wgslBody(code, 'wetSheenBack'), /return reflect\(rd, select\(vec3f\(0\.0, 1\.0, 0\.0\), vec3f\(flat\.x, 0\.0, flat\.y\), abs\(n\.y\) < 0\.5\)\);/)
  assert.match(wgslBody(code, 'wetSheenSide'), /return select\(normalize\(vec2f\(-rd\.z, rd\.x\) \+ vec2f\(0\.00001, 0\.0\)\), vec2f\(flat\.y, -flat\.x\), abs\(n\.y\) < 0\.5\);/)
  for (const path of ['march-shade/lights.ts', 'lights.ts']) {
    const src = pageSource(path)
    assert.match(src, /let back = wetSheenBack\(rd, n\);\s*let side = wetSheenSide\(rd, n\);/, `${path} takes the frame from the face`)
    assert.doesNotMatch(src, /reflect\(rd, vec3f\(0\.0, 1\.0, 0\.0\)\)/)
  }
  assert.match(pageSource('march-shade/lit-primary.ts'), /let wetSurf = max\(max\([^;]+trailWet\), surface\.wallWet\);/, 'a wet wall reaches the lamps')

  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0)
  const unit = (a) => a.map((x) => x / Math.hypot(...a))
  const reflect = (d, n) => d.map((x, i) => x - 2 * dot(d, n) * n[i])
  const frame = (rd, n) => {
    const len = 1 / Math.sqrt(Math.max(n[0] ** 2 + n[2] ** 2, 1e-6))
    const flat = [n[0] * len, n[2] * len]
    const wall = Math.abs(n[1]) < 0.5
    return { back: reflect(rd, wall ? [flat[0], 0, flat[1]] : [0, 1, 0]), side: wall ? [flat[1], -flat[0]] : unit([-rd[2] + 0.00001, rd[0]]) }
  }
  // The shader's own lobe, with its two dots worked out here.
  const lobe = new Function('across', 'offLen2', 'ndh', 'wet', 'mix', 'exp', 'max', wgslBody(code, 'wetLightSheen')
    .replace('let off = back - L;', '').replace('let across = dot(off.xz, side);', '').replace('dot(off, off)', 'offLen2').replace(/\blet\b/g, 'const'))
  const sheen = ({ back, side }, L, wet) => {
    const off = back.map((x, i) => x - L[i])
    return lobe(off[0] * side[0] + off[2] * side[1], dot(off, off), 0.9, wet, (a, b, t) => a + (b - a) * t, Math.exp, Math.max)
  }

  // A wall looked at squarely and one at a slant: a lamp off the mirrored look by the same angle, up the wall or along it.
  for (const n of [[0, 0, 1], [1, 0, 0], unit([1, 0, 1]), unit([0.6, 0.2, -0.8])]) {
    const flat = unit([n[0], 0, n[2]]), tangent = [flat[2], 0, -flat[0]]
    const rd = unit(flat.map((x, i) => -x + 0.35 * tangent[i] + (i === 1 ? -0.1 : 0)))
    const f = frame(rd, n)
    assert.ok(Math.abs(Math.hypot(...f.side) - 1) < 1e-9 && Math.abs(f.side[0] * flat[0] + f.side[1] * flat[2]) < 1e-9, 'side runs level along the wall')
    assert.ok(dot(f.back, flat) > 0, 'the mirrored look leaves the wall')
    const at = (axis, by) => sheen(f, unit(f.back.map((x, i) => x + axis[i] * by)), 0.7)
    const down = Math.min(at([0, 1, 0], 0.25), at([0, 1, 0], -0.25)), along = Math.max(at(tangent, 0.25), at(tangent, -0.25))
    assert.ok(down > along * 8, `the streak runs down the wall (${down.toFixed(4)} vs ${along.toFixed(4)})`)
    assert.equal(sheen(f, f.back, 0), 0, 'nothing on a dry wall')
  }
  // The road's streak still runs toward the eye.
  const rd = unit([0.1, -0.3, 1]), road = frame(rd, [0, 1, 0])
  const toward = sheen(road, unit([road.back[0], road.back[1] + 0.2, road.back[2]]), 0.9)
  const across = sheen(road, unit([road.back[0] + 0.2, road.back[1], road.back[2]]), 0.9)
  assert.ok(toward > across * 8)
})

test('Naga validates march-shade (surveyedWalls=true/false, FAST_SHADE/USE_LAYERED_ASPHALT), march-refl, and car-reflections WGSL', (t) => {
  if (!NAGA_PATH) {
    t.skip('naga binary not installed')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'vw-wetness-naga-'))
  try {
    const makeShadeDeps = (useF16) => ({
      GLOBALS,
      SCREEN,
      LIGHT: lightWgsl(useF16),
      GLASS,
      PAINT: PAINT + AUTOTILE,
      AIR,
      NOISE,
      NIGHT_WALL,
      LANDMARK_LIGHT,
      LEAF_NIGHT,
      FOG,
      sunlitText,
      PANE_LIGHT,
      LIT_LETTERS,
      EDITS,
      TRIES,
      THROUGH,
      SUN_AROUND,
      SUN_SIDE,
      SUN_TILE,
      WATER_CAUSTICS_WGSL,
      WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
    })
    const makeReflDeps = () => ({
      GLOBALS,
      LIGHT: lightWgsl(false),
      GLASS,
      AIR,
      NOISE,
      LANDMARK_LIGHT,
      sunlitText,
      PANE_LIGHT,
      LIT_LETTERS,
      EDITS,
      TRIES,
    })

    for (const surveyedWalls of [true, false]) {
      const world = { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls } }
      const baseShade = shadeCode(world, makeShadeDeps(false), false, false, true)
      for (const fastShade of [false, true]) {
        for (const layeredAsphalt of [true, false]) {
          const specialized = baseShade
            .replace('override FAST_SHADE: bool = false;', `const FAST_SHADE: bool = ${fastShade};`)
            .replace('override USE_LAYERED_ASPHALT: bool = true;', `const USE_LAYERED_ASPHALT: bool = ${layeredAsphalt};`)
          validateWithNaga(dir, `march-shade-sw${Number(surveyedWalls)}-fs${Number(fastShade)}-la${Number(layeredAsphalt)}`, specialized)
        }
      }
      const reflWgsl = reflCode(world, makeReflDeps(), false)
      validateWithNaga(dir, `march-refl-sw${Number(surveyedWalls)}`, reflWgsl)
    }

    for (const [stage, wgsl] of Object.entries(CAR_REFL_SHADERS)) {
      validateWithNaga(dir, `car-refl-${stage}`, wgsl)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
