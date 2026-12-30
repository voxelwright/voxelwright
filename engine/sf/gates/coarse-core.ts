// Coarse-core output gate adapter for `engine/sf/gates/run.ts` (#1213, #1141).
// Reads `<bakeDir>/<id>.json` + its `.hms` sidecar via `engine/sf/core-gate.ts` and blocks on any
// lingering 2.5 cm fine voxel skin, disconnected coarse core, misplaced wheels, or core-to-mesh drift.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { CORE_GATE_LIMITS, gateHeroCar } from '../core-gate.ts'
import type { Gate } from './run.ts'

/** A row that could not be measured has only this. */
interface CoreGateRow { pass: boolean; why: string | null }
/** What is read here of core-gate.ts's verdict. */
interface CoreGateVerdict {
  pass: boolean
  why: string
  rows: {
    no_fine_skin: CoreGateRow & { fineLookCount?: number }
    single_component: CoreGateRow & { components?: number }
    /** Cells, at the 95th percentile. */
    mesh_agreement: CoreGateRow & { meshToCoreP95?: number; coreToMeshP95?: number }
  }
}

export const gate: Gate<'bake', string> = {
  id: 'coarse-core',
  defects: ['#1141', '#1213'],
  reads: 'bake',
  blocking: true,
  async run({ id, bakeDir }) {
    if (!existsSync(join(bakeDir, `${id}.json`))) {
      return { status: 'unmeasured', measure: null, limit: CORE_GATE_LIMITS, where: null, note: `no baked record for ${id} in ${bakeDir}` }
    }
    const res: CoreGateVerdict = gateHeroCar(bakeDir, id)
    const m = res.rows.mesh_agreement
    const measure = m?.meshToCoreP95 !== undefined
      ? `m2c=${m.meshToCoreP95} c2m=${m.coreToMeshP95} comp=${res.rows.single_component.components} fine=${res.rows.no_fine_skin.fineLookCount}`
      : null
    return {
      status: res.pass ? 'pass' : 'fail',
      measure,
      limit: `p95<=${CORE_GATE_LIMITS.meshToCoreP95} comp=1 fine=0`,
      where: null,
      note: res.why,
    }
  },
}
