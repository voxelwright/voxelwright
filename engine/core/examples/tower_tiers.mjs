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
  const data = Buffer.alloc(w * h * 2)
  for (let j = Math.floor(z / 500); j <= Math.floor(bottom / 500); j++) {
    for (let i = Math.floor(x / 500); i <= Math.floor(right / 500); i++) {
      const buf = tile(i, j)
      const word = k => buf.readInt32LE(k * 4)
      const [g, step, n, u, v] = [word(5), word(8), word(9), word(10) / 5, word(11) / 5]
      const start = 64 + 2 * g * g
      if (word(0) !== 0x31594142 || word(1) !== i * 2500 || word(2) !== j * 2500 || word(3) !== 2500 ||
          step !== 5 || n < 500 || n > 1024 || g < 1 || g > 1024 || !Number.isInteger(u) || !Number.isInteger(v) ||
          start + 2 * n * n > buf.length) throw Error('invalid near tile')
      const a = Math.max(x, i * 500), b = Math.min(right + 1, i * 500 + 500)
      const c = Math.max(z, j * 500), d = Math.min(bottom + 1, j * 500 + 500)
      if (a < u || b > u + n || c < v || d > v + n) throw Error('incomplete owner coverage')
      for (let row = c; row < d; row++) {
        const src = start + 2 * ((row - v) * n + a - u)
        buf.copy(data, 2 * ((row - z) * w + a - x), src, src + 2 * (b - a))
      }
    }
  }
  return { x, z, w, h, data }
}

function measure(survey, grid, base) {
  const decks = decksOf(grid)
  let abs = 0, close = 0, far = 0, above40 = 0, common40 = 0
  grid.g.forEach((y, i) => {
    if (survey.g[i] === OFF) return
    const delta = Math.abs(survey.g[i] - y)
    abs += delta
    if (delta <= 10) close++
    if (delta > 50) far++
    if (y - base >= 400) {
      above40++
      if (survey.g[i] - base >= 400) common40++
    }
  })
  return { abs, close, far, above40, common40, broken: brokenOf(grid, decks),
    lost: lostOf(grid, survey), moved: movedOf(decks, decksOf(survey)).length }
}

export function refusal({ samples, above40, raw, fit, check }) {
  if (fit.close < 0.75 * samples || fit.far > 0.06 * samples) return 'poor height agreement'
  if (fit.moved) return 'major deck changed'
  const union = above40 + fit.above40 - fit.common40
  if (union > samples / 10 && fit.common40 < 0.9 * union) return 'uncertain tower outline'
  if (!check || !check[0] || check[4] < 0.75 * check[0]) return 'unstable on withheld patches'
  if (fit.abs >= raw.abs || fit.close < raw.close || fit.far > raw.far) return 'raw heights preferable'
  if (fit.broken >= raw.broken || fit.lost > raw.lost) return 'no improvement in roof form'
  // A massing proposal can still lose narrow ledges. Reject substantial
  // omissions even if the raw core missed a still larger piece.
  if (fit.lost > 0.03 * samples / 4) return 'large coherent omission'
  return null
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
  const owners = []
  const { x, z, w, h, data } = crop(bounds, (i, j) => {
    const spec = tiles[`${i}_${j}`]
    const buf = checked(join(dir, spec.path), spec.sha256)
    owners.push(buf)
    return buf
  })
  const cells = Array.from({ length: w * h }, (_, i) => data.readInt16LE(i * 2))
  const input = [base, x, z, w, h, verts.length, ...verts.flat(), ...cells].join(' ')
  const { survey, drawn, tiers, check, reason } = JSON.parse(execFileSync(binary, [], { input, maxBuffer: 5 << 20 }))
  if (!survey) return { ...row, reason }
  const core = new WebAssembly.Instance(wasm, {}).exports
  core.bay_roofs(0)
  for (const buf of owners) {
    const ptr = core.bay_room(buf.length)
    new Uint8Array(core.memory.buffer, ptr, buf.length).set(buf)
    if (core.bay_load() < 1) throw Error('core rejected near tile')
  }
  const grid = values => ({ w, h, g: Int32Array.from(values, y => y === -32768 ? OFF : y) })
  const source = grid(survey)
  const raw = { w, h, g: source.g.map((y, i) => y === OFF ? OFF :
    core.feet_at((x + i % w) * 5 + 2, (z + Math.floor(i / w)) * 5 + 2) - 1) }
  row.samples = source.g.filter(v => v !== OFF).length
  row.above40 = source.g.filter(v => v >= base + 400).length
  row.raw = measure(source, raw, base)
  if (reason) return { ...row, reason }
  row.fit = measure(source, grid(drawn), base)
  row.check = check
  const reject = refusal(row)
  return reject ? { ...row, reason: reject } : { ...row, tiers }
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
  const buildings = splits.height_dev.buildings
  if (rows.length !== bands.size || buildings.length !== rows.length ||
      new Set(buildings.map(b => b.id)).size !== bands.size) throw Error('inconsistent development set')
  const wasm = new WebAssembly.Module(readFileSync(core))
  const tiers = [], refusals = []
  for (const b of buildings) {
    if (!bands.has(b.id) || !/^[0-9a-f]{16}$/.test(b.id) || b.held_out !== false ||
        b.special !== false || b.saturated !== false) throw Error('ineligible development outline')
    const band = bands.get(b.id)
    if (band !== '40m+' && band !== '24-40m') continue
    const row = audit(b, band, layer.tiles, dirname(file), wasm, resolve(binary))
    ;(row.reason ? refusals : tiers).push(row)
  }
  for (const [name, records] of Object.entries({ refusals, tiers })) {
    const path = join(out, name + '.json'), tmp = path + '.' + process.pid
    writeFileSync(tmp, JSON.stringify(records) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
    console.log(name, records.length)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
