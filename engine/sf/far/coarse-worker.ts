// @ts-nocheck
// Child worker process for parallel coarse BAY1 tile baking (`sf/far/coarse.ts`, #2580).
// Holds one `core.wasm` instance and the compact house pack, processes one coarse tile at a time with bounded memory,
// writes changed `.bay` files directly to `outDir`, and returns only lightweight JSON tile metadata.
import { readFileSync } from 'node:fs'
import { openCore } from '../houses.ts'
import { processDirectCoarseTile } from './coarse-tile.ts'
import { parseHousePack } from './houses-tile.ts'

let state = null

process.on('message', (msg) => {
  try {
    if (msg.type === 'init') {
      const core = openCore(msg.wasmPath)
      const wrl = Buffer.from(msg.wrlBase64, 'base64')
      const pack = parseHousePack(readFileSync(msg.housesPath))
      const purgeConfig = msg.purgeConfig
        ? {
            mode: msg.purgeConfig.mode,
            farGroundSet: msg.purgeConfig.farGround ? new Set(msg.purgeConfig.farGround) : null,
            houseL0Set: msg.purgeConfig.houseL0 ? new Set(msg.purgeConfig.houseL0) : null,
          }
        : null
      state = {
        core,
        wrl,
        pack,
        releaseDir: msg.releaseDir,
        outDir: msg.outDir,
        step: msg.step,
        authoredLandmarks: msg.authoredLandmarks,
        protectedSpecials: msg.protectedSpecials,
        bridgeSegments: msg.bridgeSegments,
        purgeConfig,
      }
      process.send({ type: 'ready' })
      return
    }
    if (msg.type === 'tile') {
      const res = processDirectCoarseTile({
        ...state,
        level: msg.level,
        tk: msg.tk,
        rec: msg.rec,
        houseIndices: msg.houseIndices,
      })
      const file = res.outBytes ? [res.nextRec.path, Buffer.from(res.outBytes).toString('base64')] : null
      const { outBytes: _, ...meta } = res
      process.send({ type: 'result', meta, file, rssBytes: process.memoryUsage().rss })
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
