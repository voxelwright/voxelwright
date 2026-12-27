// Native offline audit. Compare against the raw core *drawn* over the same
// owning survey cells. Never sample the halo or fit one tile in isolation.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brokenOf, decksOf, lostOf, movedOf } from '../../sf/roof-profile-steps.mjs'

const OFF = -1e6
const json = file => JSON.parse(readFileSync(file))
function checked(file, hash) {
  const bytes = readFileSync(file)
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('survey checksum mismatch')
  return bytes
}

export function crop(bounds, tile) {
  const [x, z, right, bottom] = bounds.map(v => Math.floor(v / 5))
  const w = right - x + 1, h = bottom - z + 1
  if (![w, h].every(n => Number.isInteger(n) && n > 0 && n <= 512)) throw Error('invalid crop')
  const data = Buffer.alloc(w * h * 2), classes = Buffer.alloc(w * h)
  for (let j = Math.floor(z / 500); j <= Math.floor(bottom / 500); j++) {
    for (let i = Math.floor(x / 500); i <= Math.floor(right / 500); i++) {
      const buf = tile(i, j)
      const word = k => buf.readInt32LE(k * 4)
      const [g, step, n, u, v] = [word(5), word(8), word(9), word(10) / 5, word(11) / 5]
      const start = 64 + 2 * g * g
      if (word(0) !== 0x31594142 || word(1) !== i * 2500 || word(2) !== j * 2500 || word(3) !== 2500 ||
          step !== 5 || n < 500 || n > 1024 || g < 1 || g > 1024 || !Number.isInteger(u) || !Number.isInteger(v) ||
          start + 3 * n * n > buf.length) throw Error('invalid near tile')
      const a = Math.max(x, i * 500), b = Math.min(right + 1, i * 500 + 500)
      const c = Math.max(z, j * 500), d = Math.min(bottom + 1, j * 500 + 500)
      if (a < u || b > u + n || c < v || d > v + n) throw Error('incomplete owner coverage')
      for (let row = c; row < d; row++) {
        const src = start + 2 * ((row - v) * n + a - u)
        const cls = start + 2 * n * n + (row - v) * n + a - u
        buf.copy(classes, (row - z) * w + a - x, cls, cls + b - a)
        buf.copy(data, 2 * ((row - z) * w + a - x), src, src + 2 * (b - a))
      }
    }
  }
  return { x, z, w, h, data, classes }
}

export function measure(survey, grid, base) {
  const decks = decksOf(grid)
  // Same-height neighbours count only when the measured patch is nearly
  // level and BOTH elevations still match the source within one metre.
  let supportedPairs = 0, levelPairs = 0
  let abs = 0, close = 0, far = 0, above40 = 0, common40 = 0
  grid.g.forEach((y, i) => {
    if (survey.g[i] === OFF) return
    const delta = Math.abs(survey.g[i] - y)
    for (const j of [i + grid.w, (i + 1) % grid.w ? i + 1 : -1]) {
      if (Math.abs(survey.g[i] - survey.g[j]) <= 3) {
        supportedPairs++
        if (delta <= 10 && y === grid.g[j] && Math.abs(survey.g[j] - y) <= 10) levelPairs++
      }
    }
    abs += delta
    if (delta <= 10) close++
    if (delta > 50) far++
    if (y - base >= 400) {
      above40++
      if (survey.g[i] - base >= 400) common40++
    }
  })
  return { abs, close, far, above40, common40, supportedPairs, levelPairs, broken: brokenOf(grid, decks),
    lost: lostOf(grid, survey), moved: movedOf(decks, decksOf(survey)).length }
}

export function refusal({ samples, above40, raw, current, fit, check, overlap, stable }) {
  if (fit.close < 0.75 * samples || fit.far > 0.06 * samples) return 'poor height agreement'
  if (fit.moved) return 'major deck changed'
  const union = above40 + fit.above40 - fit.common40
  if (union > samples / 10 && fit.common40 < 0.9 * union) return 'uncertain tower outline'
  if (!check || !check[0] || check[4] < 0.75 * check[0]) return 'unstable on withheld patches'
  if (fit.abs >= raw.abs || fit.close < raw.close || fit.far > raw.far) return 'raw heights preferable'
  if (fit.abs >= current.abs || fit.close < current.close || fit.far > current.far) return 'current heights preferable'
  if (fit.lost > Math.min(raw.lost, current.lost)) return 'increased roof loss'
  if (overlap < 0.60 || stable < 2) return 'unstable setback outline'
  // A massing proposal can still lose narrow ledges. Reject substantial
  // omissions even if the raw core missed a still larger piece.
  if (fit.lost > 0.03 * samples / 4) return 'large coherent omission'
  return null
}

// Flat crowns trade sub-metre texture for a level roof. Enforce a small
// height budget against BOTH controls and keep structural breaks intact.
export function crownRefusal({ samples, raw, current, fit, check, stable, overlap }) {
  if (stable < 2 || !check[0] || check[4] < 0.75 * check[0]) return 'unstable crown'
  if (overlap < 0.65) return 'unsupported crown edge'
  if (fit.close < 0.78 * samples || fit.abs > 12 * samples || fit.far > 0.03 * samples) return 'uncertain crown heights'
  if (fit.lost > 0.08 * samples / 4) return 'large crown omission'
  for (const control of [raw, current]) {
    const minimumGain = control === current ? 0.02 : 0.05
    if (!fit.supportedPairs || fit.levelPairs - control.levelPairs < minimumGain * fit.supportedPairs) return 'no gain in supported level area'
    if (fit.abs - control.abs > 7 * samples || fit.far - control.far > 0.015 * samples) return 'crown exceeds error budget'
  }
  return null
}

// Use only intersecting near-tile outlines to identify double claims.
// The census keeps the full BAY1 vertex sequence, including seam copies.
function neighbours(owners, { bounds: [x,z,X,Z], verts }) {
  const seen = new Map()
  let matched = false
  for (const bytes of owners) {
    const word = i => bytes.readInt32LE(4 * i)
    const rows = word(12), points = word(13)
    const start = 64 + 2 * word(5) ** 2 + (4 + 2 * (word(15) & 1)) * word(9) ** 2
    const offset = start + 24 * rows
    if (rows < 0 || points < 0 || offset + 12 * points > bytes.length) throw Error('bad outline table')
    for (let i = 0; i < rows; i++) {
      const first = bytes.readInt32LE(start + 24 * i), count = bytes.readInt32LE(start + 24 * i + 4)
      if (first < 0 || count < 0 || first + count > points) throw Error('bad outline interval')
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity
      const ring = []
      for (let k = 0; k < count; k++) {
        const pos = offset + 12 * (first + k)
        const u = bytes.readInt32LE(pos), v = bytes.readInt32LE(pos + 4)
        a = Math.min(a, u); b = Math.min(b, v); c = Math.max(c, u); d = Math.max(d, v)
        ring.push([u, v, bytes.readInt32LE(pos + 8) & 4])
      }
      if (a > X + 10 || b > Z + 10 || c < x - 10 || d < z - 10) continue
      if (count === verts.length && ring.every(([u,v,f], k) => u === verts[k][0] && v === verts[k][1] && f === (verts[k][2] & 4))) {
        matched = true
      } else seen.set(JSON.stringify(ring), [count, ...ring.flat()])
    }
  }
  if (!matched) throw Error('outline is absent from survey')
  return [seen.size, ...Array.from(seen.values()).flat()]
}

function audit(b, band, tiles, dir, wasm, binary) {
  const { id, base, verts, bounds } = b
  const row = { id, base, band }
  if (!Array.isArray(verts) || verts.length < 3 || verts.length > 512 || !Number.isInteger(base) ||
      !verts.every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isSafeInteger)) ||
      !Array.isArray(bounds) || bounds.length !== 4 || bounds.some((v, i) =>
        v !== (i < 2 ? Math.min : Math.max)(...verts.map(p => p[i % 2])))) {
    return { ...row, reason: 'invalid outline' }
  }
  if (bounds.some(n => Math.abs(n) > 10000000) || [0, 1].some(i =>
    Math.floor(bounds[i + 2] / 5) - Math.floor(bounds[i] / 5) >= 508)) return { ...row, reason: 'invalid crop' }
  const owners = []
  const { x, z, w, h, data, classes } = crop(bounds.map((v, k) => v + (k < 2 ? -10 : 10)), (i, j) => {
    const spec = tiles[`${i}_${j}`]
    const buf = checked(join(dir, spec.path), spec.sha256)
    owners.push(buf)
    return buf
  })
  const cells = Array.from({ length: w * h }, (_, i) => classes[i] & 8 ? -32768 : data.readInt16LE(i * 2))
  const input = [base, x, z, w, h, verts.length, ...verts.flat(), ...cells, ...neighbours(owners, b)].join(' ')
  const plans = JSON.parse(execFileSync(binary, [], { input, maxBuffer: 10 << 20 }))
  if (!plans.survey) return { ...row, reason: plans.reason }
  const grid = values => ({ w, h, g: Int32Array.from(values, y => y === -32768 ? OFF : y) })
  const source = grid(plans.survey)
  row.samples = source.g.filter(v => v !== OFF).length
  row.above40 = source.g.filter(v => v >= base + 400).length
  for (const mode of ['raw', 'current']) {
    const core = new WebAssembly.Instance(wasm, {}).exports
    core.bay_roofs(Number(mode === 'current'))
    for (const buf of owners) {
      const ptr = core.bay_room(buf.length)
      new Uint8Array(core.memory.buffer, ptr, buf.length).set(buf)
      if (core.bay_load() < 1) throw Error('core rejected near tile')
    }
    const g = source.g.map((y, i) => y === OFF ? OFF :
      core.feet_at((x + i % w) * 5 + 2, (z + Math.floor(i / w)) * 5 + 2) - 1)
    row[mode] = measure(source, { w, h, g }, base)
  }
  for (const method of ['podium', 'crown', 'band']) {
    const family = method === 'band' ? 'crown' : method
    const { reason, tiers, drawn, check, stable, overlap } = plans[method]
    if (reason) {
      row[method === 'band' ? 'alternate' : method] = { reason }
      continue
    }
    const fit = measure(source, grid(drawn), base)
    const report = { fit, check, stable, overlap }
    const reject = family === 'podium' ? refusal({ ...row, ...report }) : crownRefusal({ ...row, ...report })
    if (!reject) return { ...row, ...report, family, method, tiers }
    row[method === 'band' ? 'alternate' : method] = { ...report, reason: reject }
  }
  return { ...row, reason: row.crown.reason }
}

function main([binary, core, sf, census, facts, out]) {
  if (!out) throw Error('expected native binary, offline wasm, sf directory, development census, facts, existing private output directory')
  for (let d = realpathSync(out); d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, '.git'))) throw Error('keep results outside git')
  }
  const { release, splits } = json(census)
  const pin = json(join(sf, 'current.json'))
  if (pin.release !== release) throw Error('wrong release')
  const file = join(sf, pin.manifest)
  const layer = JSON.parse(checked(file, release)).levels.find(l => l.level === 0)
  if (layer.size !== 2500) throw Error('wrong tile size')
  const { rows } = json(facts)
  const bands = new Map(rows.map(([id, , band]) => [id, band]))
  if (Object.keys(splits).length !== 1 || !splits.height_dev ||
      rows.filter(r => r[2] === '40m+').length !== 78 || rows.filter(r => r[2] === '24-40m').length !== 374) {
    throw Error('unexpected development population')
  }
  const buildings = splits.height_dev.buildings
  if (rows.length !== bands.size || buildings.length !== rows.length ||
      new Set(buildings.map(b => b.id)).size !== bands.size) throw Error('inconsistent development set')
  const wasm = new WebAssembly.Module(readFileSync(core))
  const provenance = { release, ...Object.fromEntries(Object.entries({ core, binary, census, facts }).map(
    ([key, path]) => [key, createHash('sha256').update(readFileSync(path)).digest('hex')])) }
  const tiers = [], refusals = []
  for (const b of buildings) {
    if (!bands.has(b.id) || !/^[0-9a-f]{16}$/.test(b.id) || b.held_out !== false ||
        b.special !== false || b.saturated !== false) throw Error('ineligible development outline')
    const band = bands.get(b.id)
    if (band !== '40m+' && band !== '24-40m') continue
    const eave = b.facts.eave_m
    if (!Number.isFinite(eave) || (band === '40m+' ? eave < 40 : (eave < 24 || eave >= 40))) throw Error('inconsistent band')
    const row = audit(b, band, layer.tiles, dirname(file), wasm, resolve(binary))
    if (row.reason) refusals.push(row)
    else tiers.push(row)
  }
  for (const [name, records] of Object.entries({ refusals, tiers, provenance })) {
    const path = join(out, name + '.json'), tmp = path + '.' + process.pid
    writeFileSync(tmp, JSON.stringify(records) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
    if (Array.isArray(records)) console.log(name, records.length)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
