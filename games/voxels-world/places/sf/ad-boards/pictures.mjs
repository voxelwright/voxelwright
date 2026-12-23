// The real pictures of the AI billboards, for a build (#2475). They are the companies' own artwork, so they are kept with
// the private media (`<media>/ads/`, services/deploy/README.md) and never in this repo. `index.json` there gives each
// picture's ground colour by its ad's id; `<id>.webp` is the picture, in the shape of the board it hangs on.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADS } from './ads.ts'
import { PANEL, SHORT } from './board.ts'

/** Width over height of each board's panel, by the ad's `panel`. */
export const SHAPES = { long: PANEL.pole.wide / PANEL.pole.high, short: SHORT / PANEL.pole.high, poster: PANEL.kiosk.wide / PANEL.kiosk.high }

/** How wide and high a WebP is, from its head (lossy, or extended). */
export function webpSize(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), four = (at) => b.toString('latin1', at, at + 4)
  if (b.length < 30 || four(0) !== 'RIFF' || four(8) !== 'WEBP') return null
  if (four(12) === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  if (four(12) === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]
  return null
}

/**
 * What of a media folder a build takes: the index the page reads, the files, and the ads that have no picture there (set
 * in type). A folder without pictures gives none. A picture of no ad, or one its board would stretch, is refused.
 */
export function adPictures(media, ads = ADS) {
  const at = media && join(media, 'ads', 'index.json')
  if (!at || !existsSync(at)) return { index: {}, files: [], without: ads.map((a) => a.id) }
  const index = JSON.parse(readFileSync(at, 'utf8')), byId = new Map(ads.map((a) => [a.id, a]))
  const files = Object.keys(index).map((id) => {
    const ad = byId.get(id), file = join(media, 'ads', `${id}.webp`), size = existsSync(file) ? webpSize(readFileSync(file)) : null
    if (!ad) throw Error(`ads/index.json: no billboard ad "${id}" (ad-boards/ads.ts)`)
    if (!/^#[0-9a-f]{6}$/.test(index[id])) throw Error(`ads/index.json: ${id}: "${index[id]}" is no colour`)
    if (!size) throw Error(`ads/${id}.webp is missing, or no WebP`)
    const shape = SHAPES[ad.panel ?? 'long'], off = size[0] / size[1] / shape
    if (Math.abs(off - 1) > 0.02) throw Error(`ads/${id}.webp is ${size.join(' x ')}: its board is ${shape.toFixed(2)} times as wide as high (${ad.panel ?? 'long'})`)
    return { id, file }
  })
  return { index, files, without: ads.filter((a) => !(a.id in index)).map((a) => a.id) }
}
