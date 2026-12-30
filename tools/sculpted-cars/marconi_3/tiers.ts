// Apply the same press tools to the five authored levels without re-exporting
// the cabin textures or welding the split normals at the moving panel edges.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type GltfDraft, parseGlb, writeGlb } from '../../../engine/sf/source-fair.ts'

const [input, output, ...levels] = process.argv.slice(2)
if (!input || !output || resolve(input) === resolve(output)) throw new Error('pass original tier folder and a new output folder')
mkdirSync(output, { recursive: true })
const stage = mkdtempSync(join(resolve(output), '.shape-'))
const names = levels.length ? levels : ['L0', 'L1', 'L2', 'L3', 'L4']
try {
  for (const name of names) {
    if (!/^L[0-4]$/.test(name)) throw new Error('bad tier ' + name)
    const { json, bin } = parseGlb(readFileSync(join(input, name + '.glb')))
    writeFileSync(join(stage, name + '.json'), JSON.stringify(json))
    writeFileSync(join(stage, name + '.bin'), bin)
  }
  execFileSync(process.env.VW_BLENDER || 'blender', [
    '-b', '-t', '2', '--factory-startup', '--python-exit-code', '1',
    '-P', join(import.meta.dirname, 'tiers.py'), '--', stage, ...names,
  ], { stdio: 'inherit' })
  for (const name of names) {
    // JSON.parse makes words of the Buffer by itself; its type asks for the words. tiers.py wrote them from the GLB's own JSON.
    const json: GltfDraft = JSON.parse(readFileSync(join(stage, name + '.json')) as unknown as string)
    const file = writeGlb(json, readFileSync(join(stage, name + '.bin')))
    writeFileSync(join(output, name + '.glb'), file)
  }
} finally {
  rmSync(stage, { recursive: true, force: true })
}
