// Observe the recorded and baked takes at the graph's actual sample time.
// The runtime fits legs during evaluation, then inertializes, then enforces
// the floor. Attribute a symptom to its first measurable boundary only.
import { sampleClipPose } from '../../characters/character-anim.ts'
import { forwardKinematics, limbRigFor, quatFromMat } from '../../characters/character-ik.ts'
import { bindWorld, faceBindForward } from '../../characters/character-ragdoll.ts'
import { rotationDegrees } from './skin.mjs'

const hands = ['leftHand', 'rightHand']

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
      const track = clip.channels.find(ch => ch.node === node && ch.path === 'rotation')
      let sweep = 0
      if (track) {
        const cubic = track.interpolation === 'CUBICSPLINE'
        for (let j = cubic ? 4 : 0; j < track.values.length; j += cubic ? 12 : 4)
          sweep = Math.max(sweep, rotationDegrees(r, node * 4, track.values, j))
      }
      return { sweep, bend: rotationDegrees(r, node * 4, asset.nodes[node].rotation, 0) }
    })
    return { turns, wrists }
  }
}

export function probe(mesh) {
  const samples = new Map()
  const sample = (asset, clip, time) => {
    if (!samples.has(asset)) samples.set(asset, sampler(asset))
    return samples.get(asset)(clip, time)
  }
  const rig = limbRigFor(mesh)
  const arms = [...rig.armL, ...rig.armR]
  return (inst, source, index) => {
    const raw = sample(source, source.clips[index], inst.activeTime)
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
    return { source: raw.wrists, retarget, graph: { wristDegrees,
      hips: Array.from(inst.outR.subarray(hip, hip+4)),
      inertializing: inst.inertializer.active, previousClip: mesh.clips[inst.prevClip]?.name ?? null } }
  }
}

const stages = ['source', 'retarget', 'graph', 'contact']
export function diagnose({ frames, rig, clips }) {
  const findings = new Map()
  let anchor, drift, peakSlipCm = 0, peakSinkCm = 0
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
        flag('source', 'wrist sweep', joint, f.source[i].sweep, 'deg', 45, 'recorded wrist track')
        flag('source', 'sideways wrist', joint, f.source[i].bend, 'deg', 65, 'recorded wrist offset')
      }
      flag('graph', 'fitted wrist', joint, f.graph.wristDegrees[i], 'deg', 20, 'free-arm fit or blend residual')
    }
    for (const arm of f.retarget ?? [])
      flag('retarget', 'arm deformation', arm.joint, arm.degrees, 'deg', 20, 'borrowed model-space turn differs from donor')
    const prev = frames[frame - 1], next = frames[frame + 1]
    if (prev && next && prev.clip === next.clip && prev.clip !== clip &&
        [prev, next].every(g => g.input.strength === f.input.strength && g.input.yaw === f.input.yaw)) {
      flag('graph', 'gait flicker', 'hips', 1, 'frame', 0, 'one-frame selection under unchanged input',
        { hipStepDegrees: rotationDegrees(prev.graph.hips, 0, f.graph.hips, 0) })
    }
    for (const [k, shoe] of f.shoes.entries()) {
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
