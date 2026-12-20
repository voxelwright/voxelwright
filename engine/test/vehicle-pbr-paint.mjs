// Automated verification for Wave 1.1 vehicle-agnostic automotive paint PBR (#2177).
// Verifies:
//   1. Deterministic WGSL composition, single-exit hooks, uniform-CF Dawn probe anchors,
//      zero vehicle-specific tokens, zero WGSL reserved-word misuse, and zero `discard` leaks.
//   2. Zero `pipeline-registry-lint` violations on `vehicle-pbr-paint.ts` & `vehicle-pbr-compose.ts`.
//   3. 3D object-space (`rest`) Voronoi micro-flake seam-free continuity, Duff ONB unit-normality
//      at poles/cardinals, view-dependent sparkle, and bounded GGX NDF (<= 12).
//   4. Monotonic distance/footprint (`fw`) AA fade across micro-flakes, dual-octave orange peel,
//      and 3D micro-swirl roughness modulation (zero TAA boiling at distance).
//   5. Energy-conservation & no-NaN invariants (Beer-Lambert clearcoat absorption in (0, 1],
//      metallic dual-tone flop in (0, 1], clearcoat Fresnel total <= 1, clamped roughness/coatR).
//   6. Per-instance `HuskPaintOverride` packing (`writeSculptedPaintOverride`), strict masking on
//      `m.flags.x > 0.5` (stripes/trim/emblems/glass/cabin/shutlines untouched), `paintColor.a <= 0`
//      no-op, and baked AO/shading luminance-ratio preservation across bright, dark, and palette bases.
//
// Run with: node engine/test/vehicle-pbr-paint.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { HUSK_PAINT_FINISHES } from '../page/husk-materials.ts'
import { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, writeSculptedPaintOverride } from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_PAINT_SPEC, VEHICLE_PBR_PAINT_WGSL } from '../page/vehicle-pbr-paint.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)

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

// ── Exact JS reference mirrors of VEHICLE_PBR_PAINT_WGSL kernels ─────────────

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

function paintFlakeNormal(n, tilt, spread) {
  const s = n[2] >= 0 ? 1 : -1
  const a = -1 / (s + n[2])
  const b = n[0] * n[1] * a
  const t1 = [1 + s * n[0] * n[0] * a, s * b, -s * n[0]]
  const t2 = [b, s + n[1] * n[1] * a, -n[1]]
  const px = n[0] + (t1[0] * tilt[0] + t2[0] * tilt[1]) * spread
  const py = n[1] + (t1[1] * tilt[0] + t2[1] * tilt[1]) * spread
  const pz = n[2] + (t1[2] * tilt[0] + t2[2] * tilt[1]) * spread
  const inv = 1 / Math.sqrt(Math.max(px * px + py * py + pz * pz, 1e-8))
  return [px * inv, py * inv, pz * inv]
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
  const gFx = (gFR[0] * 0.8 + gFR[1] * 0.6) * (0.0040 * fineAA)
  const gFy = (-gFR[0] * 0.6 + gFR[1] * 0.8) * (0.0040 * fineAA)
  return [
    (gL[0] * 0.0085 * longAA + gFx) * coatWeight,
    (gL[1] * 0.0085 * longAA + gFy) * coatWeight,
  ]
}

function decodeFinish(m, surf, paintFinish) {
  const finishOn = paintFinish[3] > 0.5
  const pearl = finishOn && paintFinish[3] >= 3.0
  const overrideFlake = clamp(paintFinish[3] - (pearl ? 3.0 : 1.0), 0, 1)
  const stockFlake = m.extra0[0] > 0.001
    ? clamp(m.extra0[0], 0, 1)
    : clamp(surf.metal * 0.85, 0, 1) * smoothstep(0.05, 0.35, surf.coat)
  return {
    finishOn,
    pearl,
    flake: finishOn ? overrideFlake : stockFlake,
    rough: finishOn ? clamp(paintFinish[0], 0.045, 0.98) : surf.rough,
    metal: finishOn ? clamp(paintFinish[1], 0, 1) : surf.metal,
    coat: finishOn ? clamp(paintFinish[2], 0, 1) : surf.coat,
  }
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
    const rawRef = luma([
      Math.max(avgTexRgb[0] * m.albedo[0], 0),
      Math.max(avgTexRgb[1] * m.albedo[1], 0),
      Math.max(avgTexRgb[2] * m.albedo[2], 0),
    ])
    const uvRatio = rawRef > 0.002 ? clamp(srcLum / Math.max(rawRef, 0.002), 0.18, 1.35) : 1.0
    const paletteRatio = clamp(luma([Math.max(inColor[0], 0), Math.max(inColor[1], 0), Math.max(inColor[2], 0)]), 0.18, 1.35)
    const shadeRatio = m.flags[2] > 0.5 ? paletteRatio : uvRatio
    for (let c = 0; c < 3; c++) {
      out.base[c] = mix(out.base[c], Math.max(paintColor[c], 0) * shadeRatio, repaintW)
    }
  }

  const fin = decodeFinish(m, out, paintFinish)
  const finishBlend = repaintW > 0.001 ? repaintW : 1.0
  const rawRough = fin.finishOn ? mix(out.rough, fin.rough, finishBlend) : out.rough
  const knobRough = clamp(rawRough * knobs.paint0[0] + knobs.paint0[1], 0.045, 1.0)
  const r2 = knobRough * knobRough
  out.rough = clamp(fin.finishOn ? Math.sqrt(Math.sqrt(r2 * r2 + out.variance)) : knobRough, 0.045, 1.0)
  out.metal = clamp((fin.finishOn ? mix(out.metal, fin.metal, finishBlend) : out.metal) * knobs.paint1[0], 0, 1)
  out.coat = clamp((fin.finishOn ? mix(out.coat, fin.coat, finishBlend) : out.coat) * knobs.paint0[2], 0, 1)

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
  paintFinish = [0, 0, 0, 0],
}) {
  let outLit = [...baseLit]
  const isPaint = m.flags[0] > 0.5 && m.flags[1] < 0.5 && m.optics[1] <= 0.001
  if (isPaint) {
    const fin = decodeFinish(m, surf, paintFinish)
    const clearF = schlickF(nv, 0.04) * surf.coat
    const trans = 1 - clearF
    const directTrans = trans * (1 - surf.coat * schlickF(nl, 0.04))

    const flakeFreq = 10.0
    const cellFw = Math.max(fw, 0) * flakeFreq
    const flakeAA = 1 - smoothstep(0.45, 1.85, cellFw)
    const wearKeep = 1 - clamp(surf.wear, 0, 1)
    const flakeWeight = fin.flake * flakeAA * wearKeep * smoothstep(0.02, 0.25, Math.max(surf.coat, surf.metal))
    if (flakeWeight > 0.001) {
      const flake = paintFlake3D(restPos, flakeFreq)
      const disc = 1 - smoothstep(0.14, 0.52, flake.dist)
      const densityGate = smoothstep(0.28, 0.86, flake.seed)
      const flakeVis = disc * densityGate * flakeWeight
      if (flakeVis > 0.0005) {
        const flakeN = paintFlakeNormal(surf.n, flake.tilt, 0.22)
        const nhF = clamp(dot3(flakeN, h), 0, 1)
        const flakeAlpha = mix(0.075, 0.24, smoothstep(0.20, 1.85, cellFw))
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
      const deltaCoatF = Math.max(schlickF(nv, 0.046) - schlickF(nv, 0.04), 0) * surf.coat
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

// ── 1. WGSL composition, Dawn probe anchors, single-exit & hygiene checks ────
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
    'paintDecodeFinish',
    'vehiclePbrPaintNormalSlope',
    'vehiclePbrPaintSurface',
    'vehiclePbrPaintRadiance',
  ]
  for (const fn of paintFns) {
    const body = extractFnBody(VEHICLE_PBR_PAINT_WGSL, fn)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must stay single-exit (found ${returns.length} returns)`)
  }

  // Verify settled Early-Z entry points remain zero-discard after composition.
  const composed = composeSculptedCarShaders()
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.equal(extractFnBody(composed.color, fn).includes('discard'), false, `settled entry point ${fn} must remain zero-discard`)
  }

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

  // Verify spec constants stay aligned with WGSL literals.
  assert.ok(VEHICLE_PBR_PAINT_WGSL.includes(`let flakeFreq = ${VEHICLE_PBR_PAINT_SPEC.flakeFreqFineCells.toFixed(1)};`))
  assert.ok(VEHICLE_PBR_PAINT_WGSL.includes(`smoothstep(${VEHICLE_PBR_PAINT_SPEC.flakeAaStartCellFw}, ${VEHICLE_PBR_PAINT_SPEC.flakeAaEndCellFw}, cellFw)`))
  ok('WGSL composition, single-exit hooks, Dawn uniform-CF anchors & vehicle-agnostic hygiene')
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

// ── 3. 3D object-space Voronoi micro-flake continuity, ONB poles & sparkle ───
{
  // Test seam-free continuity across 3D lattice half-integer boundaries (q = 0.5, 1.5, 2.5) on X, Y, Z.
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
        // For any visible flake disc (dist < 0.64), crossing a cell boundary must be continuous.
        if (Math.min(fa.dist, fb.dist) < 0.64) {
          assert.ok(Math.abs(fa.dist - fb.dist) < 1e-3, `3D Voronoi seam detected at axis=${axis} k=${k}: ${fa.dist} vs ${fb.dist}`)
          assert.ok(Math.abs(fa.seed - fb.seed) < 1e-6, `3D Voronoi cell ID popped across boundary at axis=${axis} k=${k}`)
        }
      }
    }
  }

  // Verify Duff branchless ONB across poles, cardinals, and diagonals.
  const testNormals = [
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    norm3([1, 1, 1]),
    norm3([-0.3, 0.7, -0.65]),
    norm3([0.001, -0.001, -0.999999]),
  ]
  for (const n of testNormals) {
    for (const tilt of [[0, 0], [1, 0], [0, 1], [-0.7, 0.7], [0.5, -0.8]]) {
      const fn = paintFlakeNormal(n, tilt, 0.22)
      assert.ok(fn.every(Number.isFinite), `non-finite flake normal for n=${n}`)
      assert.ok(Math.abs(len3(fn) - 1) < 1e-5, `flake normal not unit length (${len3(fn)})`)
      // Tilted flake normal stays within the physical cone (< 20 deg from surface normal).
      assert.ok(dot3(fn, n) > 0.94, `flake normal tilted too far from surface normal (dot=${dot3(fn, n)})`)
    }
  }

  // Verify view-dependent sparkle: rotating camera/half-vector changes sparkle strongly on a close-up metallic car.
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
  // Find a point inside an active bright flake disc.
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
  const flakeN = paintFlakeNormal([0, 1, 0], fHit.tilt, 0.22)
  const litAligned = evalPaintRadiance({
    m: metallicMat,
    surf: baseSurf,
    fw: 0.03,
    restPos: sparkleRest,
    v: flakeN,
    h: flakeN,
    nv: dot3([0, 1, 0], flakeN),
    nl: 0.9,
    sunlight: [3.2, 3.0, 2.8],
    sky: [0.5, 0.6, 0.8],
    lacquer: [0.7, 0.8, 1.0],
    baseLit: [0.4, 0.35, 0.1],
  })
  const offH = norm3([0.65, 0.6, 0.45])
  const litOffAxis = evalPaintRadiance({
    m: metallicMat,
    surf: baseSurf,
    fw: 0.03,
    restPos: sparkleRest,
    v: [0, 1, 0],
    h: offH,
    nv: 1.0,
    nl: 0.9,
    sunlight: [3.2, 3.0, 2.8],
    sky: [0.5, 0.6, 0.8],
    lacquer: [0.7, 0.8, 1.0],
    baseLit: [0.4, 0.35, 0.1],
  })
  assert.ok(luma(litAligned) > luma(litOffAxis) + 0.25, `aligned flake sparkle (${luma(litAligned).toFixed(3)}) must clearly beat off-axis (${luma(litOffAxis).toFixed(3)})`)
  assert.ok(luma(litAligned) < 12.0, `aligned flake sparkle (${luma(litAligned).toFixed(3)}) must stay bounded without HDR firefly blow-up`)
  ok('3D object-space Voronoi micro-flake continuity, pole-safe ONB & view-dependent sparkle')
}

// ── 4. AA fade monotonicity across flakes, orange peel & micro-swirl ─────────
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
  // Pick a point with strong flake response and non-zero peel + swirl.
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

    if (fw <= 0.045) assert.equal(flakeAA, 1)
    if (fw >= 0.185) assert.equal(flakeAA, 0)
    if (fw >= 0.28) assert.equal(peelLongAA, 0)
    if (fw >= 0.13) assert.equal(peelFineAA, 0)
    if (fw >= 0.22) assert.equal(swirlAA, 0)

    const litWith = evalPaintRadiance({
      m: metallicMat,
      surf: baseSurf,
      fw,
      restPos: probeRest,
      v: flakeN,
      h: flakeN,
      nv: dot3([0, 1, 0], flakeN),
      nl: 0.9,
      sunlight: [3.0, 3.0, 3.0],
      sky: [0.4, 0.5, 0.6],
      lacquer: [0.0, 0.0, 0.0],
      baseLit: [0.3, 0.3, 0.3],
    })
    const excess = luma(litWith) - luma([0.3, 0.3, 0.3])
    assert.ok(excess <= prevSparkleExcess + 1e-6, `flake sparkle excess must decay monotonically with fw (fw=${fw}: ${excess} > ${prevSparkleExcess})`)
    prevSparkleExcess = excess
    if (fw >= 0.185) assert.ok(Math.abs(excess) < 1e-9, `flake sparkle must reach exact 0 at distance fw=${fw}`)

    const slope = evalNormalSlope(panelPt, fw, metallicMat)
    const peelMag = Math.hypot(slope[0], slope[1])
    if (fw >= 0.28) assert.equal(peelMag, 0, `orange peel must reach exact 0 at fw=${fw}`)
    // On single octave region (fw >= 0.13), peel magnitude decays monotonically too.
    if (fw >= 0.13) {
      assert.ok(peelMag <= prevPeelMag + 1e-9, `orange peel must decay monotonically for fw >= 0.13`)
    }
    prevPeelMag = peelMag

    const swAbs = Math.abs(paintMicroSwirl(swirlPt, fw))
    assert.ok(swAbs <= prevSwirlAbs + 1e-9, `micro-swirl magnitude must decay monotonically with fw`)
    assert.ok(swAbs <= 0.02, `micro-swirl roughness delta must remain subtle (${swAbs})`)
    if (fw >= 0.22) assert.equal(swAbs, 0, `micro-swirl must reach exact 0 at fw=${fw}`)
    prevSwirlAbs = swAbs
  }
  ok('AA fade monotonicity across micro-flakes, dual-octave orange peel & micro-swirl')
}

// ── 5. Energy-conservation & no-NaN invariants ───────────────────────────────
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
  const fws = [-0.5, 0.0, 0.02, 0.09, 0.2, 1.5]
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
      for (const nv of nvs) {
        for (const fw of fws) {
          const out = evalPaintSurface({
            m,
            surf: surf0,
            fw,
            nv,
            restPos: [1.3, 0.9, -0.4],
            paintColor: [0, 0, 0, 0],
            paintFinish: fin,
          })
          // Finite & physical range checks.
          assert.ok(out.base.every(Number.isFinite), 'base must stay finite')
          assert.ok(out.f0.every(Number.isFinite), 'f0 must stay finite')
          assert.ok(Number.isFinite(out.rough) && out.rough >= 0.045 && out.rough <= 1.0, `rough out of bounds: ${out.rough}`)
          assert.ok(Number.isFinite(out.coatR) && out.coatR >= 0.045 && out.coatR <= 1.0, `coatR out of bounds: ${out.coatR}`)
          assert.ok(Number.isFinite(out.metal) && out.metal >= 0 && out.metal <= 1.0)
          assert.ok(Number.isFinite(out.coat) && out.coat >= 0 && out.coat <= 1.0)
          // Non-pearl basecoat absorption & metallic flop must never amplify albedo energy (> input base).
          if (fin[3] < 3.0) {
            for (let c = 0; c < 3; c++) {
              assert.ok(out.base[c] >= 0 && out.base[c] <= base[c] + 1e-6, `energy amplified on channel ${c}: ${out.base[c]} > ${base[c]}`)
            }
          }
          // Total clearcoat reflectance (F0=0.046) must never exceed 1.0.
          assert.ok(schlickF(nv, 0.046) * out.coat <= 1.0 + 1e-6, 'clearcoat Fresnel exceeded 1.0')
          assert.ok(schlickF(nv, 0.046) >= schlickF(nv, 0.04) - 1e-9, 'clearcoat polish delta must be non-negative')

          const lit = evalPaintRadiance({
            m,
            surf: out,
            fw,
            restPos: [1.3, 0.9, -0.4],
            v: norm3([Math.sqrt(Math.max(0, 1 - nv * nv)), nv, 0]),
            h: norm3([0.2, 0.95, 0.15]),
            nv,
            nl: 0.7,
            sunlight: [3.0, 2.8, 2.5],
            sky: [0.4, 0.5, 0.7],
            lacquer: [0.6, 0.7, 0.9],
            baseLit: [0.3, 0.3, 0.3],
            nightW: nv < 0.2 ? 0.9 : 0.0,
            paintFinish: fin,
          })
          assert.ok(lit.every((x) => Number.isFinite(x) && x >= 0), `non-finite or negative radiance: ${lit}`)
        }
      }
    }
  }

  // Verify Beer-Lambert clearcoat absorption deepens saturation at grazing angles while remaining neutral face-on.
  const solidYellowMat = {
    albedo: [0.85, 0.68, 0.08, 1],
    mr: [0.16, 0.0, 1.0, 0.04],
    optics: [0.04, 0.0, 0.0, 0.0],
    flags: [1, 0, 0, 0],
    extra0: [0, 0, 0, 0],
  }
  const solidYellowSurf = {
    base: [0.85, 0.68, 0.08, 1],
    n: [0, 1, 0],
    rough: 0.16,
    metal: 0.0,
    coat: 1.0,
    coatR: 0.065,
    spec: 0.04,
    f0: [0.04, 0.04, 0.04],
    wear: 0,
    variance: 0,
  }
  const faceOn = evalPaintSurface({ m: solidYellowMat, surf: solidYellowSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0] })
  const grazing = evalPaintSurface({ m: solidYellowMat, surf: solidYellowSurf, fw: 0.3, nv: 0.08, restPos: [0, 1, 0] })
  // At normal incidence (nv=1, non-metallic), clearcoat absorption is identity (1,1,1).
  assert.ok(Math.abs(faceOn.base[0] - 0.85) < 1e-6 && Math.abs(faceOn.base[2] - 0.08) < 1e-6, 'face-on clearcoat absorption must be neutral')
  // At grazing incidence, blue channel absorbs deeper than red, deepening golden-amber saturation.
  assert.ok(grazing.base[2] / grazing.base[0] < faceOn.base[2] / faceOn.base[0], 'grazing clearcoat absorption must deepen chromatic saturation')
  assert.ok(grazing.base[0] <= faceOn.base[0] + 1e-6, 'grazing clearcoat absorption must conserve energy')
  ok('energy conservation, Beer-Lambert absorption depth, metallic flop & no-NaN invariants')
}

// ── 6. Per-instance HuskPaintOverride repaint masking & luminance ratios ─────
{
  // Pack real overrides via writeSculptedPaintOverride into SCULPTED_POSE_LAYOUT.
  const buf = new Float32Array(SCULPTED_POSE_WORDS)
  const cp = SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET
  const fp = SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET

  // Case A: null override -> zeros (strict no-op).
  writeSculptedPaintOverride(buf, 0, null)
  assert.deepEqual(Array.from(buf.subarray(cp, cp + 4)), [0, 0, 0, 0])
  assert.deepEqual(Array.from(buf.subarray(fp, fp + 4)), [0, 0, 0, 0])

  // Case B: crimson metallicFlake override.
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

  // Non-paint materials (stripes/trim/emblems/shutlines, cabin, glass) MUST be bit-exact untouched!
  const nonPaintMaterials = [
    { label: 'stripe/trim/emblem/shutline', flags: [0, 0, 0, 0], optics: [0.04, 0.0, 0, 0] },
    { label: 'interior cabin', flags: [1, 1, 0, 0], optics: [0.04, 0.0, 0, 0] },
    { label: 'solar glass', flags: [0, 0, 0, 1], optics: [0.04, 0.85, 0, 0] },
    { label: 'misflagged transmissive glass', flags: [1, 0, 0, 1], optics: [0.04, 0.75, 0, 0] },
  ]
  for (const np of nonPaintMaterials) {
    const m = { albedo: [0.2, 0.25, 0.3, 1], mr: [0.35, 0.1, 0.8, 0.05], optics: np.optics, flags: np.flags, extra0: [0, 0, 0, 0] }
    const surf = {
      base: [0.2, 0.25, 0.3, 1],
      n: [0, 1, 0],
      rough: 0.35,
      metal: 0.1,
      coat: 0.8,
      coatR: 0.065,
      spec: 0.04,
      f0: [0.056, 0.061, 0.066],
      wear: 0,
      variance: 0,
    }
    const slope = evalNormalSlope([1.5, 2.3], 0.05, m)
    assert.deepEqual(slope, [0, 0], `${np.label} must have zero orange-peel slope`)
    const surfOut = evalPaintSurface({ m, surf, fw: 0.05, nv: 0.6, restPos: [1, 1, 1], paintColor, paintFinish })
    assert.deepEqual(surfOut.base, surf.base, `${np.label} albedo must stay untouched under repaint`)
    assert.equal(surfOut.rough, surf.rough, `${np.label} roughness must stay untouched`)
    assert.equal(surfOut.metal, surf.metal, `${np.label} metallic must stay untouched`)
    assert.equal(surfOut.coat, surf.coat, `${np.label} clearcoat must stay untouched`)
    assert.deepEqual(surfOut.f0, surf.f0, `${np.label} f0 must stay untouched`)
    const radOut = evalPaintRadiance({
      m,
      surf: surfOut,
      fw: 0.05,
      restPos: [1, 1, 1],
      v: [0, 1, 0],
      h: [0, 1, 0],
      nv: 1,
      nl: 1,
      sunlight: [3, 3, 3],
      sky: [0.5, 0.5, 0.5],
      lacquer: [0.8, 0.8, 0.8],
      baseLit: [0.42, 0.31, 0.19],
      paintFinish,
    })
    assert.deepEqual(radOut, [0.42, 0.31, 0.19], `${np.label} radiance must stay untouched`)
  }

  // paintColor.a <= 0 must be a strict no-op on stock paint albedo (tested face-on with solid non-metallic paint).
  const stockSolidMat = { albedo: [0.12, 0.42, 0.72, 1], mr: [0.16, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
  const stockSolidSurf = { base: [0.12, 0.42, 0.72, 1], n: [0, 1, 0], rough: 0.16, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const noOpOut = evalPaintSurface({ m: stockSolidMat, surf: stockSolidSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor: [0.9, 0.1, 0.1, 0.0], paintFinish: [0, 0, 0, 0] })
  assert.ok(Math.abs(noOpOut.base[0] - 0.12) < 1e-6 && Math.abs(noOpOut.base[1] - 0.42) < 1e-6 && Math.abs(noOpOut.base[2] - 0.72) < 1e-6, 'paintColor.a == 0 must leave stock paint untouched')

  // Baked AO / shading luminance ratio preservation across bright yellow AND dark obsidian stock paints!
  for (const [label, stockRgb] of [
    ['bright yellow base', [0.85, 0.68, 0.08]],
    ['dark obsidian base', [0.012, 0.012, 0.014]],
  ]) {
    const m = { albedo: [...stockRgb, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
    const openSurf = { base: [...stockRgb, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
    const aoHalfSurf = { ...openSurf, base: [stockRgb[0] * 0.5, stockRgb[1] * 0.5, stockRgb[2] * 0.5, 1] }
    const openRepaint = evalPaintSurface({ m, surf: openSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor, paintFinish })
    const aoRepaint = evalPaintSurface({ m, surf: aoHalfSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor, paintFinish })
    // Open panel matches target crimson accurately regardless of stock brightness.
    assert.ok(Math.abs(openRepaint.base[0] - crimson[0]) < 1e-4, `${label}: open panel R should match target crimson (${openRepaint.base[0]} vs ${crimson[0]})`)
    assert.ok(Math.abs(openRepaint.base[1] - crimson[1]) < 1e-4, `${label}: open panel G should match target crimson`)
    // 50% baked AO crevice preserves exact 0.50 luminance ratio.
    const ratio = luma(aoRepaint.base) / luma(openRepaint.base)
    assert.ok(Math.abs(ratio - 0.5) < 1e-4, `${label}: 50% baked AO ratio must be preserved (got ${ratio})`)
    // Metallic finish override updates metal & recomputes f0 to match repainted crimson!
    assert.ok(Math.abs(openRepaint.metal - HUSK_PAINT_FINISHES.metallicFlake.metallic) < 1e-5)
    assert.ok(openRepaint.f0[0] > openRepaint.f0[2] * 5, 'metallic repaint must recompute f0 from repainted crimson basecoat')
  }

  // Palette-atlas material (m.flags.z > 0.5) preserves vertex AO (in.color) cleanly.
  const palMat = { albedo: [1, 1, 1, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 1, 0], extra0: [0, 0, 0, 0] }
  const palSurf = { base: [0.1, 0.2, 0.3, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const palOpen = evalPaintSurface({ m: palMat, surf: palSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], inColor: [1, 1, 1], avgTexRgb: [0.9, 0.9, 0.9], paintColor, paintFinish })
  const palCrevice = evalPaintSurface({ m: palMat, surf: palSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], inColor: [0.4, 0.4, 0.4], avgTexRgb: [0.9, 0.9, 0.9], paintColor, paintFinish })
  assert.ok(Math.abs(luma(palCrevice.base) / luma(palOpen.base) - 0.4) < 1e-4, 'palette-atlas repaint must preserve vertex AO ratio')

  // Pure-black (0,0,0) stock base falls back safely to ratio 1.0 (no NaN, target color intact).
  const zeroMat = { albedo: [0, 0, 0, 1], mr: [0.22, 0.0, 1.0, 0.04], optics: [0.04, 0, 0, 0], flags: [1, 0, 0, 0], extra0: [0, 0, 0, 0] }
  const zeroSurf = { base: [0, 0, 0, 1], n: [0, 1, 0], rough: 0.22, metal: 0.0, coat: 1.0, coatR: 0.065, spec: 0.04, f0: [0.04, 0.04, 0.04], wear: 0, variance: 0 }
  const zeroOut = evalPaintSurface({ m: zeroMat, surf: zeroSurf, fw: 0.3, nv: 1.0, restPos: [0, 1, 0], paintColor, paintFinish })
  assert.ok(Math.abs(zeroOut.base[0] - crimson[0]) < 1e-4 && zeroOut.base.every(Number.isFinite), 'pure-black stock base must repaint cleanly without divide-by-zero')
  ok('per-instance HuskPaintOverride masking, no-op semantics & baked AO luminance-ratio preservation')
}

console.log('vehicle-pbr-paint ok')
