// Decimate parts with meshoptimizer's simplifier (#1002). Called by reduce_fast.py; the arrays are raw little-endian files.
//   node reduce_dec.mjs <dir> <part>:<target tris>[:tiles] [<part>:<target> ...]
// In tiles mode the inputs are unwelded. reduce_tiles.mjs welds them first.
// reads  <dir>/<part>_w_pos.f32 (xyz), <part>_w_idx.u32 (triangles), <part>_w_nrm.f32 (smooth normals per welded vertex)
// writes <dir>/<part>_dec_pos.f32 (all vertices, moved to the quadric optimum) and <part>_dec_idx.u32 (the kept triangles)
// Settings measured in the spike (.agents/skills/mesh-reduction): simplifyWithUpdate (vertices placed at the
// optimum, not left on source positions), a 0.01 normal weight, target error 1.0 (no cap: the triangle target decides).
import { MeshoptSimplifier as S } from 'meshoptimizer'
import fs from 'node:fs'

const [dir, ...jobs] = process.argv.slice(2)
if (!dir || !jobs.length) throw new Error('usage: node reduce_dec.mjs <dir> <part>:<target> ...')
await S.ready
const f32 = (p) => { const b = fs.readFileSync(p); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) }
const u32 = (p) => { const b = fs.readFileSync(p); return new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4) }
const NORMAL_WEIGHT = 0.01
const report = {}
for (const job of jobs) {
  const [part, target, mode] = job.split(':'); const t0 = performance.now()
  const pos = f32(`${dir}/${part}_w_pos.f32`), idx = u32(`${dir}/${part}_w_idx.u32`), nrm = f32(`${dir}/${part}_w_nrm.f32`)
  let result
  if (mode === 'tiles') {
    const { simplifyTiles } = await import('./reduce_tiles.mjs')
    result = await simplifyTiles(pos, idx, nrm, Number(target), NORMAL_WEIGHT)
  } else {
    result = S.simplifyWithUpdate(idx, pos, 3, nrm, 3, [NORMAL_WEIGHT, NORMAL_WEIGHT, NORMAL_WEIGHT], null, Number(target) * 3, 1.0, [])
  }
  const [n, err] = result
  const out = idx.subarray(0, n)
  fs.writeFileSync(`${dir}/${part}_dec_idx.u32`, Buffer.from(out.buffer, out.byteOffset, out.byteLength))
  fs.writeFileSync(`${dir}/${part}_dec_pos.f32`, Buffer.from(pos.buffer, pos.byteOffset, pos.byteLength))
  report[part] = { tris: n / 3, err_rel: err, s: +((performance.now() - t0) / 1e3).toFixed(2) }
}
console.log(JSON.stringify(report))
