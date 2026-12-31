// Programmatic detector for recurring SF city-geometry regressions caught in playtesting:
//   1. Enclosed road/sidewalk/plaza DEM sinkholes (while leaving open road tunnels untouched)
//   2. Floating 6-disconnected WOOD/LEAVES components (e.g. clipped palm fronds or severed trunks)
//   3. Sheer > 2.0 m vertical ROOFING curtains on non-pitched stepped setbacks
//   4. Sloped-street diagonal storefronts/awnings climbing across windows (`y - ground > 4.4 m` or ramping across floors)
//   5. Missing sidewalks along unkerbed wide streets (e.g. 7th St / 30 7th St, #901)
//
//   node sf/check-spots.ts [--dist dist-sf] [--wasm page/core.wasm] [--tiles k1,k2,...] [--all]
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { ReleaseManifest, ReleasePointer } from './place-rules.ts'
import type { Ends, Point } from './road-surface.ts'
import type { ClassGrid, CoreFile } from './shapes.ts'

const here = new URL('..', import.meta.url).pathname
const arg = <T extends string | null>(name: string, fallback: T): string | T => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const dist = resolve(here, arg('dist', 'dist-sf'))
const wasmPath = resolve(here, arg('wasm', 'page/core.wasm'))
const scanAll = process.argv.includes('--all')

const ROAD = 0, PAVEMENT = 1, WATER_HERE = 5, YARD = 6, BUILT = 16, STEPS = 64
const ASPHALT = 6, CONCRETE = 7, WOOD = 10, GLASS = 11, LEAVES = 13, ROOFING = 14
const DEFAULT_TILES = ['207_273', '208_271', '209_271', '210_269', '209_266', '207_265', '209_265', '213_267']
const TILE_ARG = arg('tiles', null)?.split(',').filter(Boolean) ?? null

const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest: ReleaseManifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)!
const size = level0.size

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(wasmPath)))).exports as unknown as CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
for (const fn of ['bay_begin', 'bay_room', 'bay_load', 'ground_at', 'world_kind'] satisfies (keyof CoreExports)[]) {
  if (!api[fn]) throw Error(`${wasmPath} missing ${fn}: npm --prefix engine run core`)
}
const give = (bytes: Uint8Array, call: () => number, what: string) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} failed to load into core`)
}
api.bay_begin()
const bay = join(dist, 'bay')
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]] satisfies CoreFile[]) {
  if (existsSync(join(bay, file))) give(readFileSync(join(bay, file)), call, file)
}

const tileKeys = TILE_ARG ?? (scanAll ? Object.keys(level0.tiles).sort() : DEFAULT_TILES.filter((k) => level0.tiles[k]))
/** A loaded tile. `buildings` are the first vertex and the count of each, `verts` are x, z and the flags of the edge from there. */
interface Tile extends ClassGrid { key: string; gstep: number; gw: number; gx0: number; gz0: number; buildings: number[][]; verts: number[][] }
const tiles = new Map<string, Tile>()
for (const key of tileKeys) {
  if (!level0.tiles[key]) continue
  const bytes = readFileSync(join(release, level0.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  const [gstep, gw, gx0, gz0, tstep, tw, tx0, tz0] = [h[4], h[5], h[6], h[7], h[8], h[9], h[10], h[11]]
  const offG = 64
  const offT = offG + gw * gw * 2
  const offC = offT + tw * tw * 2
  const [nb, nv, nt, flags] = [h[12], h[13], h[14], h[15]]
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offB = offC + tw * tw * 2 + (flags & 1 ? tw * tw * 2 : 0)
  const buildings: number[][] = []
  for (let i = 0; i < nb; i++) {
    buildings.push([dv.getInt32(offB + i * 24, true), dv.getInt32(offB + i * 24 + 4, true)])
  }
  offB += nb * 24
  const verts: number[][] = []
  for (let i = 0; i < nv; i++) {
    verts.push([dv.getInt32(offB + i * 12, true), dv.getInt32(offB + i * 12 + 4, true), dv.getInt32(offB + i * 12 + 8, true)])
  }
  tiles.set(key, {
    key, gstep, gw, gx0, gz0, tstep, tw, tx0, tz0,
    cls: new Uint8Array(bytes.buffer, bytes.byteOffset + offC, tw * tw),
    buildings, verts,
  })
}

const failures: string[] = []
const t0 = Date.now()

// 1. Enclosed street/plaza/sidewalk DEM sinkholes (>= 1.0 m deep crater enclosed on all 4 axes within 14 m)
{
  const isStreet = (c: number) => (c & BUILT) === 0 && ((c & 7) === ROAD || (c & 7) === PAVEMENT)
  const isPitFill = (c: number) => (c & BUILT) === 0 && ((c & 7) === ROAD || (c & 7) === PAVEMENT || (c & 7) === 2 || (c & 7) === YARD)
  const AXES = [[1, 0], [0, 1], [1, 1], [1, -1]]
  const sinkholes = new Map<string, { drop: number; at: number[]; rim: number }>() // 40 m cluster -> { maxDrop, at }

  for (const t of tiles.values()) {
    const [ti, tj] = t.key.split('_').map(Number)
    const x0 = ti * size, z0 = tj * size
    const nGrid = Math.floor(size / t.gstep)
    const gGrid = new Int16Array(nGrid * nGrid)
    const cGrid = new Uint8Array(nGrid * nGrid)
    for (let gj = 0; gj < nGrid; gj++) {
      const z = z0 + gj * t.gstep
      const tjIdx = Math.floor((z - t.tz0) / t.tstep)
      for (let gi = 0; gi < nGrid; gi++) {
        const x = x0 + gi * t.gstep
        const tiIdx = Math.floor((x - t.tx0) / t.tstep)
        gGrid[gj * nGrid + gi] = api.ground_at(x, z)
        cGrid[gj * nGrid + gi] = (tiIdx >= 0 && tjIdx >= 0 && tiIdx < t.tw && tjIdx < t.tw)
          ? t.cls[tjIdx * t.tw + tiIdx] : 2
      }
    }

    for (let gj = 14; gj < nGrid - 14; gj++) {
      for (let gi = 14; gi < nGrid - 14; gi++) {
        const k = gj * nGrid + gi
        const cur = gGrid[k], c = cGrid[k]
        if (cur <= 5 || !isPitFill(c)) continue
        let bn = 0, streetAxes = 0, maxRim = 0
        const targets: number[] = []
        for (const [dx, dy] of AXES) {
          const scan = (sx: number, sy: number): [height: number, steps: number, rim: number, street: boolean] | null => {
            let bestH = -32768, bestD = 1, street = false, rim = 0, prev = cur
            for (let d = 1; d <= 14; d++) {
              const nk = (gj + sy * d) * nGrid + (gi + sx * d)
              const nc = cGrid[nk], nv = gGrid[nk]
              if ((nc & 7) === WATER_HERE || nv <= 5) return null
              if (!isPitFill(nc) || (nc & STEPS) !== 0) continue
              const jump = nv - prev
              const chord = ((nv - cur) * 10) / d
              const eff = (chord >= 25 && nv - cur >= 8) ? Math.max(jump, 7) : jump
              if (eff > rim) rim = eff
              prev = nv
              if (isStreet(nc) && nv > cur + 5) street = true
              if (nv > bestH) { bestH = nv; bestD = d }
            }
            return bestH > cur + 5 ? [bestH, bestD, rim, street] : null
          }
          const pos = scan(dx, dy), neg = scan(-dx, -dy)
          if (!pos || !neg) break
          targets.push(((pos[0] * neg[1] + neg[0] * pos[1]) / (pos[1] + neg[1])) | 0)
          bn++
          if (pos[3] || neg[3]) streetAxes++
          maxRim = Math.max(maxRim, Math.min(pos[2], neg[2]))
        }
        if (bn === 4 && streetAxes >= 3 && maxRim >= 7) {
          targets.sort((a, b) => a - b)
          const fill = (targets[1] + targets[2]) >> 1
          const drop = fill - cur
          if (drop >= 10) {
            const x = x0 + gi * t.gstep, z = z0 + gj * t.gstep
            const ck = `${Math.floor(x / 400)}_${Math.floor(z / 400)}`
            const prev = sinkholes.get(ck)
            if (!prev || drop > prev.drop) sinkholes.set(ck, { drop, at: [x, cur, z], rim: fill })
          }
        }
      }
    }
  }
  if (sinkholes.size) {
    for (const s of [...sinkholes.values()].sort((a, b) => b.drop - a.drop).slice(0, 10)) {
      failures.push(`sinkhole: ${(s.drop / 10).toFixed(1)} m drop at [${s.at.join(',')}] (rim=${s.rim})`)
    }
  }
  if (tiles.has('209_265')) {
    const gTun = api.ground_at(525000, 664640)
    if (gTun >= 0) failures.push(`tunnel filled: Broadway Tunnel [525000,664640] ground=${gTun} (expected < 0)`)
  }
  console.log(`(1) sinkholes (${tileKeys.length} tiles): ${sinkholes.size} clusters`)
}

// 2. Floating 6-disconnected WOOD/LEAVES components (Market St palm corridor)
if (tiles.has('209_271')) {
  const cx = 523085, cz = 677793, R = 250, y0 = 60, y1 = 360
  const W = R * 2 + 1, H = y1 - y0 + 1
  const solid = new Uint8Array(W * W * H)
  const isVeg = new Uint8Array(W * W * H)
  for (let dz = -R; dz <= R; dz++) {
    for (let dx = -R; dx <= R; dx++) {
      const x = cx + dx, z = cz + dz
      const g = api.ground_at(x, z)
      for (let y = Math.max(y0, g); y <= y1; y++) {
        const k = api.world_kind(x, y, z)
        if (k === 0) continue
        const mat = k & 15
        const idx = ((y - y0) * W + (dz + R)) * W + (dx + R)
        solid[idx] = 1
        if (mat === WOOD || mat === LEAVES) isVeg[idx] = 1
      }
    }
  }
  const vis = new Uint8Array(solid.length)
  const q = new Int32Array(solid.length)
  let qt = 0
  for (let dz = -R; dz <= R; dz++) {
    for (let dx = -R; dx <= R; dx++) {
      const x = cx + dx, z = cz + dz
      const g = api.ground_at(x, z)
      for (let y = Math.max(y0, g); y <= Math.min(y1, g + 1); y++) {
        const idx = ((y - y0) * W + (dz + R)) * W + (dx + R)
        if (solid[idx] && !vis[idx]) { vis[idx] = 1; q[qt++] = idx }
      }
    }
  }
  let qh = 0
  while (qh < qt) {
    const cur = q[qh++]
    const dy = (cur / (W * W)) | 0, rem = cur % (W * W), dz = (rem / W) | 0, dx = rem % W
    if (dx > 0 && solid[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; q[qt++] = cur - 1 }
    if (dx + 1 < W && solid[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; q[qt++] = cur + 1 }
    if (dz > 0 && solid[cur - W] && !vis[cur - W]) { vis[cur - W] = 1; q[qt++] = cur - W }
    if (dz + 1 < W && solid[cur + W] && !vis[cur + W]) { vis[cur + W] = 1; q[qt++] = cur + W }
    if (dy > 0 && solid[cur - W * W] && !vis[cur - W * W]) { vis[cur - W * W] = 1; q[qt++] = cur - W * W }
    if (dy + 1 < H && solid[cur + W * W] && !vis[cur + W * W]) { vis[cur + W * W] = 1; q[qt++] = cur + W * W }
  }
  let vegComps = 0, vegCells = 0
  for (let idx = 0; idx < solid.length; idx++) {
    if (!isVeg[idx] || vis[idx]) continue
    let cnt = 0, ch = 0, ct = 0
    q[ct++] = idx; vis[idx] = 1
    let sy = 0, sx = 0, sz = 0
    while (ch < ct) {
      const cur = q[ch++]
      cnt++
      const dy = (cur / (W * W)) | 0, rem = cur % (W * W), dz = (rem / W) | 0, dx = rem % W
      sy += y0 + dy; sx += cx + dx - R; sz += cz + dz - R
      if (dx > 0 && solid[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; q[ct++] = cur - 1 }
      if (dx + 1 < W && solid[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; q[ct++] = cur + 1 }
      if (dz > 0 && solid[cur - W] && !vis[cur - W]) { vis[cur - W] = 1; q[ct++] = cur - W }
      if (dz + 1 < W && solid[cur + W] && !vis[cur + W]) { vis[cur + W] = 1; q[ct++] = cur + W }
      if (dy > 0 && solid[cur - W * W] && !vis[cur - W * W]) { vis[cur - W * W] = 1; q[ct++] = cur - W * W }
      if (dy + 1 < H && solid[cur + W * W] && !vis[cur + W * W]) { vis[cur + W * W] = 1; q[ct++] = cur + W * W }
    }
    vegComps++; vegCells += cnt
    if (cnt >= 2) failures.push(`floating veg: ${cnt} cells near [${Math.round(sx / cnt)},${Math.round(sy / cnt)},${Math.round(sz / cnt)}]`)
  }
  console.log(`(2) Market St floating WOOD/LEAVES: ${vegComps} components (${vegCells} cells)`)
}

// 3. Sheer > 2.0 m vertical ROOFING curtains on stepped building setbacks (800 Kearny St bldg 114 corridor)
if (tiles.has('209_266')) {
  let maxCurtain = 0, curtainAt: number[] | null = null, thickCols = 0
  for (let z = 667200; z <= 667400; z += 4) {
    for (let x = 524100; x <= 524650; x += 4) {
      const g = api.ground_at(x, z)
      let run = 0
      for (let y = g + 1; y <= g + 350; y++) {
        if ((api.world_kind(x, y, z) & 15) === ROOFING) {
          run++
          if (run > maxCurtain) { maxCurtain = run; curtainAt = [x, y, z] }
        } else {
          if (run > 20) thickCols++
          run = 0
        }
      }
      if (run > 20) thickCols++
    }
  }
  if (thickCols > 0) failures.push(`roof curtain: ${thickCols} cols with >2.0 m vertical ROOFING (max=${(maxCurtain / 10).toFixed(1)} m at [${curtainAt}])`)
  console.log(`(3) Kearny setback ROOFING curtain: max=${(maxCurtain / 10).toFixed(1)} m, >2.0 m cols=${thickCols}`)
}

// 4. Sloped-street awnings dragging diagonally across floor levels or climbing > 4.4 m above ground (721 Green St)
if (tiles.has('207_265')) {
  let highAwnings = 0, maxRelY = 0, maxAt: number[] | null = null
  let minBeltY = 9999, maxBeltY = -1
  for (let x = 518536; x <= 518566; x++) {
    const z = 662817
    const g = api.ground_at(x, z)
    if (api.world_kind(x, g + 5, z) !== 0) continue // sidewalk overhang column only
    for (let y = g + 22; y <= g + 48; y++) {
      const k = api.world_kind(x, y, z)
      const col = k >> 8
      if (k !== 0 && (k & 15) !== GLASS && col !== 1) {
        if (y - g > 44) {
          highAwnings++
          if (y - g > maxRelY) { maxRelY = y - g; maxAt = [x, y, z, g] }
        } else {
          if (y < minBeltY) minBeltY = y
          if (y > maxBeltY) maxBeltY = y
        }
      }
    }
  }
  const beltSpread = maxBeltY >= minBeltY ? maxBeltY - minBeltY : 0
  if (highAwnings > 0) failures.push(`sloped awning: ${highAwnings} cols above +4.4 m ceiling (max +${(maxRelY / 10).toFixed(1)} m at [${maxAt}])`)
  if (beltSpread > 3) failures.push(`sloped awning diagonal: y=${minBeltY}..${maxBeltY} (spread=${beltSpread} dm along 3 m sloped facade)`)
  console.log(`(4) Green St sloped awning check: highHits=${highAwnings}, beltSpread=${beltSpread} dm (${((Date.now() - t0) / 1000).toFixed(2)}s)`)
}

// 5. The Embarcadero near Steuart St / Ferry Building (#899): no inverted-kerb concrete wall inside NB lanes,
//    no stranded asphalt bleed past the waterfront kerb, and no inverted-kerb asphalt moat inside Harry Bridges Plaza.
if (tiles.has('213_267')) {
  const mat = (x: number, z: number) => api.world_kind(x, api.ground_at(x, z), z) & 15
  // NB Embarcadero across z=667538 (sf/2134_2670): lanes, painted strip and bike path in [533755..533905] must be ASPHALT;
  // the promenade [533945..533990] must not be. The aerial picture and the laser's reflection show both edges (#2418):
  // the picture, at half a metre a pixel, has the seam between them at 533940.
  let nbConcrete = 0, promenadeAsphalt = 0
  for (let x = 533755; x <= 533905; x++) if (mat(x, 667538) === CONCRETE) nbConcrete++
  for (let x = 533945; x <= 533990; x++) if (mat(x, 667538) === ASPHALT) promenadeAsphalt++
  if (nbConcrete > 0) failures.push(`Embarcadero NB concrete gap: ${nbConcrete} CONCRETE cells in [533755..533905, 667538]`)
  if (promenadeAsphalt > 0) failures.push(`Embarcadero promenade asphalt bleed: ${promenadeAsphalt} ASPHALT cells in [533945..533990, 667538]`)
  // SB Embarcadero & Harry Bridges Plaza across z=667586 (sf/2133_2670): plaza [533352..533385] must have zero ASPHALT moat, SB lanes [533180..533342] zero CONCRETE shelves.
  let sbConcrete = 0, plazaAsphalt = 0
  for (let x = 533180; x <= 533342; x++) if (mat(x, 667586) === CONCRETE) sbConcrete++
  for (let x = 533352; x <= 533385; x++) if (mat(x, 667586) === ASPHALT) plazaAsphalt++
  if (sbConcrete > 0) failures.push(`Embarcadero SB concrete shelf: ${sbConcrete} CONCRETE cells in [533180..533342, 667586]`)
  if (plazaAsphalt > 0) failures.push(`Harry Bridges Plaza asphalt moat: ${plazaAsphalt} ASPHALT cells in [533352..533385, 667586]`)
  // Also check NB Embarcadero across z=667586 [533790..533850] has zero CONCRETE wall inside lanes
  let nbConcrete586 = 0
  for (let x = 533790; x <= 533850; x++) if (mat(x, 667586) === CONCRETE) nbConcrete586++
  if (nbConcrete586 > 0) failures.push(`Embarcadero NB concrete wall: ${nbConcrete586} CONCRETE cells in [533790..533850, 667586]`)
  console.log(`(5) Embarcadero kerbs & carriageway: nbConcrete=${nbConcrete}/${nbConcrete586}, promenadeAsphalt=${promenadeAsphalt}, sbConcrete=${sbConcrete}, plazaAsphalt=${plazaAsphalt}`)
}

// 6. Missing sidewalks along unkerbed wide streets (e.g. west side of 7th St at 30 7th St, #901)
{
  const kgrid = new Map<string, Ends[]>()
  const BUCKET = 200
  const kerbsPath = join(bay, 'kerbs.bin')
  if (existsSync(kerbsPath)) {
    const kb = readFileSync(kerbsPath)
    const dv = new DataView(kb.buffer, kb.byteOffset, kb.byteLength)
    if (kb.length >= 16 && dv.getInt32(0, true) === 0x4252454b) {
      const nPolys = dv.getInt32(8, true)
      let off = 16
      for (let p = 0; p < nPolys; p++) {
        const fl = dv.getUint32(off, true); off += 4
        const closed = (fl >>> 31) !== 0, m = fl & 0x7fffffff
        let x = dv.getInt32(off, true), z = dv.getInt32(off + 4, true); off += 8
        const pts: Point[] = [[x * 0.25, z * 0.25]]
        for (let i = 1; i < m; i++) {
          x += dv.getInt16(off, true); z += dv.getInt16(off + 2, true); off += 4
          pts.push([x * 0.25, z * 0.25])
        }
        if (closed && pts.length >= 2) pts.push(pts[0])
        for (let i = 0; i + 1 < pts.length; i++) {
          const [ax, az] = pts[i], [bx, bz] = pts[i + 1]
          for (let gx = Math.floor(Math.min(ax, bx) / BUCKET); gx <= Math.floor(Math.max(ax, bx) / BUCKET); gx++) {
            for (let gz = Math.floor(Math.min(az, bz) / BUCKET); gz <= Math.floor(Math.max(az, bz) / BUCKET); gz++) {
              const k = `${gx}_${gz}`
              let list = kgrid.get(k)
              if (!list) kgrid.set(k, (list = []))
              list.push([ax, az, bx, bz])
            }
          }
        }
      }
    }
  }
  const hasKerbNear = (px: number, pz: number, maxD: number) => {
    const gx = Math.floor(px / BUCKET), gz = Math.floor(pz / BUCKET), max2 = maxD * maxD
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      for (const [ax, az, bx, bz] of kgrid.get(`${gx + dx}_${gz + dz}`) ?? []) {
        const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2)) : 0
        const d2 = (px - (ax + vx * t)) ** 2 + (pz - (az + vz * t)) ** 2
        if (d2 <= max2) return true
      }
    }
    return false
  }
  const surfaceAt = (x: number, z: number): [material: number, open: boolean] => {
    const g = api.ground_at(x, z)
    return [api.world_kind(x, g, z) & 15, api.world_kind(x, g + 5, z) === 0]
  }

  let zeroSidewalks = 0
  for (const t of tiles.values()) {
    const [ti, tj] = t.key.split('_').map(Number)
    const x0 = ti * size, z0 = tj * size
    for (const [first, count] of t.buildings) {
      for (let i = 0; i < count; ) {
        let j = i
        while (j < count && (t.verts[first + j][2] & 4) === 0 && j + 1 < count) j++
        const ring = t.verts.slice(first + i, first + j + 1)
        let area = 0
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k], c = ring[(k + 1) % ring.length]
          area += a[0] * c[1] - c[0] * a[1]
        }
        const sgn = area > 0 ? 1 : -1
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k], c = ring[(k + 1) % ring.length]
          if ((a[2] & 2) === 0) continue
          const dx = c[0] - a[0], dz = c[1] - a[1], len = Math.hypot(dx, dz)
          if (len < 50) continue
          const nx = (dz / len) * sgn, nz = (-dx / len) * sgn
          const mx = (a[0] + c[0]) * 0.5, mz = (a[1] + c[1]) * 0.5
          if (mx < x0 + 10 || mx >= x0 + size - 10 || mz < z0 + 10 || mz >= z0 + size - 10) continue
          const [m8, open8] = surfaceAt(Math.round(mx + nx * 8), Math.round(mz + nz * 8))
          const [m12, open12] = surfaceAt(Math.round(mx + nx * 12), Math.round(mz + nz * 12))
          if ((m8 === ASPHALT || m12 === ASPHALT) && !hasKerbNear(mx + nx * 8, mz + nz * 8, 25)) {
            let rSpan = 0
            for (let d = 8; d <= 250; d += 5) {
              const [md] = surfaceAt(Math.round(mx + nx * d), Math.round(mz + nz * d))
              if (md === ASPHALT) rSpan = d
              else if (rSpan > 0) break
            }
            if (rSpan >= 115) {
              zeroSidewalks++
              failures.push(`zero sidewalk: unkerbed ${(rSpan / 10).toFixed(1)} m road at [${Math.round(mx)},${Math.round(mz)}] (m8=${m8} open8=${open8}, m12=${m12} open12=${open12})`)
            }
          }
        }
        i = j + 1
      }
    }
  }
  if (tiles.has('207_273')) {
    for (const [label, xWall, z] of [['6-26 7th St', 517655, 684266], ['30 7th St', 517687, 684315]] satisfies [label: string, xWall: number, z: number][]) {
      let clearConcr = 0
      for (let d = 6; d <= 28; d++) {
        const [mat, open] = surfaceAt(xWall + d, z)
        if (mat === CONCRETE && open) clearConcr++
        else if (mat === ASPHALT) break
      }
      if (clearConcr < 15) {
        failures.push(`30 7th St sidewalk: ${label} at [${xWall},${z}] has only ${(clearConcr / 10).toFixed(1)} m walkable CONCRETE before ASPHALT (expected >= 1.5 m)`)
      }
    }
  }
  console.log(`(6) Unkerbed wide-street sidewalks (${tileKeys.length} tiles): ${zeroSidewalks} missing (${((Date.now() - t0) / 1000).toFixed(2)}s)`)
}

if (failures.length) {
  console.error(`FAIL (${failures.length}):`)
  for (const f of failures) console.error(`  ${f}`)
  process.exit(1)
}
console.log(`pass: release ${pointer.release.slice(0, 12)}, 0 F8-spot regressions (${((Date.now() - t0) / 1000).toFixed(2)}s)`)
