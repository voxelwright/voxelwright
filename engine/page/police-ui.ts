// Police HUD (5-star wanted indicator, status/cooldown/bust bar, compact health bar, Busted banner),
// minimap police & vision-cone layer, and the "Fixer" in-game phone app for clearing wanted level or routing
// to the nearest respray garage.
//
// Strictly erasable TypeScript. Pure helpers (`drawPoliceMapLayer`, `derivePoliceHud`) run in Node without DOM.
import { createHealthVisibility } from './hud-shell.ts'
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
  banner: 'none' | 'busted'
  bannerTitle: string
  bannerSub: string
  hitFlash: number
}

export function derivePoliceHud(s: PoliceSnapshot): PoliceHudView {
  const wanted = s.stars > 0 && s.phase !== 'clear'
  const showStars = wanted && s.phase !== 'busted'
  const showHealth = s.phase !== 'busted'
  const banner: PoliceHudView['banner'] = s.phase === 'busted' ? 'busted' : 'none'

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
    bannerTitle: banner === 'busted' ? 'BUSTED' : '',
    bannerSub: banner === 'busted' ? 'Returning to a police station' : '',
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
const HEALTH_SEGMENTS = 10
const STYLE = /* css */ `
.police-hud, .police-hud * { box-sizing: border-box; }
.police-hud {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 9;
  font: 600 12px/1.15 var(--vx-font, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif);
  user-select: none;
  -webkit-user-select: none;
}
.police-hud[hidden] { display: none !important; }
html.first .police-hud,
html.racing .police-hud,
html.map-open .police-hud,
html.workbench .police-hud,
html.garage-work .police-hud,
html.entry-going .police-hud,
html.arriving .police-hud { display: none !important; }

html.drawer .police-hud .ph-stack,
html.choosing .police-hud .ph-stack,
html[data-hud="quiet"].away .police-hud .ph-stack,
html[data-phone-dock="corner"] .police-hud .ph-stack,
html:has(#ask.open, #radio-picker[open], #realm.open, #realm .egg-line:not([hidden])) .police-hud .ph-stack {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
@media (pointer: coarse) {
  html.phone-open .police-hud .ph-stack {
    opacity: 0 !important;
    visibility: hidden !important;
    pointer-events: none !important;
  }
}

.police-hud .ph-stack {
  position: fixed;
  inset: 0;
  pointer-events: none;
}

/* ── Compact Voxelmorphism 2.0 Wanted Stars Strip (stars only, machined bezel + recessed LED well) ── */
.police-hud .ph-wanted {
  position: fixed;
  top: calc(max(18px, env(safe-area-inset-top) + 14px) + 46px);
  right: max(14px, env(safe-area-inset-right));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 3px 4px;
  border-radius: 5px;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  border: 1px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30));
  box-shadow:
    0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset,
    0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset,
    0 6px 16px rgb(0 0 0 / 0.44);
  backdrop-filter: var(--vx-hw-blur, none);
  -webkit-backdrop-filter: var(--vx-hw-blur, none);
}
.police-hud .ph-wanted[hidden] { display: none !important; }

.police-hud .ph-stars {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  gap: 5px;
  padding: 2.5px 5px;
  border-radius: 3px;
  background: #0a0d11;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.86) inset, 0 0 0 1px rgb(255 255 255 / 0.05);
}
.police-hud .ph-star {
  display: block;
  flex: none;
  width: 15px;
  height: 15px;
  /* An unlit star is a dark recessed socket; a lit one a glowing Golden Gate Vermilion LED (#1329). */
  fill: #1d2127;
  stroke: rgb(0 0 0 / 0.55);
  stroke-width: 0.6px;
  transition: fill 0.14s ease, opacity 0.14s ease;
}
.police-hud .ph-star.on {
  fill: var(--vx-vermilion, #ff4f24);
  filter: drop-shadow(0 0 2.5px var(--vx-vermilion-glow, rgb(255 79 36 / 0.55)));
}
/* (The state is said by how the lit stars behave, never by another colour: wanted holds steady, evading blinks,
   searching breathes, busted flashes fast.) */
.police-hud .ph-wanted[data-tone="evading"] .ph-star.on {
  animation: ph-evade-star 0.85s ease-in-out infinite;
}
.police-hud .ph-wanted[data-tone="searching"] .ph-star.on {
  animation: ph-search-star 1.2s ease-in-out infinite;
}
.police-hud .ph-wanted[data-tone="busted"] .ph-star.on {
  animation: ph-evade-star 0.26s steps(2) infinite;
}
.police-hud .ph-wanted[data-tone="fixer"] .ph-star.on {
  fill: var(--vx-hw-amber, #ffbe66);
  filter: drop-shadow(0 0 2.5px var(--vx-hw-amber-glow, rgb(255 179 71 / 0.5)));
}

/* ── Health meter: shown only while it matters (#1329). By touch it docks under the minimap; on the desk it is the slim
   top-left capsule set below. ── */
.police-hud .ph-health {
  position: fixed;
  left: max(18px, env(safe-area-inset-left));
  bottom: max(18px, env(safe-area-inset-bottom));
  width: var(--mm-w, min(188px, calc(calc(100vw / var(--hud-scale, 1)) - 250px)));
  height: 16px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2.5px 4px;
  border-radius: 5px;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  border: 1px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30));
  box-shadow:
    0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset,
    0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset,
    0 6px 16px rgb(0 0 0 / 0.44);
  backdrop-filter: var(--vx-hw-blur, none);
  -webkit-backdrop-filter: var(--vx-hw-blur, none);
}
.police-hud .ph-health[hidden] { display: none !important; }
.police-hud .ph-health-ic {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 9px;
  height: 9px;
  color: var(--vx-hw-ink, #e2ebf0);
}
.police-hud .ph-health[data-tone="warn"] .ph-health-ic { color: var(--vx-hw-amber, #ffbe66); }
.police-hud .ph-health[data-tone="low"] .ph-health-ic {
  color: var(--vx-hw-stop, #e84f40);
  animation: ph-low-hp 0.8s ease-in-out infinite;
}
.police-hud .ph-health-track {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 2px;
  padding: 1.5px;
  border-radius: 2.5px;
  background: #0a0d11;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.86) inset;
}
.police-hud .ph-health-seg {
  position: relative;
  display: block;
  height: 100%;
  border-radius: 1px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}
.police-hud .ph-health-seg > i {
  display: block;
  height: 100%;
  width: calc(var(--seg, 1) * 100%);
  border-radius: 1px;
  background: var(--vx-hw-go, #36d977);
  box-shadow: 0 0 4px rgb(54 217 119 / 0.45);
  transition: width 80ms linear, background-color 140ms ease;
}
.police-hud .ph-health[data-tone="warn"] .ph-health-seg > i {
  background: var(--vx-hw-amber, #ffbe66);
  box-shadow: 0 0 4px rgb(255 190 102 / 0.45);
}
.police-hud .ph-health[data-tone="low"] .ph-health-seg > i {
  background: var(--vx-hw-stop, #e84f40);
  box-shadow: 0 0 5px rgb(232 79 64 / 0.58);
}

/* ── Mobile Portrait & Landscape: unified top-left status stack (#minimap -> Health -> Stars), zero top-right overlap ── */
@media (pointer: coarse) {
  .police-hud .ph-health {
    bottom: auto;
    left: max(14px, calc(env(safe-area-inset-left, 0px) + 14px));
    height: 15px;
    padding: 2px 3.5px;
    border-radius: 4.5px;
    gap: 3px;
  }
  .police-hud .ph-health-track { gap: 1.5px; padding: 1.5px; }
  .police-hud .ph-wanted {
    right: auto;
    left: max(14px, calc(env(safe-area-inset-left, 0px) + 14px));
    padding: 2.5px 3px;
    border-radius: 4.5px;
  }
  .police-hud .ph-stars { gap: 3px; padding: 2px 4px; }
  .police-hud .ph-star { width: 13px; height: 13px; }
}
@media (pointer: coarse) and (orientation: portrait) {
  .police-hud .ph-health {
    top: calc(env(safe-area-inset-top, 0px) + 86px);
    width: 104px;
  }
  .police-hud .ph-wanted {
    top: calc(env(safe-area-inset-top, 0px) + 105px);
    width: 104px;
  }
}
@media (pointer: coarse) and (orientation: landscape) {
  .police-hud .ph-health {
    top: calc(env(safe-area-inset-top, 0px) + 88px);
    width: 110px;
  }
  .police-hud .ph-wanted {
    top: calc(env(safe-area-inset-top, 0px) + 107px);
    width: 110px;
  }
  /* When YouTube mini-player replaces #minimap top-left in landscape, step clear beside it. */
  html:has([data-panel="radio-yt"]:not([hidden])) .police-hud .ph-health {
    left: calc(max(12px, env(safe-area-inset-left, 0px)) + 236px);
    top: calc(env(safe-area-inset-top, 0px) + 14px);
  }
  html:has([data-panel="radio-yt"]:not([hidden])) .police-hud .ph-wanted {
    left: calc(max(12px, env(safe-area-inset-left, 0px)) + 236px);
    top: calc(env(safe-area-inset-top, 0px) + 33px);
  }
  html.driving:has([data-panel="radio-yt"]:not([hidden])) .police-hud .ph-health {
    left: calc(max(12px, env(safe-area-inset-left, 0px)) + 228px);
    top: calc(env(safe-area-inset-top, 0px) + 72px);
  }
  html.driving:has([data-panel="radio-yt"]:not([hidden])) .police-hud .ph-wanted {
    left: calc(max(12px, env(safe-area-inset-left, 0px)) + 228px);
    top: calc(env(safe-area-inset-top, 0px) + 91px);
  }
}

/* ── Desk (#1329): health top left only while it matters; stars top right under the weapon pod, flush to the top
   when no pod shows. Both machined smoked glass. (#over, their panel's root, already grows with --hud-scale, as #realm
   and the pod do: their offsets share one scale.) ── */
@media (pointer: fine) {
  .police-hud :is(.ph-wanted, .ph-health) {
    border: 0;
    border-radius: 0;
    background: var(--vx-hw-glass, rgb(26 31 38 / 0.72));
    backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
    -webkit-backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
    clip-path: polygon(3px 0, calc(100% - 3px) 0, 100% 3px, 100% calc(100% - 3px), calc(100% - 3px) 100%, 3px 100%, 0 calc(100% - 3px), 0 3px);
    box-shadow:
      0 0 0 1px var(--vx-hw-rule, rgb(180 206 222 / 0.14)) inset,
      0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset,
      0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset;
  }
  .police-hud .ph-health {
    top: var(--vx-hud-edge-top, 9px);
    left: var(--vx-hud-edge-left, 9px);
    bottom: auto;
    width: 172px;
    height: 22px;
    gap: 6px;
    padding: 4px 6px 4px 7px;
  }
  /* (Under the servers key or a shared world's tag while they show.) */
  html:not(.away):has(#realm .lobbies, #lobby-tag) .police-hud .ph-health { top: calc(var(--vx-hud-edge-top, 9px) + 46px); }
  .police-hud .ph-health-ic { width: 10px; height: 10px; color: var(--vx-hw-go, #36d977); filter: drop-shadow(0 0 3px rgb(54 217 119 / 0.6)); }
  .police-hud .ph-health-ic svg { width: 10px; height: 10px; }
  .police-hud .ph-health-track { gap: 3px; padding: 2px; border-radius: 0; background: rgb(4 6 8 / 0.72); }
  .police-hud .ph-health-seg { border-radius: 0; background: #15191d; box-shadow: 0 1px 1px rgb(0 0 0 / 0.7) inset; }
  .police-hud .ph-health-seg > i { border-radius: 0; }
  .police-hud .ph-wanted {
    top: var(--wp-top, var(--vx-hud-edge-top, 9px));
    right: var(--wp-right, var(--vx-hud-edge-right, 9px));
    padding: 4px 6px;
  }
  /* The weapon pod shows (the wheel's HUD, a tool in hand): the stars stand under it. */
  html[data-hud="wheel"]:not(.holstered):not(.in-interior):not(.first) .police-hud .ph-wanted { top: calc(var(--wp-top, var(--vx-hud-edge-top, 9px)) + 50px); }
  .police-hud .ph-stars { gap: 6px; padding: 3px 6px; border-radius: 0; background: rgb(4 6 8 / 0.72); }
  .police-hud .ph-star { width: 17px; height: 17px; }
}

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
  font-size: clamp(46px, calc(9vmin / var(--hud-scale, 1)), 88px);
  font-weight: 900;
  letter-spacing: 0.14em;
  line-height: 1;
  text-shadow: 0 6px 26px rgba(0, 0, 0, 0.7);
}
.police-hud .ph-banner[data-kind="busted"] .ph-banner-title {
  color: #6ab0ff;
  text-shadow: 0 0 28px rgba(77, 141, 255, 0.75), 0 6px 24px rgba(0, 0, 0, 0.75);
}
.police-hud .ph-banner-sub {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--vx-hw-ink, #e2ebf0);
  padding: 6px 14px;
  border-radius: 5px;
  background: var(--vx-hw-face, #212c34);
  border: 1px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30));
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.24)) inset, 0 8px 20px rgba(0, 0, 0, 0.48);
}

/* (No siren animation on the ring: an !important box-shadow outranks any animation of it, so one never showed and
   only restyled the minimap every frame, #974. test/hud-mutations.mjs.) */
#minimap.police-wanted {
  box-shadow: 0 0 0 2px rgba(255, 59, 74, 0.85), 0 0 16px rgba(59, 123, 255, 0.55), 0 8px 22px rgba(0, 0, 0, 0.5) !important;
}
#minimap.police-searching {
  box-shadow: 0 0 0 1.5px rgba(77, 141, 255, 0.75), 0 8px 22px rgba(0, 0, 0, 0.5) !important;
}

@keyframes ph-evade-star {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
@keyframes ph-search-star {
  0%, 100% { opacity: 0.92; }
  50% { opacity: 0.34; }
}
@keyframes ph-low-hp {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}

@media (prefers-reduced-transparency: reduce) {
  .police-hud :is(.ph-wanted, .ph-health) {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
}
html[data-vx-solid="1"] .police-hud :is(.ph-wanted, .ph-health) {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
html[data-vx-solid="1"][data-vx-finish="smoke"] .police-hud :is(.ph-wanted, .ph-health) {
  background: linear-gradient(180deg, #323842 0%, #1a1e24 100%);
}
html[data-vx-solid="1"][data-vx-finish="opal"] .police-hud :is(.ph-wanted, .ph-health) {
  background: linear-gradient(180deg, #eef3f7 0%, #cbd7e0 100%);
}
@media (prefers-contrast: more) {
  .police-hud :is(.ph-wanted, .ph-health) {
    border-color: rgb(255 255 255 / 0.6);
  }
}
@media (prefers-reduced-motion: reduce) {
  .police-hud *, #minimap.police-wanted { animation: none !important; transition: none !important; }
}
html[data-vx-motion="reduce"] .police-hud *,
html[data-vx-motion="reduce"] #minimap.police-wanted {
  animation: none !important;
  transition: none !important;
}
`

// Crisp 15x15 voxel-stepped 5-point star silhouette (shape-rendering="crispEdges").
const STAR_PATH = 'M7 0h1v2h1v2h1v1h5v2h-1v1h-1v1h-1v1h-1v1h1v1h1v1h1v2h-1v-1h-2v-1h-1v-1h-2v-1h-1v1H5v1H4v1H2v1H1v-2h1v-1h1v-1h1v-1H3V9H2V8H1V7H0V5h5V4h1V2h1z'
const CROSS_PATH = 'M3 1h2v2h2v2H5v2H3V5H1V3h2z'

export interface PoliceHud {
  update(snap: PoliceSnapshot, suspended?: boolean): void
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
    svg.setAttribute('viewBox', '0 0 15 15')
    svg.setAttribute('shape-rendering', 'crispEdges')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('class', 'ph-star')
    const p = doc.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', STAR_PATH)
    svg.append(p)
    starsRow.append(svg)
    starEls.push(svg)
  }
  wantedCard.append(starsRow)

  const healthCard = doc.createElement('div')
  healthCard.className = 'ph-health'
  healthCard.setAttribute('role', 'progressbar')
  healthCard.setAttribute('aria-label', 'Health')
  healthCard.setAttribute('aria-valuemin', '0')
  healthCard.setAttribute('aria-valuemax', '100')
  healthCard.setAttribute('aria-valuenow', '100')
  healthCard.hidden = true

  const hpIc = doc.createElement('span')
  hpIc.className = 'ph-health-ic'
  hpIc.setAttribute('aria-hidden', 'true')
  const hpSvg = doc.createElementNS(SVG_NS, 'svg')
  hpSvg.setAttribute('viewBox', '0 0 8 8')
  hpSvg.setAttribute('width', '8')
  hpSvg.setAttribute('height', '8')
  hpSvg.setAttribute('shape-rendering', 'crispEdges')
  const hpPath = doc.createElementNS(SVG_NS, 'path')
  hpPath.setAttribute('d', CROSS_PATH)
  hpPath.setAttribute('fill', 'currentColor')
  hpSvg.append(hpPath)
  hpIc.append(hpSvg)

  const hpTrack = doc.createElement('div')
  hpTrack.className = 'ph-health-track'
  const hpSegFills: HTMLElement[] = []
  for (let i = 0; i < HEALTH_SEGMENTS; i++) {
    const seg = doc.createElement('span')
    seg.className = 'ph-health-seg'
    const fill = doc.createElement('i')
    seg.append(fill)
    hpTrack.append(seg)
    hpSegFills.push(fill)
  }
  healthCard.append(hpIc, hpTrack)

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
  let lastHp = -1
  // Health shows only while it matters (#1329): on a hit, while below full, and for 10 s after the last of those.
  const healthShown = createHealthVisibility()

  return {
    update(snap, suspended = false) {
      if (suspended) {
        if (!root.hidden) root.hidden = true
        if (lastMmClass) {
          const mm = doc.getElementById('minimap')
          if (mm) mm.classList.remove('police-wanted', 'police-searching')
          lastMmClass = ''
        }
        return
      }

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
        const label = `Wanted level ${v.stars} of ${MAX_STARS}`
        if (wantedCard.getAttribute('aria-label') !== label) wantedCard.setAttribute('aria-label', label)
        for (let i = 0; i < starEls.length; i++) {
          const on = i < v.stars
          if (starEls[i].classList.contains('on') !== on) starEls[i].classList.toggle('on', on)
        }
      }

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (v.hitFlash > 0.02) healthShown.hurt(now)
      const showHealth = v.showHealth && healthShown.update(snap.health, snap.maxHealth, now)
      if (healthCard.hidden !== !showHealth) healthCard.hidden = !showHealth
      if (showHealth) {
        healthCard.dataset.tone = v.healthTone
        if (v.healthPct !== lastHp) {
          lastHp = v.healthPct
          healthCard.setAttribute('aria-valuenow', String(v.healthPct))
          const step = 100 / HEALTH_SEGMENTS
          for (let i = 0; i < hpSegFills.length; i++) {
            const frac = Math.max(0, Math.min(1, (v.healthPct - i * step) / step))
            hpSegFills[i].style.setProperty('--seg', frac.toFixed(2))
          }
        }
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
    mount(container, ctx) {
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
        surrenderBtn.disabled = !wanted || s.phase === 'busted'
      }

      clearBtn.onclick = () => {
        const res = hooks.callFixer()
        ctx?.sfx(res.ok ? 'scan' : 'spill')
        outEl.textContent = res.reason
        refresh()
      }
      garageBtn.onclick = async () => {
        ctx?.sfx('tap')
        outEl.textContent = 'Finding nearest respray garage...'
        const res = await hooks.routeNearestGarage()
        ctx?.sfx(res.ok ? 'order' : 'spill')
        outEl.textContent = res.ok ? `GPS routed to ${res.name ?? 'nearest garage'}.` : 'Map not ready yet.'
      }
      surrenderBtn.onclick = () => {
        const ok = hooks.surrender()
        ctx?.sfx(ok ? 'door' : 'spill')
        if (ok) outEl.textContent = 'Surrendering to SFPD...'
        refresh()
      }

      refresh()
      return { onShow: refresh, onTick: refresh }
    },
  }
}
