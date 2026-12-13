// 3D Minimap HUD + Full-Screen Interactive 2D/3D Map + GPS Navigation controller (#1500).
import { actions } from "../actions.ts"
import { ensureStylesheet } from "../css-link.ts"
import { getActiveAppHsm } from "../../runtime/app-hsm.ts"
import { MapGpu, cameraMatrices, projectMapPoint, unprojectToGround, type MapCamera } from "../map-gpu.ts"
import { computeMultiStopRoute, computeRoute, describeSpot, formatDistance, snapTargetRoad, snapToRoad, trackRoute, type GpsRoute, type MultiStopRoute, type RouteProgress } from "../gps.ts"
import { MOMENTUM_DECAY, projectMomentum, rubberBand } from "../../kit/src/core/motion.js"
import { generalStreet, gpsHeaderView, hudZoom, HUD_PREFS_EVENT, isWorstData, loadSpeedUnit, nextTurn, WORST_DATA, type SpeedUnit } from "../hud-shell.ts"
import {
  SEARCH_CATEGORIES, buildSearchIndex, clearRecents, clusterSearchPins, drawPinGlyph,
  getCategory, iconSvg, loadRecents, saveRecent,
  type PinClusterItem, type SearchCategory, type SearchIndex, type SearchPoi,
  type SearchRecent, type SearchResultItem, type SearchSuggestion,
} from "../map-search.ts"
import {
  BAYOS_MAP_TOKENS, buildQuickJumpRows, chevronsOnSegment, clampSheetDragOffset,
  detectShiftActive, formatCompactDistance, formatRouteStatus, isVirtualKeyboardOpen,
  orderQuickJumpPlaces, resolveDestinationDetails, resolveSheetSnap, uiIconSvg, type SheetSnap,
} from "../world-map-ui.ts"
import type { MapData, MapPlace } from "../nav-data.ts"
import type { PlacesPayload } from "../neighborhood.ts"
import { TOAST_MS, type DestMeta, type EntryPickOptions, type EntryPickTarget, type MapCameraSnapshot, type MapDiveState, type MapMarker, type MapSystem, type MapSystemOptions, type MapWaypoint, type StreetLabel } from "./types.ts"
import { buildStreetLabels, clamp, crossStreet, drawMarkers, glyphSprites, rayOnRoundedRect, wrapAngle } from "./helpers.ts"

export function createMapSystem(opts: MapSystemOptions): MapSystem {
  ensureStylesheet(new URL('./minimap.css', import.meta.url).href, 'minimap')

  const gpu = new MapGpu(opts.device, opts.format)
  const coarse = matchMedia('(pointer: coarse)')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const html = document.documentElement

  // ── Minimap HUD DOM ──
  const mmRoot = document.createElement('div')
  mmRoot.id = 'minimap'
  mmRoot.setAttribute('role', 'button')
  mmRoot.setAttribute('tabindex', '0')
  mmRoot.setAttribute('aria-label', 'Open interactive map (M)')
  mmRoot.hidden = true
  mmRoot.innerHTML = /* html */ `
    <i class="mm-housing" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel" data-vx-depth="3" data-vx-flush aria-hidden="true"></i>
    <i class="mm-screw tl" aria-hidden="true"></i>
    <i class="mm-screw tr" aria-hidden="true"></i>
    <i class="mm-screw bl" aria-hidden="true"></i>
    <i class="mm-screw br" aria-hidden="true"></i>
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
    for (const p of map?.places ?? []) {
      if (p.kind !== 'hood') continue
      const d = (p.x - x) ** 2 + (p.z - z) ** 2
      if (d < d2) { d2 = d; best = p.name }
    }
    return best
  }
  const updateHead = (nowMs: number, px: number, pz: number, driving: boolean) => {
    if (nowMs - headAt < 250) return
    headAt = nowMs
    if (nowMs - hoodAt > 2000) {
      hoodAt = nowMs
      const seen = nearestHood(px, pz)
      hoodName = seen
      if (seen && seen === hoodSeen && seen !== toastHood) { toastHood = seen; showToast(seen) }
      hoodSeen = seen
    }
    const leg = multiRoute?.legs[0] ?? route
    const turn = destination && leg && progress && !progress.arrived ? nextTurn(leg.points, leg.cum, progress.alongM) : null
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
  let mmCssW = 0, mmCssH = 0, mmVisOk = false, mmLayoutAt = -1e9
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
  if (typeof addEventListener === 'function') addEventListener('resize', invalidateMmLayout, { passive: true })
  const readMmLayout = (docked: boolean, nowMs: number): { w: number; h: number; visible: boolean } => {
    const refreshMs = hasResizeObserver && mmCssW >= 10 && mmCssH >= 10 ? 2000 : 120
    if (nowMs - mmLayoutAt >= refreshMs || (mmCssW < 10 && !mmRoot.hidden)) {
      mmLayoutAt = nowMs
      mmCssW = mmClip.clientWidth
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

  // ── State ──
  let map: MapData | null = null
  let placesPayload: PlacesPayload | null = null
  let searchIndex: SearchIndex | null = null
  let categoryPillsDirty = true
  const getSearchIndex = (): SearchIndex => (searchIndex ??= buildSearchIndex(map, placesPayload))
  let streetLabels: StreetLabel[] = []
  let featuredPlaces: MapPlace[] = []
  let engagedOnce = false
  let isOpen = false
  let modalOwned = false
  let mapOpener: HTMLElement | null = null
  let entrySession: EntryPickOptions | null = null
  let entryTarget: EntryPickTarget | null = null
  let entryOpener: HTMLElement | null = null
  let diveState: MapDiveState | null = null
  let diveDrawn = false
  let openedAt = 0
  let hideTimer: ReturnType<typeof setTimeout> | null = null
  let leaveInput: (() => void) | null = null
  let viewMode: '2d' | '3d' = '2d'
  let time = 0
  let renderMs = 0
  let shiftOverride: boolean | null = null
  let lastRenderedShift = false
  let sheetState: SheetSnap = 'dismissed'
  let baseViewportH = typeof innerHeight === 'number' ? innerHeight : 0
  let destMeta: DestMeta | null = null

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
        opaque: () => !diveState && isOpen && !!map && performance.now() - openedAt > 220,
        releasesPointerLock: true,
        blocksSettingsEscape: true,
        onEscape: () => {
          if (!isOpen) return false
          if (searchOpen || searchCommitted) closeSearch(true)
          else if (entrySession) cancelEntry()
          else toggle(false)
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
        modalOwned = true
      }
    } else if (modalOwned) {
      html.removeAttribute('data-vx-modal-open')
      modalOwned = false
    }
  }

  const readShiftActive = (): boolean => {
    const eng = (globalThis as { engine?: { delivery?: { onShift?: boolean } } }).engine
    const phoneChipText = typeof document !== 'undefined' ? document.querySelector('[data-panel="phone"] .ph-chip')?.textContent : null
    return detectShiftActive({
      override: shiftOverride,
      callback: opts.shiftActive,
      waypoints,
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

  // ── Quick Search State ──
  let searchOpen = false
  let searchCommitted = false
  let searchQuery = ''
  let searchCategoryId: string | null = null
  let searchInViewOnly = false
  let searchResults: SearchResultItem[] = []
  let searchTotal = 0
  let searchSuggestions: SearchSuggestion[] = []
  let searchAnchor: { x: number; z: number } | null = null
  let searchCamAnchor: { x: number; z: number } | null = null
  let selectedSearchPoiId: string | null = null
  let hoveredSearchPoiId: string | null = null
  let activeRowIndex = -1
  let renderedClusters: PinClusterItem[] = []
  let hoveredCluster: PinClusterItem | null = null
  let recents: SearchRecent[] = loadRecents()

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
    if (!entrySession) {
      setCloseButtonContent('Close', g)
    }
  }
  syncMapKeyLabels()
  actions.onChange(syncMapKeyLabels)
  coarse.addEventListener('change', updateHint)

  // Active GPS state
  let destination: { x: number; z: number; name: string } | null = null
  let waypoints: MapWaypoint[] = []
  let multiRoute: MultiStopRoute | null = null
  let onWaypointsReorder: ((stops: MapWaypoint[]) => void) | null = null
  let route: GpsRoute | null = null
  let progress: RouteProgress | null = null
  let lastRerouteAt = 0
  let pinDropAt = -10
  const wmStopsEl = wmRoot.querySelector<HTMLElement>('.wm-stops')!

  const stopColor = (kind?: MapWaypoint['kind'], accent?: string) => {
    if (accent) return accent
    if (kind === 'pickup') return '#d47245'
    if (kind === 'shop') return '#5eead4'
    if (kind === 'dropoff') return '#6ee7b7'
    if (kind === 'hangout') return '#e5c07b'
    return '#ede7dc'
  }

  const syncStopsPanel = () => {
    if (entrySession || waypoints.length === 0) {
      wmStopsEl.hidden = true
      return
    }
    wmStopsEl.hidden = false
    wmStopsEl.replaceChildren()
    const hdr = document.createElement('div')
    hdr.className = 'wm-stops-hdr'
    hdr.innerHTML = `<span>Multi-Stop Route (${waypoints.length})</span><span>Reorder ↑↓</span>`
    wmStopsEl.append(hdr)
    waypoints.forEach((st, idx) => {
      const row = document.createElement('div')
      row.className = 'wm-stop-row'
      const legM = multiRoute?.legDistancesM[idx]
      const col = stopColor(st.kind, st.accent)
      row.innerHTML = `
        <span class="wm-stop-num" style="background:${col}">${idx + 1}</span>
        <div class="wm-stop-copy">
          <div class="wm-stop-name"></div>
          <div class="wm-stop-sub"></div>
        </div>
        <div class="wm-stop-btns">
          <button type="button" class="wm-stop-mv wm-up" title="Move stop earlier" aria-label="Move stop up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="wm-stop-mv wm-dn" title="Move stop later" aria-label="Move stop down" ${idx === waypoints.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
      `
      row.querySelector('.wm-stop-name')!.textContent = st.name
      const subParts = [st.subtitle, legM !== undefined ? formatDistance(legM) : ''].filter(Boolean)
      row.querySelector('.wm-stop-sub')!.textContent = subParts.join(' · ')
      row.querySelector('.wm-up')!.addEventListener('click', (e) => {
        e.stopPropagation()
        if (idx > 0) reorderWaypoints(idx, idx - 1)
      })
      row.querySelector('.wm-dn')!.addEventListener('click', (e) => {
        e.stopPropagation()
        if (idx < waypoints.length - 1) reorderWaypoints(idx, idx + 1)
      })
      wmStopsEl.append(row)
    })
  }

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

  // Smooth fullscreen interactive camera state (current + target + pan velocity)
  const wmCam = {
    cx: 0, cz: 0, yaw: 0, tilt: 0.002, span: 900, extrude: 0.08,
    tCx: 0, tCz: 0, tYaw: 0, tTilt: 0.002, tSpan: 900, tExtrude: 0.08,
    vx: 0, vz: 0,
    init: false,
  }
  const wmHeld = new Set<string>()
  let hoveredPlace: MapPlace | null = null
  let hoveredText = ''
  let lastHoverAt = 0
  let lastWmVP: Float32Array | null = null
  const projectedPlaces: { place: MapPlace; x: number; y: number }[] = []
  const projectedMarkers: { marker: MapMarker; x: number; y: number }[] = []
  let northBtnPos: { x: number; y: number; r: number } | null = null

  const renderFastTravelButton = () => {
    wmVisitBtn.innerHTML = `<span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>FAST TRAVEL</span>`
    wmVisitBtn.title = 'Fast travel to destination (Space)'
    wmVisitBtn.setAttribute('aria-label', 'Fast Travel')
    wmVisitBtn.hidden = !opts.onVisit
  }

  const rebuildQuickJumpSheet = () => {
    if (entrySession) {
      wmSheetExtra.hidden = true
      return
    }
    const p = opts.player()
    const rows = buildQuickJumpRows(featuredPlaces, p.x, p.z, 6)
    wmQjList.replaceChildren()
    for (const row of rows) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wm-qj-row'
      btn.setAttribute('role', 'listitem')
      const ico = document.createElement('span')
      ico.className = 'wm-qj-row-ico'
      ico.setAttribute('aria-hidden', 'true')
      ico.innerHTML = iconSvg(row.icon, 15)
      const nm = document.createElement('span')
      nm.className = 'wm-qj-row-name'
      nm.textContent = row.name
      const ds = document.createElement('span')
      ds.className = 'wm-qj-row-dist'
      ds.textContent = row.distLabel
      btn.append(ico, nm, ds)
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        setDestination(row.x, row.z, row.name, { kind: row.kind, categoryId: row.kind === 'park' ? 'parks' : 'landmarks' })
        frameRouteOrPoint(row.x, row.z)
      })
      wmQjList.append(btn)
    }
    wmSheetExtra.hidden = rows.length === 0
  }

  const syncSheetVisibility = () => {
    if (entrySession) {
      wmQjPill.hidden = true
      wmRouteCard.dataset.sheet = 'peek'
      wmRouteCard.removeAttribute('data-no-dest')
      wmRoot.classList.remove('sheet-half')
      return
    }
    const hasDest = Boolean(destination && route)
    if (!hasDest && sheetState === 'peek') sheetState = 'dismissed'
    wmRouteCard.dataset.sheet = sheetState
    if (hasDest) {
      wmRouteCard.removeAttribute('data-no-dest')
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
    } else if (sheetState === 'half' && isMobileLayout()) {
      wmRouteCard.dataset.noDest = '1'
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
      rebuildQuickJumpSheet()
    } else {
      wmRouteCard.removeAttribute('data-no-dest')
      wmRouteCard.hidden = true
      wmQjPill.hidden = !isOpen || searchOpen || searchCommitted || featuredPlaces.length === 0
    }
    wmRoot.classList.toggle('sheet-half', sheetState === 'half' && !wmRouteCard.hidden)
  }

  const setSheetState = (next: SheetSnap) => {
    sheetState = next
    if (next === 'half') rebuildQuickJumpSheet()
    syncSheetVisibility()
  }

  let lastCardKey = ''
  const syncRouteCard = () => {
    if (entrySession && entryTarget) {
      lastCardKey = ''
      wmRouteName.textContent = entryTarget.name
      wmRouteMeta.textContent = entryTarget.subtitle ?? ''
      wmRouteSub.hidden = true
      wmServiceTags.hidden = true
      wmSheetExtra.hidden = true
      wmVisitBtn.textContent = 'Play here'
      wmVisitBtn.title = 'Play here (Enter)'
      wmVisitBtn.setAttribute('aria-label', `Play here, ${entryTarget.name}`)
      wmVisitBtn.hidden = false
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
      for (const b of wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
        b.classList.toggle('on', b.dataset.name === entryTarget.name)
      }
      return
    }
    if (!destination || !route) {
      lastCardKey = ''
      syncSheetVisibility()
      for (const b of wmPlacesEl.querySelectorAll('.wm-chip')) b.classList.remove('on')
      return
    }
    const rem = progress ? progress.remainingM : route.totalM
    const statusText = formatRouteStatus(rem)
    const det = resolveDestinationDetails({
      name: destination.name,
      ...(destMeta ?? {}),
    })
    const key = `${destination.name}|${statusText}|${det.subtitle}|${det.icon}|${det.accent}|${det.tags.map((t) => t.label).join(',')}|${opts.onVisit ? 1 : 0}|${sheetState}`
    if (key !== lastCardKey) {
      lastCardKey = key
      wmRouteName.textContent = destination.name
      wmRouteMeta.textContent = statusText
      wmRouteSub.textContent = det.subtitle
      wmRouteSub.hidden = !det.subtitle
      wmRouteBadge.style.setProperty('--badge-col', det.accent)
      wmRouteBadge.innerHTML = iconSvg(det.icon, 20)
      wmServiceTags.replaceChildren()
      for (const tag of det.tags) {
        const chip = document.createElement('span')
        chip.className = 'wm-service-tag'
        chip.innerHTML = `${uiIconSvg(tag.icon, 13)}<span></span>`
        chip.lastElementChild!.textContent = tag.label
        wmServiceTags.append(chip)
      }
      wmServiceTags.hidden = det.tags.length === 0
      renderFastTravelButton()
      if (sheetState === 'half') rebuildQuickJumpSheet()
    }
    syncSheetVisibility()
    syncStopsPanel()
    for (const b of wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
      b.classList.toggle('on', b.dataset.name === destination.name)
    }
  }

  const selectEntrySpot = (next: EntryPickTarget, pan = false) => {
    if (!entrySession) return
    entryTarget = { ...next }
    pinDropAt = time
    if (pan) {
      wmCam.tCx = next.x
      wmCam.tCz = next.z
      wmCam.tSpan = clamp(wmCam.tSpan, 360, 820)
      wmCam.vx = 0; wmCam.vz = 0
      clampTargetToMap()
    }
    syncRouteCard()
    entrySession.onSelect?.(entryTarget)
  }

  const rebuildChips = () => {
    wmPlacesEl.replaceChildren()
    const items: { name: string; x: number; z: number; kind?: MapPlace['kind']; subtitle?: string; yaw?: number }[] = []
    const seen = new Set<string>()
    if (entrySession) {
      const init = entrySession.initial
      items.push({ name: init.name, x: init.x, z: init.z, subtitle: init.subtitle, yaw: init.yaw })
      seen.add(init.name)
    }
    for (const p of orderQuickJumpPlaces(featuredPlaces)) {
      if (seen.has(p.name)) continue
      seen.add(p.name)
      items.push({ name: p.name, x: p.x, z: p.z, kind: p.kind })
    }
    items.forEach((p, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span')
        sep.className = 'wm-chip-sep'
        sep.setAttribute('aria-hidden', 'true')
        sep.textContent = '·'
        wmPlacesEl.append(sep)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wm-chip'
      btn.dataset.name = p.name
      btn.textContent = p.name
      btn.addEventListener('click', () => {
        if (entrySession) {
          selectEntrySpot({ x: p.x, z: p.z, name: p.name, subtitle: p.subtitle, yaw: p.yaw }, true)
        } else {
          setDestination(p.x, p.z, p.name, { kind: p.kind ?? 'landmark', categoryId: p.kind === 'park' ? 'parks' : 'landmarks' })
          frameRouteOrPoint(p.x, p.z)
        }
      })
      wmPlacesEl.append(btn)
    })
    rebuildQuickJumpSheet()
    syncRouteCard()
  }

  const clampTargetToMap = () => {
    if (!map) return
    const padX = map.spanX * 0.12, padZ = map.spanZ * 0.12
    wmCam.tCx = clamp(wmCam.tCx, map.x0 - padX, map.x0 + map.spanX + padX)
    wmCam.tCz = clamp(wmCam.tCz, map.z0 - padZ, map.z0 + map.spanZ + padZ)
    const maxSpan = Math.max(map.spanX, map.spanZ) * 0.65
    wmCam.tSpan = clamp(wmCam.tSpan, 110, Math.max(1800, maxSpan))
  }

  const frameRouteOrPoint = (dx: number, dz: number) => {
    const p = opts.player()
    const mx = (p.x + dx) * 0.5, mz = (p.z + dz) * 0.5
    const sw = wmStage.clientWidth || innerWidth, sh = wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.4, sw / Math.max(1, sh))
    const needV = Math.abs(dz - p.z) * 0.85 + 220
    const needH = (Math.abs(dx - p.x) * 0.85 + 200) / aspect
    wmCam.tCx = mx
    wmCam.tCz = mz
    wmCam.tSpan = clamp(Math.max(needV, needH), 260, 2800)
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const setDestination = (x: number, z: number, name?: string, meta?: DestMeta): GpsRoute | null => {
    if (!map) return null
    waypoints = []
    multiRoute = null
    onWaypointsReorder = null
    const p = opts.player()
    const computed = computeRoute(map, p.x, p.z, x, z, name)
    // Details are kept only for a reroute to the same spot: another destination never wears the last one's.
    const same = destination?.x === x && destination.z === z
    destMeta = meta ?? (same ? destMeta : null)
    destination = { x, z, name: computed.destName }
    if (!destMeta) {
      const idx = searchIndex
      const nearPoi = idx?.pois.find((poi) => Math.hypot(poi.x - x, poi.z - z) < 35 && (!name || poi.name === name))
      const hood = idx ? idx.nearestNeighborhood(x, z) : (nearestHood(x, z) ?? '')
      if (nearPoi) {
        destMeta = {
          categoryId: nearPoi.categoryId,
          categoryLabel: nearPoi.categoryLabel,
          address: nearPoi.address,
          neighborhood: nearPoi.neighborhood || hood,
          isGarage: nearPoi.categoryId === 'garages',
        }
      } else {
        destMeta = { neighborhood: hood || 'San Francisco' }
      }
    }
    route = computed
    progress = trackRoute(map, computed, p.x, p.z)
    lastRerouteAt = performance.now()
    pinDropAt = time
    if (sheetState === 'dismissed' || sheetState === 'half') sheetState = 'peek'
    gpu.setRoute(computed)
    syncRouteCard()
    return computed
  }

  const clearDestination = () => {
    destination = null
    destMeta = null
    waypoints = []
    multiRoute = null
    onWaypointsReorder = null
    route = null
    progress = null
    sheetState = 'dismissed'
    gpu.setRoute(null)
    syncStopsPanel()
    syncRouteCard()
  }

  const recomputeWaypoints = (): MultiStopRoute | null => {
    if (!waypoints.length) {
      multiRoute = null
      destination = null
      route = null
      progress = null
      gpu.setRoute(null)
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const first = waypoints[0]
    destination = { x: first.x, z: first.z, name: first.name }
    const isDsStop = first.kind === 'pickup' || first.kind === 'dropoff' || first.kind === 'shop'
    destMeta = isDsStop
      ? {
          categoryId: 'doorsmash',
          categoryLabel: first.kind === 'dropoff' ? 'Drop-off Zone' : first.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          address: first.subtitle,
          isDoorSmash: true,
        }
      : { address: first.subtitle }
    if (readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
    if (!map) {
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const p = opts.player()
    const mr = computeMultiStopRoute(map, p.x, p.z, waypoints)
    multiRoute = mr
    if (mr) {
      route = mr.combined
      destination = { x: first.x, z: first.z, name: mr.combined.destName }
      progress = trackRoute(map, mr.legs[0] ?? mr.combined, p.x, p.z)
      lastRerouteAt = performance.now()
      pinDropAt = time
      if (sheetState === 'dismissed') sheetState = 'peek'
      gpu.setRoute(mr.combined)
    }
    syncStopsPanel()
    syncRouteCard()
    return mr
  }

  const setWaypoints = (stops: readonly MapWaypoint[], wOpts?: { onReorder?: (stops: MapWaypoint[]) => void }): MultiStopRoute | null => {
    waypoints = stops.map((s) => ({ ...s }))
    if (wOpts && 'onReorder' in wOpts) onWaypointsReorder = wOpts.onReorder ?? null
    return recomputeWaypoints()
  }

  const reorderWaypoints = (fromIndex: number, toIndex: number): MultiStopRoute | null => {
    if (fromIndex < 0 || fromIndex >= waypoints.length || toIndex < 0 || toIndex >= waypoints.length || fromIndex === toIndex) {
      return multiRoute
    }
    const next = [...waypoints]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    waypoints = next
    const mr = recomputeWaypoints()
    onWaypointsReorder?.(waypoints.map((s) => ({ ...s })))
    return mr
  }

  const clearWaypoints = () => {
    clearDestination()
  }

  const centerOnPlayer = () => {
    if (entrySession && entryTarget) {
      wmCam.tCx = entryTarget.x
      wmCam.tCz = entryTarget.z
      wmCam.tSpan = clamp(wmCam.tSpan, 360, 820)
      wmCam.vx = 0; wmCam.vz = 0
      clampTargetToMap()
      return
    }
    const p = opts.player()
    wmCam.tCx = p.x
    wmCam.tCz = p.z
    wmCam.tSpan = clamp(wmCam.tSpan, 240, 1100)
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const setMode = (mode: '2d' | '3d') => {
    viewMode = mode
    wmBtn2d.classList.toggle('on', mode === '2d')
    wmBtn3d.classList.toggle('on', mode === '3d')
    wmBtn2d.setAttribute('aria-pressed', String(mode === '2d'))
    wmBtn3d.setAttribute('aria-pressed', String(mode === '3d'))
    if (mode === '3d') {
      wmCam.tTilt = 0.84
      wmCam.tExtrude = 1.0
      if (wmCam.tSpan > 1400) wmCam.tSpan = 950
    } else {
      wmCam.tTilt = 0.002
      wmCam.tExtrude = 0.07
      wmCam.tYaw = 0
    }
  }

  const snapEntryCamera = (target: EntryPickTarget) => {
    viewMode = '3d'
    wmBtn2d.classList.remove('on')
    wmBtn3d.classList.add('on')
    wmBtn2d.setAttribute('aria-pressed', 'false')
    wmBtn3d.setAttribute('aria-pressed', 'true')
    wmCam.tCx = wmCam.cx = target.x
    wmCam.tCz = wmCam.cz = target.z
    wmCam.tYaw = wmCam.yaw = 0.35
    wmCam.tTilt = wmCam.tilt = 0.78
    wmCam.tExtrude = wmCam.extrude = 1.0
    wmCam.tSpan = wmCam.span = 680
    wmCam.vx = 0; wmCam.vz = 0
    wmCam.init = true
    clampTargetToMap()
  }

  const releaseWm = () => {
    gpu.release(wmGpu)
    wmOv.width = 0
    wmOv.height = 0
  }

  const teardownEntryDom = () => {
    isOpen = false
    entrySession = null
    entryTarget = null
    entryOpener = null
    wmHeld.clear()
    closeSearch(true)
    wmRoot.classList.remove('open', 'entry-pick', 'kbd-open')
    wmRoot.removeAttribute('data-kbd')
    wmRoot.setAttribute('aria-label', 'City map and GPS navigation')
    wmSearchCard.after(wmRouteCard)
    html.classList.remove('map-open')
    setModalOpen(false)
    wmLoading.hidden = true
    setCloseButtonContent('Close', actions.glyph('map', 'keyboard'))
    wmCloseBtn.setAttribute('aria-label', 'Close map')
    wmBarClose.setAttribute('aria-label', 'Close map')
    wmCenterBtn.title = 'Center on player'
    wmCenterBtn.setAttribute('aria-label', 'Center on player')
    wmHoverPill.hidden = true
    leaveInput?.(); leaveInput = null
    updateHint()
    rebuildChips()
    if (!diveState) hideTimer = setTimeout(() => { if (!isOpen && !diveState) { wmRoot.hidden = true; releaseWm() } }, 200)
  }

  const confirmEntryStart = () => {
    if (!entrySession || !entryTarget) return
    const session = entrySession
    const chosen = { ...entryTarget }
    const snap: MapCameraSnapshot = { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    teardownEntryDom()
    session.onStart(chosen, snap)
  }

  const cancelEntry = () => {
    if (!entrySession) return
    const session = entrySession
    const opener = entryOpener
    teardownEntryDom()
    session.onCancel()
    opener?.focus({ preventScroll: true })
  }

  const closeEntry = () => {
    if (!entrySession) return
    teardownEntryDom()
  }

  const triggerFastTravel = () => {
    if (entrySession) {
      confirmEntryStart()
      return
    }
    if (!destination || !opts.onVisit) return
    const { x, z, name } = destination
    const snap: MapCameraSnapshot = { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    clearDestination()
    // Close interactive map controls cleanly (if onVisit initiates an optical dive, setDive keeps wmRoot live without a flash).
    toggle(false)
    void opts.onVisit(x, z, name, snap)
  }

  const handleWorldMapKey = (code: string, e: KeyboardEvent): boolean => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return false
    if (code === 'Slash' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      focusSearch()
      return true
    }
    if (code === 'Escape') {
      e.preventDefault()
      if (searchOpen || searchCommitted) closeSearch(true)
      else if (entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if ((actions.matches('map', code) || code === 'KeyB') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
      e.preventDefault()
      if (entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if (entrySession) {
      if ((code === 'Enter' || code === 'NumpadEnter') && !e.repeat) {
        e.preventDefault()
        if (!searchOpen && !searchCommitted) confirmEntryStart()
        return true
      }
    } else {
      if (code === 'Space' && !e.repeat && destination && opts.onVisit) {
        const focused = document.activeElement
        if (!(focused instanceof HTMLButtonElement) || focused === wmVisitBtn) {
          e.preventDefault()
          triggerFastTravel()
          return true
        }
      }
      if ((code === 'Backspace' || code === 'Delete') && !e.repeat) {
        if (destination) {
          e.preventDefault()
          clearDestination()
          opts.hud.notice('GPS route cleared', 2200)
        }
        return true
      }
    }
    if (code === 'Equal' || code === 'NumpadAdd') { wmCam.tSpan *= 0.78; clampTargetToMap(); return true }
    if (code === 'Minus' || code === 'NumpadSubtract') { wmCam.tSpan *= 1.28; clampTargetToMap(); return true }
    if (code === 'Digit2') { setMode('2d'); return true }
    if (code === 'Digit3') { setMode('3d'); return true }
    if (
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code) ||
      actions.matches('moveForward', code) ||
      actions.matches('moveBack', code) ||
      actions.matches('moveLeft', code) ||
      actions.matches('moveRight', code)
    ) {
      wmHeld.add(code)
      return true
    }
    return true
  }

  const openForEntry = (options: EntryPickOptions) => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    diveState = null
    wmRoot.classList.remove('dive')
    html.classList.remove('map-dive')
    wmRoot.style.removeProperty('opacity')
    entrySession = options
    entryTarget = { ...options.initial }
    entryOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    isOpen = true
    openedAt = performance.now()
    pinDropAt = time
    html.classList.add('map-open')
    setModalOpen(true)
    wmRoot.classList.add('entry-pick')
    wmRoot.setAttribute('aria-label', 'Choose where to start')
    wmHead.prepend(wmRouteCard)
    wmRoot.hidden = false
    wmLoading.hidden = !!map
    wmHoverPill.hidden = true
    setCloseButtonContent('Back', 'Esc')
    wmCloseBtn.setAttribute('aria-label', 'Back to first view')
    wmBarClose.setAttribute('aria-label', 'Back to first view')
    wmCenterBtn.title = 'Center on selected spot'
    wmCenterBtn.setAttribute('aria-label', 'Center on selected spot')
    snapEntryCamera(entryTarget)
    closeSearch(true)
    updateHint()
    rebuildChips()
    if (categoryPillsDirty || readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
    syncRouteCard()
    void wmRoot.offsetWidth
    wmRoot.classList.add('open')
    wmHeld.clear()
    leaveInput?.()
    leaveInput = opts.input.push({
      name: 'map',
      solid: true,
      every: true,
      key: handleWorldMapKey,
      wheel() { return true },
      use() { return true },
    })
    wmVisitBtn.focus({ preventScroll: true })
  }

  const toggle = (next?: boolean) => {
    if (entrySession) {
      if (next === false || next === undefined) cancelEntry()
      return
    }
    const want = next ?? !isOpen
    if (want === isOpen) return
    if (want && !opts.engaged()) return
    if (want) opts.onOpen?.()
    isOpen = want
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (isOpen) {
      mapOpener = document.activeElement instanceof HTMLElement && !wmRoot.contains(document.activeElement) ? document.activeElement : null
      diveState = null
      wmRoot.classList.remove('dive', 'entry-pick', 'kbd-open')
      wmRoot.removeAttribute('data-kbd')
      html.classList.remove('map-dive')
      wmRoot.style.removeProperty('opacity')
      wmLoading.hidden = !!map
      openedAt = performance.now()
      html.classList.add('map-open')
      setModalOpen(true)
      wmRoot.hidden = false
      const p = opts.player()
      if (destination && route) {
        frameRouteOrPoint(destination.x, destination.z)
        if (sheetState === 'dismissed') sheetState = 'peek'
      } else {
        wmCam.tCx = p.x
        wmCam.tCz = p.z
        wmCam.tSpan = map ? clamp(Math.min(map.spanX, map.spanZ) * 0.24, 380, 1050) : 750
        sheetState = 'dismissed'
      }
      if (!wmCam.init) {
        wmCam.cx = wmCam.tCx; wmCam.cz = wmCam.tCz; wmCam.span = wmCam.tSpan
        wmCam.yaw = wmCam.tYaw; wmCam.tilt = wmCam.tTilt; wmCam.extrude = wmCam.tExtrude
        wmCam.init = true
      } else {
        // Snap gently close so opening feels instantaneous yet fluid.
        wmCam.cx = wmCam.cx + (wmCam.tCx - wmCam.cx) * 0.65
        wmCam.cz = wmCam.cz + (wmCam.tCz - wmCam.cz) * 0.65
        wmCam.span = wmCam.span + (wmCam.tSpan - wmCam.span) * 0.65
      }
      wmCam.vx = 0; wmCam.vz = 0
      if (categoryPillsDirty || readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
      rebuildQuickJumpSheet()
      syncRouteCard()
      if (isWorstData() && !searchOpen && !searchCommitted) {
        wmHoverPill.textContent = WORST_DATA.street
        wmHoverPill.hidden = false
      }
      void wmRoot.offsetWidth
      wmRoot.classList.add('open')
      wmHeld.clear()
      leaveInput = opts.input.push({
        name: 'map',
        solid: true,
        every: true,
        key: handleWorldMapKey,
        wheel() { return true },
        use() { return true },
      })
      wmRoot.focus({ preventScroll: true })
    } else {
      wmHeld.clear()
      wmSearchInput.blur()
      wmHoverPill.hidden = true
      wmRoot.classList.remove('open', 'kbd-open')
      wmRoot.removeAttribute('data-kbd')
      wmRoot.style.removeProperty('--wm-vv-h')
      wmRoot.style.removeProperty('--wm-vv-top')
      html.classList.remove('map-open')
      setModalOpen(false)
      leaveInput?.(); leaveInput = null
      const restore = mapOpener
      mapOpener = null
      if (restore && restore.isConnected) restore.focus({ preventScroll: true })
      if (!diveState) hideTimer = setTimeout(() => { if (!isOpen && !diveState) { wmRoot.hidden = true; releaseWm() } }, 200)
    }
  }

  addEventListener('keyup', (e) => wmHeld.delete(e.code))
  addEventListener('blur', () => wmHeld.clear())

  // ── Minimap HUD click / tap to open fullscreen map ──
  mmRoot.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  mmRoot.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    toggle(true)
  })
  mmRoot.addEventListener('keydown', (e) => {
    if (e.code === 'Enter' || e.code === 'Space') { e.preventDefault(); toggle(true) }
  })

  // ── Toolbar buttons ──
  wmBtn2d.addEventListener('click', () => setMode('2d'))
  wmBtn3d.addEventListener('click', () => setMode('3d'))
  wmZoomIn.addEventListener('click', () => { wmCam.tSpan *= 0.72; clampTargetToMap() })
  wmZoomOut.addEventListener('click', () => { wmCam.tSpan *= 1.38; clampTargetToMap() })
  wmCenterBtn.addEventListener('click', () => centerOnPlayer())
  wmVisitBtn.addEventListener('keydown', (e) => {
    if (entrySession && e.repeat && e.key === 'Enter') e.preventDefault()
  })
  wmVisitBtn.addEventListener('click', () => triggerFastTravel())
  wmClearBtn.addEventListener('click', () => clearDestination())
  const closeWorldMap = () => { if (entrySession) cancelEntry(); else toggle(false) }
  wmCloseBtn.addEventListener('click', closeWorldMap)
  wmBarClose.addEventListener('click', (e) => { e.stopPropagation(); closeWorldMap() })

  // 2-phase direct-manipulation snap-point sheet physics (1:1 tracking + rubberBand + projectMomentum).
  const bindSnapSheet = (
    sheetEl: HTMLElement,
    grabEl: HTMLElement,
    handlers: {
      isMid: () => boolean
      canDismiss: () => boolean
      onSnap: (snap: 'collapsed' | 'mid') => void
      onDismiss: () => void
    },
  ) => {
    let activeId: number | null = null
    let startY = 0
    let lastY = 0
    let lastT = 0
    let vy = 0
    let moved = false
    const isReduced = () => reducedMotion.matches || html.dataset.vxMotion === 'reduce'

    grabEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.stopPropagation()
      activeId = e.pointerId
      startY = lastY = e.clientY
      lastT = performance.now()
      vy = 0
      moved = false
      grabEl.setPointerCapture?.(e.pointerId)
      sheetEl.style.transition = 'none'
    })

    grabEl.addEventListener('pointermove', (e) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - startY
      const dtMs = Math.max(4, now - lastT)
      vy = vy * 0.55 + ((e.clientY - lastY) / dtMs) * 0.45
      lastY = e.clientY
      lastT = now
      if (Math.abs(dy) > 5) moved = true
      const upLimit = handlers.isMid() ? 0 : -28
      let visualY = dy
      if (dy < upLimit) visualY = upLimit + rubberBand(dy - upLimit, 160, 0.55)
      else if (!handlers.canDismiss() && dy > 24) visualY = 24 + rubberBand(dy - 24, 140, 0.55)
      sheetEl.style.transform = `translate3d(0, ${visualY.toFixed(1)}px, 0)`
    })

    const finish = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - startY
      activeId = null
      sheetEl.style.transition = isReduced() ? 'none' : ''
      sheetEl.style.transform = ''
      if (!moved) {
        handlers.onSnap(handlers.isMid() ? 'collapsed' : 'mid')
        return
      }
      const projected = projectMomentum(dy, vy, MOMENTUM_DECAY)
      if (handlers.canDismiss() && (projected > 108 || dy > 86) && (!handlers.isMid() || projected > 190)) {
        handlers.onDismiss()
      } else if (projected > 42 || dy > 36) {
        handlers.onSnap('collapsed')
      } else if (projected < -44 || dy < -32) {
        handlers.onSnap('mid')
      } else {
        handlers.onSnap(handlers.isMid() ? 'mid' : 'collapsed')
      }
    }
    grabEl.addEventListener('pointerup', finish)
    grabEl.addEventListener('pointercancel', finish)
  }

  bindSnapSheet(wmSearchCard, wmSearchGrab, {
    isMid: () => wmRoot.classList.contains('search-tall'),
    canDismiss: () => true,
    onSnap: (snap) => { wmRoot.classList.toggle('search-tall', snap === 'mid') },
    onDismiss: () => { closeSearch(true) },
  })

  // Mobile Swipeable Bottom Destination Sheet (strict 2-phase 1:1 tracking + velocity projection across Dismissed / Peek / ~52% Half-Sheet).
  // Completely inactive on desktop (>680px wide & >460px tall) where the top-left Selected Location Card stays stationary.
  {
    let activeId: number | null = null
    let startY = 0
    let lastY = 0
    let lastT = 0
    let vy = 0
    let moved = false
    const isReduced = () => reducedMotion.matches || html.dataset.vxMotion === 'reduce'

    let startDest = ''
    const destKey = () => (destination ? `${destination.x},${destination.z}` : '')

    const startSheetDrag = (e: PointerEvent, targetEl: HTMLElement) => {
      if (entrySession || !isMobileLayout()) return
      if (e.button !== 0 && e.pointerType === 'mouse') return
      if (e.target instanceof HTMLElement && e.target.closest('button') && e.target.closest('button') !== wmSheetGrab) return
      e.stopPropagation()
      activeId = e.pointerId
      startY = lastY = e.clientY
      lastT = performance.now()
      vy = 0
      moved = false
      startDest = destKey()
      targetEl.setPointerCapture?.(e.pointerId)
      wmRouteCard.style.transition = 'none'
    }
    const moveSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - startY
      const dtMs = Math.max(4, now - lastT)
      vy = vy * 0.55 + ((e.clientY - lastY) / dtMs) * 0.45
      lastY = e.clientY
      lastT = now
      if (Math.abs(dy) > 5) moved = true
      const visualY = clampSheetDragOffset(dy, sheetState, true)
      wmRouteCard.style.transform = `translate3d(0, ${visualY.toFixed(1)}px, 0)`
    }
    const endSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - startY
      const releaseVy = performance.now() - lastT > 80 ? 0 : vy
      activeId = null
      wmRouteCard.style.transition = isReduced() ? 'none' : ''
      wmRouteCard.style.transform = ''
      const res = resolveSheetSnap({
        state: sheetState,
        dy,
        vy: releaseVy,
        moved,
        hasDestination: Boolean(destination && route),
      })
      if (res.clearSelection) {
        if (destKey() === startDest) clearDestination()
      } else {
        setSheetState(res.snap)
      }
    }
    const cancelSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      activeId = null
      wmRouteCard.style.transition = isReduced() ? 'none' : ''
      wmRouteCard.style.transform = ''
    }
    for (const handle of [wmSheetGrab, wmRouteHead]) {
      handle.addEventListener('pointerdown', (e) => startSheetDrag(e, handle))
      handle.addEventListener('pointermove', moveSheetDrag)
      handle.addEventListener('pointerup', endSheetDrag)
      handle.addEventListener('pointercancel', cancelSheetDrag)
    }

    // Dismissed state "Quick Jump ⌃" pill: tap or swipe upward opens ~52% Half-Sheet.
    let pillId: number | null = null
    let pillStartY = 0
    let pillLastY = 0
    let pillLastT = 0
    let pillVy = 0
    let pillMoved = false
    wmQjPill.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.stopPropagation()
      pillId = e.pointerId
      pillStartY = pillLastY = e.clientY
      pillLastT = performance.now()
      pillVy = 0
      pillMoved = false
      wmQjPill.setPointerCapture?.(e.pointerId)
      wmQjPill.style.transition = 'none'
    })
    wmQjPill.addEventListener('pointermove', (e) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - pillStartY
      const dtMs = Math.max(4, now - pillLastT)
      pillVy = pillVy * 0.55 + ((e.clientY - pillLastY) / dtMs) * 0.45
      pillLastY = e.clientY
      pillLastT = now
      if (Math.abs(dy) > 5) pillMoved = true
      const pull = Math.min(0, dy)
      wmQjPill.style.transform = `translate3d(-50%, ${pull.toFixed(1)}px, 0)`
    })
    const endPillDrag = (e: PointerEvent) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - pillStartY
      pillId = null
      wmQjPill.style.transition = isReduced() ? 'none' : ''
      wmQjPill.style.transform = ''
      const res = resolveSheetSnap({ state: 'dismissed', dy, vy: pillVy, moved: pillMoved, hasDestination: false })
      if (res.snap === 'half') setSheetState('half')
    }
    wmQjPill.addEventListener('pointerup', endPillDrag)
    wmQjPill.addEventListener('pointercancel', (e) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      pillId = null
      wmQjPill.style.transition = isReduced() ? 'none' : ''
      wmQjPill.style.transform = ''
    })
    wmQjPill.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!pillMoved) setSheetState('half')
    })
  }

  // Keyboard-Aware Mobile Search: hide bottom sheet & right control capsule when visualViewport shrinks on mobile search focus.
  const syncVirtualKeyboard = () => {
    const vv = window.visualViewport
    const vvH = vv ? vv.height : innerHeight
    const vvTop = vv ? vv.offsetTop : 0
    const focused = document.activeElement === wmSearchInput
    if (!focused || vvH > baseViewportH) baseViewportH = Math.max(innerHeight, vvH)
    const kbdOpen = isOpen && isVirtualKeyboardOpen({
      baseHeight: baseViewportH,
      viewportHeight: vvH,
      searchFocused: focused,
      mobileLayout: isMobileLayout(),
    })
    wmRoot.classList.toggle('kbd-open', kbdOpen)
    wmRoot.dataset.kbd = kbdOpen ? '1' : '0'
    if (kbdOpen) {
      wmRoot.style.setProperty('--wm-vv-h', `${Math.round(vvH)}px`)
      wmRoot.style.setProperty('--wm-vv-top', `${Math.round(vvTop)}px`)
    } else {
      wmRoot.style.removeProperty('--wm-vv-h')
      wmRoot.style.removeProperty('--wm-vv-top')
    }
  }
  window.visualViewport?.addEventListener('resize', syncVirtualKeyboard)
  window.visualViewport?.addEventListener('scroll', syncVirtualKeyboard)
  addEventListener('resize', () => {
    if (document.activeElement !== wmSearchInput) baseViewportH = Math.max(innerHeight, window.visualViewport?.height ?? innerHeight)
    syncVirtualKeyboard()
    syncSheetVisibility()
    updateSearchHereVisibility()
  }, { passive: true })

  // ── Apple Maps-style Quick POI Search & Category Suggestions ──
  const getSearchAnchor = (useMapCenter = false): { x: number; z: number } => {
    if (useMapCenter && wmCam.init) return { x: wmCam.cx, z: wmCam.cz }
    if (entrySession && entryTarget) return { x: entryTarget.x, z: entryTarget.z }
    const p = opts.player()
    if (Number.isFinite(p.x) && Number.isFinite(p.z) && map) {
      if (p.x >= map.x0 - 2000 && p.x <= map.x0 + map.spanX + 2000 && p.z >= map.z0 - 2000 && p.z <= map.z0 + map.spanZ + 2000) {
        return { x: p.x, z: p.z }
      }
    }
    return { x: wmCam.cx, z: wmCam.cz }
  }

  const getViewportWorldBounds = () => {
    const r = wmStage.getBoundingClientRect()
    const w = r.width || innerWidth, h = r.height || innerHeight
    const camNow = buildWmCamera()
    const corners = [
      unprojectToGround(camNow, 0, 0, w, h),
      unprojectToGround(camNow, w, 0, w, h),
      unprojectToGround(camNow, 0, h, w, h),
      unprojectToGround(camNow, w, h, w, h),
    ].filter((c): c is [number, number] => Boolean(c))
    if (corners.length < 2) {
      const s = wmCam.span * 1.25
      return { x0: wmCam.cx - s, x1: wmCam.cx + s, z0: wmCam.cz - s, z1: wmCam.cz + s }
    }
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const [cx, cz] of corners) {
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx
      if (cz < z0) z0 = cz; if (cz > z1) z1 = cz
    }
    return { x0, x1, z0, z1 }
  }

  const updateSearchHereVisibility = () => {
    const ref = searchCamAnchor ?? searchAnchor
    const compactHeight = typeof innerHeight === 'number' && innerHeight <= 460
    if (!searchCommitted || !ref || !isOpen || compactHeight) {
      wmSearchHereBtn.hidden = true
      return
    }
    const moved = Math.hypot(wmCam.cx - ref.x, wmCam.cz - ref.z)
    wmSearchHereBtn.hidden = moved < Math.max(180, wmCam.span * 0.26)
  }

  const frameSearchResults = (items: readonly SearchResultItem[], anchor: { x: number; z: number }) => {
    if (!items.length) return
    // Frame the nearest cluster of up to 8 hits so pins spread nicely across the visible map!
    const sample = items.slice(0, Math.min(8, items.length))
    let x0 = anchor.x, x1 = anchor.x, z0 = anchor.z, z1 = anchor.z
    for (const it of sample) {
      if (it.poi.x < x0) x0 = it.poi.x
      if (it.poi.x > x1) x1 = it.poi.x
      if (it.poi.z < z0) z0 = it.poi.z
      if (it.poi.z > z1) z1 = it.poi.z
    }
    const sw = wmStage.clientWidth || innerWidth, sh = wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.45, sw / Math.max(1, sh))
    const spanZ = Math.max(240, (z1 - z0) * 0.72 + 180)
    const spanX = Math.max(240, ((x1 - x0) * 0.72 + 180) / aspect)
    const span = clamp(Math.max(spanZ, spanX), 340, 1450)
    let cx = (x0 + x1) * 0.5
    const cz = (z0 + z1) * 0.5
    // On desktop/landscape, bias map center slightly left so pins sit cleanly to the right of the floating left search card!
    if (sw > 680 && Math.abs(wrapAngle(wmCam.tYaw)) < 0.35) {
      cx -= span * 0.24
    }
    wmCam.tCx = cx
    wmCam.tCz = cz
    wmCam.tSpan = span
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const selectSearchPoi = (poi: SearchPoi, fromList = true) => {
    selectedSearchPoiId = poi.id
    const subtitleParts = [poi.categoryLabel]
    if (poi.address) subtitleParts.push(poi.address)
    else if (poi.neighborhood) subtitleParts.push(poi.neighborhood)
    recents = saveRecent({
      kind: 'poi',
      label: poi.name,
      subtitle: subtitleParts.join(' · '),
      query: poi.name,
      x: poi.x,
      z: poi.z,
      icon: poi.icon,
      color: poi.color,
    })
    if (entrySession) {
      selectEntrySpot({ x: poi.x, z: poi.z, name: poi.name, subtitle: subtitleParts.join(' · ') }, true)
    } else {
      setDestination(poi.x, poi.z, poi.name, {
        categoryId: poi.categoryId,
        categoryLabel: poi.categoryLabel,
        address: poi.address,
        neighborhood: poi.neighborhood,
        kind: poi.source,
        isGarage: poi.categoryId === 'garages',
        isDoorSmash: searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash',
      })
      if (fromList) frameRouteOrPoint(poi.x, poi.z)
    }
    // On mobile (narrow portrait or compact landscape) or when picking an autocomplete suggestion,
    // collapse search cleanly so the routed sheet (`sheet="peek"`) and FAST TRAVEL CTA appear immediately.
    if (!searchCommitted || isMobileLayout()) {
      closeSearch(isMobileLayout())
    } else {
      // On desktop, keep the committed results list open beside the selected location card.
      wmRoot.classList.remove('search-tall')
      renderSearchList()
    }
    if (entrySession) wmVisitBtn.focus({ preventScroll: true })
  }

  const rebuildCategoryPills = () => {
    categoryPillsDirty = false
    const idx = getSearchIndex()
    const onShift = readShiftActive()
    lastRenderedShift = onShift
    wmCatStrip.replaceChildren()
    const appendPill = (cat: SearchCategory, extraClass?: string) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = extraClass ? `wm-cat-pill ${extraClass}` : 'wm-cat-pill'
      btn.dataset.cat = cat.id
      btn.setAttribute('role', 'listitem')
      const dot = document.createElement('span')
      dot.className = 'wm-cat-dot'
      dot.setAttribute('aria-hidden', 'true')
      dot.style.setProperty('--dot-col', cat.dotColor ?? cat.color)
      const ico = document.createElement('span')
      ico.className = 'wm-cat-ico'
      ico.innerHTML = iconSvg(cat.icon, 14)
      const lbl = document.createElement('span')
      lbl.textContent = cat.pillLabel ?? cat.label
      btn.append(dot, ico, lbl)
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (searchCommitted && searchCategoryId === cat.id) {
          closeSearch(true)
          return
        }
        runSearch(cat.label, { categoryId: cat.id, useMapCenter: false, frame: true })
      })
      wmCatStrip.append(btn)
    }
    // Dynamic DoorSmash filter chip: prepended ONLY while an active DoorSmash delivery shift is running (#1340).
    if (onShift && !entrySession) {
      const dsCat = getCategory('doorsmash')
      if (dsCat) appendPill(dsCat, 'wm-cat-doorsmash')
    }
    for (const cat of SEARCH_CATEGORIES) {
      if (!cat.pill) continue
      const count = idx.countForCategory(cat.id)
      // Once places are loaded (or on non-SF towns), hide empty categories so every pill always delivers real hits!
      if (map && count === 0) continue
      appendPill(cat)
    }
    syncCategoryPillStates()
  }

  const syncCategoryPillStates = () => {
    for (const b of wmCatStrip.querySelectorAll<HTMLButtonElement>('.wm-cat-pill')) {
      const on = searchCommitted && b.dataset.cat === searchCategoryId
      b.classList.toggle('on', on)
      b.setAttribute('aria-pressed', String(on))
    }
  }

  const makeListRow = (optsRow: {
    icon: Parameters<typeof iconSvg>[0]
    color: string
    name: string
    sub: string
    addr?: string
    dist?: string
    selected?: boolean
    highlighted?: boolean
    poiId?: string
    onClick: () => void
    onHover?: (on: boolean) => void
  }) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'wm-row'
    if (optsRow.selected) btn.classList.add('sel')
    if (optsRow.highlighted) btn.classList.add('hi')
    if (optsRow.poiId) btn.dataset.poiId = optsRow.poiId
    btn.setAttribute('role', 'option')
    btn.setAttribute('aria-selected', String(Boolean(optsRow.selected)))

    const ico = document.createElement('span')
    ico.className = 'wm-row-ico'
    ico.innerHTML = iconSvg(optsRow.icon, 14)

    const info = document.createElement('span')
    info.className = 'wm-row-info'
    const nm = document.createElement('span')
    nm.className = 'wm-row-name'
    nm.textContent = optsRow.name
    const sub = document.createElement('span')
    sub.className = 'wm-row-sub'
    sub.textContent = optsRow.sub
    info.append(nm, sub)
    if (optsRow.addr) {
      const ad = document.createElement('span')
      ad.className = 'wm-row-addr'
      ad.textContent = optsRow.addr
      info.append(ad)
    }
    btn.append(ico, info)
    if (optsRow.dist) {
      const ds = document.createElement('span')
      ds.className = 'wm-row-dist'
      ds.textContent = optsRow.dist
      btn.append(ds)
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      optsRow.onClick()
    })
    if (optsRow.onHover) {
      btn.addEventListener('pointerenter', () => optsRow.onHover!(true))
      btn.addEventListener('pointerleave', () => optsRow.onHover!(false))
    }
    return btn
  }

  const renderSearchList = () => {
    wmSearchScroll.replaceChildren()
    if (!searchOpen && !searchCommitted) return

    const anchor = searchAnchor ?? getSearchAnchor(false)

    // 1. Committed results view (e.g. "Barbershops" or submitted "hi way burger")
    if (searchCommitted) {
      wmFilterBar.hidden = false
      wmFilterNear.classList.toggle('on', !searchInViewOnly)
      wmFilterView.classList.toggle('on', searchInViewOnly)
      wmFilterNear.setAttribute('aria-pressed', String(!searchInViewOnly))
      wmFilterView.setAttribute('aria-pressed', String(searchInViewOnly))
      wmFilterCount.textContent = searchTotal === 1 ? '1 place' : `${searchTotal} places`

      if (searchResults.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        const msg = document.createElement('div')
        msg.textContent = searchInViewOnly ? 'No matching places in this map view.' : `No places found for “${searchQuery}”.`
        empty.append(msg)
        if (searchInViewOnly) {
          const resetBtn = document.createElement('button')
          resetBtn.type = 'button'
          resetBtn.className = 'wm-empty-btn'
          resetBtn.textContent = 'Search all of San Francisco'
          resetBtn.addEventListener('click', (e) => {
            e.stopPropagation()
            searchInViewOnly = false
            runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: true })
          })
          empty.append(resetBtn)
        }
        wmSearchScroll.append(empty)
        return
      }

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      const shown = searchResults.slice(0, 60)
      for (let i = 0; i < shown.length; i++) {
        const item = shown[i]
        const p = item.poi
        const subParts = [p.categoryLabel]
        if (p.neighborhood) subParts.push(p.neighborhood)
        const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
        grp.append(
          makeListRow({
            icon: p.icon,
            color: p.color,
            name: p.name,
            sub: subParts.join(' · '),
            addr: cleanAddr,
            dist: formatDistance(item.distM),
            selected: selectedSearchPoiId === p.id,
            highlighted: activeRowIndex === i || hoveredSearchPoiId === p.id,
            poiId: p.id,
            onClick: () => selectSearchPoi(p, true),
            onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
          }),
        )
      }
      wmSearchScroll.append(grp)
      return
    }

    // 2. Live autocomplete while typing
    wmFilterBar.hidden = true
    const q = searchQuery.trim()
    if (q.length > 0) {
      searchSuggestions = getSearchIndex().suggest(q, anchor.x, anchor.z, 9)
      if (searchSuggestions.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        empty.textContent = `No matches for “${q}”. Try a category like Barbershop, Coffee, or Park.`
        wmSearchScroll.append(empty)
        return
      }
      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (let i = 0; i < searchSuggestions.length; i++) {
        const sug = searchSuggestions[i]
        if (sug.kind === 'category' && sug.category) {
          const cat = sug.category
          grp.append(
            makeListRow({
              icon: cat.icon,
              color: cat.color,
              name: cat.label,
              sub: `Search Nearby · ${sug.categoryCount ?? 0} places`,
              highlighted: activeRowIndex === i,
              onClick: () => runSearch(cat.label, { categoryId: cat.id, useMapCenter: false, frame: true }),
            }),
          )
        } else if (sug.kind === 'poi' && sug.poi) {
          const p = sug.poi
          const subParts = [p.categoryLabel]
          if (p.neighborhood) subParts.push(p.neighborhood)
          const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
          grp.append(
            makeListRow({
              icon: p.icon,
              color: p.color,
              name: p.name,
              sub: subParts.join(' · '),
              addr: cleanAddr,
              dist: sug.distM !== undefined ? formatDistance(sug.distM) : undefined,
              highlighted: activeRowIndex === i || hoveredSearchPoiId === p.id,
              poiId: p.id,
              onClick: () => selectSearchPoi(p, true),
              onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
            }),
          )
        }
      }
      wmSearchScroll.append(grp)
      return
    }

    // 3. Empty focused sheet: Recents + Suggested Places nearby (Apple Maps IMG_6798 & IMG_6799)
    searchSuggestions = []
    if (recents.length > 0) {
      const head = document.createElement('div')
      head.className = 'wm-sec-head'
      const title = document.createElement('span')
      title.className = 'wm-sec-title'
      title.textContent = 'Recents'
      const clr = document.createElement('button')
      clr.type = 'button'
      clr.className = 'wm-sec-action'
      clr.textContent = 'Clear'
      clr.addEventListener('click', (e) => {
        e.stopPropagation()
        clearRecents()
        recents = []
        renderSearchList()
      })
      head.append(title, clr)
      wmSearchScroll.append(head)

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (const rec of recents) {
        grp.append(
          makeListRow({
            icon: rec.icon,
            color: rec.color,
            name: rec.label,
            sub: rec.subtitle,
            onClick: () => {
              if (rec.kind === 'category' && rec.categoryId) {
                runSearch(rec.label, { categoryId: rec.categoryId, useMapCenter: false, frame: true })
              } else if (rec.kind === 'poi' && typeof rec.x === 'number' && typeof rec.z === 'number') {
                const match = getSearchIndex().pois.find((p) => p.name === rec.label && Math.hypot(p.x - rec.x!, p.z - rec.z!) < 15)
                if (match) {
                  selectSearchPoi(match, true)
                } else {
                  if (entrySession) selectEntrySpot({ x: rec.x, z: rec.z, name: rec.label, subtitle: rec.subtitle }, true)
                  else { setDestination(rec.x, rec.z, rec.label); frameRouteOrPoint(rec.x, rec.z) }
                  closeSearch(isMobileLayout())
                }
              } else {
                runSearch(rec.query, { useMapCenter: false, frame: true })
              }
            },
          }),
        )
      }
      wmSearchScroll.append(grp)
    }

    const nearby = getSearchIndex().suggestedNearby(anchor.x, anchor.z, 6)
    if (nearby.length > 0) {
      const head = document.createElement('div')
      head.className = 'wm-sec-head'
      const title = document.createElement('span')
      title.className = 'wm-sec-title'
      title.textContent = 'Suggested Places'
      head.append(title)
      wmSearchScroll.append(head)

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (const item of nearby) {
        const p = item.poi
        const subParts = [p.categoryLabel]
        if (p.neighborhood) subParts.push(p.neighborhood)
        const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
        grp.append(
          makeListRow({
            icon: p.icon,
            color: p.color,
            name: p.name,
            sub: subParts.join(' · '),
            addr: cleanAddr,
            dist: formatDistance(item.distM),
            poiId: p.id,
            onClick: () => selectSearchPoi(p, true),
            onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
          }),
        )
      }
      wmSearchScroll.append(grp)
    }
  }

  const syncSearchUi = () => {
    const active = searchOpen || searchCommitted
    const hasText = wmSearchInput.value.length > 0
    wmRoot.classList.toggle('search-open', active)
    wmRoot.classList.toggle('search-results', searchCommitted)
    wmSearchCard.classList.toggle('open', active)
    wmSearchCard.classList.toggle('has-text', hasText)
    wmSearchClear.hidden = !active && !hasText
    wmSearchClear.setAttribute('aria-label', hasText ? 'Clear search' : 'Close search')
    wmSearchBody.hidden = !active
    // Show category pills when idle or typing/empty; tuck them while browsing committed results (like Apple Maps IMG_6797)
    wmCatStrip.hidden = searchCommitted
    if (active) wmHoverPill.hidden = true
    syncCategoryPillStates()
    updateSearchHereVisibility()
    syncSheetVisibility()
    syncVirtualKeyboard()
    if (active) renderSearchList()
  }

  const runSearch = (
    query: string,
    options: { categoryId?: string | null; useMapCenter?: boolean; frame?: boolean } = {},
  ) => {
    const q = query.trim()
    const anchor = getSearchAnchor(Boolean(options.useMapCenter))
    searchAnchor = anchor
    const bounds = searchInViewOnly ? getViewportWorldBounds() : null
    const res = getSearchIndex().search({
      query: q,
      categoryId: options.categoryId ?? null,
      anchorX: anchor.x,
      anchorZ: anchor.z,
      bounds,
      limit: 220,
    })
    let items = res.items
    let total = res.total
    const resolvedId = options.categoryId ?? res.resolvedCategory?.id ?? null
    if (resolvedId === 'doorsmash' && waypoints.length > 0) {
      // Prepend active DoorSmash pickup & drop-off stops ahead of general SF pickup surge hotspots.
      const stopItems: SearchResultItem[] = waypoints.map((st, idx) => ({
        poi: {
          id: `ds:stop:${st.id || idx}`,
          name: st.name,
          x: st.x,
          z: st.z,
          categoryId: 'doorsmash',
          categoryLabel: st.kind === 'dropoff' ? 'Drop-off Zone' : st.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          rawCategory: st.kind ?? 'pickup',
          address: st.subtitle ?? '',
          neighborhood: getSearchIndex().nearestNeighborhood(st.x, st.z),
          tagline: 'ACTIVE DOORSMASH SHIFT',
          source: 'shop',
          color: st.kind === 'dropoff' ? BAYOS_MAP_TOKENS.green : BAYOS_MAP_TOKENS.accent,
          icon: 'bag',
          priority: 30,
          nameNorm: st.name.toLowerCase(),
          hayNorm: st.name.toLowerCase(),
        },
        distM: Math.hypot(st.x - anchor.x, st.z - anchor.z),
        score: 2000 - idx,
      }))
      items = [...stopItems, ...items]
      total += stopItems.length
    }
    searchQuery = q || res.resolvedCategory?.label || ''
    wmSearchInput.value = searchQuery
    searchCategoryId = resolvedId
    searchResults = items
    searchTotal = total
    searchCommitted = true
    searchOpen = true
    activeRowIndex = -1
    wmRoot.classList.remove('search-tall')

    // Save to recents
    if (searchCategoryId) {
      const cat = getCategory(searchCategoryId)
      if (cat) {
        recents = saveRecent({
          kind: 'category',
          label: cat.label,
          subtitle: map?.title || 'San Francisco',
          query: cat.label,
          categoryId: cat.id,
          icon: cat.icon,
          color: cat.color,
        })
      }
    } else if (searchQuery.length >= 2) {
      recents = saveRecent({
        kind: 'query',
        label: searchQuery,
        subtitle: `${searchTotal} place${searchTotal === 1 ? '' : 's'} · ${map?.title || 'San Francisco'}`,
        query: searchQuery,
        icon: 'pin',
        color: '#202833',
      })
    }

    if (options.frame && items.length > 0) {
      frameSearchResults(items, anchor)
      searchCamAnchor = { x: wmCam.tCx, z: wmCam.tCz }
    } else {
      searchCamAnchor = { x: wmCam.cx, z: wmCam.cz }
    }
    wmSearchInput.blur()
    syncSearchUi()
  }

  const closeSearch = (clearResults = true, fromSearchUi = false) => {
    const restorePlayFocus = isOpen && entrySession && (fromSearchUi || wmSearchCard.contains(document.activeElement))
    searchOpen = false
    wmRoot.classList.remove('search-tall')
    wmSearchInput.blur()
    if (clearResults) {
      searchCommitted = false
      searchQuery = ''
      wmSearchInput.value = ''
      searchCategoryId = null
      searchInViewOnly = false
      searchResults = []
      searchTotal = 0
      searchSuggestions = []
      searchAnchor = null
      searchCamAnchor = null
      selectedSearchPoiId = null
      hoveredSearchPoiId = null
      renderedClusters = []
      hoveredCluster = null
      activeRowIndex = -1
    }
    syncSearchUi()
    if (restorePlayFocus) wmVisitBtn.focus({ preventScroll: true })
  }

  const focusSearch = () => {
    searchOpen = true
    if (!searchCommitted) {
      searchAnchor = getSearchAnchor(false)
    }
    syncSearchUi()
    wmSearchInput.focus()
    wmSearchInput.select()
  }

  // Stop map pan/zoom events from leaking through the floating map UI chrome
  for (const ev of ['pointerdown', 'pointermove', 'wheel'] as const) {
    wmSearchCard.addEventListener(ev, (e) => e.stopPropagation())
    wmRouteCard.addEventListener(ev, (e) => e.stopPropagation())
    wmSearchHereBtn.addEventListener(ev, (e) => e.stopPropagation())
    wmQjPill.addEventListener(ev, (e) => e.stopPropagation())
  }
  wmSearchInput.addEventListener('focus', () => {
    if (!searchOpen) {
      searchOpen = true
      if (!searchCommitted) searchAnchor = getSearchAnchor(false)
      syncSearchUi()
    } else {
      syncVirtualKeyboard()
    }
  })
  wmSearchInput.addEventListener('blur', () => {
    syncVirtualKeyboard()
  })
  wmSearchInput.addEventListener('input', () => {
    searchQuery = wmSearchInput.value
    searchCommitted = false
    searchCategoryId = null
    searchResults = []
    searchTotal = 0
    renderedClusters = []
    searchOpen = true
    activeRowIndex = -1
    searchAnchor = getSearchAnchor(false)
    syncSearchUi()
  })
  wmSearchInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.code === 'Escape') {
      e.preventDefault()
      closeSearch(true)
      return
    }
    if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const count = searchCommitted ? Math.min(60, searchResults.length) : searchSuggestions.length
      if (count > 0) {
        e.preventDefault()
        const delta = e.code === 'ArrowDown' ? 1 : -1
        activeRowIndex = activeRowIndex < 0 ? (delta > 0 ? 0 : count - 1) : (activeRowIndex + delta + count) % count
        renderSearchList()
        const rows = wmSearchScroll.querySelectorAll<HTMLElement>('.wm-row')
        rows[activeRowIndex]?.scrollIntoView({ block: 'nearest' })
      }
      return
    }
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault()
      if (!searchCommitted && activeRowIndex >= 0 && activeRowIndex < searchSuggestions.length) {
        const sug = searchSuggestions[activeRowIndex]
        if (sug.kind === 'category' && sug.category) {
          runSearch(sug.category.label, { categoryId: sug.category.id, useMapCenter: false, frame: true })
        } else if (sug.kind === 'poi' && sug.poi) {
          selectSearchPoi(sug.poi, true)
        }
        return
      }
      if (searchCommitted && activeRowIndex >= 0 && activeRowIndex < searchResults.length) {
        selectSearchPoi(searchResults[activeRowIndex].poi, true)
        return
      }
      const q = wmSearchInput.value.trim()
      if (q) runSearch(q, { useMapCenter: false, frame: true })
    }
  })
  wmSearchClear.addEventListener('click', (e) => {
    e.stopPropagation()
    closeSearch(true, true)
  })
  wmFilterNear.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!searchInViewOnly) return
    searchInViewOnly = false
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: false })
  })
  wmFilterView.addEventListener('click', (e) => {
    e.stopPropagation()
    if (searchInViewOnly) return
    searchInViewOnly = true
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: true, frame: false })
  })
  wmSearchHereBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: true, frame: false })
  })
  rebuildCategoryPills()

  // ── Fullscreen Interactive Pan / Zoom / Tilt / Pinch / Click-to-Navigate ──
  const buildWmCamera = (): MapCamera => {
    const p = opts.player()
    const pin = entrySession ? entryTarget : destination
    return {
      cx: wmCam.cx,
      cz: wmCam.cz,
      yaw: wmCam.yaw,
      tilt: wmCam.tilt,
      span: wmCam.span,
      style: 1,
      extrude: wmCam.extrude,
      targetOffsetY: 0,
      playerX: p.x,
      playerZ: p.z,
      // On the BayOS fullscreen map, draw the glowing Golden Gate Vermilion GPS route & chevrons on the crisp 2D overlay
      // canvas (`drawFullscreenOverlay`), suppressing the GPU shader's legacy neon-pink ribbon and beacon cleanly.
      routeAlong: 1e9,
      routeFadeLen: 0,
      time,
      destActive: false,
      destX: pin?.x ?? 0,
      destZ: pin?.z ?? 0,
      night: clamp(1 - opts.day(), 0, 1),
    }
  }

  const activePointers = new Map<number, { x: number; y: number }>()
  let drag: {
    id: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    lastT: number
    moved: boolean
    orbit: boolean
  } | null = null
  let pinch: { dist: number; cx: number; cy: number; span0: number } | null = null

  const handleMapClick = (clientX: number, clientY: number) => {
    if (!map) return
    const r = wmStage.getBoundingClientRect()
    const px = clientX - r.left, py = clientY - r.top
    // Click on rotated compass rose snaps North-up cleanly!
    if (northBtnPos && Math.hypot(px - northBtnPos.x, py - northBtnPos.y) <= northBtnPos.r + 6) {
      wmCam.tYaw = 0
      return
    }
    // If search panel is open without committed results (just browsing recents/suggested), tapping map stage collapses it cleanly.
    if (searchOpen && !searchCommitted && wmSearchInput.value.trim() === '') {
      closeSearch(false)
    }
    // Check if user clicked an active search result pin or cluster badge first!
    if (renderedClusters.length > 0) {
      let bestCl: PinClusterItem | null = null, bestD = 24
      for (const cl of renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestD) { bestD = d; bestCl = cl }
      }
      if (bestCl) {
        if (bestCl.kind === 'cluster') {
          wmCam.tCx = bestCl.cx
          wmCam.tCz = bestCl.cz
          wmCam.tSpan = clamp(wmCam.span * 0.42, 130, 850)
          wmCam.vx = 0; wmCam.vz = 0
          clampTargetToMap()
        } else {
          selectSearchPoi(bestCl.lead.poi, false)
        }
        return
      }
    }
    // Check if user clicked near a rendered Garage / Store marker pin (24 px hit radius) for instant auto-routing!
    if (!entrySession && projectedMarkers.length > 0) {
      let pickedMarker: MapMarker | null = null, bestMd = 24
      for (const pm of projectedMarkers) {
        const d = Math.hypot(pm.x - px, pm.y - py)
        if (d < bestMd) { bestMd = d; pickedMarker = pm.marker }
      }
      if (pickedMarker) {
        const idx = getSearchIndex()
        const matched = idx.pois.find((poi) => poi.name === pickedMarker!.name && Math.hypot(poi.x - pickedMarker!.x, poi.z - pickedMarker!.z) < 40)
        const store = pickedMarker.kind === 'store'
        setDestination(pickedMarker.x, pickedMarker.z, pickedMarker.name, {
          categoryId: store ? matched?.categoryId : 'garages',
          categoryLabel: store ? 'Auto Store' : 'Body Shop & Respray',
          address: matched?.address ?? '',
          neighborhood: matched?.neighborhood ?? idx.nearestNeighborhood(pickedMarker.x, pickedMarker.z),
          isGarage: !store,
        })
        return
      }
    }
    // Check if user clicked near a rendered landmark pin (24 px hit radius) for crisp landmark snapping!
    let pickedPlace: MapPlace | null = null, bestD = 24
    for (const pp of projectedPlaces) {
      const d = Math.hypot(pp.x - px, pp.y - py)
      if (d < bestD) { bestD = d; pickedPlace = pp.place }
    }
    if (pickedPlace) {
      if (entrySession) {
        selectEntrySpot({ x: pickedPlace.x, z: pickedPlace.z, name: pickedPlace.name })
      } else {
        setDestination(pickedPlace.x, pickedPlace.z, pickedPlace.name, {
          kind: pickedPlace.kind,
          categoryId: pickedPlace.kind === 'park' ? 'parks' : pickedPlace.kind === 'hospital' ? 'hospitals' : 'landmarks',
          neighborhood: nearestHood(pickedPlace.x, pickedPlace.z) ?? 'San Francisco',
        })
      }
      return
    }
    // If clicking right on the active destination pin (within 18 px), toggle-clear it cleanly (in-game GPS only).
    if (!entrySession && destination && lastWmVP) {
      const dp = projectMapPoint(lastWmVP, destination.x, 1, destination.z, r.width, r.height)
      if (dp && Math.hypot(dp[0] - px, dp[1] - py) < 18) {
        clearDestination()
        return
      }
    }
    const ground = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
    if (!ground) return
    const [wx, wz] = ground
    // Clamp clicks inside the map area + slight shore margin.
    const cx = clamp(wx, map.x0, map.x0 + map.spanX)
    const cz = clamp(wz, map.z0, map.z0 + map.spanZ)
    if (entrySession) {
      const snap = snapToRoad(map, cx, cz, 120)
      const label = snap?.street || describeSpot(map, cx, cz)
      const sub = snap?.street ? describeSpot(map, cx, cz) : 'Custom starting spot'
      selectEntrySpot({ x: cx, z: cz, name: label, subtitle: sub !== label ? sub : 'Custom starting spot' })
    } else {
      setDestination(cx, cz)
    }
  }

  wmStage.addEventListener('contextmenu', (e) => e.preventDefault())

  wmStage.addEventListener('pointerdown', (e) => {
    e.stopPropagation()
    wmStage.setPointerCapture(e.pointerId)
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      pinch = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, cx: (a.x + b.x) * 0.5, cy: (a.y + b.y) * 0.5, span0: wmCam.tSpan }
      drag = null
      wmCam.vx = 0; wmCam.vz = 0
      return
    }
    if (activePointers.size === 1) {
      const orbit = e.button === 2 || e.shiftKey
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), moved: false, orbit }
      wmCam.vx = 0; wmCam.vz = 0
    }
  })

  wmStage.addEventListener('pointermove', (e) => {
    e.stopPropagation()
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

    // Two-finger pinch zoom & pan on touchscreens.
    if (pinch && activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1
      const cx = (a.x + b.x) * 0.5, cy = (a.y + b.y) * 0.5
      const r = wmStage.getBoundingClientRect()
      const ratio = pinch.dist / dist
      wmCam.tSpan = pinch.span0 * ratio
      const mPerPx = (wmCam.tSpan * 2) / Math.max(1, r.height)
      const dx = cx - pinch.cx, dy = cy - pinch.cy
      const cosY = Math.cos(wmCam.yaw), sinY = Math.sin(wmCam.yaw)
      wmCam.tCx -= (dx * cosY - dy * sinY) * mPerPx
      wmCam.tCz -= (dx * sinY + dy * cosY) * mPerPx
      pinch.cx = cx; pinch.cy = cy
      clampTargetToMap()
      return
    }

    if (drag && drag.id === e.pointerId) {
      const dx = e.clientX - drag.lastX, dy = e.clientY - drag.lastY
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 6) {
        drag.moved = true
        wmStage.classList.add('dragging')
      }
      if (drag.moved) {
        if (drag.orbit) {
          wmCam.tYaw = wrapAngle(wmCam.tYaw + dx * 0.006)
          wmCam.tTilt = clamp(wmCam.tTilt - dy * 0.005, 0.002, 1.02)
          wmCam.tExtrude = wmCam.tTilt > 0.14 ? clamp((wmCam.tTilt - 0.1) / 0.55, 0.08, 1.0) : 0.07
          const is3d = wmCam.tTilt > 0.25
          if ((is3d ? '3d' : '2d') !== viewMode) {
            viewMode = is3d ? '3d' : '2d'
            wmBtn2d.classList.toggle('on', !is3d); wmBtn3d.classList.toggle('on', is3d)
          }
        } else {
          const r = wmStage.getBoundingClientRect()
          // Exact ground-plane drag: project previous & current cursor positions onto y=0 for 1:1 grab even in 3D!
          const camNow = buildWmCamera()
          const g0 = unprojectToGround(camNow, drag.lastX - r.left, drag.lastY - r.top, r.width, r.height)
          const g1 = unprojectToGround(camNow, e.clientX - r.left, e.clientY - r.top, r.width, r.height)
          const now = performance.now()
          const dtDrag = Math.max(0.008, (now - drag.lastT) / 1000)
          if (g0 && g1) {
            const moveX = clamp(g0[0] - g1[0], -wmCam.span * 1.2, wmCam.span * 1.2)
            const moveZ = clamp(g0[1] - g1[1], -wmCam.span * 1.2, wmCam.span * 1.2)
            wmCam.tCx += moveX; wmCam.tCz += moveZ
            wmCam.cx += moveX; wmCam.cz += moveZ
            wmCam.vx = wmCam.vx * 0.55 + (moveX / dtDrag) * 0.45
            wmCam.vz = wmCam.vz * 0.55 + (moveZ / dtDrag) * 0.45
          }
          drag.lastT = now
          clampTargetToMap()
        }
      }
      drag.lastX = e.clientX; drag.lastY = e.clientY
      return
    }

    // Hover feedback (throttled to ~20 Hz): highlight search pins/clusters or landmarks and show subtle hover pill.
    if (e.pointerType === 'mouse' && map && performance.now() - lastHoverAt > 45) {
      lastHoverAt = performance.now()
      const r = wmStage.getBoundingClientRect()
      const px = e.clientX - r.left, py = e.clientY - r.top
      let hitCl: PinClusterItem | null = null, bestCl = 22
      for (const cl of renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestCl) { bestCl = d; hitCl = cl }
      }
      hoveredCluster = hitCl
      if (hitCl) {
        hoveredPlace = null
        hoveredSearchPoiId = hitCl.kind === 'single' ? hitCl.lead.poi.id : null
        wmStage.style.cursor = 'pointer'
        hoveredText = hitCl.kind === 'cluster'
          ? `${hitCl.lead.poi.name} +${hitCl.count - 1} more · Click to zoom in`
          : `${hitCl.lead.poi.name} · ${hitCl.lead.poi.categoryLabel}`
      } else {
        hoveredSearchPoiId = null
        let hit: MapPlace | null = null, best = 24
        for (const pp of projectedPlaces) {
          const d = Math.hypot(pp.x - px, pp.y - py)
          if (d < best) { best = d; hit = pp.place }
        }
        hoveredPlace = hit
        if (hit) {
          wmStage.style.cursor = 'pointer'
          hoveredText = entrySession ? hit.name : `${hit.name} · Click to route`
        } else {
          const g = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
          if (g && g[0] >= map.x0 && g[0] <= map.x0 + map.spanX && g[1] >= map.z0 && g[1] <= map.z0 + map.spanZ) {
            const snap = entrySession
              ? snapToRoad(map, g[0], g[1], 90)
              : (() => { const p = opts.player(); return snapTargetRoad(map, p.x, p.z, g[0], g[1], 90) })()
            wmStage.style.cursor = snap || !entrySession ? 'pointer' : ''
            hoveredText = snap?.street
              ? (entrySession ? snap.street : `${snap.street} · Click to set waypoint`)
              : (entrySession ? '' : describeSpot(map, g[0], g[1]))
          } else {
            wmStage.style.cursor = ''
            hoveredText = ''
          }
        }
      }
      if (hoveredText && !searchOpen && !searchCommitted) {
        wmHoverPill.textContent = hoveredText
        wmHoverPill.hidden = false
      } else {
        wmHoverPill.hidden = true
      }
    }
  })

  const endPointer = (e: PointerEvent) => {
    activePointers.delete(e.pointerId)
    if (activePointers.size < 2) pinch = null
    if (drag && drag.id === e.pointerId) {
      const wasMoved = drag.moved, wasOrbit = drag.orbit
      drag = null
      wmStage.classList.remove('dragging')
      if (!wasMoved && !wasOrbit && e.button === 0) handleMapClick(e.clientX, e.clientY)
      else if (!wasMoved && e.button === 2 && destination) clearDestination()
    }
  }
  wmStage.addEventListener('pointerup', endPointer)
  wmStage.addEventListener('pointercancel', endPointer)

  wmStage.addEventListener('wheel', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const r = wmStage.getBoundingClientRect()
    const px = e.clientX - r.left, py = e.clientY - r.top
    const camBefore = buildWmCamera()
    const before = unprojectToGround(camBefore, px, py, r.width, r.height)
    const factor = Math.pow(1.0018, clamp(e.deltaY, -240, 240))
    const nextSpan = clamp(wmCam.tSpan * factor, 110, Math.max(1800, map ? Math.max(map.spanX, map.spanZ) * 0.65 : 4000))
    wmCam.tSpan = nextSpan
    if (before) {
      const camAfter: MapCamera = { ...camBefore, span: nextSpan }
      const after = unprojectToGround(camAfter, px, py, r.width, r.height)
      if (after) {
        wmCam.tCx += before[0] - after[0]
        wmCam.tCz += before[1] - after[1]
      }
    }
    clampTargetToMap()
  }, { passive: false })

  // ── 2D Overlay Drawing: GTA VI Minimap ──
  let carPlayDocked = false
  const setCarPlayDocked = (docked: boolean) => {
    const next = !!docked
    if (carPlayDocked === next) return
    carPlayDocked = next
    mmRoot.classList.toggle('carplay-docked', next)
    html.classList.toggle('carplay-docked', next)
  }
  const glyphs = glyphSprites()
  const drawMinimapOverlay = (vp: Float32Array, cam: MapCamera, playerYaw: number, speedGlow: number, driftGlow: number, cssWArg?: number, cssHArg?: number) => {
    const cssW = cssWArg ?? (mmClip.clientWidth || (carPlayDocked ? 244 : 0))
    const cssH = cssHArg ?? (mmClip.clientHeight || (carPlayDocked ? 150 : 0))
    if (cssW < 10 || cssH < 10) return
    const pad = cssW < 130 ? 5 : 6
    const ovW = cssW + pad * 2, ovH = cssH + pad * 2
    // Backing pixels follow the HUD zoom too (#1184): clientWidth is in the minimap's own unzoomed px.
    const dpr = Math.min(2.5, (devicePixelRatio || 1) * hudZoom(mmRoot))
    const pw = Math.round(ovW * dpr), ph = Math.round(ovH * dpr)
    if (mmOv.width !== pw || mmOv.height !== ph) { mmOv.width = pw; mmOv.height = ph }

    const ctx = mmCtx
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, mmOv.width, mmOv.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const radius = cssW < 130 ? 6 : 7
    const [nx0, ny0] = rayOnRoundedRect(cssW * 0.5, cssH * 0.5, -Math.sin(cam.yaw), -Math.cos(cam.yaw), cssW, cssH, radius)
    const nr = cssW < 130 ? 5.8 : 6.8
    const inset = nr + 1.5
    const nx = clamp(nx0, inset, cssW - inset), ny = clamp(ny0, inset, cssH - inset)
    if (opts.layer) {
      const a = projectMapPoint(vp, cam.playerX, 0, cam.playerZ, cssW, cssH), b = projectMapPoint(vp, cam.playerX + 10, 0, cam.playerZ, cssW, cssH)
      const pxPerMetre = a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) / 10 : 1
      const clipR = cssW < 130 ? 3.5 : 4
      ctx.save()
      ctx.translate(pad, pad)
      ctx.beginPath()
      ctx.roundRect(0, 0, cssW, cssH, clipR)
      ctx.clip()
      try {
        opts.layer(ctx, {
          project: (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), pxPerMetre, bounds: null,
          width: cssW, height: cssH, yaw: cam.yaw,
          northX: nx, northY: ny,
          label(text, x, y) {
            const font = 'bold 10px system-ui, sans-serif'
            if (!glyphs.draw(ctx, text, font, '#f4f1ea', x + pad, y + pad, dpr)) {
              ctx.font = font
              ctx.fillStyle = '#f4f1ea'
              ctx.textAlign = 'center'
              ctx.textBaseline = 'middle'
              ctx.fillText(text, x, y)
            }
          },
        })
      } catch (e) { console.warn('minimap layer failed', e) }
      ctx.restore()
    }
    const marked = opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), cssW, cssH, cssW < 130 ? 7 : 8.5, true, false)
    const pProj = projectMapPoint(vp, cam.playerX, 0.8, cam.playerZ, cssW, cssH)
    const px = pProj ? clamp(pProj[0], 14, cssW - 14) : cssW * 0.5
    const py = pProj ? clamp(pProj[1], 14, cssH - 14) : cssH * 0.68

    const navPill = !carPlayDocked && destination && route ? (() => {
      const rem = progress ? progress.remainingM : route.totalM
      const distStr = formatDistance(rem)
      const sub = cssW >= 156 ? (destination.name.length > 16 ? `${destination.name.slice(0, 15)}…` : destination.name) : ''
      const mainFont = `700 ${cssW < 130 ? 10 : 11.5}px ui-monospace, SFMono-Regular, Menlo, monospace`
      const subFont = '500 9.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
      ctx.font = mainFont
      const mainW = ctx.measureText(distStr).width
      let subW = 0
      if (sub) {
        ctx.font = subFont
        subW = ctx.measureText(sub).width
      }
      const x = 5, y = 5
      const w = Math.min(cssW - 10, Math.max(mainW, subW) + 12)
      const h = sub ? 31 : 19
      return { distStr, sub, mainFont, subFont, x, y, w, h }
    })() : null

    // 1. Active destination: in-frame pin OR terracotta border pip gliding smoothly around the bezel rim.
    if (destination) {
      const dProj = projectMapPoint(vp, destination.x, 1.0, destination.z, cssW, cssH)
      const inFrame = dProj && dProj[0] > 8 && dProj[0] < cssW - 8 && dProj[1] > 8 && dProj[1] < cssH - 8
      if (inFrame && dProj) {
        const dx = dProj[0] + pad, dy = dProj[1] + pad
        const pulse = (time * 1.1) % 1
        ctx.save()
        if (!reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          ctx.beginPath()
          ctx.arc(dx, dy, 5 + pulse * 9, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(212, 114, 69, ${(1 - pulse) * 0.85})`
          ctx.lineWidth = 1.8
          ctx.stroke()
        }
        ctx.shadowColor = 'rgba(212, 114, 69, 0.72)'
        ctx.shadowBlur = 8
        ctx.beginPath()
        ctx.arc(dx, dy, 4.8, 0, Math.PI * 2)
        ctx.fillStyle = '#d47245'
        ctx.fill()
        ctx.lineWidth = 1.6
        ctx.strokeStyle = '#ede7dc'
        ctx.stroke()
        ctx.restore()
      } else {
        const bearing = Math.atan2(destination.x - cam.playerX, -(destination.z - cam.playerZ)) - cam.yaw
        const dirX = Math.sin(bearing), dirY = -Math.cos(bearing)
        let [bx, by] = rayOnRoundedRect(px, py, dirX, dirY, cssW, cssH, radius)
        if (navPill && bx < navPill.x + navPill.w + 8 && by < navPill.y + navPill.h + 8) {
          if (by <= radius) {
            bx = Math.min(cssW - radius, navPill.x + navPill.w + 9)
            by = 0
          } else {
            bx = 0
            by = Math.min(cssH - radius, navPill.y + navPill.h + 9)
          }
        }
        ctx.save()
        ctx.shadowColor = 'rgba(212, 114, 69, 0.8)'
        ctx.shadowBlur = 8
        ctx.beginPath()
        ctx.arc(bx + pad, by + pad, cssW < 130 ? 4.5 : 5.2, 0, Math.PI * 2)
        ctx.fillStyle = '#d47245'
        ctx.fill()
        ctx.lineWidth = 1.4
        ctx.strokeStyle = '#ede7dc'
        ctx.stroke()
        ctx.restore()
      }
    }

    // 1b. Secondary multi-stop numbered markers on the minimap overlay (stops #2, #3, ...)
    if (waypoints.length > 1) {
      for (let i = 1; i < waypoints.length; i++) {
        const st = waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.0, st.z, cssW, cssH)
        if (!sp || sp[0] < 6 || sp[0] > cssW - 6 || sp[1] < 6 || sp[1] > cssH - 6) continue
        ctx.save()
        ctx.beginPath()
        ctx.arc(sp[0] + pad, sp[1] + pad, 6, 0, Math.PI * 2)
        ctx.fillStyle = stopColor(st.kind, st.accent)
        ctx.fill()
        ctx.lineWidth = 1.4
        ctx.strokeStyle = '#12161d'
        ctx.stroke()
        ctx.fillStyle = '#12161d'
        ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(i + 1), sp[0] + pad, sp[1] + pad + 0.5)
        ctx.restore()
      }
    }

    // 2. Clean recessed 'N' North compass pip gliding along the slim machined bezel.
    {
      ctx.save()
      ctx.shadowColor = 'rgba(0, 0, 0, 0.72)'
      ctx.shadowBlur = 4
      ctx.beginPath()
      ctx.arc(nx + pad, ny + pad, nr, 0, Math.PI * 2)
      ctx.fillStyle = '#101519'
      ctx.fill()
      ctx.lineWidth = 1.2
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.72)'
      ctx.stroke()
      ctx.shadowBlur = 0
      const nFont = `700 ${cssW < 130 ? 7.5 : 8.5}px ui-monospace, SFMono-Regular, Menlo, monospace`
      // (From a sprite painted off the page, #974: a font set on this canvas, which is in the page, made the browser
      // bring every pending style change up to date first, 0.75 ms a repaint on a ROG Ally.)
      if (!glyphs.draw(ctx, 'N', nFont, '#ede7dc', nx + pad, ny + pad + 0.5, dpr)) {
        ctx.fillStyle = '#ede7dc'
        ctx.font = nFont
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText('N', nx + pad, ny + pad + 0.5)
      }
      ctx.restore()
    }

    // 3. Recessed dark-disc + warm-cream chevron player reticle with subtle mint-cyan speed / terracotta drift pulse.
    {
      const cx = px + pad, cy = py + pad
      const relYaw = wrapAngle(playerYaw - cam.yaw)
      const r = cssW < 130 ? 6.2 : 7.6
      const activeGlow = Math.max(speedGlow, driftGlow)
      ctx.save()
      ctx.translate(cx, cy)

      if (activeGlow > 0.02) {
        const dMix = clamp(driftGlow * 1.15, 0, 1)
        const gr = Math.round(94 + (212 - 94) * dMix)
        const gg = Math.round(234 + (114 - 234) * dMix)
        const gb = Math.round(212 + (69 - 212) * dMix)

        const auraR = r * (1.7 + activeGlow * 0.42)
        const aura = ctx.createRadialGradient(0, 0, r * 0.72, 0, 0, auraR)
        aura.addColorStop(0, `rgba(${gr}, ${gg}, ${gb}, ${(0.20 + activeGlow * 0.30).toFixed(3)})`)
        aura.addColorStop(1, `rgba(${gr}, ${gg}, ${gb}, 0)`)
        ctx.beginPath()
        ctx.arc(0, 0, auraR, 0, Math.PI * 2)
        ctx.fillStyle = aura
        ctx.fill()

        if (!reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          const pulseFreq = 1.15 + speedGlow * 0.75 + driftGlow * 0.55
          const pT = (time * pulseFreq) % 1
          const ringR = r + 1 + pT * (r * (0.9 + activeGlow * 0.4))
          const ringAlpha = (1 - pT) * (1 - pT) * (0.34 + activeGlow * 0.44)
          ctx.beginPath()
          ctx.arc(0, 0, ringR, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(${gr}, ${gg}, ${gb}, ${ringAlpha.toFixed(3)})`
          ctx.lineWidth = 1.4 + driftGlow * 0.4
          ctx.stroke()
        } else {
          ctx.beginPath()
          ctx.arc(0, 0, r + 2.2, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(${gr}, ${gg}, ${gb}, ${(0.28 + activeGlow * 0.30).toFixed(3)})`
          ctx.lineWidth = 1.3
          ctx.stroke()
        }
      }

      ctx.shadowColor = activeGlow > 0.05
        ? (driftGlow > 0.2 ? `rgba(212, 114, 69, ${(0.52 + driftGlow * 0.32).toFixed(2)})` : `rgba(94, 234, 212, ${(0.42 + speedGlow * 0.32).toFixed(2)})`)
        : 'rgba(0, 0, 0, 0.68)'
      ctx.shadowBlur = activeGlow > 0.05 ? 7 + activeGlow * 3 : 5
      ctx.beginPath()
      ctx.arc(0, 0, r, 0, Math.PI * 2)
      ctx.fillStyle = '#101519'
      ctx.fill()
      ctx.lineWidth = 1.6
      ctx.strokeStyle = driftGlow > 0.25 ? '#d47245' : '#5eead4'
      ctx.stroke()
      ctx.shadowBlur = 0
      ctx.rotate(relYaw)
      ctx.beginPath()
      ctx.moveTo(0, -r * 0.56)
      ctx.lineTo(r * 0.44, r * 0.42)
      ctx.lineTo(0, r * 0.16)
      ctx.lineTo(-r * 0.44, r * 0.42)
      ctx.closePath()
      ctx.fillStyle = '#ede7dc'
      ctx.fill()
      ctx.restore()
    }

    // 4. Compact dark-slate distance readout pill when navigating
    if (navPill) {
      const px0 = pad + navPill.x, py0 = pad + navPill.y
      ctx.save()
      ctx.beginPath()
      ctx.roundRect(px0, py0, navPill.w, navPill.h, 5)
      ctx.fillStyle = 'rgba(18, 22, 29, 0.86)'
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.16)'
      ctx.stroke()
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.font = navPill.mainFont
      ctx.fillStyle = '#ede7dc'
      ctx.fillText(navPill.distStr, px0 + 6, py0 + 3.5)
      if (navPill.sub) {
        ctx.font = navPill.subFont
        ctx.fillStyle = '#5eead4'
        ctx.fillText(navPill.sub, px0 + 6, py0 + 17.5)
      }
      ctx.restore()
    }
  }

  // ── 2D Overlay Drawing: Full-Screen Interactive Map ──
  const drawFullscreenOverlay = (vp: Float32Array, cam: MapCamera, playerYaw: number) => {
    const cssW = wmStage.clientWidth, cssH = wmStage.clientHeight
    if (cssW < 10 || cssH < 10 || !map) return
    const dpr = Math.min(2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (wmOv.width !== pw || wmOv.height !== ph) { wmOv.width = pw; wmOv.height = ph }

    const ctx = wmCtx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)

    // Simple screen-space bounding-box occupancy list to keep labels 100% crisp and collision-free.
    // Pre-seed with floating UI chrome cards AND the active destination/entry pin tag so labels never collide with them!
    const used: [number, number, number, number][] = []
    const stageR = wmStage.getBoundingClientRect()
    let leftChromeRight = 14
    for (const el of wmRoot.querySelectorAll<HTMLElement>('.wm-search, .wm-route-card, .wm-qj-pill, .wm-tools, .wm-close-wrap, .wm-dock, .wm-search-here')) {
      if (el.hidden || !el.offsetParent) continue
      const r = el.getBoundingClientRect()
      if (r.width > 2 && r.height > 2) {
        const x0 = r.left - stageR.left - 8, y0 = r.top - stageR.top - 8
        const x1 = r.right - stageR.left + 8, y1 = r.bottom - stageR.top + 8
        used.push([x0, y0, x1, y1])
        if (el.classList.contains('wm-search') && cssW > 680 && x1 < cssW * 0.55) {
          leftChromeRight = Math.max(leftChromeRight, x1 + 6)
        }
      }
    }
    const activePinForOcc = entrySession ? entryTarget : (destination && route ? destination : null)
    if (activePinForOcc) {
      const dp = projectMapPoint(vp, activePinForOcc.x, 1.5, activePinForOcc.z, cssW, cssH)
      if (dp) {
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
        const rem = !entrySession && route ? (progress ? progress.remainingM : route.totalM) : 0
        const tag = entrySession ? activePinForOcc.name : `${activePinForOcc.name} · ${formatDistance(rem)}`
        const tw = ctx.measureText(tag).width + 24
        used.push([dp[0] - tw * 0.5 - 6, dp[1] - 62, dp[0] + tw * 0.5 + 6, dp[1] + 10])
      }
    }
    const fits = (x0: number, y0: number, x1: number, y1: number) => {
      if (x0 < 12 || y0 < 16 || x1 > cssW - 12 || y1 > cssH - 16) return false
      for (const b of used) if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
      used.push([x0, y0, x1, y1])
      return true
    }

    const hasSearchPins = searchCommitted && searchResults.length > 0

    // Pre-compute search clusters & reserve their pin + label occupancy BEFORE street labels so search pins always stay readable!
    renderedClusters = []
    let searchDots: { x: number; y: number; color: string }[] = []
    const searchLabelPlacements: { cl: PinClusterItem; label: string; sub: string; lx: number; ly: number; show: boolean }[] = []
    if (hasSearchPins) {
      const visProj: { item: SearchResultItem; x: number; y: number }[] = []
      const elev = cam.extrude > 0.3 ? 12 : 2
      const bottomLimit = cssW <= 680 ? cssH * 0.57 : cssH - 42
      for (const item of searchResults) {
        const pr = projectMapPoint(vp, item.poi.x, elev, item.poi.z, cssW, cssH)
        if (!pr) continue
        if (pr[0] < Math.max(18, leftChromeRight) || pr[0] > cssW - 18 || pr[1] < 54 || pr[1] > bottomLimit) continue
        visProj.push({ item, x: pr[0], y: pr[1] })
      }
      const resCl = clusterSearchPins(visProj, 38, 52)
      renderedClusters = resCl.items
      searchDots = resCl.dots
      // Reserve pin circles first, then claim label boxes in priority order
      for (const cl of renderedClusters) {
        const r = cl.kind === 'cluster' ? 15 : 13
        used.push([cl.x - r, cl.y - r, cl.x + r, cl.y + r])
      }
      ctx.font = '700 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
      for (const cl of renderedClusters) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === selectedSearchPoiId || destination?.name === poi.name)
        const isHov = cl === hoveredCluster || (cl.kind === 'single' && poi.id === hoveredSearchPoiId)
        const r = cl.kind === 'cluster' ? (isHov ? 15.5 : 14) : (isHov || isSel ? 14.5 : 12)
        const label = poi.name.length > 22 ? `${poi.name.slice(0, 21)}…` : poi.name
        const sub = cl.kind === 'cluster' ? `+${cl.count - 1} more` : ''
        const tw = Math.max(ctx.measureText(label).width, sub ? ctx.measureText(sub).width : 0)
        const lx = cl.x + r + 6
        const ly = sub ? cl.y - 5.5 : cl.y
        const boxH = sub ? 26 : 16
        const show = isHov || isSel || fits(lx - 2, ly - 9, lx + tw + 4, ly - 9 + boxH)
        searchLabelPlacements.push({ cl, label, sub, lx, ly, show })
      }
    }

    // 0. Glowing animated Golden Gate Vermilion (#FF5533) GPS route line + travelling directional chevrons (#1340).
    if (!entrySession && route && route.points.length >= 4) {
      const pts = route.points
      const cum = route.cum
      const nv = pts.length >> 1
      const startAlong = progress ? Math.max(0, progress.alongM - 2) : 0
      const screenPts: [number, number][] = []
      for (let i = 0; i < nv; i++) {
        if (i + 1 < nv && cum[i + 1] < startAlong) continue
        let wx = pts[i * 2], wz = pts[i * 2 + 1]
        if (cum[i] < startAlong && i + 1 < nv && cum[i + 1] > cum[i]) {
          const t = (startAlong - cum[i]) / (cum[i + 1] - cum[i])
          wx += (pts[(i + 1) * 2] - wx) * t
          wz += (pts[(i + 1) * 2 + 1] - wz) * t
        }
        const pr = projectMapPoint(vp, wx, 1.2, wz, cssW, cssH)
        if (!pr) continue
        const prev = screenPts[screenPts.length - 1]
        if (!prev || Math.hypot(pr[0] - prev[0], pr[1] - prev[1]) >= 1.5) {
          screenPts.push([pr[0], pr[1]])
        }
      }
      if (screenPts.length >= 2) {
        const strokePoly = () => {
          ctx.beginPath()
          ctx.moveTo(screenPts[0][0], screenPts[0][1])
          for (let i = 1; i < screenPts.length; i++) ctx.lineTo(screenPts[i][0], screenPts[i][1])
          ctx.stroke()
        }
        ctx.save()
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        // Wide Vermilion bloom halo
        ctx.shadowColor = 'rgba(255, 85, 51, 0.62)'
        ctx.shadowBlur = 14
        ctx.lineWidth = 14
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.24)'
        strokePoly()
        // Subtle dark obsidian casing for high contrast over bright sunlit streets
        ctx.shadowBlur = 0
        ctx.lineWidth = 8.5
        ctx.strokeStyle = 'rgba(18, 18, 21, 0.56)'
        strokePoly()
        // Core Golden Gate Vermilion ribbon
        ctx.lineWidth = 5.8
        ctx.strokeStyle = BAYOS_MAP_TOKENS.accent
        strokePoly()
        // Warm sunlit filament
        ctx.lineWidth = 2.2
        ctx.strokeStyle = '#FFC8A8'
        strokePoly()

        // Animated travelling directional chevrons pointing toward destination (static under reduced motion).
        const reduce = reducedMotion.matches || html.dataset.vxMotion === 'reduce'
        const spacing = 64
        const phase = reduce ? 0 : (time * 42) % spacing
        let due = 24 + phase
        ctx.lineWidth = 1.9
        ctx.strokeStyle = '#FFF5EC'
        for (let i = 1; i < screenPts.length; i++) {
          const [ax, ay] = screenPts[i - 1], [bx, by] = screenPts[i]
          const { at, next } = chevronsOnSegment(ax, ay, bx, by, due, spacing, cssW, cssH)
          due = next
          const ang = Math.atan2(by - ay, bx - ax)
          for (const [cx, cy] of at) {
            ctx.save()
            ctx.translate(cx, cy)
            ctx.rotate(ang)
            ctx.beginPath()
            ctx.moveTo(-4, -3.5)
            ctx.lineTo(1.5, 0)
            ctx.lineTo(-4, 3.5)
            ctx.stroke()
            ctx.restore()
          }
        }
        ctx.restore()
      }
    }

    // 1. Road street names when zoomed in (< 1050 m span), aligned along street angles!
    if (cam.span < 1050 && streetLabels.length > 0) {
      ctx.save()
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineJoin = 'round'
      let drawn = 0
      for (const s of streetLabels) {
        if (cam.span > 620 && s.tier < 2) continue
        const pM = projectMapPoint(vp, s.mx, 0.5, s.mz, cssW, cssH)
        if (!pM || pM[0] < 40 || pM[0] > cssW - 40 || pM[1] < 80 || pM[1] > cssH - 96) continue
        const pA = projectMapPoint(vp, s.ax, 0.5, s.az, cssW, cssH)
        const pB = projectMapPoint(vp, s.bx, 0.5, s.bz, cssW, cssH)
        if (!pA || !pB) continue
        const segPx = Math.hypot(pB[0] - pA[0], pB[1] - pA[1])
        if (segPx < 36) continue
        const tw = ctx.measureText(s.name).width + 10
        if (!fits(pM[0] - tw * 0.5, pM[1] - 9, pM[0] + tw * 0.5, pM[1] + 9)) continue
        let ang = Math.atan2(pB[1] - pA[1], pB[0] - pA[0])
        if (ang > Math.PI * 0.5) ang -= Math.PI
        if (ang < -Math.PI * 0.5) ang += Math.PI
        ctx.save()
        ctx.translate(pM[0], pM[1])
        ctx.rotate(ang)
        ctx.lineWidth = 3.2
        ctx.strokeStyle = cam.night > 0.5 ? 'rgba(12, 18, 26, 0.88)' : 'rgba(245, 247, 250, 0.92)'
        ctx.strokeText(s.name, 0, 0)
        ctx.fillStyle = cam.night > 0.5 ? 'rgba(222, 232, 242, 0.92)' : 'rgba(28, 36, 46, 0.9)'
        ctx.fillText(s.name, 0, 0)
        ctx.restore()
        if (++drawn >= 26) break
      }
      ctx.restore()
    }

    // 2. Neighborhood headers (subtle cartographic uppercase)
    ctx.save()
    ctx.font = '700 10.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    for (const p of map.places) {
      if (p.kind !== 'hood') continue
      const pr = projectMapPoint(vp, p.x, 4, p.z, cssW, cssH)
      if (!pr) continue
      const label = p.name.toUpperCase()
      const tw = ctx.measureText(label).width + 12
      if (!fits(pr[0] - tw * 0.5, pr[1] - 10, pr[0] + tw * 0.5, pr[1] + 10)) continue
      ctx.lineWidth = 3.5
      ctx.strokeStyle = 'rgba(10, 20, 32, 0.72)'
      ctx.strokeText(label, pr[0], pr[1])
      ctx.fillStyle = 'rgba(244, 248, 252, 0.92)'
      ctx.fillText(label, pr[0], pr[1])
    }
    ctx.restore()

    // 3. Featured landmark and park pins. Search results take priority while a filter is active.
    projectedPlaces.length = 0
    ctx.save()
    ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const p of featuredPlaces) {
      const elev = cam.extrude > 0.3 ? 18 : 2
      const pr = projectMapPoint(vp, p.x, elev, p.z, cssW, cssH)
      if (!pr || pr[0] < 14 || pr[0] > cssW - 14 || pr[1] < 60 || pr[1] > cssH - 76) continue
      const activePin = entrySession ? entryTarget : destination
      const isDest = activePin?.name === p.name
      const isHover = hoveredPlace === p
      if (hasSearchPins && !isDest && !isHover) continue
      projectedPlaces.push({ place: p, x: pr[0], y: pr[1] })
      const tw = ctx.measureText(p.name).width
      const pillW = tw + 22, pillH = 22
      const bx = pr[0] - 8, by = pr[1] - pillH * 0.5
      const showLabel = isDest || isHover || fits(bx, by, bx + pillW, by + pillH)
      // Signal Green (#2EE578) park pin badge or calm warm-bone landmark dot
      if (p.kind === 'park' && !isDest) {
        const prR = isHover ? 11 : 9.5
        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
        ctx.shadowBlur = 5
        ctx.beginPath()
        ctx.moveTo(pr[0] - prR * 0.52, pr[1] - 4)
        ctx.lineTo(pr[0] + prR * 0.52, pr[1] - 4)
        ctx.lineTo(pr[0], pr[1] + 2)
        ctx.closePath()
        ctx.fillStyle = BAYOS_MAP_TOKENS.green
        ctx.fill()
        ctx.beginPath()
        ctx.arc(pr[0], pr[1] - prR - 2, prR, 0, Math.PI * 2)
        ctx.fillStyle = BAYOS_MAP_TOKENS.green
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.lineWidth = 1.6
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.translate(pr[0], pr[1] - prR - 2)
        drawPinGlyph(ctx, 'tree', prR, '#121215')
        ctx.restore()
      } else {
        ctx.beginPath()
        ctx.arc(pr[0], pr[1], isHover || isDest ? 5.2 : 4, 0, Math.PI * 2)
        ctx.fillStyle = isDest ? BAYOS_MAP_TOKENS.accent : BAYOS_MAP_TOKENS.ink
        ctx.fill()
        ctx.lineWidth = 1.6
        ctx.strokeStyle = BAYOS_MAP_TOKENS.bg
        ctx.stroke()
      }
      if (showLabel && !isDest) {
        const lx = pr[0] + (p.kind === 'park' ? 14 : 9), ly = p.kind === 'park' ? pr[1] - 11 : pr[1]
        ctx.fillStyle = isHover ? 'rgba(22, 22, 26, 0.94)' : 'rgba(18, 18, 21, 0.86)'
        ctx.beginPath()
        ctx.roundRect(lx - 4, ly - 10, tw + 10, 20, 6)
        ctx.fill()
        ctx.strokeStyle = isHover ? 'rgba(255, 85, 51, 0.55)' : 'rgba(244, 241, 234, 0.14)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fillText(p.name, lx + 1, ly + 0.5)
      }
    }
    ctx.restore()

    // 3b. Monochrome dark-slate Search Result Pins & Numbered Cluster Badges
    if (hasSearchPins) {
      ctx.save()
      // Subtle slate dots for dense overflow POIs
      for (const d of searchDots) {
        ctx.beginPath()
        ctx.arc(d.x, d.y, 3, 0, Math.PI * 2)
        ctx.fillStyle = '#1e2632'
        ctx.fill()
        ctx.lineWidth = 1
        ctx.strokeStyle = 'rgba(237, 231, 220, 0.55)'
        ctx.stroke()
      }

      // Draw clusters & single category pins (selected/hovered drawn last on top)
      const ordered = [...searchLabelPlacements].sort((a, b) => {
        const aTop = (a.cl === hoveredCluster || a.cl.lead.poi.id === selectedSearchPoiId || a.cl.lead.poi.id === hoveredSearchPoiId) ? 1 : 0
        const bTop = (b.cl === hoveredCluster || b.cl.lead.poi.id === selectedSearchPoiId || b.cl.lead.poi.id === hoveredSearchPoiId) ? 1 : 0
        return aTop - bTop
      })

      ctx.lineJoin = 'round'
      for (const { cl, label, sub, lx, ly, show } of ordered) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === selectedSearchPoiId || destination?.name === poi.name)
        const isHov = cl === hoveredCluster || (cl.kind === 'single' && poi.id === hoveredSearchPoiId)
        const r = cl.kind === 'cluster' ? (isHov ? 15 : 13.5) : (isHov || isSel ? 14 : 11.5)

        // Semantic BayOS halo & pin fill (Amber Garages, Signal Green Parks, Vermilion DoorSmash/selected)
        const isGaragePin = poi.categoryId === 'garages'
        const isParkPin = poi.categoryId === 'parks'
        const isDsPin = searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash'
        const semanticFill = isSel
          ? BAYOS_MAP_TOKENS.accent
          : isGaragePin
            ? BAYOS_MAP_TOKENS.amber
            : isParkPin
              ? BAYOS_MAP_TOKENS.green
              : isDsPin
                ? (poi.rawCategory === 'dropoff' ? BAYOS_MAP_TOKENS.green : BAYOS_MAP_TOKENS.accent)
                : '#1c1c21'
        const glyphInk = isParkPin && !isSel ? '#121215' : '#ffffff'

        if (isHov || isSel) {
          ctx.beginPath()
          ctx.arc(cl.x, cl.y, r + 5, 0, Math.PI * 2)
          ctx.fillStyle = isSel ? 'rgba(255, 85, 51, 0.28)' : 'rgba(244, 241, 234, 0.20)'
          ctx.fill()
        }

        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
        ctx.shadowBlur = 9
        ctx.shadowOffsetY = 2
        ctx.beginPath()
        ctx.arc(cl.x, cl.y, r, 0, Math.PI * 2)
        ctx.fillStyle = cl.kind === 'cluster' ? '#1c1c21' : semanticFill
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.shadowOffsetY = 0
        ctx.lineWidth = isHov || isSel ? 2.1 : 1.7
        ctx.strokeStyle = cl.kind === 'cluster' ? BAYOS_MAP_TOKENS.accent : BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.restore()

        if (cl.kind === 'cluster') {
          ctx.fillStyle = BAYOS_MAP_TOKENS.ink
          ctx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, monospace'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText(String(cl.count), cl.x, cl.y + 0.5)
        } else {
          ctx.save()
          ctx.translate(cl.x, cl.y)
          drawPinGlyph(ctx, poi.icon, r, glyphInk)
          ctx.restore()
        }

        // Crisp outlined warm-bone label beside pin
        if (show) {
          ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.lineWidth = 3.4
          ctx.strokeStyle = 'rgba(18, 18, 21, 0.92)'
          ctx.strokeText(label, lx, ly)
          ctx.fillStyle = BAYOS_MAP_TOKENS.ink
          ctx.fillText(label, lx, ly)
          if (sub) {
            ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
            ctx.lineWidth = 3.0
            ctx.strokeText(sub, lx, ly + 13)
            ctx.fillStyle = BAYOS_MAP_TOKENS.inkDim
            ctx.fillText(sub, lx, ly + 13)
          }
        }
      }
      ctx.restore()
    }

    projectedMarkers.length = 0
    const marked = entrySession ? null : opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1.5, z, cssW, cssH), cssW, cssH, 11, false, true, projectedMarkers)

    // 4. Golden Gate Vermilion (#FF5533) player heading arrow with soft Vermilion halo (#1340)
    if (!entrySession) {
      const pProj = projectMapPoint(vp, cam.playerX, 2, cam.playerZ, cssW, cssH)
      if (pProj) {
        const px = pProj[0], py = pProj[1]
        const relYaw = wrapAngle(playerYaw - cam.yaw)
        ctx.save()
        ctx.translate(px, py)
        // Translucent Vermilion radar aura ring
        const halo = ctx.createRadialGradient(0, 0, 5, 0, 0, 26)
        halo.addColorStop(0, 'rgba(255, 85, 51, 0.36)')
        halo.addColorStop(0.65, 'rgba(255, 85, 51, 0.16)')
        halo.addColorStop(1, 'rgba(255, 85, 51, 0)')
        ctx.beginPath()
        ctx.arc(0, 0, 26, 0, Math.PI * 2)
        ctx.fillStyle = halo
        ctx.fill()
        ctx.beginPath()
        ctx.arc(0, 0, 17, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.45)'
        ctx.lineWidth = 1.4
        ctx.stroke()
        ctx.rotate(relYaw)
        ctx.shadowColor = 'rgba(255, 85, 51, 0.65)'
        ctx.shadowBlur = 10
        ctx.beginPath()
        ctx.moveTo(0, -11.5)
        ctx.lineTo(9.2, 8.5)
        ctx.lineTo(0, 4.2)
        ctx.lineTo(-9.2, 8.5)
        ctx.closePath()
        ctx.fillStyle = BAYOS_MAP_TOKENS.accent
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.lineWidth = 2.0
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.restore()
      }
    }

    // 5. Active Golden Gate Vermilion (#FF5533) GPS Destination Pin (or Entry Start Pin) + Drop Ripple + Floating Tag
    const pinTarget = entrySession ? entryTarget : (destination && route ? destination : null)
    if (pinTarget) {
      const dProj = projectMapPoint(vp, pinTarget.x, 1.5, pinTarget.z, cssW, cssH)
      if (dProj) {
        const dx = dProj[0], dy = dProj[1]
        ctx.save()
        const age = time - pinDropAt
        if (age >= 0 && age < 0.85 && !reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          const k = age / 0.85
          ctx.beginPath()
          ctx.arc(dx, dy, 8 + k * 32, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(255, 85, 51, ${(1 - k) * 0.85})`
          ctx.lineWidth = 2.2 * (1 - k * 0.5)
          ctx.stroke()
        }
        const bounce = age >= 0 && age < 0.35 && !reducedMotion.matches && html.dataset.vxMotion !== 'reduce'
          ? -Math.sin((age / 0.35) * Math.PI) * 9 : 0
        ctx.translate(dx, dy + bounce)
        ctx.shadowColor = 'rgba(255, 85, 51, 0.52)'
        ctx.shadowBlur = 12
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.bezierCurveTo(-11, -12, -13, -24, 0, -28)
        ctx.bezierCurveTo(13, -24, 11, -12, 0, 0)
        ctx.closePath()
        ctx.fillStyle = destMeta?.isGarage ? BAYOS_MAP_TOKENS.amber : BAYOS_MAP_TOKENS.accent
        ctx.fill()
        ctx.lineWidth = 2
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.shadowBlur = 0
        ctx.beginPath()
        ctx.arc(0, -17.5, 4, 0, Math.PI * 2)
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fill()

        const rem = !entrySession && route ? (progress ? progress.remainingM : route.totalM) : 0
        const tag = entrySession ? pinTarget.name : `${pinTarget.name} · ${formatCompactDistance(rem)}`
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
        const tw = ctx.measureText(tag).width + 18
        ctx.fillStyle = 'rgba(18, 18, 21, 0.92)'
        ctx.beginPath()
        ctx.roundRect(-tw * 0.5, -56, tw, 23, 8)
        ctx.fill()
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.52)'
        ctx.lineWidth = 1.2
        ctx.stroke()
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(tag, 0, -44.2)
        ctx.restore()
      }
    }

    // 5b. Additional numbered multi-stop waypoint pins on fullscreen map (#2, #3, ...)
    if (!entrySession && waypoints.length > 1) {
      for (let i = 1; i < waypoints.length; i++) {
        const st = waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.5, st.z, cssW, cssH)
        if (!sp || sp[0] < -24 || sp[0] > cssW + 24 || sp[1] < -24 || sp[1] > cssH + 24) continue
        const col = stopColor(st.kind, st.accent)
        ctx.save()
        ctx.translate(sp[0], sp[1])
        ctx.beginPath()
        ctx.arc(0, -14, 11, 0, Math.PI * 2)
        ctx.fillStyle = col
        ctx.fill()
        ctx.lineWidth = 1.8
        ctx.strokeStyle = '#12161d'
        ctx.stroke()
        ctx.fillStyle = '#12161d'
        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(i + 1), 0, -13.5)
        ctx.restore()
      }
    }

    // 6. Clickable North Compass Rose when map is rotated away from North
    if (Math.abs(wrapAngle(cam.yaw)) > 0.03) {
      const cx = cssW - 36, cy = 84, r = 17
      northBtnPos = { x: cx, y: cy, r }
      ctx.save()
      ctx.translate(cx, cy)
      ctx.beginPath()
      ctx.arc(0, 0, r, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(18, 22, 29, 0.88)'
      ctx.fill()
      ctx.lineWidth = 1.3
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.22)'
      ctx.stroke()
      ctx.rotate(-cam.yaw)
      ctx.beginPath()
      ctx.moveTo(0, -11)
      ctx.lineTo(4.2, 2)
      ctx.lineTo(-4.2, 2)
      ctx.closePath()
      ctx.fillStyle = '#d47245'
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(0, 11)
      ctx.lineTo(4.2, 2)
      ctx.lineTo(-4.2, 2)
      ctx.closePath()
      ctx.fillStyle = 'rgba(237, 231, 220, 0.36)'
      ctx.fill()
      ctx.restore()
    } else {
      northBtnPos = null
    }
  }

  const drawDiveOverlay = (vp: Float32Array, state: MapDiveState) => {
    const cssW = wmStage.clientWidth, cssH = wmStage.clientHeight
    if (cssW < 10 || cssH < 10) return
    const dpr = Math.min(2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (wmOv.width !== pw || wmOv.height !== ph) { wmOv.width = pw; wmOv.height = ph }
    const ctx = wmCtx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)
    const target = state.target
    if (!target || state.opacity < 0.08) return
    const proj = projectMapPoint(vp, target.x, 4, target.z, cssW, cssH)
    if (!proj) return
    const [dx, dy] = proj
    const alpha = Math.min(1, state.opacity * 1.15)
    ctx.save()
    ctx.globalAlpha = alpha
    const pulse = (time * 1.6) % 1
    ctx.beginPath()
    ctx.arc(dx, dy, 12 + pulse * 26, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(212, 114, 69, ${(1 - pulse) * 0.85})`
    ctx.lineWidth = 2.2
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dx, dy, 6.5, 0, Math.PI * 2)
    ctx.fillStyle = '#d47245'
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#ede7dc'
    ctx.stroke()
    if (target.name) {
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif'
      const label = target.name.toUpperCase()
      const tw = ctx.measureText(label).width + 20
      ctx.fillStyle = 'rgba(18, 22, 29, 0.88)'
      ctx.beginPath()
      ctx.roundRect(dx - tw * 0.5, dy - 38, tw, 23, 8)
      ctx.fill()
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.22)'
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.fillStyle = '#ede7dc'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, dx, dy - 26.2)
    }
    ctx.restore()
  }

  const renderDive = (state: MapDiveState) => {
    if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout() }
    if (!map || opts.paused()) return
    const gpuDpr = Math.min(1.5, devicePixelRatio || 1)
    const w = Math.round((wmStage.clientWidth || innerWidth) * gpuDpr)
    const h = Math.round((wmStage.clientHeight || innerHeight) * gpuDpr)
    const t0 = performance.now()
    const vp = gpu.render(wmGpu, w, h, state.cam)
    renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
    if (vp) {
      lastWmVP = vp
      drawDiveOverlay(vp, state)
    }
  }

  // ── Per-Frame Update & Render ──
  const frame = (dtRaw: number) => {
    const dt = clamp(dtRaw || 0.016, 0.001, 0.05)
    time += dt
    const engaged = opts.engaged()

    if (engaged && !engagedOnce) {
      engagedOnce = true
      opts.onEngage?.()
    }

    // 0. Optical Map-to-Reality Dive Mode (rendered synchronously in setDive for 0-frame parallax lag; fallback here if idle).
    if (diveState) {
      if (!diveDrawn) renderDive(diveState)
      diveDrawn = false
      return
    }

    if (!engaged) {
      if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout(); lastMmPx = NaN; gpu.release(mmGpu); mmOv.width = 0; mmOv.height = 0 }
      if (!entrySession) {
        if (isOpen) toggle(false)
        return
      }
    }
    const nowPerf = performance.now()
    if (engaged && mmRoot.hidden && map) { mmRoot.hidden = false; invalidateMmLayout(); lastMmPx = NaN }
    if (!map || opts.paused()) return

    const p = opts.player()
    const night = clamp(1 - opts.day(), 0, 1)

    // 1. Live GPS route tracking, progress trimming, off-route auto-reroute, and arrival detection!
    if (engaged && destination && route) {
      const activeLeg = multiRoute?.legs[0] ?? route
      progress = trackRoute(map, activeLeg, p.x, p.z)
      if (progress.arrived && waypoints.length === 0 && !destMeta?.manualArrival) {
        const reached = destination.name
        clearDestination()
        opts.hud.notice(`Arrived at ${reached}`, 3500)
      } else if (progress.offRouteM > 48 && performance.now() - lastRerouteAt > 1400) {
        lastRerouteAt = performance.now()
        if (waypoints.length > 0) {
          recomputeWaypoints()
        } else {
          route = computeRoute(map, p.x, p.z, destination.x, destination.z, destination.name)
          progress = trackRoute(map, route, p.x, p.z)
          gpu.setRoute(route)
        }
      }
      if (isOpen) syncRouteCard()
    }

    // 2. Fullscreen Map Mode (interactive pan/zoom/tilt + crisp 4x MSAA full-viewport render)
    if (isOpen) {
      if (readShiftActive() !== lastRenderedShift) {
        rebuildCategoryPills()
        if (!readShiftActive() && searchCategoryId === 'doorsmash') closeSearch(true)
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
        clampTargetToMap()
      }
      // Inertial glide after mouse/touch drag release
      if (!drag && !pinch && (Math.abs(wmCam.vx) > 2 || Math.abs(wmCam.vz) > 2)) {
        wmCam.tCx += wmCam.vx * dt
        wmCam.tCz += wmCam.vz * dt
        const decay = Math.exp(-dt * 7.5)
        wmCam.vx *= decay; wmCam.vz *= decay
        clampTargetToMap()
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
      const cam = buildWmCamera()
      const t0 = performance.now()
      const vp = gpu.render(wmGpu, w, h, cam)
      renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
      if (vp) {
        lastWmVP = vp
        drawFullscreenOverlay(vp, cam, p.yaw)
      }
      updateSearchHereVisibility()
      return
    }

    // 3. GTA VI 3D Minimap HUD Mode (renders when visible, OR offscreen while docked into 3D CarPlay!)
    const docked = carPlayDocked && !isOpen
    if (docked !== lastMmDocked) { lastMmDocked = docked; invalidateMmLayout(); lastMmPx = NaN }
    const mmLayout = readMmLayout(docked, nowPerf)
    if (!mmLayout.visible) return
    if (!docked) updateHead(nowPerf, p.x, p.z, p.driving)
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
    const dpr = Math.min(2, (devicePixelRatio || 1) * hudZoom(mmRoot))
    const w = Math.round(cssW * dpr)
    const h = Math.round(cssH * dpr)
    const routeAlong = progress?.alongM ?? 0
    const destActive = !!destination
    const routeOn = !!route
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
    mmCam.time = time
    mmCam.destActive = destActive
    mmCam.destX = destination?.x ?? 0
    mmCam.destZ = destination?.z ?? 0
    mmCam.night = night
    let vp: Float32Array | null = null
    if (gpuUnchanged) {
      vp = lastMmVp
    } else {
      const t0 = performance.now()
      const rendered = gpu.render(mmGpu, w, h, mmCam)
      renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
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
      drawMinimapOverlay(vp, mmCam, p.yaw, mmSpeedNorm, mmDriftNorm, cssW, cssH)
    }
  }

  const setDive = (state: MapDiveState | null) => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    diveState = state
    if (state) {
      if (isOpen) {
        isOpen = false
        wmHeld.clear()
        wmRoot.classList.remove('open', 'kbd-open')
        wmRoot.removeAttribute('data-kbd')
        html.classList.remove('map-open')
        setModalOpen(false)
        leaveInput?.(); leaveInput = null
      }
      wmRoot.hidden = false
      wmRoot.classList.add('dive')
      html.classList.add('map-dive')
      wmRoot.style.opacity = String(clamp(state.opacity, 0, 1))
      renderDive(state)
      diveDrawn = true
    } else {
      diveDrawn = false
      wmRoot.classList.remove('dive')
      html.classList.remove('map-dive')
      wmRoot.style.removeProperty('opacity')
      if (!isOpen) { wmRoot.hidden = true; releaseWm() }
    }
  }

  const setShiftActive = (active: boolean | null) => {
    shiftOverride = active
    const onShift = readShiftActive()
    if (onShift !== lastRenderedShift) {
      rebuildCategoryPills()
      if (!onShift && searchCategoryId === 'doorsmash') closeSearch(true)
    }
  }

  return {
    get open() { return isOpen },
    get picking() { return isOpen && !!entrySession },
    get opaque() {
      if (diveState) return false
      return isOpen && !!map && performance.now() - openedAt > 220
    },
    get ready() { return !!map },
    get data() { return map },
    get canvas() { return mmGpu },
    get kept() { return gpu.kept(mmGpu) },
    get overlayCanvas() { return mmOv },
    get carPlayDocked() { return carPlayDocked },
    setCarPlayDocked,
    get mode() { return viewMode },
    get destination() { return destination ? { ...destination } : null },
    get waypoints() { return waypoints.map((s) => ({ ...s })) },
    get multiRoute() { return multiRoute },
    get route() { return route },
    get progress() { return progress },
    get places() { return map?.places ?? [] },
    get stats() {
      return {
        nodes: map?.nNodes ?? 0,
        edges: map?.nEdges ?? 0,
        buildings: map?.nBldgs ?? 0,
        places: map?.places.length ?? 0,
        renderMs: Math.round(renderMs * 100) / 100,
        span: Math.round(mmSpan * 10) / 10,
        zoom: Math.round((mmSpan / BASE_SPAN) * 100) / 100,
        lookAhead: Math.round(mmLookAhead * 10) / 10,
      }
    },
    get searchState() {
      return {
        open: searchOpen || searchCommitted,
        query: searchQuery,
        categoryId: searchCategoryId,
        count: searchResults.length,
        total: searchTotal,
        clusters: renderedClusters.length,
        pois: getSearchIndex().pois.length,
      }
    },
    get shiftActive() { return readShiftActive() },
    get sheetState() { return sheetState },
    camera(): MapCameraSnapshot {
      return { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    },
    setDive,
    openForEntry,
    closeEntry,
    toggle,
    setMode,
    setDestination,
    clearDestination,
    setWaypoints,
    reorderWaypoints,
    clearWaypoints,
    centerOnPlayer,
    search(query: string, sOpts?: { categoryId?: string | null }) {
      runSearch(query, { categoryId: sOpts?.categoryId ?? null, useMapCenter: false, frame: true })
    },
    clearSearch() {
      closeSearch(true)
    },
    setShiftActive,
    setSheetState,
    setMapData(next: MapData) {
      map = next
      featuredPlaces = next.places.filter((p) => p.featured)
      streetLabels = buildStreetLabels(next)
      searchIndex = null
      categoryPillsDirty = true
      wmSearchInput.placeholder = `Search ${next.title}…`
      gpu.setMap(next)
      wmLoading.hidden = true
      rebuildChips()
      if (isOpen || searchOpen || searchCommitted) rebuildCategoryPills()
      if (searchOpen || searchCommitted) renderSearchList()
      if (entrySession && entryTarget) {
        snapEntryCamera(entryTarget)
        pinDropAt = time
      }
      if (opts.engaged()) { mmRoot.hidden = false; invalidateMmLayout() }
      // If a destination or multi-stop route was active before a map refresh, re-route on the new graph.
      if (waypoints.length > 0) recomputeWaypoints()
      else if (destination) setDestination(destination.x, destination.z, destination.name)
    },
    setPlacesData(places: PlacesPayload) {
      placesPayload = places
      searchIndex = null
      categoryPillsDirty = true
      if (isOpen || searchOpen || searchCommitted) rebuildCategoryPills()
      if (searchCommitted) {
        runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: false })
      } else if (searchOpen) {
        renderSearchList()
      }
    },
    frame,
  }
}

