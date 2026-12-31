import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'
import { renderCharacter } from '../../../engine/sf/character-render.ts'
import { mulMat4Into } from '../../characters/character-ik.ts'
import { diagnose } from './doctor.mjs'

// Skin the uploaded vertices with the saved final palette. Keep translation
// relative to a common camera so a shift in placement survives the comparison.
export function posed(run, f, center) {
  const { mesh, palettes } = run
  const stride = mesh.jointNodes.length * 16
  const palette = new Float32Array(palettes.buffer, palettes.byteOffset + f.frame * stride * 4, stride)
  const placement = new Float32Array(f.model)
  for (let i = 0; i < 3; i++) placement[12+i] = f.model[12+i] - center[i]
  const joints = new Float32Array(stride)
  for (let j = 0; j < stride; j += 16) mulMat4Into(placement, 0, palette, j, joints, j)
  const src = mesh.staticVertices, dst = src.slice()
  for (let v = 0; v < mesh.vertexCount; v++) {
    const o = v * CHR_STATIC_FLOATS
    dst.fill(0, o, o + 9)
    let sum = 0
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const weight = mesh.skinWeights[k]
      if (!weight) continue
      sum += weight
      const j = mesh.skinJoints[k] * 16
      for (let i = 0; i < 9; i += 3) for (let c = 0; c < 3; c++) {
        const a = j + c
        dst[o+i+c] += weight * (joints[a]*src[o+i] + joints[a+4]*src[o+i+1] +
          joints[a+8]*src[o+i+2] + (i === 0 ? joints[a+12] : 0))
      }
    }
    assert.ok(sum, 'Unweighted vertex ' + v)
    for (let i = 0; i < 9; i++) dst[o+i] /= sum
  }
  return { ...mesh, staticVertices: dst, rootNorm: identity }
}
const identity = Float32Array.of(1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)
const w = 288, h = 318, gap = 4, top = 46, left = 104, count = 5

export function comparable(a, b) {
  for (const key of ['scenario', 'seed'])
    assert.ok(a[key] === b[key], `Use the same scenario and seed. The ${key} is ${a[key]} in the baseline and ${b[key]} in the candidate`)
}

export function compare(a, b, { time, yaw, focus } = {}, png) {
  const A = a.trace, B = b.trace
  comparable(A, B)
  const fps = Math.min(A.fps, B.fps)
  const length = Math.min(A.frames.length * fps / A.fps, B.frames.length * fps / B.fps)
  assert.ok(Number.isInteger(length) && length >= count, 'Insufficient common samples')
  const da = diagnose(A), db = diagnose(B)
  const fault = db.findings[0] ?? da.findings[0]
  time ??= fault?.time ?? length / fps / 2
  const knee = fault?.symptom === 'backwards knee'
  yaw ??= knee ? (fault.joint === 'leftKnee' ? -80 : 80) : 65
  focus ??= knee || fault?.stage === 'contact' ? 'feet' : 'body'
  assert.ok(Number.isFinite(time) && time >= 0 && time < length / fps, 'Time outside replay')
  assert.ok(Number.isFinite(yaw) && ['feet', 'body', 'arms'].includes(focus), 'Invalid camera')
  // A normal strip spans a quarter second. A flicker can hide in it:
  // show the gait on either side of the whole excursion instead.
  const flicker = [...db.findings, ...da.findings].find(f => f.symptom === 'gait flicker' && f.time === time)
  const step = flicker ? Math.max(1, Math.ceil(flicker.value * fps / (db.findings.includes(flicker) ? B.fps : A.fps))) : Math.round(0.067 * fps)
  const center = Math.min(length - 1, Math.round(time * fps))
  const samples = new Set([center])
  for (let d = 1; samples.size < count; d++) {
    for (const i of [center - d*step, center + d*step]) {
      if (i >= 0 && i < length && samples.size < count) samples.add(i)
    }
  }
  const times = [...samples].sort((l, r) => l - r).map(i => i / fps)
  // A fault can last just one tick of the faster clock. Keep all five
  // matched pairs and show that extra frame, without inventing a pose.
  const fast = Math.max(A.fps, B.fps)
  const target = Math.min(Math.round(time * fast), length * fast / fps - 1) / fast
  if (!times.includes(target)) { times.push(target); times.sort((l, r) => l - r) }
  const W = left + times.length * (w + gap), H = top + 2 * (h + gap)
  const pixels = Buffer.alloc(W * H * 3)
  for (let i = 0; i < pixels.length; i += 3) { pixels[i] = 22; pixels[i+1] = 31; pixels[i+2] = 43 }
  const draw = ['-gravity', 'NorthWest', '-font', 'Liberation-Sans-Bold', '-pointsize', '16']
  const label = (x, y, text) => draw.push('-fill', '#f2f6fc', '-annotate', '+' + x + '+' + y, text)
  label(12, 14, 'MOTION')
  const camera = { ox: w / 2, oy: focus === 'arms' ? 540 : h - 52, scale: { arms: 36, body: 13.5, feet: 22 }[focus] }
  const rad = yaw * Math.PI / 180
  const columns = []
  for (const [row, run] of [a, b].entries()) {
    const textures = new Map()
    const y = top + row * (h + gap)
    label(12, y + 12, row ? 'B' : 'A')
    label(12, y + 38, row ? 'Candidate' : 'Baseline')
    label(12, y + 66, run.trace.fps + ' Hz')
    for (const [col, t] of times.entries()) {
      const x = left + col * (w + gap)
      const frameAt = trace => {
        const frame = trace.frames[Math.round(t * trace.fps)]
        return frame?.time === t ? frame : null
      }
      const baseline = frameAt(A), candidate = frameAt(B)
      const anchor = baseline ?? candidate
      const f = row ? candidate : baseline
      if (!row) {
        columns.push({ time: t, center: anchor.at, baseline: baseline?.frame ?? null, candidate: candidate?.frame ?? null })
        label(x + 9, 14, t.toFixed(3) + ' s' + (t === target ? '    TARGET' : ''))
      }
      if (!f) { label(x+24, y+h/2, 'No sample at ' + run.trace.fps + ' Hz'); continue }
      const { rgb } = renderCharacter(posed(run, f, anchor.at), { w, h, yawDeg: yaw, camera, textures,
        useNormalMap: false, bg: [210, 220, 228] })
      for (let j = 0; j < h; j++) pixels.set(rgb.subarray(j*w*3, (j+1)*w*3), ((y+j)*W+x)*3)
      const slip = (row ? db : da).findings.find(issue => issue.symptom.endsWith('slip') && issue.frame === f.frame)
      const blink = (row ? db : da).findings.find(issue => issue.symptom === 'gait flicker' && issue.frame === f.frame)
      if (slip || blink) {
        draw.push('-fill', '#a73c21', '-draw', `rectangle ${x},${y} ${x+w-1},${y+24}`)
        label(x+8, y+3, blink ? 'gait flicker  ' + blink.durationMs.toFixed(1) + ' ms' : slip.symptom + '  ' + slip.value.toFixed(1) + ' cm')
      }
      const floor = y + camera.oy
      if (focus !== 'arms') {
        draw.push('-fill', '#536779', '-draw', `rectangle ${x},${floor} ${x+w-1},${floor+1}`)
        for (const shoe of f.shoes) {
          const px = Math.round(x + camera.ox - camera.scale * ((shoe.lowX-anchor.at[0])*Math.cos(rad) + (shoe.lowZ-anchor.at[2])*Math.sin(rad)))
          const py = Math.round(floor - camera.scale * shoe.heightCm / 10)
          if (px < x+5 || px >= x+w-5 || py < y+5 || py >= y+h-5) continue
          draw.push('-fill', shoe.heightCm < -1.5 ? '#e73719' : '#007a83', '-draw', `circle ${px},${py} ${px+4},${py}`)
        }
      }
      draw.push('-fill', '#29394b', '-draw', `rectangle ${x},${y+h-24} ${x+w-1},${y+h-1}`)
      label(x+8, y+h-21, run.trace.clips[f.clip].slot + '    L ' + f.shoes[0].heightCm.toFixed(1) + '    R ' + f.shoes[1].heightCm.toFixed(1) + ' cm')
    }
  }
  execFileSync('magick', ['-size', W+'x'+H, '-depth', '8', 'rgb:-', ...draw, png], { input: pixels })
  return { png, yaw, focus, camera, columns, requestedTime: time, baseline: da, candidate: db,
    delta: { sinkCm: db.peakSinkCm - da.peakSinkCm, slipCm: db.peakSlipCm - da.peakSlipCm } }
}
