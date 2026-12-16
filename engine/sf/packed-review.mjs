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

export function readReview(out, packDir = join(out, 'game')) {
  const game = join(out, 'game'), receipt = json(join(game, 'capture.json'))
  const verify = (file, name) => {
    const bytes = readFileSync(file)
    if (digest(bytes) !== receipt.hashes?.[name]) throw new Error('Car changed since game review: ' + name)
    return bytes
  }
  for (const name of ['car-core.json', 'car.glb', 'car.json']) verify(join(out, name), name)
  if (json(join(out, 'car.json')).wheel_id) {
    for (const name of ['wheel.json','wheel.bin']) verify(join(out, name), name)
  }
  const memory = {}, nearest = {}
  for (const t of tiers) {
    const name = packs[t]
    const data = verify(join(packDir, name), name)
    const { header, gpuBytes, intelGpuBytes } = inspectHuskPackFile(name, data, { release: true })
    if (header.variant !== t) throw new Error('Wrong game pack for ' + t)
    checkEntry(header)
    nearest[t] = decodeHuskPack(data).levels[0]
    memory[t] = { gpuBytes, intelGpuBytes, fileBytes: data.byteLength }
  }
  const rows = inspectFrames(name => readPng(verify(join(game, 'pics', name), name)))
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
