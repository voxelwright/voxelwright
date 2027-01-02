// 3D Minimap HUD + Full-Screen Interactive 2D/3D Map + GPS Navigation controller (#1500).
import { actions } from "../actions.ts"
import { ensureStylesheet } from "../css-link.ts"
import { getActiveAppHsm } from "../../runtime/app-hsm.ts"
import { MapGpu, type MapCamera } from "../map-gpu.ts"
import { computeRoute, trackRoute } from "../gps.ts"
import { gpsHeaderView, hudZoom, HUD_PREFS_EVENT, HUD_SCALE_EVENT, loadSpeedUnit, nextTurn, type SpeedUnit } from "../hud-shell.ts"
import { loadRecents } from "../map-search.ts"
import { detectShiftActive, uiIconSvg } from "../world-map-ui.ts"
import type { MapData } from "../nav-data.ts"
import type { PlacesPayload } from "../places-data.ts"
import { TOAST_MS, type MapCameraSnapshot, type MapDiveState, type MapSystem, type MapSystemOptions } from "./types.ts"
import { buildStreetLabels, clamp, crossStreet, glyphSprites, wrapAngle } from "./helpers.ts"
import type { MapShared } from "./state.ts"
import { createMapOverlays } from "./overlays.ts"
import { createMapSearch } from "./search.ts"
import { createWorldMap } from "./world-map.ts"
import { createMapFriends } from "./friends.ts"

export function createMapSystem(opts: MapSystemOptions): MapSystem {
  ensureStylesheet(new URL('./minimap.css', import.meta.url).href, 'minimap')

  const gpu = new MapGpu(opts.device, opts.format)
  const coarse = matchMedia('(pointer: coarse)')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const html = document.documentElement

  // ── Minimap HUD DOM ──
  const mmRoot = document.createElement('div')
  mmRoot.id = 'minimap'
  mmRoot.className = 'vx-on-glass' // its header is written over the housing, not in it
  mmRoot.setAttribute('role', 'button')
  mmRoot.setAttribute('tabindex', '0')
  mmRoot.setAttribute('aria-label', 'Open interactive map (M)')
  mmRoot.hidden = true
  mmRoot.innerHTML = /* html */ `
    <i class="mm-housing vx-machined sm" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel" data-vx-glass data-vx-depth="3" aria-hidden="true"></i>
    <div class="mm-clip">
      <canvas class="mm-gpu"></canvas>
      <div class="mm-rim"></div>
      <canvas class="mm-ov"></canvas>
    </div>
    <span class="mm-key" aria-hidden="true">M</span>
    <div class="mm-head" aria-hidden="true"><b class="mm-turn"><svg viewBox="0 0 12 12" fill="currentColor"><path class="tr" d="M2 11V6.5Q2 4 4.5 4H8V1.5L11 5 8 8.5V6H4.5Q4 6 4 6.5V11Z"/><path class="tu" d="M3 11V5a3 3 0 0 1 6 0v2h2l-3 4-3-4h2V5a1 1 0 0 0-2 0v6Z"/></svg></b><span class="mm-words"></span><span class="mm-dist"></span></div>
  `
  document.body.append(mmRoot)
  // The map and its indicators use the same inner rectangle, below the street header on touch.
  const mmClip = mmRoot.querySelector<HTMLElement>('.mm-clip')!
  const mmGpu = mmRoot.querySelector<HTMLCanvasElement>('.mm-gpu')!
  const mmOv = mmRoot.querySelector<HTMLCanvasElement>('.mm-ov')!
  const mmKey = mmRoot.querySelector<HTMLElement>('.mm-key')!
  // ── The header bar (#1329): written into kept text nodes, and only when its words change (#974). ──
  const mmHead = mmRoot.querySelector<HTMLElement>('.mm-head')!
  const mmHeadWords = mmHead.querySelector('.mm-words')!.appendChild(document.createTextNode(''))
  const mmHeadDist = mmHead.querySelector('.mm-dist')!.appendChild(document.createTextNode(''))
  let headUnit: SpeedUnit = loadSpeedUnit()
  if (typeof addEventListener === 'function') addEventListener(HUD_PREFS_EVENT, () => { headUnit = loadSpeedUnit(); headAt = -1e9 })
  let headAt = -1e9, headKey = '', hoodName: string | null = null, hoodAt = -1e9
  // ── The district toast (#1376): a neighbourhood's name top centre for TOAST_MS on entering it. Written into a kept text
  // node (#974); a new neighbourhood counts once two looks in a row agree, so a walk along a border does not flicker it. ──
  const toast = document.createElement('div')
  toast.id = 'hood-toast'
  toast.className = 'vx-machined sm'
  toast.setAttribute('role', 'status')
  const toastText = toast.appendChild(document.createTextNode(''))
  document.body.append(toast)
  // (It goes by its own timer, not the header's update: that stops while the map is docked in the car's screen or hidden.)
  let toastHood: string | null = null, hoodSeen: string | null = null, toastTimer: ReturnType<typeof setTimeout> | null = null
  const showToast = (name: string) => {
    if (toastText.data !== name) toastText.data = name
    toast.classList.add('on')
    if (toastTimer !== null) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toastTimer = null; toast.classList.remove('on') }, TOAST_MS)
  }
  html.classList.add('mm-headed')
  const nearestHood = (x: number, z: number): string | null => {
    let best: string | null = null, d2 = 1600 * 1600
    for (const p of s.map?.places ?? []) {
      if (p.kind !== 'hood') continue
      const d = (p.x - x) ** 2 + (p.z - z) ** 2
      if (d < d2) { d2 = d; best = p.name }
    }
    return best
  }
  const updateHead = (nowMs: number, px: number, pz: number, driving: boolean, yaw: number) => {
    if (nowMs - headAt < 250) return
    headAt = nowMs
    if (nowMs - hoodAt > 2000) {
      hoodAt = nowMs
      const seen = nearestHood(px, pz)
      hoodName = seen
      if (seen && seen === hoodSeen && seen !== toastHood) { toastHood = seen; showToast(seen) }
      hoodSeen = seen
    }
    const leg = s.multiRoute?.legs[0] ?? s.route
    const turn = s.destination && leg && s.progress && !s.progress.arrived ? nextTurn(leg.points, leg.cum, s.progress.alongM, undefined, undefined, undefined, driving ? yaw : undefined) : null
    const line = document.getElementById('where')?.firstElementChild?.textContent ?? ''
    // (The street and its cross street, `Columbus Ave · Vallejo St`, never a house number; the neighbourhood is the toast's.)
    const v = gpsHeaderView({ street: line, hood: crossStreet(line), driving, turn, unit: headUnit })
    const words = v.kind === 'none' ? '' : v.words, dist = v.kind === 'turn' ? v.distance : ''
    const key = `${v.kind}|${v.kind === 'turn' ? v.dir : ''}|${words}|${dist}`
    if (key === headKey) return
    headKey = key
    if (mmHeadWords.data !== words) mmHeadWords.data = words
    if (mmHeadDist.data !== dist) mmHeadDist.data = dist
    mmHead.classList.toggle('turn', v.kind === 'turn')
    mmHead.classList.toggle('left', v.kind === 'turn' && v.dir === 'left')
    mmHead.classList.toggle('uturn', v.kind === 'turn' && v.dir === 'uturn')
  }
  // Painted in memory: the car's screen draws this canvas on its own paper, which is in memory too (screens.ts), and a
  // canvas the GPU holds drawn on one in memory is read back from the GPU while the page's thread waits (#942).
  const mmCtx = mmOv.getContext('2d', { willReadFrequently: true })!
  // Cached layout & visibility for the corner HUD minimap to avoid per-frame `getComputedStyle` / `clientWidth` reflows.
  let mmCssW = 0, mmCssH = 0, mmZoom = 1, mmVisOk = false, mmLayoutAt = -1e9
  const invalidateMmLayout = () => { mmLayoutAt = -1e9 }
  const hasResizeObserver = typeof ResizeObserver === 'function'
  if (hasResizeObserver) {
    const ro = new ResizeObserver((entries) => {
      const e = entries[0]
      if (!e) return
      mmCssW = Math.round(e.contentRect.width)
      mmCssH = Math.round(e.contentRect.height)
      mmLayoutAt = -1e9
    })
    ro.observe(mmClip)
  }
  if (typeof addEventListener === 'function') {
    addEventListener('resize', invalidateMmLayout, { passive: true })
    addEventListener(HUD_SCALE_EVENT, invalidateMmLayout, { passive: true })
  }
  const readMmLayout = (docked: boolean, nowMs: number): { w: number; h: number; visible: boolean } => {
    const refreshMs = hasResizeObserver && mmCssW >= 10 && mmCssH >= 10 ? 2000 : 120
    if (nowMs - mmLayoutAt >= refreshMs || (mmCssW < 10 && !mmRoot.hidden)) {
      mmLayoutAt = nowMs
      mmCssW = mmClip.clientWidth
      // (The HUD's zoom with the sizes: read each frame it brought pending styles up to date twice over, #1880.)
      s.mmZoom = mmZoom = hudZoom(mmRoot)
      mmCssH = mmClip.clientHeight
      if (docked) {
        mmVisOk = true
      } else if (mmCssW >= 10 && mmCssH >= 10) {
        const cs = getComputedStyle(mmRoot)
        mmVisOk = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) >= 0.02
      } else {
        mmVisOk = false
      }
    }
    const w = mmCssW || (docked ? 244 : 0)
    const h = mmCssH || (docked ? 150 : 0)
    return { w, h, visible: docked ? (w >= 10 && h >= 10) : (w >= 10 && h >= 10 && mmVisOk) }
  }
  const mmCamScratch: MapCamera = {
    cx: 0, cz: 0, yaw: 0, tilt: 0.88, span: 132, style: 0, extrude: 0.92, targetOffsetY: -0.24,
    playerX: 0, playerZ: 0, routeAlong: 0, routeFadeLen: 18, time: 0, destActive: false, destX: 0, destZ: 0, night: 0,
  }
  let lastMmRenderAt = -1e9
  let lastMmW = 0, lastMmH = 0, lastMmPx = NaN, lastMmPz = NaN, lastMmYaw = NaN, lastMmPYaw = NaN
  let lastMmSpan = NaN, lastMmAhead = NaN, lastMmTilt = NaN, lastMmNight = NaN, lastMmRoute = NaN
  let lastMmSpd = NaN, lastMmDrift = NaN, lastMmDest = false, lastMmDocked = false
  let lastMmRouteOn = false, lastMmMarkerHash = NaN
  const lastMmVp = new Float32Array(16)
  let hasLastMmVp = false

  // ── Fullscreen Interactive BayOS World Map DOM (#1340) ──
  const wmRoot = document.createElement('div')
  wmRoot.id = 'world-map'
  wmRoot.tabIndex = -1
  wmRoot.setAttribute('data-vx-surface', 'software')
  wmRoot.setAttribute('role', 'dialog')
  wmRoot.setAttribute('aria-modal', 'true')
  wmRoot.setAttribute('aria-label', 'City map and GPS navigation')
  wmRoot.hidden = true
  wmRoot.innerHTML = /* html */ `
    <div class="wm-stage">
      <canvas class="wm-gpu"></canvas>
      <canvas class="wm-ov"></canvas>
      <div class="wm-loading" hidden><span class="wm-spin" aria-hidden="true"></span><span>Loading San Francisco map…</span></div>
    </div>
    <div class="wm-head">
      <div class="wm-search">
        <button class="wm-search-grab" type="button" aria-label="Drag to resize or dismiss search sheet"></button>
        <div class="wm-search-row">
          <div class="wm-search-box">
            <span class="wm-search-mag" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><path d="m20 20-3.6-3.6"/></svg>
            </span>
            <input class="wm-search-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search San Francisco…" aria-label="Search places, categories, or streets" />
            <span class="wm-search-kbd" aria-hidden="true">/</span>
            <button class="wm-search-clear vx-hit-44" type="button" aria-label="Clear search" hidden>&times;</button>
          </div>
          <span class="wm-bar-sep" aria-hidden="true"></span>
          <button class="wm-bar-close vx-hit-44" type="button" aria-label="Close map">Close</button>
        </div>
        <div class="wm-friends" role="group" aria-label="Who is here" hidden></div>
        <div class="wm-cat-strip" role="list" aria-label="Category suggestions"></div>
        <div class="wm-search-body" hidden>
          <div class="wm-filter-bar" hidden>
            <button class="wm-filter-pill wm-f-near on" type="button" aria-pressed="true">Nearest</button>
            <button class="wm-filter-pill wm-f-view" type="button" aria-pressed="false">In View</button>
            <span class="wm-filter-count"></span>
          </div>
          <div class="wm-search-scroll vx-fade-y" role="listbox" aria-label="Search results"></div>
        </div>
      </div>
      <div class="wm-route-card" data-sheet="dismissed" hidden>
        <button class="wm-sheet-grab" type="button" aria-label="Drag to expand or dismiss destination sheet"></button>
        <div class="wm-route-head">
          <span class="wm-route-badge" aria-hidden="true"></span>
          <div class="wm-route-info">
            <div class="wm-route-name"></div>
            <div class="wm-route-sub" hidden></div>
            <div class="wm-route-status">
              <span class="wm-route-dot" aria-hidden="true"></span>
              <span class="wm-route-meta"></span>
            </div>
          </div>
          <button class="wm-clear vx-hit-44" type="button" title="Clear GPS route (Backspace)" aria-label="Clear GPS route">&times;</button>
        </div>
        <div class="wm-service-tags" hidden></div>
        <div class="wm-route-acts">
          <button class="wm-visit" type="button" title="Fast travel to destination (Space)"><span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>FAST TRAVEL</span></button>
        </div>
        <div class="wm-sheet-extra" hidden>
          <div class="wm-qj-head">QUICK JUMP</div>
          <div class="wm-qj-list" role="list" aria-label="Quick jump landmarks"></div>
        </div>
        <p class="wm-entry-hint">Pick another spot on the map or search.</p>
      </div>
      <div class="wm-hover-pill" hidden></div>
      <div class="wm-stops" hidden></div>
    </div>
    <button class="wm-qj-pill vx-hit-44" type="button" aria-label="Open Quick Jump landmarks" hidden><span>Quick Jump</span><span class="wm-qj-chev" aria-hidden="true">${uiIconSvg('chevron-up', 14)}</span></button>
    <button class="wm-search-here" type="button" hidden>Search here</button>
    <div class="wm-close-wrap">
      <button class="wm-close vx-hit-44" type="button" aria-label="Close map"><span class="wm-close-x" aria-hidden="true">${uiIconSvg('close', 13)}</span><span>Close</span><kbd>M</kbd></button>
    </div>
    <div class="wm-tools" role="group" aria-label="Map controls">
      <button class="wm-btn wm-3d vx-hit-44" type="button" aria-pressed="false">3D</button>
      <button class="wm-btn wm-2d on vx-hit-44" type="button" aria-pressed="true">2D</button>
      <span class="wm-rail-sep" aria-hidden="true"></span>
      <button class="wm-btn wm-center vx-hit-44" type="button" title="Center on player" aria-label="Center on player">${uiIconSvg('recenter', 16)}</button>
      <span class="wm-rail-sep" aria-hidden="true"></span>
      <button class="wm-btn wm-zoom-in vx-hit-44" type="button" title="Zoom in (+)" aria-label="Zoom in">+</button>
      <button class="wm-btn wm-zoom-out vx-hit-44" type="button" title="Zoom out (-)" aria-label="Zoom out">&minus;</button>
    </div>
    <div class="wm-dock">
      <div class="wm-places"></div>
      <div class="wm-hint"></div>
    </div>
  `
  document.body.append(wmRoot)
  const wmStage = wmRoot.querySelector<HTMLElement>('.wm-stage')!
  const wmGpu = wmRoot.querySelector<HTMLCanvasElement>('.wm-gpu')!
  const wmOv = wmRoot.querySelector<HTMLCanvasElement>('.wm-ov')!
  const wmLoading = wmRoot.querySelector<HTMLElement>('.wm-loading')!
  const wmCtx = wmOv.getContext('2d')!
  const wmHead = wmRoot.querySelector<HTMLElement>('.wm-head')!
  const wmSearchCard = wmRoot.querySelector<HTMLElement>('.wm-search')!
  const wmSearchGrab = wmRoot.querySelector<HTMLButtonElement>('.wm-search-grab')!
  const wmSearchInput = wmRoot.querySelector<HTMLInputElement>('.wm-search-input')!
  const wmSearchClear = wmRoot.querySelector<HTMLButtonElement>('.wm-search-clear')!
  const wmBarClose = wmRoot.querySelector<HTMLButtonElement>('.wm-bar-close')!
  const wmCatStrip = wmRoot.querySelector<HTMLElement>('.wm-cat-strip')!
  const wmSearchBody = wmRoot.querySelector<HTMLElement>('.wm-search-body')!
  const wmFilterBar = wmRoot.querySelector<HTMLElement>('.wm-filter-bar')!
  const wmFilterNear = wmRoot.querySelector<HTMLButtonElement>('.wm-f-near')!
  const wmFilterView = wmRoot.querySelector<HTMLButtonElement>('.wm-f-view')!
  const wmFilterCount = wmRoot.querySelector<HTMLElement>('.wm-filter-count')!
  const wmSearchScroll = wmRoot.querySelector<HTMLElement>('.wm-search-scroll')!
  const wmHoverPill = wmRoot.querySelector<HTMLElement>('.wm-hover-pill')!
  const wmSearchHereBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-search-here')!
  const wmRouteCard = wmRoot.querySelector<HTMLElement>('.wm-route-card')!
  const wmSheetGrab = wmRoot.querySelector<HTMLButtonElement>('.wm-sheet-grab')!
  const wmRouteHead = wmRoot.querySelector<HTMLElement>('.wm-route-head')!
  const wmRouteBadge = wmRoot.querySelector<HTMLElement>('.wm-route-badge')!
  const wmRouteName = wmRoot.querySelector<HTMLElement>('.wm-route-name')!
  const wmRouteSub = wmRoot.querySelector<HTMLElement>('.wm-route-sub')!
  const wmRouteMeta = wmRoot.querySelector<HTMLElement>('.wm-route-meta')!
  const wmServiceTags = wmRoot.querySelector<HTMLElement>('.wm-service-tags')!
  const wmSheetExtra = wmRoot.querySelector<HTMLElement>('.wm-sheet-extra')!
  const wmQjList = wmRoot.querySelector<HTMLElement>('.wm-qj-list')!
  const wmQjPill = wmRoot.querySelector<HTMLButtonElement>('.wm-qj-pill')!
  const wmVisitBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-visit')!
  const wmClearBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-clear')!
  wmVisitBtn.hidden = !opts.onVisit
  const wmBtn2d = wmRoot.querySelector<HTMLButtonElement>('.wm-2d')!
  const wmBtn3d = wmRoot.querySelector<HTMLButtonElement>('.wm-3d')!
  const wmZoomIn = wmRoot.querySelector<HTMLButtonElement>('.wm-zoom-in')!
  const wmZoomOut = wmRoot.querySelector<HTMLButtonElement>('.wm-zoom-out')!
  const wmCenterBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-center')!
  const wmCloseBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-close')!
  const wmPlacesEl = wmRoot.querySelector<HTMLElement>('.wm-places')!
  const wmHintEl = wmRoot.querySelector<HTMLElement>('.wm-hint')!


  const wmStopsEl = wmRoot.querySelector<HTMLElement>(".wm-stops")!
  const wmCam = {
    cx: 0, cz: 0, yaw: 0, tilt: 0.002, span: 900, extrude: 0.08,
    tCx: 0, tCz: 0, tYaw: 0, tTilt: 0.002, tSpan: 900, tExtrude: 0.08,
    vx: 0, vz: 0,
    init: false,
  }
  const wmHeld = new Set<string>()
  const projectedPlaces: MapShared["projectedPlaces"] = []
  const projectedMarkers: MapShared["projectedMarkers"] = []
  const glyphs = glyphSprites()

  const s: MapShared = {
    opts, gpu, coarse, reducedMotion, html,
    mmRoot, mmClip, mmGpu, mmOv, mmKey, mmCtx, mmZoom: 1,
    wmRoot, wmStage, wmGpu, wmOv, wmLoading, wmCtx, wmHead,
    wmSearchCard, wmSearchGrab, wmSearchInput, wmSearchClear, wmBarClose,
    wmCatStrip, wmSearchBody, wmFilterBar, wmFilterNear, wmFilterView,
    wmFilterCount, wmSearchScroll, wmHoverPill, wmSearchHereBtn,
    wmRouteCard, wmSheetGrab, wmRouteHead, wmRouteBadge, wmRouteName,
    wmRouteSub, wmRouteMeta, wmServiceTags, wmSheetExtra, wmQjList,
    wmQjPill, wmVisitBtn, wmClearBtn, wmBtn2d, wmBtn3d,
    wmZoomIn, wmZoomOut, wmCenterBtn, wmCloseBtn, wmPlacesEl,
    wmHintEl, wmStopsEl,
    map: null, placesPayload: null, searchIndex: null, categoryPillsDirty: true,
    streetLabels: [], featuredPlaces: [], engagedOnce: false, isOpen: false, modalOwned: false,
    mapOpener: null, entrySession: null, entryTarget: null, entryOpener: null,
    diveState: null, diveDrawn: false, openedAt: 0, hideTimer: null, leaveInput: null,
    viewMode: "2d", time: 0, renderMs: 0, shiftOverride: null, lastRenderedShift: false,
    sheetState: "dismissed", baseViewportH: typeof innerHeight === "number" ? innerHeight : 0,
    destMeta: null,
    searchOpen: false, searchCommitted: false, searchQuery: "", searchCategoryId: null,
    searchInViewOnly: false, searchResults: [], searchTotal: 0, searchSuggestions: [],
    searchAnchor: null, searchCamAnchor: null, selectedSearchPoiId: null, hoveredSearchPoiId: null,
    activeRowIndex: -1, renderedClusters: [], hoveredCluster: null, recents: loadRecents(),
    destination: null, waypoints: [], multiRoute: null, onWaypointsReorder: null,
    route: null, progress: null, lastRerouteAt: 0, pinDropAt: -10,
    wmCam, wmHeld, hoveredPlace: null, hoveredText: "", lastHoverAt: 0, lastWmVP: null,
    projectedPlaces, projectedMarkers, cornerMarks: [], fullMarks: [], friends: null, northBtnPos: null, drag: null, pinch: null,
    carPlayDocked: false, glyphs,
    nearestHood,
    isMobileLayout: () => false,
    setModalOpen: () => {},
    readShiftActive: () => false,
    setCloseButtonContent: () => {},
    updateHint: () => {},
    invalidateMmLayout,
    stopColor: () => "", syncStopsPanel: () => {}, rebuildQuickJumpSheet: () => {},
    syncSheetVisibility: () => {}, setSheetState: () => {}, syncRouteCard: () => {},
    selectEntrySpot: () => {}, rebuildChips: () => {}, clampTargetToMap: () => {},
    frameRouteOrPoint: () => {}, setDestination: () => null, clearDestination: () => {},
    recomputeWaypoints: () => null, setWaypoints: () => null, reorderWaypoints: () => null,
    clearWaypoints: () => {}, centerOnPlayer: () => {}, setMode: () => {},
    snapEntryCamera: () => {}, releaseWm: () => {}, cancelEntry: () => {},
    closeEntry: () => {}, openForEntry: () => {}, toggle: () => {},
    closeWorldMap: () => {}, handleWorldMapKey: () => false,
    buildWmCamera: () => mmCamScratch,
    getSearchIndex: () => { throw new Error("map search uninitialized") },
    bindSnapSheet: () => {}, syncVirtualKeyboard: () => {},
    updateSearchHereVisibility: () => {}, selectSearchPoi: () => {},
    rebuildCategoryPills: () => {}, syncSearchUi: () => {},
    runSearch: () => {}, closeSearch: () => {}, focusSearch: () => {},
    renderSearchList: () => {},
    drawMinimapOverlay: () => {}, drawFullscreenOverlay: () => {}, drawDiveOverlay: () => {},
    frame: () => {},
  }

  const isMobileLayout = () => (typeof innerWidth === 'number' && innerWidth <= 680) || (typeof innerHeight === 'number' && innerHeight <= 460)

  let leaveMapModal: (() => void) | null = null
  const setModalOpen = (on: boolean) => {
    const hsm = getActiveAppHsm()
    if (on) {
      leaveMapModal ??= hsm.pushModal({
        id: 'map',
        kind: 'map',
        priority: 10,
        pausesSim: false,
        opaque: () => !s.diveState && s.isOpen && !!s.map && performance.now() - s.openedAt > 220,
        releasesPointerLock: true,
        blocksSettingsEscape: true,
        onEscape: () => {
          if (!s.isOpen) return false
          if (s.searchOpen || s.searchCommitted) s.closeSearch(true)
          else if (s.entrySession) s.cancelEntry()
          else s.toggle(false)
          return true
        },
      })
    } else {
      leaveMapModal?.()
      leaveMapModal = null
    }
    if (on) {
      if (html.getAttribute('data-vx-modal-open') !== '1') {
        html.setAttribute('data-vx-modal-open', '1')
        s.modalOwned = true
      }
    } else if (s.modalOwned) {
      html.removeAttribute('data-vx-modal-open')
      s.modalOwned = false
    }
  }

  const readShiftActive = (): boolean => {
    const eng = (globalThis as { engine?: { delivery?: { onShift?: boolean } } }).engine
    const phoneChipText = typeof document !== 'undefined' ? document.querySelector('[data-panel="phone"] .ph-chip')?.textContent : null
    return detectShiftActive({
      override: s.shiftOverride,
      callback: opts.shiftActive,
      waypoints: s.waypoints,
      phoneChipText,
      engineOnShift: eng?.delivery ? Boolean(eng.delivery.onShift) : undefined,
    })
  }

  const setCloseButtonContent = (label: string, keyLabel: string) => {
    const xSpan = document.createElement('span')
    xSpan.className = 'wm-close-x'
    xSpan.setAttribute('aria-hidden', 'true')
    xSpan.innerHTML = uiIconSvg('close', 13)
    const textSpan = document.createElement('span')
    textSpan.textContent = label
    const kbd = document.createElement('kbd')
    kbd.textContent = keyLabel
    wmCloseBtn.replaceChildren(xSpan, textSpan, kbd)
    wmBarClose.textContent = label
  }


  const updateHint = () => {
    const ico = document.createElement('span')
    ico.className = 'wm-hint-ico'
    ico.setAttribute('aria-hidden', 'true')
    ico.innerHTML = uiIconSvg('mouse', 13)
    const txt = document.createElement('span')
    txt.textContent = coarse.matches
      ? 'Tap anywhere to route · Drag to pan · Pinch to zoom'
      : 'Click anywhere to route · Drag to pan · Scroll to zoom'
    wmHintEl.replaceChildren(ico, txt)
  }
  const syncMapKeyLabels = () => {
    const g = actions.glyph('map', 'keyboard')
    mmRoot.setAttribute('aria-label', `Open interactive map (${g})`)
    mmKey.textContent = g
    updateHint()
    if (!s.entrySession) {
      setCloseButtonContent('Close', g)
    }
  }
  syncMapKeyLabels()
  actions.onChange(syncMapKeyLabels)
  coarse.addEventListener('change', updateHint)

  // Active GPS state
  s.isMobileLayout = isMobileLayout
  s.setModalOpen = setModalOpen
  s.readShiftActive = readShiftActive
  s.setCloseButtonContent = setCloseButtonContent
  s.updateHint = updateHint

  Object.assign(s, createMapOverlays(s))
  Object.assign(s, createWorldMap(s))
  Object.assign(s, createMapSearch(s))
  s.friends = createMapFriends(s)

  // Smooth speed-reactive 3D minimap chase camera state
  const BASE_SPAN = 132
  const MAX_DRIVE_ZOOM = 1.85
  let mmYaw = 0
  let mmSpan = BASE_SPAN
  let mmLookAhead = 0
  let mmTilt = 0.88
  let mmSpeedNorm = 0
  let mmDriftNorm = 0
  let mmYawInit = false

  const setCarPlayDocked = (docked: boolean) => {
    const next = !!docked
    if (s.carPlayDocked === next) return
    s.carPlayDocked = next
    mmRoot.classList.toggle('carplay-docked', next)
    html.classList.toggle('carplay-docked', next)
  }
  const renderDive = (state: MapDiveState) => {
    if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout() }
    if (!s.map || opts.paused()) return
    const gpuDpr = Math.min(1.5, devicePixelRatio || 1)
    const w = Math.round((wmStage.clientWidth || innerWidth) * gpuDpr)
    const h = Math.round((wmStage.clientHeight || innerHeight) * gpuDpr)
    const t0 = performance.now()
    const vp = gpu.render(wmGpu, w, h, state.cam)
    s.renderMs = s.renderMs * 0.85 + (performance.now() - t0) * 0.15
    if (vp) {
      s.lastWmVP = vp
      s.drawDiveOverlay(vp, state)
    }
  }

  // ── Per-Frame Update & Render ──
  const frame = s.frame = (dtRaw: number) => {
    const dt = clamp(dtRaw || 0.016, 0.001, 0.05)
    s.time += dt
    const engaged = opts.engaged()

    if (engaged && !s.engagedOnce) {
      s.engagedOnce = true
      opts.onEngage?.()
    }

    // 0. Optical Map-to-Reality Dive Mode (rendered synchronously in setDive for 0-frame parallax lag; fallback here if idle).
    if (s.diveState) {
      if (!s.diveDrawn) renderDive(s.diveState)
      s.diveDrawn = false
      return
    }

    if (!engaged) {
      if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout(); lastMmPx = NaN; gpu.release(mmGpu); mmOv.width = 0; mmOv.height = 0 }
      if (!s.entrySession) {
        if (s.isOpen) s.toggle(false)
        return
      }
    }
    const nowPerf = performance.now()
    if (engaged && mmRoot.hidden && s.map) { mmRoot.hidden = false; invalidateMmLayout(); lastMmPx = NaN }
    if (!s.map || opts.paused()) return

    const p = opts.player()
    const night = clamp(1 - opts.day(), 0, 1)

    // 0b. A route to another player goes where they go, and who is here is kept up on the open map (#2447).
    if (engaged) s.friends?.frame(nowPerf, p)

    // 1. Live GPS route tracking, progress trimming, off-route auto-reroute, and arrival detection!
    if (engaged && s.destination && s.route) {
      const activeLeg = s.multiRoute?.legs[0] ?? s.route
      s.progress = trackRoute(s.map, activeLeg, p.x, p.z)
      if (s.progress.arrived && s.waypoints.length === 0 && !s.destMeta?.manualArrival) {
        const reached = s.destination.name
        s.clearDestination()
        opts.hud.notice(`Arrived at ${reached}`, 3500)
      } else if (s.progress.offRouteM > 48 && performance.now() - s.lastRerouteAt > 1400) {
        s.lastRerouteAt = performance.now()
        if (s.waypoints.length > 0) {
          s.recomputeWaypoints()
        } else {
          s.route = computeRoute(s.map, p.x, p.z, s.destination.x, s.destination.z, s.destination.name)
          s.progress = s.route ? trackRoute(s.map, s.route, p.x, p.z) : null
          gpu.setRoute(s.route)
        }
      }
      if (s.isOpen) s.syncRouteCard()
    }

    // 2. Fullscreen Map Mode (interactive pan/zoom/tilt + crisp 4x MSAA full-viewport render)
    if (s.isOpen) {
      if (readShiftActive() !== s.lastRenderedShift) {
        s.rebuildCategoryPills()
        if (!readShiftActive() && s.searchCategoryId === 'doorsmash') s.closeSearch(true)
      }
      // Smooth keyboard WASD / Arrow panning
      const moveFwd = (wmHeld.has(actions.codeOf('moveForward')) || wmHeld.has('ArrowUp') ? 1 : 0) - (wmHeld.has(actions.codeOf('moveBack')) || wmHeld.has('ArrowDown') ? 1 : 0)
      const moveSide = (wmHeld.has(actions.codeOf('moveRight')) || wmHeld.has('ArrowRight') ? 1 : 0) - (wmHeld.has(actions.codeOf('moveLeft')) || wmHeld.has('ArrowLeft') ? 1 : 0)
      if (moveFwd || moveSide) {
        const panSpeed = wmCam.tSpan * 1.35 * dt
        const fx = Math.sin(wmCam.yaw), fz = -Math.cos(wmCam.yaw)
        const rx = Math.cos(wmCam.yaw), rz = Math.sin(wmCam.yaw)
        wmCam.tCx += (fx * moveFwd + rx * moveSide) * panSpeed
        wmCam.tCz += (fz * moveFwd + rz * moveSide) * panSpeed
        wmCam.vx = 0; wmCam.vz = 0
        s.clampTargetToMap()
      }
      // Inertial glide after mouse/touch drag release
      if (!s.drag && !s.pinch && (Math.abs(wmCam.vx) > 2 || Math.abs(wmCam.vz) > 2)) {
        wmCam.tCx += wmCam.vx * dt
        wmCam.tCz += wmCam.vz * dt
        const decay = Math.exp(-dt * 7.5)
        wmCam.vx *= decay; wmCam.vz *= decay
        s.clampTargetToMap()
      }
      const ease = 1 - Math.exp(-dt * 14)
      wmCam.cx += (wmCam.tCx - wmCam.cx) * ease
      wmCam.cz += (wmCam.tCz - wmCam.cz) * ease
      wmCam.span += (wmCam.tSpan - wmCam.span) * ease
      wmCam.yaw = wrapAngle(wmCam.yaw + wrapAngle(wmCam.tYaw - wmCam.yaw) * ease)
      wmCam.tilt += (wmCam.tTilt - wmCam.tilt) * ease
      wmCam.extrude += (wmCam.tExtrude - wmCam.extrude) * ease

      // 4x MSAA at up to 1.5x DPR stays razor-sharp while cutting GPU fillrate nearly in half on HiDPI displays.
      const gpuDpr = Math.min(1.5, devicePixelRatio || 1)
      const w = Math.round(wmStage.clientWidth * gpuDpr)
      const h = Math.round(wmStage.clientHeight * gpuDpr)
      const cam = s.buildWmCamera()
      const t0 = performance.now()
      const vp = gpu.render(wmGpu, w, h, cam)
      s.renderMs = s.renderMs * 0.85 + (performance.now() - t0) * 0.15
      if (vp) {
        s.lastWmVP = vp
        s.drawFullscreenOverlay(vp, cam, p.yaw)
      }
      s.updateSearchHereVisibility()
      return
    }

    // 3. GTA VI 3D Minimap HUD Mode (renders when visible, OR offscreen while docked into 3D CarPlay!)
    const docked = s.carPlayDocked && !s.isOpen
    if (docked !== lastMmDocked) { lastMmDocked = docked; invalidateMmLayout(); lastMmPx = NaN }
    const mmLayout = readMmLayout(docked, nowPerf)
    if (!mmLayout.visible) return
    if (!docked) updateHead(nowPerf, p.x, p.z, p.driving, p.yaw)
    const cssW = mmLayout.w
    const cssH = mmLayout.h

    if (!mmYawInit) { mmYaw = p.yaw; mmYawInit = true }
    else mmYaw = wrapAngle(mmYaw + wrapAngle(p.yaw - mmYaw) * (1 - Math.exp(-dt * (p.driving ? 8.5 : 10))))

    // Speed-reactive 3D driving camera: smoothly zooms out 1.0x -> 1.85x from 0..180 km/h and shifts look-ahead forward
    // along the car's heading so intersections, turns, and GPS routes read 2-3 SF blocks ahead. Zero work when on foot.
    let targetSpan = BASE_SPAN
    let targetAhead = 0
    let targetTilt = 0.88
    let targetSpeedGlow = 0
    let targetDriftGlow = 0
    if (p.driving) {
      const kmh = p.speed * 3.6
      const driveT = clamp(kmh / 180, 0, 1)
      const speedEase = driveT * (0.45 + 0.55 * driveT)
      targetSpan = BASE_SPAN * (1 + (MAX_DRIVE_ZOOM - 1) * speedEase)
      targetAhead = speedEase * 52
      targetTilt = 0.88 - speedEase * 0.08
      targetSpeedGlow = clamp((kmh - 45) / 135, 0, 1)
      targetDriftGlow = p.drifting ? clamp(0.65 + (p.slip ?? 0) * 0.35, 0, 1) : clamp(((p.slip ?? 0) - 0.25) * 1.4, 0, 0.55)
    } else if (p.flying) {
      targetSpan = clamp(BASE_SPAN + p.speed * 2.2 + 32, BASE_SPAN, BASE_SPAN * MAX_DRIVE_ZOOM)
    }

    // Asymmetric zoom damping: brisk zoom-out under acceleration, calmer zoom-in on braking so corner taps don't jerk the radar.
    const spanRate = targetSpan > mmSpan ? 4.2 : 2.6
    mmSpan += (targetSpan - mmSpan) * (1 - Math.exp(-dt * spanRate))
    if (p.driving || mmLookAhead > 0.05) {
      mmLookAhead += (targetAhead - mmLookAhead) * (1 - Math.exp(-dt * 3.6))
      if (!p.driving && mmLookAhead < 0.05) mmLookAhead = 0
    }
    if (p.driving || Math.abs(mmTilt - 0.88) > 0.001) {
      mmTilt += (targetTilt - mmTilt) * (1 - Math.exp(-dt * 3.2))
      if (!p.driving && Math.abs(mmTilt - 0.88) < 0.001) mmTilt = 0.88
    }
    if (p.driving || mmSpeedNorm > 0.005 || mmDriftNorm > 0.005) {
      mmSpeedNorm += (targetSpeedGlow - mmSpeedNorm) * (1 - Math.exp(-dt * 5.0))
      mmDriftNorm += (targetDriftGlow - mmDriftNorm) * (1 - Math.exp(-dt * (targetDriftGlow > mmDriftNorm ? 11.0 : 4.5)))
      if (!p.driving && mmSpeedNorm < 0.005) mmSpeedNorm = 0
      if (!p.driving && mmDriftNorm < 0.005) mmDriftNorm = 0
    }

    const fwdX = Math.sin(mmYaw), fwdZ = -Math.cos(mmYaw)
    const dpr = Math.min(2, (devicePixelRatio || 1) * mmZoom)
    const w = Math.round(cssW * dpr)
    const h = Math.round(cssH * dpr)
    const routeAlong = s.progress?.alongM ?? 0
    const destActive = !!s.destination
    const routeOn = !!s.route
    const gpuUnchanged =
      hasLastMmVp &&
      w === lastMmW && h === lastMmH &&
      Math.abs(p.x - lastMmPx) < 0.05 && Math.abs(p.z - lastMmPz) < 0.05 &&
      Math.abs(mmYaw - lastMmYaw) < 5e-4 &&
      Math.abs(mmSpan - lastMmSpan) < 0.05 && Math.abs(mmLookAhead - lastMmAhead) < 0.05 &&
      Math.abs(mmTilt - lastMmTilt) < 5e-4 && Math.abs(night - lastMmNight) < 5e-4 &&
      Math.abs(routeAlong - lastMmRoute) < 0.1 &&
      destActive === lastMmDest && routeOn === lastMmRouteOn && !destActive && !routeOn
    let markerHash = 0
    const mmMarkers = opts.markers?.()
    if (mmMarkers && mmMarkers.length) {
      markerHash = mmMarkers.length
      for (let i = 0; i < mmMarkers.length; i++) {
        const m = mmMarkers[i]
        markerHash = (Math.imul(markerHash, 31) + Math.round(m.x * 10)) | 0
        markerHash = (Math.imul(markerHash, 31) + Math.round(m.z * 10)) | 0
      }
    }
    const mix = (v: number) => { markerHash = (Math.imul(markerHash, 31) + Math.round(v)) | 0 }
    const here = opts.people?.(), car = opts.myCar?.()
    if (here) for (const who of here) { mix(who.x * 10); mix(who.z * 10); mix(who.yaw * 100); mix(who.riding ? 2 : 1) }
    if (car) { mix(car.x * 10); mix(car.z * 10); mix(car.yaw * 100) }
    const overlayUnchanged =
      gpuUnchanged &&
      Math.abs(p.yaw - lastMmPYaw) < 5e-4 &&
      Math.abs(mmSpeedNorm - lastMmSpd) < 5e-4 &&
      Math.abs(mmDriftNorm - lastMmDrift) < 5e-4 &&
      !opts.layer &&
      markerHash === lastMmMarkerHash
    // Skip redundant 4x MSAA GPU render + separate queue.submit when the corner HUD minimap terrain camera is static
    // (decoupled from 2D markers so static scenes with landmarks/car markers avoid both GPU and 2D redraws),
    // and cap moving corner HUD radar redraws at ~33 Hz (fullscreen interactive map stays at full native refresh rate).
    if (overlayUnchanged) return
    if (Number.isFinite(lastMmPx) && w === lastMmW && h === lastMmH && nowPerf - lastMmRenderAt < 30.0) return
    const mmCam = mmCamScratch
    mmCam.cx = p.x + fwdX * mmLookAhead
    mmCam.cz = p.z + fwdZ * mmLookAhead
    mmCam.yaw = mmYaw
    mmCam.tilt = mmTilt
    mmCam.span = mmSpan
    mmCam.playerX = p.x
    mmCam.playerZ = p.z
    mmCam.routeAlong = routeAlong
    mmCam.time = s.time
    mmCam.destActive = destActive
    mmCam.destX = s.destination?.x ?? 0
    mmCam.destZ = s.destination?.z ?? 0
    mmCam.night = night
    let vp: Float32Array | null = null
    if (gpuUnchanged) {
      vp = lastMmVp
    } else {
      const t0 = performance.now()
      const rendered = gpu.render(mmGpu, w, h, mmCam)
      s.renderMs = s.renderMs * 0.85 + (performance.now() - t0) * 0.15
      if (rendered) {
        lastMmVp.set(rendered)
        hasLastMmVp = true
        vp = lastMmVp
      }
    }
    if (vp) {
      lastMmRenderAt = nowPerf
      lastMmW = w; lastMmH = h; lastMmPx = p.x; lastMmPz = p.z; lastMmYaw = mmYaw; lastMmPYaw = p.yaw
      lastMmSpan = mmSpan; lastMmAhead = mmLookAhead; lastMmTilt = mmTilt; lastMmNight = night; lastMmRoute = routeAlong
      lastMmSpd = mmSpeedNorm; lastMmDrift = mmDriftNorm; lastMmDest = destActive; lastMmRouteOn = routeOn
      lastMmMarkerHash = markerHash
      s.drawMinimapOverlay(vp, mmCam, p.yaw, mmSpeedNorm, mmDriftNorm, cssW, cssH)
    }
  }

  const setDive = (state: MapDiveState | null) => {
    if (s.hideTimer) { clearTimeout(s.hideTimer); s.hideTimer = null }
    s.diveState = state
    if (state) {
      if (s.isOpen) {
        s.isOpen = false
        wmHeld.clear()
        wmRoot.classList.remove('open', 'kbd-open')
        wmRoot.removeAttribute('data-kbd')
        html.classList.remove('map-open')
        setModalOpen(false)
        s.leaveInput?.(); s.leaveInput = null
      }
      wmRoot.hidden = false
      wmRoot.classList.add('dive')
      html.classList.add('map-dive')
      wmRoot.style.opacity = String(clamp(state.opacity, 0, 1))
      renderDive(state)
      s.diveDrawn = true
    } else {
      s.diveDrawn = false
      wmRoot.classList.remove('dive')
      html.classList.remove('map-dive')
      wmRoot.style.removeProperty('opacity')
      if (!s.isOpen) { wmRoot.hidden = true; s.releaseWm() }
    }
  }

  const setShiftActive = (active: boolean | null) => {
    s.shiftOverride = active
    const onShift = readShiftActive()
    if (onShift !== s.lastRenderedShift) {
      s.rebuildCategoryPills()
      if (!onShift && s.searchCategoryId === 'doorsmash') s.closeSearch(true)
    }
  }

  return {
    get open() { return s.isOpen },
    get picking() { return s.isOpen && !!s.entrySession },
    get opaque() {
      if (s.diveState) return false
      return s.isOpen && !!s.map && performance.now() - s.openedAt > 220
    },
    get ready() { return !!s.map },
    get data() { return s.map },
    get canvas() { return mmGpu },
    get kept() { return gpu.kept(mmGpu) },
    get overlayCanvas() { return mmOv },
    get carPlayDocked() { return s.carPlayDocked },
    setCarPlayDocked,
    get mode() { return s.viewMode },
    get destination() { return s.destination ? { ...s.destination } : null },
    get waypoints() { return s.waypoints.map((st) => ({ ...st })) },
    get multiRoute() { return s.multiRoute },
    get route() { return s.route },
    get progress() { return s.progress },
    get places() { return s.map?.places ?? [] },
    get stats() {
      return {
        nodes: s.map?.nNodes ?? 0,
        edges: s.map?.nEdges ?? 0,
        buildings: s.map?.nBldgs ?? 0,
        places: s.map?.places.length ?? 0,
        renderMs: Math.round(s.renderMs * 100) / 100,
        span: Math.round(mmSpan * 10) / 10,
        zoom: Math.round((mmSpan / BASE_SPAN) * 100) / 100,
        lookAhead: Math.round(mmLookAhead * 10) / 10,
      }
    },
    get searchState() {
      return {
        open: s.searchOpen || s.searchCommitted,
        query: s.searchQuery,
        categoryId: s.searchCategoryId,
        count: s.searchResults.length,
        total: s.searchTotal,
        clusters: s.renderedClusters.length,
        pois: s.getSearchIndex().pois.length,
      }
    },
    get shiftActive() { return readShiftActive() },
    get sheetState() { return s.sheetState },
    camera(): MapCameraSnapshot {
      return { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    },
    setDive,
    openForEntry: s.openForEntry,
    closeEntry: s.closeEntry,
    toggle: s.toggle,
    setMode: s.setMode,
    setDestination: s.setDestination,
    clearDestination: s.clearDestination,
    pickFriend: (by) => s.friends?.pick(by),
    routeToFriend: (by) => s.friends?.route(by) ?? false,
    get marks() { return { corner: s.cornerMarks, full: s.fullMarks } },
    setWaypoints: s.setWaypoints,
    reorderWaypoints: s.reorderWaypoints,
    clearWaypoints: s.clearWaypoints,
    centerOnPlayer: s.centerOnPlayer,
    search(query: string, sOpts?: { categoryId?: string | null }) {
      s.runSearch(query, { categoryId: sOpts?.categoryId ?? null, useMapCenter: false, frame: true })
    },
    clearSearch() {
      s.closeSearch(true)
    },
    setShiftActive,
    setSheetState: s.setSheetState,
    setMapData(next: MapData) {
      s.map = next
      s.featuredPlaces = next.places.filter((p) => p.featured)
      s.streetLabels = buildStreetLabels(next)
      s.searchIndex = null
      s.categoryPillsDirty = true
      wmSearchInput.placeholder = `Search ${next.title}…`
      gpu.setMap(next)
      wmLoading.hidden = true
      s.rebuildChips()
      if (s.isOpen || s.searchOpen || s.searchCommitted) s.rebuildCategoryPills()
      if (s.searchOpen || s.searchCommitted) s.renderSearchList()
      if (s.entrySession && s.entryTarget) {
        s.snapEntryCamera(s.entryTarget)
        s.pinDropAt = s.time
      }
      if (opts.engaged()) { mmRoot.hidden = false; invalidateMmLayout() }
      // If a destination or multi-stop route was active before a map refresh, re-route on the new graph.
      if (s.waypoints.length > 0) s.recomputeWaypoints()
      else if (s.destination) s.setDestination(s.destination.x, s.destination.z, s.destination.name)
    },
    setPlacesData(places: PlacesPayload) {
      s.placesPayload = places
      s.searchIndex = null
      s.categoryPillsDirty = true
      if (s.isOpen || s.searchOpen || s.searchCommitted) s.rebuildCategoryPills()
      if (s.searchCommitted) {
        s.runSearch(s.searchQuery, { categoryId: s.searchCategoryId, useMapCenter: false, frame: false })
      } else if (s.searchOpen) {
        s.renderSearchList()
      }
    },
    frame,
  }
}
