// Car assembler `coregate` stage (#1213): gates the emitted 10 cm coarse core (`car-core.json`)
// against the assembled mesh (`car.glb` + `car.json`):
//   1. No 2.5 cm fine voxel skin (`looks` empty, no `detail` / `mechanical`)
//   2. One 6-connected component
//   3. Wheels sit in their arches
//   4. Coarse core agrees with the rendered mesh within stated tolerance
//
// Always writes `<out.json>` and exits 0 (assembler gate convention: gates report PASS/FAIL as data
// so `gate_uncut.py` and the Car Factory review aggregate all rows).
//
// Usage: node engine/sf/assemble/coregate.mjs <car-core.json> <car.glb> <car.json> <coregate.json>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gateAssembledCar } from '../core-gate.mjs'

export function runCoreGateStage(corePath, glbPath, manifestPath, outPath) {
  const record = JSON.parse(readFileSync(corePath, 'utf8'))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const glbBytes = readFileSync(glbPath)
  const res = gateAssembledCar({ record, glbBytes, manifest })
  const out = {
    PASS: res.pass,
    pass: Object.fromEntries(Object.entries(res.rows).map(([k, v]) => [k, Boolean(v.pass)])),
    why: res.why,
    limits: res.limits,
    rows: res.rows,
  }
  mkdirSync(dirname(resolve(outPath)), { recursive: true })
  writeFileSync(outPath, JSON.stringify(out, null, 1) + '\n')
  return out
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const [corePath, glbPath, manifestPath, outPath] = process.argv.slice(2)
  if (!corePath || !glbPath || !manifestPath || !outPath) {
    console.error('usage: node engine/sf/assemble/coregate.mjs <car-core.json> <car.glb> <car.json> <coregate.json>')
    process.exit(1)
  }
  const out = runCoreGateStage(corePath, glbPath, manifestPath, outPath)
  console.log(JSON.stringify({ ...out.pass, PASS: out.PASS }))
}
