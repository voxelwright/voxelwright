// Real-world verification of unified vehicle lighting (headlights, taillights, brake lights, hazards)
// and San Francisco street lamps illuminating the environment, people, and other cars across Low/Medium/High presets.
//
//   node test/car-lights.mjs [--cpu] [--no-build] [--dist dist-sf] [--shots /path/to/shots] [--headed]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { arg, CHROME, has, here, IGPU, launchChrome, shotBuffer, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { createLocalLights, localLightsEval } from '../page/lights.ts'
import { NIGHT_SURFACE_WGSL, localPbrGgxWgsl } from '../page/march-shade-wgsl.ts'
import { plain } from '../player/serve.mjs'

const failures = [], errors = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** The lamps among `emitters` (`vehicleEmitters()`) that belong to one of `cars`: a lamp's `base` is where its own car stands. World cells. */
const lampsOf = (emitters, cars, within = 10) =>
  emitters.filter((l) => cars.some((c) => Math.hypot(l.base[0] - c.x, l.base[2] - c.z) < within))

/** Pure-JS CPU verification of addVehicle brake/taillight wet-road radiance, low-beam scatter, and exhaustTips boost anchor. */
function runCpuChecks() {
  console.log('\n0. CPU addVehicle checks (taillight wet-road bounce, low-beam pool, exhaustTips boost anchor):')
  const writes = []
  globalThis.GPUBufferUsage ??= { UNIFORM: 1, COPY_DST: 2 }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 1 }
  const mockDevice = {
    createBuffer: (d) => ({ size: d.size, label: d.label }),
    queue: {
      writeBuffer: (_buf, _off, data, dOff = 0, size) => {
        const bytes = data instanceof ArrayBuffer
          ? new Uint8Array(data, dOff, size)
          : new Uint8Array(data.buffer, data.byteOffset + dOff * 4, size ? size * 4 : undefined)
        writes.push(bytes.slice())
      },
    },
  }
  const view = { eye: [0, 20, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
  const lights = createLocalLights(mockDevice)
  const HEADER_FLOATS = 8, CELLS_U32 = 128, ITEMS_BASE = HEADER_FLOATS + CELLS_U32, STRIDE = 16

  const emitOnce = ({ dark, wet, head, brake, rev = 0, boost, quality = 'high', fx = 1, fy = 0, fz = 0, rx = 0, ry = 0, rz = 1, ux = 0, uy = 1, uz = 0, bx = 100, by = 0, bz = 0, lampAt = null, exhaustTips = undefined }) => {
    writes.length = 0
    lights.beginFrame(view, 0, 0, 0, quality, dark, wet)
    lights.addVehicle(bx, by, bz, fx, fy, fz, rx, ry, rz, ux, uy, uz, 22, 10, 14, head, brake, rev, 0, boost, true, undefined, lampAt, exhaustTips)
    lights.finishFrame()
    if (lights.count === 0) return []
    const last = writes[writes.length - 1]
    const f32 = new Float32Array(last.buffer)
    const u32 = new Uint32Array(last.buffer)
    const count = u32[4]
    const items = []
    for (let i = 0; i < count; i++) {
      const o = ITEMS_BASE + i * STRIDE
      const cosOuter = f32[o + 7]
      const cosInner = cosOuter + 1 / f32[o + 11]
      items.push({
        px: f32[o], py: f32[o + 1], pz: f32[o + 2],
        range: Math.round(Math.sqrt(1 / f32[o + 3])),
        dx: f32[o + 4], dy: f32[o + 5], dz: f32[o + 6],
        cosOuter, cosInner,
        cr: f32[o + 8], cg: f32[o + 9], cb: f32[o + 10],
        dHalf: Math.round(Math.sqrt(1 / f32[o + 12])),
        focus: f32[o + 13],
        spec: f32[o + 15],
      })
    }
    return items
  }

  // (a) Wet-road night taillight/brake radiance, shallower wider cone, longer reach (#2096), short of the whole street and its houses: at 140 cells they turned both sides of Clay St red (#2591); and daytime restraint.
  const wetBrake = emitOnce({ dark: 1.0, wet: 0.85, head: 1.0, brake: 1.0, boost: 0 })
  const wetTails = wetBrake.filter((l) => l.dx < 0)
  check(wetTails.length === 2, `night wet braking emits twin rear lights (${wetTails.length})`)
  const minBrakeRange = Math.min(...wetTails.map((l) => l.range))
  const minBrakeHalf = Math.min(...wetTails.map((l) => l.dHalf))
  const minBrakeCr = Math.min(...wetTails.map((l) => l.cr))
  const minBrakeSpec = Math.min(...wetTails.map((l) => l.spec))
  const maxBrakeDy = Math.max(...wetTails.map((l) => l.dy))
  const minBrakeDy = Math.min(...wetTails.map((l) => l.dy))
  const maxBrakeCosOuter = Math.max(...wetTails.map((l) => l.cosOuter))
  const maxBrakeCosInner = Math.max(...wetTails.map((l) => l.cosInner))
  const maxBrakeGRatio = Math.max(...wetTails.map((l) => l.cg / Math.max(l.cr, 1e-6)))
  const maxBrakeBRatio = Math.max(...wetTails.map((l) => l.cb / Math.max(l.cr, 1e-6)))
  const minBrakeChromaRatio = Math.min(...wetTails.map((l) => l.cr / Math.max(l.cg + l.cb, 1e-6)))
  check(minBrakeRange >= 80 && minBrakeRange <= 110 && minBrakeHalf >= 20 && minBrakeHalf <= 30, `wet night brake range=${minBrakeRange} (80 to 110) & dHalf=${minBrakeHalf} (20 to 30)`)
  check(minBrakeCr >= 1.6 && minBrakeCr <= 2.4 && minBrakeSpec >= 3.0, `wet night brake radiance cr=${minBrakeCr.toFixed(2)} (1.6 to 2.4) & spec=${minBrakeSpec.toFixed(2)} (>= 3.0)`)
  const wetIdle = emitOnce({ dark: 1.0, wet: 0.85, head: 1.0, brake: 0, boost: 0 }).filter((l) => l.dx < 0)
  const wetIdleCr = wetIdle.length ? Math.max(...wetIdle.map((l) => l.cr)) : 0
  const wetBrakeIdleRatio = minBrakeCr / Math.max(wetIdleCr, 1e-6)
  check(
    wetIdle.length === 2 && wetBrakeIdleRatio >= 2.5,
    `wet night brake-vs-idle radiance ratio=${wetBrakeIdleRatio.toFixed(2)}x >= 2.5x (brake cr=${minBrakeCr.toFixed(2)} vs idle cr=${wetIdleCr.toFixed(2)})`,
  )
  check(
    minBrakeDy >= -0.44 && maxBrakeDy <= -0.35 && maxBrakeCosOuter <= 0.10 && maxBrakeCosInner <= 0.58,
    `steeper wider chase-cam brake cone (dy=${maxBrakeDy.toFixed(3)} in [-0.44, -0.35], cosOuter=${maxBrakeCosOuter.toFixed(2)} <= 0.10, cosInner=${maxBrakeCosInner.toFixed(2)} <= 0.58)`,
  )
  check(
    maxBrakeGRatio <= 0.015 && maxBrakeBRatio <= 0.005 && minBrakeChromaRatio >= 55,
    `saturated crimson brake colour (G/R=${maxBrakeGRatio.toFixed(4)} <= 0.015, B/R=${maxBrakeBRatio.toFixed(4)} <= 0.005, R/(G+B)=${minBrakeChromaRatio.toFixed(1)} >= 55)`,
  )

  // (a1b) Paired L/R cool-white reverse lamps aim downward onto rear wet asphalt (matching multi-lamp tail housings & symmetric fallback); daytime stays restrained (#2096).
  const mockTailLampAt = { head: null, tail: [[19.0, 9.5, -6.5], [19.0, 9.5, 6.5]] }
  const wetRev = emitOnce({ dark: 1.0, wet: 0.85, head: 0, brake: 0, rev: 1.0, boost: 0, lampAt: mockTailLampAt }).filter((l) => l.dx < 0)
  const wetRevFallback = emitOnce({ dark: 1.0, wet: 0.85, head: 0, brake: 0, rev: 1.0, boost: 0, lampAt: null }).filter((l) => l.dx < 0)
  const wetRevOneSided = emitOnce({ dark: 1.0, wet: 0.85, head: 0, brake: 0, rev: 1.0, boost: 0, lampAt: { head: null, tail: [[19.0, 9.5, -6.5], null] } }).filter((l) => l.dx < 0)
  const wetRevLow = emitOnce({ dark: 1.0, wet: 0.85, head: 0, brake: 0, rev: 1.0, boost: 0, quality: 'low', lampAt: mockTailLampAt }).filter((l) => l.dx < 0)
  const dayRev = emitOnce({ dark: 0.0, wet: 0.85, head: 0, brake: 0, rev: 1.0, boost: 0, lampAt: mockTailLampAt }).filter((l) => l.dx < 0)
  const revTotalCb = wetRev.reduce((s, l) => s + l.cb, 0)
  const revTotalIdleCr = wetIdle.reduce((s, l) => s + l.cr, 0)
  const revPosSpan = wetRev.length === 2 ? Math.abs(wetRev[0].pz - wetRev[1].pz) : 0
  const revFallbackSpan = wetRevFallback.length === 2 ? Math.abs(wetRevFallback[0].pz - wetRevFallback[1].pz) : 0
  const revAllCool = wetRev.length === 2 && wetRev.every((l) => l.cb >= l.cg && l.cg >= l.cr && l.cb > l.cr && l.dy <= -0.45 && l.cosOuter <= 0.02 && l.cosInner <= 0.55 && l.focus === 0)
  check(
    wetRev.length === 2 && Math.abs(revPosSpan - 13.0) < 1e-3 && wetRevFallback.length === 2 && Math.abs(revFallbackSpan - 11.6) < 1e-3 && wetRevOneSided.length === 1 && Math.abs(wetRevOneSided[0].pz - (-6.5)) < 1e-3 && wetRevLow.length === 1,
    `reverse emits paired L/R lamps at tail housings (n=${wetRev.length}, span=${revPosSpan.toFixed(1)}c), symmetric fallback (n=${wetRevFallback.length}, span=${revFallbackSpan.toFixed(1)}c), one-sided tail map without phantom emitter (n=${wetRevOneSided.length}, pz=${wetRevOneSided[0]?.pz.toFixed(1)}), and 1 on low (n=${wetRevLow.length})`,
  )
  check(
    revAllCool && revTotalCb >= 12.0 && revTotalCb >= revTotalIdleCr * 8.0,
    `wet night paired reverse downward cool-white radiance beats idle running lights (totalCb=${revTotalCb.toFixed(2)} >= 12.0, ${(revTotalCb / Math.max(revTotalIdleCr, 1e-6)).toFixed(1)}x idle, dy=${wetRev[0]?.dy.toFixed(3)} <= -0.45, cosOuter=${wetRev[0]?.cosOuter.toFixed(2)}, cosInner=${wetRev[0]?.cosInner.toFixed(2)}, RGB=${wetRev[0] ? `${wetRev[0].cr.toFixed(2)}/${wetRev[0].cg.toFixed(2)}/${wetRev[0].cb.toFixed(2)}` : 'none'})`,
  )
  const dayRevTotalCb = dayRev.reduce((s, l) => s + l.cb, 0)
  check(
    dayRev.length === 2 && dayRevTotalCb < 2.5,
    `daytime reverse lamps stay restrained (totalCb=${dayRevTotalCb.toFixed(2)} < 2.5)`,
  )

  const dryBrake = emitOnce({ dark: 1.0, wet: 0.0, head: 1.0, brake: 1.0, boost: 0 }).filter((l) => l.dx < 0)
  check(dryBrake.length === 2 && dryBrake[0].range >= 80 && dryBrake[0].dHalf >= 20 && dryBrake[0].cr >= 0.9 && dryBrake[0].cr <= 1.6, `dry night brake reaches range=${dryBrake[0]?.range}, dHalf=${dryBrake[0]?.dHalf}, cr=${dryBrake[0]?.cr.toFixed(2)}`)

  const evalWgsl = localLightsEval({ withOcclusion: false, withWet: true })
  check(/l\.shape\.w/.test(evalWgsl), 'localLightsEval reads per-light spec boost l.shape.w for wet asphalt & car flanks')

  // Daytime safety: brake lights stay restrained when dark === 0 even in rain with headlights on.
  const dayBrake = emitOnce({ dark: 0.0, wet: 0.85, head: 1.0, brake: 1.0, boost: 0 }).filter((l) => l.dx < 0)
  check(dayBrake.length === 2 && dayBrake[0].cr < 1.0, `daytime brake stays restrained (cr=${dayBrake[0]?.cr.toFixed(2)} < 1.0)`)

  // Low-beam near-bumper scatter pool & restored forward diffuse power (cr >= 5.5), keeping dry spec=1.15 (wet sheen bounded by shared wetLightSpecScale) (#2096).
  const lowHeads = wetBrake.filter((l) => l.dx > 0)
  check(
    lowHeads.length === 2 && Math.abs(lowHeads[0].cosOuter - 0.77) < 1e-4 && lowHeads[0].cosInner <= 0.93 && lowHeads[0].focus >= 0.95 && lowHeads[0].cr >= 5.5 && Math.abs(lowHeads[0].spec - 1.15) < 1e-4,
    `low-beam diffuse & dry GGX spec preserved (cosOuter=${lowHeads[0]?.cosOuter.toFixed(2)}, cosInner=${lowHeads[0]?.cosInner.toFixed(2)}, focus=${lowHeads[0]?.focus.toFixed(2)}, cr=${lowHeads[0]?.cr.toFixed(2)}, spec=${lowHeads[0]?.spec.toFixed(2)})`,
  )

  // (a2) WGSL wetLightSheen + localLightSpecBoost (dry) + wetLightSpecScale (wet parity) + compressLocalLightHdr (#2096).
  const pbrWgsl = localPbrGgxWgsl('')
  const extractBody = (src, fnName) => {
    const idx = src.indexOf(`fn ${fnName}(`)
    if (idx < 0) return null
    const start = src.indexOf('{', idx)
    let depth = 0
    for (let i = start; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start + 1, i) }
    }
    return null
  }
  const sheenBody = extractBody(NIGHT_SURFACE_WGSL, 'wetLightSheen')
  const boostBody = extractBody(pbrWgsl, 'localLightSpecBoost')
  const wetScaleBody = extractBody(pbrWgsl, 'wetLightSpecScale')
  const compBody = extractBody(pbrWgsl, 'compressLocalLightHdr')
  check(Boolean(sheenBody && boostBody && wetScaleBody && compBody), 'extracted wetLightSheen, localLightSpecBoost, wetLightSpecScale & compressLocalLightHdr WGSL bodies')
  if (sheenBody && boostBody && wetScaleBody && compBody) {
    const wgslToJs = (body) => body
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\blet\s+/g, 'const ')
      .replace(/\bvar\s+/g, 'let ')
      .replace(/vec3f\(([^)]+)\)/g, 'v3($1)')
      .replace(/\.xz\b/g, '._xz')
    const helpers = `
      const mix = (a, b, t) => a + (b - a) * t;
      const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
      const exp = Math.exp;
      const select = (f, t, c) => (c ? t : f);
      const v3 = (a, b = a, c = a) => ({ r: a, g: b, b: c, x: a, y: b, z: c });
      const max = (a, b) => (typeof a === 'number' ? Math.max(a, b) : v3(Math.max(a.r, b.r), Math.max(a.g, b.g), Math.max(a.b, b.b)));
      const min = (a, b) => (typeof a === 'number' ? Math.min(a, b) : v3(Math.min(a.r, b.r), Math.min(a.g, b.g), Math.min(a.b, b.b)));
      const dot = (a, b) => ('z' in a ? a.x * b.x + a.y * b.y + a.z * b.z : a.x * b.x + a.y * b.y);
      const sub3 = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z, _xz: { x: a.x - b.x, y: a.z - b.z } });
    `
    const jsSheen = wgslToJs(sheenBody).replace(/back\s*-\s*L/g, 'sub3(back, L)')
    const evalSheen = new Function('back', 'side', 'L', 'ndh', 'wet', `${helpers}\n${jsSheen}`)
    const evalBoost = new Function('focus', `${helpers}\n${wgslToJs(boostBody)}`)
    const evalWetScale = new Function('focus', `${helpers}\n${wgslToJs(wetScaleBody)}`)
    const jsComp = wgslToJs(compBody)
      .replace(/d\s*\/\s*\(([^;]+)\)/g, 'v3(d.r/($1), d.g/($1), d.b/($1))')
      .replace(/s\s*\/\s*\(([^;]+)\)/g, 'v3(s.r/($1), s.g/($1), s.b/($1))')
      .replace(/return\s+dOut\s*\+\s*sOut;/g, 'return v3(dOut.r+sOut.r, dOut.g+sOut.g, dOut.b+sOut.b);')
    const evalComp = new Function('diffRgb', 'specRgb', `${helpers}\n${jsComp}`)

    // Dry GGX preservation & uniform/clustered/ReSTIR wet parity (#2096 review).
    check(
      Math.abs(evalBoost(0.0) - 1.0) < 1e-4 && Math.abs(evalBoost(1.0) - 1.25) < 1e-4,
      `dry localLightSpecBoost preserved (focus=0 -> ${evalBoost(0.0).toFixed(2)}, focus=1 -> ${evalBoost(1.0).toFixed(2)})`,
    )
    const clusterLightsSrc = readFileSync(fileURLToPath(new URL('../page/march-shade/lights.ts', import.meta.url)), 'utf8')
    const restirSrc = readFileSync(fileURLToPath(new URL('../page/restir-wgsl.ts', import.meta.url)), 'utf8')
    check(
      /ll_wetLightSpecScale\(l\.shape\.y\)/.test(evalWgsl) && /wetLightSpecScale\(l\.extra\.w\)/.test(clusterLightsSrc) && /wetLightSpecScale\(light\.extra\.w\)/.test(restirSrc) && evalWetScale(0.0) >= 1.75 && evalWetScale(1.0) <= 0.62,
      `wetLightSpecScale shared across uniform/clustered/ReSTIR (tail=${evalWetScale(0.0).toFixed(2)} >= 1.75, head=${evalWetScale(1.0).toFixed(2)} <= 0.62)`,
    )
    check(
      /\/\s*max\(sPeak,\s*1e-4\)/.test(compBody) && Number.isFinite(evalComp({ r: 0, g: 0, b: 0 }, { r: 0, g: 0, b: 0 }).r),
      'compressLocalLightHdr guards sPeak divisor with max(sPeak, 1e-4) (no WGSL select 0/0 NaN)',
    )

    const norm3 = (v) => { const l = Math.hypot(v.x, v.y, v.z); return { x: v.x / l, y: v.y / l, z: v.z / l } }
    const reflectUp = (rd) => ({ x: rd.x, y: -rd.y, z: rd.z })
    const sideOf = (rd) => { const lx = -rd.z + 1e-5, ly = rd.x, l = Math.hypot(lx, ly); return { x: lx / l, y: ly / l } }

    // Dry/damp/soaked monotonicity (matches night-racing-shade.mjs geometry) + peak soft-shoulder bound.
    const rdNrs = norm3({ x: 0, y: -27.5, z: 260 })
    const lNrs = norm3({ x: 3, y: 7.5, z: 300 })
    const hNrs = norm3({ x: lNrs.x - rdNrs.x, y: lNrs.y - rdNrs.y, z: lNrs.z - rdNrs.z })
    const sDry = evalSheen(reflectUp(rdNrs), sideOf(rdNrs), lNrs, Math.max(hNrs.y, 0), 0.0)
    const sDamp = evalSheen(reflectUp(rdNrs), sideOf(rdNrs), lNrs, Math.max(hNrs.y, 0), 0.5)
    const sSoak = evalSheen(reflectUp(rdNrs), sideOf(rdNrs), lNrs, Math.max(hNrs.y, 0), 1.0)
    const sExactPeak = evalSheen({ x: 0, y: 0.1, z: 0.995 }, { x: 1, y: 0 }, { x: 0, y: 0.1, z: 0.995 }, 1.0, 1.0)
    check(
      sDry === 0 && sDamp > 0 && sSoak > sDamp * 2 && sExactPeak <= 0.78,
      `wetLightSheen dry=0, soaked>2x damp & soft-shouldered peak (dry=${sDry}, damp=${sDamp.toFixed(4)}, soak=${sSoak.toFixed(4)}, peak=${sExactPeak.toFixed(3)} <= 0.78)`,
    )
    // Tall sedan rear bumper strip along-road reach (along2 = 0.5 & 0.65, across = 0, wet = 1.0): stretched ribbon reaches visible strip behind tall tail lamps (#2096).
    const evalAlongOnly = (along2) => {
      const lz = 1 - along2 * 0.5
      const ly = Math.sqrt(Math.max(0, 1 - lz * lz))
      return evalSheen({ x: 0, y: 0, z: 1 }, { x: 1, y: 0 }, { x: 0, y: ly, z: lz }, 0.0, 1.0)
    }
    const oldAlongOnly = (along2) => {
      const raw = (Math.exp(-along2 * 4.4) * 0.40 + Math.exp(-along2 * 1.45) * 1.16) * 0.60
      return raw / (1 + raw * 0.38)
    }
    const reach05 = evalAlongOnly(0.5)
    const reach05RawGain = (reach05 / (1 - reach05 * 0.38)) / (oldAlongOnly(0.5) / (1 - oldAlongOnly(0.5) * 0.38))
    const reach065Gain = evalAlongOnly(0.65) / oldAlongOnly(0.65)
    check(
      reach05 >= 0.45 && reach05RawGain >= 1.50 && reach065Gain >= 1.50,
      `soaked wetLightSheen tall-sedan along-road reach boosted (along2=0.5 -> ${reach05.toFixed(4)} >= 0.45, pre-shoulder ${reach05RawGain.toFixed(2)}x >= 1.50x; along2=0.65 -> ${reach065Gain.toFixed(2)}x >= 1.50x)`,
    )

    // 16 m soaked asphalt twin headlights profile (identical across uniform/clustered/ReSTIR): bounded peak + clear dark valley.
    const cam16 = { x: 0, y: 14, z: 160 }
    const heads16 = [{ x: -6.5, y: 7.5, z: 0 }, { x: 6.5, y: 7.5, z: 0 }]
    const sample16 = (x) => {
      const p = { x, y: 0, z: 80 }
      const rd = norm3({ x: p.x - cam16.x, y: p.y - cam16.y, z: p.z - cam16.z })
      const bk = reflectUp(rd), sd = sideOf(rd)
      let sr = 0, sg = 0, sb = 0
      const wScale = evalWetScale(1.0)
      for (const h of heads16) {
        const toL = { x: h.x - p.x, y: h.y - p.y, z: h.z - p.z }
        const d2 = toL.x * toL.x + toL.y * toL.y + toL.z * toL.z
        const att = (1 - (d2 / 1e6) ** 2) ** 2 / (1 + d2 / (82 * 82))
        const L = norm3(toL)
        const H = norm3({ x: L.x - rd.x, y: L.y - rd.y, z: L.z - rd.z })
        const w = evalSheen(bk, sd, L, Math.max(H.y, 0), 0.9) * wScale * att
        sr += 6.38 * w; sg += 5.93 * w; sb += 5.23 * w
      }
      return evalComp({ r: 0, g: 0, b: 0 }, { r: sr, g: sg, b: sb })
    }
    const peakL = sample16(-3.5)
    const midValley = sample16(0.0)
    const valleyRatio = midValley.r / Math.max(peakL.r, 1e-6)
    check(
      peakL.r > 0.60 && peakL.r <= 1.55 && valleyRatio <= 0.22,
      `16m soaked twin headlights stay separated & unclipped (peakR=${peakL.r.toFixed(2)} in (0.60, 1.55], midR=${midValley.r.toFixed(2)}, valley/peak=${valleyRatio.toFixed(2)} <= 0.22)`,
    )

    // Chromaticity-preserving specular compression: crimson keeps R > 2.5 & exact R/G=20, dry low-sat knee >= 1.50 avoids front-gain loss, white specular stays bounded.
    const compDiff = evalComp({ r: 8, g: 4, b: 2 }, { r: 0, g: 0, b: 0 })
    const compCrimson = evalComp({ r: 0, g: 0, b: 0 }, { r: 4.0, g: 0.2, b: 0.2 })
    const compWhite = evalComp({ r: 0, g: 0, b: 0 }, { r: 6.0, g: 5.58, b: 4.92 })
    const compDryHead = evalComp({ r: 0, g: 0, b: 0 }, { r: 1.50, g: 1.40, b: 1.25 })
    const crimsonRatio = compCrimson.r / Math.max(compCrimson.g, 1e-6)
    check(
      compDiff.r > 1.60 && compDiff.r < 1.75 && compCrimson.r > 2.5 && Math.abs(crimsonRatio - 20.0) < 1e-3 && compDryHead.r >= 1.49 && compWhite.r <= 3.05,
      `compressLocalLightHdr holds strong diffuse (8.0 -> ${compDiff.r.toFixed(2)} in (1.60, 1.75), #2648), preserves dry low-sat (1.50 -> ${compDryHead.r.toFixed(2)}) & crimson (R=${compCrimson.r.toFixed(2)}>2.5, R/G=${crimsonRatio.toFixed(2)}) while capping white glare (R=${compWhite.r.toFixed(2)} <= 3.05)`,
    )
  }

  // (a3) Wet non-drift brake spray moderation in living/frame.ts & puffs.ts (#2096).
  // Read via path.resolve (no engine -> kits module import) and evaluate the real production helper block.
  const frameSrc = readFileSync(resolve(here, '..', 'kits', 'vehicles', 'living', 'frame.ts'), 'utf8')
  const helperBlock = frameSrc.match(/(const WET_SPRAY_COL[\s\S]*?return wet && !drifting[\s\S]*?\n\})/)?.[1]
  check(Boolean(helperBlock), 'living/frame.ts defines wetTireSmokeColor & wetTireSmokeLevel helpers')
  if (helperBlock) {
    const jsHelpers = helperBlock
      .replace(/:\s*readonly\s*\[[^\]]+\](?:\s*\|\s*readonly\s*\[[^\]]+\])*/g, '')
      .replace(/:\s*(?:boolean|number)\b/g, '')
      .replace(/\bexport\s+/g, '')
    const { wetTireSmokeColor, wetTireSmokeLevel } = new Function(`${jsHelpers}\nreturn { wetTireSmokeColor, wetTireSmokeLevel };`)()
    const wetBrakeLvl = wetTireSmokeLevel(true, false, true, 0.80, 90, false)
    const wetCruiseLvl = wetTireSmokeLevel(true, false, true, 0.0, 120, false)
    const wetDriftLvl = wetTireSmokeLevel(true, true, true, 0.80, 90, false)
    const dryBrakeLvl = wetTireSmokeLevel(false, false, true, 0.80, 90, false)
    const wetBrakeCol = wetTireSmokeColor(true, false, true)
    const wetDriftCol = wetTireSmokeColor(true, true, true)
    check(
      wetBrakeLvl === 0 && wetCruiseLvl === 0 && wetDriftLvl >= 0.75 && dryBrakeLvl >= 0.75 && wetBrakeCol[0] <= 0.55 && wetBrakeCol[3] <= 0.50 && wetDriftCol[0] >= 0.72 && wetDriftCol.length === 3,
      `wet non-drift tireSmoke suppressed to 0 (brake=${wetBrakeLvl}, cruise=${wetCruiseLvl}) while wet drift (${wetDriftLvl.toFixed(2)} >= 0.75) & dry brake (${dryBrakeLvl.toFixed(2)} >= 0.75) stay full 3-channel`,
    )
  }
  check(
    /const effectiveSlip = wet && !drifting \? 0 : wheelSlip/.test(frameSrc) && /if \(!f\.steers && effectiveSlip > 0\.13/.test(frameSrc),
    'living/frame.ts derives chase-cam tyreSmoke from effective emitted slip (zero on wet non-drift braking)',
  )
  const puffsSrc = readFileSync(fileURLToPath(new URL('../page/puffs.ts', import.meta.url)), 'utf8')
  // A puff is one of a few thick lumps or of the many thin ones (#2573); their mean is the cover the rest was tuned to.
  const coverMatch = puffsSrc.match(/\(([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*k\)\s*\*\s*alphaScale\s*\*\s*\(thick \? ([0-9.]+) : ([0-9.]+)\)\],\s*i\s*\*\s*4\)/)
  const thickFrom = Number(puffsSrc.match(/thick = lumpy > ([0-9.]+)/)?.[1] ?? NaN)
  const lumpMean = coverMatch ? (1 - thickFrom) * Number(coverMatch[3]) + thickFrom * Number(coverMatch[4]) : 0
  const dryDriftCover = coverMatch ? Number(coverMatch[1]) + Number(coverMatch[2]) * 0.40 : 0
  const wetSprayCover = coverMatch ? (Number(coverMatch[1]) + Number(coverMatch[2]) * 0.22) * 0.42 : 1
  check(
    Boolean(coverMatch) && Math.abs(lumpMean - 1) < 0.05 && Math.abs(dryDriftCover - 0.424) < 1e-4 && wetSprayCover <= 0.18,
    `puffs.ts tireSmoke keeps dry/drift cover intact (k=0.40 -> ${dryDriftCover.toFixed(3)}) while 4th-channel wet spray stays translucent (${wetSprayCover.toFixed(3)} <= 0.18)`,
  )

  // (b) Boost point light splits outboard left/right exhaustTips into twin side reflections, shifts center tips 1.5 cells aft, suppresses EV ([]), and keeps legacy fallback (null).
  const tipPose = { bx: 120, by: 12, bz: -40, fx: 0, fy: 0, fz: -1, rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0 }
  const outboardBoost = emitOnce({
    ...tipPose, dark: 1.0, wet: 0.85, head: 0, brake: 0, boost: 1.0,
    exhaustTips: [[-24, 3.2, -5.8], [-24, 3.2, -4.6], [-24, 3.2, 4.6], [-24, 3.2, 5.8]],
  }).filter((l) => l.cosOuter < -1.5)
  const outSorted = [...outboardBoost].sort((a, b) => a.px - b.px)
  // Left centroid: fwd=-25.5, up=3.2, right=-5.2 -> world (114.8, 15.2, -14.5); right centroid: right=+5.2 -> (125.2, 15.2, -14.5).
  const leftErr = outSorted[0] ? Math.hypot(outSorted[0].px - 114.8, outSorted[0].py - 15.2, outSorted[0].pz - (-14.5)) : Infinity
  const rightErr = outSorted[1] ? Math.hypot(outSorted[1].px - 125.2, outSorted[1].py - 15.2, outSorted[1].pz - (-14.5)) : Infinity
  check(
    outboardBoost.length === 2 && leftErr < 1e-4 && rightErr < 1e-4 && outSorted[0].cb >= 2.4 && outSorted[0].cb <= 3.2,
    `outboard left+right exhaustTips emit TWO side boost lights with zero centerline spike (count=${outboardBoost.length}, leftErr=${leftErr.toFixed(4)}, rightErr=${rightErr.toFixed(4)}, cb=${outSorted[0]?.cb.toFixed(2)})`,
  )

  const centerBoost = emitOnce({ ...tipPose, dark: 1.0, wet: 0.0, head: 0, brake: 0, boost: 1.0, exhaustTips: [[-24, 3.2, -1.2], [-24, 3.2, 1.2]] }).filter((l) => l.cosOuter < -1.5)
  // Center centroid shifted 1.5 cells aft: fwd=-25.5, up=3.2, right=0 -> world (120, 15.2, -14.5).
  const centerErr = centerBoost[0] ? Math.hypot(centerBoost[0].px - 120, centerBoost[0].py - 15.2, centerBoost[0].pz - (-14.5)) : Infinity
  check(centerBoost.length === 1 && centerErr < 1e-4, `center-only exhaustTips emit ONE boost light 1.5 cells aft of tips (count=${centerBoost.length}, err=${centerErr.toFixed(4)})`)

  const tipsBoost = emitOnce({ ...tipPose, dark: 1.0, wet: 0.0, head: 0, brake: 0, boost: 1.0, exhaustTips: [[-24, 3.2, -6], [-24, 3.2, 2]] })
  const boostLights = tipsBoost.filter((l) => l.cosOuter < -1.5)
  // Single-side + center centroid shifted 1.5 cells aft: fwd=-25.5, up=3.2, right=-2 -> world (118, 15.2, -14.5).
  const expectedPos = [118, 15.2, -14.5]
  const posErr = boostLights[0]
    ? Math.hypot(boostLights[0].px - expectedPos[0], boostLights[0].py - expectedPos[1], boostLights[0].pz - expectedPos[2])
    : Infinity
  check(boostLights.length === 1 && posErr < 1e-4, `single-side exhaustTips track shifted centroid (${boostLights[0] ? `${boostLights[0].px.toFixed(2)},${boostLights[0].py.toFixed(2)},${boostLights[0].pz.toFixed(2)}` : 'none'} vs 118,15.2,-14.5)`)

  const evBoost = emitOnce({ ...tipPose, dark: 1.0, wet: 0.0, head: 0, brake: 0, boost: 1.0, exhaustTips: [] })
  check(evBoost.length === 0, `exhaustTips: [] (EV) emits zero boost exhaust flame lights (got ${evBoost.length})`)

  const legacyBoost = emitOnce({ ...tipPose, dark: 1.0, wet: 0.0, head: 0, brake: 0, boost: 1.0, exhaustTips: null })
  const legacyExpected = [120, 16.5, -15.5] // bx - fx*(22+2.5) + ux*4.5
  const legacyErr = legacyBoost[0]
    ? Math.hypot(legacyBoost[0].px - legacyExpected[0], legacyBoost[0].py - legacyExpected[1], legacyBoost[0].pz - legacyExpected[2])
    : Infinity
  check(legacyBoost.length === 1 && legacyErr < 1e-4, `exhaustTips: null preserves legacy center-bumper fallback (err=${legacyErr.toFixed(5)})`)

  // (e) What section 7 asks of a street: a parked car's lamps are told from those of a car passing in the next lane.
  lights.recordVehicleEmitters = true
  emitOnce({ dark: 1.0, wet: 0, head: 1.0, brake: 1.0, boost: 0, bx: 100, bz: 0 })
  const recorded = lights.vehicleEmitters()
  lights.recordVehicleEmitters = false
  check(lampsOf(recorded, [{ x: 100, z: 0 }]).filter((l) => l.role === 'tail').length === 2, 'a car with its lamps on is caught by its own place, both taillights')
  check(lampsOf(recorded, [{ x: 100, z: 25 }, { x: 150, z: 0 }]).length === 0, 'and its lamps are not put on the car parked beside it or behind it')
}

runCpuChecks()
if (has('cpu')) {
  console.log(`\ncar-lights --cpu: ${failures.length ? `FAIL (${failures.length})\n  - ${failures.join('\n  - ')}` : 'PASS'}`)
  process.exit(failures.length ? 1 : 0)
}

const dist = resolve(here, arg('dist', 'dist-sf'))
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'car-lights-check'))

if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })

const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await launchChrome({ ...CHROME, headless: !has('headed') })

const settle = (page) =>
  page.waitForFunction(() => { const s = globalThis.engine?.world?.stats; return s && s.wanted === 0 && s.stale === 0 }, null, { timeout: 60_000, polling: 250 }).catch(() => null)

const waitShadeReady = async (page, expectLightsOff = false) => {
  await page.waitForFunction(
    (lightsOff) => {
      const m = globalThis.engine?.march
      const count = m?.localLights?.count ?? -1
      return Boolean(m?.shadeDrawn?.wanted) && (lightsOff ? count === 0 : count > 0)
    },
    expectLightsOff,
    { timeout: 45_000 },
  )
  await page.waitForTimeout(250)
}

/** Saves a screenshot using shotBuffer so headless NVIDIA WebGPU canvases are never black. */
const saveShot = async (page, name) => {
  const buf = await shotBuffer(page, { requireCanvas: true })
  writeFileSync(join(shots, name), buf)
  return buf
}

/** Every lamp the street's cars emit in one drawn frame, and the cars within `r` cells of (`x`, `z`). */
const carLamps = (page, x, z, r) => page.evaluate(async ([cx, cz, reach]) => {
  const e = globalThis.engine, lights = e.march.localLights
  const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise((next) => requestAnimationFrame(next)) }
  lights.recordVehicleEmitters = true
  try {
    await frames(3)
    return { emitters: lights.vehicleEmitters(), cars: e.street.cars(cx, cz, reach) }
  } finally {
    lights.recordVehicleEmitters = false
  }
}, [x, z, r])

/** Reads mean RGB and red-excess from a rectangular region of the canvas screenshot (0..1 fractions). */
const sampleRegion = async (page, rect = { x: 0, y: 0, w: 1, h: 1 }, preCaptured = null) => {
  const buf = preCaptured ?? await shotBuffer(page, { requireCanvas: true })
  return await page.evaluate(async ({ b64, r }) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const c = document.createElement('canvas')
    c.width = img.width; c.height = img.height
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const x0 = Math.floor(r.x * img.width), y0 = Math.floor(r.y * img.height)
    const w = Math.max(1, Math.floor(r.w * img.width)), h = Math.max(1, Math.floor(r.h * img.height))
    const d = ctx.getImageData(x0, y0, w, h).data
    let sr = 0, sg = 0, sb = 0, n = 0
    for (let i = 0; i < d.length; i += 4) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++ }
    const mr = sr / n / 255, mg = sg / n / 255, mb = sb / n / 255
    return { r: mr, g: mg, b: mb, lum: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb, redExcess: mr - (mg + mb) * 0.5 }
  }, { b64: buf.toString('base64'), r: rect })
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const mirrored = !IGPU && !has('headed')
  if (mirrored) await mirrorPage(context)
  const page = await context.newPage()
  page.on('pageerror', (e) => { console.error('PAGEERROR:', e.message); errors.push(`pageerror: ${e.message}`) })
  page.on('console', (m) => {
    const t = m.type(), txt = m.text()
    if (t === 'error' && !/404 \(Not Found\)/.test(txt)) { console.error('CONSOLE ERROR:', txt); errors.push(`console: ${txt}`) }
    else if (t === 'warning' || /WebGPU|WGSL|shader|error|fail/i.test(txt)) { console.warn(`CONSOLE ${t}:`, txt.slice(0, 300)) }
  })
  page.on('requestfailed', (r) => console.warn('REQFAIL:', r.url(), r.failure()?.errorText))

  // (Without the light of the shop signs, #2504, and of the shop windows, #2648: they count as extra lights too, a window's
  // is as warm as a taillight's to a mean of red, and only the cars' are asked about here.)
  await page.goto(`${site.url}/sf/index.html?hour=22&rest=0&signlight=0&shoplight=0`)
  try {
    await page.waitForFunction(() => globalThis.engine?.seen?.near > 0 && globalThis.engine.explore && globalThis.engine.map, null, { timeout: 180_000 })
  } catch (err) {
    const diag = await page.evaluate(() => ({
      hasEngine: !!globalThis.engine,
      seen: globalThis.engine?.seen,
      explore: !!globalThis.engine?.explore,
      map: !!globalThis.engine?.map,
      world: globalThis.engine?.world?.stats,
      farReady: globalThis.engine?.far?.ready,
      body: document.body.innerText.slice(0, 400),
    })).catch((e) => String(e))
    console.error('DIAG ON TIMEOUT:', JSON.stringify(diag, null, 2))
    throw err
  }

  await page.evaluate(() => {
    const e = globalThis.engine
    e.scale = 0.85
    e.rests = false
    e.graphics.preset = 'high'
    void e.explore.go()
  })
  const engaged = await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.street?.ready && globalThis.engine.map?.ready, null, { timeout: 150_000 }).then(() => true, () => false)
  check(engaged, 'SF realm engaged at night (hour=22) with street life ready')

  // Move to Market St / Financial District where traffic, robotaxis, signals, and dense SFST street lamps all overlap.
  await page.evaluate(() => {
    const e = globalThis.engine
    const tx = 53550, tz = 67100
    e.me.walk(false)
    Object.assign(e.pose, { x: tx, y: e.ground(tx, tz) + 12, z: tz, yaw: 0, pitch: -0.25 })
    e.hour = 22
  })
  await settle(page)
  await page.waitForTimeout(2500)

  // Trigger a stopped robotaxi with queued cars behind it so we have guaranteed close-up headlights, taillights, brake lights, and car-to-car interaction!
  const stuck = await page.evaluate(() => {
    const e = globalThis.engine
    return e.street.robotaxis.triggerStuck('intersection') || e.street.robotaxis.triggerStuck('narrow')
  })
  check(!!stuck, `triggered stopped robotaxi with queued traffic behind it (${stuck ? `${stuck.serviceName} at ${Math.round(stuck.x)},${Math.round(stuck.z)}` : 'none'})`)
  await page.waitForTimeout(800)

  // ── 1. Front view facing headlights (with player standing right in front, like IMG_6806) ──
  console.log('\n1. Front view (headlights illuminating road, player & nearby cars):')
  await page.evaluate((st) => {
    const e = globalThis.engine
    const fx = Math.cos(st.heading), fz = Math.sin(st.heading)
    const rx = -fz, rz = fx
    // Put player on foot 4.2 m directly in front of the robotaxi's headlights, facing the car (camera sits behind player -> IMG_6806 framing!).
    const px = (st.x + fx * 48 + rx * 4) / 10, pz = (st.z + fz * 48 + rz * 4) / 10
    const py = e.ground(px, pz) + 1.8
    e.me.walk(false)
    const dx = st.x / 10 - px, dz = st.z / 10 - pz
    Object.assign(e.pose, { x: px, y: py, z: pz, yaw: Math.atan2(dx, -dz), pitch: -0.26 })
    e.me.walk(true)
    e.fov = 66
    e.graphics.preset = 'high'
  }, stuck)
  await settle(page)
  await page.waitForTimeout(700)

  const statsHigh = await page.evaluate(() => ({ ...globalThis.engine.localLights }))
  console.log('  localLights (high):', statsHigh)
  check(statsHigh.quality === 'high' && statsHigh.budget === 48, `High preset budget active (${JSON.stringify(statsHigh)})`)
  check(statsHigh.car > 0, `active car lights detected (${statsHigh.car})`)
  check(statsHigh.street > 0, `active SF street lamps detected from .bay SFST (${statsHigh.street})`)
  check(statsHigh.extra > 0, `systemic LAMP=15 piece emitters active (LiDAR domes / signals / depots: ${statsHigh.extra})`)

  await waitShadeReady(page, false)
  const frontOnBuf = await saveShot(page, '01-front-high.png')
  const frontOn = await sampleRegion(page, { x: 0.2, y: 0.40, w: 0.6, h: 0.52 }, frontOnBuf)

  // Compare with local lights disabled to prove measurable illumination on road, player & environment!
  await page.evaluate(() => globalThis.engine.off.add('lights'))
  await waitShadeReady(page, true)
  const frontOffBuf = await saveShot(page, '01-front-off.png')
  const frontOff = await sampleRegion(page, { x: 0.2, y: 0.40, w: 0.6, h: 0.52 }, frontOffBuf)
  await page.evaluate(() => globalThis.engine.off.delete('lights'))
  await waitShadeReady(page, false)
  console.log(`  front road/player lum: ON=${frontOn.lum.toFixed(4)} vs OFF=${frontOff.lum.toFixed(4)} (+${((frontOn.lum - frontOff.lum) * 100).toFixed(2)}%)`)
  check(frontOn.lum > frontOff.lum + 0.025, `headlights + street lamps measurably illuminate front road, player & surroundings (${frontOn.lum.toFixed(3)} > ${frontOff.lum.toFixed(3)})`)

  // ── 2. Rear view behind braking robotaxi & queued following car (with player standing right behind taillight, like IMG_6808) ──
  console.log('\n2. Rear view (taillights/brakelights illuminating road, player & following car):')
  await page.evaluate((st) => {
    const e = globalThis.engine
    const fx = Math.cos(st.heading), fz = Math.sin(st.heading)
    const rx = -fz, rz = fx
    // Stand right behind the queued follower / robotaxi rear bumper looking forward along the line of cars (IMG_6808 framing!).
    const px = (st.x - fx * 34 - rx * 8) / 10, pz = (st.z - fz * 34 - rz * 8) / 10
    const py = e.ground(px, pz) + 1.8
    e.me.walk(false)
    const tx = (st.x + fx * 60) / 10, tz = (st.z + fz * 60) / 10
    Object.assign(e.pose, { x: px, y: py, z: pz, yaw: Math.atan2(tx - px, -(tz - pz)), pitch: -0.34 })
    e.me.walk(true)
    e.fov = 66
    e.graphics.preset = 'high'
  }, stuck)
  await settle(page)
  await page.waitForTimeout(600)
  await waitShadeReady(page, false)
  const rearOnBuf = await saveShot(page, '02-rear-high.png')
  const rearOn = await sampleRegion(page, { x: 0.22, y: 0.25, w: 0.56, h: 0.65 }, rearOnBuf)

  await page.evaluate(() => globalThis.engine.off.add('lights'))
  await waitShadeReady(page, true)
  const rearOffBuf = await saveShot(page, '02-rear-off.png')
  const rearOff = await sampleRegion(page, { x: 0.22, y: 0.25, w: 0.56, h: 0.65 }, rearOffBuf)
  await page.evaluate(() => globalThis.engine.off.delete('lights'))
  await waitShadeReady(page, false)
  console.log(`  rear lum: ON=${rearOn.lum.toFixed(4)} vs OFF=${rearOff.lum.toFixed(4)}; redExcess ON=${rearOn.redExcess.toFixed(4)} vs OFF=${rearOff.redExcess.toFixed(4)}`)
  check(rearOn.lum > rearOff.lum + 0.015, `rear lights & headlights illuminate street, player & queued cars (${rearOn.lum.toFixed(3)} > ${rearOff.lum.toFixed(3)})`)
  check(rearOn.redExcess > rearOff.redExcess + 0.008, `red taillight/brake splash lifts red channel on road, player & following car (${rearOn.redExcess.toFixed(4)} > ${rearOff.redExcess.toFixed(4)})`)

  // The same record that finds none on the parked cars of section 7 does find them here.
  const queueLamps = await carLamps(page, stuck.x, stuck.z, 400)
  const queueTails = lampsOf(queueLamps.emitters, queueLamps.cars.filter((c) => c.kind !== 'parked')).filter((l) => l.role === 'tail')
  check(queueTails.length > 0, `the stopped traffic's own taillights are on record (${queueTails.length})`)

  // ── 2b. Car-to-car view: along the road lane looking forward past the queued follower & PayMo (no sideways offset into buildings!) ──
  await page.evaluate((st) => {
    const e = globalThis.engine
    const fx = Math.cos(st.heading), fz = Math.sin(st.heading)
    const rx = -fz, rz = fx
    e.me.walk(false)
    const cx = (st.x - fx * 110 - rx * 12) / 10, cz = (st.z - fz * 110 - rz * 12) / 10
    const cy = e.ground(cx, cz) + 3.2
    const tx = (st.x - fx * 10) / 10, tz = (st.z - fz * 10) / 10
    Object.assign(e.pose, { x: cx, y: cy, z: cz, yaw: Math.atan2(tx - cx, -(tz - cz)), pitch: -0.22 })
    e.fov = 62
    e.graphics.preset = 'high'
  }, stuck)
  await settle(page)
  await page.waitForTimeout(500)
  await saveShot(page, '02b-car-to-car-high.png')

  // ── 3. Preset comparison (Low / Medium / High) + GPU timing (skipped on mirrored readback pages per mirror.mjs) ──
  console.log('\n3. Graphics presets (Low / Medium / High) & light budgets:')
  const timings = {}
  for (const preset of ['low', 'medium', 'high']) {
    await page.evaluate((p) => { globalThis.engine.graphics.preset = p }, preset)
    await page.waitForTimeout(400)
    const st = await page.evaluate(() => ({ ...globalThis.engine.localLights }))
    const ms = mirrored ? null : await page.evaluate(() => globalThis.engine.paced(undefined, true, false, true))
    timings[preset] = { ms: ms === null ? null : Number(ms.toFixed(2)), ...st }
    await saveShot(page, `03-preset-${preset}.png`)
    console.log(`  ${preset.padEnd(6)}: ${ms === null ? 'mirrored (timing skipped)' : `${ms.toFixed(2)} ms`} | lights=${st.total} (car=${st.car}, street=${st.street}, extra=${st.extra}, budget=${st.budget})`)
  }
  if (!mirrored) {
    await page.evaluate(() => { globalThis.engine.graphics.preset = 'high'; globalThis.engine.off.add('lights') })
    await page.waitForTimeout(300)
    const msOff = await page.evaluate(() => globalThis.engine.paced(undefined, true, false, true))
    await page.evaluate(() => globalThis.engine.off.delete('lights'))
    console.log(`  high (lights OFF): ${msOff.toFixed(2)} ms | delta=${(timings.high.ms - msOff).toFixed(2)} ms`)
  }
  check(timings.low.budget === 12 && timings.medium.budget === 28 && timings.high.budget === 48, 'Low/Medium/High light budgets scale 12 -> 28 -> 48')

  // ── 4. Wet road night shot on High (headlights, red brake lights, & street lamps reflecting on wet asphalt) ──
  console.log('\n4. Wet road reflections at night (High):')
  await page.evaluate(() => { globalThis.engine.graphics.preset = 'high'; globalThis.engine.rain = 0.85 })
  await page.waitForTimeout(500)
  await saveShot(page, '04-rear-wet-high.png')
  await page.evaluate(() => { globalThis.engine.rain = 0 })

  // ── 5. Elevated avenue overview along the road corridor at night (High) ──
  console.log('\n5. Avenue overview at night (High):')
  await page.evaluate((st) => {
    const e = globalThis.engine
    const fx = Math.cos(st.heading), fz = Math.sin(st.heading)
    const cx = (st.x + fx * 170) / 10, cz = (st.z + fz * 170) / 10
    const cy = e.ground(cx, cz) + 14.0
    Object.assign(e.pose, { x: cx, y: cy, z: cz, yaw: Math.atan2(st.x / 10 - cx, -(st.z / 10 - cz)), pitch: -0.45 })
    e.fov = 66
    e.graphics.preset = 'high'
  }, stuck)
  await settle(page)
  await page.waitForTimeout(600)
  await saveShot(page, '05-avenue-high.png')

  // ── 6. Robotaxi charging depot & spinning cyan-mint roof LiDAR domes at night (High) ──
  console.log('\n6. Robotaxi charging depot & spinning roof LiDAR illumination at night (High):')
  const depotCar = await page.evaluate(() => {
    const e = globalThis.engine
    const st = e.street.robotaxis.stations[0]
    if (!st) return null
    e.me.walk(false)
    // `st.visit` is the forecourt approach point looking straight into `(st.cx, st.cz)`.
    const cx = st.visit[0] / 10, cz = st.visit[1] / 10
    const cy = e.ground(cx, cz) + 4.5
    const tx = st.cx / 10, tz = st.cz / 10
    Object.assign(e.pose, { x: cx, y: cy, z: cz, yaw: Math.atan2(tx - cx, -(tz - cz)), pitch: -0.18 })
    e.fov = 66
    e.graphics.preset = 'high'
    return { cx, cz, tx, tz }
  })
  await settle(page)
  await page.waitForTimeout(1000)
  const depotStats = await page.evaluate(() => ({ ...globalThis.engine.localLights }))
  console.log('  depot localLights (high):', depotStats)
  check(depotStats.extra > 0, `depot canopies, active chargers & spinning LiDAR domes emitting (${depotStats.extra})`)
  await saveShot(page, '06-depot-lidar-high.png')

  // Close-up of a normal (non-stuck) charging PayMo inside the depot so its cyan-mint spinning roof LiDAR illuminates its white roof.
  const closeOk = await page.evaluate(() => {
    const e = globalThis.engine
    const st = e.street.robotaxis.stations[0]
    if (!st) return false
    const cars = e.street.cars(st.cx, st.cz, 350).filter((c) => c.service === st.serviceId)
    const target = cars[0]
    if (!target) return false
    const cx = target.x / 10 - 3.6, cz = target.z / 10 - 3.6
    const cy = e.ground(cx, cz) + 3.2
    Object.assign(e.pose, { x: cx, y: cy, z: cz, yaw: Math.atan2(target.x / 10 - cx, -(target.z / 10 - cz)), pitch: -0.35 })
    e.fov = 60
    return true
  })
  if (closeOk) {
    await page.waitForTimeout(600)
    await saveShot(page, '06b-lidar-closeup-high.png')
  }

  // ── 7. Parked cars at night keep all headlights/taillights off and emit zero generic LAMP spotlights ──
  console.log('\n7. Parked cars at night (Sansome St curb):')
  await page.evaluate(() => {
    const e = globalThis.engine
    e.me.walk(false)
    Object.assign(e.pose, { x: 52534.32, y: 6.06, z: 65820.94, yaw: 2.76, pitch: -0.128 })
    e.fov = 58
    e.hour = 22
    e.graphics.preset = 'high'
  })
  await settle(page)
  await page.waitForTimeout(800)
  const parkedLamps = await carLamps(page, 525343, 658209, 400)
  const parked = parkedLamps.cars.filter((c) => c.kind === 'parked')
  const parkedLit = lampsOf(parkedLamps.emitters, parked)
  const parkedStats = await page.evaluate(() => ({ ...globalThis.engine.localLights }))
  console.log('  parked cars:', parked.length, 'car lamps in the street:', parkedLamps.emitters.length, 'localLights:', parkedStats)
  const parkedBuf = await saveShot(page, '07-parked-cars-off.png')
  // The road and the far kerb with its parked cars. The near kerb is left out: its lit shop windows are themselves warm.
  const parkedSample = await sampleRegion(page, { x: 0.45, y: 0.45, w: 0.5, h: 0.42 }, parkedBuf)
  console.log(`  parked curb redExcess=${parkedSample.redExcess.toFixed(4)} lum=${parkedSample.lum.toFixed(4)}`)
  check(parked.length >= 4, `parked cars present on Sansome St (${parked.length})`)
  check(parkedLit.length === 0, `no parked car emits a headlight, taillight or any other lamp (${parkedLit.length}${parkedLit.length ? `: ${[...new Set(parkedLit.map((l) => l.role))].join(', ')}` : ''})`)
  check(parkedStats.extra <= 6, `parked cars do not flood localLights.extra with generic LAMP spotlights (${parkedStats.extra})`)
  check(parkedSample.redExcess < 0.04, `parked cars do not cast red taillight glow onto the road and kerb (redExcess=${parkedSample.redExcess.toFixed(4)})`)

  check(errors.length === 0, errors.length ? `console/page errors: ${errors.join('; ')}` : 'zero console or page errors')
} catch (e) {
  console.error('TEST ERROR:', e)
  failures.push(String(e))
} finally {
  await browser.close()
  site.stop()
  back()
}

console.log(`\ncar-lights: ${failures.length ? `FAIL (${failures.length})\n  - ${failures.join('\n  - ')}` : 'PASS'}`)
console.log(`screenshots: ${shots}`)
process.exit(failures.length ? 1 : 0)
