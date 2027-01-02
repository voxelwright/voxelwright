// 2D Canvas overlay renderers for the corner minimap, fullscreen BayOS map, and dive transition.
import { projectMapPoint, type MapCamera } from "../map-gpu.ts"
import { formatDistance } from "../gps.ts"
import { generalStreet, isWorstData, WORST_DATA } from "../hud-shell.ts"
import { clusterSearchPins, drawPinGlyph, getCategory, type PinClusterItem, type SearchResultItem } from "../map-search.ts"
import { BAYOS_MAP_TOKENS, chevronsOnSegment, formatCompactDistance } from "../world-map-ui.ts"
import type { MapPlace } from "../nav-data.ts"
import type { MapDiveState, MapMarker } from "./types.ts"
import { PIN_REACH, type MapTarget, type PickBox } from "./pick.ts"
import { clamp, drawMarkers, rayOnRoundedRect, wrapAngle } from "./helpers.ts"
import { cornerSpot, drawAway, drawMyCar, drawPerson, mapName, markTurn, PASSIVE_MARK, placeNames, type Box, type Keep, type Named } from "./people.ts"
import type { MapShared } from "./state.ts"

/** Friends' names on the full map, and half a mark there. */
const NAME_FONT = '700 12.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif', NAME_H = 21, MARK_R = 10

export function createMapOverlays(s: MapShared) {
  /** Where the other players and the player's own car are on the corner map (#2447): at their place, or on the rim the way they are. The car is drawn here, under the player's own mark. */
  const drawCornerMarks = (ctx: CanvasRenderingContext2D, vp: Float32Array, cam: MapCamera, w: number, h: number, pad: number, px: number, py: number, radius: number, keeps: Keep[]) => {
    s.cornerMarks.length = 0
    const people = s.opts.people?.(), car = s.opts.myCar?.() ?? null
    if (!people?.length && !car) return
    const small = w < 130, r = small ? 6.2 : 7.6, inset = 5, me = { x: cam.playerX, z: cam.playerZ }
    const project = (x: number, z: number) => projectMapPoint(vp, x, 1, z, w, h)
    if (people) for (const who of people) {
      const at = cornerSpot(project, who.x, who.z, me, px, py, cam.yaw, w, h, inset, radius, keeps, r)
      if (at.rim) keeps.push({ x: at.x, y: at.y, r })
      s.cornerMarks.push({ by: who.by, ...at, turn: markTurn(who.yaw, cam.yaw) })
    }
    if (car) {
      const at = cornerSpot(project, car.x, car.z, me, px, py, cam.yaw, w, h, inset, radius, keeps, r), turn = markTurn(car.yaw, cam.yaw)
      s.cornerMarks.push({ by: null, ...at, turn })
      drawMyCar(ctx, at.x + pad, at.y + pad, small ? 5.8 : 6.8, turn, '#5eead4', at.rim ? at.out : null)
    }
  }
  /** The other players' marks, over the player's own: someone a street away stands half under it, and it is their arrow that is looked for. */
  const drawCornerPeople = (ctx: CanvasRenderingContext2D, w: number, pad: number) => {
    const people = s.opts.people?.(), r = w < 130 ? 6.2 : 7.6
    if (people) for (let i = 0; i < people.length; i++) {
      const { colour, riding, passive } = people[i], m = s.cornerMarks[i]
      if (!m) break
      ctx.globalAlpha = passive ? PASSIVE_MARK : 1
      if (m.rim) drawAway(ctx, m.x + pad, m.y + pad, r, m.out, colour, riding)
      else drawPerson(ctx, m.x + pad, m.y + pad, r, m.turn, colour, riding)
    }
    ctx.globalAlpha = 1
  }

  /** Which side of its mark each name was written last, so that it stays there while there is room. */
  const nameSides = new Map<string | null, number>()
  /** Finds the marks and their names' places on the full map, before the map's own names are: those keep off them (`used`). */
  const layFullMarks = (ctx: CanvasRenderingContext2D, vp: Float32Array, cam: MapCamera, w: number, h: number, used: [number, number, number, number][]) => {
    s.fullMarks.length = 0
    if (s.entrySession) return
    const people = s.opts.people?.(), car = s.opts.myCar?.() ?? null
    if (!people?.length && !car) return
    ctx.font = NAME_FONT
    const named: Named[] = [], who: { by: string | null; name: string }[] = []
    const add = (by: string | null, name: string, x: number, z: number) => {
      const p = projectMapPoint(vp, x, 1.5, z, w, h)
      if (!p || p[0] < -MARK_R || p[1] < -MARK_R || p[0] > w + MARK_R || p[1] > h + MARK_R) return
      named.push({ x: p[0], y: p[1], r: MARK_R, tw: ctx.measureText(name).width + 14, th: NAME_H, side: nameSides.get(by) })
      who.push({ by, name })
    }
    if (people) for (const o of people) add(o.by, mapName(o.name), o.x, o.z)
    if (car) add(null, 'Your car', car.x, car.z)
    const own = projectMapPoint(vp, cam.playerX, 2, cam.playerZ, w, h), taken: Box[] = used.map((b): Box => b)
    if (own) taken.push([own[0] - 14, own[1] - 14, own[0] + 14, own[1] + 14])
    const placed = placeNames(named, w, h, taken)
    if (nameSides.size > 256) nameSides.clear()
    placed.forEach(({ box, side }, i) => {
      const { x, y } = named[i]
      nameSides.set(who[i].by, side)
      s.fullMarks.push({ ...who[i], x, y, box })
      used.push([x - MARK_R, y - MARK_R, x + MARK_R, y + MARK_R], [box[0] - 2, box[1] - 2, box[2] + 2, box[3] + 2])
    })
  }
  const drawFullMarks = (ctx: CanvasRenderingContext2D, cam: MapCamera) => {
    if (!s.fullMarks.length) return
    const people = s.opts.people?.() ?? [], car = s.opts.myCar?.() ?? null
    ctx.save()
    const colour = (by: string | null) => people.find((p) => p.by === by)?.colour ?? BAYOS_MAP_TOKENS.ink
    for (const m of s.fullMarks) {
      const chosen = m.by !== null && (m.by === s.friends?.picked || m.by === s.destMeta?.friend)
      if (chosen) {
        ctx.beginPath(); ctx.arc(m.x, m.y, MARK_R + 8, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(16, 21, 25, 0.5)'; ctx.fill()
        ctx.lineWidth = 2.4; ctx.strokeStyle = colour(m.by); ctx.stroke()
      }
    }
    for (const m of s.fullMarks) {
      const p = m.by === null ? null : people.find((o) => o.by === m.by)
      ctx.globalAlpha = p?.passive ? PASSIVE_MARK : 1
      if (p) drawPerson(ctx, m.x, m.y, MARK_R, markTurn(p.yaw, cam.yaw), p.colour, p.riding)
      else if (car) drawMyCar(ctx, m.x, m.y, MARK_R - 0.5, markTurn(car.yaw, cam.yaw), BAYOS_MAP_TOKENS.accent, null)
    }
    ctx.globalAlpha = 1
    ctx.font = NAME_FONT
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const { by, name, box: [x0, y0, x1, y1] } of s.fullMarks) {
      ctx.beginPath(); ctx.roundRect(x0, y0, x1 - x0, y1 - y0, 6)
      ctx.fillStyle = 'rgba(18, 18, 21, 0.92)'; ctx.fill()
      ctx.lineWidth = 1.5; ctx.strokeStyle = by === null ? 'rgba(244, 241, 234, 0.4)' : colour(by); ctx.stroke()
      ctx.fillStyle = BAYOS_MAP_TOKENS.ink
      ctx.fillText(name, x0 + 7, (y0 + y1) / 2 + 0.5)
    }
    ctx.restore()
    for (const mark of s.fullMarks) s.drawn.push({ target: { kind: 'mark', mark }, pin: { x: mark.x, y: mark.y, r: MARK_R, reach: PIN_REACH }, name: mark.box })
  }

  const drawMinimapOverlay = (vp: Float32Array, cam: MapCamera, playerYaw: number, speedGlow: number, driftGlow: number, cssWArg?: number, cssHArg?: number) => {
    const cssW = cssWArg ?? (s.mmClip.clientWidth || (s.carPlayDocked ? 244 : 0))
    const cssH = cssHArg ?? (s.mmClip.clientHeight || (s.carPlayDocked ? 150 : 0))
    if (cssW < 10 || cssH < 10) return
    const pad = cssW < 130 ? 5 : 6
    const ovW = cssW + pad * 2, ovH = cssH + pad * 2
    // Backing pixels follow the HUD zoom too (#1184): clientWidth is in the minimap's own unzoomed px.
    const dpr = Math.min(2.5, (devicePixelRatio || 1) * s.mmZoom)
    const pw = Math.round(ovW * dpr), ph = Math.round(ovH * dpr)
    if (s.mmOv.width !== pw || s.mmOv.height !== ph) { s.mmOv.width = pw; s.mmOv.height = ph }

    const ctx = s.mmCtx
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, s.mmOv.width, s.mmOv.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const radius = cssW < 130 ? 6 : 7
    const [nx0, ny0] = rayOnRoundedRect(cssW * 0.5, cssH * 0.5, -Math.sin(cam.yaw), -Math.cos(cam.yaw), cssW, cssH, radius)
    const nr = cssW < 130 ? 5.8 : 6.8
    const inset = nr + 1.5
    const nx = clamp(nx0, inset, cssW - inset), ny = clamp(ny0, inset, cssH - inset)
    if (s.opts.layer) {
      const a = projectMapPoint(vp, cam.playerX, 0, cam.playerZ, cssW, cssH), b = projectMapPoint(vp, cam.playerX + 10, 0, cam.playerZ, cssW, cssH)
      const pxPerMetre = a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) / 10 : 1
      const clipR = cssW < 130 ? 3.5 : 4
      ctx.save()
      ctx.translate(pad, pad)
      ctx.beginPath()
      ctx.roundRect(0, 0, cssW, cssH, clipR)
      ctx.clip()
      try {
        s.opts.layer(ctx, {
          project: (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), pxPerMetre, bounds: null,
          width: cssW, height: cssH, yaw: cam.yaw,
          northX: nx, northY: ny,
          label(text, x, y) {
            const font = 'bold 10px system-ui, sans-serif'
            if (!s.glyphs.draw(ctx, text, font, '#f4f1ea', x + pad, y + pad, dpr)) {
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
    const marked = s.opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), cssW, cssH, cssW < 130 ? 7 : 8.5, true, false)
    const pProj = projectMapPoint(vp, cam.playerX, 0.8, cam.playerZ, cssW, cssH)
    const px = pProj ? clamp(pProj[0], 14, cssW - 14) : cssW * 0.5
    const py = pProj ? clamp(pProj[1], 14, cssH - 14) : cssH * 0.68

    const navPill = !s.carPlayDocked && s.destination && s.route ? (() => {
      const rem = s.progress ? s.progress.remainingM : s.route.totalM
      const distStr = formatDistance(rem)
      const sub = cssW >= 156 ? (s.destination.name.length > 16 ? `${s.destination.name.slice(0, 15)}…` : s.destination.name) : ''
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

    /** What the marks on the rim keep off: the compass, the distance pill, the destination's own mark there. */
    const keeps: Keep[] = [{ x: nx, y: ny, r: nr }]
    if (navPill) for (let x = navPill.x; x <= navPill.x + navPill.w; x += 8) keeps.push({ x, y: navPill.y + navPill.h / 2, r: navPill.h / 2 })

    // 1. Active destination: in-frame pin OR terracotta border pip gliding smoothly around the bezel rim.
    // (Another player is their own mark, below.)
    if (s.destination && !s.destMeta?.friend) {
      const dProj = projectMapPoint(vp, s.destination.x, 1.0, s.destination.z, cssW, cssH)
      const inFrame = dProj && dProj[0] > 8 && dProj[0] < cssW - 8 && dProj[1] > 8 && dProj[1] < cssH - 8
      if (inFrame && dProj) {
        const dx = dProj[0] + pad, dy = dProj[1] + pad
        const pulse = (s.time * 1.1) % 1
        ctx.save()
        if (!s.reducedMotion.matches && s.html.dataset.vxMotion !== 'reduce') {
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
        const bearing = Math.atan2(s.destination.x - cam.playerX, -(s.destination.z - cam.playerZ)) - cam.yaw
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
        keeps.push({ x: bx, y: by, r: 6 })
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
    if (s.waypoints.length > 1) {
      for (let i = 1; i < s.waypoints.length; i++) {
        const st = s.waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.0, st.z, cssW, cssH)
        if (!sp || sp[0] < 6 || sp[0] > cssW - 6 || sp[1] < 6 || sp[1] > cssH - 6) continue
        ctx.save()
        ctx.beginPath()
        ctx.arc(sp[0] + pad, sp[1] + pad, 6, 0, Math.PI * 2)
        ctx.fillStyle = s.stopColor(st.kind, st.accent)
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
      if (!s.glyphs.draw(ctx, 'N', nFont, '#ede7dc', nx + pad, ny + pad + 0.5, dpr)) {
        ctx.fillStyle = '#ede7dc'
        ctx.font = nFont
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText('N', nx + pad, ny + pad + 0.5)
      }
      ctx.restore()
    }

    // 2b. The other players and the player's own car (#2447).
    drawCornerMarks(ctx, vp, cam, cssW, cssH, pad, px, py, radius, keeps)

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

        if (!s.reducedMotion.matches && s.html.dataset.vxMotion !== 'reduce') {
          const pulseFreq = 1.15 + speedGlow * 0.75 + driftGlow * 0.55
          const pT = (s.time * pulseFreq) % 1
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

    drawCornerPeople(ctx, cssW, pad)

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
    const cssW = s.wmStage.clientWidth, cssH = s.wmStage.clientHeight
    if (cssW < 10 || cssH < 10 || !s.map) return
    const dpr = Math.min(s.coarse.matches ? 1.5 : 2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (s.wmOv.width !== pw || s.wmOv.height !== ph) { s.wmOv.width = pw; s.wmOv.height = ph }

    const ctx = s.wmCtx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)
    s.drawn.length = 0

    // Simple screen-space bounding-box occupancy list to keep labels 100% crisp and collision-free.
    // Pre-seed with floating UI chrome cards AND the active destination/entry pin tag so labels never collide with them!
    const used: [number, number, number, number][] = []
    const stageR = s.wmStage.getBoundingClientRect()
    let leftChromeRight = 14
    for (const el of s.wmRoot.querySelectorAll<HTMLElement>('.wm-search, .wm-route-card, .wm-friend-card, .wm-qj-pill, .wm-tools, .wm-close-wrap, .wm-dock, .wm-search-here')) {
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
    layFullMarks(ctx, vp, cam, cssW, cssH, used)
    const activePinForOcc = s.entrySession ? s.entryTarget : (s.destination && s.route && !s.destMeta?.friend ? s.destination : null)
    if (activePinForOcc) {
      const dp = projectMapPoint(vp, activePinForOcc.x, 1.5, activePinForOcc.z, cssW, cssH)
      if (dp) {
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
        const rem = !s.entrySession && s.route ? (s.progress ? s.progress.remainingM : s.route.totalM) : 0
        const tag = s.entrySession ? activePinForOcc.name : `${activePinForOcc.name} · ${formatDistance(rem)}`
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

    const hasSearchPins = s.searchCommitted && s.searchResults.length > 0

    // Pre-compute search clusters & reserve their pin + label occupancy BEFORE street labels so search pins always stay readable!
    s.renderedClusters = []
    // (The clusters are made anew each frame, so the one pointed at is known by its first place.)
    const pointedAt = (cl: PinClusterItem) => s.hoveredCluster?.kind === cl.kind && s.hoveredCluster.lead.poi.id === cl.lead.poi.id
    let searchDots: { x: number; y: number; color: string }[] = []
    const searchLabelPlacements: { cl: PinClusterItem; label: string; sub: string; lx: number; ly: number; box: PickBox; show: boolean }[] = []
    if (hasSearchPins) {
      const visProj: { item: SearchResultItem; x: number; y: number }[] = []
      const elev = cam.extrude > 0.3 ? 12 : 2
      const bottomLimit = cssW <= 680 ? cssH * 0.57 : cssH - 42
      for (const item of s.searchResults) {
        const pr = projectMapPoint(vp, item.poi.x, elev, item.poi.z, cssW, cssH)
        if (!pr) continue
        if (pr[0] < Math.max(18, leftChromeRight) || pr[0] > cssW - 18 || pr[1] < 54 || pr[1] > bottomLimit) continue
        visProj.push({ item, x: pr[0], y: pr[1] })
      }
      const resCl = clusterSearchPins(visProj, 38, 52)
      s.renderedClusters = resCl.items
      searchDots = resCl.dots
      // Reserve pin circles first, then claim label boxes in priority order
      for (const cl of s.renderedClusters) {
        const r = cl.kind === 'cluster' ? 15 : 13
        used.push([cl.x - r, cl.y - r, cl.x + r, cl.y + r])
      }
      ctx.font = '700 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
      for (const cl of s.renderedClusters) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === s.selectedSearchPoiId || s.destination?.name === poi.name)
        const isHov = pointedAt(cl) || (cl.kind === 'single' && poi.id === s.hoveredSearchPoiId)
        // (Its name keeps its place when it is pointed at, though the pin grows.)
        const r = cl.kind === 'cluster' ? 14 : isSel ? 14.5 : 12
        const label = poi.name.length > 22 ? `${poi.name.slice(0, 21)}…` : poi.name
        const sub = cl.kind === 'cluster' ? `+${cl.count - 1} more` : ''
        const tw = Math.max(ctx.measureText(label).width, sub ? ctx.measureText(sub).width : 0)
        const lx = cl.x + r + 6
        const ly = sub ? cl.y - 5.5 : cl.y
        const boxH = sub ? 26 : 16
        const box: PickBox = [lx - 2, ly - 9, lx + tw + 4, ly - 9 + boxH]
        const show = isSel || fits(...box) || isHov
        searchLabelPlacements.push({ cl, label, sub, lx, ly, box, show })
      }
    }

    // 0. Glowing animated Golden Gate Vermilion (#FF5533) GPS route line + travelling directional chevrons (#1340).
    if (!s.entrySession && s.route && s.route.points.length >= 4) {
      const pts = s.route.points
      const cum = s.route.cum
      const nv = pts.length >> 1
      const startAlong = s.progress ? Math.max(0, s.progress.alongM - 2) : 0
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
        const reduce = s.reducedMotion.matches || s.html.dataset.vxMotion === 'reduce'
        const spacing = 64
        const phase = reduce ? 0 : (s.time * 42) % spacing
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
    if (cam.span < 1050 && s.streetLabels.length > 0) {
      ctx.save()
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineJoin = 'round'
      let drawn = 0
      for (const lbl of s.streetLabels) {
        if (cam.span > 620 && lbl.tier < 2) continue
        const pM = projectMapPoint(vp, lbl.mx, 0.5, lbl.mz, cssW, cssH)
        if (!pM || pM[0] < 40 || pM[0] > cssW - 40 || pM[1] < 80 || pM[1] > cssH - 96) continue
        const pA = projectMapPoint(vp, lbl.ax, 0.5, lbl.az, cssW, cssH)
        const pB = projectMapPoint(vp, lbl.bx, 0.5, lbl.bz, cssW, cssH)
        if (!pA || !pB) continue
        const segPx = Math.hypot(pB[0] - pA[0], pB[1] - pA[1])
        if (segPx < 36) continue
        const tw = ctx.measureText(lbl.name).width + 10
        if (!fits(pM[0] - tw * 0.5, pM[1] - 9, pM[0] + tw * 0.5, pM[1] + 9)) continue
        let ang = Math.atan2(pB[1] - pA[1], pB[0] - pA[0])
        if (ang > Math.PI * 0.5) ang -= Math.PI
        if (ang < -Math.PI * 0.5) ang += Math.PI
        ctx.save()
        ctx.translate(pM[0], pM[1])
        ctx.rotate(ang)
        ctx.lineWidth = 3.2
        ctx.strokeStyle = cam.night > 0.5 ? 'rgba(12, 18, 26, 0.88)' : 'rgba(245, 247, 250, 0.92)'
        ctx.strokeText(lbl.name, 0, 0)
        ctx.fillStyle = cam.night > 0.5 ? 'rgba(222, 232, 242, 0.92)' : 'rgba(28, 36, 46, 0.9)'
        ctx.fillText(lbl.name, 0, 0)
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
    for (const p of s.map.places) {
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
    /** The landmark that is the chosen place: the tag over its pin is then its name. */
    let chosenPlace: MapPlace | null = null
    ctx.save()
    ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const p of s.featuredPlaces) {
      const elev = cam.extrude > 0.3 ? 18 : 2
      const pr = projectMapPoint(vp, p.x, elev, p.z, cssW, cssH)
      if (!pr || pr[0] < 14 || pr[0] > cssW - 14 || pr[1] < 60 || pr[1] > cssH - 76) continue
      const activePin = s.entrySession ? s.entryTarget : s.destination
      const isDest = activePin?.name === p.name
      const isHover = s.hoveredPlace === p
      if (hasSearchPins && !isDest && !isHover) continue
      if (isDest) chosenPlace = p
      let pin = { x: pr[0], y: pr[1], r: isDest ? 6 : 4.8, reach: PIN_REACH }, name: PickBox | null = null
      const tw = ctx.measureText(p.name).width
      const pillW = tw + (p.kind === 'park' ? 28 : 23), pillH = 22
      const bx = pr[0] - 8, by = (p.kind === 'park' ? pr[1] - 11 : pr[1]) - pillH * 0.5
      // (Its room is taken whether it is pointed at or not, or a name it keeps hidden would come up over it, under the pointer.)
      const showLabel = isDest || fits(bx, by, bx + pillW, by + pillH) || isHover
      // Signal Green (#2EE578) park pin badge or calm warm-bone landmark dot
      if (p.kind === 'park' && !isDest) {
        const prR = isHover ? 11 : 9.5
        pin = { ...pin, y: pr[1] - 11.5, r: 10.3 }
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
        name = [lx - 4, ly - 10, lx + tw + 6, ly + 10]
        ctx.roundRect(lx - 4, ly - 10, tw + 10, 20, 6)
        ctx.fill()
        ctx.strokeStyle = isHover ? 'rgba(255, 85, 51, 0.55)' : 'rgba(244, 241, 234, 0.14)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fillText(p.name, lx + 1, ly + 0.5)
      }
      s.drawn.push({ target: { kind: 'place', place: p }, pin, name })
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
        const aTop = (pointedAt(a.cl) || a.cl.lead.poi.id === s.selectedSearchPoiId || a.cl.lead.poi.id === s.hoveredSearchPoiId) ? 1 : 0
        const bTop = (pointedAt(b.cl) || b.cl.lead.poi.id === s.selectedSearchPoiId || b.cl.lead.poi.id === s.hoveredSearchPoiId) ? 1 : 0
        return aTop - bTop
      })

      ctx.lineJoin = 'round'
      for (const { cl, label, sub, lx, ly, box, show } of ordered) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === s.selectedSearchPoiId || s.destination?.name === poi.name)
        const isHov = pointedAt(cl) || (cl.kind === 'single' && poi.id === s.hoveredSearchPoiId)
        const r = cl.kind === 'cluster' ? (isHov ? 15 : 13.5) : (isHov || isSel ? 14 : 11.5)

        // Semantic BayOS halo & pin fill (Amber Garages, Signal Green Parks, Vermilion DoorSmash/selected)
        const isGaragePin = poi.categoryId === 'garages'
        const isParkPin = poi.categoryId === 'parks'
        const isDsPin = s.searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash'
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

        s.drawn.push({ target: { kind: 'result', cluster: cl }, pin: { x: cl.x, y: cl.y, r: cl.kind === 'cluster' ? 14.5 : isSel ? 15 : 12.5, reach: PIN_REACH }, name: show ? box : null })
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

    const marked = s.entrySession ? null : s.opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1.5, z, cssW, cssH), cssW, cssH, 11, false, true, s.drawn)

    // 4. Golden Gate Vermilion (#FF5533) player heading arrow with soft Vermilion halo (#1340)
    if (!s.entrySession) {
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

    // 4b. The other players and the player's own car, with their names (#2447).
    drawFullMarks(ctx, cam)

    // 5. Active Golden Gate Vermilion (#FF5533) GPS Destination Pin (or Entry Start Pin) + Drop Ripple + Floating Tag
    const pinTarget = s.entrySession ? s.entryTarget : (s.destination && s.route && !s.destMeta?.friend ? s.destination : null)
    if (pinTarget) {
      const dProj = projectMapPoint(vp, pinTarget.x, 1.5, pinTarget.z, cssW, cssH)
      if (dProj) {
        const dx = dProj[0], dy = dProj[1]
        ctx.save()
        const age = s.time - s.pinDropAt
        if (age >= 0 && age < 0.85 && !s.reducedMotion.matches && s.html.dataset.vxMotion !== 'reduce') {
          const k = age / 0.85
          ctx.beginPath()
          ctx.arc(dx, dy, 8 + k * 32, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(255, 85, 51, ${(1 - k) * 0.85})`
          ctx.lineWidth = 2.2 * (1 - k * 0.5)
          ctx.stroke()
        }
        const bounce = age >= 0 && age < 0.35 && !s.reducedMotion.matches && s.html.dataset.vxMotion !== 'reduce'
          ? -Math.sin((age / 0.35) * Math.PI) * 9 : 0
        ctx.translate(dx, dy + bounce)
        ctx.shadowColor = 'rgba(255, 85, 51, 0.52)'
        ctx.shadowBlur = 12
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.bezierCurveTo(-11, -12, -13, -24, 0, -28)
        ctx.bezierCurveTo(13, -24, 11, -12, 0, 0)
        ctx.closePath()
        ctx.fillStyle = s.destMeta?.isGarage ? BAYOS_MAP_TOKENS.amber : BAYOS_MAP_TOKENS.accent
        ctx.fill()
        ctx.lineWidth = 2
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.shadowBlur = 0
        ctx.beginPath()
        ctx.arc(0, -17.5, 4, 0, Math.PI * 2)
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fill()

        const rem = !s.entrySession && s.route ? (s.progress ? s.progress.remainingM : s.route.totalM) : 0
        const tag = s.entrySession ? pinTarget.name : `${pinTarget.name} · ${formatCompactDistance(rem)}`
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
        const foot = dy + bounce, top = foot - 56, own = !chosenPlace && !s.entrySession
        const target: MapTarget = chosenPlace ? { kind: 'place', place: chosenPlace } : { kind: 'chosen' }
        // (The pin of a free point is a drop: its head, and its point, which is a circle of its own here.)
        s.drawn.push({ target, pin: own ? { x: dx, y: foot - 18, r: 10.5, reach: 18 } : null, name: [dx - tw * 0.5, top, dx + tw * 0.5, top + 23] })
        if (own) s.drawn.push({ target, pin: { x: dx, y: foot - 4, r: 5, reach: 18 }, name: null })
      }
    }

    // 5b. Additional numbered multi-stop waypoint pins on fullscreen map (#2, #3, ...)
    if (!s.entrySession && s.waypoints.length > 1) {
      for (let i = 1; i < s.waypoints.length; i++) {
        const st = s.waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.5, st.z, cssW, cssH)
        if (!sp || sp[0] < -24 || sp[0] > cssW + 24 || sp[1] < -24 || sp[1] > cssH + 24) continue
        const col = s.stopColor(st.kind, st.accent)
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
      s.drawn.push({ target: { kind: 'north' }, pin: { x: cx, y: cy, r: r + 6, reach: 0 }, name: null })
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
    }
  }

  const drawDiveOverlay = (vp: Float32Array, state: MapDiveState) => {
    const cssW = s.wmStage.clientWidth, cssH = s.wmStage.clientHeight
    if (cssW < 10 || cssH < 10) return
    const dpr = Math.min(s.coarse.matches ? 1.5 : 2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (s.wmOv.width !== pw || s.wmOv.height !== ph) { s.wmOv.width = pw; s.wmOv.height = ph }
    const ctx = s.wmCtx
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
    const pulse = (s.time * 1.6) % 1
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

  return { drawMinimapOverlay, drawFullscreenOverlay, drawDiveOverlay }
}
