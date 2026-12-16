// Wave 2C-1 Pillar / Contraption / Ragdoll / Perception / EQS RPC wrappers for `World` (#601, #1883).
import { cableKindToCode } from './contraptions-cable.ts'
import type {
  CableChainPartSpec,
  CableSnapRecord,
  EqsCandidateRecord,
  PancakeEventRecord,
  SightSampleRecord,
  SteamEventRecord,
  StressCreakRecord,
  ThrusterPartSpec,
} from './contraptions.ts'
import type { DrainedPillarEvents, PillarAnswer, PillarCommand } from './worker.ts'

export type RunPillarsFn = (commands: readonly PillarCommand[], opts?: { drain?: boolean }) => Promise<PillarAnswer>

export async function drainPillarEventsOp(run: RunPillarsFn): Promise<DrainedPillarEvents> {
  const reply = await run([], { drain: true })
  return reply.events
}

export async function addCableSpanOp(run: RunPillarsFn, spec: CableChainPartSpec): Promise<number> {
  const reply = await run([{
    op: 'cableAdd',
    start: spec.start,
    end: spec.end,
    segments: spec.segments,
    kind: cableKindToCode(spec.cableKind),
    ...(spec.startCell ? { startCell: spec.startCell } : {}),
    ...(spec.endCell ? { endCell: spec.endCell } : {}),
  }])
  return reply.results[0]?.value ?? 0
}

export async function severCablesAtOp(
  run: RunPillarsFn,
  pos: readonly [number, number, number],
  radius: number,
): Promise<{ severed: number; snaps: CableSnapRecord[] }> {
  const reply = await run([{ op: 'cableSever', pos, radius }], { drain: true })
  return { severed: reply.results[0]?.value ?? 0, snaps: reply.events.cableSnaps }
}

export async function addThrusterOp(run: RunPillarsFn, spec: ThrusterPartSpec): Promise<number> {
  const reply = await run([{
    op: 'thrusterAdd',
    bodyId: spec.bodyId,
    localPos: spec.localPos,
    localDir: spec.localDir,
    maxThrust: spec.maxThrust,
    throttle: spec.throttle,
    fuelSeconds: Number.isFinite(spec.fuelSeconds) ? spec.fuelSeconds : 0,
  }])
  return reply.results[0]?.value ?? 0
}

export async function setThrusterThrottleOp(run: RunPillarsFn, id: number, throttle: number): Promise<boolean> {
  const reply = await run([{ op: 'thrusterThrottle', id, throttle }])
  return reply.results[0]?.ok ?? false
}

export async function addLiveWireOp(
  run: RunPillarsFn,
  pos: readonly [number, number, number],
  voltage: number,
  radius: number,
): Promise<number> {
  const reply = await run([{ op: 'liveWireAdd', pos, voltage, radius }])
  return reply.results[0]?.value ?? 0
}

export async function updateLiveWireOp(
  run: RunPillarsFn,
  id: number,
  pos: readonly [number, number, number],
  active: boolean,
): Promise<boolean> {
  const reply = await run([{ op: 'liveWireUpdate', id, pos, active }])
  return reply.results[0]?.ok ?? false
}

export async function removeLiveWireOp(run: RunPillarsFn, id: number): Promise<boolean> {
  const reply = await run([{ op: 'liveWireRemove', id }])
  return reply.results[0]?.ok ?? false
}

export async function extinguishFireCoupledOp(
  run: RunPillarsFn,
  rainIntensity?: number,
): Promise<{ extinguished: number; steam: SteamEventRecord[] }> {
  const reply = await run([{ op: 'fireExtinguishCoupled', ...(rainIntensity !== undefined ? { rainIntensity } : {}) }], { drain: true })
  return { extinguished: reply.results[0]?.value ?? 0, steam: reply.events.steam }
}

export async function queryUpdraftOp(
  run: RunPillarsFn,
  pos: readonly [number, number, number],
): Promise<[number, number, number]> {
  const reply = await run([{ op: 'queryUpdraft', pos }])
  return reply.results[0]?.updraft ?? [0, 0, 0]
}

export async function analyzeStructuralStressOp(
  run: RunPillarsFn,
  low: readonly [number, number, number],
  size: readonly [number, number, number],
): Promise<{ maxStress: number; creaks: StressCreakRecord[] }> {
  const reply = await run([{ op: 'stressAnalyze', low, size }], { drain: true })
  return { maxStress: reply.results[0]?.value ?? 0, creaks: reply.events.creaks }
}

export async function triggerPancakeCrushOp(
  run: RunPillarsFn,
  at: readonly [number, number, number],
  massKg: number,
  speed: number,
  radius: number,
): Promise<{ stages: number; pancakes: PancakeEventRecord[] }> {
  const reply = await run([{ op: 'pancakeCrush', at, massKg, speed, radius }], { drain: true })
  return { stages: reply.results[0]?.value ?? 0, pancakes: reply.events.pancakes }
}

export async function ragdollEnableReflexesOp(run: RunPillarsFn, id: number): Promise<boolean> {
  const reply = await run([{ op: 'ragdollEnableReflexes', id }])
  return reply.results[0]?.ok ?? false
}

export async function ragdollBlastCoverOp(
  run: RunPillarsFn,
  id: number,
  blastPos: readonly [number, number, number],
  intensity: number,
): Promise<boolean> {
  const reply = await run([{ op: 'ragdollBlastCover', id, blastPos, intensity }])
  return reply.results[0]?.ok ?? false
}

export async function ragdollTryGrabOp(
  run: RunPillarsFn,
  id: number,
  handBone: number,
  anchorPos: readonly [number, number, number],
): Promise<boolean> {
  const reply = await run([{ op: 'ragdollTryGrab', id, handBone, anchorPos }])
  return reply.results[0]?.ok ?? false
}

export async function ragdollReleaseGrabOp(
  run: RunPillarsFn,
  id: number,
  handBone: number,
): Promise<boolean> {
  const reply = await run([{ op: 'ragdollReleaseGrab', id, handBone }])
  return reply.results[0]?.ok ?? false
}

export async function ragdollActiveReflexOp(run: RunPillarsFn, id: number): Promise<number> {
  const reply = await run([{ op: 'ragdollActiveReflex', id }])
  return reply.results[0]?.value ?? 0
}

export async function sampleSightOp(
  run: RunPillarsFn,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  luminance: number,
): Promise<SightSampleRecord> {
  const reply = await run([{ op: 'perceptionSampleSight', from, to, luminance }])
  return reply.results[0]?.sight ?? { visibility: 0, glimpse: null }
}

export async function findLiveCoverOp(
  run: RunPillarsFn,
  observer: readonly [number, number, number],
  threat: readonly [number, number, number],
  radius: number,
): Promise<EqsCandidateRecord[]> {
  const reply = await run([{ op: 'eqsFindCoverLive', observer, threat, radius }])
  return reply.results[0]?.cover ?? []
}
