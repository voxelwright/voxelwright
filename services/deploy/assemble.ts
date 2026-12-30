// Builds the two static asset folders from one realm and one site build:
//   - deploy/dist (zahynailo.dev): the site (site/dist, from `npm run build` in site/): the personal page at "/" and
//     "/lite/", the blog under "/blog/", robots.txt, 404.html and the site's own _headers; and the live city behind "/"
//     (#708, #2288): the realm build's landing/ (engine/sf/landing.mjs) beside them, its record named on the page
//     (landing.ts). No other realm files and no alpha notice.
//   - deploy/dist-world (voxels.world): the SF realm (engine/dist-sf, from `node engine/sf/build.mjs`) at the root:
//     its sf/ folder (the page, the release pointer, the release, kept things, eggs, credits) becomes "/", beside the
//     engine's page/, kit/, blocks/ and bay/, with a browser fallback, the game's share card and icon, social
//     metadata, a dark 404 and security headers whose CSP names each inline
//     script of the pages by its SHA-256 (worker.ts holds the policy). The release's street graphs stay out: the
//     page never asks for them (sf/build.mjs reads them from ~/.village to draw the road's marks).
// The Brotli copies are kept only where worker.ts sends them (releases/, bay/); the platform compresses the rest.
//
// Earlier builds' engine chunks (assets/) stay served for a day after a deploy (#1732, carry.ts): `--carry-from <origin>`
// reads the live /build.json and its files (with CF_ACCESS_CLIENT_ID/SECRET where the origin is behind Access),
// `--carry <dir>` an earlier output folder. Every world build writes /build.json, the live commit and the builds served.
//
//   node deploy/assemble.ts [--realm engine/dist-sf] [--site site/dist] [--dev] [--world-only | --site-only] [--carry-from <origin> | --carry <dir>]
import { stripTypeScriptTypes } from 'node:module'
import { createHash } from 'node:crypto'
import { constants as fsConstants, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import {
  BUILD_SCHEMA,
  VERSION_FILE_RESERVE,
  VERSION_MAX_FILES,
  buildId as idOf,
  fetchCarry,
  isSafeReleaseId,
  isSafeReleasePath,
  readCarry,
  releaseCarryIndex,
  releaseCarryIndexPath,
  sha256,
} from './carry.ts'
import type { BuildJson, CarryResult, Digests, ListedBuild, ListedRelease, Thrown } from './carry.ts'
import { landingFiles, landingFront, LANDING_HEADERS, viewOf } from './landing.ts'
import { AUDIO_PREFIX, DEV_WORLD_MASTER, DEV_WORLD_ORIGIN, masterOf, phraseRedirects, WORLD_MASTER, WORLD_ORIGIN } from './public-routes.ts'
import { withPublicLaunch } from './world-launch.ts'
import { BAY_CACHE, RELEASE_CACHE, securityHeaders } from './worker.ts'

const here = dirname(fileURLToPath(import.meta.url)), repo = dirname(dirname(here))
const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return resolve(repo, at > 0 ? process.argv[at + 1] : fallback) }
const flag = (name: string) => process.argv.includes(`--${name}`)
const dev = flag('dev'), worldOnly = flag('world-only'), siteOnly = flag('site-only')
const raw = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : null }
const realm = arg('realm', 'engine/dist-sf'), site = arg('site', 'services/site/dist')
class AssembleError extends Error {}
const fail: (why: string) => never = (why) => { throw new AssembleError(why) }
let tempCarryDir: string | null = null
let exitCode = 0
try {
if (worldOnly && siteOnly) fail('pass at most one of --world-only and --site-only')
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

if (!siteOnly && !existsSync(join(realm, 'sf', 'index.html'))) fail(`${relative(repo, realm)} holds no realm: node engine/sf/build.mjs`)
if (!worldOnly && !existsSync(join(site, 'index.html'))) fail(`${relative(repo, site)} holds no personal page at /: cd services/site && npm run build`)
if (!worldOnly && !existsSync(join(site, 'blog', 'vendor', 'shell.json'))) fail(`${relative(repo, site)} holds no blog for the Worker to fill (blog/vendor/shell.json): cd services/site && npm run build`)
// A page in the build would be sent instead of the store's, and never change.
if (!worldOnly && existsSync(join(site, 'blog', 'index.html'))) fail(`${relative(repo, site)} was built with posts in it, which belong to the store: cd services/site && npm run build, without --posts`)
if (!worldOnly && !(existsSync(join(realm, 'landing')) && viewOf(readdirSync(join(realm, 'landing'))))) fail(`${relative(repo, realm)} holds no landing at landing/: node engine/sf/build.mjs`)

// A city of an older build, with a selection of rebuilt buildings bound to its manifest (#2580). The landing holds its
// rules too, so a site alone is asked as well.
for (const part of ['sf', 'landing']) {
  // By the manifests there, not current.json: the landing's is written before the city's release has its own name.
  const releases = join(realm, part, 'releases'), manifests = existsSync(releases) ? readdirSync(releases).map((name) => join(releases, name, 'manifest.json')).filter((file) => existsSync(file)) : []
  if (manifests.some((file) => (JSON.parse(readFileSync(file, 'utf8')) as { buildings?: unknown }).buildings !== undefined)) fail(`${relative(repo, realm)}/${part} has rebuilt buildings, which nothing ships: node engine/sf/build.mjs`)
}

const SENT_BY_WORKER = (path: string) => path.startsWith('releases/') || path.startsWith('bay/')
// Binary city tiles, far faces and road/map tables are only read by WebGPU browsers (all of which send
// Accept-Encoding: br): drop their uncompressed copies when a quality-11 .br sibling exists so dist-world stays
// compact (~800 MB / ~6,800 files instead of ~6.7 GB / ~12,400 files). Text and JSON keep both plain and .br.
const BROTLI_ONLY_BINARY = (path: string) => SENT_BY_WORKER(path) && /\.(bay|far|bin|pack|vlod|glb|hse)$/.test(path)
// releases/<pin>/graph/: the street graphs, plain and .br. No page code reads them (engine/page has no reference).
const UNUSED = (path: string) => /^releases\/[^/]+\/graph\//.test(path)
/** Where a placed file comes from: a file to copy, or the text to write. */
type Placed = string | { text: string }
const worldFiles = new Map<string, Placed>()
/** A script a browser fetches: the file, or, once it is TypeScript (#2877), its text with the types stripped. */
const browserScript = (dir: string, name: string): Placed => {
  const file = join(dir, name), typed = file.replace(/m?js$/, 'ts')
  return !existsSync(file) && existsSync(typed) ? { text: stripTypeScriptTypes(readFileSync(typed, 'utf8')) } : file
}
const placeWorld = (from: Placed, path: string) => {
  if (worldFiles.has(path)) fail(`/${path} comes from both ${relative(repo, worldFiles.get(path) as string /* a text entry would make `relative` throw */)} and ${relative(repo, from as string)}`)
  worldFiles.set(path, from)
}
const omitted = (path: string): boolean => UNUSED(path) || (!dev && path.startsWith('races/'))
let realmCommit: string | null = null, realmProto: number | null = null, ownFiles: Digests = {}, ownRelease: string | null = null, ownReleaseFiles: Digests = {}, buildId = '', ownMain: string | null = null
let carried: CarryResult = { builds: [], releases: [], files: new Map(), dropped: [], why: null }
const now = Date.now()
if (!siteOnly) {
for (const file of files(realm)) {
  let path = relative(realm, file).split(sep).join('/')
  if (path.startsWith('sf/')) path = path.slice(3)
  if (path.endsWith('.br') && !SENT_BY_WORKER(path)) continue
  if (BROTLI_ONLY_BINARY(path) && existsSync(`${file}.br`)) continue
  if (omitted(path)) continue
  // The offline installer must never request a file this edition leaves out.
  if (path === 'current.json') {
    // The build's own pointer, of which only the offline installer's list is changed.
    const pointer: { offline?: { objects: { path: string }[] } } = JSON.parse(readFileSync(file, 'utf8'))
    if (pointer.offline) {
      pointer.offline.objects = pointer.offline.objects.filter((o) => !omitted(o.path))
      placeWorld({ text: JSON.stringify(pointer) + '\n' }, path)
      continue
    }
  }
  if (path.startsWith('landing/')) continue // zahynailo.dev's (below)
  placeWorld(file, path)
}
placeWorld(join(here, 'og-world.png'), 'og.png')
placeWorld(join(here, 'logo-world.png'), 'logo.png')
const manifest: { shortcuts: { url: string }[] } = JSON.parse(readFileSync(join(here, 'manifest.webmanifest'), 'utf8'))
// The public release omits street racing. Keep its installed shortcuts in step with racing-boot.
if (!dev) manifest.shortcuts = manifest.shortcuts.filter((s) => s.url !== '/?race=quick')
placeWorld({ text: JSON.stringify(manifest) }, 'manifest.webmanifest')
placeWorld(join(here, 'save-transfer', 'index.html'), 'save-transfer/index.html')
placeWorld(browserScript(join(here, 'save-transfer'), 'transfer.mjs'), 'save-transfer/transfer.mjs')
for (const icon of ['favicon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
  placeWorld(join(here, 'icons', icon), `icons/${icon}`)
}
// The page's own build (sf/build.mjs stamps realm.commit): /build.json names it as live, and the page compares (#1732).
const realmPage = readFileSync(join(realm, 'sf', 'index.html'), 'utf8')
// The page's stamp: each field is checked before it is used.
const realmTag = ((): { commit?: unknown; proto?: unknown } => {
  const tag = /<script type="application\/json" id="realm">([\s\S]*?)<\/script>/.exec(realmPage)
  try { return (tag && JSON.parse(tag[1])) || {} } catch { return {} }
})()
realmCommit = typeof realmTag.commit === 'string' && realmTag.commit ? realmTag.commit : null
realmProto = Number.isInteger(realmTag.proto) ? realmTag.proto as number : null
// This build's chunks and their digests, from the realm (every assets/ file is a file there); its id names the commit
// and the asset set, so a redeploy of one commit with other chunks is another build (carry.ts `buildId`).
ownFiles = Object.fromEntries([...worldFiles.keys()].filter((p) => p.startsWith('assets/')).sort().map((p) => [p, sha256(readFileSync(worldFiles.get(p) as string))]))
buildId = idOf(realmCommit, ownFiles)
// This build's pinned release and its served files under releases/<pin>/ (#2264), hashed once for carry.json.
ownRelease = (() => {
  const entry = worldFiles.get('current.json')
  if (!entry) return null
  try {
    const rawPointer = typeof entry === 'object' ? entry.text : readFileSync(entry, 'utf8')
    const id = (JSON.parse(rawPointer) as { release?: unknown } | null)?.release
    return isSafeReleaseId(id) ? id : null
  } catch { return null }
})()
if (ownRelease) {
  const prefix = `releases/${ownRelease}/`
  const entries: [path: string, sha: string][] = []
  for (const path of [...worldFiles.keys()].sort()) {
    if (!path.startsWith(prefix)) continue
    const relPath = path.slice(prefix.length)
    if (!isSafeReleasePath(relPath)) continue
    const src = worldFiles.get(path)!
    entries.push([relPath, sha256(typeof src === 'object' ? src.text : readFileSync(src))])
  }
  if (entries.length) ownReleaseFiles = Object.fromEntries(entries)
  else ownRelease = null
}
// The page tells its build by the module script it actually loads (engine/page/build-skew.ts `ownBuild`), so name the
// same file here: the realm page's entry script, never the first main-*.js that happens to sort first.
ownMain = (() => {
  for (const m of realmPage.matchAll(/<script\b[^>]*\btype="module"[^>]*>/g)) {
    const src = /\bsrc="([^"]+)"/.exec(m[0])?.[1]
    const path = src ? new URL(src, 'https://page.invalid/sf/').pathname.replace(/^\/+/, '') : ''
    if (/^assets\/main-[^/]+\.js$/.test(path) && Object.hasOwn(ownFiles, path)) return path
  }
  return null
})()
const ownTotalFiles = worldFiles.size + 5 + (ownRelease ? 1 : 0)
const versionHeadroom = Math.max(0, VERSION_MAX_FILES - VERSION_FILE_RESERVE - ownTotalFiles)
let carryDir = raw('carry') && resolve(raw('carry')!)
// assemble() clears its output first, so an earlier build cannot be carried from the folder about to be written.
for (const folder of ['dist-world', 'dist-world-dev']) {
  if (carryDir && resolve(carryDir) === join(here, folder)) fail(`--carry ${carryDir} is the folder this run clears first: copy it aside and pass the copy, or use --carry-from <origin>`)
}
const carryFrom = raw('carry-from')
const warnPrefix = process.env.GITHUB_ACTIONS ? '::warning::' : ''
let fetchWhy: string | null = null
try {
  if (carryFrom) {
    carryDir = tempCarryDir = mkdtempSync(join(tmpdir(), 'vw-carry-'))
    const headers: Record<string, string> = process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
      ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET }
      : {}
    fetchWhy = await fetchCarry(carryFrom, carryDir, { current: buildId, currentRelease: ownRelease, now, versionHeadroom, headers })
  }
  carried = carryDir ? readCarry(carryDir, { current: buildId, currentRelease: ownRelease, now, versionHeadroom }) : { builds: [], releases: [], files: new Map(), dropped: [], why: null }
} catch (error) {
  const code = String((error as Thrown)?.cause?.code ?? (error as Thrown)?.code ?? (error as Thrown)?.name ?? 'error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
  console.log(`${warnPrefix}assemble: carry failed (${code}); continuing without carried files.`)
  carried = { builds: [], releases: [], files: new Map(), dropped: [], why: null }
}
if (fetchWhy) {
  const note = carried.files.size > 0
    ? `assemble: carry incomplete: ${fetchWhy}`
    : `assemble: carried no earlier builds: ${fetchWhy}. Pages open on them lose chunks they have not loaded yet.`
  console.log(`${warnPrefix}${note}`)
}
if (carried.why) console.log(`${warnPrefix}assemble: carried no earlier builds: ${carried.why}`)
// A path this build serves with other bytes is not an earlier build's any more: its list must say what is served.
for (const b of carried.builds) for (const [path, sha] of Object.entries(b.files)) {
  if (ownFiles[path] && ownFiles[path] !== sha) { delete b.files[path]; carried.files.delete(path); carried.dropped.push(`${path} (${b.id})`) }
}
if (carried.dropped.length) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}assemble: ${carried.dropped.length} earlier file(s) were missing or changed and are not carried: ${carried.dropped.slice(0, 5).join(', ')}`)
}

const siteFiles = new Map<string, Placed>()
let siteHeaders = ''
if (!worldOnly) { // dist/ is not written: the site is not read
for (const file of files(site)) {
  const path = relative(site, file).split(sep).join('/')
  if (path === '_headers') { siteHeaders = readFileSync(file, 'utf8'); continue }
  siteFiles.set(path, file)
}
// zahynailo.dev's "/" opens the live city behind its still (#708, #2288, landing.ts): the landing's files beside the
// site's, the view's record named on the page, and their caching. A missing landing fails above, so a site deploy can
// never silently leave the page its still alone (#2423).
const landingAt = join(realm, 'landing')
const landing = landingFiles(landingAt)
for (const [path, from] of landing) {
  if (siteFiles.has(path)) fail(`/${path} comes from both the site and the landing (${relative(repo, landingAt)})`)
  siteFiles.set(path, from)
}
if (!siteFiles.has('index.html') || !siteFiles.has('lite/index.html')) fail(`${relative(repo, site)} holds no front page at / and /lite/: cd services/site && npm run build`)
siteFiles.set('index.html', { text: landingFront(readFileSync(siteFiles.get('index.html') as string, 'utf8'), landing.map(([path]) => path)) })
siteHeaders = `${siteHeaders.trimEnd()}

${LANDING_HEADERS}`
}

const personal = 'https://zahynailo.dev'
const worldOrigin = dev ? DEV_WORLD_ORIGIN : WORLD_ORIGIN
const master = masterOf(process.env.WORLD_MASTER ?? (dev ? DEV_WORLD_MASTER : WORLD_MASTER))
const FAVICON = '<link rel="icon" href="/icons/favicon.png" sizes="32x32" type="image/png">'
const TITLE = dev ? 'Voxelwright (Dev) — San Francisco' : 'voxels.world — San Francisco'
const DESCRIPTION = 'Walk or drive through a full-scale San Francisco made of 10 cm voxels. Play in your browser at voxels.world.'
const CARD_ALT = 'The voxels.world wordmark and voxel globe above the words San Francisco, under three sports cars on a rain-slicked North Beach street facing the lit Transamerica Pyramid.'
const OG_IMAGE_HASH = sha256(readFileSync(join(here, 'og-world.png'))).slice(0, 8)
const attr = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
function worldPage(html: string): string {
  // The built realm embeds its board destinations as JSON. Leave third-party and realm asset URLs alone.
  // It opens on the map, as if PLAY had been pressed (#708, main.ts): the first view is zahynailo.dev's landing now.
  const page = html.replace(/(["'])\/blog\//g, `$1${personal}/blog/`)
    .replace(/<html\b/, `<html ${dev ? '' : 'data-public-release '}data-opens="map"`)
    .replace(/<title>[^<]*<\/title>/, `<title>${attr(TITLE)}</title>`)
    .replace('<link rel="icon" href="data:,">', '')
    .replace(/(<script type="application\/json" id="realm">)([\s\S]*?)(<\/script>)/, (all: string, open: string, json: string, close: string) => {
      if (!master) return all
      // The one place a master is named for this site's visitors (engine/page/local.ts `Rules.lobbies`): never the address.
      // The stamp sf/build.mjs wrote into the page: only its rules are added to.
      const realm: { rules?: object } = JSON.parse(json)
      realm.rules = { ...realm.rules, lobbies: { master } }
      return `${open}${JSON.stringify(realm).replace(/</g, '\\u003c')}${close}`
    })
  const themeMeta = /<meta\s+name="theme-color"/i.test(page) ? '' : '<meta name="theme-color" content="#10141a">\n'
  const robotsMeta = dev ? '<meta name="robots" content="noindex, nofollow">\n' : ''
  return withPublicLaunch(page.replace('</head>', `${FAVICON}\n${themeMeta}${robotsMeta}<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="voxels.world">
<link rel="canonical" href="${worldOrigin}/">
<meta name="description" content="${attr(DESCRIPTION)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="voxels.world">
<meta property="og:title" content="${attr(TITLE)}">
<meta property="og:description" content="${attr(DESCRIPTION)}">
<meta property="og:url" content="${worldOrigin}/">
<meta property="og:image" content="${worldOrigin}/og.png?v=${OG_IMAGE_HASH}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${attr(CARD_ALT)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${attr(TITLE)}">
<meta name="twitter:description" content="${attr(DESCRIPTION)}">
<meta name="twitter:image" content="${worldOrigin}/og.png?v=${OG_IMAGE_HASH}">
<meta name="twitter:image:alt" content="${attr(CARD_ALT)}">
</head>`))
}

// The world's 404, in the realm's dark (#10141a) with the kit's plate colours. No inline script, so nothing to hash.
const NOT_FOUND = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found · voxels.world</title>${FAVICON}<meta name="robots" content="noindex">
<style>
:root { color-scheme: dark; }
html, body { margin: 0; min-height: 100%; background: #10141a; color: #e8ebf2; }
body { display: grid; place-items: center; min-height: 100vh; padding: 16px; box-sizing: border-box; font: 400 1rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { box-sizing: border-box; inline-size: min(30rem, 100%); padding: 28px 28px 28px 24px; background: #1a2029; border-inline-start: 8px solid #fff600; box-shadow: 4px 5px 0 rgb(0 0 0 / 0.45); }
p.code { margin: 0 0 8px; font: 600 0.75rem/1.4 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; color: #fff600; }
h1 { margin: 0 0 12px; font-size: 1.5rem; line-height: 1.25; font-weight: 650; }
p { margin: 0; color: #b4bccb; text-wrap: pretty; }
a { color: #e8ebf2; text-underline-offset: 3px; }
a:hover, a:focus-visible { color: #fff600; }
a.home { display: inline-block; margin-top: 20px; padding: 10px 16px; background: #fff600; color: #0a0f3d; font-weight: 650; text-decoration: none; }
a.home:hover, a.home:focus-visible { background: #fbfcff; color: #0a0f3d; }
</style></head><body><main><p class="code">404</p><h1>Page not found</h1>
<p>Nothing lives at this address. The city is still here, and so is <a href="${personal}/blog/">Pavlo’s blog</a>.</p>
<a class="home" href="/">Return to San Francisco</a></main></body></html>`

/** `'sha256-…'` of each inline script (one with no src) in the page, its exact bytes between the tags. */
function inlineScriptHashes(html: string) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs]) => !/\bsrc\s*=/i.test(attrs))
    .map(([, , body]) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`)
}

const cloneOrCopy = (from: string, to: string) => {
  if (process.platform === 'linux') {
    try { linkSync(from, to); return } catch { /* cross-device or existing */ }
  }
  try { copyFileSync(from, to, fsConstants.COPYFILE_FICLONE) } catch { cpSync(from, to) }
}

function assemble(folder: string, entries: Map<string, Placed>, headers: string, world: boolean) {
  const out = join(here, folder)
  rmSync(out, { recursive: true, force: true })
  const hashes = new Set<string>()
  const page = (path: string, html: string) => {
    for (const hash of inlineScriptHashes(html)) hashes.add(hash)
    writeFileSync(join(out, path), html)
  }
  for (const [path, from] of entries) {
    mkdirSync(dirname(join(out, path)), { recursive: true })
    if (typeof from === 'object') { writeFileSync(join(out, path), from.text); continue }
    if (!world || !path.endsWith('.html')) { cloneOrCopy(from, join(out, path)); continue }
    const html = readFileSync(from, 'utf8')
    page(path, path === 'index.html' ? worldPage(html) : html)
  }

  if (world) {
    // Earlier builds' chunks (#1732) and releases (#2264): beside the new ones, never in `entries`, so no old shell enters the precache.
    let carriedCount = 0
    for (const [path, from] of carried.files) {
      if (entries.has(path)) continue
      mkdirSync(dirname(join(out, path)), { recursive: true })
      cloneOrCopy(from, join(out, path))
      carriedCount++
    }
    const releases: ListedRelease[] = []
    if (ownRelease) {
      const indexPath = releaseCarryIndexPath(ownRelease)
      const indexText = releaseCarryIndex(ownRelease, ownReleaseFiles)
      mkdirSync(dirname(join(out, indexPath)), { recursive: true })
      writeFileSync(join(out, indexPath), indexText)
      releases.push({ id: ownRelease, live: new Date(now).toISOString(), index: indexPath, sha256: sha256(indexText), files: Object.keys(ownReleaseFiles).length })
    }
    for (const r of carried.releases) {
      mkdirSync(dirname(join(out, r.index)), { recursive: true })
      writeFileSync(join(out, r.index), r.indexText)
      const { indexText: _, ...meta } = r
      releases.push(meta)
    }
    const builds: ListedBuild[] = [{ id: buildId, commit: realmCommit ?? '', live: new Date(now).toISOString(), files: ownFiles }, ...carried.builds]
    writeFileSync(join(out, 'build.json'), JSON.stringify({
      version: BUILD_SCHEMA,
      id: buildId,
      commit: realmCommit ?? '',
      main: ownMain,
      ...(ownRelease ? { release: ownRelease } : {}),
      // What the pages speak to a shared server: play-server/update.mjs keeps the owner's on one they can join.
      ...(realmProto === null ? {} : { proto: realmProto }),
      builds,
      ...(releases.length ? { releases } : {}),
    } satisfies BuildJson) + '\n')
    console.log(`deploy/${folder}: build ${buildId}, carrying ${carriedCount} file(s) (${carried.builds.length} earlier build(s), ${carried.releases.length} earlier release(s))`)
    page('404.html', NOT_FOUND)
    const audioRules = ['auth/', 'staging/', 'mcp'].map((path) => `Disallow: ${AUDIO_PREFIX}/${path}`).join('\n')
    writeFileSync(join(out, 'robots.txt'), dev ? 'User-agent: *\nDisallow: /\n' : `User-agent: *\nAllow: /\n${audioRules}\n`)
    // Build the PWA service worker with a deterministic shell version and precache list from the assembled output.
    const isCoreShell = (p: string) => (
      p === 'manifest.webmanifest' ||
      p === 'logo.png' ||
      p === 'icons/favicon.png' ||
      p === 'page/main.js' ||
      p === 'page/core.wasm' ||
      /^assets\/(?:main|core)-[^/]+\.(?:js|wasm)$/.test(p) ||
      /^kit\/voxelmorphism(?:-[0-9a-f]+)?\.css$/.test(p) ||
      /^loader-card-(?:wide|upright)-0-[^/]+\.webp$/.test(p) || // (The first postcard, so a launch from the cache has its picture at once.)
      p === 'kit/fonts/vox-zakon/vox-zakon-400-normal.woff2' ||
      p === 'kit/fonts/vox-zakon/vox-zakon-text-400-normal.woff2' ||
      p === 'kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2' ||
      /^icons\/icon-(?:192|512)\.png$/.test(p)
    )
    const precachePaths = [...entries.keys()].filter(isCoreShell).sort()
    const shellHash = createHash('sha256')
    for (const rel of ['index.html', ...precachePaths]) {
      const full = join(out, rel)
      if (existsSync(full)) shellHash.update(rel).update('\0').update(readFileSync(full))
    }
    const shellVersion = shellHash.digest('hex').slice(0, 12)
    const precacheUrls = ['/', ...precachePaths.map((p) => `/${p}`)]
    // Each placeholder must be there exactly once: a missed one would ship the dev defaults and never refresh the shell.
    const fill = (text: string, placeholder: string, value: string) => {
      const parts = text.split(placeholder)
      if (parts.length !== 2) fail(`sw.js has ${parts.length - 1} copies of ${placeholder}, expected exactly 1`)
      return parts.join(value)
    }
    let swSource = (browserScript(here, 'sw.js') as { text?: string }).text ?? readFileSync(join(here, 'sw.js'), 'utf8')
    swSource = fill(swSource, "/*SHELL_VERSION*/'dev'", JSON.stringify(shellVersion))
    swSource = fill(swSource, "/*PRECACHE*/['/', '/manifest.webmanifest', '/icons/favicon.png']", JSON.stringify(precacheUrls))
    writeFileSync(join(out, 'sw.js'), swSource)

    const security = Object.entries(securityHeaders([...hashes].sort())).map(([name, value]) => `  ${name}: ${value}`)
    // Workers static assets reads at most 2,000 characters a line.
    if (security.some((line) => line.length >= 2000)) fail('a security header line is over 2,000 characters: too many inline scripts')
    const worldHeaders = [
      '# The realm (engine/dist-sf). Security headers on everything (worker.ts holds them; the CSP names the inline',
      '# scripts of the pages above by hash). The release pointer is asked for every time, so a new pin shows at once; the',
      '# release itself and the binary files are sent by worker.ts, which sets their headers; their stored .br copies are',
      '# static (engine/page/stored.ts decodes them) and get the same caching here.',
      '/*',
      ...security,
      ...(dev ? ['  X-Robots-Tag: noindex, nofollow'] : []),
      '/current.json',
      '  Cache-Control: no-cache',
      '# The live build and the earlier builds whose chunks are still served (carry.ts, #1732).',
      '/build.json',
      '  Cache-Control: no-cache',
      '# The service worker is revalidated on every visit so shell updates take effect promptly.',
      '/sw.js',
      '  Cache-Control: no-cache',
      '/manifest.webmanifest',
      '  Content-Type: application/manifest+json; charset=utf-8',
      '  Cache-Control: public, max-age=3600',
      '/icons/*',
      '  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000',
      '# The loader\'s postcards are named by their content (and so were the pictures of earlier builds still carried).',
      '/loading-*.webp',
      '  Cache-Control: public, max-age=31536000, immutable',
      '/loader-*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '# Content-hashed engine bundles, chunks, WebAssembly core and stylesheet.',
      '/assets/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '/kit/voxelmorphism-*.css',
      '  Cache-Control: public, max-age=31536000, immutable',
      '# Fonts keep their names but almost never change: a week, then checked in the background for a month.',
      '/kit/fonts/*',
      '  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000',
      '# Pre-generated AI audio beds and SFX change only with an audio pack rebuild.',
      '/page/sound/ai/*',
      '  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000',
      '# Sculpted 5-tier VLOD1 car packages (sf/build.mjs --sculpted-dir): static assets served with zero Worker requests.',
      '/sculpted/*',
      `  Cache-Control: ${BAY_CACHE}`,
      '/releases/*',
      `  Cache-Control: ${RELEASE_CACHE}`,
      '/bay/*',
      `  Cache-Control: ${BAY_CACHE}`,
      '',
      headers,
    ].join('\n')
    const over = worldHeaders.split('\n').find((line) => line.length >= 2000)
    if (over) fail(`a _headers line in ${folder} is ${over.length} characters: Workers static assets allows under 2,000`)
    writeFileSync(join(out, '_headers'), worldHeaders)
    writeFileSync(join(out, '_redirects'), phraseRedirects(entries.keys()))
  } else if (headers) {
    const over = headers.split('\n').find((line) => line.length >= 2000)
    if (over) fail(`a _headers line in ${folder} is ${over.length} characters: Workers static assets allows under 2,000`)
    writeFileSync(join(out, '_headers'), headers)
  }
  const all = files(out), bytes = all.reduce((n, f) => n + statSync(f).size, 0), biggest = Math.max(...all.map((f) => statSync(f).size))
  console.log(`deploy/${folder}: ${all.length} files, ${(bytes / 1048576).toFixed(1)} MB, largest ${(biggest / 1048576).toFixed(1)} MB`)
  if (all.length > 20000) fail('more than 20,000 files: over the Workers Free plan limit for static assets')
  if (biggest > 25 * 1048576) fail('a file over 25 MiB: over the Workers limit for one static asset')
}

if (!worldOnly) assemble('dist', siteFiles, siteHeaders, false)
if (!siteOnly) assemble(dev ? 'dist-world-dev' : 'dist-world', worldFiles, '', true)
} catch (err) {
  if (err instanceof AssembleError) {
    console.error(`assemble: ${err.message}`)
    exitCode = 1
  } else {
    throw err
  }
} finally {
  if (tempCarryDir) rmSync(tempCarryDir, { recursive: true, force: true })
}
if (exitCode) process.exit(exitCode)
