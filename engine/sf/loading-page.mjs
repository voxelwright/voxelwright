// The loader as the realm's page carries it (page/loading.html, #450, #710): the realm's name, and the postcards it
// shows, wide and upright (sf/loaders/postcards.json, sf/loading-postcards.mjs), each written beside the page under a
// name of its bytes as `loader-card-*`. sf/build.mjs calls it. With no postcards the loader's card stands on the dark.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'

/** `stem-<first 12 of its sha-256>.ext`, for bytes named by what they are. */
const named = (stem, bytes, ext) => `${stem}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}${ext}`

/**
 * The loader's markup for the realm `name`, its files `put` (path under the build, bytes) beside the page in `sf/`.
 * `root` is the engine's folder and `release` the build's pinned release; `say` is told what is stale or missing.
 */
export const loaderPage = ({ root, name, release, put, say = console.log }) => {
  const dir = join(root, 'sf/loaders'), list = join(dir, 'postcards.json')
  const cards = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : null
  let postcards = null, carried = 0
  if (!cards?.wide?.length) say('  no sf/loaders/postcards.json: the loader shows no picture (npm run postcards)')
  else {
    const carry = (stem, file) => {
      const bytes = readFileSync(join(dir, file)), as = named(stem, bytes, extname(file))
      put(`sf/${as}`, bytes)
      carried += bytes.length
      return as
    }
    postcards = Object.fromEntries(['wide', 'upright'].filter((k) => cards[k]?.length).map((k) => [k, cards[k].map((c, i) => ({ file: carry(`loader-card-${k}-${i}`, c.file), size: c.size, pan: c.pan }))]))
    if (cards.release !== release) say(`  sf/loaders/postcards.json was made from release ${cards.release.slice(0, 12)}, not this build's ${release.slice(0, 12)}: take them again if the city changed (npm run postcards)`)
    say(`  loader: ${postcards.wide.length} postcards, ${Object.keys(postcards).join(' and ')}, ${(carried / 1048576).toFixed(2)} MB in all`)
  }
  const escaped = name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  // Inline the 4 KB Vox Zakon display font as a data URI so the loading card renders on byte 0 with zero FOIT/RTT.
  const zakonPath = join(root, 'kit/fonts/vox-zakon/vox-zakon-400-normal.woff2')
  const zakonData = existsSync(zakonPath) ? `data:font/woff2;base64,${readFileSync(zakonPath).toString('base64')}` : null
  let html = readFileSync(join(root, 'page/loading.html'), 'utf8')
  if (zakonData) {
    html = html
      .replace(/<link rel="preload" href="\.\.\/kit\/fonts\/vox-zakon\/vox-zakon-400-normal\.woff2"[^>]*>\n?/, '')
      .replace('url("../kit/fonts/vox-zakon/vox-zakon-400-normal.woff2")', `url("${zakonData}")`)
  }
  return html
    .replaceAll('{{name}}', () => escaped)
    .replace('/*postcards*/null', () => JSON.stringify(postcards))
}
