// In-play HUD controller: weapon wheel/pod, touch thumb cluster, crosshair, and action cues (#1500).
import { PEDAL_ICONS } from "../pedal-icons.ts"
import { actions, formatKeyCode } from "../actions.ts"
import { ensureStylesheet } from "../css-link.ts"
import { getActiveAppHsm, type KeyEventLike } from "../../runtime/app-hsm.ts"
import type { Hands } from "../hands.ts"
import { activeHudMode, hudZoom, loadExperimentalTools, watchHudScale, loadShooterPrefs, scopeZoomFactor, spreadToCrosshairGapPx, type HudModeId, type ShooterTelemetry, type ZoomStage } from "../hud-shell.ts"
import { PAD, type Input } from "../input.ts"
import type { Emote } from "../emotes.ts"
import { emoteWheel } from "./emote-wheel.ts"
import type { Offer } from "../link.ts"
import type { Me } from "../person.ts"
import { CHUTE } from "../people.ts"
import { radial, TOOL_ICONS, toolIcon } from "../radial.ts"
import { save } from "../save.ts"
import { cue as kitCue } from "../../kit/src/core/sound.js"
import { placeEnterKey } from "../hud-enter.ts"
import { RADIO_WAVE } from "../radio-tuner.ts"
import {
  AIMED_SPELL_TOOLS, AIM_SVG, CHUTE_SVG, DOWN_SVG, EXPERIMENTAL_TOOLS, FISTS_SLOT, FLY_SVG, GEAR_SVG,
  HUDS, JUMP_SVG, MOVES, NONE, RELOAD_SVG, SHOOT_SVG, TAB_HOLD_MS, TOOL_WHEEL, WALK_SVG, WEAPON_SLOTS,
  DRIVE_ICONS, cachedLayoutRead, handleWheelKey, hasAimReticle, keptRead, slotGroups, toolSvg, weaponSlotOf,
  type Box, type HudMode, type Kit, type PlayHud, type QuickMenuActions,
} from "./weapons.ts"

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

export function playHud(o: {
  ui: { root: HTMLElement; readonly kit: Kit | null }
  me: Me
  input: Input
  /** Where a place in the world (the eye's cells) is on the screen, or null behind the eye. */
  project(at: readonly [number, number, number]): [number, number] | null
  /** The eye's cells to a body's: 1, or more with ?fine. */
  fine: number
  tools: readonly string[]
  tool(): number
  pickTool(i: number): void
  /** Called every frame with the gap since the last, ms. */
  watch(each: (gap: number) => void): void
  /** Whether the visitor is in (the first view is over). */
  engaged(): boolean
  /** The wand (wand.ts), held or not: with the wheel it is chosen as the tools are, the last of them. */
  wand?: { held: boolean }
  /** While riding (living.ts): the corners of the thing ridden (cells), which are kept clear as the body is; none with the eye in the seat. Null on foot. */
  vehicle?: () => readonly (readonly [number, number, number])[] | null
  /** Initial opt-in Experimental tools state (defaults to saved user pref). */
  experimental?: boolean
  /** Optional Hands instance for Quick Menu sandbox offers (falls back to global engine.hands). */
  hands?: Hands | null
  /** Optional Quick Menu world/vehicle action callbacks (fall back to global engine APIs). */
  quickActions?: QuickMenuActions
  /** The emotes the loaded donor pack holds (#1968): with none there is no emote wheel. */
  emotes?: () => readonly Emote[]
}): PlayHud {
  const asked = new URLSearchParams(location.search).get('hud')
  const mode: HudMode = (HUDS as readonly string[]).includes(asked ?? '') ? (asked as HudMode) : 'wheel'
  const root = o.ui.root, html = document.documentElement

  /** Boxes round what is drawn of the body (CSS px): the figure, and under a canopy its lines and its dome, each turned as it faces. */
  const parts = (): Box[] => {
    const ridden = o.vehicle?.()
    if (ridden) {
      const seen = ridden.map((c) => o.project(c))
      if (!seen.length || seen.some((p) => !p)) return []
      const xs = seen.map((p) => p![0]), ys = seen.map((p) => p![1])
      return [{ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }]
    }
    const f = o.me.feet
    if (!f || o.me.view === 'head' || o.me.scoped) return []
    const ax = Math.cos(f.yaw), az = Math.sin(f.yaw), fx = Math.sin(f.yaw), fz = -Math.cos(f.yaw)
    /** A box about the feet (cells: 10 cm): so wide either side, so deep before and behind, from one height to another. */
    const canopied = () => {
      const hands = 22, skirt = 10.5 + CHUTE.skirt, wide = CHUTE.across / 2 + 1, deep = CHUTE.deep / 2 + 1, out = [shown(4, 3, -1, 23), shown(wide, deep, skirt, skirt + CHUTE.high + 1.5)]
      for (let k = 1; k <= 4; k++) out.push(shown(3 + (wide - 3) * k / 4, 3 + (deep - 3) * k / 4, hands + (skirt - hands) * (k - 1) / 4, hands + (skirt - hands) * k / 4))
      return out
    }
    const shown = (wide: number, deep: number, lo: number, hi: number): Box | null => {
      let box: Box | null = null
      for (const sw of [-wide, wide]) for (const dy of [lo, hi]) for (const sd of [-deep, deep]) {
        const p = o.project([(f.at[0] + ax * sw + fx * sd) * o.fine, (f.at[1] + dy) * o.fine, (f.at[2] + az * sw + fz * sd) * o.fine])
        if (!p) continue
        box = box ? { left: Math.min(box.left, p[0]), top: Math.min(box.top, p[1]), right: Math.max(box.right, p[0]), bottom: Math.max(box.bottom, p[1]) } : { left: p[0], top: p[1], right: p[0], bottom: p[1] }
      }
      return box
    }
    // Arms and legs out in a fall; under a canopy the arms up to its lines, the lines, and the dome (people.ts
    // `CHUTE`) over the chest, which hangs about 10.5 cells over the feet. The lines spread from the hands (22 cells
    // up) to the skirt: four boxes, each as wide as they are at its top, follow them closer than one would.
    // (Measured against pictures of it: standing it is 0.5 m across, in a fall 1.1 m with its arms out.)
    const boxes = o.me.canopy ? canopied() : o.me.aloft ? [shown(6, 3, -3, 20)] : [shown(3, 2, -1, 20)]
    return boxes.filter((b): b is Box => !!b)
  }
  const body = (): Box | null => {
    const all = parts()
    return all.length ? all.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) })) : null
  }
  root.dataset.hud = mode
  html.dataset.hud = mode
  ensureStylesheet(new URL('./play-hud.css', import.meta.url).href, 'play-hud')
  watchHudScale()
  const coarse = matchMedia('(pointer: coarse)')
  let isCoarse = coarse.matches
  let lensDirty = true
  coarse.addEventListener?.('change', () => {
    isCoarse = coarse.matches
    lensDirty = true
  })
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const short = (name: string) => name === 'Lightsaber' ? 'Saber' : name

  // ── The safe area, as the page has it (env() read through a probe) ──
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  document.body.append(probe)
  // (Read once and kept, #974: reading a computed style in a frame made the browser bring every pending style change
  // up to date there and then, 0.5 ms a frame on a ROG Ally. `env()` changes only with the window's size or turn.)
  const safe = keptRead(() => { const s = getComputedStyle(probe); return { top: parseFloat(s.paddingTop) || 0, right: parseFloat(s.paddingRight) || 0, bottom: parseFloat(s.paddingBottom) || 0, left: parseFloat(s.paddingLeft) || 0 } })
  const meets = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  /** How far a kit part's solid stands up and to the left of its face (half its --vx-face-z, SPEC), and the voxel drawn past it all round, CSS px. */
  // (Kept a second, and until the window changes, #974: the kit sets `--vx` and `--vx-face-z` when it builds a part,
  // which a frame reading them would otherwise wait on.)
  const solids = new WeakMap<HTMLElement, { lift: number; bleed: number; at: number }>()
  let solidsFrom = 0
  addEventListener('resize', () => { solidsFrom = performance.now() })
  const solidOf = (el: HTMLElement) => {
    const now = performance.now(), had = solids.get(el)
    if (had && had.at >= solidsFrom && now - had.at < 1000) return had
    const got = { lift: 0, bleed: 0, at: now }
    solids.set(el, got)
    if (!el.hasAttribute('data-vx-live')) return got
    const cv = el.querySelector<HTMLElement>(':scope > .vx-canvas')
    if (!cv || !cv.checkVisibility()) return got
    const cs = getComputedStyle(el), vx = parseFloat(cs.getPropertyValue('--vx')) || 4
    got.lift = (parseFloat(cs.getPropertyValue('--vx-face-z')) || 0) * 0.5 * vx; got.bleed = vx
    return got
  }

  // ── Kit adoption (the slim look holds in the first view and in play: what the kit built before this sheet came is built again) ──
  const pendingKit: ((k: Kit) => void)[] = []
  const kitDo = (fn: (k: Kit) => void) => { if (o.ui.kit) fn(o.ui.kit); else pendingKit.push(fn) }
  const flushKit = () => {
    const k = o.ui.kit
    if (!k || !pendingKit.length) return
    while (pendingKit.length) pendingKit.shift()!(k)
  }
  const adoptOne = (el: HTMLElement | null) => {
    if (!el) return
    kitDo((k) => { if (!el.hasAttribute('data-vx-live')) k.adopt(el) })
  }
  const refreshAll = (k: Kit) => {
    for (const el of document.querySelectorAll<HTMLElement>('#realm [data-vx-live], #first [data-vx-live]')) if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
    // (By touch the riding keys and the phone and radio keys are lenses, #1333: not voxel keys.)
    const keys = coarse.matches ? ['#lobby-tag', '[data-panel="wand-take"] button'] : ['#lobby-tag', '#ask-row .ask-voxel', '[data-panel="wand-take"] button', '[data-panel="living"] .vx-button', '[data-panel="summon"] .vx-button', '[data-panel="phone-trigger"] .vx-button', '[data-panel="radio-trigger"] .vx-button']
    for (const sel of keys) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        if (!el.hasAttribute('data-vx-live')) k.adopt(el)
        else if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
      }
    }
  }

  // ── The cues beside the body ──
  const cues = document.createElement('div')
  cues.className = 'cues'
  cues.setAttribute('role', 'status')
  root.append(cues)
  const cue = (id: string) => {
    const el = document.createElement('p')
    el.className = 'vx-card cue'
    el.dataset.cue = id
    el.innerHTML = '<kbd class="vx-kbd"></kbd><span class="words"></span>'
    cues.append(el)
    return el
  }
  const chute = cue('chute'), fly = cue('fly'), land = cue('land')
  kitDo((k) => k.adopt(cues))
  const said = new Map<HTMLElement, string>()
  /** A cue: its key, or by touch (`icon`) the picture on the key to press with `key` as its name, and what it does. */
  const say = (el: HTMLElement, key: string, words: string, icon?: string) => {
    if (said.get(el) === key + words + (icon ?? '')) return
    said.set(el, key + words + (icon ?? ''))
    cueLayout.invalidate()
    const kbd = el.querySelector<HTMLElement>('.vx-kbd')!
    const kbdLbl = kbd.querySelector<HTMLElement>(':scope > .vx-label') ?? kbd
    if (icon) { kbdLbl.innerHTML = icon; kbd.setAttribute('aria-label', `${key} key`) }
    else { kbdLbl.textContent = key; kbd.removeAttribute('aria-label') }
    el.querySelector('.words')!.textContent = words
    if (o.ui.kit) {
      if (!el.hasAttribute('data-vx-live')) o.ui.kit.adopt(el)
      else { o.ui.kit.refresh?.(kbd); o.ui.kit.refresh?.(el) }
    }
  }

  // What a cue gives way to: an egg's line, a question, the ask bar, a dialog. Asked every frame a cue stands, so by
  // id and a live collection, not by query.
  const eggLines = root.getElementsByClassName('egg-line')
  const standing = (id: string) => { const el = document.getElementById(id); return el !== null && !el.hasAttribute('hidden') }
  const somethingAsks = () => {
    for (let i = 0; i < eggLines.length; i++) if (!eggLines[i].hasAttribute('hidden')) return true
    return standing('choice') || standing('ai-line') || Boolean(document.getElementById('ask')?.classList.contains('open') || document.getElementById('connect')?.hasAttribute('open') || document.getElementById('radio-picker')?.hasAttribute('open'))
  }

  // ── The stick that comes under the thumb (hollow stepped octagonal voxel gimbal + concave cap) ──
  const float = document.createElement('div')
  float.className = 'vx-recess float'
  float.setAttribute('aria-hidden', 'true')
  float.innerHTML =
    '<svg class="gimbal-ring" viewBox="0 0 100 100" aria-hidden="true">' +
      '<polygon class="gr-outer" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<polygon class="gr-bevel" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<rect class="gr-pip" x="48" y="3.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="48" y="91.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="3.5" y="48" width="5" height="4" rx="1"/>' +
      '<rect class="gr-pip" x="91.5" y="48" width="5" height="4" rx="1"/>' +
    '</svg>' +
    '<span class="vx-button cap" data-vx-stick-cap tabindex="-1"></span>'
  root.append(float)
  const cap = float.querySelector<HTMLElement>('.cap')!
  kitDo((k) => k.adopt(float))

  // ── The tool's key: on a desk (wheel) the held tool and its key; by touch, among the thumb's keys ──
  const initialWheelKey = actions.glyph('toolWheel', 'keyboard')
  const initialRewindKey = actions.glyph('rewind', 'keyboard')
  // (On a desk, the weapon pod (#1329): a machined housing, not a voxel key, so the kit does not build it.)
  const held = Object.assign(document.createElement('button'), {
    className: 'vx-machined sm held',
    type: 'button',
    innerHTML: '<span class="wp-read"><span class="wp-ammo"><b class="wp-mag"></b><span class="wp-res"></span></span><span class="name"></span></span><span class="ic"></span><i class="vx-bolt tl"></i><i class="vx-bolt tr"></i><i class="vx-bolt bl"></i><i class="vx-bolt br"></i>',
  })
  held.title = `${initialWheelKey} (hold) · Choose tool   ${initialWheelKey} (tap) · Swap back   ${initialRewindKey} · Rewind time`
  held.setAttribute('aria-haspopup', 'dialog')
  held.dataset.playKey = ''
  held.setAttribute('data-vx-surface', 'hardware')
  held.setAttribute('data-vx-gpu-ready', '')
  held.setAttribute('data-vx-depth', '1')
  for (const bolt of held.querySelectorAll('.vx-bolt')) bolt.setAttribute('aria-hidden', 'true')
  const wpMag = held.querySelector<HTMLElement>('.wp-mag')!, wpRes = held.querySelector<HTMLElement>('.wp-res')!
  // (Kept text nodes: written every shot, a replaced node would restyle other panels, #974.)
  const wpMagText = wpMag.appendChild(document.createTextNode('')), wpResText = wpRes.appendChild(document.createTextNode(''))
  root.append(held)
  const toolkey = Object.assign(document.createElement('button'), { className: 'vx-button toolkey', type: 'button', innerHTML: '<span class="ic"></span><span class="name"></span>' })
  root.querySelector('.act')?.append(toolkey)
  const timeStopPill = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'time-stop-pill',
    hidden: true,
    textContent: coarse.matches ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${initialRewindKey} to resume`,
  })
  timeStopPill.setAttribute('role', 'status')
  timeStopPill.setAttribute('aria-label', 'Resume time')
  timeStopPill.addEventListener('click', (e) => {
    e.stopPropagation()
    ;(globalThis as { engine?: { rewind?: { end?: () => void } } }).engine?.rewind?.end?.()
  })
  root.append(timeStopPill)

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
  const useKey = actKey('use'), shootKey = actKey('shoot'), reloadKey = actKey('reload'), aimKey = actKey('aim')

  /** Tells the wheel's hub the magazine of the tool in hand (set once the wheel is built, below). */
  let wheelAmmo: (text: string | null) => void = () => {}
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

    const useBtn = useKey(), shootBtn = shootKey(), reloadBtn = reloadKey(), aimBtn = aimKey()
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
      interior: html.classList.contains('in-interior'),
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
  adoptOne(toolkey)
  let experimentalEnabled = o.experimental ?? loadExperimentalTools()
  const activeToolIndices = () => o.tools.map((_, i) => i).filter((i) => experimentalEnabled || !EXPERIMENTAL_TOOLS.has(o.tools[i]))
  const next = (step: number) => {
    const avail = activeToolIndices()
    if (!avail.length) return
    const pos = avail.indexOf(o.tool())
    const nextPos = pos < 0 ? 0 : (((pos + step) % avail.length) + avail.length) % avail.length
    o.pickTool(avail[nextPos])
  }
  // What the wheel chooses from: the tools, and the wand after them (with the wheel it is a tool as they are: Q still
  // takes it up and puts it away). Held, it is what is chosen; any other choice puts it away.
  const WAND = o.wand && mode === 'wheel' ? o.tools.length : -1
  const choices = WAND < 0 ? [...o.tools] : [...o.tools, 'Wand']
  const current = () => (WAND >= 0 && o.wand!.held ? WAND : o.tool())
  const take = (i: number) => { if (WAND >= 0 && i === WAND) { o.wand!.held = true; return } if (o.wand && WAND >= 0) o.wand.held = false; o.pickTool(i) }
  const name = (i: number) => choices[i] ?? ''

  // ── Sleek SVG icon decoration for touch action keys (.use, .up, .down, .walks) ──
  const styledKeys = new WeakSet<HTMLElement>()
  const decorateAction = (el: HTMLElement | null, svg: string, fallback: string) => {
    // (The quick tuner's radio key keeps the markup living.ts gave it: its waveform shows the radio's state, #1383.)
    if (!el || styledKeys.has(el) || el.hasAttribute('data-radio-waveform')) return
    styledKeys.add(el)
    const host = el.querySelector<HTMLElement>(':scope > .vx-label') ?? el
    const label = host.textContent?.trim() || fallback
    const canvas = el.querySelector(':scope > .vx-canvas'), lens = el.querySelector(':scope > .hud-lens')
    host.innerHTML = `${svg}<span class="hud-lbl"></span>`
    host.querySelector('.hud-lbl')!.textContent = label
    if (canvas && host === el) el.prepend(canvas)
    if (lens && host === el) el.prepend(lens)
  }

  // ── Touch lenses (#1333) ──
  // Each touch key gets its octagonal lens as its first child (the CSS above paints it), the gear its picture and Radio
  // its waveform. By touch these keys are not taken up by the voxel kit: the lens is their face. (drive-touch.ts builds
  // its keys with their lens; a key that loses it, as when its picture is put in, gets it back on the next pass.)
  const LENS_KEYS = '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), #realm .fold, [data-panel="phone-trigger"] .vx-button, [data-panel="radio-trigger"]:not(.podium-radio) .vx-button, [data-panel="emote-trigger"] .vx-button, html.driving [data-panel="living"] .vx-button'
  // (The kit's wrapLabel, where it does take a key up, moves its lens and gear into .vx-label: they are looked for among
  // all descendants, or each pass puts another beside the one inside.)
  const lensUp = () => {
    for (const el of document.querySelectorAll<HTMLElement>(LENS_KEYS)) {
      if (el.classList.contains('fold')) {
        const [gear, ...extra] = el.querySelectorAll('.ic-gear')
        for (const x of extra) x.remove()
        if (!gear) el.insertAdjacentHTML('beforeend', GEAR_SVG)
      }
      if (el.classList.contains('rt-trig') && !el.querySelector('.rt-wave')) el.insertAdjacentHTML('beforeend', RADIO_WAVE)
      let [lens, ...extra] = el.querySelectorAll('.hud-lens')
      for (const x of extra) x.remove()
      if (!lens) {
        lens = document.createElement('span')
        lens.className = 'hud-lens'
        lens.setAttribute('aria-hidden', 'true')
      }
      if (!lens.hasAttribute('data-vx-gpu-ready')) {
        lens.setAttribute('data-vx-surface', 'hardware')
        lens.setAttribute('data-vx-hw', 'touch-glass')
        lens.setAttribute('data-vx-gpu-ready', '')
        if (el.classList.contains('shoot')) {
          lens.setAttribute('data-vx-kind', 'main')
          lens.setAttribute('data-vx-color', '#ff4726')
        }
      }
      if (el.firstElementChild !== lens) el.prepend(lens)
    }
  }
  // Landing has a settings key before the first on-foot frame.
  if (isCoarse) lensUp()
  let lensDriving = html.classList.contains('driving')
  const lensObs = typeof MutationObserver === 'function' && document.body
    ? new MutationObserver((records) => {
        for (const r of records) {
          if (r.addedNodes.length) { lensDirty = true; break }
        }
      })
    : null
  lensObs?.observe(document.body, { childList: true, subtree: true })
  // A key under a thumb is marked `.hud-down` while the thumb stays, so its lens sinks and blooms: the keys' own handlers
  // take the pointer (preventDefault on pointerdown), so :active never comes by touch, and the kit, which drew the press
  // before, no longer takes these keys up. Listened for in the capture phase, ahead of those handlers.
  const thumbKeys = new Map<number, HTMLElement>()
  const letGo = (id: number) => {
    const key = thumbKeys.get(id)
    if (!key) return
    thumbKeys.delete(id)
    if (![...thumbKeys.values()].includes(key)) key.classList.remove('hud-down')
  }
  if (typeof document === 'object') {
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      const key = (e.target as Element | null)?.closest?.<HTMLElement>(LENS_KEYS)
      if (!key) return
      thumbKeys.set(e.pointerId, key)
      key.classList.add('hud-down')
    }, true)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) document.addEventListener(type, (e) => letGo(e.pointerId), true)
    addEventListener('blur', () => { for (const id of [...thumbKeys.keys()]) letGo(id) })
  }

  // ── The wand's key (non-wheel modes) ──
  let wandKey: HTMLButtonElement | null = null
  const wandKeyed = () => {
    const el = wandKey ?? document.querySelector<HTMLButtonElement>('[data-panel="wand-take"] button')
    if (!el) return
    if (!wandKey) {
      wandKey = el
      el.classList.add('vx-button')
      el.querySelector('i')?.replaceWith(Object.assign(document.createElement('kbd'), { className: 'vx-kbd', textContent: actions.glyph('wand', 'keyboard') }))
      adoptOne(el)
    }
    // (Live collections, not queries: this runs every frame, and the kit may build the key's cap again.)
    const kbd = el.getElementsByClassName('vx-kbd')[0] as HTMLElement | undefined
    const wandGlyph = actions.glyph('wand', 'keyboard')
    if (kbd) {
      const lbl = (kbd.getElementsByClassName('vx-label')[0] as HTMLElement | undefined) ?? kbd
      if (lbl.textContent !== wandGlyph) { lbl.textContent = wandGlyph; o.ui.kit?.refresh?.(kbd) }
    }
    const on = String(el.classList.contains('on'))
    if (el.getAttribute('aria-pressed') !== on) el.setAttribute('aria-pressed', on)
  }

  // ── The wheel: eight slots over the middle of the picture (radial.ts, #1330) ──
  // Opened by Tab held (or a click on the weapon pod, or by touch the tool's key). A tap leaves it open until a slot is
  // clicked (or Escape, or Tab again); held, letting go picks the slot pointed at, and a click while held picks too. A
  // direction points: the mouse's own on a desk (or, while the picture holds the pointer, how far it has moved since the
  // wheel came, shown by a dot), and by touch the finger's over the disc. The slots are fixed (`WEAPON_SLOTS`): where a
  // tool is never follows the realm's order, an empty slot stays a dark socket, and Fists holsters. Each slot shows the
  // tool it is on (`pickIn`); Q / E, the mouse's wheel, a pad's d-pad or the hub's arrows go through its tools in place.
  const showName = (t: number) => t === -1 ? 'Unarmed' : name(t)
  const layout = () => {
    const groups = slotGroups(choices, (i) => experimentalEnabled || !EXPERIMENTAL_TOOLS.has(choices[i]))
    const pickIn = groups.map((g) => g[0] ?? NONE)
    const pie = radial(groups.map((g) => (g.length ? showName(g[0]) : '')), 'Choose a weapon', {
      tags: WEAPON_SLOTS,
      // (The hub's arrows: the marked slot's tools, or with none marked the slot of the tool in hand.)
      onCycle: (by) => { if (at < 0) { const m = entryOf(current()); if (m >= 0) point(m) } cycle(by) },
    })
    pie.el.classList.add('wheel')
    root.append(pie.el)
    return { pie, groups, pickIn }
  }
  // (The layout had carries `had`, so a check finds its slots.)
  let L = layout(), pie = L.pie, wheel = pie.el, slots = pie.slots
  wheel.classList.add('had')
  const count = () => L.groups.length
  /** The slot a tool is in (Fists for -1, holstered). */
  const entryOf = (tool: number) => L.groups.findIndex((g) => g.includes(tool))
  // The quick swap's tools (a right click on a wedge pins what it shows), kept by name in this browser.
  const PINS = 'vw.toolPins.v1'
  const pins = new Set<number>()
  try { for (const nm of JSON.parse(save.prefs.getItem(PINS) ?? '[]') as string[]) { const i = choices.indexOf(nm); if (i >= 0) pins.add(i) } } catch { /* nothing kept */ }
  /** The magazine of the tool in hand, as the hub shows it (`20 / ∞`), or null where the game does not know one. */
  let handAmmo: string | null = null
  const paint = (e: number) => {
    const g = L.groups[e], t = L.pickIn[e], k = g.indexOf(t)
    L.pie.empty(e, g.length === 0)
    if (!g.length) return
    L.pie.set(e, showName(t), g.length > 1 ? `${k + 1}/${g.length}` : undefined)
    L.pie.pinned(e, pins.has(t))
    L.pie.ammo(e, t === current() ? handAmmo : null)
  }
  L.groups.forEach((_, e) => paint(e))
  wheelAmmo = (text) => {
    if (text === handAmmo) return
    handAmmo = text
    const e = entryOf(current())
    if (e >= 0) L.pie.ammo(e, L.pickIn[e] === current() ? handAmmo : null)
  }
  const pin = (e: number) => {
    const t = L.pickIn[e]
    if (t < 0) return
    if (!pins.delete(t)) pins.add(t)
    try { save.prefs.setItem(PINS, JSON.stringify([...pins].map(name))) } catch { /* not kept */ }
    L.groups.forEach((_, i) => paint(i))
  }
  /** Goes through the tools of the wedge marked, in place: what letting go then takes. */
  const cycle = (by: number) => {
    if (at < 0) return
    const g = L.groups[at]
    if (g.length < 2) return
    L.pickIn[at] = g[(g.indexOf(L.pickIn[at]) + by + g.length) % g.length]
    paint(at)
  }
  // The tools held, newest first, for restoring when unholstering.
  const recent: number[] = []
  let lastEquipped = current() >= 0 ? current() : 0
  const toggleHolster = () => {
    const cur = current()
    if (cur >= 0) {
      lastEquipped = cur
      take(-1)
      return
    }
    const ok = (i: number) => i >= 0 && (i === WAND || experimentalEnabled || !EXPERIMENTAL_TOOLS.has(choices[i]))
    const to = ok(lastEquipped) ? lastEquipped : (recent.find(ok) ?? activeToolIndices()[0] ?? 0)
    take(to)
  }
  let open = false, at = -1, aim: [number, number] = [0, 0], leave: (() => void) | null = null, byHold = false, byKeys = false
  /** Where the mouse was when the wheel came (a cursor at rest where the pie appears is no choice), CSS px, and whether it has moved since. */
  let from: [number, number] | null = null, moved = false
  /** How far the mouse may go from the middle while the picture holds it, radians of turn; inside the ring's share of it nothing is marked. */
  const REACH = 0.12, DEAD = REACH * 0.36
  /** The head turned while the wheel is open points instead (input.ts `move`, and what is left of `turn()` each frame). */
  const aimBy = (r: number, u: number) => {
    // (A pad's right stick points too, locked or not, by touch or not: a pad alone has no mouse to point with. #382)
    if (!((!coarse.matches && o.input.locked) || o.input.device === 'pad') || (r === 0 && u === 0)) return
    aim = [aim[0] + r, aim[1] - u]
    const far = Math.hypot(aim[0], aim[1])
    if (far > REACH) aim = [(aim[0] * REACH) / far, (aim[1] * REACH) / far]
    if (far > DEAD * 0.4) { pie.dot([(aim[0] / REACH) * 0.94, (aim[1] / REACH) * 0.94]); const i = pie.towards(aim[0], aim[1], DEAD); if (i !== at) point(i) }
  }
  const point = (i: number) => { at = i; pie.mark(i); if (i >= 0 && wheel.contains(document.activeElement)) slots[i].focus() }
  /** The next slot round (by is 1 or -1), past empty ones. */
  const step = (by: number) => {
    const n = count()
    let i = at < 0 ? Math.max(0, entryOf(current())) : at
    for (let k = 0; k < n; k++) { i = ((i + by) % n + n) % n; if (L.groups[i].length) break }
    point(i)
  }
  /** Takes a slot's tool without opening the wheel (1 to 8): the one it shows, or, with one of its tools in hand already, its next. */
  const takeSlot = (e: number) => {
    const g = L.groups[e]
    if (!g?.length) return
    const now = current(), k = g.indexOf(now)
    const t = k >= 0 && g.length > 1 ? g[(k + 1) % g.length] : k >= 0 ? now : L.pickIn[e]
    L.pickIn[e] = t
    paint(e)
    if (t !== now) take(t)
  }
  const choose = (on: boolean, pick = false) => {
    if (on === open) return
    // (By touch the sky's panel open hides the tool's key: no wheel until it is folded.)
    if (on && coarse.matches && root.classList.contains('open')) return
    if (on && quickOpen) setQuickMenu(false)
    if (on) emotes.choose(false)
    if (!on) {
      if (pick && at >= 0 && L.groups[at].length && L.pickIn[at] !== NONE) take(L.pickIn[at])
      // (The focus was on a tool of the wheel, which is now hidden: it goes back to the key that opened it.)
      const focused = wheel.contains(document.activeElement)
      open = false; pie.show(false); at = -1; root.classList.remove('choosing'); html.classList.remove('choosing'); leave?.(); leave = null; held.setAttribute('aria-expanded', 'false')
      // (Back to the key that opened it when the keyboard did; else the keys go back to the world, as realm-ui's do.)
      if (focused && byKeys) held.focus()
      else if (focused) (document.activeElement as HTMLElement).blur()
      byKeys = false
      return
    }
    // (What is in hand shows on its slot, with its magazine in the hub.)
    const mine = entryOf(current())
    if (mine >= 0) L.pickIn[mine] = current()
    L.groups.forEach((_, e) => paint(e))
    open = true; aim = [0, 0]; from = null; moved = false; at = -1
    pie.held(mine); pie.mark(-1); pie.dot(null); pie.show(true); root.classList.add('choosing'); html.classList.add('choosing'); held.setAttribute('aria-expanded', 'true')
    // (One crisp mechanical click as it opens, #1330: the kit's recorded switch at a light cap's mass, silent unless the
    // player's click sounds are on.)
    kitCue('detent')
    // While it is open the keys and the mouse are its own: the body stands, and the mouse points at a tool.
    leave = o.input.push({
      // Every key is its own while it is open (`every`: Enter, B, Q and the rest mean nothing else meanwhile), and a key
      // held down that repeats is not pressed again: holding E to aim must not pick on its first repeat.
      name: 'choosing', solid: true, every: true,
      key: (code, e) => handleWheelKey(code, e, {
        byHold,
        isPad: o.input.device === 'pad',
        count: count(),
        hasSlot: (slot) => Boolean(L.groups[slot]?.length),
        ensureMarked: () => { if (at < 0) { const m = entryOf(current()); if (m >= 0) point(m) } },
        point,
        step,
        cycle,
        close: (pick = false) => choose(false, pick),
      }),
      // A click while the picture holds the pointer: the wedge pointed at. On none, the wheel stays (it is put away by a choice, Escape or Tab let go).
      use() { if (at >= 0) choose(false, true); return true },
      // A right click pins (or unpins) what the wedge pointed at shows, for the quick swap.
      rightClick() { if (at >= 0) pin(at); return true },
      // The head is not turned while it is open: what turned it points at a wedge (the walk that reads `turn()` each frame
      // would take a pad's stick before the wheel saw it).
      move(dx, dy) { aimBy(dx, dy); return true },
      // The mouse's wheel goes through the marked wedge's tools; with none marked, round the wedges.
      wheel(dy) { if (at >= 0 && L.groups[at].length > 1) cycle(dy > 0 ? 1 : -1); else step(dy > 0 ? 1 : -1); return true },
    })
  }
  // The mouse, free (no pointer lock): its direction from the middle marks, once it has moved from where it was when the wheel came.
  addEventListener('pointermove', (e) => {
    if (!open || e.pointerType === 'touch' || document.pointerLockElement) return
    if (!from) { from = [e.clientX, e.clientY]; return }
    if (!moved && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 4) return
    moved = true
    const i = pie.at(e.clientX, e.clientY)
    if (i !== at) point(i)
  })
  // A click or a tap on a wedge picks it where it was pressed: a tap on the tool's key opens the wheel, and the click of
  // that tap is no choice. (A click from the keys has no press, detail 0: the focused slot's own, below.)
  // By touch, handle wedge selection directly on pointerdown -> pointerup so picking works while the other thumb is running.
  let pressed = -1
  let touchPick: number | null = null
  let discSkipClickUntil = 0
  const bindLayout = (l: typeof L) => {
    const disc = l.pie.el.querySelector<HTMLElement>('.pie')!
    // (The free mouse's right click on a wedge pins it, as the held pointer's does.)
    disc.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!open) return; const i = pie.at(e.clientX, e.clientY, true); if (i >= 0) { point(i); pin(i) } })
    disc.addEventListener('pointerdown', (e) => {
      // (The hub's arrows are buttons of their own: their tap is theirs, not a slot's.)
      if ((e.target as Element | null)?.closest?.('.hub-arrow')) { pressed = -1; return }
      pressed = pie.at(e.clientX, e.clientY, true)
      if (e.pointerType === 'touch') {
        e.preventDefault()
        e.stopPropagation()
        touchPick = e.pointerId
        try { disc.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
        if (pressed >= 0) point(pressed)
      }
    })
    disc.addEventListener('pointermove', (e) => {
      if (touchPick === null || e.pointerId !== touchPick) return
      const i = pie.at(e.clientX, e.clientY, true)
      if (i !== at) point(i)
    })
    disc.addEventListener('pointerup', (e) => {
      if (touchPick === null || e.pointerId !== touchPick) return
      e.preventDefault()
      e.stopPropagation()
      touchPick = null
      const i = pie.at(e.clientX, e.clientY, true)
      pressed = -1
      discSkipClickUntil = performance.now() + 400
      if (i >= 0) { dismissedAt = performance.now(); point(i); choose(false, true) }
    })
    for (const ev of ['pointercancel', 'lostpointercapture'] as const) {
      disc.addEventListener(ev, (e) => {
        if (touchPick !== null && e.pointerId === touchPick) { touchPick = null; pressed = -1 }
      })
    }
    disc.addEventListener('click', (e) => {
      if (e.detail === 0) return
      if (performance.now() < discSkipClickUntil) { discSkipClickUntil = 0; e.preventDefault(); return }
      const i = pie.at(e.clientX, e.clientY, true), was = pressed
      pressed = -1
      if (i >= 0 && i === was) { point(i); choose(false, true) }
    })
    l.pie.slots.forEach((s, i) => s.addEventListener('click', (e) => { if (e.detail === 0 && l === L) { point(i); choose(false, true) } }))
  }
  bindLayout(L)
  const setExperimental = (enabled: boolean) => {
    const nextEnabled = Boolean(enabled)
    if (nextEnabled === experimentalEnabled) return
    if (open) choose(false)
    experimentalEnabled = nextEnabled
    if (!experimentalEnabled && EXPERIMENTAL_TOOLS.has(name(current()))) {
      const firstSafe = activeToolIndices()[0] ?? 0
      take(firstSafe)
    }
    L.pie.el.remove()
    L = layout()
    pie = L.pie
    wheel = pie.el
    slots = pie.slots
    wheel.classList.add('had')
    L.groups.forEach((_, e) => paint(e))
    bindLayout(L)
  }
  // By touch, a tap away from the disc (not a thumb that steers: a short touch that stays where it was) puts it away as it was.
  const taps = new Map<number, { x: number; y: number; t: number }>()
  let dismissedAt = 0
  addEventListener('pointerdown', (e) => { dismissedAt = 0; if (open && e.pointerType === 'touch' && !wheel.querySelector('.pie')!.contains(e.target as Node) && !toolkey.contains(e.target as Node)) taps.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now() }) }, true)
  addEventListener('pointerup', (e) => { const t = taps.get(e.pointerId); taps.delete(e.pointerId); if (open && t && performance.now() - t.t < 350 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 12) { dismissedAt = performance.now(); choose(false) } }, true)
  addEventListener('click', (e) => { if (performance.now() - dismissedAt < 350) { dismissedAt = 0; e.preventDefault(); e.stopImmediatePropagation() } }, true)
  addEventListener('pointercancel', (e) => taps.delete(e.pointerId), true)
  // toolWheel let go: before the pie came, a tap, which toggles holster; after, what is pointed at is the choice, and nothing pointed
  // at puts it away as it was.
  let tabTimer = 0
  addEventListener('keyup', (e) => {
    if (!actions.matches('toolWheel', e.code)) return
    if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0; toggleHolster(); return }
    if (!open || !byHold) return
    if (at >= 0) choose(false, true)
    else choose(false)
  })
  // (A window left never hears toolWheel come up: the wheel goes as it was, however it was opened, and with it the slow
  // motion, #1330. A hidden page too.)
  addEventListener('blur', () => { if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0 } if (open) choose(false) })
  document.addEventListener('visibilitychange', () => { if (document.hidden && open) choose(false) })

  // ── GTA-style Quick World / Sandbox Menu (KeyK / D-pad ->): hidden at rest, slim top-left hardware plate when open ──
  let quickActions: QuickMenuActions = o.quickActions ? { ...o.quickActions } : {}
  let quickOpen = false
  let quickPrevFocus: HTMLElement | null = null
  let leaveQuick: (() => void) | null = null
  let leaveQuickModal: (() => void) | null = null
  let quickHold: { hands: Hands; offer: Offer; timer?: ReturnType<typeof setTimeout>; unbindPointer?: () => void } | null = null
  let lastQuickOffersSig = ''
  let lastQuickWorldSig = ''

  type GlobalEngineQuick = {
    hands?: Hands
    summonCar?: () => unknown
    realmControls?: {
      sky?: { weather: string; set(w: string): void; hour: number | null; glide(h: number): void }
      fold?(on: boolean): void
    }
    phone?: { toggle?(): void }
    rewind?: { state?: string; end?: () => void }
  }
  const getGlobalEngine = (): GlobalEngineQuick | undefined => (globalThis as { engine?: GlobalEngineQuick }).engine
  const resolveHands = (): Hands | null => o.hands ?? getGlobalEngine()?.hands ?? null

  const quickEl = document.createElement('section')
  quickEl.className = 'vx-deck quick-menu'
  quickEl.setAttribute('role', 'dialog')
  quickEl.setAttribute('aria-modal', 'true')
  quickEl.setAttribute('aria-label', 'Quick menu')
  quickEl.hidden = true
  quickEl.innerHTML =
    '<div class="qm-plate">' +
      '<div class="qm-hdr">' +
        '<div class="qm-title"><strong>Quick Menu</strong><span class="qm-bind-pill"></span></div>' +
        '<button class="vx-hw-key qm-close" type="button" aria-label="Close quick menu" title="Close (Esc)">&times;</button>' +
      '</div>' +
      '<div class="qm-body">' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>Sandbox &amp; Rules</span><span class="qm-count"></span></div>' +
          '<div class="qm-offers"></div>' +
        '</div>' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>World &amp; Vehicle</span><output class="qm-clock" aria-live="off"></output></div>' +
          '<div class="qm-world-grid">' +
            '<button class="vx-hw-key qm-btn qm-summon" type="button"><span class="qm-btn-main"><span class="qm-lbl">Summon car</span></span><span class="qm-tag qm-summon-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-repair" type="button" hidden><span class="qm-btn-main"><span class="qm-lbl">Repair car</span></span><span class="qm-tag qm-repair-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-rain" type="button" aria-pressed="false"><span class="qm-btn-main"><span class="qm-lbl">Rain</span></span><span class="qm-tag qm-rain-state">Off</span></button>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-hour-back" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time -30m</span></span></button>' +
              '<button class="vx-hw-key qm-btn qm-hour-fwd" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time +30m</span></span></button>' +
            '</div>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-phone" type="button"><span class="qm-btn-main"><span class="qm-lbl">Phone</span></span><span class="qm-tag qm-phone-kbd"></span></button>' +
              '<button class="vx-hw-key qm-btn qm-settings" type="button"><span class="qm-btn-main"><span class="qm-lbl">Settings</span></span><span class="qm-tag qm-settings-kbd"></span></button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="qm-foot"><span class="qm-hint"></span></div>' +
    '</div>'
  root.append(quickEl)

  const qmBindPill = quickEl.querySelector<HTMLElement>('.qm-bind-pill')!
  const qmCloseBtn = quickEl.querySelector<HTMLButtonElement>('.qm-close')!
  const qmCount = quickEl.querySelector<HTMLElement>('.qm-count')!
  const qmOffersHost = quickEl.querySelector<HTMLElement>('.qm-offers')!
  const qmClockOut = quickEl.querySelector<HTMLOutputElement>('.qm-clock')!
  const qmSummonBtn = quickEl.querySelector<HTMLButtonElement>('.qm-summon')!
  const qmSummonKbd = quickEl.querySelector<HTMLElement>('.qm-summon-kbd')!
  const qmRepairBtn = quickEl.querySelector<HTMLButtonElement>('.qm-repair')!
  const qmRepairKbd = quickEl.querySelector<HTMLElement>('.qm-repair-kbd')!
  const qmRainBtn = quickEl.querySelector<HTMLButtonElement>('.qm-rain')!
  const qmRainState = quickEl.querySelector<HTMLElement>('.qm-rain-state')!
  const qmHourBackBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-back')!
  const qmHourFwdBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-fwd')!
  const qmPhoneBtn = quickEl.querySelector<HTMLButtonElement>('.qm-phone')!
  const qmPhoneKbd = quickEl.querySelector<HTMLElement>('.qm-phone-kbd')!
  const qmSettingsBtn = quickEl.querySelector<HTMLButtonElement>('.qm-settings')!
  const qmSettingsKbd = quickEl.querySelector<HTMLElement>('.qm-settings-kbd')!
  const qmHint = quickEl.querySelector<HTMLElement>('.qm-hint')!

  const QUICK_FOCUSABLE = 'button:not(:disabled), [tabindex]:not([tabindex="-1"])'
  const quickFocusables = (): HTMLElement[] =>
    [...quickEl.querySelectorAll<HTMLElement>(QUICK_FOCUSABLE)].filter((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)

  const endQuickHold = () => {
    if (!quickHold) return
    const heldOffer = quickHold
    quickHold = null
    if (heldOffer.timer !== undefined) clearTimeout(heldOffer.timer)
    heldOffer.unbindPointer?.()
    for (const el of qmOffersHost.querySelectorAll<HTMLElement>('.qm-offer[aria-pressed="true"]')) {
      el.removeAttribute('aria-pressed')
    }
    heldOffer.hands.do(heldOffer.offer, 'up')
  }

  const formatQuickHour = (h: number | null | undefined): string => {
    if (h === null || h === undefined || !Number.isFinite(h)) return '--:--'
    const mins = Math.round((((h % 24) + 24) % 24) * 60) % 1440
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`
  }

  const offerGlyph = (offer: Offer & { code?: string }): string => {
    const dyn = actions.dynamicCodeOf(`offer:${offer.rule}/${offer.id}`)
    const code = dyn || offer.code || ''
    return code ? formatKeyCode(code) : '—'
  }

  const renderQuickOffers = (force = false) => {
    const h = resolveHands()
    const offered = h?.offered ?? []
    const sig = offered.map((of) => `${of.rule}/${of.id}\0${of.word}\0${of.hold ? 1 : 0}\0${offerGlyph(of)}`).join('\n')
    if (!force && sig === lastQuickOffersSig) return
    lastQuickOffersSig = sig
    qmCount.textContent = offered.length ? String(offered.length) : '0'

    const activeEl = document.activeElement
    const focusedOffer = activeEl instanceof HTMLElement && qmOffersHost.contains(activeEl)
      ? activeEl.dataset.qmOffer ?? null
      : null

    if (!offered.length) {
      const empty = document.createElement('p')
      empty.className = 'qm-empty'
      empty.textContent = 'No active rule offers right now.'
      qmOffersHost.replaceChildren(empty)
      if (focusedOffer) {
        const items = quickFocusables()
        ;(items.find((el) => el !== qmCloseBtn) ?? items[0])?.focus()
      }
      return
    }

    const buttons = offered.map((offer) => {
      const id = `${offer.rule}/${offer.id}`
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'vx-hw-key qm-btn qm-offer'
      b.dataset.qmOffer = id
      const main = document.createElement('span')
      main.className = 'qm-btn-main'
      const kbd = document.createElement('kbd')
      kbd.className = 'qm-kbd'
      kbd.textContent = offerGlyph(offer)
      const lbl = document.createElement('span')
      lbl.className = 'qm-lbl'
      lbl.textContent = offer.word
      main.append(kbd, lbl)
      const tag = document.createElement('span')
      tag.className = 'qm-tag'
      tag.textContent = offer.hold ? 'Hold' : 'Tap'
      b.append(main, tag)
      if (offer.hold) {
        if (quickHold?.offer.rule === offer.rule && quickHold?.offer.id === offer.id) {
          b.setAttribute('aria-pressed', 'true')
        }
        b.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 && e.pointerType === 'mouse') return
          e.preventDefault()
          try { b.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
          endQuickHold()
          const cur = resolveHands()
          if (!cur) return
          const pointerId = e.pointerId
          const onWinPointerEnd = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          }
          addEventListener('pointerup', onWinPointerEnd, true)
          addEventListener('pointercancel', onWinPointerEnd, true)
          const unbindPointer = () => {
            removeEventListener('pointerup', onWinPointerEnd, true)
            removeEventListener('pointercancel', onWinPointerEnd, true)
          }
          quickHold = { hands: cur, offer, unbindPointer }
          b.setAttribute('aria-pressed', 'true')
          cur.do(offer, 'down')
        })
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
          b.addEventListener(ev, () => {
            if (ev === 'lostpointercapture' && !b.isConnected) return
            b.removeAttribute('aria-pressed')
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          })
        }
        // Keyboard / gamepad A (`detail === 0`) tap route for held offers so nothing sticks down.
        b.addEventListener('click', (e) => {
          if (e.detail !== 0) return
          const cur = resolveHands()
          if (!cur) return
          endQuickHold()
          cur.do(offer, 'down')
          b.setAttribute('aria-pressed', 'true')
          const hold: NonNullable<typeof quickHold> = { hands: cur, offer }
          hold.timer = setTimeout(() => {
            if (quickHold === hold) endQuickHold()
          }, 160)
          quickHold = hold
        })
      } else {
        b.addEventListener('click', () => {
          resolveHands()?.do(offer)
        })
      }
      return b
    })
    qmOffersHost.replaceChildren(...buttons)
    if (focusedOffer) {
      const restoreBtn = buttons.find((b) => b.dataset.qmOffer === focusedOffer) ?? buttons[0]
      restoreBtn?.focus()
    }
  }

  const syncQuickWorld = (force = false) => {
    const dev = o.input.device === 'pad' ? 'pad' : coarse.matches ? 'touch' : 'keyboard'
    const eng = getGlobalEngine()
    const sky = eng?.realmControls?.sky
    const raining = sky?.weather === 'rain'
    const clockText = formatQuickHour(sky?.hour)
    const bindPill = actions.glyph('quickMenu', dev)
    const summonGlyph = actions.glyph('grab', 'keyboard')
    const canSummon = quickActions.canSummonCar ? quickActions.canSummonCar() : true
    const canRepair = Boolean(quickActions.repairCar && (quickActions.canRepairCar ? quickActions.canRepairCar() : true))
    const repairGlyph = actions.glyph('vehicleAction', dev)
    const phoneGlyph = actions.glyph('phone', dev)
    const settingsGlyph = actions.glyph('settings', dev)
    const hintText = dev === 'pad'
      ? 'D-pad Navigate · A Select · B Close'
      : dev === 'touch'
        ? 'Tap action · × Close'
        : '↑↓ Navigate · ↵ Select · Esc Close'
    const sig = `${dev}|${raining ? 1 : 0}|${clockText}|${bindPill}|${summonGlyph}|${canSummon ? 1 : 0}|${canRepair ? 1 : 0}|${repairGlyph}|${phoneGlyph}|${settingsGlyph}|${hintText}`
    if (!force && sig === lastQuickWorldSig) return
    lastQuickWorldSig = sig
    qmBindPill.textContent = bindPill
    qmSummonBtn.hidden = !canSummon
    qmSummonBtn.disabled = !canSummon
    qmSummonKbd.textContent = summonGlyph
    qmRepairBtn.hidden = !canRepair
    qmRepairBtn.disabled = !canRepair
    qmRepairKbd.textContent = repairGlyph
    qmRainBtn.setAttribute('aria-pressed', String(raining))
    qmRainState.textContent = raining ? 'On' : 'Off'
    qmClockOut.value = clockText
    qmPhoneKbd.textContent = phoneGlyph
    qmSettingsKbd.textContent = settingsGlyph
    qmHint.textContent = hintText
  }

  const syncQuickMenu = (force = false) => {
    renderQuickOffers(force)
    syncQuickWorld(force)
  }

  const hasOtherQuickModal = () =>
    html.classList.contains('phone-open') ||
    [...document.querySelectorAll('dialog[open], [aria-modal="true"], [popover]:popover-open, #ask.open')]
      .some((el) => el !== quickEl && !el.closest('[hidden]'))

  const setQuickMenu = (on: boolean) => {
    if (on === quickOpen) return
    if (on) {
      if (!o.engaged()) return
      if (open || root.classList.contains('open') || hasOtherQuickModal()) return
      const hsm = getActiveAppHsm()
      hsm.releasePointerLock('quick-menu')
      quickPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      quickOpen = true
      quickEl.hidden = false
      quickEl.dataset.padMenu = ''
      html.classList.add('quick-menu-open')
      leaveQuickModal ??= hsm.pushModal({
        id: 'quick-menu',
        kind: 'quick-menu',
        priority: 10,
        pausesSim: false,
        releasesPointerLock: false,
        blocksSettingsEscape: true,
        captureKeys: true,
        onKeyDown: (ev) => handleQuickMenuKeyDown(ev),
        onEscape: () => { setQuickMenu(false); return true },
      })
      leaveQuick = o.input.push({
        name: 'quick-menu',
        solid: true,
        still: true,
        text: true,
        cancel: () => setQuickMenu(false),
      })
      syncQuickMenu(true)
      const items = quickFocusables()
      const first = items.find((el) => el !== qmCloseBtn) ?? items[0]
      first?.focus({ focusVisible: true } as FocusOptions)
      return
    }
    endQuickHold()
    quickOpen = false
    quickEl.hidden = true
    delete quickEl.dataset.padMenu
    html.classList.remove('quick-menu-open')
    leaveQuickModal?.()
    leaveQuickModal = null
    leaveQuick?.()
    leaveQuick = null
    const restore = quickPrevFocus
    quickPrevFocus = null
    if (restore && restore.isConnected && restore.getClientRects().length > 0 && !quickEl.contains(restore)) {
      restore.focus()
    } else if (document.activeElement instanceof HTMLElement && quickEl.contains(document.activeElement)) {
      document.activeElement.blur()
    }
  }

  qmCloseBtn.addEventListener('click', () => setQuickMenu(false))
  qmSummonBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.summonCar) quickActions.summonCar()
    else getGlobalEngine()?.summonCar?.()
  })
  qmRepairBtn.addEventListener('click', () => {
    setQuickMenu(false)
    quickActions.repairCar?.()
  })
  qmRainBtn.addEventListener('click', () => {
    if (quickActions.toggleRain) quickActions.toggleRain()
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.set(sky.weather === 'rain' ? 'clear' : 'rain')
    }
    syncQuickWorld(true)
  })
  const stepQuickHour = (delta: number) => {
    if (quickActions.stepHour) quickActions.stepHour(delta)
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.glide((sky.hour ?? 12) + delta)
    }
    syncQuickWorld(true)
  }
  qmHourBackBtn.addEventListener('click', () => stepQuickHour(-0.5))
  qmHourFwdBtn.addEventListener('click', () => stepQuickHour(0.5))
  qmPhoneBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openPhone) quickActions.openPhone()
    else getGlobalEngine()?.phone?.toggle?.()
  })
  qmSettingsBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openSettings) quickActions.openSettings()
    else getGlobalEngine()?.realmControls?.fold?.(false)
  })

  // Capture-phase keyboard handling while Quick Menu is open, routed via AppHsm (#1493):
  // prevents Escape from falling through to Settings and ArrowUp from leaking through to Phone.
  const handleQuickMenuKeyDown = (ev: KeyEventLike): boolean => {
    if (!quickOpen) return false
    const e = ev as unknown as KeyboardEvent
    if (e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (!e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey && actions.matches('quickMenu', e.code)) {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (e.code === 'Tab' || e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const items = quickFocusables()
      if (!items.length) return false
      e.preventDefault()
      e.stopImmediatePropagation()
      const cur = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
      const stepBy = (e.code === 'ArrowUp' || (e.code === 'Tab' && e.shiftKey)) ? -1 : 1
      const nextIdx = cur < 0 ? (stepBy < 0 ? items.length - 1 : 0) : (cur + stepBy + items.length) % items.length
      items[nextIdx]?.focus({ focusVisible: true } as FocusOptions)
      return true
    }
    return false
  }

  addEventListener('pointerdown', (e) => {
    if (!quickOpen) return
    if (e.target instanceof Node && quickEl.contains(e.target)) return
    setQuickMenu(false)
  }, true)

  const onQuickMenuKey = (e: KeyboardEvent) => {
    if (!o.engaged() || e.altKey || e.ctrlKey || e.metaKey) return false
    if (e.repeat) return quickOpen
    if (quickOpen) {
      setQuickMenu(false)
      return true
    }
    if (open || root.classList.contains('open') || hasOtherQuickModal()) return false
    setQuickMenu(true)
    return quickOpen
  }
  let boundQuickCode = ''
  let unbindQuickKey: (() => void) | null = null
  const syncQuickKeyBinding = () => {
    const next = actions.codeOf('quickMenu')
    if (next === boundQuickCode) return
    unbindQuickKey?.()
    unbindQuickKey = null
    boundQuickCode = next
    if (next) unbindQuickKey = o.input.always(next, onQuickMenuKey) ?? null
  }
  syncQuickKeyBinding()

  actions.onChange(() => {
    wandKeyed()
    lastHeldKey = ''
    syncQuickKeyBinding()
    if (quickOpen) syncQuickMenu(true)
  })

  // Keys: toolWheel opens the wheel when held, swaps back when tapped (wheel), or goes to the next tool (context, quiet).
  const tools = mode === 'wheel' ? null : root.querySelector<HTMLElement>('.tools')
  // (realm-ui lays the bank along the bottom on a desk; here it stands in a column at the right edge.)
  // (Set every frame it is not so, below: realm-ui lays the bank again when the pointer's kind changes.)
  let flashUntil = 0
  const flash = () => { flashUntil = performance.now() + 1600 }
  o.input.push({
    name: 'tools',
    key(code, e) {
      if (!o.engaged()) return false
      if (code === TOOL_WHEEL) { if (mode === 'wheel') { byHold = false; choose(!open) } else { next(1); flash() } return true }
      // 1 to 8 take the wheel's slot of that number (#1330), as printed on it; the realm's own numbers past 8 are not the
      // wheel's, so they take nothing here. (The wand's own numbers, while it is held, are its.)
      if (mode === 'wheel' && !o.wand?.held && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const d = /^Digit([1-8])$/.exec(code)
        if (d) { if (!e.repeat) takeSlot(Number(d[1]) - 1); return true }
        if (/^(Digit9|Digit0|Minus|Equal)$/.test(code)) return true
      }
      if (!actions.matches('toolWheel', code) || e.altKey || e.ctrlKey || e.metaKey) return false
      e.preventDefault()
      if (e.repeat || tabTimer) return true
      if (mode !== 'wheel') { next(e.shiftKey ? -1 : 1); flash(); return true }
      // (Opened only once it is held: a tap must not stop the body, which the open pie does.)
      tabTimer = setTimeout(() => { tabTimer = 0; if (o.engaged() && o.input.live('tools')) { byHold = true; choose(true) } }, TAB_HOLD_MS) as unknown as number
      return true
    },
    cancel() { if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0 } },
    // On foot the mouse's wheel goes through the tools (flying, it is still the speed).
    wheel(dy) { if (mode === 'wheel' || !o.me.on) return false; next(dy > 0 ? 1 : -1); flash(); return true },
  })
  // The emotes are a wheel of their own (emote-wheel.ts). What is in hand is put away for one, and taking anything up ends it.
  const emotes = emoteWheel({
    root,
    input: o.input,
    emotes: () => o.emotes?.() ?? [],
    ready: () => o.engaged() && o.me.canEmote && !o.vehicle?.() && !(coarse.matches && root.classList.contains('open')),
    start(name) { if (o.me.emote(name) && current() >= 0) take(-1) },
    opening() { if (open) choose(false); if (quickOpen) setQuickMenu(false) },
  })
  // (Opened from the keyboard, a click with no pointer, the focus goes to the tool held, so a reader says where it is.)
  held.addEventListener('click', () => { byHold = false; choose(!open) })
  // Enter on the focused key opens the wheel there, the focus on the tool held: the key has it before the page's own (Enter
  // opens the line to ask on). Jump is the world's even here (it jumps, and opens the canopy): the key does not take it.
  // Escape gives the keys back to the world.
  held.addEventListener('keydown', (e) => {
    if (open) return
    if (actions.matches('jump', e.code)) { e.preventDefault(); return }
    if (e.code === 'Escape') { held.blur(); return }
    if (e.code !== 'Enter') return
    e.preventDefault(); e.stopPropagation()
    if (e.repeat) return
    byHold = false; byKeys = true; choose(true); point(entryOf(current())); slots[at]?.focus()
  })
  // By touch: down on the tool's key opens the wheel; a slide onto a wedge and let go picks it, a tap leaves it open for a tap on one.
  let slide: { id: number; x: number; y: number; far: boolean } | null = null
  toolkey.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    if (mode !== 'wheel') { next(1); flash(); return }
    if (open) { choose(false); return }
    try { toolkey.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
    byHold = false; slide = { id: e.pointerId, x: e.clientX, y: e.clientY, far: false }; choose(true)
  })
  // (Over the disc only: the key is off to one side of it, and a twitch of the finger there is no direction.)
  toolkey.addEventListener('pointermove', (e) => {
    if (!slide || slide.id !== e.pointerId || (!slide.far && Math.hypot(e.clientX - slide.x, e.clientY - slide.y) < 22)) return
    slide.far = true
    const i = pie.at(e.clientX, e.clientY, true)
    if (i !== at) point(i)
  })
  const lift = (e: PointerEvent) => { if (!slide || slide.id !== e.pointerId) return; const far = slide.far; slide = null; if (far) choose(false, at >= 0) }
  toolkey.addEventListener('pointerup', lift)
  // (A slide the system took away, a gesture of its own, is no choice: the wheel closes as it was.)
  toolkey.addEventListener('pointercancel', (e) => { if (!slide || slide.id !== e.pointerId) return; slide = null; choose(false) })
  // A press of the page's own that the hand made gives the keys back to the world (as realm-ui does).
  for (const el of [held, toolkey]) el.addEventListener('pointerup', () => setTimeout(() => el.blur()))

  // ── The place's name: shown for a few seconds when it changes (bay.ts writes it) ──
  let arrived = 0
  let placeName = ''
  const named = () => { arrived = performance.now() }
  // (bay.ts writes `street · nearest address` every half second: only another street is an arrival, not the next house number.)
  const street = (el: Element) => (el.textContent ?? '').split('·')[0].trim()
  const watchName = () => { const where = document.getElementById('where'); if (!where) return false; new MutationObserver(() => { const now = street(where); if (now !== placeName) { placeName = now; named() } }).observe(where, { childList: true, characterData: true, subtree: true }); placeName = street(where); return true }
  if (!watchName()) { const wait = setInterval(() => { if (watchName()) clearInterval(wait) }, 500) }

  // ── quiet: the controls are put away while the picture holds the pointer, and by touch a moment after the last touch ──
  // (Idle is no pointer down for five seconds: a thumb steering, or a finger on the hour's fader, is not idle however long it stays.)
  let touched = performance.now()
  const down = new Set<number>()
  addEventListener('pointerdown', (e) => { down.add(e.pointerId); touched = performance.now() }, true)
  for (const t of ['pointerup', 'pointercancel'] as const) addEventListener(t, (e) => { down.delete(e.pointerId); touched = performance.now() }, true)
  const idle = (now: number) => down.size === 0 && now - touched > 5000 && !root.classList.contains('open')

  // ── Every frame ──
  let shownTool = -2, b: Box | null = null, inside = false, stickOver = false, panelWas = false
  let looked = false, floatShown = false, askWasOpen = false, lastTouch = coarse.matches
  const CUES_PREF = 'vw.cuesRetired.v1'
  const did = { chute: 0, flew: false, landed: 0 }
  try {
    const raw = save.prefs.getItem(CUES_PREF)
    if (raw) {
      const p = JSON.parse(raw) as Partial<typeof did>
      if (typeof p.chute === 'number' && Number.isFinite(p.chute)) did.chute = Math.max(0, Math.min(99, p.chute | 0))
      if (typeof p.flew === 'boolean') did.flew = p.flew
      if (typeof p.landed === 'number' && Number.isFinite(p.landed)) did.landed = Math.max(0, Math.min(99, p.landed | 0))
    }
  } catch { /* unreadable pref starts fresh */ }
  const saveDid = () => { try { save.prefs.setItem(CUES_PREF, JSON.stringify(did)) } catch { /* not kept */ } }
  let wasOn = true, wasCanopy = false, flyingSince = 0, afootMs = 0, offSince = 0
  let lastKitScan = -Infinity, lastElProbe = -Infinity, wasRiding = false, wasDriving = false, wasShooter = false, wasReloadVis = false, kitPending = false, touchDecorated = false
  let lastHeldKey = ''
  let askEl: HTMLElement | null = null
  let reloadEl: HTMLElement | null = null
  let askVoxelEl: HTMLElement | null = null
  let aimMetAt = -Infinity
  let driveEl: HTMLElement | null = null, wasDriveVis = false
  placeEnterKey()
  let cuePos: [number, number] | null = null
  let aimElCache: HTMLElement | null = null
  let cueReadShown: HTMLElement = fly
  let cueReadChute = false, cueReadFly = false, cueReadLand = false, cueReadAimBody = false
  const cueLayout = cachedLayoutRead(() => {
    const cueZoom = hudZoom(cues)
    // Measure each active cue element directly (valid even before `.on` is toggled because `.cue` always lays out its
    // intrinsic box) so all DOM reads batch strictly before class/style writes (#1491).
    let rawW = 0, rawH = 0, activeCount = 0
    for (const [el, on] of [[chute, cueReadChute], [fly, cueReadFly], [land, cueReadLand]] as const) {
      if (!on) continue
      rawW = Math.max(rawW, el.offsetWidth)
      rawH += el.offsetHeight
      activeCount++
    }
    if (activeCount > 1) rawH += 6 * (activeCount - 1)
    if (!rawW || !rawH) { rawW = cues.offsetWidth; rawH = cues.offsetHeight }
    const w = rawW * cueZoom, h = rawH * cueZoom
    const { lift, bleed } = solidOf(cueReadShown)
    const keys: Box[] = []
    for (const el of root.querySelectorAll<HTMLElement>('.act .use, .act .shoot, .act .reload, .act .aim, .act .up, .act .down, .act .walks, .act .toolkey, .held, [data-panel="ammo-vitals"]')) {
      if (!el.offsetParent) continue
      const r = el.getBoundingClientRect(), k = solidOf(el)
      keys.push({ left: r.left - k.lift - k.bleed, top: r.top - k.lift - k.bleed, right: r.right + k.bleed, bottom: r.bottom + k.bleed })
    }
    for (const el of document.querySelectorAll<HTMLElement>('#minimap, #ask-row, #where, [data-panel="phone-trigger"], [data-panel="radio-trigger"]')) {
      if (!el.offsetParent) continue
      const r = el.getBoundingClientRect(), k = solidOf(el)
      keys.push({ left: r.left - k.lift - k.bleed, top: r.top - k.lift - k.bleed, right: r.right + k.bleed, bottom: r.bottom + k.bleed })
    }
    if (!aimElCache || !aimElCache.isConnected) aimElCache = document.getElementById('aim')
    const aimVisible = Boolean(aimElCache && (aimElCache.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true))
    const aimActive = Boolean(aimElCache && (aimVisible || cueReadAimBody || html.classList.contains('aim-body')))
    const aimClear = 14
    let aimBox: Box | null = null
    if (aimActive && aimElCache) {
      const r = aimElCache.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) aimBox = { left: r.left - aimClear, top: r.top - aimClear, right: r.right + aimClear, bottom: r.bottom + aimClear }
    }
    return { zoom: cueZoom, w, h, lift, bleed, keys, aimBox }
  }, 500)
  // (Written only when it moves: a style written a frame, even the value it had, is a style the browser works out again.)
  const placed = new WeakMap<HTMLElement, string>()
  // x and y are screen px; the element draws at the HUD zoom (#1184), so its own px are screen px over that zoom.
  const place = (el: HTMLElement, x: number, y: number, zoom?: number) => { const z = zoom ?? hudZoom(el), v = `${Math.round(x / z)}px ${Math.round(y / z)}px`; if (placed.get(el) !== v) { placed.set(el, v); el.style.translate = v } }
  o.watch((gap) => {
    flushKit()
    // (The wheel's keys are gone from under it, a menu or a death pushed over it: it goes too, and the world's pace with it.)
    if (open && !o.input.live('choosing')) choose(false)
    const eng = o.engaged()
    emotes.frame(isCoarse)
    if (o.me.emoting && current() >= 0) o.me.emote(null)
    if (o.ui.kit && !looked) {
      looked = true
      refreshAll(o.ui.kit)
    }
    if (!eng) return
    const now = performance.now(), touch = isCoarse
    if (wandKey) wandKeyed()
    // Ensure Ask collapsed trigger voxel backing & dynamically mounted riding keys are adopted into slim.
    // Scan immediately on state transitions or while a batched vehicle mount is draining; otherwise poll at ~0.7 Hz
    // so steady-state traversal avoids frequent querySelectorAll + offsetWidth layout reads.
    if (o.ui.kit) {
      const riding = html.classList.contains('riding')
      const driving = riding && html.classList.contains('driving')
      const shooterActive = html.classList.contains('shooter-hud')
      const modeChanged = riding !== wasRiding || driving !== wasDriving || shooterActive !== wasShooter || touch !== lastTouch
      const probeMissing = modeChanged || now - lastElProbe >= 400
      if (probeMissing) {
        lastElProbe = now
        if (!askEl || !askEl.isConnected) askEl = document.getElementById('ask')
        if (!reloadEl || !reloadEl.isConnected) reloadEl = root.querySelector<HTMLElement>('.act .reload')
        if (!driveEl || !driveEl.isConnected) driveEl = root.querySelector<HTMLElement>('.act .drive')
      }
      const askOpen = !!askEl?.classList.contains('open')
      const reloadVis = Boolean(reloadEl && reloadEl.isConnected && !reloadEl.hidden)
      const driveVis = Boolean(driveEl && driveEl.isConnected && !driveEl.hidden)
      const stateChanged = askOpen !== askWasOpen || modeChanged || reloadVis !== wasReloadVis || driveVis !== wasDriveVis
      if (stateChanged || kitPending || now - lastKitScan >= 1500) {
        lastKitScan = now
        kitPending = false
        if (!wandKey) wandKeyed()
        if (!askVoxelEl || !askVoxelEl.isConnected) askVoxelEl = document.querySelector<HTMLElement>('#ask-row .ask-voxel')
        const askVoxel = askVoxelEl
        if (askVoxel && !askOpen) {
          const needAdopt = !askVoxel.hasAttribute('data-vx-live')
          const needRefresh = !needAdopt && (askWasOpen || lastTouch !== touch)
          if ((needAdopt || needRefresh) && askVoxel.offsetWidth && askVoxel.offsetHeight) {
            if (needAdopt) o.ui.kit.adopt(askVoxel)
            else o.ui.kit.refresh?.(askVoxel)
          }
        }
        askWasOpen = askOpen
        wasRiding = riding
        wasDriving = driving
        wasShooter = shooterActive
        wasReloadVis = reloadVis
        wasDriveVis = driveVis
        // The phone & radio keys beside Settings, slim voxel keys as the gear is (#255): made after the kit's first
        // look round, and shown and put away by display, so each is taken up whenever it is seen and not yet drawn.
        if (!touch) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="phone-trigger"] .vx-button:not([data-vx-live]), [data-panel="radio-trigger"] .vx-button:not([data-vx-live])')) if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
        if (riding) {
          const els = document.querySelectorAll<HTMLElement>('[data-panel="living"] :is(.vx-button, .vx-recess)')
          // Pass 1: icon decoration (DOM writes only) before reading layout to avoid 12x style/layout thrashing on mount (#255).
          if (driving && touch) {
            for (const el of els) {
              const act = el.dataset.act ?? ''
              if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act)
            }
          }
          // Pass 2: budget kit.adopt() to 2 buttons per frame so mounting a vehicle on mobile never stalls the main thread.
          const toAdopt: HTMLElement[] = []
          for (const el of els) {
            // (Driving by touch the keys are lenses, #1333: only the wheel's recess is the kit's.)
            if (driving && touch && el.classList.contains('vx-button')) continue
            if (!el.hasAttribute('data-vx-live') && el.offsetWidth && el.offsetHeight) {
              toAdopt.push(el)
              if (toAdopt.length >= 2) { kitPending = true; break }
            }
          }
          for (const el of toAdopt) o.ui.kit.adopt(el)
        } else if (!touch) {
          for (const el of document.querySelectorAll<HTMLElement>('[data-panel="summon"] .vx-button:not([data-vx-live]), #realm .act .vx-button:not([data-vx-live])')) {
            if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
          }
        }
        if (lastTouch !== touch) {
          lastTouch = touch
          refreshAll(o.ui.kit)
        }
      }
    } else if (!wandKey && now - lastKitScan >= 1500) {
      lastKitScan = now
      wandKeyed()
    }
    // Decorate touch action buttons with crisp SVG icons once mounted.
    if (touch && !touchDecorated) {
      const useEl = root.querySelector<HTMLElement>('.act .use')
      const shootEl = root.querySelector<HTMLElement>('.act .shoot')
      const reloadEl = root.querySelector<HTMLElement>('.act .reload')
      const aimEl = root.querySelector<HTMLElement>('.act .aim')
      const upEl = root.querySelector<HTMLElement>('.act .up')
      const walksEl = root.querySelector<HTMLElement>('.act .walks')
      const downEl = root.querySelector<HTMLElement>('.act .down')
      decorateAction(useEl, '<span class="ic"></span>', 'Use')
      decorateAction(shootEl, SHOOT_SVG, 'Shoot')
      decorateAction(reloadEl, RELOAD_SVG, 'Reload')
      decorateAction(aimEl, AIM_SVG, 'Aim')
      decorateAction(upEl, JUMP_SVG + CHUTE_SVG, 'Jump')
      decorateAction(walksEl, FLY_SVG + WALK_SVG, 'Fly')
      decorateAction(downEl, DOWN_SVG, 'Down')
      if (useEl && shootEl && reloadEl && aimEl && upEl && walksEl && downEl) {
        touchDecorated = true
        lensDirty = true
      }
    } else if (!touch) {
      touchDecorated = false
    }
    const nowDriving = html.classList.contains('driving')
    if (nowDriving !== lensDriving) {
      lensDriving = nowDriving
      lensDirty = true
    }
    if (touch && lensDirty) {
      lensDirty = false
      // (The driving keys' pictures first, without the kit too: a page with no kit still has them.)
      if (nowDriving) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="living"] .vx-button')) { const act = el.dataset.act ?? ''; if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act) }
      lensUp()
      lensObs?.takeRecords()
    }
    // (Come in: where one is, said once on arrival.)
    if (!inside) { inside = true; named(); afootMs = 0; wasOn = o.me.on }
    if (tools && tools.dataset.vxWay !== 'down') { tools.dataset.vxWay = 'down'; o.ui.kit?.refresh?.(tools) }
    const s = safe(), vw = innerWidth, vh = innerHeight
    b = body()
    const all = parts()
    // The aim's dot is not laid over the body: where the eye comes in close behind it (a thumb on the body walks it
    // back, on a phone on its side) the middle of the picture is the body, and the body is the mark then. (The dot as
    // drawn, index.html #aim: 5 px and its 1 px ring. Standing on a phone on its side the head is 4 px under it.)
    // It comes back only once clear for 300 ms: walking, the head bobs across it (10 times a second, measured).
    // Shoulder aim keeps the body on screen. A head inside the crosshair
    // must never hide it, even during the carry dot's 300 ms cooldown.
    const aimHalf = 3.5
    const dot: Box = { left: vw / 2 - aimHalf, top: vh / 2 - aimHalf, right: vw / 2 + aimHalf, bottom: vh / 2 + aimHalf }
    if (all.some((p) => meets(dot, p))) aimMetAt = now
    const wantAimBody = !shooterTelemetry?.raised && now - aimMetAt < 300
    // The tool's name and crisp icon on its keys (and on the mobile Use button).
    const t = current()
    if (t >= 0 && recent[0] !== t) { const k = recent.indexOf(t); if (k >= 0) recent.splice(k, 1); recent.unshift(t); recent.length = Math.min(recent.length, 16) }
    if (t !== shownTool) {
      shownTool = t
      const label = t < 0 ? 'Holstered' : name(t), ic = toolSvg(label)
      // (The pod: the tool's crisp voxel silhouette and its whole name; nothing at all while holstered, #1329.)
      held.querySelector('.ic')!.innerHTML = toolIcon(label) || ic
      held.querySelector('.name')!.textContent = label
      html.classList.toggle('holstered', t < 0)
      const wheelGlyph = o.input.device === 'pad' ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${wheelGlyph} to draw or hold ${wheelGlyph} to choose a tool` : `Tool: ${label}. Tap ${wheelGlyph} to holster or hold ${wheelGlyph} to choose another`)
      toolkey.querySelector('.ic')!.innerHTML = ic
      toolkey.querySelector('.name')!.textContent = short(label)
      toolkey.setAttribute('aria-label', mode === 'wheel' ? `Tool: ${label}. Hold and slide to choose another` : `Tool: ${label}. Tap for the next`)
      const useIc = root.querySelector<HTMLElement>('.act .use .ic')
      if (useIc) useIc.innerHTML = ic
      if (o.ui.kit && toolkey.offsetWidth) o.ui.kit.refresh?.(toolkey)
      cueLayout.invalidate()
    }
    // Ensure Use icon is populated once decorated even if tool did not change this frame.
    if (touch) {
      const useIc = useKey()?.getElementsByClassName('ic')[0]
      if (useIc && !useIc.firstElementChild) useIc.innerHTML = toolSvg(t < 0 ? 'Holstered' : name(t))
    }
    // What has been done, for the cues.
    const inInterior = html.classList.contains('in-interior')
    let didChanged = false
    if (o.me.canopy && !wasCanopy) { did.chute++; didChanged = true }
    wasCanopy = o.me.canopy
    // (Riding takes the body off its feet and puts it down again: that is neither a flight nor a landing.)
    if (o.vehicle?.() || inInterior) wasOn = true
    else {
      if (!o.me.on && wasOn) { if (!did.flew) didChanged = true; did.flew = true; flyingSince = now }
      if (o.me.on && !wasOn) { did.landed++; didChanged = true }
      wasOn = o.me.on
    }
    if (didChanged) saveDid()
    // (Off one's feet for more than half a second is a fall; a hop on a roof is over before then.)
    const off = !inInterior && o.me.on && o.me.aloft && !o.me.canopy
    if (!off) offSince = 0
    else if (!offSince) offSince = now
    const falling = off && now - offSince > 500
    const cueChute = !inInterior && falling && did.chute < 3
    // On mobile the Fly button is already visible in the thumb cluster: no redundant floating banner over the character.
    // On desktop show a brief, subtle [B] Fly cue for 12s of on-foot time on first arrival.
    if (!inInterior && !o.vehicle?.() && o.me.on && !o.me.aloft) afootMs += Math.min(gap, 100)
    const cueFly = !shooterTelemetry?.raised && !shooterTelemetry?.ads && !inInterior && !touch && !o.vehicle?.() && o.me.on && !o.me.aloft && !did.flew && afootMs < 12_000
    const cueLand = !inInterior && !touch && !o.me.on && did.landed < 2 && now - flyingSince < 5000
    // (By touch the Chute key's picture, not its name: "[Chute] Parachute" said the same thing twice, #255.)
    // (Each cue names the key of the device used last: a pad's own button, not a key it does not have. #382)
    const pad = o.input.device === 'pad'
    const dev = pad ? 'pad' : touch ? 'touch' : 'keyboard'
    if (cueChute) say(chute, pad ? PAD.a : touch ? 'Chute' : actions.glyph('jump', 'keyboard'), 'Parachute', touch && !pad ? CHUTE_SVG : undefined)
    if (cueFly) say(fly, actions.glyph('fly', dev), 'Fly')
    if (cueLand) say(land, actions.glyph('fly', dev), 'Walk')
    const heldKey = pad ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
    const rewindKey = actions.glyph('rewind', pad ? 'pad' : 'keyboard')
    if (heldKey !== lastHeldKey) {
      lastHeldKey = heldKey
      held.title = pad ? `LB · Choose tool   ${rewindKey} · Stop or start time` : `${heldKey} (hold) · Choose tool   ${heldKey} (tap) · Swap back   ${rewindKey} · Rewind time`
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${heldKey} to draw or hold ${heldKey} to choose a tool` : `Tool: ${name(t)}. Tap ${heldKey} to holster or hold ${heldKey} to choose another`)
    }
    const drawer = touch && root.classList.contains('open')
    const anyCue = cueChute || cueFly || cueLand
    const free = anyCue && !open && !quickOpen && !drawer && !somethingAsks()
    const wantChute = cueChute && free
    const wantFly = cueFly && free
    const wantLand = cueLand && free
    const cueActive = wantChute || wantFly || wantLand
    const shownCue = wantChute ? chute : wantFly ? fly : land

    // Read phase: batch cached/dirty-checked layout reads strictly BEFORE class/style writes (#1491).
    let cueGeom: { zoom: number; w: number; h: number; lift: number; bleed: number; keys: Box[]; aimBox: Box | null } | null = null
    if (cueActive) {
      cueReadShown = shownCue
      cueReadChute = wantChute
      cueReadFly = wantFly
      cueReadLand = wantLand
      cueReadAimBody = wantAimBody
      const cueBits = (wantChute ? 1 : 0) | (wantFly ? 2 : 0) | (wantLand ? 4 : 0)
      const layoutKey = `${vw}x${vh}|${touch ? 1 : 0}|${drawer ? 1 : 0}|${inInterior ? 1 : 0}|${wantAimBody ? 1 : 0}|${t}|${cueBits}|${said.get(shownCue) ?? ''}|${shownCue.hasAttribute('data-vx-live') ? 1 : 0}`
      cueGeom = cueLayout.get(layoutKey, now)
    }

    // Write phase: apply class toggles after layout reads so steady frames trigger zero synchronous reflows.
    html.classList.toggle('aim-body', wantAimBody)
    html.classList.toggle('drawer', drawer)
    for (const [el, want] of [[chute, wantChute], [fly, wantFly], [land, wantLand]] as const) {
      const was = el.classList.contains('on')
      if (was !== want) el.classList.toggle('on', want)
      if (want && !was && o.ui.kit) {
        const kbd = el.querySelector<HTMLElement>('.vx-kbd')
        if (kbd) o.ui.kit.refresh?.(kbd)
        o.ui.kit.refresh?.(el)
        cueLayout.invalidate()
      }
    }
    // Beside the body, on the side with more room; with no body seen, in the middle a third of the way up.
    const frameMs = Math.max(0, Math.min(gap, 100))
    if (cueActive && cueGeom) {
      const { zoom: cueZoom, w, h, lift, bleed, keys, aimBox } = cueGeom
      const up = lift + bleed, gapPx = 18
      let x: number, y: number
      if (b) {
        const right = vw - s.right - 16 - b.right, left = b.left - s.left - 16
        const room = w + up + bleed + gapPx
        if (right >= room || left >= room) {
          x = right >= room ? b.right + up + gapPx : b.left - bleed - gapPx - w
          y = Math.max(s.top + 72, Math.min(vh - s.bottom - h - 120, (b.top + b.bottom) / 2 - h))
        } else { x = (b.left + b.right - w) / 2; y = Math.max(s.top + 88 + up, b.top - h - bleed - 56) }
      } else { x = (vw - w) / 2; y = Math.max(s.top + 72, vh - s.bottom - h - 78) }
      x = Math.max(s.left + 12 + up, Math.min(vw - s.right - 12 - w - bleed, x))
      // Clear of the keys, minimap, street name, phone/radio triggers, ask pill, and center #aim reticle too (#304):
      // keep a single crisp 14 px margin around #aim (avoiding double-padding) and hold clearance across transient
      // `aim-body` reticle hides so the cue stays steady instead of dropping into center screen and hopping back.
      const hitsBox = (cx: number, cy: number, box: Box) => cx - up < box.right && cx + w + bleed > box.left && cy - up < box.bottom && cy + h + bleed > box.top
      const cardAt = (cx: number, cy: number): Box => ({ left: cx - up, top: cy - up, right: cx + w + bleed, bottom: cy + h + bleed })
      const hitsBody = (cx: number, cy: number) => {
        const c = cardAt(cx, cy)
        return all.some((p) => meets(c, { left: p.left - 12, top: p.top - 12, right: p.right + 12, bottom: p.bottom + 12 }))
      }
      for (const k of keys) if (hitsBox(x, y, k)) y = Math.min(y, k.top - gapPx - h - bleed)
      if (aimBox && hitsBox(x, y, aimBox)) {
        const aboveY = Math.floor(aimBox.top - h - bleed - 1)
        const belowY = Math.ceil(aimBox.bottom + up + 1)
        const fitsY = (cy: number) => cy - up >= s.top + 20 && cy + h + bleed <= vh - s.bottom && !keys.some((k) => hitsBox(x, cy, k)) && !hitsBody(x, cy)
        if (fitsY(aboveY)) y = aboveY
        else if (fitsY(belowY)) y = belowY
        else y = aboveY
      }
      y = Math.max(s.top + 20 + up, y)
      const isClearAt = (cx: number, cy: number) => {
        const c = cardAt(cx, cy)
        return !(aimBox && meets(c, aimBox)) && !keys.some((k) => hitsBox(cx, cy, k)) && !hitsBody(cx, cy) && c.top >= s.top && c.bottom <= vh - s.bottom && c.left >= s.left && c.right <= vw - s.right
      }
      let drawX = x, drawY = y
      if (cuePos && !reducedMotion.matches) {
        const k = 1 - Math.exp(-frameMs / 70)
        const sx = cuePos[0] + (x - cuePos[0]) * k
        const sy = cuePos[1] + (y - cuePos[1]) * k
        if (Math.hypot(x - sx, y - sy) >= 0.5 && isClearAt(sx, sy)) {
          drawX = sx
          drawY = sy
        }
      }
      place(cues, drawX, drawY, cueZoom)
      const card = cardAt(drawX, drawY)
      const hitsAim = Boolean(aimBox && meets(card, aimBox))
      const hideCue = hitsAim || hitsBody(drawX, drawY) || card.top < s.top || card.bottom > vh - s.bottom || card.left < s.left || card.right > vw - s.right
      const vis = hideCue ? 'hidden' : ''
      if (cues.style.visibility !== vis) cues.style.visibility = vis
      cuePos = hideCue ? null : [drawX, drawY]
    } else {
      cuePos = null
    }
    // The stick, where the thumb is; not drawn at all where that is over the body (the thumb is the mark then, and the body is seen).
    const th = o.input.thumb, r = 56
    html.classList.toggle('thumb-down', !!th)
    const well = (m: number): Box | null => th && { left: th.from[0] - r - m, top: th.from[1] - r - m, right: th.from[0] + r + m, bottom: th.from[1] + r + m }
    const near = (m: number) => { const w = well(m); return !!w && all.some((p) => meets(w, p)) }
    stickOver = !!th && (stickOver ? near(16) : near(0))
    const over = stickOver
    const stickNow = !!th && !over
    float.classList.toggle('on', stickNow)
    if (stickNow && !floatShown && o.ui.kit) {
      o.ui.kit.refresh?.(float)
      o.ui.kit.refresh?.(cap)
    }
    floatShown = stickNow
    if (stickNow && th) {
      place(float, th.from[0], th.from[1])
      let dx = th.at[0] - th.from[0], dy = th.at[1] - th.from[1]
      const far = Math.hypot(dx, dy)
      if (far > 32) { dx *= 32 / far; dy *= 32 / far }
      // (A slide steers across only, drive-touch.ts: its cap does not go up or down.)
      place(cap, dx, html.classList.contains('steer-slide') ? 0 : dy)
    }
    // While the radial tool wheel is open, the body stands: what is held to move it is let go each frame, before
    // it is read (person.ts). (Keys only: by touch a thumb on the stick still steers, as one moves while changing a weapon
    // in a game on a phone.)
    if (open) {
      for (const code of MOVES) o.input.hold(code, false)
      for (const moveId of ['moveForward', 'moveBack', 'moveLeft', 'moveRight', 'sprint', 'jump', 'crouch'] as const) {
        o.input.hold(actions.codeOf(moveId), false)
      }
    }
    // The sky's panel opened over the tools: the choice is left as it was. (As it opens: on a desk that came in by no
    // roof, the panel is open from the start, and was found to close the wheel the frame after E opened it.)
    const panelOpen = root.classList.contains('open')
    if (open && panelOpen && !panelWas) choose(false)
    if (quickOpen && (panelOpen || open)) setQuickMenu(false)
    if (quickOpen) syncQuickMenu()
    panelWas = panelOpen
    // The head is not turned while a tool is chosen. With the picture holding the pointer, what the mouse moved is the
    // wheel's: a direction from the middle, kept within reach, shown by a dot (inside the ring nothing is marked).
    if (open) { const [r, u] = o.input.turn(); aimBy(r, u) }
    // quiet: away while the picture holds the pointer (a desk) or a while after the last touch; a tool chosen shows its bank.
    if (mode !== 'context') {
      html.classList.toggle('away', touch ? idle(now) : o.input.locked)
      root.classList.toggle('rest', touch && idle(now))
    }
    if (tools) root.classList.toggle('flash', now < flashUntil)
    html.classList.toggle('arrived', now - arrived < 4500)
    // Keep reticle visibility synchronized on non-shooter swaps (holster / Charge / aimed spells / melee / build wand).
    html.classList.toggle('unarmed', !isReticleArmed())
    // Under the canopy the middle of the picture is the cloth: the aim's dot is put away until the feet are down.
    html.classList.toggle('hung', o.me.canopy)
    html.classList.toggle('freefall', falling)
    const frozen = getGlobalEngine()?.rewind?.state === 'frozen'
    if (timeStopPill.hidden === frozen) timeStopPill.hidden = !frozen
    const stopText = pad ? `TIME STOPPED · ${actions.glyph('rewind', 'pad')} to resume` : touch ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${actions.glyph('rewind', 'keyboard')} to resume`
    if (frozen && timeStopPill.textContent !== stopText) timeStopPill.textContent = stopText
  })
  return {
    mode,
    get hudMode() { return currentHudMode },
    body,
    parts,
    get choosing() { return open || emotes.open },
    get emotesOpen() { return emotes.open },
    emotes: (on) => emotes.choose(on),
    choose: (on) => { byHold = false; choose(on) },
    get quickMenuOpen() { return quickOpen },
    quickMenu: (nextOpen) => setQuickMenu(nextOpen === undefined ? !quickOpen : nextOpen),
    setQuickMenuActions(nextActions) { quickActions = { ...nextActions } },
    setExperimental,
    get experimentalEnabled() { return experimentalEnabled },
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

