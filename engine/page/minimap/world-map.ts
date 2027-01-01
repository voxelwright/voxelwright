// Fullscreen BayOS World Map controller: routes, waypoints, entry picker, camera, and input.
import { actions } from "../actions.ts"
import { projectMapPoint, unprojectToGround, type MapCamera } from "../map-gpu.ts"
import { computeMultiStopRoute, computeRoute, describeSpot, formatDistance, snapTargetRoad, snapToRoad, trackRoute, type GpsRoute, type MultiStopRoute } from "../gps.ts"
import { isWorstData, WORST_DATA } from "../hud-shell.ts"
import { getCategory, iconSvg, type PinClusterItem } from "../map-search.ts"
import {
  buildQuickJumpRows, formatCompactDistance, formatRouteStatus, orderQuickJumpPlaces,
  resolveDestinationDetails, uiIconSvg, type SheetSnap,
} from "../world-map-ui.ts"
import type { MapPlace } from "../nav-data.ts"
import type { DestMeta, EntryPickOptions, EntryPickTarget, MapCameraSnapshot, MapMarker, MapWaypoint } from "./types.ts"
import { clamp, wrapAngle } from "./helpers.ts"
import type { MapShared } from "./state.ts"

export function createWorldMap(s: MapShared) {
  const stopColor = (kind?: MapWaypoint['kind'], accent?: string) => {
    if (accent) return accent
    if (kind === 'pickup') return '#d47245'
    if (kind === 'shop') return '#5eead4'
    if (kind === 'dropoff') return '#6ee7b7'
    if (kind === 'hangout') return '#e5c07b'
    return '#ede7dc'
  }

  const syncStopsPanel = () => {
    if (s.entrySession || s.waypoints.length === 0) {
      s.wmStopsEl.hidden = true
      return
    }
    s.wmStopsEl.hidden = false
    s.wmStopsEl.replaceChildren()
    const hdr = document.createElement('div')
    hdr.className = 'wm-stops-hdr'
    hdr.innerHTML = `<span>Multi-Stop Route (${s.waypoints.length})</span><span>Reorder ↑↓</span>`
    s.wmStopsEl.append(hdr)
    s.waypoints.forEach((st, idx) => {
      const row = document.createElement('div')
      row.className = 'wm-stop-row'
      const legM = s.multiRoute?.legDistancesM[idx]
      const col = stopColor(st.kind, st.accent)
      row.innerHTML = `
        <span class="wm-stop-num" style="background:${col}">${idx + 1}</span>
        <div class="wm-stop-copy">
          <div class="wm-stop-name"></div>
          <div class="wm-stop-sub"></div>
        </div>
        <div class="wm-stop-btns">
          <button type="button" class="wm-stop-mv wm-up" title="Move stop earlier" aria-label="Move stop up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="wm-stop-mv wm-dn" title="Move stop later" aria-label="Move stop down" ${idx === s.waypoints.length - 1 ? 'disabled' : ''}>↓</button>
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
        if (idx < s.waypoints.length - 1) reorderWaypoints(idx, idx + 1)
      })
      s.wmStopsEl.append(row)
    })
  }

  const renderFastTravelButton = () => {
    // Another player (#2447): set down beside them where they are now, not where the route was last worked out to.
    const friend = s.destMeta?.friend, why = friend ? s.opts.goTo?.why(friend) ?? null : null
    s.wmVisitBtn.disabled = why !== null
    if (friend) {
      s.wmVisitBtn.innerHTML = `<span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>GO TO THEM</span>`
      s.wmVisitBtn.title = why ?? 'Be set down beside them (Space)'
      s.wmVisitBtn.setAttribute('aria-label', 'Go to them')
      s.wmVisitBtn.hidden = !s.opts.goTo
      return
    }
    s.wmVisitBtn.innerHTML = `<span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>FAST TRAVEL</span>`
    s.wmVisitBtn.title = 'Fast travel to destination (Space)'
    s.wmVisitBtn.setAttribute('aria-label', 'Fast Travel')
    s.wmVisitBtn.hidden = !s.opts.onVisit
  }

  const rebuildQuickJumpSheet = () => {
    if (s.entrySession) {
      s.wmSheetExtra.hidden = true
      return
    }
    const p = s.opts.player()
    const rows = buildQuickJumpRows(s.featuredPlaces, p.x, p.z, 6)
    s.wmQjList.replaceChildren()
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
      s.wmQjList.append(btn)
    }
    s.wmSheetExtra.hidden = rows.length === 0
  }

  const syncSheetVisibility = () => {
    if (s.entrySession) {
      s.wmQjPill.hidden = true
      s.wmRouteCard.dataset.sheet = 'peek'
      s.wmRouteCard.removeAttribute('data-no-dest')
      s.wmRoot.classList.remove('sheet-half')
      return
    }
    const hasDest = Boolean(s.destination && s.route)
    if (!hasDest && s.sheetState === 'peek') s.sheetState = 'dismissed'
    s.wmRouteCard.dataset.sheet = s.sheetState
    if (hasDest) {
      s.wmRouteCard.removeAttribute('data-no-dest')
      s.wmRouteCard.hidden = false
      s.wmQjPill.hidden = true
    } else if (s.sheetState === 'half' && s.isMobileLayout()) {
      s.wmRouteCard.dataset.noDest = '1'
      s.wmRouteCard.hidden = false
      s.wmQjPill.hidden = true
      rebuildQuickJumpSheet()
    } else {
      s.wmRouteCard.removeAttribute('data-no-dest')
      s.wmRouteCard.hidden = true
      s.wmQjPill.hidden = !s.isOpen || s.searchOpen || s.searchCommitted || s.featuredPlaces.length === 0
    }
    s.wmRoot.classList.toggle('sheet-half', s.sheetState === 'half' && !s.wmRouteCard.hidden)
  }

  const setSheetState = (next: SheetSnap) => {
    s.sheetState = next
    if (next === 'half') rebuildQuickJumpSheet()
    syncSheetVisibility()
  }

  let lastCardKey = ''
  const syncRouteCard = () => {
    if (s.entrySession && s.entryTarget) {
      lastCardKey = ''
      s.wmRouteName.textContent = s.entryTarget.name
      s.wmRouteMeta.textContent = s.entryTarget.subtitle ?? ''
      s.wmRouteSub.hidden = true
      s.wmServiceTags.hidden = true
      s.wmSheetExtra.hidden = true
      s.wmVisitBtn.textContent = 'Play here'
      s.wmVisitBtn.title = 'Play here (Enter)'
      s.wmVisitBtn.setAttribute('aria-label', `Play here, ${s.entryTarget.name}`)
      s.wmVisitBtn.disabled = false
      s.wmVisitBtn.hidden = false
      s.wmRouteCard.hidden = false
      s.wmQjPill.hidden = true
      for (const b of s.wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
        b.classList.toggle('on', b.dataset.name === s.entryTarget.name)
      }
      return
    }
    if (!s.destination || !s.route) {
      lastCardKey = ''
      syncSheetVisibility()
      for (const b of s.wmPlacesEl.querySelectorAll('.wm-chip')) b.classList.remove('on')
      return
    }
    const rem = s.progress ? s.progress.remainingM : s.route.totalM
    const statusText = formatRouteStatus(rem)
    const face = s.friends?.face(s.destMeta?.friend)
    const det = face ? { subtitle: face.sub, icon: 'tree' as const, accent: face.colour, tags: [] } : resolveDestinationDetails({
      name: s.destination.name,
      ...(s.destMeta ?? {}),
    })
    const why = face && s.destMeta?.friend ? s.opts.goTo?.why(s.destMeta.friend) ?? '' : ''
    const key = `${why}|${s.destination.name}|${statusText}|${det.subtitle}|${det.icon}|${det.accent}|${det.tags.map((t) => t.label).join(',')}|${s.opts.onVisit ? 1 : 0}|${s.sheetState}`
    if (key !== lastCardKey) {
      lastCardKey = key
      s.wmRouteName.textContent = s.destination.name
      s.wmRouteMeta.textContent = statusText
      s.wmRouteSub.textContent = det.subtitle
      s.wmRouteSub.hidden = !det.subtitle
      s.wmRouteBadge.style.setProperty('--badge-col', det.accent)
      s.wmRouteBadge.innerHTML = face ? face.icon : iconSvg(det.icon, 20)
      s.wmServiceTags.replaceChildren()
      for (const tag of det.tags) {
        const chip = document.createElement('span')
        chip.className = 'wm-service-tag'
        chip.innerHTML = `${uiIconSvg(tag.icon, 13)}<span></span>`
        chip.lastElementChild!.textContent = tag.label
        s.wmServiceTags.append(chip)
      }
      s.wmServiceTags.hidden = det.tags.length === 0
      renderFastTravelButton()
      if (s.sheetState === 'half') rebuildQuickJumpSheet()
    }
    syncSheetVisibility()
    syncStopsPanel()
    for (const b of s.wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
      b.classList.toggle('on', b.dataset.name === s.destination.name)
    }
  }

  const selectEntrySpot = (next: EntryPickTarget, pan = false) => {
    if (!s.entrySession) return
    s.entryTarget = { ...next }
    s.pinDropAt = s.time
    if (pan) {
      s.wmCam.tCx = next.x
      s.wmCam.tCz = next.z
      s.wmCam.tSpan = clamp(s.wmCam.tSpan, 360, 820)
      s.wmCam.vx = 0; s.wmCam.vz = 0
      clampTargetToMap()
    }
    syncRouteCard()
    s.entrySession.onSelect?.(s.entryTarget)
  }

  const rebuildChips = () => {
    s.wmPlacesEl.replaceChildren()
    const items: { name: string; x: number; z: number; kind?: MapPlace['kind']; subtitle?: string; yaw?: number }[] = []
    const seen = new Set<string>()
    if (s.entrySession) {
      const init = s.entrySession.initial
      items.push({ name: init.name, x: init.x, z: init.z, subtitle: init.subtitle, yaw: init.yaw })
      seen.add(init.name)
    }
    for (const p of orderQuickJumpPlaces(s.featuredPlaces)) {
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
        s.wmPlacesEl.append(sep)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wm-chip'
      btn.dataset.name = p.name
      btn.textContent = p.name
      btn.addEventListener('click', () => {
        if (s.entrySession) {
          selectEntrySpot({ x: p.x, z: p.z, name: p.name, subtitle: p.subtitle, yaw: p.yaw }, true)
        } else {
          setDestination(p.x, p.z, p.name, { kind: p.kind ?? 'landmark', categoryId: p.kind === 'park' ? 'parks' : 'landmarks' })
          frameRouteOrPoint(p.x, p.z)
        }
      })
      s.wmPlacesEl.append(btn)
    })
    rebuildQuickJumpSheet()
    syncRouteCard()
  }

  const clampTargetToMap = () => {
    if (!s.map) return
    const padX = s.map.spanX * 0.12, padZ = s.map.spanZ * 0.12
    s.wmCam.tCx = clamp(s.wmCam.tCx, s.map.x0 - padX, s.map.x0 + s.map.spanX + padX)
    s.wmCam.tCz = clamp(s.wmCam.tCz, s.map.z0 - padZ, s.map.z0 + s.map.spanZ + padZ)
    const maxSpan = Math.max(s.map.spanX, s.map.spanZ) * 0.65
    s.wmCam.tSpan = clamp(s.wmCam.tSpan, 110, Math.max(1800, maxSpan))
  }

  const frameRouteOrPoint = (dx: number, dz: number) => {
    const p = s.opts.player()
    const mx = (p.x + dx) * 0.5, mz = (p.z + dz) * 0.5
    const sw = s.wmStage.clientWidth || innerWidth, sh = s.wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.4, sw / Math.max(1, sh))
    const needV = Math.abs(dz - p.z) * 0.85 + 220
    const needH = (Math.abs(dx - p.x) * 0.85 + 200) / aspect
    s.wmCam.tCx = mx
    s.wmCam.tCz = mz
    s.wmCam.tSpan = clamp(Math.max(needV, needH), 260, 2800)
    s.wmCam.vx = 0; s.wmCam.vz = 0
    clampTargetToMap()
  }

  const setDestination = (x: number, z: number, name?: string, meta?: DestMeta): GpsRoute | null => {
    if (!s.map) return null
    s.waypoints = []
    s.multiRoute = null
    s.onWaypointsReorder = null
    const p = s.opts.player()
    const computed = computeRoute(s.map, p.x, p.z, x, z, name)
    // Details are kept only for a reroute to the same spot: another destination never wears the last one's.
    const same = s.destination?.x === x && s.destination.z === z
    s.destMeta = meta ?? (same ? s.destMeta : null)
    s.destination = { x, z, name: computed.destName }
    if (!s.destMeta) {
      const idx = s.searchIndex
      const nearPoi = idx?.pois.find((poi) => Math.hypot(poi.x - x, poi.z - z) < 35 && (!name || poi.name === name))
      const hood = idx ? idx.nearestNeighborhood(x, z) : (s.nearestHood(x, z) ?? '')
      if (nearPoi) {
        s.destMeta = {
          categoryId: nearPoi.categoryId,
          categoryLabel: nearPoi.categoryLabel,
          address: nearPoi.address,
          neighborhood: nearPoi.neighborhood || hood,
          isGarage: nearPoi.categoryId === 'garages',
        }
      } else {
        s.destMeta = { neighborhood: hood || 'San Francisco' }
      }
    }
    s.route = computed
    s.progress = trackRoute(s.map, computed, p.x, p.z)
    s.lastRerouteAt = performance.now()
    s.pinDropAt = s.time
    if (s.sheetState === 'dismissed' || s.sheetState === 'half') s.sheetState = 'peek'
    s.gpu.setRoute(computed)
    syncRouteCard()
    return computed
  }

  const clearDestination = () => {
    s.destination = null
    s.destMeta = null
    s.waypoints = []
    s.multiRoute = null
    s.onWaypointsReorder = null
    s.route = null
    s.progress = null
    s.sheetState = 'dismissed'
    s.gpu.setRoute(null)
    syncStopsPanel()
    syncRouteCard()
  }

  const recomputeWaypoints = (): MultiStopRoute | null => {
    if (!s.waypoints.length) {
      s.multiRoute = null
      s.destination = null
      s.route = null
      s.progress = null
      s.gpu.setRoute(null)
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const first = s.waypoints[0]
    s.destination = { x: first.x, z: first.z, name: first.name }
    const isDsStop = first.kind === 'pickup' || first.kind === 'dropoff' || first.kind === 'shop'
    s.destMeta = isDsStop
      ? {
          categoryId: 'doorsmash',
          categoryLabel: first.kind === 'dropoff' ? 'Drop-off Zone' : first.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          address: first.subtitle,
          isDoorSmash: true,
        }
      : { address: first.subtitle }
    if (s.readShiftActive() !== s.lastRenderedShift) s.rebuildCategoryPills()
    if (!s.map) {
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const p = s.opts.player()
    const mr = computeMultiStopRoute(s.map, p.x, p.z, s.waypoints)
    s.multiRoute = mr
    if (mr) {
      s.route = mr.combined
      s.destination = { x: first.x, z: first.z, name: mr.combined.destName }
      s.progress = trackRoute(s.map, mr.legs[0] ?? mr.combined, p.x, p.z)
      s.lastRerouteAt = performance.now()
      s.pinDropAt = s.time
      if (s.sheetState === 'dismissed') s.sheetState = 'peek'
      s.gpu.setRoute(mr.combined)
    }
    syncStopsPanel()
    syncRouteCard()
    return mr
  }

  const setWaypoints = (stops: readonly MapWaypoint[], wOpts?: { onReorder?: (stops: MapWaypoint[]) => void }): MultiStopRoute | null => {
    s.waypoints = stops.map((s) => ({ ...s }))
    if (wOpts && 'onReorder' in wOpts) s.onWaypointsReorder = wOpts.onReorder ?? null
    return recomputeWaypoints()
  }

  const reorderWaypoints = (fromIndex: number, toIndex: number): MultiStopRoute | null => {
    if (fromIndex < 0 || fromIndex >= s.waypoints.length || toIndex < 0 || toIndex >= s.waypoints.length || fromIndex === toIndex) {
      return s.multiRoute
    }
    const next = [...s.waypoints]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    s.waypoints = next
    const mr = recomputeWaypoints()
    s.onWaypointsReorder?.(s.waypoints.map((s) => ({ ...s })))
    return mr
  }

  const clearWaypoints = () => {
    clearDestination()
  }

  const centerOnPlayer = () => {
    if (s.entrySession && s.entryTarget) {
      s.wmCam.tCx = s.entryTarget.x
      s.wmCam.tCz = s.entryTarget.z
      s.wmCam.tSpan = clamp(s.wmCam.tSpan, 360, 820)
      s.wmCam.vx = 0; s.wmCam.vz = 0
      clampTargetToMap()
      return
    }
    const p = s.opts.player()
    s.wmCam.tCx = p.x
    s.wmCam.tCz = p.z
    s.wmCam.tSpan = clamp(s.wmCam.tSpan, 240, 1100)
    s.wmCam.vx = 0; s.wmCam.vz = 0
    clampTargetToMap()
  }

  const setMode = (mode: '2d' | '3d') => {
    s.viewMode = mode
    s.wmBtn2d.classList.toggle('on', mode === '2d')
    s.wmBtn3d.classList.toggle('on', mode === '3d')
    s.wmBtn2d.setAttribute('aria-pressed', String(mode === '2d'))
    s.wmBtn3d.setAttribute('aria-pressed', String(mode === '3d'))
    if (mode === '3d') {
      s.wmCam.tTilt = 0.84
      s.wmCam.tExtrude = 1.0
      if (s.wmCam.tSpan > 1400) s.wmCam.tSpan = 950
    } else {
      s.wmCam.tTilt = 0.002
      s.wmCam.tExtrude = 0.07
      s.wmCam.tYaw = 0
    }
  }

  const snapEntryCamera = (target: EntryPickTarget) => {
    s.viewMode = '3d'
    s.wmBtn2d.classList.remove('on')
    s.wmBtn3d.classList.add('on')
    s.wmBtn2d.setAttribute('aria-pressed', 'false')
    s.wmBtn3d.setAttribute('aria-pressed', 'true')
    s.wmCam.tCx = s.wmCam.cx = target.x
    s.wmCam.tCz = s.wmCam.cz = target.z
    s.wmCam.tYaw = s.wmCam.yaw = 0.35
    s.wmCam.tTilt = s.wmCam.tilt = 0.78
    s.wmCam.tExtrude = s.wmCam.extrude = 1.0
    s.wmCam.tSpan = s.wmCam.span = 680
    s.wmCam.vx = 0; s.wmCam.vz = 0
    s.wmCam.init = true
    clampTargetToMap()
  }

  const releaseWm = () => {
    s.gpu.release(s.wmGpu)
    s.wmOv.width = 0
    s.wmOv.height = 0
  }

  const teardownEntryDom = () => {
    s.isOpen = false
    s.entrySession = null
    s.entryTarget = null
    s.entryOpener = null
    s.wmHeld.clear()
    s.closeSearch(true)
    s.wmRoot.classList.remove('open', 'entry-pick', 'kbd-open')
    s.wmRoot.removeAttribute('data-kbd')
    s.wmRoot.setAttribute('aria-label', 'City map and GPS navigation')
    s.wmSearchCard.after(s.wmRouteCard)
    s.html.classList.remove('map-open')
    s.setModalOpen(false)
    s.wmLoading.hidden = true
    s.setCloseButtonContent('Close', actions.glyph('map', 'keyboard'))
    s.wmCloseBtn.setAttribute('aria-label', 'Close map')
    s.wmBarClose.setAttribute('aria-label', 'Close map')
    s.wmCenterBtn.title = 'Center on player'
    s.wmCenterBtn.setAttribute('aria-label', 'Center on player')
    s.wmHoverPill.hidden = true
    s.leaveInput?.(); s.leaveInput = null
    s.updateHint()
    rebuildChips()
    if (!s.diveState) s.hideTimer = setTimeout(() => { if (!s.isOpen && !s.diveState) { s.wmRoot.hidden = true; releaseWm() } }, 200)
  }

  const confirmEntryStart = (mouseClick = false) => {
    if (!s.entrySession || !s.entryTarget) return
    const session = s.entrySession
    const chosen = { ...s.entryTarget }
    const snap: MapCameraSnapshot = { cx: s.wmCam.cx, cz: s.wmCam.cz, yaw: s.wmCam.yaw, tilt: s.wmCam.tilt, span: s.wmCam.span, extrude: s.wmCam.extrude }
    teardownEntryDom()
    if (mouseClick) void s.opts.input.requestLock?.()
    session.onStart(chosen, snap)
  }

  const cancelEntry = () => {
    if (!s.entrySession) return
    const session = s.entrySession
    const opener = s.entryOpener
    teardownEntryDom()
    session.onCancel()
    opener?.focus({ preventScroll: true })
  }

  const closeEntry = () => {
    if (!s.entrySession) return
    teardownEntryDom()
  }

  const triggerFastTravel = (mouseClick = false) => {
    if (s.entrySession) {
      confirmEntryStart(mouseClick)
      return
    }
    if (s.destMeta?.friend) { s.friends?.go(s.destMeta.friend); return }
    if (!s.destination || !s.opts.onVisit) return
    const { x, z, name } = s.destination
    const snap: MapCameraSnapshot = { cx: s.wmCam.cx, cz: s.wmCam.cz, yaw: s.wmCam.yaw, tilt: s.wmCam.tilt, span: s.wmCam.span, extrude: s.wmCam.extrude }
    clearDestination()
    // Close interactive map controls cleanly (if onVisit initiates an optical dive, setDive keeps wmRoot live without a flash).
    toggle(false)
    void s.opts.onVisit(x, z, name, snap)
  }

  const handleWorldMapKey = (code: string, e: KeyboardEvent): boolean => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return false
    if (code === 'Slash' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      s.focusSearch()
      return true
    }
    if (code === 'Escape') {
      e.preventDefault()
      if (s.searchOpen || s.searchCommitted) s.closeSearch(true)
      else if (s.entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if ((actions.matches('map', code) || code === 'KeyB') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
      e.preventDefault()
      if (s.entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if (s.entrySession) {
      if ((code === 'Enter' || code === 'NumpadEnter') && !e.repeat) {
        e.preventDefault()
        if (!s.searchOpen && !s.searchCommitted) confirmEntryStart()
        return true
      }
    } else {
      if (code === 'Space' && !e.repeat && s.destination && s.opts.onVisit) {
        const focused = document.activeElement
        if (!(focused instanceof HTMLButtonElement) || focused === s.wmVisitBtn) {
          e.preventDefault()
          triggerFastTravel()
          return true
        }
      }
      if ((code === 'Backspace' || code === 'Delete') && !e.repeat) {
        if (s.destination) {
          e.preventDefault()
          clearDestination()
          s.opts.hud.notice('GPS route cleared', 2200)
        }
        return true
      }
    }
    if (code === 'Equal' || code === 'NumpadAdd') { s.wmCam.tSpan *= 0.78; clampTargetToMap(); return true }
    if (code === 'Minus' || code === 'NumpadSubtract') { s.wmCam.tSpan *= 1.28; clampTargetToMap(); return true }
    if (code === 'Digit2') { setMode('2d'); return true }
    if (code === 'Digit3') { setMode('3d'); return true }
    if (
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code) ||
      actions.matches('moveForward', code) ||
      actions.matches('moveBack', code) ||
      actions.matches('moveLeft', code) ||
      actions.matches('moveRight', code)
    ) {
      s.wmHeld.add(code)
      return true
    }
    return true
  }

  const openForEntry = (options: EntryPickOptions) => {
    if (s.hideTimer) { clearTimeout(s.hideTimer); s.hideTimer = null }
    s.diveState = null
    s.wmRoot.classList.remove('dive')
    s.html.classList.remove('map-dive')
    s.wmRoot.style.removeProperty('opacity')
    s.entrySession = options
    s.entryTarget = { ...options.initial }
    s.entryOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    s.isOpen = true
    s.openedAt = performance.now()
    s.pinDropAt = s.time
    s.html.classList.add('map-open')
    s.setModalOpen(true)
    s.wmRoot.classList.add('entry-pick')
    s.wmRoot.setAttribute('aria-label', 'Choose where to start')
    s.wmHead.prepend(s.wmRouteCard)
    s.wmRoot.hidden = false
    s.wmLoading.hidden = !!s.map
    s.wmHoverPill.hidden = true
    s.setCloseButtonContent('Back', 'Esc')
    s.wmCloseBtn.setAttribute('aria-label', 'Back to first view')
    s.wmBarClose.setAttribute('aria-label', 'Back to first view')
    s.wmCenterBtn.title = 'Center on selected spot'
    s.wmCenterBtn.setAttribute('aria-label', 'Center on selected spot')
    snapEntryCamera(s.entryTarget)
    s.closeSearch(true)
    s.updateHint()
    rebuildChips()
    if (s.categoryPillsDirty || s.readShiftActive() !== s.lastRenderedShift) s.rebuildCategoryPills()
    syncRouteCard()
    void s.wmRoot.offsetWidth
    s.wmRoot.classList.add('open')
    s.wmHeld.clear()
    s.leaveInput?.()
    s.leaveInput = s.opts.input.push({
      name: 'map',
      solid: true,
      every: true,
      key: handleWorldMapKey,
      wheel() { return true },
      use() { return true },
    })
    s.wmVisitBtn.focus({ preventScroll: true })
  }

  const toggle = (next?: boolean) => {
    if (s.entrySession) {
      if (next === false || next === undefined) cancelEntry()
      return
    }
    const want = next ?? !s.isOpen
    if (want === s.isOpen) return
    if (want && !s.opts.engaged()) return
    if (want) s.opts.onOpen?.()
    s.isOpen = want
    if (s.hideTimer) { clearTimeout(s.hideTimer); s.hideTimer = null }
    if (s.isOpen) {
      s.mapOpener = document.activeElement instanceof HTMLElement && !s.wmRoot.contains(document.activeElement) ? document.activeElement : null
      s.diveState = null
      s.wmRoot.classList.remove('dive', 'entry-pick', 'kbd-open')
      s.wmRoot.removeAttribute('data-kbd')
      s.html.classList.remove('map-dive')
      s.wmRoot.style.removeProperty('opacity')
      s.wmLoading.hidden = !!s.map
      s.openedAt = performance.now()
      s.html.classList.add('map-open')
      s.setModalOpen(true)
      s.wmRoot.hidden = false
      const p = s.opts.player()
      if (s.destination && s.route) {
        frameRouteOrPoint(s.destination.x, s.destination.z)
        if (s.sheetState === 'dismissed') s.sheetState = 'peek'
      } else {
        s.wmCam.tCx = p.x
        s.wmCam.tCz = p.z
        s.wmCam.tSpan = s.map ? clamp(Math.min(s.map.spanX, s.map.spanZ) * 0.24, 380, 1050) : 750
        s.sheetState = 'dismissed'
      }
      if (!s.wmCam.init) {
        s.wmCam.cx = s.wmCam.tCx; s.wmCam.cz = s.wmCam.tCz; s.wmCam.span = s.wmCam.tSpan
        s.wmCam.yaw = s.wmCam.tYaw; s.wmCam.tilt = s.wmCam.tTilt; s.wmCam.extrude = s.wmCam.tExtrude
        s.wmCam.init = true
      } else {
        // Snap gently close so opening feels instantaneous yet fluid.
        s.wmCam.cx = s.wmCam.cx + (s.wmCam.tCx - s.wmCam.cx) * 0.65
        s.wmCam.cz = s.wmCam.cz + (s.wmCam.tCz - s.wmCam.cz) * 0.65
        s.wmCam.span = s.wmCam.span + (s.wmCam.tSpan - s.wmCam.span) * 0.65
      }
      s.wmCam.vx = 0; s.wmCam.vz = 0
      if (s.categoryPillsDirty || s.readShiftActive() !== s.lastRenderedShift) s.rebuildCategoryPills()
      rebuildQuickJumpSheet()
      syncRouteCard()
      s.friends?.sync()
      if (isWorstData() && !s.searchOpen && !s.searchCommitted) {
        s.wmHoverPill.textContent = WORST_DATA.street
        s.wmHoverPill.hidden = false
      }
      void s.wmRoot.offsetWidth
      s.wmRoot.classList.add('open')
      s.wmHeld.clear()
      s.leaveInput = s.opts.input.push({
        name: 'map',
        solid: true,
        every: true,
        key: handleWorldMapKey,
        wheel() { return true },
        use() { return true },
      })
      s.wmRoot.focus({ preventScroll: true })
    } else {
      s.wmHeld.clear()
      s.friends?.pick(null)
      s.wmSearchInput.blur()
      s.wmHoverPill.hidden = true
      s.wmRoot.classList.remove('open', 'kbd-open')
      s.wmRoot.removeAttribute('data-kbd')
      s.wmRoot.style.removeProperty('--wm-vv-h')
      s.wmRoot.style.removeProperty('--wm-vv-top')
      s.html.classList.remove('map-open')
      s.setModalOpen(false)
      s.leaveInput?.(); s.leaveInput = null
      const restore = s.mapOpener
      s.mapOpener = null
      if (restore && restore.isConnected) restore.focus({ preventScroll: true })
      if (!s.diveState) s.hideTimer = setTimeout(() => { if (!s.isOpen && !s.diveState) { s.wmRoot.hidden = true; releaseWm() } }, 200)
    }
  }

  addEventListener('keyup', (e) => s.wmHeld.delete(e.code))
  addEventListener('blur', () => s.wmHeld.clear())

  // ── Minimap HUD click / tap to open fullscreen map ──
  s.mmRoot.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  s.mmRoot.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    toggle(true)
  })
  s.mmRoot.addEventListener('keydown', (e) => {
    if (e.code === 'Enter' || e.code === 'Space') { e.preventDefault(); toggle(true) }
  })

  // ── Toolbar buttons ──
  s.wmBtn2d.addEventListener('click', () => setMode('2d'))
  s.wmBtn3d.addEventListener('click', () => setMode('3d'))
  s.wmZoomIn.addEventListener('click', () => { s.wmCam.tSpan *= 0.72; clampTargetToMap() })
  s.wmZoomOut.addEventListener('click', () => { s.wmCam.tSpan *= 1.38; clampTargetToMap() })
  s.wmCenterBtn.addEventListener('click', () => centerOnPlayer())
  s.wmVisitBtn.addEventListener('keydown', (e) => {
    if (s.entrySession && e.repeat && e.key === 'Enter') e.preventDefault()
  })
  s.wmVisitBtn.addEventListener('click', (e) => triggerFastTravel(e.detail > 0))
  s.wmClearBtn.addEventListener('click', () => clearDestination())
  const closeWorldMap = () => { if (s.entrySession) cancelEntry(); else toggle(false) }
  s.wmCloseBtn.addEventListener('click', closeWorldMap)
  s.wmBarClose.addEventListener('click', (e) => { e.stopPropagation(); closeWorldMap() })

  // ── Fullscreen Interactive Pan / Zoom / Tilt / Pinch / Click-to-Navigate ──
  const buildWmCamera = (): MapCamera => {
    const p = s.opts.player()
    const pin = s.entrySession ? s.entryTarget : s.destination
    return {
      cx: s.wmCam.cx,
      cz: s.wmCam.cz,
      yaw: s.wmCam.yaw,
      tilt: s.wmCam.tilt,
      span: s.wmCam.span,
      style: 1,
      extrude: s.wmCam.extrude,
      targetOffsetY: 0,
      playerX: p.x,
      playerZ: p.z,
      // On the BayOS fullscreen map, draw the glowing Golden Gate Vermilion GPS route & chevrons on the crisp 2D overlay
      // canvas (`drawFullscreenOverlay`), suppressing the GPU shader's legacy neon-pink ribbon and beacon cleanly.
      routeAlong: 1e9,
      routeFadeLen: 0,
      time: s.time,
      destActive: false,
      destX: pin?.x ?? 0,
      destZ: pin?.z ?? 0,
      night: clamp(1 - s.opts.day(), 0, 1),
    }
  }

  const activePointers = new Map<number, { x: number; y: number }>()

  const handleMapClick = (clientX: number, clientY: number) => {
    if (!s.map) return
    const r = s.wmStage.getBoundingClientRect()
    const px = clientX - r.left, py = clientY - r.top
    // Click on rotated compass rose snaps North-up cleanly!
    if (s.northBtnPos && Math.hypot(px - s.northBtnPos.x, py - s.northBtnPos.y) <= s.northBtnPos.r + 6) {
      s.wmCam.tYaw = 0
      return
    }
    // If search panel is open without committed results (just browsing recents/suggested), tapping map stage collapses it cleanly.
    if (s.searchOpen && !s.searchCommitted && s.wmSearchInput.value.trim() === '') {
      s.closeSearch(false)
    }
    // Another player or the player's own car is over everything else on the map, so a tap there is theirs (#2447).
    if (s.friends?.tap(px, py)) return
    s.friends?.pick(null)
    // Check if user clicked an active search result pin or cluster badge first!
    if (s.renderedClusters.length > 0) {
      let bestCl: PinClusterItem | null = null, bestD = 24
      for (const cl of s.renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestD) { bestD = d; bestCl = cl }
      }
      if (bestCl) {
        if (bestCl.kind === 'cluster') {
          s.wmCam.tCx = bestCl.cx
          s.wmCam.tCz = bestCl.cz
          s.wmCam.tSpan = clamp(s.wmCam.span * 0.42, 130, 850)
          s.wmCam.vx = 0; s.wmCam.vz = 0
          clampTargetToMap()
        } else {
          s.selectSearchPoi(bestCl.lead.poi, false)
        }
        return
      }
    }
    // Check if user clicked near a rendered Garage / Store marker pin (24 px hit radius) for instant auto-routing!
    if (!s.entrySession && s.projectedMarkers.length > 0) {
      let pickedMarker: MapMarker | null = null, bestMd = 24
      for (const pm of s.projectedMarkers) {
        const d = Math.hypot(pm.x - px, pm.y - py)
        if (d < bestMd) { bestMd = d; pickedMarker = pm.marker }
      }
      if (pickedMarker) {
        const idx = s.getSearchIndex()
        const matched = idx.pois.find((poi) => poi.name === pickedMarker!.name && Math.hypot(poi.x - pickedMarker!.x, poi.z - pickedMarker!.z) < 40)
        const store = pickedMarker.kind === 'store', board = pickedMarker.kind === 'board'
        setDestination(pickedMarker.x, pickedMarker.z, pickedMarker.name, {
          categoryId: store ? matched?.categoryId : board ? undefined : 'garages',
          categoryLabel: store ? 'Auto Store' : board ? 'AI billboard' : 'Body Shop & Respray',
          address: matched?.address ?? '',
          neighborhood: matched?.neighborhood ?? idx.nearestNeighborhood(pickedMarker.x, pickedMarker.z),
          isGarage: !store && !board,
        })
        return
      }
    }
    // Check if user clicked near a rendered landmark pin (24 px hit radius) for crisp landmark snapping!
    let pickedPlace: MapPlace | null = null, bestD = 24
    for (const pp of s.projectedPlaces) {
      const d = Math.hypot(pp.x - px, pp.y - py)
      if (d < bestD) { bestD = d; pickedPlace = pp.place }
    }
    if (pickedPlace) {
      if (s.entrySession) {
        selectEntrySpot({ x: pickedPlace.x, z: pickedPlace.z, name: pickedPlace.name })
      } else {
        setDestination(pickedPlace.x, pickedPlace.z, pickedPlace.name, {
          kind: pickedPlace.kind,
          categoryId: pickedPlace.kind === 'park' ? 'parks' : pickedPlace.kind === 'hospital' ? 'hospitals' : 'landmarks',
          neighborhood: s.nearestHood(pickedPlace.x, pickedPlace.z) ?? 'San Francisco',
        })
      }
      return
    }
    // If clicking right on the active destination pin (within 18 px), toggle-clear it cleanly (in-game GPS only).
    if (!s.entrySession && s.destination && s.lastWmVP) {
      const dp = projectMapPoint(s.lastWmVP, s.destination.x, 1, s.destination.z, r.width, r.height)
      if (dp && Math.hypot(dp[0] - px, dp[1] - py) < 18) {
        clearDestination()
        return
      }
    }
    const ground = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
    if (!ground) return
    const [wx, wz] = ground
    // Clamp clicks inside the map area + slight shore margin.
    const cx = clamp(wx, s.map.x0, s.map.x0 + s.map.spanX)
    const cz = clamp(wz, s.map.z0, s.map.z0 + s.map.spanZ)
    if (s.entrySession) {
      const snap = snapToRoad(s.map, cx, cz, 120)
      const label = snap?.street || describeSpot(s.map, cx, cz)
      const sub = snap?.street ? describeSpot(s.map, cx, cz) : 'Custom starting spot'
      selectEntrySpot({ x: cx, z: cz, name: label, subtitle: sub !== label ? sub : 'Custom starting spot' })
    } else {
      setDestination(cx, cz)
    }
  }

  s.wmStage.addEventListener('contextmenu', (e) => e.preventDefault())

  s.wmStage.addEventListener('pointerdown', (e) => {
    e.stopPropagation()
    s.wmStage.setPointerCapture(e.pointerId)
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      s.pinch = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, cx: (a.x + b.x) * 0.5, cy: (a.y + b.y) * 0.5, span0: s.wmCam.tSpan }
      s.drag = null
      s.wmCam.vx = 0; s.wmCam.vz = 0
      return
    }
    if (activePointers.size === 1) {
      const orbit = e.button === 2 || e.shiftKey
      s.drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), moved: false, orbit }
      s.wmCam.vx = 0; s.wmCam.vz = 0
    }
  })

  s.wmStage.addEventListener('pointermove', (e) => {
    e.stopPropagation()
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

    // Two-finger pinch zoom & pan on touchscreens.
    if (s.pinch && activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1
      const cx = (a.x + b.x) * 0.5, cy = (a.y + b.y) * 0.5
      const r = s.wmStage.getBoundingClientRect()
      const ratio = s.pinch.dist / dist
      s.wmCam.tSpan = s.pinch.span0 * ratio
      const mPerPx = (s.wmCam.tSpan * 2) / Math.max(1, r.height)
      const dx = cx - s.pinch.cx, dy = cy - s.pinch.cy
      const cosY = Math.cos(s.wmCam.yaw), sinY = Math.sin(s.wmCam.yaw)
      s.wmCam.tCx -= (dx * cosY - dy * sinY) * mPerPx
      s.wmCam.tCz -= (dx * sinY + dy * cosY) * mPerPx
      s.pinch.cx = cx; s.pinch.cy = cy
      clampTargetToMap()
      return
    }

    if (s.drag && s.drag.id === e.pointerId) {
      const dx = e.clientX - s.drag.lastX, dy = e.clientY - s.drag.lastY
      if (!s.drag.moved && Math.hypot(e.clientX - s.drag.startX, e.clientY - s.drag.startY) > 6) {
        s.drag.moved = true
        s.wmStage.classList.add('dragging')
      }
      if (s.drag.moved) {
        if (s.drag.orbit) {
          s.wmCam.tYaw = wrapAngle(s.wmCam.tYaw + dx * 0.006)
          s.wmCam.tTilt = clamp(s.wmCam.tTilt - dy * 0.005, 0.002, 1.02)
          s.wmCam.tExtrude = s.wmCam.tTilt > 0.14 ? clamp((s.wmCam.tTilt - 0.1) / 0.55, 0.08, 1.0) : 0.07
          const is3d = s.wmCam.tTilt > 0.25
          if ((is3d ? '3d' : '2d') !== s.viewMode) {
            s.viewMode = is3d ? '3d' : '2d'
            s.wmBtn2d.classList.toggle('on', !is3d); s.wmBtn3d.classList.toggle('on', is3d)
          }
        } else {
          const r = s.wmStage.getBoundingClientRect()
          // Exact ground-plane drag: project previous & current cursor positions onto y=0 for 1:1 grab even in 3D!
          const camNow = buildWmCamera()
          const g0 = unprojectToGround(camNow, s.drag.lastX - r.left, s.drag.lastY - r.top, r.width, r.height)
          const g1 = unprojectToGround(camNow, e.clientX - r.left, e.clientY - r.top, r.width, r.height)
          const now = performance.now()
          const dtDrag = Math.max(0.008, (now - s.drag.lastT) / 1000)
          if (g0 && g1) {
            const moveX = clamp(g0[0] - g1[0], -s.wmCam.span * 1.2, s.wmCam.span * 1.2)
            const moveZ = clamp(g0[1] - g1[1], -s.wmCam.span * 1.2, s.wmCam.span * 1.2)
            s.wmCam.tCx += moveX; s.wmCam.tCz += moveZ
            s.wmCam.cx += moveX; s.wmCam.cz += moveZ
            s.wmCam.vx = s.wmCam.vx * 0.55 + (moveX / dtDrag) * 0.45
            s.wmCam.vz = s.wmCam.vz * 0.55 + (moveZ / dtDrag) * 0.45
          }
          s.drag.lastT = now
          clampTargetToMap()
        }
      }
      s.drag.lastX = e.clientX; s.drag.lastY = e.clientY
      return
    }

    // Hover feedback (throttled to ~20 Hz): highlight search pins/clusters or landmarks and show subtle hover pill.
    if (e.pointerType === 'mouse' && s.map && performance.now() - s.lastHoverAt > 45) {
      s.lastHoverAt = performance.now()
      const r = s.wmStage.getBoundingClientRect()
      const px = e.clientX - r.left, py = e.clientY - r.top
      let hitCl: PinClusterItem | null = null, bestCl = 22
      for (const cl of s.renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestCl) { bestCl = d; hitCl = cl }
      }
      s.hoveredCluster = hitCl
      const mark = s.friends?.under(px, py)
      if (mark) {
        s.hoveredPlace = null
        s.hoveredSearchPoiId = null
        s.wmStage.style.cursor = 'pointer'
        s.hoveredText = mark.by === null ? 'Your car · Click to route' : `${mark.name} · Click to route or go to them`
      } else if (hitCl) {
        s.hoveredPlace = null
        s.hoveredSearchPoiId = hitCl.kind === 'single' ? hitCl.lead.poi.id : null
        s.wmStage.style.cursor = 'pointer'
        s.hoveredText = hitCl.kind === 'cluster'
          ? `${hitCl.lead.poi.name} +${hitCl.count - 1} more · Click to zoom in`
          : `${hitCl.lead.poi.name} · ${hitCl.lead.poi.categoryLabel}`
      } else {
        s.hoveredSearchPoiId = null
        let hit: MapPlace | null = null, best = 24
        for (const pp of s.projectedPlaces) {
          const d = Math.hypot(pp.x - px, pp.y - py)
          if (d < best) { best = d; hit = pp.place }
        }
        s.hoveredPlace = hit
        if (hit) {
          s.wmStage.style.cursor = 'pointer'
          s.hoveredText = s.entrySession ? hit.name : `${hit.name} · Click to route`
        } else {
          const g = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
          if (g && g[0] >= s.map.x0 && g[0] <= s.map.x0 + s.map.spanX && g[1] >= s.map.z0 && g[1] <= s.map.z0 + s.map.spanZ) {
            const snap = s.entrySession
              ? snapToRoad(s.map, g[0], g[1], 90)
              : (() => { const p = s.opts.player(); return snapTargetRoad(s.map, p.x, p.z, g[0], g[1], 90) })()
            s.wmStage.style.cursor = snap || !s.entrySession ? 'pointer' : ''
            s.hoveredText = snap?.street
              ? (s.entrySession ? snap.street : `${snap.street} · Click to set waypoint`)
              : (s.entrySession ? '' : describeSpot(s.map, g[0], g[1]))
          } else {
            s.wmStage.style.cursor = ''
            s.hoveredText = ''
          }
        }
      }
      if (s.hoveredText && !s.searchOpen && !s.searchCommitted) {
        s.wmHoverPill.textContent = s.hoveredText
        s.wmHoverPill.hidden = false
      } else {
        s.wmHoverPill.hidden = true
      }
    }
  })

  const endPointer = (e: PointerEvent) => {
    activePointers.delete(e.pointerId)
    if (activePointers.size < 2) s.pinch = null
    if (s.drag && s.drag.id === e.pointerId) {
      const wasMoved = s.drag.moved, wasOrbit = s.drag.orbit
      s.drag = null
      s.wmStage.classList.remove('dragging')
      if (!wasMoved && !wasOrbit && e.button === 0) handleMapClick(e.clientX, e.clientY)
      else if (!wasMoved && e.button === 2 && s.destination) clearDestination()
    }
  }
  s.wmStage.addEventListener('pointerup', endPointer)
  s.wmStage.addEventListener('pointercancel', endPointer)

  s.wmStage.addEventListener('wheel', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const r = s.wmStage.getBoundingClientRect()
    const px = e.clientX - r.left, py = e.clientY - r.top
    const camBefore = buildWmCamera()
    const before = unprojectToGround(camBefore, px, py, r.width, r.height)
    const factor = Math.pow(1.0018, clamp(e.deltaY, -240, 240))
    const nextSpan = clamp(s.wmCam.tSpan * factor, 110, Math.max(1800, s.map ? Math.max(s.map.spanX, s.map.spanZ) * 0.65 : 4000))
    s.wmCam.tSpan = nextSpan
    if (before) {
      const camAfter: MapCamera = { ...camBefore, span: nextSpan }
      const after = unprojectToGround(camAfter, px, py, r.width, r.height)
      if (after) {
        s.wmCam.tCx += before[0] - after[0]
        s.wmCam.tCz += before[1] - after[1]
      }
    }
    clampTargetToMap()
  }, { passive: false })

  return {
    stopColor, syncStopsPanel, rebuildQuickJumpSheet, syncSheetVisibility, setSheetState,
    syncRouteCard, selectEntrySpot, rebuildChips, clampTargetToMap, frameRouteOrPoint,
    setDestination, clearDestination, recomputeWaypoints, setWaypoints, reorderWaypoints,
    clearWaypoints, centerOnPlayer, setMode, snapEntryCamera, releaseWm, cancelEntry,
    closeEntry, openForEntry, toggle, closeWorldMap, handleWorldMapKey, buildWmCamera,
  }
}
