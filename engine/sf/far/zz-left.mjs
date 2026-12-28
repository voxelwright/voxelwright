import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readFaces, extent, SIZE } from './codec.mjs'
import * as T from './houses-tile.mjs'
import { NUMBER } from './delta.mjs'
const [dir, out] = process.argv.slice(2), far = JSON.parse(readFileSync(join(dir, 'far.json')))
const tiles = far.tiles, rows = []
const tree = (rgb, style) => T.isSurveyedTreeFace ? T.isSurveyedTreeFace(rgb, style) : false
for (const [name, recs] of Object.entries(tiles)) {
  for (const [band, r] of recs.entries()) {
    if (!r) continue
    let f; try { f = readFaces(readFileSync(join(dir, r.path))) } catch { continue }
    for (const s of f.head.sections) {
      if (s.layer !== 'far' && s.layer !== 'near') continue
      for (let k = s.start; k < s.start + s.count; k++) {
        const w = f.words.subarray(k * 5, k * 5 + 5)
        if (w[4] & NUMBER) continue
        const rgb = w[3] & 0xffffff, style = w[3] >>> 24
        if (rgb === 0x544230 || tree(rgb, style)) continue
        const e = extent(w[0], w[1], w[2])
        if ((s.pos[1] + e.y1) < 150) continue
        const p = (x, z) => [s.pos[0] + (s.c0[0] * x + s.c2[0] * z) * s.cell, s.pos[2] + (s.c0[2] * x + s.c2[2] * z) * s.cell]
        const a = p(e.x0, e.z0), b = p(e.x1, e.z1)
        rows.push([band, e.axis, Math.round(a[0]), Math.round(a[1]), Math.round(b[0]), Math.round(b[1]), s.pos[1] + e.y0, s.pos[1] + e.y1, rgb, style])
      }
    }
  }
}
writeFileSync(out, JSON.stringify(rows)); console.log(rows.length)
