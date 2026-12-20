// The car assembler's node list (#1001) holds without running it: every node's program and modules are in
// engine/sf/assemble, every input is a workflow input or made by an earlier node, and no two nodes write one file.
// It reads only nodes.json and the folder, so it runs without Python, Blender or a GPU. It also proves it can fail:
// the list with one program renamed, one input made later than it is read, and one output written twice must each fault.
// The reference views have one owner (#1002): only the `views` node reads {views}; every other node reads the views it
// writes, backdrop made white. When the assembler's venv is present, engine/sf/assemble/selftest.py also runs the views
// node and the wheel finder on a synthetic grey-backdrop side view with badge-free black wheels (the old finder found none).
//
//   node test/car-assembler.mjs [nodes.json] [--no-python]   (default engine/sf/assemble/nodes.json)
//
// Without --no-python, a missing assembler Python venv fails instead of silently skipping selftest.py.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { schedule } from '../sf/assemble/schedule.mjs'
import { LIST, ROUTES, jointStage, runStage, staleBecause, budgetFaults, listFaults, loadList, resolveNode, routeNodes } from '../sf/assemble/run.mjs'

let noPython = false
let path = LIST
let seenPath = false
for (const a of process.argv.slice(2)) {
  if (a === '--no-python') noPython = true
  else if (a === '--help' || a === '-h') {
    console.log('Usage: node test/car-assembler.mjs [nodes.json] [--no-python]')
    process.exit(0)
  } else if (a.startsWith('-')) {
    console.error(`car-assembler: unknown option ${a}\nUsage: node test/car-assembler.mjs [nodes.json] [--no-python]`)
    process.exit(2)
  } else if (!seenPath) {
    path = a
    seenPath = true
  } else {
    console.error(`car-assembler: unexpected argument ${a}\nUsage: node test/car-assembler.mjs [nodes.json] [--no-python]`)
    process.exit(2)
  }
}
const list = loadList(path)
const faults = listFaults(list)
if (faults.length) {
  console.error(`car-assembler: ${path} does not hold:\n  ${faults.join('\n  ')}`)
  process.exit(1)
}
console.log(`  ok   ${list.nodes.length} nodes (${ROUTES.map((r) => `${routeNodes(list, r).length} on ${r}`).join(', ')}): every program present, every input made earlier or given, no output written twice, on each route`)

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
const reduceNode = list.nodes.find((n) => n.name === 'reduce' && n.choices)
assert.equal(resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'fast', route: 'twomesh' }, { python: 'py', blender: 'bl' }).cmd[0], 'py', 'the fast route runs in Python')
assert.equal(resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'blender', route: 'twomesh' }, { python: 'py', blender: 'bl' }).cmd[0], 'bl', '--reduce blender runs Blender')
assert.throws(() => resolveNode(reduceNode, { work: '/w', body: '/b', reduce: 'nope', route: 'twomesh' }, { python: 'py', blender: 'bl' }), /none of fast, blender/)
console.log('  ok   a missing program, an input read too early, an output written twice and an optional input each fault; reduce picks fast or blender')

const lampNode = list.nodes.find((n) => n.name === 'lampmask'), paintNode = list.nodes.find((n) => n.name === 'paintcheck' && n.routes?.includes('twomesh'))
const lampVals = { work: '/w', out: '/o', body: '/b', keyViews: '/k', keyMeshViews: '/m', route: 'twomesh' }
assert.equal(resolveNode(lampNode, { ...lampVals, keyViews: undefined }, { python: 'py', blender: 'bl' }), null, 'lampmask is off without --key-views')
assert.ok(!resolveNode(lampNode, lampVals, { python: 'py', blender: 'bl' }).cmd.includes('--sam-snap'), 'lampmask keeps --sam-snap off by default')
assert.ok(resolveNode(lampNode, { ...lampVals, samSnap: true }, { python: 'py', blender: 'bl' }).cmd.includes('--sam-snap'), 'lampmask passes --sam-snap when enabled (#2097)')
assert.ok(resolveNode(paintNode, lampVals, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-masked.glb'), 'with key views the car is the masked one')
assert.ok(!resolveNode(paintNode, { ...lampVals, keyViews: undefined }, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-masked.glb'), 'without key views the car is the baked one')
// #1214: on the uncut route the car is the masked car with its cabin (interior.py), and the gate reads the cabin row.
const uncutPaint = list.nodes.find((n) => n.name === 'paintcheck' && n.routes?.includes('uncut')), interiorNode = list.nodes.find((n) => n.name === 'interior')
const uncutVals = { ...lampVals, route: 'uncut', lengthMm: 4470, gates: '/g' }
assert.ok(resolveNode(uncutPaint, uncutVals, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-parts.glb'), 'uncut: paintcheck takes the masked car after cabin, badge, rear hardware (#1373, #1970) and part maps (#2004)')
const hardwareNode = list.nodes.find((n) => n.name === 'hardware')
assert.ok(resolveNode(hardwareNode, uncutVals, { python: 'py', blender: 'bl' }).cmd.includes('/w/car-badged.glb') && !resolveNode(hardwareNode, uncutVals, { python: 'py', blender: 'bl' }).cmd.includes('--enable'), 'hardware node passes through without --rear-hardware')
assert.ok(resolveNode(hardwareNode, { ...uncutVals, rearHardware: true }, { python: 'py', blender: 'bl' }).cmd.includes('--enable'), 'hardware node enables Blender rear hardware when --rear-hardware is set')
assert.equal(resolveNode(hardwareNode, { ...uncutVals, route: 'twomesh' }, { python: 'py', blender: 'bl' }), null, 'hardware node is uncut only')
{
  const hwDir = mkdtempSync(join(tmpdir(), 'car-hw-off-'))
  try {
    const src = join(hwDir, 'in.glb'), dst = join(hwDir, 'out.glb'), rep = join(hwDir, 'rep.json')
    const sampleBytes = Buffer.from('glTF\x02\x00\x00\x00rear-hardware-passthrough-check')
    writeFileSync(src, sampleBytes)
    const r = spawnSync(process.execPath, [new URL('../sf/assemble/hardware.mjs', import.meta.url).pathname, src, join(hwDir, 'w.json'), hwDir, hwDir, dst, rep], { encoding: 'utf8' })
    assert.equal(r.status, 0, `hardware.mjs default-off exited ${r.status}: ${r.stderr}`)
    assert.ok(readFileSync(dst).equals(sampleBytes), 'hardware.mjs default-off copies GLB byte-for-byte without launching Blender')
    const parsed = JSON.parse(readFileSync(rep, 'utf8'))
    assert.equal(parsed.enabled, false)
    assert.equal(parsed.present, false)
    assert.deepEqual(parsed.exhaust_tips, [])
    assert.equal(parsed.triangles, 0)
  } finally { rmSync(hwDir, { recursive: true, force: true }) }
}
const partsNode = list.nodes.find((n) => n.name === 'partmaps')
assert.ok(resolveNode(partsNode, uncutVals, { python: 'py', blender: 'bl' }).inputs.includes('/w/car-hardware.glb'), 'part maps are written on the post-hardware car')
assert.equal(resolveNode(partsNode, { ...uncutVals, keyViews: undefined }, { python: 'py', blender: 'bl' }), null, 'no key views, no outlines: partmaps is off')
const taillampNode = list.nodes.find((n) => n.name === 'taillamp')
assert.ok(taillampNode, 'nodes.json defines the taillamp node (#2096)')
assert.equal(taillampNode.when, 'recessedOptics', 'taillamp node is gated behind recessedOptics (--recessed-optics)')
assert.equal(resolveNode(taillampNode, uncutVals, { python: 'py', blender: 'bl' }), null, 'taillamp is off by default without --recessed-optics')
const taillampResolved = resolveNode(taillampNode, { ...uncutVals, recessedOptics: true }, { python: 'py', blender: 'bl' })
assert.ok(taillampResolved, 'taillamp resolves when --recessed-optics is set')
assert.equal(taillampResolved.cmd[0], 'bl', 'taillamp runs in headless Blender')
assert.ok(taillampResolved.cmd.some((a) => a.endsWith('taillamp.py')) && taillampResolved.cmd.includes('/o/car.glb') && taillampResolved.cmd.includes('/o/car.json') && taillampResolved.cmd.includes('/w/car-taillamp.glb'), 'taillamp invokes taillamp.py with car.glb, car.json, and car-taillamp.glb')
assert.equal(resolveNode(taillampNode, { ...uncutVals, route: 'twomesh', recessedOptics: true }, { python: 'py', blender: 'bl' }), null, 'taillamp is uncut only')
const headlampNode = list.nodes.find((n) => n.name === 'headlamp')
assert.ok(headlampNode, 'nodes.json defines the headlamp node alongside taillamp (#2097)')
assert.equal(headlampNode.when, 'recessedOptics', 'headlamp node is gated behind recessedOptics (--recessed-optics)')
assert.equal(resolveNode(headlampNode, uncutVals, { python: 'py', blender: 'bl' }), null, 'headlamp is off by default without --recessed-optics')
const headlampResolved = resolveNode(headlampNode, { ...uncutVals, recessedOptics: true }, { python: 'py', blender: 'bl' })
assert.ok(headlampResolved && headlampResolved.cmd[0] === 'bl', 'headlamp resolves in headless Blender when --recessed-optics is set')
assert.ok(headlampResolved.cmd.some((a) => a.endsWith('headlamp.py')) && headlampResolved.cmd.includes('/w/car-taillamp.glb') && headlampResolved.cmd.includes('/o/car.json') && headlampResolved.cmd.includes('/w/car-optics.glb'), 'headlamp chains cleanly after taillamp.py to preserve rear optics coexistence')
assert.equal(resolveNode(headlampNode, { ...uncutVals, route: 'twomesh', recessedOptics: true }, { python: 'py', blender: 'bl' }), null, 'headlamp is uncut only')
const gameNode = list.nodes.find((n) => n.name === 'game')
const gameOptics = resolveNode(gameNode, { ...uncutVals, game: true, recessedOptics: true }, { python: 'py', blender: 'bl' })
assert.ok(gameOptics && gameOptics.inputs.includes('/w/car-optics.glb') && gameOptics.cmd.includes('--glb') && gameOptics.cmd.includes('/w/car-optics.glb'), 'game node packs car-optics.glb when --recessed-optics is set (#2110 review)')
assert.ok(resolveNode(partsNode, { ...uncutVals, samSnap: true }, { python: 'py', blender: 'bl' }).cmd.includes('--sam-snap'), 'partmaps passes --sam-snap when samSnap is enabled (#2110 review)')
const delightNode = list.nodes.find((n) => n.name === 'delight')
assert.ok(delightNode, 'nodes.json defines the pre-skin delight node (#2097)')
assert.ok(resolveNode(delightNode, uncutVals, { python: 'py', blender: 'bl' }).cmd.includes('--opt-in') && !resolveNode(delightNode, uncutVals, { python: 'py', blender: 'bl' }).cmd.includes('--enable'), 'delight node passes through by default without --delight')
assert.ok(resolveNode(delightNode, { ...uncutVals, delight: true }, { python: 'py', blender: 'bl' }).cmd.includes('--enable'), 'delight node enables pre-skin de-lighting when --delight is set')
assert.ok(resolveNode(interiorNode, uncutVals, { python: 'py', blender: 'bl' }).inputs.includes('/w/car-delit.glb'), 'interior/skin.py reads the post-delight car GLB')
assert.equal(resolveNode(delightNode, { ...uncutVals, route: 'twomesh' }, { python: 'py', blender: 'bl' }), null, 'delight node is uncut only')
{
  const listRun = spawnSync(process.execPath, [new URL('../sf/assemble/run.mjs', import.meta.url).pathname, '--list', '--recessed-optics', '--delight', '--sam-snap'], { encoding: 'utf8' })
  assert.equal(listRun.status, 0, `run.mjs must accept --recessed-optics, --delight, and --sam-snap: ${listRun.stderr}`)
  assert.ok(listRun.stdout.includes('delight') && listRun.stdout.includes('taillamp') && listRun.stdout.includes('headlamp'), 'run.mjs --list reports delight, taillamp, and headlamp')
}
assert.ok(list.nodes.find((n) => n.name === 'gate' && n.routes?.includes('uncut')).optional.some((g) => g.inputs?.includes('{gates}/paintgate.json')), 'the uncut gate reads the paint coverage row (#2004)')
// #1373: the badge node takes the car with its cabin and always runs on the uncut route; without --badge it passes the car through, and the
// badge gate expects a badge only when a brand was given. The uncut gate reads its row.
const badgeNode = list.nodes.find((n) => n.name === 'badge'), badgeGate = list.nodes.find((n) => n.name === 'badgegate')
const tools = { python: 'py', blender: 'bl' }
assert.ok(resolveNode(badgeNode, uncutVals, tools).cmd.includes('/w/car-cabin.glb') && !resolveNode(badgeNode, uncutVals, tools).cmd.includes('--badge'), 'no brand: the badge node runs without --badge (a pass-through)')
assert.ok(resolveNode(badgeNode, { ...uncutVals, badge: '/b/icon.webp' }, tools).cmd.join(' ').includes('--badge /b/icon.webp'), 'a brand: the badge node gets its emblem')
for (const node of [badgeNode, badgeGate]) {
  const rearBadge = '/b/stag.webp'
  const both = resolveNode(node, { ...uncutVals, badge: '/b/icon.webp', rearBadge }, tools)
  assert.ok(both.cmd.join(' ').includes('--rear-badge ' + rearBadge))
  assert.ok(both.inputs.includes(rearBadge), 'a change to the stag must invalidate both build and inspection')
}
assert.ok(!resolveNode(interiorNode, uncutVals, tools).cmd.includes('--badge'), 'unbranded car keeps a plain horn pad')
assert.ok(resolveNode(interiorNode, { ...uncutVals, badge: '/b/icon.webp' }, tools).cmd.join(' ').includes('--badge /b/icon.webp'), 'the steering wheel uses the same emblem as the body')
assert.ok(!resolveNode(badgeGate, uncutVals, tools).cmd.includes('--expect') && resolveNode(badgeGate, { ...uncutVals, badge: '/b/icon.webp' }, tools).cmd.join(' ').includes('--expect --badge /b/icon.webp'), 'the badge gate expects a badge only with a brand, and reads its outline from the emblem')
assert.equal(resolveNode(badgeNode, { ...uncutVals, route: 'twomesh' }, tools), null, 'the badge node is uncut only')
assert.ok(list.nodes.find((n) => n.name === 'gate' && n.routes?.includes('uncut')).optional.some((g) => g.inputs?.includes('{gates}/badgegate.json')), 'the uncut gate reads the badge row')
assert.equal(resolveNode(interiorNode, { ...uncutVals, keyViews: undefined }, { python: 'py', blender: 'bl' }), null, 'interior is off without --key-views (no mask, no glass to fit)')
assert.ok(list.nodes.find((n) => n.name === 'gate' && n.routes?.includes('uncut')).inputs.includes('{gates}/interiorgate.json'), 'the uncut gate reads the cabin row')
console.log('  ok   lampmask runs only with --key-views, and then paintcheck takes the masked car (with its cabin and its badge on uncut); the badge node and gate run with and without a brand')

// The uncut route (#1002): one sealed mesh, no second mesh. No node of it may read the glass mesh, the labels, the classes, the panes or the split,
// and the two-mesh nodes (the cabin, panes and pane gates) must be off.
const uncut = routeNodes(list, 'uncut'), twomesh = routeNodes(list, 'twomesh')
const gatherUncut = JSON.stringify(uncut.map((n) => [n.args, n.inputs, n.outputs, n.optional ?? []]))
for (const banned of ['{glass}', 'labels.npy', 'panes', 'split.json', 'classes']) assert.ok(!gatherUncut.includes(banned), `no uncut node may touch ${banned}`)
for (const name of ['views', 'classify', 'split', 'openings', 'glass', 'sheetglass', 'glassgate', 'photogate', 'gateclasses']) assert.ok(!uncut.some((n) => n.name === name), `${name} is a two-mesh node`)
for (const name of ['wheels', 'wheelgate', 'gate']) assert.notEqual(uncut.find((n) => n.name === name)?.program, twomesh.find((n) => n.name === name)?.program, `${name} has its own program on the uncut route`)
for (const [name, flag] of [['reduce', '--outside-only'], ['pack', '--outside-only'], ['manifest', 'uncut']]) assert.ok(uncut.find((n) => n.name === name).args.includes(flag), `uncut ${name} runs with ${flag}`)
for (const name of ['maskgate', 'lampgate', 'wheelgate', 'gate']) assert.ok(uncut.some((n) => n.name === name), `the uncut gate has its ${name} row`)
const leak = copy(); leak.nodes.find((n) => n.name === 'reduce' && n.routes?.[0] === 'uncut').args.push('{glass}')
assert.ok(listFaults(leak).some((f) => f.includes('the uncut route has no {glass}')), 'an uncut node reading the glass mesh must fault')
const stray = copy(); stray.nodes.find((n) => n.name === 'reduce' && n.routes?.[0] === 'uncut').inputs.push('{work}/labels.npy')
assert.ok(listFaults(stray).some((f) => f.includes('the uncut route has no labels.npy')), 'an uncut node reading the labels must fault')
const ghost = copy(); ghost.nodes.find((n) => n.name === 'gate' && n.routes?.[0] === 'uncut').routes = ['nowhere']
assert.ok(listFaults(ghost).some((f) => f.includes('route nowhere is none of')), 'a route nobody runs must fault')
assert.equal(resolveNode(list.nodes.find((n) => n.name === 'gate' && n.routes[0] === 'uncut'), { work: '/w', out: '/o', gates: '/g', route: 'twomesh' }, { python: 'py', blender: 'bl' }), null, 'an uncut node is off on the two-mesh route')
console.log(`  ok   the uncut route runs ${uncut.length} nodes and reads no glass mesh, labels, classes, panes or split; its own reduce, wheels, pack, manifest and gates replace the two-mesh ones`)

// Stage budgets (#976): the paint-normal step has one, of at most 20 s, on both routes, and the runner fails a run whose node went over.
// The step it replaced (smoothshade + seamfair) took 134.1 s on the Rove (seamfair alone, knz-omarchy, December 9, 2026): that time must fault.
for (const route of ROUTES) {
  const n = routeNodes(list, route).find((x) => x.name === 'normals')
  assert.ok(n && n.budgetS > 0 && n.budgetS <= 20, `the ${route} route's normals node has a budget of at most 20 s (budgetS ${n?.budgetS})`)
  assert.ok(budgetFaults(list, route, { normals: { ms: 134100 } }).some((f) => f.includes('normals took 134.1 s, over its budget')), `seamfair's 134 s must fault on ${route}`)
  assert.deepEqual(budgetFaults(list, route, { normals: { ms: 134100 } }, new Set(['gate'])), [], `a partial run excluding normals ignores its stale time on ${route}`)
  assert.deepEqual(budgetFaults(list, route, { normals: { ms: 13300 } }), [], `the bake's 13.3 s passes on ${route}`)
}
const badBudget = copy(); badBudget.nodes.find((n) => n.name === 'normals').budgetS = '20'
assert.ok(listFaults(badBudget).some((f) => f.includes('budgetS 20 is not a positive number')), 'a budget that is no number must fault')
console.log('  ok   the normals node has a budget of at most 20 s on each route; the replaced step\'s 134.1 s faults it, 7.7 s passes')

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

// No clocks: two producers have to meet before either may finish. The fan-in includes redirected stdout.
{
  const a = { name: 'a', inputs: [], outputs: ['a'] }
  const b = { name: 'b', inputs: ['disk'], outputs: [], stdout: 'b' }
  const c = { name: 'c', inputs: ['a', 'b'], outputs: ['c'] }
  const d = { name: 'd', inputs: [], outputs: ['d'] }
  const seen = [], finished = new Set()
  const latch = Promise.withResolvers()
  let active = 0, peak = 0
  await schedule([a, b, c, d], 2, async (r) => {
    seen.push(r.name)
    peak = Math.max(peak, ++active)
    if (r === a) await latch.promise
    if (r === b) latch.resolve()
    if (r === c) assert.ok(finished.has('a') && finished.has('b'))
    finished.add(r.name)
    active--
  })
  assert.equal(peak, 2)
  assert.deepEqual(seen.slice(0, 2), ['a', 'b'])
  assert.equal(finished.size, 4)
  await assert.rejects(schedule([a], 0, () => {}), /positive integer/)
  await assert.rejects(schedule([{ ...a, inputs: ['a'] }], 1, () => {}), /cycle/)
  let drained = false, consumed = false
  await assert.rejects(schedule([a, b, c], 2, async (r, signal) => {
    if (r === a) throw new Error('stage failure')
    if (r === c) { consumed = true; return }
    await new Promise((done) => signal.addEventListener('abort', done, { once: true }))
    drained = true
  }), /stage failure/)
  assert.ok(drained && !consumed)
  await schedule([c], 1, (r) => assert.equal(r, c)) // --only uses existing producer files
  const ordered = []
  await schedule([b, a], 2, r => ordered.push(r.name), undefined, new Map([[b, a]]))
  assert.deepEqual(ordered, ['a', 'b'])
  assert.deepEqual(b.inputs, ['disk'])
  const dir = mkdtempSync(join(tmpdir(), 'car-assembly-'))
  try {
    mkdirSync(join(dir, 'logs'))
    const out = join(dir, 'file')
    const stage = (code) => runStage({ ...a, outputs: [out], cmd: [process.execPath, '-e', code] }, dir, process.env, new AbortController().signal)
    writeFileSync(out, 'previous run')
    await assert.rejects(stage(''), /missing or empty/)
    assert.ok(!existsSync(out))
    await assert.rejects(stage("require('node:fs').writeFileSync('file', 'partial'); process.exit(4)"), /exit 4/)
    assert.ok(!existsSync(out))
    await stage("require('node:fs').writeFileSync('file', 'complete')")
    assert.ok(existsSync(out))
    if (process.platform !== 'win32') {
      const next = join(dir, 'second')
      const pair = (conclude, abort = new AbortController()) => {
        const code = `const fs = require('node:fs')
          fs.writeFileSync('file', 'ready')
          fs.writeSync(3,'R')
          process.stdin.once('data', data => {
            if (data.toString() !== 'R') process.exit(7)
            fs.writeFileSync('second', 'done')
            ${conclude}
          })`
        return jointStage({ ...a, cmd: [process.execPath, '-e', code], outputs: [out] },
          { outputs: [next] }, [], dir, process.env, abort.signal, true)
      }
      const ok = pair('')
      await ok.ready
      assert.ok(existsSync(out) && !existsSync(next))
      ok.resume()
      await ok.done
      assert.ok(existsSync(next))
      const failed = pair('process.exit(5)')
      await failed.ready
      failed.resume()
      await assert.rejects(failed.done, /exit 5/)
      assert.ok(!existsSync(out) && !existsSync(next))
      const ctrl = new AbortController(), cancelled = pair('', ctrl)
      await cancelled.ready
      ctrl.abort()
      await assert.rejects(cancelled.done, /SIGTERM|aborted/)
      assert.ok(!existsSync(out) && !existsSync(next))
    }
    const file = join(dir, 'wheel.json'), bin = join(dir, 'wheel.bin')
    const wheel = { name: 'wheelpack', inputs: [], outputs: [file], deps: [] }
    writeFileSync(file, JSON.stringify({ ok: true, sha256: createHash('sha256').update('one').digest('hex') }))
    assert.equal(staleBecause(wheel), 'missing wheel.bin')
    writeFileSync(bin, 'one')
    assert.equal(staleBecause(wheel), null)
    writeFileSync(bin, 'two')
    assert.equal(staleBecause(wheel), 'changed wheel.bin')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  console.log('  ok   bounded parallel execution joins producers, drains failures and rejects stale, partial and missing results')
}

await (await import('./lib/packed-review.mjs')).checkPackedReview()

// #2004: playedges.mjs must reject dark sky-tinted shadows and pale sky reflections around lamps/glass without
// false-positiving, while still catching saturated source-paint bleed around lamps and into dark glass panes.
{
  const { measure, faultsOf, LAMP_PX, PANE_SHARE } = await import('../sf/assemble/playedges.mjs')
  const hue = [0, 0.34, 1]
  const W = 96, H = 96
  const makeCase = (fillFn) => {
    const data = new Uint8Array(W * H * 4), map = new Uint8Array(W * H)
    // Lamp (id 1): 20x20 = 400 px (>= 200) at [10..29, 10..29]
    for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) map[y * W + x] = 1
    // Rear pane (id 5): 56x56 = 3136 px (interior 52x52 = 2704 > 2000) at [36..91, 36..91]
    for (let y = 36; y < 92; y++) for (let x = 36; x < 92; x++) map[y * W + x] = 5
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const [r, g, b] = fillFn(x, y, map[y * W + x])
      const i = (y * W + x) * 4
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255
    }
    return { frame: { width: W, height: H, data }, map }
  }
  const inRing = (x, y) => x >= 10 && x < 30 && y >= 30 && y < 34 // 20x4 = 80 px strictly inside 8 px ring outside lamp
  // 1. Dark cool sky shadow in crevice around lamp & on glass: hi=78, ch=58, blue hue -> must NOT false-positive
  {
    const { frame, map } = makeCase((x, y, m) => (inRing(x, y) || m === 5) ? [20, 34, 78] : [28, 28, 30])
    const got = measure(frame, map, hue)
    assert.equal(got['head left'], 0, `dark cool shadow near lamp must not count as source paint bleed (got ${got['head left']})`)
    assert.equal(got['rear pane'], 0, `dark cool shadow on rear glass must not count as bleed (got ${got['rear pane']})`)
    assert.equal(faultsOf(got).length, 0)
  }
  // 2. Pale sky-tinted neutral specular reflection on bezel/chrome: hi=207, ch=61, sat=0.29 -> must NOT false-positive
  {
    const { frame, map } = makeCase((x, y) => inRing(x, y) ? [146, 159, 207] : [28, 28, 30])
    const got = measure(frame, map, hue)
    assert.equal(got['head left'], 0, `pale sky reflection near lamp must not count as source paint bleed (got ${got['head left']})`)
    assert.equal(faultsOf(got).length, 0)
  }
  // 3. Genuine saturated source-paint bleed beside lamp ([42, 74, 156]) and dark-luma paint bleed into rear glass ([38, 65, 140], luma 65 <= 110)
  {
    const { frame, map } = makeCase((x, y, m) => {
      if (inRing(x, y)) return [42, 74, 156]
      if (m === 5 && y < 56) return [38, 65, 140]
      return [28, 28, 30]
    })
    const got = measure(frame, map, hue)
    assert.ok(got['head left'] > LAMP_PX, `real lamp border paint bleed must exceed ${LAMP_PX} (got ${got['head left']})`)
    assert.ok(got['rear pane'] > PANE_SHARE, `saturated source-paint bleed on rear glass must exceed ${PANE_SHARE} (got ${got['rear pane']})`)
    const faultNames = faultsOf(got).map(([n]) => n)
    assert.ok(faultNames.includes('head left') && faultNames.includes('rear pane'), `expected both lamp and pane faults, got ${JSON.stringify(got)}`)
  }
  // 4. Empty or missing expected regions must fail rather than silently passing (#2007 review).
  {
    assert.ok(faultsOf({}).length > 0, 'empty region measurements must fault')
    const missingChase = faultsOf({ 'tail left': 0 }, 'day-chase-after').map(([n]) => n)
    assert.ok(missingChase.includes('tail right') && missingChase.includes('rear pane'), `day-chase must require tail right + rear pane, got ${JSON.stringify(missingChase)}`)
    const missingFront = faultsOf({ 'head left': 0 }, 'day-front-after').map(([n]) => n)
    assert.ok(missingFront.includes('head right'), `day-front must require head right, got ${JSON.stringify(missingFront)}`)
  }
  console.log('  ok   playedges rejects dark shadows and pale sky reflections while catching lamp and glass source-paint bleed (#2004)')
}

if (noPython) {
  console.log('  skip selftest.py (--no-python): Python wheel, closed-body, lamp, and uncut self-tests did not run')
} else {
  const envPython = process.env.VW_ASSEMBLE_PYTHON
  const python = envPython || join(homedir(), '.village/engine/assemble/venv/bin/python')
  if (!existsSync(python)) {
    console.error(
      `car-assembler: missing assembler Python at ${python}` +
      `${envPython ? ' (from VW_ASSEMBLE_PYTHON)' : ''}; cannot run selftest.py.\n` +
      '  Create the venv (see .agents/skills/car-assembler/SKILL.md):\n' +
      '    uv venv --python 3.13 ~/.village/engine/assemble/venv\n' +
      '    uv pip install --python ~/.village/engine/assemble/venv/bin/python -r engine/sf/assemble/requirements.txt\n' +
      '  Or set VW_ASSEMBLE_PYTHON=<path>, or pass --no-python to check nodes.json only.',
    )
    process.exit(1)
  }
  for (const [file, ...args] of [['selftest.py'], ['detailtest.py'], ['interior.py', '--selftest'], ['taillamp.py', '--selftest']]) {
    const r = spawnSync(python, ['-I', '-B', new URL(`../sf/assemble/${file}`, import.meta.url).pathname, ...args], { encoding: 'utf8' })
    if (r.stdout.trim()) process.stdout.write(r.stdout.trimEnd().replace(/^/gm, '  ') + '\n')
    if (r.error || r.status !== 0) {
      console.error(`car-assembler: ${file} failed (${r.error ? r.error.message : `exit ${r.status}`})\n${r.stderr}`)
      process.exit(1)
    }
  }
}
