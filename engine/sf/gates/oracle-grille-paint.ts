// Body colour on the grille (#584, M2 and m3 of the patrol retro): baked paint where the source GLB has dark trim, at
// the grille. Read from the diff oracle's albedo channel (bake against its own source, paint/trim normalised) on every
// oracle shot, kept to pixels within `GRILLE_REACH_PX` of the bake's grille: its GRILLE_INTAKE backing or its chrome.
import { dilate, extractBlobs, GRILLE_INTAKE_SUBROLE, LAYER } from '../oracle-diff.ts'
import { oracleShot, oracleShotNames } from './oracle-shots.ts'
import type { AlbedoError, CaptureFields } from '../oracle-diff.ts'
import type { Capture, Floats } from '../shapes.ts'
import type { Gate } from './run.ts'

/** How far from the grille backing or chrome a stray paint pixel counts (output px): the patrol's tabs sat 1-6 px under
 * the lower grille's slats, its pale strip along the hood's front edge just over the upper grille. */
export const GRILLE_REACH_PX = 8
/** Largest stray paint blob at the grille (output px). Richter K3 (wave6a-fix2 oracle) reads 35 at most (a 3 px strip
 * along a 3q intake edge); the patrol at 109be2bb 1899 (the lower grille's white tabs, M2) and 134 / 97 (the pale strip along
 * the hood's front edge over the upper grille, in m3's box). m2's white ticks on the grille bars are 1-2 px: under it. */
export const MAX_GRILLE_PAINT_PX = 60

/** Source albedo luma below this reads as genuinely dark trim (shaded white/silver paint sits >= 0.50). */
export const MAX_DARK_TRIM_LUMA = 0.45

/** What of an analysis is read here. */
export interface AlbedoAnalysis { fields: Pick<CaptureFields, 'W' | 'H' | 'N' | 'ss'>; maps: { albedo: Pick<AlbedoError, 'err' | 'tb' | 'tr'> } }

/** Per pixel, the albedo error where the bake reads paint and the source has dark trim, within reach of the grille. */
export function grillePaintError(capture: Pick<Capture, 'bakedLayer' | 'bakedTags' | 'rawAlbedo'>, analysis: AlbedoAnalysis, reachPx = GRILLE_REACH_PX): Floats {
  const { W, H, N, ss } = analysis.fields
  const seed = new Uint8Array(N)
  for (let p = 0; p < N; p++) {
    const layer = capture.bakedLayer[p]
    if (layer === LAYER.CHROME_METAL || (layer === LAYER.TRIM_MATTE && capture.bakedTags[p * 4] === layer && capture.bakedTags[p * 4 + 2] === GRILLE_INTAKE_SUBROLE)) seed[p] = 1
  }
  const zone = dilate(seed, W, H, Math.round(reachPx * ss))
  const { err, tb, tr } = analysis.maps.albedo
  const out = new Float32Array(N)
  for (let p = 0; p < N; p++) {
    if (!zone[p] || !(err[p] > 0) || !(tb[p] < tr[p])) continue
    const rawLuma = (0.2126 * capture.rawAlbedo[p * 3] + 0.7152 * capture.rawAlbedo[p * 3 + 1] + 0.0722 * capture.rawAlbedo[p * 3 + 2]) / 255
    if (rawLuma < MAX_DARK_TRIM_LUMA) out[p] = err[p]
  }
  return out
}

export const gate: Gate<'oracle', number> = {
  id: 'oracle-grille-paint',
  defects: ['M2', 'm3'],
  reads: 'oracle',
  // Blocking: fails the old and the faired patrol at the retro's M2 box (525,548); the faired frame was viewed beside its albedo overlay and shows the white tabs; Richter passes.
  blocking: true,
  async run({ oracleDir }) {
    const names = oracleShotNames(oracleDir)
    if (!names.length) return { status: 'unmeasured', limit: MAX_GRILLE_PAINT_PX, note: `no oracle shots in ${oracleDir}` }
    let measure = -1, where: string | null = null, at: string | null = null, read = 0
    for (const shot of names) {
      const s = oracleShot(oracleDir, shot)
      if (!s) continue
      read++
      const { W, H, ss } = s.analysis.fields
      const { blobs } = extractBlobs(grillePaintError(s.capture, s.analysis), W, H, { minArea: 1, join: Math.round(2 * ss) })
      const b = blobs.sort((x, y) => y.area - x.area)[0]
      const area = b ? b.area / (ss * ss) : 0
      if (area > measure) {
        measure = area
        where = s.path.replace(/\.capture\.bin$/, '.albedo.png')
        at = b ? `${shot} at ${b.bbox.map((v) => Math.round(v / ss)).join(',')}` : shot
      }
    }
    if (!read) return { status: 'unmeasured', limit: MAX_GRILLE_PAINT_PX, note: 'no oracle capture.bin' }
    measure = +measure.toFixed(1)
    return { status: measure > MAX_GRILLE_PAINT_PX ? 'fail' : 'pass', measure, limit: MAX_GRILLE_PAINT_PX, where,
      note: `largest stray paint blob at the grille, px (${at})` }
  },
}
