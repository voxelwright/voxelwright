// The HUD reads the safe area off a probe's computed style (play-hud.ts `safe`, #974). It read it every frame: a read of
// a computed style makes the browser bring every pending style change up to date there and then, on the page's thread,
// 0.5 ms a frame on a ROG Ally in a chase. Now it is read once and kept until the window's size, turn or full screen
// changes (`keptRead`). This counts the reads over frames with a stand-in window and document: one, then one more after
// each change, and none between.
//
//   node test/hud-style-reads.mjs
import { readPlayHud } from './lib/page-source.ts'
import { readFileSync } from 'node:fs'
import { cachedLayoutRead, keptRead } from '../page/play-hud.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A stand-in for the window or the document: keeps its listeners, and `fire(name)` calls them. */
const target = () => {
  const on = new Map()
  return { addEventListener: (name, fn) => on.set(name, [...(on.get(name) ?? []), fn]), fire: (name) => { for (const fn of on.get(name) ?? []) fn() } }
}
const win = target(), doc = target()
let reads = 0, inset = 0
const safe = keptRead(() => { reads++; return { top: inset, right: 0, bottom: inset, left: 0 } }, win, doc)

const FRAMES = 600
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 1, `${FRAMES} frames, nothing changed: ${reads} computed-style read (want 1)`)
inset = 47
win.fire('resize')
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 2 && safe().top === 47, `the window resized: read again once (${reads - 1}), and the new inset is used (${safe().top} px)`)
win.fire('orientationchange')
doc.fire('fullscreenchange')
for (let i = 0; i < FRAMES; i++) safe()
check(reads === 3, `turned and full screen in one frame: one more read (${reads - 2})`)

// #1491: cue layout reads (`offsetWidth`/`getBoundingClientRect`/`getComputedStyle`) are cached across steady frames
// and batched strictly before class/style writes so active cues do not force synchronous reflows every frame.
const win2 = target(), doc2 = target()
let cueReads = 0, curW = 120
const cueCache = cachedLayoutRead(() => { cueReads++; return { w: curW } }, 500, win2, doc2)
for (let f = 0; f < 25; f++) cueCache.get('1920x1080|0|0|0|0|-1|2|BFly|1', f * 16)
check(cueReads === 1, `25 steady cue frames (400 ms < 500 ms TTL): ${cueReads} layout read (want 1)`)
curW = 144
cueCache.get('1920x1080|0|0|0|0|-1|2|BFly|1', 516)
check(cueReads === 2, `TTL expiry (516 ms >= 500 ms) refreshes cue layout once (${cueReads})`)
cueCache.get('1920x1080|0|0|0|0|0|2|BFly|1', 532)
check(cueReads === 3, `state key change refreshes cue layout immediately (${cueReads})`)
win2.fire('resize')
cueCache.get('1920x1080|0|0|0|0|0|2|BFly|1', 548)
check(cueReads === 4, `resize invalidates cue layout cache (${cueReads})`)
cueCache.invalidate()
cueCache.get('1920x1080|0|0|0|0|0|2|BFly|1', 564)
check(cueReads === 5, `explicit invalidate() forces a fresh read (${cueReads})`)

const cueSrc = readFileSync(new URL('../page/play-hud/cues.ts', import.meta.url), 'utf8')
const readIdx = cueSrc.indexOf('cueGeom = cueLayout.get(')
const aimWriteIdx = cueSrc.indexOf("html.classList.toggle('aim-body', wantAimBody)")
const drawerWriteIdx = cueSrc.indexOf("html.classList.toggle('drawer', drawer)")
const onWriteIdx = cueSrc.indexOf("el.classList.toggle('on', want)")
check(
  readIdx > 0 && aimWriteIdx > readIdx && drawerWriteIdx > readIdx && onWriteIdx > readIdx,
  `play-hud.ts batches cue layout reads before classList writes (read=${readIdx}, aim=${aimWriteIdx}, drawer=${drawerWriteIdx}, on=${onWriteIdx})`,
)
check(cueSrc.includes('place(cues, drawX, drawY, cueZoom)'), 'play-hud.ts passes cached cueZoom into place(cues, ...) to avoid post-write currentCSSZoom read')

// #2120: touch lens decoration is triggered by DOM additions / mode transitions rather than polling querySelectorAll every 250 ms,
// and Settings-only DOM/string sync in realm-ui/controls.ts is skipped while panel.hidden is true (re-synced immediately on open).
const hudSrc = readPlayHud()
check(
  !hudSrc.includes('now - lensAt >= 250') && hudSrc.includes('lensDirty') && hudSrc.includes('lensObs?.takeRecords()'),
  'play-hud/touch.ts gates lensUp() on lensDirty / MutationObserver instead of polling every 250 ms',
)
const controlsSrc = readFileSync(new URL('../page/realm-ui/controls.ts', import.meta.url), 'utf8')
const worldSrc = readFileSync(new URL('../page/realm-ui/world.ts', import.meta.url), 'utf8')
const shownHourDeclIdx = worldSrc.indexOf('let shownHour = NaN')
const skySyncIdx = worldSrc.indexOf('function syncSky()')
const worldInitIdx = controlsSrc.indexOf('const world = bindWorld(')
const syncFnDeclIdx = controlsSrc.indexOf('function syncPanelControls()')
const foldedDeclIdx = controlsSrc.indexOf('const folded = (on: boolean) =>')
const watchIdx = controlsSrc.indexOf('page.watch((gap) =>')
const toolSyncIdx = controlsSrc.indexOf('const t = page.tool()', watchIdx)
check(
  shownHourDeclIdx > 0 && skySyncIdx > shownHourDeclIdx && worldSrc.indexOf('return { syncSky, syncWindowFx }') > skySyncIdx &&
    worldInitIdx > 0 && syncFnDeclIdx > worldInitIdx && foldedDeclIdx > syncFnDeclIdx &&
    controlsSrc.slice(syncFnDeclIdx, foldedDeclIdx).includes('world.syncSky()') &&
    controlsSrc.indexOf('folded(coarse.matches)') > foldedDeclIdx,
  'realm-ui initializes the hour cache before syncSky, and binds the world before syncPanelControls and desktop fold (no TDZ)',
)
check(
  watchIdx > 0 && controlsSrc.slice(watchIdx, toolSyncIdx).includes('if (!panel.hidden) syncPanelControls()') && controlsSrc.includes('if (isOpen) syncPanelControls()') && toolSyncIdx > watchIdx,
  'realm-ui/controls.ts skips hidden Settings DOM/string sync per frame, syncs immediately on open, and keeps external tool radios synced every frame',
)

// #2855: hud.ts defers periodic notice & chrome layout reads to post-frame macrotasks instead of forcing
// synchronous style+layout recalculations mid-rAF during bursts of DOM HUD updates.
const overlayHudSrc = readFileSync(new URL('../page/hud.ts', import.meta.url), 'utf8')
const frameIdx = overlayHudSrc.indexOf('frame(project, avoid)')
const frameBody = frameIdx > 0 ? overlayHudSrc.slice(frameIdx) : ''
check(
  frameBody.includes('noticeCheckTimer = setTimeout(') && frameBody.includes('chromeCheckTimer = setTimeout('),
  'hud.ts defers periodic notice and chrome obstacle getBoundingClientRect refreshes to post-frame macrotasks',
)

console.log(failures.length ? `hud-style-reads: ${failures.length} failed` : 'hud-style-reads: ok')
process.exit(failures.length ? 1 : 0)
