// The diff oracle's crumple gate (#584, `surfaceSmoothness` in sf/oracle-diff.ts) in the scorecard: the fine crumpled
// share of the paint on every oracle shot, the bake's and its source's (B2 was in the source, whose normals the bake
// carries), the larger. Read from defects.json, or from the capture when the run predates it.
import { SMOOTHNESS_DEFAULTS } from '../oracle-diff.ts'
import { oracleReport, oracleShot } from './oracle-shots.ts'
import type { CaptureSide, OracleShotReport } from '../oracle-diff.ts'
import type { Gate } from './run.ts'

export const gate: Gate<'oracle', number> = {
  id: 'oracle-crumple',
  defects: ['B2'],
  reads: 'oracle',
  // Blocking: fails the old patrol source (0.41); proven before the scorecard existed.
  blocking: true,
  async run({ oracleDir }) {
    const report = oracleReport(oracleDir)
    if (!report?.shots?.length) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: `no defects.json in ${oracleDir}` }
    let measure = -1, worst: { shot: OracleShotReport; side: CaptureSide } | null = null
    for (const s of report.shots) {
      const sm = s.smoothness ?? oracleShot(oracleDir, s.shot)?.analysis.smoothness
      if (!sm?.baked || !sm?.raw) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: `${s.shot}: no smoothness and no capture` }
      for (const side of ['baked', 'raw'] as const) {
        const fine = sm[side].fine
        if (fine !== null && fine > measure) { measure = fine; worst = { shot: s, side } }
      }
    }
    if (!worst) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: 'no paint in any oracle shot' }
    return { status: measure > SMOOTHNESS_DEFAULTS.maxCrumple ? 'fail' : 'pass', measure, limit: SMOOTHNESS_DEFAULTS.maxCrumple,
      where: worst.shot.overlays?.zebra ?? worst.shot.beauty ?? null, note: `largest fine crumple share (${worst.shot.shot}, ${worst.side === 'raw' ? 'source' : 'bake'})` }
  },
}
