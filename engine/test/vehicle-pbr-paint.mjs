// Automated verification for Wave 1.1 vehicle-agnostic automotive paint PBR (#2177).
//
// Default CPU mode (`node engine/test/vehicle-pbr-paint.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, single-exit hooks, Dawn uniform-CF probe anchors,
//      zero vehicle-specific tokens, zero WGSL reserved-word misuse, zero `discard` leaks, and
//      pins the critical WGSL masking, AA fade, energy-conservation, bone-space lock, and
//      reference-luminance expressions directly against `VEHICLE_PBR_PAINT_WGSL`.
//   2. Verifies 0 `pipeline-registry-lint` violations on `vehicle-pbr-paint.ts` & `vehicle-pbr-compose.ts`.
//   3. Verifies mathematical properties (3D Voronoi continuity, pole-safe Duff ONB, bone-space yaw
//      lock, Nyquist flake/peel/swirl AA fade monotonicity, energy conservation, Beer-Lambert depth,
//      and `writeSculptedPaintOverride` packing / masking / AO ratio preservation including `m.extra0.y`).
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-pbr-paint.mjs --gpu`):
//   Compiles and executes the unmodified `VEHICLE_PBR_PAINT_WGSL` hooks directly in a WebGPU fragment
//   render pass with real `dpdx`/`dpdy` footprints and verifies GPU readback outputs across all cases.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { HUSK_PAINT_FINISHES } from '../page/husk-materials.ts'
import { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, writeSculptedPaintOverride } from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_PAINT_SPEC, VEHICLE_PBR_PAINT_WGSL } from '../page/vehicle-pbr-paint.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const fract = (x) => x - Math.floor(x)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len3 = (v) => Math.hypot(v[0], v[1], v[2])
const norm3 = (v) => {
  const l = Math.max(len3(v), 1e-8)
  return [v[0] / l, v[1] / l, v[2] / l]
}
const luma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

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

// ── CPU mathematical model of VEHICLE_PBR_PAINT_WGSL formulas ────────────────

function finishHash2(x, y) {
  const px = fract(x * 0.1031)
  const py = fract(y * 0.1030)
  const pz = fract(x * 0.0973)
  const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33)
  const qx = px + d
  const qy = py + d
  const qz = pz + d
  return [fract((qx + qy) * qz), fract((qx + qz) * qy), fract((qy + qz) * qx)]
}

function paintHash3(cx, cy, cz) {
  let px = fract(cx * 0.1031)
  let py = fract(cy * 0.1030)
  let pz = fract(cz * 0.0973)
  const d = px * (py + 33.33) + py * (px + 33.33) + pz * (pz + 33.33)
  px += d
  py += d
  pz += d
  return [fract((px + py) * pz), fract((px + px) * py), fract((py + px) * px)]
}

function paintPeelGrad(u, v) {
  const cx = Math.floor(u)
  const cy = Math.floor(v)
  const fx = u - cx
  const fy = v - cy
  const wx = fx * fx * fx * (fx * (fx * 6 - 15) + 10)
  const wy = fy * fy * fy * (fy * (fy * 6 - 15) + 10)
  const dwx = 30 * fx * fx * (fx * (fx - 2) + 1)
  const dwy = 30 * fy * fy * (fy * (fy - 2) + 1)
  const h00 = finishHash2(cx, cy)[0]
  const h10 = finishHash2(cx + 1, cy)[0]
  const h01 = finishHash2(cx, cy + 1)[0]
  const h11 = finishHash2(cx + 1, cy + 1)[0]
  return [mix(h10 - h00, h11 - h01, wy) * dwx, mix(h01 - h00, h11 - h10, wx) * dwy]
}

function paintFlake3D(restPos, freq = VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells) {
  const qx = restPos[0] * freq
  const qy = restPos[1] * freq
  const qz = restPos[2] * freq
  const bx = Math.floor(qx - 0.5)
  const by = Math.floor(qy - 0.5)
  const bz = Math.floor(qz - 0.5)
  const rx = qx - bx
  const ry = qy - by
  const rz = qz - bz
  let bestD2 = 4.0
  let bestH = [0.5, 0.5, 0.5]
  let bestCell = [bx, by, bz]
  for (let i = 0; i < 8; i++) {
    const ox = i & 1
    const oy = (i >> 1) & 1
    const oz = (i >> 2) & 1
    const cx = bx + ox
    const cy = by + oy
    const cz = bz + oz
    const h = paintHash3(cx, cy, cz)
    const dx = rx - (ox + 0.5 + (h[0] - 0.5) * 0.44)
    const dy = ry - (oy + 0.5 + (h[1] - 0.5) * 0.44)
    const dz = rz - (oz + 0.5 + (h[2] - 0.5) * 0.44)
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 < bestD2) {
      bestD2 = d2
      bestH = h
      bestCell = [cx, cy, cz]
    }
  }
  const h2 = paintHash3(bestCell[0] + 19.7, bestCell[1] + 43.1, bestCell[2] + 71.3)
  const angle = bestH[0] * 6.2831853
  const mag = bestH[1] * bestH[1]
  return {
    dist: Math.sqrt(bestD2),
    seed: h2[0],
    tilt: [Math.cos(angle) * mag, Math.sin(angle) * mag],
  }
}

function paintFlakeNormal(localN, tilt, spread) {
  const s = localN[2] >= 0 ? 1 : -1
  const a = -1 / (s + localN[2])
  const b = localN[0] * localN[1] * a
  const t1 = [1 + s * localN[0] * localN[0] * a, s * b, -s * localN[0]]
  const t2 = [b, s + localN[1] * localN[1] * a, -localN[1]]
  const px = localN[0] + (t1[0] * tilt[0] + t2[0] * tilt[1]) * spread
  const py = localN[1] + (t1[1] * tilt[0] + t2[1] * tilt[1]) * spread
  const pz = localN[2] + (t1[2] * tilt[0] + t2[2] * tilt[1]) * spread
  const inv = 1 / Math.sqrt(Math.max(px * px + py * py + pz * pz, 1e-8))
  return [px * inv, py * inv, pz * inv]
}

function rotateYawY(v, angleRad) {
  const c = Math.cos(angleRad)
  const s = Math.sin(angleRad)
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c]
}

function paintMicroSwirl(restPos, fw) {
  const fSafe = Math.max(fw, 0)
  const aa = 1 - smoothstep(0.04, 0.22, fSafe)
  if (aa <= 0.001) return 0
  const px = restPos[0] * 0.16
  const py = restPos[1] * 0.16
  const pz = restPos[2] * 0.16
  const cx = Math.floor(px)
  const cy = Math.floor(py)
  const cz = Math.floor(pz)
  const h = paintHash3(cx, cy, cz)
  const dx = px - cx - 0.5 - (h[0] - 0.5) * 0.24
  const dy = py - cy - 0.5 - (h[1] - 0.5) * 0.24
  const dz = pz - cz - 0.5 - (h[2] - 0.5) * 0.24
  const rad = Math.hypot(dx, dy, dz)
  const ring = 0.5 + 0.5 * Math.sin(rad * 38.0 + h[2] * 6.2831853)
  const cellFade = 1 - smoothstep(0.12, 0.36, rad)

  const p2x = restPos[0] * 0.55
  const p2y = restPos[1] * 0.55
  const p2z = restPos[2] * 0.55
  const c2x = Math.floor(p2x)
  const c2y = Math.floor(p2y)
  const c2z = Math.floor(p2z)
  const f2x = p2x - c2x
  const f2y = p2y - c2y
  const f2z = p2z - c2z
  const w2x = f2x * f2x * (3 - 2 * f2x)
  const w2y = f2y * f2y * (3 - 2 * f2y)
  const w2z = f2z * f2z * (3 - 2 * f2z)
  const nx00 = mix(paintHash3(c2x, c2y, c2z)[0], paintHash3(c2x + 1, c2y, c2z)[0], w2x)
  const nx10 = mix(paintHash3(c2x, c2y + 1, c2z)[0], paintHash3(c2x + 1, c2y + 1, c2z)[0], w2x)
  const nx01 = mix(paintHash3(c2x, c2y, c2z + 1)[0], paintHash3(c2x + 1, c2y, c2z + 1)[0], w2x)
  const nx11 = mix(paintHash3(c2x, c2y + 1, c2z + 1)[0], paintHash3(c2x + 1, c2y + 1, c2z + 1)[0], w2x)
  const mottle = mix(mix(nx00, nx10, w2y), mix(nx01, nx11, w2y), w2z)
  return (ring * cellFade * 0.014 + (mottle - 0.5) * 0.008) * aa
}

function schlickF(c, f0) {
  const x = 1 - clamp(c, 0, 1)
  const x2 = x * x
  return f0 + (1 - f0) * (x2 * x2 * x)
}

function schlickRoughF(c, f0, rough) {
  const x = 1 - clamp(c, 0, 1)
  const x2 = x * x
  return f0 + (Math.max(1 - rough, f0) - f0) * (x2 * x2 * x)
}

function evalNormalSlope(panel, fw, m, coatKnob = 1.0) {
  const fSafe = Math.max(fw, 0)
  if (!(m.flags[0] > 0.5 && m.flags[1] < 0.5 && m.optics[1] <= 0.001 && fSafe < 0.5)) {
    return [0, 0]
  }
  const coatWeight = clamp(mix(0.30, 1.0, clamp(m.mr[2], 0, 1)) * coatKnob, 0, 1.5)
  const longAA = 1 - smoothstep(0.06, 0.28, fSafe)
  const fineAA = 1 - smoothstep(0.025, 0.13, fSafe)
  const gL = paintPeelGrad(panel[0] * 2.5, panel[1] * 2.5)
  const rx = panel[0] * 0.8 - panel[1] * 0.6
  const ry = panel[0] * 0.6 + panel[1] * 0.8
  const gFR = paintPeelGrad(rx * 5.6 + 17.3, ry * 5.6 + 9.1)
  const gFx = (gFR[0] * 0.8 + gFR[1] * 0.6) * (0.0022 * fineAA)
  const gFy = (-gFR[0] * 0.6 + gFR[1] * 0.8) * (0.0022 * fineAA)
  return [
    (gL[0] * 0.0045 * longAA + gFx) * coatWeight,
    (gL[1] * 0.0045 * longAA + gFy) * coatWeight,
  ]
}

function decodeFinish(m, surf, paintFinish, repaintW = 0) {
  const finishOn = paintFinish[3] > 0.5 && repaintW > 0.001
  const pearl = finishOn && paintFinish[3] >= 3.0
  const overrideFlake = clamp(paintFinish[3] - (pearl ? 3.0 : 1.0), 0, 1)
  const metalGate = smoothstep(0.05, 0.20, surf.metal)
  const stockFlake = m.extra0[0] > 0.001
    ? clamp(m.extra0[0], 0, 1)
    : clamp(surf.metal * 0.85, 0, 1) * metalGate * smoothstep(0.05, 0.35, surf.coat)
  return {
    finishOn,
    pearl,
    flake: finishOn ? mix(stockFlake, overrideFlake, repaintW) : stockFlake,
    rough: finishOn ? clamp(paintFinish[0], 0.045, 0.98) : surf.rough,
    metal: finishOn ? clamp(paintFinish[1], 0, 1) : surf.metal,
    coat: finishOn ? clamp(paintFinish[2], 0, 1) : surf.coat,
  }
}

/** vehicle-pbr-paint.ts `paintSilver`: how much metal flake a grey, silver or white coat carries. */
function paintSilver(rgb, coat) {
  const top = Math.max(rgb[0], rgb[1], rgb[2])
  const sat = (top - Math.min(rgb[0], rgb[1], rgb[2])) / Math.max(top, 0.04)
  return smoothstep(0.6, 0.95, coat) * (1 - smoothstep(0.12, 0.26, sat)) * smoothstep(0.10, 0.24, top) * mix(0.62, 0.30, smoothstep(0.58, 0.82, top))
}

function evalPaintSurface({
  m,
  surf,
  fw,
  nv,
  restPos,
  inColor = [1, 1, 1],
  avgTexRgb = [1, 1, 1],
  coatRmap = 1.0,
  paintColor = [0, 0, 0, 0],
  paintFinish = [0, 0, 0, 0],
  knobs = { paint0: [1, 0, 1, -1], paint1: [1, 1, 1, 1] },
}) {
  const out = {
    ...surf,
    base: [...surf.base],
    f0: [...surf.f0],
  }
  const isPaint = m.flags[0] > 0.5 && m.flags[1] < 0.5 && m.optics[1] <= 0.001
  if (!isPaint) return out

  const fSafe = Math.max(fw, 0)
  const repaintW = clamp(paintColor[3], 0, 1)
  if (repaintW > 0.001) {
    const srcLum = luma([Math.max(out.base[0], 0), Math.max(out.base[1], 0), Math.max(out.base[2], 0)])
    const texRef = luma([
      Math.max(avgTexRgb[0] * m.albedo[0], 0),
      Math.max(avgTexRgb[1] * m.albedo[1], 0),
      Math.max(avgTexRgb[2] * m.albedo[2], 0),
    ])
    const rawRef = m.extra0[1] > 0.002 ? m.extra0[1] : texRef
    const uvRatio = rawRef > 0.002 ? clamp(srcLum / Math.max(rawRef, 0.002), 0.18, 1.35) : 1.0
    const paletteRatio = clamp(luma([Math.max(inColor[0], 0), Math.max(inColor[1], 0), Math.max(inColor[2], 0)]), 0.18, 1.35)
    const shadeRatio = m.flags[2] > 0.5 ? paletteRatio : uvRatio
    for (let c = 0; c < 3; c++) {
      out.base[c] = mix(out.base[c], Math.max(paintColor[c], 0) * shadeRatio, repaintW)
    }
  }

  const fin = decodeFinish(m, out, paintFinish, repaintW)
  const finishBlend = repaintW
  const rawRough = fin.finishOn ? mix(out.rough, fin.rough, finishBlend) : out.rough
  const knobRough = clamp(rawRough * knobs.paint0[0] + knobs.paint0[1], 0.045, 1.0)
  const r2 = knobRough * knobRough
  out.rough = clamp(fin.finishOn ? Math.sqrt(Math.sqrt(r2 * r2 + out.variance)) : knobRough, 0.045, 1.0)
  out.metal = clamp((fin.finishOn ? mix(out.metal, fin.metal, finishBlend) : out.metal) * knobs.paint1[0], 0, 1)
  out.coat = clamp((fin.finishOn ? mix(out.coat, fin.coat, finishBlend) : out.coat) * knobs.paint0[2], 0, 1)
  const silver = paintSilver(out.base, out.coat)
  out.metal = Math.max(out.metal, silver)
  out.rough = mix(out.rough, clamp(out.rough, 0.26, 0.38), Math.min(silver * 2, 1))

  const authoredCoatR = clamp(m.mr[3] * coatRmap, 0.025, 1.0)
  const overrideCoatR = mix(0.16, 0.048, out.coat)
  let baseCoatR = fin.finishOn ? mix(authoredCoatR, overrideCoatR, finishBlend) : authoredCoatR
  if (knobs.paint0[3] >= 0) baseCoatR = clamp(knobs.paint0[3], 0.045, 1.0)
  const swirlDelta = paintMicroSwirl(restPos, fSafe) * out.coat
  const c2 = baseCoatR * baseCoatR
  out.coatR = clamp(Math.sqrt(Math.sqrt(c2 * c2 + out.variance)) + swirlDelta, 0.045, 1.0)

  const nvC = clamp(nv, 0.001, 1.0)
  const oneMinusNv = 1 - nvC
  let baseRgb = [Math.max(out.base[0], 0), Math.max(out.base[1], 0), Math.max(out.base[2], 0)]

  const flopStrength = clamp(Math.max(out.metal * 0.72, fin.flake * 0.85), 0, 1)
  if (flopStrength > 0.001) {
    const flopCurve = Math.pow(Math.max(oneMinusNv, 1e-5), 1.85)
    const mR = clamp(0.46 + 0.30 * Math.min(baseRgb[0], 1), 0, 0.88)
    const mG = clamp(0.48 + 0.30 * Math.min(baseRgb[1], 1), 0, 0.88)
    const mB = clamp(0.55 + 0.30 * Math.min(baseRgb[2], 1), 0, 0.88)
    const w = flopCurve * flopStrength * 0.68
    baseRgb = [
      mix(baseRgb[0], baseRgb[0] * mR, w),
      mix(baseRgb[1], baseRgb[1] * mG, w),
      mix(baseRgb[2], baseRgb[2] * mB, w),
    ]
  }

  if (fin.pearl && out.coat > 0.001) {
    const tilt = smoothstep(0.12, 0.88, 1 - nvC)
    const pig = [mix(0.02, 0.53, tilt), mix(0.34, 0.13, tilt), mix(0.45, 0.52, tilt)]
    const pw = out.coat * finishBlend * tilt * 0.42
    baseRgb = [
      Math.max(mix(baseRgb[0], pig[0], pw), 0),
      Math.max(mix(baseRgb[1], pig[1], pw), 0),
      Math.max(mix(baseRgb[2], pig[2], pw), 0),
    ]
  }

  if (out.coat > 0.001) {
    const maxC = Math.max(baseRgb[0], baseRgb[1], baseRgb[2])
    const minC = Math.min(baseRgb[0], baseRgb[1], baseRgb[2])
    const sat = (maxC - minC) / Math.max(maxC, 0.04)
    const denomHue = Math.max(maxC, 0.02)
    const normHue = [
      clamp(baseRgb[0] / denomHue, 0.18, 1.0),
      clamp(baseRgb[1] / denomHue, 0.18, 1.0),
      clamp(baseRgb[2] / denomHue, 0.18, 1.0),
    ]
    const clearTint = [
      clamp(mix(0.94, mix(1.0, normHue[0], 0.55), sat), 0.20, 1.0),
      clamp(mix(0.96, mix(1.0, normHue[1], 0.55), sat), 0.20, 1.0),
      clamp(mix(0.99, mix(1.0, normHue[2], 0.55), sat), 0.20, 1.0),
    ]
    const beerPath = Math.max(1.5 / Math.sqrt(1.25 + nvC * nvC) - 1.0, 0) * 3.0 * out.coat
    baseRgb = [
      baseRgb[0] * Math.pow(clearTint[0], beerPath),
      baseRgb[1] * Math.pow(clearTint[1], beerPath),
      baseRgb[2] * Math.pow(clearTint[2], beerPath),
    ]
  }

  out.base = [baseRgb[0], baseRgb[1], baseRgb[2], out.base[3]]
  out.f0 = [
    mix(out.spec, baseRgb[0], out.metal),
    mix(out.spec, baseRgb[1], out.metal),
    mix(out.spec, baseRgb[2], out.metal),
  ]
  return out
}

function evalPaintRadiance({
  m,
  surf,
  fw,
  restPos,
  v,
  h,
  nv,
  nl,
  sunlight,
  sky,
  lacquer,
  fill = [0.2, 0.22, 0.26],
  reflGain = 1.0,
  studio = 1.0,
  nightW = 0.0,
  baseLit = [0.3, 0.3, 0.3],
  paintColorA = 0,
  paintFinish = [0, 0, 0, 0],
  yawRad = 0,
}) {
  let outLit = [...baseLit]
  const isPaint = m.flags[0] > 0.5 && m.flags[1] < 0.5 && m.optics[1] <= 0.001
  if (isPaint) {
    const repaintW = clamp(paintColorA, 0, 1)
    const fin = decodeFinish(m, surf, paintFinish, repaintW)
    const clearF = schlickRoughF(nv, 0.04, surf.coatR) * surf.coat
    const trans = 1 - clearF
    const directTrans = trans * (1 - surf.coat * schlickF(nl, 0.04))

    const flakeFreq = 10.0
    const cellFw = Math.max(fw, 0) * flakeFreq
    const flakeAA = 1 - smoothstep(0.28, 0.95, cellFw)
    const wearKeep = 1 - clamp(surf.wear, 0, 1)
    const flakeWeight = fin.flake * flakeAA * wearKeep * smoothstep(0.02, 0.25, Math.max(surf.coat, surf.metal))
    if (flakeWeight > 0.001) {
      const flake = paintFlake3D(restPos, flakeFreq)
      const disc = 1 - smoothstep(0.14, 0.52, flake.dist)
      const densityGate = smoothstep(0.28, 0.86, flake.seed)
      const flakeVis = disc * densityGate * flakeWeight
      if (flakeVis > 0.0005) {
        const localN = norm3(rotateYawY(surf.n, -yawRad))
        const flakeLocalN = paintFlakeNormal(localN, flake.tilt, 0.22)
        const flakeN = norm3(rotateYawY(flakeLocalN, yawRad))
        const nhF = clamp(dot3(flakeN, h), 0, 1)
        const flakeAlpha = mix(0.075, 0.24, smoothstep(0.15, 0.95, cellFw))
        const a2 = flakeAlpha * flakeAlpha
        const denom = (1 - nhF * nhF) + a2 * nhF * nhF
        const ndf = Math.min(a2 / Math.max(Math.PI * denom * denom, 1e-5), 12.0)

        const hSky = norm3([v[0], v[1] + 1.0, v[2]])
        const nhSky = clamp(dot3(flakeN, hSky), 0, 1)
        const denomSky = (1 - nhSky * nhSky) + a2 * nhSky * nhSky
        const skyLobe = Math.min(a2 / Math.max(Math.PI * denomSky * denomSky, 1e-5), 4.0)

        for (let c = 0; c < 3; c++) {
          const flakeTint = mix(surf.base[c], c === 0 ? 0.96 : c === 1 ? 0.98 : 1.0, 0.42)
          const sunFlake = flakeTint * sunlight[c] * (ndf * flakeVis * directTrans * reflGain * 0.24)
          const envSource = Math.max(sky[c], lacquer[c] * 0.65)
          const envFlake = flakeTint * envSource * (skyLobe * flakeVis * trans * trans * reflGain * 0.08)
          outLit[c] += sunFlake + envFlake
        }
      }
    }

    if (surf.coat > 0.001) {
      const deltaCoatF = Math.max(schlickRoughF(nv, 0.046, surf.coatR) - schlickRoughF(nv, 0.04, surf.coatR), 0) * surf.coat
      for (let c = 0; c < 3; c++) {
        const rawPolish = lacquer[c] * (deltaCoatF * reflGain)
        outLit[c] += rawPolish / (1 + rawPolish * 0.35)
      }
    }

    if (studio > 0.11 && nightW > 0.001 && surf.coat > 0.001) {
      for (let c = 0; c < 3; c++) {
        const diffuseWash = fill[c] * surf.base[c] * (1 - surf.metal) * (0.18 * nightW * surf.coat)
        outLit[c] = Math.max(outLit[c] - Math.min(diffuseWash, outLit[c] * 0.25), 0)
      }
    }
  }
  return [Math.max(outLit[0], 0), Math.max(outLit[1], 0), Math.max(outLit[2], 0)]
}

// ── 1. WGSL composition, Dawn probe anchors, pinned shader invariants & hygiene ──
{
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_PAINT_WGSL), 'SCULPTED_CAR_COLOR_WGSL embeds VEHICLE_PBR_PAINT_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('paintFlake3D'), false, 'shadow shader must not pull in fragment paint hooks')
  assert.equal(VEHICLE_PBR_PAINT_WGSL.includes('`'), false, 'WGSL must contain zero backticks')
  assert.equal(VEHICLE_PBR_PAINT_WGSL.includes('discard'), false, 'paint hooks must contain zero discard statements')

  // Verify uniform-CF Dawn probe anchors and composed substitution integrity.
  assert.ok(VEHICLE_PBR_PAINT_WGSL.includes('var slope = vec2f(0.0);'), 'keeps Dawn uniform-CF probe anchor in vehiclePbrPaintNormalSlope')
  assert.ok(VEHICLE_PBR_PAINT_WGSL.includes('return surf;'), 'keeps Dawn uniform-CF probe anchor in vehiclePbrPaintSurface')
  assert.ok(VEHICLE_PBR_PAINT_WGSL.includes('return baseLit;'), 'keeps Dawn uniform-CF probe anchor in vehiclePbrPaintRadiance')
  const probePaint = VEHICLE_PBR_PAINT_WGSL
    .replace('var slope = vec2f(0.0);', 'var slope = fwidth(panel) * 0.0;')
    .replace('return surf;', 'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.rough = clamp(s.rough + duv.x * 0.0 + t.a * 0.0, 0.055, 1.0); return s;')
    .replace('return baseLit;', 'let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); return baseLit + vec3f(duv.x * 0.0 + t.r * 0.0);')
  const probedComposed = composeSculptedCarShaders({ paint: probePaint })
  assert.ok(probedComposed.color.includes('var slope = fwidth(panel) * 0.0;'), 'composed probe injects fwidth(panel)')
  assert.ok(probedComposed.color.includes('textureSample(albedoTex, albedoSampler, in.uv)'), 'composed probe injects uniform-CF textureSample')

  // Verify single-exit invariant across all functions in VEHICLE_PBR_PAINT_WGSL (WebKit Metal AGX compile hygiene).
  const paintFns = [
    'paintHash3',
    'paintPeelGrad',
    'paintFlake3D',
    'paintFlakeNormal',
    'paintMicroSwirl',
    'paintSilver',
    'paintDecodeFinish',
    'vehiclePbrPaintNormalSlope',
    'vehiclePbrPaintSurface',
    'vehiclePbrPaintRadiance',
  ]
  const bodies = Object.fromEntries(paintFns.map((fn) => [fn, extractFnBody(VEHICLE_PBR_PAINT_WGSL, fn)]))
  for (const fn of paintFns) {
    const returns = bodies[fn].match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must stay single-exit (found ${returns.length} returns)`)
  }

  // Pin critical WGSL invariants directly in each function body so mutations to masking, AO ratio,
  // energy caps, Nyquist AA fades, bone-space flake lock, or solid-paint skip fail immediately.
  assert.ok(bodies.vehiclePbrPaintNormalSlope.includes('m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001 && fSafe < 0.5'), 'normal slope must gate on exterior non-glass paint')
  assert.ok(bodies.vehiclePbrPaintNormalSlope.includes('let longAA = 1.0 - smoothstep(0.06, 0.28, fSafe);'), 'long-wave orange peel AA fade pinned')
  assert.ok(bodies.vehiclePbrPaintNormalSlope.includes('let fineAA = 1.0 - smoothstep(0.025, 0.13, fSafe);'), 'fine-wave orange peel AA fade pinned')
  assert.ok(bodies.paintMicroSwirl.includes('let aa = 1.0 - smoothstep(0.04, 0.22, fSafe);'), 'micro-swirl AA fade pinned')
  assert.ok(bodies.paintDecodeFinish.includes('let finishOn = paintFinish.w > 0.5 && repaintW > 0.001;'), 'finish override must require repaintW > 0.001')
  assert.ok(bodies.paintDecodeFinish.includes('let metalGate = smoothstep(0.05, 0.20, surf.metal);'), 'stock metallic flake gate pinned')
  assert.ok(bodies.paintDecodeFinish.includes('let flake = select(stockFlake, mix(stockFlake, overrideFlake, repaintW), finishOn);'), 'flake override must blend by repaintW')

  assert.ok(bodies.vehiclePbrPaintSurface.includes('let isPaint = m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001;'), 'surface hook must gate on exterior non-glass paint')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('if (repaintW > 0.001)'), 'repaint color must no-op when paintColor.a <= 0')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('let rawRef = select(texRef, m.extra0.y, m.extra0.y > 0.002);'), 'repaint must honor m.extra0.y refLum override')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('clamp(srcLum / max(rawRef, 0.002), 0.18, 1.35)'), 'repaint must preserve baked AO/shading luminance ratio')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('let finishBlend = repaintW;'), 'finish override blend must follow repaintW')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('let coatAbsorb = pow(clamp(clearTint, vec3f(0.20), vec3f(1.0)), vec3f(beerPath));'), 'Beer-Lambert absorption must stay energy-conserving <= 1')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('let grazingMul = clamp(vec3f(0.46, 0.48, 0.55) + 0.30 * min(baseRgb, vec3f(1.0)), vec3f(0.0), vec3f(0.88));'), 'metallic flop must stay energy-conserving <= 1')
  assert.ok(bodies.paintSilver.includes('return smoothstep(0.6, 0.95, coat) * (1.0 - smoothstep(0.12, 0.26, sat)) * smoothstep(0.10, 0.24, top) * mix(0.62, 0.30, smoothstep(0.58, 0.82, top));'), 'silver flake share pinned to the mirror below')
  assert.ok(bodies.vehiclePbrPaintSurface.includes('outSurf.f0 = mix(vec3f(outSurf.spec), baseRgb, outSurf.metal);'), 'surface hook must recompute f0')

  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let isPaint = m.flags.x > 0.5 && m.flags.y < 0.5 && m.optics.y <= 0.001;'), 'radiance hook must gate on exterior non-glass paint')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes(`let flakeFreq = ${VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells.toFixed(1)};`), 'flake frequency pinned to spec')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes(`let flakeAA = 1.0 - smoothstep(${VEHICLE_PBR_PAINT_SPEC.flakeAaStartCellFw}, ${VEHICLE_PBR_PAINT_SPEC.flakeAaEndCellFw}, cellFw);`), 'flake Nyquist AA fade pinned to spec')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let flakeAlpha = mix(0.075, 0.24, smoothstep(0.15, 0.95, cellFw));'), 'flake roughness ramp pinned to Nyquist 0.95')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes(`let ndf = min(a2 / max(PI * denom * denom, 1e-5), ${VEHICLE_PBR_PAINT_SPEC.maxFlakeNdf.toFixed(1)});`), 'flake sun NDF cap pinned <= 12')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let skyLobe = min(a2 / max(PI * denomSky * denomSky, 1e-5), 4.0);'), 'flake env lobe cap pinned <= 4')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let localNRaw = (vec4f(surf.n, 0.0) * pose).xyz;'), 'flake tilt must transform surface normal into bone space')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let flakeNRaw = (pose * vec4f(flakeLocalN, 0.0)).xyz;'), 'flake tilt must transform perturbed normal back to world space')
  assert.ok(bodies.vehiclePbrPaintRadiance.includes('let repaintW = clamp(sculptedPose[in.car].paintColor.a, 0.0, 1.0);'), 'radiance hook must read repaintW for finish blending')

  // Verify settled Early-Z entry points remain zero-discard after composition.
  const composed = composeSculptedCarShaders()
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_glass_vel_react', 'fs_sculpted_aux']) {
    assert.equal(extractFnBody(composed.color, fn).includes('discard'), false, `settled entry point ${fn} must remain zero-discard`)
  }

  // Step 1 specular stability checks: Kaplanyan-Hill specular AA variance and roughness-aware clearcoat IBL Fresnel.
  assert.ok(
    composed.color.includes('let variance = min(0.015, (dot(dx, dx) + dot(dy, dy)) * 0.12);'),
    'sculptedLitCore must apply Kaplanyan-Hill geometric specular AA variance (scale 0.12, cap 0.015)',
  )
  assert.ok(
    composed.color.includes('let clearF = schlickRoughF(nv, vec3f(0.04), surf.coatR).r * surf.coat;'),
    'clearcoat IBL Fresnel must use roughness-aware schlickRoughF',
  )
  assert.ok(
    bodies.vehiclePbrPaintRadiance.includes('let clearF = schlickRoughF(litEnv.nv, vec3f(0.04), surf.coatR).r * surf.coat;'),
    'vehiclePbrPaintRadiance clearF must use roughness-aware schlickRoughF',
  )
  assert.ok(
    schlickRoughF(0.05, 0.04, 0.75) < schlickRoughF(0.05, 0.04, 0.065) * 0.35,
    'rough clearcoat must strongly damp grazing IBL Fresnel vs glossy clearcoat',
  )

  // Verify zero WGSL reserved keywords used as variable or parameter identifiers.
  const reserved = ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from']
  for (const word of reserved) {
    const declRe = new RegExp(`\\b(?:let|var)\\s+${word}\\b|\\b${word}\\s*:`)
    assert.equal(declRe.test(VEHICLE_PBR_PAINT_WGSL), false, `WGSL must not declare reserved identifier "${word}"`)
  }

  // Verify vehicle-agnostic hygiene.
  const paintSrc = readFileSync(new URL('../page/vehicle-pbr-paint.ts', import.meta.url), 'utf8')
  const banned = ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi_3', 'VLR', 'VD.I', '37.46512555']
  for (const tok of banned) {
    assert.equal(paintSrc.includes(tok), false, `vehicle-pbr-paint.ts must remain vehicle-agnostic (found "${tok}")`)
  }
  ok('WGSL composition, single-exit hooks, pinned shader invariants, Dawn anchors & hygiene')
}

// ── 2. Zero pipeline-registry-lint violations ────────────────────────────────
{
  for (const rel of ['engine/page/vehicle-pbr-paint.ts', 'engine/page/vehicle-pbr-compose.ts']) {
    const src = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    const violations = lintSource(rel, src)
    assert.equal(violations.length, 0, `${rel} must have 0 pipeline-registry-lint violations (got ${JSON.stringify(violations)})`)
  }
  ok('0 pipeline-registry-lint violations (deterministic WGSL)')
}

// ── 3. 3D Voronoi continuity, pole-safe ONB, car-locked yaw & view sparkle ───
{
  const freq = VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells
  for (let axis = 0; axis < 3; axis++) {
    for (let k = -4; k <= 6; k++) {
      const boundary = (k + 0.5) / freq
      for (let t = 0; t < 16; t++) {
        const a = [0.37 * t - 2.1, 0.23 * t + 0.4, -0.19 * t + 1.1]
        const b = [...a]
        a[axis] = boundary - 1e-5
        b[axis] = boundary + 1e-5
        const fa = paintFlake3D(a, freq)
        const fb = paintFlake3D(b, freq)
        assert.ok(Number.isFinite(fa.dist) && Number.isFinite(fb.dist), 'flake distance must be finite')
        if (Math.min(fa.dist, fb.dist) < 0.55) {
          assert.ok(Math.abs(fa.dist - fb.dist) < 1e-3, `3D Voronoi seam at axis=${axis} k=${k}: ${fa.dist} vs ${fb.dist}`)
          assert.ok(Math.abs(fa.seed - fb.seed) < 1e-6, `3D Voronoi cell ID popped across boundary at axis=${axis} k=${k}`)
        }
      }
    }
  }

  const testNormals = [
    [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0],
    norm3([1, 1, 1]), norm3([-0.3, 0.7, -0.65]), norm3([0.001, -0.001, -0.999999]),
  ]
  for (const n of testNormals) {
    for (const tilt of [[0, 0], [1, 0], [0, 1], [-0.7, 0.7], [0.5, -0.8]]) {
      const fn = paintFlakeNormal(n, tilt, 0.22)
      assert.ok(fn.every(Number.isFinite), `non-finite flake normal for n=${n}`)
      assert.ok(Math.abs(len3(fn) - 1) < 1e-5, `flake normal not unit length (${len3(fn)})`)
      assert.ok(dot3(fn, n) > 0.94, `flake normal tilted too far (dot=${dot3(fn, n)})`)
    }
  }

  // Verify bone-space yaw invariance: rotating car, camera, and sun by 90 deg yaw produces identical sparkle.
  const metallicMat = {
    albedo: [0.85, 0.68, 0.08, 1],
    mr: [0.24, 0.65, 1.0, 0.04],
    optics: [0.04, 0.0, 0.0, 0.0],
    flags: [1, 0, 0, 0],
    extra0: [0, 0, 0, 0],
  }
  const baseSurf = {
    base: [0.85, 0.68, 0.08, 1],
    n: [0, 1, 0],
    rough: 0.24,
    metal: 0.65,
    coat: 1.0,
    coatR: 0.05,
    spec: 0.04,
    f0: [0.56, 0.45, 0.06],
    wear: 0,
    variance: 0,
  }
  let sparkleRest = null
  for (let i = 0; i < 400; i++) {
    const p = [1.2 + i * 0.017, 0.85, 0.4 + (i % 13) * 0.013]
    const f = paintFlake3D(p, freq)
    if (f.dist < 0.30 && f.seed > 0.82 && Math.hypot(f.tilt[0], f.tilt[1]) > 0.25) {
      sparkleRest = p
      break
    }
  }
  assert.ok(sparkleRest, 'must find an active metallic flake cell in 3D rest space')
  const fHit = paintFlake3D(sparkleRest, freq)
  const flakeN0 = paintFlakeNormal([0, 1, 0], fHit.tilt, 0.22)
  const yaw = Math.PI * 0.5
  const flakeN90 = rotateYawY(flakeN0, yaw)
  const litYaw0 = evalPaintRadiance({
    m: metallicMat, surf: baseSurf, fw: 0.02, restPos: sparkleRest,
    v: flakeN0, h: flakeN0, nv: dot3([0, 1, 0], flakeN0), nl: 0.9,
    sunlight: [3.2, 3.0, 2.8], sky: [0.5, 0.6, 0.8], lacquer: [0.7, 0.8, 1.0],
    baseLit: [0.4, 0.35, 0.1], yawRad: 0,
  })
  const litYaw90 = evalPaintRadiance({
    m: metallicMat, surf: baseSurf, fw: 0.02, restPos: sparkleRest,
    v: flakeN90, h: flakeN90, nv: dot3([0, 1, 0], flakeN90), nl: 0.9,
    sunlight: [3.2, 3.0, 2.8], sky: [0.5, 0.6, 0.8], lacquer: [0.7, 0.8, 1.0],
    baseLit: [0.4, 0.35, 0.1], yawRad: yaw,
  })
  assert.ok(Math.abs(luma(litYaw0) - luma(litYaw90)) < 1e-5, `bone-space flake tilt must be yaw-invariant (${luma(litYaw0)} vs ${luma(litYaw90)})`)

  const litOffAxis = evalPaintRadiance({
    m: metallicMat, surf: baseSurf, fw: 0.02, restPos: sparkleRest,
    v: [0, 1, 0], h: norm3([0.65, 0.6, 0.45]), nv: 1.0, nl: 0.9,
    sunlight: [3.2, 3.0, 2.8], sky: [0.5, 0.6, 0.8], lacquer: [0.7, 0.8, 1.0],
    baseLit: [0.4, 0.35, 0.1],
  })
  assert.ok(luma(litYaw0) > luma(litOffAxis) + 0.25, `aligned flake sparkle (${luma(litYaw0).toFixed(3)}) must clearly beat off-axis (${luma(litOffAxis).toFixed(3)})`)
  assert.ok(luma(litYaw0) < 12.0, `aligned flake sparkle (${luma(litYaw0).toFixed(3)}) must stay bounded`)
  ok('3D Voronoi continuity, pole-safe ONB, yaw-locked bone-space flake tilt & view sparkle')
}

// ── 4. Nyquist AA fade monotonicity across flakes, orange peel & micro-swirl ──
{
  const steps = 200
  let prevFlakeAA = Infinity
  let prevPeelLongAA = Infinity
  let prevPeelFineAA = Infinity
  let prevSwirlAA = Infinity
  let prevSparkleExcess = Infinity
  let prevPeelMag = Infinity
  let prevSwirlAbs = Infinity

  const freq = VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells
  const metallicMat = {
    albedo: [0.85, 0.68, 0.08, 1],
    mr: [0.24, 0.65, 1.0, 0.04],
    optics: [0.04, 0.0, 0.0, 0.0],
    flags: [1, 0, 0, 0],
    extra0: [0, 0, 0, 0],
  }
  const baseSurf = {
    base: [0.85, 0.68, 0.08, 1],
    n: [0, 1, 0],
    rough: 0.24,
    metal: 0.65,
    coat: 1.0,
    coatR: 0.05,
    spec: 0.04,
    f0: [0.56, 0.45, 0.06],
    wear: 0,
    variance: 0,
  }
  let probeRest = [1.0, 0.5, 0.5]
  for (let i = 0; i < 400; i++) {
    const p = [0.5 + i * 0.019, 0.72, 0.31 + (i % 7) * 0.011]
    const f = paintFlake3D(p, freq)
    if (f.dist < 0.25 && f.seed > 0.85) { probeRest = p; break }
  }
  const flakeN = paintFlakeNormal([0, 1, 0], paintFlake3D(probeRest, freq).tilt, 0.22)
  const panelPt = [3.17, 1.43]
  const swirlPt = [2.12, 1.88, 0.94]

  for (let i = 0; i <= steps; i++) {
    const fw = 0.005 + (i / steps) * 0.995
    const flakeAA = 1 - smoothstep(VEHICLE_PBR_PAINT_SPEC.flakeAaStartCellFw, VEHICLE_PBR_PAINT_SPEC.flakeAaEndCellFw, fw * freq)
    const peelLongAA = 1 - smoothstep(VEHICLE_PBR_PAINT_SPEC.peelLongAaStartFw, VEHICLE_PBR_PAINT_SPEC.peelLongAaEndFw, fw)
    const peelFineAA = 1 - smoothstep(VEHICLE_PBR_PAINT_SPEC.peelFineAaStartFw, VEHICLE_PBR_PAINT_SPEC.peelFineAaEndFw, fw)
    const swirlAA = 1 - smoothstep(VEHICLE_PBR_PAINT_SPEC.swirlAaStartFw, VEHICLE_PBR_PAINT_SPEC.swirlAaEndFw, fw)

    assert.ok(flakeAA <= prevFlakeAA + 1e-12, `flakeAA not monotonic at fw=${fw}`)
    assert.ok(peelLongAA <= prevPeelLongAA + 1e-12, `peelLongAA not monotonic at fw=${fw}`)
    assert.ok(peelFineAA <= prevPeelFineAA + 1e-12, `peelFineAA not monotonic at fw=${fw}`)
    assert.ok(swirlAA <= prevSwirlAA + 1e-12, `swirlAA not monotonic at fw=${fw}`)
    prevFlakeAA = flakeAA
    prevPeelLongAA = peelLongAA
    prevPeelFineAA = peelFineAA
    prevSwirlAA = swirlAA

    if (fw <= 0.028) assert.equal(flakeAA, 1)
    // Nyquist cap: fully faded by 0.95 flake cells/pixel (fw >= 0.095) to eliminate TAA shimmer.
    if (fw >= 0.095) assert.equal(flakeAA, 0)
    if (fw >= 0.28) assert.equal(peelLongAA, 0)
    if (fw >= 0.13) assert.equal(peelFineAA, 0)
    if (fw >= 0.22) assert.equal(swirlAA, 0)

    const litWith = evalPaintRadiance({
      m: metallicMat, surf: baseSurf, fw, restPos: probeRest,
      v: flakeN, h: flakeN, nv: dot3([0, 1, 0], flakeN), nl: 0.9,
      sunlight: [3.0, 3.0, 3.0], sky: [0.4, 0.5, 0.6], lacquer: [0.0, 0.0, 0.0],
      baseLit: [0.3, 0.3, 0.3],
    })
    const excess = luma(litWith) - luma([0.3, 0.3, 0.3])
    assert.ok(excess <= prevSparkleExcess + 1e-6, `flake sparkle excess must decay monotonically with fw (fw=${fw})`)
    prevSparkleExcess = excess
    if (fw >= 0.095) assert.ok(Math.abs(excess) < 1e-9, `flake sparkle must reach exact 0 by Nyquist fw=${fw}`)

    const slope = evalNormalSlope(panelPt, fw, metallicMat)
    const peelMag = Math.hypot(slope[0], slope[1])
    if (fw >= 0.28) assert.equal(peelMag, 0, `orange peel must reach exact 0 at fw=${fw}`)
    if (fw >= 0.13) assert.ok(peelMag <= prevPeelMag + 1e-9, 'orange peel must decay monotonically for fw >= 0.13')
    prevPeelMag = peelMag

    const swAbs = Math.abs(paintMicroSwirl(swirlPt, fw))
    assert.ok(swAbs <= prevSwirlAbs + 1e-9, 'micro-swirl magnitude must decay monotonically with fw')
    assert.ok(swAbs <= 0.02, `micro-swirl roughness delta must remain subtle (${swAbs})`)
    if (fw >= 0.22) assert.equal(swAbs, 0, `micro-swirl must reach exact 0 at fw=${fw}`)
    prevSwirlAbs = swAbs
  }
  ok('Nyquist AA fade monotonicity across micro-flakes (<= 0.95 cells/px), orange peel & micro-swirl')
}

// ── 5. Energy-conservation, solid-paint flake skip & no-NaN invariants ───────
{
  const baseCases = [
    [0, 0, 0],
    [0.012, 0.012, 0.014],
    [0.85, 0.68, 0.08],
    [0.75, 0.04, 0.03],
    [0.06, 0.22, 0.80],
    [1.0, 1.0, 1.0],
  ]
  const nvs = [0.001, 0.05, 0.2, 0.5, 0.8, 1.0]
  const fws = [-0.5, 0.0, 0.02, 0.06, 0.12, 1.5]
  const finishList = [
    [0, 0, 0, 0],
    [HUSK_PAINT_FINISHES.solidGloss.roughness, HUSK_PAINT_FINISHES.solidGloss.metallic, HUSK_PAINT_FINISHES.solidGloss.clearcoat, 1.0],
    [HUSK_PAINT_FINISHES.metallicFlake.roughness, HUSK_PAINT_FINISHES.metallicFlake.metallic, HUSK_PAINT_FINISHES.metallicFlake.clearcoat, 1.75],
    [HUSK_PAINT_FINISHES.pearlFlake.roughness, HUSK_PAINT_FINISHES.pearlFlake.metallic, HUSK_PAINT_FINISHES.pearlFlake.clearcoat, 3.90],
    [HUSK_PAINT_FINISHES.satinWrap.roughness, HUSK_PAINT_FINISHES.satinWrap.metallic, HUSK_PAINT_FINISHES.satinWrap.clearcoat, 1.15],
    [HUSK_PAINT_FINISHES.matteWrap.roughness, HUSK_PAINT_FINISHES.matteWrap.metallic, HUSK_PAINT_FINISHES.matteWrap.clearcoat, 1.0],
  ]

  for (const base of baseCases) {
    const m = {
      albedo: [...base, 1],
      mr: [0.28, 0.55, 1.0, 0.03],
      optics: [0.04, 0.0, 0.0, 0.0],
      flags: [1, 0, 0, 0],
      extra0: [0, 0, 0, 0],
    }
    const surf0 = {
      base: [...base, 1],
      n: [0, 1, 0],
      rough: 0.28,
      metal: 0.55,
      coat: 1.0,
      coatR: 0.065,
      spec: 0.04,
      f0: [mix(0.04, base[0], 0.55), mix(0.04, base[1], 0.55), mix(0.04, base[2], 0.55)],
      wear: 0,
      variance: 0.0004,
    }
    for (const fin of finishList) {
      const pWeight = fin[3] > 0.5 ? 1.0 : 0.0
      for (const nv of nvs) {
        for (const fw of fws) {
          const out = evalPaintSurface({
            m, surf: surf0, fw, nv, restPos: [1.3, 0.9, -0.4],
            paintColor: [...base, pWeight], paintFinish: fin,
          })
          assert.ok(out.base.every(Number.isFinite), 'base must stay finite')
          assert.ok(out.f0.every(Number.isFinite), 'f0 must stay finite')
          assert.ok(Number.isFinite(out.rough) && out.rough >= 0.045 && out.rough <= 1.0)
          assert.ok(Number.isFinite(out.coatR) && out.coatR >= 0.045 && out.coatR <= 1.0)
          assert.ok(Number.isFinite(out.metal) && out.metal >= 0 && out.metal <= 1.0)
          assert.ok(Number.isFinite(out.coat) && out.coat >= 0 && out.coat <= 1.0)
          if (fin[3] < 3.0) {
            for (let c = 0; c < 3; c++) {
              assert.ok(out.base[c] >= 0 && out.base[c] <= base[c] + 1e-5, `energy amplified on channel ${c}: ${out.base[c]} > ${base[c]}`)
            }
          }
          assert.ok(schlickF(nv, 0.046) * out.coat <= 1.0 + 1e-6, 'clearcoat Fresnel exceeded 1.0')
          assert.ok(schlickF(nv, 0.046) >= schlickF(nv, 0.04) - 1e-9, 'clearcoat polish delta must be non-negative')

          const lit = evalPaintRadiance({
            m, surf: out, fw, restPos: [1.3, 0.9, -0.4],
            v: norm3([Math.sqrt(Math.max(0, 1 - nv * nv)), nv, 0]),
            h: norm3([0.2, 0.95, 0.15]), nv, nl: 0.7,
            sunlight: [3.0, 2.8, 2.5], sky: [0.4, 0.5, 0.7], lacquer: [0.6, 0.7, 0.9],
            baseLit: [0.3, 0.3, 0.3], nightW: nv < 0.2 ? 0.9 : 0.0,
            paintColorA: pWeight, paintFinish: fin,
          })
          assert.ok(lit.every((x) => Number.isFinite(x) && x >= 0), `non-finite or negative radiance: ${lit}`)
        }
      }
    }
  }

  // Solid urethane with small residual metallic (e.g. 0.018 <= 0.05) produces zero stock flakes.
  const solidResidualMat = { albedo: [0.85, 0.68, 0.08, 1], mr: [0.16, 0.018, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
  const solidResidualSurf = { base: [0.85, 0.68, 0.08, 1], n: [0, 1, 0], rough: 0.16, metal: 0.018, coat: 1.0, coatR: 0.05, spec: 0.04, f0: [0.05, 0.05, 0.04], wear: 0, variance: 0 }
  assert.equal(decodeFinish(solidResidualMat, solidResidualSurf, [0, 0, 0, 0], 0).flake, 0, 'solid urethane with metal <= 0.05 must skip stock flakes')

  // Beer-Lambert clearcoat absorption deepens saturation at grazing angles while remaining neutral face-on.
  const solidYellowMat = { albedo: [0.85, 0.68, 0.08, 1], mr: [0.16, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
  const solidYellowSurf = { base: [0.85, 0.68, 0.08, 1], n: [0, 1, 0], rough: 0.16, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const faceOn = evalPaintSurface({ m: solidYellowMat, surf: solidYellowSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0] })
  const grazing = evalPaintSurface({ m: solidYellowMat, surf: solidYellowSurf, fw: 0.3, nv: 0.08, restPos: [0, 1, 0] })
  assert.ok(Math.abs(faceOn.base[0] - 0.85) < 1e-6 && Math.abs(faceOn.base[2] - 0.08) < 1e-6, 'face-on clearcoat absorption must be neutral')
  assert.ok(grazing.base[2] / grazing.base[0] < faceOn.base[2] / faceOn.base[0], 'grazing clearcoat absorption must deepen chromatic saturation')
  assert.ok(grazing.base[0] <= faceOn.base[0] + 1e-6, 'grazing clearcoat absorption must conserve energy')
  ok('energy conservation, Beer-Lambert depth, solid-paint flake skip & no-NaN invariants')
}

// ── 6. Per-instance HuskPaintOverride masking, partial weights & AO ratios ───
{
  const buf = new Float32Array(SCULPTED_POSE_WORDS)
  const cp = SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET
  const fp = SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET

  writeSculptedPaintOverride(buf, 0, null)
  assert.deepEqual(Array.from(buf.subarray(cp, cp + 4)), [0, 0, 0, 0])
  assert.deepEqual(Array.from(buf.subarray(fp, fp + 4)), [0, 0, 0, 0])

  const crimson = [0.68, 0.04, 0.03]
  writeSculptedPaintOverride(buf, 0, {
    color: crimson,
    weight: 1,
    finish: HUSK_PAINT_FINISHES.metallicFlake,
  })
  const paintColor = Array.from(buf.subarray(cp, cp + 4))
  const paintFinish = Array.from(buf.subarray(fp, fp + 4))
  assert.equal(paintColor[3], 1)
  assert.ok(Math.abs(paintFinish[3] - 1.75) < 1e-5)

  // Non-paint materials (stripes/trim/emblems/shutlines, cabin, glass) MUST be bit-exact untouched.
  const nonPaintMaterials = [
    { label: 'stripe/trim/emblem/shutline', flags: [0, 0, 0, 0], optics: [0.04, 0.0, 0, 0] },
    { label: 'interior cabin', flags: [1, 1, 0, 0], optics: [0.04, 0.0, 0, 0] },
    { label: 'solar glass', flags: [0, 0, 0, 1], optics: [0.04, 0.85, 0, 0] },
    { label: 'misflagged transmissive glass', flags: [1, 0, 0, 1], optics: [0.04, 0.75, 0, 0] },
  ]
  for (const np of nonPaintMaterials) {
    const m = { albedo: [0.2, 0.25, 0.3, 1], mr: [0.35, 0.1, 0.8, 0.05], optics: np.optics, flags: np.flags, extra0: [0, 0, 0, 0] }
    const surf = { base: [0.2, 0.25, 0.3, 1], n: [0, 1, 0], rough: 0.35, metal: 0.1, coat: 0.8, coatR: 0.065, spec: 0.04, f0: [0.056, 0.061, 0.066], wear: 0, variance: 0 }
    assert.deepEqual(evalNormalSlope([1.5, 2.3], 0.05, m), [0, 0], `${np.label} must have zero orange-peel slope`)
    const surfOut = evalPaintSurface({ m, surf, fw: 0.05, nv: 0.6, restPos: [1, 1, 1], paintColor, paintFinish })
    assert.deepEqual(surfOut.base, surf.base, `${np.label} albedo must stay untouched`)
    assert.equal(surfOut.rough, surf.rough, `${np.label} roughness must stay untouched`)
    assert.equal(surfOut.metal, surf.metal, `${np.label} metallic must stay untouched`)
    assert.equal(surfOut.coat, surf.coat, `${np.label} clearcoat must stay untouched`)
    assert.deepEqual(surfOut.f0, surf.f0, `${np.label} f0 must stay untouched`)
    const radOut = evalPaintRadiance({
      m, surf: surfOut, fw: 0.05, restPos: [1, 1, 1],
      v: [0, 1, 0], h: [0, 1, 0], nv: 1, nl: 1,
      sunlight: [3, 3, 3], sky: [0.5, 0.5, 0.5], lacquer: [0.8, 0.8, 0.8],
      baseLit: [0.42, 0.31, 0.19], paintColorA: 1, paintFinish,
    })
    assert.deepEqual(radOut, [0.42, 0.31, 0.19], `${np.label} radiance must stay untouched`)
  }

  // paintColor.a == 0 must be a strict no-op on BOTH color AND finish even if paintFinish is non-zero!
  const stockSolidMat = { albedo: [0.12, 0.42, 0.72, 1], mr: [0.16, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
  const stockSolidSurf = { base: [0.12, 0.42, 0.72, 1], n: [0, 1, 0], rough: 0.16, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const noOpOut = evalPaintSurface({
    m: stockSolidMat, surf: stockSolidSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0],
    paintColor: [0.9, 0.1, 0.1, 0.0], paintFinish,
  })
  assert.ok(Math.abs(noOpOut.base[0] - 0.12) < 1e-6 && Math.abs(noOpOut.base[2] - 0.72) < 1e-6, 'paintColor.a == 0 must leave color untouched')
  assert.equal(noOpOut.metal, 0.0, 'paintColor.a == 0 must ignore paintFinish.metallic')
  assert.equal(noOpOut.rough, 0.16, 'paintColor.a == 0 must ignore paintFinish.roughness')
  assert.equal(decodeFinish(stockSolidMat, stockSolidSurf, paintFinish, 0).flake, 0, 'paintColor.a == 0 must ignore paintFinish.flake')
  assert.ok(Math.abs(decodeFinish(stockSolidMat, stockSolidSurf, paintFinish, 0.5).flake - 0.375) < 1e-5, 'partial paintColor.a = 0.5 must blend flake weight')

  // Baked AO / shading luminance ratio preservation across bright yellow AND dark obsidian stock paints.
  for (const [label, stockRgb] of [
    ['bright yellow base', [0.85, 0.68, 0.08]],
    ['dark obsidian base', [0.012, 0.012, 0.014]],
  ]) {
    const m = { albedo: [...stockRgb, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
    const openSurf = { base: [...stockRgb, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
    const aoHalfSurf = { ...openSurf, base: [stockRgb[0] * 0.5, stockRgb[1] * 0.5, stockRgb[2] * 0.5, 1] }
    const openRepaint = evalPaintSurface({ m, surf: openSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor, paintFinish })
    const aoRepaint = evalPaintSurface({ m, surf: aoHalfSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor, paintFinish })
    assert.ok(Math.abs(openRepaint.base[0] - crimson[0]) < 1e-4, `${label}: open panel R should match crimson`)
    assert.ok(Math.abs(luma(aoRepaint.base) / luma(openRepaint.base) - 0.5) < 1e-4, `${label}: 50% baked AO ratio must be preserved`)
    assert.ok(openRepaint.f0[0] > openRepaint.f0[2] * 5, 'metallic repaint must recompute f0 from repainted crimson')
  }

  // A silver car was the same matt grey whichever way its panels turned, like clay (#2574). Stock coats as shipped
  // (car-paint.ts): what a panel gives back when it mirrors the open sky, over what it gives when it mirrors the street.
  {
    const turn = (rgb, coat = 0.99) => {
      const surf = { base: [...rgb, 1], n: [0, 1, 0], rough: 0.35, metal: 0, coat, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
      const m = { ...stockSolidMat, albedo: [...rgb, 1] }
      const out = evalPaintSurface({ m, surf, fw: 0.3, nv: 1, restPos: [0, 1, 0], paintColor: [0, 0, 0, 0], paintFinish: [0, 0, 0, 0] })
      const seen = (mirrored) => 0.6 * luma(out.base) * (1 - out.metal) + luma(out.f0) * mirrored + 0.04 * coat * mirrored
      return { metal: out.metal, turn: seen(1) / seen(0.15) }
    }
    for (const [name, rgb, least] of [['silver', [0.299, 0.308, 0.328], 1.8], ['grey', [0.276, 0.278, 0.280], 1.8], ['white', [0.801, 0.812, 0.821], 1.35]]) {
      const { turn: t, metal } = turn(rgb)
      assert.ok(t >= least, `${name} paint must change as it turns from the street to the sky (${t.toFixed(2)} times, at least ${least}; flake ${metal.toFixed(2)})`)
    }
    for (const [name, rgb, coat] of [['red', [0.606, 0.182, 0.050]], ['blue', [0.108, 0.185, 0.401]], ['yellow', [0.715, 0.397, 0.057]], ['black', [0.03, 0.03, 0.032]], ['satin grey', [0.3, 0.3, 0.3], 0.4]]) {
      assert.equal(turn(rgb, coat).metal, 0, `${name} paint keeps its own finish`)
    }
  }

  // Texture-atlas car with dark trim/gutters (avgTexRgb = 0.2) and bright paint (0.6):
  // authored `m.extra0.y = 0.6` preserves AO = 1.0, 0.7, 0.5 cleanly without clamping to 1.35!
  const atlasMat = { albedo: [1, 1, 1, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0.6, 0, 0] }
  const atlasResults = [1.0, 0.7, 0.5].map((ao) => {
    const surf = { base: [0.6 * ao, 0.6 * ao, 0.6 * ao, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
    return evalPaintSurface({ m: atlasMat, surf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], avgTexRgb: [0.2, 0.2, 0.2], paintColor, paintFinish })
  })
  assert.ok(Math.abs(atlasResults[0].base[0] - crimson[0]) < 1e-4, 'atlas repaint with m.extra0.y preserves AO=1.0 target color')
  assert.ok(Math.abs(luma(atlasResults[1].base) / luma(atlasResults[0].base) - 0.7) < 1e-4, 'atlas repaint preserves AO=0.7 ratio')
  assert.ok(Math.abs(luma(atlasResults[2].base) / luma(atlasResults[0].base) - 0.5) < 1e-4, 'atlas repaint preserves AO=0.5 ratio')

  // Palette-atlas material (m.flags.z > 0.5) preserves vertex AO (in.color) cleanly.
  const palMat = { albedo: [1, 1, 1, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 1, 0], extra0: [0, 0, 0, 0] }
  const palSurf = { base: [0.1, 0.2, 0.3, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const palOpen = evalPaintSurface({ m: palMat, surf: palSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], inColor: [1, 1, 1], avgTexRgb: [0.9, 0.9, 0.9], paintColor, paintFinish })
  const palCrevice = evalPaintSurface({ m: palMat, surf: palSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], inColor: [0.4, 0.4, 0.4], avgTexRgb: [0.9, 0.9, 0.9], paintColor, paintFinish })
  assert.ok(Math.abs(luma(palCrevice.base) / luma(palOpen.base) - 0.4) < 1e-4, 'palette-atlas repaint preserves vertex AO ratio')

  ok('per-instance HuskPaintOverride masking, partial-weight finish blend, m.extra0.y & AO preservation')
}

// ── 7. Optional real Dawn WebGPU execution of unmodified VEHICLE_PBR_PAINT_WGSL ──
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-pbr-paint-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle PBR Paint GPU Readback</title>',
    }))
    await page.goto(harnessUrl)

    // Pick an active sparkling 3D flake coordinate and its aligned half-vector so GPU cases 8, 14 & 15
    // exercise a bright non-trivial metallic flake peak (not a dark between-flake gap).
    let gpuSparkleRest = [1.285, 0.85, 0.465]
    let gpuFlakeN0 = [0, 1, 0]
    for (let i = 0; i < 400; i++) {
      const p = [1.2 + i * 0.017, 0.85, 0.4 + (i % 13) * 0.013]
      const f = paintFlake3D(p, VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells)
      if (f.dist < 0.25 && f.seed > 0.85 && Math.hypot(f.tilt[0], f.tilt[1]) > 0.25) {
        gpuSparkleRest = p
        gpuFlakeN0 = paintFlakeNormal([0, 1, 0], f.tilt, 0.22)
        break
      }
    }
    const gpuFlakeN90 = rotateYawY(gpuFlakeN0, Math.PI * 0.5)

    const gpuReport = await page.evaluate(async ({ gpuSparkleRest, gpuFlakeN0, gpuFlakeN90 }) => {
      const [
        { openGpu },
        { LIT_INSTANCED_SHADER_WGSL },
        { HUSK_WORLD_WGSL },
        { SCULPTED_POSE_WGSL, SCULPTED_MATERIAL_WGSL },
        { VEHICLE_PBR_PAINT_WGSL },
        { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS },
        { defaultWorkbenchKnobs, packWorkbenchKnobs, WORKBENCH_KNOBS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { LIT_WORDS },
        { GLOBALS_BYTES },
        { HUSK_ENV_WORDS },
        { LOCAL_LIGHTS_BYTES },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/husk-view.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-pbr-paint.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/tube-lights.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/march.ts'),
        import('/page/husk-materials.ts'),
        import('/page/lights.ts'),
      ])

      const { device } = await openGpu()
      // Build a real WebGPU fragment harness embedding the UNMODIFIED VEHICLE_PBR_PAINT_WGSL.
      // Draws 16 test quads (each 4x4 pixels across a 64x4 rgba32float target) so hardware dpdx/dpdy
      // computes the exact per-case rest-space footprint `fw`!
      const CASE_COUNT = 16
      const W = CASE_COUNT * 4
      const H = 4

      const harnessWgsl = /* wgsl */ `
${LIT_INSTANCED_SHADER_WGSL}
${HUSK_WORLD_WGSL}
${SCULPTED_POSE_WGSL}
${SCULPTED_MATERIAL_WGSL}
struct SculptedModelParams {
  scale: vec4f, gearShift: vec4f, glyphUv: vec4f,
  displayOrigin: vec4f, displayPlane: vec4f, displayBounds: vec4f, displayColor: vec4f,
}
@group(0) @binding(15) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(16) var<storage, read> sculptedFinish: array<SculptedMaterial>;
@group(0) @binding(17) var emissiveTex: texture_2d<f32>;
@group(0) @binding(18) var coatRoughTex: texture_2d<f32>;
@group(0) @binding(19) var sheenTex: texture_2d<f32>;
@group(0) @binding(20) var paletteSampler: sampler;
@group(0) @binding(21) var<uniform> modelParams: SculptedModelParams;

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
  base: vec4f, n: vec3f, rough: f32, metal: f32, coat: f32, coatR: f32,
  spec: f32, f0: vec3f, pile: vec3f, emissive: vec3f, ao: f32, aniso: f32, wear: f32, variance: f32,
}
struct SculptedLighting {
  v: vec3f, l: vec3f, h: vec3f, r: vec3f, nv: f32, nl: f32, nh: f32, vh: f32,
  seen: f32, studio: f32, solar: vec3f, sunlight: vec3f, ambient: vec3f,
  fill: vec3f, sky: vec3f, lacquer: vec3f, exposure: f32, reflGain: f32,
}
${VEHICLE_PBR_PAINT_WGSL}

struct ProbeCase {
  restBase: vec4f, // xyz: rest origin, w: fw step per pixel
  surfBase: vec4f, // rgba
  surfParams: vec4f, // rough, metal, coat, coatR
  viewDir: vec4f,  // xyz: v, w: matIdx
  halfDir: vec4f,  // xyz: h, w: carIdx
  extra: vec4f,    // x: nl, y: baseLitScale, z: lacquerScale, w: sunScale
}
@group(2) @binding(0) var<storage, read> cases: array<ProbeCase>;

struct ProbeV {
  @builtin(position) pos: vec4f,
  @location(0) rest: vec3f,
  @location(1) @interpolate(flat) caseIdx: u32,
}

@vertex fn vs_probe(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> ProbeV {
  let c = cases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let ndcX = mix(x0, x1, qx);
  let ndcY = mix(-1.0, 1.0, qy);
  // Span 4 pixels across X and Y so dpdx(rest).x == fw and dpdy(rest).y == fw!
  let rest = c.restBase.xyz + vec3f(qx * 4.0 * c.restBase.w, 0.0, qy * 4.0 * c.restBase.w);
  return ProbeV(vec4f(ndcX, ndcY, 0.0, 1.0), rest, inst);
}

struct ProbeOut {
  @location(0) a: vec4f,
  @location(1) b: vec4f,
}

@fragment fn fs_probe(pv: ProbeV) -> ProbeOut {
  let c = cases[pv.caseIdx];
  let matIdx = u32(c.viewDir.w + 0.5);
  let carIdx = u32(c.halfDir.w + 0.5);
  let m = sculptedFinish[matIdx];
  let fw = max(length(dpdx(pv.rest)), length(dpdy(pv.rest)));
  let n = vec3f(0.0, 1.0, 0.0);
  let v = normalize(c.viewDir.xyz);
  let h = normalize(c.halfDir.xyz);
  let inV = SculptedV(
    pv.pos,
    u.eye.xyz - v * 2.0,
    n,
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    vec4u(0u, matIdx, 0u, 0u),
    vec4f(0.0),
    vec4f(0.0),
    pv.rest,
    carIdx,
    0.0,
  );
  let slope = vehiclePbrPaintNormalSlope(pv.rest.xz, fw, m, vec4f(0.0));
  let surf0 = SculptedSurface(
    c.surfBase,
    n,
    c.surfParams.x,
    c.surfParams.y,
    c.surfParams.z,
    c.surfParams.w,
    0.04,
    mix(vec3f(0.04), c.surfBase.rgb, c.surfParams.y),
    vec3f(0.0),
    vec3f(0.0),
    1.0,
    0.0,
    0.0,
    0.0,
  );
  let surf1 = vehiclePbrPaintSurface(
    inV, m, surf0, fw,
    sculptedPose[carIdx].paintColor,
    sculptedPose[carIdx].paintFinish,
  );
  let nv = clamp(dot(surf1.n, v), 0.001, 1.0);
  let litEnvState = SculptedLighting(
    v,
    vec3f(0.0, 1.0, 0.0),
    h,
    reflect(-v, surf1.n),
    nv,
    c.extra.x,
    clamp(dot(surf1.n, h), 0.0, 1.0),
    clamp(dot(v, h), 0.0, 1.0),
    1.0,
    1.0,
    vec3f(3.0) * c.extra.w,
    vec3f(3.0) * c.extra.w,
    vec3f(0.3),
    vec3f(0.25),
    vec3f(0.5) * c.extra.z,
    vec3f(0.8) * c.extra.z,
    1.0,
    1.0,
  );
  let outLit = vehiclePbrPaintRadiance(
    inV, m, surf1, litEnvState,
    vec3f(c.extra.y),
    sculptedPose[carIdx].paintFinish,
  );
  let bottom = pv.pos.y >= 2.0;
  return ProbeOut(
    select(vec4f(surf1.base.rgb, surf1.coatR), vec4f(surf1.f0, surf1.metal), bottom),
    select(vec4f(outLit, length(slope)), vec4f(surf1.rough, surf1.coat, fw, 0.0), bottom),
  );
}
`
      const mod = device.createShaderModule({ code: harnessWgsl })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error')
      if (errs.length) {
        return { compileErrors: errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`) }
      }

      const pipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_probe' },
        fragment: {
          module: mod,
          entryPoint: 'fs_probe',
          targets: [
            { format: 'rgba32float' },
            { format: 'rgba32float' },
          ],
        },
      })

      // Dummy textures & buffers
      const make1x1 = (rgba) => {
        const tex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex }, new Uint8Array(rgba), { bytesPerRow: 4 }, [1, 1])
        return tex
      }
      const whiteTex = make1x1([255, 255, 255, 255])
      const greyTex = make1x1([128, 128, 128, 255]) // ~0.214 linear? no, rgba8unorm = 128/255 = 0.502
      const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
      const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

      const uBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const uData = new Float32Array(LIT_WORDS)
      uData[68] = 0; uData[69] = 5; uData[70] = 0; uData[71] = 0 // u.eye
      device.queue.writeBuffer(uBuf, 0, uData)

      const tubeBuf = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const knobsBuf = device.createBuffer({ size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(defaultWorkbenchKnobs()))
      const modelBuf = device.createBuffer({ size: 28 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const gData = new Float32Array(GLOBALS_BYTES / 4)
      gData[26] = 1.0 // Globals.day = 1.0 (daytime; index 26 in struct Globals)
      device.queue.writeBuffer(globalsBuf, 0, gData)

      // 4 car poses:
      // car 0: no repaint (paintColor.a = 0, paintFinish = 0)
      // car 1: crimson metallicFlake repaint (paintColor = [0.68, 0.04, 0.03, 1], paintFinish = [0.28, 0.65, 1.0, 1.75])
      // car 2: paintColor.a = 0 WITH non-zero paintFinish (must strict no-op!)
      // car 3: 90-deg yawed car (bone[0] rotated +90 deg around Y) with stock metallic paint
      const poseData = new Float32Array(SCULPTED_POSE_WORDS * 4)
      const writeIdentityBone = (carIdx, yaw = 0) => {
        const base = carIdx * SCULPTED_POSE_WORDS
        const c = Math.cos(yaw), s = Math.sin(yaw)
        // Column-major Y rotation
        poseData[base + 0] = c; poseData[base + 2] = -s
        poseData[base + 5] = 1
        poseData[base + 8] = s; poseData[base + 10] = c
        poseData[base + 15] = 1
      }
      writeIdentityBone(0, 0)
      writeIdentityBone(1, 0)
      writeIdentityBone(2, 0)
      writeIdentityBone(3, Math.PI * 0.5)
      // car 1 crimson metallicFlake
      const c1 = 1 * SCULPTED_POSE_WORDS
      poseData.set([0.68, 0.04, 0.03, 1.0], c1 + SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET)
      poseData.set([0.28, 0.65, 1.0, 1.75], c1 + SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET)
      // car 2 a=0 with non-zero finish
      const c2 = 2 * SCULPTED_POSE_WORDS
      poseData.set([0.9, 0.1, 0.1, 0.0], c2 + SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET)
      poseData.set([0.28, 0.65, 1.0, 1.75], c2 + SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET)
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      // 6 materials (32 floats each):
      // mat 0: exterior metallic yellow paint (flags.x = 1)
      // mat 1: exterior solid urethane paint with metal = 0.018 (flags.x = 1)
      // mat 2: trim/stripe (flags.x = 0)
      // mat 3: interior cabin (flags.x = 1, flags.y = 1)
      // mat 4: glass (flags.x = 1, optics.y = 0.85)
      // mat 5: texture-atlas paint with authored m.extra0.y = 0.60 (flags.x = 1)
      const matData = new Float32Array(32 * 6)
      const setMat = (idx, { albedo, mr, optics = [0.04, 0, 0, 0], flags, extra0 = [0, 0, 0, 0] }) => {
        const o = idx * 32
        matData.set(albedo, o)
        matData.set(mr, o + 4)
        matData.set([0, 0, 0, 0], o + 8)
        matData.set(optics, o + 12)
        matData.set([0, 0, 0, 0], o + 16)
        matData.set(flags, o + 20)
        matData.set(extra0, o + 24)
      }
      setMat(0, { albedo: [0.85, 0.68, 0.08, 1], mr: [0.24, 0.65, 1.0, 0.04], flags: [1, 0, 0, 0] })
      setMat(1, { albedo: [0.85, 0.68, 0.08, 1], mr: [0.16, 0.018, 1.0, 0.04], flags: [1, 0, 0, 0] })
      setMat(2, { albedo: [0.2, 0.25, 0.3, 1], mr: [0.35, 0.1, 0.8, 0.05], flags: [0, 0, 0, 0] })
      setMat(3, { albedo: [0.2, 0.25, 0.3, 1], mr: [0.35, 0.1, 0.8, 0.05], flags: [1, 1, 0, 0] })
      setMat(4, { albedo: [0.2, 0.25, 0.3, 1], mr: [0.05, 0.0, 1.0, 0.04], optics: [0.04, 0.85, 0, 0], flags: [1, 0, 0, 1] })
      setMat(5, { albedo: [0.3, 0.3, 0.3, 1], mr: [0.22, 0.0, 1.0, 0.04], flags: [1, 0, 0, 0], extra0: [0, 0.60, 0, 0] })
      const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(matBuf, 0, matData)

      // 16 probe cases (24 floats = 6 vec4f each):
      const caseData = new Float32Array(CASE_COUNT * 24)
      const setCase = (i, { rest, fw, surfBase, surfParams, v, h, matIdx, carIdx, nl = 0.9, baseLit = 0.3, lacquer = 0.0, sun = 1.0 }) => {
        const o = i * 24
        caseData.set([rest[0], rest[1], rest[2], fw], o)
        caseData.set(surfBase, o + 4)
        caseData.set(surfParams, o + 8)
        caseData.set([v[0], v[1], v[2], matIdx], o + 12)
        caseData.set([h[0], h[1], h[2], carIdx], o + 16)
        caseData.set([nl, baseLit, lacquer, sun], o + 20)
      }
      // 0: paint repainted open panel (AO=1.0)
      setCase(0, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 0, carIdx: 1 })
      // 1: paint repainted 50% AO crevice
      setCase(1, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.425, 0.34, 0.04, 1], surfParams: [0.24, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 0, carIdx: 1 })
      // 2: trim (flags.x = 0) under repaint -> untouched
      setCase(2, { rest: [1.0, 0.5, 1.0], fw: 0.02, surfBase: [0.2, 0.25, 0.3, 1], surfParams: [0.35, 0.1, 0.8, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 2, carIdx: 1 })
      // 3: cabin (flags.y = 1) under repaint -> untouched
      setCase(3, { rest: [1.0, 0.5, 1.0], fw: 0.02, surfBase: [0.2, 0.25, 0.3, 1], surfParams: [0.35, 0.1, 0.8, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 3, carIdx: 1 })
      // 4: glass (optics.y = 0.85) under repaint -> untouched
      setCase(4, { rest: [1.0, 0.5, 1.0], fw: 0.02, surfBase: [0.2, 0.25, 0.3, 1], surfParams: [0.05, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 4, carIdx: 1 })
      // 5: car 2 paintColor.a = 0 with non-zero paintFinish -> strict no-op on color & metal
      setCase(5, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.16, 0.018, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 1, carIdx: 2 })
      // 6: solid yellow face-on (nv = 1.0) Beer-Lambert baseline
      setCase(6, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.16, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 1, carIdx: 0 })
      // 7: solid yellow grazing (nv = 0.08) Beer-Lambert deepening (must conserve energy <= face-on)
      setCase(7, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.16, 0.0, 1.0, 0.065], v: [0.9968, 0.08, 0], h: [0, 1, 0], matIdx: 1, carIdx: 0 })
      // Note: pixel (ci*4+1, y=1) evaluates pv.rest = restBase + (1.5*fw, 0, 1.5*fw); offset restBase so
      // the sampled center pixel lands squarely on gpuSparkleRest!
      const centeredRest = (pt, fw) => [pt[0] - 1.5 * fw, pt[1], pt[2] - 1.5 * fw]
      // 8: close-up metallic paint (fw = 0.02) -> active flakes, orange peel, micro-swirl
      setCase(8, { rest: centeredRest(gpuSparkleRest, 0.02), fw: 0.02, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.65, 1.0, 0.065], v: gpuFlakeN0, h: gpuFlakeN0, matIdx: 0, carIdx: 0 })
      // 9: Nyquist-distance metallic paint (fw = 0.11 >= 0.095) -> zero flakes!
      setCase(9, { rest: centeredRest(gpuSparkleRest, 0.11), fw: 0.11, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.65, 1.0, 0.065], v: gpuFlakeN0, h: gpuFlakeN0, matIdx: 0, carIdx: 0 })
      // 10: far metallic paint (fw = 0.30 >= 0.28) -> zero orange peel & zero micro-swirl!
      setCase(10, { rest: centeredRest(gpuSparkleRest, 0.30), fw: 0.30, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.65, 1.0, 0.065], v: gpuFlakeN0, h: gpuFlakeN0, matIdx: 0, carIdx: 0 })
      // 11: close-up solid paint with metal = 0.018 -> zero flake radiance excess!
      setCase(11, { rest: centeredRest(gpuSparkleRest, 0.02), fw: 0.02, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.16, 0.018, 1.0, 0.065], v: gpuFlakeN0, h: gpuFlakeN0, matIdx: 1, carIdx: 0 })
      // 12: texture-atlas car with m.extra0.y = 0.60 at AO = 1.0
      setCase(12, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.6, 0.6, 0.6, 1], surfParams: [0.22, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 5, carIdx: 1 })
      // 13: texture-atlas car with m.extra0.y = 0.60 at AO = 0.5
      setCase(13, { rest: [1.0, 0.5, 1.0], fw: 0.30, surfBase: [0.3, 0.3, 0.3, 1], surfParams: [0.22, 0.0, 1.0, 0.065], v: [0, 1, 0], h: [0, 1, 0], matIdx: 5, carIdx: 1 })
      // 14: yaw=0 aligned flake sparkle (for bone-space yaw-lock comparison with case 15)
      setCase(14, { rest: centeredRest(gpuSparkleRest, 0.02), fw: 0.02, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.65, 1.0, 0.065], v: gpuFlakeN0, h: gpuFlakeN0, matIdx: 0, carIdx: 0 })
      // 15: yaw=+90deg car (car 3) with v & h rotated +90deg around Y
      setCase(15, { rest: centeredRest(gpuSparkleRest, 0.02), fw: 0.02, surfBase: [0.85, 0.68, 0.08, 1], surfParams: [0.24, 0.65, 1.0, 0.065], v: gpuFlakeN90, h: gpuFlakeN90, matIdx: 0, carIdx: 3 })

      const caseBuf = device.createBuffer({ size: caseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(caseBuf, 0, caseData)

      const bg0Entries = [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: whiteTex.createView() },
        { binding: 2, resource: samp },
        { binding: 3, resource: { buffer: tubeBuf } },
        { binding: 4, resource: { buffer: knobsBuf } },
        { binding: 15, resource: { buffer: poseBuf } },
        { binding: 16, resource: { buffer: matBuf } },
        { binding: 18, resource: whiteTex.createView() },
        { binding: 20, resource: nearSamp },
      ]
      // Filter entries to those actually used in layout(0) (auto layout strips unused bindings).
      const bg0 = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bg0Entries })
      const bg1 = device.createBindGroup({
        layout: pipe.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: { buffer: globalsBuf } }],
      })
      const bg2 = device.createBindGroup({
        layout: pipe.getBindGroupLayout(2),
        entries: [{ binding: 0, resource: { buffer: caseBuf } }],
      })

      const makeTarget = () => device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const t0 = makeTarget(), t1 = makeTarget()
      const rowBytes = Math.ceil((W * 16) / 256) * 256
      const makeRead = () => device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const r0 = makeRead(), r1 = makeRead()

      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({
        colorAttachments: [t0, t1].map((t) => ({
          view: t.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        })),
      })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg0)
      pass.setBindGroup(1, bg1)
      pass.setBindGroup(2, bg2)
      pass.draw(6, CASE_COUNT)
      pass.end()
      for (const [tex, buf] of [[t0, r0], [t1, r1]]) {
        enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: rowBytes }, [W, H])
      }
      device.queue.submit([enc.finish()])

      const readAll = async (buf) => {
        await buf.mapAsync(GPUMapMode.READ)
        const copy = new Float32Array(buf.getMappedRange().slice(0))
        buf.unmap()
        return copy
      }
      const [d0, d1] = await Promise.all([readAll(r0), readAll(r1)])
      const stride = rowBytes / 4
      const sampleAt = (arr, ci, y) => {
        const off = y * stride + (ci * 4 + 1) * 4
        return Array.from(arr.subarray(off, off + 4))
      }
      const out = Array.from({ length: CASE_COUNT }, (_, ci) => ({
        baseCoat: sampleAt(d0, ci, 1),
        radSlope: sampleAt(d1, ci, 1),
        metalF0: sampleAt(d0, ci, 2),
      }))
      return { compileErrors: [], out }
    }, { gpuSparkleRest, gpuFlakeN0, gpuFlakeN90 })

    check(gpuReport.compileErrors.length === 0, `Dawn GPU compile clean (${gpuReport.compileErrors.length} errors)`)
    const g = gpuReport.out
    for (let i = 0; i < g.length; i++) {
      check(g[i].baseCoat.every(Number.isFinite) && g[i].radSlope.every(Number.isFinite) && g[i].metalF0.every(Number.isFinite), `GPU case ${i} finite`)
    }
    // Repaint open panel (case 0) vs 50% AO crevice (case 1)
    check(Math.abs(g[0].baseCoat[0] - 0.68) < 0.01, `GPU repaint open panel R=${g[0].baseCoat[0].toFixed(3)} (~0.68)`)
    check(Math.abs(luma(g[1].baseCoat) / luma(g[0].baseCoat) - 0.5) < 0.01, `GPU repaint 50% AO ratio=${(luma(g[1].baseCoat) / luma(g[0].baseCoat)).toFixed(3)}`)
    check(g[0].metalF0[3] > 0.6 && g[0].metalF0[0] > g[0].metalF0[2] * 5, 'GPU metallic repaint updates metal & recomputes crimson f0')
    // Non-paint masking: trim (2), cabin (3), glass (4) bit-exact untouched!
    for (const [ci, label] of [[2, 'trim'], [3, 'cabin'], [4, 'glass']]) {
      check(Math.abs(g[ci].baseCoat[0] - 0.2) < 1e-5 && Math.abs(g[ci].baseCoat[2] - 0.3) < 1e-5, `GPU ${label} albedo untouched`)
      check(g[ci].radSlope[3] === 0, `GPU ${label} orange-peel slope == 0`)
      check(Math.abs(g[ci].radSlope[0] - 0.3) < 1e-5, `GPU ${label} radiance untouched`)
    }
    // Case 5: paintColor.a = 0 with non-zero paintFinish -> strict no-op on color & metal
    check(Math.abs(g[5].baseCoat[0] - 0.85) < 1e-4 && Math.abs(g[5].metalF0[3] - 0.018) < 1e-4, 'GPU paintColor.a=0 no-op on color & finish')
    // Case 6 vs 7: Beer-Lambert absorption neutral face-on, energy-conserving & deeper saturation grazing
    check(Math.abs(g[6].baseCoat[0] - 0.85) < 1e-4, 'GPU face-on Beer-Lambert neutral')
    check(g[7].baseCoat[0] <= g[6].baseCoat[0] + 1e-5 && g[7].baseCoat[2] / g[7].baseCoat[0] < g[6].baseCoat[2] / g[6].baseCoat[0], 'GPU grazing Beer-Lambert deepens saturation without amplifying energy')
    // Case 8 (fw=0.02) vs 9 (fw=0.11 Nyquist) vs 10 (fw=0.30 far): bright close-up sparkle, exact 0 by fw=0.11, peel 0 by fw=0.30
    check(g[8].radSlope[0] > 0.55 && g[8].radSlope[0] < 12.0, `GPU close-up metallic flake sparkle active & bounded (got ${g[8].radSlope[0]})`)
    check(g[8].radSlope[3] > 0.0001 && g[10].radSlope[3] === 0, `GPU orange peel AA close=${g[8].radSlope[3]} far=${g[10].radSlope[3]}`)
    check(Math.abs(g[9].radSlope[0] - 0.3) < 1e-5, `GPU flakes reach exact 0 at Nyquist fw=0.11 (got ${g[9].radSlope[0]})`)
    // Case 11: solid urethane (metal = 0.018) skips flakes even up close (fw = 0.02)!
    check(Math.abs(g[11].radSlope[0] - 0.3) < 1e-5, `GPU solid paint (metal=0.018) skips flakes (got ${g[11].radSlope[0]})`)
    // Case 12 vs 13: texture-atlas car using m.extra0.y = 0.60 preserves exact 0.5 AO ratio
    check(Math.abs(g[12].baseCoat[0] - 0.68) < 0.01 && Math.abs(luma(g[13].baseCoat) / luma(g[12].baseCoat) - 0.5) < 0.01, 'GPU m.extra0.y atlas refLum preserved AO cleanly')
    // Case 14 vs 15: 90-deg yawed bone-space flake tilt matches yaw=0 identically on a bright sparkle peak!
    check(g[14].radSlope[0] > 0.55 && Math.abs(g[14].radSlope[0] - g[15].radSlope[0]) < 1e-4 && Math.abs(g[14].radSlope[1] - g[15].radSlope[1]) < 1e-4, `GPU bone-space flake tilt yaw-invariant (${g[14].radSlope[0]} vs ${g[15].radSlope[0]})`)
    ok('Dawn WebGPU fragment readback executed unmodified VEHICLE_PBR_PAINT_WGSL (16/16 cases)')
    await finish('vehicle-pbr-paint-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-pbr-paint-gpu', 1, 'failed')
  }
}

console.log('vehicle-pbr-paint ok')
