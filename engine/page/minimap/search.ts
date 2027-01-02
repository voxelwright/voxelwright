// BayOS World Map search, category pills, snap-sheet physics, and virtual keyboard handling.
import { cameraMatrices, unprojectToGround } from "../map-gpu.ts"
import { describeSpot, formatDistance } from "../gps.ts"
import { MOMENTUM_DECAY, projectMomentum, rubberBand } from "../../kit/src/core/motion.ts"
import {
  SEARCH_CATEGORIES, buildSearchIndex, clearRecents, getCategory, iconSvg, saveRecent,
  type SearchCategory, type SearchIndex, type SearchPoi, type SearchResultItem,
} from "../map-search.ts"
import {
  BAYOS_MAP_TOKENS, clampSheetDragOffset, formatCompactDistance, isVirtualKeyboardOpen, resolveSheetSnap, uiIconSvg,
} from "../world-map-ui.ts"
import { clamp, wrapAngle } from "./helpers.ts"
import type { MapShared } from "./state.ts"

export function createMapSearch(s: MapShared) {
  const getSearchIndex = (): SearchIndex => (s.searchIndex ??= buildSearchIndex(s.map, s.placesPayload, s.opts.garages))
  s.getSearchIndex = getSearchIndex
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
    const isReduced = () => s.reducedMotion.matches || s.html.dataset.vxMotion === 'reduce'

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

  bindSnapSheet(s.wmSearchCard, s.wmSearchGrab, {
    isMid: () => s.wmRoot.classList.contains('search-tall'),
    canDismiss: () => true,
    onSnap: (snap) => { s.wmRoot.classList.toggle('search-tall', snap === 'mid') },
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
    const isReduced = () => s.reducedMotion.matches || s.html.dataset.vxMotion === 'reduce'

    let startDest = ''
    const destKey = () => (s.destination ? `${s.destination.x},${s.destination.z}` : '')

    const startSheetDrag = (e: PointerEvent, targetEl: HTMLElement) => {
      if (s.entrySession || !s.isMobileLayout()) return
      if (e.button !== 0 && e.pointerType === 'mouse') return
      if (e.target instanceof HTMLElement && e.target.closest('button') && e.target.closest('button') !== s.wmSheetGrab) return
      e.stopPropagation()
      activeId = e.pointerId
      startY = lastY = e.clientY
      lastT = performance.now()
      vy = 0
      moved = false
      startDest = destKey()
      targetEl.setPointerCapture?.(e.pointerId)
      s.wmRouteCard.style.transition = 'none'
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
      const visualY = clampSheetDragOffset(dy, s.sheetState, true)
      s.wmRouteCard.style.transform = `translate3d(0, ${visualY.toFixed(1)}px, 0)`
    }
    const endSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - startY
      const releaseVy = performance.now() - lastT > 80 ? 0 : vy
      activeId = null
      s.wmRouteCard.style.transition = isReduced() ? 'none' : ''
      s.wmRouteCard.style.transform = ''
      const res = resolveSheetSnap({
        state: s.sheetState,
        dy,
        vy: releaseVy,
        moved,
        hasDestination: Boolean(s.destination && s.route),
      })
      if (res.clearSelection) {
        if (destKey() === startDest) s.clearDestination()
      } else {
        s.setSheetState(res.snap)
      }
    }
    const cancelSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      activeId = null
      s.wmRouteCard.style.transition = isReduced() ? 'none' : ''
      s.wmRouteCard.style.transform = ''
    }
    for (const handle of [s.wmSheetGrab, s.wmRouteHead]) {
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
    s.wmQjPill.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.stopPropagation()
      pillId = e.pointerId
      pillStartY = pillLastY = e.clientY
      pillLastT = performance.now()
      pillVy = 0
      pillMoved = false
      s.wmQjPill.setPointerCapture?.(e.pointerId)
      s.wmQjPill.style.transition = 'none'
    })
    s.wmQjPill.addEventListener('pointermove', (e) => {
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
      s.wmQjPill.style.transform = `translate3d(-50%, ${pull.toFixed(1)}px, 0)`
    })
    const endPillDrag = (e: PointerEvent) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - pillStartY
      pillId = null
      s.wmQjPill.style.transition = isReduced() ? 'none' : ''
      s.wmQjPill.style.transform = ''
      const res = resolveSheetSnap({ state: 'dismissed', dy, vy: pillVy, moved: pillMoved, hasDestination: false })
      if (res.snap === 'half') s.setSheetState('half')
    }
    s.wmQjPill.addEventListener('pointerup', endPillDrag)
    s.wmQjPill.addEventListener('pointercancel', (e) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      pillId = null
      s.wmQjPill.style.transition = isReduced() ? 'none' : ''
      s.wmQjPill.style.transform = ''
    })
    s.wmQjPill.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!pillMoved) s.setSheetState('half')
    })
  }

  // Keyboard-Aware Mobile Search: hide bottom sheet & right control capsule when visualViewport shrinks on mobile search focus.
  const syncVirtualKeyboard = () => {
    const vv = window.visualViewport
    const vvH = vv ? vv.height : innerHeight
    const vvTop = vv ? vv.offsetTop : 0
    const focused = document.activeElement === s.wmSearchInput
    if (!focused || vvH > s.baseViewportH) s.baseViewportH = Math.max(innerHeight, vvH)
    const kbdOpen = s.isOpen && isVirtualKeyboardOpen({
      baseHeight: s.baseViewportH,
      viewportHeight: vvH,
      searchFocused: focused,
      mobileLayout: s.isMobileLayout(),
    })
    s.wmRoot.classList.toggle('kbd-open', kbdOpen)
    s.wmRoot.dataset.kbd = kbdOpen ? '1' : '0'
    if (kbdOpen) {
      s.wmRoot.style.setProperty('--wm-vv-h', `${Math.round(vvH)}px`)
      s.wmRoot.style.setProperty('--wm-vv-top', `${Math.round(vvTop)}px`)
    } else {
      s.wmRoot.style.removeProperty('--wm-vv-h')
      s.wmRoot.style.removeProperty('--wm-vv-top')
    }
  }
  window.visualViewport?.addEventListener('resize', syncVirtualKeyboard)
  window.visualViewport?.addEventListener('scroll', syncVirtualKeyboard)
  addEventListener('resize', () => {
    if (document.activeElement !== s.wmSearchInput) s.baseViewportH = Math.max(innerHeight, window.visualViewport?.height ?? innerHeight)
    syncVirtualKeyboard()
    s.syncSheetVisibility()
    updateSearchHereVisibility()
  }, { passive: true })

  // ── Apple Maps-style Quick POI Search & Category Suggestions ──
  const getSearchAnchor = (useMapCenter = false): { x: number; z: number } => {
    if (useMapCenter && s.wmCam.init) return { x: s.wmCam.cx, z: s.wmCam.cz }
    if (s.entrySession && s.entryTarget) return { x: s.entryTarget.x, z: s.entryTarget.z }
    const p = s.opts.player()
    if (Number.isFinite(p.x) && Number.isFinite(p.z) && s.map) {
      if (p.x >= s.map.x0 - 2000 && p.x <= s.map.x0 + s.map.spanX + 2000 && p.z >= s.map.z0 - 2000 && p.z <= s.map.z0 + s.map.spanZ + 2000) {
        return { x: p.x, z: p.z }
      }
    }
    return { x: s.wmCam.cx, z: s.wmCam.cz }
  }

  const getViewportWorldBounds = () => {
    const r = s.wmStage.getBoundingClientRect()
    const w = r.width || innerWidth, h = r.height || innerHeight
    const camNow = s.buildWmCamera()
    const corners = [
      unprojectToGround(camNow, 0, 0, w, h),
      unprojectToGround(camNow, w, 0, w, h),
      unprojectToGround(camNow, 0, h, w, h),
      unprojectToGround(camNow, w, h, w, h),
    ].filter((c): c is [number, number] => Boolean(c))
    if (corners.length < 2) {
      const span = s.wmCam.span * 1.25
      return { x0: s.wmCam.cx - span, x1: s.wmCam.cx + span, z0: s.wmCam.cz - span, z1: s.wmCam.cz + span }
    }
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const [cx, cz] of corners) {
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx
      if (cz < z0) z0 = cz; if (cz > z1) z1 = cz
    }
    return { x0, x1, z0, z1 }
  }

  const updateSearchHereVisibility = () => {
    const ref = s.searchCamAnchor ?? s.searchAnchor
    const compactHeight = typeof innerHeight === 'number' && innerHeight <= 460
    if (!s.searchCommitted || !ref || !s.isOpen || compactHeight) {
      s.wmSearchHereBtn.hidden = true
      return
    }
    const moved = Math.hypot(s.wmCam.cx - ref.x, s.wmCam.cz - ref.z)
    s.wmSearchHereBtn.hidden = moved < Math.max(180, s.wmCam.span * 0.26)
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
    const sw = s.wmStage.clientWidth || innerWidth, sh = s.wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.45, sw / Math.max(1, sh))
    const spanZ = Math.max(240, (z1 - z0) * 0.72 + 180)
    const spanX = Math.max(240, ((x1 - x0) * 0.72 + 180) / aspect)
    const span = clamp(Math.max(spanZ, spanX), 340, 1450)
    let cx = (x0 + x1) * 0.5
    const cz = (z0 + z1) * 0.5
    // On desktop/landscape, bias map center slightly left so pins sit cleanly to the right of the floating left search card!
    if (sw > 680 && Math.abs(wrapAngle(s.wmCam.tYaw)) < 0.35) {
      cx -= span * 0.24
    }
    s.wmCam.tCx = cx
    s.wmCam.tCz = cz
    s.wmCam.tSpan = span
    s.wmCam.vx = 0; s.wmCam.vz = 0
    s.clampTargetToMap()
  }

  const selectSearchPoi = (poi: SearchPoi, fromList = true) => {
    s.selectedSearchPoiId = poi.id
    const subtitleParts = [poi.categoryLabel]
    if (poi.address) subtitleParts.push(poi.address)
    else if (poi.neighborhood) subtitleParts.push(poi.neighborhood)
    s.recents = saveRecent({
      kind: 'poi',
      label: poi.name,
      subtitle: subtitleParts.join(' · '),
      query: poi.name,
      x: poi.x,
      z: poi.z,
      icon: poi.icon,
      color: poi.color,
    })
    if (s.entrySession) {
      s.selectEntrySpot({ x: poi.x, z: poi.z, name: poi.name, subtitle: subtitleParts.join(' · ') }, true)
    } else {
      s.setDestination(poi.x, poi.z, poi.name, {
        categoryId: poi.categoryId,
        categoryLabel: poi.categoryLabel,
        address: poi.address,
        neighborhood: poi.neighborhood,
        kind: poi.source,
        isGarage: poi.categoryId === 'garages',
        isDoorSmash: s.searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash',
      })
      if (fromList) s.frameRouteOrPoint(poi.x, poi.z)
    }
    // On mobile (narrow portrait or compact landscape) or when picking an autocomplete suggestion,
    // collapse search cleanly so the routed sheet (`sheet="peek"`) and FAST TRAVEL CTA appear immediately.
    if (!s.searchCommitted || s.isMobileLayout()) {
      closeSearch(s.isMobileLayout())
    } else {
      // On desktop, keep the committed results list open beside the selected location card.
      s.wmRoot.classList.remove('search-tall')
      renderSearchList()
    }
    if (s.entrySession) s.wmVisitBtn.focus({ preventScroll: true })
  }

  const rebuildCategoryPills = () => {
    s.categoryPillsDirty = false
    const idx = s.getSearchIndex()
    const onShift = s.readShiftActive()
    s.lastRenderedShift = onShift
    s.wmCatStrip.replaceChildren()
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
        if (s.searchCommitted && s.searchCategoryId === cat.id) {
          closeSearch(true)
          return
        }
        runSearch(cat.label, { categoryId: cat.id, useMapCenter: false, frame: true })
      })
      s.wmCatStrip.append(btn)
    }
    // Dynamic DoorSmash filter chip: prepended ONLY while an active DoorSmash delivery shift is running (#1340).
    if (onShift && !s.entrySession) {
      const dsCat = getCategory('doorsmash')
      if (dsCat) appendPill(dsCat, 'wm-cat-doorsmash')
    }
    for (const cat of SEARCH_CATEGORIES) {
      if (!cat.pill) continue
      const count = idx.countForCategory(cat.id)
      // Once places are loaded (or on non-SF towns), hide empty categories so every pill always delivers real hits!
      if (s.map && count === 0) continue
      appendPill(cat)
    }
    syncCategoryPillStates()
  }

  const syncCategoryPillStates = () => {
    for (const b of s.wmCatStrip.querySelectorAll<HTMLButtonElement>('.wm-cat-pill')) {
      const on = s.searchCommitted && b.dataset.cat === s.searchCategoryId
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
    s.wmSearchScroll.replaceChildren()
    if (!s.searchOpen && !s.searchCommitted) return

    const anchor = s.searchAnchor ?? getSearchAnchor(false)

    // 1. Committed results view (e.g. "Barbershops" or submitted "hi way burger")
    if (s.searchCommitted) {
      s.wmFilterBar.hidden = false
      s.wmFilterNear.classList.toggle('on', !s.searchInViewOnly)
      s.wmFilterView.classList.toggle('on', s.searchInViewOnly)
      s.wmFilterNear.setAttribute('aria-pressed', String(!s.searchInViewOnly))
      s.wmFilterView.setAttribute('aria-pressed', String(s.searchInViewOnly))
      s.wmFilterCount.textContent = s.searchTotal === 1 ? '1 place' : `${s.searchTotal} places`

      if (s.searchResults.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        const msg = document.createElement('div')
        msg.textContent = s.searchInViewOnly ? 'No matching places in this map view.' : `No places found for “${s.searchQuery}”.`
        empty.append(msg)
        if (s.searchInViewOnly) {
          const resetBtn = document.createElement('button')
          resetBtn.type = 'button'
          resetBtn.className = 'wm-empty-btn'
          resetBtn.textContent = 'Search all of San Francisco'
          resetBtn.addEventListener('click', (e) => {
            e.stopPropagation()
            s.searchInViewOnly = false
            runSearch(s.searchQuery, { categoryId: s.searchCategoryId, useMapCenter: false, frame: true })
          })
          empty.append(resetBtn)
        }
        s.wmSearchScroll.append(empty)
        return
      }

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      const shown = s.searchResults.slice(0, 60)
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
            selected: s.selectedSearchPoiId === p.id,
            highlighted: s.activeRowIndex === i || s.hoveredSearchPoiId === p.id,
            poiId: p.id,
            onClick: () => selectSearchPoi(p, true),
            onHover: (on) => { s.hoveredSearchPoiId = on ? p.id : (s.hoveredSearchPoiId === p.id ? null : s.hoveredSearchPoiId) },
          }),
        )
      }
      s.wmSearchScroll.append(grp)
      return
    }

    // 2. Live autocomplete while typing
    s.wmFilterBar.hidden = true
    const q = s.searchQuery.trim()
    if (q.length > 0) {
      s.searchSuggestions = s.getSearchIndex().suggest(q, anchor.x, anchor.z, 9)
      if (s.searchSuggestions.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        empty.textContent = `No matches for “${q}”. Try a category like Barbershop, Coffee, or Park.`
        s.wmSearchScroll.append(empty)
        return
      }
      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (let i = 0; i < s.searchSuggestions.length; i++) {
        const sug = s.searchSuggestions[i]
        if (sug.kind === 'category' && sug.category) {
          const cat = sug.category
          grp.append(
            makeListRow({
              icon: cat.icon,
              color: cat.color,
              name: cat.label,
              sub: `Search Nearby · ${sug.categoryCount ?? 0} places`,
              highlighted: s.activeRowIndex === i,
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
              highlighted: s.activeRowIndex === i || s.hoveredSearchPoiId === p.id,
              poiId: p.id,
              onClick: () => selectSearchPoi(p, true),
              onHover: (on) => { s.hoveredSearchPoiId = on ? p.id : (s.hoveredSearchPoiId === p.id ? null : s.hoveredSearchPoiId) },
            }),
          )
        }
      }
      s.wmSearchScroll.append(grp)
      return
    }

    // 3. Empty focused sheet: Recents + Suggested Places nearby (Apple Maps IMG_6798 & IMG_6799)
    s.searchSuggestions = []
    if (s.recents.length > 0) {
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
        s.recents = []
        renderSearchList()
      })
      head.append(title, clr)
      s.wmSearchScroll.append(head)

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (const rec of s.recents) {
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
                const match = s.getSearchIndex().pois.find((p) => p.name === rec.label && Math.hypot(p.x - rec.x!, p.z - rec.z!) < 15)
                if (match) {
                  selectSearchPoi(match, true)
                } else {
                  if (s.entrySession) s.selectEntrySpot({ x: rec.x, z: rec.z, name: rec.label, subtitle: rec.subtitle }, true)
                  else { s.setDestination(rec.x, rec.z, rec.label); s.frameRouteOrPoint(rec.x, rec.z) }
                  closeSearch(s.isMobileLayout())
                }
              } else {
                runSearch(rec.query, { useMapCenter: false, frame: true })
              }
            },
          }),
        )
      }
      s.wmSearchScroll.append(grp)
    }

    const nearby = s.getSearchIndex().suggestedNearby(anchor.x, anchor.z, 6)
    if (nearby.length > 0) {
      const head = document.createElement('div')
      head.className = 'wm-sec-head'
      const title = document.createElement('span')
      title.className = 'wm-sec-title'
      title.textContent = 'Suggested Places'
      head.append(title)
      s.wmSearchScroll.append(head)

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
            onHover: (on) => { s.hoveredSearchPoiId = on ? p.id : (s.hoveredSearchPoiId === p.id ? null : s.hoveredSearchPoiId) },
          }),
        )
      }
      s.wmSearchScroll.append(grp)
    }
  }

  const syncSearchUi = () => {
    const active = s.searchOpen || s.searchCommitted
    const hasText = s.wmSearchInput.value.length > 0
    s.wmRoot.classList.toggle('search-open', active)
    s.wmRoot.classList.toggle('search-results', s.searchCommitted)
    s.wmSearchCard.classList.toggle('open', active)
    s.wmSearchCard.classList.toggle('has-text', hasText)
    s.wmSearchClear.hidden = !active && !hasText
    s.wmSearchClear.setAttribute('aria-label', hasText ? 'Clear search' : 'Close search')
    s.wmSearchBody.hidden = !active
    // Show category pills when idle or typing/empty; tuck them while browsing committed results (like Apple Maps IMG_6797)
    s.wmCatStrip.hidden = s.searchCommitted
    if (active) s.wmHoverPill.hidden = true
    syncCategoryPillStates()
    updateSearchHereVisibility()
    s.syncSheetVisibility()
    syncVirtualKeyboard()
    if (active) renderSearchList()
  }

  const runSearch = (
    query: string,
    options: { categoryId?: string | null; useMapCenter?: boolean; frame?: boolean } = {},
  ) => {
    const q = query.trim()
    const anchor = getSearchAnchor(Boolean(options.useMapCenter))
    s.searchAnchor = anchor
    const bounds = s.searchInViewOnly ? getViewportWorldBounds() : null
    const res = s.getSearchIndex().search({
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
    if (resolvedId === 'doorsmash' && s.waypoints.length > 0) {
      // Prepend active DoorSmash pickup & drop-off stops ahead of general SF pickup surge hotspots.
      const stopItems: SearchResultItem[] = s.waypoints.map((st, idx) => ({
        poi: {
          id: `ds:stop:${st.id || idx}`,
          name: st.name,
          x: st.x,
          z: st.z,
          categoryId: 'doorsmash',
          categoryLabel: st.kind === 'dropoff' ? 'Drop-off Zone' : st.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          rawCategory: st.kind ?? 'pickup',
          address: st.subtitle ?? '',
          neighborhood: s.getSearchIndex().nearestNeighborhood(st.x, st.z),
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
    s.searchQuery = q || res.resolvedCategory?.label || ''
    s.wmSearchInput.value = s.searchQuery
    s.searchCategoryId = resolvedId
    s.searchResults = items
    s.searchTotal = total
    s.searchCommitted = true
    s.forgetPointed()
    s.searchOpen = true
    s.activeRowIndex = -1
    s.wmRoot.classList.remove('search-tall')

    // Save to recents
    if (s.searchCategoryId) {
      const cat = getCategory(s.searchCategoryId)
      if (cat) {
        s.recents = saveRecent({
          kind: 'category',
          label: cat.label,
          subtitle: s.map?.title || 'San Francisco',
          query: cat.label,
          categoryId: cat.id,
          icon: cat.icon,
          color: cat.color,
        })
      }
    } else if (s.searchQuery.length >= 2) {
      s.recents = saveRecent({
        kind: 'query',
        label: s.searchQuery,
        subtitle: `${s.searchTotal} place${s.searchTotal === 1 ? '' : 's'} · ${s.map?.title || 'San Francisco'}`,
        query: s.searchQuery,
        icon: 'pin',
        color: '#202833',
      })
    }

    if (options.frame && items.length > 0) {
      frameSearchResults(items, anchor)
      s.searchCamAnchor = { x: s.wmCam.tCx, z: s.wmCam.tCz }
    } else {
      s.searchCamAnchor = { x: s.wmCam.cx, z: s.wmCam.cz }
    }
    s.wmSearchInput.blur()
    syncSearchUi()
  }

  const closeSearch = (clearResults = true, fromSearchUi = false) => {
    const restorePlayFocus = s.isOpen && s.entrySession && (fromSearchUi || s.wmSearchCard.contains(document.activeElement))
    s.searchOpen = false
    s.wmRoot.classList.remove('search-tall')
    s.wmSearchInput.blur()
    if (clearResults) {
      s.searchCommitted = false
      s.searchQuery = ''
      s.wmSearchInput.value = ''
      s.searchCategoryId = null
      s.searchInViewOnly = false
      s.searchResults = []
      s.searchTotal = 0
      s.searchSuggestions = []
      s.searchAnchor = null
      s.searchCamAnchor = null
      s.selectedSearchPoiId = null
      s.hoveredSearchPoiId = null
      s.renderedClusters = []
      s.hoveredCluster = null
      s.activeRowIndex = -1
    }
    syncSearchUi()
    if (restorePlayFocus) s.wmVisitBtn.focus({ preventScroll: true })
  }

  const focusSearch = () => {
    s.searchOpen = true
    if (!s.searchCommitted) {
      s.searchAnchor = getSearchAnchor(false)
    }
    syncSearchUi()
    s.wmSearchInput.focus()
    s.wmSearchInput.select()
  }

  // Stop map pan/zoom events from leaking through the floating map UI chrome
  for (const ev of ['pointerdown', 'pointermove', 'wheel'] as const) {
    s.wmSearchCard.addEventListener(ev, (e) => e.stopPropagation())
    s.wmRouteCard.addEventListener(ev, (e) => e.stopPropagation())
    s.wmSearchHereBtn.addEventListener(ev, (e) => e.stopPropagation())
    s.wmQjPill.addEventListener(ev, (e) => e.stopPropagation())
  }
  s.wmSearchInput.addEventListener('focus', () => {
    if (!s.searchOpen) {
      s.searchOpen = true
      if (!s.searchCommitted) s.searchAnchor = getSearchAnchor(false)
      syncSearchUi()
    } else {
      syncVirtualKeyboard()
    }
  })
  s.wmSearchInput.addEventListener('blur', () => {
    syncVirtualKeyboard()
  })
  s.wmSearchInput.addEventListener('input', () => {
    s.searchQuery = s.wmSearchInput.value
    s.searchCommitted = false
    s.searchCategoryId = null
    s.searchResults = []
    s.searchTotal = 0
    s.renderedClusters = []
    s.searchOpen = true
    s.activeRowIndex = -1
    s.searchAnchor = getSearchAnchor(false)
    syncSearchUi()
  })
  s.wmSearchInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.code === 'Escape') {
      e.preventDefault()
      closeSearch(true)
      return
    }
    if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const count = s.searchCommitted ? Math.min(60, s.searchResults.length) : s.searchSuggestions.length
      if (count > 0) {
        e.preventDefault()
        const delta = e.code === 'ArrowDown' ? 1 : -1
        s.activeRowIndex = s.activeRowIndex < 0 ? (delta > 0 ? 0 : count - 1) : (s.activeRowIndex + delta + count) % count
        renderSearchList()
        const rows = s.wmSearchScroll.querySelectorAll<HTMLElement>('.wm-row')
        rows[s.activeRowIndex]?.scrollIntoView({ block: 'nearest' })
      }
      return
    }
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault()
      if (!s.searchCommitted && s.activeRowIndex >= 0 && s.activeRowIndex < s.searchSuggestions.length) {
        const sug = s.searchSuggestions[s.activeRowIndex]
        if (sug.kind === 'category' && sug.category) {
          runSearch(sug.category.label, { categoryId: sug.category.id, useMapCenter: false, frame: true })
        } else if (sug.kind === 'poi' && sug.poi) {
          selectSearchPoi(sug.poi, true)
        }
        return
      }
      if (s.searchCommitted && s.activeRowIndex >= 0 && s.activeRowIndex < s.searchResults.length) {
        selectSearchPoi(s.searchResults[s.activeRowIndex].poi, true)
        return
      }
      const q = s.wmSearchInput.value.trim()
      if (q) runSearch(q, { useMapCenter: false, frame: true })
    }
  })
  s.wmSearchClear.addEventListener('click', (e) => {
    e.stopPropagation()
    closeSearch(true, true)
  })
  s.wmFilterNear.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!s.searchInViewOnly) return
    s.searchInViewOnly = false
    runSearch(s.searchQuery, { categoryId: s.searchCategoryId, useMapCenter: false, frame: false })
  })
  s.wmFilterView.addEventListener('click', (e) => {
    e.stopPropagation()
    if (s.searchInViewOnly) return
    s.searchInViewOnly = true
    runSearch(s.searchQuery, { categoryId: s.searchCategoryId, useMapCenter: true, frame: false })
  })
  s.wmSearchHereBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    runSearch(s.searchQuery, { categoryId: s.searchCategoryId, useMapCenter: true, frame: false })
  })
  rebuildCategoryPills()

  return {
    getSearchIndex, bindSnapSheet, syncVirtualKeyboard, updateSearchHereVisibility,
    selectSearchPoi, rebuildCategoryPills, syncSearchUi, runSearch, closeSearch,
    focusSearch, renderSearchList,
  }
}
