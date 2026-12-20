// A mesh car's lamps light (#961): a small masked pack made here from synthetic data (a box with a head-lamp front and a
// tail-lamp back, mask map G and B), drawn by the workbench's mesh view at night. A GPU frame, not the shader's text:
//   - its head-lamp pixels are lit with the head lamps on, and not with them off;
//   - its tail-lamp pixels are lit by the tail lamps, and brighter again when it brakes.
// No real car asset. Before the mask map (main) the lamps never lit: the first assertion fails there.
//
//   node test/husk-lamps.mjs         (CPU assertions + GPU frame check; needs a GPU turn, ~20 s)
//   node test/husk-lamps.mjs --cpu   (pure CPU assertions only: CarRec packing, ruby AgX chromaticity, reverse, bounce, night clearcoat, WGSL hygiene)

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { readPng } from '../sf/detail.mjs'
import { packHusk } from '../sf/husk-pack.mjs'
import {
  CAR_REC_STROBE_OFFSET, CAR_REC_WORDS, LIT_INSTANCED_SHADER_WGSL, LIT_NO_WORLD_WGSL, LIT_WGSL,
} from '../page/oracle-glb.ts'
import { CAR_REC_REF_LUM_OFFSET, writeCarPaintRec } from '../page/husk-materials.ts'
import { packCarLampChannels, packCarLedPhase, stepCarBrakeRamp } from '../page/husk-street.ts'
import { GLASS_WGSL, HUSK_WORLD_WGSL } from '../page/husk-view.ts'
import { chrome, here, turn } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// ── CPU assertions (#2096): CarRec reverse/LED packing, ruby AgX chromaticity, reverse & own-body bounce, night clearcoat, WGSL hygiene ──
function runCpuChecks() {
  // (a) Zero CarRec struct/ABI growth + reverse (lamps.z) & brake/LED phase (strobe.z) + refLum (strobe.w) non-interference.
  check(CAR_REC_WORDS === 84 && CAR_REC_STROBE_OFFSET === 80, `CarRec stride unchanged (${CAR_REC_WORDS} floats, strobe at ${CAR_REC_STROBE_OFFSET})`)
  check(CAR_REC_REF_LUM_OFFSET === 83, `CAR_REC_REF_LUM_OFFSET moved to strobe.w (${CAR_REC_REF_LUM_OFFSET}) so lamps.z (34) stays free for reverse`)

  const recs = new Float32Array(CAR_REC_WORDS * 2)
  const o = CAR_REC_WORDS
  const ramp1 = stepCarBrakeRamp(0, 1.5, 1 / 60)
  const ramp2 = stepCarBrakeRamp(ramp1, 1.5, 1 / 60)
  const decay1 = stepCarBrakeRamp(1.5, 0, 1 / 60)
  check(ramp1 > 0.45 && ramp2 > ramp1 && ramp2 <= 1.5, `brake-ramp snaps up crisply (${ramp1.toFixed(3)} -> ${ramp2.toFixed(3)})`)
  check(decay1 < 1.5 && decay1 > 1.0 && (1.5 - decay1) < ramp1, `brake-ramp releases smoothly slower than attack (decay=${decay1.toFixed(3)})`)

  packCarLampChannels(recs, o, [1.5, 0.85, 1.0, 1], [0.75, 0], true, ramp1, 0.42)
  writeCarPaintRec(recs, o, { color: [0.8, 0.1, 0.1], weight: 1.0, refLuminance: 0.42 }, 0.35)
  check(Math.abs(recs[o + 32] - 1.0) < 1e-6 && Math.abs(recs[o + 33] - 1.5) < 1e-6, 'CarRec.lamps.xy packs head (car.lamps[2]) and brake (car.lamps[0])')
  check(Math.abs(recs[o + 34] - 0.85) < 1e-6, `CarRec.lamps.z packs reverse (car.lamps[1]=0.85) and survives writeCarPaintRec (got ${recs[o + 34]})`)
  check(recs[o + 35] === 1, 'CarRec.lamps.w preserves hasOcc flag')
  const packedZ = recs[o + CAR_REC_STROBE_OFFSET + 2]
  const decodedRamp = Math.floor(packedZ) * 0.001
  const decodedPhase = (packedZ - Math.floor(packedZ) - 0.001) / 0.998
  check(Math.abs(decodedRamp - ramp1) <= 0.0015 && Math.abs(decodedPhase - 0.42) < 1e-3,
    `CarRec.strobe.z packs brake-ramp (${decodedRamp.toFixed(3)}) and LED phase (${decodedPhase.toFixed(3)})`)
  check(Math.abs(recs[o + CAR_REC_REF_LUM_OFFSET] - 0.42) < 1e-6, `CarRec.strobe.w preserves paint refLuminance (${recs[o + CAR_REC_REF_LUM_OFFSET]})`)
  check(packCarLedPhase(0, 0) > 0, 'packCarLedPhase stays strictly > 0 so 0 remains the static/unset sentinel')

  const streetSrc = readFileSync(join(here, 'page/husk-street.ts'), 'utf8')
  check(/packCarLampChannels\(recs, o, car\.lamps, car\.strobe, hasOcc, brakeRamp, ledPhase\)/.test(streetSrc),
    'husk-street.ts packs car.lamps[1] reverse and brake/LED phase via packCarLampChannels')

  // (b) Saturated ruby chromaticity at brake = 1.5 under AgX (no pink-white washout), reverse white glow, and rear own-body crimson bounce.
  const agxTone = ([r, g, b]) => {
    const ir = 0.842479062253094 * r + 0.0784335999999992 * g + 0.0792237451477643 * b
    const ig = 0.0423282422610123 * r + 0.878468636469772 * g + 0.0791661274605434 * b
    const ib = 0.0423756549057051 * r + 0.0784336 * g + 0.879142973793104 * b
    const curve = (v) => {
      const ev = Math.max(-12.47393, Math.min(4.026069, Math.log2(Math.max(v, 1e-10))))
      const x = (ev - (-12.47393)) / (4.026069 - (-12.47393))
      const x2 = x * x, x4 = x2 * x2
      const poly = 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232
      return Math.max(poly * 1.015, 0) ** 1.56
    }
    const cr = curve(ir), cg = curve(ig), cb = curve(ib)
    const clamp01 = (x) => Math.max(0, Math.min(1, x))
    return [
      clamp01(1.19687900512017 * cr - 0.0980208811401368 * cg - 0.0990297440797205 * cb),
      clamp01(-0.0528968517574562 * cr + 1.15190312990417 * cg - 0.0989611768448433 * cb),
      clamp01(-0.0529716355144438 * cr - 0.0980434501171241 * cg + 1.15107367264116 * cb),
    ]
  }
  const vec3Match = (src, name) => {
    const m = new RegExp(`const ${name} = vec3f\\(([-0-9.]+),\\s*([-0-9.]+),\\s*([-0-9.]+)\\)`).exec(src)
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const bezelCol = vec3Match(LIT_INSTANCED_SHADER_WGSL, 'TAIL_RUBY_BEZEL_COL')
  const coreCol = vec3Match(LIT_INSTANCED_SHADER_WGSL, 'TAIL_FILAMENT_CORE_COL')
  const revCol = vec3Match(LIT_INSTANCED_SHADER_WGSL, 'REVERSE_LAMP_COL')
  const bezelGainM = /let bezelPower = max\([^\n]+effBrake \* ([0-9.]+)/.exec(LIT_INSTANCED_SHADER_WGSL)
  const coreGainM = /let corePower = max\([^\n]+effBrake \* ([0-9.]+)/.exec(LIT_INSTANCED_SHADER_WGSL)
  check(Boolean(bezelCol && coreCol && revCol && bezelGainM && coreGainM), 'oracle-glb.ts defines dual-layer ruby bezel, filament core, and reverse lamp palette')
  if (bezelCol && coreCol && revCol && bezelGainM && coreGainM) {
    const brakeMax = 1.5
    const bezelNight = agxTone(bezelCol.map((c) => c * (brakeMax * Number(bezelGainM[1]) * 0.65)))
    const bezelDay = agxTone(bezelCol.map((c) => c * (brakeMax * Number(bezelGainM[1]) * 1.08)))
    const coreNight = agxTone(coreCol.map((c) => c * (brakeMax * Number(coreGainM[1]) * 0.65)))
    const ratioNight = bezelNight[0] / Math.max(bezelNight[1] + bezelNight[2], 1e-4)
    const ratioDay = bezelDay[0] / Math.max(bezelDay[1] + bezelDay[2], 1e-4)
    const coreRatio = coreNight[0] / Math.max(coreNight[1] + coreNight[2], 1e-4)
    check(Number(bezelGainM[1]) >= 2.0 && Number(coreGainM[1]) >= 3.0,
      `brake power jumps unmistakably above running lights (bezel=${bezelGainM[1]}x, core=${coreGainM[1]}x)`)
    check(ratioNight >= 2.2 && ratioDay >= 1.65,
      `ruby bezel preserves deep saturated ruby under AgX at brake=1.5 (night R/(G+B)=${ratioNight.toFixed(2)}, day=${ratioDay.toFixed(2)})`)
    check(coreNight[0] >= 0.92 && coreRatio >= 1.35 && coreNight[1] > coreNight[2] * 1.5,
      `filament core stays hot warm ruby-orange without pink-white washout (rgb=${coreNight.map((v) => v.toFixed(2)).join(',')}, R/(G+B)=${coreRatio.toFixed(2)})`)
    // Default GT7 tone curve regression check (#2106 review): filament core must separate visibly in warm orange-red from deep ruby bezel.
    const gt7Tone = (rgb) => {
      const clamp01 = (x) => Math.max(0, Math.min(1, x))
      const rootLms = ([r, g, b]) => [
        Math.cbrt(Math.max(0.41222147 * r + 0.53633254 * g + 0.05144599 * b, 0)),
        Math.cbrt(Math.max(0.21190350 * r + 0.68069955 * g + 0.10739696 * b, 0)),
        Math.cbrt(Math.max(0.08830246 * r + 0.28171884 * g + 0.62997870 * b, 0)),
      ]
      const x = rgb.map((v) => Math.max(v, 0))
      const mid = 0.538, linearEnd = 0.444, k = (1 - linearEnd) / (1 - 0.25)
      const skew = x.map((v) => {
        if (v >= linearEnd) return linearEnd + k * (1 - Math.exp((linearEnd - v) / k))
        const t = clamp01(v / mid), ss = t * t * (3 - 2 * t)
        return mid * Math.pow(v / mid, 1.28) * (1 - ss) + v * ss
      })
      const src = rootLms(x), sk = rootLms(skew)
      const L = 0.21045426 * src[0] + 0.79361779 * src[1] - 0.00407205 * src[2]
      const mappedL = 0.21045426 * sk[0] + 0.79361779 * sk[1] - 0.00407205 * sk[2]
      const ft = clamp01((L - 0.98) / (1.16 - 0.98)), fs = ft * ft * (3 - 2 * ft)
      const roots = src.map((s) => mappedL + (s - L) * (1 - fs))
      const r3 = roots.map((v) => v * v * v)
      const scaled = [
        4.07674166 * r3[0] - 3.30771159 * r3[1] + 0.23096993 * r3[2],
        -1.268438 * r3[0] + 2.6097574 * r3[1] - 0.34131940 * r3[2],
        0.00419609 * r3[0] - 0.70341861 * r3[1] + 1.69906252 * r3[2],
      ]
      return skew.map((sv, idx) => {
        const y = clamp01(sv * 0.4 + scaled[idx] * 0.6)
        return y > 0.0031308 ? 1.055 * Math.pow(y, 1 / 2.4) - 0.055 : 12.92 * y
      })
    }
    const gt7Bezel = gt7Tone(bezelCol.map((c) => c * (brakeMax * Number(bezelGainM[1]) * 0.65)))
    const gt7Core = gt7Tone(coreCol.map((c) => c * (brakeMax * Number(coreGainM[1]) * 0.65)))
    const gt7CoreRatio = gt7Core[0] / Math.max(gt7Core[1] + gt7Core[2], 1e-4)
    check(gt7Bezel[0] > 0.85 && gt7Bezel[1] < 0.08 && gt7Core[1] - gt7Bezel[1] >= 0.14 && gt7CoreRatio >= 1.9,
      `default GT7 curve separates hot filament core from ruby bezel (bezel=${gt7Bezel.map((v) => v.toFixed(2)).join(',')}, core=${gt7Core.map((v) => v.toFixed(2)).join(',')}, core R/(G+B)=${gt7CoreRatio.toFixed(2)})`)
    const revChroma = Math.min(...revCol) / Math.max(...revCol)
    check(revChroma > 0.90, `reverse lamp colour is crisp neutral white (min/max=${revChroma.toFixed(3)})`)
  }
  check(/let nv = clamp\(dot\(n, v\), 0\.001, 1\.0\);/.test(HUSK_WORLD_WGSL),
    'husk-view.ts clamps dot(n, v) to [0.001, 1.0] before pow(1.0 - nv, ...)')
  check(/let nvB = clamp\(dot\(n, v\), 0\.001, 1\.0\);/.test(LIT_INSTANCED_SHADER_WGSL),
    'oracle-glb.ts clamps dot(n, v) to [0.001, 1.0] before pow(1.0 - nvB, ...)')
  check(/fn carReverse\(i: u32\) -> f32 \{ return cars\[resolveCarIdx\(i\)\]\.lamps\.z; \}/.test(LIT_INSTANCED_SHADER_WGSL),
    'oracle-glb.ts reads CarRec.lamps.z via carReverse()')
  check(/fn carLedPhase\(i: u32\) -> f32 \{ return cars\[resolveCarIdx\(i\)\]\.strobe\.z; \}/.test(LIT_INSTANCED_SHADER_WGSL),
    'oracle-glb.ts reads CarRec.strobe.z via carLedPhase()')
  check(/fn carRefLum\(i: u32\) -> f32 \{ return cars\[resolveCarIdx\(i\)\]\.strobe\.w; \}/.test(LIT_INSTANCED_SHADER_WGSL),
    'oracle-glb.ts reads CarRec.strobe.w via carRefLum()')
  check(/if \(revAmt > 0\.05\)[\s\S]*revClear[\s\S]*innerStrip[\s\S]*REVERSE_LAMP_COL/.test(LIT_INSTANCED_SHADER_WGSL),
    'litTailOptics handles reverse white glow (> 0.05) with photographed clear-lens + inner-strip fallback')
  check(/fn litTailOwnBounce\([\s\S]*nightW[\s\S]*distFromRear[\s\S]*rearProx[\s\S]*heightEnv[\s\S]*rearOnly[\s\S]*chromeRim[\s\S]*coatRim/.test(LIT_INSTANCED_SHADER_WGSL),
    'litTailOwnBounce computes night-gated rear bumper/diffuser/plate/chrome crimson own-body bounce')
  const bounceProxM = /let rearProx = 1\.0 - smoothstep\(4\.0, ([0-9.]+), distFromRear\);/.exec(LIT_INSTANCED_SHADER_WGSL)
  const bounceDiffM = /let diffTerm = baseCol \* \(1\.0 - metal\) \* \(([0-9.]+) \* tailDrive\);/.exec(LIT_INSTANCED_SHADER_WGSL)
  const bounceSpecM = /let specTerm = mix\(vec3f\(1\.0\), baseCol, metal\) \* \(specLobe \* \(coatRim \+ chromeRim\) \* ([0-9.]+) \* tailDrive\);/.exec(LIT_INSTANCED_SHADER_WGSL)
  check(
    Boolean(bounceProxM && bounceDiffM && bounceSpecM) && Number(bounceProxM[1]) >= 32 && Number(bounceDiffM[1]) >= 0.70 && Number(bounceSpecM[1]) >= 0.90,
    `litTailOwnBounce rear wrap reach=${bounceProxM?.[1]} (>= 32), diff=${bounceDiffM?.[1]} (>= 0.70), spec=${bounceSpecM?.[1]} (>= 0.90)`,
  )
  check(/env \+= litTailOwnBounce\(/.test(LIT_INSTANCED_SHADER_WGSL) && /let tailOptics = litTailOptics\(/.test(LIT_INSTANCED_SHADER_WGSL),
    'litShade wires both litTailOwnBounce and litTailOptics')

  // (c) husk-view.ts tightens night diffuse ambient while preserving & boosting crisp low-mip Fresnel clearcoat (daytime unchanged).
  check(/fn litNightWeight\(\) -> f32 \{\s*let t = clamp\(1\.0 - g\.day \/ 0\.35, 0\.0, 1\.0\);\s*return t \* t;\s*\}/.test(HUSK_WORLD_WGSL),
    'husk-view.ts defines daytime-safe quadratic litNightWeight() (0 for g.day >= 0.35)')
  const mipM = /let coatMip = envProbeMip\(coatR \* mix\(1\.0, ([0-9.]+), nightW\), maxMip\)/.exec(HUSK_WORLD_WGSL)
  const fillM = /let nightFillScale = mix\(1\.0, ([0-9.]+) \+ ([0-9.]+) \* max\(n\.y, 0\.0\), nightW\)/.exec(HUSK_WORLD_WGSL)
  const coatM = /let nightCoatBoost = mix\(1\.0, ([0-9.]+) \+ ([0-9.]+) \* graz, nightW\)/.exec(HUSK_WORLD_WGSL)
  check(Boolean(mipM && fillM && coatM), 'litEnv parameterizes night coat roughness tightening, nightFillScale, and Fresnel nightCoatBoost')
  if (mipM && fillM && coatM) {
    const mipNight = Number(mipM[1])
    const flankFillNight = Number(fillM[1])
    const topFillNight = Number(fillM[1]) + Number(fillM[2])
    const coatHeadOn = Number(coatM[1])
    const coatGrazing = Number(coatM[1]) + Number(coatM[2])
    check(mipNight > 0.3 && mipNight < 0.75, `litEnv tightens night clearcoat roughness (${mipNight}x) for sharp streetlamp/neon streaks`)
    check(flankFillNight < 0.65 && topFillNight < 0.80 && flankFillNight < topFillNight,
      `litEnv tightens night diffuse wash (flank=${flankFillNight.toFixed(2)}x, roof=${topFillNight.toFixed(2)}x, day=1.00x)`)
    check(coatHeadOn >= 1.25 && coatGrazing >= 1.75,
      `litEnv boosts crisp night Fresnel clearcoat (head-on=${coatHeadOn.toFixed(2)}x, grazing=${coatGrazing.toFixed(2)}x, day=1.00x)`)
  }

  // (d) WGSL brace balance, zero backticks, zero reserved identifier traps, inter-stage varying budget <= 15.
  const reserved = new Set(['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'self', 'super', 'using', 'where', 'yield', 'macro', 'final', 'try', 'typeof', 'virtual', 'null', 'mod'])
  const shaders = [
    ['LIT_WGSL + LIT_NO_WORLD_WGSL', `${LIT_WGSL}\n${LIT_NO_WORLD_WGSL}`],
    ['LIT_INSTANCED_SHADER_WGSL + HUSK_WORLD_WGSL + GLASS_WGSL', `${LIT_INSTANCED_SHADER_WGSL}\n${HUSK_WORLD_WGSL}\n${GLASS_WGSL}`],
  ]
  for (const [label, code] of shaders) {
    const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    let braces = 0, parens = 0, brackets = 0, minDepth = 0
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped[i]
      if (ch === '{') braces++; else if (ch === '}') braces--
      else if (ch === '(') parens++; else if (ch === ')') parens--
      else if (ch === '[') brackets++; else if (ch === ']') brackets--
      minDepth = Math.min(minDepth, braces, parens, brackets)
    }
    check(braces === 0 && parens === 0 && brackets === 0 && minDepth === 0,
      `WGSL balanced delimiters in ${label} ({}:${braces}, ():${parens}, []:${brackets})`)
    check(!stripped.includes('`'), `no stray backticks in WGSL code of ${label}`)
    const badDecls = []
    for (const m of stripped.matchAll(/\b(?:let|var|fn|struct)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      if (reserved.has(m[1])) badDecls.push(m[1])
    }
    check(badDecls.length === 0, `zero WGSL reserved identifier declarations in ${label}${badDecls.length ? ` (found: ${badDecls.join(', ')})` : ''}`)
    const multiLet = /\blet\s+[A-Za-z_][A-Za-z0-9_]*\s*=[^;\n]+,\s*[A-Za-z_][A-Za-z0-9_]*\s*=/.test(stripped)
    check(!multiLet, `zero multi-declaration let statements in ${label}`)
  }
  const litVMatch = /struct LitV \{([\s\S]*?)\}/.exec(LIT_INSTANCED_SHADER_WGSL)
  const locNums = litVMatch ? [...litVMatch[1].matchAll(/@location\((\d+)\)/g)].map((m) => Number(m[1])) : []
  check(locNums.length > 0 && Math.max(...locNums) <= 14, `LitV inter-stage locations stay <= 14 (max=${locNums.length ? Math.max(...locNums) : -1})`)
}

runCpuChecks()
if (process.argv.includes('--cpu')) {
  if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
  console.log('husk-lamps --cpu: ok')
  process.exit(0)
}

// ── A synthetic car: a box, the front a head lamp and the back a tail lamp in the mask map ──
const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
const crc32 = (b) => { let c = -1; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0 }
const png = (w, h, texel) => {
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length)
    b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8)
    b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length)
    return b
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(texel(x, y)).copy(raw, y * (w * 4 + 1) + 1 + x * 4)
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}
// The mask map (4 x 4): texel (0,0) a head lamp (G), (2,0) a tail lamp (B), the rest nothing. A face whose UVs sit on
// one texel's middle is all that lamp, and no mip level blends it, so a frame reads the lamp and nothing else.
const mask = png(4, 4, (x, y) => (y === 0 && x === 0 ? [0, 255, 0, 0] : y === 0 && x === 2 ? [0, 0, 255, 0] : [0, 0, 0, 0]))
// Transmission follows the red lens. Neutral glass inside the same mask is a reversing strip.
const base = png(4, 4, (x, y) => x === 2 && y === 0 ? [150, 30, 30, 255] : [150, 150, 150, 255])

/** Metres, x forward, y up from the body's lowest point, z right (as test/husk-pack.mjs). */
const L = 2.3, W = 0.92, H = 1.0
function box() {
  const positions = [], normals = [], uvs = [], indices = []
  const quad = (a, b, c, d, n, uv) => {
    const i = positions.length / 3
    for (const p of [a, b, c, d]) { positions.push(...p); normals.push(...n); uvs.push(...uv) }
    indices.push(i, i + 1, i + 2, i, i + 2, i + 3)
  }
  const HEAD = [0.125, 0.125], TAIL = [0.625, 0.125], PLAIN = [0.875, 0.875]
  quad([L, 0, -W], [L, H, -W], [L, H, W], [L, 0, W], [1, 0, 0], HEAD)
  quad([-L, 0, W], [-L, H, W], [-L, H, -W], [-L, 0, -W], [-1, 0, 0], TAIL)
  quad([-L, H, -W], [-L, H, W], [L, H, W], [L, H, -W], [0, 1, 0], PLAIN)
  quad([-L, 0, W], [-L, 0, -W], [L, 0, -W], [L, 0, W], [0, -1, 0], PLAIN)
  quad([L, 0, -W], [-L, 0, -W], [-L, H, -W], [L, H, -W], [0, 0, -1], PLAIN)
  quad([-L, 0, W], [L, 0, W], [L, H, W], [-L, H, W], [0, 0, 1], PLAIN)
  return { name: 'outside', positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), basePng: base, maskPng: mask, roughness: 0.5 }
}
const TYRE = 0.37, HUB = 0.19, AXLE = 1.35
const wheel = (x, side) => ({ arch_centre_mm: [x * 1000, HUB * 1000], arch_radius_mm: 400, lip_plane_outboard_mm: W * 1000, radius_mm: { default: TYRE * 1000 }, width_mm: { default: 230 }, default_centre_y_mm: HUB * 1000, default_outer_face_outboard_mm: W * 1000 - 15, side })
const manifest = { car_length_mm: 4600, wheels: { wheels: { front_left: wheel(AXLE, -1), front_right: wheel(AXLE, 1), rear_left: wheel(-AXLE, -1), rear_right: wheel(-AXLE, 1) } } }
const pack = packHusk([box()], manifest)

const work = mkdtempSync(join(tmpdir(), 'husk-lamps-'))
mkdirSync(join(work, 'husk'), { recursive: true })
writeFileSync(join(work, 'husk', 'lamptest.bin'), pack)

const srv = await new Promise((resolveStart, rejectStart) => {
  const child = spawn(process.execPath, ['serve.mjs', '--port', '0', '--workbench', '--workbench-dir', work], { cwd: resolve(here), stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', done = false
  const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error('serve.mjs timed out')) } }, 15_000)
  const onData = (c) => { out += c.toString('utf8'); const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m && !done) { done = true; clearTimeout(timer); resolveStart({ url: m[1], proc: child }) } }
  child.stdout.on('data', onData); child.stderr.on('data', onData)
})
let browser = null
try {
  await turn()
  browser = await chrome()
  const page = await (await browser.newContext({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 })).newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('response', (r) => { if (r.status() >= 400) console.log(`  page ${r.status()}: ${r.url()}`) })
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`  page ${m.type()}: ${m.text().slice(0, 400)}`) })
  // Pin exposure and resolution. Under load the governor and the histogram otherwise move
  // the whole image between the two lamps-off controls.
  await page.goto(`${srv.url}/city?stage=workbench&headless=1&fly=0&people=0&fire=0&hour=23&scale=1&adapt=0`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => globalThis.engine?.workbench?.setHuskDisplay, null, { timeout: 45_000 }).catch((e) => { throw new Error(`the workbench page did not come up: ${e.message}; page errors: ${pageErrors.join(' | ')}`) })

  // The staged car is the synthetic pack, drawn at night under the street's lamps, from the front and from behind.
  const shown = await page.evaluate(async () => {
    const e = globalThis.engine
    await e.workbench.setLighting({ preset: 'street-night', rain: 0, fog: 0 })
    return e.workbench.setHuskDisplay(true, 'lamptest')
  })
  assert.equal(shown, true, 'the synthetic pack is drawn')

  /**
   * A frame from a camera: [r, g, b, a] per pixel, 8 bits, once the temporal filter has settled. Read by a screenshot of
   * the page: a WebGPU canvas copied with `drawImage` after its frame was shown comes back blank at random (raw-webgpu
   * skill), which made a lamps-off frame read as black and every pixel "rise" (230,400 of 230,400) even on main.
   */
  const frame = async (camera, head, brake) => {
    await page.evaluate(async ({ camera, head, brake }) => {
      const e = globalThis.engine
      await e.huskLamps?.(head, brake)
      if (camera) await e.workbench.setCamera(camera)
      for (let i = 0; i < (camera ? 30 : 12); i++) await new Promise(requestAnimationFrame)
    }, { camera, head, brake })
    return readPng(new Uint8Array(await page.screenshot({ type: 'png' })))
  }

  // Pixels brighter than they were with the lamps off: the lamp's glow, as the sum of the rise over the frame.
  const rise = (off, on, min = 12) => {
    let pixels = 0, sum = 0
    for (let i = 0; i < off.data.length; i += 4) {
      const d = (on.data[i] + on.data[i + 1] + on.data[i + 2]) - (off.data[i] + off.data[i + 1] + off.data[i + 2])
      if (d > min) { pixels++; sum += d }
    }
    return { pixels, sum }
  }
  const place = await page.evaluate(() => ({ origin: [...globalThis.engine.march.tubeLights.stageCenter] }))
  // Cameras beside the car's own: the front three-quarter and the rear, at its middle (the pack stands where the stage is).
  const [ox, oy, oz] = place.origin.map((c) => c / 10)   // the podium's middle, in cells; the camera is in metres
  const cameras = {
    front: { at: [ox + 4.4, oy + 1.2, oz + 1.6], lookAt: [ox + 1.0, oy + 0.5, oz] },
    rear: { at: [ox - 4.4, oy + 1.2, oz - 1.6], lookAt: [ox - 1.0, oy + 0.5, oz] },
  }

  // One camera at a time, so the temporal filter has settled when the lamps change: only the lamps differ between frames.
  const shots = process.env.HUSK_LAMPS_SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  const snap = async (name) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }) }
  const frontOff = await frame(cameras.front, 0, 0)
  await snap('front-off')
  const frontOn = await frame(null, 1, 0)
  await snap('front-on')
  const head = rise(frontOff, frontOn)
  check(head.pixels >= 400, `night, lamps on: the head-lamp face is lit (${head.pixels} px rose, sum ${head.sum}; at least 400 px)`)

  const rearOff = await frame(cameras.rear, 0, 0)
  await snap('rear-off')
  const rearTail = await frame(null, 1, 0)
  await snap('rear-tail')
  const rearBrake = await frame(null, 1, 1)
  await snap('rear-brake')
  const rearOff2 = await frame(null, 0, 0)
  const tail = rise(rearOff, rearTail), brake = rise(rearOff, rearBrake)
  check(tail.pixels >= 300, `night, lamps on: the tail-lamp face is lit (${tail.pixels} px rose, sum ${tail.sum}; at least 300 px)`)
  check(brake.sum >= tail.sum * 1.25, `braking: the brake pixels (sum ${brake.sum}) are at least 1.25 x the tail's (sum ${tail.sum})`)
  // The threshold is above the frame's own noise: a second lamps-off frame of the same view differs by almost nothing.
  const noise = rise(rearOff, rearOff2)
  check(noise.pixels < Math.min(head.pixels, tail.pixels) / 5, `a second lamps-off frame differs in only ${noise.pixels} px (the lamps lit ${head.pixels} and ${tail.pixels})`)
  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors[0]}` : ''}`)
} finally {
  await browser?.close().catch(() => {})
  srv.proc.kill('SIGTERM')
  rmSync(work, { recursive: true, force: true })
}
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('husk-lamps: ok')
process.exit(0)
