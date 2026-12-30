// The real pictures of a place's advertising boards, for a build (#2475). They are the advertisers' own artwork, so they
// are kept with the private media (`<media>/ads/`, services/deploy/README.md) and never in this repo. `index.json` there
// gives each picture's ground colour by its ad's id; `<id>.webp` is the picture. The build passes on how big each is, and
// the place says which ads there are and what fits its boards (its ad-boards/pictures.ts).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** How wide and high a WebP is, from its head (lossy, or extended). */
export function webpSize(bytes: Uint8Array): [wide: number, high: number] | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), four = (at: number) => b.toString('latin1', at, at + 4)
  if (b.length < 30 || four(0) !== 'RIFF' || four(8) !== 'WEBP') return null
  if (four(12) === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  if (four(12) === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]
  return null
}

/** What the page is told of the pictures, by the ad's id: each one's ground colour, and its size in pixels. */
export type AdIndex = Record<string, { ground: string; size: [wide: number, high: number] }>

/** What of a media folder a build takes: the index the page reads (`ads.json`) and the files. A folder without pictures gives none. */
export function adPictures(media: string | null): { index: AdIndex; files: { id: string; file: string }[] } {
  const at = media && join(media, 'ads', 'index.json')
  if (!at || !existsSync(at)) return { index: {}, files: [] }
  const index: AdIndex = {}, files: { id: string; file: string }[] = []
  // (A list written by hand, taken for colours by id: each is looked at below, and the pattern takes nothing but text.)
  for (const [id, ground] of Object.entries<string>(JSON.parse(readFileSync(at, 'utf8')))) {
    if (!/^[a-z0-9-]{2,60}$/.test(id)) throw Error(`ads/index.json: "${id}" is no ad's id`)
    if (!/^#[0-9a-f]{6}$/.test(ground)) throw Error(`ads/index.json: ${id}: "${ground}" is no colour`)
    const file = join(media, 'ads', `${id}.webp`), size = existsSync(file) ? webpSize(readFileSync(file)) : null
    if (!size) throw Error(`ads/${id}.webp is missing, or no WebP`)
    index[id] = { ground, size }
    files.push({ id, file })
  }
  return { index, files }
}
