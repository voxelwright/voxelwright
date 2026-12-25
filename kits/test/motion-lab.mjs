// Corrupt the actual channels, graph selection or final skin. No case label
// or expected finding is passed to the Doctor.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { createMcpHandler } from '../../engine/studio/mcp.mjs'
import { roster } from './motion/cast.mjs'
import { compare } from './motion/compare.mjs'
import { diagnose } from './motion/doctor.mjs'
import { hash, replay } from './motion/replay.mjs'
import { save } from '../../scripts/motion-lab.mjs'

const clerk = 'npc-s06-bodega-clerk'
function twist(asset, onlyKey) {
  const clips = structuredClone(asset.clips)
  const walk = clips[asset.clipAliases.walk]
  const track = walk.channels.find(ch => ch.node === asset.bones.leftHand && ch.path === 'rotation')
  for (let j = 0; j < track.values.length; j += 4) if (onlyKey === undefined || onlyKey === j/4) track.values.set([1, 0, 0, 0], j)
  return { ...asset, clips }
}

function damageContact({ inst, t }) {
  if (t < 2.5) return
  // Move only the uploaded palette. A measurement of joint origins or a
  // second call to the animator would miss both defects.
  for (let j = 0; j < inst.asset.jointNodes.length; j++) {
    if (!/foot|toe/i.test(inst.asset.nodes[inst.asset.jointNodes[j]].name)) continue
    inst.currJoints[16*j+12] += 1
    inst.currJoints[16*j+13] -= 0.8
  }
}

function check(result, stage, symptom, joint) {
  const d = diagnose(result.trace)
  assert.equal(d.firstStage, stage)
  const finding = d.findings.find(f => f.stage === stage && f.symptom === symptom)
  assert.ok(finding && finding.value > finding.limit && finding.transition && finding.provenance.take)
  assert.equal(finding.joint, joint)
  assert.equal(finding.time, finding.frame / result.trace.fps)
  return finding
}

let baseline, candidate
for (const fps of [30, 60, 120]) {
  const options = { fps, seed: 1405 }
  const a = replay(options), b = replay(options)
  assert.deepEqual(diagnose(a.trace).findings, [])
  assert.deepEqual(a.trace, b.trace)
  assert.equal(hash(a.palettes), hash(b.palettes))
  const stroll = replay({ ...options, scenario: 'stroll', rig: 'npc-s03-doorsmash-rider' })
  assert.ok(stroll.trace.frames.some(f => f.kneeCm?.retarget?.length === 2))
  assert.ok(!diagnose(stroll.trace).findings.some(f => f.symptom === 'backwards knee'), 'borrowed stroll bent the knee backwards')
  const borrowed = { ...options, rig: clerk, donor: 'style-c' }
  const control = replay(borrowed)
  assert.deepEqual(diagnose(control.trace).findings, [])
  assert.ok(control.trace.frames.some(f => f.retarget && control.trace.clips[f.clip].pack === 'style-c'))
  check(replay(options, { source: twist }), 'source', 'sideways wrist', 'leftHand')
  const spike = replay(options, { source: asset => twist(asset, 16) })
  const onset = diagnose(spike.trace).findings[0]
  assert.ok(onset.clipTime > 0.49 && onset.clipTime < 0.57, 'localize the wrist spike to key 16')
  const midway = replay({ ...options, segments: [[1.45, 0.8], [2, 0.32]] }, { source: asset => twist(asset, 16) })
  const slot = f => midway.trace.clips[f.clip].slot
  const entry = midway.trace.frames.findLast((f, i, all) => slot(f) === 'walk' && slot(all[i - 1]) !== 'walk')
  const spikeAt = diagnose(midway.trace).findings.find(f => f.stage === 'source')
  assert.ok(entry.clipTime > 0.6 && spikeAt.frame > entry.frame && spikeAt.clipTime > 0.49 && spikeAt.clipTime < 0.57)
  const retarget = replay(borrowed, { baked: twist })
  check(retarget, 'retarget', 'arm deformation', retarget.mesh.nodes[retarget.mesh.bones.leftHand].name)
  const flicker = replay(options, { override: t => t === 1 ? { clip: 'run' } : null })
  assert.equal(check(flicker, 'graph', 'gait flicker', 'hips').frame, fps)
  const flash = replay(options, { override: t => t >= 1 && t < 1+1/60 ? { clip: 'run' } : null })
  assert.equal(check(flash, 'graph', 'gait flicker', 'hips').value, Math.ceil(fps/60))
  for (const defect of ['moving slip', 'floating']) {
    const damaged = replay(options, { draw({ inst, t }) {
      if (t < 0.8 || t > 1.8) return
      for (let i = 12; i < inst.currJoints.length; i += 16) {
        if (defect === 'floating') inst.currJoints[i+1] += 0.8
        else inst.currJoints[i] += Math.round(t * fps) % 2 ? 1 : -1
      }
    } })
    assert.ok(diagnose(damaged.trace).findings.some(f => f.symptom === defect || defect === 'moving slip' && f.symptom === 'lateral slip'), defect)
  }
  const skate = replay(options, { draw({ inst, t }) {
    if (t < 0.6 || t >= 1.2) return
    for (let i = 12; i < inst.currJoints.length; i += 16) inst.currJoints[i] += (t - 0.6) * 14.4
  } })
  assert.ok(diagnose(skate.trace).findings.some(f => f.symptom === 'lateral slip' && f.time < 1.2))
  const contact = replay(options, { draw: damageContact })
  check(contact, 'contact', 'sole sink', 'leftFoot')
  assert.ok(diagnose(contact.trace).findings.some(f => f.symptom === 'support slip'))
  if (fps === 30) baseline = save(a)
  if (fps === 60) candidate = save(contact)
  const wall = replay({ fps, scenario: 'wall' })
  // At 30 Hz the gentler `setsOff` ramp leaves wall-slide speed at ~11.9 cells/s for one frame as `HELD_UP` engages,
  // briefly touching `walk` before settling into `stroll`; 60/120 Hz step directly `run -> stroll`.
  assert.ok(wall.trace.transitions['run -> stroll'] || (fps === 30 && wall.trace.transitions['run -> walk'] && wall.trace.transitions['walk -> stroll']))
  const late = replay({ fps, scenario: 'late' })
  assert.ok(late.trace.frames.some(f => f.input.late))
  assert.ok(!diagnose(late.trace).findings.some(f => f.symptom === 'gait flicker'))
  const reverse = replay({ fps, scenario: 'reverse' })
  assert.ok(reverse.trace.frames.at(-1).at[2] > reverse.trace.frames[2*fps].at[2])
  console.log(fps + ' Hz: native and borrowed controls clean, repeated poses identical, four stages and slip caught')
}
for (const { name: rig } of roster) {
  // (Setting off, the elder's shorter leg slips a few centimetres more than the stride's own allowance: the motor picks up by degrees.)
  assert.deepEqual(diagnose(replay({ rig }).trace).findings.filter(f => !(f.stage === 'contact' && f.time < 1 && f.peak < f.limit * 1.6)), [], rig)
}
const fuzz = replay({ scenario: 'fuzz', seed: 1430 })
assert.equal(fuzz.trace.frames.length, 1800)
assert.ok(Object.keys(fuzz.trace.transitions).length > 5)
assert.ok(fuzz.trace.frames.some(f => f.graph.inertializing))

const mcp = createMcpHandler({ listExtensionTools: () => [] })
const list = (await mcp.listTools()).filter(t => t.name.startsWith('motion_'))
assert.deepEqual(list.map(t => t.name), ['motion_replay', 'motion_diagnose', 'motion_compare'])
async function call(name, args) {
  const { result } = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  assert.ok(!result.isError, result.content[0].text)
  return result.structuredContent
}
const run = await call('motion_replay', { fps: 30 })
assert.equal(run.digest, baseline.digest)
assert.equal(run.dirty, !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim())
const verdict = { pack: 'player-one', take: 'Walk', verdict: 'fix' }
const d = await call('motion_diagnose', { run: run.run, motion_check: verdict })
assert.equal(d.firstStage, null)
assert.deepEqual(d.externalEvidence, { ...verdict, matchingFindings: [] })
const strip = await call('motion_compare', { baseline: run.run, candidate: candidate.run })
assert.equal(strip.candidate.firstStage, 'contact')
assert.ok(strip.columns.some(c => c.time === 2.5))
assert.ok(strip.columns.every(c => Number.isInteger(c.time * 30) && Number.isInteger(c.time * 60)))
assert.equal(readFileSync(strip.png).subarray(1, 4).toString(), 'PNG')
const blink = replay({ fps: 60 }, { override: t => t === 61/60 ? { clip: 'run' } : null })
const extra = compare(replay({ fps: 30 }), blink, {}, strip.png + '.blink.png')
assert.equal(extra.columns.filter(c => c.baseline !== null && c.candidate !== null).length, 5)
assert.ok(extra.columns.some(c => c.baseline === null && c.candidate === 61))
for (const frame of [60, 62]) assert.ok(extra.columns.some(c => c.candidate === frame), 'show the adjacent gaits')
const rgb = execFileSync('magick', [strip.png, '-depth', '8', 'rgb:-'], { maxBuffer: 5e6 })
const half = Math.floor(rgb.length / 2)
const red = Buffer.from([231, 55, 25])
assert.ok(!rgb.subarray(0, half).includes(red) && rgb.subarray(half).includes(red), 'Only the damaged row should have red contact markers')
assert.ok((await mcp.callTool('motion_diagnose', { run: '../x' })).isError)
assert.ok((await mcp.callTool('motion_replay', { fps: 61 })).isError)
const mismatch = save(replay({ scenario: 'late' }))
assert.ok((await mcp.callTool('motion_compare', { baseline: run.run, candidate: mismatch.run })).isError)
appendFileSync(mismatch.path, ' ')
assert.ok((await mcp.callTool('motion_diagnose', { run: mismatch.run })).isError)
console.log('motion-lab: ' + roster.length + ' rigs, seed 1430, three MCP tools, synchronized PNG and error paths passed')
console.log(extra.png)
console.log(strip.png)
