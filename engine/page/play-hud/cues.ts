import { actions } from "../actions.ts"
import { hudZoom, type ShooterTelemetry } from "../hud-shell.ts"
import { PAD } from "../input.ts"
import { save } from "../save.ts"
import { CHUTE_SVG, cachedLayoutRead, keptRead, type Box, type Kit } from "./weapons.ts"
import { meets, type hudPlacement } from "./layout.ts"
import type { HudOptions } from "./context.ts"

/** Flight prompts, their retirement history, and placement clear of the body, reticle and controls. */
export function actionCues(
  o: Pick<HudOptions, 'ui' | 'input' | 'me' | 'vehicle'>,
  kitDo: (fn: (k: Kit) => void) => void,
  place: ReturnType<typeof hudPlacement>,
  reducedMotion: MediaQueryList,
) {
  const root = o.ui.root, html = document.documentElement
  // ── The safe area, as the page has it (env() read through a probe) ──
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  document.body.append(probe)
  // (Read once and kept, #974: reading a computed style in a frame made the browser bring every pending style change
  // up to date there and then, 0.5 ms a frame on a ROG Ally. `env()` changes only with the window's size or turn.)
  const safe = keptRead(() => { const s = getComputedStyle(probe); return { top: parseFloat(s.paddingTop) || 0, right: parseFloat(s.paddingRight) || 0, bottom: parseFloat(s.paddingBottom) || 0, left: parseFloat(s.paddingLeft) || 0 } })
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
    for (const el of root.querySelectorAll<HTMLElement>('.act .use, .act .shoot, .act .reload, .act .aim, .act .cover, .act .up, .act .down, .act .walks, .act .toolkey, .held, [data-panel="ammo-vitals"]')) {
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

  function prompts(now: number, gap: number, touch: boolean, shooterTelemetry: ShooterTelemetry | null) {
    // What has been done, for the cues.
    let didChanged = false
    if (o.me.canopy && !wasCanopy) { did.chute++; didChanged = true }
    wasCanopy = o.me.canopy
    // (Riding takes the body off its feet and puts it down again: that is neither a flight nor a landing.)
    if (o.vehicle?.()) wasOn = true
    else {
      if (o.me.jet.on && !did.flew) { did.flew = didChanged = true }
      if (!o.me.on && wasOn) { if (!did.flew) didChanged = true; did.flew = true; flyingSince = now }
      if (o.me.on && !wasOn) { did.landed++; didChanged = true }
      wasOn = o.me.on
    }
    if (didChanged) saveDid()
    // (Off one's feet for more than half a second is a fall; a hop on a roof is over before then.)
    const off = o.me.on && o.me.aloft && !o.me.canopy && !o.me.jet.on
    if (!off) offSince = 0
    else if (!offSince) offSince = now
    const falling = off && now - offSince > 500
    // (The parachute is offered only where it would open, on a drop of a storey or more; a leap between two roofs is over first. #2405)
    // (Who falls with a pack that would light is told of that instead: it is the quicker way out.)
    const cueJet = falling && !touch && o.me.lift === 'jet' && !(o.me.jet.stalled > 0)
    const cueChute = off && !cueJet && now - offSince > 250 && did.chute < 3 && o.me.canOpenCanopy
    // On mobile the Fly button is already visible in the thumb cluster: no redundant floating banner over the character.
    // On desktop show a brief, subtle [B] Fly cue for 12s of on-foot time on first arrival.
    if (!o.vehicle?.() && o.me.on && !o.me.aloft) afootMs += Math.min(gap, 100)
    const cueFly = cueJet || !shooterTelemetry?.raised && !shooterTelemetry?.ads && !touch && !o.vehicle?.() && o.me.on && !o.me.aloft && o.me.lift !== null && !did.flew && afootMs < 12_000
    const cueLand = !touch && !o.me.on && did.landed < 2 && now - flyingSince < 5000
    // (By touch the Chute key's picture, not its name: "[Chute] Parachute" said the same thing twice, #255.)
    // (Each cue names the key of the device used last: a pad's own button, not a key it does not have. #382)
    const pad = o.input.device === 'pad'
    const dev = pad ? 'pad' : touch ? 'touch' : 'keyboard'
    if (cueChute) say(chute, pad ? PAD.a : touch ? 'Chute' : actions.glyph('jump', 'keyboard'), 'Parachute', touch && !pad ? CHUTE_SVG : undefined)
    if (cueFly) say(fly, actions.glyph('fly', dev), o.me.lift === 'jet' ? 'Jetpack' : 'Fly')
    if (cueLand) say(land, actions.glyph('fly', dev), 'Walk')
    return { cueChute, cueFly, cueLand, falling, pad }
  }

  function layout(
    promptsNow: ReturnType<typeof prompts>,
    frame: { now: number; gap: number; touch: boolean; blocked: boolean; wantAimBody: boolean; tool: number },
    screen: { safe: Box; vw: number; vh: number; bounds: Box | null; parts: Box[] },
  ) {
    const { cueChute, cueFly, cueLand } = promptsNow
    const { now, gap, touch, blocked, wantAimBody, tool: t } = frame
    const { safe: s, vw, vh, bounds: b, parts: all } = screen
    const drawer = touch && root.classList.contains('open')
    const anyCue = cueChute || cueFly || cueLand
    const free = anyCue && !blocked && !drawer && !somethingAsks()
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
      const layoutKey = `${vw}x${vh}|${touch ? 1 : 0}|${drawer ? 1 : 0}|${wantAimBody ? 1 : 0}|${t}|${cueBits}|${said.get(shownCue) ?? ''}|${shownCue.hasAttribute('data-vx-live') ? 1 : 0}`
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
  }

  return {
    safe,
    enter() { afootMs = 0; wasOn = o.me.on },
    invalidate: cueLayout.invalidate,
    prompts,
    layout,
  }
}
