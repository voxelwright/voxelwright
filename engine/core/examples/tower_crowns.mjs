// Scores the surfaces from tower_crowns.rs against the roof the game draws today, over the same survey samples (#2580).
//   node tower_crowns.mjs crops.txt plans.txt grids/ earlier.json out/
// `grids` holds the raw and current core's drawn heights per building, `earlier` the ids another fitter already covers.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { lostOf } from '../../sf/roof-profile-steps.mjs'
import { measure } from './tower_tiers.mjs'

const OFF = -1e6

/**
 * How cleanly the measured shape is drawn, sloped or level. `straight` counts three samples in a row that the survey
 * holds on one line within 3 dm. They are `clean` when drawn on a line too, all within a metre of the survey.
 * `pitched` counts runs of 3 m that the survey holds within 2 dm of one line rising 6 dm or more, and `leant` those
 * drawn with half to one and a half times that rise.
 * `steps` counts surveyed drops of 3 m or more between two surfaces, `kept` those drawn at seven tenths or more.
 */
export function shape(survey, grid) {
  const { w, h, g } = survey, d = grid.g
  let straight = 0, clean = 0, steps = 0, kept = 0, pitched = 0, leant = 0
  for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) for (const [step, room] of [[1, w - x], [w, h - z]]) {
    const at = [0, 1, 2, 3].map(k => z * w + x + k * step)
    if (room < 3 || at.slice(0, 3).some(i => g[i] === OFF)) continue
    const bend = v => Math.abs(v[at[0]] - 2 * v[at[1]] + v[at[2]])
    if (bend(g) <= 3) {
      straight++
      if (bend(d) <= 1 && at.slice(0, 3).every(i => Math.abs(g[i] - d[i]) <= 10)) clean++
    }
    const run = Array.from({ length: 7 }, (_, k) => z * w + x + k * step)
    if (room >= 7 && run.every((i, k) => g[i] !== OFF && Math.abs(g[i] - g[run[0]] - k * (g[run[6]] - g[run[0]]) / 6) <= 2)) {
      const rise = g[run[6]] - g[run[0]], drawn = d[run[6]] - d[run[0]]
      if (Math.abs(rise) >= 6) {
        pitched++
        if (Math.abs(drawn - rise) <= Math.abs(rise) / 2) leant++
      }
    }
    if (room < 5) continue
    const line = [...at, z * w + x + 4 * step]
    if (line.some(i => g[i] === OFF)) continue
    const drop = g[line[3]] - g[line[1]]
    if (Math.abs(drop) >= 30 && Math.abs(g[line[1]] - g[line[0]]) <= 5 && Math.abs(g[line[4]] - g[line[3]]) <= 5) {
      steps++
      if ((d[line[4]] - d[line[0]]) * Math.sign(drop) >= 0.7 * Math.abs(drop)) kept++
    }
  }
  return { straight, clean, steps, kept, pitched, leant }
}

/**
 * Why a fit is no improvement on the roof as it is, or null. The absolute limits are the stepped fitter's. They give way
 * only where the game itself misses them. Clean surface replaces its level pairs, which a slope cannot have. A fit must
 * draw a twentieth more of it, or as much of it with a quarter less height error and no more far misses.
 */
export function refuse({ samples: n, above40, raw, current, fit, check, stable, loose, wild, rims, gone }) {
  if (stable < 2 || !check[0] || check[4] + check[5] < 0.75 * check[0] || check[4] < 0.65 * check[0]) return 'unstable on hidden patches'
  if (loose > 0.05 * n) return 'unsupported surface'
  if (wild > 0.01 * n) return 'surface leaves its survey'
  if (fit.close + rims < 0.78 * n || fit.close < 0.68 * n) return 'under 78% of samples within 1 m'
  if (fit.abs > Math.max(12 * n, 1.3 * current.abs) || fit.far > Math.max(0.03 * n, 1.25 * current.far)) return 'height error over the limit'
  if (gone > 0.08 * n / 4) return 'large flat part lost'
  if (fit.moved) return 'major deck changed'
  if (fit.pitched - fit.leant > 0.02 * n && fit.leant < current.leant) return 'slope flattened'
  if (fit.kept < 0.9 * Math.min(fit.steps, current.kept)) return 'tall step lost'
  const union = above40 + fit.above40 - fit.common40
  if (union > n / 10 && fit.common40 < 0.9 * union) return 'uncertain plan above 40 m'
  for (const c of [raw, current]) {
    const closer = fit.clean >= c.clean && fit.abs <= 0.75 * c.abs && fit.far <= c.far
    if (!fit.straight || !closer && fit.clean - c.clean < 0.05 * fit.straight) return 'no gain in clean surface'
    if (fit.abs - c.abs > 7 * n || fit.far - c.far > 0.015 * n) return 'over the height budget'
  }
  return null
}

export function score(plan, drawn, base) {
  const { w, h } = drawn, grid = v => ({ w, h, g: Int32Array.from(v, y => y === -32768 ? OFF : y) })
  const source = grid(plan.survey), row = {}
  const both = g => ({ ...measure(source, g, base), ...shape(source, g) })
  row.samples = source.g.filter(v => v !== OFF).length
  row.above40 = source.g.filter(v => v >= base + 400).length
  for (const m of ['raw', 'current']) row[m] = both({ w, h, g: source.g.map((y, i) => y === OFF ? OFF : drawn[m][i]) })
  if (!plan.drawn) return { ...row, reason: plan.reason }
  const { check, stable, loose, wild, faces, bytes, planes, chains } = plan
  Object.assign(row, { fit: both(grid(plan.drawn)), check, stable, loose, wild, faces, bytes, rims: plan.rims.length })
  Object.assign(row, { planes: planes.length, sloped: planes.filter(p => p[1] || p[2]).length, corners: chains.reduce((a, c) => a + c.points.length, 0) })
  // A part is lost from over a metre, and parapets count apart, as for the stepped fitter.
  const rim = new Set(plan.rims)
  row.gone = lostOf({ g: plan.drawn.map((y, i) => rim.has(i) ? plan.survey[i] : y + Math.sign(plan.survey[i] - y)) }, source)
  const reason = refuse(row)
  return reason ? { ...row, reason } : row
}

/** Half of the towers tune the fitter, the other half only check it. The stepped fitter was split the same way. */
export const half = (id, cases) => cases.includes(id) || createHash('sha256').update(id).digest()[0] % 2 === 0 ? 'tuning' : 'check'

function main([crops, plans, grids, earlier, out, only]) {
  if (!out) throw Error('expected crops, plans, drawn grids, earlier coverage and an existing private output directory')
  for (let d = realpathSync(out); d !== dirname(d); d = dirname(d)) if (existsSync(join(d, '.git'))) throw Error('keep results outside git')
  const lines = f => readFileSync(f, 'utf8').trim().split('\n'), { done, cases } = JSON.parse(readFileSync(earlier))
  const found = lines(plans), rows = [], fits = []
  lines(crops).forEach((line, k) => {
    const [id, base] = line.split(' ', 2), plan = JSON.parse(found[k])
    const row = { id, base: Number(base), half: half(id, cases), covered: done[id] ?? null }
    if (only && row.half !== only) return
    if (plan.survey) Object.assign(row, score(plan, JSON.parse(readFileSync(join(grids, id + '.json'))), row.base))
    else row.reason = plan.reason
    rows.push(row)
    if (!row.reason && !row.covered) fits.push({ id, base: row.base, origin: plan.origin, size: plan.size, planes: plan.planes, side: plan.side, chains: plan.chains })
  })
  for (const [name, v] of Object.entries({ scores: rows, accepted: fits })) writeFileSync(join(out, name + '.json'), JSON.stringify(v) + '\n', { mode: 0o600 })
  const f = (m, n) => `${(m.abs / n / 10).toFixed(2)}m ${(m.close / n).toFixed(2)} ${(m.far / n).toFixed(3)} clean${(m.clean / m.straight).toFixed(2)} pitch${m.pitched}:${(m.leant / (m.pitched || 1)).toFixed(2)} step${m.steps ? (m.kept / m.steps).toFixed(2) : '-'}`
  for (const r of rows) console.log(r.id, r.half[0], (r.covered ?? '-').padEnd(8), r.samples ?? 0, r.current ? `cur ${f(r.current, r.samples)}` : '',
    r.fit ? `| fit ${f(r.fit, r.samples)} p${r.planes}/${r.sloped} f${r.faces} c${r.corners} b${r.bytes} gone${r.gone} loose${(r.loose / r.samples).toFixed(2)} wild${r.wild} st${r.stable} hid ${(r.check[3] / r.check[0]).toFixed(2)}>${(r.check[4] / r.check[0]).toFixed(2)}+${(r.check[5] / r.check[0]).toFixed(2)}` : '', '|', r.reason ?? 'OK')
  const open = rows.filter(r => !r.covered)
  console.log('accepted', open.filter(r => !r.reason).length, 'of', open.length, 'uncovered and', rows.filter(r => r.covered && !r.reason).length, 'of', rows.length - open.length, 'covered')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
