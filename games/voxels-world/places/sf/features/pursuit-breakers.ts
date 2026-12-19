// Layer 3 SF Pursuit Breakers Feature (#1774):
// Streams and arms authored high-speed SF chase-corridor traps (`scaffolding_arch`,
// `giant_sign`, `water_tower`, `construction_gantry`) using Phase 4 `RegionHandle` O(1)
// detach and swept `20-40 cm` breakaway support legs, observes falling Dynamic SBVs to
// physically crush/deflect pursuing cruisers, and reports settled `BMD2` rubble roadblocks
// to Street + Police AI for dynamic rerouting.
import {
  DYNAMIC_SBV_DESC_WORDS,
  SBV_WORD_BODY_ID,
  SBV_WORD_EXTENTS_PACKED,
  SBV_WORD_LOCAL_ORIGIN_X,
  SBV_WORD_LOCAL_ORIGIN_Y,
  SBV_WORD_LOCAL_ORIGIN_Z,
  SBV_WORD_POS_X,
  SBV_WORD_POS_Y,
  SBV_WORD_POS_Z,
  SBV_WORD_QUAT_W,
  SBV_WORD_QUAT_X,
  SBV_WORD_QUAT_Y,
  SBV_WORD_QUAT_Z,
  SBV_WORD_REGION_HANDLE,
} from '../../../../../engine/page/dynamic-sbv-desc.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { Told } from '../../../../../engine/page/told.ts'
import {
  CELLS_PER_M,
  PursuitBreakerController,
  SF_PURSUIT_BREAKERS,
  type SfPursuitBreakerPlacement,
} from '../pursuit-breakers.ts'

export type PursuitBreakersStreet = Pick<Street, 'policeCars' | 'snapshot' | 'hitCar' | 'pace'>

export interface SfPursuitBreakersInit {
  ready(xM: number, zM: number): boolean
  roadYAt(xCells: number, zCells: number): number
  lay(edit: Edit): number
  retained(seq: number): boolean
  registerRegion(spec: { cells: Int32Array; size: [number, number, number]; low: [number, number, number]; poolRoot: number; lod?: number }): Promise<number>
  registerBreakaway(spec: { lo: [number, number, number]; hi: [number, number, number]; shearDip: number; triggerRegion: number }): Promise<number>
  playerPosM(): readonly [number, number] | null
  suspended(): boolean
  street(): PursuitBreakersStreet | null
  onPoliceImpact?(carId: number, at: readonly [number, number, number], kind: 'crushed' | 'deflected'): void
  onRubbleRoadblock?(at: readonly [number, number, number], radiusCells: number, trapId: string): void
  onRoadblockLifted?(at: readonly [number, number, number], radiusCells: number, trapId: string): void
  onTrapTriggered?(placement: SfPursuitBreakerPlacement, at: readonly [number, number, number]): void
}

export interface SfPursuitBreakersFeature extends Feature<'sf-pursuit-breakers', SfPursuitBreakersInit> {
  observeSbvs(descs: Uint32Array, count: number, posF64?: Float64Array): void
  observePieces(born: Told['born'], moving: ReadonlyMap<number, Piece>, goneIds: readonly number[]): void
  onRubbleSettled(box: Edit['box']): void
  onRubbleRejected(box: Edit['box']): void
  reset(): void
  snapshot(): ReturnType<PursuitBreakerController['snapshot']> | null
}

let o: SfPursuitBreakersInit | null = null
let ctrl: PursuitBreakerController | null = null

const policeScratch: { id: number; x: number; y: number; z: number; heading: number; v: number }[] = []
const cruiserQueryOut: { id: number; x: number; y: number; z: number; heading: number; speed: number }[] = []
const cruiserPool: { id: number; x: number; y: number; z: number; heading: number; speed: number }[] = []
interface SbvScratchItem {
  bodyId: number
  regionHandle: number
  posCells: [number, number, number]
  quat: [number, number, number, number]
  localOrigin: [number, number, number]
  extentsCells: [number, number, number]
}
const sbvScratch: SbvScratchItem[] = []
const sbvPool: SbvScratchItem[] = []
const f32ViewBuf = new ArrayBuffer(28)
const u32Scratch = new Uint32Array(f32ViewBuf)
const f32Scratch = new Float32Array(f32ViewBuf)

export const sfPursuitBreakersFeature: SfPursuitBreakersFeature = {
  id: 'sf-pursuit-breakers',

  init(init: SfPursuitBreakersInit) {
    o = init
    ctrl = new PursuitBreakerController({
      ready: init.ready,
      roadYAt: init.roadYAt,
      lay: init.lay,
      retained: init.retained,
      registerRegion: init.registerRegion,
      registerBreakaway: init.registerBreakaway,
      nearbyCruisers: (x, z, radiusCells) => {
        const st = init.street()
        if (!st) return []
        cruiserQueryOut.length = 0
        if (st.policeCars) {
          const list = st.policeCars(x, z, radiusCells, policeScratch)
          for (let i = 0; i < list.length; i++) {
            const c = list[i]
            let item = cruiserPool[i]
            if (!item) cruiserPool[i] = item = { id: 0, x: 0, y: 0, z: 0, heading: 0, speed: 0 }
            item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading; item.speed = c.v
            cruiserQueryOut.push(item)
          }
          return cruiserQueryOut
        }
        const snap = st.snapshot(x, z, radiusCells)
        let poolIdx = 0
        for (let i = 0; i < snap.length; i++) {
          const c = snap[i]
          if (c.emergency !== 'police') continue
          let item = cruiserPool[poolIdx]
          if (!item) cruiserPool[poolIdx] = item = { id: 0, x: 0, y: 0, z: 0, heading: 0, speed: 0 }
          poolIdx++
          item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading; item.speed = c.v
          cruiserQueryOut.push(item)
        }
        return cruiserQueryOut
      },
      impactVehicle: (carId, at, dir, crush) => {
        const st = init.street()
        if (!st || !crush) return
        // Direct crush wakes the cruiser as a thrown physics body and wrecks it under the falling structure.
        // Glancing rim deflection is owned solely by `onPoliceImpact` -> `guideCruiser` so both pursuing
        // and patrolling cruisers always restore pace cleanly after their delay.
        st.hitCar(carId, at, dir, 'rocket', [0, 1, 0])
      },
      onPoliceImpact: init.onPoliceImpact,
      onRubbleRoadblock: init.onRubbleRoadblock,
      onRoadblockLifted: init.onRoadblockLifted,
      onTrapTriggered: init.onTrapTriggered,
    }, SF_PURSUIT_BREAKERS)
  },

  observeSbvs(descs, count, posF64) {
    if (!ctrl || !o || o.suspended()) return
    sbvScratch.length = 0
    for (let i = 0; i < count; i++) {
      const base = i * DYNAMIC_SBV_DESC_WORDS
      const bodyId = descs[base + SBV_WORD_BODY_ID] >>> 0
      const regionHandle = descs[base + SBV_WORD_REGION_HANDLE] >>> 0
      const extPacked = descs[base + SBV_WORD_EXTENTS_PACKED] >>> 0
      let px: number, py: number, pz: number
      if (posF64 && posF64.length >= (i + 1) * 3) {
        px = posF64[i * 3] * CELLS_PER_M
        py = posF64[i * 3 + 1] * CELLS_PER_M
        pz = posF64[i * 3 + 2] * CELLS_PER_M
      } else {
        u32Scratch[0] = descs[base + SBV_WORD_POS_X]
        u32Scratch[1] = descs[base + SBV_WORD_POS_Y]
        u32Scratch[2] = descs[base + SBV_WORD_POS_Z]
        px = f32Scratch[0] * CELLS_PER_M
        py = f32Scratch[1] * CELLS_PER_M
        pz = f32Scratch[2] * CELLS_PER_M
      }
      u32Scratch[3] = descs[base + SBV_WORD_QUAT_X]
      u32Scratch[4] = descs[base + SBV_WORD_QUAT_Y]
      u32Scratch[5] = descs[base + SBV_WORD_QUAT_Z]
      u32Scratch[6] = descs[base + SBV_WORD_QUAT_W]
      let item = sbvPool[i]
      if (!item) {
        sbvPool[i] = item = {
          bodyId: 0,
          regionHandle: 0,
          posCells: [0, 0, 0],
          quat: [0, 0, 0, 1],
          localOrigin: [0, 0, 0],
          extentsCells: [0, 0, 0],
        }
      }
      item.bodyId = bodyId
      item.regionHandle = regionHandle
      item.posCells[0] = px; item.posCells[1] = py; item.posCells[2] = pz
      item.quat[0] = f32Scratch[3]; item.quat[1] = f32Scratch[4]; item.quat[2] = f32Scratch[5]; item.quat[3] = f32Scratch[6]
      item.localOrigin[0] = descs[base + SBV_WORD_LOCAL_ORIGIN_X] | 0
      item.localOrigin[1] = descs[base + SBV_WORD_LOCAL_ORIGIN_Y] | 0
      item.localOrigin[2] = descs[base + SBV_WORD_LOCAL_ORIGIN_Z] | 0
      item.extentsCells[0] = extPacked & 0x3ff
      item.extentsCells[1] = (extPacked >> 10) & 0x3ff
      item.extentsCells[2] = (extPacked >> 20) & 0x3ff
      sbvScratch.push(item)
    }
    ctrl.observeSbvs(sbvScratch)
  },

  observePieces(born, moving, goneIds) {
    if (!ctrl || !o || o.suspended()) return
    ctrl.observePieces(born, moving, goneIds)
  },

  onRubbleSettled(box) {
    if (!ctrl || !o || o.suspended()) return
    ctrl.onRubbleSettled(box)
  },

  onRubbleRejected(box) {
    if (!ctrl || !o || o.suspended()) return
    ctrl.onRubbleRejected(box)
  },

  reset() {
    ctrl?.reset()
  },

  snapshot() {
    return ctrl ? ctrl.snapshot() : null
  },

  onTick(dt: number, frame: EngineFrame) {
    if (!ctrl || !o || o.suspended()) return
    const posM = o.playerPosM()
    if (!posM) return
    ctrl.step(dt * frame.worldRate, posM[0], posM[1])
  },

  destroy() {
    ctrl?.reset()
    ctrl = null
    o = null
  },
}
