// View-driven headless Blender 4.2 rear hardware wrapper (#1970).
// Runs in the uncut assembler route after `badge` as an opt-in, default-off feature:
// - Without `--enable` (default): copies `car-badged.glb` byte-for-byte unchanged in ~10 ms without launching Blender.
// - With `--enable` (`--rear-hardware`): runs `rear_hardware.py` in headless Blender (`-b -t 4
//   --python-exit-code 1`) to append `hardware_rear` with layout-driven chrome exhaust tips + exact flame anchors
//   and a curved matte diffuser valance/fins (only when a wide dark matte valance is detected), leaving `outside`
//   and every existing node byte-for-byte untouched. Electric cars with no detected exhausts or dark valance pass
//   through byte-for-byte unchanged (`present: false, exhaust_tips: []`).
import { spawnSync } from 'node:child_process'
import { copyFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const enable = argv.includes('--enable')
const extra = argv.filter((a) => a.startsWith('--') && a !== '--enable')
const pos = argv.filter((a) => !a.startsWith('--'))

if (pos.length !== 6) {
  console.error('usage: node hardware.mjs <in car.glb> <wells/car.json> <views dir> <key dir> <out car.glb> <out rear-hardware.json> [--enable] [--no-diffuser]')
  process.exit(2)
}

const [srcGlb, wellsJson, viewsDir, keyDir, dstGlb, repJson] = pos

if (!enable) {
  if (resolve(srcGlb) !== resolve(dstGlb)) copyFileSync(srcGlb, dstGlb)
  const rep = {
    present: false,
    enabled: false,
    why: 'disabled (--rear-hardware not set)',
    exhaust_layout: 'none',
    exhaust_tips: [],
    diffuser: null,
    triangles: 0,
    hardware_boundary_edges: 0,
    hardware_nonmanifold_edges: 0,
    seconds: 0,
  }
  writeFileSync(repJson, JSON.stringify(rep, null, 2) + '\n')
  console.log(JSON.stringify({ present: false, enabled: false, why: rep.why }))
  process.exit(0)
}

const blender = process.env.VW_BLENDER || 'blender'
const script = join(HERE, 'rear_hardware.py')
const res = spawnSync(
  blender,
  ['-b', '-t', '4', '--python-exit-code', '1', '-P', script, '--', srcGlb, wellsJson, viewsDir, keyDir, dstGlb, repJson, ...extra],
  { stdio: 'inherit', env: process.env },
)
if (res.error) {
  console.error(`hardware: failed to launch ${blender}: ${res.error.message}`)
  process.exit(1)
}
process.exit(res.status ?? 1)
