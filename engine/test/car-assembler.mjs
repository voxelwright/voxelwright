// The car assembler's node list (#1001) holds without running it: every node's program and modules are in
// engine/sf/assemble, every input is a workflow input or made by an earlier node, and no two nodes write one file.
// It reads only nodes.json and the folder, so it runs without Python, Blender or a GPU. It also proves it can fail:
// the list with one program renamed, one input made later than it is read, and one output written twice must each fault.
//
//   node test/car-assembler.mjs [nodes.json]     (default engine/sf/assemble/nodes.json)

import assert from 'node:assert/strict'
import { LIST, listFaults, loadList } from '../sf/assemble/run.mjs'

const path = process.argv[2] ?? LIST
const list = loadList(path)
const faults = listFaults(list)
if (faults.length) {
  console.error(`car-assembler: ${path} does not hold:\n  ${faults.join('\n  ')}`)
  process.exit(1)
}
console.log(`  ok   ${list.nodes.length} nodes: every program present, every input made earlier or given, no output written twice`)

const copy = () => structuredClone(list)
const gone = copy(); gone.nodes.find((n) => n.name === 'photogate').program = 'no-such-program.py'
assert.ok(listFaults(gone).some((f) => f.includes('program no-such-program.py is missing')), 'a missing program must fault')
const early = copy(); early.nodes.unshift(early.nodes.splice(early.nodes.findIndex((n) => n.name === 'manifest'), 1)[0])
assert.ok(listFaults(early).some((f) => f.includes('is made by no earlier node')), 'an input read before it is made must fault')
const twice = copy(); twice.nodes.find((n) => n.name === 'photogate').outputs.push('{out}/gate.json')
assert.ok(listFaults(twice).some((f) => f.includes('is also written by gate')), 'an output written twice must fault')
const optional = copy(); delete optional.nodes.find((n) => n.name === 'sheetglass').when
optional.nodes.find((n) => n.name === 'glassgate').inputs.push('{work}/sheetglass.npz')
optional.nodes.find((n) => n.name === 'sheetglass').when = 'sheetWithGlass'
assert.ok(listFaults(optional).some((f) => f.includes('runs only when sheetWithGlass')), 'a plain input from an optional node must fault')
console.log('  ok   a missing program, an input read too early, an output written twice and an optional input each fault')
