// What a car pack must hold for the page to draw its part edges smooth (#2004): the outside says its mask and paint maps
// are distance to each outline, and they are, not hard masks under that flag. A hard mask steps across the half level in
// one texel; a distance map steps by the texel's share of the 32 mm it spans.
//
//   node test/lib/part-edges.mjs <pack.bin>...     exit 1 when a pack's part edges are not distance maps
import { readFileSync } from 'node:fs'
import { readPng } from '../../sf/detail.mjs'
import { decodeHuskPack } from '../../sf/husk-pack.mjs'
import { HUSK_RELEASE_MAX_FILE_BYTES } from '../../sf/husk-read.mjs'

/** The median step between neighbouring texels on the two sides of the half level: over this, the edge is a hard one. */
export const HARD_STEP = 128

/**
 * Which UV chart owns each texel of a `width` x `height` map (0: none). A chart is the triangles joined by shared vertices:
 * the unwrap splits its vertices along every seam. Neighbouring texels of two charts are unrelated places on the car.
 */
export function chartTexels({ vertex, index }, width, height) {
  const root = new Int32Array(vertex.length / 9).map((_, i) => i)
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i }
  for (let t = 0; t < index.length; t += 3) for (const k of [1, 2]) root[find(index[t + k])] = find(index[t])
  const ids = new Int32Array(width * height)
  for (let t = 0; t < index.length; t += 3) {
    const [ax, bx, cx] = [0, 1, 2].map((k) => vertex[index[t + k] * 9 + 6] * width - 0.5)
    const [ay, by, cy] = [0, 1, 2].map((k) => vertex[index[t + k] * 9 + 7] * height - 0.5)
    const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (!area) continue
    for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= Math.min(height - 1, Math.floor(Math.max(ay, by, cy))); y++) {
      for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= Math.min(width - 1, Math.floor(Math.max(ax, bx, cx))); x++) {
        const u = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / area, v = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / area
        if (u >= 0 && v >= 0 && u + v <= 1) ids[y * width + x] = find(index[t]) + 1
      }
    }
  }
  return ids
}

/** The median step across the half level of one channel between neighbours of one chart, or null when it never crosses it. */
export function edgeStep({ width, height, data }, channel, charts) {
  const count = new Uint32Array(256)
  let n = 0
  const take = (p, q) => {
    const a = data[p * 4 + channel], b = data[q * 4 + channel]
    if (charts[p] && charts[p] === charts[q] && (a < 128) !== (b < 128)) { count[Math.abs(a - b)]++; n++ }
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x
    if (x + 1 < width) take(p, p + 1)
    if (y + 1 < height) take(p, p + width)
  }
  if (!n) return null
  for (let step = 0, seen = 0; step < 256; step++) if ((seen += count[step]) * 2 >= n) return step
  return 255
}

/** What is wrong with a decoded pack's outside part edges: nothing for a pack whose maps are distance maps. */
export function partEdgeFaults(pack) {
  const p = pack.parts.find((q) => q.name === 'outside')
  if (!p) return ['no outside part']
  const out = []
  if (p.edges !== 'distance') out.push('outside: the pack does not say its part maps are distance maps (hard masks)')
  if (!p.maskBytes || !p.materialBytes) return [...out, `outside: no ${p.maskBytes ? 'material' : 'mask'} map`]
  for (const [name, step] of Object.entries(edgeSteps(p))) {
    if (step === null) out.push(`outside: the ${name} map marks nothing`)
    else if (step >= HARD_STEP) out.push(`outside: the ${name} edge steps ${step} of 255 in one texel (a distance map steps under ${HARD_STEP})`)
  }
  return out
}

/** A part's steps across its four edges: glass, the two lamps and paint. */
export function edgeSteps(p) {
  const mask = readPng(p.maskBytes), material = readPng(p.materialBytes)
  const of = (png) => chartTexels(p, png.width, png.height), m = of(mask), t = material.width === mask.width && material.height === mask.height ? m : of(material)
  return { glass: edgeStep(mask, 0, m), 'head lamp': edgeStep(mask, 1, m), 'tail lamp': edgeStep(mask, 2, m), paint: edgeStep(material, 0, t) }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let bad = 0
  for (const file of process.argv.slice(2)) {
    const bytes = readFileSync(file), pack = decodeHuskPack(bytes), faults = partEdgeFaults(pack)
    if (bytes.byteLength > HUSK_RELEASE_MAX_FILE_BYTES) faults.push(`${bytes.byteLength} bytes, over the release cap of ${HUSK_RELEASE_MAX_FILE_BYTES}`)
    const p = pack.parts.find((q) => q.name === 'outside')
    const steps = p?.maskBytes && p.materialBytes ? Object.values(edgeSteps(p)) : []
    console.log(`${file}: ${bytes.byteLength} bytes, edge steps glass/head/tail/paint ${steps.join('/') || 'none'}: ${faults.length ? `FAIL ${faults.join('; ')}` : 'PASS'}`)
    bad += faults.length ? 1 : 0
  }
  process.exitCode = bad ? 1 : 0
}
