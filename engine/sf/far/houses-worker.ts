// Child worker process for parallel whole-city far-tile baking (`sf/far/houses.ts`, #2580).
// Holds one `core.wasm` instance and the compact house pack, processes one tile at a time with bounded memory,
// writes changed `.far` files directly to `outDir`, and returns only lightweight JSON tile metadata.
import { readFileSync } from 'node:fs'
import { openCore, type OfflineCore } from '../houses.ts'
import { loadGroundSurveys } from './ground-tile.ts'
import type { WorkerOrder, WorkerReply } from './houses.ts'
import { parseHousePack, processWholeCityTile, type CityBake } from './houses-tile.ts'

let state: CityBake | null = null

// (Only houses.ts starts this process, and nothing else can send to it: so `process.send` is there too.)
process.on('message', (msg: WorkerOrder) => {
  try {
    if (msg.type === 'init') {
      const core = openCore(msg.wasmPath) as OfflineCore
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
      process.send!({ type: 'ready' } satisfies WorkerReply)
      return
    }
    if (msg.type === 'tile') {
      const res = processWholeCityTile({
        ...state!,
        tk: msg.tk,
        houseIndices: msg.houseIndices,
        oldRecs: msg.oldRecs,
      })
      const files = res.outFiles
        ? [...res.outFiles.entries()].map(([p, b]): [string, string] => [p, Buffer.from(b).toString('base64')])
        : null
      const { outFiles: _, ...meta } = res
      process.send!({ type: 'result', meta, files, rssBytes: process.memoryUsage().rss } satisfies WorkerReply)
      return
    }
    if (msg.type === 'done') {
      process.exit(0)
    }
  } catch (err) {
    process.send!({ type: 'error', message: (err as Error | undefined)?.stack ?? String(err) } satisfies WorkerReply)
    process.exit(1)
  }
})
