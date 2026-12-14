// When a lazy part of the page fails to load because the site moved on to a newer build (#1732). A deploy replaces the
// whole asset set; services/deploy/carry.mjs keeps earlier builds' chunks for a day, and past that an open page's
// `import('../gtao.ts')` gets the 404 page ("Importing a module script failed" on WebKit). The feature that asked
// stays off, as before, but the player is told why and offered a reload: the save keeps where they were (remember.ts
// writes the place as they move, save.ts flushes on pagehide), so the reload brings them back to it.
//
// One owner for the rule: a feature's lazy-load rejection calls `noteLazyFailure(feature, error)`. Only an error that
// reads as a module that would not load is probed; the live build comes from `/build.json` (deploy/assemble.mjs) and
// this page's from its realm record (sf/build.mjs stamps `commit`). The notice shows once a page load.

/** What a failed lazy load means: a newer build is live (`skew`), this build is still live (`same`), or no telling. */
export type Skew = 'skew' | 'same' | 'unknown'

/** The browsers' words for a module script that could not be fetched or evaluated as a module. */
const CHUNK_LOAD = /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module/i

/** True where the error reads as a lazy chunk that would not load (not a failure inside the feature itself). */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return CHUNK_LOAD.test(message)
}

/** The decision, from this page's build and the live one's. Either unknown (no stamp, no answer) is no telling. */
export function skewOf(own: string | null | undefined, live: string | null | undefined): Skew {
  if (!own || !live) return 'unknown'
  return own === live ? 'same' : 'skew'
}

/** This page's build: the realm record's `commit` (sf/build.mjs), or null on a page without one. */
export function ownBuild(doc: Pick<Document, 'getElementById'> | null = typeof document === 'undefined' ? null : document): string | null {
  try {
    const text = doc?.getElementById('realm')?.textContent
    const commit = text ? (JSON.parse(text) as { commit?: unknown }).commit : null
    return typeof commit === 'string' && commit ? commit : null
  } catch { return null }
}

/** The live build: `/build.json`'s `commit`, asked past every cache, or null when it cannot be read. */
export async function liveBuild(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetcher('/build.json', { cache: 'no-store' })
    if (!res.ok) return null
    const commit = (await res.json() as { commit?: unknown }).commit
    return typeof commit === 'string' && commit ? commit : null
  } catch { return null }
}

let probe: Promise<Skew> | null = null
let shown = false

/**
 * A lazy feature's load failed: when the page's build is no longer live, say so once, with a reload. Returns what was
 * decided (for logs and tests). Never throws.
 */
export function noteLazyFailure(feature: string, error: unknown, o: { fetcher?: typeof fetch; own?: string | null; show?: (feature: string) => void } = {}): Promise<Skew> {
  if (!isChunkLoadError(error)) return Promise.resolve('unknown')
  // One probe a page load: the build does not change back, and a dozen features failing at once ask once.
  probe ??= liveBuild(o.fetcher).then((live) => skewOf(o.own !== undefined ? o.own : ownBuild(), live))
  return probe.then((skew) => {
    if (skew === 'skew' && !shown) {
      shown = true
      console.warn(`${feature} could not load: a newer version of the game is live`)
      try { (o.show ?? showNewVersion)(feature) } catch { /* a notice that cannot draw must not break the frame */ }
    } else if (skew !== 'skew') {
      probe = null // the next failure asks again: the deploy may land between them
    }
    return skew
  })
}

/** For tests: forget the probe and the notice. */
export function resetBuildSkew(): void { probe = null; shown = false }

/** The plain notice with a reload. The reload keeps the player's place (the save flushes on pagehide). */
function showNewVersion(_feature: string): void {
  if (typeof document === 'undefined' || document.getElementById('new-version')) return
  const box = document.createElement('div')
  box.id = 'new-version'
  box.setAttribute('role', 'status')
  box.style.cssText = 'position:fixed;left:50%;bottom:max(16px,env(safe-area-inset-bottom));transform:translateX(-50%);display:flex;gap:12px;align-items:center;max-width:min(560px,calc(100vw - 32px));padding:10px 12px 10px 16px;font:500 16px/1.4 system-ui,sans-serif;color:#e8ebf2;background:#1a2029;border-inline-start:6px solid #fff600;box-shadow:4px 5px 0 rgb(0 0 0/.45);z-index:2147483000'
  const words = document.createElement('span')
  words.textContent = 'A new version is ready. Reload to get it and pick up where you left off.'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = 'Reload'
  reload.style.cssText = 'flex:none;padding:8px 14px;border:0;background:#fff600;color:#0a0f3d;font:650 15px system-ui,sans-serif;cursor:pointer'
  reload.addEventListener('click', () => location.reload())
  const later = document.createElement('button')
  later.type = 'button'
  later.textContent = 'Later'
  later.setAttribute('aria-label', 'Keep playing on this version')
  later.style.cssText = 'flex:none;padding:8px 10px;border:0;background:none;color:#b4bccb;font:500 15px system-ui,sans-serif;cursor:pointer'
  later.addEventListener('click', () => box.remove())
  box.append(words, reload, later)
  document.body.append(box)
}
