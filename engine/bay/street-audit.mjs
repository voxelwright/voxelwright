// Offline survey for street_audit.py. Walk the same oriented, width-tagged
// curb runs as the game. Coordinates and heights are in 10 cm cells.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { kerbsBytes, kerbsIn, cityGraphs } from '../sf/kerbs.mjs'
import { bridgesBin } from '../sf/bridges.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

// A triage signal, never permission to edit. Use the road at this same
// station as datum so a long, steep climb has no effect on the test.
export function inspectCurbs(runs, point) {
  const summary = { total: 0, noWidth: 0, narrow: 0, noAsphalt: 0, stairs: 0, checked: 0 }
  const findings = []
  for (const { pts, widths, closed } of runs) {
    let run
    function flush() {
      if (run && run.metres >= 4) findings.push(run)
      run = null
    }
    for (let i = 0; i < pts.length - (closed ? 0 : 1); i++) {
      const [ax, az] = pts[i], [bx, bz] = pts[(i + 1) % pts.length]
      const metres = Math.hypot(bx - ax, bz - az) / 40
      if (!metres) continue
      summary.total += metres
      if (widths[i] < 20) {
        summary[widths[i] ? 'narrow' : 'noWidth'] += metres
        flush()
        continue
      }
      const nx = (az - bz) / (40 * metres), nz = (bx - ax) / (40 * metres)
      const n = Math.ceil(metres), step = metres / n
      for (let j = 0; j < n; j++) {
        const t = (j + 0.5) / n
        const x = (ax + (bx - ax) * t) / 4, z = (az + (bz - az) * t) / 4
        const at = d => point(x + nx * d, z + nz * d)
        const road = at(-16)
        if (road.material !== 6) {
          summary.noAsphalt += step
          flush()
          continue
        }
        const walk = [at(7), at(13), at(19)]
        if (walk.some(p => p.steps)) {
          summary.stairs += step
          flush()
          continue
        }
        summary.checked += step
        const delta = walk.map(p => p.height - road.height)
        const high = Math.max(...delta), low = Math.min(...delta)
        const kind = high - low > 2 && (high > 3 || low < -2) ? 'bank'
          : walk.every(p => p.material === 6) ? 'asphalt' : null
        if (run && kind !== run.kind) flush()
        if (!kind) continue
        run ??= { kind, metres: 0, maxAcrossCm: 0, maxOffsetCm: 0, samples: [] }
        run.metres += step
        run.maxAcrossCm = Math.max(run.maxAcrossCm, (high - low) * 10)
        run.maxOffsetCm = Math.max(run.maxOffsetCm, high * 10, -low * 10)
        run.samples.push({
          target: [Math.round(x + nx * 13), Math.round(z + nz * 13)], normal: [nx, nz],
          widthCm: widths[i] * 10, targetOffsetsCm: delta.map(d => d * 10),
        })
      }
    }
    flush()
  }
  return { curbMetres: summary, findings: findings.sort((a, b) => b.metres - a.metres) }
}

async function survey(release, fallback, core) {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const manifest = readFileSync(join(release, 'manifest.json'))
  const level = JSON.parse(manifest).levels.find(l => l.level === 0)
  const graphs = cityGraphs(release, fallback)
  const { lidar } = JSON.parse(readFileSync(new URL('sf-squares.json', import.meta.url)))
  const files = readdirSync(graphs).filter(f => f.endsWith('.json'))
  if (files.length !== lidar.length || !lidar.every(s => files.includes(s + '.json'))) throw Error('incomplete city curb survey')
  const runs = kerbsIn(graphs)
  const kerbs = kerbsBytes(runs)
  const wasm = readFileSync(core)
  const { instance: { exports: api } } = await WebAssembly.instantiate(wasm)
  function give(bytes) {
    const ptr = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  }
  function load(bytes, method) {
    give(bytes)
    if (api[method]() < 0) throw Error('rejected ' + method)
  }
  api.bay_begin()
  api.bay_style(1)
  api.bay_roofs(1)
  load(kerbs, 'bay_kerbs')
  load(bridgesBin(), 'bay_bridges')
  load(placeRulesBin(level.tiles), 'world_rules_load')

  const held = new Map()
  const visited = new Set()
  function ensureTile(x, z) {
    const key = Math.floor(x / level.size) + '_' + Math.floor(z / level.size)
    if (held.has(key)) return
    const row = level.tiles[key]
    if (!row) throw Error('missing L0 tile ' + key)
    const bytes = readFileSync(join(release, row.path))
    if (digest(bytes) !== row.sha256) throw Error('changed L0 tile ' + key)
    if (held.size >= 24) {
      const [old, coords] = held.entries().next().value
      api.bay_drop(...coords)
      held.delete(old)
    }
    const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
    if (h[3] !== level.size || h[4] !== 10 || h[1] / level.size + '_' + h[2] / level.size !== key) throw Error('bad L0 header ' + key)
    give(bytes)
    const size = api.bay_cook(1)
    if (size <= 0) throw Error('cannot cook ' + key)
    load(new Uint8Array(api.memory.buffer, api.bay_cooked(), size).slice(), 'bay_load')
    held.set(key, [h[6], h[7], h[4]])
    visited.add(key)
  }

  function point(x, z) {
    x = Math.round(x)
    z = Math.round(z)
    ensureTile(x, z)
    const ptr = api.bay_street_probe(x, z)
    const p = new Int32Array(api.memory.buffer, ptr, 8)
    if (!ptr || p[0] < 0) throw Error('no street surface at ' + [x, z])
    const PAVEMENT = 1, STEPS = 64
    return { steps: (p[0] & 7) === PAVEMENT && !!(p[0] & STEPS), height: p[2], material: p[7] & 15 }
  }

  const measured = inspectCurbs(runs, point)
  return {
    manifest: digest(manifest), core: digest(wasm), kerbs: digest(kerbs),
    tiles: visited.size, ...measured,
  }
}

if (import.meta.main) console.log(JSON.stringify(await survey(...process.argv.slice(2))))
