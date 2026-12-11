// What a player sees of a garage (#711, #1334, garages.ts): the goal line while a car is to be delivered, the dark
// machined anodized-graphite respray enclosure in the bay (matching the v1 hardware system with Golden Gate Vermilion
// #FF4F24 accents, real physical finishes only, and the Custom Colour picker from paint.ts), and the city-wide tip.
// Kit cards and keys (DESIGN.md, game-ux): one primary Vermilion action at a time, keyboard/touch/gamepad parity,
// zero low-contrast labels, and clean desktop + mobile portrait/landscape safe-area fit.
import { paintPicker, paintPickerCss, paintPickerHtml, type Respray } from './paint.ts'
import type { Phase } from './garages.ts'

export const GARAGE_STYLE = /* css */ `
#garage-card {
  position: fixed;
  z-index: 8;
  right: max(16px, env(safe-area-inset-right, 0px));
  top: 50%;
  transform: translateY(-50%);
  inline-size: min(312px, calc(100vw - max(16px, env(safe-area-inset-left, 0px)) - max(16px, env(safe-area-inset-right, 0px))));
  max-block-size: calc(100dvh - max(16px, env(safe-area-inset-top, 0px)) - max(16px, env(safe-area-inset-bottom, 0px)));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 15px 14px;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior: contain;
  pointer-events: auto;
  background: var(--vx-hw-glass, rgb(24 27 32 / 0.88));
  backdrop-filter: var(--vx-hw-glass-blur, blur(14px) saturate(1.15));
  -webkit-backdrop-filter: var(--vx-hw-glass-blur, blur(14px) saturate(1.15));
  color: var(--vx-hw-ink, #eef2f6);
  font: 400 13px/1.35 var(--vx-font, system-ui, sans-serif);
  box-shadow:
    0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.14)) inset,
    0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.22)) inset,
    0 -1px 0 var(--vx-hw-rim-lo, rgb(0 0 0 / 0.88)) inset,
    0 16px 38px rgb(0 0 0 / 0.58);
}
#garage-card *, #garage-card *::before, #garage-card *::after { box-sizing: border-box; }
#garage-card[hidden] { display: none !important; }
#garage-card header {
  display: grid;
  justify-items: center;
  text-align: center;
  gap: 4px;
  padding-inline: 10px;
}
#garage-card h2 {
  margin: 0;
  font: 700 16px/1.15 var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink, #f4f7fa);
}
#garage-card .where {
  margin: 0;
  font: 600 10.5px/1.2 var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.11em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78));
}
#garage-card .garage-led-bar {
  display: block;
  inline-size: 28px;
  block-size: 3.5px;
  margin-block-start: 4px;
  border-radius: 2px;
  background: var(--vx-vermilion, #ff4f24);
  box-shadow: 0 0 10px var(--vx-vermilion-glow, rgb(255 79 36 / 0.65));
}
#garage-card .garage-status { display: grid; gap: 6px; }
#garage-card .garage-status[hidden] { display: none !important; }
#garage-card .line {
  margin: 0;
  font: 600 13px/1.35 var(--vx-font, system-ui, sans-serif);
  color: var(--vx-hw-ink, #eef2f6);
}
#garage-card .note {
  margin: 0;
  font-size: 12px;
  line-height: 1.35;
  color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.8));
}
#garage-card .bar {
  block-size: 7px;
  border-radius: 3px;
  background: var(--vx-hw-well, #0e1116);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.85) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.12));
  overflow: hidden;
}
#garage-card .bar > i {
  display: block;
  block-size: 100%;
  inline-size: 0;
  background: var(--vx-vermilion-track, linear-gradient(90deg, #c2340f 0%, #ff4f24 70%, #ff7a55 100%));
  box-shadow: 0 0 8px var(--vx-vermilion-glow, rgb(255 79 36 / 0.55));
}
#garage-card .paint-box { display: grid; gap: 10px; }
#garage-card .paint-box[hidden],
#garage-card .work[hidden],
#garage-card .keys[hidden],
#garage-card .foot-groove[hidden] { display: none !important; }
#garage-card .vx-groove { margin-block: 2px; }
${paintPickerCss('#garage-card')}
#garage-card .keys {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
#garage-card .keys > button {
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 42px;
  padding: 8px 8px;
  justify-content: center;
  font: 700 11px/1.1 var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
#garage-card .keys > button:disabled {
  opacity: 0.72;
  cursor: default;
}
#garage-card kbd {
  font: 600 10px/1 var(--vx-mono, ui-monospace, monospace);
  margin-inline-start: 4px;
  opacity: 0.85;
}
#garage-card .keys > button.spray kbd { color: var(--vx-vermilion-ink, #1c0a05); opacity: 0.9; }
html.garage-work :is([data-panel="drive-hud"], [data-panel="stunts"], #card, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="phone-toast"], #where, #minimap, #realm, [data-panel="living"]) {
  opacity: 0 !important;
  pointer-events: none !important;
}
@media (pointer: coarse) {
  #garage-card kbd { display: none; }
  #garage-card .keys > button { min-block-size: 44px; }
}
@media (max-width: 640px), (pointer: coarse) and (orientation: portrait) {
  #garage-card {
    top: auto;
    transform: none;
    left: max(10px, env(safe-area-inset-left, 0px));
    right: max(10px, env(safe-area-inset-right, 0px));
    bottom: max(10px, env(safe-area-inset-bottom, 0px));
    inline-size: auto;
    max-inline-size: calc(100vw - max(10px, env(safe-area-inset-left, 0px)) - max(10px, env(safe-area-inset-right, 0px)));
    max-block-size: min(62dvh, calc(100dvh - max(10px, env(safe-area-inset-top, 0px)) - max(10px, env(safe-area-inset-bottom, 0px)) - 12px));
    padding: 12px 12px 11px;
    gap: 8px;
  }
  #garage-card header { gap: 2px; }
  #garage-card h2 { font-size: 14px; }
  #garage-card .paint-swatch { block-size: 38px; }
  #garage-card .paint-swatches { gap: 5px; padding: 6px; }
}
@media (max-height: 480px) and (orientation: landscape) {
  #garage-card {
    top: max(10px, env(safe-area-inset-top, 0px));
    bottom: max(10px, env(safe-area-inset-bottom, 0px));
    right: max(10px, env(safe-area-inset-right, 0px));
    left: auto;
    transform: none;
    inline-size: min(304px, calc(50vw - 16px));
    max-block-size: calc(100dvh - max(10px, env(safe-area-inset-top, 0px)) - max(10px, env(safe-area-inset-bottom, 0px)));
    padding: 10px 12px;
    gap: 7px;
  }
  #garage-card h2 { font-size: 13.5px; }
  #garage-card .paint-swatch { block-size: 32px; }
  #garage-card .paint-swatches { gap: 4px; padding: 5px; }
  #garage-card .finishes > label { min-block-size: 34px; }
  #garage-card .keys > button { min-block-size: 38px; }
}
#garage-goal {
  position: fixed;
  z-index: 7;
  left: 50%;
  top: max(14px, calc(env(safe-area-inset-top, 0px) + 10px));
  transform: translateX(-50%);
  max-inline-size: calc(100vw - 32px);
  box-sizing: border-box;
  padding: 7px 16px 8px;
  text-align: center;
  pointer-events: none;
  color: var(--vx-hw-ink, #f4f7fa);
}
#garage-goal[hidden] { display: none !important; }
#garage-goal b { display: block; font: 800 12.5px/1.2 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.14em; text-transform: uppercase; color: var(--vx-hw-accent-ink, #ff6a2e); }
#garage-goal span { display: block; font: 600 11.5px/1.3 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-ink, #eef2f6); }
/* (On a phone held upright, under the car's two rows of keys along the top, as the tip is.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-goal { top: calc(env(safe-area-inset-top, 0px) + 192px); } }
html.garage-work #garage-goal, html.arriving #garage-goal { display: none; }
#garage-tip {
  position: fixed;
  z-index: 8;
  left: 50%;
  top: max(16px, calc(env(safe-area-inset-top, 0px) + 12px));
  transform: translateX(-50%);
  inline-size: min(440px, calc(100vw - 32px));
  box-sizing: border-box;
  display: grid;
  gap: 10px;
  padding: 14px 18px;
  color: var(--vx-hw-ink, #eef2f6);
  font: 400 13.5px/1.4 var(--vx-font, system-ui, sans-serif);
  pointer-events: auto;
}
#garage-tip[hidden] { display: none !important; }
#garage-tip p { margin: 0; }
#garage-tip b { font-weight: 700; color: var(--vx-hw-ink, #f4f7fa); }
#garage-tip .keys { display: flex; gap: 8px; margin-block-start: 4px; }
#garage-tip .keys > button { flex: 1; min-block-size: 42px; justify-content: center; }
/* (Over the sky, clear of the car seen from behind: under the minimap and the keys along the top of a phone held upright.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-tip { top: calc(env(safe-area-inset-top, 0px) + 196px); } }
@media (prefers-reduced-transparency: reduce) {
  #garage-card, #garage-goal, #garage-tip {
    background: var(--vx-hw-glass, #181c22);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
}
html[data-vx-solid="1"] :is(#garage-card, #garage-goal, #garage-tip) {
  background: var(--vx-hw-glass, #181c22);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
@media (prefers-contrast: more) {
  #garage-card { box-shadow: 0 0 0 1.5px rgb(255 255 255 / 0.65) inset, 0 12px 28px rgb(0 0 0 / 0.72); }
  #garage-card .where, #garage-card .note, #garage-card .paint-name { color: var(--vx-hw-ink, #f4f7fa); }
}
`

/** The wrench a garage's pin and the tip show. */
export const WRENCH_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21.7 6.3a5.5 5.5 0 0 1-7.4 6.9L7 20.5a2.1 2.1 0 0 1-3-3l7.3-7.3a5.5 5.5 0 0 1 6.9-7.4l-3.3 3.3.5 2.5 2.5.5z"/></svg>'

export interface GarageUiNeeds {
  /** A paint is picked (live bay preview), or null for the car's own. */
  pick(paint: Respray | null): void
  spray(): void
  finish(): void
}

export interface GarageUi {
  /** The goal line (null hides it). */
  goal(g: { title: string; sub: string } | null): void
  /** The card for a step of the work at this garage (null closes it); `delivered` says it is the K3's delivery. */
  show(phase: Phase, at: { name: string; street: string } | null, through: number, o?: { delivered?: boolean; paint?: Respray | null }): void
  /** The tip that garages across the city do this too, with a way to see them on the map. */
  tip(seeMap: () => void): void
  readonly tipShown: boolean
  destroy(): void
}

export function garageUi(n: GarageUiNeeds, doc: Document = document): GarageUi {
  const style = doc.createElement('style')
  style.textContent = GARAGE_STYLE
  doc.head.append(style)
  const card = doc.createElement('aside')
  card.id = 'garage-card'
  card.className = 'vx-machined'
  card.hidden = true
  card.setAttribute('aria-live', 'polite')
  card.innerHTML = /* html */ `
    <i class="vx-bolt tl" aria-hidden="true"></i>
    <i class="vx-bolt tr" aria-hidden="true"></i>
    <i class="vx-bolt bl" aria-hidden="true"></i>
    <i class="vx-bolt br" aria-hidden="true"></i>
    <header>
      <h2></h2>
      <p class="where"></p>
      <span class="garage-led-bar" aria-hidden="true"></span>
    </header>
    <hr class="vx-groove" aria-hidden="true">
    <div class="garage-status">
      <p class="line"></p>
      <div class="work"><div class="bar"><i></i></div></div>
      <p class="note"></p>
    </div>
    <div class="paint-box" hidden>${paintPickerHtml({ name: 'garage', swatches: true })}</div>
    <hr class="vx-groove foot-groove" hidden aria-hidden="true">
    <div class="keys" hidden>
      <button class="vx-hw-key out" type="button">Drive out<kbd>[Esc]</kbd></button>
      <button class="vx-hw-key spray" type="button" data-vx-kind="main">Spray<kbd>[Enter]</kbd></button>
    </div>`
  const goalEl = doc.createElement('div')
  goalEl.id = 'garage-goal'
  goalEl.className = 'vx-machined sm'
  goalEl.hidden = true
  goalEl.setAttribute('role', 'status')
  goalEl.innerHTML = '<b></b><span></span>'
  const tipEl = doc.createElement('aside')
  tipEl.id = 'garage-tip'
  tipEl.className = 'vx-machined'
  tipEl.hidden = true
  tipEl.setAttribute('role', 'dialog')
  tipEl.setAttribute('aria-label', 'Garages')
  tipEl.innerHTML = `<i class="vx-bolt tl" aria-hidden="true"></i><i class="vx-bolt tr" aria-hidden="true"></i><i class="vx-bolt bl" aria-hidden="true"></i><i class="vx-bolt br" aria-hidden="true"></i>
    <p><b>Garages fix and paint your car.</b> There are mechanics all over the city: look for the wrench on the map, drive in, and they'll mend it and spray it any colour you like.</p>
    <div class="keys"><button class="vx-hw-key see" type="button">Show on map</button><button class="vx-hw-key ok" type="button" data-vx-kind="main">Got it</button></div>`
  doc.body.append(card, goalEl, tipEl)
  const $ = <T extends Element>(sel: string) => card.querySelector(sel) as T
  const h2 = $<HTMLHeadingElement>('h2'), where = $<HTMLParagraphElement>('.where')
  const statusBox = $<HTMLDivElement>('.garage-status'), line = $<HTMLParagraphElement>('.line'), note = $<HTMLParagraphElement>('.note')
  const work = $<HTMLDivElement>('.work'), bar = $<HTMLElement>('.bar > i')
  const paintBox = $<HTMLDivElement>('.paint-box'), footGroove = $<HTMLHRElement>('.foot-groove'), keys = $<HTMLDivElement>('.keys')
  const sprayKey = $<HTMLButtonElement>('.spray'), outKey = $<HTMLButtonElement>('.out')
  const customBtn = $<HTMLButtonElement>('.paint-custom-btn')
  const picker = paintPicker(paintBox, 'garage', () => n.pick(picker.colour || picker.finish !== null ? { colour: picker.colour, finish: picker.finish } : null))
  sprayKey.onclick = () => n.spray()
  outKey.onclick = () => n.finish()
  let phaseNow: Phase = 'idle', tipShown = false
  const controlsInCard = (): HTMLElement[] =>
    [...card.querySelectorAll<HTMLElement>('input, button')].filter((el) =>
      !el.closest('[hidden]') && !(el as HTMLButtonElement | HTMLInputElement).disabled)
  const tabStopsInCard = (): HTMLElement[] => {
    const seenGroups = new Set<string>()
    const out: HTMLElement[] = []
    for (const el of controlsInCard()) {
      if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
        if (seenGroups.has(el.name)) continue
        seenGroups.add(el.name)
        const group = controlsInCard().filter((c): c is HTMLInputElement => c instanceof HTMLInputElement && c.type === 'radio' && c.name === el.name)
        out.push(group.find((c) => c.checked) ?? group[0])
      } else {
        out.push(el)
      }
    }
    return out
  }
  const arrowMove = (key: string): HTMLElement | null => {
    const items = controlsInCard()
    if (!items.length) return null
    const cur = doc.activeElement instanceof HTMLElement && card.contains(doc.activeElement) ? doc.activeElement : null
    if (!cur) return items[0]
    const r = cur.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) {
      const idx = items.indexOf(cur)
      const delta = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
      return items[(Math.max(0, idx) + delta + items.length) % items.length]
    }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2
    const pts = items.filter((el) => el !== cur).map((el) => {
      const br = el.getBoundingClientRect()
      return { el, x: br.left + br.width / 2, y: br.top + br.height / 2, h: br.height }
    })
    const rowTol = Math.max(10, r.height * 0.6)
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const dir = key === 'ArrowRight' ? 1 : -1
      const sameRow = pts.filter((p) => Math.abs(p.y - cy) <= Math.max(rowTol, p.h * 0.6) && (p.x - cx) * dir > 2)
        .sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx))
      if (sameRow.length) return sameRow[0].el
      const idx = items.indexOf(cur)
      return items[(idx + dir + items.length) % items.length]
    }
    const dirY = key === 'ArrowDown' ? 1 : -1
    const inDir = pts.filter((p) => (p.y - cy) * dirY > rowTol * 0.5)
    if (!inDir.length) return dirY > 0 ? items[0] : items[items.length - 1]
    const minRowY = Math.min(...inDir.map((p) => Math.abs(p.y - cy)))
    return inDir
      .filter((p) => Math.abs(p.y - cy) <= minRowY + rowTol)
      .sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx))[0].el
  }
  // Keys while the respray is up: Tab/Arrows navigate controls, Enter sprays or activates focused action, Escape drives out.
  // Yield whenever another overlay/dialog (radio picker, settings, HUD choice, ask bar) is active or holds focus (#930).
  const onKey = (e: KeyboardEvent) => {
    if (phaseNow !== 'paint' || card.hidden || e.repeat) return
    if (doc.querySelector('dialog[open], [data-pad-menu]:not(#garage-card):not([hidden]), #realm-sky:not([hidden])')) return
    const target = e.target instanceof HTMLElement ? e.target : null
    const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    if ((target && target !== doc.body && !card.contains(target)) || (active && active !== doc.body && !card.contains(active))) {
      if ((active ?? target)?.closest('dialog, [role="dialog"], [data-pad-menu], form, input, textarea, select, button')) return
      if (e.key !== 'Escape' && e.key !== 'Enter') return
    }
    const curInCard = active && card.contains(active) ? active : null
    const isHexInput = curInCard instanceof HTMLInputElement && curInCard.classList.contains('paint-hex')
    const isRangeInput = curInCard instanceof HTMLInputElement && curInCard.type === 'range'
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation()
      if (picker.customOpen && (isHexInput || isRangeInput || curInCard?.closest('.paint-custom-drawer'))) {
        picker.setCustomOpen(false)
        customBtn?.focus()
        return
      }
      n.finish()
      return
    }
    if (e.key === 'Tab') {
      const stops = tabStopsInCard()
      if (!stops.length) return
      const curStop = curInCard instanceof HTMLInputElement && curInCard.type === 'radio' && curInCard.name
        ? stops.find((s) => s instanceof HTMLInputElement && s.name === curInCard.name) ?? curInCard
        : curInCard
      const idx = curStop ? stops.indexOf(curStop) : -1
      const next = e.shiftKey
        ? stops[idx <= 0 ? stops.length - 1 : idx - 1]
        : stops[idx < 0 || idx >= stops.length - 1 ? 0 : idx + 1]
      e.preventDefault(); e.stopPropagation(); next.focus()
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // Let text cursor & range sliders handle horizontal arrows naturally.
      if ((isHexInput || isRangeInput) && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return
      const next = arrowMove(e.key)
      e.preventDefault(); e.stopPropagation()
      if (next) {
        next.focus()
        // Only auto-select a radio option when stepping within that same radio group so crossing from
        // colour controls into finishes does not silently alter the current paint finish (#930).
        if (curInCard instanceof HTMLInputElement && curInCard.type === 'radio' && next instanceof HTMLInputElement && next.type === 'radio' && curInCard.name === next.name && !next.checked) {
          next.click()
        }
      }
      return
    }
    if (e.key === 'Enter') {
      if (isHexInput) {
        e.preventDefault(); e.stopPropagation()
        picker.applyHex(curInCard.value)
        return
      }
      if (curInCard && (curInCard.classList.contains('out') || curInCard.classList.contains('paint-custom-btn'))) {
        e.preventDefault(); e.stopPropagation(); curInCard.click(); return
      }
      e.preventDefault(); e.stopPropagation(); n.spray()
    }
  }
  doc.addEventListener('keydown', onKey, true)
  const LINES: Partial<Record<Phase, [string, string]>> = {
    arriving: ['', 'Pull in. The mechanic’s coming over.'],
    repair: ['Fixing it up', 'Dents out, glass in, wheels true.'],
    paint: ['Respray', 'Pick a colour and a finish, then spray.'],
    spraying: ['Spraying…', 'Fresh coat going on.'],
    finishing: ['Bringing it round', 'Facing the street, ready to go.'],
  }
  return {
    get tipShown() { return tipShown },
    goal(g) {
      goalEl.hidden = !g
      if (!g) return
      goalEl.querySelector('b')!.textContent = g.title
      goalEl.querySelector('span')!.textContent = g.sub
    },
    show(phase, at, through, o = {}) {
      const opening = phaseNow !== phase
      phaseNow = phase
      card.dataset.phase = phase
      const shown = phase !== 'idle' && phase !== 'leaving' && !!at
      doc.documentElement.classList.toggle('garage-work', shown)
      card.hidden = !shown
      if (shown) {
        card.dataset.padMenu = ''
        if (doc.pointerLockElement) { try { doc.exitPointerLock?.() } catch { /* ignore */ } }
      } else {
        delete card.dataset.padMenu
      }
      if (!shown || !at) return
      if (opening) {
        h2.textContent = at.name
        where.textContent = at.street
        const [title, words] = LINES[phase] ?? ['', '']
        line.textContent = phase === 'arriving' ? (o.delivered ? 'K3 delivered, and it’s yours to keep. First, a fix and a fresh coat.' : 'Welcome in.') : title
        note.textContent = words
        const inPaint = phase === 'paint'
        statusBox.hidden = inPaint
        work.hidden = !(phase === 'arriving' || phase === 'repair' || phase === 'spraying' || phase === 'finishing')
        paintBox.hidden = footGroove.hidden = keys.hidden = !inPaint
        if (inPaint) {
          if (o.paint !== undefined) picker.set(o.paint)
          if (!doc.activeElement || !card.contains(doc.activeElement)) {
            const first = card.querySelector<HTMLElement>('.paint-swatch input:checked') ?? controlsInCard()[0]
            first?.focus()
          }
        }
      }
      bar.style.inlineSize = `${Math.round(Math.max(0, Math.min(1, through)) * 100)}%`
    },
    tip(seeMap) {
      if (tipShown) return
      tipShown = true
      tipEl.hidden = false
      const close = () => { tipEl.hidden = true }
      tipEl.querySelector<HTMLButtonElement>('.ok')!.onclick = close
      tipEl.querySelector<HTMLButtonElement>('.see')!.onclick = () => { close(); seeMap() }
      setTimeout(close, 16_000)
    },
    destroy() {
      doc.removeEventListener('keydown', onKey, true)
      doc.documentElement.classList.remove('garage-work')
      card.remove(); goalEl.remove(); tipEl.remove(); style.remove()
    },
  }
}
