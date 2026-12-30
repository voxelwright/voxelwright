// @ts-nocheck
// Bakes generated buildings (HSE1/HSX2/HSV1, core/src/houses/) into coarse BAY1 tiles (`tiles/1` at 2 m, `tiles/2` at
// 16 m), replacing surveyed building colours/heights with each generated building's own dominant wall kind, roof tint,
// and roof height, while keeping authored landmarks, tile-drawn landmarks, bridges, trees, and ground untouched and
// turning unreplaced surveyed building cells into open ground (#2580).
//
//   node engine/sf/far/coarse.ts --houses <pack> --release <dist> --out <dir> \
//     [--step 8] [--workers 2] [--whole-city | --partial]
//
// Writes only changed `.bay` tiles, their listing (`coarse.json`), and `report.json` into `--out`. Without a mode, the
// note beside the pack says whether it is the whole city; a whole-city `coarse.json` names its pack (houses.ts).
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCore, readHouseSection } from '../houses.ts'
import { placeRulesBin } from '../place-rules.ts'
import {
  COARSE_MARGIN_PAD,
  coarsenL2TileFromL1,
  loadBridgeSegments,
  processDirectCoarseTile,
  readBay1Coarse,
  writeBay1Coarse,
} from './coarse-tile.ts'
import {
  isCity,
  loadAuthoredLandmarkBoxes,
  packNote,
  parseHousePack,
  scanSpecialOutlines,
  selectProtectedSpecials,
  sha,
} from './houses-tile.ts'

export { readBay1Coarse, writeBay1Coarse }

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WASM = resolve(HERE, '../../page/core.wasm')
const DEFAULT_HEROES = resolve(HERE, '../heroes.json')
const WORKER_SCRIPT = resolve(HERE, 'coarse-worker.ts')

const expandHome = (p: string) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

/**
 * Resolves a `--release` directory (built SF dist with `sf/current.json`, or release folder with `manifest.json`)
 * into its `levels` entries (`0`, `1`, `2`), `far.ground`, release base directory, and optional `bay/bridges.bin`.
 */
export function resolveCoarseRelease(dir: string) {
  const root = expandHome(dir)
  if (!root || !existsSync(root)) throw new Error(`missing release directory: ${dir}`)
  let manifestPath: string | null = null
  let distRoot: string | null = null
  const current = join(root, 'sf', 'current.json')
  if (existsSync(current)) {
    const pointer = JSON.parse(readFileSync(current, 'utf8'))
    manifestPath = join(root, 'sf', pointer.manifest)
    distRoot = root
  } else if (existsSync(join(root, 'manifest.json'))) {
    manifestPath = join(root, 'manifest.json')
    distRoot = resolve(root, '../../..')
  } else {
    throw new Error(`${root}: expected sf/current.json or manifest.json`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const releaseDir = dirname(manifestPath)
  const levelMap = new Map((manifest.levels ?? []).map((l) => [l.level, l]))
  const bridgesPath = [join(root, 'bay', 'bridges.bin'), distRoot && join(distRoot, 'bay', 'bridges.bin')]
    .find((p) => p && existsSync(p)) ?? null
  return {
    releaseDir,
    manifestPath,
    level0: levelMap.get(0) ?? null,
    level1: levelMap.get(1) ?? null,
    level2: levelMap.get(2) ?? null,
    farGround: Array.isArray(manifest.far?.ground) ? manifest.far.ground : null,
    bridgesPath,
  }
}

function mapHousesToLevelTiles(pack, levelEntry: {} | null) {
  const map = new Map()
  if (!levelEntry?.tiles) return map
  const sz = levelEntry.size
  const margin = levelEntry.level === 2 ? 320 : 80
  const pad = margin + COARSE_MARGIN_PAD
  for (const tk of Object.keys(levelEntry.tiles)) map.set(tk, [])
  for (let i = 0; i < pack.count; i++) {
    if (!pack.valid[i]) continue
    const [b0, b1, b2, b3] = pack.spans.subarray(i * 4, i * 4 + 4)
    const tx0 = Math.floor((b0 - pad) / sz), tx1 = Math.floor((b2 + pad) / sz)
    const tz0 = Math.floor((b1 - pad) / sz), tz1 = Math.floor((b3 + pad) / sz)
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let tz = tz0; tz <= tz1; tz++) {
        const arr = map.get(`${tx}_${tz}`)
        if (arr) arr.push(i)
      }
    }
  }
  return map
}

function tilesIntersectingFarGround(levelEntry: {} | null, farGround) {
  const out = new Set<string>()
  if (!levelEntry?.tiles || !farGround?.length) return out
  const sz = levelEntry.size
  const margin = levelEntry.level === 2 ? 320 : 80
  for (const fk of farGround) {
    const [fx, fz] = fk.split('_').map(Number)
    const x0 = fx * 5000, z0 = fz * 5000, x1 = x0 + 5000 - 1, z1 = z0 + 5000 - 1
    for (let tx = Math.floor((x0 - margin) / sz); tx <= Math.floor((x1 + margin) / sz); tx++) {
      for (let tz = Math.floor((z0 - margin) / sz); tz <= Math.floor((z1 + margin) / sz); tz++) {
        const tk = `${tx}_${tz}`
        if (levelEntry.tiles[tk]) out.add(tk)
      }
    }
  }
  return out
}

function collectHouseL0Keys(pack) {
  const out = new Set<string>()
  for (let i = 0; i < pack.count; i++) {
    if (!pack.valid[i]) continue
    const b0 = pack.boxes[i * 4], b1 = pack.boxes[i * 4 + 1], b2 = pack.boxes[i * 4 + 2], b3 = pack.boxes[i * 4 + 3]
    for (let tx = Math.floor(b0 / 2500); tx <= Math.floor(b2 / 2500); tx++) {
      for (let tz = Math.floor(b1 / 2500); tz <= Math.floor(b3 / 2500); tz++) {
        out.add(`${tx}_${tz}`)
      }
    }
  }
  return out
}

async function runDirectTiles({
  level, workOrder, tileHouses, levelTiles,
  housesPathOnDisk, pack, wrl, releaseDir, outDir, step, wasmPath, workers, quiet,
  authoredLandmarks, protectedSpecials, bridgeSegments, purgeConfig, tBake0,
}) {
  const results = new Map()
  const files = new Map()
  let peakRssBytes = process.memoryUsage().rss
  const workerRss = new Map()
  const updatePeak = () => {
    let sum = process.memoryUsage().rss
    for (const r of workerRss.values()) sum += r
    if (sum > peakRssBytes) peakRssBytes = sum
  }

  if (!workOrder.length) return { results, files, peakRssBytes }

  if (workers <= 1) {
    const core = openCore(wasmPath)
    let done = 0
    for (const tk of workOrder) {
      const res = processDirectCoarseTile({
        core, wrl, pack, level, tk,
        rec: levelTiles[tk],
        houseIndices: tileHouses.get(tk) ?? [],
        releaseDir, outDir, step,
        authoredLandmarks, protectedSpecials, bridgeSegments, purgeConfig,
      })
      if (res.outBytes) {
        files.set(res.nextRec.path, res.outBytes)
        res.outBytes = null
      }
      results.set(tk, res)
      done++
      if (done % 25 === 0) updatePeak()
      if (!quiet && (done % 40 === 0 || done === workOrder.length)) {
        const sec = ((performance.now() - tBake0) / 1000).toFixed(1)
        console.log(`  far/coarse L${level}: ${done}/${workOrder.length} tiles (${sec}s, rss ${(peakRssBytes / 1048576).toFixed(0)} MiB)`)
      }
    }
    updatePeak()
    return { results, files, peakRssBytes }
  }

  let tempDir: string | null = null
  let hPath = housesPathOnDisk
  if (!hPath) {
    tempDir = mkdtempSync(join(tmpdir(), 'vw-coarse-hse-'))
    hPath = join(tempDir, 'houses.hse')
    writeFileSync(hPath, pack.buf)
  }
  try {
    const wrlBase64 = Buffer.from(wrl).toString('base64')
    const wirePurge = purgeConfig
      ? {
          mode: purgeConfig.mode,
          farGround: purgeConfig.farGroundSet ? [...purgeConfig.farGroundSet] : null,
          houseL0: purgeConfig.houseL0Set ? [...purgeConfig.houseL0Set] : null,
        }
      : null
    const nWorkers = Math.min(workers, Math.max(1, workOrder.length))
    let nextIdx = 0
    let done = 0

    await new Promise<void>((resolveDone, rejectDone) => {
      const pool: import('node:child_process').ChildProcess[] = []
      let settled = false
      const fail = (err: Error) => {
        if (settled) return
        settled = true
        for (const w of pool) try { w.kill() } catch {}
        rejectDone(err)
      }
      for (let wi = 0; wi < nWorkers; wi++) {
        const child = fork(WORKER_SCRIPT, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
        pool.push(child)
        const sendNext = () => {
          if (settled) return
          if (nextIdx < workOrder.length) {
            const tk = workOrder[nextIdx++]
            child.send({ type: 'tile', level, tk, rec: levelTiles[tk], houseIndices: tileHouses.get(tk) ?? [] })
          } else {
            child.send({ type: 'done' })
          }
        }
        child.on('message', (msg) => {
          if (settled) return
          if (msg.type === 'ready') {
            sendNext()
          } else if (msg.type === 'result') {
            if (msg.file) files.set(msg.file[0], Buffer.from(msg.file[1], 'base64'))
            results.set(msg.meta.tk, msg.meta)
            workerRss.set(wi, msg.rssBytes ?? 0)
            updatePeak()
            done++
            if (!quiet && (done % 40 === 0 || done === workOrder.length)) {
              const sec = ((performance.now() - tBake0) / 1000).toFixed(1)
              console.log(`  far/coarse L${level}: ${done}/${workOrder.length} tiles (${sec}s, peak rss ${(peakRssBytes / 1048576).toFixed(0)} MiB)`)
            }
            if (done === workOrder.length) {
              settled = true
              for (const w of pool) try { w.send({ type: 'done' }) } catch {}
              resolveDone()
            } else {
              sendNext()
            }
          } else if (msg.type === 'error') {
            fail(new Error(`coarse-worker[${wi}]: ${msg.message}`))
          }
        })
        child.on('error', fail)
        child.on('exit', (code) => {
          if (!settled && code !== 0) fail(new Error(`coarse-worker[${wi}] exited with code ${code}`))
        })
        child.send({
          type: 'init',
          wasmPath,
          wrlBase64,
          housesPath: hPath,
          releaseDir,
          outDir,
          step,
          authoredLandmarks,
          protectedSpecials,
          bridgeSegments,
          purgeConfig: wirePurge,
        })
      }
    })
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
  return { results, files, peakRssBytes }
}

/**
 * Bakes generated buildings into coarse `BAY1` tiles (`tiles/1` and `tiles/2`), writing only changed `.bay` tiles,
 * `coarse.json` (updated tile listings for levels 1 and 2), and `report.json` into `out` (when provided).
 */
export async function bakeCoarseTiles({
  houses,
  release,
  out = null,
  step = 8,
  wasmPath = DEFAULT_WASM,
  quiet = false,
  workers = null,
  wholeCity = null,
  heroesJsonPath = DEFAULT_HEROES,
  extraLandmarks = [],
  extraSpecials = [],
  bridgesPath = undefined,
}) {
  const tStart = performance.now()
  const rel = resolveCoarseRelease(release)
  const resolvedPath = typeof houses === 'string' ? expandHome(houses) : null
  const outDir = out ? expandHome(out) : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  let rawHse: NonSharedBuffer | Buffer<ArrayBufferLike> | null = null
  let isBinaryOnDisk = false
  if (resolvedPath) {
    const raw = readFileSync(resolvedPath)
    if (raw.length >= 8 && raw.subarray(0, 4).toString('latin1') === 'HSE1') {
      rawHse = raw
      isBinaryOnDisk = true
    }
  } else if (Buffer.isBuffer(houses) || houses instanceof Uint8Array) {
    const b = Buffer.isBuffer(houses) ? houses : Buffer.from(houses.buffer, houses.byteOffset, houses.byteLength)
    if (b.length >= 8 && b.subarray(0, 4).toString('latin1') === 'HSE1') rawHse = b
  }

  const wrl = placeRulesBin(rel.level0?.tiles)
  const hseBytes = rawHse ?? readHouseSection(resolvedPath ?? houses, wasmPath, wrl)
  const pack = parseHousePack(hseBytes)
  if (!pack.count) throw new Error('houses file contains 0 records')

  const note = isBinaryOnDisk ? packNote(resolvedPath, rawHse) : null
  const isWholeCity = isCity({ asked: wholeCity, note, count: rawHse ? pack.count : 0, manifestPath: rel.manifestPath })
  const clampedWorkers = Math.max(1, Math.min(2, workers ?? (isWholeCity ? 2 : 1)))

  const rawSpecials = [...scanSpecialOutlines(rel.releaseDir, rel.level0?.tiles), ...extraSpecials]
  const protectedSpecials = selectProtectedSpecials(rawSpecials, pack)
  const authoredLandmarks = [
    ...(rel.level0?.tiles ? loadAuthoredLandmarkBoxes(wasmPath, heroesJsonPath) : []),
    ...extraLandmarks,
  ]
  const bridgeSegments = loadBridgeSegments(bridgesPath !== undefined ? bridgesPath : rel.bridgesPath)

  const houseL0Set = collectHouseL0Keys(pack)
  const purgeConfig = rel.farGround?.length
    ? { mode: 'regions', farGroundSet: isWholeCity ? new Set(rel.farGround) : null, houseL0Set }
    : { mode: 'all' }

  const l1Houses = mapHousesToLevelTiles(pack, rel.level1)
  const l2Houses = mapHousesToLevelTiles(pack, rel.level2)
  const l1FarGround = isWholeCity ? tilesIntersectingFarGround(rel.level1, rel.farGround) : new Set()
  const l2FarGround = isWholeCity ? tilesIntersectingFarGround(rel.level2, rel.farGround) : new Set()

  const l1Targets = rel.level1
    ? Object.keys(rel.level1.tiles).filter((tk) => (l1Houses.get(tk)?.length ?? 0) > 0 || l1FarGround.has(tk))
    : []
  const l2Targets = rel.level2
    ? Object.keys(rel.level2.tiles).filter((tk) => (l2Houses.get(tk)?.length ?? 0) > 0 || l2FarGround.has(tk))
    : []

  // Heaviest tiles first for balanced 2-worker utilization; final listing assembly uses sorted tile keys.
  const l1Order = [...l1Targets].sort((a, b) => (l1Houses.get(b)?.length ?? 0) - (l1Houses.get(a)?.length ?? 0) || (a < b ? -1 : a > b ? 1 : 0))

  const tBake0 = performance.now()
  const l1Run = await runDirectTiles({
    level: 1,
    workOrder: l1Order,
    tileHouses: l1Houses,
    levelTiles: rel.level1?.tiles ?? {},
    housesPathOnDisk: isBinaryOnDisk ? resolvedPath : null,
    pack, wrl,
    releaseDir: rel.releaseDir,
    outDir, step, wasmPath,
    workers: clampedWorkers,
    quiet,
    authoredLandmarks, protectedSpecials, bridgeSegments, purgeConfig,
    tBake0,
  })

  const changedFiles = new Map(l1Run.files)
  const nextL1 = rel.level1 ? structuredClone(rel.level1) : null
  const nextL2 = rel.level2 ? structuredClone(rel.level2) : null
  let peakRssBytes = l1Run.peakRssBytes

  const summarize = (level: number, keys: string[], resMap, nextLevelObj: {} | null) => {
    const changedTiles: string[] = []
    let oldBytes = 0, newBytes = 0, builtCells = 0, clearedCells = 0, keptProtected = 0, glassCells = 0
    for (const tk of [...keys].sort()) {
      const r = resMap.get(tk)
      if (!r) continue
      builtCells += r.builtCells
      clearedCells += r.clearedCells
      keptProtected += r.keptProtected
      glassCells += r.glassCells
      if (r.tileChanged) {
        changedTiles.push(tk)
        oldBytes += r.oldBytes
        newBytes += r.newBytes
        if (nextLevelObj) nextLevelObj.tiles[tk] = r.nextRec
      }
    }
    return {
      level,
      totalTiles: nextLevelObj ? Object.keys(nextLevelObj.tiles).length : 0,
      scannedTiles: keys.length,
      changedTilesCount: changedTiles.length,
      changedTiles,
      oldBytes,
      newBytes,
      builtCells,
      clearedCells,
      keptProtected,
      glassCells,
    }
  }

  const l1Summary = summarize(1, l1Targets, l1Run.results, nextL1)

  // Pass 2: coarsen L2 tiles directly from the updated L1 tiles (falling back to direct house rasterization if no L1 covers a tile).
  const l2Results = new Map()
  const l2DirectFallback: string[] = []
  for (const tk of [...l2Targets].sort()) {
    const res = nextL1
      ? coarsenL2TileFromL1({
          tk,
          rec: rel.level2.tiles[tk],
          releaseDir: rel.releaseDir,
          outDir,
          l1TilesMap: nextL1.tiles,
          l1FilesMap: changedFiles,
          authoredLandmarks,
          protectedSpecials,
          bridgeSegments,
          purgeConfig,
        })
      : null
    if (res) {
      if (res.outBytes) {
        changedFiles.set(res.nextRec.path, res.outBytes)
        res.outBytes = null
      }
      l2Results.set(tk, res)
    } else {
      l2DirectFallback.push(tk)
    }
  }
  if (l2DirectFallback.length) {
    const l2Run = await runDirectTiles({
      level: 2,
      workOrder: l2DirectFallback,
      tileHouses: l2Houses,
      levelTiles: rel.level2?.tiles ?? {},
      housesPathOnDisk: isBinaryOnDisk ? resolvedPath : null,
      pack, wrl,
      releaseDir: rel.releaseDir,
      outDir, step, wasmPath,
      workers: Math.min(clampedWorkers, l2DirectFallback.length),
      quiet,
      authoredLandmarks, protectedSpecials, bridgeSegments, purgeConfig,
      tBake0,
    })
    for (const [tk, r] of l2Run.results) l2Results.set(tk, r)
    for (const [p, b] of l2Run.files) changedFiles.set(p, b)
    if (l2Run.peakRssBytes > peakRssBytes) peakRssBytes = l2Run.peakRssBytes
  }
  const l2Summary = summarize(2, l2Targets, l2Results, nextL2)
  const totalBakeMs = performance.now() - tBake0

  const listing = {
    version: 1,
    levels: [nextL1, nextL2].filter(Boolean),
    ...(isWholeCity ? { houses: sha(hseBytes) } : {}),
  }
  const report = {
    version: 1,
    mode: isWholeCity ? 'whole-city' : 'partial',
    step,
    workers: clampedWorkers,
    releaseDir: rel.releaseDir,
    buildingsCount: pack.count,
    validBuildings: pack.count - pack.skippedInvalid,
    bakeMs: Number(totalBakeMs.toFixed(1)),
    totalMs: Number((performance.now() - tStart).toFixed(1)),
    peakRssMB: Number((peakRssBytes / 1048576).toFixed(1)),
    protectedLandmarks: authoredLandmarks.length,
    protectedSpecials: protectedSpecials.map((s) => s.name),
    bridgeSegments: bridgeSegments.length,
    levels: [l1Summary, l2Summary],
    changedTilesTotal: l1Summary.changedTilesCount + l2Summary.changedTilesCount,
    oldBytesTotal: l1Summary.oldBytes + l2Summary.oldBytes,
    newBytesTotal: l1Summary.newBytes + l2Summary.newBytes,
  }

  if (outDir) {
    writeFileSync(join(outDir, 'coarse.json'), JSON.stringify(listing))
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  }

  if (!quiet) {
    const mb = (n: number) => (n / 1e6).toFixed(1)
    console.log(`far/coarse [${report.mode}]: ${report.validBuildings} buildings baked in ${(report.totalMs / 1000).toFixed(1)} s (${clampedWorkers} worker${clampedWorkers > 1 ? 's' : ''}, peak RSS ${report.peakRssMB} MiB)`)
    for (const s of report.levels) {
      console.log(`  level ${s.level}: ${s.changedTilesCount}/${s.totalTiles} tiles changed (${mb(s.oldBytes)} -> ${mb(s.newBytes)} MB), built=${s.builtCells} (glass=${s.glassCells}), cleared=${s.clearedCells}, protected=${s.keptProtected}`)
    }
  }

  return { listing, files: changedFiles, report }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  const arg = (name: string, fallback = null) => {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
  }
  const has = (flag: string) => process.argv.includes(flag)
  const houses = arg('houses'), release = arg('release'), out = arg('out')
  const step = Number(arg('step', '8'))
  const wasmPath = arg('wasm', DEFAULT_WASM)
  const workers = arg('workers', null) !== null ? Number(arg('workers')) : null
  const wholeCity = has('--whole-city') ? true : has('--partial') ? false : null
  if (!houses || !release || !out) {
    console.error('usage: node engine/sf/far/coarse.ts --houses <file.hse|records.json> --release <dir> --out <dir> [--step 8] [--workers 2] [--whole-city|--partial]')
    process.exit(2)
  }
  await bakeCoarseTiles({ houses, release, out, step, wasmPath, wholeCity, workers })
}
