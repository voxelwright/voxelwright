// Offline survey for street_audit.py. Walk the same oriented, width-tagged
// curb runs as the game. Coordinates and heights are in 10 cm cells.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { kerbsBytes, kerbsOf, cityGraphs, type Kerb } from '../sf/kerbs.ts'
import { bridgesBin } from '../sf/bridges.ts'
import { placeRulesBin } from '../sf/place-rules.ts'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { CityManifest, LoadedTile } from '../sf/shapes.ts'
import type { StreetGraph } from '../sf/street-core.ts'

/** What the core says of a place on the street (`bay_street_probe`): whether steps are there, the class of what is drawn, its height in cells, and what stands on it (1 and 5: a building). */
export interface StreetProbe { steps: boolean; drawn: number; height: number; tag: number }
/** One look across a sidewalk: a point on the walk and the unit way from the curb to it, in cells, and how far the walk is over the road at each of its three points. */
export interface CurbSample {
  target: [x: number, z: number]
  normal: [x: number, z: number]
  widthCm: number
  targetOffsetsCm: number[]
  /** The walk near its back edge, where it is wide enough to have been looked at. */
  outer: { fromCurbCm: number; offsetCm: number } | null
}
/** A stretch of curb with one fault. */
export interface CurbFinding {
  /** `building`: one stands on the walk. `drop`, `bank`: it falls or climbs across its width. `road`: it is drawn as road. */
  kind: 'building' | 'drop' | 'bank' | 'road'
  metres: number
  maxAcrossCm: number
  maxOffsetCm: number
  samples: CurbSample[]
}
/** What the survey calls in the core. */
type AuditLoader = 'bay_kerbs' | 'bay_bridges' | 'world_rules_load' | 'bay_load'
type AuditCore = CoreSubset<AuditLoader | 'bay_room' | 'bay_begin' | 'bay_roofs' | 'bay_drop' | 'bay_cook' | 'bay_cooked' | 'bay_street_probe'>

// Use the kerb-adjusted class from bay_street_probe. Road paint and rails
// change the material without changing which side of the kerb is road.
const onRoad = (p: StreetProbe) => (p.drawn & 7) === 0
const insideBuilding = (p: StreetProbe) => p.tag === 1 || p.tag === 5

// A triage signal, never permission to edit. Use the road at this same
// station as datum so a long, steep climb has no effect on the test.
export function inspectCurbs(runs: readonly Kerb[], point: (x: number, z: number) => StreetProbe) {
  const summary = { total: 0, noWidth: 0, narrow: 0, noRoad: 0, stairs: 0, checked: 0 }
  const findings: CurbFinding[] = []
  for (const { pts, widths, closed } of runs) {
    let run: CurbFinding | null | undefined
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
        const at = (d: number) => point(x + nx * d, z + nz * d)
        const road = at(-16)
        if (!onRoad(road) || insideBuilding(road)) {
          summary.noRoad += step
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
        // A broad walk may only climb the bank near its back edge. Leave
        // 70 cm for the boundary and never use a building or stair as ground.
        const back = Math.min(39, widths[i] - 7)
        const edge = back > 19 ? at(back) : null
        const outer = edge && !insideBuilding(edge) && !edge.steps && !onRoad(edge)
          ? { fromCurbCm: back * 10, offsetCm: (edge.height - road.height) * 10 } : null
        const heights = outer ? [...delta, edge!.height - road.height] : delta
        const high = Math.max(...heights), low = Math.min(...heights)
        let kind: CurbFinding['kind'] | null = null
        if (walk.some(insideBuilding)) kind = 'building'
        else if (high - low > 2 && (high > 3 || low < -2)) kind = -low > high ? 'drop' : 'bank'
        else if (walk.every(onRoad)) kind = 'road'
        if (run && kind !== run.kind) flush()
        if (!kind) continue
        run ??= { kind, metres: 0, maxAcrossCm: 0, maxOffsetCm: 0, samples: [] }
        run.metres += step
        run.maxAcrossCm = Math.max(run.maxAcrossCm, (high - low) * 10)
        run.maxOffsetCm = Math.max(run.maxOffsetCm, high * 10, -low * 10)
        run.samples.push({
          target: [Math.round(x + nx * 13), Math.round(z + nz * 13)], normal: [nx, nz],
          widthCm: widths[i] * 10, targetOffsetsCm: delta.map(d => d * 10), outer,
        })
      }
    }
    flush()
  }
  return { curbMetres: summary, findings: findings.sort((a, b) => b.metres - a.metres) }
}

/** The lines of a street graph that the kerbs are made from. */
export type CurbGraph = Pick<StreetGraph, 'roads' | 'pavements' | 'crossings' | 'kerbs'>

// Legacy builds use cached kerbs. Names and width lookups can differ,
// but the release graph used for proximity must cover the same geometry.
export function sameGeometry(a: CurbGraph, b: CurbGraph) {
  const lines = (edges: readonly { id?: string; kind?: string; line: readonly unknown[] }[]) => edges.map((e) => JSON.stringify([e.id, e.kind, e.line])).sort()
  return (['roads', 'pavements', 'crossings', 'kerbs'] as const).every(field => {
    const left = lines(a[field]), right = lines(b[field])
    return left.length === right.length && left.every((line, i) => line === right[i])
  })
}

async function survey(release: string, fallback: string, core: string) {
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const manifest = readFileSync(join(release, 'manifest.json'))
  const { levels, graph }: CityManifest = JSON.parse(manifest as Buffer & string) // (JSON.parse reads a file's bytes as their text, here and below)
  const level = levels.find((l) => l.level === 0)! // every release has its finest level
  const graphs = cityGraphs(release, fallback)
  const { lidar }: { lidar: string[] } = JSON.parse(readFileSync(new URL('sf-squares.json', import.meta.url)) as Buffer & string)
  const files = readdirSync(graphs).filter(f => f.endsWith('.json'))
  if (files.length !== lidar.length || !lidar.every((s) => files.includes(s + '.json'))) throw Error('incomplete city curb survey')
  const curbSource = graphs === fallback ? 'cache' : 'release'
  const hash = createHash('sha256')
  const surveyGraphs = files.sort().map(file => {
    const bytes = readFileSync(join(graphs, file))
    const row = graph[file.slice(0, -5)]
    const g: StreetGraph = JSON.parse(bytes as Buffer & string)
    const pinned = curbSource === 'cache' ? readFileSync(join(release, row.path)) : bytes
    if (digest(pinned) !== row.sha256) throw Error('changed release graph ' + file)
    if (curbSource === 'cache' && !sameGeometry(g, JSON.parse(pinned as Buffer & string))) throw Error('curb geometry mismatch ' + file)
    hash.update(file).update(digest(bytes))
    return g
  })
  if (surveyGraphs.some(g => g.transportVersion !== surveyGraphs[0].transportVersion)) throw Error('mixed curb graphs')
  const runs = kerbsOf(surveyGraphs)
  const kerbs = kerbsBytes(runs)
  const wasm = readFileSync(core)
  // The core street_audit.py names: what this calls, by the generated core-abi.d.ts.
  const { instance: { exports: api } } = await WebAssembly.instantiate(wasm) as { module: WebAssembly.Module; instance: { exports: AuditCore } }
  function give(bytes: Uint8Array) {
    const ptr = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  }
  function load(bytes: Uint8Array, method: AuditLoader) {
    give(bytes)
    if (api[method]() < 0) throw Error('rejected ' + method)
  }
  api.bay_begin()
  api.bay_roofs(1)
  load(kerbs, 'bay_kerbs')
  load(bridgesBin(), 'bay_bridges')
  load(placeRulesBin(level.tiles), 'world_rules_load')

  const held = new Map<string, LoadedTile>()
  const visited = new Set<string>()
  function ensureTile(x: number, z: number) {
    const key = Math.floor(x / level.size) + '_' + Math.floor(z / level.size)
    if (held.has(key)) return
    const row = level.tiles[key]
    if (!row) throw Error('missing L0 tile ' + key)
    const bytes = readFileSync(join(release, row.path))
    if (digest(bytes) !== row.sha256) throw Error('changed L0 tile ' + key)
    if (held.size >= 24) {
      const [old, coords] = held.entries().next().value! // it holds 24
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

  function point(x: number, z: number): StreetProbe {
    x = Math.round(x)
    z = Math.round(z)
    ensureTile(x, z)
    const ptr = api.bay_street_probe(x, z)
    if (!ptr) throw Error('no street probe at ' + [x, z])
    const p = new Int32Array(api.memory.buffer, ptr, 8)
    if (p[0] < 0 || p[1] < 0) throw Error('no street surface at ' + [x, z])
    const PAVEMENT = 1, STEPS = 64
    return { steps: (p[0] & 7) === PAVEMENT && !!(p[0] & STEPS), drawn: p[1], height: p[2], tag: p[3] }
  }

  const measured = inspectCurbs(runs, point)
  return {
    manifest: digest(manifest), core: digest(wasm), kerbs: digest(kerbs),
    curbSource, curbGraphs: hash.digest('hex'), tiles: visited.size, ...measured,
  }
}

if (import.meta.main) console.log(JSON.stringify(await survey(...process.argv.slice(2) as [release: string, fallback: string, core: string] /* street_audit.py gives all three */)))
