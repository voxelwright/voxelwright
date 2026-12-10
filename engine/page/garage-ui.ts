// What a player sees of a garage (#711, garages.ts): the goal line while a car is to be delivered, the card in the
// bay (the repair, then the respray with the paint picker the Car Podium has, paint.ts), and the tip that garages
// across the city do this too. Kit cards and keys (DESIGN.md, game-ux): one primary action at a time, keys and taps
// both, nothing over the car while it is worked on but the card at the side (at the foot on a phone held upright).
import { paintPicker, paintPickerHtml, type Respray } from './paint.ts'
import type { Phase } from './garages.ts'

const STYLE = /* css */ `
#garage-card { position: fixed; z-index: 8; right: max(14px, env(safe-area-inset-right)); top: 50%; transform: translateY(-50%);
  inline-size: min(312px, calc(100vw - 28px)); box-sizing: border-box; display: flex; flex-direction: column; gap: 9px;
  padding: 13px 14px 12px; border-radius: 6px;
  background: var(--vx-hw-face, linear-gradient(180deg, #2a363f 0%, #212c34 100%));
  border: 2px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28));
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28)) inset, 0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset, 0 12px 28px rgb(0 0 0 / 0.5);
  font: 400 13px/1.35 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-ink, var(--vx-ink)); pointer-events: auto; overscroll-behavior: contain; }
#garage-card[hidden] { display: none; }
#garage-card header { display: grid; gap: 2px; }
#garage-card h2 { margin: 0; font: 700 14px/1.15 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.06em; text-transform: uppercase; }
#garage-card .where { margin: 0; font-size: 11.5px; color: var(--vx-hw-ink-dim, var(--vx-ink-quiet)); letter-spacing: 0.02em; }
#garage-card .line { margin: 0; font: 600 13px/1.35 var(--vx-font, system-ui, sans-serif); }
#garage-card .note { margin: 0; font-size: 12px; color: var(--vx-hw-ink-dim, var(--vx-ink-quiet)); }
#garage-card .bar { block-size: 6px; border-radius: 3px; background: var(--vx-hw-well, #101519); box-shadow: 0 1px 3px rgb(0 0 0 / 0.8) inset; overflow: hidden; }
#garage-card .bar > i { display: block; block-size: 100%; inline-size: 0; background: linear-gradient(90deg, var(--vx-hw-terra, #b85e36), var(--vx-hw-amber, #ffbe66)); }
#garage-card .paint-box { display: grid; gap: 11px; }
#garage-card .paint-box[hidden], #garage-card .work[hidden], #garage-card .keys[hidden] { display: none; }
#garage-card .paint-swatches { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; padding: 6px; border-radius: 4px; background: var(--vx-hw-well, #101519); box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.78) inset; }
#garage-card .paint-swatch { position: relative; display: grid; place-items: center; block-size: 32px; cursor: pointer; }
#garage-card .paint-swatch input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
#garage-card .paint-swatch i { inline-size: 100%; block-size: 100%; border-radius: 4px; background: linear-gradient(155deg, #ffffff55, transparent 48%, #0004), var(--paint); box-shadow: 0 1px 0 rgb(255 255 255 / 0.42) inset, 0 -2px 3px rgb(0 0 0 / 0.45) inset, 0 1px 2px rgb(0 0 0 / 0.55); }
#garage-card .paint-swatch input:checked + i { box-shadow: 0 0 0 1.5px #fff, 0 0 0 2.5px var(--vx-hw-cyan, #6ef7e6), 0 0 8px var(--vx-hw-cyan-glow, rgb(92 242 224 / 0.48)); }
#garage-card .paint-swatch input:focus-visible + i { outline: 2px solid var(--vx-hw-cyan, #6ef7e6); outline-offset: 2px; }
#garage-card input.paint[data-own]::-webkit-color-swatch { background: repeating-linear-gradient(135deg, transparent 0 5px, color-mix(in srgb, var(--vx-ink) 22%, transparent) 5px 7px) !important; }
#garage-card input.paint[data-own]::-moz-color-swatch { background: repeating-linear-gradient(135deg, transparent 0 5px, color-mix(in srgb, var(--vx-ink) 22%, transparent) 5px 7px) !important; }
#garage-card .row { display: flex; align-items: center; gap: 8px; min-block-size: 48px; }
#garage-card .row > .grow { flex: 1; min-inline-size: 0; font-size: 12.5px; color: var(--vx-ink-quiet); }
#garage-card input[type="color"] { inline-size: 40px; block-size: 32px; padding: 0; border: 2px solid color-mix(in srgb, var(--vx-ink) 30%, transparent); border-radius: 4px; background: none; cursor: pointer; }
#garage-card .vx-toggle-group { inline-size: 100%; }
#garage-card .grid2 { grid-auto-flow: row !important; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
#garage-card .vx-toggle-group > label { white-space: nowrap; min-inline-size: 0; }
/* (A finish's name inside its bevel with room either side, Metallic and Brushed the longest: 13px, as on a phone.) */
#garage-card .grid2 > label { font-size: 13px; padding-inline: 2px; }
/* (The way back to the factory paint, a small key the size of a finish's beside the colour's name, not a big one.) */
#garage-card .paint-reset { font-size: 13px; min-block-size: 36px; padding-inline: 12px; }
#garage-card .paint-reset[hidden] { display: none; }
#garage-card .keys { display: flex; gap: 8px; margin-block-start: 4px; }
#garage-card .keys > button { flex: 1; min-block-size: 44px; justify-content: center; }
#garage-card kbd { font: 600 11px/1 var(--vx-mono, ui-monospace, monospace); opacity: 0.7; margin-inline-start: 6px; }
html.garage-work :is([data-panel="drive-hud"], [data-panel="stunts"], #card, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="phone-toast"], #where, #minimap, #realm, [data-panel="living"]) { opacity: 0 !important; pointer-events: none !important; }
@media (pointer: coarse) { #garage-card kbd { display: none; } }
@media (max-width: 640px), (pointer: coarse) and (orientation: portrait) {
  #garage-card[data-phase="paint"] .note:not(.paint-name) { display: none; }
  #garage-card .paint-swatch { block-size: 36px; }
  #garage-card .paint-box { gap: 10px; }
  #garage-card { top: auto; transform: none; left: max(10px, env(safe-area-inset-left)); right: max(10px, env(safe-area-inset-right)); bottom: max(10px, env(safe-area-inset-bottom)); inline-size: auto; max-block-size: 62vh; overflow-y: auto; }
}
#garage-goal { position: fixed; z-index: 7; left: 50%; top: max(14px, calc(env(safe-area-inset-top) + 10px)); transform: translateX(-50%);
  max-inline-size: calc(100vw - 32px); box-sizing: border-box; padding: 7px 16px 8px; border-radius: 6px; text-align: center; pointer-events: none;
  background: rgb(10 14 22 / 0.64); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); color: #fff; }
#garage-goal[hidden] { display: none; }
#garage-goal b { display: block; font: 800 13px/1.2 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.18em; text-transform: uppercase; }
#garage-goal span { display: block; font: 600 12px/1.3 var(--vx-font, system-ui, sans-serif); opacity: 0.9; }
/* (On a phone held upright, under the car's two rows of keys along the top, as the tip is.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-goal { top: calc(env(safe-area-inset-top, 0px) + 192px); } }
html.garage-work #garage-goal, html.arriving #garage-goal { display: none; }
#garage-tip { position: fixed; z-index: 8; left: 50%; top: max(16px, calc(env(safe-area-inset-top) + 12px)); transform: translateX(-50%);
  inline-size: min(440px, calc(100vw - 32px)); box-sizing: border-box; display: grid; gap: 10px; padding: 14px 18px;
  color: var(--vx-ink); font: 400 14px/1.4 var(--vx-font, system-ui, sans-serif); pointer-events: auto; }
#garage-tip[hidden] { display: none; }
#garage-tip p { margin: 0; }
#garage-tip b { font-weight: 700; }
#garage-tip .keys { display: flex; gap: 8px; margin-block-start: 6px; }
#garage-tip .keys > button { flex: 1; min-block-size: 44px; justify-content: center; }
/* (Over the sky, clear of the car seen from behind: under the minimap and the keys along the top of a phone held upright.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-tip { top: calc(env(safe-area-inset-top, 0px) + 196px); } }
@media (prefers-reduced-transparency: reduce) {
  #garage-card, #garage-goal, #garage-tip { background: #1e272e; backdrop-filter: none; -webkit-backdrop-filter: none; }
}
html[data-vx-solid="1"] :is(#garage-card, #garage-goal, #garage-tip) { background: #1e272e; backdrop-filter: none; -webkit-backdrop-filter: none; }
`

/** The wrench a garage's pin and the tip show. */
export const WRENCH_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21.7 6.3a5.5 5.5 0 0 1-7.4 6.9L7 20.5a2.1 2.1 0 0 1-3-3l7.3-7.3a5.5 5.5 0 0 1 6.9-7.4l-3.3 3.3.5 2.5 2.5.5z"/></svg>'

export interface GarageUiNeeds {
  /** A paint is picked (live), or the car's own. */
  pick(paint: Respray | null): void
  spray(): void
  finish(): void
}

export interface GarageUi {
  /** The goal line (null hides it). */
  goal(g: { title: string; sub: string } | null): void
  /** The card for a step of the work at this garage (null closes it); `first` says it is the K3's delivery. */
  show(phase: Phase, at: { name: string; street: string } | null, through: number, o?: { delivered?: boolean; paint?: Respray | null }): void
  /** The tip that garages across the city do this too, with a way to see them on the map. */
  tip(seeMap: () => void): void
  readonly tipShown: boolean
  destroy(): void
}

export function garageUi(n: GarageUiNeeds, doc: Document = document): GarageUi {
  const style = doc.createElement('style')
  style.textContent = STYLE
  doc.head.append(style)
  const card = doc.createElement('aside')
  card.id = 'garage-card'
  card.className = 'vx-card'
  card.hidden = true
  card.setAttribute('aria-live', 'polite')
  card.innerHTML = /* html */ `
    <header><h2></h2><p class="where"></p></header>
    <p class="line"></p>
    <div class="work"><div class="bar"><i></i></div></div>
    <p class="note"></p>
    <div class="paint-box" hidden>${paintPickerHtml({ name: 'garage', swatches: true })}</div>
    <div class="keys" hidden>
      <button class="vx-button spray" type="button" data-vx-kind="main">Spray<kbd>Enter</kbd></button>
      <button class="vx-button out" type="button">Drive out<kbd>Esc</kbd></button>
    </div>`
  const goalEl = doc.createElement('div')
  goalEl.id = 'garage-goal'
  goalEl.hidden = true
  goalEl.setAttribute('role', 'status')
  goalEl.innerHTML = '<b></b><span></span>'
  const tipEl = doc.createElement('aside')
  tipEl.id = 'garage-tip'
  tipEl.className = 'vx-card'
  tipEl.hidden = true
  tipEl.setAttribute('role', 'dialog')
  tipEl.setAttribute('aria-label', 'Garages')
  tipEl.innerHTML = `<p><b>Garages fix and paint your car.</b> There are mechanics all over the city: look for the wrench on the map, drive in, and they'll mend it and spray it any colour you like.</p>
    <div class="keys"><button class="vx-button see" type="button">Show on map</button><button class="vx-button ok" type="button" data-vx-kind="primary">Got it</button></div>`
  doc.body.append(card, goalEl, tipEl)
  const $ = <T extends Element>(sel: string) => card.querySelector(sel) as T
  const h2 = $<HTMLHeadingElement>('h2'), where = $<HTMLParagraphElement>('.where'), line = $<HTMLParagraphElement>('.line'), note = $<HTMLParagraphElement>('.note')
  const work = $<HTMLDivElement>('.work'), bar = $<HTMLElement>('.bar > i'), paintBox = $<HTMLDivElement>('.paint-box'), keys = $<HTMLDivElement>('.keys')
  const sprayKey = $<HTMLButtonElement>('.spray'), outKey = $<HTMLButtonElement>('.out')
  const picker = paintPicker(paintBox, 'garage', () => n.pick(picker.colour || picker.finish !== null ? { colour: picker.colour, finish: picker.finish } : null))
  sprayKey.onclick = () => n.spray()
  outKey.onclick = () => n.finish()
  let kit: { adopt(root?: Element): void } | null = null
  void import(new URL('../kit/src/index.js', import.meta.url).href).then((k: { adopt(root?: Element): void }) => { kit = k; k.adopt(card); k.adopt(tipEl) }).catch(() => {})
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
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); n.finish(); return }
    if (e.key === 'Tab') {
      const stops = tabStopsInCard()
      if (!stops.length) return
      const cur = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
      const inCard = cur && card.contains(cur) ? cur : null
      const curStop = inCard instanceof HTMLInputElement && inCard.type === 'radio' && inCard.name
        ? stops.find((s) => s instanceof HTMLInputElement && s.name === inCard.name) ?? inCard
        : inCard
      const idx = curStop ? stops.indexOf(curStop) : -1
      const next = e.shiftKey
        ? stops[idx <= 0 ? stops.length - 1 : idx - 1]
        : stops[idx < 0 || idx >= stops.length - 1 ? 0 : idx + 1]
      e.preventDefault(); e.stopPropagation(); next.focus()
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const cur = doc.activeElement instanceof HTMLElement && card.contains(doc.activeElement) ? doc.activeElement : null
      const next = arrowMove(e.key)
      e.preventDefault(); e.stopPropagation()
      if (next) {
        next.focus()
        // Only auto-select a radio option when stepping within that same radio group so crossing from
        // colour controls into finishes does not silently alter the current paint finish (#930).
        if (cur instanceof HTMLInputElement && cur.type === 'radio' && next instanceof HTMLInputElement && next.type === 'radio' && cur.name === next.name && !next.checked) {
          next.click()
        }
      }
      return
    }
    if (e.key === 'Enter') {
      const cur = doc.activeElement instanceof HTMLElement && card.contains(doc.activeElement) ? doc.activeElement : null
      if (cur && (cur.classList.contains('out') || cur.classList.contains('paint-reset') || (cur instanceof HTMLInputElement && cur.type === 'color'))) {
        e.preventDefault(); e.stopPropagation(); cur.click(); return
      }
      e.preventDefault(); e.stopPropagation(); n.spray()
    }
  }
  doc.addEventListener('keydown', onKey, true)
  const LINES: Partial<Record<Phase, [string, string]>> = {
    arriving: ['', 'Pull in. The mechanic’s coming over.'],
    repair: ['Fixing it up', 'Dents out, glass in, wheels true.'],
    paint: ['Respray', 'Pick a colour and a finish, then spray. Spray again as often as you like.'],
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
        work.hidden = !(phase === 'arriving' || phase === 'repair' || phase === 'spraying' || phase === 'finishing')
        paintBox.hidden = keys.hidden = phase !== 'paint'
        if (phase === 'paint') {
          if (o.paint !== undefined) picker.set(o.paint)
          kit?.adopt(paintBox)
          if (opening && (!doc.activeElement || !card.contains(doc.activeElement))) {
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
