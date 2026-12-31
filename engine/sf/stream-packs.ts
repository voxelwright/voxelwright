import { streamGroups, streamPackName } from '../page/stream-packs.ts'
import type { BandFiles } from './far/codec.ts'
import type { ReleaseFile, ReleaseLevel } from './place-rules.ts'

/**
 * The part of a release's manifest its packs are made of. Every release has its levels; they may be left out of the type
 * because deploy/data.ts reads the same file by a type that does not name them.
 */
export interface PackableManifest {
  levels?: readonly Pick<ReleaseLevel, 'level' | 'tiles'>[]
  far?: { tiles?: Record<string, BandFiles>; landing?: unknown }
}
/** The paths of the files in each pack, by the pack's name. */
export type PackGroups = Map<string, string[]>

export const makePack = (entries: readonly (readonly [name: string, bytes: Uint8Array])[]) => {
  const dir: Record<string, [at: number, length: number]> = {}
  let at = 0
  for (const [name, bytes] of entries) { dir[name] = [at, bytes.length]; at += bytes.length }
  const head = Buffer.from(JSON.stringify(dir)), lead = Buffer.alloc(8)
  lead.write('VXPK', 0, 'latin1'); lead.writeUInt32LE(head.length, 4)
  return Buffer.concat([lead, head, ...entries.map(([, b]) => b)])
}

export function streamPacks(manifest: PackableManifest): PackGroups {
  const groups: PackGroups = new Map()
  for (const [kind, side] of Object.entries(streamGroups) as [keyof typeof streamGroups, number][]) {
    const bay = kind === 'bay0'
    const tiles = bay ? manifest.levels!.find((l) => l.level === 0)?.tiles : manifest.far?.tiles
    for (const [key, records] of Object.entries(tiles ?? {})) {
      // (`tiles` is a level's list for the bay's kind and the far model's for the others.)
      const rec = bay ? records as ReleaseFile : (records as BandFiles)[kind === 'far0' ? 0 : 1]
      if (!rec) continue
      const [x, z] = key.split('_').map(Number)
      const name = streamPackName(kind, x, z, side)
      if (!groups.has(name)) groups.set(name, [])
      groups.get(name)!.push(rec.path)
    }
  }
  return groups
}

// Group sparse coastal horizon packs without making the dense city packs any larger.
// Keep each new raw buffer below the phone cache limit, even before Brotli.
export function bundleHorizon(packs: PackGroups, manifest: PackableManifest): Record<string, string> {
  const sizes = new Map(Object.values(manifest.far?.tiles ?? {}).flatMap((r): [string, number][] => r[0] ? [[r[0].path, r[0].bytes]] : []))
  const redirects: Record<string, string> = {}
  let index = 0, bytes = 0
  for (const [name, members] of [...packs]) {
    if (!name.startsWith('far0-')) continue
    // (A path the far model does not list makes this NaN, which the next line refuses.)
    const size = members.reduce((sum, path) => sum + sizes.get(path)!, 0)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid horizon size for ${name}`)
    if (size > 500_000) continue
    if (bytes + size > 5 << 20) { index++; bytes = 0 }
    const target = `horizon-${index}.pack`
    if (!packs.has(target)) packs.set(target, [])
    packs.get(target)!.push(...members)
    redirects[name] = target
    packs.delete(name)
    bytes += size
  }
  return redirects
}
