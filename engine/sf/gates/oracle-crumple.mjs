// The diff oracle's crumple gate (#584, `surfaceSmoothness` in sf/oracle-diff.mjs) in the scorecard: the baked paint's
// fine crumpled share on every oracle shot. Read from defects.json, or from the capture when the run predates it.
import { SMOOTHNESS_DEFAULTS } from '../oracle-diff.mjs'
import { oracleReport, oracleShot } from './oracle-shots.mjs'

export const gate = {
  id: 'oracle-crumple',
  defects: ['B2'],
  reads: 'oracle',
  async run({ oracleDir }) {
    const report = oracleReport(oracleDir)
    if (!report?.shots?.length) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: `no defects.json in ${oracleDir}` }
    let measure = -1, worst = null
    for (const s of report.shots) {
      const fine = s.smoothness?.baked?.fine ?? oracleShot(oracleDir, s.shot)?.analysis.smoothness.baked.fine
      if (fine === undefined) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: `${s.shot}: no smoothness and no capture` }
      if (fine !== null && fine > measure) { measure = fine; worst = s }
    }
    if (!worst) return { status: 'unmeasured', limit: SMOOTHNESS_DEFAULTS.maxCrumple, note: 'no paint in any oracle shot' }
    return { status: measure > SMOOTHNESS_DEFAULTS.maxCrumple ? 'fail' : 'pass', measure, limit: SMOOTHNESS_DEFAULTS.maxCrumple,
      where: worst.overlays?.normal ?? worst.beauty ?? null, note: `largest baked fine crumple share (${worst.shot})` }
  },
}
