// @ts-nocheck
import { streamGroups, streamPackName } from '../page/stream-packs.ts'

export const makePack = (entries) => {
  const dir = {}
  let at = 0
  for (const [name, bytes] of entries) { dir[name] = [at, bytes.length]; at += bytes.length }
  const head = Buffer.from(JSON.stringify(dir)), lead = Buffer.alloc(8)
  lead.write('VXPK', 0, 'latin1'); lead.writeUInt32LE(head.length, 4)
  return Buffer.concat([lead, head, ...entries.map(([, b]) => b)])
}

export function streamPacks(manifest) {
  const groups = new Map()
  for (const [kind, side] of Object.entries(streamGroups)) {
    const bay = kind === 'bay0'
    const tiles = bay ? manifest.levels.find((l: { level: number }) => l.level === 0)?.tiles : manifest.far?.tiles
    for (const [key, records] of Object.entries(tiles ?? {})) {
      const rec = bay ? records : records[kind === 'far0' ? 0 : 1]
      if (!rec) continue
      const [x, z] = key.split('_').map(Number)
      const name = streamPackName(kind, x, z, side)
      if (!groups.has(name)) groups.set(name, [])
      groups.get(name).push(rec.path)
    }
  }
  return groups
}

// Group sparse coastal horizon packs without making the dense city packs any larger.
// Keep each new raw buffer below the phone cache limit, even before Brotli.
export function bundleHorizon(packs, manifest) {
  const sizes = new Map(Object.values(manifest.far?.tiles ?? {}).flatMap(r => r[0] ? [[r[0].path, r[0].bytes]] : []))
  const redirects = {}
  let index = 0, bytes = 0
  for (const [name, members] of [...packs]) {
    if (!name.startsWith('far0-')) continue
    const size = members.reduce((sum, path) => sum + sizes.get(path), 0)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid horizon size for ${name}`)
    if (size > 500_000) continue
    if (bytes + size > 5 << 20) { index++; bytes = 0 }
    const target = `horizon-${index}.pack`
    if (!packs.has(target)) packs.set(target, [])
    packs.get(target).push(...members)
    redirects[name] = target
    packs.delete(name)
    bytes += size
  }
  return redirects
}
