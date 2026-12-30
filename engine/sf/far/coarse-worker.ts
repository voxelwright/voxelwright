// Child worker process for parallel coarse BAY1 tile baking (`sf/far/coarse.ts`, #2580).
// Holds one `core.wasm` instance and the compact house pack, processes one coarse tile at a time with bounded memory,
// writes changed `.bay` files directly to `outDir`, and returns only lightweight JSON tile metadata.
import { readFileSync } from 'node:fs'
import { openCore, type OfflineCore } from '../houses.ts'
import type { CoarseWorkerOrder, CoarseWorkerReply } from './coarse.ts'
import { processDirectCoarseTile, type CoarseBake, type PurgeConfig } from './coarse-tile.ts'
import { parseHousePack } from './houses-tile.ts'

let state: CoarseBake | null = null

// (Only coarse.ts starts this process, and nothing else can send to it: so `process.send` is there too, and `init` comes first.)
process.on('message', (msg: CoarseWorkerOrder) => {
  try {
    if (msg.type === 'init') {
      const core = openCore(msg.wasmPath) as OfflineCore
      const wrl = Buffer.from(msg.wrlBase64, 'base64')
      const pack = parseHousePack(readFileSync(msg.housesPath))
      const purgeConfig: PurgeConfig | null = msg.purgeConfig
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
      process.send!({ type: 'ready' } satisfies CoarseWorkerReply)
      return
    }
    if (msg.type === 'tile') {
      const res = processDirectCoarseTile({
        ...state!,
        level: msg.level,
        tk: msg.tk,
        rec: msg.rec,
        houseIndices: msg.houseIndices,
      })
      const file: [path: string, base64: string] | null = res.outBytes ? [res.nextRec.path, Buffer.from(res.outBytes).toString('base64')] : null
      const { outBytes: _, ...meta } = res
      process.send!({ type: 'result', meta, file, rssBytes: process.memoryUsage().rss } satisfies CoarseWorkerReply)
      return
    }
    if (msg.type === 'done') {
      process.exit(0)
    }
  } catch (err) {
    process.send!({ type: 'error', message: (err as Error | undefined)?.stack ?? String(err) } satisfies CoarseWorkerReply)
    process.exit(1)
  }
})
