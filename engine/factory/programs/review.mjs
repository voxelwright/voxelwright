// Read back what the workbench actually drew. Keep failures reviewable in
// Factory, but do not admit either pack to the garage with a missing check.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, packs, readReview } from '../../sf/packed-review.mjs'

export function checkReview(out, dir, exporting = false) {
  const gate = readFileSync(join(out, 'gate.json'))
  const { rows, PASS } = JSON.parse(gate)
  const game = join(out, 'game')
  if (exporting) {
    for (const name of Object.values(packs)) copyFileSync(join(game, name), join(dir, name))
  }
  const report = readReview(out, dir)
  const required = ['glass_iou', 'lamps', 'wheel_fit', 'paint_reflection', 'glass_reflection', 'crease',
    'entry', 'cabin', 'badge', 'coarse_core', 'tail_lamp_shape']
  const complete = PASS === true && required.every(k => rows?.[k]?.pass === true) && Object.values(rows).every(v => v?.pass === true)
  report.rows.assembly = { pass: complete, why: complete ? 'all assembly checks passed' : 'missing or failed assembly check' }
  for (const k of ['paint', 'glass']) {
    const error = rows?.[k + '_reflection']?.edge_mm_p95
    const pass = ['side', 'front34'].every(view => Number.isFinite(error?.[view]) && error[view] >= 0 && error[view] <= 15)
    report.rows[k + '_finish'] = { pass, why: pass ? 'reflection error within 15 mm in both views' : 'missing reflection or error above 15 mm' }
  }
  report.PASS = Object.values(report.rows).every(row => row.pass)
  report.gateHash = digest(gate)
  report.captureHash = digest(readFileSync(join(game, 'capture.json')))
  const receipt = join(dir, 'review.json')
  if (exporting) writeFileSync(receipt, JSON.stringify(report, null, 2) + '\n')
  else {
    const saved = JSON.parse(readFileSync(receipt))
    if (saved.gateHash !== report.gateHash || saved.captureHash !== report.captureHash) throw new Error('Assembly or captures changed after review')
  }
  return report
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [capture, gate, dir] = process.argv.slice(2)
  if (!capture || !gate || !dir || capture !== join(dirname(gate), 'game', 'capture.json')) throw new Error('usage: review.mjs <game/capture.json> <gate.json> <pack dir>')
  const report = checkReview(dirname(gate), dir, true)
  for (const [key, row] of Object.entries(report.rows)) console.log(row.pass ? 'ok' : 'FAIL', key, row.why)
}
