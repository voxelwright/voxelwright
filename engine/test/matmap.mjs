// The uncut car's material map (#961, #976): engine/sf/assemble/matmap.py gives each texel a class (paint, accent, matte, chrome,
// glass, lamp) and writes R paint mask, G roughness, B metallic, A clear coat; matgate.py judges it from geometry matmap.py never reads.
// Both self-tests run on synthetic texels, no car files: a black car's baked highlight stays paint and its white livery is an accent,
// a white car's black roof is gloss and its sill and well roof are matte; the gate fails the flat material the game draws today
// (roughness 0.35, metallic 0, coat 1 everywhere), a half metal, a coated liner and speckled paint, and passes a separated map.
// Skips without the assembler's Python (they need numpy, scipy and open3d).
//
//   node test/matmap.mjs

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const python = process.env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python')
if (!existsSync(python)) {
  console.log(`  skip the material map self-tests: no assembler Python at ${python} (set VW_ASSEMBLE_PYTHON)`)
  process.exit(0)
}
for (const program of ['matmap.py', 'matgate.py']) {
  const r = spawnSync(python, ['-I', '-B', new URL(`../sf/assemble/${program}`, import.meta.url).pathname, '--selftest'], { encoding: 'utf8' })
  process.stdout.write(r.stdout.trimEnd().replace(/^/gm, '  ') + '\n')
  if (r.status !== 0) {
    console.error(`matmap: ${program} --selftest failed (exit ${r.status})\n${r.stderr}`)
    process.exit(1)
  }
}
