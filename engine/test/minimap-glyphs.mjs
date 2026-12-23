// The minimap's north 'N' is drawn from a sprite painted off the page (minimap.ts `glyphSprites`, #974). It was
// `fillText` after a `font` set on the overlay's canvas, which is in the page: a font set there makes the browser bring
// the page's pending style changes up to date first, 0.75 ms a repaint on a ROG Ally in a chase. This counts font sets
// on the page's canvas (none) and sprites painted (one a place within a device pixel) over repaints with a stand-in
// canvas, and that the sprite lands where `fillText` centred would put the glyph, to an eighth of a device pixel.
//
//   node test/minimap-glyphs.mjs
import { glyphSprites } from '../page/minimap.ts'
import { createMapSearch } from '../page/minimap/search.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A 2D context that counts font sets and keeps where each glyph and each image went. */
const context = () => {
  const log = { fonts: 0, texts: [], images: [] }
  let transform = [1, 0, 0, 1, 0, 0]
  const ctx = {
    log,
    set font(_) { log.fonts++ },
    fillStyle: '', textAlign: '', textBaseline: '',
    setTransform: (...m) => { transform = m },
    save() {}, restore() {},
    fillText: (text, x, y) => log.texts.push({ text, x: x * transform[0], y: y * transform[3] }),
    drawImage: (img, x, y) => log.images.push({ img, x, y }),
  }
  return ctx
}
const made = []
const glyphs = glyphSprites((w, h) => { const c = { w, h, ctx: context(), getContext: (_, o) => { c.opts = o; return c.ctx } }; made.push(c); return c })
const page = context()
const FONT = '700 8.5px ui-monospace, SFMono-Regular, Menlo, monospace'

for (let i = 0; i < 600; i++) glyphs.draw(page, 'N', FONT, '#ede7dc', 61.3, 9.7, 1.5)
check(page.log.fonts === 0, `600 repaints of the N: ${page.log.fonts} font sets on the page's canvas`)
check(glyphs.painted === 1 && made[0].ctx.log.fonts === 1, `one sprite painted (${glyphs.painted}), its font set once, off the page`)

// Where it lands: the sprite's middle is where the glyph's middle was, to an eighth of a device pixel.
let worst = 0
for (let i = 0; i < 200; i++) {
  const x = 40 + i * 0.037, y = 12 + i * 0.021, dpr = [1, 1.5, 2, 2.5][i % 4]
  const before = page.log.images.length
  glyphs.draw(page, 'N', FONT, '#ede7dc', x, y, dpr)
  const im = page.log.images[before], sprite = made.find((c) => c === im.img), text = sprite.ctx.log.texts[0]
  worst = Math.max(worst, Math.abs(im.x + text.x - x * dpr), Math.abs(im.y + text.y - y * dpr))
}
check(worst <= 0.125 + 1e-9, `the glyph lands within ${worst.toFixed(3)} device px of where fillText put it (want 0.125 or less)`)
check(glyphs.painted <= 1 + 4 * 16, `sprites stay few: ${glyphs.painted} for 200 places at four pixel ratios`)
check(!glyphSprites(null).draw(page, 'N', FONT, '#fff', 1, 1, 1), 'with no OffscreenCanvas it says so, and the caller sets the font itself')

// Regression check (#1602): createMapSearch calls rebuildCategoryPills() during construction;
// it must bind s.getSearchIndex before calling it rather than invoking the uninitialized placeholder.
{
  const makeEl = () => ({
    className: '', textContent: '', innerHTML: '', value: '', hidden: false,
    dataset: {}, style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {},
    addEventListener() {}, append() {}, appendChild(c) { return c }, replaceChildren() {},
    querySelectorAll: () => [],
  })
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevAdd = globalThis.addEventListener
  globalThis.document = { createElement: () => makeEl(), body: makeEl(), documentElement: makeEl() }
  globalThis.window = { addEventListener() {}, visualViewport: null, innerHeight: 800, innerWidth: 1280 }
  globalThis.addEventListener = () => {}
  try {
    const stub = {
      opts: {}, map: null, placesPayload: null, searchIndex: null, categoryPillsDirty: true,
      searchCategoryId: null, searchOpen: false, searchCommitted: false, searchQuery: '',
      searchInViewOnly: false, searchResults: [], searchTotal: 0, searchSuggestions: [],
      searchAnchor: null, searchCamAnchor: null, selectedSearchPoiId: null, hoveredSearchPoiId: null,
      activeRowIndex: -1, renderedClusters: [], hoveredCluster: null, recents: [],
      lastRenderedShift: false, sheetState: 'dismissed', baseViewportH: 800,
      wmRoot: makeEl(), wmSearchCard: makeEl(), wmSearchGrab: makeEl(), wmSearchInput: makeEl(),
      wmSearchClear: makeEl(), wmCatStrip: makeEl(), wmSearchBody: makeEl(), wmFilterBar: makeEl(),
      wmFilterNear: makeEl(), wmFilterView: makeEl(), wmFilterCount: makeEl(), wmSearchScroll: makeEl(),
      wmHoverPill: makeEl(), wmSearchHereBtn: makeEl(), wmRouteCard: makeEl(), wmSheetGrab: makeEl(),
      wmRouteHead: makeEl(), wmQjPill: makeEl(), wmVisitBtn: makeEl(),
      readShiftActive: () => false, isMobileLayout: () => false,
      getSearchIndex: () => { throw new Error('map search uninitialized') },
    }
    let threw = null
    try { createMapSearch(stub) } catch (e) { threw = e }
    check(threw === null, `createMapSearch constructs cleanly without hitting uninitialized placeholder${threw ? ` (${threw.message})` : ''}`)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevAdd === undefined) delete globalThis.addEventListener
    else globalThis.addEventListener = prevAdd
  }
}

console.log(failures.length ? `minimap-glyphs: ${failures.length} failed` : 'minimap-glyphs: ok')
process.exit(failures.length ? 1 : 0)
