// Checks of the two game packs and the *rendered* stills. Use the same files for
// re-checking at publication. Never trust a gate row stored by the pack builder.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPng } from './detail.mjs'
import { chartJumps, lostSwatches } from './husk-charts.mjs'
import { decodeHuskPack, inspectHuskPackFile } from './husk-read.mjs'
import { checkEntry } from './factory-car.mjs'
import { HUSK_PHONE_MAX_BYTES } from '../page/husk-car.ts'

export const tiers = ['desktop', 'phone']
export const packs = { desktop: 'car.bin', phone: 'car.phone.bin' }
export const views = ['front34', 'front', 'right', 'rear34', 'rear', 'left']
export const poses = [...views, 'repeat', 'headlights', 'brakes', 'open-left', 'open-right']
export const pictures = tiers.flatMap(t => poses.map(p => t + '-' + p + '.png'))
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const round = n => +n.toFixed(3)
const json = file => JSON.parse(readFileSync(file, 'utf8'))

// The workbench uses a black backdrop with bright light bars and a mirrored
// floor. Keep the bars above the car and the reflection below it out of the
// error statistics. Measure both sides of the centreline for the lamp pairs.
export function compare(a, b, mode = 'pair') {
  const { width: w, height: h, data: A } = a, B = b.data
  if (w !== b.width || h !== b.height) throw new Error('mismatched camera resolution')
  let pixels = 0, delta = 0, changed = 0, severe = 0, highlights = 0, lost = 0
  let lit = 0, clipped = 0
  const brightened = [0, 0], holes = new Uint8Array(w * h)
  const still = mode === 'still'
  const x0 = Math.ceil(.07 * w), x1 = w - x0, y0 = Math.ceil(.16 * h), y1 = Math.floor(.8 * h)
  for (let y = y0; y < y1; ++y) for (let x = x0; x < x1; ++x) {
    const p = y*w+x, i = p*4
    const r = B[i]-A[i], g = B[i+1]-A[i+1], b = B[i+2]-A[i+2]
    const e = Math.max(Math.abs(r), Math.abs(g), Math.abs(b))
    ++pixels
    delta += e
    if (e > 42) ++changed
    if (e > 96) ++severe
    if (r + g + b > 180) ++brightened[+(x >= w/2)]
    if (mode === 'motion' || mode === 'headlights' || mode === 'brakes') {
      // A functioning light still fails if its entire housing turns white
      // or the brake switch lights a continuous patch of cool body paint.
      if (r > 75) {
        ++lit
        if (Math.min(B[i], B[i+1], B[i+2]) > 245) ++clipped
        if (mode === 'brakes' && Math.max(A[i+1], A[i+2]) > A[i]+20) holes[p] = 1
      }
      continue
    }
    const ma = Math.max(A[i], A[i+1], A[i+2]), mb = Math.max(B[i], B[i+1], B[i+2])
    if (still) {
      // One dark triangle which appears for one frame is visible even when
      // two entire frames differ by much less than one code value on average.
      if (Math.abs(ma - mb) > 55 && Math.min(ma, mb) < 75) holes[p] = 1
    } else {
      // A phone edge may move a pixel. Count only the *interior* of an
      // unmatched patch, and allow a 2 px shift when tracking bright strips.
      const highlight = A[i+1] > 165 && A[i] > 110 && A[i+2] > 110
      if (highlight) ++highlights
      const dark = Math.max(ma, mb) > 100 && Math.min(ma, mb) < 50 && Math.abs(ma - mb) > 80
      if (!dark && !highlight) continue
      if (!dark && B[i+1] >= A[i+1] - 70) continue
      const lighter = ma > mb ? A : B
      let max = 0, min = Math.max(ma, mb)
      for (let yy = y-2; yy <= y+2; yy++) for (let j = (yy*w+x-2)*4; j <= (yy*w+x+2)*4; j += 4) {
        max = Math.max(max, B[j+1])
        if (dark) min = Math.min(min, Math.max(lighter[j], lighter[j+1], lighter[j+2]))
      }
      if (highlight && max < A[i+1] - 70) ++lost
      if (dark && min > 100) holes[p] = 1
    }
  }
  let largest = 0, at = null
  for (let p = 0; p < holes.length; ++p) {
    if (!holes[p]) continue
    const q = [p]
    holes[p] = 0
    for (let i = 0; i < q.length; i++) for (const n of [q[i]-1, q[i]+1, q[i]-w, q[i]+w]) if (holes[n]) {
      holes[n] = 0
      q.push(n)
    }
    if (q.length > largest) { largest = q.length; at = [p%w, Math.floor(p/w)] }
  }
  return { mean: round(delta/pixels), changed, severe, pixels, brightened, largest, at, highlights, lost, lit, clipped }
}

export function inspectFrames(get) {
  const rows = {}
  function check(row, failures, message, measures) {
    rows[row] = { pass: failures.length === 0, why: failures.length ? failures.join(', ') : message, measures }
  }
  const pairs = {}, differences = [], reflections = [], dimensions = new Set()
  const images = {}
  for (const t of tiers) {
    const shots = images[t] = {}
    for (const pose of poses) {
      const img = shots[pose] = get(t + '-' + pose + '.png')
      if (img.width < 960 || img.height < 540 || img.width * 9 !== img.height * 16) throw new Error('Review needs a full 16:9 canvas')
      dimensions.add(img.width + 'x' + img.height)
    }
    const motion = {}, missing = []
    for (const [a, b] of [['left','open-left'], ['right','open-right'], ['front','headlights'], ['rear','brakes']]) {
      const door = b.startsWith('open')
      const m = motion[b] = compare(shots[a], shots[b], door ? 'motion' : b)
      // A door exposes a visible part of the cabin. Lamps light up on both
      // sides. TAA noise and a single bright pixel cannot satisfy either.
      if (door ? m.changed < m.pixels * .01 : Math.min(...m.brightened) < m.pixels * .0005) missing.push(b)
      if (b === 'headlights' && m.clipped > .9*m.lit) missing.push('headlights lose their lens detail')
      if (b === 'brakes' && m.largest >= 16) missing.push('brake light spills onto paint')
    }
    check(t + '_actions', missing, 'both front doors move and both lamp pairs light', motion)
    const repeat = compare(shots.front34, shots.repeat, 'still')
    check(t + '_flicker', repeat.largest >= 16 || repeat.mean > 3 ? ['unstable painted body'] : [], 'stable repeated frame', repeat)
  }
  if (dimensions.size !== 1) throw new Error('resolution changed during review')
  for (const pose of poses) {
    if (pose === 'repeat') continue
    const m = pairs[pose] = compare(images.desktop[pose], images.phone[pose])
    if (m.mean > 10 || m.severe > m.pixels * .02 || m.largest >= 16) differences.push(pose)
    if (views.includes(pose) && (m.highlights < 64 || m.lost > m.highlights * .1)) reflections.push(pose)
  }
  check('desktop_phone', differences, 'matching paint, openings and details in both game packs', pairs)
  check('packed_reflections', reflections, 'studio highlights retained on phone in six views')
  return rows
}

// Isolate red brake lenses (1) vs bright neutral clear reverse inserts (2) inside the
// registered tail-lamp key (mask.b > 127) from the packed outside mesh and unlit colour
// texture projected into studio.mjs's rear camera.
export function projectRearTailClasses(pack, coreSize, width, height) {
  const part = pack.parts?.find(p => p.name === 'outside')
  if (!part?.colourBytes || !part?.maskBytes || !part.vertexCount || !part.index?.length || !Array.isArray(coreSize)) return null
  const colour = readPng(part.colourBytes)
  const mask = readPng(part.maskBytes)
  const stride = part.vertex.length / part.vertexCount
  if (stride < 8) return null
  const span = Math.max(pack.header.lengthMm / 100, 2.7 * coreSize[1])
  const centre = [0, coreSize[1] * 0.45, 0]
  const eye = [centre[0] - 1.14 * span, centre[1] + 0.08 * span, centre[2]]
  const norm = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const fx = norm([centre[0] - eye[0], centre[1] - eye[1], centre[2] - eye[2]])
  const rx = norm(cross(fx, [0, 1, 0]))
  const ux = cross(rx, fx)
  const aspect = width / height, f = 1 / Math.tan((31 * Math.PI) / 360)
  const pos = part.vertex, idx = part.index, scale = 0.25
  const zbuf = new Float32Array(width * height).fill(Infinity)
  const cls = new Uint8Array(width * height) // 0 outside tail key, 1 red brake, 2 clear reverse, 3 other tail
  const proj = vi => {
    const o = vi * stride
    const dx = pos[o] * scale - eye[0], dy = pos[o + 1] * scale - eye[1], dz = pos[o + 2] * scale - eye[2]
    const cz = dx * fx[0] + dy * fx[1] + dz * fx[2]
    if (cz <= 0.1) return null
    const cx = dx * rx[0] + dy * rx[1] + dz * rx[2]
    const cy = dx * ux[0] + dy * ux[1] + dz * ux[2]
    return [((cx * f / aspect) / cz * 0.5 + 0.5) * width, (0.5 - (cy * f) / cz * 0.5) * height, 1 / cz, pos[o + 6] / cz, pos[o + 7] / cz]
  }
  const sample = (img, u, v) => {
    const uu = ((u % 1) + 1) % 1, vv = ((v % 1) + 1) % 1
    const x = Math.min(img.width - 1, Math.floor(uu * img.width))
    const y = Math.min(img.height - 1, Math.floor(vv * img.height))
    const o = (y * img.width + x) * 4
    return [img.data[o], img.data[o + 1], img.data[o + 2]]
  }
  for (let t = 0; t < idx.length; t += 3) {
    const p0 = proj(idx[t]), p1 = proj(idx[t + 1]), p2 = proj(idx[t + 2])
    if (!p0 || !p1 || !p2) continue
    const x0 = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])))
    const x1 = Math.min(width - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])))
    const y0 = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])))
    const y1 = Math.min(height - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])))
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0])
    if (Math.abs(area) < 1e-4) continue
    const invA = 1 / area
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5
        const w0 = ((p1[0] - px) * (p2[1] - py) - (p1[1] - py) * (p2[0] - px)) * invA
        const w1 = ((p2[0] - px) * (p0[1] - py) - (p2[1] - py) * (p0[0] - px)) * invA
        const w2 = 1 - w0 - w1
        if (w0 < 0 || w1 < 0 || w2 < 0) continue
        const invZ = w0 * p0[2] + w1 * p1[2] + w2 * p2[2]
        if (!(invZ > 0)) continue
        const z = 1 / invZ
        const pid = y * width + x
        if (z >= zbuf[pid]) continue
        zbuf[pid] = z
        const uu = (w0 * p0[3] + w1 * p1[3] + w2 * p2[3]) * z
        const vv = (w0 * p0[4] + w1 * p1[4] + w2 * p2[4]) * z
        const m = sample(mask, uu, vv)
        if (m[2] > 127) {
          const c = sample(colour, uu, vv)
          const ch = c[0] - Math.max(c[1], c[2])
          if (c[0] > 70 && ch > 35) cls[pid] = 1
          else if (Math.min(c[1], c[2]) > 95 && c[0] > 95 && ch < 35 && Math.max(c[1], c[2]) - c[0] < 25 && Math.abs(c[1] - c[2]) < 25) cls[pid] = 2
          else cls[pid] = 3
        } else cls[pid] = 0
      }
    }
  }
  return cls
}

// Compare off/on brake red gain on clear reverse inserts (2) separately from red brake
// areas (1), isolated per connected tail-lamp housing so a red housing can never enable
// checks on a separate all-clear housing. Only flags housings that have BOTH a real red
// brake zone (>= 150 px) and a distinct clear insert (>= 100 px).
export function judgeTailClearInsert(cls, width, height, rear, brakes) {
  const seen = new Uint8Array(width * height)
  const housings = []
  let spill = false
  for (let sy = 2; sy < height - 2; sy++) for (let sx = 2; sx < width - 2; sx++) {
    const start = sy * width + sx
    if (!cls[start] || seen[start]) continue
    seen[start] = 1
    const q = [start]
    const redDr = [], clrDr = []
    let sumX = 0
    for (let i = 0; i < q.length; i++) {
      const p = q[i], x = p % width, y = (p - x) / width
      sumX += x
      const c = cls[p]
      const dr = brakes.data[p * 4] - rear.data[p * 4]
      if (c === 1) redDr.push(dr)
      else if (c === 2 && x >= 2 && x < width - 2 && y >= 2 && y < height - 2) {
        let nearRed = false
        for (let dy = -2; dy <= 2 && !nearRed; dy++) for (let dx = -2; dx <= 2; dx++) {
          if (cls[(y + dy) * width + (x + dx)] === 1) { nearRed = true; break }
        }
        if (!nearRed) clrDr.push(dr)
      }
      if (x > 0 && cls[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; q.push(p - 1) }
      if (x + 1 < width && cls[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; q.push(p + 1) }
      if (y > 0 && cls[p - width] && !seen[p - width]) { seen[p - width] = 1; q.push(p - width) }
      if (y + 1 < height && cls[p + width] && !seen[p + width]) { seen[p + width] = 1; q.push(p + width) }
    }
    if (q.length < 40) continue
    redDr.sort((a, b) => a - b)
    clrDr.sort((a, b) => a - b)
    const med = a => a.length ? a[a.length >> 1] : null
    const clrLit = clrDr.length ? round(clrDr.filter(v => v > 55).length / clrDr.length) : 0
    const clrMed = med(clrDr)
    const housingSpill = redDr.length >= 150 && clrDr.length >= 100 && clrMed > 55 && clrLit > 0.45
    if (housingSpill) spill = true
    housings.push({ side: sumX / q.length < width * 0.5 ? 'left' : 'right', pixels: q.length, redPx: redDr.length, redGainMed: med(redDr), clearPx: clrDr.length, clearGainMed: clrMed, clearLitShare: clrLit, spill: housingSpill })
  }
  return { spill, housings }
}

export function checkTailClearInsert(pack, coreSize, rear, brakes) {
  const cls = projectRearTailClasses(pack, coreSize, rear.width, rear.height)
  return cls ? judgeTailClearInsert(cls, rear.width, rear.height, rear, brakes) : null
}

export function applyTailClearInsert(row, rev) {
  if (!rev) return
  row.measures.brakes.reverseInsert = rev
  if (rev.spill) {
    row.pass = false
    const msg = 'brake light spills into clear reverse insert'
    row.why = row.why.startsWith('both front doors') ? msg : `${row.why}, ${msg}`
  }
}

export function readReview(out, packDir = join(out, 'game')) {
  const game = join(out, 'game'), receipt = json(join(game, 'capture.json'))
  const verify = (file, name) => {
    const bytes = readFileSync(file)
    if (digest(bytes) !== receipt.hashes?.[name]) throw new Error('Car changed since game review: ' + name)
    return bytes
  }
  for (const name of ['car-core.json', 'car.glb', 'car.json']) verify(join(out, name), name)
  const core = json(join(out, 'car-core.json'))
  if (json(join(out, 'car.json')).wheel_id) {
    for (const name of ['wheel.json','wheel.bin']) verify(join(out, name), name)
  }
  const memory = {}, nearest = {}, decoded = {}
  for (const t of tiers) {
    const name = packs[t]
    const data = verify(join(packDir, name), name)
    const { header, gpuBytes, intelGpuBytes } = inspectHuskPackFile(name, data, { release: true })
    if (header.variant !== t) throw new Error('Wrong game pack for ' + t)
    checkEntry(header)
    decoded[t] = decodeHuskPack(data)
    nearest[t] = decoded[t].levels[0]
    memory[t] = { gpuBytes, intelGpuBytes, fileBytes: data.byteLength }
  }
  const picCache = new Map()
  const getPic = name => {
    let img = picCache.get(name)
    if (!img) { img = readPng(verify(join(game, 'pics', name), name)); picCache.set(name, img) }
    return img
  }
  const rows = inspectFrames(getPic)
  for (const t of tiers) {
    applyTailClearInsert(rows[t + '_actions'], checkTailClearInsert(decoded[t], core.size, getPic(t + '-rear.png'), getPic(t + '-brakes.png')))
  }
  const jumps = chartJumps(nearest.desktop, nearest.phone)
  const lost = lostSwatches(nearest.desktop, nearest.phone)
  rows.phone_charts = { pass: jumps.cm2 < 50 && !lost.length,
    why: [`${jumps.faces} faces span UV charts (${round(jumps.cm2)} cm²)`, ...lost].join(', '), measures: { ...jumps, lost } }
  // A forced phone run on desktop Intel uses a different layout. Check
  // that path separately without charging every phone for those corners.
  const intel = memory.phone.intelGpuBytes
  rows.phone_on_intel = { pass: intel <= HUSK_PHONE_MAX_BYTES,
    why: `phone pack on Intel uses ${intel} of ${HUSK_PHONE_MAX_BYTES} GPU bytes`, measures: memory.phone }
  return { rows, memory, PASS: Object.values(rows).every(row => row.pass) }
}
