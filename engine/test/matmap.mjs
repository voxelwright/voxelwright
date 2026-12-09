// The uncut car's material map (#961, #976): engine/sf/assemble/matmap.py gives each texel a class (paint, accent, matte, chrome,
// glass, lamp) and writes R paint mask, G roughness, B metallic, A clear coat; matgate.py judges it from geometry matmap.py never reads.
// Both self-tests run on synthetic texels, no car files: a black car's baked highlight stays paint and its white livery is an accent,
// a white car's black roof is gloss and its sill and well roof are matte; the gate fails the flat material the game draws today
// (roughness 0.35, metallic 0, coat 1 everywhere), a half metal, a coated liner and speckled paint, and passes a separated map.
// Fails without the assembler's Python (they need numpy, scipy and open3d), so a missing venv never reads as a pass; CI skips it in all.mjs.
//
//   node test/matmap.mjs

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const envPython = process.env.VW_ASSEMBLE_PYTHON
const python = envPython || join(homedir(), '.village/engine/assemble/venv/bin/python')
if (!existsSync(python)) {
  console.error(
    `matmap: missing assembler Python at ${python}${envPython ? ' (from VW_ASSEMBLE_PYTHON)' : ''}; the self-tests did not run.\n` +
    '  Create the venv (see .agents/skills/car-assembler/SKILL.md) or set VW_ASSEMBLE_PYTHON=<path>.',
  )
  process.exit(1)
}
for (const program of ['matmap.py', 'matgate.py']) {
  const r = spawnSync(python, ['-I', '-B', new URL(`../sf/assemble/${program}`, import.meta.url).pathname, '--selftest'], { encoding: 'utf8' })
  if (r.stdout?.trim()) process.stdout.write(r.stdout.trimEnd().replace(/^/gm, '  ') + '\n')
  if (r.error || r.status !== 0) {
    console.error(`matmap: ${program} --selftest failed (${r.error ? r.error.message : `exit ${r.status}`})\n${r.stderr ?? ''}`)
    process.exit(1)
  }
}
