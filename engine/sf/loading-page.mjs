// The loader as the realm's page carries it (page/loading.html, #450, #710): the realm's name, and what each of its
// three ways of loading shows, each file written beside the page under a name of its bytes. sf/build.mjs calls it.
//
//   - the fog's pictures: sf/loading.json (sf/loading.mjs), the first view wide and upright, as `loading-*.webp`;
//   - the podium's films, posters and stills (the Car Podium filmed): sf/loaders/podium.json (sf/loading-podium.mjs), as `loader-podium-*`;
//   - the postcards: sf/loaders/postcards.json (sf/loading-postcards.mjs), as `loader-card-*`.
//
// The loader is told only of what is there: with nothing for the podium or the postcards it loads under the fog, and
// with nothing for the fog, the fog lies over the sky's colours alone.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { brandForBake } from '../page/brands.ts'

/** `stem-<first 12 of its sha-256>.ext`, for bytes named by what they are. */
const named = (stem, bytes, ext) => `${stem}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}${ext}`
const json = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)

/**
 * The loader's markup for the realm `name`, its files `put` (path under the build, bytes) beside the page in `sf/`.
 * `root` is the engine's folder and `release` the build's pinned release; `say` is told what is stale or missing.
 */
export const loaderPage = ({ root, name, release, put, say = console.log }) => {
  // The fog's pictures: the first view, wide and upright, with their size, sky and skyline.
  const shots = json(join(root, 'sf/loading.json'))
  if (!shots) say('  no sf/loading.json: the loader shows no picture (node sf/loading.mjs)')
  else if (shots.release !== release) say(`  sf/loading.json was taken from release ${shots.release.slice(0, 12)}, not this build's ${release.slice(0, 12)}: take it again if the first view changed (node sf/loading.mjs)`)
  const pictures = shots && Object.fromEntries(['wide', 'upright'].map((k) => {
    const bytes = Buffer.from(shots[k].picture.slice(shots[k].picture.indexOf(',') + 1), 'base64'), file = named(`loading-${k}`, bytes, '.webp')
    put(`sf/${file}`, bytes)
    return [k, { file, size: shots[k].size, sky: shots[k].sky, skyline: shots[k].skyline }]
  }))
  // The podium's and the postcards' files, from sf/loaders/, each under a name of its bytes.
  const dir = join(root, 'sf/loaders')
  const carry = (stem, file) => {
    const bytes = readFileSync(join(dir, file)), as = named(stem, bytes, extname(file))
    put(`sf/${as}`, bytes)
    return { as, bytes: bytes.length }
  }
  let podium = null, postcards = null, carried = 0
  const film = json(join(dir, 'podium.json'))
  if (!film?.wide) say('  no sf/loaders/podium.json: the podium loads under the fog (node sf/loading-podium.mjs)')
  else {
    podium = Object.fromEntries(['wide', 'upright'].filter((k) => film[k]).map((k) => {
      const f = carry(`loader-podium-${k}`, film[k].film), p = carry(`loader-podium-${k}-poster`, film[k].poster), stills = film[k].stills.map((s, i) => carry(`loader-podium-${k}-${i}`, s))
      carried += f.bytes + p.bytes + stills.reduce((n, s) => n + s.bytes, 0)
      return [k, { film: f.as, poster: p.as, stills: stills.map((s) => s.as), size: film[k].size }]
    }))
    const feature = film.podium
    if (feature?.car && feature?.carName) {
      const badge = brandForBake(feature.car, feature.carName)
      if (badge) podium.feature = { name: feature.carName, badge: `../page/brands/${badge.id}-badge.webp` }
    }
  }
  const cards = json(join(dir, 'postcards.json'))
  if (!cards?.cards?.length) say('  no sf/loaders/postcards.json: the postcards load under the fog (node sf/loading-postcards.mjs)')
  else {
    postcards = { cards: cards.cards.map((c, i) => { const f = carry(`loader-card-${i}`, c.file); carried += f.bytes; return { file: f.as, size: c.size, pan: c.pan } }) }
  }
  // (The podium is filmed from a Car Podium build, not the city: it names that build's commit instead.)
  if (cards && cards.release !== release) say(`  sf/loaders/postcards.json was made from release ${cards.release.slice(0, 12)}, not this build's ${release.slice(0, 12)}: make it again if the city changed`)
  if (carried) say(`  loader: podium ${podium ? Object.keys(podium).join(' and ') : 'none'}, ${postcards?.cards.length ?? 0} postcards, ${(carried / 1048576).toFixed(2)} MB in all`)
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
    .replace('/*pictures*/null', () => JSON.stringify(pictures))
    .replace('/*podium*/null', () => JSON.stringify(podium).replace(/</g, '\\u003c'))
    .replace('/*postcards*/null', () => JSON.stringify(postcards))
}
