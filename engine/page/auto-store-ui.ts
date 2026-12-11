// What a player sees in an Auto Store (#1088, auto-stores.ts): the Car Podium's choices for a visitor (the car, its
// colour and finish: the podium's own picker, paint.ts) and none of its workshop ones, with Buy and Test Drive. A native
// dialog, so keys, a pad (d-pad, A, B) and touch all work it; the picture beside it can be dragged to turn round the car.
// Strictly erasable TypeScript.
import { BUY_NOTE, STORE_CARS, dollars, type StoreView } from './auto-stores.ts'
import { paintPicker, paintPickerHtml, type Respray } from './paint.ts'

export const AUTO_STORE_STYLE = /* css */ `
#auto-store { position: fixed; inset: 0 max(14px, env(safe-area-inset-right)) 0 auto; margin: auto 0 auto auto; padding: 0; border: 0; background: transparent; color: inherit;
  inline-size: min(380px, calc(100vw - 28px)); max-block-size: calc(100dvh - 28px); overflow: visible; }
#auto-store::backdrop { background: transparent; }
/* (A voxel part's canvas reaches past it: cut at the card's sides, or the card could be scrolled sideways.) */
#auto-store .card { box-sizing: border-box; display: flex; flex-direction: column; gap: 9px; max-block-size: calc(100dvh - 28px); overflow: hidden auto; overscroll-behavior: contain;
  padding: 13px 14px 12px; border-radius: 6px;
  background: var(--vx-hw-face, linear-gradient(180deg, #2a363f 0%, #212c34 100%));
  border: 2px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28));
  box-shadow: 0 12px 28px rgb(0 0 0 / 0.5);
  font: 400 13px/1.35 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-ink, #eef4f7); }
#auto-store header { display: grid; gap: 2px; }
#auto-store h2 { margin: 0; font: 700 14px/1.15 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.06em; text-transform: uppercase; }
#auto-store p { margin: 0; }
#auto-store .where { font-size: 12px; color: var(--vx-hw-ink-dim, #b6c3cb); }
#auto-store .balance { display: flex; justify-content: space-between; gap: 8px; }
#auto-store .balance b { font-variant-numeric: tabular-nums; }
#auto-store .cars { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; flex: none; }
#auto-store .cars label { position: relative; display: grid; gap: 1px; align-content: center; min-block-size: 44px; box-sizing: border-box; padding: 4px 8px; border-radius: 4px; cursor: pointer;
  background: var(--vx-hw-well, #101519); box-shadow: 0 0 0 1px rgb(196 222 236 / 0.18) inset; }
#auto-store .cars input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
#auto-store .cars label:has(input:checked) { box-shadow: 0 0 0 2px var(--vx-hw-cyan, #6ef7e6) inset; }
#auto-store .cars label:has(input:focus-visible) { outline: 2px solid var(--vx-hw-cyan, #6ef7e6); outline-offset: 2px; }
#auto-store .cars span { font-weight: 600; font-size: 12.5px; }
#auto-store .cars small { font-size: 12px; color: var(--vx-hw-ink-dim, #b6c3cb); font-variant-numeric: tabular-nums; }
#auto-store .paint-box { display: grid; gap: 9px; }
#auto-store .paint-swatches { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; padding: 6px; border-radius: 4px; background: var(--vx-hw-well, #101519); }
#auto-store .paint-swatch { position: relative; display: grid; block-size: 32px; cursor: pointer; }
#auto-store .paint-swatch input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
#auto-store .paint-swatch i { border-radius: 4px; background: linear-gradient(155deg, #ffffff55, transparent 48%, #0004), var(--paint); }
#auto-store .paint-swatch input:checked + i { box-shadow: 0 0 0 1.5px #fff, 0 0 0 2.5px var(--vx-hw-cyan, #6ef7e6); }
#auto-store .paint-swatch input:focus-visible + i { outline: 2px solid var(--vx-hw-cyan, #6ef7e6); outline-offset: 2px; }
#auto-store .row { display: flex; align-items: center; gap: 8px; min-block-size: 40px; }
#auto-store .row > .grow { flex: 1; min-inline-size: 0; font-size: 12.5px; }
#auto-store input[type="color"] { inline-size: 40px; block-size: 32px; padding: 0; border: 2px solid rgb(196 222 236 / 0.3); border-radius: 4px; background: none; cursor: pointer; }
#auto-store input.paint[data-own]::-webkit-color-swatch { background: repeating-linear-gradient(135deg, transparent 0 5px, rgb(255 255 255 / 0.22) 5px 7px) !important; }
#auto-store input.paint[data-own]::-moz-color-swatch { background: repeating-linear-gradient(135deg, transparent 0 5px, rgb(255 255 255 / 0.22) 5px 7px) !important; }
#auto-store .vx-toggle-group { inline-size: 100%; }
#auto-store .grid2 { grid-auto-flow: row !important; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
#auto-store .grid2 > label { font-size: 13px; padding-inline: 2px; white-space: nowrap; min-inline-size: 0; }
#auto-store .paint-reset { font-size: 13px; min-block-size: 36px; padding-inline: 12px; }
#auto-store .paint-reset[hidden] { display: none; }
#auto-store .said:empty { display: none; }
#auto-store .said { font-weight: 600; }
/* Side by side where both legends fit whole; where they do not (a narrow screen, a wider legend), one under the other. */
#auto-store .keys { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; }
#auto-store .keys button { min-block-size: 44px; justify-content: center; inline-size: 100%; padding-inline: 8px; }
#auto-store .keys .vx-button { font-weight: 700; }
#auto-store .keys .vx-button[aria-disabled="true"] { --_on: var(--vx-ink, #1b1d2a); color: var(--vx-ink, #1b1d2a); }
#auto-store .keys .vx-button[aria-disabled="true"] .vx-label { opacity: 0.85; }
#auto-store .buy-wrap { position: relative; display: flex; flex: 1 1 auto; }
#auto-store .drive-wrap { display: flex; flex: 1 1 auto; }
#auto-store .buy-note { position: absolute; inset-inline-start: 0; inset-block-end: calc(100% + 8px); inline-size: 250px; box-sizing: border-box; padding: 8px 10px; border-radius: 5px; z-index: 1;
  background: #0b1014; color: #eef4f7; border: 1px solid rgb(196 222 236 / 0.4); font-size: 12px; opacity: 0; visibility: hidden; pointer-events: none; }
#auto-store .buy-wrap:is(:hover, :focus-within) .buy-note { opacity: 1; visibility: visible; }
#auto-store .foot { display: flex; gap: 8px; }
#auto-store .foot button { min-block-size: 40px; justify-content: center; }
#auto-store .foot .leave { flex: 1; }
/* (No hover on a touch screen: the note is said under the keys instead.) */
@media (hover: none) {
  #auto-store .buy-wrap { flex-direction: column; flex-basis: 100%; gap: 6px; }
  #auto-store .buy-note { position: static; inline-size: auto; opacity: 1; visibility: visible; }
}
@media (max-width: 640px), (pointer: coarse) and (orientation: portrait) {
  #auto-store { inset: auto max(10px, env(safe-area-inset-right)) max(10px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left)); margin: auto auto 0; inline-size: auto; max-inline-size: none; max-block-size: 58dvh; }
  #auto-store .card { max-block-size: 58dvh; }
  #auto-store .cars { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
html.auto-store-open :is(#cues, #aim, #ask, #tools, #boom, [data-panel="drive-hud"], [data-panel="stunts"], #card, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="phone-toast"], #where, #minimap, #realm, [data-panel="living"], [data-panel="summon"], [data-panel="wand-take"], [data-panel="wand"], [data-panel="awp-scope"], [data-panel="optic-scope"], [data-panel="hitmarker"]) { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
`

/** The card's markup. Only what a shopper picks: no cameras, scenes, lights, optics or build line (the podium's workshop). */
export function autoStoreHtml(): string {
  const cars = STORE_CARS.map((c) => `<label><input type="radio" name="auto-store-model" value="${c.model}"><span>${c.name}</span><small>${dollars(c.price)}</small></label>`).join('')
  return /* html */ `
  <div class="card">
    <header><h2 class="name"></h2><p class="where"></p></header>
    <p class="balance"><span>Your money</span><b></b></p>
    <div class="cars" role="radiogroup" aria-label="Model">${cars}</div>
    <div class="paint-box">${paintPickerHtml({ name: 'auto-store', swatches: true })}</div>
    <p class="said" role="status"></p>
    <div class="keys">
      <span class="buy-wrap"><button class="vx-button buy" type="button" aria-describedby="auto-store-note"><span class="vx-label">Buy</span></button><span class="buy-note" id="auto-store-note" role="tooltip">${BUY_NOTE}</span></span>
      <span class="drive-wrap"><button class="vx-button drive" type="button" data-vx-kind="main"><span class="vx-label">Test Drive</span></button></span>
    </div>
    <div class="foot">
      <button class="vx-button turn-left" type="button" aria-label="Turn the view left">⟲</button>
      <button class="vx-button turn-right" type="button" aria-label="Turn the view right">⟳</button>
      <button class="vx-button leave" type="button">Leave</button>
    </div>
  </div>`
}

export interface AutoStoreUiNeeds {
  pick(model: string): void
  paint(paint: Respray | null): void
  buy(): void
  testDrive(): void
  leave(): void
  /** Turns the eye round the car (radians). */
  turn(by: number): void
}

export interface AutoStoreUi {
  show(view: StoreView | null): void
  destroy(): void
}

/** One press of a turn key, and a drag's radians a pixel. */
const TURN_KEY = 0.35, TURN_DRAG = 0.006

export function autoStoreUi(n: AutoStoreUiNeeds, doc: Document = document): AutoStoreUi {
  const style = doc.createElement('style')
  style.textContent = AUTO_STORE_STYLE
  doc.head.append(style)
  const dialog = doc.createElement('dialog')
  dialog.id = 'auto-store'
  dialog.setAttribute('aria-label', 'Auto Store')
  dialog.innerHTML = autoStoreHtml()
  doc.body.append(dialog)
  const $ = <T extends Element>(sel: string) => dialog.querySelector(sel) as T
  const name = $<HTMLElement>('.name'), where = $<HTMLElement>('.where'), money = $<HTMLElement>('.balance b'), said = $<HTMLElement>('.said')
  const buy = $<HTMLButtonElement>('.buy'), drive = $<HTMLButtonElement>('.drive')
  const setButtonLabel = (btn: HTMLButtonElement, text: string): boolean => {
    // Update the kit's `.vx-label` span directly so `<canvas class="vx-canvas">` is never wiped by `.textContent`.
    const label = btn.querySelector<HTMLElement>(':scope > .vx-label') ?? btn
    if (label.textContent === text) return false
    label.textContent = text
    return true
  }
  const models = [...dialog.querySelectorAll<HTMLInputElement>('input[name="auto-store-model"]')]
  const picker = paintPicker($<HTMLElement>('.paint-box'), 'auto-store', () => n.paint(picker.colour || picker.finish !== null ? { colour: picker.colour, finish: picker.finish } : null))
  // A radio already picked fires `click` and no `change`: that is how a car that failed to come out is asked for again.
  let failed = false
  for (const m of models) {
    m.onchange = () => { if (m.checked) n.pick(m.value) }
    m.onclick = () => { if (failed && m.checked) n.pick(m.value) }
  }
  buy.onclick = () => n.buy()
  drive.onclick = () => n.testDrive()
  $<HTMLButtonElement>('.leave').onclick = () => n.leave()
  $<HTMLButtonElement>('.turn-left').onclick = () => n.turn(-TURN_KEY)
  $<HTMLButtonElement>('.turn-right').onclick = () => n.turn(TURN_KEY)
  // Escape and a pad's B ask the dialog to close: that is leaving the store, which then closes it.
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); n.leave() })
  let expected = false
  dialog.addEventListener('close', () => { if (expected && !dialog.open) n.leave() })
  // A drag on the picture (the dialog's backdrop, whose events are the dialog's own) turns round the car.
  let dragging: number | null = null
  dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) { dragging = e.clientX; dialog.setPointerCapture?.(e.pointerId) } })
  dialog.addEventListener('pointermove', (e) => { if (dragging !== null) { n.turn((e.clientX - dragging) * TURN_DRAG); dragging = e.clientX } })
  for (const type of ['pointerup', 'pointercancel'] as const) dialog.addEventListener(type, () => { dragging = null })
  let kit: { adopt(root?: Element): void; refresh?(el: Element): void } | null = null
  const adoptDialog = () => {
    if (!kit || !dialog.open) return
    kit.adopt(dialog)
    const refresh = () => {
      if (!kit || !dialog.open) return
      kit.adopt(dialog)
      for (const el of dialog.querySelectorAll('.vx-button, .vx-toggle-group')) kit.refresh?.(el)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refresh)
    else refresh()
  }
  void import(new URL('../kit/src/index.js', import.meta.url).href)
    .then((k: { adopt(root?: Element): void; refresh?(el: Element): void }) => { kit = k; if (dialog.open) adoptDialog() })
    .catch(() => {})

  return {
    show(v) {
      if (!v) {
        expected = false
        dragging = null
        if (dialog.open) dialog.close()
        doc.documentElement.classList.remove('auto-store-open')
        return
      }
      name.textContent = v.site.name
      where.textContent = v.site.street
      money.textContent = dollars(v.balance)
      failed = v.failed
      for (const m of models) m.checked = m.value === v.model
      picker.set(v.paint)
      const buyChanged = setButtonLabel(buy, v.owned ? 'Owned' : `Buy · ${dollars(v.price)}`)
      buy.setAttribute('aria-disabled', String(v.owned || v.balance < v.price))
      const driveChanged = setButtonLabel(drive, v.failed ? 'No car yet' : v.loading ? 'Bringing it out…' : 'Test Drive')
      drive.setAttribute('aria-disabled', String(v.loading || v.failed))
      said.textContent = v.failed ? 'That car couldn’t be brought out. Pick it again, or try another.' : v.said
      if (!expected) {
        expected = true
        doc.documentElement.classList.add('auto-store-open')
        if (doc.pointerLockElement) { try { doc.exitPointerLock?.() } catch { /* the browser keeps it */ } }
        if (!dialog.open) dialog.showModal()
        adoptDialog()
        models.find((m) => m.checked)?.focus()
      } else if (kit && dialog.open) {
        if (buyChanged) kit.refresh?.(buy)
        if (driveChanged) kit.refresh?.(drive)
      }
    },
    destroy() {
      expected = false
      if (dialog.open) dialog.close()
      doc.documentElement.classList.remove('auto-store-open')
      dialog.remove()
      style.remove()
    },
  }
}
