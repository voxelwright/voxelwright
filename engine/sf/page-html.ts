// The one owner of how the realm's page (sf/index.html) is made: engine/page/index.html with what a build puts in it.
// sf/build.ts writes it with assembleSfPage. The live overlay (test/sf-overlay.mjs) reads a built page's parts back
// with sfPageParts and puts them in its checkout's own template, so a playtest never runs an old build's HTML and CSS.

import type { PlaceManifest } from '../runtime/place-manifest.ts'

/** JSON as it is carried in a `<script type="application/json">`: nothing in it can close the tag. */
export const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
export const placeManifestTag = (manifest: PlaceManifest) => `<script type="application/json" id="place-manifest">${scriptJson(manifest)}</script>\n`

const TITLE = /<title>[^<]*<\/title>/
const CANVAS = '<body>\n<canvas></canvas>\n'
// The template's script: today's, and those an older frozen snapshot's template loads.
const ENTRY = /<script type="module" src="\/(?:games\/voxels-world\/(?:src|places\/sf)\/client|page\/main)\.ts">/

// (A function as the replacement: a `$` in a name or in the realm's record stays a `$`.)
const swap = (html: string, at: RegExp | string, put: string) => {
  if (!(typeof at === 'string' ? html.includes(at) : at.test(html))) throw new Error(`page/index.html has no ${at}: change sf/page-html.ts`)
  return html.replace(at, () => put)
}

/** What a build puts in the template. */
export interface SfPageParts {
  title: string | null
  /** The `<link>`s after the main script's own. */
  preloads: string
  eggMedia: boolean
  /** The loader's markup (loading-page.ts). */
  loader: string
  /** The tag placeManifestTag makes. */
  placeManifest: string
  realmJson: string | null
}
/** The parts of a page to make: `mainScriptHref` is the address of its script. */
export interface SfPage extends Partial<SfPageParts> { mainScriptHref: string }

/**
 * The realm's page from `template` (engine/page/index.html). A part not given is left out; with no `title` the
 * template's own title stays, with nothing added to the head. `realmJson` is the record as scriptJson writes it.
 */
export function assembleSfPage(template: string, { title = null, mainScriptHref, preloads = '', eggMedia = false, loader = '', placeManifest = '', realmJson = null }: SfPage) {
  let html = template
  if (title !== null) html = swap(html, TITLE, `<title>${title}</title><link rel="icon" href="data:,"><link rel="modulepreload" href="${mainScriptHref}"><!--vw-preloads-->${preloads}<!--/vw-preloads-->`)
  html = swap(html, CANVAS, `<body${eggMedia ? ' data-egg-media' : ''}>\n<canvas></canvas>\n${loader ? `${loader}\n` : ''}`)
  const realm = realmJson === null ? '' : `<script type="application/json" id="realm">${realmJson}</script>\n`
  return swap(html, ENTRY, `${placeManifest}${realm}<script type="module" src="${mainScriptHref}">`)
}

const json = (html: string, id: string) => new RegExp(`<script type="application/json" id="${id}">[\\s\\S]*?</script>\n?`).exec(html)?.[0] ?? ''

/** The parts a built page was assembled from: assembleSfPage's arguments, but for the script's address. */
export function sfPageParts(built: string): SfPageParts {
  const head = /<title>([^<]*)<\/title><link rel="icon" href="data:,"><link rel="modulepreload" href="[^"]*">(?:<!--vw-preloads-->([\s\S]*?)<!--\/vw-preloads-->)?/.exec(built)
  // The loader (page/loading.html) is one comment, its markup and one script, right after the canvas.
  const body = /<body([^>]*)>\n<canvas><\/canvas>\n(<!-- The loader[\s\S]*?<\/script>\n)?/.exec(built)
  return {
    title: head?.[1] ?? null,
    preloads: head?.[2] ?? '',
    eggMedia: Boolean(body?.[1].includes('data-egg-media')),
    loader: body?.[2] ?? '',
    placeManifest: json(built, 'place-manifest'),
    realmJson: /<script type="application\/json" id="realm">([\s\S]*?)<\/script>/.exec(built)?.[1] ?? null,
  }
}
