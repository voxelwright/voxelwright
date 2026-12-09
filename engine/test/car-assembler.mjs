// The car assembler's node list (#1001) holds without running it: every node's program and modules are in
// engine/sf/assemble, every input is a workflow input or made by an earlier node, and no two nodes write one file.
// It reads only nodes.json and the folder, so it runs without Python, Blender or a GPU. It also proves it can fail:
// the list with one program renamed, one input made later than it is read, and one output written twice must each fault.
// The reference views have one owner (#1002): only the `views` node reads {views}; every other node reads the views it
// writes, backdrop made white. When the assembler's venv is present, engine/sf/assemble/selftest.py also runs the views
// node and the wheel finder on a synthetic grey-backdrop side view with badge-free black wheels (the old finder found none).
//
//   node test/car-assembler.mjs [nodes.json]     (default engine/sf/assemble/nodes.json)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LIST, listFaults, loadList, resolveNode } from '../sf/assemble/run.mjs'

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
const choice = copy(); choice.nodes.find((n) => n.name === 'reduce').choices.blender.program = 'no-such-reduce.py'
assert.ok(listFaults(choice).some((f) => f.includes('(reduce=blender): program no-such-reduce.py is missing')), 'a missing program in one choice must fault')
const dec = copy(); dec.nodes.find((n) => n.name === 'reduce').uses.push('no-such-module.mjs')
assert.ok(listFaults(dec).some((f) => f.includes('module no-such-module.mjs is missing')), 'a missing helper of the default choice must fault')
const pick = copy(); pick.nodes.find((n) => n.name === 'reduce').default = 'nope'
assert.ok(listFaults(pick).some((f) => f.includes('`default` that is one of them')), 'a default that is no choice must fault')
const reduceNode = list.nodes.find((n) => n.name === 'reduce')
assert.equal(resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'fast' }, { python: 'py', blender: 'bl' }).cmd[0], 'py', 'the fast route runs in Python')
assert.equal(resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'blender' }, { python: 'py', blender: 'bl' }).cmd[0], 'bl', '--reduce blender runs Blender')
assert.throws(() => resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'nope' }, { python: 'py', blender: 'bl' }), /none of fast, blender/)
console.log('  ok   a missing program, an input read too early, an output written twice and an optional input each fault; reduce picks fast or blender')

const lampNode = list.nodes.find((n) => n.name === 'lampmask'), paintNode = list.nodes.find((n) => n.name === 'paintcheck')
const lampVals = { work: '/w', out: '/o', body: '/b', keyViews: '/k', keyMeshViews: '/m' }
assert.equal(resolveNode(lampNode, { ...lampVals, keyViews: undefined }, { python: 'py', blender: 'bl' }), null, 'lampmask is off without --key-views')
assert.ok(resolveNode(paintNode, lampVals, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-masked.glb'), 'with key views the car is the masked one')
assert.ok(!resolveNode(paintNode, { ...lampVals, keyViews: undefined }, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-masked.glb'), 'without key views the car is the painted one')
console.log('  ok   lampmask runs only with --key-views, and then paintcheck takes the masked car')

const readsViews = (l) => l.nodes.filter((n) => n.name !== 'views' && JSON.stringify([n.args, n.inputs, n.optional ?? []]).includes('{views}')).map((n) => n.name)
const viewsFaults = (l) => [...(l.nodes[0]?.name === 'views' ? [] : ['the views node is not first']), ...readsViews(l).map((n) => `${n} reads {views}, not {work}/views`)]
const vf = viewsFaults(list)
if (vf.length) {
  console.error(`car-assembler: ${vf.join('; ')}`)
  process.exit(1)
}
const direct = copy(); direct.nodes.find((n) => n.name === 'wheelgate').args[1] = '{views}'
assert.ok(viewsFaults(direct).some((f) => f.includes('wheelgate reads {views}')), 'a node reading the source views must fault')
console.log('  ok   only the views node reads the source views; a node reading them directly faults')

const python = process.env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python')
if (!existsSync(python)) console.log(`  skip the wheel finder self-test: no assembler Python at ${python} (set VW_ASSEMBLE_PYTHON)`)
else {
  const r = spawnSync(python, ['-I', '-B', new URL('../sf/assemble/selftest.py', import.meta.url).pathname], { encoding: 'utf8' })
  process.stdout.write(r.stdout.trimEnd().replace(/^/gm, '  ') + '\n')
  if (r.status !== 0) {
    console.error(`car-assembler: the wheel finder self-test failed (exit ${r.status})\n${r.stderr}`)
    process.exit(1)
  }
}
