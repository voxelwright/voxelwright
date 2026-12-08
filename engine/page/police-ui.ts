// Police HUD (5-star wanted indicator, status/cooldown/bust bar, compact health bar, Busted/Wasted banner),
// minimap police & vision-cone layer, and the "Fixer" in-game phone app for clearing wanted level or routing
// to the nearest respray garage.
//
// Strictly erasable TypeScript. Pure helpers (`drawPoliceMapLayer`, `derivePoliceHud`) run in Node without DOM.
import type { PhoneApp } from './phone.ts'
import { MAX_STARS, type PoliceMapSnapshot, type PoliceSnapshot } from './police.ts'
import { COP_FLASH_HZ, copFlash, RACE_MAP_COLORS, type RaceMapContext, type RaceMapTransform } from './racing/race-minimap.ts'

// ── Pure HUD Derivation ──────────────────────────────────────────────────────────────────────────────────────────

export interface PoliceHudView {
  visible: boolean
  showStars: boolean
  stars: number
  phase: PoliceSnapshot['phase']
  statusLabel: string
  statusTone: 'wanted' | 'evading' | 'searching' | 'busted' | 'fixer' | 'clear'
  showBar: boolean
  barProgress: number
  barTone: 'evading' | 'cooldown' | 'busted' | 'fixer'
  showHealth: boolean
  healthPct: number
  healthTone: 'ok' | 'warn' | 'low'
  hint: string
  banner: 'none' | 'busted' | 'wasted'
  bannerTitle: string
  bannerSub: string
  hitFlash: number
}

export function derivePoliceHud(s: PoliceSnapshot): PoliceHudView {
  const wanted = s.stars > 0 && s.phase !== 'clear'
  const showStars = wanted && s.phase !== 'busted' && s.phase !== 'wasted'
  const damaged = s.health < s.maxHealth
  const showHealth = (damaged || (wanted && (s.officers > 0 || s.stars >= 2))) && s.phase !== 'busted' && s.phase !== 'wasted'
  const banner: PoliceHudView['banner'] = s.phase === 'busted' ? 'busted' : s.phase === 'wasted' ? 'wasted' : 'none'

  let statusLabel = ''
  let statusTone: PoliceHudView['statusTone'] = 'clear'
  if (s.fixerDialing) {
    statusLabel = 'FIXER CLEARING'
    statusTone = 'fixer'
  } else if (s.barKind === 'busted') {
    statusLabel = 'BUSTED'
    statusTone = 'busted'
  } else if (s.phase === 'wanted') {
    statusLabel = s.stars >= 4 ? 'SWAT PURSUIT' : 'WANTED'
    statusTone = 'wanted'
  } else if (s.phase === 'evading') {
    statusLabel = s.vehicleSwappedUnseen ? 'NEW CAR · EVADING' : 'EVADING'
    statusTone = 'evading'
  } else if (s.phase === 'searching') {
    statusLabel = s.layingLowIndoors ? 'LAYING LOW' : s.vehicleSwappedUnseen ? 'UNRECOGNIZED' : 'SEARCHING'
    statusTone = 'searching'
  }

  let hint = ''
  if (showStars) {
    if (s.barKind === 'busted') hint = 'Move now to escape arrest!'
    else if (s.fixerDialing) hint = 'Hold tight — scrubbing SFPD dispatch...'
    else if (s.phase === 'searching') hint = 'Stay outside red/blue cones · Respray at a garage'
    else if (s.stars <= 4) hint = 'Break sight · Respray at a garage · Phone → Fixer'
    else hint = 'Break sight or respray at a garage'
  }

  const healthPct = Math.max(0, Math.min(100, Math.round((s.health / Math.max(1, s.maxHealth)) * 100)))
  const healthTone: PoliceHudView['healthTone'] = healthPct <= 30 ? 'low' : healthPct <= 60 ? 'warn' : 'ok'

  return {
    visible: showStars || showHealth || banner !== 'none' || s.hitFlash > 0.02,
    showStars,
    stars: s.stars,
    phase: s.phase,
    statusLabel,
    statusTone,
    showBar: showStars && s.barKind !== 'none',
    barProgress: Math.max(0, Math.min(1, s.barProgress)),
    barTone: s.barKind === 'none' ? 'evading' : s.barKind,
    showHealth,
    healthPct,
    healthTone,
    hint,
    banner,
    bannerTitle: banner === 'busted' ? 'BUSTED' : banner === 'wasted' ? 'WASTED' : '',
    bannerSub: banner === 'busted' ? 'Released at SFPD Precinct · Wanted cleared' : banner === 'wasted' ? 'Recovered nearby · Wanted cleared' : '',
    hitFlash: Math.max(0, Math.min(1, s.hitFlash)),
  }
}

// ── Minimap Layer (Pure Canvas2D) ────────────────────────────────────────────────────────────────────────────────

export interface PoliceMapDrawn {
  cruisers: number
  officers: number
  cones: number
  searchRing: boolean
}

/** Draws all free-roam police units as highlighted blue dots, plus FOV cones and search ring only when wanted. */
export function drawPoliceMapLayer(ctx: RaceMapContext, map: RaceMapTransform, snap: PoliceMapSnapshot): PoliceMapDrawn {
  const drawn: PoliceMapDrawn = { cruisers: 0, officers: 0, cones: 0, searchRing: false }
  if (snap.phase === 'clear' && snap.units.length === 0) return drawn

  const C = RACE_MAP_COLORS
  const unit = Math.max(1, Math.min(2, map.pxPerMetre * 4))
  const showCones = snap.stars > 0 && (snap.phase === 'wanted' || snap.phase === 'evading' || snap.phase === 'searching')
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.setLineDash([])

  // 1. Search perimeter ring around last-known position while searching.
  if (snap.searchCenter && snap.searchRadiusM > 0) {
    const cxy = map.project(snap.searchCenter[0], snap.searchCenter[1])
    if (cxy) {
      const rPx = Math.max(10, snap.searchRadiusM * map.pxPerMetre)
      const pulse = Math.floor(Math.max(0, snap.time) * COP_FLASH_HZ) % 2 === 0
      ctx.save()
      ctx.setLineDash([5, 4])
      ctx.beginPath()
      ctx.arc(cxy[0], cxy[1], rPx, 0, Math.PI * 2)
      ctx.fillStyle = pulse ? 'rgba(255, 59, 74, 0.08)' : 'rgba(59, 123, 255, 0.09)'
      ctx.fill()
      ctx.strokeStyle = pulse ? C.copRed : C.copBlue
      ctx.globalAlpha = 0.65
      ctx.lineWidth = 1.6
      ctx.stroke()
      ctx.restore()
      drawn.searchRing = true
    }
  }

  // 2. Vision FOV cones (ONLY when wanted), drawn underneath the unit dots.
  if (showCones) {
    for (const u of snap.units) {
      if (u.rangeM <= 0 || u.fov <= 0) continue
      const xy = map.project(u.x, u.z)
      const ahead = map.project(u.x + Math.sin(u.yaw), u.z - Math.cos(u.yaw))
      if (!xy || !ahead) continue
      const [x, y] = xy
      const reach = Math.max(4, u.rangeM * map.pxPerMetre)
      const flash = copFlash(snap.time, u.alert)
      const coneColor = flash === 'red' ? C.copRed : C.copBlue
      const heading = Math.atan2(ahead[0] - x, -(ahead[1] - y))

      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(heading)
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.arc(0, 0, reach, -Math.PI / 2 - u.fov / 2, -Math.PI / 2 + u.fov / 2)
      ctx.closePath()
      ctx.fillStyle = u.alert ? C.copRed : coneColor
      ctx.globalAlpha = u.alert ? 0.28 : 0.14
      ctx.fill()
      ctx.globalAlpha = 0.52
      ctx.strokeStyle = coneColor
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.restore()
      drawn.cones++
    }
  }

  // 3. All police units (cruisers & foot officers) highlighted with crisp blue dots.
  for (const u of snap.units) {
    const xy = map.project(u.x, u.z)
    if (!xy) continue
    const [x, y] = xy
    const r = (u.kind === 'cruiser' ? 4.4 : 3.2) * unit

    ctx.save()
    ctx.beginPath()
    ctx.arc(x, y, r + 2.2, 0, Math.PI * 2)
    ctx.fillStyle = C.copBlue
    ctx.globalAlpha = 0.28
    ctx.fill()

    ctx.globalAlpha = 1
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = C.copBlue
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = u.kind === 'cruiser' ? 1.5 : 1.2
    ctx.stroke()
    ctx.restore()

    if (u.kind === 'cruiser') drawn.cruisers++
    else drawn.officers++
  }

  ctx.restore()
  return drawn
}

// ── DOM Police HUD ───────────────────────────────────────────────────────────────────────────────────────────────

const STYLE_ID = 'police-hud-style'
const STYLE = /* css */ `
.police-hud, .police-hud * { box-sizing: border-box; }
.police-hud {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 9;
  font: 600 12px/1.15 "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  user-select: none;
  -webkit-user-select: none;
}
.police-hud[hidden] { display: none !important; }
html.first .police-hud, html.racing .police-hud, html.map-open .police-hud { display: none !important; }

.police-hud .ph-stack {
  position: fixed;
  top: calc(max(14px, env(safe-area-inset-top)) + 48px);
  right: max(14px, env(safe-area-inset-right));
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.police-hud .ph-wanted {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  padding: 8px 11px;
  min-width: 158px;
  border-radius: 7px;
  background: rgba(16, 21, 27, 0.84);
  border: 1px solid rgba(158, 176, 188, 0.24);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}
.police-hud .ph-wanted[hidden] { display: none !important; }

.police-hud .ph-stars {
  display: flex;
  align-items: center;
  gap: 5px;
}
.police-hud .ph-star {
  width: 19px;
  height: 19px;
  fill: rgba(255, 255, 255, 0.14);
  stroke: rgba(255, 255, 255, 0.28);
  stroke-width: 1.2;
  transition: fill 0.14s ease, filter 0.14s ease;
}
.police-hud .ph-star.on {
  fill: #f6f9fc;
  stroke: #ffffff;
  filter: drop-shadow(0 0 6px rgba(255, 74, 94, 0.72));
}
.police-hud .ph-wanted[data-tone="wanted"] .ph-star.on {
  animation: ph-siren-star 0.55s steps(2) infinite;
}
.police-hud .ph-wanted[data-tone="evading"] .ph-star.on {
  animation: ph-evade-star 0.85s ease-in-out infinite;
}
.police-hud .ph-wanted[data-tone="searching"] .ph-star.on {
  fill: #7cb6ff;
  stroke: #b5d6ff;
  filter: drop-shadow(0 0 6px rgba(77, 141, 255, 0.65));
  animation: ph-search-star 1.2s ease-in-out infinite;
}
.police-hud .ph-wanted[data-tone="busted"] .ph-star.on {
  fill: #ff4d5e;
  stroke: #ffb2ba;
  animation: ph-siren-star 0.26s steps(2) infinite;
}
.police-hud .ph-wanted[data-tone="fixer"] .ph-star.on {
  fill: #6ef7e6;
  stroke: #c4fff7;
}

.police-hud .ph-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  gap: 10px;
}
.police-hud .ph-status {
  font-size: 10.5px;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #f0f4f8;
}
.police-hud .ph-wanted[data-tone="wanted"] .ph-status { color: #ff6b78; }
.police-hud .ph-wanted[data-tone="evading"] .ph-status { color: #ffd166; }
.police-hud .ph-wanted[data-tone="searching"] .ph-status { color: #7cb6ff; }
.police-hud .ph-wanted[data-tone="busted"] .ph-status { color: #ff4d5e; }
.police-hud .ph-wanted[data-tone="fixer"] .ph-status { color: #6ef7e6; }

.police-hud .ph-bar {
  width: 100%;
  height: 5px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
.police-hud .ph-bar[hidden] { display: none !important; }
.police-hud .ph-bar-fill {
  display: block;
  height: 100%;
  width: calc(var(--p, 0) * 100%);
  border-radius: 3px;
  background: linear-gradient(90deg, #4d8dff, #ff4d5e);
  transition: width 80ms linear;
}
.police-hud .ph-bar[data-kind="cooldown"] .ph-bar-fill { background: linear-gradient(90deg, #4d8dff, #6ef7e6); }
.police-hud .ph-bar[data-kind="evading"] .ph-bar-fill { background: linear-gradient(90deg, #ffd166, #ff8f5a); }
.police-hud .ph-bar[data-kind="busted"] .ph-bar-fill { background: #ff3b4a; }
.police-hud .ph-bar[data-kind="fixer"] .ph-bar-fill { background: #6ef7e6; }

.police-hud .ph-hint {
  font-size: 10px;
  font-weight: 500;
  color: rgba(226, 236, 244, 0.72);
  text-align: right;
  max-width: 240px;
}

.police-hud .ph-health {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 9px;
  border-radius: 6px;
  background: rgba(16, 21, 27, 0.8);
  border: 1px solid rgba(158, 176, 188, 0.22);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.36);
}
.police-hud .ph-health[hidden] { display: none !important; }
.police-hud .ph-health-lbl {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: rgba(232, 238, 242, 0.85);
}
.police-hud .ph-health-track {
  width: 92px;
  height: 6px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
}
.police-hud .ph-health-fill {
  display: block;
  height: 100%;
  width: calc(var(--hp, 100) * 1%);
  background: #4cff9a;
  transition: width 90ms linear, background-color 140ms ease;
}
.police-hud .ph-health[data-tone="warn"] .ph-health-fill { background: #ffd166; }
.police-hud .ph-health[data-tone="low"] .ph-health-fill { background: #ff4d5e; }

.police-hud .ph-flash {
  position: fixed;
  inset: 0;
  opacity: 0;
  background: radial-gradient(ellipse 68% 68% at 50% 50%, transparent 45%, rgba(220, 26, 42, 0.65) 100%);
  transition: opacity 70ms linear;
}

.police-hud .ph-banner {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: radial-gradient(ellipse 75% 65% at 50% 50%, rgba(10, 14, 22, 0.72), rgba(10, 14, 22, 0.38));
}
.police-hud .ph-banner[hidden] { display: none !important; }
.police-hud .ph-banner-title {
  font-size: clamp(46px, 9vmin, 88px);
  font-weight: 900;
  letter-spacing: 0.14em;
  line-height: 1;
  text-shadow: 0 6px 26px rgba(0, 0, 0, 0.7);
}
.police-hud .ph-banner[data-kind="busted"] .ph-banner-title {
  color: #6ab0ff;
  text-shadow: 0 0 28px rgba(77, 141, 255, 0.75), 0 6px 24px rgba(0, 0, 0, 0.75);
}
.police-hud .ph-banner[data-kind="wasted"] .ph-banner-title {
  color: #ff4d5e;
  text-shadow: 0 0 28px rgba(255, 59, 74, 0.75), 0 6px 24px rgba(0, 0, 0, 0.75);
}
.police-hud .ph-banner-sub {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: rgba(240, 245, 250, 0.9);
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(14, 18, 26, 0.76);
  border: 1px solid rgba(255, 255, 255, 0.14);
}

#minimap.police-wanted {
  box-shadow: 0 0 0 2px rgba(255, 59, 74, 0.85), 0 0 16px rgba(59, 123, 255, 0.55), 0 8px 22px rgba(0, 0, 0, 0.5) !important;
  animation: ph-mm-siren 0.65s steps(2) infinite;
}
#minimap.police-searching {
  box-shadow: 0 0 0 1.5px rgba(77, 141, 255, 0.75), 0 8px 22px rgba(0, 0, 0, 0.5) !important;
}

@keyframes ph-siren-star {
  0% { fill: #ff4d5e; stroke: #ffd4d8; filter: drop-shadow(0 0 7px rgba(255, 59, 74, 0.85)); }
  50% { fill: #4d8dff; stroke: #cfe1ff; filter: drop-shadow(0 0 7px rgba(77, 141, 255, 0.85)); }
}
@keyframes ph-evade-star {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
@keyframes ph-search-star {
  0%, 100% { opacity: 0.9; }
  50% { opacity: 0.3; }
}
@keyframes ph-mm-siren {
  0% { box-shadow: 0 0 0 2px rgba(255, 59, 74, 0.9), 0 0 18px rgba(255, 59, 74, 0.45), 0 8px 22px rgba(0, 0, 0, 0.5); }
  50% { box-shadow: 0 0 0 2px rgba(77, 141, 255, 0.9), 0 0 18px rgba(77, 141, 255, 0.45), 0 8px 22px rgba(0, 0, 0, 0.5); }
}
@media (prefers-reduced-motion: reduce) {
  .police-hud *, #minimap.police-wanted { animation: none !important; transition: none !important; }
}
@media (max-width: 640px) {
  .police-hud .ph-stack { top: calc(max(14px, env(safe-area-inset-top)) + 56px); }
  .police-hud .ph-wanted { min-width: 138px; padding: 6px 9px; }
  .police-hud .ph-star { width: 16px; height: 16px; }
  .police-hud .ph-hint { display: none; }
}
`

const STAR_PATH = 'M12 2.2l2.85 5.78 6.38.93-4.62 4.5 1.09 6.35L12 16.77l-5.7 2.99 1.09-6.35-4.62-4.5 6.38-.93z'

export interface PoliceHud {
  update(snap: PoliceSnapshot): void
  destroy(): void
}

export function createPoliceHud(mount: HTMLElement): PoliceHud {
  const doc = mount.ownerDocument ?? document
  if (!doc.getElementById(STYLE_ID)) {
    const st = doc.createElement('style')
    st.id = STYLE_ID
    st.textContent = STYLE
    doc.head.append(st)
  }

  const root = doc.createElement('div')
  root.className = 'police-hud'
  root.setAttribute('role', 'status')
  root.setAttribute('aria-live', 'polite')
  root.hidden = true

  const flashEl = doc.createElement('div')
  flashEl.className = 'ph-flash'

  const stack = doc.createElement('div')
  stack.className = 'ph-stack'

  const wantedCard = doc.createElement('div')
  wantedCard.className = 'ph-wanted'
  wantedCard.hidden = true

  const starsRow = doc.createElement('div')
  starsRow.className = 'ph-stars'
  const starEls: SVGSVGElement[] = []
  const SVG_NS = 'http://www.w3.org/2000/svg'
  for (let i = 0; i < MAX_STARS; i++) {
    const svg = doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('class', 'ph-star')
    const p = doc.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', STAR_PATH)
    svg.append(p)
    starsRow.append(svg)
    starEls.push(svg)
  }

  const statusRow = doc.createElement('div')
  statusRow.className = 'ph-row'
  const statusEl = doc.createElement('span')
  statusEl.className = 'ph-status'
  statusRow.append(statusEl)

  const barEl = doc.createElement('div')
  barEl.className = 'ph-bar'
  barEl.hidden = true
  const barFill = doc.createElement('i')
  barFill.className = 'ph-bar-fill'
  barEl.append(barFill)

  const hintEl = doc.createElement('div')
  hintEl.className = 'ph-hint'

  wantedCard.append(starsRow, statusRow, barEl, hintEl)

  const healthCard = doc.createElement('div')
  healthCard.className = 'ph-health'
  healthCard.hidden = true
  const hpLbl = doc.createElement('span')
  hpLbl.className = 'ph-health-lbl'
  hpLbl.textContent = 'HP'
  const hpTrack = doc.createElement('div')
  hpTrack.className = 'ph-health-track'
  const hpFill = doc.createElement('i')
  hpFill.className = 'ph-health-fill'
  hpTrack.append(hpFill)
  healthCard.append(hpLbl, hpTrack)

  stack.append(wantedCard, healthCard)

  const bannerEl = doc.createElement('div')
  bannerEl.className = 'ph-banner'
  bannerEl.hidden = true
  const bannerTitle = doc.createElement('div')
  bannerTitle.className = 'ph-banner-title'
  const bannerSub = doc.createElement('div')
  bannerSub.className = 'ph-banner-sub'
  bannerEl.append(bannerTitle, bannerSub)

  root.append(flashEl, stack, bannerEl)
  mount.append(root)

  let lastMmClass = ''

  return {
    update(snap) {
      const v = derivePoliceHud(snap)
      if (root.hidden !== !v.visible) root.hidden = !v.visible

      // Update minimap siren bezel classes cleanly.
      const mmClass = snap.phase === 'wanted' || snap.phase === 'evading' ? 'police-wanted' : snap.phase === 'searching' ? 'police-searching' : ''
      if (mmClass !== lastMmClass) {
        const mm = doc.getElementById('minimap')
        if (mm) {
          mm.classList.toggle('police-wanted', mmClass === 'police-wanted')
          mm.classList.toggle('police-searching', mmClass === 'police-searching')
        }
        lastMmClass = mmClass
      }

      if (!v.visible) return

      flashEl.style.opacity = v.hitFlash > 0.01 ? v.hitFlash.toFixed(3) : '0'

      if (wantedCard.hidden !== !v.showStars) wantedCard.hidden = !v.showStars
      if (v.showStars) {
        wantedCard.dataset.tone = v.statusTone
        for (let i = 0; i < starEls.length; i++) {
          const on = i < v.stars
          if (starEls[i].classList.contains('on') !== on) starEls[i].classList.toggle('on', on)
        }
        if (statusEl.textContent !== v.statusLabel) statusEl.textContent = v.statusLabel
        if (barEl.hidden !== !v.showBar) barEl.hidden = !v.showBar
        if (v.showBar) {
          barEl.dataset.kind = v.barTone
          barFill.style.setProperty('--p', v.barProgress.toFixed(3))
        }
        if (hintEl.textContent !== v.hint) hintEl.textContent = v.hint
      }

      if (healthCard.hidden !== !v.showHealth) healthCard.hidden = !v.showHealth
      if (v.showHealth) {
        healthCard.dataset.tone = v.healthTone
        hpFill.style.setProperty('--hp', String(v.healthPct))
      }

      const showBanner = v.banner !== 'none'
      if (bannerEl.hidden !== !showBanner) bannerEl.hidden = !showBanner
      if (showBanner) {
        bannerEl.dataset.kind = v.banner
        if (bannerTitle.textContent !== v.bannerTitle) bannerTitle.textContent = v.bannerTitle
        if (bannerSub.textContent !== v.bannerSub) bannerSub.textContent = v.bannerSub
      }
    },
    destroy() {
      const mm = doc.getElementById('minimap')
      if (mm) mm.classList.remove('police-wanted', 'police-searching')
      root.remove()
    },
  }
}

// ── Fixer Phone App (Clear Wanted / Nearest Respray Garage / Surrender) ──────────────────────────────────────────

export interface FixerAppHooks {
  snapshot(): PoliceSnapshot
  callFixer(): { ok: boolean; reason: string }
  routeNearestGarage(): Promise<{ ok: boolean; name?: string }>
  surrender(): boolean
}

export function createFixerApp(hooks: FixerAppHooks): PhoneApp {
  return {
    id: 'fixer',
    name: 'Fixer',
    accent: 'linear-gradient(145deg,#1f2d42,#101621)',
    order: 25,
    iconSvg:
      '<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><path d="M16 4l9 4v7.5c0 5.6-3.8 10.2-9 12.5-5.2-2.3-9-6.9-9-12.5V8l9-4z" fill="#4d8dff"/><path d="M16 9.5l1.6 3.3 3.6.5-2.6 2.5.6 3.6L16 17.7l-3.2 1.7.6-3.6-2.6-2.5 3.6-.5z" fill="#eef5ff"/></svg>',
    mount(container) {
      container.innerHTML = `
        <div class="fixer-app">
          <header><i aria-hidden="true">★</i><h2>SFPD Fixer</h2></header>
          <main>
            <section class="fx-card">
              <div class="fx-label">Wanted status</div>
              <div class="fx-stars" aria-live="polite">CLEAR</div>
              <div class="fx-meta"></div>
            </section>
            <button type="button" class="fx-btn fx-primary" data-act="clear">
              <span>Call Fixer · Clear Wanted</span><b>→</b>
            </button>
            <button type="button" class="fx-btn" data-act="garage">
              <span>GPS to Nearest Garage (Respray)</span><b>→</b>
            </button>
            <button type="button" class="fx-btn fx-danger" data-act="surrender">
              <span>Surrender to SFPD</span><b>×</b>
            </button>
            <output class="fx-out" aria-live="polite"></output>
            <p class="fx-note">Ways to lose heat: break line of sight until search ends, swap vehicles out of sight, respray at any garage, or call the Fixer (1★–4★).</p>
          </main>
        </div>
        <style>
          .fixer-app { flex:1; min-height:0; overflow:auto; color:#edf2f7; background:#121720; font:500 13px/1.35 system-ui,sans-serif; }
          .fixer-app * { box-sizing:border-box; }
          .fixer-app header { height:44px; display:flex; align-items:center; gap:9px; padding:0 16px; background:#0f141c; border-bottom:1px solid #263244; }
          .fixer-app header i { color:#6ef7e6; font-style:normal; font-size:18px; }
          .fixer-app h2 { margin:0; font:700 12px/1 system-ui,sans-serif; letter-spacing:.18em; text-transform:uppercase; }
          .fixer-app main { padding:14px 16px; display:grid; gap:10px; }
          .fx-card { padding:12px 14px; border-radius:8px; background:#18202c; border:1px solid #2b384c; display:grid; gap:4px; }
          .fx-label { font:700 10px/1.2 system-ui,sans-serif; letter-spacing:.14em; text-transform:uppercase; color:#8fa4bc; }
          .fx-stars { font:800 20px/1.2 system-ui,sans-serif; letter-spacing:.08em; color:#6ef7e6; }
          .fx-stars.hot { color:#ff6b78; }
          .fx-meta { font-size:12px; color:#b5c5d6; }
          .fx-btn { width:100%; min-height:44px; border-radius:6px; border:1px solid #304056; background:#1b2432; color:#edf2f7; display:flex; align-items:center; justify-content:space-between; padding:0 13px; font:650 13px/1.1 system-ui,sans-serif; cursor:pointer; }
          .fx-btn.fx-primary { background:linear-gradient(115deg,#356de0,#254ea8); border-color:#5b94ff; color:#ffffff; }
          .fx-btn.fx-danger { background:#27191e; border-color:#68333e; color:#ff9aa4; }
          .fx-btn:disabled { opacity:.48; cursor:default; }
          .fx-out { display:block; min-height:16px; font-size:12px; color:#8ceee2; }
          .fx-note { margin:2px 0 0; font-size:11.5px; color:#8fa4bc; line-height:1.45; }
        </style>`

      const starsEl = container.querySelector<HTMLElement>('.fx-stars')!
      const metaEl = container.querySelector<HTMLElement>('.fx-meta')!
      const clearBtn = container.querySelector<HTMLButtonElement>('[data-act="clear"]')!
      const garageBtn = container.querySelector<HTMLButtonElement>('[data-act="garage"]')!
      const surrenderBtn = container.querySelector<HTMLButtonElement>('[data-act="surrender"]')!
      const outEl = container.querySelector<HTMLOutputElement>('.fx-out')!

      const refresh = () => {
        const s = hooks.snapshot()
        const wanted = s.stars > 0 && s.phase !== 'clear'
        starsEl.textContent = wanted ? '★'.repeat(s.stars) + '☆'.repeat(MAX_STARS - s.stars) : 'ALL CLEAR'
        starsEl.classList.toggle('hot', wanted)
        metaEl.textContent = wanted
          ? `${s.phase.toUpperCase()} · ${s.cruisers} cruiser${s.cruisers === 1 ? '' : 's'} · ${s.officers} officer${s.officers === 1 ? '' : 's'}`
          : 'No active SFPD dispatch'
        clearBtn.disabled = !s.fixerReady
        clearBtn.querySelector('span')!.textContent = s.fixerDialing
          ? 'Clearing dispatch records…'
          : s.fixerCooldown > 0
            ? `Fixer busy (${s.fixerCooldown}s)`
            : s.stars > 4
              ? 'Too hot at 5★ (Respray or Evade)'
              : 'Call Fixer · Clear Wanted'
        surrenderBtn.disabled = !wanted || s.phase === 'busted' || s.phase === 'wasted'
      }

      clearBtn.onclick = () => {
        const res = hooks.callFixer()
        outEl.textContent = res.reason
        refresh()
      }
      garageBtn.onclick = async () => {
        outEl.textContent = 'Finding nearest respray garage...'
        const res = await hooks.routeNearestGarage()
        outEl.textContent = res.ok ? `GPS routed to ${res.name ?? 'nearest garage'}.` : 'Map not ready yet.'
      }
      surrenderBtn.onclick = () => {
        if (hooks.surrender()) outEl.textContent = 'Surrendering to SFPD...'
        refresh()
      }

      refresh()
      return { onShow: refresh, onTick: refresh }
    },
  }
}
