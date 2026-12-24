import { activeHudMode, loadShooterPrefs, scopeZoomFactor, spreadToCrosshairGapPx, type HudModeId, type ShooterTelemetry, type ZoomStage } from "../hud-shell.ts"
import { hasAimReticle } from "./weapons.ts"
import type { HudOptions } from "./context.ts"

// These labels contain only text. Replacing their children invalidates page-wide :has()
// selectors even when the ammo panel is hidden. Keep one node through empty values too.
function readout(el: HTMLElement) {
  const text = el.firstChild ?? el.appendChild(document.createTextNode(''))
  return (value: string) => { if (text.nodeValue !== value) text.nodeValue = value }
}

// The writes a frame makes, only when they change something: a write of the value already there is still a mutation
// every observer of the page is told of (#1880).
const setHidden = (el: HTMLElement, hidden: boolean) => { if (el.hidden !== hidden) el.hidden = hidden }
const setAttr = (el: Element, name: string, value: string) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value) }

/** An element looked up once and kept while it stays in the page: a frame asks the page nothing (#1880). */
function kept<T extends Element>(find: () => T | null): () => T | null {
  let el: T | null = null
  return () => (el?.isConnected ? el : (el = find()))
}

/** Owns the shooter readouts and reticle. Share magazine changes with the weapon wheel. */
export function shooterHud(
  o: Pick<HudOptions, 'ui' | 'tool' | 'tools' | 'me' | 'vehicle' | 'wand'>,
  reducedMotion: MediaQueryList,
  pod: { held: HTMLButtonElement; wpMagText: Text; wpResText: Text },
  wheelAmmo: (text: string | null) => void,
) {
  const root = o.ui.root, html = document.documentElement
  const { held, wpMagText, wpResText } = pod
  // ── Shooter HUD (`ammo-vitals`), 4-pip dynamic crosshair (`#aim`), AWP 2-stage scope, & opt-in hitmarker ──
  const ammoPanel = document.createElement('div')
  ammoPanel.dataset.panel = 'ammo-vitals'
  ammoPanel.setAttribute('aria-live', 'off')
  ammoPanel.innerHTML =
    '<div class="av-head"><span class="av-name">RIFLE</span><span class="av-badge" hidden></span></div>' +
    '<div class="av-well"><span class="av-mag">∞</span><span class="av-res"></span><span class="av-state">READY</span></div>'
  root.append(ammoPanel)
  const setAvName = readout(ammoPanel.querySelector<HTMLElement>('.av-name')!)
  const avBadge = ammoPanel.querySelector<HTMLElement>('.av-badge')!
  const setAvBadge = readout(avBadge)
  const setAvMag = readout(ammoPanel.querySelector<HTMLElement>('.av-mag')!)
  const setAvRes = readout(ammoPanel.querySelector<HTMLElement>('.av-res')!)
  const setAvState = readout(ammoPanel.querySelector<HTMLElement>('.av-state')!)

  const RELOAD_RING_R = 14
  const RELOAD_RING_CIRCUMFERENCE = 2 * Math.PI * RELOAD_RING_R

  const crosshairEl = document.getElementById('aim')
  if (crosshairEl && !crosshairEl.querySelector('.pip')) {
    for (const dir of ['t', 'r', 'b', 'l'] as const) {
      const pip = document.createElement('i')
      pip.className = `pip ${dir}`
      crosshairEl.append(pip)
    }
  }
  let reloadRingEl = crosshairEl?.querySelector<SVGSVGElement>('.reload-ring') ?? null
  if (crosshairEl && !reloadRingEl) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'reload-ring')
    svg.setAttribute('viewBox', '0 0 36 36')
    svg.setAttribute('aria-hidden', 'true')
    const arc = document.createElementNS(ns, 'circle')
    arc.setAttribute('class', 'reload-arc')
    arc.setAttribute('cx', '18')
    arc.setAttribute('cy', '18')
    arc.setAttribute('r', String(RELOAD_RING_R))
    arc.setAttribute('fill', 'none')
    arc.setAttribute('stroke', 'currentColor')
    arc.setAttribute('stroke-width', '2.4')
    arc.setAttribute('stroke-linecap', 'round')
    arc.setAttribute('stroke-dasharray', `0.010 ${RELOAD_RING_CIRCUMFERENCE.toFixed(3)}`)
    svg.append(arc)
    crosshairEl.append(svg)
    reloadRingEl = svg
  }
  const reloadArcEl = reloadRingEl?.querySelector<SVGCircleElement>('.reload-arc') ?? null

  let scopeEl = document.querySelector<HTMLElement>('[data-panel="awp-scope"]')
  if (!scopeEl) {
    scopeEl = document.createElement('div')
    scopeEl.dataset.panel = 'awp-scope'
    scopeEl.setAttribute('aria-hidden', 'true')
    scopeEl.hidden = true
    // A clear center and tapered outer posts. Mirror the same fine graduations on both sides.
    const ticks = Array.from({ length: 9 }, (_, i) => {
      const x = 56 + i * 30, h = i % 4 === 0 ? 10 : 5
      return `M${x} -${h}v${2 * h} M-${x} -${h}v${2 * h}`
    }).join(' ')
    scopeEl.innerHTML = `
      <svg viewBox="-500 -500 1000 1000" fill="currentColor">
        <path d="M-500 -5H-340L-322 0L-340 5H-500Z M500 -5H340L322 0L340 5H500Z
                 M-4 -500V-315L0 -298L4 -315V-500Z M-4 500V315L0 298L4 315V500Z"/>
        <g fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M-340 0H-56 M56 0H340 M0 -315V-52 M0 52V315 M-12 -52H12 M-12 52H12 ${ticks}"/>
          <path stroke-width="1.1" stroke-opacity=".7" d="M-480 140H480 M-362 140Q-173 140 -70 418 M362 140Q173 140 70 418 M-179 224H179"/>
        </g>
        <circle r="3.1" stroke="#f5ebd6" stroke-opacity=".6" stroke-width=".8"/>
      </svg>
      <span class="scope-zoom">2.2×</span>`
    document.body.append(scopeEl)
  }
  const setScopeZoomLbl = readout(scopeEl.querySelector<HTMLElement>('.scope-zoom')!)

  let hitmarkerEl = document.querySelector<HTMLElement>('[data-panel="hitmarker"]')
  if (!hitmarkerEl) {
    hitmarkerEl = document.createElement('div')
    hitmarkerEl.dataset.panel = 'hitmarker'
    hitmarkerEl.setAttribute('aria-hidden', 'true')
    hitmarkerEl.hidden = true
    hitmarkerEl.innerHTML = '<i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i>'
    document.body.append(hitmarkerEl)
  }

  let hitmarkersEnabled = loadShooterPrefs().combatHitmarkers
  let hitHideTimer: ReturnType<typeof setTimeout> | null = null
  let hitFadeTimer: ReturnType<typeof setTimeout> | null = null
  let shooterTelemetry: ShooterTelemetry | null = null
  let currentHudMode: HudModeId = 'foot'
  let currentGapPx = 5
  let currentZoomStage: ZoomStage = 0
  let currentReloading = false
  let currentReloadProgress = 0

  const selectedToolName = (): string | null => {
    const idx = o.tool()
    return idx >= 0 ? (o.tools[idx] ?? null) : null
  }
  const isReticleArmed = (shooterActive = Boolean(shooterTelemetry?.active)): boolean =>
    hasAimReticle({
      shooterActive,
      hasWeapon: Boolean(o.me.weapon),
      wandHeld: Boolean(o.wand?.held),
      toolName: selectedToolName(),
    })

  const actKey = (name: string) => kept(() => root.querySelector<HTMLElement>(`.act .${name}`))
  const useKey = actKey('use'), shootKey = actKey('shoot'), reloadKey = actKey('reload'), aimKey = actKey('aim'), coverKey = actKey('cover')

  const syncShooterUi = (t: ShooterTelemetry | null) => {
    shooterTelemetry = t
    const active = Boolean(t?.active)
    const hasScope = Boolean(active && t?.hasScope)
    const zoomStage: ZoomStage = hasScope && t ? (t.zoomStage === 2 ? 2 : t.zoomStage === 1 ? 1 : 0) : 0
    currentZoomStage = zoomStage
    const scoped = active && hasScope && zoomStage > 0
    const ads = Boolean(active && (scoped || t?.ads || (t?.zoomFactor ?? 1) > 1.01))
    const hasMag = Boolean(active && t && t.magSize !== null && t.magSize !== undefined)
    const reloading = Boolean(active && t?.reloading)
    const rawProgress = t?.reloadProgress ?? 0
    const reloadProgress = reloading && Number.isFinite(rawProgress) ? Math.max(0, Math.min(1, rawProgress)) : 0
    currentReloading = reloading
    currentReloadProgress = reloadProgress
    const armed = isReticleArmed(active)
    html.classList.toggle('shooter-hud', active)
    html.classList.toggle('shooter-aim', active && Boolean(t?.raised) && !scoped)
    html.classList.toggle('aim-reloading', reloading)
    html.classList.toggle('scoped', scoped)
    html.classList.toggle('unarmed', !armed)

    const useBtn = useKey(), shootBtn = shootKey(), reloadBtn = reloadKey(), aimBtn = aimKey(), coverBtn = coverKey()
    if (useBtn) setHidden(useBtn, active)
    if (shootBtn) setHidden(shootBtn, !active)
    if (reloadBtn) {
      setHidden(reloadBtn, !hasMag)
      reloadBtn.classList.toggle('reloading', reloading)
      reloadBtn.classList.toggle('empty', hasMag && t?.mag === 0)
      setAttr(reloadBtn, 'aria-pressed', String(reloading))
    }
    if (aimBtn) {
      setHidden(aimBtn, !active)
      setAttr(aimBtn, 'aria-pressed', String(ads))
      const zf = t?.zoomFactor ?? scopeZoomFactor(zoomStage)
      const aimText = hasScope ? (scoped ? `${zf.toFixed(1)}×` : 'Scope') : 'Aim'
      // (A live collection, not a query: the label comes only once the key has its picture, by touch.)
      const aimLbl = aimBtn.getElementsByClassName('hud-lbl')[0] as HTMLElement | undefined
      if (aimLbl) {
        if (aimLbl.textContent !== aimText) aimLbl.textContent = aimText
      } else if (aimBtn.textContent !== aimText) {
        aimBtn.textContent = aimText
      }
      setAttr(aimBtn, 'aria-label', hasScope ? (scoped ? `Scope zoom ${zf.toFixed(1)}×` : 'Cycle scope zoom') : (ads ? 'Exit aim zoom' : 'Aim closer'))
    }

    if (coverBtn) {
      const behind = Boolean(o.me.climbing?.startsWith('cover'))
      setHidden(coverBtn, !active)
      setAttr(coverBtn, 'aria-pressed', String(behind))
      setAttr(coverBtn, 'aria-label', behind ? 'Leave cover' : 'Take cover')
    }

    if (reloadArcEl) {
      const dash = reloading ? Math.max(0.01, reloadProgress * RELOAD_RING_CIRCUMFERENCE) : 0.01
      setAttr(reloadArcEl, 'stroke-dasharray', `${dash.toFixed(3)} ${RELOAD_RING_CIRCUMFERENCE.toFixed(3)}`)
    }
    setHidden(scopeEl!, !scoped)
    if (scoped) {
      const zf = t?.zoomFactor ?? scopeZoomFactor(zoomStage)
      setScopeZoomLbl(`${zf.toFixed(1)}×`)
    }
    if (active && t) {
      const gapPx = spreadToCrosshairGapPx(t.spreadRad, t.fovDeg ?? 70, innerHeight || 720)
      currentGapPx = gapPx
      crosshairEl?.style.setProperty('--aim-gap', `${gapPx}px`)
      html.classList.toggle('aim-accurate', t.accurate)
      const hasCount = t.mag !== null && t.mag !== undefined
      const magText = hasCount ? String(t.mag) : '∞'
      const resText = t.reserve !== null && t.reserve !== undefined ? `/ ${Number.isFinite(t.reserve) ? t.reserve : '∞'}` : ''
      setAvName(t.weaponName.toUpperCase())
      setAvMag(magText)
      setAvRes(hasCount ? resText : '')
      const lowNow = t.mag !== null && t.mag !== undefined && t.mag <= (t.magSize ? Math.max(1, Math.floor(t.magSize * 0.25)) : 3)
      ammoPanel.classList.toggle('low', lowNow)
      ammoPanel.classList.toggle('reloading', reloading)
      // (No accuracy word, #1329: the crosshair's gap already shows spread. A state shows only when it asks something.)
      setAvState(reloading ? 'RELOAD' : scoped ? `${scopeZoomFactor(zoomStage).toFixed(1)}×` : ads ? 'ADS' : lowNow ? 'LOW' : '')
      // The weapon pod's magazine (desk, wheel): the count over the reserve, which is unlimited.
      const podReserve = hasCount ? (resText || '/ ∞') : ''
      if (wpMagText.data !== magText) wpMagText.data = magText
      if (wpResText.data !== podReserve) wpResText.data = podReserve
      held.classList.toggle('ammo', true)
      held.classList.toggle('low', lowNow)
      held.classList.toggle('reloading', Boolean(t.reloading))
      wheelAmmo(hasCount ? `${magText} ${podReserve}` : null)
      if (scoped) {
        setAvBadge(`S${zoomStage}`)
        setHidden(avBadge, false)
      } else if (ads) {
        setAvBadge('ADS')
        setHidden(avBadge, false)
      } else {
        setHidden(avBadge, true)
      }
    } else {
      currentGapPx = 5
      html.classList.toggle('aim-accurate', false)
      crosshairEl?.style.removeProperty('--aim-gap')
      for (const name of ['ammo', 'low', 'reloading']) held.classList.toggle(name, false)
      wheelAmmo(null)
    }
    currentHudMode = activeHudMode({
      garage: html.classList.contains('garage-work'),
      racing: html.classList.contains('racing'),
      driving: html.classList.contains('driving'),
      flying: !o.me.on && !o.vehicle?.(),
      building: !!o.wand?.held,
      shooter: active,
      multiplayer: Boolean(document.getElementById('lobby-tag')),
    }).id
    if (html.dataset.hudMode !== currentHudMode) html.dataset.hudMode = currentHudMode
  }

  const flashHitmarker = (headshot = false) => {
    if (!hitmarkersEnabled || !hitmarkerEl) return
    if (hitHideTimer !== null) { clearTimeout(hitHideTimer); hitHideTimer = null }
    if (hitFadeTimer !== null) { clearTimeout(hitFadeTimer); hitFadeTimer = null }
    hitmarkerEl.hidden = false
    hitmarkerEl.dataset.kind = headshot ? 'headshot' : 'hit'
    hitmarkerEl.classList.remove('on')
    void hitmarkerEl.offsetWidth
    hitmarkerEl.classList.add('on')
    const reduce = reducedMotion.matches || html.dataset.vxMotion === 'reduce'
    hitFadeTimer = setTimeout(() => {
      hitFadeTimer = null
      hitmarkerEl?.classList.remove('on')
      hitHideTimer = setTimeout(() => {
        hitHideTimer = null
        if (hitmarkerEl) hitmarkerEl.hidden = true
      }, reduce ? 16 : 150)
    }, reduce ? 80 : 45)
  }

  return {
    get telemetry() { return shooterTelemetry },
    get hudMode() { return currentHudMode },
    useKey,
    isReticleArmed,
    setShooter: syncShooterUi,
    setHitmarkers(enabled: boolean) {
      hitmarkersEnabled = Boolean(enabled)
      if (!hitmarkersEnabled && hitmarkerEl) {
        hitmarkerEl.classList.remove('on')
        hitmarkerEl.hidden = true
      }
    },
    flashHitmarker,
    get shooterState() {
      const reticle: 'dot' | 'cross' | 'scope' | 'none' =
        currentHudMode === 'drive' || currentHudMode === 'race' || currentHudMode === 'garage'
          ? 'none'
          : currentZoomStage > 0
            ? 'scope'
            : shooterTelemetry?.raised || currentHudMode === 'build'
              ? 'cross'
              : isReticleArmed()
                ? 'dot'
                : 'none'
      return {
        hudMode: currentHudMode,
        reticle,
        gapPx: currentGapPx,
        zoomStage: currentZoomStage,
        hitmarkersEnabled,
        reloading: currentReloading,
        reloadProgress: currentReloadProgress,
      }
    },
  }
}
