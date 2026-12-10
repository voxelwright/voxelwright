// Coarse-core output gate adapter for `engine/sf/gates/run.mjs` (#1213, #1141, #1148, #1228).
// Reads `<bakeDir>/<id>.json` + its `.hms` sidecar via `engine/sf/core-gate.mjs` and blocks on any
// lingering 2.5 cm fine voxel skin, disconnected coarse core, misplaced wheels, core-to-mesh drift, or
// unbacked exterior skin (`skin_backing`) that a cut car would drop for want of core behind it.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { CORE_GATE_LIMITS, gateHeroCar } from '../core-gate.mjs'

export const gate = {
  id: 'coarse-core',
  defects: ['#1141', '#1213', '#1148', '#1228'],
  reads: 'bake',
  blocking: true,
  async run({ id, bakeDir }) {
    if (!existsSync(join(bakeDir, `${id}.json`))) {
      return { status: 'unmeasured', measure: null, limit: CORE_GATE_LIMITS, where: null, note: `no baked record for ${id} in ${bakeDir}` }
    }
    const res = gateHeroCar(bakeDir, id)
    const m = res.rows.mesh_agreement
    const skin = res.rows.skin_backing
    const measure = m?.meshToCoreP95 !== undefined
      ? `m2c=${m.meshToCoreP95} c2m=${m.coreToMeshP95} comp=${res.rows.single_component.components} fine=${res.rows.no_fine_skin.fineLookCount}`
        + (skin?.unbackedShare !== undefined ? ` unbacked=${(skin.unbackedShare * 100).toFixed(2)}% patch=${skin.worstPatchCm2}cm2` : '')
      : null
    return {
      status: res.pass ? 'pass' : 'fail',
      measure,
      limit: `p95<=${CORE_GATE_LIMITS.meshToCoreP95} comp=1 fine=0 unbacked<=${(CORE_GATE_LIMITS.skinUnbackedShareMax * 100).toFixed(1)}% patch<=${CORE_GATE_LIMITS.skinWorstPatchCm2}cm2`,
      where: null,
      note: res.why,
    }
  },
}
