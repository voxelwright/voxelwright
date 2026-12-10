import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const overlayDir = fileURLToPath(new URL('../../.recorded-sound/', import.meta.url))
export const overlayClip = /^recorded\/(?:sfx|beds)\/[a-z0-9_]+-[a-f0-9]{16}\.mp3$/

export function readRecordedOverlay(root = overlayDir) {
  try {
    return JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { sfx: {}, beds: {} }
  }
}

export function withRecordedOverlay(manifest) {
  const overlay = readRecordedOverlay()
  return { ...manifest, sfx: { ...manifest.sfx, ...overlay.sfx }, beds: { ...manifest.beds, ...overlay.beds } }
}
