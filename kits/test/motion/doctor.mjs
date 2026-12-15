// Observe the recorded and baked takes at the graph's actual sample time.
// The runtime fits legs during evaluation, then inertializes, then enforces
// the floor. Attribute a symptom to its first measurable boundary only.
import { sampleClipPose } from '../../characters/character-anim.ts'
import { forwardKinematics, limbRigFor, quatFromMat } from '../../characters/character-ik.ts'
import { bindWorld, faceBindForward } from '../../characters/character-ragdoll.ts'
import { rotationDegrees } from './skin.mjs'

const hands = ['leftHand', 'rightHand']

// Signed model-space knee offset from the line joining hip and ankle.
// The straight stroll faces -Z. Positive means behind the line.
export function kneeBend(wm, [hip, knee, ankle]) {
  const h = hip*16 + 12, k = knee*16 + 12, a = ankle*16 + 12
  const x = wm[a] - wm[h], y = wm[a+1] - wm[h+1], z = wm[a+2] - wm[h+2]
  const along = ((wm[k]-wm[h])*x + (wm[k+1]-wm[h+1])*y + (wm[k+2]-wm[h+2])*z) / (x*x + y*y + z*z)
  return wm[k+2] - wm[h+2] - along*z
}
const knees = (rig, wm) => [rig.legL, rig.legR].map(leg => 10 * kneeBend(wm, leg))

function sampler(asset) {
  const n = asset.nodes.length
  const t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3)
  const wm = new Float32Array(n * 16)
  const bind = bindWorld(asset)
  faceBindForward(asset, bind.q, bind.p)
  const rig = limbRigFor(asset)
  const arms = [...rig.armL, ...rig.armR]
  return (clip, time) => {
    sampleClipPose(asset, clip, time, t, r, s)
    forwardKinematics(asset, t, r, s, wm)
    // Change from forward-facing bind in model space. Comparing local
    // quaternion components directly would flag rigs with different axes.
    const turns = arms.map(node => {
      const q = new Float64Array(4)
      quatFromMat(wm, 16 * node, q, 0)
      const [x, y, z, w] = q
      const [a, b, c, d] = bind.q.subarray(node * 4, node * 4 + 4)
      return [x*d-w*a-y*c+z*b, y*d-w*b-z*a+x*c, z*d-w*c-x*b+y*a, w*d+x*a+y*b+z*c]
    })
    const wrists = hands.map(key => {
      const node = asset.bones[key]
      return { q: r.slice(node * 4, node * 4 + 4), bend: rotationDegrees(r, node * 4, asset.nodes[node].rotation, 0) }
    })
    return { turns, wrists, knees: knees(rig, wm) }
  }
}

export function probe(mesh) {
  const samples = new Map(), history = []
  let lastClip
  const sample = (asset, clip, time) => {
    if (!samples.has(asset)) samples.set(asset, sampler(asset))
    return samples.get(asset)(clip, time)
  }
  const rig = limbRigFor(mesh)
  const arms = [...rig.armL, ...rig.armR]
  return (inst, source, index) => {
    const raw = sample(source, source.clips[index], inst.activeTime)
    // A matched transition can enter halfway through a take. Only compare
    // with poses actually visited on this play, including across the seam.
    if (lastClip !== inst.activeClip) history.length = 0
    lastClip = inst.activeClip
    const wrists = raw.wrists.map(({ q, bend }, i) => {
      let sweep = 0, referenceTime = null
      for (const prev of history) {
        const difference = rotationDegrees(q, 0, prev.wrists[i].q, 0)
        if (difference > sweep) { sweep = difference; referenceTime = prev.time }
      }
      return { bend, sweep, referenceTime }
    })
    history.push({ time: inst.activeTime, wrists: raw.wrists })
    const borrowed = source.name !== mesh.name
    const baked = borrowed && sample(mesh, mesh.clips[inst.activeClip], inst.activeTime)
    const retarget = borrowed ? arms.map((node, j) => ({
      joint: mesh.nodes[node].name, degrees: rotationDegrees(raw.turns[j], 0, baked.turns[j], 0),
    })) : null
    // Free wrists are untouched by ground IK. This includes the actual
    // crossfade, arm fit and inertializer residual, even on interruptions.
    const wristDegrees = hands.map(key => {
      const node = mesh.bones[key]
      return rotationDegrees(inst.outR, node * 4, mesh.nodes[node].rotation, 0)
    })
    const hip = mesh.bones.hips * 4
    const kneeCm = inst.activeClip === mesh.clipAliases.stroll
      ? { source: raw.knees, retarget: baked?.knees, contact: knees(rig, inst.worldMats) } : undefined
    return { source: wrists, retarget, kneeCm, graph: { wristDegrees,
      hips: Array.from(inst.outR.subarray(hip, hip+4)),
      inertializing: inst.inertializer.active, previousClip: mesh.clips[inst.prevClip]?.name ?? null } }
  }
}

const stages = ['source', 'retarget', 'graph', 'contact']
export function diagnose({ frames, rig, clips, fps, scenario }) {
  const findings = new Map()
  const patches = [[], []], lateral = [[], []]
  let airborne = 0, anchor, drift, peakSlipCm = 0, peakSinkCm = 0
  for (const f of frames) {
    const { frame, time, transition, clip, clipTime } = f
    const provenance = clips[clip]
    function flag(stage, symptom, joint, value, unit, limit, suspectedCause, details) {
      if (!Number.isFinite(value)) throw new Error('Invalid measurement at frame ' + frame)
      if (value <= limit) return
      const key = [stage, symptom, joint, clip].join('/')
      const prior = findings.get(key)
      if (prior) {
        prior.peak = Math.max(prior.peak, value)
        return
      }
      findings.set(key, { stage, symptom, joint, value, unit, limit, peak: value, rig, clip, provenance,
        frame, time, transition, clipTime, evidence: 'measured', suspectedCause, ...details })
    }
    for (const [i, joint] of hands.entries()) {
      if (['walk', 'stroll', 'briskWalk'].includes(provenance.slot)) {
        flag('source', 'wrist sweep', joint, f.source[i].sweep, 'deg', 45, 'recorded wrist track', { referenceTime: f.source[i].referenceTime })
        flag('source', 'sideways wrist', joint, f.source[i].bend, 'deg', 65, 'recorded wrist offset')
      }
      flag('graph', 'fitted wrist', joint, f.graph.wristDegrees[i], 'deg', 20, 'free-arm fit or blend residual')
    }
    if (scenario === 'stroll' && f.kneeCm) {
      for (const [stage, bends] of Object.entries(f.kneeCm)) {
        bends?.forEach((bend, k) => flag(stage, 'backwards knee', k ? 'rightKnee' : 'leftKnee', bend, 'cm', 0,
          'knee behind the hip-ankle line on a straight stroll'))
      }
    }
    for (const arm of f.retarget ?? [])
      flag('retarget', 'arm deformation', arm.joint, arm.degrees, 'deg', 20, 'borrowed model-space turn differs from donor')
    const prev = frames[frame - 1]
    if (prev && prev.clip !== clip) {
      let end = frame + 1
      while (frames[end]?.clip === clip && end - frame <= fps / 30) end++
      const span = end - frame
      if (span <= fps / 30 && frames[end]?.clip === prev.clip && frames.slice(frame - 1, end + 1)
        .every(g => g.input.strength === f.input.strength && g.input.yaw === f.input.yaw)) {
        flag('graph', 'gait flicker', 'hips', span, 'frame', 0, 'brief selection under unchanged input',
          { durationMs: 1000 * span / fps, hipStepDegrees: rotationDegrees(prev.graph.hips, 0, f.graph.hips, 0) })
      }
    }
    const lower = f.shoes[0].heightCm <= f.shoes[1].heightCm ? 0 : 1
    const height = f.shoes[lower].heightCm
    // Running has a flight phase. Walking and standing need support.
    airborne = height > 5 && !['run', 'sprint'].includes(provenance.slot) ? airborne + 1 : 0
    if (airborne >= fps / 10) flag('contact', 'floating', lower ? 'rightFoot' : 'leftFoot', height,
      'cm', 5, 'neither sole reaches the ground for 100 ms')
    for (const [k, shoe] of f.shoes.entries()) {
      // Under load, follow the tread, excluding heel/toe hand-offs.
      // Use the same 60% travel ceiling as the street slide test.
      const window = patches[k]
      if (k !== lower || shoe.slideCm == null || f.shoes[1-k].heightCm < 3 || !f.input.strength) window.length = 0
      else {
        window.push({ slide: shoe.slideCm, travel: 10 * f.speed / fps })
        if (window.length > fps / 15) window.shift()
        if (window.length === fps / 15) {
          const slide = window.reduce((sum, sample) => sum + sample.slide, 0)
          const travel = window.reduce((sum, sample) => sum + sample.travel, 0)
          flag('contact', 'moving slip', k ? 'rightFoot' : 'leftFoot', slide, 'cm',
            Math.max(5, 0.6 * travel), 'loaded tread moving during a step', { travelCm: travel })
        }
      }
      // A shuffle can keep both feet low. Track sustained sideways
      // movement of the lower tread even when neither shoe lifts far.
      const cross = lateral[k]
      if (k !== lower || shoe.lateralCm == null || !f.input.strength) cross.length = 0
      else {
        cross.push({ offset: shoe.lateralCm, travel: 10 * f.speed / fps })
        if (cross.length > fps / 10) cross.shift()
        if (cross.length === fps / 10) {
          const slide = Math.abs(cross.reduce((sum, sample) => sum + sample.offset, 0))
          const travel = cross.reduce((sum, sample) => sum + sample.travel, 0)
          flag('contact', 'lateral slip', k ? 'rightFoot' : 'leftFoot', slide, 'cm',
            Math.max(5, 0.6 * travel), 'low shoe skates across the direction of travel', { travelCm: travel })
        }
      }
      peakSinkCm = Math.max(peakSinkCm, -shoe.heightCm)
      flag('contact', 'sole sink', k ? 'rightFoot' : 'leftFoot', -shoe.heightCm, 'cm', 1.5, 'floor fit or skin weights')
    }
    // At a stop one shoe must remain planted throughout. Never switch the
    // reference foot halfway through a recovery to excuse a moving support.
    if (f.speed >= 0.5 || f.input.strength) { anchor = null; continue }
    if (!anchor) { anchor = f.shoes; drift = [0, 0] }
    for (const [k, shoe] of f.shoes.entries()) {
      drift[k] = Math.max(drift[k], Math.hypot(shoe.x - anchor[k].x, shoe.z - anchor[k].z) * 10)
    }
    const support = drift[0] <= drift[1] ? 0 : 1
    peakSlipCm = Math.max(peakSlipCm, drift[support])
    flag('contact', 'support slip', support ? 'rightFoot' : 'leftFoot', drift[support], 'cm', 5, 'neither shoe held its spot at rest')
  }
  const ordered = [...findings.values()].sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage) || a.frame - b.frame)
  return { firstStage: ordered[0]?.stage ?? null, findings: ordered, peakSinkCm, peakSlipCm }
}
