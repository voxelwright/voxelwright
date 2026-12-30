// @ts-nocheck
// Child worker process for parallel whole-city far-tile baking (`sf/far/houses.ts`, #2580).
// Holds one `core.wasm` instance and the compact house pack, processes one tile at a time with bounded memory,
// writes changed `.far` files directly to `outDir`, and returns only lightweight JSON tile metadata.
import { readFileSync } from 'node:fs'
import { openCore } from '../houses.ts'
import { loadGroundSurveys } from './ground-tile.ts'
import { parseHousePack, processWholeCityTile } from './houses-tile.ts'

let state = null

process.on('message', (msg) => {
  try {
    if (msg.type === 'init') {
      const core = openCore(msg.wasmPath)
      const wrl = Buffer.from(msg.wrlBase64, 'base64')
      const pack = parseHousePack(readFileSync(msg.housesPath))
      const surveys = loadGroundSurveys(core, msg.releaseDir, msg.heroesJsonPath ?? null)
      state = {
        core,
        wrl,
        pack,
        surveys,
        releaseDir: msg.releaseDir,
        outDir: msg.outDir,
        step: msg.step,
        protectedSpecials: msg.protectedSpecials,
        authoredLandmarks: msg.authoredLandmarks,
        brotliQuality: msg.brotliQuality,
        tiles0: msg.tiles0 ?? null,
      }
      process.send({ type: 'ready' })
      return
    }
    if (msg.type === 'tile') {
      const res = processWholeCityTile({
        ...state,
        tk: msg.tk,
        houseIndices: msg.houseIndices,
        oldRecs: msg.oldRecs,
      })
      const files = res.outFiles
        ? [...res.outFiles.entries()].map(([p, b]) => [p, Buffer.from(b).toString('base64')])
        : null
      const { outFiles: _, ...meta } = res
      process.send({ type: 'result', meta, files, rssBytes: process.memoryUsage().rss })
      return
    }
    if (msg.type === 'done') {
      process.exit(0)
    }
  } catch (err) {
    process.send({ type: 'error', message: err?.stack ?? String(err) })
    process.exit(1)
  }
})
