// The loader as the realm's page carries it (page/loading.html, #450, #710): the realm's name, and the postcards it
// shows, wide and upright (sf/loaders/postcards.json, sf/loading-postcards.ts), each written beside the page under a
// name of its bytes as `loader-card-*`. sf/build.ts calls it. With no postcards the loader's card stands on the dark.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { hardwareCssFor } from '../kit/tools/css.mjs'
import { LOAD_STRIP_CSS, STRIP_PARTS, stripSegments } from '../page/load-strip.ts'

/** A postcard as sf/loading-postcards.ts writes it to sf/loaders/postcards.json: its picture, its size in pixels and how the loader moves over it. */
interface Postcard { id: string; title: string; file: string; size: [number, number]; pan: [number, number, number][] }
/** sf/loaders/postcards.json: the release they were taken of, and those for a wide and for an upright screen. */
interface Postcards { release: string; wide?: Postcard[]; upright?: Postcard[] }
/** What the loader's script is told of a postcard: its file is the one beside the page. */
type LoaderCard = Pick<Postcard, 'file' | 'size' | 'pan'>

/** What loaderPage is told of the realm and the build. */
export interface LoaderPage {
  root: string
  name: string
  release: string
  put: (path: string, bytes: Buffer) => void
  say?: (line: string) => void
}

/** `stem-<first 12 of its sha-256>.ext`, for bytes named by what they are. */
const named = (stem: string, bytes: Uint8Array, ext: string) => `${stem}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}${ext}`

/** loading.html with its strip put in: the kit's parts it wears, their layout (page/load-strip.ts) and the bar's LEDs. */
export const loaderMarkup = (html: string) => html
  .replace('/*strip*/', () => hardwareCssFor(STRIP_PARTS, LOAD_STRIP_CSS) + LOAD_STRIP_CSS)
  .replace('<!--segments-->', () => stripSegments())

/**
 * The loader's markup for the realm `name`, its files `put` (path under the build, bytes) beside the page in `sf/`.
 * `root` is the engine's folder and `release` the build's pinned release; `say` is told what is stale or missing.
 */
export const loaderPage = ({ root, name, release, put, say = console.log }: LoaderPage) => {
  const dir = join(root, 'sf/loaders'), list = join(dir, 'postcards.json')
  const cards: Postcards | null = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : null
  let postcards: Record<string, LoaderCard[]> | null = null, carried = 0
  if (!cards?.wide?.length) say('  no sf/loaders/postcards.json: the loader shows no picture (npm run postcards)')
  else {
    const carry = (stem: string, file: string) => {
      const bytes = readFileSync(join(dir, file)), as = named(stem, bytes, extname(file))
      put(`sf/${as}`, bytes)
      carried += bytes.length
      return as
    }
    postcards = Object.fromEntries((['wide', 'upright'] as const).filter((k) => cards[k]?.length).map((k): [string, LoaderCard[]] => [k, cards[k]!.map((c, i) => ({ file: carry(`loader-card-${k}-${i}`, c.file), size: c.size, pan: c.pan }))]))
    if (cards.release !== release) say(`  sf/loaders/postcards.json was made from release ${cards.release.slice(0, 12)}, not this build's ${release.slice(0, 12)}: take them again if the city changed (npm run postcards)`)
    say(`  loader: ${postcards.wide.length} postcards, ${Object.keys(postcards).join(' and ')}, ${(carried / 1048576).toFixed(2)} MB in all`)
  }
  const escaped = name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  return loaderMarkup(readFileSync(join(root, 'page/loading.html'), 'utf8'))
    .replaceAll('{{name}}', () => escaped)
    .replace('/*postcards*/null', () => JSON.stringify(postcards))
}
