// Automated verification for Wave 3.2 vehicle-agnostic window cracking, threshold pane shattering,
// ceramic-frit border retention, tumbling tempered-glass shard emission, door-pane inheritance,
// and live 1st-person cockpit windshield rain-clip sync (#2186).
//
// Default CPU mode (`node engine/test/vehicle-damage-glass.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, single-exit `vehicleDamageGlassCrack` & helpers,
//      Dawn uniform-CF probe anchor, zero `discard`, zero backticks, zero WGSL reserved-word misuse,
//      zero vehicle-specific tokens, 0 `pipeline-registry-lint` violations, and direct WGSL pinning.
//   2. Verifies 6-pane -> 4-zone mapping (`Windshield`, `Backlight`, `Door_FL`, `Door_FR`, `Quarter_L`,
//      `Quarter_R` -> front, rear, left, right) across coupes/fastbacks, SUVs/vans, and sunroofs.
//   3. Verifies WGSL `vehicleDamageGlassCrack` CPU mirror invariants: strict `crack <= 0.001` no-op,
//      ceramic-frit (`m.flags.w == 7.0` / `extra0.z`), lamp lens, mirror, cabin crystal & opaque exclusions,
//      monotonicity across `(0.001..1.0]`, spoke/ring/normal-slope presence up close, and distance-AA
//      fading + half-pixel jitter stability at `fw = 0.50..0.70`.
//   4. Verifies `evaluateVehicleGlassDamage`: threshold pane shattering (`0.72` canonical & `1.0`),
//      door-detach pane inheritance (`doorL`/`doorR` -> `Door_FL`/`Door_FR` leaving `Quarter_L`/`Quarter_R`
//      intact), single-fire shatter transitions (zero duplicate bursts on subsequent frames), repair &
//      re-shatter cycles, and multi-vehicle agnosticism (Valor Duelist, synthetic fastback, SUV, size-only).
//   5. Verifies `emitGlassShatterShards` reusing `crumbs.ts` (`burst(..., shard = true)`), exact shard/dice
//      counts, single-fire SFX triggers, f64 SF city-scale world origins, and `reducedMotion` suppression.
//   6. Verifies ceramic-frit border retention (`isCeramicFritMaterial`, `filterSculptedGlassRanges`,
//      `computeSculptedHiddenMask`) skipping shattered clear panes with zero `discard` while keeping frit rims
//      intact across all LOD tiers (`hero`, `traffic`, `coarse`).
//   7. Verifies `syncCockpitWindshieldDamage` wired into real `cockpit.ts`: screen-space projected windshield
//      rain-clip mask across vehicles & SF city-scale coordinates, rear-look suppression, immediate shatter
//      rain/wiper suppression (`setWindshieldShattered(true)`), clean restore on repair, and clean reset on exit.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-damage-glass.mjs --gpu`):
//   Compiles `SCULPTED_CAR_COLOR_WGSL` & `SCULPTED_CAR_SHADOW_WGSL` on Dawn, executes real WebGPU fragment
//   readback directly invoking the UNMODIFIED `vehicleDamageGlassCrack` across 17 test cases (intact,
//   sub-epsilon, monotonic crack progression, far-distance AA, all 6 pane zones, ceramic frit, projector lens,
//   mirror, cabin crystal, and half-pixel jitter stability), AND executes a real composed `vs_sculpted` +
//   `fs_sculpted_glass` render pass comparing intact vs cracked windshield RGBA16F output!
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { cockpit } from '../page/cockpit.ts'
import {
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import { VALOR_DUELIST_MANIFEST } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import {
  deriveSculptedWindshieldCornersMeters,
  emitGlassShatterShards,
  evaluateVehicleGlassDamage,
  filterSculptedGlassRanges,
  isCeramicFritMaterial,
  paneLocalCenterCells,
  paneWorldCenterCells,
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  syncCockpitWindshieldDamage,
  VEHICLE_GLASS_CRACK_EPS,
  VEHICLE_GLASS_FRIT_OPTICAL_ROLE,
  VEHICLE_GLASS_SHARD_SPEC,
  VEHICLE_GLASS_SHATTER_THRESHOLD,
} from '../page/vehicle-damage-glass.ts'
import { SCULPTED_PANEL_INDEX } from '../page/vehicle-damage-map.ts'
import {
  VEHICLE_DAMAGE_VERTEX_WGSL,
  VEHICLE_DAMAGE_WGSL,
  VEHICLE_GLASS_CRACK_SPEC,
} from '../page/vehicle-damage-wgsl.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const fract = (x) => x - Math.floor(x)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

function extractFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function "${fnName}"`)
  const open = wgsl.indexOf('{', idx)
  assert.ok(open > idx, `missing opening brace for "${fnName}"`)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed function body for "${fnName}"`)
}

// ── CPU mathematical mirror of vehicleDamageGlassCrack ──────────────────────

function deformHash(p) {
  return fract(Math.sin(p[0] * 127.1 + p[1] * 311.7 + p[2] * 74.7) * 43758.5453)
}

function deformNoise(p) {
  const c = [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])]
  const f = [p[0] - c[0], p[1] - c[1], p[2] - c[2]]
  const e = f.map((v) => v * v * (3 - 2 * v))
  const h = (dx, dy, dz) => deformHash([c[0] + dx, c[1] + dy, c[2] + dz])
  return mix(
    mix(mix(h(0, 0, 0), h(1, 0, 0), e[0]), mix(h(0, 1, 0), h(1, 1, 0), e[0]), e[1]),
    mix(mix(h(0, 0, 1), h(1, 0, 1), e[0]), mix(h(0, 1, 1), h(1, 1, 1), e[0]), e[1]),
    e[2],
  )
}

function panelUV(p, n) {
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2])
  if (ax > Math.max(ay, az)) return [p[1], p[2]]
  if (ay > az) return [p[0], p[2]]
  return [p[0], p[1]]
}

function glassZoneFromVert(ids, rest, localN) {
  if (ids[0] === 1 || ids[3] === 5 || ids[3] === 7) return 2
  if (ids[0] === 2 || ids[3] === 6 || ids[3] === 8) return 3
  const ax = Math.abs(localN[0]), az = Math.abs(localN[2])
  if (az > 0.58 && az > ax * 1.25) {
    const sideVal = Math.abs(rest[2]) < 0.5 ? localN[2] : rest[2]
    return sideVal < 0 ? 2 : 3
  }
  if (localN[0] > 0.12) return 0
  if (localN[0] < -0.12) return 1
  return rest[0] >= -4.0 ? 0 : 1
}

function glassHash2(cx, cy, zoneF) {
  return [
    deformHash([cx + 1.7, cy + 3.1, zoneF + 0.5]),
    deformHash([cx + 7.3, cy + 2.9, zoneF + 4.1]),
    deformHash([cx + 5.9, cy + 8.7, zoneF + 2.3]),
  ]
}

function evalGlassCrackModel({
  ids = [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED],
  rest = [28, 42, 4],
  localN = [0.5, 0.866, 0.0],
  opticsY = 0.92,
  flagsY = 0.0,
  flagsW = 1.0,
  metal = 0.0,
  extra0Z = 0.0,
  glassCrack = [0, 0, 0, 0],
  fw = 0.04,
}) {
  const isWindowGlass =
    opticsY > 0.001 && flagsY < 0.5 && flagsW < 1.5 && metal < 0.9 && ids[3] !== 12 && ids[3] !== 13
  const fritClear = 1 - clamp(extra0Z, 0, 1)
  if (!(isWindowGlass && fritClear > 0.001)) {
    return { normalSlope: [0, 0], alphaBoost: 0, frost: 0, zone: -1 }
  }
  const nLen = Math.hypot(localN[0], localN[1], localN[2])
  const nUnit = nLen > 1e-4 ? [localN[0] / nLen, localN[1] / nLen, localN[2] / nLen] : [0, 1, 0]
  const zone = glassZoneFromVert(ids, rest, nUnit)
  const crack = clamp(glassCrack[zone] ?? 0, 0, 1)
  if (!(crack > 0.001)) {
    return { normalSlope: [0, 0], alphaBoost: 0, frost: 0, zone }
  }
  const zoneF = zone
  const p2 = panelUV(rest, nUnit)
  const cellSize = 22.0
  const qx = p2[0] / cellSize + (zoneF * 1.37 + 0.41)
  const qy = p2[1] / cellSize + (zoneF * 0.89 + 0.27)
  const bx = Math.floor(qx), by = Math.floor(qy)
  let bestD2 = 1e9, secondD2 = 1e9, bestDx = 0, bestDy = 0, hubSeed = 0.5
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = bx + ox, cy = by + oy
      const h = glassHash2(cx, cy, zoneF)
      const hx = cx + 0.5 + (h[0] - 0.5) * 0.56
      const hy = cy + 0.5 + (h[1] - 0.5) * 0.56
      const dx = qx - hx, dy = qy - hy
      const d2 = dx * dx + dy * dy
      if (d2 < bestD2) {
        secondD2 = bestD2
        bestD2 = d2
        bestDx = dx
        bestDy = dy
        hubSeed = h[2]
      } else if (d2 < secondD2) {
        secondD2 = d2
      }
    }
  }
  const bvx = bestDx * cellSize, bvy = bestDy * cellSize
  const radial = Math.sqrt(Math.max(bestD2, 0)) * cellSize
  const secondDist = Math.sqrt(Math.max(secondD2, bestD2)) * cellSize
  const edgeDist = Math.max(secondDist - radial, 0)
  const angle = Math.atan2(bvy, bvx + 1e-5)

  const fSafe = Math.max(fw, 0)
  const aaWidth = Math.max(0.07, fSafe * 1.15)
  const normalAA = 1 - smoothstep(0.14, 0.44, fSafe)
  const veinAA = 1 - smoothstep(0.16, 0.52, fSafe)

  const sev = clamp(crack * (1.28 - 0.28 * crack), 0, 1)
  const jag = (deformNoise([rest[0] * 0.28 + 2.3, rest[1] * 0.28 + 5.1, rest[2] * 0.28 + 1.7]) - 0.5) * 0.42

  const spokeFreq = 9 + Math.floor(hubSeed * 5)
  const spokePhase = angle * spokeFreq + jag + Math.sin(radial * 0.38 + hubSeed * 6.2831853) * 0.18
  const spokeSin = Math.sin(spokePhase)
  const spokeDist = Math.abs(spokeSin) * Math.max(radial, 1.2) / spokeFreq
  const primarySpoke = 1 - smoothstep(0.06, 0.19 + aaWidth, spokeDist)

  const secFreq = spokeFreq * 2
  const secPhase = angle * secFreq - jag * 1.35 + Math.cos(radial * 0.52 + hubSeed * 3.1415926) * 0.24
  const secDist = Math.abs(Math.sin(secPhase)) * Math.max(radial, 1.5) / secFreq
  const secSpoke = (1 - smoothstep(0.04, 0.13 + aaWidth, secDist)) * smoothstep(0.24, 0.68, sev)
  const spokes = Math.max(primarySpoke, secSpoke * 0.74)

  const sector = Math.floor((angle + 3.14159265) * (spokeFreq / 3.14159265))
  const ringShift = deformHash([sector, Math.floor(hubSeed * 19), zoneF + 1]) * 3.14159265
  const ringFreq = 0.72
  const ringWave = Math.sin(radial * ringFreq + ringShift + jag * 1.25)
  const ringDist = Math.abs(ringWave) / ringFreq
  const primaryRing = 1 - smoothstep(0.05, 0.16 + aaWidth, ringDist)
  const secRingWave = Math.sin(radial * (ringFreq * 2.0) + ringShift * 1.7 - jag * 0.9)
  const secRingDist = Math.abs(secRingWave) / (ringFreq * 2.0)
  const secRing = (1 - smoothstep(0.04, 0.12 + aaWidth, secRingDist)) * smoothstep(0.32, 0.78, sev)
  const rings = Math.max(primaryRing, secRing * 0.72) * smoothstep(1.1, 2.8, radial)

  const core = (1 - smoothstep(0.45, 2.2 + sev * 1.8, radial)) * smoothstep(0.06, 0.52, sev)
  const reach = mix(11.5, 28.0, smoothstep(0.04, 0.88, sev))
  const radialEnv = 1 - smoothstep(reach * 0.52, reach, radial)
  const spider = clamp(Math.max(Math.max(spokes, rings * 0.86), core), 0, 1) * radialEnv
  const webSeam = (1 - smoothstep(0.07, 0.26 + aaWidth, edgeDist)) * smoothstep(0.32, 0.82, sev)
  const vein = clamp(Math.max(spider, webSeam * 0.78), 0, 1)

  const invRad = 1 / Math.sqrt(Math.max(bvx * bvx + bvy * bvy, 1e-6))
  const rdx = bvx * invRad, rdy = bvy * invRad
  const tdx = -rdy, tdy = rdx
  const spokeSign = spokeSin >= 0 ? 1 : -1
  const ringSign = ringWave >= 0 ? 1 : -1
  const fsx = tdx * (spokeSign * spokes * 0.52) + rdx * (ringSign * rings * 0.34)
  const fsy = tdy * (spokeSign * spokes * 0.52) + rdy * (ringSign * rings * 0.34)
  const slopeScale = sev * radialEnv * normalAA * fritClear
  const normalSlope = [clamp(fsx * slopeScale, -0.55, 0.55), clamp(fsy * slopeScale, -0.55, 0.55)]

  const meanVein = sev * radialEnv * 0.24
  const veinFiltered = mix(meanVein, vein * sev, veinAA)
  const coreFiltered = mix(sev * radialEnv * 0.08, core * sev, veinAA)
  const frost = clamp((veinFiltered * 0.88 + coreFiltered * 0.52 + sev * sev * 0.14 * radialEnv) * fritClear, 0, 1)
  const alphaBoost = clamp((veinFiltered * 0.58 + coreFiltered * 0.40 + sev * 0.10 * radialEnv) * fritClear, 0, 0.85)
  return { normalSlope, alphaBoost, frost, zone }
}

// ── 1. WGSL composition, single-exit, Dawn anchor, hygiene & lint ────────────
{
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_DAMAGE_WGSL), 'COLOR WGSL embeds VEHICLE_DAMAGE_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehicleDamageGlassCrack'), false, 'SHADOW must never pull in glass crack hook')
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('`'), false, 'WGSL must contain zero backticks')
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('discard'), false, 'damage WGSL must contain zero discard statements')

  const fragTail = VEHICLE_DAMAGE_WGSL.slice(VEHICLE_DAMAGE_VERTEX_WGSL.length)
  assert.ok(fragTail.includes('var outMod = VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);'), 'Dawn uniform-CF probe anchor present in vehicleDamageGlassCrack')

  for (const fn of ['vehicleGlassZoneFromVert', 'vehicleGlassHash2', 'vehicleDamageGlassCrack']) {
    const body = extractFnBody(VEHICLE_DAMAGE_WGSL, fn)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must remain single-exit (found ${returns.length} returns)`)
  }

  const glassBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamageGlassCrack')
  assert.ok(glassBody.includes(`if (crack > ${VEHICLE_GLASS_CRACK_SPEC.crackNoopEps})`), 'strict crack <= 0.001 no-op pinned')
  assert.ok(glassBody.includes(`m.flags.w < ${VEHICLE_GLASS_CRACK_SPEC.maxWindowOpticalRole}`), 'ceramic-frit (7.0), mirror (6.0) & lamp lens (2..5) exclusion pinned')
  assert.ok(glassBody.includes(`let normalAA = 1.0 - smoothstep(${VEHICLE_GLASS_CRACK_SPEC.normalAaStartFw}, ${VEHICLE_GLASS_CRACK_SPEC.normalAaEndFw}, fSafe);`), 'normal AA fade pinned')
  assert.ok(glassBody.includes(`let veinAA = 1.0 - smoothstep(${VEHICLE_GLASS_CRACK_SPEC.veinAaStartFw}, ${VEHICLE_GLASS_CRACK_SPEC.veinAaEndFw}, fSafe);`), 'vein AA fade pinned')
  assert.ok(glassBody.includes(`let cellSize = ${VEHICLE_GLASS_CRACK_SPEC.voronoiCellSizeFine}.0;`), 'Voronoi hub cell scale pinned')

  // Verify settled Early-Z entry points remain zero-discard.
  const composed = composeSculptedCarShaders()
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.equal(extractFnBody(composed.color, fn).includes('discard'), false, `${fn} must remain zero-discard`)
  }

  // Zero WGSL reserved keywords declared.
  const reserved = ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'meta']
  for (const word of reserved) {
    const declRe = new RegExp(`\\b(?:let|var)\\s+${word}\\b|\\b${word}\\s*:`)
    assert.equal(declRe.test(VEHICLE_DAMAGE_WGSL), false, `WGSL must not declare reserved identifier "${word}"`)
  }

  // Vehicle-agnostic hygiene & pipeline-registry-lint.
  const forbiddenVehicleTokens = ['valor', 'duelist', 'marconi', 'hoshi', 'toro', 'caliber', 'viper', 'camaro', 'mustang']
  for (const rel of ['engine/page/vehicle-damage-glass.ts', 'engine/page/vehicle-damage-wgsl.ts']) {
    const src = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    const lower = src.toLowerCase()
    for (const tok of forbiddenVehicleTokens) {
      assert.equal(lower.includes(tok), false, `${rel} must remain strictly vehicle-agnostic (found "${tok}")`)
    }
    const lintErrors = lintSource(rel, src)
    assert.equal(lintErrors.length, 0, `${rel} has 0 pipeline-registry-lint violations`)
  }
  ok('WGSL composition, single-exit, Dawn probe anchor, vehicle-agnostic & pipeline-registry lint')
}

// ── 2. 6-pane -> 4-zone mapping across vehicle archetypes ────────────────────
{
  assert.equal(SCULPTED_GLASS_PANES.length, 6)
  const expected = new Map([
    ['Windshield', { paneId: SCULPTED_PANE_ID.WINDSHIELD, zone: SCULPTED_GLASS_ZONE.FRONT, ownerPanel: null }],
    ['Backlight', { paneId: SCULPTED_PANE_ID.BACKLIGHT, zone: SCULPTED_GLASS_ZONE.REAR, ownerPanel: null }],
    ['Door_FL', { paneId: SCULPTED_PANE_ID.DOOR_FL, zone: SCULPTED_GLASS_ZONE.LEFT, ownerPanel: SCULPTED_PANEL_INDEX.DOOR_L }],
    ['Door_FR', { paneId: SCULPTED_PANE_ID.DOOR_FR, zone: SCULPTED_GLASS_ZONE.RIGHT, ownerPanel: SCULPTED_PANEL_INDEX.DOOR_R }],
    ['Quarter_L', { paneId: SCULPTED_PANE_ID.QUARTER_L, zone: SCULPTED_GLASS_ZONE.LEFT, ownerPanel: null }],
    ['Quarter_R', { paneId: SCULPTED_PANE_ID.QUARTER_R, zone: SCULPTED_GLASS_ZONE.RIGHT, ownerPanel: null }],
  ])
  for (const p of SCULPTED_GLASS_PANES) {
    const exp = expected.get(p.name)
    assert.ok(exp, `unexpected pane ${p.name}`)
    assert.equal(p.paneId, exp.paneId)
    assert.equal(p.zone, exp.zone)
    assert.equal(p.ownerPanel, exp.ownerPanel)
  }

  // Verify WGSL vertex classifier across coupe/fastback, boxy van/SUV, and flat sunroof.
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [32, 44, 0], [0.50, 0.86, 0.05]), 0, 'coupe windshield -> front')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [40, 56, 8], [0.96, 0.25, 0.12]), 0, 'van upright windshield -> front')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-35, 42, 0], [-0.38, 0.92, 0.06]), 1, 'fastback raked backlight -> rear')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-50, 52, -4], [-0.98, 0.18, -0.05]), 1, 'SUV upright backlight -> rear')
  assert.equal(glassZoneFromVert([SCULPTED_BONE.DOOR_FL, 0, 0, SCULPTED_PART_ID.DOOR_FL], [4, 40, -32], [0.05, 0.25, -0.96]), 2, 'Door_FL -> left')
  assert.equal(glassZoneFromVert([SCULPTED_BONE.DOOR_FR, 0, 0, SCULPTED_PART_ID.DOOR_FR], [4, 40, 32], [0.05, 0.25, 0.96]), 3, 'Door_FR -> right')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-24, 42, -31], [-0.10, 0.28, -0.95]), 2, 'Quarter_L -> left')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-24, 42, 31], [-0.10, 0.28, 0.95]), 3, 'Quarter_R -> right')
  assert.equal(glassZoneFromVert([0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [2, 54, 0], [0.0, 1.0, 0.0]), 0, 'flat sunroof -> front')
  ok('6-pane -> 4-zone mapping across coupe/fastback, SUV/van & sunroof')
}

// ── 3. WGSL vehicleDamageGlassCrack no-op, exclusions, monotonicity & AA ─────
{
  // Strict crack <= 0.001 no-op.
  for (const c of [0, 0.0005, 0.001, -0.2]) {
    const r = evalGlassCrackModel({ glassCrack: [c, c, c, c], fw: 0.03 })
    assert.deepEqual(r.normalSlope, [0, 0], `crack=${c} normalSlope == 0`)
    assert.equal(r.alphaBoost, 0, `crack=${c} alphaBoost == 0`)
    assert.equal(r.frost, 0, `crack=${c} frost == 0`)
  }

  // Ceramic frit (flags.w == 7.0 & extra0.z == 1.0), mirror (6.0 & metal >= 0.9), lamp lenses (2..5 & partId 12/13), cabin & opaque.
  const excluded = [
    { label: 'ceramic frit role 7', flagsW: 7.0 },
    { label: 'ceramic frit extra0.z', extra0Z: 1.0 },
    { label: 'electrochromic mirror role 6', flagsW: 6.0 },
    { label: 'metallic mirror', metal: 0.95 },
    { label: 'projector lens role 2', flagsW: 2.0 },
    { label: 'tail lens role 3', flagsW: 3.0 },
    { label: 'front lamp partId 12', ids: [0, 0, 0, SCULPTED_PART_ID.LAMPS_FRONT] },
    { label: 'rear lamp partId 13', ids: [0, 0, 0, SCULPTED_PART_ID.LAMPS_REAR] },
    { label: 'interior cabin crystal', flagsY: 1.0 },
    { label: 'opaque body paint', opticsY: 0.0 },
  ]
  for (const ex of excluded) {
    const r = evalGlassCrackModel({ ...ex, glassCrack: [1, 1, 1, 1], fw: 0.03 })
    assert.deepEqual(r.normalSlope, [0, 0], `${ex.label} normalSlope == 0`)
    assert.equal(r.alphaBoost, 0, `${ex.label} alphaBoost == 0`)
    assert.equal(r.frost, 0, `${ex.label} frost == 0`)
  }

  // Monotonic progression over a spatial 12x12 patch on the windshield.
  const patchStats = (crack, fw, shift = 0) => {
    let frostSum = 0, alphaSum = 0, slopeSum = 0, maxSlope = 0, maxFrost = 0
    const samples = []
    for (let j = 0; j < 12; j++) {
      for (let i = 0; i < 12; i++) {
        const rest = [24 + i * 1.4 + shift, 40 + j * 1.1 + shift, -12 + i * 2.1 + shift]
        const r = evalGlassCrackModel({ rest, glassCrack: [crack, 0, 0, 0], fw })
        const sl = Math.hypot(r.normalSlope[0], r.normalSlope[1])
        frostSum += r.frost
        alphaSum += r.alphaBoost
        slopeSum += sl
        if (sl > maxSlope) maxSlope = sl
        if (r.frost > maxFrost) maxFrost = r.frost
        samples.push(r)
      }
    }
    const n = 144
    return { meanFrost: frostSum / n, meanAlpha: alphaSum / n, meanSlope: slopeSum / n, maxSlope, maxFrost, samples }
  }

  const levels = [0.15, 0.40, 0.68, 0.85, 1.0].map((c) => patchStats(c, 0.04))
  for (let k = 1; k < levels.length; k++) {
    assert.ok(levels[k].meanFrost > levels[k - 1].meanFrost, `meanFrost increases monotonically step ${k}`)
    assert.ok(levels[k].meanAlpha > levels[k - 1].meanAlpha, `meanAlpha increases monotonically step ${k}`)
    assert.ok(levels[k].meanSlope > levels[k - 1].meanSlope, `meanSlope increases monotonically step ${k}`)
  }
  assert.ok(levels[2].maxSlope > 0.12 && levels[2].maxFrost > 0.35, 'close-up spiderweb produces crisp veins & refractive normal tilt')

  // Distance-AA fade & half-pixel jitter stability.
  const far = patchStats(0.68, 0.68)
  assert.equal(far.maxSlope, 0, 'far distance (fw=0.68) fades refractive normalSlope to exact 0')
  assert.ok(far.meanFrost > 0.05 && far.meanAlpha > 0.03, 'far distance preserves smooth spatial-mean frost haze')

  const jitA = patchStats(0.65, 0.50, 0)
  const jitB = patchStats(0.65, 0.50, 0.25)
  const meanFrostDiff = jitA.samples.reduce((s, a, idx) => s + Math.abs(a.frost - jitB.samples[idx].frost), 0) / jitA.samples.length
  assert.ok(meanFrostDiff < 0.02, `half-pixel jitter stability at fw=0.50 (diff=${meanFrostDiff.toFixed(4)})`)
  ok('vehicleDamageGlassCrack no-op, exclusions, monotonicity, refractive veins & distance-AA')
}

// ── 4. evaluateVehicleGlassDamage: threshold shatter, door inheritance, 1-shot ─
{
  assert.equal(VEHICLE_GLASS_SHATTER_THRESHOLD, SCULPTED_GLASS_SHATTER_THRESHOLD)
  assert.equal(VEHICLE_GLASS_SHATTER_THRESHOLD, 0.72)

  // Intact state.
  const intact = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, 0)
  assert.equal(intact.shatteredPaneMask, 0)
  assert.equal(intact.newlyShatteredMask, 0)
  assert.equal(intact.newlyShattered.length, 0)
  assert.equal(intact.shouldPlayShatterSfx, false)
  assert.equal(intact.windshieldShattered, false)
  assert.ok(intact.panes.every((p) => p.status === 'intact' && !p.hidden && !p.cracked && !p.shattered))

  // Cracked below threshold.
  const cracked = evaluateVehicleGlassDamage({ glassCrack: [0.52, 0.30, 0.0, 0.68] }, 0, intact.shatteredPaneMask)
  assert.equal(cracked.shatteredPaneMask, 0)
  assert.equal(cracked.newlyShattered.length, 0)
  assert.equal(cracked.panes[0].status, 'cracked') // Windshield
  assert.equal(cracked.panes[1].status, 'cracked') // Backlight
  assert.equal(cracked.panes[2].status, 'intact')  // Door_FL
  assert.equal(cracked.panes[3].status, 'cracked') // Door_FR
  assert.equal(cracked.panes[4].status, 'intact')  // Quarter_L
  assert.equal(cracked.panes[5].status, 'cracked') // Quarter_R
  assert.equal(cracked.windshieldShattered, false)

  // Threshold shatter at 1.0 (and >= 0.72) fires ONCE on transition frame, ZERO on subsequent frame.
  const f1 = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.0, 0.68] }, 0, cracked.shatteredPaneMask)
  assert.equal(f1.windshieldShattered, true)
  assert.equal(f1.newlyShattered.length, 1)
  assert.equal(f1.newlyShattered[0].pane.name, 'Windshield')
  assert.equal(f1.newlyShatteredMask, 1 << SCULPTED_PANE_ID.WINDSHIELD)
  assert.equal(f1.shatteredPaneMask, 1 << SCULPTED_PANE_ID.WINDSHIELD)
  assert.equal(f1.shouldPlayShatterSfx, true)
  assert.equal((f1.hiddenMask.hiddenPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0, true)

  const f2 = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.0, 0.68] }, 0, f1.shatteredPaneMask)
  assert.equal(f2.windshieldShattered, true)
  assert.equal(f2.newlyShattered.length, 0, 'zero duplicate shatter bursts on subsequent frames')
  assert.equal(f2.newlyShatteredMask, 0)
  assert.equal(f2.shouldPlayShatterSfx, false)
  assert.equal(f2.shatteredPaneMask, f1.shatteredPaneMask)

  // Door-detach inheritance: detaching doorL hides Door_FL cleanly without shattering Quarter_L or firing shards.
  const doorLBit = 1 << SCULPTED_PANEL_INDEX.DOOR_L
  const doorRBit = 1 << SCULPTED_PANEL_INDEX.DOOR_R
  const fDoorL = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.45, 0.68] }, doorLBit, f2.shatteredPaneMask)
  assert.equal(fDoorL.panes[2].status, 'detached', 'Door_FL inherits doorL detachment')
  assert.equal(fDoorL.panes[2].detachedWithDoor, true)
  assert.equal(fDoorL.panes[2].hidden, true)
  assert.equal(fDoorL.panes[2].shattered, false)
  assert.equal(fDoorL.panes[2].newlyShattered, false)
  assert.equal(fDoorL.panes[4].status, 'cracked', 'Quarter_L stays mounted on body when doorL detaches')
  assert.equal(fDoorL.panes[4].hidden, false)
  assert.equal(fDoorL.detachedPaneMask, 1 << SCULPTED_PANE_ID.DOOR_FL)
  assert.equal(fDoorL.newlyShattered.length, 0, 'door detachment alone spawns zero shatter bursts')
  assert.equal((fDoorL.hiddenMask.hiddenPaneMask & (1 << SCULPTED_PANE_ID.DOOR_FL)) !== 0, true)
  assert.equal((fDoorL.hiddenMask.hiddenPaneMask & (1 << SCULPTED_PANE_ID.QUARTER_L)) !== 0, false)

  // Now shatter left zone (glassCrack[2] = 0.72): ONLY Quarter_L shatters on body (Door_FL already left with doorL!).
  const fLeftShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 0.68] }, doorLBit, fDoorL.shatteredPaneMask)
  assert.equal(fLeftShatter.newlyShattered.length, 1)
  assert.equal(fLeftShatter.newlyShattered[0].pane.name, 'Quarter_L')
  assert.equal(fLeftShatter.panes[2].status, 'detached')
  assert.equal(fLeftShatter.panes[4].status, 'shattered')

  // Right door intact + shatter right zone (glassCrack[3] = 1.0): BOTH Door_FR & Quarter_R shatter together!
  const fRightShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 1.0] }, doorLBit, fLeftShatter.shatteredPaneMask)
  assert.deepEqual(
    fRightShatter.newlyShattered.map((p) => p.pane.name),
    ['Door_FR', 'Quarter_R'],
    'intact doorR shatters both Door_FR and Quarter_R on right zone hit',
  )
  // Detaching doorR after Door_FR already shattered does NOT re-trigger shatter or falsely mark repaired.
  const fDoorR = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 1.0] }, doorLBit | doorRBit, fRightShatter.shatteredPaneMask)
  assert.equal(fDoorR.newlyShattered.length, 0)
  assert.equal(fDoorR.repairedPaneMask, 0)
  assert.equal(fDoorR.panes[3].status, 'detached')

  // Full repair resets all panes cleanly and reports repairedPaneMask; re-shattering fires once again.
  const repaired = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, fDoorR.shatteredPaneMask)
  assert.equal(repaired.shatteredPaneMask, 0)
  assert.equal(repaired.windshieldShattered, false)
  assert.equal((repaired.repairedPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0, true)
  const reShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, repaired.shatteredPaneMask)
  assert.equal(reShatter.newlyShattered.length, 1)
  assert.equal(reShatter.newlyShattered[0].pane.name, 'Windshield')

  // Custom shatterThreshold = 1.0 option respected identically across panes & hiddenMask.
  const customHeld = evaluateVehicleGlassDamage({ glassCrack: [0.85, 0, 0, 0] }, 0, 0, { shatterThreshold: 1.0 })
  assert.equal(customHeld.windshieldShattered, false)
  assert.equal(customHeld.hiddenMask.shatteredGlass, 0)
  const customBreak = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, customHeld.shatteredPaneMask, { shatterThreshold: 1.0 })
  assert.equal(customBreak.windshieldShattered, true)
  assert.equal(customBreak.newlyShattered.length, 1)
  ok('evaluateVehicleGlassDamage threshold shatter, door inheritance, single-fire & repair')
}

// ── 5. emitGlassShatterShards (crumbs.ts reuse, counts, SFX, SF coords) ──────
{
  const bursts = []
  const sfxCalls = []
  const mockCrumbs = {
    burst(at, radius, count, colour, edge, lasts, fast, shard) {
      bursts.push({ at: [...at], radius, count, colour: [...colour], edge, lasts, fast, shard })
    },
  }
  const mockAudio = {
    glassShatter(at, intensity) {
      sfxCalls.push({ at: [...at], intensity })
    },
  }

  // Test at San Francisco world-cell coordinates (~516,000, 120, 664,000) with 90-degree yaw rotation.
  const sfPose = {
    at: [516000, 120, 664000],
    rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2], // +90 deg yaw about Y: +x -> -z
    manifest: VALOR_DUELIST_MANIFEST,
  }
  const fShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0)
  const emitted = emitGlassShatterShards(mockCrumbs, fShatter.newlyShattered, sfPose, mockAudio)
  const wsSpec = VEHICLE_GLASS_SHARD_SPEC.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]
  assert.equal(emitted.panesShattered, 1)
  assert.equal(emitted.shardsEmitted, wsSpec.shards + wsSpec.dice)
  assert.equal(emitted.sfxTriggered, 1)
  assert.equal(bursts.length, 2, 'emits primary glossy shards + secondary crystalline dice')
  assert.ok(bursts.every((b) => b.shard === true), 'all glass bursts use crumbs.ts spinning glossy shard mode')
  assert.equal(bursts[0].count, wsSpec.shards)
  assert.equal(bursts[1].count, wsSpec.dice)
  assert.equal(sfxCalls.length, 1)
  // Rotated +x windshield offset moves along -z in world cells at full f64 precision.
  const localWs = paneLocalCenterCells(SCULPTED_PANE_ID.WINDSHIELD, null, VALOR_DUELIST_MANIFEST)
  const worldWs = paneWorldCenterCells(SCULPTED_PANE_ID.WINDSHIELD, sfPose)
  assert.ok(Math.abs(worldWs[0] - sfPose.at[0]) < 1e-6)
  assert.ok(Math.abs(worldWs[2] - (sfPose.at[2] - localWs[0])) < 1e-5, 'world shard origin preserves exact f64 rotated offset')

  // Subsequent frame: empty newlyShattered emits 0 shards & 0 SFX!
  const fNext = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, fShatter.shatteredPaneMask)
  const emittedNext = emitGlassShatterShards(mockCrumbs, fNext.newlyShattered, sfPose, mockAudio)
  assert.equal(emittedNext.panesShattered, 0)
  assert.equal(emittedNext.shardsEmitted, 0)
  assert.equal(emittedNext.sfxTriggered, 0)
  assert.equal(bursts.length, 2, 'zero duplicate bursts on subsequent frames')
  assert.equal(sfxCalls.length, 1, 'zero duplicate shatter SFX on subsequent frames')

  // Reduced-motion suppresses particles cleanly while still delivering audio feedback.
  const reduced = emitGlassShatterShards(mockCrumbs, fShatter.newlyShattered, { ...sfPose, reducedMotion: true }, mockAudio)
  assert.equal(reduced.shardsEmitted, 0)
  assert.equal(reduced.sfxTriggered, 1)
  assert.equal(bursts.length, 2)
  ok('emitGlassShatterShards crumbs.ts reuse, shard counts, single-fire SFX & f64 SF origins')
}

// ── 6. Ceramic-frit rim retention & zero-discard hidden-range skipping ───────
{
  assert.equal(isCeramicFritMaterial(VEHICLE_GLASS_FRIT_OPTICAL_ROLE), true)
  assert.equal(isCeramicFritMaterial(7.0), true)
  assert.equal(isCeramicFritMaterial(1.0, 0.0), false)
  assert.equal(isCeramicFritMaterial(1.0, 0.8), true)

  // Simulated glass batch containing clear pane ranges AND ceramic-frit rim ranges.
  const ranges = [
    { partId: SCULPTED_PART_ID.BODY, paneId: SCULPTED_PANE_ID.NONE, first: 0, count: 120, frit: true },          // fixed body frit rim
    { partId: SCULPTED_PART_ID.GLASS_FIXED, paneId: SCULPTED_PANE_ID.WINDSHIELD, first: 120, count: 300, frit: false }, // clear windshield
    { partId: SCULPTED_PART_ID.GLASS_FIXED, paneId: SCULPTED_PANE_ID.WINDSHIELD, first: 420, count: 60, frit: true },   // tagged frit m.flags.w == 7.0
    { partId: SCULPTED_PART_ID.GLASS_FIXED, paneId: SCULPTED_PANE_ID.BACKLIGHT, first: 480, count: 240, frit: false },  // clear backlight
    { partId: SCULPTED_PART_ID.DOOR_FL, paneId: SCULPTED_PANE_ID.DOOR_FL, first: 720, count: 180, frit: false },        // door clear glass
    { partId: SCULPTED_PART_ID.DOOR_FL, paneId: SCULPTED_PANE_ID.NONE, first: 900, count: 48, frit: true },             // door frit rim
  ]

  // Shatter windshield: clear windshield (120..420) skipped; BOTH body frit (0..120) & tagged windshield frit (420..480) kept!
  for (const tierKind of ['hero', 'traffic', 'coarse']) {
    const res = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0, { tierKind })
    const spans = filterSculptedGlassRanges(ranges, res.hiddenMask, (r) => r.frit)
    const total = spans.reduce((s, sp) => s + sp.count, 0)
    assert.equal(total, 120 + 60 + 240 + 180 + 48, `${tierKind}: keeps ceramic frit + intact panes, skips clear shattered windshield`)
    assert.equal(spans.some((sp) => sp.first <= 120 && sp.first + sp.count >= 420), false, `${tierKind}: clear windshield indices omitted`)

    // Without custom predicate, paneId === 0 frit borders are also retained via sculptedVisiblePartRanges.
    const defaultSpans = filterSculptedGlassRanges(ranges, res.hiddenMask)
    assert.equal(defaultSpans[0].first, 0)
    assert.equal(defaultSpans[0].count, 120, `${tierKind}: default sculptedVisiblePartRanges retains paneId=0 frit rim`)
  }

  // Detach doorL: door clear glass AND door frit border both leave cleanly with the detached door!
  const doorRes = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 1 << SCULPTED_PANEL_INDEX.DOOR_L, 0)
  const doorSpans = filterSculptedGlassRanges(ranges, doorRes.hiddenMask, (r) => r.frit)
  const doorTotal = doorSpans.reduce((s, sp) => s + sp.count, 0)
  assert.equal(doorTotal, 120 + 60 + 240, 'detached doorL removes both Door_FL clear glass and Door_FL frit border')
  ok('ceramic-frit rim retention & zero-discard range skipping across L0-L4 tiers')
}

// ── 7. syncCockpitWindshieldDamage with real cockpit.ts ────────────────────
{
  // Minimal mock Hud + 2D canvas environment so real cockpit.ts executes drop spawning & clipping in Node.
  const makeMockHud = () => ({
    panel() {
      return {
        hidden: true,
        parentElement: { prepend() {} },
        append() {},
      }
    },
  })
  const prevDoc = globalThis.document
  const prevW = globalThis.innerWidth
  const prevH = globalThis.innerHeight
  const prevDpr = globalThis.devicePixelRatio
  let clipCalls = 0
  let drawnDrops = 0
  const mockCtx = {
    setTransform() {},
    clearRect() {},
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    clip() { clipCalls++ },
    createLinearGradient() { return { addColorStop() {} } },
    createRadialGradient() { return { addColorStop() {} } },
    fillRect() {},
    translate() {},
    scale() {},
    arc() { drawnDrops++ },
    ellipse() {},
    fill() {},
    stroke() {},
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
  }
  globalThis.document = {
    createElement() {
      return { className: '', width: 0, height: 0, setAttribute() {}, getContext() { return mockCtx } }
    },
  }
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  globalThis.devicePixelRatio = 1

  try {
    // Test across TWO distinct sculpted vehicle manifests (Valor Duelist + synthetic fastback coupe) at SF coordinates!
    const syntheticFastback = {
      lengthMm: 4520,
      authoredLengthMeters: 4.52,
      cabin: { seatOffsetMeters: [-0.08, 0.36, -0.37], floorYMeters: 0.36, ceilHeightCells: 8.8, halfWidthCells: 3.15 },
      door: { lengthMeters: 1.32, topMeters: 0.92, outerMeters: [1.1, 0, 0], innerMeters: [0.7, 0.2, 0] },
    }
    for (const [label, manifest] of [
      ['Valor Duelist', VALOR_DUELIST_MANIFEST],
      ['Synthetic Fastback', syntheticFastback],
    ]) {
      const corners = deriveSculptedWindshieldCornersMeters(manifest)
      assert.equal(corners.length, 4, `${label}: 4 aperture corners`)
      assert.ok(corners[0][0] > corners[2][0], `${label}: bottom cowl is ahead of raked roof header`)
      assert.ok(corners[2][1] > corners[0][1], `${label}: roof header is above cowl`)
      assert.ok(Math.abs(corners[0][2]) > Math.abs(corners[3][2]), `${label}: A-pillars taper inward toward roof`)

      const cp = cockpit(makeMockHud())
      const sfOrigin = [516000, 120, 664000]
      const driverEye = [sfOrigin[0] + 0.1, sfOrigin[1] + 10.2, sfOrigin[2] - 3.7]
      const forwardView = {
        eye: driverEye,
        forward: [1, 0, 0],
        right: [0, 0, 1],
        up: [0, 1, 0],
        tanHalf: Math.tan((35 * Math.PI) / 180),
      }
      const pose = { at: sfOrigin, rot: [0, 0, 0, 1], manifest }
      const rainInput = {
        dt: 0.016, longAcc: 0, latSpeed: 0, fwdSpeed: 40, vertVel: 0, steer: 0,
        rough: 0.2, rain: 0.85, day: 0.8, rpm: 0.4, drifting: false, reducedMotion: false,
        isDrive: true, topSpeed: 280,
      }

      // 1. Intact forward view: installs projected aperture mask & spawns raindrops.
      const intactDmg = evaluateVehicleGlassDamage({ glassCrack: [0.35, 0, 0, 0] }, 0, 0)
      const s1 = syncCockpitWindshieldDamage(cp, {
        inside: true,
        damage: intactDmg,
        view: forwardView,
        aspect: 16 / 9,
        pose,
      })
      assert.equal(s1.shattered, false)
      assert.equal(s1.maskApplied, true)
      assert.equal(s1.maskVisible, true, `${label}: forward windshield mask visible`)
      assert.ok(s1.polygon && s1.polygon.length >= 3)
      assert.equal(cp.state.windshieldMaskActive, true)
      assert.equal(cp.state.windshieldShattered, false)
      clipCalls = 0
      drawnDrops = 0
      cp.frame(rainInput)
      assert.ok(cp.state.drops > 0 && clipCalls > 0 && drawnDrops > 0, `${label}: intact rainy windshield clips & draws drops`)

      // 2. Looking rearward: aperture behind camera -> empty mask suppresses rain.
      const rearView = { ...forwardView, forward: [-1, 0, 0], right: [0, 0, -1] }
      const sRear = syncCockpitWindshieldDamage(cp, {
        inside: true,
        damage: intactDmg,
        view: rearView,
        aspect: 16 / 9,
        pose,
      })
      assert.equal(sRear.maskVisible, false, `${label}: rear-look culls windshield mask`)

      // 3. Windshield shatters: immediately sets shattered=true & clears drops/wipers!
      const shatteredDmg = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0)
      const sShatter = syncCockpitWindshieldDamage(cp, {
        inside: true,
        damage: shatteredDmg,
        view: forwardView,
        aspect: 16 / 9,
        pose,
      })
      assert.equal(sShatter.shattered, true)
      assert.equal(cp.state.windshieldShattered, true)
      assert.equal(cp.state.drops, 0, `${label}: shattering immediately clears raindrops`)
      cp.frame(rainInput)
      assert.equal(cp.state.drops, 0, `${label}: shattered windshield spawns 0 drops in rain`)
      assert.equal(cp.state.wiperSweeping, false, `${label}: shattered windshield suppresses wipers`)

      // 4. Repair restores shattered=false and live rain clipping cleanly!
      const repairedDmg = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, shatteredDmg.shatteredPaneMask)
      const sRepair = syncCockpitWindshieldDamage(cp, {
        inside: true,
        damage: repairedDmg,
        view: forwardView,
        aspect: 16 / 9,
        pose,
      })
      assert.equal(sRepair.shattered, false)
      assert.equal(sRepair.maskVisible, true)
      assert.equal(cp.state.windshieldShattered, false)
      assert.equal(cp.state.windshieldMaskActive, true)
      cp.frame(rainInput)
      assert.ok(cp.state.drops > 0, `${label}: repaired windshield resumes raindrop clipping`)

      // 5. Vehicle exit resets cleanly.
      const sExit = syncCockpitWindshieldDamage(cp, { inside: false })
      assert.equal(sExit.inside, false)
      assert.equal(sExit.shattered, false)
      assert.equal(cp.state.windshieldShattered, false)
      assert.equal(cp.state.windshieldMaskActive, false)
    }
  } finally {
    globalThis.document = prevDoc
    globalThis.innerWidth = prevW
    globalThis.innerHeight = prevH
    globalThis.devicePixelRatio = prevDpr
  }
  ok('syncCockpitWindshieldDamage projection, rear-cull, shatter, repair & exit reset')
}

// ── 8. Real Dawn WebGPU fragment readback of UNMODIFIED vehicleDamageGlassCrack ─
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-damage-glass-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle Damage Glass GPU Check</title>',
    }))
    await page.goto(harnessUrl)

    const report = await page.evaluate(async ({ vertexStride }) => {
      const [
        { openGpu, DEPTH },
        { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL },
        { SCULPTED_BINDINGS, SCULPTED_MATERIAL_WGSL, SCULPTED_POSE_WGSL, SCULPTED_CRASH_META_WGSL },
        { VEHICLE_DAMAGE_WGSL },
        { CRASH_SHADING_WGSL },
        { VEHICLE_DETAIL },
        { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, SCULPTED_MODEL_PARAMS_WORDS },
        { SCULPTED_CRASH_META_WORDS },
        { SCULPTED_MATERIAL_FLOATS },
        { LIT_WORDS },
        { TUBE_LIGHTS_BYTES },
        { defaultWorkbenchKnobs, packWorkbenchKnobs },
        { GLOBALS_BYTES },
        { LIGHTS_BYTES },
        { HUSK_ENV_WORDS },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/sculpted-car-shader.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-damage-wgsl.ts'),
        import('/page/crash-field.ts'),
        import('/page/vehicle-surface.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/vehicle-damage-bridge.ts'),
        import('/page/sculpted-car-decode.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/march.ts'),
        import('/page/lights.ts'),
        import('/page/husk-view.ts'),
      ])

      const { device } = await openGpu()
      const cleanup = []
      try {
        // 1. Compile full production SCULPTED_CAR_COLOR_WGSL & SCULPTED_CAR_SHADOW_WGSL on Dawn.
        const fullColorMod = device.createShaderModule({ label: 'v32-full-color', code: SCULPTED_CAR_COLOR_WGSL })
        const fullShadowMod = device.createShaderModule({ label: 'v32-full-shadow', code: SCULPTED_CAR_SHADOW_WGSL })
        const [ciColor, ciShadow] = await Promise.all([
          fullColorMod.getCompilationInfo(),
          fullShadowMod.getCompilationInfo(),
        ])
        const compileErrors = [
          ...ciColor.messages.filter((m) => m.type === 'error').map((m) => `color:${m.lineNum}:${m.message}`),
          ...ciShadow.messages.filter((m) => m.type === 'error').map((m) => `shadow:${m.lineNum}:${m.message}`),
        ]
        if (compileErrors.length) return { compileErrors }

        // 2. Fragment probe harness executing UNMODIFIED VEHICLE_DAMAGE_WGSL::vehicleDamageGlassCrack across 17 cases!
        const TILE = 8
        const CASES = 17
        const W = TILE * CASES
        const H = TILE
        const panelUvWgsl = VEHICLE_DETAIL.slice(
          VEHICLE_DETAIL.indexOf('fn panelUV('),
          VEHICLE_DETAIL.indexOf('fn panelTilt('),
        )
        const fragHarnessWgsl = /* wgsl */ `
          ${CRASH_SHADING_WGSL}
          ${panelUvWgsl}
          ${SCULPTED_POSE_WGSL}
          ${SCULPTED_MATERIAL_WGSL}
          ${SCULPTED_CRASH_META_WGSL}
          struct SculptedV {
            @builtin(position) position: vec4f,
            @location(0) p: vec3f,
            @location(1) n: vec3f,
            @location(2) tangent: vec4f,
            @location(3) uv: vec2f,
            @location(4) color: vec4f,
            @location(5) @interpolate(flat) ids: vec4u,
            @location(6) cur: vec4f,
            @location(7) prev: vec4f,
            @location(8) rest: vec3f,
            @location(9) @interpolate(flat) car: u32,
            @location(10) strain: f32,
          }
          struct SculptedSurface {
            base: vec4f,
            n: vec3f,
            rough: f32,
            metal: f32,
            coat: f32,
            coatR: f32,
            spec: f32,
            f0: vec3f,
            pile: vec3f,
            emissive: vec3f,
            ao: f32,
            aniso: f32,
            wear: f32,
            variance: f32,
          }
          struct GlassCase {
            restBase: vec4f,    // xyz base rest, w step
            localN: vec4f,      // xyz normal, w fw
            glassCrack: vec4f,  // [front, rear, left, right]
            ids: vec4u,         // bone, matIdx, role, partId
            matFlags: vec4f,    // x=opticsY, y=flagsY(cabin), z=flagsW(role), w=metal
            extra: vec4f,       // x=extra0Z, y=shift, z=0, w=0
          }
          @group(0) @binding(0) var<storage, read> sculptedPose: array<SculptedPose>;
          @group(0) @binding(1) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
          @group(0) @binding(2) var crashGrid: texture_3d<f32>;
          @group(0) @binding(3) var prevCrashGrid: texture_3d<f32>;
          @group(0) @binding(4) var crashSampler: sampler;
          @group(0) @binding(5) var<storage, read> cases: array<GlassCase>;
          ${VEHICLE_DAMAGE_WGSL}
          struct VsOut {
            @builtin(position) pos: vec4f,
            @location(0) @interpolate(flat) ci: u32,
            @location(1) localUv: vec2f,
          }
          @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ci: u32) -> VsOut {
            let quad = array<vec2f, 6>(
              vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
              vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0),
            );
            let uv = quad[vi];
            let x0 = (f32(ci) / ${CASES}.0) * 2.0 - 1.0;
            let x1 = (f32(ci + 1u) / ${CASES}.0) * 2.0 - 1.0;
            let x = mix(x0, x1, uv.x);
            let y = 1.0 - uv.y * 2.0;
            return VsOut(vec4f(x, y, 0.5, 1.0), ci, uv);
          }
          @fragment fn fs(v: VsOut) -> @location(0) vec4f {
            let c = cases[v.ci];
            let gx = floor(v.localUv.x * ${TILE}.0);
            let gy = floor(v.localUv.y * ${TILE}.0);
            let st = c.restBase.w;
            let rest = c.restBase.xyz + vec3f(gx * st + c.extra.y, gy * st + c.extra.y, (gx - gy) * st * 0.75 + c.extra.y);
            let sv = SculptedV(
              v.pos,
              vec3f(0.0),
              c.localN.xyz,
              vec4f(1.0, 0.0, 0.0, 1.0),
              v.localUv,
              vec4f(1.0),
              c.ids,
              vec4f(0.0, 0.0, 0.5, 1.0),
              vec4f(0.0, 0.0, 0.5, 1.0),
              rest,
              0u,
              0.0,
            );
            let m = SculptedMaterial(
              vec4f(0.08, 0.12, 0.14, 1.0),
              vec4f(0.06, c.matFlags.w, 0.0, 0.06),
              vec4f(0.0),
              vec4f(0.04, c.matFlags.x, 0.0, 0.0),
              vec4f(0.0),
              vec4f(0.0, c.matFlags.y, 0.0, c.matFlags.z),
              vec4f(0.0, 0.0, c.extra.x, 0.0),
              vec4f(0.0),
            );
            let modOut = vehicleDamageGlassCrack(sv, m, c.glassCrack, c.localN.w);
            return vec4f(modOut.normalSlope.x, modOut.normalSlope.y, modOut.alphaBoost, modOut.frost);
          }
        `

        device.pushErrorScope('validation')
        const probeMod = device.createShaderModule({ label: 'v32-glass-probe', code: fragHarnessWgsl })
        const ciProbe = await probeMod.getCompilationInfo()
        const probeErrs = ciProbe.messages.filter((m) => m.type === 'error').map((m) => `probe:${m.lineNum}:${m.message}`)
        if (probeErrs.length) return { compileErrors: probeErrs }

        const bglProbe = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
          ],
        })
        const probePipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bglProbe] }),
          vertex: { module: probeMod, entryPoint: 'vs' },
          fragment: { module: probeMod, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        })

        // Identity bone matrices for sculptedPose[0] (and sculptedPose[1] for composed intact vs cracked glass pass!).
        const poseData = new Float32Array(SCULPTED_POSE_WORDS * 2)
        for (let ci = 0; ci < 2; ci++) {
          const base = ci * SCULPTED_POSE_WORDS
          for (let b = 0; b < 28; b++) {
            const mo = base + b * 16
            const po = base + SCULPTED_POSE_LAYOUT.PREV_OFFSET + b * 16
            poseData[mo + 0] = 1; poseData[mo + 5] = 1; poseData[mo + 10] = 1; poseData[mo + 15] = 1
            poseData[po + 0] = 1; poseData[po + 5] = 1; poseData[po + 10] = 1; poseData[po + 15] = 1
          }
        }
        // Car 0 = intact glassCrack [0,0,0,0]; Car 1 = cracked front windshield [0.68, 0, 0, 0].
        poseData.set([0.68, 0, 0, 0], SCULPTED_POSE_WORDS + SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET)

        const mkBuf = (data, usage) => {
          const b = device.createBuffer({ size: Math.max(256, data.byteLength), usage })
          device.queue.writeBuffer(b, 0, data)
          cleanup.push(() => b.destroy())
          return b
        }
        const poseBuf = mkBuf(poseData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const metaBuf = mkBuf(new Float32Array(SCULPTED_CRASH_META_WORDS * 2), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const fallback3d = device.createTexture({
          size: [1, 1, 1], dimension: '3d', format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        cleanup.push(() => fallback3d.destroy())
        const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

        // Pack 17 fragment cases (24 floats = 96 bytes each).
        const CASE_WORDS = 24
        const caseRaw = new ArrayBuffer(CASES * CASE_WORDS * 4)
        const caseF32 = new Float32Array(caseRaw)
        const caseU32 = new Uint32Array(caseRaw)
        const writeCase = (ci, {
          restBase = [24, 40, -6], step = 1.6,
          localN = [0.50, 0.866, 0.0], fw = 0.04,
          glassCrack = [0, 0, 0, 0],
          ids = [0, 0, 0, 11],
          opticsY = 0.92, flagsY = 0.0, flagsW = 1.0, metal = 0.0,
          extra0Z = 0.0, shift = 0.0,
        }) => {
          const o = ci * CASE_WORDS
          caseF32.set([restBase[0], restBase[1], restBase[2], step], o + 0)
          caseF32.set([localN[0], localN[1], localN[2], fw], o + 4)
          caseF32.set(glassCrack, o + 8)
          caseU32.set(ids, o + 12)
          caseF32.set([opticsY, flagsY, flagsW, metal], o + 16)
          caseF32.set([extra0Z, shift, 0, 0], o + 20)
        }

        writeCase(0, { glassCrack: [0.0, 0, 0, 0] })                             // intact
        writeCase(1, { glassCrack: [0.001, 0, 0, 0] })                           // sub-eps
        writeCase(2, { glassCrack: [0.22, 0, 0, 0] })                            // mild crack
        writeCase(3, { glassCrack: [0.68, 0, 0, 0] })                            // heavy crack
        writeCase(4, { glassCrack: [1.0, 0, 0, 0] })                             // full crack
        writeCase(5, { glassCrack: [0.68, 0, 0, 0], fw: 0.70 })                  // far AA
        writeCase(6, { restBase: [-38, 40, -6], localN: [-0.42, 0.90, 0.08], glassCrack: [0.68, 0, 0, 0] }) // backlight w/ front crack only -> 0
        writeCase(7, { restBase: [-38, 40, -6], localN: [-0.42, 0.90, 0.08], glassCrack: [0, 0.68, 0, 0] }) // backlight w/ rear crack -> active
        writeCase(8, { ids: [1, 0, 0, 5], restBase: [0, 38, -32], localN: [0.04, 0.25, -0.96], glassCrack: [0, 0, 0.68, 0] }) // Door_FL w/ left crack
        writeCase(9, { restBase: [-24, 38, 32], localN: [-0.05, 0.25, 0.96], glassCrack: [0, 0, 0, 0.68] }) // Quarter_R w/ right crack
        writeCase(10, { restBase: [-24, 38, 32], localN: [-0.05, 0.25, 0.96], glassCrack: [0, 0, 0.68, 0] }) // Quarter_R w/ left crack only -> 0
        writeCase(11, { flagsW: 7.0, glassCrack: [1, 1, 1, 1] })                 // ceramic frit role 7 -> 0
        writeCase(12, { flagsW: 2.0, glassCrack: [1, 1, 1, 1] })                 // headlamp projector -> 0
        writeCase(13, { flagsW: 6.0, glassCrack: [1, 1, 1, 1] })                 // mirror role 6 -> 0
        writeCase(14, { flagsY: 1.0, glassCrack: [1, 1, 1, 1] })                 // cabin crystal -> 0
        writeCase(15, { glassCrack: [0.65, 0, 0, 0], fw: 0.50, shift: 0.0 })     // jitter A at fw=0.50
        writeCase(16, { glassCrack: [0.65, 0, 0, 0], fw: 0.50, shift: 0.25 })    // jitter B at fw=0.50

        const caseBuf = mkBuf(new Uint8Array(caseRaw), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const probeBg = device.createBindGroup({
          layout: bglProbe,
          entries: [
            { binding: 0, resource: { buffer: poseBuf } },
            { binding: 1, resource: { buffer: metaBuf } },
            { binding: 2, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: 3, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: caseBuf } },
          ],
        })

        const outTex = device.createTexture({
          size: [W, H], format: 'rgba32float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        })
        const rowBytes = Math.ceil((W * 16) / 256) * 256
        const readBuf = device.createBuffer({
          size: rowBytes * H,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        })
        cleanup.push(() => outTex.destroy(), () => readBuf.destroy())

        // 3. Composed full-pipeline `vs_sculpted` + `fs_sculpted_glass` render pass comparing intact (car 0) vs cracked (car 1).
        const COMP_SIZE = 16
        const bglColor0 = device.createBindGroupLayout({
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.KNOBS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX, texture: { viewDimension: '3d' } },
          ],
        })
        const bglColor1 = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          ],
        })
        const glassPipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bglColor0, bglColor1] }),
          vertex: {
            module: fullColorMod,
            entryPoint: 'vs_sculpted',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            buffers: [{
              arrayStride: vertexStride,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
                { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
                { shaderLocation: 3, offset: 28, format: 'float32x2' },
                { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
                { shaderLocation: 5, offset: 40, format: 'uint8x4' },
              ],
            }],
          },
          fragment: {
            module: fullColorMod,
            entryPoint: 'fs_sculpted_glass',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            targets: [{ format: 'rgba32float' }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
        })

        const litU = new Float32Array(LIT_WORDS)
        // Ortho projection mapping x in [0.4, 1.4], z in [-0.5, 0.5] into NDC [-1, 1] looking straight down at windshield.
        litU[0] = 2.0; litU[12] = -1.8 // x -> NDC x
        litU[9] = 2.0                  // z -> NDC y
        litU[14] = 0.5; litU[15] = 1.0
        litU[68] = 0.9; litU[69] = 4.0; litU[70] = 0.0; litU[71] = 0.0 // u.eye above windshield
        litU[72] = 0.3; litU[73] = 0.9; litU[74] = 0.2; litU[75] = 1.0 // u.sun
        litU[76] = 1.2; litU[77] = 1.15; litU[78] = 1.05; litU[79] = 1.0 // u.sunColour
        litU[80] = 0.35; litU[81] = 0.40; litU[82] = 0.48; litU[83] = 1.0 // u.ambient
        const litUBuf = mkBuf(litU, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const tubeBuf = mkBuf(new Float32Array(TUBE_LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const knobsBuf = mkBuf(packWorkbenchKnobs(defaultWorkbenchKnobs()), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const mpData = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
        mpData[0] = 40; mpData[1] = 1 / 40; mpData[2] = 25
        const mpBuf = mkBuf(mpData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const matData = new Float32Array(SCULPTED_MATERIAL_FLOATS)
        matData.set([0.06, 0.09, 0.11, 1.0], 0)  // albedo
        matData.set([0.06, 0.0, 0.0, 0.06], 4)   // mr
        matData.set([0.04, 0.92, 0.0, 0.0], 12)  // optics (f0=0.04, tr=0.92)
        matData.set([0.0, 0.0, 0.0, 1.0], 20)    // flags (solar_glass role=1)
        const matBuf = mkBuf(matData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const globalsBuf = mkBuf(new Float32Array(GLOBALS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const lightsBuf = mkBuf(new Float32Array(LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const shBuf = mkBuf(new Float32Array(36), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const envBuf = mkBuf(new Float32Array(HUSK_ENV_WORDS), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)

        // Windshield quad covering NDC [-1, 1]^2 at x in [0.4, 1.4], y = 1.05, z in [-0.5, 0.5], outward normal (+0.5, +0.866, 0).
        const vtxBytes = new ArrayBuffer(6 * vertexStride)
        const vF32 = new Float32Array(vtxBytes)
        const vI16 = new Int16Array(vtxBytes)
        const vU8 = new Uint8Array(vtxBytes)
        const qVerts = [
          [0.4, 1.05, -0.5], [1.4, 1.05, -0.5], [1.4, 1.05, 0.5],
          [0.4, 1.05, -0.5], [1.4, 1.05, 0.5], [0.4, 1.05, 0.5],
        ]
        for (let vi = 0; vi < 6; vi++) {
          const bOff = vi * vertexStride, fOff = bOff >> 2, sOff = bOff >> 1
          vF32[fOff] = qVerts[vi][0]; vF32[fOff + 1] = qVerts[vi][1]; vF32[fOff + 2] = qVerts[vi][2]
          vI16[sOff + 6] = Math.round(0.5 * 32767)
          vI16[sOff + 7] = Math.round(0.866 * 32767)
          vI16[sOff + 8] = 0
          vI16[sOff + 9] = 32767
          vI16[sOff + 10] = 0; vI16[sOff + 11] = 0; vI16[sOff + 12] = 32767
          vU8[bOff + 36] = 255; vU8[bOff + 37] = 255; vU8[bOff + 38] = 255; vU8[bOff + 39] = 255
          vU8[bOff + 40] = 0; vU8[bOff + 41] = 0; vU8[bOff + 42] = 0; vU8[bOff + 43] = 11 // GLASS_FIXED
        }
        const vtxBuf = mkBuf(new Uint8Array(vtxBytes), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)

        const tex1x1 = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex1x1 }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
        const sunTex = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const cubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        cleanup.push(() => tex1x1.destroy(), () => sunTex.destroy(), () => cubeTex.destroy())

        const cBg0 = device.createBindGroup({
          layout: bglColor0,
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: litUBuf } },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeBuf } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobsBuf } },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: poseBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: matBuf } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearSamp },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: mpBuf } },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: metaBuf } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
          ],
        })
        const cBg1 = device.createBindGroup({
          layout: bglColor1,
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: sunTex.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: lightsBuf } },
            { binding: 3, resource: cubeTex.createView({ dimension: 'cube' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: shBuf } },
            { binding: 6, resource: { buffer: envBuf } },
            { binding: 7, resource: tex1x1.createView() },
            { binding: 8, resource: linSamp },
          ],
        })
        const cIntact = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const cCracked = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const cDepth = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const cRowBytes = 256
        const cReadIntact = device.createBuffer({ size: cRowBytes * COMP_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const cReadCracked = device.createBuffer({ size: cRowBytes * COMP_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        cleanup.push(() => cIntact.destroy(), () => cCracked.destroy(), () => cDepth.destroy(), () => cReadIntact.destroy(), () => cReadCracked.destroy())

        const enc = device.createCommandEncoder()
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: outTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        })
        rp.setPipeline(probePipe)
        rp.setBindGroup(0, probeBg)
        rp.draw(6, CASES)
        rp.end()
        enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: rowBytes }, [W, H])

        for (const [tex, buf, inst] of [
          [cIntact, cReadIntact, 0],
          [cCracked, cReadCracked, 1],
        ]) {
          const gp = enc.beginRenderPass({
            colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            depthStencilAttachment: { view: cDepth.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
          })
          gp.setPipeline(glassPipe)
          gp.setBindGroup(0, cBg0)
          gp.setBindGroup(1, cBg1)
          gp.setVertexBuffer(0, vtxBuf)
          gp.draw(6, 1, 0, inst)
          gp.end()
          enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: cRowBytes }, [COMP_SIZE, COMP_SIZE])
        }
        device.queue.submit([enc.finish()])

        const readF32 = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [probeData, intactGlassRaw, crackedGlassRaw] = await Promise.all([
          readF32(readBuf),
          readF32(cReadIntact),
          readF32(cReadCracked),
        ])
        const err = await device.popErrorScope()

        const stride = rowBytes / 4
        const casesOut = Array.from({ length: CASES }, (_, ci) => {
          const px = []
          for (let y = 0; y < TILE; y++) {
            for (let x = 0; x < TILE; x++) {
              const off = y * stride + (ci * TILE + x) * 4
              px.push([probeData[off], probeData[off + 1], probeData[off + 2], probeData[off + 3]])
            }
          }
          return px
        })
        const cStride = cRowBytes / 4
        const readGlassStats = (arr) => {
          let r = 0, g = 0, b = 0, a = 0, finite = true, nonNeg = true
          for (let y = 0; y < COMP_SIZE; y++) {
            for (let x = 0; x < COMP_SIZE; x++) {
              const o = y * cStride + x * 4
              const pr = arr[o], pg = arr[o + 1], pb = arr[o + 2], pa = arr[o + 3]
              if (!Number.isFinite(pr) || !Number.isFinite(pg) || !Number.isFinite(pb) || !Number.isFinite(pa)) finite = false
              if (pr < 0 || pg < 0 || pb < 0 || pa < 0) nonNeg = false
              r += pr; g += pg; b += pb; a += pa
            }
          }
          const n = COMP_SIZE * COMP_SIZE
          return { meanRgb: [r / n, g / n, b / n], meanAlpha: a / n, finite, nonNeg }
        }
        return {
          compileErrors: [],
          validationError: err?.message ?? null,
          casesOut,
          composedIntact: readGlassStats(intactGlassRaw),
          composedCracked: readGlassStats(crackedGlassRaw),
        }
      } finally {
        for (const fn of cleanup.reverse()) {
          try { fn() } catch { /* ignore */ }
        }
        device.destroy()
      }
    }, { vertexStride: SCULPTED_VERTEX_STRIDE })

    check(report.compileErrors.length === 0, `Dawn GPU compile clean (${report.compileErrors.join(' | ') || '0 errors'})`)
    if (report.compileErrors.length > 0) {
      await finish('vehicle-damage-glass-gpu', 1, 'compile failed')
      process.exit(1)
    }
    check(!report.validationError, `Dawn validation clean (${report.validationError ?? '0 errors'})`)

    const c = report.casesOut
    const mean = (arr, fn) => arr.reduce((s, p, i) => s + fn(p, i), 0) / arr.length
    for (let i = 0; i < c.length; i++) {
      check(c[i].every((p) => p.every(Number.isFinite)), `GPU glass crack case ${i} all 64 pixels finite`)
    }
    // Strict intact/sub-eps/excluded zero checks.
    for (const [ci, label] of [
      [0, 'intact'], [1, 'sub-eps (0.001)'], [6, 'backlight w/ front-only crack'],
      [10, 'Quarter_R w/ left-only crack'], [11, 'ceramic-frit (role 7)'],
      [12, 'headlamp projector (role 2)'], [13, 'mirror (role 6)'], [14, 'cabin crystal'],
    ]) {
      check(c[ci].every((p) => p[0] === 0 && p[1] === 0 && p[2] === 0 && p[3] === 0), `GPU ${label} exact zero across all 64 pixels`)
    }

    // Monotonicity across 0.22 -> 0.68 -> 1.0.
    const mf2 = mean(c[2], (p) => p[3]), mf3 = mean(c[3], (p) => p[3]), mf4 = mean(c[4], (p) => p[3])
    const ma2 = mean(c[2], (p) => p[2]), ma3 = mean(c[3], (p) => p[2]), ma4 = mean(c[4], (p) => p[2])
    const ms2 = mean(c[2], (p) => Math.hypot(p[0], p[1]))
    const ms3 = mean(c[3], (p) => Math.hypot(p[0], p[1]))
    const ms4 = mean(c[4], (p) => Math.hypot(p[0], p[1]))
    check(mf2 > 0.01 && mf3 > mf2 && mf4 > mf3, `GPU milky frost increases monotonically (${mf2.toFixed(3)} -> ${mf3.toFixed(3)} -> ${mf4.toFixed(3)})`)
    check(ma2 > 0.008 && ma3 > ma2 && ma4 > ma3, `GPU alphaBoost increases monotonically (${ma2.toFixed(3)} -> ${ma3.toFixed(3)} -> ${ma4.toFixed(3)})`)
    check(ms2 > 0.005 && ms3 > ms2 && ms4 > ms3, `GPU refractive normalSlope increases monotonically (${ms2.toFixed(3)} -> ${ms3.toFixed(3)} -> ${ms4.toFixed(3)})`)

    // Far-distance AA fades normalSlope to 0 while keeping smooth frost haze.
    const maxFarSlope = Math.max(...c[5].map((p) => Math.hypot(p[0], p[1])))
    check(maxFarSlope === 0 && mean(c[5], (p) => p[3]) > 0.04, `GPU far distance (fw=0.70) AA-fades normalSlope to 0 with smooth frost`)

    // Zone-isolated panes (Backlight, Door_FL, Quarter_R) all trigger on their matching zone!
    for (const [ci, label] of [[7, 'Backlight'], [8, 'Door_FL'], [9, 'Quarter_R']]) {
      check(mean(c[ci], (p) => p[3]) > 0.04 && mean(c[ci], (p) => Math.hypot(p[0], p[1])) > 0.01, `GPU ${label} pane cracks on its matching zone`)
    }

    // Half-pixel jitter stability at fw=0.50.
    const gpuJitFrost = mean(c[15], (p, i) => Math.abs(p[3] - c[16][i][3]))
    const gpuJitAlpha = mean(c[15], (p, i) => Math.abs(p[2] - c[16][i][2]))
    const gpuJitSlope = Math.max(...c[15].map((p) => Math.hypot(p[0], p[1])))
    check(gpuJitFrost < 0.02 && gpuJitAlpha < 0.02 && gpuJitSlope === 0, `GPU half-pixel jitter stability at fw=0.50 (frost=${gpuJitFrost.toFixed(4)}, alpha=${gpuJitAlpha.toFixed(4)})`)

    // Composed full `vs_sculpted` + `fs_sculpted_glass` render pass: cracked windshield raises opacity & milky scatter!
    const ci0 = report.composedIntact
    const ci1 = report.composedCracked
    check(ci0.finite && ci0.nonNeg && ci1.finite && ci1.nonNeg, 'GPU composed fs_sculpted_glass output finite & non-negative')
    check(ci1.meanAlpha > ci0.meanAlpha + 0.03, `GPU composed fs_sculpted_glass cracked windshield raises opacity (${ci0.meanAlpha.toFixed(3)} -> ${ci1.meanAlpha.toFixed(3)})`)
    check(ci1.meanRgb[0] + ci1.meanRgb[1] + ci1.meanRgb[2] > ci0.meanRgb[0] + ci0.meanRgb[1] + ci0.meanRgb[2], 'GPU composed fs_sculpted_glass cracked windshield adds white milky scatter')

    ok('Dawn WebGPU fragment & composed fs_sculpted_glass readbacks executed unmodified vehicleDamageGlassCrack')
    await finish('vehicle-damage-glass-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-damage-glass-gpu', 1, 'failed')
  }
}

console.log('vehicle-damage-glass ok')
