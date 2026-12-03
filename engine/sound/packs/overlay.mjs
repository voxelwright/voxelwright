// The local server and fast SF build can use the recorded pack without copying
// Sonniss clips into the source tree's distributable sound bank.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const engine = fileURLToPath(new URL('../../', import.meta.url))
export const bundledDir = join(engine, 'page/sound/ai')
export const localDir = process.env.VW_RECORDED_DIR || join(engine, '.recorded-sound')
export const clipPath = /^recorded\/(?:sfx|beds)\/[a-z0-9_]+-[a-f0-9]{16}\.mp3$/

export function readRecordingManifest(dir, name) {
  try {
    return JSON.parse(readFileSync(join(dir, name), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { sfx: {}, beds: {} }
  }
}

export function readOverlay(dir = localDir) {
  return withRecordings(readRecordingManifest(dir, 'manifest.json'), readRecordingManifest(dir, 'assignments.json'))
}

export function withRecordings(manifest, overlay = readOverlay()) {
  return { ...manifest, sfx: { ...manifest.sfx, ...overlay.sfx }, beds: { ...manifest.beds, ...overlay.beds } }
}

export const pathForClip = (file) => join(clipPath.test(file) ? localDir : bundledDir, file)
