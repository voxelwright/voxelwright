// Add private build inputs to the finished game's sample bank.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyAudioBank, readAudioManifest, withAudioBankWrite, type BankSfx, type BankTrack, type RecordedBank } from '../bank-write.ts'
import { overlayClip, overlayDir, readRecordedOverlay } from './overlay.ts'
import { WORLD_PACK_BEDS, WORLD_PACK_SFX } from './world-cues.ts'

const bundledName = /^world-recordings-[a-f0-9]{16}\.bin$/
const required = { beds: WORLD_PACK_BEDS, sfx: WORLD_PACK_SFX }
const bankHash = (data: Buffer) => createHash('sha256').update(data).digest('hex').slice(0, 16)

function checkRecordings(bank: RecordedBank | null, hasClip: (file: string) => boolean) {
  for (const [kind, cues] of Object.entries(required)) {
    for (const [cue, spec] of Object.entries(cues)) {
      if (spec.take.pack !== 'sonniss') continue
      const entry = bank?.[kind as keyof RecordedBank]?.[cue]
      // A bed that is not in the bank asks for a clip with no name, and no clip answers to that.
      const files = kind === 'beds' ? [(entry as BankTrack)?.file] : entry?.files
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
    const clips: Record<string, [offset: number, bytes: number]> = {}
    const parts: Buffer[] = []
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
    // copyAudioBank put it there just now.
    const manifest = readAudioManifest(out)!
    for (const [kind, cues] of Object.entries(required)) {
      for (const [cue, spec] of Object.entries(cues)) {
        const entry = local[kind as keyof RecordedBank]?.[cue]
        if (spec.take.pack !== 'sonniss' || !entry) continue
        const files = kind === 'beds' ? [(entry as BankTrack).file] : entry.files
        if (files?.length === (spec.count ?? 1) && files.every(add)) (manifest[kind as keyof RecordedBank] as Record<string, BankTrack | BankSfx>)[cue] = entry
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
  // Only a bank with a file passes the test above.
  const payload = readFileSync(join(root, bank!.file))
  if (bank!.file !== `world-recordings-${bankHash(payload)}.bin`) throw new Error('The game recording bundle differs from its hash.')
  checkRecordings(manifest, (file: string) => {
    const [offset, bytes]: readonly number[] = bank!.clips[file] ?? []
    return overlayClip.test(file) && Number.isSafeInteger(offset) && offset >= 0 &&
      Number.isSafeInteger(bytes) && bytes > 0 && offset + bytes <= payload.length
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verifyGameAudioBank(process.argv[2])
  console.log('Game audio contains the required Sonniss recordings.')
}
