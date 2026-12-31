// Real headless Chrome WebGPU verification for engine/page/froxel-fog.ts (#165).
//
//   node engine/test/froxel-fog.mjs [--cpu] [--headed]
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { has, start } from './kit.mjs'
import {
  DEFAULT_FROXEL_DIMS,
  DEFAULT_MAX_DIST,
  DEFAULT_NEAR_DIST,
  FROXEL_INJECT_WGSL,
  depthToSlice,
  henyeyGreenstein,
  sliceToDepth,
} from '../page/froxel-fog.ts'

/** Pure-CPU verification of froxel slice math and rain-mist crimson chromaticity/moderation (#2096). */
function runCpuChecks() {
  const cpuFailures = []
  const cpuCheck = (ok, what) => {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
    if (!ok) cpuFailures.push(what)
  }
  console.log('\n0. CPU froxel-fog slice math & rain-mist crimson checks (#2096):')

  const [, , D] = DEFAULT_FROXEL_DIMS
  let maxSliceErr = 0
  for (let s = 0; s <= D; s += 0.5) {
    const d = sliceToDepth(s, D, DEFAULT_NEAR_DIST, DEFAULT_MAX_DIST)
    const sBack = depthToSlice(d, D, DEFAULT_NEAR_DIST, DEFAULT_MAX_DIST)
    maxSliceErr = Math.max(maxSliceErr, Math.abs(sBack - s))
  }
  cpuCheck(maxSliceErr < 1e-5, `sliceToDepth/depthToSlice round-trip max err=${maxSliceErr.toExponential(2)} < 1e-5`)
  const hgRatio = henyeyGreenstein(1, 0.65) / henyeyGreenstein(0, 0.65)
  cpuCheck(hgRatio > 20, `Henyey-Greenstein g=0.65 forward/90deg ratio=${hgRatio.toFixed(1)}x > 20x`)

  // Verify rainMist crimson scattering is moderated so rear bumper rain haze stays crimson, not milky pink.
  const rainMedMatch = FROXEL_INJECT_WGSL.match(/let\s+crimsonMedium\s*=[^\n]*rainMist\s*\*\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*nightVolWeight\s*\)/)
  cpuCheck(Boolean(rainMedMatch), 'FROXEL_INJECT_WGSL declares rainMist crimson medium multiplier')
  if (rainMedMatch) {
    const a = Number(rainMedMatch[1]), b = Number(rainMedMatch[2])
    const atFullNight = 1 + 0.95 * 0.9 * (a + b * 0.95)
    cpuCheck(
      a <= 1.05 && b <= 1.75 && atFullNight >= 2.6 && atFullNight <= 3.4,
      `rainMist crimson medium boost moderated (a=${a}, b=${b}, boost@night=${atFullNight.toFixed(2)}x in [2.6, 3.4])`,
    )
  }

  // Verify driftSmokeMask crimson boost is dialed back so night drift plumes keep 3D billow contrast instead of red clipping (#2096).
  const driftMedMatch = FROXEL_INJECT_WGSL.match(/let\s+crimsonMedium\s*=[^\n]*driftSmokeMask\s*\*\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*nightVolWeight\s*\)/)
  cpuCheck(Boolean(driftMedMatch), 'FROXEL_INJECT_WGSL declares driftSmokeMask crimson medium multiplier')
  if (driftMedMatch) {
    const a = Number(driftMedMatch[1]), b = Number(driftMedMatch[2])
    const atFullNight = 1 + 0.95 * (a + b * 0.95)
    cpuCheck(
      a <= 0.95 && b <= 1.35 && atFullNight >= 2.2 && atFullNight <= 3.1,
      `driftSmokeMask crimson medium boost dialed back (a=${a}, b=${b}, boost@night=${atFullNight.toFixed(2)}x in [2.2, 3.1])`,
    )
  }

  // Verify rainMist participates in strong crimson chromaLock and ambient washout suppression.
  const chromaRainMatch = FROXEL_INJECT_WGSL.match(/max\(\s*driftSmokeMask\s*,\s*rainMist\s*\*\s*([0-9.]+)\s*\)/)
  cpuCheck(
    Boolean(chromaRainMatch) && Number(chromaRainMatch[1]) >= 0.9,
    `rainMist chromaLock keeps deep ruby saturation (rainMist weight=${chromaRainMatch?.[1] ?? 'missing'} >= 0.9)`,
  )
  const supprMatch = FROXEL_INJECT_WGSL.match(/let\s+crimsonMistMask\s*=\s*max\(\s*driftSmokeMask\s*,\s*rainMist\s*\*\s*([0-9.]+)\s*\)/)
  cpuCheck(
    Boolean(supprMatch) && Number(supprMatch[1]) >= 0.5,
    `crimsonMistMask suppresses pale ambient washout in rain braking (weight=${supprMatch?.[1] ?? 'missing'} >= 0.5)`,
  )

  // Verify crimson per-meter HDR soft-shoulder blends rain-curtain headroom (0.20->0.46) to tighter drift-smoke
  // Beer-Lambert equilibrium (0.16->0.35 m^-1 -> L_inf = 0.78 linear) with guarded C1 reciprocal (#2096).
  const crMixMatch = FROXEL_INJECT_WGSL.match(
    /let\s+crKnee\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*dm\s*\);\s*let\s+crHead\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*dm\s*\);[\s\S]*?if\s*\(\s*crPeak\s*>\s*crKnee\s*\)\s*\{\s*crScale\s*=\s*\(\s*crKnee\s*\+\s*crHead\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(crPeak\s*-\s*crKnee\)\s*\/\s*max\(\s*crHead\s*,\s*1e-4\s*\)\)\s*\)\s*\)\s*\/\s*max\(\s*crPeak\s*,\s*1e-4\s*\);/,
  )
  const legacyCrCapMatch = FROXEL_INJECT_WGSL.match(
    /if\s*\(\s*crPeak\s*>\s*([0-9.]+)\s*\)\s*\{\s*crScale\s*=\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(crPeak\s*-\s*([0-9.]+)\)\s*\*\s*([0-9.]+)\)\s*\)\s*\)\s*\/\s*crPeak;/,
  )
  cpuCheck(Boolean(crMixMatch), 'FROXEL_INJECT_WGSL declares dm-blended C1 crimson soft-shoulder with guarded divisions')
  if (crMixMatch) {
    const crRainKnee = Number(crMixMatch[1]), crDriftKnee = Number(crMixMatch[2])
    const crRainHead = Number(crMixMatch[3]), crDriftHead = Number(crMixMatch[4])
    const rainCeil = crRainKnee + crRainHead
    const driftCeil = crDriftKnee + crDriftHead
    cpuCheck(
      Math.abs(crRainKnee - 0.20) < 1e-6 && Math.abs(rainCeil - 0.46) < 1e-6 && crDriftKnee <= 0.18 && driftCeil >= 0.30 && driftCeil <= 0.37,
      `froxel crimson HDR soft-shoulder keeps rain untouched (${crRainKnee}->${rainCeil.toFixed(2)}) & bounds drift equilibrium (${crDriftKnee}->${driftCeil.toFixed(2)} m^-1)`,
    )
  }

  // Verify puffs.ts modulates local light by billow folds and applies a chromaticity-preserving soft-shoulder cap (#2096).
  const puffsSrc = readFileSync(fileURLToPath(new URL('../page/puffs.ts', import.meta.url)), 'utf8')
  const puffCapMatch = puffsSrc.match(/fn\s+puffLocalSoftCap\s*\([^)]*\)\s*->\s*vec3f\s*\{([\s\S]*?)\n\}/)
  cpuCheck(Boolean(puffCapMatch), 'puffs.ts defines puffLocalSoftCap WGSL helper for dense brake-lit drift puffs')
  if (puffCapMatch) {
    const body = puffCapMatch[1]
    const hasNanGuard = /\/\s*max\(\s*peak\s*,\s*1e-4\s*\)/.test(body)
    const jsBody = body
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\blet\s+/g, 'const ')
      .replace(/vec3f\(([^)]+)\)/g, 'v3($1)')
      .replace(/return\s+c\s*\*\s*scale;/g, 'return v3(c.r * scale, c.g * scale, c.b * scale);')
    const evalPuffCap = new Function(
      'rgb',
      `const v3 = (a, b = a, c = a) => ({ r: a, g: b, b: c });
       const max = (a, b) => (typeof a === 'number' ? Math.max(a, b) : v3(Math.max(a.r, b.r), Math.max(a.g, b.g), Math.max(a.b, b.b)));
       const select = (f, t, c) => (c ? t : f);
       const exp = Math.exp;
       ${jsBody}`,
    )
    const zero = evalPuffCap({ r: 0, g: 0, b: 0 })
    const dim = evalPuffCap({ r: 0.25, g: 0.15, b: 0.05 })
    const heavy = evalPuffCap({ r: 2.0, g: 0.1, b: 0.05 })
    const mid = evalPuffCap({ r: 0.8, g: 0.04, b: 0.02 })
    const headWhite = evalPuffCap({ r: 8.4, g: 7.8, b: 6.8 })
    const rgRatio = heavy.r / Math.max(heavy.g, 1e-6)
    const headRg = headWhite.r / Math.max(headWhite.g, 1e-6)
    cpuCheck(
      hasNanGuard && Number.isFinite(zero.r) && Math.abs(dim.r - 0.25) < 1e-5 && heavy.r <= 0.82 && heavy.r > mid.r + 0.05 && Math.abs(rgRatio - 20.0) < 1e-3,
      `puffLocalSoftCap preserves dim light (0.25->${dim.r.toFixed(2)}), chroma (R/G=${rgRatio.toFixed(1)}), and billow headroom (0.8->${mid.r.toFixed(2)} < 2.0->${heavy.r.toFixed(2)} <= 0.82)`,
    )
    cpuCheck(
      headWhite.r <= 0.80 && Math.abs(headRg - 8.4 / 7.8) < 1e-3 && /dstFactor:\s*'one-minus-src-alpha'/.test(puffsSrc),
      `puffs.ts caps bright white headlights (8.4->${headWhite.r.toFixed(3)} <= 0.80, R/G=${headRg.toFixed(3)}) with premultiplied over-compositing`,
    )
  }
  cpuCheck(
    /let\s+localBillow\s*=[^\n]*billow[^\n]*round\.z/.test(puffsSrc) && /smoke\s*\+=\s*puffLocalSoftCap\s*\(\s*in\.lit\s*\*\s*localBillow/.test(puffsSrc),
    'puffs.ts modulates local light by billow/round.z folds and passes through puffLocalSoftCap',
  )

  // Verify non-crimson local-light (headlight + streetlamp + ambient) HDR soft-shoulder & Beer-Lambert equilibrium cap (#2096).
  const headMedMatch = FROXEL_INJECT_WGSL.match(
    /let\s+headMedium\s*=\s*isHeadlight\s*\*\s*nightScale\s*\*\s*\(\s*rainMist\s*\*\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*nightVolWeight\s*\)\s*\+\s*driftSmokeMask\s*\*\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*nightVolWeight\s*\)\s*\);/,
  )
  cpuCheck(Boolean(headMedMatch), 'FROXEL_INJECT_WGSL declares headMedium rainMist + driftSmokeMask multipliers')
  const locMixMatch = FROXEL_INJECT_WGSL.match(
    /let\s+driftSigmaEff\s*=\s*clamp\(\s*sigmaT\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\);\s*let\s+locKnee\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\*\s*driftSigmaEff\s*,\s*dm\s*\);\s*let\s+locHead\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\*\s*driftSigmaEff\s*,\s*dm\s*\);\s*let\s+rawNonCrimson\s*=\s*rawLocalScatter\s*\+\s*rawEnvScatter\s*\*\s*dm;[\s\S]*?if\s*\(\s*locPeak\s*>\s*locKnee\s*\)\s*\{\s*locScale\s*=\s*\(\s*locKnee\s*\+\s*locHead\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(locPeak\s*-\s*locKnee\)\s*\/\s*max\(\s*locHead\s*,\s*1e-4\s*\)\)\s*\)\s*\)\s*\/\s*max\(\s*locPeak\s*,\s*1e-4\s*\);/,
  )
  const legacyLocCapMatch = FROXEL_INJECT_WGSL.match(
    /if\s*\(\s*locPeak\s*>\s*([0-9.]+)\s*\)\s*\{\s*locScale\s*=\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(locPeak\s*-\s*([0-9.]+)\)\s*\*\s*([0-9.]+)\)\s*\)\s*\)\s*\/\s*max\(\s*locPeak\s*,\s*1e-4\s*\);/,
  )
  cpuCheck(Boolean(locMixMatch), 'FROXEL_INJECT_WGSL declares equilibrium-coupled dm-blended C1 non-crimson soft-shoulder with guarded divisions')
  const combMixMatch = FROXEL_INJECT_WGSL.match(
    /let\s+combKnee\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*dm\s*\);\s*let\s+combHead\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*dm\s*\);[\s\S]*?if\s*\(\s*combPeak\s*>\s*combKnee\s*\)\s*\{\s*let\s+combScale\s*=\s*\(\s*combKnee\s*\+\s*combHead\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(combPeak\s*-\s*combKnee\)\s*\/\s*max\(\s*combHead\s*,\s*1e-4\s*\)\)\s*\)\s*\)\s*\/\s*max\(\s*combPeak\s*,\s*1e-4\s*\);/,
  )
  const legacyCombCapMatch = FROXEL_INJECT_WGSL.match(
    /if\s*\(\s*combPeak\s*>\s*([0-9.]+)\s*\)\s*\{\s*let\s+combScale\s*=\s*\(\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*\(\s*1\.0\s*-\s*exp\(-\(combPeak\s*-\s*([0-9.]+)\)\s*\*\s*([0-9.]+)\)\s*\)\s*\)\s*\/\s*max\(\s*combPeak\s*,\s*1e-4\s*\);/,
  )
  cpuCheck(Boolean(combMixMatch), 'FROXEL_INJECT_WGSL declares dm-blended combined local+crimson C1 soft-shoulder with guarded divisions')
  const envWakeUnboostedInDrift = /let\s+envWakeBoost\s*=\s*mix\(\s*1\.0\s*\+\s*wakeScatterBoost\s*\*\s*0\.65\s*,\s*1\.0\s*,\s*dm\s*\);/.test(FROXEL_INJECT_WGSL)
  cpuCheck(envWakeUnboostedInDrift, 'FROXEL_INJECT_WGSL does not amplify ambient envWakeBoost above 1.0 inside dense drift smoke')
  const hasWakeClamps =
    /wakeScatterBoost\s*=\s*min\(\s*wakeScatterBoost\s*,\s*[0-9.]+\s*\);/.test(FROXEL_INJECT_WGSL) &&
    /driftSmokeSigmaT\s*=\s*min\(\s*driftSmokeSigmaT\s*,\s*[0-9.]+\s*\);/.test(FROXEL_INJECT_WGSL)
  cpuCheck(hasWakeClamps, 'FROXEL_INJECT_WGSL clamps overlapping drift-smoke wakeScatterBoost and driftSmokeSigmaT')

  if (headMedMatch) {
    const rainA = Number(headMedMatch[1]), rainB = Number(headMedMatch[2])
    const driftA = Number(headMedMatch[3]), driftB = Number(headMedMatch[4])
    cpuCheck(
      Math.abs(rainA - 0.65) < 1e-6 && Math.abs(rainB - 1.45) < 1e-6,
      `headMedium rain-curtain beam boost untouched (a=${rainA}, b=${rainB})`,
    )
    cpuCheck(
      driftA <= 0.20 && driftB <= 0.35,
      `headMedium driftSmokeMask boost moderated (a=${driftA} <= 0.20, b=${driftB} <= 0.35)`,
    )
    const smokeIsoMix = FROXEL_INJECT_WGSL.match(/let\s+smokeIso\s*=\s*mix\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*isHeadlight\s*\);/)
    const isoNonHead = smokeIsoMix ? Number(smokeIsoMix[1]) : 0.32
    const isoHead = smokeIsoMix ? Number(smokeIsoMix[2]) : 0.32
    if (locMixMatch) {
      const sigMin = Number(locMixMatch[1]), sigMax = Number(locMixMatch[2])
      const rainLocKnee = Number(locMixMatch[3]), driftLocKneeMul = Number(locMixMatch[4])
      const rainLocHead = Number(locMixMatch[5]), driftLocHeadMul = Number(locMixMatch[6])
      const rainLocCeil = rainLocKnee + rainLocHead
      const driftEqCeil = driftLocKneeMul + driftLocHeadMul
      cpuCheck(
        Math.abs(rainLocKnee - 0.22) < 1e-6 && Math.abs(rainLocCeil - 0.48) < 1e-6 && sigMin >= 0.005 && sigMax <= 0.45 && driftEqCeil <= 0.42 && driftEqCeil >= 0.30,
        `froxel non-crimson soft-shoulder keeps rain untouched (0.22->${rainLocCeil.toFixed(2)}) & caps drift L_inf=${driftEqCeil.toFixed(2)} <= 0.42`,
      )
    }

    // Evaluate the extracted WGSL local + crimson + env scatter math (supports both dm-blended and legacy shader for failing-before proof, #2096).
    const smoothstep = (e0, e1, x) => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
      return t * t * (3 - 2 * t)
    }
    const mix = (a, b, t) => a + (b - a) * t
    const dualPhase = (cosT, g) => 0.85 * henyeyGreenstein(cosT, g) + 0.15 * henyeyGreenstein(cosT, -0.3)
    const beerLambertIntegrate = (inScatterRgb, sigmaT, lengthMeters) => {
      const tau = sigmaT * lengthMeters
      const factor = tau > 1e-3 ? (1 - Math.exp(-tau)) / Math.max(sigmaT, 1e-6) : lengthMeters * (1 - 0.5 * tau + (tau * tau) / 6)
      return inScatterRgb.map((v) => v * factor)
    }
    const evalExtractedFroxelScatter = ({ driftSmokeMask, sigmaT, wakeScatterBoost, rainMist, nightVolWeight, lights, envLight = [0, 0, 0] }) => {
      const albedo = [0.9, 0.9, 0.9]
      const nightScale = Math.max(0, Math.min(1, nightVolWeight))
      const dm = Math.max(0, Math.min(1, driftSmokeMask))
      const local = [0, 0, 0]
      const crimson = [0, 0, 0]
      for (const l of lights) {
        const d2 = l.dist * l.dist
        const rNorm = d2 / (l.range * l.range)
        const win = 1 - rNorm * rNorm
        const falloff = (win * win) / (1 + d2 / (l.halfDist * l.halfDist))
        const cMax = Math.max(l.col[0], l.col[1], l.col[2])
        const cMin = Math.min(l.col[0], l.col[1], l.col[2])
        const sat = cMax > 1e-4 ? (cMax - cMin) / cMax : 0
        const gbMax = Math.max(l.col[1], l.col[2])
        const isCrimson = smoothstep(0.55, 0.88, sat) * smoothstep(2.6, 5.0, l.col[0] / Math.max(gbMax, 1e-4))
        const isHeadlight = (l.cosOuter > 0.25 && l.aniso >= 0.62 ? 1 : 0) * (1 - smoothstep(0.30, 0.55, sat))
        const bleedBoost = 1 + sat * sat * nightVolWeight * (0.45 + 0.55 * (1 - rNorm))
        let lPhase = dualPhase(l.cosLight, l.aniso)
        if (driftSmokeMask > 0.001) {
          const smokeIso = isoNonHead + (isoHead - isoNonHead) * isHeadlight
          lPhase += (Math.max(lPhase, smokeIso) - lPhase) * (driftSmokeMask * 0.85)
        }
        if (isHeadlight > 0.01 && rainMist > 0.001) {
          lPhase += isHeadlight * rainMist * (0.045 + 0.075 * nightVolWeight)
        }
        const crimsonMedium = isCrimson * nightScale * (driftSmokeMask * (0.70 + 1.00 * nightVolWeight) + rainMist * (0.95 + 1.55 * nightVolWeight))
        const headMedium = isHeadlight * nightScale * (rainMist * (rainA + rainB * nightVolWeight) + driftSmokeMask * (driftA + driftB * nightVolWeight))
        const mediumBoost = 1 + crimsonMedium + headMedium
        const emitCol = [...l.col]
        if (isCrimson > 0.01 && nightScale > 0.001 && (driftSmokeMask > 0.001 || rainMist > 0.001)) {
          const chromaLock = isCrimson * nightScale * Math.max(0, Math.min(1, Math.max(driftSmokeMask, rainMist * 0.95)))
          emitCol[1] *= 1 + (0.25 - 1) * chromaLock
          emitCol[2] *= 1 + (0.18 - 1) * chromaLock
        }
        const m = falloff * l.cone * lPhase * l.volScale * bleedBoost * mediumBoost
        const dst = isCrimson > 0.01 ? crimson : local
        for (let c = 0; c < 3; c++) dst[c] += emitCol[c] * m
      }
      const envWakeBoost = envWakeUnboostedInDrift
        ? mix(1 + wakeScatterBoost * 0.65, 1.0, dm)
        : (driftSmokeMask > 0.001 ? 1 + wakeScatterBoost * 0.20 : 1 + wakeScatterBoost * 0.65)
      const localWakeBoost = driftSmokeMask > 0.001 ? 1 + wakeScatterBoost * 0.90 : 1 + wakeScatterBoost * 0.65
      const crimsonWakeBoost = localWakeBoost + (1 + wakeScatterBoost * 0.95 - localWakeBoost) * nightScale
      const rawCrimson = crimson.map((v, i) => albedo[i] * v * sigmaT * crimsonWakeBoost)
      const crimsonMistMask = Math.max(driftSmokeMask, rainMist * 0.65)
      let envSuppr = 1.0
      let nonCrimsonTint = [1, 1, 1]
      if (crimsonMistMask > 0.001 && crimson[0] > 0.05 && nightScale > 0.001) {
        const crDom = Math.max(0, Math.min(1, crimsonMistMask * smoothstep(0.05, 0.35, crimson[0]) * nightScale))
        envSuppr = mix(1.0, 0.38, crDom)
        nonCrimsonTint = [1 + (0.78 - 1) * crDom, 1 + (0.28 - 1) * crDom, 1 + (0.22 - 1) * crDom]
      }
      const crKnee = crMixMatch ? mix(Number(crMixMatch[1]), Number(crMixMatch[2]), dm) : (legacyCrCapMatch ? Number(legacyCrCapMatch[1]) : Infinity)
      const crHead = crMixMatch ? mix(Number(crMixMatch[3]), Number(crMixMatch[4]), dm) : (legacyCrCapMatch ? Number(legacyCrCapMatch[3]) : 0)
      const crInvHead = crMixMatch ? 1 / Math.max(crHead, 1e-4) : (legacyCrCapMatch ? Number(legacyCrCapMatch[5]) : 0)
      const crPeak = Math.max(rawCrimson[0], rawCrimson[1], rawCrimson[2])
      const crScale = crPeak > crKnee ? (crKnee + crHead * (1 - Math.exp(-(crPeak - crKnee) * crInvHead))) / Math.max(crPeak, 1e-4) : 1
      const rawEnv = envLight.map((v, i) => albedo[i] * v * envWakeBoost * envSuppr * nonCrimsonTint[i] * sigmaT)
      const rawLocal = local.map((v, i) => albedo[i] * v * localWakeBoost * nonCrimsonTint[i] * sigmaT)
      const driftSigmaEff = locMixMatch ? Math.max(Number(locMixMatch[1]), Math.min(Number(locMixMatch[2]), sigmaT)) : sigmaT
      const locKnee = locMixMatch
        ? mix(Number(locMixMatch[3]), Number(locMixMatch[4]) * driftSigmaEff, dm)
        : (legacyLocCapMatch ? Number(legacyLocCapMatch[1]) : Infinity)
      const locHead = locMixMatch
        ? mix(Number(locMixMatch[5]), Number(locMixMatch[6]) * driftSigmaEff, dm)
        : (legacyLocCapMatch ? Number(legacyLocCapMatch[3]) : 0)
      const locInvHead = locMixMatch ? 1 / Math.max(locHead, 1e-4) : (legacyLocCapMatch ? Number(legacyLocCapMatch[5]) : 0)
      const rawNonCrimson = locMixMatch ? [0, 1, 2].map((i) => rawLocal[i] + rawEnv[i] * dm) : rawLocal
      const locPeak = Math.max(rawNonCrimson[0], rawNonCrimson[1], rawNonCrimson[2])
      const locScale = locPeak > locKnee ? (locKnee + locHead * (1 - Math.exp(-(locPeak - locKnee) * locInvHead))) / Math.max(locPeak, 1e-4) : 1
      const combKnee = combMixMatch ? mix(Number(combMixMatch[1]), Number(combMixMatch[2]), dm) : (legacyCombCapMatch ? Number(legacyCombCapMatch[1]) : Infinity)
      const combHead = combMixMatch ? mix(Number(combMixMatch[3]), Number(combMixMatch[4]), dm) : (legacyCombCapMatch ? Number(legacyCombCapMatch[3]) : 0)
      const combInvHead = combMixMatch ? 1 / Math.max(combHead, 1e-4) : (legacyCombCapMatch ? Number(legacyCombCapMatch[5]) : 0)
      let comb = [0, 1, 2].map((i) => rawNonCrimson[i] * locScale + rawCrimson[i] * crScale)
      const combPeak = Math.max(comb[0], comb[1], comb[2])
      if (combPeak > combKnee) {
        const combScale = (combKnee + combHead * (1 - Math.exp(-(combPeak - combKnee) * combInvHead))) / Math.max(combPeak, 1e-4)
        comb = comb.map((v) => v * combScale)
      }
      const inScatter = locMixMatch ? [0, 1, 2].map((i) => rawEnv[i] * (1 - dm) + comb[i]) : [0, 1, 2].map((i) => rawEnv[i] + comb[i])
      return { rgb: inScatter, peak: Math.max(inScatter[0], inScatter[1], inScatter[2]), locScale, rawLocPeak: locPeak }
    }

    const pairedHeadlights = [
      { col: [8.4, 7.8, 6.8], dist: 15, range: 1000, halfDist: 82, cosOuter: 0.77, aniso: 0.72, volScale: 1.45, cone: 1.0, cosLight: -0.95 },
      { col: [8.4, 7.8, 6.8], dist: 15, range: 1000, halfDist: 82, cosOuter: 0.77, aniso: 0.72, volScale: 1.45, cone: 1.0, cosLight: -0.95 },
    ]
    const overheadStreetlamp = [
      { col: [14.0, 9.2, 3.4], dist: 38, range: 260, halfDist: 65, cosOuter: -2.0, aniso: 0.55, volScale: 1.35, cone: 1.0, cosLight: 0.35 },
    ]
    const brakeLight = [
      { col: [2.85, 0.12, 0.034], dist: 12, range: 56, halfDist: 14, cosOuter: 0.44, aniso: 0.56, volScale: 0.72, cone: 1.0, cosLight: 0.9 },
    ]
    const nightEnv = [0.09, 0.07, 0.06]

    const denseSmokeHead = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 1.8, wakeScatterBoost: 1.0, rainMist: 0.85, nightVolWeight: 0.95, lights: pairedHeadlights,
    })
    const denseHeadRg = denseSmokeHead.rgb[0] / Math.max(denseSmokeHead.rgb[1], 1e-6)
    cpuCheck(
      Number.isFinite(denseSmokeHead.peak) && denseSmokeHead.peak <= 0.19 && denseSmokeHead.peak >= 0.12 && Math.abs(denseHeadRg - 8.4 / 7.8) < 1e-3,
      `paired headlights in dense kind==3 smoke bounded (raw=${denseSmokeHead.rawLocPeak.toFixed(1)} -> peak=${denseSmokeHead.peak.toFixed(3)} m^-1 in [0.12, 0.19], R/G=${denseHeadRg.toFixed(3)})`,
    )

    // Beer-Lambert integrated radiance over L = 12 m of dense kind==3 tire smoke (sigmaT = 0.45 m^-1, #2096).
    const blHeadLamp = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 0.45, wakeScatterBoost: 2.2, rainMist: 0.85, nightVolWeight: 0.95,
      lights: [...pairedHeadlights, ...overheadStreetlamp], envLight: nightEnv,
    })
    const blHeadLampInt = beerLambertIntegrate(blHeadLamp.rgb, 0.45, 12.0)
    const blHeadLampPeak = Math.max(...blHeadLampInt)
    cpuCheck(
      Number.isFinite(blHeadLampPeak) && blHeadLampPeak <= 0.45 && blHeadLampPeak >= 0.20,
      `Beer-Lambert 12 m dense smoke (headlights + streetlamp + env): L_int=${blHeadLampPeak.toFixed(3)} linear in [0.20, 0.45] (no bloom whiteout)`,
    )

    // Intermediate smoke density (sigmaT = 0.15 m^-1, 4-5 wakes ahead of hood) & lights-off streetlamp dome guard (#2096).
    const blMidHeadLamp = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 0.15, wakeScatterBoost: 1.8, rainMist: 0.85, nightVolWeight: 0.95,
      lights: [...pairedHeadlights, ...overheadStreetlamp], envLight: nightEnv,
    })
    const blMidInt = beerLambertIntegrate(blMidHeadLamp.rgb, 0.15, 12.0)
    const blMidPeak = Math.max(...blMidInt)
    cpuCheck(
      Number.isFinite(blMidPeak) && blMidPeak <= 0.45 && blMidPeak >= 0.15,
      `Beer-Lambert 12 m medium smoke (sigmaT=0.15, headlights + streetlamp): L_int=${blMidPeak.toFixed(3)} linear in [0.15, 0.45]`,
    )

    const blLightsOffLamp = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 0.45, wakeScatterBoost: 2.2, rainMist: 0.85, nightVolWeight: 0.95,
      lights: overheadStreetlamp, envLight: nightEnv,
    })
    const blLightsOffInt = beerLambertIntegrate(blLightsOffLamp.rgb, 0.45, 12.0)
    const blLightsOffPeak = Math.max(...blLightsOffInt)
    cpuCheck(
      Number.isFinite(blLightsOffPeak) && blLightsOffPeak <= 0.45 && blLightsOffPeak >= 0.15,
      `Beer-Lambert 12 m lights-off smoke (overhead streetlamp + env): L_int=${blLightsOffPeak.toFixed(3)} linear in [0.15, 0.45] (no amber dome)`,
    )

    // High-speed crimson brake + drift wake (L = 12 m, sigmaT = 0.45 m^-1) stays vivid textured crimson without R>=250 clipping (#2096).
    const crimsonOnlySmoke = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 0.45, wakeScatterBoost: 2.0, rainMist: 0.85, nightVolWeight: 0.95, lights: brakeLight,
    })
    const blCrimsonInt = beerLambertIntegrate(crimsonOnlySmoke.rgb, 0.45, 12.0)
    const crimsonRg = blCrimsonInt[0] / Math.max(blCrimsonInt[1], 1e-6)
    cpuCheck(
      blCrimsonInt[0] >= 0.45 && blCrimsonInt[0] <= 0.84 && crimsonRg >= 20.0,
      `Beer-Lambert 12 m high-speed crimson brake smoke: L_int.R=${blCrimsonInt[0].toFixed(3)} linear in [0.45, 0.84], R/G=${crimsonRg.toFixed(1)}x >= 20x`,
    )

    // Normal rain-curtain headlight beam (driftSmokeMask = 0, rainMist = 0.85) stays 100% untouched.
    const rainCurtainHead = evalExtractedFroxelScatter({
      driftSmokeMask: 0.0, sigmaT: 0.008, wakeScatterBoost: 0.0, rainMist: 0.85, nightVolWeight: 0.95, lights: pairedHeadlights,
    })
    const dryClearHead = evalExtractedFroxelScatter({
      driftSmokeMask: 0.0, sigmaT: 0.008, wakeScatterBoost: 0.0, rainMist: 0.0, nightVolWeight: 0.95, lights: pairedHeadlights,
    })
    const rainVsDry = rainCurtainHead.peak / Math.max(dryClearHead.peak, 1e-6)
    cpuCheck(
      rainCurtainHead.locScale === 1 && rainCurtainHead.peak > 0.04 && rainCurtainHead.peak < 0.20 && rainVsDry > 2.5,
      `normal rain-curtain headlight beams untouched (peak=${rainCurtainHead.peak.toFixed(4)} m^-1, locScale=${rainCurtainHead.locScale}, rain/dry=${rainVsDry.toFixed(1)}x > 2.5x)`,
    )

    const overlapHeadBrake = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 0.45, wakeScatterBoost: 2.0, rainMist: 0.85, nightVolWeight: 0.95,
      lights: [...pairedHeadlights, ...overheadStreetlamp, ...brakeLight], envLight: nightEnv,
    })
    const blOverlapInt = beerLambertIntegrate(overlapHeadBrake.rgb, 0.45, 12.0)
    const blOverlapPeak = Math.max(...blOverlapInt)
    cpuCheck(
      Number.isFinite(blOverlapPeak) && overlapHeadBrake.peak <= 0.445 && blOverlapPeak <= 0.98,
      `overlapping headlights + streetlamp + crimson brakes in dense smoke capped (peak=${overlapHeadBrake.peak.toFixed(3)} m^-1 <= 0.445, L_int=${blOverlapPeak.toFixed(3)} <= 0.98)`,
    )

    const zeroLight = evalExtractedFroxelScatter({
      driftSmokeMask: 1.0, sigmaT: 1.8, wakeScatterBoost: 1.0, rainMist: 0.85, nightVolWeight: 0.95, lights: [], envLight: [0, 0, 0],
    })
    cpuCheck(Number.isFinite(zeroLight.peak) && zeroLight.peak === 0, 'zero local lights & zero ambient stay finite 0.0 (no NaN)')
  }

  return cpuFailures
}

const cpuFailures = runCpuChecks()
if (has('cpu')) {
  console.log(`\nfroxel-fog --cpu: ${cpuFailures.length ? `FAIL (${cpuFailures.length})\n  - ${cpuFailures.join('\n  - ')}` : 'PASS'}`)
  process.exit(cpuFailures.length ? 1 : 0)
}
if (cpuFailures.length) {
  console.error(`CPU froxel-fog checks failed:\n  - ${cpuFailures.join('\n  - ')}`)
  process.exit(1)
}

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-froxel', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
  )
  await page.goto(`${url}/probe-froxel`)

  const result = await page.evaluate(async () => {
    const { openGpu, camera, depthFor } = await import('/probe/gpu.ts')
    const {
      createFroxelFog,
      depthToSlice,
      sliceToDepth,
      henyeyGreenstein,
      DEFAULT_FROXEL_DIMS,
      DEFAULT_NEAR_DIST,
      DEFAULT_MAX_DIST,
    } = await import('/page/froxel-fog.ts')

    const gpu = await openGpu()
    const { device } = gpu

    // Decode IEEE 754 binary16 -> JS float64 (preserving NaN / Infinity detection).
    const f16ToF32 = (bits) => {
      const sign = (bits & 0x8000) ? -1 : 1
      const exp = (bits >> 10) & 0x1f
      const frac = bits & 0x03ff
      if (exp === 0) return sign * (frac / 1024) * 6.103515625e-5
      if (exp === 31) return frac ? Number.NaN : sign * Number.POSITIVE_INFINITY
      return sign * (1 + frac / 1024) * Math.pow(2, exp - 15)
    }

    // Read full 160x90x64 rgba16float integrated volume into Float32Array (W*H*D*4).
    const [W, H, D] = DEFAULT_FROXEL_DIMS
    const bytesPerRow = Math.ceil((W * 8) / 256) * 256 // 1280 bytes (exact multiple of 256)
    const totalBytes = bytesPerRow * H * D
    const readBuf = device.createBuffer({
      size: totalBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })

    const readVolume = async (tex) => {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer(
        { texture: tex, origin: [0, 0, 0] },
        { buffer: readBuf, bytesPerRow, rowsPerImage: H },
        [W, H, D],
      )
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      await readBuf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0))
      readBuf.unmap()
      const rowU16 = bytesPerRow >> 1
      const out = new Float32Array(W * H * D * 4)
      let nonFinite = 0
      for (let z = 0; z < D; z++) {
        const zBase = z * H * rowU16
        const oZ = z * H * W * 4
        for (let y = 0; y < H; y++) {
          const yBase = zBase + y * rowU16
          const oY = oZ + y * W * 4
          for (let x = 0; x < W; x++) {
            const s = yBase + x * 4
            const o = oY + x * 4
            for (let c = 0; c < 4; c++) {
              const v = f16ToF32(u16[s + c])
              if (!Number.isFinite(v)) nonFinite++
              out[o + c] = v
            }
          }
        }
      }
      return { data: out, nonFinite }
    }

    const at = (vol, x, y, z) => {
      const o = ((z * H + y) * W + x) * 4
      return [vol[o], vol[o + 1], vol[o + 2], vol[o + 3]]
    }
    const lum = (rgba) => rgba[0] * 0.2126 + rgba[1] * 0.7152 + rgba[2] * 0.0722

    // ── 0. Pure JS slice math & phase check ────────────────────────────────────
    let maxSliceErr = 0
    for (let s = 0; s <= D; s += 0.5) {
      const d = sliceToDepth(s, D, DEFAULT_NEAR_DIST, DEFAULT_MAX_DIST)
      const sBack = depthToSlice(d, D, DEFAULT_NEAR_DIST, DEFAULT_MAX_DIST)
      maxSliceErr = Math.max(maxSliceErr, Math.abs(sBack - s))
    }
    const nearSliceMeters = (sliceToDepth(1, D) - sliceToDepth(0, D)) * 0.1
    const farDepthMeters = sliceToDepth(D, D) * 0.1
    const hgRatio = henyeyGreenstein(1, 0.65) / henyeyGreenstein(0, 0.65)

    const fog = await createFroxelFog(device, DEFAULT_FROXEL_DIMS)
    const aspect = 16 / 9

    // ── Test 1: Zero-density / clear air + HDR composite identity ──────────────
    const viewClear = camera([0, 200, 0], [0, 200, 100], 60)
    {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewClear,
        aspect,
        baseDensity: 0,
        heightDensity: 0,
        extinctionScale: 0,
        localLights: [],
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const clearVol = await readVolume(fog.integratedTexture)
    let clearMinT = Infinity, clearMaxT = -Infinity, clearMaxScatter = 0
    for (let i = 0; i < clearVol.data.length; i += 4) {
      const r = clearVol.data[i], g = clearVol.data[i + 1], b = clearVol.data[i + 2], t = clearVol.data[i + 3]
      clearMinT = Math.min(clearMinT, t)
      clearMaxT = Math.max(clearMaxT, t)
      clearMaxScatter = Math.max(clearMaxScatter, Math.abs(r), Math.abs(g), Math.abs(b))
    }

    // Verify composite pass (`apply`) preserves clear HDR scene and fogs dense scene.
    const hdrTex = device.createTexture({
      size: [64, 36],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const hdrDepth = depthFor(device, [64, 36])
    const hdrRead = device.createBuffer({ size: 512 * 36, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const compositeOnce = async (clearCol) => {
      const enc = device.createCommandEncoder()
      enc.beginRenderPass({
        colorAttachments: [{ view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: clearCol }],
        depthStencilAttachment: { view: hdrDepth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      }).end()
      fog.apply(enc, { target: hdrTex.createView(), format: 'rgba16float', depth: hdrDepth.createView() })
      enc.copyTextureToBuffer({ texture: hdrTex }, { buffer: hdrRead, bytesPerRow: 512, rowsPerImage: 36 }, [64, 36])
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      await hdrRead.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(hdrRead.getMappedRange().slice(0))
      hdrRead.unmap()
      const o = 18 * 256 + 32 * 4
      return [f16ToF32(u16[o]), f16ToF32(u16[o + 1]), f16ToF32(u16[o + 2]), f16ToF32(u16[o + 3])]
    }
    const clearCompositePx = await compositeOnce([0.4, 0.6, 0.8, 1.0])
    const clearCompositeErr = Math.max(
      Math.abs(clearCompositePx[0] - 0.4),
      Math.abs(clearCompositePx[1] - 0.6),
      Math.abs(clearCompositePx[2] - 0.8),
    )

    // ── Test 2: Beer-Lambert monotonic extinction & SF marine-layer height fog ──
    const viewHeight = camera([0, 400, 0], [0, 400, 100], 60)
    {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewHeight,
        aspect,
        time: 1.5,
        baseDensity: 0.0004,
        heightDensity: 0.024,
        heightBase: 0,
        heightTop: 900,
        heightFalloff: 200,
        noiseAmount: 0.2,
        sunDir: [0.3, 0.6, 0.74],
        sunColor: [1.5, 1.35, 1.15],
        localLights: [],
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const heightVol = await readVolume(fog.integratedTexture)
    let monotonicViolations = 0
    let prevT = 1.0
    const centerT = []
    for (let z = 0; z < D; z++) {
      const v = at(heightVol.data, W >> 1, H >> 1, z)
      centerT.push(v[3])
      if (v[3] > prevT + 5e-4) monotonicViolations++
      prevT = v[3]
    }
    // Low-altitude row (y = 78, looking down into marine bank) vs high-altitude row (y = 8, looking up above ceiling).
    const lowFarT = at(heightVol.data, W >> 1, 78, D - 1)[3]
    const highFarT = at(heightVol.data, W >> 1, 8, D - 1)[3]
    const foggedCompositePx = await compositeOnce([0.0, 0.0, 0.0, 1.0])
    const foggedCompositeLum = lum(foggedCompositePx)

    // ── Test 3: Spotlight headlight cone & point street lamp + forward HG peak ──
    const viewLights = camera([0, 25, 0], [0, 25, 100], 60)
    // Position the warm street lamp on the camera's left (-right) so screen right (x = W - 12) stays dark outside both lights.
    const lampPos = [
      viewLights.eye[0] - viewLights.right[0] * 110 + viewLights.up[0] * 35 + viewLights.forward[0] * 220,
      viewLights.eye[1] - viewLights.right[1] * 110 + viewLights.up[1] * 35 + viewLights.forward[1] * 220,
      viewLights.eye[2] - viewLights.right[2] * 110 + viewLights.up[2] * 35 + viewLights.forward[2] * 220,
    ]
    {
      const enc = device.createCommandEncoder()
      fog.beginLights()
      // Forward-pointing headlight spot cone straight ahead of camera.
      fog.addSpot(
        0, 25, 15,
        0, 0, 1,
        80, 74, 62,
        450,
        Math.cos((16 * Math.PI) / 180),
        Math.cos((7 * Math.PI) / 180),
        120,
        0.65,
        1.0,
      )
      // Warm SF street lamp point light on the left-upper midground.
      fog.addPoint(lampPos[0], lampPos[1], lampPos[2], 45, 24, 8, 220, 65, 0.55, 1.0)
      fog.update(enc, {
        view: viewLights,
        aspect,
        baseDensity: 0.02,
        heightDensity: 0,
        noiseAmount: 0,
        sunColor: [0, 0, 0],
        ambientSky: [0, 0, 0],
        ambientGround: [0, 0, 0],
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const lightsVol = await readVolume(fog.integratedTexture)
    const insideCone = at(lightsVol.data, W >> 1, H >> 1, D - 1)
    const outsideCone = at(lightsVol.data, W - 12, H >> 1, D - 1)
    const insideConeLum = lum(insideCone)
    const outsideConeLum = lum(outsideCone)
    const coneContrast = insideConeLum / Math.max(outsideConeLum, 1e-6)

    // Find brightest froxel on the left half near the warm street lamp (x in 15..55, y in 20..50).
    let lampBest = [0, 0, 0, 1]
    let lampBestLum = 0
    for (let y = 20; y <= 50; y++) {
      for (let x = 15; x <= 55; x++) {
        const px = at(lightsVol.data, x, y, D - 1)
        const l = lum(px)
        if (l > lampBestLum) { lampBestLum = l; lampBest = px }
      }
    }
    const lampWarm = lampBest[0] > lampBest[1] && lampBest[1] > lampBest[2]

    // Test 3b: Forward-scattering HG peak (oncoming beam toward camera vs back-scatter beam away from camera at identical distance).
    const measureSpotSymmetry = async (posZ, dirZ) => {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewLights,
        aspect,
        baseDensity: 0.02,
        heightDensity: 0,
        noiseAmount: 0,
        sunColor: [0, 0, 0],
        ambientSky: [0, 0, 0],
        ambientGround: [0, 0, 0],
        localLights: [{
          kind: 'spot',
          position: [0, 25, posZ],
          direction: [0, 0, dirZ],
          color: [80, 80, 80],
          range: 250,
          halfDist: 80,
          cosOuter: Math.cos((20 * Math.PI) / 180),
          cosInner: Math.cos((10 * Math.PI) / 180),
          anisotropy: 0.72,
        }],
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
      const v = await readVolume(fog.integratedTexture)
      return lum(at(v.data, W >> 1, H >> 1, D - 1))
    }
    // Both beams illuminate the same [50..250] cell segment along +Z; one travels toward eye (cosTheta=+1), one away (cosTheta=-1).
    const forwardPeakLum = await measureSpotSymmetry(260, -1)
    const backScatterLum = await measureSpotSymmetry(40, 1)
    const forwardScatterRatio = forwardPeakLum / Math.max(backScatterLum, 1e-6)

    // Test 3c: Toroidal SunMaps voxel shadow shafts at San Francisco world coordinates (f64 wrapped).
    const sunSide = 64
    const sunTexel = 8
    const sunMapTex = device.createTexture({
      label: 'test-froxel-sunmap',
      size: [sunSide, sunSide],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    const sfEye = [516000, 300, 664000]
    const viewSf = camera(sfEye, [sfEye[0], sfEye[1], sfEye[2] + 100], 60)
    // Sun directly along +Z (facing camera forward): u = [1,0,0], v = [0,1,0], dir = [0,0,1].
    // Shadow the left half (u < eyeU wrapped) with a huge blocker distance; leave right half open (-1e30).
    const sunU = [1, 0, 0]
    const sunV = [0, 1, 0]
    const sunDir = [0, 0, 1]
    const eyeU = (((sfEye[0] * sunU[0]) / sunTexel) % sunSide + sunSide) % sunSide
    const eyeV = (((sfEye[1] * sunV[1]) / sunTexel) % sunSide + sunSide) % sunSide
    const eyeS = sfEye[2] * sunDir[2]
    const sunData = new Float32Array(sunSide * sunSide)
    for (let y = 0; y < sunSide; y++) {
      for (let x = 0; x < sunSide; x++) {
        // Signed wrapped offset from eyeU in [-sunSide/2, sunSide/2)
        let dx = x - eyeU
        if (dx >= sunSide / 2) dx -= sunSide
        if (dx < -sunSide / 2) dx += sunSide
        // Left half of camera view (world +X is left when looking +Z in right-handed? Wait: right = forward x up = (0,0,1)x(0,1,0) = (-1,0,0), so dx < 0 is right!)
        sunData[y * sunSide + x] = dx >= 0 ? eyeS + 1e6 : -1e30
      }
    }
    device.queue.writeTexture({ texture: sunMapTex }, sunData, { bytesPerRow: sunSide * 4 }, [sunSide, sunSide])
    {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewSf,
        aspect,
        baseDensity: 0.008,
        heightDensity: 0,
        noiseAmount: 0,
        sunDir,
        sunColor: [4.5, 3.2, 1.8],
        sunAnisotropy: 0.72,
        sunVisibility: 1.0,
        ambientSky: [0, 0, 0],
        ambientGround: [0, 0, 0],
        localLights: [],
        sunMap: {
          view: sunMapTex.createView(),
          u: sunU,
          v: sunV,
          dir: sunDir,
          texel: sunTexel,
          sunSide,
          sunAroundTexels: 28,
          eyeU,
          eyeV,
          eyeS,
          minVisibility: 0.12,
        },
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const sunMapVol = await readVolume(fog.integratedTexture)
    // Sample mid-distance slice well inside ±28 texels (±224 cells) around the camera.
    const sunMapLeftLum = lum(at(sunMapVol.data, W >> 2, H >> 1, 24))
    const sunMapRightLum = lum(at(sunMapVol.data, (W * 3) >> 2, H >> 1, 24))
    const sunMapShadowRatio = Math.max(sunMapLeftLum, sunMapRightLum) / Math.max(Math.min(sunMapLeftLum, sunMapRightLum), 1e-6)
    sunMapTex.destroy()

    // Test 3d (#2095): Crimson taillight/brake glow inside kind==3 drift-smoke wakes & rain curtains + twin headlight boost in rain.
    const evalNightLocal = async (localLights, opts = {}) => {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewLights,
        aspect,
        nearDist: opts.nearDist ?? 24,
        ambientNearDist: opts.ambientNearDist ?? 0,
        baseDensity: opts.baseDensity ?? 0.002,
        weatherFrontX: opts.weatherFrontX,
        heightDensity: 0,
        noiseAmount: 0,
        sunColor: [0, 0, 0],
        ambientSky: [0, 0, 0],
        ambientGround: [0, 0, 0],
        rainCurtains: opts.rainCurtains ?? 0,
        nightUrbanDome: opts.nightUrbanDome ?? 0,
        neonBleedGain: opts.neonBleedGain ?? 0.95,
        localLights,
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
      const v = await readVolume(fog.integratedTexture)
      return { px: at(v.data, W >> 1, H >> 1, D - 1), nonFinite: v.nonFinite }
    }
    const brakeLight = [{
      kind: 'spot',
      position: [0, 25, 110],
      direction: [0, 0, -1],
      color: [2.85, 0.12, 0.034],
      range: 56,
      halfDist: 14,
      cosOuter: 0.44,
      cosInner: 0.82,
      anisotropy: 0.56,
      volumetricScale: 0.72,
    }]
    fog.clearWakes()
    const dryBrake = await evalNightLocal(brakeLight, { baseDensity: 0.002, rainCurtains: 0 })
    fog.pushDriftSmokeWake([0, 25, 92], [1, 0, 0], 24, 0.9, 2.0)
    const smokeBrake = await evalNightLocal(brakeLight, { baseDensity: 0.002, rainCurtains: 0 })
    fog.clearWakes()
    const rainBrake = await evalNightLocal(brakeLight, { baseDensity: 0.002, rainCurtains: 0.9 })
    const playerHeadLight = [{
      kind: 'spot',
      position: [0, 25, 15],
      direction: [0, 0, 1],
      color: [6.4, 5.95, 5.25],
      range: 1000,
      halfDist: 82,
      cosOuter: 0.77,
      cosInner: 0.96,
      anisotropy: 0.72,
      volumetricScale: 1.45,
    }]
    const dryHead = await evalNightLocal(playerHeadLight, { baseDensity: 0.004, rainCurtains: 0 })
    const rainHead = await evalNightLocal(playerHeadLight, { baseDensity: 0.004, rainCurtains: 0.9 })
    // SF chase-camera near-field proof (4-6 m = 40-60 cells from camera, ambientNearDist = 110 cells) + daytime control (neonBleedGain = 0).
    const chaseBrakeLight = [{
      ...brakeLight[0],
      position: [0, 25, 58],
    }]
    fog.clearWakes()
    fog.pushDriftSmokeWake([0, 25, 48], [1, 0, 0], 18, 0.9, 2.0)
    const chaseSmokeNight = await evalNightLocal(chaseBrakeLight, { nearDist: 24, ambientNearDist: 110, baseDensity: 0.002, rainCurtains: 0, neonBleedGain: 0.95 })
    const chaseSmokeDay = await evalNightLocal(chaseBrakeLight, { nearDist: 24, ambientNearDist: 110, baseDensity: 0.002, rainCurtains: 0, neonBleedGain: 0, nightUrbanDome: 0 })
    fog.clearWakes()
    const rainBrakeDay = await evalNightLocal(brakeLight, { baseDensity: 0.002, rainCurtains: 0.9, neonBleedGain: 0, nightUrbanDome: 0 })
    const dryBrakeDay = await evalNightLocal(brakeLight, { baseDensity: 0.002, rainCurtains: 0, neonBleedGain: 0, nightUrbanDome: 0 })
    const smokeBrakeNonFinite = dryBrake.nonFinite + smokeBrake.nonFinite + rainBrake.nonFinite + dryHead.nonFinite + rainHead.nonFinite + chaseSmokeNight.nonFinite + chaseSmokeDay.nonFinite + rainBrakeDay.nonFinite + dryBrakeDay.nonFinite
    const smokeBrakeBoost = smokeBrake.px[0] / Math.max(dryBrake.px[0], 1e-6)
    const rainBrakeBoost = rainBrake.px[0] / Math.max(dryBrake.px[0], 1e-6)
    const rainHeadBoost = lum(rainHead.px) / Math.max(lum(dryHead.px), 1e-6)
    const smokeCrimsonRg = smokeBrake.px[0] / Math.max(smokeBrake.px[1], 1e-6)
    const smokeCrimsonRb = smokeBrake.px[0] / Math.max(smokeBrake.px[2], 1e-6)
    const rainCrimsonRg = rainBrake.px[0] / Math.max(rainBrake.px[1], 1e-6)
    const chaseSmokeNightR = chaseSmokeNight.px[0]
    const chaseSmokeNightOverDay = chaseSmokeNight.px[0] / Math.max(chaseSmokeDay.px[0], 1e-6)
    const dayRainBrakeRatio = rainBrakeDay.px[0] / Math.max(dryBrakeDay.px[0], 1e-6)

    // ── Test 4: Temporal convergence, camera motion & instant reset ────────────
    const samplePatch = (data) => {
      const vals = []
      for (let z = 12; z < 48; z += 4) {
        for (let y = 30; y < 60; y += 6) {
          for (let x = 50; x < 110; x += 10) {
            const p = at(data, x, y, z)
            vals.push(p[0], p[1], p[2], p[3])
          }
        }
      }
      return vals
    }
    const rmsDelta = (a, b) => {
      let sum = 0
      for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d }
      return Math.sqrt(sum / a.length)
    }
    const viewTemporal = camera([0, 300, 0], [0, 300, 100], 60)
    // Unjittered reference for measuring jitter-noise variance reduction across temporal accumulation.
    {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewTemporal,
        aspect,
        time: 0,
        baseDensity: 0.001,
        heightDensity: 0.02,
        heightBase: 0,
        heightTop: 1000,
        heightFalloff: 250,
        noiseAmount: 0.9,
        noiseScale: 1 / 400,
        sunDir: [0.4, 0.5, 0.76],
        sunColor: [1.6, 1.4, 1.1],
        localLights: [],
        temporalJitter: false,
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const refPatch = samplePatch((await readVolume(fog.integratedTexture)).data)

    const patches = []
    let temporalNonFinite = 0
    for (let f = 0; f < 12; f++) {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewTemporal,
        aspect,
        time: 0, // frozen wind so variance comes purely from Z-slice jitter converging
        baseDensity: 0.001,
        heightDensity: 0.02,
        heightBase: 0,
        heightTop: 1000,
        heightFalloff: 250,
        noiseAmount: 0.9,
        noiseScale: 1 / 400, // high-frequency wisps to stress Z-jitter convergence
        sunDir: [0.4, 0.5, 0.76],
        sunColor: [1.6, 1.4, 1.1],
        localLights: [],
        temporalAlpha: 0.12,
        temporalJitter: true,
        reset: f === 0,
      })
      device.queue.submit([enc.finish()])
      const v = await readVolume(fog.integratedTexture)
      temporalNonFinite += v.nonFinite
      patches.push(samplePatch(v.data))
    }
    const frame0Err = rmsDelta(patches[0], refPatch)
    const frame11Err = rmsDelta(patches[11], refPatch)
    const earlyDelta = rmsDelta(patches[0], patches[1])
    const lateDelta = rmsDelta(patches[10], patches[11])

    // Camera motion across 6 frames (translate + yaw).
    let motionNonFinite = 0
    for (let f = 0; f < 6; f++) {
      const yaw = f * 0.04
      const eye = [f * 12, 300 + f * 3, f * 35]
      const target = [eye[0] + Math.sin(yaw) * 100, eye[1], eye[2] + Math.cos(yaw) * 100]
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: camera(eye, target, 60),
        aspect,
        time: f * 0.016,
        baseDensity: 0.001,
        heightDensity: 0.018,
        noiseAmount: 0.7,
        temporalAlpha: 0.1,
        temporalJitter: true,
      })
      device.queue.submit([enc.finish()])
    }
    const motionVol = await readVolume(fog.integratedTexture)
    motionNonFinite = motionVol.nonFinite

    // Instant reset: switch to zero density with reset: true and confirm zero ghosting in 1 frame.
    {
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view: viewTemporal,
        aspect,
        baseDensity: 0,
        heightDensity: 0,
        extinctionScale: 0,
        localLights: [],
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const resetVol = await readVolume(fog.integratedTexture)
    let resetMinT = Infinity, resetMaxScatter = 0
    for (let i = 0; i < resetVol.data.length; i += 4) {
      resetMinT = Math.min(resetMinT, resetVol.data[i + 3])
      resetMaxScatter = Math.max(resetMaxScatter, Math.abs(resetVol.data[i]), Math.abs(resetVol.data[i + 1]), Math.abs(resetVol.data[i + 2]))
    }

    // ── Test 5: GPU Performance (timestamp-query + paced batch) ────────────────
    const perfLights = [
      { kind: 'spot', position: [-8, 12, 20], direction: [0, -0.05, 1], color: [50, 48, 42], range: 450, cosOuter: 0.92, cosInner: 0.97 },
      { kind: 'spot', position: [8, 12, 20], direction: [0, -0.05, 1], color: [50, 48, 42], range: 450, cosOuter: 0.92, cosInner: 0.97 },
      { kind: 'point', position: [-60, 75, 160], color: [24, 15, 7], range: 220 },
      { kind: 'point', position: [60, 75, 280], color: [24, 15, 7], range: 220 },
      { kind: 'point', position: [-60, 75, 420], color: [24, 15, 7], range: 220 },
      { kind: 'point', position: [60, 75, 560], color: [24, 15, 7], range: 220 },
      { kind: 'spot', position: [25, 14, 380], direction: [0, -0.04, -1], color: [60, 56, 50], range: 400, cosOuter: 0.90, cosInner: 0.96 },
      { kind: 'point', position: [0, 35, 120], color: [30, 10, 4], range: 180 },
    ]
    const perfView = camera([0, 35, 0], [0, 35, 100], 60)

    // Warmup
    for (let i = 0; i < 4; i++) {
      const enc = device.createCommandEncoder()
      fog.update(enc, { view: perfView, aspect, time: i * 0.016, localLights: perfLights, reset: i === 0 })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()

    let injectMs = null, integrateMs = null, combinedGpuMs = null
    if (gpu.canTime) {
      const qs = device.createQuerySet({ type: 'timestamp', count: 4 })
      const resolved = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const qRead = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const injSamples = [], intSamples = [], totSamples = []
      for (let i = 0; i < 15; i++) {
        const enc = device.createCommandEncoder()
        fog.update(enc, {
          view: perfView,
          aspect,
          time: 1 + i * 0.016,
          localLights: perfLights,
          injectTimestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
          integrateTimestampWrites: { querySet: qs, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
        })
        enc.resolveQuerySet(qs, 0, 4, resolved, 0)
        enc.copyBufferToBuffer(resolved, 0, qRead, 0, 32)
        device.queue.submit([enc.finish()])
        await qRead.mapAsync(GPUMapMode.READ)
        const ts = new BigUint64Array(qRead.getMappedRange().slice(0))
        qRead.unmap()
        if (ts[1] > ts[0] && ts[3] > ts[2]) {
          const a = Number(ts[1] - ts[0]) / 1e6
          const b = Number(ts[3] - ts[2]) / 1e6
          injSamples.push(a)
          intSamples.push(b)
          totSamples.push(a + b)
        }
      }
      qs.destroy(); resolved.destroy(); qRead.destroy()
      const med = (arr) => { arr.sort((x, y) => x - y); return arr.length ? arr[arr.length >> 1] : null }
      injectMs = med(injSamples)
      integrateMs = med(intSamples)
      combinedGpuMs = med(totSamples)
    }

    // Paced batch timing (32 frames submitted back-to-back + single-texel readback fence).
    const fenceBuf = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const batchFrames = 32
    const t0 = performance.now()
    for (let i = 0; i < batchFrames; i++) {
      const enc = device.createCommandEncoder()
      fog.update(enc, { view: perfView, aspect, time: 2 + i * 0.016, localLights: perfLights })
      device.queue.submit([enc.finish()])
    }
    const fenceEnc = device.createCommandEncoder()
    fenceEnc.copyTextureToBuffer({ texture: fog.integratedTexture }, { buffer: fenceBuf, bytesPerRow: 256 }, [1, 1, 1])
    device.queue.submit([fenceEnc.finish()])
    await device.queue.onSubmittedWorkDone()
    await fenceBuf.mapAsync(GPUMapMode.READ)
    fenceBuf.unmap()
    const pacedMs = (performance.now() - t0) / batchFrames
    fenceBuf.destroy()

    // Test 6: homogeneous air, a bank west of a plane, and an independent
    // Beer–Lambert integral. The eye is far enough out that rounding the two
    // world X values before subtracting would move the boundary by metres.
    const frontChecks = []
    const eye = [2 ** 30 + 19, 0, 664000]
    const probeFront = async (name, heading, front, reset = true, mixed = false) => {
      const view = camera(eye, [eye[0] + heading, 0, eye[2]], 60)
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view, aspect, nearDist: 20, maxDist: 6000,
        baseDensity: 0.001, heightDensity: 0.002, heightBase: 1000, heightTop: 2000,
        weatherFrontX: front, aheadBaseDensity: mixed ? 0.0004 : 0, aheadHeightDensity: mixed ? 0.0002 : 0,
        noiseAmount: 0, coastalDrift: 0, localLights: [], temporalJitter: false, reset, dt: 1 / 60,
      })
      device.queue.submit([enc.finish()])
      const { data, nonFinite } = await readVolume(fog.integratedTexture)
      const rayLen = Math.hypot(1, view.tanHalf * aspect / W, view.tanHalf / H)
      const offset = front === undefined || front === 1e9 ? Infinity : front - eye[0]
      let maxError = 0, strayLight = 0
      for (let z = 0; z < D; z++) {
        const end = 20 * 300 ** ((z + 1) / D)
        // Beyond both shoulders a symmetric soft edge has the same integral as the plane.
        if (Math.abs(heading * end - offset) < 200) continue
        const inside = heading < 0 ? Math.max(0, end - Math.max(20, -offset)) : Math.max(0, Math.min(end, offset) - 20)
        const outside = end - 20 - inside
        const expected = Math.exp(-0.1 * rayLen * (0.003 * inside + (mixed ? 0.0006 : 0) * outside))
        const pixel = at(data, W >> 1, H >> 1, z)
        maxError = Math.max(maxError, Math.abs(pixel[3] - expected))
        if (expected === 1) strayLight = Math.max(strayLight, lum(pixel))
      }
      frontChecks.push({ name, nonFinite, maxError, strayLight, light: lum(at(data, W >> 1, H >> 1, D - 1)) })
    }
    await probeFront('outside', -1, eye[0] - 8000)
    await probeFront('arriving west', -1, eye[0] - 1000, false)
    await probeFront('stationary west', -1, eye[0] - 1000, false)
    await probeFront('east exit', 1, eye[0] + 1000)
    await probeFront('fully in', 1, 1e9, false)
    await probeFront('second rollout', 1, eye[0] - 8000, false)
    await probeFront('independent mist', 1, eye[0] + 1000, true, true)
    await probeFront('unbounded control', 1, undefined)
    fog.pushDriftSmokeWake([0, 25, 92], [1, 0, 0], 24, 0.9, 2.0)
    const localOnly = await evalNightLocal(brakeLight, { baseDensity: 0, rainCurtains: 0.9 })
    const localAhead = await evalNightLocal(brakeLight, { baseDensity: 0.004, rainCurtains: 0.9, weatherFrontX: -8000 })
    const localError = Math.max(...localAhead.px.map((v, i) => Math.abs(v - localOnly.px[i])))

    // Test 7: isolate daylight extinction. Read the horizon row through the
    // integrated volume, with the same foreground clearance as dense SF fog.
    fog.clearWakes()
    const probeLayer = async (heightM, { x = 516000, z = 664000, time = 0, riseM = 0, ...weather } = {}) => {
      const y = heightM * 10
      const view = camera([x, y, z], [x, y + riseM * 10, z + 6000])
      const enc = device.createCommandEncoder()
      fog.update(enc, {
        view, aspect, time, wind: [18, 0, 5], nearDist: 24, ambientNearDist: 125, maxDist: 6000,
        baseDensity: 0, heightDensity: 0, dayLayer: 1, localLights: [], temporalJitter: false, reset: true, ...weather,
      })
      enc.copyTextureToBuffer(
        { texture: fog.integratedTexture, origin: [0, H >> 1, 0] },
        { buffer: readBuf, bytesPerRow, rowsPerImage: 1 }, [W, 1, D],
      )
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ, 0, bytesPerRow * D)
      const row = new Uint16Array(readBuf.getMappedRange(0, bytesPerRow * D))
      const transmission = (metres, column = W >> 1) => {
        const slice = Math.round(depthToSlice(metres * 10, D, 24, 6000)) - 1
        return f16ToF32(row[slice * (bytesPerRow >> 1) + column * 4 + 3])
      }
      const sample = {
        near: transmission(8), mid: transmission(150), far: transmission(600),
        across: Array.from({ length: W }, (_, i) => transmission(150, i)),
      }
      readBuf.unmap()
      return sample
    }
    const clear = await probeLayer(115, { dayLayer: 0 })
    const ahead = await probeLayer(115, { weatherFrontX: 508000 })
    const arrived = await probeLayer(115, { weatherFrontX: 518000, reset: false })
    const inside = await probeLayer(115, { weatherFrontX: 1e9, reset: false })
    const below = await probeLayer(60)
    const above = await probeLayer(200)
    const climbing = await probeLayer(60, { riseM: 190 })

    // Straddle a would-be wrap in the wind origin by one cell, then follow
    // the wind for 100 s. The crest should move with the air across the row.
    const edge = 2048 * 1800
    const crest = await probeLayer(140, { x: edge - 0.5 })
    const delta = (sample) => Math.max(...sample.across.map((t, i) => Math.abs(t - crest.across[i])))
    const step = delta(await probeLayer(140, { x: edge + 0.5 }))
    const drift = delta(await probeLayer(140, { x: edge - 0.5, time: 100 }))
    const tracked = delta(await probeLayer(140, { x: edge - 0.5 + 1800, z: 664500, time: 100 }))

    const stats = fog.stats()
    const faults = [...gpu.faults]
    readBuf.destroy()
    hdrRead.destroy()
    hdrTex.destroy()
    hdrDepth.destroy()
    fog.destroy()

    return {
      adapter: gpu.adapter.info ? `${gpu.adapter.info.vendor} ${gpu.adapter.info.architecture}` : 'unknown',
      canTime: gpu.canTime,
      faults,
      stats,
      math: { maxSliceErr, nearSliceMeters, farDepthMeters, hgRatio },
      test1: { nonFinite: clearVol.nonFinite, clearMinT, clearMaxT, clearMaxScatter, clearCompositeErr },
      test2: {
        nonFinite: heightVol.nonFinite,
        monotonicViolations,
        tNear: centerT[0],
        tMid: centerT[D >> 1],
        tFar: centerT[D - 1],
        lowFarT,
        highFarT,
        foggedCompositeLum,
      },
      test3: {
        nonFinite: lightsVol.nonFinite,
        insideConeLum,
        outsideConeLum,
        coneContrast,
        lampBestLum,
        lampWarm,
        forwardPeakLum,
        backScatterLum,
        forwardScatterRatio,
        sunMapNonFinite: sunMapVol.nonFinite,
        sunMapLeftLum,
        sunMapRightLum,
        sunMapShadowRatio,
        smokeBrakeNonFinite,
        smokeBrakeR: smokeBrake.px[0],
        smokeBrakeBoost,
        smokeCrimsonRg,
        smokeCrimsonRb,
        rainBrakeBoost,
        rainCrimsonRg,
        rainHeadBoost,
        chaseSmokeNightR,
        chaseSmokeNightOverDay,
        dayRainBrakeRatio,
      },
      test4: {
        temporalNonFinite,
        frame0Err,
        frame11Err,
        earlyDelta,
        lateDelta,
        motionNonFinite,
        resetNonFinite: resetVol.nonFinite,
        resetMinT,
        resetMaxScatter,
      },
      test5: { injectMs, integrateMs, combinedGpuMs, pacedMs },
      frontChecks,
      localError, localRed: localAhead.px[0],
      layer: { clear, ahead, arrived, inside, below, above, climbing, step, drift, tracked },
    }
  })

  console.log(`GPU: ${result.adapter} · dims ${result.stats.dims.join('x')} · vram ${(result.stats.vramBytes / (1024 * 1024)).toFixed(2)} MiB`)
  check(result.faults.length === 0, `no WebGPU uncaptured errors (${result.faults.join('; ') || 'clean'})`)

  // 0. Slice & phase math
  check(result.math.maxSliceErr < 1e-5, `sliceToDepth/depthToSlice round-trip max err ${result.math.maxSliceErr.toExponential(2)} < 1e-5`)
  check(result.math.nearSliceMeters < 0.25 && Math.abs(result.math.farDepthMeters - 600) < 0.01,
    `exponential slicing: slice0=${result.math.nearSliceMeters.toFixed(3)} m, maxDist=${result.math.farDepthMeters.toFixed(1)} m`)
  check(result.math.hgRatio > 20, `Henyey-Greenstein g=0.65 forward/90deg ratio ${result.math.hgRatio.toFixed(1)}x > 20x`)

  // Test 1: Zero-density clear air
  check(result.test1.nonFinite === 0, `Test 1 clear air: 0 NaN/Inf across all ${result.stats.froxels} froxels`)
  check(result.test1.clearMinT >= 0.999 && result.test1.clearMaxT <= 1.001,
    `Test 1 clear air transmittance in [${result.test1.clearMinT.toFixed(4)}, ${result.test1.clearMaxT.toFixed(4)}]`)
  check(result.test1.clearMaxScatter <= 1e-4, `Test 1 clear air max in-scatter ${result.test1.clearMaxScatter.toExponential(2)} <= 1e-4`)
  check(result.test1.clearCompositeErr < 2e-3, `Test 1 composite pass preserves clear HDR pixel (err ${result.test1.clearCompositeErr.toExponential(2)})`)

  // Test 2: Beer-Lambert monotonicity & height fog
  check(result.test2.nonFinite === 0, `Test 2 height fog: 0 NaN/Inf`)
  check(result.test2.monotonicViolations === 0 && result.test2.tFar < result.test2.tNear * 0.6,
    `Test 2 monotonic Beer-Lambert transmittance: z0=${result.test2.tNear.toFixed(4)} -> z32=${result.test2.tMid.toFixed(4)} -> z63=${result.test2.tFar.toFixed(4)} (violations=${result.test2.monotonicViolations})`)
  check(result.test2.lowFarT < result.test2.highFarT * 0.5,
    `Test 2 SF marine layer height profile: lowAlt T=${result.test2.lowFarT.toFixed(4)} << highAlt T=${result.test2.highFarT.toFixed(4)}`)
  check(result.test2.foggedCompositeLum > 0.01, `Test 2 composite pass adds linear HDR fog radiance (lum=${result.test2.foggedCompositeLum.toFixed(4)})`)

  // Test 3: Headlight spot cone, street lamp point light, forward HG peak
  check(result.test3.nonFinite === 0, `Test 3 local lights: 0 NaN/Inf`)
  check(result.test3.insideConeLum > 0.05 && result.test3.coneContrast > 20,
    `Test 3 headlight cone contrast: inside=${result.test3.insideConeLum.toFixed(4)} vs outside=${result.test3.outsideConeLum.toExponential(2)} (${result.test3.coneContrast.toFixed(1)}x)`)
  check(result.test3.lampBestLum > 0.02 && result.test3.lampWarm,
    `Test 3 warm street lamp halo: lum=${result.test3.lampBestLum.toFixed(4)}, warm(R>G>B)=${result.test3.lampWarm}`)
  check(result.test3.forwardScatterRatio > 5,
    `Test 3 HG forward-scattering peak: forward=${result.test3.forwardPeakLum.toFixed(4)} vs back=${result.test3.backScatterLum.toFixed(4)} (${result.test3.forwardScatterRatio.toFixed(1)}x)`)
  check(result.test3.sunMapNonFinite === 0 && result.test3.sunMapShadowRatio > 4.0,
    `Test 3c toroidal SunMaps volumetric shafts at SF coords: lit=${Math.max(result.test3.sunMapLeftLum, result.test3.sunMapRightLum).toFixed(4)} vs shaded=${Math.min(result.test3.sunMapLeftLum, result.test3.sunMapRightLum).toFixed(4)} (${result.test3.sunMapShadowRatio.toFixed(1)}x)`)
  check(result.test3.smokeBrakeNonFinite === 0 && result.test3.smokeBrakeR > 0.08 && result.test3.smokeBrakeR < 2.2 && result.test3.smokeBrakeBoost > 2.5 && result.test3.smokeCrimsonRg > 8.0 && result.test3.smokeCrimsonRb > 12.0,
    `Test 3d crimson brake glow in kind==3 drift smoke (bounded anti-fireball): R=${result.test3.smokeBrakeR.toFixed(3)} (${result.test3.smokeBrakeBoost.toFixed(1)}x vs dry), R/G=${result.test3.smokeCrimsonRg.toFixed(1)}x, R/B=${result.test3.smokeCrimsonRb.toFixed(1)}x`)
  check(result.test3.rainBrakeBoost > 1.8 && result.test3.rainCrimsonRg > 8.0 && result.test3.rainHeadBoost > 2.0,
    `Test 3d rain-curtain lamp scatter boost: brake=${result.test3.rainBrakeBoost.toFixed(1)}x (R/G=${result.test3.rainCrimsonRg.toFixed(1)}x), headlight=${result.test3.rainHeadBoost.toFixed(1)}x`)
  check(result.test3.chaseSmokeNightR > 0.08 && result.test3.chaseSmokeNightR < 2.2 && result.test3.chaseSmokeNightOverDay > 2.0 && result.test3.dayRainBrakeRatio < 1.35,
    `Test 3d SF chase-cam near-field smoke & daylight gate: chaseNightR=${result.test3.chaseSmokeNightR.toFixed(3)} (${result.test3.chaseSmokeNightOverDay.toFixed(1)}x vs day), dayRainRatio=${result.test3.dayRainBrakeRatio.toFixed(2)}x`)

  // Test 4: Temporal convergence, camera motion & reset
  check(result.test4.temporalNonFinite === 0 && result.test4.motionNonFinite === 0 && result.test4.resetNonFinite === 0,
    `Test 4 temporal/motion/reset: 0 NaN/Inf`)
  check(result.test4.frame0Err > 0 && result.test4.frame11Err < result.test4.frame0Err * 0.55 && result.test4.lateDelta < result.test4.earlyDelta * 0.8,
    `Test 4 temporal convergence over 12 frames: errVsRef ${result.test4.frame0Err.toExponential(2)} -> ${result.test4.frame11Err.toExponential(2)} (${((1 - (result.test4.frame11Err / result.test4.frame0Err) ** 2) * 100).toFixed(1)}% variance drop), stepRMS ${result.test4.earlyDelta.toExponential(2)} -> ${result.test4.lateDelta.toExponential(2)}`)
  check(result.test4.resetMinT >= 0.999 && result.test4.resetMaxScatter <= 1e-4,
    `Test 4 reset: true clears history immediately (minT=${result.test4.resetMinT.toFixed(4)}, maxScatter=${result.test4.resetMaxScatter.toExponential(2)})`)

  // Test 5: GPU performance
  const gpuTimingStr = result.test5.combinedGpuMs !== null
    ? `gpu=${result.test5.combinedGpuMs.toFixed(3)} ms (inject=${result.test5.injectMs.toFixed(3)} ms + integrate=${result.test5.integrateMs.toFixed(3)} ms), paced=${result.test5.pacedMs.toFixed(3)} ms`
    : `paced=${result.test5.pacedMs.toFixed(3)} ms (timestamp-query unavailable)`
  const measuredMs = result.test5.combinedGpuMs ?? result.test5.pacedMs
  check(Number.isFinite(measuredMs) && measuredMs > 0 && measuredMs < 5.0, `Test 5 perf (160x90x64 + 8 lights): ${gpuTimingStr}`)
  for (const { name, nonFinite, maxError, strayLight, light } of result.frontChecks) {
    const empty = name === 'outside' || name === 'second rollout'
    check(!nonFinite && maxError < 0.002 && strayLight === 0 && (empty || light > 0),
      `Test 6 ${name}: Beer–Lambert max error ${maxError.toExponential(2)}, clear-air scatter ${strayLight.toExponential(2)}, end light ${light.toFixed(4)}`)
  }
  check(result.localRed > 0 && result.localError < 0.001,
    `Test 6 lit smoke and rain ahead of the bank match the local control (max error ${result.localError.toExponential(2)})`)
  const { clear, ahead, arrived, inside, below, above, climbing, step, drift, tracked } = result.layer
  check(clear.far === 1 && ahead.far === 1 && inside.near === 1,
    `Test 7 no daylight veil in clear air, ahead of the front or within 8 m (T=${clear.far}, ${ahead.far}, ${inside.near})`)
  check(below.mid > 0.5 && below.mid < 0.85 && below.far > 0.07 && below.far < 0.4,
    `Test 7 mist at 60 m keeps nearby detail and softens distant blocks (T at 150/600 m=${below.mid}, ${below.far})`)
  check(arrived.mid < 0.04 && Math.abs(arrived.mid - inside.mid) < 0.002,
    `Test 7 a passing front replaces clear history immediately (T at 150 m=${arrived.mid}, settled=${inside.mid})`)
  check(inside.mid < 0.04 && inside.far < 0.001 && climbing.far < 0.05,
    `Test 7 the bank obscures distant objects even when the ray emerges above it (T at 115 m=${inside.mid}, ${inside.far}, climbing=${climbing.far})`)
  check(above.far > 0.7 && above.far < 0.95,
    `Test 7 distant roofs above the bank retain contrast through thin haze (T at 200 m=${above.far})`)
  check(step < 0.01 && drift > 0.03 && tracked < 0.002,
    `Test 7 crest follows wind without a seam (max change over one cell=${step}, stationary=${drift}, following wind=${tracked})`)
} catch (e) {
  failures.push(String(e?.stack ?? e))
}

await finish('froxel-fog')
