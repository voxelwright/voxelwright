// @ts-nocheck
// Add private build inputs to the finished game's sample bank.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyAudioBank, readAudioManifest, withAudioBankWrite } from '../bank-write.ts'
import { overlayClip, overlayDir, readRecordedOverlay } from './overlay.ts'
import { WORLD_PACK_BEDS, WORLD_PACK_SFX } from './world-cues.ts'

const bundledName = /^world-recordings-[a-f0-9]{16}\.bin$/
const required = { beds: WORLD_PACK_BEDS, sfx: WORLD_PACK_SFX }
const bankHash = (data: Buffer<ArrayBuffer> | NonSharedBuffer) => createHash('sha256').update(data).digest('hex').slice(0, 16)

function checkRecordings(bank, hasClip: (file: string) => boolean) {
  for (const [kind, cues] of Object.entries(required)) {
    for (const [cue, spec] of Object.entries(cues)) {
      if (spec.take.pack !== 'sonniss') continue
      const entry = bank?.[kind]?.[cue]
      const files = kind === 'beds' ? [entry?.file] : entry?.files
      if (!files || files.length !== (spec.count ?? 1) || !files.every(hasClip)) {
        throw new Error(`Game audio needs the Sonniss recording for ${cue}. Run node engine/sound/packs/build-world.ts --local.`)
      }
    }
  }
}

export function copyGameAudioBank(source: string, out: string, { overlay = process.env.VOXELWRIGHT_RECORDED_SOUND || overlayDir } = {}) {
  if (!copyAudioBank(source, out)) return
  if (!existsSync(join(overlay, 'manifest.json'))) return
  withAudioBankWrite(overlay, () => {
    const local = readRecordedOverlay(overlay)
    const clips: Record<string, number[]> = {}
    const parts: NonSharedBuffer[] = []
    let offset = 0
    const add = (file: string) => {
      if (!overlayClip.test(file)) throw new Error(`Invalid recording path ${file}`)
      if (clips[file]) return true
      const bytes = readFileSync(join(overlay, file))
      if (!bytes.length) return false
      clips[file] = [offset, bytes.length]
      parts.push(bytes)
      offset += bytes.length
      return true
    }
    const manifest = readAudioManifest(out)
    for (const [kind, cues] of Object.entries(required)) {
      for (const [cue, spec] of Object.entries(cues)) {
        const entry = local[kind]?.[cue]
        if (spec.take.pack !== 'sonniss' || !entry) continue
        const files = kind === 'beds' ? [entry.file] : entry.files
        if (files?.length === (spec.count ?? 1) && files.every(add)) manifest[kind][cue] = entry
      }
    }
    if (!parts.length) return
    const payload = Buffer.concat(parts)
    const file = `world-recordings-${bankHash(payload)}.bin`
    manifest.recordedBank = { file, clips }
    writeFileSync(join(out, file), payload)
    writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  })
}

export function verifyGameAudioBank(root: string) {
  const manifest = readAudioManifest(root)
  const bank = manifest?.recordedBank
  if (!bundledName.test(bank?.file ?? '')) throw new Error('The game build is missing its Sonniss recordings. Build them with node engine/sound/packs/build-world.ts --local and rebuild the realm.')
  const payload = readFileSync(join(root, bank.file))
  if (bank.file !== `world-recordings-${bankHash(payload)}.bin`) throw new Error('The game recording bundle differs from its hash.')
  checkRecordings(manifest, (file: string) => {
    const [offset, bytes] = bank.clips[file] ?? []
    return overlayClip.test(file) && Number.isSafeInteger(offset) && offset >= 0 &&
      Number.isSafeInteger(bytes) && bytes > 0 && offset + bytes <= payload.length
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verifyGameAudioBank(process.argv[2])
  console.log('Game audio contains the required Sonniss recordings.')
}
