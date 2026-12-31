// CPU only. Wind-Synced Dappled Leaf Shadows on Sidewalks (#2647):
//   - verifies canopyLeafDapple and helpers are strictly single-exit WGSL (Metal compile discipline)
//   - verifies leaves-only guard ((bKind & 15u) == 13u && (bKind & 128u) == 0u), <= 2 kindNear probes,
//     sunBlock/distance/ground/daylight gates, HAS_TREADS CLASS gating, and wind/anchor-hop sync
//   - verifies canopyLeafDapple runs before sampleDynamicSunShadow (so solid trunk shadows cut across flecks)
//   - verifies 0 new bindings or overrides in sun-sky.ts / lit-primary.ts / shadeCode
//   - verifies deterministic CPU dapple pattern bounds, variance, smooth wind motion, and toroidal wrap invariance
//   - verifies naga compiles day & night (f32 and f16) shade WGSL across all CLASS values (0..5, CLASS_EXACT=true)
//
//   node --test engine/test/dappled-leaf-shadow.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import {
  CLASS_ALL, CLASS_CLEAR, CLASS_GROUND, CLASS_SKY, CLASS_SOFT, CLASS_WALL, SHADE_CLASS_GATES_WGSL,
} from '../page/march-shade/shade-class.ts'
import { evalCanopyDapplePattern, shadeSunSkyWgsl } from '../page/march-shade/sun-sky.ts'
import { litPrimaryWgsl } from '../page/march-shade/lit-primary.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

const worldStub = { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: true } }
const depsFor = (f16) => ({
  GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
  sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
  WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
})
const shade = (f16 = false) => shadeCode(worldStub, depsFor(f16), f16, false, true)
const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const fnBody = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, `expected fn ${name}`)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(start, i)
}

const raw = shade(false)
const built = plain(raw)

test('canopyLeafDapple and helpers are strictly single-exit with <= 2 kindNear probes', () => {
  for (const name of ['canopyDappleHash', 'canopyDappleNoise', 'canopyLeafDapple']) {
    const body = plain(fnBody(raw, name))
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${name} must be strictly single-exit for Metal compile discipline (got ${returns.length} returns)`)
  }
  const dapple = plain(fnBody(raw, 'canopyLeafDapple'))
  const kindCalls = dapple.match(/\bkindNear\(/g) ?? []
  assert.ok(kindCalls.length >= 1 && kindCalls.length <= 2, `expected 1..2 kindNear probes, got ${kindCalls.length}`)
})

test('canopyLeafDapple enforces leaves-only guard, sunBlock/distance gates, and wind sync', () => {
  const dapple = plain(fnBody(raw, 'canopyLeafDapple'))
  assert.match(dapple, /fn canopyLeafDapple\(p: vec3f, nFace: vec3f, level: u32, lvCells: vec3i, sunVis: f32, hitT: f32, stuff: u32\) -> f32/)
  // Leaves-only guard: strictly LEAVES (13u) and never polished awning cloth (bit 128u).
  assert.match(dapple, /\(bKind & 15u\) == 13u/, 'must check (bKind & 15u) == 13u')
  assert.match(dapple, /\(bKind & 128u\) == 0u/, 'must reject polished awning cloth (bit 128u)')
  // Blocker distance, view distance, daylight, upward ground normal, shadow, and soft-shadow cut gates.
  assert.match(dapple, /sunBlock > 12\.0 && sunBlock < 300\.0/)
  assert.match(dapple, /hitT < 800\.0/)
  assert.match(dapple, /smoothstep\(800\.0, 450\.0, hitT\)/)
  assert.match(dapple, /g\.day > 0\.05 && g\.sun\.y > 0\.08/)
  assert.match(dapple, /abs\(nFace\.y\) > 0\.5/)
  assert.match(dapple, /sunVis < 0\.85/)
  assert.match(dapple, /\(SHADE_CUT & 256u\) == 0u/)
  assert.match(dapple, /stuff == 1u \|\| stuff == 3u \|\| stuff == 4u \|\| stuff == 6u \|\| stuff == 7u/)
  // World-locked sun-plane projection + live wind sync.
  assert.match(dapple, /dot\(bp, g\.sunU\), dot\(bp, g\.sunV\)\).*g\.sunLevel\[0\]\.base/)
  assert.match(dapple, /shadeExtra\.windState/)
  assert.match(dapple, /shadeExtra\.windInfo/)
  assert.match(dapple, /smoothstep\(0\.56, 0\.86, gap\)/)
  // sunlitSoft tracks sunBlockLevel alongside sunBlock.
  const soft = plain(fnBody(raw, 'sunlitSoft'))
  assert.match(soft, /sunBlockLevel = L;/)
})

test('litPrimary calls canopyLeafDapple before dynamic trunk shadows and under HAS_TREADS', () => {
  const lit = plain(fnBody(raw, 'litPrimary'))
  const iSunVis = lit.indexOf('var sunVis = min(max(sunny, 0.0), 1.0 - surface.curbShadow.y);')
  const iDapple = lit.indexOf('canopyLeafDapple(')
  const iDyn = lit.indexOf('sampleDynamicSunShadow(')
  const iWire = lit.indexOf('sampleCatenaryWireShadow(')
  const iCloud = lit.indexOf('evalRollingCloudGroundShadow(')
  assert.ok(iSunVis > 0 && iDapple > iSunVis, 'canopyLeafDapple must run right after sunVis is resolved')
  assert.ok(iDapple < iDyn, 'canopyLeafDapple must run BEFORE sampleDynamicSunShadow so solid trunk shadows cut across flecks')
  assert.ok(iDyn < iWire && iWire < iCloud, 'dynamic, wire, and cloud shadows remain ordered after dappling')
  // Verify call-site guard includes HAS_TREADS (so CLASS=1 sky & CLASS=3 wall compile it out) and !FAST_SHADE.
  const guardSlice = lit.slice(iSunVis, iDapple)
  assert.match(guardSlice, /\bHAS_TREADS\b/, 'call site must be gated by HAS_TREADS so CLASS=1/3 skip dappling')
  assert.match(guardSlice, /!FAST_SHADE\b/, 'call site must skip FAST_SHADE')
  assert.match(guardSlice, /\(SHADE_CUT & 256u\) == 0u/)
  assert.match(guardSlice, /g\.day > 0\.05 && g\.sun\.y > 0\.08/)
  assert.match(guardSlice, /sunVis < 0\.85 && hit\.t < 800\.0/)
})

test('adds zero new bindings or overrides to shadeCode', () => {
  const sunSkySrc = shadeSunSkyWgsl(worldStub, depsFor(false), false)
  const litSrc = litPrimaryWgsl(worldStub, false, false)
  for (const [label, src] of [['sun-sky.ts', sunSkySrc], ['lit-primary.ts', litSrc]]) {
    assert.doesNotMatch(src, /@binding\s*\(/, `${label} must add 0 bindings`)
    assert.doesNotMatch(src, /@group\s*\(/, `${label} must add 0 group bindings`)
    assert.doesNotMatch(src, /\boverride\s+\w+/, `${label} must add 0 overrides`)
  }
  const overrides = [...raw.matchAll(/^override (\w+):/gm)].map((m) => m[1])
  const gateOverrides = [...SHADE_CLASS_GATES_WGSL.matchAll(/^override (\w+):/gm)].map((m) => m[1])
  const expectedCoreOverrides = [
    'MIRRORS', 'GLASS_THROUGH', 'SPLIT_REFL', 'INLINE_REFL', 'SUN_SHADOW_TRACE', 'FOGGY', 'NIGHT', 'UNDERWATER',
    'LOCAL_OCCLUDE', 'USE_GTAO', 'USE_CLUSTER_LIGHTS', 'USE_CLUSTER_GOBO', 'USE_GI', 'USE_RESTIR', 'USE_WATER_CAUSTICS',
    'USE_VOL_CLOUDS', 'USE_BRICK_SURFACE', 'USE_GROUND_TRAILS', 'USE_FOLIAGE_SHADE', 'USE_LAYERED_ASPHALT',
    'USE_UPPER_WINDOW', 'USE_STUDIO_PODIUM', 'AUTOTILE', 'TERRACE_SUN', 'CLASS', 'CLASS_EXACT', 'CLASS_CHECK_DISCARD', 'TILE_BUCKET', 'TILE_SURVEYED', 'FAST_SHADE',
  ]
  assert.deepEqual(new Set(overrides), new Set([...expectedCoreOverrides, ...gateOverrides]), 'shadeCode override set must be unchanged')
  assert.equal(overrides.length, expectedCoreOverrides.length + gateOverrides.length)
})

test('CPU dapple pattern is bounded [0, 1], organic with non-zero variance, wind-animated, and wrap-invariant', () => {
  const N = 64
  const vals0 = []
  let active = 0
  let sum = 0
  let sum2 = 0
  let minVis = 1
  let maxVis = 0
  for (let iy = 0; iy < N; iy++) {
    for (let ix = 0; ix < N; ix++) {
      const u = ix * 0.75
      const v = iy * 0.75
      const r = evalCanopyDapplePattern(u, v, 0.0, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
      assert.ok(Number.isFinite(r.gap) && r.gap >= 0 && r.gap <= 1, `gap out of [0,1]: ${r.gap}`)
      assert.ok(Number.isFinite(r.fleck) && r.fleck >= 0 && r.fleck <= 1, `fleck out of [0,1]: ${r.fleck}`)
      assert.ok(Number.isFinite(r.sunVis) && r.sunVis >= 0 && r.sunVis <= 0.580001, `sunVis out of [0, 0.58]: ${r.sunVis}`)
      vals0.push(r.sunVis)
      if (r.fleck > 0.2) active++
      sum += r.sunVis
      sum2 += r.sunVis * r.sunVis
      if (r.sunVis < minVis) minVis = r.sunVis
      if (r.sunVis > maxVis) maxVis = r.sunVis
    }
  }
  const total = N * N
  const mean = sum / total
  const std = Math.sqrt(Math.max(0, sum2 / total - mean * mean))
  const activeFrac = active / total
  assert.ok(activeFrac >= 0.16 && activeFrac <= 0.34, `expected ~20-28% dappled fleck coverage, got ${(activeFrac * 100).toFixed(1)}%`)
  assert.ok(minVis < 0.01, `expected deep canopy shade near 0, got min=${minVis}`)
  assert.ok(maxVis > 0.45 && maxVis <= 0.580001, `expected bright flecks peaking near 0.58, got max=${maxVis}`)
  assert.ok(std > 0.08, `expected non-zero dappled variance, got std=${std}`)

  // Smooth motion with windTime: 16 ms frame step moves gently; 1.2 s step shifts flecks clearly.
  let diffFrameSq = 0
  let maxFrameStep = 0
  let diffLongSq = 0
  for (let i = 0; i < total; i++) {
    const u = (i % N) * 0.75
    const v = Math.floor(i / N) * 0.75
    const rFrame = evalCanopyDapplePattern(u, v, 0.016, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
    const rLong = evalCanopyDapplePattern(u, v, 1.2, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
    const dFrame = Math.abs(rFrame.sunVis - vals0[i])
    const dLong = rLong.sunVis - vals0[i]
    diffFrameSq += dFrame * dFrame
    if (dFrame > maxFrameStep) maxFrameStep = dFrame
    diffLongSq += dLong * dLong
  }
  const rmsFrame = Math.sqrt(diffFrameSq / total)
  const rmsLong = Math.sqrt(diffLongSq / total)
  assert.ok(rmsFrame > 1e-4 && maxFrameStep < 0.15, `expected smooth 60 Hz wind motion (rms=${rmsFrame}, maxStep=${maxFrameStep})`)
  assert.ok(rmsLong > 0.03, `expected clear wind-synced motion over 1.2 s (rms=${rmsLong})`)

  // World-locked anchor-hop invariance across SUN_SIDE=512 and SUN_SIDE=1024 toroidal wraps.
  for (const [du, dv] of [[512, 0], [0, 512], [512, -512], [1024, 512]]) {
    const base = evalCanopyDapplePattern(19.3, 42.7, 3.7, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
    const wrapped = evalCanopyDapplePattern(19.3 + du, 42.7 + dv, 3.7, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
    assert.ok(Math.abs(base.sunVis - wrapped.sunVis) < 1e-4, `wrap (${du}, ${dv}) jumped: ${base.sunVis} vs ${wrapped.sunVis}`)
  }

  // Distance, blocker height, penumbra, and overcast boundary behavior.
  const lit = evalCanopyDapplePattern(5.2, 8.4, 0.0, { sunVis: 0.9, hitT: 120.0, sunBlock: 65.0 })
  assert.equal(lit.sunVis, 0.9, 'open sunlit pixels (sunVis >= 0.85) stay unchanged')
  const far = evalCanopyDapplePattern(5.2, 8.4, 0.0, { sunVis: 0.1, hitT: 800.0, sunBlock: 65.0 })
  assert.equal(far.sunVis, 0.1, 'far ground (hitT >= 800) fades completely to sunVis')
  const nearCurb = evalCanopyDapplePattern(5.2, 8.4, 0.0, { sunVis: 0.1, hitT: 120.0, sunBlock: 12.0 })
  assert.equal(nearCurb.sunVis, 0.1, 'close blockers (sunBlock <= 12) do not dapple')
  const highTower = evalCanopyDapplePattern(5.2, 8.4, 0.0, { sunVis: 0.1, hitT: 120.0, sunBlock: 300.0 })
  assert.equal(highTower.sunVis, 0.1, 'tall distant blockers (sunBlock >= 300) do not dapple')
  // Find a bright fleck sample and confirm overcast softens it without going negative.
  let brightU = 0, brightV = 0, bestFleck = 0
  for (let iy = 0; iy < 32; iy++) {
    for (let ix = 0; ix < 32; ix++) {
      const r = evalCanopyDapplePattern(ix * 0.8, iy * 0.8, 0.0, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0 })
      if (r.fleck > bestFleck) { bestFleck = r.fleck; brightU = ix * 0.8; brightV = iy * 0.8 }
    }
  }
  const clearSample = evalCanopyDapplePattern(brightU, brightV, 0.0, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0, overcast: 0.0 })
  const overcastSample = evalCanopyDapplePattern(brightU, brightV, 0.0, { sunVis: 0.0, hitT: 120.0, sunBlock: 65.0, overcast: 1.0 })
  assert.ok(overcastSample.sunVis < clearSample.sunVis * 0.5 && overcastSample.sunVis >= 0, 'heavy overcast softens bright flecks')
})

const NAGA = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p))
  ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)

test('naga compiles day & night (f32 and f16) shade WGSL with canopyLeafDapple across all CLASS 0..5 (CLASS_EXACT=true)', () => {
  assert.ok(NAGA, 'expected naga binary at $NAGA, ~/.cargo/bin/naga, or on PATH')
  const day = ['USE_GTAO', 'USE_GI', 'SPLIT_REFL', 'USE_VOL_CLOUDS', 'USE_BRICK_SURFACE', 'USE_GROUND_TRAILS', 'USE_FOLIAGE_SHADE']
  const times = { day, night: [...day, 'NIGHT', 'USE_CLUSTER_LIGHTS', 'USE_CLUSTER_GOBO', 'USE_RESTIR', 'LOCAL_OCCLUDE'] }
  const classes = [CLASS_ALL, CLASS_SKY, CLASS_GROUND, CLASS_WALL, CLASS_SOFT, CLASS_CLEAR]
  const dir = mkdtempSync(join(tmpdir(), 'dappled-leaf-shadow-'))
  try {
    for (const f16 of [false, true]) {
      const mod = shade(f16)
      for (const [time, on] of Object.entries(times)) {
        for (const cls of classes) {
          for (const exact of cls === CLASS_ALL ? [false] : [false, true]) {
            const set = { CLASS: `${cls}u`, CLASS_EXACT: `${exact}`, ...Object.fromEntries(on.map((name) => [name, 'true'])) }
            const wgsl = mod
              .replace(/override (\w+): (\w+) = ([^;]+);/g, (_, name, type, value) => `const ${name}: ${type} = ${set[name] ?? value};`)
            const name = `${f16 ? 'f16' : 'f32'}-${time}-c${cls}-ex${exact ? 1 : 0}`
            const file = join(dir, `${name}.wgsl`)
            writeFileSync(file, wgsl)
            const res = spawnSync(NAGA, [file, join(dir, 'out.spv')], { encoding: 'utf8' })
            assert.equal(res.status, 0, `naga rejected ${name}:\n${res.stderr || res.stdout}`)
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
